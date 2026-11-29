import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { describePushConfig, loadPushConfig, PushTokenStore } from '../src/index.js';

test('push config reports disabled with reasons when no credentials exist', () => {
  const config = loadPushConfig({}, { exists: () => false, home: '/tmp/mebular-push-test' });
  assert.equal(config.enabled, false);
  assert.equal(config.providers.apns, undefined);
  assert.equal(config.providers.fcm, undefined);
  assert.ok(config.reasons.includes('apns-credentials-missing'));
  assert.ok(config.reasons.includes('fcm-credentials-missing'));
  assert.ok(config.reasons.includes('no-push-credentials'));
  assert.equal(describePushConfig(config).enabled, false);
});

test('APNs credentials enable the provider and are redacted in status', () => {
  const config = loadPushConfig({
    MEBULAR_PUSH_APNS_KEY_FILE: '/keys/apns.p8',
    MEBULAR_PUSH_APNS_KEY_ID: 'KEY123',
    MEBULAR_PUSH_APNS_TEAM_ID: 'TEAM123',
    MEBULAR_PUSH_APNS_TOPIC: 'dev.mebular.app',
    MEBULAR_PUSH_APNS_ENV: 'sandbox',
    MEBULAR_PUSH_HTTP_TOKEN: 'admin-secret',
  }, { exists: () => true, home: '/tmp/home' });
  assert.equal(config.enabled, true);
  assert.equal(config.providers.apns?.environment, 'sandbox');
  const summary = JSON.stringify(describePushConfig(config));
  assert.equal(summary.includes('/keys/apns.p8'), false);
  assert.equal(summary.includes('admin-secret'), false);
});

test('FCM inline credentials enable the provider', () => {
  const config = loadPushConfig({
    MEBULAR_PUSH_PROVIDERS: 'fcm',
    MEBULAR_PUSH_FCM_PROJECT_ID: 'project-1',
    MEBULAR_PUSH_FCM_CLIENT_EMAIL: 'push@example.invalid',
    MEBULAR_PUSH_FCM_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----',
  }, { exists: () => true, home: '/tmp/home' });
  assert.equal(config.enabled, true);
  assert.equal(config.providers.fcm?.projectId, 'project-1');
  assert.equal(JSON.stringify(describePushConfig(config)).includes('BEGIN PRIVATE KEY'), false);
});

test('fake provider is never enabled in production', () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const config = loadPushConfig({
      NODE_ENV: 'production',
      MEBULAR_PUSH_PROVIDERS: 'fake',
      MEBULAR_PUSH_ALLOW_TEST_PROVIDER: '1',
    }, { exists: () => true, home: '/tmp/home' });
    assert.equal(config.enabled, false);
    assert.equal(config.testProvider, false);
    assert.ok(config.reasons.includes('test-provider-forbidden-in-production'));
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test('token store maps topic to platform tokens with 0600 persistence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-push-store-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'tokens.json');
  const store = new PushTokenStore({ path });
  await store.add({ topicId: 'topic-a', platform: 'ios', token: 'ios-token' });
  await store.add({ topicId: 'topic-a', platform: 'android', token: 'android-token' });
  await store.add({ topicId: 'topic-b', platform: 'ios', token: 'other-token' });
  assert.equal(await store.size(), 3);
  assert.deepEqual((await store.list('topic-a')).map((target) => target.platform).sort(), ['android', 'ios']);
  assert.equal((await store.list('topic-a'))[0]!.token !== undefined, true);
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }

  const reloaded = new PushTokenStore({ path });
  assert.equal(await reloaded.size(), 3);
  assert.equal(await reloaded.remove('topic-a', 'ios-token'), true);
  assert.equal(await reloaded.remove('topic-a', 'ios-token'), false);
  assert.equal((await reloaded.list('topic-a')).length, 1);

  const raw = await readFile(path, 'utf-8');
  assert.equal(raw.includes('deviceName'), false);
  assert.equal(raw.includes('intent'), false);
});

test('corrupt token store fails closed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-push-corrupt-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'tokens.json');
  await writeFile(path, '{broken', { mode: 0o600 });
  const store = new PushTokenStore({ path });
  await assert.rejects(() => store.load(), /valid JSON/);
});
