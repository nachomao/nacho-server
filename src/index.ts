import http from "node:http"
import cors from "cors"
import express, { type NextFunction, type Request, type Response } from "express"
import { config } from "./config"
import { db, initSchema } from "./db"
import { HttpError, fail } from "./lib/http"
import { authorizeLocalControl } from "./lib/local-control"
import { logger } from "./lib/logger"
import { agentRouter } from "./routes/agent"
import { artifactRouter } from "./routes/artifacts"
import { panelRouter } from "./routes/panel"
import { emailCallbackRouter } from "./routes/email"
import { startMailNotifications, stopMailNotifications } from "./services/email/runtime"
import { recordLog, sweepLogRetention } from "./services/logs"
import { getGeneralSettings } from "./services/settings"
import { startTaskScheduler, stopTaskScheduler } from "./services/task-scheduler"
import { syncAgentRelease } from "./services/agent-release-sync"
import * as fileSessions from "./services/file-sessions"
import * as terminalSessions from "./services/terminal-sessions"
import { attachWebSocket } from "./ws"

// 初始化数据库
initSchema()
// 上次进程异常退出时遗留的 WebSSH 会话无法恢复，启动时统一标记为中断。
terminalSessions.markStaleTerminalSessions()
fileSessions.markStaleFileSessions()

const app = express()
app.disable("x-powered-by")
if (config.trustProxy) app.set("trust proxy", true)
app.use(express.json({ limit: "2mb" }))
app.use(
  cors({
    origin: config.corsOrigin === "*" ? true : config.corsOrigin.split(",").map((s) => s.trim()),
    credentials: true,
  }),
)

// 健康检查（无需鉴权）
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "nacho-server", time: Date.now() })
})

// 仅供同机面板管理器使用；未配置 token 时不暴露该能力。
app.post("/_local-control/shutdown", (req, res) => {
  if (!config.localControlToken) return fail(res, "接口不存在", 404)
  const providedToken = req.header("x-nacho-local-control")
  if (
    !authorizeLocalControl({
      configuredToken: config.localControlToken,
      providedToken,
      remoteAddress: req.socket.remoteAddress,
    })
  ) {
    return fail(res, "本机控制鉴权失败", 403)
  }
  res.json({ ok: true, data: { shuttingDown: true } })
  setImmediate(() => shutdown("LOCAL_CONTROL"))
})

// Windows Agent 安装器与发布制品无需设备令牌。
app.use(artifactRouter)

// 面板 API（需面板 API Key） 与 客户端 API（需客户端令牌）
app.use("/api/panel", panelRouter)
app.use("/api/email", emailCallbackRouter)
app.use("/agent", agentRouter)

// 404
app.use((_req, res) => fail(res, "接口不存在", 404))

// 统一错误处理
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    return fail(res, err.message, err.status, err.extra)
  }
  logger.error("未处理的异常：", err)
  return fail(res, "服务器内部错误", 500)
})

const server = http.createServer(app)
attachWebSocket(server)

// 周期性把超时未心跳的客户端标记为离线
const OFFLINE_SWEEP_MS = 15_000
setInterval(() => {
  const threshold = Date.now() - getGeneralSettings().offlineThreshold * 1000
  const info = db
    .prepare("UPDATE clients SET status = 'offline' WHERE status NOT IN ('offline', 'unregistered') AND last_seen < ? AND last_seen > 0")
    .run(threshold)
  if (info.changes > 0) {
    logger.info(`已将 ${info.changes} 台超时客户端标记为离线`)
  }
}, OFFLINE_SWEEP_MS).unref()

// 日志保留策略即使在没有新日志写入时也按小时生效。
setInterval(() => {
  try {
    sweepLogRetention()
  } catch (error) {
    logger.warn("日志保留清理失败：", error)
  }
}, 60 * 60_000).unref()

server.listen(config.port, config.host, () => {
  logger.info(`Nacho 服务端已启动：http://${config.host}:${config.port}（${config.nodeEnv}）`)
  recordLog("info", "server", "服务端启动完成", `port=${config.port}`)
  startTaskScheduler()
  startMailNotifications()
})

// 只准备受签名索引约束的制品；向设备下发仍由管理员手动确认。
setTimeout(() => {
  void syncAgentRelease().catch((error) => logger.warn("Agent 制品检查失败：", error))
  setInterval(() => void syncAgentRelease().catch((error) =>
    logger.warn("Agent 制品检查失败：", error)), 24 * 60 * 60 * 1000).unref()
}, 5_000).unref()

// 优雅退出
let shuttingDown = false
function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  stopTaskScheduler()
  const mailStopped = stopMailNotifications()
  logger.info(`收到 ${signal}，正在关闭服务端...`)
  terminalSessions.shutdownTerminalSessions()
  fileSessions.shutdownFileSessions()
  server.close(() => {
    void mailStopped.finally(() => {
      db.close()
      process.exit(0)
    })
  })
  setTimeout(() => process.exit(1), 5000).unref()
}
process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))
