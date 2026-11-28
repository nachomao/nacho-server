import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { Readable, Transform } from "node:stream"
import { config } from "../config"
import { HttpError } from "../lib/http"
import { localAgentReleaseVersion, publishAgentArtifact } from "./agent-release-store"
import { compareReleaseVersions, getReleaseIndex, type ReleaseEntry } from "./release-index"
import { compareVersions as compareGitHubVersions } from "./release-manifest.cjs"
import { pinReleaseDigest, verifyServerReleaseProof } from "./release-proof.cjs"
import { requestGitHubServerUpdate, requestServerUpdate, runningServerVersion } from "./product-updates"

type Kind = "server" | "agent"
type BaseStage = {
  id: string; kind: Kind; version: string
  sizeBytes: number; sha256: string; fileName: string; offset: number; phase: "uploading" | "ready"
  publishedAt: string
}
type Proof = Parameters<typeof verifyServerReleaseProof>[0]
type GitHubStage = BaseStage & { schemaVersion: 5; manifestDigest: string; proof: Proof }
type Stage = GitHubStage | (BaseStage & { schemaVersion?: undefined; sequence: number; feed: "recommended" })
const base = path.join(path.dirname(config.databasePath), "update-staging")
const pins = path.join(path.dirname(config.databasePath), "update-release-digests")
const busy = new Set<string>()
const maxChunk = 8 * 1024 * 1024
function expireAbandoned() {
  fs.mkdirSync(base, { recursive: true })
  for (const id of fs.readdirSync(base)) {
    if (!/^[0-9a-f-]{36}$/.test(id) || busy.has(id)) continue
    try {
      const directory = stagePath(id)
      const metadata = path.join(directory, "stage.json")
      const age = Date.now() - fs.statSync(metadata).mtimeMs
      const stage = read(id)
      if (age > (stage.phase === "ready" ? 7 : 1) * 24 * 60 * 60 * 1000) {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    } catch { /* 不清理未知状态或正在使用的目录 */ }
  }
}
function stagePath(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("上传会话无效")
  return path.join(base, id)
}
function read(id: string): Stage {
  return JSON.parse(fs.readFileSync(path.join(stagePath(id), "stage.json"), "utf8")) as Stage
}
function save(stage: Stage) {
  const directory = stagePath(stage.id)
  fs.writeFileSync(path.join(directory, "stage.json.tmp"), JSON.stringify(stage), { flag: "w", mode: 0o600 })
  fs.renameSync(path.join(directory, "stage.json.tmp"), path.join(directory, "stage.json"))
}
function file(id: string) { return path.join(stagePath(id), "payload") }
function publicGitHubStage(stage: GitHubStage): Omit<GitHubStage, "proof"> {
  const { proof: _proof, ...rest } = stage
  return rest
}
function publicStage(stage: Stage) { return stage.schemaVersion === 5 ? publicGitHubStage(stage) : stage }
function entryFor(kind: Kind, entry: ReleaseEntry) {
  if (kind === "server") return entry.source
  return entry.agent
}
function agentCompatibility(version: string, minServerVersion?: string) {
  const current = localAgentReleaseVersion()
  if (minServerVersion && compareGitHubVersions(runningServerVersion(), minServerVersion) < 0) {
    throw new Error("需要先升级服务端才能提供此 Agent 版本")
  }
  if (current && compareGitHubVersions(version, current) < 0) {
    throw new Error("Agent 制品版本不可倒退")
  }
}
function allowStage(kind: Kind) {
  if (kind === "server" && process.platform !== "linux") {
    throw new Error("Windows 本机服务请使用面板本机升级管理器")
  }
  expireAbandoned()
  if (fs.readdirSync(base).filter((id) => /^[0-9a-f-]{36}$/.test(id)).length >= 8) {
    throw new Error("更新上传会话已达上限")
  }
}

function persistNewStage(stage: Stage) {
  fs.mkdirSync(stagePath(stage.id), { mode: 0o700 })
  fs.writeFileSync(file(stage.id), "", { flag: "wx", mode: 0o600 })
  save(stage)
}

function usesGitHubProof(proof: Proof, version: string, verifyProof: typeof verifyServerReleaseProof) {
  try { return verifyProof(proof, { version }) }
  catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "发布签名无效") }
}

export async function createGitHubStage(kind: Kind, version: string, proof: Proof, verifyProof = verifyServerReleaseProof) {
  const verified = usesGitHubProof(proof, version, verifyProof)
  const { manifest, digest } = verified
  allowStage(kind)
  const asset = kind === "server" ? manifest.assets.source : manifest.assets.agent
  if (kind === "agent") agentCompatibility(version, manifest.compatibility.minServerVersion)
  else {
    if (compareGitHubVersions(version, runningServerVersion()) <= 0) throw new Error("目标版本不是可信的新版本")
    if (compareGitHubVersions(runningServerVersion(), manifest.compatibility.minServerVersion) < 0) throw new Error("当前服务端低于升级所需版本")
  }
  pinReleaseDigest(pins, verified)
  const stage: GitHubStage = { id: randomUUID(), kind, version, schemaVersion: 5, manifestDigest: digest, proof,
    sizeBytes: asset.sizeBytes, sha256: asset.sha256, fileName: asset.fileName, offset: 0, phase: "uploading",
    publishedAt: new Date().toISOString() }
  persistNewStage(stage)
  return publicGitHubStage(stage)
}

