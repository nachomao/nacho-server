import fs from "node:fs"
import path from "node:path"
import { downloadFile } from "../lib/github-download.cjs"
import { prepareLinuxDownloadTool } from "./download-tools"
import { config } from "../config"
import { db } from "../db"
import { getReleaseIndex, compareReleaseVersions, type ReleaseEntry } from "./release-index"
import { hasGitHubAgentRelease, localAgentReleaseVersion, publishAgentArtifact, readAgentRelease } from "./agent-release-store"

let syncing: Promise<{ version: string; updated: boolean }> | null = null

export function agentArtifactVersion(): string | null { return localAgentReleaseVersion() }

async function install(entry: ReleaseEntry) {
  const directory = path.join(config.artifactsPath, "windows")
  fs.mkdirSync(directory, { recursive: true })
  const folder = fs.mkdtempSync(path.join(directory, ".legacy-"))
  try {
    const target = path.join(folder, entry.fileName)
    await downloadFile(entry.url, target, { sizeBytes: entry.sizeBytes, sha256: entry.sha256,
      timeoutMs: 15 * 60_000, onLog: console.info, prepareAria2: prepareLinuxDownloadTool })
    // 下载时可能已经提交 v5 制品，旧链路不能覆盖它。
    if (hasGitHubAgentRelease()) return false
    publishAgentArtifact(target, { version: entry.version, fileName: entry.fileName, sha256: entry.sha256,
      sizeBytes: entry.sizeBytes, publishedAt: entry.publishedAt, rid: "win-x64" })
    return true
  } finally { fs.rmSync(folder, { recursive: true, force: true }) }
}

/** 离线待执行的命令仍须能下载它们下发时指定的旧版本。 */
export function pruneUnusedAgentArtifacts() {
  const directory = path.join(config.artifactsPath, "windows")
  if (!fs.existsSync(directory)) return
  const current = JSON.parse(fs.readFileSync(path.join(directory, "latest.json"), "utf8")) as { fileName: string }
  const referenced = new Set<string>([current.fileName])
  const active = db.prepare("SELECT payload FROM commands WHERE type='update-agent' AND status IN ('pending','sent','running')").all() as Array<{ payload: string | null }>
  for (const row of active) {
    try {
      const name = (JSON.parse(row.payload || "{}") as { fileName?: string }).fileName
      if (name && /^nacho-agent-\d+\.\d+\.\d+-win-x64\.exe$/.test(name)) referenced.add(name)
    } catch { /* 坏命令不应使制品清理失败 */ }
  }
  for (const name of fs.readdirSync(directory)) {
    if (/^nacho-agent-\d+\.\d+\.\d+-win-x64\.exe$/.test(name) && !referenced.has(name)) {
      fs.rmSync(path.join(directory, name), { force: true })
    }
  }
}

export function syncAgentRelease(force = false): Promise<{ version: string; updated: boolean }> {
  if (hasGitHubAgentRelease()) return Promise.resolve().then(() => ({ version: readAgentRelease().version, updated: false }))
  // 新版安装默认只通过明确的 v5 上传更新；旧面板的显式接口仍可使用旧索引。
  if (!force && process.env.NACHO_LEGACY_AUTO_AGENT_UPDATES !== "1") {
    return Promise.resolve({ version: localAgentReleaseVersion() || "", updated: false })
  }
  if (syncing) return syncing
  syncing = (async () => {
    const { index, stale } = await getReleaseIndex(force)
    if (stale) throw new Error("发布索引离线缓存不可用于安装")
    const entry = index.releases.agent
    let current: string | null = null
    try { current = readAgentRelease().version } catch { /* 本地制品缺失或损坏时重新获取受信任版本 */ }
    // 双仓 GitHub 发布仅在管理员从面板明确准备 Agent 制品时传输，不在启动时自动下载。
    if ((index.schemaVersion === 3 || index.schemaVersion === 4) && !force) return { version: current || "", updated: false }
    if (current && compareReleaseVersions(entry.version, current) <= 0) {
      pruneUnusedAgentArtifacts()
      return { version: current, updated: false }
    }
    if (entry.minServerVersion) {
      const server = JSON.parse(fs.readFileSync(path.join(config.rootDir, "package.json"), "utf8")) as { version: string }
      if (compareReleaseVersions(server.version, entry.minServerVersion) < 0) throw new Error("需要先升级服务端才能提供此 Agent 版本")
    }
    if (!await install(entry)) return { version: readAgentRelease().version, updated: false }
    pruneUnusedAgentArtifacts()
    return { version: entry.version, updated: true }
  })().finally(() => { syncing = null })
  return syncing
}
