import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  accessRequestHash,
  assertAccessFresh,
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalJson,
  decodeAccessRequestPayload,
  decodePairingPayload,
  encodeAccessRequestPayload,
  encodePairingPayload,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  sha256Hex,
  signAccessApproval,
  signEd25519,
  verifyAccessApprovalSignature,
  verifyAccessRequestSignature,
  type AccessApproval,
  type AccessRequestPayload,
  type PairingPayload,
} from '../src/index.js';

test('pairing QR round trip', () => {
  const payload: PairingPayload = {
    v: 1,
    type: 'pair',
    network: {
      id: 'n1',
      name: 'Home',
      masterPublicKey: 'master',
      fingerprint: 'abcd-ef01',
    },
    mas: {
      id: 'mas-1',
      signPublicKey: 'sign',
      encPublicKey: 'enc',
      relayUrls: ['https://ntfy.example'],
      topicId: 'topic-1',
    },
    session: { id: 's1', secret: 'secret', expiresAt: Date.now() + 60_000 },
    issuedAt: Date.now(),
  };
  const uri = encodePairingPayload(payload);
  assert.deepEqual(decodePairingPayload(uri), payload);
});

test('access request QR round trip and signature', async () => {
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    device: { id: 'device-1', publicKey: device.publicKey, name: 'Studio Mac' },
    response: { publicKey: response.publicKey, relayUrl: 'https://ntfy.example', topicId: 'topic-2' },
    nonce: 'nonce',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    sigAlg: 'Ed25519',
  };
  const signature = await signEd25519(device.privateKey, new TextEncoder().encode(canonicalJson(unsigned)));
  const payload: AccessRequestPayload = { ...unsigned, signature: bytesToBase64Url(signature) };
  assert.equal(await verifyAccessRequestSignature(payload), true);
  const uri = encodeAccessRequestPayload(payload);
  const decoded = decodeAccessRequestPayload(uri);
  assert.equal(decoded.device.name, 'Studio Mac');
  assert.equal(await verifyAccessRequestSignature(decoded), true);
  assert.equal((await accessRequestHash(decoded)).length, 64);
  assert.doesNotThrow(() => assertAccessFresh(decoded));
});

test('access approval signature verifies against controller grant key', async () => {
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const master = await generateEd25519KeyPair();
  const masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
  const grant = {
    v: 1 as const,
    grantId: 'g1',
    network: { id: await sha256Hex(hexToBytes(master.publicKey)), name: 'Home', masterPublicKey },
    subject: {
      id: await sha256Hex(base64UrlToBytes(controllerSign.publicKey)),
      signPublicKey: controllerSign.publicKey,
      encPublicKey: controllerEnc.publicKey,
      platform: 'ios' as const,
      name: 'Phone',
    },
    issuer: { deviceId: 'issuer', certificateChain: [] },
    scope: ['access.approve' as const],
    maxSecurityTier: 'high' as const,
    issuedAt: Date.now() - 1000,
    expiresAt: Date.now() + 60_000,
    nonce: 'n',
    sigAlg: 'Ed25519' as const,
    signature: 'not-checked',
  };
  const approval = await signAccessApproval(
    {
      grantId: 'g1',
      requestHash: 'abc',
      decision: 'approve',
      tier: 'high',
      namespace: 'default',
      nonce: 'n2',
      ts: Date.now(),
    },
    controllerSign.privateKey,
  );
  assert.equal(await verifyAccessApprovalSignature(approval, grant), true);
  const tampered: AccessApproval = { ...approval, tier: 'low' };
  assert.equal(await verifyAccessApprovalSignature(tampered, grant), false);
});

test('expired access request is rejected', () => {
  const payload = {
    v: 1 as const,
    type: 'access' as const,
    device: { id: 'd', publicKey: 'p', name: 'n' },
    response: { publicKey: 'r', relayUrl: 'u', topicId: 't' },
    nonce: 'n',
    issuedAt: 1,
    expiresAt: 2,
    sigAlg: 'Ed25519' as const,
    signature: 's',
  };
  assert.throws(
    () => assertAccessFresh(payload, 3),
    (error: unknown) => error instanceof MobileError && error.code === 'ACCESS_EXPIRED',
  );
});
