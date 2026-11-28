import fs from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { config } from "../config"
import { agentArtifactVersion, syncAgentRelease } from "./agent-release-sync"
import * as clients from "./clients"
import { compareReleaseVersions, getReleaseIndex, type UpdateChannel } from "./release-index"
import { compareVersions as compareGitHubVersions } from "./release-manifest.cjs"
import { verifyServerReleaseProof } from "./release-proof.cjs"
import { resolveUpdateOrigin } from "./settings"

const packageInfo = JSON.parse(fs.readFileSync(path.join(config.rootDir, "package.json"), "utf8")) as { version: string }
const compatibility = JSON.parse(fs.readFileSync(path.join(config.rootDir, "deploy", "compatibility.json"), "utf8")) as {
  apiVersion: number
  minPanelVersion: string
  minAgentVersion: string
  features: Record<string, string>
  routes: Array<{ prefix: string; methods: string[]; minPanelVersion: string }>
}
const requestPath = path.join(path.dirname(config.databasePath), "update-requests", "request.json")
const lockPath = path.join(path.dirname(config.databasePath), "update-requests", ".pending")
const statusPath = path.join(path.dirname(config.databasePath), "update-status", "status.json")
const executorPath = "/etc/systemd/system/control-server-updater.path"

export function runningServerVersion() { return packageInfo.version }

function executorProtocol() {
  try {
    const source = fs.readFileSync("/usr/local/lib/nacho-updater/execute-update.mjs", "utf8")
    if (source.includes("NACHO_RELEASE_PROTOCOL = 5")) return 5
    return source.includes("schemaVersion === 4") ? 4 : 3
  } catch { return null }
}

export function runtimeInfo() {
  let status: unknown = null
  try { status = JSON.parse(fs.readFileSync(statusPath, "utf8")) } catch { /* 尚未升级 */ }
  if (fs.existsSync(lockPath) && (!status || (typeof status === "object" &&
      status !== null && ["healthy", "failed"].includes((status as { phase?: string }).phase || "")))) {
    status = { phase: "queued", version: null, at: new Date().toISOString() }
  }
  const updateSource = resolveUpdateOrigin()
  return {
    version: packageInfo.version,
    apiVersion: compatibility.apiVersion,
    minPanelVersion: compatibility.minPanelVersion,
    minAgentVersion: compatibility.minAgentVersion,
    capabilities: {
      agentUpdates: true,
      productUpdates: true,
      productUpdatesV5: true,
      updateSourceManagement: true,
      featureMinimums: compatibility.features,
    },
    agentArtifactVersion: agentArtifactVersion(),
    updateExecutor: process.platform === "linux" && fs.existsSync(executorPath),
    updateStatus: status,
    updateMode: "recommended",
    updateSourceConfigured: updateSource.origin !== null,
    updateSource: updateSource.origin,
    updateSourceOrigin: updateSource.source,
    updateExecutorProtocol: executorProtocol(),
  }
}

export function operationCompatibility(method: string, requestPath: string, panelVersion: string | undefined): string | null {
  const route = compatibility.routes.find((item) => item.methods.includes(method.toUpperCase()) &&
    (requestPath === item.prefix || requestPath.startsWith(`${item.prefix}/`)))
  if (!route) return null
  try {
    if (panelVersion && compareReleaseVersions(panelVersion, route.minPanelVersion) >= 0) return null
  } catch { /* 无效版本不能绕过能力门槛 */ }
  return route.minPanelVersion
}

export async function availableUpdates() {
  const releases = await getReleaseIndex()
  return { ...runtimeInfo(), ...releases }
}
export async function changeUpdateChannel(_channel: UpdateChannel) {
  throw new Error("更新类型由更新服务器决定，请安装支持统一推荐更新的面板")
}

export async function requestServerUpdate(version: string, panelVersion: string, stageId?: string, sequence?: number) {
  assertExecutor()
  const latest = await getReleaseIndex(true)
  const { index, stale } = sequence === undefined ? latest : await getReleaseIndex(true, sequence)
  if (stale || latest.stale) throw new Error("离线缓存不可用于升级")
  const target = index.releases.server
  if (latest.index.releases.server.version !== version || latest.index.releases.server.sha256 !== target.sha256) {
    throw new Error("服务端推荐版本已变化，请重新检查并确认")
  }
  if ((index.schemaVersion === 3 || index.schemaVersion === 4) && !stageId) throw new Error("须先通过面板传输完整服务端源码")
  if (index.schemaVersion === 4 && (executorProtocol() ?? 0) < 4) throw new Error("独立升级执行器需要迁移至推荐索引协议")
  if (target.version !== version || compareReleaseVersions(version, packageInfo.version) <= 0) throw new Error("目标版本不是可信的新版本")
  if (target.minPanelVersion && compareReleaseVersions(panelVersion, target.minPanelVersion) < 0) throw new Error("请先升级面板再升级服务端")
  if (target.minAgentVersion) assertAgentCompatibility(target.minAgentVersion)
  return queueServerUpdate({ version, sequence: index.sequence, feed: "recommended", stageId, requestedAt: new Date().toISOString() })
}

function assertAgentCompatibility(minAgentVersion: string, compare = compareReleaseVersions) {
  const incompatible = clients.listClients().filter((client) => client.status !== "unregistered" && client.os === "Windows")
    .filter((client) => {
      try { return compare(client.version, minAgentVersion) < 0 }
      catch { return true }
    })
  if (incompatible.length) throw new Error(`存在 ${incompatible.length} 台 Agent 不兼容目标服务端，请先手动更新`)
}

function assertExecutor() {
  if (process.platform !== "linux") throw new Error("Windows 本机服务请使用面板本机管理器升级")
  if (!fs.existsSync(executorPath)) throw new Error("尚未安装独立升级执行器")
}

export function requestGitHubServerUpdate(stageId: string, panelVersion: string, proof: Parameters<typeof verifyServerReleaseProof>[0],
  verified: ReturnType<typeof verifyServerReleaseProof>) {
  assertExecutor()
  if (executorProtocol() !== 5) throw new Error("独立升级执行器需要先迁移至 GitHub v5 协议")
  const { manifest, digest } = verified
  if (compareGitHubVersions(manifest.version, packageInfo.version) <= 0) throw new Error("目标版本不是可信的新版本")
  if (compareGitHubVersions(packageInfo.version, manifest.compatibility.minServerVersion) < 0) throw new Error("当前服务端低于升级所需版本")
  if (compareGitHubVersions(panelVersion, manifest.compatibility.minPanelVersion) < 0) throw new Error("请先升级面板再升级服务端")
  assertAgentCompatibility(manifest.compatibility.minAgentVersion, compareGitHubVersions)
  return queueServerUpdate({ schemaVersion: 5, version: manifest.version, stageId, panelVersion, proof,
    manifestDigest: digest, requestedAt: new Date().toISOString() })
}

function queueServerUpdate<T extends object>(request: T): T {
  fs.mkdirSync(path.dirname(requestPath), { recursive: true })
  try { fs.mkdirSync(lockPath) } catch { throw new Error("服务端升级已经在执行") }
  const temporary = `${requestPath}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(request), { flag: "wx", mode: 0o600 })
    fs.renameSync(temporary, requestPath)
  } catch (error) {
    fs.rmSync(temporary, { force: true })
    fs.rmdirSync(lockPath)
    throw error
  }
  return request
}

export { syncAgentRelease }
