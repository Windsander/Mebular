import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const protocol = await import('@mebular/mobile-protocol');
const { createContext, makeAccessRequest, makeApproval, openAsDevice } = await import('./fixtures/context.js');
const { TopicTransportFixture } = await import('./fixtures/topic-transport.js');

async function openForController<T>(envelope: protocol.Envelope, ctx: Awaited<ReturnType<typeof createContext>>): Promise<T> {
  const opened = await protocol.openEnvelope<T>(envelope, {
    recipientEncPrivateKey: ctx.controller.enc.privateKey,
    networkId: ctx.fixture.networkId,
    recipientParty: ctx.controller.party,
  });
  return opened.payload;
}

test('session.hello negotiates protocol and network', async () => {
  const ctx = await createContext();
  try {
    const hello: protocol.SessionHello = {
      protocolVersion: 1,
      appVersion: '0.4.0',
      platform: 'ios',
      capabilities: [...protocol.MOBILE_REQUIRED_CAPABILITIES],
      networkId: ctx.fixture.networkId,
      sentAt: Date.now(),
    };
    const responses = await ctx.send({ kind: 'session.hello', payload: hello, seq: 1 });
    const body = await openForController<protocol.SessionHello>(responses[0]!, ctx);
    assert.equal(body.protocolVersion, 1);
    assert.equal(body.platform, 'mas');
    assert.equal(body.networkId, ctx.fixture.networkId);
    assert.deepEqual(body.capabilities, [...protocol.MOBILE_REQUIRED_CAPABILITIES]);

    const wrongNetwork = { ...hello, networkId: 'f'.repeat(64) };
    const errors = await ctx.send({ kind: 'session.hello', payload: wrongNetwork, seq: 2 });
    const error = await openForController<protocol.MobileErrorPayload>(errors[0]!, ctx);
    assert.equal(error.code, 'BAD_REQUEST');
  } finally {
    await ctx.close();
  }
});

test('session.hello fails closed when the controller omits a required capability', async () => {
  const ctx = await createContext();
  try {
    const missing = protocol.MOBILE_REQUIRED_CAPABILITIES[0];
    const hello: protocol.SessionHello = {
      protocolVersion: 1,
      appVersion: '0.4.0',
      platform: 'ios',
      capabilities: protocol.MOBILE_REQUIRED_CAPABILITIES.filter((capability) => capability !== missing),
      networkId: ctx.fixture.networkId,
      sentAt: Date.now(),
    };
    const responses = await ctx.send({ kind: 'session.hello', payload: hello, seq: 1 });
    const error = await openForController<protocol.MobileErrorPayload>(responses[0]!, ctx);
    assert.equal(error.code, 'CAPABILITY_MISSING');
  } finally {
    await ctx.close();
  }
});

test('duplicate envelope ids are dropped without a second response', async () => {
  const ctx = await createContext();
  try {
    const hello: protocol.SessionHello = {
      protocolVersion: 1,
      appVersion: '0.4.0',
      platform: 'android',
      capabilities: [...protocol.MOBILE_REQUIRED_CAPABILITIES],
      networkId: ctx.fixture.networkId,
      sentAt: Date.now(),
    };
    const envelope = await ctx.seal({ kind: 'session.hello', payload: hello, seq: 1 });
    await ctx.loopback.inject(envelope, { topicId: 'controller-topic' });
    const first = ctx.loopback.take();
    assert.equal(first.length, 1);
    await ctx.loopback.inject(envelope, { topicId: 'controller-topic' });
    assert.equal(ctx.loopback.take().length, 0);
    const audit = await ctx.audit.read();
    assert.equal(audit.some((entry) => entry.result === 'duplicate'), true);
  } finally {
    await ctx.close();
  }
});

test('per-controller rate limit fails with a retryable INTERNAL error', async () => {
  const ctx = await createContext({ limits: { perControllerPerMinute: 2 } });
  try {
    const hello: protocol.SessionHello = {
      protocolVersion: 1,
      appVersion: '0.4.0',
      platform: 'ios',
      capabilities: [...protocol.MOBILE_REQUIRED_CAPABILITIES],
      networkId: ctx.fixture.networkId,
      sentAt: Date.now(),
    };
    await ctx.send({ kind: 'session.hello', payload: hello, seq: 1 });
    await ctx.send({ kind: 'session.hello', payload: hello, seq: 2 });
    const responses = await ctx.send({ kind: 'session.hello', payload: hello, seq: 3 });
    const error = await openForController<protocol.MobileErrorPayload>(responses[0]!, ctx);
    assert.equal(error.code, 'INTERNAL');
    assert.equal(error.retryable, true);
    assert.match(error.message, /rate limit/i);
  } finally {
    await ctx.close();
  }
});

test('health is bounded and never exposes secrets', async () => {
  const ctx = await createContext();
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const health = ctx.service.health();
    assert.equal(health.protocolVersion, 1);
    assert.ok(['healthy', 'degraded', 'unreachable'].includes(health.status));
    assert.equal(health.transports.some((transport) => transport.name === 'loopback-test'), true);
    const text = JSON.stringify(health);
    assert.doesNotMatch(text, new RegExp(ctx.fixture.accessToken));
    assert.doesNotMatch(text, new RegExp(ctx.fixture.mcpToken));
    assert.doesNotMatch(text, /masterPublicKey|privateKey|token/);
  } finally {
    await ctx.close();
  }
});

test('topic transport adapter publishes by dynamic route (controller and device topics)', async () => {
  const topic = new TopicTransportFixture();
  const ctx = await createContext({ extraTransports: [topic] });
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant });
    const accessEnvelope = await ctx.seal({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    await topic.deliver('mas-inbox-topic', accessEnvelope);
    const routed = topic.take();
    const deviceGranted = routed.find((entry) => entry.envelope.kind === 'access.granted');
    const controllerAck = routed.find((entry) => entry.envelope.kind === 'access.status');
    assert.ok(deviceGranted);
    assert.ok(controllerAck);
    assert.equal(deviceGranted!.route.topicId, 'device-response-topic');
    assert.equal(deviceGranted!.route.relayUrl, 'https://relay.example');
    assert.equal(controllerAck!.route.topicId, 'mas-inbox-topic');
    const granted = await openAsDevice<protocol.AccessGranted>(deviceGranted!.envelope, ctx.device, ctx.fixture.networkId);
    assert.equal(granted.namespace, 'default');
  } finally {
    await ctx.close();
  }
});
