import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accessRequestHash,
  bytesToBase64Url,
  canonicalJson,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  hexToBytes,
  sha256Hex,
  signEd25519,
  signP256,
  uuidv4,
  verifyAccessApproval,
  type AccessApproval,
  type AccessRequestPayload,
} from '@mebular/mobile-protocol';

import { AppError } from '../src/core/errors';
import {
  assertAccessAuthorization,
  createAccessAuthorization,
} from '../src/protocol/accessAuthorization';
import { buildAccessApproval } from '../src/protocol/access';
import { createGrant, createMas, random, softwareController } from './helpers';

async function requestFixture(): Promise<AccessRequestPayload> {
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const now = Date.now();
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    requestId: uuidv4(),
    device: {
      id: await sha256Hex(hexToBytes(device.publicKey)),
      publicKey: device.publicKey,
      name: 'Requester',
    },
    response: {
      publicKey: response.publicKey,
      relayUrl: 'https://ntfy.example',
      topicId: 'mebular-device-0123456789',
    },
    nonce: bytesToBase64Url(random.bytes(16)),
    issuedAt: now,
    expiresAt: now + 5 * 60_000,
    sigAlg: 'Ed25519',
  };
  return {
    ...unsigned,
    signature: bytesToBase64Url(
      await signEd25519(device.privateKey, new TextEncoder().encode(canonicalJson(unsigned))),
    ),
  };
}

test('approval is P-256 signed and bound to grant/request/tier/namespace/nonce', async () => {
  const controller = await softwareController();
  const mas = await createMas();
  const grantFixture = await createGrant({ controller, mas });
  const request = await requestFixture();
  const authorization = createAccessAuthorization({
    request,
    tier: 'high',
    namespace: 'default',
    nonce: bytesToBase64Url(random.bytes(16)),
    now: Date.now(),
    methods: { biometric: true, totp: true },
  });
  assert.equal(authorization.requestHash, await accessRequestHash(request));

  const approval = await buildAccessApproval({
    request,
    grantId: grantFixture.grant.grantId,
    decision: 'approve',
    tier: 'high',
    namespace: 'default',
    now: Date.now(),
    authorization,
    sign: (data) => controller.sign(data, 'approve'),
  });
  assert.equal(approval.nonce, authorization.nonce);
  assert.equal(approval.requestHash, await accessRequestHash(request));

  await verifyAccessApproval(approval, request, grantFixture.grant);
  assert.equal(
    await (async () => {
      try {
        await verifyAccessApproval(
          { ...approval, namespace: 'other' } as AccessApproval,
          request,
          grantFixture.grant,
        );
        return false;
      } catch {
        return true;
      }
    })(),
    true,
  );
  await assert.rejects(
    () => verifyAccessApproval({ ...approval, tier: 'medium' }, request, grantFixture.grant),
  );
});

test('authorization ticket cannot be replayed for another request, tier or namespace', async () => {
  const request = await requestFixture();
  const otherRequest = await requestFixture();
  const now = Date.now();
  const authorization = createAccessAuthorization({
    request,
    tier: 'medium',
    namespace: 'default',
    nonce: bytesToBase64Url(random.bytes(16)),
    now,
    methods: { biometric: true, totp: false },
  });

  assert.throws(
    () => assertAccessAuthorization(authorization, otherRequest, 'medium', 'default', now),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID',
  );
  assert.throws(
    () => assertAccessAuthorization(authorization, request, 'high', 'default', now),
    (error: unknown) => error instanceof AppError && error.code === 'TIER_DENIED',
  );
  assert.throws(
    () => assertAccessAuthorization(authorization, request, 'medium', 'other', now),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID',
  );
  assert.throws(
    () => assertAccessAuthorization(authorization, request, 'medium', 'default', now + 10 * 60_000),
    (error: unknown) => error instanceof AppError && error.code === 'TIMEOUT',
  );
});

test('high tier cannot be signed without biometric and TOTP authorization flags', async () => {
  const request = await requestFixture();
  const now = Date.now();
  const ticket = createAccessAuthorization({
    request,
    tier: 'high',
    namespace: 'default',
    nonce: bytesToBase64Url(random.bytes(16)),
    now,
    methods: { biometric: false, totp: false },
  });
  assert.throws(
    () => assertAccessAuthorization(ticket, request, 'high', 'default', now),
    (error: unknown) => error instanceof AppError && error.code === 'BIOMETRIC_FAILED',
  );
  const totpOnly = createAccessAuthorization({
    request,
    tier: 'high',
    namespace: 'default',
    nonce: bytesToBase64Url(random.bytes(16)),
    now,
    methods: { biometric: true, totp: false },
  });
  assert.throws(
    () => assertAccessAuthorization(totpOnly, request, 'high', 'default', now),
    (error: unknown) => error instanceof AppError && error.code === 'TOTP_REQUIRED',
  );
});
