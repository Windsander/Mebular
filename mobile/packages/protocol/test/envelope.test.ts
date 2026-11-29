import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  SequenceReplayGuard,
  base64UrlToBytes,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  openEnvelope,
  sealEnvelope,
  sha256Hex,
  signP256,
  utf8,
  uuidv4,
  validateEnvelopeShape,
  type Envelope,
  type EnvelopeKind,
  type PartyRef,
} from '../src/index.js';
import { REQUEST_ID, controllerGrant, validPayloads } from './fixtures.js';

async function networkId(): Promise<string> {
  return sha256Hex(utf8('network-test'));
}

async function p256Party(role: 'controller' | 'mas', signPublicKey: string, encPublicKey: string): Promise<PartyRef> {
  return { role, id: await sha256Hex(base64UrlToBytes(signPublicKey)), signPublicKey, encPublicKey };
}

async function deviceParty(devicePublicKey: string, encPublicKey: string): Promise<PartyRef> {
  const id = await sha256Hex(Buffer.from(devicePublicKey, 'hex'));
  return { role: 'device', id, signPublicKey: devicePublicKey, encPublicKey };
}

async function controllerToMas() {
  const net = await networkId();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const from = await p256Party('controller', controllerSign.publicKey, controllerEnc.publicKey);
  const to = await p256Party('mas', masSign.publicKey, masEnc.publicKey);
  return {
    net,
    from,
    to,
    controllerSign,
    masEnc,
    signer: {
      alg: 'P256-SHA256' as const,
      publicKey: controllerSign.publicKey,
      sign: (data: Uint8Array) => signP256(controllerSign.privateKey, data),
    },
  };
}

