import { createHash, createPublicKey, verify, type JsonWebKey } from 'node:crypto';

import {
  ConfidentialClientApplication, InteractionRequiredAuthError, LogLevel, PromptValue, ResponseMode,
  type INetworkModule, type NetworkRequestOptions, type NetworkResponse,
} from '@azure/msal-node';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';

import { MailDeliveryError, type OAuthProvider } from './contracts';

export type OAuthApp = { clientId: string; clientSecret: string; redirectUri: string };
export type OAuthProof = { state: string; verifier: string; nonce: string };
export type OAuthCredential = { account: string | null; tokenCache: string };

const googleScope = 'https://www.googleapis.com/auth/gmail.send';
const microsoftScope = 'https://graph.microsoft.com/Mail.Send';
const microsoftOrigin = 'https://login.microsoftonline.com';
const providerTimeoutMs = 8_000;

function unavailable(): MailDeliveryError {
  return new MailDeliveryError('transient', 'oauth_provider_unavailable');
}

function invalidIdentity(): MailDeliveryError {
  return new MailDeliveryError('permanent', 'oauth_identity_invalid');
}

async function oauthFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(providerTimeoutMs);
  try {
    return await fetch(input, {
      ...init,
      redirect: 'error',
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  } catch {
    throw unavailable();
  }
}

function googleClient(app: OAuthApp): OAuth2Client {
  return new OAuth2Client({
    ...app,
    transporterOptions: {
      fetchImplementation: oauthFetch,
      timeout: providerTimeoutMs,
      // 代码只能兑换一次；网络异常应由调用者决定后续动作。
      retryConfig: { retry: 0 },
    },
  });
}

async function microsoftRequest<T>(
  url: string,
  method: 'GET' | 'POST',
  options?: NetworkRequestOptions,
): Promise<NetworkResponse<T>> {
  if (new URL(url).origin !== microsoftOrigin) throw unavailable();
  const response = await oauthFetch(url, { method, headers: options?.headers, body: options?.body });
  if (response.status >= 500 || response.status === 429 || response.status === 408) {
    void response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  try {
    return {
      headers: Object.fromEntries(response.headers),
      body: await response.json() as T,
      status: response.status,
    };
  } catch {
    throw unavailable();
  }
}

const microsoftNetwork: INetworkModule = {
  sendGetRequestAsync: (url, opts) => microsoftRequest(url, 'GET', opts),
  sendPostRequestAsync: (url, opts) => microsoftRequest(url, 'POST', opts),
};

function microsoftClient(app: OAuthApp): ConfidentialClientApplication {
  return new ConfidentialClientApplication({
    auth: {
      clientId: app.clientId,
      clientSecret: app.clientSecret,
      authority: microsoftOrigin + '/common',
    },
    system: {
      networkClient: microsoftNetwork,
      disableInternalRetries: true,
      loggerOptions: { logLevel: LogLevel.Error, piiLoggingEnabled: false, loggerCallback: () => {} },
    },
  });
}

function errorRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function oauthFailure(failure: unknown, stage: 'authorize' | 'exchange' | 'refresh'): never {
  if (failure instanceof MailDeliveryError) throw failure;
  const record = errorRecord(failure);
  const response = errorRecord(record.response);
  const status = response.status ?? record.status ?? record.statusCode;
  const code = errorRecord(response.data).error ?? record.errorCode ?? record.code;
  if ((typeof status === 'number' && (status >= 500 || status === 429 || status === 408)) ||
      ['temporarily_unavailable', 'server_error', 'network_error', 'timeout'].some(key => code === key)) {
    throw unavailable();
  }
  if (stage === 'refresh' && (failure instanceof InteractionRequiredAuthError ||
      ['invalid_grant', 'interaction_required', 'login_required', 'consent_required', 'no_tokens_found']
        .some(key => code === key))) {
    throw new MailDeliveryError('reauthorize', 'oauth_grant_expired');
  }
  if (['invalid_client', 'unauthorized_client', 'invalid_scope', 'invalid_request'].some(key => code === key)) {
    throw new MailDeliveryError('permanent', 'oauth_application_rejected');
  }
  if (stage === 'exchange' && (code === 'nonce_mismatch' || code === 'invalid_id_token' ||
      code === 'invalid_grant' || (typeof status === 'number' && status >= 400))) {
    throw new MailDeliveryError('permanent', 'oauth_authorization_rejected');
  }
  throw unavailable();
}

export async function getOAuthAuthorizationUrl(
  provider: OAuthProvider,
  app: OAuthApp,
  proof: OAuthProof,
): Promise<string> {
  const challenge = createHash('sha256').update(proof.verifier).digest('base64url');
  try {
    if (provider === 'gmail') {
      const url = new URL(googleClient(app).generateAuthUrl({
        access_type: 'offline',
        prompt: 'select_account consent',
        response_type: 'code',
        scope: ['openid', 'email', googleScope],
        state: proof.state,
        code_challenge: challenge,
        code_challenge_method: CodeChallengeMethod.S256,
      }));
      url.searchParams.set('nonce', proof.nonce);
      return url.toString();
    }

    return await microsoftClient(app).getAuthCodeUrl({
      scopes: [microsoftScope],
      redirectUri: app.redirectUri,
      responseMode: ResponseMode.QUERY,
      prompt: PromptValue.SELECT_ACCOUNT,
      nonce: proof.nonce,
      state: proof.state,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
    });
  } catch (failure) {
    oauthFailure(failure, 'authorize');
  }
}

function safeAccount(account: unknown): string | null {
  return typeof account === 'string' && account.length > 0 && account.length <= 254 && !/[\x00-\x1f\x7f]/.test(account)
    ? account : null;
}

function outlookScopeGranted(scopes: string[]): boolean {
  return scopes.some(scope => ['mail.send', microsoftScope.toLowerCase()].includes(scope.toLowerCase()));
}

function missingScope(): MailDeliveryError {
  return new MailDeliveryError('reauthorize', 'oauth_send_scope_missing');
}

async function verifyMicrosoftIdentity(idToken: string, app: OAuthApp, proof: OAuthProof): Promise<string | null> {
  if (idToken.length === 0 || idToken.length > 32_768 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(idToken)) {
    throw invalidIdentity();
  }
  const [header, body, signature] = idToken.split('.');
  let claims: Record<string, unknown>;
  let envelope: Record<string, unknown>;
  try {
    envelope = errorRecord(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')));
    claims = errorRecord(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
  } catch {
    throw invalidIdentity();
  }
  const { iss, tid, aud, nonce, iat, exp, nbf, sub } = claims;
  const now = Date.now() / 1_000;
  const clockSkew = 60;
  if (envelope.alg !== 'RS256' || typeof envelope.kid !== 'string' ||
      typeof tid !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tid) ||
      iss !== microsoftOrigin + '/' + tid + '/v2.0' || aud !== app.clientId || nonce !== proof.nonce ||
      typeof sub !== 'string' || !sub || typeof iat !== 'number' || iat > now + clockSkew ||
      typeof exp !== 'number' || exp < now - clockSkew || exp <= iat ||
      (nbf !== undefined && (typeof nbf !== 'number' || nbf > now + clockSkew))) {
    throw invalidIdentity();
  }

  // 公用租户密钥也必须和签名密钥自身声明的租户范围匹配。
  const jwks = await microsoftRequest<{ keys?: unknown }>(microsoftOrigin + '/common/discovery/v2.0/keys', 'GET');
  const keys: unknown = jwks.body?.keys;
  if (jwks.status !== 200 || !Array.isArray(keys)) throw unavailable();
  const candidates = keys.map(errorRecord).filter(key => (
    key.kid === envelope.kid && key.kty === 'RSA' && key.use === 'sig' &&
    (key.alg === undefined || key.alg === 'RS256') &&
    typeof key.issuer === 'string' && key.issuer.replace('{tenantid}', tid) === iss
  ));
  const verified = candidates.some(key => {
    try {
      const publicKey = createPublicKey({ key: key as JsonWebKey, format: 'jwk' });
      return verify('RSA-SHA256', Buffer.from(header + '.' + body), publicKey, Buffer.from(signature, 'base64url'));
    } catch {
      return false;
    }
  });
  if (!verified) throw invalidIdentity();
  // 仅作为显示文字；Microsoft 发送以 Graph /me 绑定，不使用此值作为授权或邮件地址。
  return safeAccount(claims.preferred_username) ?? safeAccount(claims.email);
}

function googleCache(refreshToken: string): string {
  return JSON.stringify({ refreshToken });
}

function readCache(credential: OAuthCredential): Record<string, unknown> {
  try {
    const result = errorRecord(JSON.parse(credential.tokenCache));
    if (Object.keys(result).length) return result;
  } catch { /* 旧缓存缺失或损坏时重新绑定。 */ }
  throw new MailDeliveryError('reauthorize', 'oauth_cache_invalid');
}

export async function exchangeOAuthCode(
  provider: OAuthProvider,
  app: OAuthApp,
  proof: OAuthProof,
  code: string,
): Promise<OAuthCredential> {
  try {
    if (provider === 'gmail') {
      const client = googleClient(app);
      const { tokens } = await client.getToken({ code, codeVerifier: proof.verifier });
      if (!tokens.id_token) throw invalidIdentity();
      const { certs } = await client.getFederatedSignonCertsAsync();
      const ticket = await client.verifySignedJwtWithCertsAsync(
        tokens.id_token, certs, app.clientId, ['accounts.google.com', 'https://accounts.google.com'],
      ).catch(() => { throw invalidIdentity(); });
      const claims = ticket.getPayload() as { nonce?: string; email?: string; email_verified?: boolean; sub?: string } | undefined;
      const account = safeAccount(claims?.email);
      if (!account || !claims?.sub || claims.email_verified !== true || claims.nonce !== proof.nonce) throw invalidIdentity();
      if (!tokens.scope?.split(/\s+/).includes(googleScope)) throw missingScope();
      if (!tokens.access_token || !tokens.refresh_token) {
        throw new MailDeliveryError('reauthorize', 'oauth_offline_consent_required');
      }
      return { account, tokenCache: googleCache(tokens.refresh_token) };
    }

    const client = microsoftClient(app);
    const result = await client.acquireTokenByCode({
      code, scopes: [microsoftScope], redirectUri: app.redirectUri,
      codeVerifier: proof.verifier, nonce: proof.nonce,
    });
    if (!result?.account?.homeAccountId || !result.idToken) throw invalidIdentity();
    const account = await verifyMicrosoftIdentity(result.idToken, app, proof);
    if (!outlookScopeGranted(result.scopes)) throw missingScope();
    const msalCache = client.getTokenCache().serialize();
    if (!result.accessToken || !Object.keys(errorRecord(errorRecord(JSON.parse(msalCache)).RefreshToken)).length) {
      throw new MailDeliveryError('reauthorize', 'oauth_offline_consent_required');
    }
    return { account, tokenCache: JSON.stringify({ homeAccountId: result.account.homeAccountId, msalCache }) };
  } catch (failure) {
    oauthFailure(failure, 'exchange');
  }
}

export async function getOAuthAccessToken(
  provider: OAuthProvider,
  app: OAuthApp,
  credential: OAuthCredential,
): Promise<{ accessToken: string; credential: OAuthCredential }> {
  const cache = readCache(credential);
  try {
    if (provider === 'gmail') {
      const { refreshToken } = cache;
      if (typeof refreshToken !== 'string' || !refreshToken) {
        throw new MailDeliveryError('reauthorize', 'oauth_cache_invalid');
      }
      const client = googleClient(app);
      client.setCredentials({ refresh_token: refreshToken });
      let rotatedRefreshToken = refreshToken;
      client.once('tokens', tokens => { rotatedRefreshToken = tokens.refresh_token || refreshToken; });
      const { credentials } = await client.refreshAccessToken();
      if (!credentials.access_token) throw unavailable();
      if (credentials.scope && !credentials.scope.split(/\s+/).includes(googleScope)) throw missingScope();
      return {
        accessToken: credentials.access_token,
        credential: { ...credential, tokenCache: googleCache(rotatedRefreshToken) },
      };
    }

    const { homeAccountId, msalCache } = cache;
    if (typeof homeAccountId !== 'string' || typeof msalCache !== 'string') {
      throw new MailDeliveryError('reauthorize', 'oauth_cache_invalid');
    }
    const client = microsoftClient(app);
    const storage = client.getTokenCache();
    try {
      storage.deserialize(msalCache);
    } catch {
      throw new MailDeliveryError('reauthorize', 'oauth_cache_invalid');
    }
    const account = await storage.getAccountByHomeId(homeAccountId);
    if (!account) throw new MailDeliveryError('reauthorize', 'oauth_cache_invalid');
    const result = await client.acquireTokenSilent({ scopes: [microsoftScope], account });
    if (!result.accessToken) throw unavailable();
    if (!outlookScopeGranted(result.scopes)) throw missingScope();
    return {
      accessToken: result.accessToken,
      credential: { ...credential, tokenCache: JSON.stringify({ homeAccountId, msalCache: storage.serialize() }) },
    };
  } catch (failure) {
    oauthFailure(failure, 'refresh');
  }
}
