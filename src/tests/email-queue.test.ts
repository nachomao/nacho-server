import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { after, before, test } from "node:test"
import type { MailNotice } from "../services/email/contracts"
import { createTestWorkspace } from "./test-workspace"

const workspace = createTestWorkspace("nacho-email-queue-test")
workspace.applyEnv()
let stationDb: typeof import("../db").db
let notifications: typeof import("../services/notifications")
let settings: typeof import("../services/settings")

before(async () => {
  const { db, initSchema } = await import("../db")
  stationDb = db
  initSchema()
  notifications = await import("../services/notifications")
  settings = await import("../services/settings")
})

after(() => {
  stationDb?.close()
  workspace.cleanup()
})

const notice = (id: string, eventAt: number, severity: MailNotice["severity"] = "warning"): MailNotice => ({
  id, eventAt, severity, subject: "告警", text: "通知摘要",
})

async function fixture(send?: (item: MailNotice) => Promise<void>, databasePath = ":memory:") {
  const { createMailQueue } = await import("../services/email/queue")
  const db = new DatabaseSync(databasePath)
  const delivery: string[] = []
  const state: { now: number; policy: { enabledAt: number; revision: string } | null; quiet: boolean } = {
    now: 100_000, policy: { enabledAt: 100_000, revision: "a" }, quiet: false,
  }
  const options = {
    getPolicy: () => state.policy,
    send: async (item: MailNotice) => { delivery.push(item.id); await send?.(item) },
    isQuiet: (severity: MailNotice["severity"]) => state.quiet && severity !== "critical",
    scan: () => {},
    clock: () => state.now,
  }
  return { db, delivery, state, options, queue: createMailQueue(db, options), createMailQueue }
}

test("历史、重复和关闭邮件送达的事件不产生额外投递", async (t) => {
  const { db, delivery, state, queue } = await fixture()
  t.after(() => db.close())
  queue.enqueue(notice("historical", 99_999))
  queue.enqueue(notice("current", 100_000))
  queue.enqueue(notice("current", 100_000))
  await queue.runOnce()
  state.policy = null
  queue.enqueue(notice("disabled", 100_000))
  await queue.runOnce()
  assert.deepEqual(delivery, ["current"])
})

test("切换配置版本或关闭后取消未发邮件", async (t) => {
  const { db, delivery, state, queue } = await fixture()
  t.after(() => db.close())
  queue.enqueue(notice("old-revision", 100_000))
  state.policy = { enabledAt: 100_000, revision: "b" }
  queue.enqueue(notice("new-revision", 100_000))
  await queue.runOnce()
  queue.enqueue(notice("now-disabled", 100_000))
  state.policy = null
  await queue.runOnce()
  assert.deepEqual(delivery, ["new-revision"])
  assert.deepEqual(queue.getStatus(), { queued: 0, sending: 0, sent: 1, failed: 0, unknown: 0, canceled: 2 })
})

test("免打扰期间不入队普通通知，暂停已入队普通通知，但严重通知仍发送", async (t) => {
  const { db, delivery, state, queue } = await fixture()
  t.after(() => db.close())
  queue.enqueue(notice("before", 100_000))
  state.quiet = true
  queue.enqueue(notice("quiet-warning", 100_000))
  queue.enqueue(notice("critical", 100_000, "critical"))
  await queue.runOnce()
  assert.deepEqual(delivery, ["critical"])
  state.quiet = false
  await queue.runOnce()
  assert.deepEqual(delivery, ["critical", "before"])
})

