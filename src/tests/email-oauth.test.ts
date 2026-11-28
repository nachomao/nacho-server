import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { test, type TestContext } from 'node:test';

import { exchangeOAuthCode, getOAuthAccessToken, getOAuthAuthorizationUrl } from '../services/email/oauth';

const app = {
  clientId: 'aaaabbbb-0000-1111-2222-333344445555',
  clientSecret: 'fixture-secret',
  redirectUri: 'https://example.test/oauth/callback',
};
const proof = {
  state: 'fixture-state',
  nonce: 'fixture-nonce',
  verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
};
const gmailScope = 'https://www.googleapis.com/auth/gmail.send';
const outlookScope = 'https://graph.microsoft.com/Mail.Send';
const tenant = '9188040d-6c67-4c5b-b112-36a304b66dad';
const msIssuer = 'https://login.microsoftonline.com/' + tenant + '/v2.0';
const account = 'fixture@example.test';
const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signingJwk = { ...keyPair.publicKey.export({ format: 'jwk' }), kid: 'fixture-key', use: 'sig' };
const asToken = (claims: Record<string, unknown>) => {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = part({ alg: 'RS256', kid: 'fixture-key', typ: 'JWT' }) + '.' +
    part({ aud: app.clientId, iat: now, nbf: now - 5, exp: now + 600, sub: 'fixture-user', ...claims });
  return body + '.' + createSign('RSA-SHA256').update(body).sign(keyPair.privateKey, 'base64url');
};
const asGoogleId = (changes: Record<string, unknown> = {}) =>
  asToken({ iss: 'https://accounts.google.com', email: account, email_verified: true, nonce: proof.nonce, ...changes });
const asOutlookId = (changes: Record<string, unknown> = {}) =>
  asToken({ iss: msIssuer, tid: tenant, ver: '2.0', preferred_username: account, nonce: proof.nonce, ...changes });

test('authorization URLs use S256, nonce, external chooser and only send and identity permissions', async (t) => {
  const fixture = mockProviders(t, asGoogleId, asOutlookId);
  for (const provider of ['gmail', 'outlook'] as const) {
    const url = new URL(await getOAuthAuthorizationUrl(provider, app, proof));
    assert.equal(url.hostname, provider === 'gmail' ? 'accounts.google.com' : 'login.microsoftonline.com');
    if (provider === 'outlook') assert.equal(url.pathname, '/common/oauth2/v2.0/authorize');
    assert.equal(url.searchParams.get('client_id'), app.clientId);
    assert.equal(url.searchParams.get('redirect_uri'), app.redirectUri);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    assert.equal(url.searchParams.get('nonce'), proof.nonce);
    assert.equal(url.searchParams.get('state'), proof.state);
    assert.equal(url.searchParams.get('client_secret'), null);
    assert.match(url.searchParams.get('prompt') ?? '', /\bselect_account\b/);
    const scopes = new Set(url.searchParams.get('scope')?.split(/\s+/));
    if (provider === 'gmail') {
      assert.equal(url.searchParams.get('access_type'), 'offline');
      assert.deepEqual(scopes, new Set(['openid', 'email', gmailScope]));
    } else {
      assert.ok(scopes.has('offline_access'));
      assert.ok(scopes.has(outlookScope));
      assert.ok([...scopes].every(value => ['openid', 'profile', 'email', 'offline_access', outlookScope].includes(value)));
    }
  }
  assert.equal(fixture.requests.filter(r => r.path.endsWith('/token')).length, 0);
});

test('Google exchanges PKCE code, verifies sender and refreshes using the stored opaque cache', async (t) => {
  const { requests } = mockProviders(t, asGoogleId, asOutlookId);
  const credential = await exchangeOAuthCode('gmail', app, proof, 'google-code');
  assert.equal(credential.account, account);
  assert.ok(credential.tokenCache.length > 0);
  const exchanged = requests.find(r => r.params.get('code') === 'google-code');
  assert.equal(exchanged?.params.get('code_verifier'), proof.verifier);
  assert.equal(exchanged?.params.get('redirect_uri'), app.redirectUri);
  assert.equal(exchanged?.params.get('grant_type'), 'authorization_code');
  const refreshed = await getOAuthAccessToken('gmail', app, credential);
  assert.equal(refreshed.accessToken, 'google-access-refreshed');
  assert.equal(refreshed.credential.account, account);
  assert.equal(requests.find(r => r.params.get('grant_type') === 'refresh_token')?.params.get('refresh_token'), 'google-refresh-1');
  await getOAuthAccessToken('gmail', app, refreshed.credential);
  assert.equal(requests.filter(r => r.params.get('grant_type') === 'refresh_token').at(-1)?.params.get('refresh_token'), 'google-refresh-2');
});

test('Microsoft exchanges PKCE code, validates signed tenant identity and refreshes the per-account MSAL cache', async (t) => {
  const { requests } = mockProviders(t, asGoogleId, asOutlookId);
  const credential = await exchangeOAuthCode('outlook', app, proof, 'outlook-code');
  assert.equal(credential.account, account);
  assert.ok(credential.tokenCache.length > 0);
  const exchanged = requests.find(r => r.params.get('code') === 'outlook-code');
  assert.equal(exchanged?.params.get('code_verifier'), proof.verifier);
  assert.equal(exchanged?.params.get('grant_type'), 'authorization_code');
  const refreshed = await getOAuthAccessToken('outlook', app, credential);
  assert.equal(refreshed.accessToken, 'outlook-access-refreshed');
  assert.equal(refreshed.credential.account, account);
  assert.equal(requests.find(r => r.params.get('grant_type') === 'refresh_token')?.params.get('refresh_token'), 'outlook-refresh-1');
  await getOAuthAccessToken('outlook', app, refreshed.credential);
  assert.equal(requests.filter(r => r.params.get('grant_type') === 'refresh_token').at(-1)?.params.get('refresh_token'), 'outlook-refresh-2');
});

