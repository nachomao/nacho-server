import { config } from "../config"
import { db } from "../db"
import type { Client, Command } from "../types"
import * as clients from "./clients"
import * as commands from "./commands"
import { readAgentRelease, type AgentRelease } from "./agent-release-store"

export { readAgentRelease, ReleaseManifestError, type AgentRelease } from "./agent-release-store"

export type UpdateSkipReason = "not-windows" | "already-current" | "newer-than-release" | "invalid-version" | "active-update" | "protected-download-unsupported"

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function compareVersions(left: string, right: string): number | null {
  const a = VERSION.exec(left)
  const b = VERSION.exec(right)
  if (!a || !b || [...a.slice(1), ...b.slice(1)].some((value) => !Number.isSafeInteger(Number(value)))) return null
  for (let i = 1; i <= 3; i++) {
    const difference = Number(a[i]) - Number(b[i])
    if (difference !== 0) return Math.sign(difference)
  }
  return 0
}

function parseResult(command: Command): Record<string, unknown> | null {
  if (!command.result) return null
  try {
    const result = JSON.parse(command.result)
    return result && typeof result === "object" ? result as Record<string, unknown> : null
  } catch {
    return null
  }
}

function activeUpdate(clientId: string): Command | null {
  const row = db.prepare(
    "SELECT * FROM commands WHERE client_id = ? AND type = 'update-agent' AND status IN ('pending','sent','running') ORDER BY created_at DESC LIMIT 1",
  ).get(clientId) as Parameters<typeof commands.mapCommandRow>[0] | undefined
  return row ? commands.mapCommandRow(row) : null
}

function latestUpdate(clientId: string): Command | null {
  const row = db.prepare(
    "SELECT * FROM commands WHERE client_id = ? AND type = 'update-agent' ORDER BY created_at DESC LIMIT 1",
  ).get(clientId) as Parameters<typeof commands.mapCommandRow>[0] | undefined
  return row ? commands.mapCommandRow(row) : null
}

export function skipReason(client: Client, release: AgentRelease, active = activeUpdate(client.id)): UpdateSkipReason | null {
  if (client.os !== "Windows") return "not-windows"
  if (active) return "active-update"
  const comparison = compareVersions(client.version, release.version)
  if (comparison === null) return "invalid-version"
  if (comparison === 0) return "already-current"
  if (comparison > 0) return "newer-than-release"
  if (release.restricted) {
    const minimum = compareVersions(client.version, config.protectedAgentMinVersion)
    if (minimum === null || minimum < 0) return "protected-download-unsupported"
  }
  return null
}

export function canDownloadProtectedRelease(clientId: string, release: AgentRelease) {
  const command = activeUpdate(clientId)
  return command?.payload.fileName === release.fileName && command.payload.targetVersion === release.version &&
    command.payload.sha256 === release.sha256 && command.payload.sizeBytes === release.sizeBytes
}

export function listAgentUpdates() {
  const release = readAgentRelease()
  return {
    release,
    clients: clients.listClients().filter((client) => client.os === "Windows").map((client) => {
      const active = activeUpdate(client.id)
      const command = active ?? latestUpdate(client.id)
      const result = command ? parseResult(command) : null
      return {
        ...clients.withRealtime(client),
        currentVersion: client.version,
        targetVersion: active?.payload.targetVersion ?? release.version,
        command,
        phase: typeof result?.phase === "string" ? result.phase : command?.status ?? null,
        skipReason: skipReason(client, release, active),
      }
    }),
  }
}

export function queueAgentUpdates(scope: "all" | "clients", clientIds: string[] = []) {
  const release = readAgentRelease()
  const requested = scope === "all" ? clients.listClients() : clientIds.map((id) => clients.getClient(id)).filter((item): item is Client => item !== null)
  const queued: Command[] = []
  const skipped: Array<{ clientId: string; reason: UpdateSkipReason | "not-found" }> = []
  if (scope === "clients") {
    for (const id of clientIds) if (!clients.getClient(id)) skipped.push({ clientId: id, reason: "not-found" })
  }
  for (const client of requested) {
    const reason = skipReason(client, release)
    if (reason) {
      skipped.push({ clientId: client.id, reason })
      continue
    }
    queued.push(commands.dispatchCommand({
      clientId: client.id,
      type: "update-agent",
      payload: {
        targetVersion: release.version,
        fileName: release.fileName,
        sha256: release.sha256,
        sizeBytes: release.sizeBytes,
      },
    }))
  }
  return { release, queued, skipped }
}
