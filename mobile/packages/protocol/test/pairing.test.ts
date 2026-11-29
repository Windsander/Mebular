import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  accessRequestHash,
  assertAccessFresh,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  canonicalDeviceCertificateData,
  canonicalJson,
  decodeAccessRequestPayload,
  decodePairingPayload,
  encodeAccessRequestPayload,
  encodePairingPayload,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  networkFingerprint,
  randomBytes,
  sha256Hex,
  signAccessApproval,
  signEd25519,
  signPairingPayload,
  uuidv4,
  verifyAccessApproval,
  verifyAccessRequestSignature,
  type AccessApproval,
  type AccessRequestPayload,
  type ControllerGrant,
  type PairingPayload,
} from '../src/index.js';

async function pairingNetwork() {
  const master = await generateEd25519KeyPair();
  const issuer = await generateEd25519KeyPair();
  const masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
  const networkId = await sha256Hex(hexToBytes(master.publicKey));
  const unsignedCert = {
    deviceId: 'issuer-device',
    devicePublicKey: issuer.publicKey,
    createdAt: 1,
    metadata: {},
    signature: '',
  };
  const certificate = {
    ...unsignedCert,
    signature: bytesToBase64(
      await signEd25519(
        master.privateKey,
        new TextEncoder().encode(canonicalDeviceCertificateData(unsignedCert)),
      ),
    ),
  };
  const sign = async (payload: Omit<PairingPayload, 'issuer' | 'signature'>): Promise<PairingPayload> =>
    signPairingPayload({
      payload,
      issuer: {
        deviceId: 'issuer-device',
        privateKey: issuer.privateKey,
        certificateChain: [certificate],
      },
    });
  return { master, masterPublicKey, networkId, certificate, sign };
}

async function masRef() {
  const sign = await generateP256SignKeyPair();
  const enc = await generateP256EcdhKeyPair();
  return {
    id: await sha256Hex(base64UrlToBytes(sign.publicKey)),
    signPublicKey: sign.publicKey,
    encPublicKey: enc.publicKey,
    relayUrls: ['https://ntfy.example'],
    topicId: 'mebular-topic-0123456789',
    topicToken: 'topic-token-0123456789',
  };
}

