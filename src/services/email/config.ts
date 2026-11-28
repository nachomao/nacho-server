import { isIP } from "node:net"
import { normalizeAddress } from "../../lib/client-ip"
import type { OAuthProvider } from "./contracts"

export type MailOAuthApp = { clientId: string; clientSecret: string; redirectUri: string }

export type MailConfig = {
  origin: URL | null
  key: Buffer | null
  trustedProxyIps: ReadonlySet<string>
  allowedPrivateHosts: readonly string[]
  oauth: Record<OAuthProvider, MailOAuthApp | null>
}

const callbackPaths = {
  gmail: "/api/email/oauth/gmail/callback",
  outlook: "/api/email/oauth/outlook/callback",
} as const

function isLoopback(value: string): boolean {
  return value === "localhost" || value === "::1" || (isIP(value) === 4 && value.startsWith("127."))
}

function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "")
}

function parseOrigin(value: string): URL | null {
  try {
    const url = new URL(value)
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null
    if (url.protocol === "http:" && isLoopback(hostname(url))) return url
    // Google 的远程回调使用已登记的域名，不接受裸地址。
    if (url.protocol === "https:" && !isIP(hostname(url)) && !isLoopback(hostname(url)) && hostname(url).includes(".")) return url
  } catch { /* 无效配置只关闭邮件设置。 */ }
  return null
}

function parseKey(raw: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(raw)) return null
  const bytes = Buffer.from(raw, "base64")
  return bytes.length === 32 && bytes.toString("base64") === raw ? bytes : null
}

export function parseMailConfig(env: NodeJS.ProcessEnv, port: number): MailConfig {
  const origin = parseOrigin(env.NACHO_MAIL_ORIGIN?.trim() || "http://localhost:" + port)
  const app = (provider: OAuthProvider): MailOAuthApp | null => {
    const prefix = "NACHO_MAIL_" + provider.toUpperCase()
    const clientId = env[prefix + "_CLIENT_ID"]?.trim()
    const clientSecret = env[prefix + "_CLIENT_SECRET"]?.trim()
    return origin && clientId && clientSecret
      ? { clientId, clientSecret, redirectUri: new URL(callbackPaths[provider], origin).toString() }
      : null
  }
  const trustedProxyIps = new Set((env.NACHO_MAIL_TRUSTED_PROXY_IPS ?? "").split(",")
    .map(normalizeAddress).filter((ip): ip is string => Boolean(ip) && isIP(ip!) !== 0))
  return {
    origin,
    key: parseKey(env.NACHO_MAIL_KEY?.trim() ?? ""),
    trustedProxyIps,
    allowedPrivateHosts: (env.NACHO_MAIL_SMTP_PRIVATE_HOSTS ?? "").split(",")
      .map((host) => host.trim().toLowerCase()).filter(Boolean),
    oauth: { gmail: app("gmail"), outlook: app("outlook") },
  }
}

export type MailRequestTransport = {
  peer?: string
  host?: string
  forwardedProto?: string
  hasForwarding?: boolean
  tls?: boolean
}

/** 不依赖 Express 的通用 TRUST_PROXY 开关；仅认可邮件指定反代的直连地址。 */
export function isMailRequestSecure(config: MailConfig, request: MailRequestTransport): boolean {
  if (!config.origin || !request.host || !/^[a-z0-9.:[\]-]+$/i.test(request.host)) return false
  const peer = normalizeAddress(request.peer)
  if (config.origin.protocol === "https:") {
    if (request.host.toLowerCase() !== config.origin.host) return false
    return request.tls === true ||
      (Boolean(peer) && config.trustedProxyIps.has(peer!) && request.forwardedProto === "https")
  }
  if (!peer || !isLoopback(peer) || request.hasForwarding || request.forwardedProto != null) return false
  try {
    return isLoopback(hostname(new URL("http://" + request.host)))
  } catch {
    return false
  }
}
