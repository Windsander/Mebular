#!/usr/bin/env node
/**
 * Regenerate the fixed, test-only protocol vectors committed under
 * packages/protocol/test/vectors/.
 *
 * The vectors deliberately contain private keys so the protocol tests can open
 * envelopes and verify pre-generated signatures without doing any signing at
 * test time. These keys are test fixtures only and must never be used outside
 * this repository's test suite.
 *
 * P-256 ECDSA signatures and envelope ciphertexts are randomized, so this
 * script creates them once and writes the results to JSON. Tests only verify
 * the stored bytes. Ed25519 signatures are deterministic but are also stored
 * for the same reason: the JSON is the fixed contract, not the key generation.
 *
 * Usage:
 *   node --import tsx scripts/generate-protocol-vectors.mjs
 *
 * Rerunning the script generates new keys and envelopes. That is intentional:
 * commit the regenerated JSON when a deliberate vector refresh is needed.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  accessApprovalSigningBytes,
  accessRequestHash,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  canonicalBytes,
  canonicalDeviceCertificateData,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  openEnvelope,
  sealEnvelope,
  SequenceReplayGuard,
  sha256Hex,
  signControllerGrant,
  signEd25519,
  signP256,
  utf8,
  verifyAccessApproval,
  verifyAccessApprovalSignature,
  verifyAccessRequestSignature,
  verifyControllerGrant,
  validateAccessRequestPayload,
  validateEnvelopePayload,
  verifyPairRequestProof,
} from '../packages/protocol/src/index.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(SCRIPT_DIR, '..');
const VECTOR_DIR = resolve(MOBILE_ROOT, 'packages', 'protocol', 'test', 'vectors');

const NOW = 1_767_225_600_000; // 2026-01-01T00:00:00.000Z, fixed for every vector

const PAIR_SESSION_ID = '00000000-0000-4000-8000-000000000101';
const ACCESS_REQUEST_ID = '00000000-0000-4000-8000-000000000102';
const PAIR_ENVELOPE_ID = '00000000-0000-4000-8000-000000000201';
const ACCESS_ENVELOPE_ID = '00000000-0000-4000-8000-000000000202';

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortValue(value[key])]),
    );
  }
  return value;
}

function writeJson(name, value) {
  const sorted = sortValue(value);
  writeFileSync(resolve(VECTOR_DIR, name), `${JSON.stringify(sorted, null, 2)}\n`);
}

async function privateJwk(privateKey) {
  const jwk = await globalThis.crypto.subtle.exportKey('jwk', privateKey);
  const result = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d };
  if (jwk.y !== undefined) result.y = jwk.y;
  return result;
}

async function exportKey(name, alg, pair) {
  return {
    name,
    alg,
    testOnly: true,
    publicKey: pair.publicKey,
    privateKeyJwk: await privateJwk(pair.privateKey),
  };
}

function p256Signer(key) {
  return {
    alg: 'P256-SHA256',
    publicKey: key.publicKey,
    sign: (data) => signP256(key.privateKey, data),
  };
}

async function p256Party(role, signPublicKey, encPublicKey) {
  return {
    role,
    id: await sha256Hex(base64UrlToBytes(signPublicKey)),
    signPublicKey,
    encPublicKey,
  };
}

async function deviceParty(devicePublicKey, encPublicKey) {
  return {
    role: 'device',
    id: await sha256Hex(hexToBytes(devicePublicKey)),
    signPublicKey: devicePublicKey,
    encPublicKey,
  };
}

async function deviceCertificate({ deviceId, devicePublicKey, createdAt, metadata, signerPrivateKey }) {
  const unsigned = { deviceId, devicePublicKey, createdAt, metadata };
  const data = utf8(canonicalDeviceCertificateData({ ...unsigned, signature: '' }));
  const signature = bytesToBase64(await signEd25519(signerPrivateKey, data));
  return { ...unsigned, signature };
}

async function main() {
  mkdirSync(VECTOR_DIR, { recursive: true });

  const master = await generateEd25519KeyPair();
  const issuerDevice = await generateEd25519KeyPair();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const deviceSign = await generateEd25519KeyPair();
  const deviceEnc = await generateP256EcdhKeyPair();

  const masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
  const networkId = await sha256Hex(hexToBytes(master.publicKey));
  const issuerDeviceId = await sha256Hex(hexToBytes(issuerDevice.publicKey));

  const controller = await p256Party('controller', controllerSign.publicKey, controllerEnc.publicKey);
  const mas = await p256Party('mas', masSign.publicKey, masEnc.publicKey);
  const device = await deviceParty(deviceSign.publicKey, deviceEnc.publicKey);

  const keys = {
    $comment: 'TEST-ONLY protocol fixture keys. Never use these keys outside tests.',
    testOnly: true,
    network: { id: networkId, name: 'Vector Test Network', masterPublicKey },
    keys: {
      networkMaster: await exportKey('networkMaster', 'Ed25519', master),
      issuerDevice: await exportKey('issuerDevice', 'Ed25519', issuerDevice),
      controllerSign: await exportKey('controllerSign', 'P-256-SHA256', controllerSign),
      controllerEnc: await exportKey('controllerEnc', 'P-256-ECDH', controllerEnc),
      masSign: await exportKey('masSign', 'P-256-SHA256', masSign),
      masEnc: await exportKey('masEnc', 'P-256-ECDH', masEnc),
      deviceSign: await exportKey('deviceSign', 'Ed25519', deviceSign),
      deviceEnc: await exportKey('deviceEnc', 'P-256-ECDH', deviceEnc),
    },
  };

  const issuerCertificate = await deviceCertificate({
    deviceId: issuerDeviceId,
    devicePublicKey: issuerDevice.publicKey,
    createdAt: NOW - 86_400_000,
    metadata: { name: 'Vector Issuer' },
    signerPrivateKey: master.privateKey,
  });
  const deviceCertificateVector = await deviceCertificate({
    deviceId: device.id,
    devicePublicKey: deviceSign.publicKey,
    createdAt: NOW - 3_600_000,
    metadata: { name: 'Vector Device' },
    signerPrivateKey: master.privateKey,
  });

  const pairController = {
    id: controller.id,
    signPublicKey: controller.signPublicKey,
    encPublicKey: controller.encPublicKey,
    platform: 'ios',
    name: 'Vector Controller',
    appVersion: '0.4.0',
    protocolVersion: 1,
  };
  const pairProof = {
    sessionId: PAIR_SESSION_ID,
    networkId,
    masId: mas.id,
    controller: pairController,
  };
  const pairRequest = {
    ...pairProof,
    secret: 'pairing-secret-vector-1',
    controllerProof: {
      sigAlg: 'P256-SHA256',
      signature: bytesToBase64Url(
        await signP256(controllerSign.privateKey, canonicalBytes(pairProof)),
      ),
    },
  };
  validateEnvelopePayload('pair.request', pairRequest);
  await verifyPairRequestProof(pairRequest);

  const pairEnvelope = await sealEnvelope({
    kind: 'pair.request',
    from: controller,
    to: mas,
    payload: pairRequest,
    networkId,
    signer: p256Signer(controllerSign),
    seq: 1,
    now: NOW,
    id: PAIR_ENVELOPE_ID,
    nonce: hexToBytes('000102030405060708090a0b0c0d0e0f'),
  });

  const accessGranted = {
    requestId: ACCESS_REQUEST_ID,
    network: { id: networkId, name: 'Vector Test Network', masterPublicKey },
    namespace: 'default',
    tier: 'high',
    identity: {
      deviceId: device.id,
      certificate: deviceCertificateVector,
      certificateChain: [deviceCertificateVector],
    },
    inviter: {
      deviceId: issuerDeviceId,
      multiaddrs: ['/ip4/127.0.0.1/tcp/4001'],
    },
    issuedAt: NOW - 60_000,
  };
  validateEnvelopePayload('access.granted', accessGranted);

  const accessEnvelope = await sealEnvelope({
    kind: 'access.granted',
    from: mas,
    to: device,
    payload: accessGranted,
    networkId,
    signer: p256Signer(masSign),
    seq: 7,
    now: NOW,
    id: ACCESS_ENVELOPE_ID,
    nonce: hexToBytes('101112131415161718191a1b1c1d1e1f'),
  });

  const grantBase = {
    v: 1,
    network: { id: networkId, name: 'Vector Test Network', masterPublicKey },
    subject: {
      id: controller.id,
      signPublicKey: controllerSign.publicKey,
      encPublicKey: controllerEnc.publicKey,
      platform: 'ios',
      name: 'Vector Controller',
    },
    issuer: { deviceId: issuerDeviceId, certificateChain: [issuerCertificate] },
    scope: ['access.approve', 'task.submit', 'task.read'],
    maxSecurityTier: 'high',
    issuedAt: NOW - 60_000,
    expiresAt: NOW + 3_600_000,
    nonce: 'grant-vector-nonce-valid',
  };
  const validGrant = await signControllerGrant({
    grant: { ...grantBase, grantId: 'grant-vector-valid' },
    issuerPrivateKey: issuerDevice.privateKey,
  });
  const expiredGrant = await signControllerGrant({
    grant: {
      ...grantBase,
      grantId: 'grant-vector-expired',
      issuedAt: NOW - 7_200_000,
      expiresAt: NOW - 3_600_000,
      nonce: 'grant-vector-nonce-expired',
    },
    issuerPrivateKey: issuerDevice.privateKey,
  });
  const tierLimitedGrant = await signControllerGrant({
    grant: {
      ...grantBase,
      grantId: 'grant-vector-tier-limited',
      maxSecurityTier: 'medium',
      nonce: 'grant-vector-nonce-tier',
    },
    issuerPrivateKey: issuerDevice.privateKey,
  });

  const grantVectors = {
    $comment: 'Fixed grants generated once by scripts/generate-protocol-vectors.mjs; tests only verify.',
    testOnly: true,
    now: NOW,
    masterPublicKey,
    grants: { valid: validGrant, expired: expiredGrant, tierLimited: tierLimitedGrant },
    cases: [
      {
        name: 'valid grant with required scope and tier',
        grant: 'valid',
        requiredScope: 'access.approve',
        requiredTier: 'high',
        expected: { ok: true },
      },
      {
        name: 'expired grant',
        grant: 'expired',
        expected: { ok: false, reason: 'expired' },
      },
      {
        name: 'wrong scope',
        grant: 'valid',
        requiredScope: 'access.invite',
        expected: { ok: false, reason: 'scope' },
      },
      {
        name: 'wrong tier',
        grant: 'tierLimited',
        requiredTier: 'high',
        expected: { ok: false, reason: 'tier' },
      },
      {
        name: 'revoked grant id',
        grant: 'valid',
        revokedGrantIds: [validGrant.grantId],
        expected: { ok: false, reason: 'revoked' },
      },
    ],
  };

  const accessResponseKey = deviceEnc.publicKey;
  const accessRequestUnsigned = {
    v: 1,
    type: 'access',
    requestId: ACCESS_REQUEST_ID,
    device: {
      id: device.id,
      publicKey: deviceSign.publicKey,
      name: 'Vector Device',
      platform: 'macos',
    },
    response: {
      publicKey: accessResponseKey,
      relayUrl: 'https://relay.example',
      topicId: 'device-response-topic',
      topicToken: 'topic-token-0123456789',
    },
    networkHint: { id: networkId, name: 'Vector Test Network' },
    nonce: bytesToBase64Url(hexToBytes('202122232425262728292a2b2c2d2e2f')),
    issuedAt: NOW - 60_000,
    expiresAt: NOW + 300_000,
    sigAlg: 'Ed25519',
  };
  const accessRequest = {
    ...accessRequestUnsigned,
    signature: bytesToBase64Url(
      await signEd25519(deviceSign.privateKey, canonicalBytes(accessRequestUnsigned)),
    ),
  };
  await validateAccessRequestPayload(accessRequest, NOW);

  const approvalUnsigned = {
    grantId: validGrant.grantId,
    requestHash: await accessRequestHash(accessRequest),
    decision: 'approve',
    tier: 'high',
    namespace: 'default',
    nonce: bytesToBase64Url(hexToBytes('303132333435363738393a3b3c3d3e3f')),
    ts: NOW - 30_000,
    sigAlg: 'P256-SHA256',
  };
  const approval = {
    ...approvalUnsigned,
    signature: bytesToBase64Url(
      await signP256(controllerSign.privateKey, accessApprovalSigningBytes(approvalUnsigned)),
    ),
  };
  await verifyAccessApproval(approval, accessRequest, validGrant, {
    now: NOW,
    requiredTier: 'high',
    allowedNamespace: (namespace) => namespace === 'default',
  });

  const accessApprovalVectors = {
    $comment: 'Fixed access request/approval generated once; tests only hash and verify.',
    testOnly: true,
    now: NOW,
    grant: 'valid',
    request: accessRequest,
    approval,
    expected: {
      requestHash: await accessRequestHash(accessRequest),
      requestSignature: await verifyAccessRequestSignature(accessRequest),
      approvalSignature: await verifyAccessApprovalSignature(approval, validGrant),
    },
  };

  // Sanity-check the stored grant cases and the replay guard before writing.
  const validResult = await verifyControllerGrant(validGrant, {
    masterPublicKey,
    now: NOW,
    requiredScope: 'access.approve',
    requiredTier: 'high',
    expectedSubjectSignPublicKey: controllerSign.publicKey,
  });
  if (!validResult.ok) throw new Error(`valid grant did not verify: ${validResult.reason}`);
  const replayGuard = new SequenceReplayGuard({ now: () => NOW });
  await openEnvelope(pairEnvelope, {
    recipientEncPrivateKey: masEnc.privateKey,
    networkId,
    recipientParty: mas,
    replayGuard,
    now: NOW,
  });

  const envelopeVectors = {
    $comment: 'Fixed sealed envelopes generated once; tests only open and tamper-check.',
    testOnly: true,
    vectors: [
      {
        name: 'controller-to-mas-pair-request',
        kind: 'pair.request',
        now: NOW,
        recipientKey: 'masEnc',
        envelope: pairEnvelope,
        payload: pairRequest,
      },
      {
        name: 'mas-to-device-access-granted',
        kind: 'access.granted',
        now: NOW,
        recipientKey: 'deviceEnc',
        envelope: accessEnvelope,
        payload: accessGranted,
      },
    ],
  };

  const replayVectors = {
    $comment: 'Fixed nonce/seq pair for SequenceReplayGuard; tests open it twice.',
    testOnly: true,
    now: NOW,
    envelope: 'controller-to-mas-pair-request',
    recipientKey: 'masEnc',
    nonce: pairEnvelope.nonce,
    seq: pairEnvelope.seq,
  };

  writeJson('test-keys.json', keys);
  writeJson('envelope.json', envelopeVectors);
  writeJson('grant.json', grantVectors);
  writeJson('access-approval.json', accessApprovalVectors);
  writeJson('replay.json', replayVectors);

  console.log(`Wrote fixed protocol vectors to ${VECTOR_DIR}`);
  console.log(`  envelope: ${pairEnvelope.id}, ${accessEnvelope.id}`);
  console.log(`  grant: ${validGrant.grantId}`);
  console.log(`  access request: ${accessRequest.requestId}`);
  console.log(`  replay nonce: ${pairEnvelope.nonce} seq ${pairEnvelope.seq}`);
}

await main();