test('pairing QR round trip validates network/MAS bindings and issuer signature', async () => {
  const network = await pairingNetwork();
  const mas = await masRef();
  const payload = await network.sign({
    v: 1,
    type: 'pair',
    network: {
      id: network.networkId,
      name: 'Home',
      masterPublicKey: network.masterPublicKey,
      fingerprint: networkFingerprint(network.networkId),
    },
    mas,
    session: {
      id: uuidv4(),
      secret: bytesToBase64Url(randomBytes(32)),
      expiresAt: Date.now() + 60_000,
    },
    issuedAt: Date.now(),
  });
  const uri = encodePairingPayload(payload);
  assert.deepEqual(await decodePairingPayload(uri), payload);

  const bad = { ...payload, network: { ...payload.network, fingerprint: '0000-0000' } };
  await assert.rejects(
    () => decodePairingPayload(encodePairingPayload(bad)),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );

  const badToken = { ...payload, mas: { ...payload.mas, topicToken: 'bad token!' } };
  await assert.rejects(
    () => decodePairingPayload(encodePairingPayload(badToken)),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );

  // A QR that keeps the real network fingerprint but swaps the MAS/relay must
  // fail the issuer signature, not just the self-consistency checks.
  const swapped = { ...payload, mas: { ...payload.mas, relayUrls: ['https://attacker.example'] } };
  await assert.rejects(
    () => decodePairingPayload(encodePairingPayload(swapped)),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );

  const unsigned = { ...payload } as PairingPayload;
  delete (unsigned as Partial<PairingPayload>).signature;
  await assert.rejects(
    () => decodePairingPayload(encodePairingPayload(unsigned)),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
});

test('access request QR round trip, device id binding and signature', async () => {
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const deviceId = await sha256Hex(hexToBytes(device.publicKey));
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    requestId: uuidv4(),
    device: { id: deviceId, publicKey: device.publicKey, name: 'Studio Mac' },
    response: {
      publicKey: response.publicKey,
      relayUrl: 'https://ntfy.example',
      topicId: 'mebular-device-0123456789',
    },
    nonce: bytesToBase64Url(randomBytes(16)),
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    sigAlg: 'Ed25519',
  };
  const signature = await signEd25519(device.privateKey, new TextEncoder().encode(canonicalJson(unsigned)));
  const payload: AccessRequestPayload = { ...unsigned, signature: bytesToBase64Url(signature) };
  assert.equal(await verifyAccessRequestSignature(payload), true);
  const uri = encodeAccessRequestPayload(payload);
  const decoded = await decodeAccessRequestPayload(uri);
  assert.equal(decoded.device.name, 'Studio Mac');
  assert.equal((await accessRequestHash(decoded)).length, 64);

  const impostor = { ...payload, device: { ...payload.device, id: '0'.repeat(64) } };
  await assert.rejects(
    () => decodeAccessRequestPayload(encodeAccessRequestPayload(impostor)),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
});

test('access approval binds grant, request, tier and signature', async () => {
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const master = await generateEd25519KeyPair();
  const masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
  const networkId = await sha256Hex(hexToBytes(master.publicKey));
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const deviceId = await sha256Hex(hexToBytes(device.publicKey));
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    requestId: uuidv4(),
    device: { id: deviceId, publicKey: device.publicKey, name: 'Device' },
    response: {
      publicKey: response.publicKey,
      relayUrl: 'https://ntfy.example',
      topicId: 'mebular-device-approval-test',
    },
    nonce: bytesToBase64Url(randomBytes(16)),
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    sigAlg: 'Ed25519',
  };
  const request: AccessRequestPayload = {
    ...unsigned,
    signature: bytesToBase64Url(
      await signEd25519(device.privateKey, new TextEncoder().encode(canonicalJson(unsigned))),
    ),
  };
  const grant: ControllerGrant = {
    v: 1,
    grantId: uuidv4(),
    network: { id: networkId, name: 'Home', masterPublicKey },
    subject: {
      id: await sha256Hex(base64UrlToBytes(controllerSign.publicKey)),
      signPublicKey: controllerSign.publicKey,
      encPublicKey: controllerEnc.publicKey,
      platform: 'ios',
      name: 'Phone',
    },
    issuer: { deviceId: 'issuer', certificateChain: [] },
    scope: ['access.approve'],
    maxSecurityTier: 'high',
    issuedAt: Date.now() - 1000,
    expiresAt: Date.now() + 60_000,
    nonce: 'nonce',
    sigAlg: 'Ed25519',
    signature: 'not-checked',
  };
  const approval = await signAccessApproval(
    {
      grantId: grant.grantId,
      requestHash: await accessRequestHash(request),
      decision: 'approve',
      tier: 'high',
      namespace: 'default',
      nonce: bytesToBase64Url(randomBytes(16)),
      ts: Date.now(),
    },
    controllerSign.privateKey,
  );
  await verifyAccessApproval(approval, request, grant, { requiredTier: 'medium' });

  const wrongHash: AccessApproval = { ...approval, requestHash: '0'.repeat(64) };
  await assert.rejects(
    () => verifyAccessApproval(wrongHash, request, grant),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );

  const wrongGrant: ControllerGrant = { ...grant, grantId: uuidv4() };
  await assert.rejects(
    () => verifyAccessApproval(approval, request, wrongGrant),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );
});

test('pairing network names must already be NFC', async () => {
  const network = await pairingNetwork();
  const payload = await network.sign({
    v: 1,
    type: 'pair',
    network: {
      id: network.networkId,
      name: 'e\u0301',
      masterPublicKey: network.masterPublicKey,
      fingerprint: networkFingerprint(network.networkId),
    },
    mas: await masRef(),
    session: {
      id: uuidv4(),
      secret: bytesToBase64Url(randomBytes(32)),
      expiresAt: Date.now() + 60_000,
    },
    issuedAt: Date.now(),
  });
  await assert.rejects(
    () => decodePairingPayload(encodePairingPayload(payload)),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
});

test('access request device names must already be NFC', async () => {
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const deviceId = await sha256Hex(hexToBytes(device.publicKey));
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    requestId: uuidv4(),
    device: { id: deviceId, publicKey: device.publicKey, name: 'e\u0301' },
    response: {
      publicKey: response.publicKey,
      relayUrl: 'https://ntfy.example',
      topicId: 'mebular-device-0123456789',
    },
    nonce: bytesToBase64Url(randomBytes(16)),
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    sigAlg: 'Ed25519',
  };
  const signature = await signEd25519(device.privateKey, new TextEncoder().encode(canonicalJson(unsigned)));
  const payload: AccessRequestPayload = { ...unsigned, signature: bytesToBase64Url(signature) };
  await assert.rejects(
    () => decodeAccessRequestPayload(encodeAccessRequestPayload(payload)),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
});

test('expired access request is rejected', () => {
  const payload = {
    v: 1 as const,
    type: 'access' as const,
    requestId: uuidv4(),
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
