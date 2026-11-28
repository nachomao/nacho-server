import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto"
import { db } from "../../db"
import { getSettings, invalidateSettingsCache, saveSettings } from "../settings"
import type { OAuthProvider } from "./contracts"

const STORE_KEY = "email-delivery:v1"

export type MailBinding = {
  id: string
  clientId: string
  sealed: string
  needsAuth: boolean
}

export type MailState = {
  revision: string
  enabledAt: number | null
  smtp: string | null
  bindings: Partial<Record<OAuthProvider, MailBinding>>
}

export function readMailState(): MailState | null {
  const value = getSettings(STORE_KEY)
  if (!value || typeof value.revision !== "string" || !isRecord(value.bindings)) return null
  const bindings: MailState["bindings"] = {}
  for (const provider of ["gmail", "outlook"] as const) {
    const entry = value.bindings[provider]
    if (isRecord(entry) && typeof entry.id === "string" && typeof entry.clientId === "string" && typeof entry.sealed === "string") {
      bindings[provider] = { id: entry.id, clientId: entry.clientId, sealed: entry.sealed, needsAuth: entry.needsAuth === true }
    }
  }
  return {
    revision: value.revision,
    enabledAt: typeof value.enabledAt === "number" && Number.isFinite(value.enabledAt) ? value.enabledAt : null,
    smtp: typeof value.smtp === "string" ? value.smtp : null,
    bindings,
  }
}

export function writeMailState(value: MailState): void {
  saveSettings(value, STORE_KEY)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function mailSettingsTransaction<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (error) {
    db.exec("ROLLBACK")
    invalidateSettingsCache()
    throw error
  }
}

type SecretPurpose = "smtp" | OAuthProvider

function aad(purpose: SecretPurpose): Buffer {
  return Buffer.from("nacho-mail:v1:" + purpose)
}

export function sealMailSecret(key: Buffer, purpose: SecretPurpose, secret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(aad(purpose))
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()])
  return ["v1", iv, cipher.getAuthTag(), ciphertext]
    .map((part) => typeof part === "string" ? part : part.toString("base64url")).join(".")
}

export function openMailSecret(key: Buffer | null, purpose: SecretPurpose, sealed: string | null): string | null {
  if (!key || !sealed) return null
  const parts = sealed.split(".")
  if (parts.length !== 4 || parts[0] !== "v1") return null
  try {
    const iv = Buffer.from(parts[1], "base64url")
    const tag = Buffer.from(parts[2], "base64url")
    if (iv.length !== 12 || tag.length !== 16) return null
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 })
    decipher.setAAD(aad(purpose))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64url")), decipher.final()]).toString("utf8")
  } catch { return null }
}

/** 可重入升级：保留表单与其他设置；没有密钥时不删除旧密码，也不启用邮件。 */
export function migrateLegacyMail(key: Buffer | null): void {
  if (!key || readMailState()) return
  mailSettingsTransaction(() => {
    if (readMailState()) return
    const stored = getSettings() ?? {}
    const prior = isRecord(stored.email) ? stored.email : {}
    const { password, ...email } = prior
    const smtp = typeof password === "string" && password ? sealMailSecret(key, "smtp", password) : null
    saveSettings({ ...stored, email: { ...email, enabled: false } })
    writeMailState({ revision: randomUUID(), enabledAt: null, smtp, bindings: {} })
  })
}
