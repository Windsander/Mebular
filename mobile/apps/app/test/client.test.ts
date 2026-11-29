import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MOBILE_REQUIRED_CAPABILITIES,
  bytesToBase64Url,
  openEnvelope as protocolOpen,
  sealEnvelope as protocolSeal,
  signP256,
  uuidv4,
  verifyPairRequestProof,
  type Envelope,
  type PairRequest,
  type PartyRef,
  type SessionHello,
} from '@mebular/mobile-protocol';

import { ProtocolClient } from '../src/protocol/client';
import { Outbox } from '../src/core/outbox';
import { ReplayGuard } from '../src/core/replay';
import { AppError } from '../src/core/errors';
import type { PairedNetwork } from '../src/core/models';
import {
  clockAt,
  createMas,
  createPairingFixture,
  FakeTransport,
  MemoryJsonStore,
  random,
  softwareController,
} from './helpers';

function masParty(mas: Awaited<ReturnType<typeof createMas>>): PartyRef {
  return { role: 'mas', id: mas.id, signPublicKey: mas.signPublicKey, encPublicKey: mas.encPublicKey };
}

function controllerParty(controller: Awaited<ReturnType<typeof softwareController>>): PartyRef {
  return {
    role: 'controller',
    id: controller.identity.controllerId,
    signPublicKey: controller.identity.signPublicKey,
    encPublicKey: controller.identity.encPublicKey,
  };
}

async function setup() {
  const controller = await softwareController();
  const now = Date.now();
  const pairing = await createPairingFixture({ controller, now });
  const clock = clockAt(now);
  const outbox = new Outbox<import('../src/protocol/commands').Command>(
    new MemoryJsonStore(),
    'outbox',
    clock,
  );
  let sequence = 2;
  const client = new ProtocolClient({
    crypto: controller,
    clock,
    random,
    sequence: { next: async () => sequence++ },
    outbox,
    replay: new ReplayGuard(new MemoryJsonStore(), 'replay', clock),
    appVersion: '0.4.0',
  });
  const transport = new FakeTransport();
  return { controller, pairing, clock, outbox, client, transport };
}

test('client pairs with controller proof and verifies session/network/grant binding', async () => {
  const { controller, pairing, client, transport } = await setup();
  const observed: { proof?: PairRequest } = {};

  await transport.subscribe(pairing.payload.mas.topicId, async (envelope) => {
    if (envelope.kind !== 'pair.request') return;
    const opened = await protocolOpen<PairRequest>(envelope, {
      recipientEncPrivateKey: pairing.mas.encPrivateKey,
      recipientParty: masParty(pairing.mas),
      networkId: pairing.grant.networkId,
      verifySender: (candidate) => candidate.from.id === controller.identity.controllerId,
    });
    await verifyPairRequestProof(opened.payload);
    observed.proof = opened.payload;
    const response = await protocolSeal({
      kind: 'pair.response',
      from: masParty(pairing.mas),
      to: controllerParty(controller),
      payload: { sessionId: pairing.payload.session.id, grant: pairing.grant.grant },
      networkId: pairing.grant.networkId,
      signer: {
        alg: 'P256-SHA256',
        publicKey: pairing.mas.signPublicKey,
        sign: (data) => signP256(pairing.mas.signPrivateKey, data),
      },
      now: Date.now(),
      seq: 1,
    });
    await transport.deliver(pairing.payload.mas.topicId, response);
  });

  const result = await client.pair(pairing.payload, transport, { controllerName: 'Test phone' });
  assert.equal(result.network.id, pairing.grant.networkId);
  assert.equal(result.network.grant.grantId, pairing.grant.grant.grantId);
  assert.equal(result.network.mas.id, pairing.mas.id);
  assert.equal(observed.proof?.networkId, pairing.grant.networkId);
  assert.equal(observed.proof?.masId, pairing.mas.id);
  assert.equal(observed.proof?.sessionId, pairing.payload.session.id);
});

test('client rejects a pair response with a different sessionId', async () => {
  const { controller, pairing, client, transport } = await setup();
  await transport.subscribe(pairing.payload.mas.topicId, async (envelope) => {
    if (envelope.kind !== 'pair.request') return;
    const response = await protocolSeal({
      kind: 'pair.response',
      from: masParty(pairing.mas),
      to: controllerParty(controller),
      payload: { sessionId: uuidv4(), grant: pairing.grant.grant },
      networkId: pairing.grant.networkId,
      signer: {
        alg: 'P256-SHA256',
        publicKey: pairing.mas.signPublicKey,
        sign: (data) => signP256(pairing.mas.signPrivateKey, data),
      },
      now: Date.now(),
      seq: 1,
    });
    await transport.deliver(pairing.payload.mas.topicId, response);
  });
  await assert.rejects(
    () => client.pair(pairing.payload, transport),
    (error: unknown) => error instanceof AppError && error.code === 'GRANT_INVALID',
  );
});

