import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { config } from "../config"
import { compareVersions } from "./release-manifest.cjs"

export type AgentRelease = {
  version: string; fileName: string; sha256: string; rid: "win-x64"; sizeBytes: number; publishedAt: string
  schemaVersion?: 5; manifestDigest?: string; minServerVersion?: string; restricted?: boolean
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const FILE_NAME = /^[a-zA-Z0-9._-]+\.exe$/
const SHA256 = /^[a-f0-9]{64}$/
export const publicAgentDirectory = path.join(config.artifactsPath, "windows")
const v5Directory = path.join(config.artifactsPath, "agent-product-updates")
const restrictedDirectory = path.join(v5Directory, "restricted")
const publicLatest = path.join(publicAgentDirectory, "latest.json")
const v5Latest = path.join(v5Directory, "latest.json")

export class ReleaseManifestError extends Error {}

function readManifest(file: string): AgentRelease {
  let raw: unknown
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")) }
  catch (error) { throw new ReleaseManifestError(`latest.json is missing or invalid: ${String(error)}`) }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ReleaseManifestError("latest.json must contain an object")
  const value = raw as Record<string, unknown>
  if (typeof value.version !== "string" || !VERSION.test(value.version)) throw new ReleaseManifestError("release version must be strict x.y.z")
  if (typeof value.fileName !== "string" || !FILE_NAME.test(value.fileName) || path.basename(value.fileName) !== value.fileName)
    throw new ReleaseManifestError("release fileName is invalid")
  if (value.rid !== "win-x64") throw new ReleaseManifestError("release rid must be win-x64")
  if (typeof value.sha256 !== "string" || !SHA256.test(value.sha256)) throw new ReleaseManifestError("release sha256 is invalid")
  if (!Number.isSafeInteger(value.sizeBytes) || Number(value.sizeBytes) <= 0) throw new ReleaseManifestError("release sizeBytes is invalid")
  if (typeof value.publishedAt !== "string" || !value.publishedAt.endsWith("Z") || Number.isNaN(Date.parse(value.publishedAt)))
    throw new ReleaseManifestError("release publishedAt must be a UTC timestamp")
  if (value.schemaVersion === 5 && (value.fileName !== `nacho-agent-${value.version}-win-x64.exe` ||
      typeof value.manifestDigest !== "string" || !SHA256.test(value.manifestDigest) ||
      typeof value.minServerVersion !== "string" || !VERSION.test(value.minServerVersion) || typeof value.restricted !== "boolean")) {
    throw new ReleaseManifestError("v5 release metadata is invalid")
  }
  return value as AgentRelease
}

function latestManifest() {
  if (!hasGitHubAgentRelease()) return readManifest(publicLatest)
  const staged = readManifest(v5Latest)
  if (staged.schemaVersion !== 5) throw new ReleaseManifestError("v5 latest.json has an incompatible schema")
  if (fs.existsSync(publicLatest)) {
    const publicRelease = readManifest(publicLatest)
    if (compareVersions(publicRelease.version, staged.version) > 0) return publicRelease
  }
  return staged
}

export function localAgentReleaseVersion() {
  try { return latestManifest().version } catch { return null }
}

export function hasGitHubAgentRelease() { return fs.existsSync(v5Latest) }

function checkFile(file: string, { sizeBytes, sha256 }: Pick<AgentRelease, "sizeBytes" | "sha256">) {
  let fd: number
  try { fd = fs.openSync(file, "r") }
  catch (error) { throw new ReleaseManifestError(`release artifact is missing: ${String(error)}`) }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size !== sizeBytes) throw new ReleaseManifestError("release artifact size does not match latest.json")
    const buffer = Buffer.allocUnsafe(256 * 1024)
    const hash = createHash("sha256")
    let total = 0
    while (total < sizeBytes) {
      const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, sizeBytes - total), null)
      if (read === 0) break
      total += read
      hash.update(buffer.subarray(0, read))
    }
    if (total !== sizeBytes || fs.fstatSync(fd).size !== sizeBytes || hash.digest("hex") !== sha256) {
      throw new ReleaseManifestError("release artifact sha256 does not match latest.json")
    }
  } finally { fs.closeSync(fd) }
}

export function readAgentRelease(): AgentRelease {
  const release = latestManifest()
  if (release.schemaVersion === 5) {
    const server = JSON.parse(fs.readFileSync(path.join(config.rootDir, "package.json"), "utf8")) as { version: string }
    if (compareVersions(server.version, release.minServerVersion) < 0) throw new ReleaseManifestError("需要先升级服务端才能提供此 Agent 版本")
  }
  checkFile(path.join(release.restricted ? restrictedDirectory : publicAgentDirectory, release.fileName), release)
  return release
}

function writeManifest(file: string, release: AgentRelease) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(release)}\n`, { flag: "wx", mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally { fs.rmSync(temporary, { force: true }) }
}

export function publishAgentArtifact(stagedFile: string, release: AgentRelease) {
  const current = localAgentReleaseVersion()
  if (current && compareVersions(release.version, current) < 0) throw new Error("Agent 制品版本不可倒退")
  const directory = release.restricted ? restrictedDirectory : publicAgentDirectory
  const destination = path.join(directory, release.fileName)
  const other = path.join(release.restricted ? publicAgentDirectory : restrictedDirectory, release.fileName)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  // 命令仅引用固定文件名；不得用同版本的新字节替换任一分发路径。
  for (const existing of [destination, other]) {
    if (!fs.existsSync(existing)) continue
    try { checkFile(existing, release) } catch { throw new Error("同版本 Agent 制品内容已变化") }
  }
  if (release.restricted && fs.existsSync(other)) throw new Error("已公开的同版本 Agent 制品不可改为受限分发")
  if (!fs.existsSync(destination)) {
    const temporary = `${destination}.${randomUUID()}.tmp`
    try {
      fs.copyFileSync(stagedFile, temporary, fs.constants.COPYFILE_EXCL)
      fs.renameSync(temporary, destination)
    } finally { fs.rmSync(temporary, { force: true }) }
  }
  if (release.restricted) writeManifest(`${destination}.json`, release)
  else writeManifest(publicLatest, release)
  if (release.schemaVersion === 5) {
    fs.mkdirSync(v5Directory, { recursive: true, mode: 0o700 })
    writeManifest(v5Latest, release)
  }
}

export function protectedAgentArtifact(filename: string) {
  if (!/^nacho-agent-\d+\.\d+\.\d+-win-x64\.exe$/.test(filename)) return null
  const file = path.join(restrictedDirectory, filename)
  try {
    const release = readManifest(`${file}.json`)
    if (release.schemaVersion === 5 && release.restricted && release.fileName === filename && fs.statSync(file).isFile()) {
      return { file, release }
    }
  } catch { /* 未登记或缺失的受限制品不可下载 */ }
  return null
}
