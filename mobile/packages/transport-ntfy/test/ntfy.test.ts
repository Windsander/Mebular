import assert from 'node:assert/strict';
import test from 'node:test';
import { uuidv4, type Envelope } from '@mebular/mobile-protocol';
import {
  EnvelopeDedupe,
  NtfyTopicTransport,
  TransportError,
} from '../src/index.js';
import { startNtfyTestRelay, waitFor, type NtfyTestRelay } from './fixture.js';

function envelope(id = uuidv4()): Envelope {
  return {
    v: 1,
    id,
    kind: 'task.submit',
    from: {
      role: 'controller',
      id: 'controller-1',
      signPublicKey: 'sign-key',
      encPublicKey: 'enc-key',
    },
    to: {
      role: 'mas',
      id: 'mas-1',
      signPublicKey: 'mas-sign-key',
      encPublicKey: 'mas-enc-key',
    },
    seq: 1,
    ts: Date.now(),
    nonce: 'nonce',
    enc: {
      alg: 'P256-HKDF-SHA256-A256GCM',
      epk: 'epk',
      iv: 'iv',
      tag: 'tag',
    },
    ciphertext: 'opaque-ciphertext',
    sigAlg: 'P256-SHA256',
    sig: 'signature',
  };
}

function transportFor(relays: Array<{ url: string; topic: string; token?: string; subscribeMode?: 'websocket' | 'json' }>): NtfyTopicTransport {
  return new NtfyTopicTransport({
    relays,
    backoff: { initialMs: 20, maxMs: 200, jitter: 0 },
    dedupe: { ttlMs: 60_000 },
  });
}

test('publish sends JSON envelope with topic token, TTL and priority to every relay', async (t) => {
  const relayA = await startNtfyTestRelay({ token: 'topic-token-a' });
  const relayB = await startNtfyTestRelay({ token: 'topic-token-b' });
  const transport = transportFor([
    { url: relayA.url, topic: 'topic-a', token: 'topic-token-a' },
    { url: relayB.url, topic: 'topic-b', token: 'topic-token-b' },
  ]);
  t.after(async () => {
    await transport.close();
    await relayA.close();
    await relayB.close();
  });

  const message = envelope();
  const result = await transport.publish(message, { ttlSeconds: 120, priority: 4 });
  assert.equal(result.delivered, 2);
  assert.equal(result.failed, 0);
  assert.equal(relayA.messages.length, 1);
  assert.equal(relayB.messages.length, 1);
  assert.deepEqual(JSON.parse(relayA.messages[0]!.body), message);
  assert.equal(relayA.messages[0]!.headers['x-ttl'], '120');
  assert.equal(relayA.messages[0]!.headers['x-priority'], '4');
  assert.equal(relayA.messages[0]!.headers.authorization, 'Bearer topic-token-a');
  assert.equal(relayB.messages[0]!.headers.authorization, 'Bearer topic-token-b');
});

test('publish fails closed when every relay is unreachable', async () => {
  const transport = transportFor([{ url: 'http://127.0.0.1:1', topic: 'none' }]);
  await assert.rejects(
    () => transport.publish(envelope()),
    (error: unknown) => error instanceof TransportError && error.code === 'NETWORK_UNREACHABLE',
  );
  assert.equal(transport.health().state, 'unreachable');
  await transport.close();
});

for (const mode of ['json', 'websocket'] as const) {
  test(`subscribe (${mode}) receives a published envelope and reports healthy`, async (t) => {
    const relay = await startNtfyTestRelay();
    const transport = transportFor([{ url: relay.url, topic: 'topic', subscribeMode: mode }]);
    t.after(async () => {
      await transport.close();
      await relay.close();
    });
    const received: Envelope[] = [];
    const subscription = await transport.subscribe((message) => {
      received.push(message);
    });
    await waitFor(() => transport.health().state === 'healthy');
    assert.equal(transport.health().relays[0]!.connected, true);

    const message = envelope();
    await transport.publish(message);
    await waitFor(() => received.length === 1);
    assert.equal(received[0]!.id, message.id);
    assert.equal(relay.subscribeCount, 1);
    await subscription.close();
  });
}

test('multi-relay duplicates are delivered once by envelope id', async (t) => {
  const relayA = await startNtfyTestRelay();
  const relayB = await startNtfyTestRelay();
  const transport = transportFor([
    { url: relayA.url, topic: 'same-topic', subscribeMode: 'websocket' },
    { url: relayB.url, topic: 'same-topic', subscribeMode: 'websocket' },
  ]);
  t.after(async () => {
    await transport.close();
    await relayA.close();
    await relayB.close();
  });
  const received: Envelope[] = [];
  await transport.subscribe((message) => {
    received.push(message);
  });
  await waitFor(() => transport.health().state === 'healthy');

  const message = envelope();
  await transport.publish(message);
  await waitFor(() => relayA.messages.length === 1 && relayB.messages.length === 1);
  // Give both relay broadcasts a chance to race through the handler.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(received.length, 1);
  assert.equal(received[0]!.id, message.id);
});

test('json subscription reconnects with since and keeps delivering', async (t) => {
  const relay = await startNtfyTestRelay();
  const transport = transportFor([{ url: relay.url, topic: 'topic', subscribeMode: 'json' }]);
  t.after(async () => {
    await transport.close();
    await relay.close();
  });
  const received: Envelope[] = [];
  await transport.subscribe((message) => {
    received.push(message);
  });
  await waitFor(() => transport.health().state === 'healthy');

  relay.dropSubscribers();
  await waitFor(() => transport.health().state !== 'healthy');
  await waitFor(() => transport.health().state === 'healthy');
  assert.ok(relay.subscribeCount >= 2);

  const message = envelope();
  await transport.publish(message);
  await waitFor(() => received.some((entry) => entry.id === message.id));
});

test('invalid relay frames are ignored and do not reach handlers', async (t) => {
  const relay = await startNtfyTestRelay();
  const transport = transportFor([{ url: relay.url, topic: 'topic', subscribeMode: 'websocket' }]);
  t.after(async () => {
    await transport.close();
    await relay.close();
  });
  let calls = 0;
  await transport.subscribe(() => {
    calls += 1;
  });
  await waitFor(() => transport.health().state === 'healthy');
  relay.publishRaw('topic', 'this is not json');
  relay.publishRaw('topic', JSON.stringify({ v: 1, id: 'not-a-uuid' }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls, 0);
});

test('dedupe cache expires entries and bounds size', () => {
  let now = 1_000;
  const dedupe = new EnvelopeDedupe({ ttlMs: 100, maxEntries: 2, now: () => now });
  assert.equal(dedupe.accept('a'), true);
  assert.equal(dedupe.accept('a'), false);
  now += 101;
  assert.equal(dedupe.accept('b'), true);
  assert.equal(dedupe.accept('c'), true);
  assert.equal(dedupe.size, 2);
  assert.equal(dedupe.accept('d'), true);
  assert.equal(dedupe.size, 2);
});

test('relay token is not reflected in relay health or errors', async (t) => {
  const relay = await startNtfyTestRelay({ token: 'super-secret-token' });
  const transport = transportFor([{ url: relay.url, topic: 'topic', token: 'super-secret-token' }]);
  t.after(async () => {
    await transport.close();
    await relay.close();
  });
  await transport.subscribe(() => undefined);
  await waitFor(() => transport.health().state === 'healthy');
  const serialised = JSON.stringify(transport.health());
  assert.equal(serialised.includes('super-secret-token'), false);
});
