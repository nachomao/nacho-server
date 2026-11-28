import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { createTestWorkspace } from "./test-workspace"

const workspace = createTestWorkspace("nacho-email-settings")
workspace.applyEnv()
let db: typeof import("../db").db
let settings: typeof import("../services/settings")
let mail: typeof import("../services/email/manager")
let config: typeof import("../services/email/config")
let contracts: typeof import("../services/email/contracts")

before(async () => {
  const database = await import("../db")
  db = database.db
  database.initSchema()
  settings = await import("../services/settings")
  config = await import("../services/email/config")
  contracts = await import("../services/email/contracts")
  mail = await import("../services/email/manager")
})
beforeEach(() => {
  db.exec("DELETE FROM settings")
  settings.invalidateSettingsCache()
})
after(() => {
  db?.close()
  workspace.cleanup()
})

function fixture() {
  const choices = config.parseMailConfig({
    NACHO_MAIL_KEY: Buffer.alloc(32, 17).toString("base64"),
    NACHO_MAIL_GMAIL_CLIENT_ID: "gmail-test-id",
    NACHO_MAIL_GMAIL_CLIENT_SECRET: "gmail-test-client-secret",
    NACHO_MAIL_OUTLOOK_CLIENT_ID: "outlook-test-id",
    NACHO_MAIL_OUTLOOK_CLIENT_SECRET: "outlook-test-client-secret",
  }, 8443)
  const recorded: unknown[] = []
  let now = 10_000
  let revoked = false
  const adapters: Parameters<typeof mail.createMailManager>[0]["adapters"] = {
    authorizationUrl: async (provider, _app, proof) => {
      const url = new URL("https://accounts.example/" + provider)
      url.searchParams.set("state", proof.state)
      return url.toString()
    },
    exchangeCode: async (provider, _app, proof, code) => {
      assert.ok(proof.verifier)
      assert.ok(proof.nonce)
      return { account: provider + "@example.test", tokenCache: "oauth-fixture-" + code }
    },
    accessToken: async (_provider, _app, credential) => {
      if (revoked) throw new contracts.MailDeliveryError("reauthorize", "revoked")
      recorded.push({ cache: credential.tokenCache })
      return { accessToken: "fixture-access", credential: { ...credential, tokenCache: "fixture-rotated" } }
    },
    smtp: async (channel, message) => { recorded.push({ channel, message }) },
    oauth: async (provider, account, token, message) => {
      recorded.push({ provider, account, token, message })
    },
  }
  const make = () => mail.createMailManager({ config: choices, clock: () => now, adapters })
  return { make, recorded, advance: (ms: number) => { now += ms }, revoke: () => { revoked = true } }
}

function stored() {
  return JSON.stringify(db.prepare("SELECT key, value FROM settings").all())
}

test("legacy SMTP secret is encrypted, unrelated settings survive, and upgrade does not opt in", async () => {
  settings.saveSettings({ general: { concurrency: 13, future: 6 }, email: {
    enabled: true, host: "smtp.example.test", port: 465, encryption: "ssl",
    username: "notify@example.test", from: "notify@example.test", to: "admin@example.test",
    password: "legacy-fixture-password",
  } })
  const { make, recorded } = fixture()
  const manager = make()
  manager.migrateLegacy()
  assert.equal(manager.settings().email.enabled, false)
  assert.equal(manager.settings().email.password, "")
  assert.equal(manager.settings().general.concurrency, 13)
  assert.equal((settings.getSettings()!.general as Record<string, unknown>).future, 6)
  assert.ok(!stored().includes("legacy-fixture-password"))
  assert.equal(manager.getPolicy(), null)
  assert.deepEqual(await make().testSend(), { status: "accepted" })
  assert.equal((recorded[0] as { channel: { password: string } }).channel.password, "legacy-fixture-password")
})

const smtp = {
  host: "smtp.example.test", port: 587, encryption: "tls", username: "user",
  from: "notify@example.test", to: "admin@example.test", password: "fresh-fixture-secret",
}

test("manual setup is write-only, saved settings supply the recipient, and insecure edits cannot change it", async () => {
  const { make, recorded } = fixture()
  const manager = make()
  assert.throws(() => manager.updateSettings({ email: smtp }, false), /HTTPS|回环/)
  manager.updateSettings({ email: smtp }, true)
  assert.equal(manager.status(true).hasPassword, true)
  assert.ok(!stored().includes(smtp.password))
  manager.updateSettings({ email: { password: "" } }, true)
  assert.throws(() => manager.updateSettings({ email: { host: "different.example.test" } }, true), /密码|授权码/)
  assert.equal(manager.settings().email.host, smtp.host)
  assert.throws(() => manager.updateSettings({ email: { to: "other@example.test" } }, false), /HTTPS|回环/)
  manager.updateSettings({ general: { concurrency: 15 }, email: { password: "" } }, false)
  assert.equal(manager.settings().general.concurrency, 15)
  assert.deepEqual(await manager.testSend(), { status: "accepted" })
  assert.equal((recorded[0] as { message: { to: string } }).message.to, smtp.to)
  await assert.rejects(() => manager.testSend(), /频繁|稍后/)
})

test("changing a live recipient disables automatic sending and creates a fresh policy on re-enable", () => {
  const { make, advance } = fixture()
  const manager = make()
  manager.updateSettings({ email: { ...smtp, enabled: true } }, true)
  const previous = manager.getPolicy()!
  assert.ok(previous.revision)
  advance(2_000)
  manager.updateSettings({ email: { to: "new@example.test", enabled: true } }, true)
  assert.equal(manager.getPolicy(), null)
  assert.equal(manager.settings().email.enabled, false)
  manager.updateSettings({ email: { enabled: true } }, true)
  assert.notEqual(manager.getPolicy()?.revision, previous.revision)
  assert.ok(manager.getPolicy()!.enabledAt > previous.enabledAt)
})