test('controller -> MAS envelope round trip', async () => {
  const { net, from, to, masEnc, signer } = await controllerToMas();
  const envelope = await sealEnvelope({
    kind: 'session.hello',
    from,
    to,
    networkId: net,
    payload: validPayloads()['session.hello'],
    signer,
    seq: 1,
  });

  const seen = new Set<string>();
  const opened = await openEnvelope<{ appVersion: string }>(envelope, {
    recipientEncPrivateKey: masEnc.privateKey,
    networkId: net,
    recipientParty: to,
    seenNonces: seen,
  });
  assert.equal(opened.payload.appVersion, '0.4.0');
  assert.equal(seen.size, 1);

  await assert.rejects(
    () => openEnvelope(envelope, { recipientEncPrivateKey: masEnc.privateKey, networkId: net, recipientParty: to, seenNonces: seen }),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
});

test('tampered ciphertext is rejected', async () => {
  const { net, from, to, masEnc, signer } = await controllerToMas();
  const envelope = await sealEnvelope({
    kind: 'task.submit',
    from,
    to,
    networkId: net,
    payload: validPayloads()['task.submit'],
    signer,
    seq: 1,
  });
  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` };
  await assert.rejects(
    () => openEnvelope(tampered, { recipientEncPrivateKey: masEnc.privateKey, networkId: net, recipientId: envelope.to.id }),
    (error: unknown) => error instanceof MobileError,
  );
});

test('device Ed25519 recipient envelope round trip', async () => {
  const net = await networkId();
  const device = await generateEd25519KeyPair();
  const deviceEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const to = await deviceParty(device.publicKey, deviceEnc.publicKey);
  const payload = { requestId: REQUEST_ID, reason: 'user-denied' as const };
  const envelope = await sealEnvelope({
    kind: 'access.denied',
    from: await p256Party('mas', masSign.publicKey, masEnc.publicKey),
    to,
    networkId: net,
    payload,
    signer: { alg: 'P256-SHA256', publicKey: masSign.publicKey, sign: (data) => signP256(masSign.privateKey, data) },
    seq: 1,
  });
  const opened = await openEnvelope<{ requestId: string }>(envelope, {
    recipientEncPrivateKey: deviceEnc.privateKey,
    networkId: net,
    recipientParty: to,
  });
  assert.equal(opened.payload.requestId, REQUEST_ID);
});

test('prototype names are rejected as unknown envelope kinds, not TypeError', async () => {
  for (const kind of ['toString', '__proto__', 'constructor']) {
    const envelope = {
      v: 1,
      id: uuidv4(),
      kind,
      from: {},
      to: {},
      seq: 1,
      ts: Date.now(),
      nonce: '',
      enc: {},
      ciphertext: 'x',
      sigAlg: 'P256-SHA256',
      sig: 'x',
    };
    await assert.rejects(
      () => validateEnvelopeShape(envelope as unknown as Envelope),
      (error: unknown) => error instanceof MobileError
        && error.code === 'VERSION_UNSUPPORTED'
        && !(error instanceof TypeError),
      kind,
    );
  }
});

test('unknown nested envelope fields are rejected', async () => {
  const { net, from, to, signer } = await controllerToMas();
  const envelope = await sealEnvelope({
    kind: 'session.hello',
    from,
    to,
    networkId: net,
    payload: validPayloads()['session.hello'],
    signer,
    seq: 1,
  });
  const mutations: Array<[string, Envelope]> = [
    ['from', { ...envelope, from: { ...envelope.from, extra: true } as PartyRef }],
    ['to', { ...envelope, to: { ...envelope.to, extra: true } as PartyRef }],
    ['enc', { ...envelope, enc: { ...envelope.enc, extra: true } as Envelope['enc'] }],
    ['auth', { ...envelope, auth: { grant: controllerGrant(), extra: true } as Envelope['auth'] }],
  ];
  for (const [label, mutated] of mutations) {
    await assert.rejects(
      () => validateEnvelopeShape(mutated),
      (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
      label,
    );
  }
});

test('sealEnvelope requires an explicit positive seq', async () => {
  const { net, from, to, signer } = await controllerToMas();
  const base = {
    kind: 'session.hello' as EnvelopeKind,
    from,
    to,
    networkId: net,
    payload: validPayloads()['session.hello'],
    signer,
    now: Date.now(),
  };
  await assert.rejects(
    () => sealEnvelope(base),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
  for (const seq of [0, -1, 1.5]) {
    await assert.rejects(
      () => sealEnvelope({ ...base, seq }),
      (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
      String(seq),
    );
  }
  assert.equal((await sealEnvelope({ ...base, seq: 1 })).seq, 1);
});

test('validatePayload failure releases nonce and seq for retry', async () => {
  const { net, from, to, masEnc, signer } = await controllerToMas();
  const envelope = await sealEnvelope({
    kind: 'task.submit',
    from,
    to,
    networkId: net,
    payload: validPayloads()['task.submit'],
    signer,
    seq: 1,
  });
  const guard = new SequenceReplayGuard();
  const seen = new Set<string>();
  await assert.rejects(
    () => openEnvelope(envelope, {
      recipientEncPrivateKey: masEnc.privateKey,
      networkId: net,
      recipientParty: to,
      replayGuard: guard,
      seenNonces: seen,
      validatePayload: () => { throw new Error('payload rejected'); },
    }),
    (error: unknown) => error instanceof Error && error.message === 'payload rejected',
  );
  assert.equal(seen.size, 0);

  const retried = await openEnvelope(envelope, {
    recipientEncPrivateKey: masEnc.privateKey,
    networkId: net,
    recipientParty: to,
    replayGuard: guard,
    seenNonces: seen,
    validatePayload: () => undefined,
  });
  assert.equal((retried.payload as { intent: string }).intent, 'run the tests');
  assert.equal(seen.size, 1);
});

test('default payload validation failure also leaves nonce and seq reusable', async () => {
  const { net, from, to, masEnc, signer } = await controllerToMas();
  const envelope = await sealEnvelope({
    kind: 'task.submit',
    from,
    to,
    networkId: net,
    payload: { ...(validPayloads()['task.submit'] as object), __unknown: true },
    signer,
    seq: 1,
  });
  const guard = new SequenceReplayGuard();
  await assert.rejects(
    () => openEnvelope(envelope, {
      recipientEncPrivateKey: masEnc.privateKey,
      networkId: net,
      recipientParty: to,
      replayGuard: guard,
    }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
  const retried = await openEnvelope(envelope, {
    recipientEncPrivateKey: masEnc.privateKey,
    networkId: net,
    recipientParty: to,
    replayGuard: guard,
    validatePayload: () => undefined,
  });
  assert.equal((retried.payload as { intent: string }).intent, 'run the tests');
});
