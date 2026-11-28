import { config } from "../../config"
import { db } from "../../db"
import { logger } from "../../lib/logger"
import { isNotificationSuppressed, setNotificationMailSink, syncMailNotificationSources } from "../notifications"
import { parseMailConfig } from "./config"
import { createMailManager } from "./manager"
import { createMailQueue } from "./queue"

export const mailConfig = parseMailConfig(process.env, config.port)
export const mailManager = createMailManager({ config: mailConfig })

let timer: NodeJS.Timeout | null = null
let activeQueue: ReturnType<typeof createMailQueue> | null = null

/** 通知与队列独立于面板；不在 HTTP 读取路径上执行网络投递。 */
export function startMailNotifications(): void {
  if (activeQueue || !mailConfig.key || !mailConfig.origin) return
  try {
    mailManager.migrateLegacy()
    const queue = createMailQueue(db, {
      getPolicy: mailManager.getPolicy,
      send: mailManager.sendNotice,
      scan: () => {
        const policy = mailManager.getPolicy()
        if (policy) syncMailNotificationSources(policy.enabledAt)
      },
      isQuiet: isNotificationSuppressed,
    })
    activeQueue = queue
    setNotificationMailSink(queue.enqueue)
    const tick = () => {
      void queue.runOnce().catch(() => logger.warn("邮件队列处理失败，下个周期重试"))
    }
    timer = setInterval(tick, 5_000).unref()
    tick()
  } catch {
    // 不影响旧控制服务，其余页面可继续使用。不要输出持久记录或供应商异常。
    logger.warn("邮件服务初始化失败，邮件通知未启动")
  }
}

export function stopMailNotifications(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = null
  setNotificationMailSink(null)
  const queue = activeQueue
  activeQueue = null
  return queue?.stop() ?? Promise.resolve()
}
