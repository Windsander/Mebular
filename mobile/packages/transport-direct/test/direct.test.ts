import assert from 'node:assert/strict';
import test from 'node:test';
import { uuidv4, type Envelope } from '@mebular/mobile-protocol';
import { DirectTransport, LanDirectServer } from '../src/index.js';
import { createDirectMasTransport } from '../src/index.js';

function envelope(toId = 'mas-1', id = uuidv4()): Envelope {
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
      id: toId,
      signPublicKey: 'peer-sign-key',
      encPublicKey: 'peer-enc-key',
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test('LAN server/client handshake and bidirectional envelope delivery', async (t) => {
  const receivedByServer: Envelope[] = [];
  const server = await LanDirectServer.start({
    host: '127.0.0.1',
    port: 0,
    path: '/mebular',
    handshakeTimeoutMs: 500,
    heartbeatMs: 1_000,
    onEnvelope: (message) => {
      receivedByServer.push(message);
    },
  });
  const client = new DirectTransport({
    urls: [server.url],
    peerId: 'controller-1',
    backoff: { initialMs: 20, maxMs: 100, jitter: 0 },
    handshakeTimeoutMs: 500,
  });
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const receivedByClient: Envelope[] = [];
  await client.subscribe('direct', (message) => {
    receivedByClient.push(message);
  });
  await waitFor(async () => (await client.health()) === 'healthy');
  assert.equal(server.health().connections, 1);

  const outbound = envelope();
  await client.publish('direct', outbound);
  await waitFor(() => receivedByServer.length === 1);
  assert.deepEqual(receivedByServer[0], outbound);

  const inbound = envelope('controller-1');
  assert.equal(server.publish(inbound), 1);
  await waitFor(() => receivedByClient.length === 1);
  assert.equal(receivedByClient[0]!.id, inbound.id);
});

test('LAN client reconnects after the server drops connections', async (t) => {
  const server = await LanDirectServer.start({ host: '127.0.0.1', port: 0, handshakeTimeoutMs: 500, heartbeatMs: 1_000 });
  const client = new DirectTransport({
    urls: [server.url],
    peerId: 'controller-reconnect',
    backoff: { initialMs: 10, maxMs: 100, jitter: 0 },
    handshakeTimeoutMs: 500,
  });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const received: Envelope[] = [];
  await client.subscribe('direct', (message) => {
    received.push(message);
  });
  await waitFor(async () => (await client.health()) === 'healthy');
  server.disconnectAll();
  await waitFor(async () => (await client.health()) !== 'healthy');
  await waitFor(async () => (await client.health()) === 'healthy');

  const inbound = envelope('controller-reconnect');
  assert.equal(server.publish(inbound), 1);
  await waitFor(() => received.length === 1);
});

test('LAN server enforces its optional token', async (t) => {
  const server = await LanDirectServer.start({
    host: '127.0.0.1',
    port: 0,
    token: 'lan-token',
    handshakeTimeoutMs: 300,
    heartbeatMs: 1_000,
  });
  const client = new DirectTransport({
    urls: [server.url],
    peerId: 'controller-wrong-token',
    token: 'wrong-token',
    backoff: { initialMs: 10, maxMs: 50, jitter: 0 },
    handshakeTimeoutMs: 300,
  });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await client.subscribe('direct', () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(client.healthDetail().relays[0]!.connected, false);
  assert.equal(server.health().connections, 0);
});

test('LAN server can relay envelopes between two peers by target party id', async (t) => {
  const server = await LanDirectServer.start({ host: '127.0.0.1', port: 0, heartbeatMs: 1_000 });
  const sender = new DirectTransport({
    urls: [server.url],
    peerId: 'controller-a',
    backoff: { initialMs: 10, maxMs: 100, jitter: 0 },
    handshakeTimeoutMs: 500,
  });
  const receiver = new DirectTransport({
    urls: [server.url],
    peerId: 'controller-b',
    backoff: { initialMs: 10, maxMs: 100, jitter: 0 },
    handshakeTimeoutMs: 500,
  });
  t.after(async () => {
    await sender.close();
    await receiver.close();
    await server.close();
  });
  const received: Envelope[] = [];
  await sender.subscribe('direct', () => undefined);
  await receiver.subscribe('direct', (message) => {
    received.push(message);
  });
  await waitFor(async () => (await sender.health()) === 'healthy' && (await receiver.health()) === 'healthy');

  const message = envelope('controller-b');
  await sender.publish('direct', message);
  await waitFor(() => received.length === 1);
  assert.equal(received[0]!.id, message.id);
});

test('LAN direct MAS adapter implements the shared Transport contract', async (t) => {
  const mas = createDirectMasTransport({ host: '127.0.0.1', port: 0, heartbeatMs: 1_000, handshakeTimeoutMs: 500 });
  const inbound: Envelope[] = [];
  await mas.start(async (message, context) => {
    assert.equal(context.transport, mas);
    inbound.push(message);
  });
  t.after(async () => {
    await mas.stop();
  });
  const health = await mas.health();
  assert.equal(health.name, 'direct');
  assert.equal(health.status, 'healthy');
  const serverUrl = (mas as unknown as { url?: string }).url;
  assert.ok(serverUrl !== undefined);

  const client = new DirectTransport({
    urls: [serverUrl],
    peerId: 'controller-mas',
    backoff: { initialMs: 10, maxMs: 100, jitter: 0 },
    handshakeTimeoutMs: 500,
  });
  t.after(async () => {
    await client.close();
  });
  const received: Envelope[] = [];
  await client.subscribe('direct', (message) => {
    received.push(message);
  });
  await waitFor(async () => (await client.health()) === 'healthy');

  const outbound = envelope('mas-1');
  await client.publish('direct', outbound);
  await waitFor(() => inbound.length === 1);
  assert.equal(inbound[0]!.id, outbound.id);

  const inboundEnvelope = envelope('controller-mas');
  await mas.publish(inboundEnvelope, { topicId: 'direct' });
  await waitFor(() => received.length === 1);
  assert.equal(received[0]!.id, inboundEnvelope.id);

  await assert.rejects(
    () => mas.publish(envelope('controller-mas'), { relayUrl: 'ws://evil.example/mebular', topicId: 'direct' }),
    /not this LAN direct server/,
  );
});
