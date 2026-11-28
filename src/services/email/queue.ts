import type { DatabaseSync } from "node:sqlite"
import { MailDeliveryError, type MailNotice } from "./contracts"

type MailPolicy = { revision: string; enabledAt: number }
type QueueOptions = {
  getPolicy: () => MailPolicy | null
  send: (notice: MailNotice, policy: MailPolicy) => Promise<void>
  isQuiet: (severity: MailNotice["severity"], at: number) => boolean
  scan: () => void
  clock?: () => number
}
type QueueStatus = "queued" | "sending" | "sent" | "failed" | "unknown" | "canceled"
type Job = {
  notification_id: string; event_at: number; severity: MailNotice["severity"]
  subject: string; body: string; attempts: number
}

const RETRY_DELAYS_MS: readonly number[] = [60_000, 300_000, 900_000]
const BATCH_LIMIT = 20
const severities: readonly MailNotice["severity"][] = ["info", "warning", "error", "critical"]

export function createMailQueue(db: DatabaseSync, options: QueueOptions) {
  const clock = options.clock ?? Date.now
  db.exec(`
    CREATE TABLE IF NOT EXISTS notification_mail_outbox (
      notification_id TEXT PRIMARY KEY NOT NULL,
      revision TEXT NOT NULL,
      event_at INTEGER NOT NULL,
      severity TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','sending','sent','failed','unknown','canceled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notification_mail_due
      ON notification_mail_outbox(revision, next_attempt_at, event_at, notification_id) WHERE status = 'queued';
    -- 上次进程可能在邮件已被接受、但尚未来得及提交送达状态时退出。
    UPDATE notification_mail_outbox SET status = 'unknown', subject = '', body = '' WHERE status = 'sending';
  `)
  const insert = db.prepare(`INSERT INTO notification_mail_outbox
    (notification_id, revision, event_at, severity, subject, body, status, next_attempt_at)
    VALUES (?, ?, ?, ?, ?, ?, 'queued', ?) ON CONFLICT(notification_id) DO NOTHING`)
  const cancel = db.prepare(`UPDATE notification_mail_outbox SET status = 'canceled', subject = '', body = ''
    WHERE status = 'queued' AND (? IS NULL OR revision <> ? OR event_at < ?)`)
  const claim = db.prepare(`UPDATE notification_mail_outbox SET status = 'sending', attempts = attempts + 1
    WHERE notification_id = (
      SELECT notification_id FROM notification_mail_outbox
      WHERE status = 'queued' AND revision = ? AND event_at >= ? AND next_attempt_at <= ?
        AND severity IN (?, ?, ?, ?)
      ORDER BY next_attempt_at, event_at, notification_id LIMIT 1
    ) RETURNING notification_id, event_at, severity, subject, body, attempts`)
  const finish = db.prepare(`UPDATE notification_mail_outbox SET status = ?, subject = '', body = ''
    WHERE notification_id = ? AND status = 'sending'`)
  const retry = db.prepare(`UPDATE notification_mail_outbox SET status = 'queued', next_attempt_at = ?
    WHERE notification_id = ? AND status = 'sending'`)
  const counts = db.prepare("SELECT status, COUNT(*) AS count FROM notification_mail_outbox GROUP BY status")
  let stopped = false
  let activeRun: Promise<void> | null = null

  // 与站内通知复用同一连接和事务；这里不访问网络或自行提交事务。
  function enqueue(notice: MailNotice): void {
    const policy = options.getPolicy()
    const at = clock()
    if (stopped || !policy || notice.eventAt < policy.enabledAt || options.isQuiet(notice.severity, at)) return
    const subject = notice.subject.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 160)
    const body = notice.text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").slice(0, 1200)
    insert.run(notice.id, policy.revision, notice.eventAt, notice.severity, subject, body, at)
  }

  async function dispatch(): Promise<void> {
    if (stopped) return
    let policy = options.getPolicy()
    cancel.run(policy?.revision ?? null, policy?.revision ?? null, policy?.enabledAt ?? 0)
    if (!policy) return
    options.scan()
    for (let n = 0; n < BATCH_LIMIT && !stopped; n++) {
      const current = options.getPolicy()
      if (current?.revision !== policy.revision || current.enabledAt !== policy.enabledAt) {
        cancel.run(current?.revision ?? null, current?.revision ?? null, current?.enabledAt ?? 0)
      }
      if (!current) return
      policy = current
      const at = clock()
      const allowed = severities.map((severity) => options.isQuiet(severity, at) ? null : severity)
      const job = claim.get(policy.revision, policy.enabledAt, at, ...allowed) as Job | undefined
      if (!job) break

      let outcome: "sent" | MailDeliveryError["kind"] = "sent"
      try {
        await options.send({ id: job.notification_id, eventAt: job.event_at, severity: job.severity, subject: job.subject, text: job.body }, policy)
      } catch (error) {
        outcome = error instanceof MailDeliveryError ? error.kind : "unknown"
      }
      const delay = RETRY_DELAYS_MS[job.attempts - 1]
      if (outcome === "transient" && delay !== undefined) {
        const next = options.getPolicy()
        if (next && next.revision === policy.revision && job.event_at >= next.enabledAt) {
          retry.run(clock() + delay, job.notification_id)
        } else {
          finish.run("canceled", job.notification_id)
        }
      } else {
        finish.run(outcome === "sent" || outcome === "unknown" ? outcome : "failed", job.notification_id)
      }
    }
  }

  function runOnce(): Promise<void> {
    if (stopped) return Promise.resolve()
    return activeRun ??= Promise.resolve().then(dispatch).finally(() => { activeRun = null })
  }

  /** 停止领取下一封信，等待当前投递结果落库后再关闭 SQLite。 */
  async function stop(): Promise<void> {
    stopped = true
    await activeRun
  }

  function getStatus(): Record<QueueStatus, number> {
    const status = { queued: 0, sending: 0, sent: 0, failed: 0, unknown: 0, canceled: 0 }
    for (const row of counts.all() as Array<{ status: QueueStatus; count: number }>) status[row.status] = row.count
    return status
  }

  return { enqueue, runOnce, stop, getStatus }
}
