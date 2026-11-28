import { Router, type Request, type Response } from "express"
import { asyncHandler, HttpError, ok } from "../lib/http"
import { isMailRequestSecure } from "../services/email/config"
import type { OAuthProvider } from "../services/email/contracts"
import { mailConfig, mailManager } from "../services/email/runtime"
import { isRecord } from "../services/email/store"

export const emailAdminRouter = Router()
export const emailCallbackRouter = Router()

export function isSecureMailRequest(req: Request): boolean {
  return isMailRequestSecure(mailConfig, {
    peer: req.socket.remoteAddress,
    host: req.header("host"),
    forwardedProto: req.header("x-forwarded-proto"),
    hasForwarding: Object.keys(req.headers).some((name) => name === "forwarded" || name.startsWith("x-forwarded-")),
    tls: "encrypted" in req.socket && req.socket.encrypted === true,
  })
}

function lookupProvider(value: string): OAuthProvider {
  if (value === "gmail" || value === "outlook") return value
  throw new HttpError(404, "不支持该邮箱授权渠道")
}

function queryParameter(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.length <= limit && value.length > 0 ? value : undefined
}

emailAdminRouter.use((_req, res, next) => {
  res.set("Cache-Control", "no-store")
  next()
})

emailAdminRouter.get("/status", asyncHandler((req, res) =>
  ok(res, mailManager.status(isSecureMailRequest(req), queryParameter(req.query.attemptId, 64))),
))

emailAdminRouter.post("/test", asyncHandler(async (req, res) => {
  mailManager.requireConnectTransport(isSecureMailRequest(req))
  if (req.body !== undefined && (!isRecord(req.body) || Object.keys(req.body).length !== 0)) {
    throw new HttpError(400, "试发使用已保存的配置和收件人")
  }
  return ok(res, await mailManager.testSend())
}))

emailAdminRouter.post("/oauth/:provider", asyncHandler(async (req, res) => {
  mailManager.requireConnectTransport(isSecureMailRequest(req))
  return ok(res, await mailManager.startAuthorization(lookupProvider(req.params.provider)))
}))

emailAdminRouter.delete("/oauth/:provider", asyncHandler((req, res) => {
  mailManager.requireConnectTransport(isSecureMailRequest(req))
  mailManager.disconnect(lookupProvider(req.params.provider))
  return ok(res, { disconnected: true })
}))

function callbackPage(res: Response, result: "connected" | "canceled" | "failed" | "invalid") {
  const title = {
    connected: "邮箱授权已完成",
    canceled: "邮箱授权已取消",
    failed: "邮箱授权失败",
    invalid: "无效或已过期的授权请求",
  }[result]
  return res
    .status(result === "connected" || result === "canceled" ? 200 : 400)
    .set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    })
    .type("html")
    .send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' +
      title + "</title><h1>" + title + "</h1><p>请关闭此页并返回 Nacho 面板。</p></html>")
}

// OAuth 供应商不持有 Panel API Key；仅接受限时、单次、绑定渠道的已发起请求。
emailCallbackRouter.get("/oauth/:provider/callback", asyncHandler(async (req, res) => {
  if (!isSecureMailRequest(req) || !["gmail", "outlook"].includes(req.params.provider)) {
    return callbackPage(res, "invalid")
  }
  const state = queryParameter(req.query.state, 128)
  if (!state) return callbackPage(res, "invalid")
  const code = queryParameter(req.query.code, 8192)
  const error = queryParameter(req.query.error, 128)
  const result = await mailManager.finishAuthorization(lookupProvider(req.params.provider), { state, code, error })
  return callbackPage(res, result)
}))
