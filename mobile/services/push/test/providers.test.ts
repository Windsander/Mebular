import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { uuidv4 } from '@mebular/mobile-protocol';
import {
  ApnsProvider,
  FcmProvider,
  FakePushProvider,
  PushService,
  PushTokenStore,
  createPushService,
  loadApnsPrivateKey,
  loadPushConfig,
  signApnsJwt,
  signFcmServiceAccountJwt,
  type ApnsHttpRequest,
  type PushProvider,
} from '../src/index.js';

function decodeJwt(token: string): { header: Record<string, unknown>; claims: Record<string, unknown>; signingInput: string; signature: string } {
  const [header, claims, signature] = token.split('.');
  assert.ok(header && claims && signature);
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf-8')) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf-8')) as Record<string, unknown>,
    signingInput: `${header}.${claims}`,
    signature,
  };
}

test('push service sends only generic content to every matching provider', async () => {
  const store = new PushTokenStore();
  await store.add({ topicId: 'topic', platform: 'ios', token: 'ios-token' });
  await store.add({ topicId: 'topic', platform: 'android', token: 'android-token' });
  const ios = new FakePushProvider();
  const android = new FakePushProvider();
  const service = new PushService({ providers: { ios, android }, store });
  const messageId = uuidv4();
  const result = await service.handleHint({ messageId, topicId: 'topic' });
  assert.equal(result.delivered, 2);
  assert.equal(result.failed, 0);
  assert.equal(ios.sent.length, 1);
  assert.equal(android.sent.length, 1);
  assert.deepEqual(ios.sent[0]!.message, {
    title: 'Mebular',
    body: 'You have a new secure message.',
    messageId,
  });
  assert.equal('intent' in ios.sent[0]!.message, false);
  assert.equal('topicId' in ios.sent[0]!.message, false);
});

test('push service dedupes the same message id and counts provider failures', async () => {
  const store = new PushTokenStore();
  await store.add({ topicId: 'topic', platform: 'ios', token: 'ios-token' });
  const ios = new FakePushProvider();
  ios.fail('ios', 'RATE_LIMITED', true);
  const service = new PushService({ providers: { ios }, store });
  const messageId = uuidv4();
  const first = await service.handleHint({ messageId, topicId: 'topic' });
  assert.equal(first.delivered, 0);
  assert.equal(first.failed, 1);
  const second = await service.handleHint({ messageId, topicId: 'topic' });
  assert.equal(second.deduped, true);
  assert.equal(ios.sent.length, 1);
});

test('unknown topics are no-ops and extra hint fields never reach providers', async () => {
  const store = new PushTokenStore();
  await store.add({ topicId: 'topic', platform: 'ios', token: 'ios-token' });
  const ios = new FakePushProvider();
  const service = new PushService({ providers: { ios }, store });
  const empty = await service.handleHint({ messageId: uuidv4(), topicId: 'missing' });
  assert.equal(empty.delivered, 0);
  const messageId = uuidv4();
  await service.handleHint({
    messageId,
    topicId: 'topic',
    intent: 'delete production',
    deviceName: 'secret',
  } as never);
  assert.deepEqual(Object.keys(ios.sent[0]!.message).sort(), ['body', 'messageId', 'title']);
});

test('createPushService refuses fake providers in production and reports disabled config', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const config = {
      enabled: true,
      providers: {},
      testProvider: true,
      allowTestProvider: true,
      storePath: join(tmpdir(), 'unused-push-tokens.json'),
      reasons: [],
    };
    const created = await createPushService(config);
    assert.equal(created.enabled, false);
    assert.ok(created.reasons.includes('test-provider-forbidden-in-production'));
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
  const disabled = await createPushService(loadPushConfig({}, { exists: () => false, home: tmpdir() }));
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.service, undefined);
});

test('APNs JWT uses ES256 and the expected header/claims', async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  const jwt = await signApnsJwt(keyPair.privateKey, 'KEY123', 'TEAM123', 1_700_000_000_000);
  const decoded = decodeJwt(jwt);
  assert.deepEqual(decoded.header, { alg: 'ES256', kid: 'KEY123' });
  assert.equal(decoded.claims.iss, 'TEAM123');
  assert.equal(decoded.claims.iat, 1_700_000_000);
  assert.match(decoded.signature, /^[A-Za-z0-9_-]+$/);
});

