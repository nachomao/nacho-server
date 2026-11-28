import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';
import { promisify } from 'node:util';

import { deliverOAuth, deliverSmtp } from '../services/email/transport';

const message = { to: 'recipient@example.test', subject: '邮件测试', text: '纯文本 <not markup>' };
const sender = 'sender@example.test';
const smtp = {
  host: '127.0.0.1', port: 2525, encryption: 'tls' as const,
  from: sender, username: sender, password: 'smtp-fixture-secret',
};

test('SMTP blocks loopback, RFC1918, metadata, IPv6 mapped private and URL syntax by default', async () => {
  for (const host of ['127.0.0.1', '192.168.1.10', '169.254.169.254', '100.100.100.200', '::1',
    '::ffff:127.0.0.1', 'fc00::abcd', 'smtp://example.test:2525', '2130706433']) {
    await assert.rejects(deliverSmtp({ ...smtp, host }, message), { kind: 'permanent' }, host);
  }
});

test('SMTP never sends credentials to explicitly allowed local server without STARTTLS', async (t) => {
  const commands: string[] = [];
  const server = createServer(socket => {
    socket.write('220 fixture ready\r\n');
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk: string) => {
      for (const line of chunk.trim().split(/\r?\n/)) {
        if (!line) continue;
        commands.push(line);
        if (line.startsWith('EHLO')) socket.write('250 fixture\r\n');
        else if (line === 'STARTTLS') socket.write('502 fixture no STARTTLS\r\n');
        else if (line.startsWith('QUIT')) socket.end('221 bye\r\n');
        else socket.write('500 unexpected\r\n');
      }
    });
  });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const named = server.address();
  assert.ok(named !== null && typeof named === 'object');
  await assert.rejects(deliverSmtp({ ...smtp, port: named.port }, message, { allowedPrivateHosts: ['127.0.0.1'] }), { kind: 'permanent' });
  assert.ok(commands.includes('STARTTLS'));
  assert.ok(commands.every(line => !/^(AUTH|MAIL FROM)/i.test(line)));
});

test('Gmail submits one base64url encoded MIME text email solely through users/me/messages/send', async (t) => {
  const requests: Array<{ url: string; options?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    requests.push({ url, options });
    return Response.json({ id: 'sent-fixture' });
  });
  await deliverOAuth('gmail', sender, 'access-fixture', message);
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(options?.method, 'POST');
  assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer access-fixture');
  assert.equal(options?.redirect, 'error');
  const { raw } = JSON.parse(String(options?.body));
  assert.match(raw, /^[a-zA-Z0-9_-]+$/);
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(mime, /^From: sender@example\.test\r$/m);
  assert.match(mime, /^To: recipient@example\.test\r$/m);
  assert.match(mime, /^Content-Type: text\/plain; charset=utf-8\r$/im);
  assert.doesNotMatch(mime, /text\/html/i);
});

test('Outlook delivers as /me and does not retry an ambiguous request', async (t) => {
  const requests: Array<{ url: string; options?: RequestInit }> = [];
  let accepted = true;
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    requests.push({ url, options });
    if (!accepted) throw new Error('fixture credential or response body that must not leak');
    return new Response(null, { status: 202 });
  });
  await deliverOAuth('outlook', null, 'access-fixture', message);
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url, 'https://graph.microsoft.com/v1.0/me/sendMail');
  assert.equal(options?.method, 'POST');
  const body = JSON.parse(String(options?.body));
  assert.deepEqual(body.message, {
    subject: message.subject,
    body: { contentType: 'Text', content: message.text },
    toRecipients: [{ emailAddress: { address: message.to } }],
  });
  accepted = false;
  await assert.rejects(deliverOAuth('outlook', null, 'access-fixture', message), (error: unknown) =>
    (error as { kind: string }).kind === 'unknown' && !(error as Error).message.includes('fixture credential'));
  assert.equal(requests.length, 2);
});

test('an explicit provider throttle is transient, a bad token needs reauthorization, and 5xx delivery is ambiguous', async (t) => {
  let status = 429;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'not returned' }, { status }));
  await assert.rejects(deliverOAuth('gmail', sender, 'access-fixture', message), { kind: 'transient' });
  status = 401;
  await assert.rejects(deliverOAuth('gmail', sender, 'access-fixture', message), { kind: 'reauthorize' });
  status = 503;
  await assert.rejects(deliverOAuth('outlook', null, 'access-fixture', message), { kind: 'unknown' });
});

test('rejects email header injection before making a provider request', async (t) => {
  let called = false;
  t.mock.method(globalThis, 'fetch', async () => {
    called = true;
    return new Response(null, { status: 202 });
  });
  await assert.rejects(deliverOAuth('outlook', null, 'access-fixture', { ...message, to: 'a@b.test\r\nBcc: c@d.test' }), { kind: 'permanent' });
  await assert.rejects(deliverOAuth('gmail', sender, 'access-fixture', { ...message, subject: 'a\nBcc: c@d.test' }), { kind: 'permanent' });
  assert.equal(called, false);
});