test('session.hello advertises the shared required capabilities and accepts the same set from MAS', async () => {
  const { controller, pairing, client, transport } = await setup();
  const network = await pairWithFake(client, transport, controller, pairing);
  const hellos: SessionHello[] = [];
  await transport.subscribe(network.mas.topicId, async (envelope) => {
    if (envelope.kind !== 'session.hello' || envelope.from.role !== 'controller') return;
    const opened = await protocolOpen<SessionHello>(envelope, {
      recipientEncPrivateKey: pairing.mas.encPrivateKey,
      recipientParty: masParty(pairing.mas),
      networkId: network.id,
    });
    hellos.push(opened.payload);
    const response: SessionHello = {
      protocolVersion: 1,
      appVersion: '0.4.0',
      platform: 'mas',
      capabilities: [...MOBILE_REQUIRED_CAPABILITIES],
      networkId: network.id,
      sentAt: Date.now(),
    };
    const helloResponse = await protocolSeal({
      kind: 'session.hello',
      from: masParty(pairing.mas),
      to: controllerParty(controller),
      payload: response,
      networkId: network.id,
      signer: {
        alg: 'P256-SHA256',
        publicKey: pairing.mas.signPublicKey,
        sign: (data) => signP256(pairing.mas.signPrivateKey, data),
      },
      now: Date.now(),
      seq: 2,
    });
    await transport.deliver(network.mas.topicId, helloResponse);
  });
  await client.attach(network, transport);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(hellos.length, 1);
  assert.deepEqual(hellos[0]!.capabilities, [...MOBILE_REQUIRED_CAPABILITIES]);
  assert.equal(client.connectionSnapshot.compatibility, 'ok');
});

test('offline task submit stays in the encrypted outbox until transport recovers', async () => {
  const { controller, pairing, client, transport, outbox } = await setup();
  const network = await pairWithFake(client, transport, controller, pairing);
  transport.online = false;
  await client.attach(network, transport);
  const submit = {
    clientRequestId: uuidv4(),
    intent: 'review the release notes',
    priority: 'normal' as const,
  };
  await client.enqueueTask(network, submit);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await outbox.list()).length, 1);
  assert.equal(transport.published.some((entry) => entry.envelope.kind === 'task.submit'), false);

  transport.online = true;
  await outbox.makeDue(`task:${submit.clientRequestId}`);
  await client.flush();
  for (let i = 0; i < 50 && (await outbox.list()).length > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await outbox.list()).length, 0);
  assert.equal(transport.published.some((entry) => entry.envelope.kind === 'task.submit'), true);
});

async function pairWithFake(
  client: ProtocolClient,
  transport: FakeTransport,
  controller: Awaited<ReturnType<typeof softwareController>>,
  pairing: Awaited<ReturnType<typeof createPairingFixture>>,
): Promise<PairedNetwork> {
  await transport.subscribe(pairing.payload.mas.topicId, async (envelope) => {
    if (envelope.kind !== 'pair.request') return;
    const response = await protocolSeal({
      kind: 'pair.response',
      from: masParty(pairing.mas),
      to: controllerParty(controller),
      payload: { sessionId: pairing.payload.session.id, grant: pairing.grant.grant },
      networkId: pairing.grant.networkId,
      signer: {
        alg: 'P256-SHA256',
        publicKey: pairing.mas.signPublicKey,
        sign: (data) => signP256(pairing.mas.signPrivateKey, data),
      },
      now: Date.now(),
      seq: 1,
    });
    await transport.deliver(pairing.payload.mas.topicId, response);
  });
  const result = await client.pair(pairing.payload, transport);
  return result.network;
}

test('duplicate relay copies are deduped after authentication', async () => {
  const { controller, pairing, client, transport } = await setup();
  const network = await pairWithFake(client, transport, controller, pairing);
  await client.attach(network, transport);
  const events: string[] = [];
  client.onEvent((event) => events.push(event.type));
  const envelope = await protocolSeal({
    kind: 'task.update',
    from: masParty(pairing.mas),
    to: controllerParty(controller),
    payload: { taskId: 'mob-abc', state: 'running', updatedAt: Date.now() },
    networkId: network.id,
    signer: {
      alg: 'P256-SHA256',
      publicKey: pairing.mas.signPublicKey,
      sign: (data) => signP256(pairing.mas.signPrivateKey, data),
    },
    now: Date.now(),
    seq: 2,
  });
  await transport.deliver(network.mas.topicId, envelope);
  await transport.deliver(network.mas.topicId, envelope);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(events.filter((type) => type === 'task.update').length, 1);
});

test('a MAS envelope with a regressed sequence is rejected', async () => {
  const { controller, pairing, client, transport } = await setup();
  const network = await pairWithFake(client, transport, controller, pairing);
  await client.attach(network, transport);
  const errors: AppError[] = [];
  client.onEvent((event) => {
    if (event.type === 'error') errors.push(event.error);
  });
  const first = await protocolSeal({
    kind: 'task.update',
    from: masParty(pairing.mas),
    to: controllerParty(controller),
    payload: { taskId: 'mob-abc', state: 'running', updatedAt: Date.now() },
    networkId: network.id,
    signer: {
      alg: 'P256-SHA256',
      publicKey: pairing.mas.signPublicKey,
      sign: (data) => signP256(pairing.mas.signPrivateKey, data),
    },
    now: Date.now(),
    seq: 2,
  });
  await transport.deliver(network.mas.topicId, first);
  const regressed: Envelope = {
    ...first,
    id: uuidv4(),
    nonce: bytesToBase64Url(random.bytes(16)),
    seq: 1,
  };
  await transport.deliver(network.mas.topicId, regressed);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(errors.some((error) => error.code === 'REPLAY'), true);
});
