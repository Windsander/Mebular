import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalBytes,
  openEnvelope as protocolOpen,
  sealEnvelope as protocolSeal,
  type Envelope,
  type PartyRef,
} from '@mebular/mobile-protocol';

import { openEnvelope, sealEnvelope, validateEnvelopeShape } from '../src/protocol/envelope';
import { AppError } from '../src/core/errors';
import { clockAt, createMas, random, softwareController } from './helpers';

function controllerParty(controller: Awaited<ReturnType<typeof softwareController>>): PartyRef {
  return {
    role: 'controller',
    id: controller.identity.controllerId,
    signPublicKey: controller.identity.signPublicKey,
    encPublicKey: controller.identity.encPublicKey,
  };
}

function masParty(mas: Awaited<ReturnType<typeof createMas>>): PartyRef {
  return {
    role: 'mas',
    id: mas.id,
    signPublicKey: mas.signPublicKey,
    encPublicKey: mas.encPublicKey,
  };
}

test('app seal -> protocol open (P-256 ECDH, same AAD/KDF)', async () => {
  const controller = await softwareController();
  const mas = await createMas();
  const clock = clockAt(1_700_000_000_000);
  const envelope = await sealEnvelope({
    kind: 'pair.request',
    from: controllerParty(controller),
    to: masParty(mas),
    payload: { hello: 'world', networkId: 'abc' },
    networkId: 'a'.repeat(64),
    signer: { publicKey: controller.identity.signPublicKey, sign: (data) => controller.sign(data, 'test') },
    clock,
    random,
    seq: 1,
  });
  const opened = await protocolOpen<{ hello: string }>(envelope, {
    recipientEncPrivateKey: mas.encPrivateKey,
    recipientParty: masParty(mas),
    networkId: 'a'.repeat(64),
    now: clock.now(),
    verifySender: (candidate) => candidate.from.id === controller.identity.controllerId,
    // Low-level AAD/KDF test uses a throwaway payload; production paths use the
    // strict per-kind validator.
    validatePayload: () => undefined,
  });
  assert.equal(opened.payload.hello, 'world');
});

test('protocol seal -> app open (Noble verifier and native ECDH seam)', async () => {
  const controller = await softwareController();
  const mas = await createMas();
  const clock = clockAt(1_700_000_000_000);
  const envelope = await protocolSeal({
    kind: 'pair.response',
    from: masParty(mas),
    to: controllerParty(controller),
    payload: { sessionId: 's', grant: { ok: true } },
    networkId: 'b'.repeat(64),
    signer: { alg: 'P256-SHA256', publicKey: mas.signPublicKey, sign: async (data) => {
      const { signP256 } = await import('@mebular/mobile-protocol');
      return signP256(mas.signPrivateKey, data);
    } },
    now: clock.now(),
    seq: 1,
  });
  const opened = await openEnvelope<{ sessionId: string }>(envelope, {
    recipientParty: controllerParty(controller),
    networkId: 'b'.repeat(64),
    ecdh: { ecdh: (peer) => controller.ecdh(peer, 'test') },
    clock,
    // Low-level crypto seam test; production uses the strict per-kind schema.
    validatePayload: () => undefined,
  });
  assert.equal(opened.payload.sessionId, 's');
});

test('tampered ciphertext, unknown field, wrong recipient and bad direction fail closed', async () => {
  const controller = await softwareController();
  const mas = await createMas();
  const clock = clockAt(1_700_000_000_000);
  const envelope = await sealEnvelope({
    kind: 'pair.request',
    from: controllerParty(controller),
    to: masParty(mas),
    payload: { sessionId: 's', secret: 'x' },
    networkId: 'c'.repeat(64),
    signer: { publicKey: controller.identity.signPublicKey, sign: (data) => controller.sign(data, 'test') },
    clock,
    random,
    seq: 1,
  });

  const tampered = { ...envelope, ciphertext: bytesToBase64Url(base64UrlToBytes(envelope.ciphertext).map((b) => b ^ 1)) };
  await assert.rejects(
    () => protocolOpen(tampered, {
      recipientEncPrivateKey: mas.encPrivateKey,
      recipientParty: masParty(mas),
      networkId: 'c'.repeat(64),
      now: clock.now(),
    }),
    /AUTH_INVALID|signature|authentication/i,
  );

  const unknown = { ...envelope, extra: true } as Envelope;
  assert.throws(() => validateEnvelopeShape(unknown), (error: unknown) => error instanceof AppError && error.code === 'BAD_REQUEST');

  for (const kind of ['toString', '__proto__', 'constructor']) {
    const unknownKind = { ...envelope, kind } as unknown as Envelope;
    assert.throws(
      () => validateEnvelopeShape(unknownKind),
      (error: unknown) => error instanceof AppError && error.code === 'VERSION_UNSUPPORTED',
      `prototype key ${kind} must not be accepted as an envelope kind`,
    );
  }

  const wrongRecipient: PartyRef = { ...masParty(mas), signPublicKey: controller.identity.signPublicKey };
  await assert.rejects(
    () => openEnvelope(envelope, {
      recipientParty: wrongRecipient,
      networkId: 'c'.repeat(64),
      ecdh: { ecdh: (peer) => controller.ecdh(peer, 'test') },
      clock,
    }),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID',
  );

  await assert.rejects(
    () => sealEnvelope({
      kind: 'task.accepted',
      from: controllerParty(controller),
      to: masParty(mas),
      payload: {},
      networkId: 'c'.repeat(64),
      signer: { publicKey: controller.identity.signPublicKey, sign: (data) => controller.sign(data, 'test') },
      clock,
      random,
      seq: 1,
    }),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID',
  );
});

test('envelope signature binds every field including recipient keys', async () => {
  const controller = await softwareController();
  const mas = await createMas();
  const otherMas = await createMas('other');
  const clock = clockAt(1_700_000_000_000);
  const envelope = await sealEnvelope({
    kind: 'pair.request',
    from: controllerParty(controller),
    to: masParty(mas),
    payload: { sessionId: 's' },
    networkId: 'd'.repeat(64),
    signer: { publicKey: controller.identity.signPublicKey, sign: (data) => controller.sign(data, 'test') },
    clock,
    random,
    seq: 1,
  });
  const swapped = { ...envelope, to: masParty(otherMas) };
  const bytes = canonicalBytes({
    v: swapped.v,
    id: swapped.id,
    kind: swapped.kind,
    from: swapped.from,
    to: swapped.to,
    seq: swapped.seq,
    ts: swapped.ts,
    nonce: swapped.nonce,
    enc: swapped.enc,
    ciphertext: swapped.ciphertext,
    sigAlg: swapped.sigAlg,
  });
  assert.ok(bytes.length > 0);
  await assert.rejects(
    () => protocolOpen(swapped, {
      recipientEncPrivateKey: otherMas.encPrivateKey,
      recipientParty: masParty(otherMas),
      networkId: 'd'.repeat(64),
      now: clock.now(),
    }),
    /AUTH_INVALID|signature/i,
  );
});