test("明确的临时失败只按 1/5/15 分钟重试，永久及不确定失败不自动重试", async (t) => {
  const { MailDeliveryError } = await import("../services/email/contracts")
  const { db, delivery, state, queue } = await fixture(async (item) => {
    if (item.id === "retry") throw new MailDeliveryError("transient", "fixture-transient")
    if (item.id === "permanent") throw new MailDeliveryError("permanent", "fixture-permanent")
    if (item.id === "reauthorize") throw new MailDeliveryError("reauthorize", "fixture-reauthorize")
    if (item.id === "uncertain") throw new MailDeliveryError("unknown", "fixture-unknown")
    throw new Error("fixture-secret-response")
  })
  t.after(() => db.close())
  for (const id of ["retry", "permanent", "reauthorize", "uncertain", "unclassified"]) queue.enqueue(notice(id, 100_000))
  await queue.runOnce()
  for (const [due, previousAttempts] of [[160_000, 1], [460_000, 2], [1_360_000, 3]]) {
    state.now = due - 1
    await queue.runOnce()
    assert.equal(delivery.filter((id) => id === "retry").length, previousAttempts)
    state.now = due
    await queue.runOnce()
    assert.equal(delivery.filter((id) => id === "retry").length, previousAttempts + 1)
  }
  state.now += 86_400_000
  await queue.runOnce()
  assert.equal(delivery.length, 8)
  assert.deepEqual(queue.getStatus(), { queued: 0, sending: 0, sent: 0, failed: 3, unknown: 2, canceled: 0 })
  assert.doesNotMatch(JSON.stringify(queue.getStatus()), /fixture-secret-response/)
})

test("重启后不重复派发上次停在发送中的邮件", async (t) => {
  const restartWorkspace = createTestWorkspace("nacho-email-restart-test")
  let reopenedDb: DatabaseSync | undefined
  t.after(() => { reopenedDb?.close(); restartWorkspace.cleanup() })
  const { db, delivery, state, options, queue, createMailQueue } = await fixture(undefined, restartWorkspace.databasePath)
  try {
    queue.enqueue(notice("interrupted", 100_000))
    queue.enqueue(notice("pending", 100_000))
    db.prepare("UPDATE notification_mail_outbox SET status = 'sending' WHERE notification_id = ?").run("interrupted")
  } finally {
    db.close()
  }
  reopenedDb = new DatabaseSync(restartWorkspace.databasePath)
  const restarted = createMailQueue(reopenedDb, options)
  state.now += 86_400_000
  restarted.enqueue(notice("interrupted", 100_000))
  await restarted.runOnce()
  assert.deepEqual(delivery, ["pending"])
  assert.deepEqual(restarted.getStatus(), { queued: 0, sending: 0, sent: 1, failed: 0, unknown: 1, canceled: 0 })
})

test("一次只发送一封且单轮有界，重叠运行不会重复投递", async (t) => {
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const { db, delivery, queue } = await fixture(async () => held)
  t.after(() => db.close())
  for (let index = 0; index < 40; index++) queue.enqueue(notice(`item-${index}`, 100_000))
  const first = queue.runOnce()
  const overlapping = queue.runOnce()
  await Promise.resolve()
  assert.equal(delivery.length, 1)
  release()
  await Promise.all([first, overlapping])
  assert.ok(delivery.length < 40)
  for (let remaining = 0; remaining < 3 && queue.getStatus().queued > 0; remaining++) await queue.runOnce()
  assert.equal(delivery.length, 40)
  assert.equal(new Set(delivery).size, 40)
})

test("关闭调度器时等待当前发信结束且不领取下一封", async (t) => {
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const { db, delivery, queue } = await fixture(async () => held)
  t.after(async () => { release(); try { await run } finally { db.close() } })
  queue.enqueue(notice("sending", 100_000))
  queue.enqueue(notice("waiting", 100_000))
  const run = queue.runOnce()
  await Promise.resolve()
  assert.equal(queue.getStatus().sending, 1)

  let stopped = false
  const stop = queue.stop().then(() => { stopped = true })
  await Promise.resolve()
  assert.equal(stopped, false)
  release()
  await Promise.all([run, stop])
  await queue.runOnce()
  assert.deepEqual(delivery, ["sending"])
  assert.equal(queue.getStatus().sent, 1)
  assert.equal(queue.getStatus().queued, 1)
})

