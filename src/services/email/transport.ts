import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { domainToASCII } from 'node:url';

import ipaddr from 'ipaddr.js';
import { createTransport } from 'nodemailer';
import { z } from 'zod';

import { MailDeliveryError, type MailMessage, type OAuthProvider } from './contracts';

export type SmtpChannel = {
  host: string;
  port: number;
  encryption: 'ssl' | 'tls';
  username: string;
  password: string;
  from: string;
};

const dnsTimeoutMs = 5_000;
const requestTimeoutMs = 15_000;
const mailboxSchema = z.string().max(254).email();
const mime = createTransport({ streamTransport: true, buffer: true, newline: '\r\n' }, {
  disableFileAccess: true,
  disableUrlAccess: true,
});

function smtpHost(raw: string): string | null {
  const value = raw.toLowerCase().replace(/\.$/, '');
  if (!value || /[\x00-\x20\x7f/%@?#\[\]\\]/.test(value)) return null;
  if (isIP(value)) return ipaddr.parse(value).toString();
  if (value.includes(':')) return null;
  // 拒绝数字型主机别名及 URL 解析器会自动改写的非标准地址。
  const ascii = domainToASCII(value);
  if (!ascii || isIP(ascii) || ascii.length > 253) return null;
  const labels = ascii.split('.');
  if (!/^[a-z]/.test(labels[labels.length - 1])) return null;
  if (labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return ascii;
}

function publicIp(address: string): boolean {
  if (!isIP(address)) return false;
  const parsed = ipaddr.process(address);
  if (parsed.range() !== 'unicast') return false;
  // 仅允许全球单播 IPv6，排除转发、映射及特殊用途地址段。
  if (parsed instanceof ipaddr.IPv6) return parsed.match(ipaddr.IPv6.parse('2000::'), 3);
  return true;
}

async function pinSmtpAddress(host: string, allowPrivate: boolean): Promise<string> {
  const forbidden = () => new MailDeliveryError('permanent', 'smtp_host_not_allowed');
  if (!allowPrivate && !isIP(host) &&
      (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion)$/.test(host))) {
    throw forbidden();
  }
  if (isIP(host)) {
    if (!allowPrivate && !publicIp(host)) throw forbidden();
    return host;
  }

  // 只使用核验过的数字地址，连接过程中不再解析用户输入的主机名。
  const timeout = AbortSignal.timeout(dnsTimeoutMs);
  let results: LookupAddress[];
  try {
    results = await new Promise<LookupAddress[]>((resolve, reject) => {
      const onTimeout = () => reject(new MailDeliveryError('transient', 'smtp_dns_unavailable'));
      timeout.addEventListener('abort', onTimeout, { once: true });
      lookup(host, { all: true, order: 'ipv4first' }).then(resolve, reject)
        .finally(() => timeout.removeEventListener('abort', onTimeout));
    });
  } catch {
    throw new MailDeliveryError('transient', 'smtp_dns_unavailable');
  }
  if (!results.length) throw new MailDeliveryError('transient', 'smtp_dns_unavailable');
  if (!allowPrivate && results.some(item => !publicIp(item.address))) throw forbidden();
  return results[0].address;
}

function assertMailbox(value: string): void {
  if (!mailboxSchema.safeParse(value).success) throw new MailDeliveryError('permanent', 'mail_invalid_address');
}

function assertMessage(message: MailMessage): void {
  assertMailbox(message.to);
  if (/[\r\n\x00]/.test(message.subject)) throw new MailDeliveryError('permanent', 'mail_invalid_subject');
}

function smtpDeliveryError(error: unknown): MailDeliveryError {
  if (error instanceof MailDeliveryError) return error;
  const failure = error as { code?: unknown; originalCode?: unknown; responseCode?: unknown; timeoutType?: unknown } | null;
  const status = typeof failure?.responseCode === 'number' ? failure.responseCode : 0;
  if (status >= 400 && status < 500) return new MailDeliveryError('transient', 'smtp_temporarily_rejected');
  const systemCode = typeof failure?.originalCode === 'string' ? failure.originalCode : failure?.code;
  if (failure?.code === 'ETLS' || (typeof systemCode === 'string' &&
      /^(?:ERR_TLS_CERT_|CERT_|SELF_SIGNED_CERT_IN_CHAIN$|DEPTH_ZERO_SELF_SIGNED_CERT$|UNABLE_TO_VERIFY_LEAF_SIGNATURE$|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?$)/.test(systemCode))) {
    return new MailDeliveryError('permanent', 'smtp_tls_required');
  }
  if (failure?.code === 'EAUTH') return new MailDeliveryError('permanent', 'smtp_auth_rejected');
  if (status >= 500 && status < 600) return new MailDeliveryError('permanent', 'smtp_rejected');
  if (systemCode === 'ECONNREFUSED' || failure?.code === 'EDNS' || (failure?.code === 'ETIMEDOUT' &&
      typeof failure.timeoutType === 'string' && /^(?:CONNECT|GREETING|UPGRADE)_TIMEOUT$/.test(failure.timeoutType))) {
    return new MailDeliveryError('transient', 'smtp_unreachable');
  }
  // 丢失最终 SMTP 响应时，服务端可能已收件，不能盲目重发。
  return new MailDeliveryError('unknown', 'smtp_result_unknown');
}

export async function deliverSmtp(
  channel: SmtpChannel,
  message: MailMessage,
  options?: { allowedPrivateHosts?: readonly string[]; assertCurrent?: () => void },
): Promise<void> {
  assertMessage(message);
  assertMailbox(channel.from);
  const host = smtpHost(channel.host);
  if (!host || !Number.isInteger(channel.port) || channel.port < 1 || channel.port > 65535 ||
      !['ssl', 'tls'].includes(channel.encryption) || !channel.username || !channel.password ||
      /[\r\n\x00]/.test(channel.username) || channel.password.includes('\x00')) {
    throw new MailDeliveryError('permanent', 'smtp_invalid_configuration');
  }
  const allowPrivate = options?.allowedPrivateHosts?.some(allowed => smtpHost(allowed) === host) ?? false;
  const address = await pinSmtpAddress(host, allowPrivate);
  options?.assertCurrent?.();
  const mailer = createTransport({
    host: address,
    port: channel.port,
    secure: channel.encryption === 'ssl',
    requireTLS: channel.encryption === 'tls',
    opportunisticTLS: false,
    allowInternalNetworkInterfaces: allowPrivate,
    tls: {
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      servername: isIP(host) ? undefined : host,
      checkServerIdentity: (_, certificate) => checkServerIdentity(host, certificate),
    },
    auth: { user: channel.username, pass: channel.password },
    forceAuth: true,
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 8_000,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    const result = await mailer.sendMail({
      ...message,
      from: channel.from,
      envelope: { from: channel.from, to: [message.to] },
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (result.accepted.length !== 1) throw new MailDeliveryError('unknown', 'smtp_result_unknown');
  } catch (error) {
    throw smtpDeliveryError(error);
  } finally {
    mailer.close();
  }
}

export async function deliverOAuth(
  provider: OAuthProvider,
  identity: string | null,
  accessToken: string,
  message: MailMessage,
  assertCurrent?: () => void,
): Promise<void> {
  assertMessage(message);
  if (!accessToken || /[^\x21-\x7e]/.test(accessToken)) {
    throw new MailDeliveryError('reauthorize', 'oauth_access_token_invalid');
  }

  let payload: object;
  let url: string;
  if (provider === 'gmail') {
    if (!identity) throw new MailDeliveryError('reauthorize', 'oauth_identity_missing');
    assertMailbox(identity);
    try {
      const { message: buffer } = await mime.sendMail({ ...message, from: identity });
      payload = { raw: (buffer as Buffer).toString('base64url') };
    } catch {
      throw new MailDeliveryError('permanent', 'mail_composition_failed');
    }
    url = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
  } else {
    url = 'https://graph.microsoft.com/v1.0/me/sendMail';
    payload = {
      message: {
        subject: message.subject,
        body: { contentType: 'Text', content: message.text },
        toRecipients: [{ emailAddress: { address: message.to } }],
      },
    };
  }

  assertCurrent?.();
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
      headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new MailDeliveryError('unknown', 'provider_delivery_unknown');
  }
  // 投递层不记录正文、访问令牌或上游响应。网络中断及 5xx 可能发生在提供商受理后。
  void response.body?.cancel().catch(() => {});
  if (provider === 'gmail' ? response.status === 200 : response.status === 202) return;
  if (response.status === 401) throw new MailDeliveryError('reauthorize', 'oauth_access_rejected');
  if (response.status === 429) throw new MailDeliveryError('transient', 'provider_throttled');
  if (response.status >= 400 && response.status < 500 && response.status !== 408) {
    throw new MailDeliveryError('permanent', 'provider_rejected');
  }
  throw new MailDeliveryError('unknown', 'provider_delivery_unknown');
}