// 仅供测试、非生产密钥；证书只适用于回环地址，信任只传入测试子进程。
const fixtureCert = '-----BEGIN CERTIFICATE-----\n' +
  'MIIBZzCCAQ2gAwIBAgIBATAKBggqhkjOPQQDAjAUMRIwEAYDVQQDDAlsb2NhbGhv\n' +
  'c3QwIBcNMjAwMTAxMDAwMDAwWhgPMjA1MDAxMDEwMDAwMDBaMBQxEjAQBgNVBAMM\n' +
  'CWxvY2FsaG9zdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABFYOjczfYa/22sBl\n' +
  '43jrW/caIoQNNiEjWOYaQ/698BstlkRZ+5flUNPUrd9O2hg6LE6Lmg+yRf6sTK1e\n' +
  'y5iLMvOjTjBMMA8GA1UdEwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0\n' +
  'hwR/AAABMB0GA1UdDgQWBBQltatJR80ZmHise+I4m3N30dc4QjAKBggqhkjOPQQD\n' +
  'AgNIADBFAiEAwScbyXF+Vj+xDxfKIrwg6dHy6yuJsG2h4IQBg99vqusCIF85sQkY\n' +
  'Hcksbu3kuXs6StnnLYC9kyD0ZjdNkKdyIW1N\n-----END CERTIFICATE-----\n';
const fixtureKey = '-----BEGIN PRIVATE KEY-----\n' +
  'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Jvu6D1kmBCoc4Of\n' +
  '92osWfWKPKuqB6MRb3M0Ufgo1zOhRANCAARWDo3M32Gv9trAZeN461v3GiKEDTYh\n' +
  'I1jmGkP+vfAbLZZEWfuX5VDT1K3fTtoYOixOi5oPskX+rEytXsuYizLz\n-----END PRIVATE KEY-----\n';

test('SMTP accepts implicit TLS and STARTTLS with a trusted server identity', async (t) => {
  const ca = fixtureCaFile(t);
  for (const encryption of ['ssl', 'tls'] as const) {
    const fixture = await startTlsSmtpFixture(t, encryption);
    assert.equal(await smtpFromChild({ ...smtp, port: fixture.port, encryption }, ca), 'accepted');
    assert.equal(fixture.messages.length, 1);
    assert.match(fixture.messages[0], /Content-Type: text\/plain; charset=utf-8/i);
    assert.ok(fixture.commands.some(command => command.text === 'AUTH PLAIN' && command.encrypted === true));
    assert.ok(fixture.commands.every(command => command.encrypted || /^(EHLO|STARTTLS)/.test(command.text)));
    if (encryption === 'tls') assert.ok(fixture.commands.some(command => command.text === 'STARTTLS'));
  }
});

test('SMTP rejects an untrusted certificate and a trusted certificate for the wrong hostname before AUTH', async (t) => {
  const ca = fixtureCaFile(t);
  const fixture = await startTlsSmtpFixture(t, 'ssl');
  const base = { ...smtp, port: fixture.port, encryption: 'ssl' as const };
  assert.match(await smtpFromChild(base), /^permanent:smtp_tls_required$/);
  assert.match(await smtpFromChild({ ...base, host: 'smtp-fixture.invalid' }, ca), /^permanent:smtp_tls_required$/);
  assert.equal(fixture.commands.length, 0);
  assert.equal(fixture.messages.length, 0);
});

test('SMTP does not fall back to an anonymous transaction when AUTH is missing', async (t) => {
  const ca = fixtureCaFile(t);
  const fixture = await startTlsSmtpFixture(t, 'ssl', false, false);
  const result = await smtpFromChild({ ...smtp, port: fixture.port, encryption: 'ssl' }, ca);
  assert.equal(result, 'permanent:smtp_auth_rejected');
  assert.equal(fixture.messages.length, 0);
});

test('SMTP with no final DATA receipt reports unknown and performs no second send', async (t) => {
  const ca = fixtureCaFile(t);
  const fixture = await startTlsSmtpFixture(t, 'ssl', true);
  const result = await smtpFromChild({ ...smtp, port: fixture.port, encryption: 'ssl' }, ca);
  assert.match(result, /^unknown:/);
  assert.equal(fixture.messages.length, 1);
  assert.equal(fixture.commands.filter(command => command.text === 'DATA').length, 1);
});

function fixtureCaFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'nacho-smtp-fixture-'));
  const ca = join(dir, 'loopback.pem');
  writeFileSync(ca, fixtureCert, 'utf8');
  t.after(() => rmSync(ca, { force: true }));
  t.after(() => rmdirSync(dir));
  return ca;
}