export async function createStage(kind: Kind, version: string, sequence: number, readIndex = getReleaseIndex) {
  allowStage(kind)
  const latest = await readIndex(true)
  const { index, stale } = await readIndex(true, sequence)
  if (stale || latest.stale || index.schemaVersion !== 4 || index.releases.server.version !== version ||
      latest.index.releases.server.version !== version) {
    throw new Error("目标不是有效的 GitHub 服务端发布")
  }
  const asset = entryFor(kind, index.releases.server)
  const currentAsset = entryFor(kind, latest.index.releases.server)
  if (!asset || !currentAsset || asset.sha256 !== currentAsset.sha256 || asset.sizeBytes !== currentAsset.sizeBytes) {
    throw new Error("推荐制品已变化，请重新检查并确认")
  }
  if (kind === "agent") agentCompatibility(version, index.releases.server.minServerVersion)
  const id = randomUUID()
  const stage: Stage = { id, kind, version, sequence: index.sequence, feed: "recommended",
    sizeBytes: asset.sizeBytes, sha256: asset.sha256, fileName: asset.fileName,
    offset: 0, phase: "uploading", publishedAt: index.releases.server.publishedAt }
  persistNewStage(stage)
  return stage
}
export function getStage(id: string) { return publicStage(read(id)) }
export async function appendStage(id: string, offset: number, input: Readable, length: number) {
  const stage = read(id)
  if (stage.phase !== "uploading" || offset !== stage.offset || length < 1 || length > maxChunk ||
      offset + length > stage.sizeBytes || busy.has(id)) throw new Error("分块位置、大小或会话状态无效")
  busy.add(id)
  let received = 0
  try {
    const output = fs.createWriteStream(file(id), { flags: "r+", start: offset })
    await pipeline(input, new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        callback(received <= length ? null : new Error("上传分块超过声明大小"), chunk)
      },
    }), output)
    if (received !== length) throw new Error("上传分块未完整接收")
    stage.offset += received
    save(stage)
    return publicStage(stage)
  } catch (error) {
    fs.truncateSync(file(id), offset)
    throw error
  } finally { busy.delete(id) }
}
export async function commitStage(id: string, panelVersion: string, readIndex = getReleaseIndex, verifyProof = verifyServerReleaseProof) {
  const stage = read(id)
  if (stage.phase === "ready") return publicStage(stage)
  if (stage.phase !== "uploading" || busy.has(id) || stage.offset !== stage.sizeBytes) {
    throw new Error("会话尚未完整传输或已提交")
  }
  busy.add(id)
  try {
    const artifact = { version: stage.version, fileName: stage.fileName, sha256: stage.sha256,
      sizeBytes: stage.sizeBytes, rid: "win-x64" as const, publishedAt: stage.publishedAt }
    if (stage.schemaVersion === 5) {
      const verified = usesGitHubProof(stage.proof, stage.version, verifyProof)
      const { manifest, digest } = verified
      const asset = stage.kind === "server" ? manifest.assets.source : manifest.assets.agent
      if (digest !== stage.manifestDigest || asset.fileName !== stage.fileName || asset.sha256 !== stage.sha256 || asset.sizeBytes !== stage.sizeBytes) {
        throw new Error("签名发布清单与上传会话不匹配")
      }
      pinReleaseDigest(pins, verified)
      if (compareGitHubVersions(panelVersion, manifest.compatibility.minPanelVersion) < 0) throw new Error("请先升级面板")
      await verifyPayload(id, stage)
      if (stage.kind === "agent") {
        agentCompatibility(stage.version, manifest.compatibility.minServerVersion)
        publishAgentArtifact(file(id), { ...artifact, schemaVersion: 5, manifestDigest: digest,
          minServerVersion: manifest.compatibility.minServerVersion,
          restricted: manifest.channel === "alpha" || manifest.access === "key" })
      } else requestGitHubServerUpdate(id, panelVersion, stage.proof, verified)
    } else {
      const { index, stale } = await readIndex(true)
      const asset = entryFor(stage.kind, index.releases.server)
      if (stale || index.schemaVersion !== 4 || stage.feed !== "recommended" ||
          index.sequence < stage.sequence || index.releases.server.version !== stage.version ||
          !asset || asset.sha256 !== stage.sha256 || asset.sizeBytes !== stage.sizeBytes || asset.fileName !== stage.fileName) {
        throw new Error("发布清单与上传会话不匹配")
      }
      await verifyPayload(id, stage)
      if (stage.kind === "agent") {
        agentCompatibility(stage.version, index.releases.server.minServerVersion)
        publishAgentArtifact(file(id), artifact)
      } else await requestServerUpdate(stage.version, panelVersion, id, stage.sequence)
    }
    stage.phase = "ready"
    save(stage)
    return publicStage(stage)
  } finally { busy.delete(id) }
}

async function verifyPayload(id: string, stage: BaseStage) {
  const hash = createHash("sha256")
  for await (const chunk of fs.createReadStream(file(id))) hash.update(chunk)
  if (hash.digest("hex") !== stage.sha256 || fs.statSync(file(id)).size !== stage.sizeBytes) {
    throw new Error("上传制品哈希或大小不匹配")
  }
}