test('Google and Microsoft refuse invalid nonce, audience, or signature without exposing token claims', async (t) => {
  const google = () => asGoogleId({ nonce: 'wrong-nonce' });
  let microsoft = () => asOutlookId({ nonce: 'wrong-nonce' });
  mockProviders(t, google, () => microsoft());
  const sanitized = (error: unknown) => {
    const result = error as { kind: string; message: string; cause?: unknown };
    return result.kind === 'permanent' && !result.message.includes(account) && result.cause === undefined;
  };
  await assert.rejects(exchangeOAuthCode('gmail', app, proof, 'google-code'), sanitized);
  await assert.rejects(exchangeOAuthCode('outlook', app, proof, 'outlook-code'), sanitized);
  microsoft = () => asOutlookId({ aud: 'not-this-client' });
  await assert.rejects(exchangeOAuthCode('outlook', app, proof, 'outlook-code'), sanitized);
  microsoft = () => asOutlookId().split('.').slice(0, 2).join('.') + '.YQ';
  await assert.rejects(exchangeOAuthCode('outlook', app, proof, 'outlook-code'), sanitized);
});

test('refresh revocation requests reauthorization, whereas provider failures remain transient', async (t) => {
  const fixture = mockProviders(t, asGoogleId, asOutlookId);
  for (const provider of ['gmail', 'outlook'] as const) {
    const credential = await exchangeOAuthCode(provider, app, proof, 'fixture-code');
    fixture.setRefreshResponse(503, { error: 'temporarily_unavailable', error_description: 'do-not-log-this' });
    await assert.rejects(getOAuthAccessToken(provider, app, credential), { kind: 'transient' });
    fixture.setRefreshResponse(400, { error: 'invalid_grant', error_description: 'do-not-log-this' });
    await assert.rejects(getOAuthAccessToken(provider, app, credential), (error: unknown) =>
      (error as { kind: string }).kind === 'reauthorize' && !(error as Error).message.includes('do-not-log-this'));
    fixture.setRefreshResponse(200, {});
  }
});

function mockProviders(t: TestContext, googleId: () => string, outlookId: () => string) {
  const requests: Array<{ path: string; params: URLSearchParams }> = [];
  let refreshResponse: { status: number; data: object } | undefined;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const params = new URLSearchParams(input instanceof Request ? await input.text() : String(options?.body ?? ''));
    requests.push({ path: url.pathname, params });
    if (url.hostname === 'www.googleapis.com' && url.pathname.includes('/oauth2/v1/certs')) {
      return Response.json({ 'fixture-key': keyPair.publicKey.export({ type: 'spki', format: 'pem' }) });
    }
    if (url.hostname === 'www.googleapis.com' && url.pathname.includes('/oauth2/v3/certs')) {
      return Response.json({ keys: [signingJwk] });
    }
    if (url.hostname === 'login.microsoftonline.com') {
      if (url.pathname.endsWith('/keys')) {
        return Response.json({ keys: [{ ...signingJwk, issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }] });
      }
      if (url.pathname.endsWith('/.well-known/openid-configuration')) {
        const base = url.origin + '/' + url.pathname.split('/')[1];
        return Response.json({
          authorization_endpoint: base + '/oauth2/v2.0/authorize',
          token_endpoint: base + '/oauth2/v2.0/token',
          issuer: (base.endsWith('/common') ? url.origin + '/{tenantid}' : base) + '/v2.0',
          jwks_uri: base + '/discovery/v2.0/keys',
          end_session_endpoint: base + '/oauth2/v2.0/logout',
        });
      }
      if (url.pathname === '/common/discovery/instance') {
        return Response.json({ tenant_discovery_endpoint: url.origin + '/common/v2.0/.well-known/openid-configuration', metadata: [] });
      }
    }
    if ((url.hostname === 'oauth2.googleapis.com' || url.hostname === 'login.microsoftonline.com') && url.pathname.endsWith('/token')) {
      const microsoft = url.hostname === 'login.microsoftonline.com';
      const refreshing = params.get('grant_type') === 'refresh_token';
      if (refreshing && refreshResponse && refreshResponse.status !== 200) {
        return Response.json(refreshResponse.data, { status: refreshResponse.status });
      }
      const prefix = microsoft ? 'outlook' : 'google';
      return Response.json({
        access_token: prefix + (refreshing ? '-access-refreshed' : '-access'),
        token_type: 'Bearer',
        refresh_token: prefix + (refreshing ? '-refresh-2' : '-refresh-1'),
        scope: microsoft ? outlookScope : 'openid email ' + gmailScope,
        expires_in: microsoft ? 1 : 3600,
        ...(!refreshing ? { id_token: microsoft ? outlookId() : googleId() } : {}),
        ...(microsoft ? {
          client_info: Buffer.from(JSON.stringify({ uid: 'fixture-user', utid: tenant })).toString('base64url'),
        } : {}),
      });
    }
    assert.fail('Unexpected provider request: ' + url.origin + url.pathname);
  });
  return { requests, setRefreshResponse(status: number, data: object) { refreshResponse = { status, data }; } };
}