test("后台不等面板读取：仅指定来源从配置启用后入队，邮件不含原始输出", async () => {
  const { createMailQueue } = await import("../services/email/queue")
  const events: MailNotice[] = []
  const at = Date.now()
  const enabledAt = at - 30_000
  const policy = { revision: "station-a", enabledAt }
  const queue = createMailQueue(stationDb, {
    getPolicy: () => policy, send: async (mail) => { events.push(mail) },
    isQuiet: notifications.isNotificationSuppressed,
    scan: () => notifications.syncMailNotificationSources(enabledAt),
  })
  notifications.setNotificationMailSink(queue.enqueue)
  try {
    settings.mergeSettings({ general: { offlineThreshold: 60 }, conditions: { clientOffline: true, taskFailed: true } })
    const client = stationDb.prepare("INSERT INTO clients (id,name,token,last_seen,registered_at) VALUES (?,?,'test-token',?,?)")
    client.run("recent-offline", "recent fixture", at - 70_000, at - 100_000)
    client.run("historic-offline", "historic fixture", at - 120_000, at - 130_000)
    stationDb.prepare("INSERT INTO commands (id,client_id,type,status,result,exit_code,created_at,updated_at) VALUES ('fixture-command','recent-offline','run-program','failed',?,17,?,?)")
      .run("original-command-output-secret", at - 5_000, at - 5_000)
    stationDb.prepare("INSERT INTO health_findings (id,host,severity,category,title,detail,time,ts,read) VALUES ('mail-finding','fixture','critical','test','test','original-health-finding-secret','',?,0)").run(at)
    stationDb.prepare("INSERT INTO logs (id,ts,level,source,message) VALUES ('mail-log',?,'error','test','original-raw-log-secret')").run(at)

    await queue.runOnce()
    assert.deepEqual(events.map((event) => event.id).sort(), [`offline:recent-offline:${at - 70_000}`, "task:fixture-command"])
    assert.equal((stationDb.prepare("SELECT COUNT(*) AS count FROM notifications").get() as { count: number }).count, 2)
    const offline = events.find((event) => event.id.startsWith("offline:"))!
    assert.equal(offline.eventAt, at - 10_000)
    assert.doesNotMatch(events.map((event) => `${event.subject} ${event.text}`).join(" "), /original-|test-token/)
    const rows = notifications.listNotifications(100)
    assert.equal(rows.find((row) => row.id === offline.id)?.ts, at - 70_000)
    assert.ok(rows.some((row) => row.id === "health:mail-finding"))
    assert.ok(rows.some((row) => row.id === "log:mail-log"))
    await queue.runOnce()
    assert.equal(events.length, 2)
  } finally {
    notifications.setNotificationMailSink(null)
  }
})

test("资源持续超阈值复用 SQLite 告警，恢复后才允许下一次告警", () => {
  const events: MailNotice[] = []
  const at = Date.now()
  const client = { id: "persisted-metric", name: "fixture", hostname: "fixture" }
  const elevated = { cpu: 95, memory: 10, disk: 10, uptime: 10 }
  settings.mergeSettings({ conditions: { cpuAlert: true, cpuThreshold: 70, memAlert: false, diskAlert: false } })
  stationDb.prepare("INSERT INTO notifications (id,type,title,source,source_id,ts,dismissed) VALUES (?,'health','prior process','metrics',?,?,1)")
    .run(`metric:cpu:${client.id}:${at - 1000}`, `${client.id}:cpu`, at - 1000)
  notifications.setNotificationMailSink((event) => events.push(event))
  try {
    notifications.evaluateClientMetrics(client, elevated, at)
    assert.equal(events.length, 0)
    notifications.evaluateClientMetrics(client, { ...elevated, cpu: 15 }, at + 1000)
    notifications.evaluateClientMetrics(client, elevated, at + 2000)
    notifications.evaluateClientMetrics(client, elevated, at + 3000)
    assert.deepEqual(events.map((event) => event.id), [`metric:cpu:${client.id}:${at + 2000}`])
  } finally {
    notifications.setNotificationMailSink(null)
  }
})

test("写入邮件队列失败必须一起回滚站内通知", () => {
  const at = Date.now()
  const client = { id: "atomic-metric", name: "fixture", hostname: "fixture" }
  const elevated = { cpu: 95, memory: 10, disk: 10, uptime: 10 }
  notifications.setNotificationMailSink(() => { throw new Error("fixture-SQLite-write") })
  try {
    assert.doesNotThrow(() => notifications.evaluateClientMetrics(client, elevated, at))
    assert.equal(stationDb.prepare("SELECT id FROM notifications WHERE source_id = ?").get(`${client.id}:cpu`), undefined)
  } finally {
    notifications.setNotificationMailSink(null)
  }
})
