import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  base64UrlToBytes,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  openEnvelope,
  sealEnvelope,
  sha256Hex,
  signP256,
  utf8,
  type PartyRef,
} from '../src/index.js';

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

test('controller -> MAS envelope round trip', async () => {
  const net = await networkId();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const from = await p256Party('controller', controllerSign.publicKey, controllerEnc.publicKey);
  const to = await p256Party('mas', masSign.publicKey, masEnc.publicKey);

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
  const net = await networkId();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const envelope = await sealEnvelope({
    kind: 'task.submit',
    from: await p256Party('controller', controllerSign.publicKey, controllerEnc.publicKey),
    to: await p256Party('mas', masSign.publicKey, masEnc.publicKey),
    networkId: net,
    payload: { clientRequestId: '00000000-0000-4000-8000-000000000000', intent: 'hello' },
    signer: { alg: 'P256-SHA256', publicKey: controllerSign.publicKey, sign: (data) => signP256(controllerSign.privateKey, data) },
  });
  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` };
  await assert.rejects(
    () => openEnvelope(tampered, { recipientEncPrivateKey: masEnc.privateKey, networkId: net, recipientId: envelope.to.id }),
    (error: unknown) => error instanceof MobileError,
  );
});

test('device Ed25519 -> MAS envelope round trip', async () => {
  const net = await networkId();
  const device = await generateEd25519KeyPair();
  const deviceEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const to = await deviceParty(device.publicKey, deviceEnc.publicKey);
  const envelope = await sealEnvelope({
    kind: 'access.granted',
    from: await p256Party('mas', masSign.publicKey, masEnc.publicKey),
    to,
    networkId: net,
    payload: { requestId: 'r1' },
    signer: { alg: 'P256-SHA256', publicKey: masSign.publicKey, sign: (data) => signP256(masSign.privateKey, data) },
  });
  const opened = await openEnvelope<{ requestId: string }>(envelope, {
    recipientEncPrivateKey: deviceEnc.privateKey,
    networkId: net,
    recipientParty: to,
  });
  assert.equal(opened.payload.requestId, 'r1');
});
