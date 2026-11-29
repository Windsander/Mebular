import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const app = await import('../src/index.js');
const protocol = await import('@mebular/mobile-protocol');

async function setup(now = Date.now()) {
  const stateDir = await mkdtemp(join(tmpdir(), 'mebular-mas-envelope-'));
  const master = await protocol.generateEd25519KeyPair();
  const masterPublicKey = protocol.bytesToBase64Url(protocol.hexToBytes(master.publicKey));
  const networkId = await protocol.sha256Hex(protocol.hexToBytes(master.publicKey));
  const mas = await app.loadOrCreateMasIdentity(stateDir);
  const replay = new app.ReplayGuard(stateDir, { retentionMs: 10 * 60_000, clockWindowMs: 5 * 60_000 });
  await replay.load();
  const codec = new app.EnvelopeCodec(
    { id: networkId, name: 'Test', masterPublicKey, fingerprint: networkId.slice(0, 32) },
    mas,
    replay,
    { now: () => now, maxSkewMs: 5 * 60_000 },
  );
  const controller = await protocol.generateP256SignKeyPair();
  const controllerEnc = await protocol.generateP256EcdhKeyPair();
  const controllerParty: protocol.PartyRef = {
    role: 'controller',
    id: await protocol.sha256Hex(protocol.base64UrlToBytes(controller.publicKey)),
    signPublicKey: controller.publicKey,
    encPublicKey: controllerEnc.publicKey,
  };
  const seal = (options: { seq?: number; nonce?: Uint8Array; id?: string; now?: number; to?: protocol.PartyRef } = {}) => protocol.sealEnvelope({
    kind: 'session.hello',
    from: controllerParty,
    to: options.to ?? app.masParty(mas),
    networkId,
    payload: { protocolVersion: 1, appVersion: '0.4.0', platform: 'ios', capabilities: [], networkId, sentAt: now },
    seq: options.seq ?? 1,
    now: options.now ?? now,
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    ...(options.id !== undefined ? { id: options.id } : {}),
    signer: {
      alg: 'P256-SHA256',
      publicKey: controller.publicKey,
      sign: (data) => protocol.signP256(controller.privateKey, data),
    },
  });
  return { stateDir, codec, controllerParty, controllerEnc, seal, networkId, mas };
}

test('opens a valid controller envelope and rejects nonce/seq replay', async () => {
  const now = Date.now();
  const fixture = await setup(now);
  try {
    const nonce = protocol.randomBytes(16);
    const first = await fixture.seal({ nonce });
    const opened = await fixture.codec.open<{ appVersion: string }>(first);
    assert.equal(opened.duplicate, false);
    assert.equal(opened.payload.appVersion, '0.4.0');

    const duplicate = await fixture.codec.open(first);
    assert.equal(duplicate.duplicate, true);

    // A new envelope id with a reused nonce is a replay.
    const reusedNonce = await fixture.seal({ nonce, seq: 2 });
    await assert.rejects(
      () => fixture.codec.open(reusedNonce),
      (error: unknown) => (error as { code?: string }).code === 'REPLAY',
    );

    // A new nonce with a reused seq is also a replay.
    const reusedSeq = await fixture.seal({ nonce: protocol.randomBytes(16), seq: 1 });
    await assert.rejects(
      () => fixture.codec.open(reusedSeq),
      (error: unknown) => (error as { code?: string }).code === 'REPLAY',
    );

    const next = await fixture.seal({ nonce: protocol.randomBytes(16), seq: 3 });
    const accepted = await fixture.codec.open(next);
    assert.equal(accepted.duplicate, false);
  } finally {
    await rm(fixture.stateDir, { recursive: true, force: true });
  }
});

test('rejects stale timestamps, tampering and wrong recipients', async () => {
  const now = Date.now();
  const fixture = await setup(now);
  try {
    const stale = await fixture.seal({ seq: 1, now: now - 10 * 60_000 });
    await assert.rejects(
      () => fixture.codec.open(stale),
      (error: unknown) => (error as { code?: string }).code === 'CLOCK_SKEW',
    );

    const fresh = await fixture.seal({ seq: 1 });
    const tampered = { ...fresh, ciphertext: `${fresh.ciphertext.slice(0, -2)}AA` };
    await assert.rejects(() => fixture.codec.open(tampered));

    const wrong = await fixture.seal({ seq: 1 });
    const wrongRecipient = { ...wrong, to: { ...wrong.to, id: 'other-mas' } };
    await assert.rejects(
      () => fixture.codec.open(wrongRecipient),
      (error: unknown) => (error as { code?: string }).code === 'AUTH_INVALID',
    );
  } finally {
    await rm(fixture.stateDir, { recursive: true, force: true });
  }
});

