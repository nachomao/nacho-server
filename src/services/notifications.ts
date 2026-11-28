import { db } from "../db"
import { logger } from "../lib/logger"
import { markRead as markHealthRead, markAllRead as markAllHealthRead } from "./health"
import { getGeneralSettings, getNotifyConditions } from "./settings"
import type { ClientMetrics } from "../types"
import type { MailNotice } from "./email/contracts"

export type NotificationSeverity = "info" | "warning" | "error" | "critical"
export type NotificationType = "offline" | "health" | "task" | "log"
export type Notification = {
  id: string; type: NotificationType; severity: NotificationSeverity; title: string; desc: string; detail: string
  code: string | null; source: string; deviceId: string | null; time: string; ts: number; read: boolean
  snoozedUntil: number | null; groupKey: string
}
export type GroupedNotification = Notification & { count: number; items?: Notification[] }
type Row = Record<string, unknown>
type LogRow = { id: string; ts: number; level: string; source: string; message: string; detail: string | null }
type OfflineRow = { id: string; name: string; hostname: string; last_seen: number }
type FailedCommandRow = { id: string; updated_at: number; client_id: string; result: string | null; exit_code: number | null; task_id: string | null; task_name: string | null }

const MAIL_SCAN_LIMIT = 100
let mailSink: ((notice: MailNotice) => void) | null = null
class NotificationMailEnqueueError extends Error {}

export function setNotificationMailSink(sink: typeof mailSink): void {
  mailSink = sink
}

const now = () => Date.now()
const severityOf = (value: unknown): NotificationSeverity => value === "critical" || value === "error" || value === "info" ? value : "warning"

const timeFormatters = new Map<string, Intl.DateTimeFormat>()
function formatNotificationTime(ts: number): string {
  const timeZone = getGeneralSettings().timezone
  let formatter = timeFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
    timeFormatters.set(timeZone, formatter)
  }
  return formatter.format(new Date(ts))
}

/** 免打扰时段固定为每日 23:00–07:00，按系统设置时区计算。 */
export function isQuietHours(
  at = Date.now(),
  conditions = getNotifyConditions(),
  timeZone = getGeneralSettings().timezone,
): boolean {
  if (!conditions.quietHours) return false
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(new Date(at)),
  )
  return hour >= 23 || hour < 7
}

/** 静默时段仅记录不推送，严重告警始终放行。 */
export function isNotificationSuppressed(severity: NotificationSeverity, at = Date.now()): boolean {
  return severity !== "critical" && isQuietHours(at)
}
const logSeverityOf = (level: string): NotificationSeverity => level === "error" ? "critical" : level === "warn" ? "warning" : "info"
const text = (v: unknown) => typeof v === "string" ? v : ""
const mailLabel = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 160)
function resultDetail(result: string | null, exitCode: number | null): string {
  if (!result) return `退出码：${exitCode ?? "未知"}`
  try {
    const parsed = JSON.parse(result) as Record<string, unknown>
    const value = parsed.error ?? parsed.message ?? parsed.rollbackReason
    if (typeof value === "string" && value.trim()) return value.slice(0, 4096)
  } catch { /* 使用受限文本摘要 */ }
  return result.replace(/[\r\n]+/g, " ").slice(0, 1024)
}
function logDeviceId(detail: string | null): string | null {
  const match = detail?.match(/(?:^|;)(?:clientId|client|id)=([^;]+)/)
  return match?.[1]?.replace(/^"|"$/g, "").slice(0, 240) || null
}
function map(row: Row): Notification {
  const ts = Number(row.ts) || now()
  return { id: text(row.id), type: text(row.type) as NotificationType, severity: severityOf(row.severity), title: text(row.title),
    desc: text(row.description), detail: text(row.detail) || text(row.description), code: row.code == null ? null : text(row.code),
    source: text(row.source) || "server", deviceId: row.device_id == null ? null : text(row.device_id), time: formatNotificationTime(ts),
    ts, read: Number(row.read) === 1, snoozedUntil: row.snoozed_until == null ? null : Number(row.snoozed_until), groupKey: text(row.group_key) || `${text(row.type)}:${text(row.source_id)}` }
}
function insert(n: { id: string; type: NotificationType; severity: NotificationSeverity; title: string; desc: string; detail?: string; code?: string | null; source?: string; deviceId?: string | null; ts?: number; sourceId?: string | null; groupKey: string }, mail?: Pick<MailNotice, "eventAt" | "text">): boolean {
  // 静默时段不落通知，来源数据仍保留；时段结束后下一次同步会重新物化。
  if (isNotificationSuppressed(n.severity, now())) return false
  const info = db.prepare(`INSERT OR IGNORE INTO notifications (id,type,severity,title,description,detail,code,source,device_id,group_key,ts,read,dismissed,source_id,snoozed_until)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,NULL)`).run(n.id, n.type, n.severity, n.title, n.desc, (n.detail ?? n.desc).slice(0, 65536), n.code ?? null, n.source ?? "server", n.deviceId ?? null, n.groupKey, n.ts ?? now(), 0, n.sourceId ?? null)
  const inserted = Number(info.changes) > 0
  if (inserted && mail && mailSink) {
    try { mailSink({ id: n.id, severity: n.severity, subject: n.title, ...mail }) }
    catch { throw new NotificationMailEnqueueError("邮件通知入队失败") }
  }
  return inserted
}