test('APNs provider sends a generic payload and maps provider errors', async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  const requests: ApnsHttpRequest[] = [];
  let status = 200;
  const provider = new ApnsProvider({
    keyId: 'KEY',
    teamId: 'TEAM',
    topic: 'dev.mebular.app',
    environment: 'sandbox',
    privateKey: keyPair.privateKey,
    http: {
      request: async (request) => {
        requests.push(request);
        return { status };
      },
    },
  });
  const messageId = uuidv4();
  const result = await provider.send(
    { topicId: 'topic', platform: 'ios', token: 'device-token', updatedAt: 1 },
    { title: 'Mebular', body: 'You have a new secure message.', messageId },
  );
  assert.equal(result.ok, true);
  assert.equal(requests[0]!.host, 'api.sandbox.push.apple.com');
  assert.equal(requests[0]!.path, '/3/device/device-token');
  assert.equal(requests[0]!.headers['apns-topic'], 'dev.mebular.app');
  assert.equal(requests[0]!.headers['apns-id'], messageId);
  const payload = JSON.parse(requests[0]!.body) as Record<string, unknown>;
  assert.equal(JSON.stringify(payload).includes('intent'), false);
  assert.deepEqual((payload as any).mebular, { messageId });

  status = 410;
  const failed = await provider.send(
    { topicId: 'topic', platform: 'ios', token: 'gone', updatedAt: 1 },
    { title: 'Mebular', body: 'You have a new secure message.', messageId },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'UNREGISTERED');
});

test('loadApnsPrivateKey accepts a PKCS8 .p8 file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-apns-key-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----\n`;
  const path = join(dir, 'apns.p8');
  await writeFile(path, pem, { mode: 0o600 });
  const key = await loadApnsPrivateKey(path);
  assert.equal(key.type, 'private');
});

test('FCM JWT is RS256 and FCM provider sends messageId-only data', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwt = signFcmServiceAccountJwt({
    clientEmail: 'push@example.invalid',
    privateKey,
    tokenUri: 'https://oauth2.googleapis.com/token',
    now: 1_700_000_000_000,
  });
  const decoded = decodeJwt(jwt);
  assert.deepEqual(decoded.header, { alg: 'RS256', typ: 'JWT' });
  assert.equal(decoded.claims.iss, 'push@example.invalid');
  assert.equal(decoded.claims.exp, 1_700_003_600);
  const verify = await import('node:crypto').then((crypto) => crypto.createVerify('RSA-SHA256'));
  verify.update(decoded.signingInput);
  verify.end();
  assert.equal(verify.verify(publicKey, Buffer.from(decoded.signature, 'base64url')), true);

  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('oauth2')) {
      return new Response(JSON.stringify({ access_token: 'access-token', expires_in: 3600 }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const provider = new FcmProvider({
    projectId: 'project-1',
    clientEmail: 'push@example.invalid',
    privateKeyPem: pem,
    fetchImpl,
  });
  const messageId = uuidv4();
  const result = await provider.send(
    { topicId: 'topic', platform: 'android', token: 'android-token', updatedAt: 1 },
    { title: 'Mebular', body: 'You have a new secure message.', messageId },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  const body = JSON.parse(String(calls[1]!.init?.body)) as any;
  assert.equal(body.message.data.messageId, messageId);
  assert.equal(JSON.stringify(body).includes('intent'), false);
  assert.equal(JSON.stringify(body).includes('deviceName'), false);
  assert.equal(calls[1]!.init?.headers !== undefined, true);
});

test('FCM provider maps a missing registration to a non-retryable error', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  let call = 0;
  const fetchImpl = (async () => {
    call += 1;
    if (call === 1) return new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }), { status: 200 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const provider = new FcmProvider({
    projectId: 'project-1',
    clientEmail: 'push@example.invalid',
    privateKeyPem: pem,
    fetchImpl,
  });
  const result = await provider.send(
    { topicId: 'topic', platform: 'android', token: 'gone', updatedAt: 1 },
    { title: 'Mebular', body: 'You have a new secure message.', messageId: uuidv4() },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'UNREGISTERED');
  assert.equal(result.retryable, false);
});

test('provider platform mismatch never calls APNs/FCM', async () => {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']) as CryptoKeyPair;
  const apns = new ApnsProvider({
    keyId: 'K',
    teamId: 'T',
    topic: 'topic',
    environment: 'production',
    privateKey: keyPair.privateKey,
    http: { request: async () => { throw new Error('must not call'); } },
  });
  const result = await apns.send(
    { topicId: 'topic', platform: 'android', token: 'android', updatedAt: 1 },
    { title: 'Mebular', body: 'You have a new secure message.', messageId: uuidv4() },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'PLATFORM_MISMATCH');
});
