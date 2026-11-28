export type OAuthProvider = "gmail" | "outlook"
export type MailMode = "smtp" | OAuthProvider

export type MailMessage = {
  to: string
  subject: string
  text: string
}

export type MailNotice = Omit<MailMessage, "to"> & {
  id: string
  eventAt: number
  severity: "info" | "warning" | "error" | "critical"
}

export type MailFailureKind = "transient" | "permanent" | "unknown" | "reauthorize"

/** 适配层只返回固定分类和内部错误码，不透传供应商响应、连接参数或凭据。 */
export class MailDeliveryError extends Error {
  constructor(readonly kind: MailFailureKind, readonly code: string) {
    super(code)
    this.name = "MailDeliveryError"
  }
}