function syncOfflineNotices(ts: number, enabledAt?: number) {
  const offlineThresholdMs = getGeneralSettings().offlineThreshold * 1000
  const query = "SELECT c.id,c.name,c.hostname,c.last_seen FROM clients c WHERE c.status!='unregistered' AND c.last_seen > 0 AND c.last_seen <= ?"
  const due = ts - offlineThresholdMs
  const clients = (enabledAt === undefined
    ? db.prepare(query).all(due)
    : db.prepare(`${query} AND c.last_seen >= ? AND NOT EXISTS (
        SELECT 1 FROM notifications n WHERE n.id = 'offline:' || c.id || ':' || c.last_seen
      ) ORDER BY c.last_seen, c.id LIMIT ?`).all(due, enabledAt - offlineThresholdMs, MAIL_SCAN_LIMIT)) as OfflineRow[]
  for (const c of clients) {
    const label = c.name || c.hostname || c.id
    insert({ id:`offline:${c.id}:${c.last_seen}`, type:"offline", severity:"error", title:"客户端已离线", desc:`${label} 未在预期时间内上报心跳`, detail:`设备 ${label} 在 ${formatNotificationTime(c.last_seen)} 后失去心跳。`, code:"CLIENT_OFFLINE", source:"clients", deviceId:c.id, sourceId:c.id, groupKey:`device:${c.id}:offline`, ts:c.last_seen || ts }, {
      // 发生时刻用于启用边界；通知中心仍展示最后心跳时刻。
      eventAt: c.last_seen + offlineThresholdMs,
      text: `设备 ${mailLabel(label)} 未在 ${offlineThresholdMs / 1000} 秒内上报心跳。`,
    })
  }
}

function syncFailedCommandNotices(ts: number, enabledAt?: number) {
  const query = "SELECT c.id,c.updated_at,c.client_id,c.result,c.exit_code,t.id AS task_id,t.name AS task_name FROM commands c LEFT JOIN tasks t ON t.id=c.task_id WHERE c.status='failed'"
  const failures = (enabledAt === undefined
    ? db.prepare(query).all()
    : db.prepare(`${query} AND c.updated_at >= ? AND NOT EXISTS (
        SELECT 1 FROM notifications n WHERE n.id = 'task:' || c.id
      ) ORDER BY c.updated_at, c.id LIMIT ?`).all(enabledAt, MAIL_SCAN_LIMIT)) as FailedCommandRow[]
  for (const f of failures) {
    insert({ id:`task:${f.id}`, type:"task", severity:"error", title:"任务执行失败", desc:`${f.task_name || "命令"} 在客户端 ${f.client_id} 上执行失败`, detail:resultDetail(f.result,f.exit_code), code:f.exit_code == null ? "TASK_FAILED" : `EXIT_${f.exit_code}`, source:"tasks", deviceId:f.client_id, sourceId:f.id, groupKey:`task:${f.task_id || f.task_name || "unknown"}:${f.client_id}:${f.exit_code ?? "failed"}`, ts:f.updated_at || ts }, {
      eventAt: f.updated_at,
      text: `${mailLabel(f.task_name || "命令")} 在客户端 ${mailLabel(f.client_id)} 上执行失败。退出码：${f.exit_code ?? "未知"}。`,
    })
  }
}

/** 邮件后台只物化符合条件的未见离线及失败事件，不扫描健康发现与日志。 */
export function syncMailNotificationSources(enabledAt = 0): void {
  const ts = now()
  const conditions = getNotifyConditions()
  if (!mailSink || isNotificationSuppressed("error", ts) || (!conditions.clientOffline && !conditions.taskFailed)) return
  tx(() => {
    if (conditions.clientOffline) syncOfflineNotices(ts, enabledAt)
    if (conditions.taskFailed) syncFailedCommandNotices(ts, enabledAt)
  })
}

