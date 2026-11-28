import { randomBytes, randomUUID } from "node:crypto"
import { HttpError } from "../../lib/http"
import { getEffectiveSettings, mergeSettings, type AppSettings, type EmailSettings } from "../settings"
import { MailDeliveryError, type MailMessage, type MailNotice, type OAuthProvider } from "./contracts"
import type { MailConfig } from "./config"
import {
  exchangeOAuthCode, getOAuthAccessToken, getOAuthAuthorizationUrl, type OAuthApp,
  type OAuthCredential, type OAuthProof,
} from "./oauth"
import { deliverOAuth, deliverSmtp, type SmtpChannel } from "./transport"
import {
  isRecord, mailSettingsTransaction, migrateLegacyMail, openMailSecret,
  readMailState, sealMailSecret, writeMailState, type MailBinding, type MailState,
} from "./store"

const PROVIDERS = ["gmail", "outlook"] as const
const ATTEMPT_TTL_MS = 10 * 60_000
const TEST_COOLDOWN_MS = 30_000
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/u

type MailAdapters = {
  authorizationUrl: typeof getOAuthAuthorizationUrl
  exchangeCode: typeof exchangeOAuthCode
  accessToken: typeof getOAuthAccessToken
  smtp: typeof deliverSmtp
  oauth: typeof deliverOAuth
}

const defaultAdapters: MailAdapters = {
  authorizationUrl: getOAuthAuthorizationUrl, exchangeCode: exchangeOAuthCode,
  accessToken: getOAuthAccessToken, smtp: deliverSmtp, oauth: deliverOAuth,
}

type AttemptState = "pending" | "connected" | "canceled" | "failed" | "expired"
type MailAttempt = OAuthProof & {
  id: string
  provider: OAuthProvider
  expiresAt: number
  stateLabel: AttemptState
  handling: boolean
  message: string | null
}
type MailPolicy = { revision: string; enabledAt: number }

type ReadyChannel = {
  mode: "smtp"; channel: SmtpChannel
} | {
  mode: OAuthProvider; app: OAuthApp; binding: MailBinding; credential: OAuthCredential
}

function smtpIdentity(email: EmailSettings): string {
  return JSON.stringify([email.host.trim().toLowerCase(), email.port, email.encryption, email.username.trim()])
}

function isAddress(value: string): boolean {
  return EMAIL_RE.test(value) && value.length <= 320 && !/[\x00-\x1f\x7f]/.test(value)
}

function mailErrorResponse(error: unknown): HttpError {
  if (error instanceof MailDeliveryError) {
    if (error.kind === "reauthorize") return new HttpError(409, "邮箱授权已失效，请重新授权", { code: "MAIL_REAUTHORIZE" })
    if (error.code === "configuration") return new HttpError(400, "请先保存有效的发信配置和收件人", { code: "MAIL_CONFIG_INVALID" })
    if (error.code === "configuration_changed") return new HttpError(409, "邮件配置已变更，请重新测试", { code: "MAIL_CONFIG_CHANGED" })
    if (error.kind === "transient") return new HttpError(503, "邮件渠道暂未受理，请稍后再试", { code: "MAIL_TEMPORARY_FAILURE" })
    if (error.kind === "permanent") return new HttpError(502, "邮件渠道未受理，请检查账号、发件权限或 SMTP 配置", { code: "MAIL_DELIVERY_FAILED" })
  }
  return new HttpError(502, "未能确认邮件渠道是否受理，请先检查收件箱再试", { code: "MAIL_OUTCOME_UNKNOWN" })
}

