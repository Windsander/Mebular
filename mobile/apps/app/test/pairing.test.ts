import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bytesToBase64Url,
  canonicalJson,
  encodeAccessRequestPayload,
  encodePairingPayload,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  hexToBytes,
  randomBytes,
  sha256Hex,
  signEd25519,
  uuidv4,
  verifyPairRequestProof,
  type AccessRequestPayload,
  type PairingPayload,
  type PairRequest,
} from '@mebular/mobile-protocol';

import { AppError } from '../src/core/errors';
import {
  parseMebularLink,
  validateAccessUri,
  validatePairingUri,
} from '../src/core/links';
import { buildControllerProof, verifyControllerProof } from '../src/protocol/controllerProof';
import { clockAt, createPairingFixture, random, softwareController } from './helpers';

test('pairing URI recomputes network/fingerprint/MAS id and accepts pinned extras', async () => {
  const controller = await softwareController();
  const now = Date.now();
  const fixture = await createPairingFixture({ controller, now });
  const validated = await validatePairingUri(fixture.uri, now);
  assert.equal(validated.network.id, fixture.grant.networkId);
  assert.equal(validated.mas.id, fixture.mas.id);
  const link = await parseMebularLink(fixture.uri);
  assert.equal(link.type, 'pair');
});

test('pairing URI rejects tampered fingerprint, MAS id and duplicate additional MAS', async () => {
  const controller = await softwareController();
  const now = 1_700_000_000_000;
  const fixture = await createPairingFixture({ controller, now });

  const badFingerprint = encodePairingPayload({
    ...fixture.payload,
    network: { ...fixture.payload.network, fingerprint: '0000-0000-0000-0000-0000-0000-0000-0000' },
  });
  await assert.rejects(
    () => validatePairingUri(badFingerprint, now),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_LINK',
  );

  const badMas = encodePairingPayload({
    ...fixture.payload,
    mas: { ...fixture.payload.mas, id: 'f'.repeat(64) },
  });
  await assert.rejects(
    () => validatePairingUri(badMas, now),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_LINK',
  );

  const duplicate = encodePairingPayload({
    ...fixture.payload,
    additionalMas: [fixture.mas.mas, fixture.mas.mas],
  });
  await assert.rejects(
    () => validatePairingUri(duplicate, now),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_LINK',
  );

  const expired = encodePairingPayload({
    ...fixture.payload,
    issuedAt: now - 10 * 60_000,
    session: { ...fixture.payload.session, expiresAt: now - 1 },
  });
  await assert.rejects(
    () => validatePairingUri(expired, now),
    (error: unknown) => error instanceof AppError && error.code === 'PAIRING_EXPIRED',
  );
});

test('pairing QR rejects a swapped relay/MAS even when the network fingerprint matches', async () => {
  const controller = await softwareController();
  const now = 1_700_000_000_000;
  const fixture = await createPairingFixture({ controller, now });
  const swapped = encodePairingPayload({
    ...fixture.payload,
    mas: {
      ...fixture.payload.mas,
      relayUrls: ['https://attacker.example'],
    },
  });
  await assert.rejects(
    () => validatePairingUri(swapped, now),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID',
  );

  const unsigned = { ...fixture.payload } as PairingPayload;
  delete (unsigned as Partial<PairingPayload>).signature;
  await assert.rejects(
    () => validatePairingUri(encodePairingPayload(unsigned), now),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_LINK',
  );
});

test('access URI binds requestId, device id, P-256 response key and Ed25519 signature', async () => {
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const now = 1_700_000_000_000;
  const deviceId = await sha256Hex(hexToBytes(device.publicKey));
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    requestId: uuidv4(),
    device: { id: deviceId, publicKey: device.publicKey, name: 'Laptop requester' },
    response: {
      publicKey: response.publicKey,
      relayUrl: 'https://ntfy.example',
      topicId: 'mebular-device-0123456789',
      topicToken: 'device-topic-token-0123456789',
    },
    nonce: bytesToBase64Url(random.bytes(16)),
    issuedAt: now,
    expiresAt: now + 5 * 60_000,
    sigAlg: 'Ed25519',
  };
  const signature = await signEd25519(
    device.privateKey,
    new TextEncoder().encode(canonicalJson(unsigned)),
  );
  const payload: AccessRequestPayload = {
    ...unsigned,
    signature: bytesToBase64Url(signature),
  };
  const uri = encodeAccessRequestPayload(payload);
  const decoded = await validateAccessUri(uri, now);
  assert.equal(decoded.requestId, unsigned.requestId);
  assert.equal(decoded.device.id, deviceId);

  const badDeviceId = encodeAccessRequestPayload({
    ...payload,
    device: { ...payload.device, id: '0'.repeat(64) },
  });
  await assert.rejects(
    () => validateAccessUri(badDeviceId, now),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_LINK',
  );

  const x25519LookingKey = encodeAccessRequestPayload({
    ...payload,
    response: { ...payload.response, publicKey: bytesToBase64Url(randomBytes(32)) },
  });
  await assert.rejects(
    () => validateAccessUri(x25519LookingKey, now),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_LINK',
  );

  const badSignature = encodeAccessRequestPayload({ ...payload, signature: bytesToBase64Url(randomBytes(64)) });
  await assert.rejects(
    () => validateAccessUri(badSignature, now),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID',
  );

  const expired = encodeAccessRequestPayload({
    ...payload,
    issuedAt: now - 10 * 60_000,
    expiresAt: now - 1,
  });
  await assert.rejects(
    () => validateAccessUri(expired, now),
    (error: unknown) => error instanceof AppError && error.code === 'ACCESS_EXPIRED',
  );
});

test('controller proof signs session/network/MAS/controller and rejects substitution', async () => {
  const controller = await softwareController();
  const now = 1_700_000_000_000;
  const fixture = await createPairingFixture({ controller, now });
  const base: Omit<PairRequest, 'controllerProof'> = {
    sessionId: fixture.payload.session.id,
    secret: fixture.payload.session.secret,
    networkId: fixture.grant.networkId,
    masId: fixture.mas.id,
    controller: {
      id: controller.identity.controllerId,
      signPublicKey: controller.identity.signPublicKey,
      encPublicKey: controller.identity.encPublicKey,
      platform: 'ios',
      name: 'Test controller',
      appVersion: '0.4.0',
      protocolVersion: 1,
    },
  };
  const request: PairRequest = {
    ...base,
    controllerProof: await buildControllerProof(base, (data) => controller.sign(data, 'pair')),
  };
  assert.equal(verifyControllerProof(request), true);
  await verifyPairRequestProof(request);

  const substitutedMas: PairRequest = { ...request, masId: 'f'.repeat(64) };
  assert.equal(verifyControllerProof(substitutedMas), false);
  await assert.rejects(() => verifyPairRequestProof(substitutedMas));

  const substitutedKey: PairRequest = {
    ...request,
    controller: { ...request.controller, encPublicKey: bytesToBase64Url(randomBytes(65)) },
  };
  assert.equal(verifyControllerProof(substitutedKey), false);
});