function syncSources() {
  const ts = now()
  const conditions = getNotifyConditions()
  if (conditions.clientOffline) syncOfflineNotices(ts)
  const findings = db.prepare("SELECT hf.id,hf.host,hf.severity,hf.category,hf.title,hf.detail,hf.ts,hf.read,hf.package_id,lp.client_id FROM health_findings hf LEFT JOIN log_packages lp ON lp.id=hf.package_id WHERE hf.severity IN ('critical','error','warning')").all() as Array<{id:string;host:string;severity:string;category:string;title:string;detail:string;ts:number;read:number;package_id:string|null;client_id:string|null}>
  for (const f of findings) { insert({ id:`health:${f.id}`, type:"health", severity:severityOf(f.severity), title:f.title, desc:`${f.host}${f.detail ? `：${f.detail}` : ""}`, detail:f.detail || f.title, code:f.category, source:"health", deviceId:f.client_id, sourceId:f.id, groupKey:`health:${f.category}:${f.host}:${f.title}`, ts:f.ts }); if (f.read) db.prepare("UPDATE notifications SET read=1 WHERE id=?").run(`health:${f.id}`) }
  if (conditions.taskFailed) syncFailedCommandNotices(ts)
  const logs = db.prepare("SELECT id,ts,level,source,message,detail FROM logs ORDER BY ts DESC LIMIT 100").all() as LogRow[]
  for (const log of logs) insert({ id:`log:${log.id}`, type:"log", severity:logSeverityOf(log.level), title:log.message, desc:log.source, detail:log.detail || log.message, code:`LOG_${log.level.toUpperCase()}`, source:log.source, deviceId:logDeviceId(log.detail), sourceId:log.id, groupKey:`log:${log.source}:${log.message}`.slice(0, 240), ts:log.ts })
}
/** 心跳携带资源指标时按通知条件与阈值产生/撤销资源告警。 */
export function evaluateClientMetrics(
  client: { id: string; name: string; hostname: string },
  metrics: ClientMetrics | null | undefined,
  at = now(),
): void {
  if (!metrics) return
  const conditions = getNotifyConditions()
  const checks = [
    { key: "cpu", label: "CPU 使用率", enabled: conditions.cpuAlert, threshold: conditions.cpuThreshold, value: metrics.cpu },
    { key: "memory", label: "内存使用率", enabled: conditions.memAlert, threshold: conditions.memThreshold, value: metrics.memory },
    { key: "disk", label: "磁盘使用率", enabled: conditions.diskAlert, threshold: conditions.diskThreshold, value: metrics.disk },
  ] as const
  const label = client.name || client.hostname || client.id
  const activeMetric = db.prepare("SELECT 1 FROM notifications WHERE type='health' AND source='metrics' AND source_id=? LIMIT 1")
  for (const check of checks) {
    const alertKey = `${client.id}:${check.key}`
    const exceeded = check.enabled && Number.isFinite(check.value) && check.value >= check.threshold
    // 已关闭或已读的站内通知仍是同一次越界；恢复正常后才移除记录。
    const active = !!activeMetric.get(alertKey)
    if (exceeded) {
      if (active) continue
      const value = Math.round(check.value)
      try {
        tx(() => insert({
          id: `metric:${check.key}:${client.id}:${at}`,
          type: "health",
          severity: "warning",
          title: `${check.label}超过阈值`,
          desc: `${label} 当前${check.label} ${value}%，阈值 ${check.threshold}%`,
          detail: `设备 ${label} 最近一次心跳上报的${check.label}为 ${value}%，超过设置的 ${check.threshold}% 告警阈值。`,
          code: `METRIC_${check.key.toUpperCase()}`,
          source: "metrics",
          deviceId: client.id,
          sourceId: alertKey,
          groupKey: `metric:${client.id}:${check.key}`,
          ts: at,
        }, {
          eventAt: at,
          text: `设备 ${mailLabel(label)} 的${check.label}为 ${value}%，告警阈值为 ${check.threshold}%。`,
        }))
      } catch (error) {
        if (!(error instanceof NotificationMailEnqueueError)) throw error
        // 邮件写入失败回滚本条站内通知，保留心跳；下次心跳允许重试。
        logger.warn("资源告警邮件入队失败，下次心跳重试")
      }
    } else if (active) {
      // 指标恢复或条件关闭后撤销当前告警；再次越界会重新通知。
      db.prepare("DELETE FROM notifications WHERE type='health' AND source='metrics' AND source_id=?").run(alertKey)
    }
  }
}