async function smtpFromChild(
  channel: Omit<typeof smtp, 'encryption'> & { encryption: 'ssl' | 'tls' },
  ca = '',
): Promise<string> {
  const script = [
    'const fs = require("node:dns/promises");',
    'const lookup = fs.lookup;',
    'fs.lookup = (hostname, opts) => hostname === "smtp-fixture.invalid" ?',
    '  Promise.resolve([{address:"127.0.0.1", family:4}]) : lookup(hostname, opts);',
    'const [path, channel, message] = JSON.parse(process.argv[1]);',
    'const {deliverSmtp} = require(path);',
    'deliverSmtp(channel, message, {allowedPrivateHosts:[channel.host]}).then(',
    '  () => console.log("accepted"), error => console.log(error.kind + ":" + error.code));',
  ].join('\n');
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--eval', script, JSON.stringify([join(__dirname, '..', 'services', 'email', 'transport'), channel, message]),
  ], { env: { ...process.env, NODE_EXTRA_CA_CERTS: ca, NODE_TLS_REJECT_UNAUTHORIZED: '1' }, timeout: 10_000 });
  return stdout.trim();
}

async function startTlsSmtpFixture(t: TestContext, encryption: 'ssl' | 'tls', dropReceipt = false, supportAuth = true) {
  const credentials = { key: fixtureKey, cert: fixtureCert };
  const sockets = new Set<Socket>();
  const commands: Array<{ text: string; encrypted: boolean }> = [];
  const messages: string[] = [];
  function attach(socket: Socket, encrypted: boolean, greet: boolean) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (greet) socket.write('220 fixture ready\r\n');
    let input = '';
    let data: string[] | null = null;
    socket.on('data', onData);
    function onData(chunk: Buffer) {
      input += chunk.toString('utf8');
      for (let end = input.indexOf('\r\n'); end >= 0; end = input.indexOf('\r\n')) {
        const text = input.slice(0, end);
        input = input.slice(end + 2);
        if (data !== null) {
          if (text === '.') {
            messages.push(data.join('\r\n'));
            data = null;
            if (dropReceipt) { socket.destroy(); return; }
            socket.write('250 queued\r\n');
          } else data.push(text);
          continue;
        }
        commands.push({ text: /^AUTH PLAIN /.test(text) ? 'AUTH PLAIN' : text, encrypted });
        if (text.startsWith('EHLO')) {
          socket.write(encrypted ? (supportAuth ? '250-fixture\r\n250 AUTH PLAIN\r\n' : '250 fixture\r\n') : '250-fixture\r\n250 STARTTLS\r\n');
        } else if (text === 'STARTTLS' && !encrypted) {
          socket.removeListener('data', onData);
          socket.write('220 go ahead\r\n');
          const tls = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext(credentials) });
          attach(tls, true, false);
          return;
        } else if (!encrypted) socket.write('530 TLS first\r\n');
        else if (text.startsWith('AUTH PLAIN ') && supportAuth) {
          const decoded = Buffer.from(text.slice(11), 'base64').toString();
          socket.write(decoded === '\0' + smtp.username + '\0' + smtp.password ? '235 authenticator passed\r\n' : '535 auth failure\r\n');
        } else if (text.startsWith('MAIL FROM:') || text.startsWith('RCPT TO:')) socket.write('250 OK\r\n');
        else if (text === 'DATA') {
          data = [];
          socket.write('354 send data\r\n');
        } else if (text === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('500 invalid command\r\n');
      }
    }
  }
  const server = encryption === 'ssl'
    ? createTlsServer(credentials, socket => attach(socket, true, true))
    : createServer(socket => attach(socket, false, true));
  t.after(() => new Promise<void>(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { port: address.port, commands, messages };
}


test('a canceled or reconfigured mail cannot start SMTP or Gmail submission after asynchronous preparation', async (t) => {
  const stopped = { kind: 'permanent', code: 'configuration_changed' };
  const assertCurrent = () => { throw Object.assign(new Error('configuration_changed'), stopped); };
  const fixture = await startTlsSmtpFixture(t, 'ssl');
  await assert.rejects(deliverSmtp({ ...smtp, port: fixture.port, encryption: 'ssl' }, message, {
    allowedPrivateHosts: ['127.0.0.1'], assertCurrent,
  }), stopped);
  assert.equal(fixture.messages.length, 0);
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  await assert.rejects(deliverOAuth('gmail', sender, 'access-fixture', message, assertCurrent), stopped);
  assert.equal(request.mock.callCount(), 0);
});


test('SMTP greeting timeout is known not to have submitted mail and can retry', async (t) => {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await assert.rejects(deliverSmtp({ ...smtp, port: address.port, encryption: 'tls' }, message, {
    allowedPrivateHosts: ['127.0.0.1'],
  }), { kind: 'transient', code: 'smtp_unreachable' });
});
