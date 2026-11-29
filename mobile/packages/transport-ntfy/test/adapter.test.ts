import assert from 'node:assert/strict';
import test from 'node:test';
import { uuidv4, type Envelope } from '@mebular/mobile-protocol';
import {
  NtfyClientTransport,
  NtfyTopicTransport,
  TransportError,
  createMasTransport,
} from '../src/index.js';
import { startNtfyTestRelay, waitFor } from './fixture.js';

function envelope(id = uuidv4(), toId = 'mas-1'): Envelope {
  return {
    v: 1,
    id,
    kind: 'access.granted',
    from: {
      role: 'mas',
      id: 'mas-1',
      signPublicKey: 'mas-sign-key',
      encPublicKey: 'mas-enc-key',
    },
    to: {
      role: 'device',
      id: toId,
      signPublicKey: 'device-sign-key',
      encPublicKey: 'device-enc-key',
    },
    seq: 1,
    ts: Date.now(),
    nonce: 'nonce',
    enc: { alg: 'P256-HKDF-SHA256-A256GCM', epk: 'epk', iv: 'iv', tag: 'tag' },
    ciphertext: 'opaque-ciphertext',
    sigAlg: 'P256-SHA256',
    sig: 'signature',
  };
}

test('ClientTransport adapter publishes/subscribes per topic with the configured token', async (t) => {
  const relay = await startNtfyTestRelay({ token: 'topic-token' });
  const client = new NtfyClientTransport({
    relays: [{ url: relay.url, token: 'topic-token', subscribeMode: 'websocket' }],
    backoff: { initialMs: 20, maxMs: 100, jitter: 0 },
  });
  t.after(async () => {
    await client.close();
    await relay.close();
  });
  const topicA: Envelope[] = [];
  const topicB: Envelope[] = [];
  const closeA = await client.subscribe('topic-a', (message) => {
    topicA.push(message);
  });
  const closeB = await client.subscribe('topic-b', (message) => {
    topicB.push(message);
  });
  await waitFor(async () => (await client.health()) === 'healthy');

  const messageA = envelope();
  const result = await client.publish('topic-a', messageA, { ttlSeconds: 30, priority: 3 });
  assert.equal(result.relayUrl, relay.url);
  await waitFor(() => topicA.length === 1);
  assert.equal(topicA[0]!.id, messageA.id);
  assert.equal(topicB.length, 0);
  assert.equal(relay.messages[0]!.headers.authorization, 'Bearer topic-token');

  const messageB = envelope();
  await client.publish('topic-b', messageB);
  await waitFor(() => topicB.length === 1);
  assert.equal(topicB[0]!.id, messageB.id);
  closeA();
  closeB();
});

test('MAS adapter subscribes to its inbox and publishes to configured device topics', async (t) => {
  const relayA = await startNtfyTestRelay({ tokensByTopic: { 'mas-inbox-topic-1': 'inbox-token-a' } });
  const relayB = await startNtfyTestRelay({ tokensByTopic: { 'mas-inbox-topic-1': 'inbox-token-b', 'only-b-topic-0001': 'device-token-b' } });
  const logs: string[] = [];
  const mas = createMasTransport({
    relays: [
      { url: relayA.url, token: 'inbox-token-a', subscribeMode: 'websocket' },
      { url: relayB.url, token: 'inbox-token-b', subscribeMode: 'websocket' },
    ],
    inboxTopic: 'mas-inbox-topic-1',
    topicToken: (topicId, relayUrl) => topicId === 'only-b-topic-0001' && relayUrl === relayB.url ? 'device-token-b' : undefined,
    logger: (event) => logs.push(JSON.stringify(event)),
  });
  const inbound: Array<{ id: string; topic: string; sameTransport: boolean }> = [];
  await mas.start(async (message, context) => {
    inbound.push({
      id: message.id,
      topic: context.route.topicId,
      sameTransport: context.transport === mas,
    });
  });
  t.after(async () => {
    await mas.stop();
    await relayA.close();
    await relayB.close();
  });
  assert.equal(mas.name, 'ntfy');
  await waitFor(async () => (await mas.health()).status === 'healthy');

  const inboxMessage = envelope();
  const publisher = new NtfyTopicTransport({
    relays: [
      { url: relayA.url, topic: 'mas-inbox-topic-1', token: 'inbox-token-a' },
      { url: relayB.url, topic: 'mas-inbox-topic-1', token: 'inbox-token-b' },
    ],
  });
  t.after(async () => publisher.close());
  await publisher.publish(inboxMessage);
  await waitFor(() => inbound.length === 1);
  assert.deepEqual(inbound[0], { id: inboxMessage.id, topic: 'mas-inbox-topic-1', sameTransport: true });

  const deviceMessage = envelope(uuidv4(), 'device-1');
  await mas.publish(deviceMessage, { topicId: 'device-topic-0001' });
  await waitFor(() => relayA.messages.some((message) => message.topic === 'device-topic-0001'));
  await waitFor(() => relayB.messages.some((message) => message.topic === 'device-topic-0001'));
  assert.deepEqual(
    JSON.parse(relayA.messages.find((message) => message.topic === 'device-topic-0001')!.body),
    deviceMessage,
  );
  assert.equal(relayA.messages.find((message) => message.topic === 'device-topic-0001')!.headers.authorization, undefined);
  assert.equal(relayB.messages.find((message) => message.topic === 'device-topic-0001')!.headers.authorization, undefined);

  const onlyB = envelope(uuidv4(), 'device-2');
  await mas.publish(onlyB, { relayUrl: relayB.url, topicId: 'only-b-topic-0001' });
  await waitFor(() => relayB.messages.some((message) => message.topic === 'only-b-topic-0001'));
  assert.equal(relayA.messages.some((message) => message.topic === 'only-b-topic-0001'), false);
  assert.equal(
    relayB.messages.find((message) => message.topic === 'only-b-topic-0001')!.headers.authorization,
    'Bearer device-token-b',
  );

  const health = await mas.health();
  assert.equal(health.name, 'ntfy');
  assert.ok(health.lastSuccessAt !== undefined);
  assert.equal(logs.join('\n').includes('inbox-token-a'), false);
  assert.equal(logs.join('\n').includes('inbox-token-b'), false);
});

test('MAS adapter rejects arbitrary QR relay URLs and path-injected topics (SSRF)', async (t) => {
  const relay = await startNtfyTestRelay({ token: 'inbox-token' });
  const mas = createMasTransport({
    relays: [{ url: relay.url, token: 'inbox-token' }],
    inboxTopic: 'mas-inbox-topic-1',
  });
  await mas.start(async () => undefined);
  t.after(async () => {
    await mas.stop();
    await relay.close();
  });
  await assert.rejects(
    () => mas.publish(envelope(), { relayUrl: 'https://evil.example', topicId: 'device-topic-0001' }),
    (error: unknown) => error instanceof TransportError && error.code === 'BAD_REQUEST',
  );
  await assert.rejects(
    () => mas.publish(envelope(), { relayUrl: `${relay.url}/?next=https://evil.example`, topicId: 'device-topic-0001' }),
    (error: unknown) => error instanceof TransportError && error.code === 'BAD_REQUEST',
  );
  await assert.rejects(
    () => mas.publish(envelope(), { topicId: '../path-injection' }),
    (error: unknown) => error instanceof TransportError && error.code === 'BAD_REQUEST',
  );
  assert.equal(relay.messages.length, 0);
});