export function createMailManager({
  config,
  adapters = defaultAdapters,
  clock = Date.now,
}: {
  config: MailConfig
  adapters?: MailAdapters
  clock?: () => number
}) {
  const attempts = new Map<string, MailAttempt>()
  const refreshes = new Map<string, Promise<string>>()
  let lastTestAt: number | null = null

  function requireKey(): Buffer {
    if (!config.key) throw new HttpError(503, "控制服务端尚未配置邮件加密密钥")
    return config.key
  }

  function requireConnectTransport(secure: boolean): void {
    if (!secure) throw new HttpError(403, "请通过 HTTPS 或同机回环配置邮件")
    requireKey()
  }

  function initialized(): MailState {
    migrateLegacyMail(requireKey())
    const state = readMailState()
    if (!state) throw new HttpError(503, "邮件存储未初始化")
    return state
  }

  function settings(): AppSettings {
    const effective = getEffectiveSettings()
    return {
      ...effective,
      email: {
        ...effective.email,
        password: "",
        enabled: getPolicy() !== null,
      },
    }
  }

  function credentialFor(provider: OAuthProvider, binding: MailBinding | undefined): OAuthCredential | null {
    const app = config.oauth[provider]
    if (!app || !binding || binding.needsAuth || binding.clientId !== app.clientId) return null
    const plain = openMailSecret(config.key, provider, binding.sealed)
    if (!plain) return null
    try {
      const value: unknown = JSON.parse(plain)
      if (isRecord(value) && typeof value.tokenCache === "string" && value.tokenCache) {
        const account = typeof value.account === "string" && isAddress(value.account) ? value.account : null
        return { account, tokenCache: value.tokenCache }
      }
    } catch { /* 损坏的授权只要求重新授权，不回退或覆盖凭据。 */ }
    return null
  }

  function channelFor(email: EmailSettings, state: MailState): ReadyChannel {
    if (!isAddress(email.to.trim())) throw new MailDeliveryError("permanent", "configuration")
    if (email.mode === "smtp") {
      const { encryption, port } = email
      const host = email.host.trim()
      const username = email.username.trim()
      const password = openMailSecret(config.key, "smtp", state.smtp)
      const from = email.from.trim()
      if (!host || /[\x00-\x20\x7f]/.test(host) || !username || /[\x00-\x1f\x7f]/.test(username) ||
          !password || !isAddress(from) || (encryption !== "ssl" && encryption !== "tls")) {
        throw new MailDeliveryError("permanent", "configuration")
      }
      return { mode: "smtp", channel: { host, port, encryption, username, password, from } }
    }
    const app = config.oauth[email.mode]
    const binding = state.bindings[email.mode]
    const credential = credentialFor(email.mode, binding)
    if (!app || !binding || !credential) throw new MailDeliveryError("reauthorize", "mail_binding_required")
    return { mode: email.mode, app, binding, credential }
  }

  function updateSettings(patch: Record<string, unknown>, secure: boolean): AppSettings {
    if (!Object.prototype.hasOwnProperty.call(patch, "email")) {
      mergeSettings(patch)
      return settings()
    }
    if (!isRecord(patch.email)) throw new HttpError(400, "设置分组 email 必须是对象")
    const incoming = patch.email
    const { email: _email, ...other } = patch
    const before = settings().email
    const previousValues: Record<string, unknown> = before
    const changed = Object.entries(incoming).some(([key, value]) =>
      key === "password" ? value !== "" : previousValues[key] !== value)
    if (!changed) {
      mergeSettings(other)
      return settings()
    }

    requireConnectTransport(secure)
    initialized()
    const { password, ...emailFields } = incoming
    if (password !== undefined && (typeof password !== "string" || password.length > 1024 || /[\x00\r\n]/.test(password))) {
      throw new HttpError(400, "SMTP 密码或授权码格式无效")
    }
    mailSettingsTransaction(() => {
      const state = readMailState()!
      let updated = mergeSettings({ ...other, email: emailFields }).email
      const identityChanged = smtpIdentity(before) !== smtpIdentity(updated)
      if (identityChanged && state.smtp && !password) {
        throw new HttpError(400, "更换 SMTP 主机、端口、加密或用户名后，请重新输入密码或授权码")
      }
      if (password) state.smtp = sealMailSecret(requireKey(), "smtp", password as string)
      const senderChanged = before.mode !== updated.mode ||
        before.to.trim() !== updated.to.trim() ||
        (updated.mode === "smtp" && (identityChanged || before.from.trim() !== updated.from.trim() || Boolean(password)))

      // 已启用时换渠道/收件人必须重新确认，不把队列投递给新的收件人。
      if (updated.enabled && ((before.enabled && senderChanged) || (!before.enabled && incoming.enabled !== true))) {
        updated = mergeSettings({ email: { enabled: false } }).email
      }
      if (updated.enabled) {
        try { channelFor(updated, state) } catch (error) { throw mailErrorResponse(error) }
      }
      if (before.enabled !== updated.enabled || senderChanged) {
        state.revision = randomUUID()
        state.enabledAt = updated.enabled ? clock() : null
      }
      writeMailState(state)
    })
    return settings()
  }

  function pruneAttempts(): void {
    const at = clock()
    for (const [id, attempt] of attempts) {
      if (at > attempt.expiresAt + ATTEMPT_TTL_MS) attempts.delete(id)
      else if (at >= attempt.expiresAt && attempt.stateLabel === "pending") {
        attempt.stateLabel = "expired"
        attempt.message = "授权已过期，请重新开始"
      }
    }
  }

  function status(secure: boolean, attemptId?: string) {
    pruneAttempts()
    const configurable = Boolean(secure && config.key)
    const state = configurable ? readMailState() : null
    const providerStatus = (provider: OAuthProvider) => {
      const available = Boolean(configurable && config.oauth[provider])
      const binding = state?.bindings[provider]
      const credential = available ? credentialFor(provider, binding) : null
      return {
        available,
        state: credential ? "connected" as const : binding ? "reauthorize" as const : "disconnected" as const,
        account: credential?.account ?? null,
      }
    }
    const attempt = configurable && attemptId ? attempts.get(attemptId) : null
    return {
      configurable,
      reason: !secure ? "请通过 HTTPS 或同机回环配置邮件" :
        !config.key ? "控制服务端尚未配置邮件加密密钥" : null,
      hasPassword: Boolean(state && openMailSecret(config.key, "smtp", state.smtp)),
      providers: { gmail: providerStatus("gmail"), outlook: providerStatus("outlook") },
      attempt: attempt ? { id: attempt.id, state: attempt.stateLabel, message: attempt.message } : null,
    }
  }

  function cancelPending(provider: OAuthProvider): void {
    for (const attempt of attempts.values()) {
      if (attempt.provider === provider && attempt.stateLabel === "pending") {
        attempt.stateLabel = "canceled"
        attempt.message = "授权已取消"
      }
    }
  }

  async function startAuthorization(provider: OAuthProvider) {
    initialized()
    const app = config.oauth[provider]
    if (!app) throw new HttpError(409, "部署管理员尚未配置该邮箱的 OAuth 应用")
    pruneAttempts()
    cancelPending(provider)
    if (attempts.size >= 32) {
      const finished = [...attempts.values()].find((item) => item.stateLabel !== "pending")
      if (finished) attempts.delete(finished.id)
    }
    const attempt: MailAttempt = {
      id: randomUUID(), provider, state: randomBytes(32).toString("base64url"),
      verifier: randomBytes(48).toString("base64url"), nonce: randomBytes(32).toString("base64url"),
      expiresAt: clock() + ATTEMPT_TTL_MS, stateLabel: "pending", handling: false, message: null,
    }
    attempts.set(attempt.id, attempt)
    try {
      const authorizationUrl = await adapters.authorizationUrl(provider, app, attempt)
      return { attemptId: attempt.id, authorizationUrl }
    } catch {
      attempts.delete(attempt.id)
      throw new HttpError(502, "未能发起邮箱授权，请检查 OAuth 应用配置")
    }
  }

  function invalidateDeliveryIfSelected(state: MailState, provider: OAuthProvider): void {
    const email = getEffectiveSettings().email
    if (email.mode !== provider) return
    if (email.enabled) mergeSettings({ email: { enabled: false } })
    state.revision = randomUUID()
    state.enabledAt = null
  }

  async function finishAuthorization(provider: OAuthProvider, input: { state: string; code?: string; error?: string }):
    Promise<"connected" | "canceled" | "failed" | "invalid"> {
    pruneAttempts()
    const attempt = [...attempts.values()].find((item) => item.provider === provider && item.state === input.state)
    const app = config.oauth[provider]
    if (!app || !config.key || !attempt || attempt.stateLabel !== "pending" || attempt.handling) return "invalid"
    attempt.handling = true
    if (input.error || !input.code) {
      attempt.stateLabel = input.error === "access_denied" ? "canceled" : "failed"
      attempt.message = attempt.stateLabel === "canceled" ? "未同意授权" : "邮箱授权未完成"
      return attempt.stateLabel
    }
    try {
      const credential = await adapters.exchangeCode(provider, app, attempt, input.code)
      pruneAttempts()
      if (attempt.stateLabel !== "pending" || !attempts.has(attempt.id)) return "invalid"
      mailSettingsTransaction(() => {
        const state = readMailState()!
        state.bindings[provider] = {
          id: randomUUID(), clientId: app.clientId,
          sealed: sealMailSecret(requireKey(), provider, JSON.stringify(credential)), needsAuth: false,
        }
        invalidateDeliveryIfSelected(state, provider)
        writeMailState(state)
      })
      attempt.stateLabel = "connected"
      return "connected"
    } catch {
      if (attempt.stateLabel !== "pending") return "invalid"
      attempt.stateLabel = "failed"
      attempt.message = "邮箱授权失败，请核对供应商配置后重试"
      return "failed"
    }
  }

  function disconnect(provider: OAuthProvider): void {
    initialized()
    cancelPending(provider)
    mailSettingsTransaction(() => {
      const state = readMailState()!
      if (!state.bindings[provider]) return
      delete state.bindings[provider]
      invalidateDeliveryIfSelected(state, provider)
      writeMailState(state)
    })
  }

  function markReauthorize(provider: OAuthProvider, binding: MailBinding): void {
    mailSettingsTransaction(() => {
      const state = readMailState()
      const current = state?.bindings[provider]
      if (!state || !current || current.id !== binding.id) return
      current.needsAuth = true
      invalidateDeliveryIfSelected(state, provider)
      writeMailState(state)
    })
  }

  async function accessToken(ready: Exclude<ReadyChannel, { mode: "smtp" }>): Promise<string> {
    const { mode, app, binding, credential } = ready
    const pending = refreshes.get(binding.id)
    if (pending) return pending
    const refresh = (async () => {
      const result = await adapters.accessToken(mode, app, credential)
      const state = readMailState()
      const current = state?.bindings[mode]
      if (!state || !current || current.id !== binding.id || current.needsAuth) {
        throw new MailDeliveryError("permanent", "configuration_changed")
      }
      if (result.credential.tokenCache !== credential.tokenCache || result.credential.account !== credential.account) {
        current.sealed = sealMailSecret(requireKey(), mode, JSON.stringify(result.credential))
        writeMailState(state)
      }
      return result.accessToken
    })()
    refreshes.set(binding.id, refresh)
    try { return await refresh } finally { refreshes.delete(binding.id) }
  }

  async function deliver(ready: ReadyChannel, message: MailMessage, revision: string): Promise<void> {
    const assertCurrent = () => {
      if (readMailState()?.revision !== revision) throw new MailDeliveryError("permanent", "configuration_changed")
    }
    if (ready.mode === "smtp") {
      await adapters.smtp(ready.channel, message, { allowedPrivateHosts: config.allowedPrivateHosts, assertCurrent })
      return
    }
    try {
      const token = await accessToken(ready)
      assertCurrent()
      await adapters.oauth(ready.mode, ready.credential.account, token, message, assertCurrent)
    } catch (error) {
      if (error instanceof MailDeliveryError && error.kind === "reauthorize") markReauthorize(ready.mode, ready.binding)
      throw error
    }
  }

  async function testSend(): Promise<{ status: "accepted" }> {
    const state = initialized()
    const email = settings().email
    try {
      const ready = channelFor(email, state)
      const now = clock()
      if (lastTestAt != null && now - lastTestAt < TEST_COOLDOWN_MS) {
        throw new HttpError(429, "测试发送过于频繁，请稍后再试")
      }
      lastTestAt = now
      await deliver(ready, {
        to: email.to.trim(),
        subject: "Nacho 测试邮件",
        text: "这是一封 Nacho 测试邮件。如果你收到它，当前渠道可以投递邮件。",
      }, state.revision)
      return { status: "accepted" }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw mailErrorResponse(error)
    }
  }

  function getPolicy(): MailPolicy | null {
    if (!config.key) return null
    const state = readMailState()
    const email = getEffectiveSettings().email
    if (state?.enabledAt == null || !email.enabled) return null
    try { channelFor(email, state) } catch { return null }
    return { revision: state.revision, enabledAt: state.enabledAt }
  }

  async function sendNotice(notice: MailNotice, policy: MailPolicy): Promise<void> {
    const state = readMailState()
    if (!state || getPolicy()?.revision !== policy.revision) {
      throw new MailDeliveryError("permanent", "configuration_changed")
    }
    const email = getEffectiveSettings().email
    await deliver(channelFor(email, state), { to: email.to.trim(), subject: notice.subject, text: notice.text }, policy.revision)
  }

  return {
    migrateLegacy: () => migrateLegacyMail(config.key), requireConnectTransport, settings, status, updateSettings,
    testSend, startAuthorization, finishAuthorization, disconnect, getPolicy, sendNotice,
  }
}