test("OAuth callback is provider-bound and single-use, and a new manager refreshes the encrypted binding", async () => {
  const { make, recorded } = fixture()
  const manager = make()
  const { authorizationUrl, attemptId } = await manager.startAuthorization("gmail")
  const state = new URL(authorizationUrl).searchParams.get("state")!
  assert.equal(await manager.finishAuthorization("outlook", { state, code: "a" }), "invalid")
  assert.equal(await manager.finishAuthorization("gmail", { state, code: "a" }), "connected")
  assert.equal(await manager.finishAuthorization("gmail", { state, code: "a" }), "invalid")
  assert.equal(manager.status(true, attemptId).attempt?.state, "connected")
  assert.equal(manager.status(true).providers.gmail.account, "gmail@example.test")
  assert.ok(!stored().includes("oauth-fixture-a"))
  assert.equal(manager.getPolicy(), null)
  manager.updateSettings({ email: { mode: "gmail", to: "admin@example.test" } }, true)
  assert.deepEqual(await make().testSend(), { status: "accepted" })
  assert.ok(recorded.some((record) => JSON.stringify(record).includes("fixture-access")))
  assert.ok(!stored().includes("fixture-rotated"))
})

test("OAuth cancellation, expiry and disconnect do not replace a valid binding", async () => {
  const { make, advance } = fixture()
  const manager = make()
  const first = await manager.startAuthorization("outlook")
  const state = new URL(first.authorizationUrl).searchParams.get("state")!
  assert.equal(await manager.finishAuthorization("outlook", { state, code: "ok" }), "connected")
  const canceled = await manager.startAuthorization("outlook")
  const canceledState = new URL(canceled.authorizationUrl).searchParams.get("state")!
  assert.equal(await manager.finishAuthorization("outlook", { state: canceledState, error: "access_denied" }), "canceled")
  const expiring = await manager.startAuthorization("outlook")
  const expiredState = new URL(expiring.authorizationUrl).searchParams.get("state")!
  advance(11 * 60_000)
  assert.equal(await manager.finishAuthorization("outlook", { state: expiredState, code: "old" }), "invalid")
  assert.equal(manager.status(true, expiring.attemptId).attempt?.state, "expired")
  assert.equal(manager.status(true).providers.outlook.state, "connected")
  manager.disconnect("outlook")
  assert.equal(manager.status(true).providers.outlook.state, "disconnected")
})

test("a revoked mailbox asks for reauthorization and never falls back to SMTP", async () => {
  const { make, revoke, recorded } = fixture()
  const manager = make()
  manager.updateSettings({ email: smtp }, true)
  const signup = await manager.startAuthorization("gmail")
  const state = new URL(signup.authorizationUrl).searchParams.get("state")!
  assert.equal(await manager.finishAuthorization("gmail", { state, code: "ok" }), "connected")
  manager.updateSettings({ email: { mode: "gmail", to: smtp.to, enabled: true } }, true)
  revoke()
  await assert.rejects(() => manager.testSend(), /重新授权/)
  assert.equal(manager.status(true).providers.gmail.state, "reauthorize")
  assert.equal(manager.getPolicy(), null)
  assert.deepEqual(recorded, [])
})

test("mail configuration requires a trusted HTTPS proxy or direct loopback", () => {
  const local = config.parseMailConfig({}, 8443)
  assert.equal(config.isMailRequestSecure(local, { peer: "::ffff:127.0.0.1", host: "localhost:8443" }), true)
  assert.equal(config.isMailRequestSecure(local, { peer: "192.168.1.2", host: "localhost:8443", forwardedProto: "https" }), false)
  assert.equal(config.isMailRequestSecure(local, { peer: "127.0.0.1", host: "example.com", forwardedProto: "https" }), false)
  const remote = config.parseMailConfig({
    NACHO_MAIL_ORIGIN: "https://control.example.test",
    NACHO_MAIL_TRUSTED_PROXY_IPS: "127.0.0.1",
  }, 8443)
  assert.equal(config.isMailRequestSecure(remote, { peer: "127.0.0.1", host: "control.example.test", forwardedProto: "https" }), true)
  assert.equal(config.isMailRequestSecure(remote, { peer: "127.0.0.1", host: "localhost:8443" }), false)
  assert.equal(config.isMailRequestSecure(remote, { peer: "192.168.1.4", host: "control.example.test", forwardedProto: "https" }), false)
})


test("polling an authorization at maximum history does not evict an existing result", async () => {
  const { make } = fixture()
  const manager = make()
  const earliest = await manager.startAuthorization("gmail")
  for (let i = 1; i < 32; i++) await manager.startAuthorization("gmail")
  assert.equal(manager.status(true, earliest.attemptId).attempt?.state, "canceled")
})

test("an unavailable encrypted sender cannot arm the queue; saving a new secret does not re-enable alerts", () => {
  const { make } = fixture()
  make().updateSettings({ email: { ...smtp, enabled: true } }, true)
  const newKey = config.parseMailConfig({ NACHO_MAIL_KEY: Buffer.alloc(32, 61).toString("base64") }, 8443)
  const restarted = mail.createMailManager({ config: newKey })
  assert.equal(restarted.getPolicy(), null)
  assert.equal(restarted.settings().email.enabled, false)
  restarted.updateSettings({ email: { password: "replacement-fixture-secret" } }, true)
  assert.equal(restarted.getPolicy(), null)
  assert.equal(restarted.status(true).hasPassword, true)
})
