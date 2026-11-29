import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  canonicalDeviceCertificateData,
  generateEd25519KeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  sha256Hex,
  signControllerGrant,
  signEd25519,
  verifyControllerGrant,
  type ControllerGrant,
  type DeviceCertificate,
} from '../src/index.js';

async function fixture(options: { expiresAt?: number; scope?: ControllerGrant['scope']; tier?: ControllerGrant['maxSecurityTier'] } = {}) {
  const master = await generateEd25519KeyPair();
  const issuer = await generateEd25519KeyPair();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256SignKeyPair();
  const masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
  const networkId = await sha256Hex(hexToBytes(master.publicKey));

  const unsignedCert: DeviceCertificate = {
    deviceId: 'issuer-device',
    devicePublicKey: issuer.publicKey,
    createdAt: 1,
    metadata: { name: 'issuer' },
    signature: '',
  };
  const cert: DeviceCertificate = {
    ...unsignedCert,
    signature: bytesToBase64(
      await signEd25519(master.privateKey, new TextEncoder().encode(canonicalDeviceCertificateData(unsignedCert))),
    ),
  };

  const now = Date.now();
  const grant = await signControllerGrant({
    grant: {
      v: 1,
      grantId: '00000000-0000-4000-8000-000000000001',
      network: { id: networkId, name: 'Test Network', masterPublicKey },
      subject: {
        id: await sha256Hex(base64UrlToBytes(controllerSign.publicKey)),
        signPublicKey: controllerSign.publicKey,
        encPublicKey: controllerEnc.publicKey,
        platform: 'ios',
        name: 'Test Phone',
      },
      issuer: { deviceId: 'issuer-device', certificateChain: [cert] },
      scope: options.scope ?? ['access.approve', 'task.submit', 'task.read'],
      maxSecurityTier: options.tier ?? 'high',
      issuedAt: now - 1000,
      expiresAt: options.expiresAt ?? now + 60_000,
      nonce: 'nonce',
    },
    issuerPrivateKey: issuer.privateKey,
  });
  return { grant, masterPublicKey, controllerSign, controllerEnc, issuer, now };
}

test('controller grant verifies and enforces scope/tier', async () => {
  const { grant, masterPublicKey, now } = await fixture();
  const ok = await verifyControllerGrant(grant, {
    masterPublicKey,
    requiredScope: 'task.submit',
    requiredTier: 'high',
    now,
  });
  assert.equal(ok.ok, true);

  const scopeDenied = await verifyControllerGrant(grant, { masterPublicKey, requiredScope: 'access.invite', now });
  assert.equal(scopeDenied.ok, false);
  if (!scopeDenied.ok) assert.equal(scopeDenied.reason, 'scope');

  const expired = await verifyControllerGrant(grant, { masterPublicKey, now: now + 120_000 });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.reason, 'expired');
});

test('tampered grant is rejected', async () => {
  const { grant, masterPublicKey, now } = await fixture({ scope: ['task.submit'], tier: 'low' });
  const tampered = { ...grant, scope: ['task.submit', 'access.approve'] as ControllerGrant['scope'] };
  const result = await verifyControllerGrant(tampered, { masterPublicKey, now });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'signature');
});

test('revoked grant is rejected', async () => {
  const { grant, masterPublicKey, now } = await fixture();
  const result = await verifyControllerGrant(grant, {
    masterPublicKey,
    now,
    revokedGrantIds: new Set([grant.grantId]),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'revoked');
});

test('revoked issuer device is rejected', async () => {
  const { grant, masterPublicKey, now } = await fixture();
  const result = await verifyControllerGrant(grant, {
    masterPublicKey,
    now,
    revokedIssuerDeviceIds: new Set(['issuer-device']),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'revoked');
});

test('malformed grants return a failure instead of throwing', async () => {
  const { grant, masterPublicKey, now } = await fixture();
  const { network: _network, ...withoutNetwork } = grant;
  const { subject: _subject, ...withoutSubject } = grant;
  const { issuer: _issuer, ...withoutIssuer } = grant;
  const malformed: unknown[] = [
    null,
    undefined,
    {},
    { v: 1 },
    withoutNetwork,
    withoutSubject,
    withoutIssuer,
    { ...grant, network: null },
    { ...grant, subject: 'phone' },
    { ...grant, issuer: { deviceId: 'issuer-device', certificateChain: [null] } },
    { ...grant, scope: 'access.approve' },
    { ...grant, maxSecurityTier: 'extreme' },
    { ...grant, issuedAt: 'yesterday' },
    { ...grant, signature: 42 },
    { ...grant, extra: true },
  ];
  for (const value of malformed) {
    const result = await verifyControllerGrant(value, { masterPublicKey, now });
    assert.equal(result.ok, false);
  }
});

test('grant network and subject names must already be NFC', async () => {
  const { grant, masterPublicKey, now } = await fixture();
  const nfd = 'e\u0301';
  const badNetwork = await verifyControllerGrant(
    { ...grant, network: { ...grant.network, name: nfd } },
    { masterPublicKey, now },
  );
  assert.deepEqual(badNetwork, { ok: false, reason: 'shape' });
  const badSubject = await verifyControllerGrant(
    { ...grant, subject: { ...grant.subject, name: nfd } },
    { masterPublicKey, now },
  );
  assert.deepEqual(badSubject, { ok: false, reason: 'shape' });
});