function tx<T>(fn:()=>T):T { db.exec("BEGIN IMMEDIATE"); try { const v=fn(); db.exec("COMMIT"); return v } catch(e){ db.exec("ROLLBACK"); throw e } }
function purge(retentionDays=30, maxItems=500, enabled=true) { if (!enabled) return; const days=Math.max(1,Math.min(90,retentionDays)); const max=Math.max(100,Math.min(1000,maxItems)); db.prepare("UPDATE notifications SET dismissed=1 WHERE dismissed=0 AND read=1 AND ts < ?").run(now()-days*86400000); const active=Number((db.prepare("SELECT COUNT(*) AS count FROM notifications WHERE dismissed=0").get() as {count:number}).count); const excess=Math.max(0,active-max); if(excess>0) db.prepare("UPDATE notifications SET dismissed=1 WHERE id IN (SELECT id FROM notifications WHERE dismissed=0 AND read=1 ORDER BY ts ASC LIMIT ?)").run(excess) }
export function purgeRead(retentionDays=30) { return Number(db.prepare("UPDATE notifications SET dismissed=1,read=1 WHERE dismissed=0 AND (read=1 OR ts < ?)").run(now()-Math.max(1,Math.min(90,retentionDays))*86400000).changes) }
export function addNotification(id:string,type:NotificationType,title:string,desc:string,sourceId?:string, extra?:Partial<Pick<Notification,"severity"|"detail"|"code"|"source"|"deviceId"|"groupKey">>) { insert({id,type,severity:extra?.severity||"warning",title,desc,detail:extra?.detail,code:extra?.code,source:extra?.source,deviceId:extra?.deviceId,sourceId,groupKey:extra?.groupKey || `${type}:${sourceId || id}`}) }
export function listNotifications(limit=100, retentionDays=30, maxItems=500, autoPurge=true):Notification[] { const safe=Math.max(1,Math.min(5000,Math.floor(limit))); return tx(()=>{ syncSources(); purge(retentionDays,maxItems,autoPurge); return (db.prepare("SELECT * FROM notifications WHERE dismissed=0 AND (snoozed_until IS NULL OR snoozed_until<=?) ORDER BY ts DESC LIMIT ?").all(now(),safe) as Row[]).map(map) }) }
export function listNotificationsGrouped(limit=100, retentionDays=30, maxItems=500, autoPurge=true):GroupedNotification[] { const rows=listNotifications(limit,retentionDays,maxItems,autoPurge); const groups=new Map<string,Notification[]>(); for(const n of rows){const a=groups.get(n.groupKey)||[]; a.push(n); groups.set(n.groupKey,a)} return [...groups.values()].map(items=>items.length===1?{...items[0],count:1}:{...items[0],count:items.length,items}).sort((a,b)=>b.ts-a.ts) }
export function listExportNotifications(limit=5000, retentionDays=30, maxItems=500, autoPurge=true):Notification[] { return tx(()=>{ syncSources(); purge(retentionDays,maxItems,autoPurge); return (db.prepare("SELECT * FROM notifications WHERE dismissed=0 ORDER BY ts DESC LIMIT ?").all(Math.max(1,Math.min(5000,limit))) as Row[]).map(map) }) }
export function markRead(id:string){ const changed=db.prepare("UPDATE notifications SET read=1 WHERE id=? AND dismissed=0").run(id).changes>0; if(changed&&id.startsWith("health:")) markHealthRead(id.slice(7)); return changed }
export function markAllRead(){ return tx(()=>{syncSources(); const n=Number(db.prepare("UPDATE notifications SET read=1 WHERE read=0 AND dismissed=0").run().changes); markAllHealthRead(); return n }) }
export function clear(){ return tx(()=>{syncSources(); return Number(db.prepare("UPDATE notifications SET dismissed=1,read=1 WHERE dismissed=0").run().changes) }) }
export function snooze(id:string, until:number){ return db.prepare("UPDATE notifications SET snoozed_until=? WHERE id=? AND dismissed=0").run(until,id).changes>0 }
export function snoozeGroup(groupKey:string, until:number){ return Number(db.prepare("UPDATE notifications SET snoozed_until=? WHERE group_key=? AND dismissed=0").run(until,groupKey).changes) }
export function markGroupRead(groupKey:string){ return Number(db.prepare("UPDATE notifications SET read=1 WHERE group_key=? AND dismissed=0 AND read=0").run(groupKey).changes) }
export function unreadCount(){ return listNotifications(500).filter(n=>!n.read).length }
export function deleteBySource(type:NotificationType, sourceId:string){ return Number(db.prepare("DELETE FROM notifications WHERE type=? AND source_id=?").run(type,sourceId).changes) }
export function deleteBySources(type:NotificationType, sourceIds:string[]){ const s=db.prepare("DELETE FROM notifications WHERE type=? AND source_id=?"); return sourceIds.reduce((n,id)=>n+Number(s.run(type,id).changes),0) }
