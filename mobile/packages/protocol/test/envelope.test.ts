import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  openEnvelope,
  sealEnvelope,
  sha256Hex,
  signEd25519,
  signP256,
  utf8,
  type PartyRef,
} from '../src/index.js';

async function networkId(): Promise<string> {
  return sha256Hex(utf8('network-test'));
}

function controllerParty(signPublicKey: string, encPublicKey: string): PartyRef {
  return { role: 'controller', id: 'controller-1', signPublicKey, encPublicKey };
}

function masParty(signPublicKey: string, encPublicKey: string): PartyRef {
  return { role: 'mas', id: 'mas-1', signPublicKey, encPublicKey };
}

test('controller -> MAS envelope round trip', async () => {
  const net = await networkId();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const from = controllerParty(controllerSign.publicKey, controllerEnc.publicKey);
  const to = masParty(masSign.publicKey, masEnc.publicKey);

  const envelope = await sealEnvelope({
    kind: 'session.hello',
    from,
    to,
    networkId: net,
    payload: { protocolVersion: 1, appVersion: '0.4.0', platform: 'ios', capabilities: [], networkId: net, sentAt: Date.now() },
    signer: {
      alg: 'P256-SHA256',
      publicKey: controllerSign.publicKey,
      sign: (data) => signP256(controllerSign.privateKey, data),
    },
  });

  const seen = new Set<string>();
  const opened = await openEnvelope<{ appVersion: string }>(envelope, {
    recipientEncPrivateKey: masEnc.privateKey,
    networkId: net,
    recipientId: to.id,
    seenNonces: seen,
  });
  assert.equal(opened.payload.appVersion, '0.4.0');
  assert.equal(seen.size, 1);

  await assert.rejects(
    () => openEnvelope(envelope, { recipientEncPrivateKey: masEnc.privateKey, networkId: net, recipientId: to.id, seenNonces: seen }),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
});

test('tampered ciphertext is rejected', async () => {
  const net = await networkId();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const envelope = await sealEnvelope({
    kind: 'task.submit',
    from: controllerParty(controllerSign.publicKey, controllerEnc.publicKey),
    to: masParty(masSign.publicKey, masEnc.publicKey),
    networkId: net,
    payload: { clientRequestId: '00000000-0000-4000-8000-000000000000', intent: 'hello' },
    signer: { alg: 'P256-SHA256', publicKey: controllerSign.publicKey, sign: (data) => signP256(controllerSign.privateKey, data) },
  });
  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` };
  await assert.rejects(
    () => openEnvelope(tampered, { recipientEncPrivateKey: masEnc.privateKey, networkId: net, recipientId: 'mas-1' }),
    (error: unknown) => error instanceof MobileError,
  );
});

test('device Ed25519 -> MAS envelope round trip', async () => {
  const net = await networkId();
  const device = await generateEd25519KeyPair();
  const deviceEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const from: PartyRef = { role: 'device', id: 'device-1', signPublicKey: device.publicKey, encPublicKey: deviceEnc.publicKey };
  const to = masParty(masSign.publicKey, masEnc.publicKey);
  const envelope = await sealEnvelope({
    kind: 'access.granted',
    from: masParty(masSign.publicKey, masEnc.publicKey),
    to: from,
    networkId: net,
    payload: { requestId: 'r1' },
    signer: { alg: 'P256-SHA256', publicKey: masSign.publicKey, sign: (data) => signP256(masSign.privateKey, data) },
  });
  const opened = await openEnvelope<{ requestId: string }>(envelope, {
    recipientEncPrivateKey: deviceEnc.privateKey,
    networkId: net,
    recipientId: from.id,
  });
  assert.equal(opened.payload.requestId, 'r1');
});