test('sealed responses use monotonic seq and are decryptable by the controller', async () => {
  const now = Date.now();
  const fixture = await setup(now);
  try {
    const hello = (appVersion: string) => ({
      protocolVersion: 1 as const,
      appVersion,
      platform: 'mas' as const,
      capabilities: [],
      networkId: fixture.networkId,
      sentAt: now,
    });
    const first = await fixture.codec.seal({
      kind: 'session.hello',
      to: fixture.controllerParty,
      payload: hello('0.4.0'),
    });
    const second = await fixture.codec.seal({
      kind: 'session.hello',
      to: fixture.controllerParty,
      payload: hello('0.4.1'),
    });
    assert.equal(first.seq, 1);
    assert.equal(second.seq, 2);
    const opened = await protocol.openEnvelope<{ appVersion: string }>(second, {
      recipientEncPrivateKey: fixture.controllerEnc.privateKey,
      recipientParty: fixture.controllerParty,
      networkId: fixture.networkId,
    });
    assert.equal(opened.payload.appVersion, '0.4.1');
  } finally {
    await rm(fixture.stateDir, { recursive: true, force: true });
  }
});

test('rejects forged controller ids, disallowed directions and unauthenticated id squatting', async () => {
  const now = Date.now();
  const fixture = await setup(now);
  try {
    const controllerSign = await protocol.generateP256SignKeyPair();
    const controllerEnc = await protocol.generateP256EcdhKeyPair();
    const validParty: protocol.PartyRef = {
      role: 'controller',
      id: await protocol.sha256Hex(protocol.base64UrlToBytes(controllerSign.publicKey)),
      signPublicKey: controllerSign.publicKey,
      encPublicKey: controllerEnc.publicKey,
    };
    const valid = await protocol.sealEnvelope({
      kind: 'session.hello',
      from: validParty,
      to: app.masParty(fixture.mas),
      networkId: fixture.networkId,
      payload: { protocolVersion: 1, appVersion: '0.4.0', platform: 'ios', capabilities: [], networkId: fixture.networkId, sentAt: now },
      seq: 1,
      signer: {
        alg: 'P256-SHA256',
        publicKey: controllerSign.publicKey,
        sign: (data) => protocol.signP256(controllerSign.privateKey, data),
      },
    });
    await assert.rejects(
      () => fixture.codec.open({ ...valid, from: { ...valid.from, id: 'forged-controller-id' } }),
      (error: unknown) => (error as { code?: string }).code === 'AUTH_INVALID',
    );

    // Wrong direction: MAS announce is MAS -> controller, never controller -> MAS.
    const wrongDirection = await fixture.seal({ seq: 2 });
    const masAnnounce = { ...wrongDirection, kind: 'mas.announce' as const };
    await assert.rejects(
      () => fixture.codec.open(masAnnounce),
      (error: unknown) => (error as { code?: string }).code === 'AUTH_INVALID',
    );

    // A forged envelope cannot reserve a message id or nonce before authentication.
    const validForReservation = await fixture.seal({ seq: 3, nonce: protocol.randomBytes(16) });
    const tampered = { ...validForReservation, sig: `${validForReservation.sig.slice(0, -2)}AA` };
    await assert.rejects(() => fixture.codec.open(tampered));
    const opened = await fixture.codec.open(validForReservation);
    assert.equal(opened.duplicate, false);
  } finally {
    await rm(fixture.stateDir, { recursive: true, force: true });
  }
});

test('replay reservations are atomic across MAS processes sharing a state dir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mebular-mas-replay-'));
  try {
    const master = await protocol.generateEd25519KeyPair();
    const networkId = await protocol.sha256Hex(protocol.hexToBytes(master.publicKey));
    const masterPublicKey = protocol.bytesToBase64Url(protocol.hexToBytes(master.publicKey));
    const mas = await app.loadOrCreateMasIdentity(root);
    const first = new app.ReplayGuard(root, { retentionMs: 60_000, clockWindowMs: 300_000 });
    const second = new app.ReplayGuard(root, { retentionMs: 60_000, clockWindowMs: 300_000 });
    await Promise.all([first.load(), second.load()]);
    const results = await Promise.allSettled([
      first.recordEnvelope('sender', { id: 'same-id', nonce: 'same-nonce', seq: 1 }),
      second.recordEnvelope('sender', { id: 'same-id', nonce: 'same-nonce', seq: 1 }),
    ]);
    const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
    assert.equal(fulfilled.length, 2);
    const values = fulfilled.map((entry) => (entry as PromiseFulfilledResult<boolean>).value).sort();
    assert.deepEqual(values, [false, true]);

    const restarted = new app.ReplayGuard(root, { retentionMs: 60_000, clockWindowMs: 300_000 });
    await restarted.load();
    assert.equal(await restarted.recordEnvelope('sender', { id: 'same-id', nonce: 'same-nonce', seq: 1 }), false);
    await assert.rejects(
      () => restarted.recordEnvelope('sender', { id: 'new-id', nonce: 'same-nonce', seq: 2 }),
      (error: unknown) => (error as { code?: string }).code === 'REPLAY',
    );
    void networkId;
    void masterPublicKey;
    void mas;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
