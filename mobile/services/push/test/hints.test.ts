import assert from 'node:assert/strict';
import test from 'node:test';
import { uuidv4 } from '@mebular/mobile-protocol';
import {
  PushService,
  PushTokenStore,
  createPushHttpServer,
  NtfyPushHintSource,
  parsePushHint,
} from '../src/index.js';
import { startNtfyTestRelay, waitFor } from '../../../packages/transport-ntfy/test/fixture.js';
import { TestPushProvider } from './support/test-provider.js';

test('HTTP hint endpoint accepts only messageId/topicId and never echoes tokens', async (t) => {
  const store = new PushTokenStore();
  await store.add({ topicId: 'topic-1', platform: 'ios', token: 'secret-ios-token' });
  const provider = new TestPushProvider();
  const service = new PushService({ providers: { ios: provider }, store });
  const http = await createPushHttpServer({
    service,
    store,
    http: { host: '127.0.0.1', port: 0, token: 'admin-secret' },
  });
  t.after(async () => {
    await http.close();
  });
  const base = `http://127.0.0.1:${http.port}`;
  const unauthorized = await fetch(`${base}/v1/push/hint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ v: 1, messageId: uuidv4(), topicId: 'topic-1' }),
  });
  assert.equal(unauthorized.status, 401);

  const messageId = uuidv4();
  const response = await fetch(`${base}/v1/push/hint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin-secret' },
    body: JSON.stringify({
      v: 1,
      type: 'push.hint',
      messageId,
      topicId: 'topic-1',
      intent: 'delete production',
      deviceName: 'secret mac',
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.delivered, 1);
  assert.equal(JSON.stringify(body).includes('secret-ios-token'), false);
  assert.equal(JSON.stringify(body).includes('admin-secret'), false);
  assert.deepEqual(provider.sent[0]!.message, {
    title: 'Mebular',
    body: 'You have a new secure message.',
    messageId,
  });
});

test('ntfy push hint source forwards only generic hints', async (t) => {
  const relay = await startNtfyTestRelay();
  const hints: Array<{ messageId: string; topicId: string }> = [];
  const source = new NtfyPushHintSource({
    relay: { url: relay.url, topic: 'push-hints', subscribeMode: 'websocket' },
    fallbackTopicId: 'topic-1',
    onHint: (hint) => {
      hints.push(hint);
    },
  });
  source.start();
  t.after(async () => {
    await source.stop();
    await relay.close();
  });
  await waitFor(() => source.health().connected);
  const messageId = uuidv4();
  relay.publishRaw('push-hints', JSON.stringify({
    v: 1,
    type: 'push.hint',
    messageId,
    topicId: 'topic-1',
    intent: 'leaked',
  }));
  relay.publishRaw('push-hints', JSON.stringify({ v: 1, messageId: 'bad', topicId: 'topic-1' }));
  await waitFor(() => hints.length === 1);
  assert.deepEqual(hints[0], { messageId, topicId: 'topic-1' });
});

test('parsePushHint requires v1 and a UUID message id', () => {
  assert.equal(parsePushHint({ v: 1, messageId: uuidv4(), topicId: 'topic' })?.topicId, 'topic');
  assert.equal(parsePushHint({ v: 1, messageId: 'not-a-uuid', topicId: 'topic' }), null);
});
