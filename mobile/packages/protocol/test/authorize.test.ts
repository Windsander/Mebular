import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  accessRequestHash,
  authorizeAccessApproval,
  authorizeControllerRequest,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  canonicalDeviceCertificateData,
  canonicalJson,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  randomBytes,
  sealEnvelope,
  sha256Hex,
  signAccessApproval,
  signControllerGrant,
  signEd25519,
  signP256,
  uuidv4,
  type AccessApproval,
  type AccessRequestPayload,
  type ControllerGrant,
  type ControllerPolicy,
  type DeviceCertificate,
  type OpenedEnvelope,
  type PartyRef,
  type SecurityTier,
} from '../src/index.js';
import { validPayloads } from './fixtures.js';

const NOW = Date.now();

async function grantFixture(options: {
  scope?: ControllerGrant['scope'];
  tier?: SecurityTier;
  expiresAt?: number;
  grantId?: string;
} = {}) {
  const master = await generateEd25519KeyPair();
  const issuer = await generateEd25519KeyPair();
  const controllerSign = await generateP256SignKeyPair();
  const controllerEnc = await generateP256EcdhKeyPair();
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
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

  const grant = await signControllerGrant({
    grant: {
      v: 1,
      grantId: options.grantId ?? uuidv4(),
      network: { id: networkId, name: 'Home', masterPublicKey },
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
      issuedAt: NOW - 1_000,
      expiresAt: options.expiresAt ?? NOW + 60_000,
      nonce: 'grant-nonce',
    },
    issuerPrivateKey: issuer.privateKey,
  });

  const controllerParty: PartyRef = {
    role: 'controller',
    id: grant.subject.id,
    signPublicKey: controllerSign.publicKey,
    encPublicKey: controllerEnc.publicKey,
  };
  const masParty: PartyRef = {
    role: 'mas',
    id: await sha256Hex(base64UrlToBytes(masSign.publicKey)),
    signPublicKey: masSign.publicKey,
    encPublicKey: masEnc.publicKey,
  };
  return {
    masterPublicKey,
    networkId,
    controllerSign,
    controllerParty,
    masParty,
    grant,
  };
}

function policy(overrides: Partial<ControllerPolicy> = {}): ControllerPolicy {
  return {
    revokedGrantIds: new Set(),
    revokedSubjects: new Set(),
    isIssuerAdmitted: () => true,
    ...overrides,
  };
}

async function controllerOpened(
  fixture: Awaited<ReturnType<typeof grantFixture>>,
  kind: 'task.submit' | 'access.request' = 'task.submit',
  payload: unknown = validPayloads()['task.submit'],
): Promise<OpenedEnvelope> {
  const envelope = await sealEnvelope({
    kind,
    from: fixture.controllerParty,
    to: fixture.masParty,
    networkId: fixture.networkId,
    payload,
    signer: {
      alg: 'P256-SHA256',
      publicKey: fixture.controllerSign.publicKey,
      sign: (data) => signP256(fixture.controllerSign.privateKey, data),
    },
    seq: 1,
    now: NOW,
    auth: { grant: fixture.grant },
  });
  return { envelope, payload };
}

async function accessFixture(options: {
  scope?: ControllerGrant['scope'];
  tier?: SecurityTier;
  expiresAt?: number;
} = {}) {
  const fixture = await grantFixture(options);
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    requestId: uuidv4(),
    device: {
      id: await sha256Hex(hexToBytes(device.publicKey)),
      publicKey: device.publicKey,
      name: 'Device',
    },
    response: {
      publicKey: response.publicKey,
      relayUrl: 'https://relay.example',
      topicId: 'device-response-topic',
    },
    nonce: bytesToBase64Url(randomBytes(16)),
    issuedAt: NOW,
    expiresAt: NOW + 60_000,
    sigAlg: 'Ed25519',
  };
  const request: AccessRequestPayload = {
    ...unsigned,
    signature: bytesToBase64Url(
      await signEd25519(device.privateKey, new TextEncoder().encode(canonicalJson(unsigned))),
    ),
  };
  const approval = await signAccessApproval(
    {
      grantId: fixture.grant.grantId,
      requestHash: await accessRequestHash(request),
      decision: 'approve',
      tier: 'high',
      namespace: 'default',
      nonce: bytesToBase64Url(randomBytes(16)),
      ts: NOW,
    },
    fixture.controllerSign.privateKey,
  );
  const opened = await controllerOpened(fixture, 'access.request', { request, approval });
  return { ...fixture, request, approval, opened };
}

test('authorizeControllerRequest accepts a valid opened controller envelope', async () => {
  const fixture = await grantFixture();
  const opened = await controllerOpened(fixture);
  const grant = await authorizeControllerRequest(opened, fixture.masterPublicKey, policy(), 'task.submit', 'high', NOW);
  assert.equal(grant.grantId, fixture.grant.grantId);
});

test('authorizeControllerRequest fails closed for missing/malformed grants and wrong sender', async () => {
  const fixture = await grantFixture();
  const opened = await controllerOpened(fixture);

  await assert.rejects(
    () => authorizeControllerRequest({ ...opened, envelope: { ...opened.envelope, auth: undefined } }, fixture.masterPublicKey, policy(), 'task.submit', 'high', NOW),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );

  for (const grant of [null, {}, { subject: null }]) {
    await assert.rejects(
      () => authorizeControllerRequest(
        { ...opened, envelope: { ...opened.envelope, auth: { grant: grant as never } } },
        fixture.masterPublicKey,
        policy(),
        'task.submit',
        'high',
        NOW,
      ),
      (error: unknown) => error instanceof MobileError && error.code === 'GRANT_INVALID' && !(error instanceof TypeError),
    );
  }

  const otherSign = await generateP256SignKeyPair();
  const otherEnc = await generateP256EcdhKeyPair();
  const wrongSender: PartyRef = {
    role: 'controller',
    id: await sha256Hex(base64UrlToBytes(otherSign.publicKey)),
    signPublicKey: otherSign.publicKey,
    encPublicKey: otherEnc.publicKey,
  };
  await assert.rejects(
    () => authorizeControllerRequest(
      { ...opened, envelope: { ...opened.envelope, from: wrongSender } },
      fixture.masterPublicKey,
      policy(),
      'task.submit',
      'high',
      NOW,
    ),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );
});

test('authorizeControllerRequest enforces revocation, expiry, scope and tier', async () => {
  const fixture = await grantFixture();
  const opened = await controllerOpened(fixture);

  await assert.rejects(
    () => authorizeControllerRequest(opened, fixture.masterPublicKey, policy({ revokedGrantIds: new Set([fixture.grant.grantId]) }), 'task.submit', 'high', NOW),
    (error: unknown) => error instanceof MobileError && error.code === 'GRANT_REVOKED',
  );
  await assert.rejects(
    () => authorizeControllerRequest(opened, fixture.masterPublicKey, policy({ revokedSubjects: new Set([fixture.grant.subject.id]) }), 'task.submit', 'high', NOW),
    (error: unknown) => error instanceof MobileError && error.code === 'GRANT_REVOKED',
  );
  await assert.rejects(
    () => authorizeControllerRequest(opened, fixture.masterPublicKey, policy({ revokedIssuerDeviceIds: new Set(['issuer-device']) }), 'task.submit', 'high', NOW),
    (error: unknown) => error instanceof MobileError && error.code === 'GRANT_REVOKED',
  );
  await assert.rejects(
    () => authorizeControllerRequest(opened, fixture.masterPublicKey, policy(), 'task.submit', 'high', NOW + 120_000),
    (error: unknown) => error instanceof MobileError && error.code === 'GRANT_EXPIRED',
  );
  await assert.rejects(
    () => authorizeControllerRequest(opened, fixture.masterPublicKey, policy(), 'access.invite', 'high', NOW),
    (error: unknown) => error instanceof MobileError && error.code === 'SCOPE_DENIED',
  );
  const low = await grantFixture({ tier: 'low' });
  const lowOpened = await controllerOpened(low);
  await assert.rejects(
    () => authorizeControllerRequest(lowOpened, low.masterPublicKey, policy(), 'task.submit', 'high', NOW),
    (error: unknown) => error instanceof MobileError && error.code === 'TIER_DENIED',
  );
});

test('authorizeAccessApproval accepts a valid request/approval and fails closed otherwise', async () => {
  const fixture = await accessFixture();
  const grant = await authorizeAccessApproval(
    fixture.opened,
    fixture.request,
    fixture.approval,
    fixture.masterPublicKey,
    policy(),
    { now: NOW, requiredTier: 'medium' },
  );
  assert.equal(grant.grantId, fixture.grant.grantId);

  await assert.rejects(
    () => authorizeAccessApproval(
      { ...fixture.opened, envelope: { ...fixture.opened.envelope, auth: undefined } },
      fixture.request,
      fixture.approval,
      fixture.masterPublicKey,
      policy(),
      { now: NOW },
    ),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );

  const otherSign = await generateP256SignKeyPair();
  const otherEnc = await generateP256EcdhKeyPair();
  const wrongSender: PartyRef = {
    role: 'controller',
    id: await sha256Hex(base64UrlToBytes(otherSign.publicKey)),
    signPublicKey: otherSign.publicKey,
    encPublicKey: otherEnc.publicKey,
  };
  await assert.rejects(
    () => authorizeAccessApproval(
      {
        ...fixture.opened,
        envelope: {
          ...fixture.opened.envelope,
          from: wrongSender,
        },
      },
      fixture.request,
      fixture.approval,
      fixture.masterPublicKey,
      policy(),
      { now: NOW },
    ),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );

  await assert.rejects(
    () => authorizeAccessApproval(
      fixture.opened,
      fixture.request,
      { ...fixture.approval, requestHash: '0'.repeat(64) } as AccessApproval,
      fixture.masterPublicKey,
      policy(),
      { now: NOW },
    ),
    (error: unknown) => error instanceof MobileError && error.code === 'AUTH_INVALID',
  );

  for (const [overrides, expected] of [
    [{ revokedGrantIds: new Set([fixture.grant.grantId]) }, 'GRANT_REVOKED'],
    [{ revokedSubjects: new Set([fixture.grant.subject.id]) }, 'GRANT_REVOKED'],
    [{ revokedIssuerDeviceIds: new Set(['issuer-device']) }, 'GRANT_REVOKED'],
  ] as Array<[Partial<ControllerPolicy>, string]>) {
    await assert.rejects(
      () => authorizeAccessApproval(fixture.opened, fixture.request, fixture.approval, fixture.masterPublicKey, policy(overrides), { now: NOW }),
      (error: unknown) => error instanceof MobileError && error.code === expected,
    );
  }
});

test('authorizeAccessApproval enforces expiry, scope and tier', async () => {
  const expired = await accessFixture({ expiresAt: NOW + 1_000 });
  await assert.rejects(
    () => authorizeAccessApproval(expired.opened, expired.request, expired.approval, expired.masterPublicKey, policy(), { now: NOW + 5_000 }),
    (error: unknown) => error instanceof MobileError && error.code === 'GRANT_EXPIRED',
  );

  const noScope = await accessFixture({ scope: ['task.submit'] });
  await assert.rejects(
    () => authorizeAccessApproval(noScope.opened, noScope.request, noScope.approval, noScope.masterPublicKey, policy(), { now: NOW }),
    (error: unknown) => error instanceof MobileError && error.code === 'SCOPE_DENIED',
  );

  const lowTier = await accessFixture({ tier: 'medium' });
  await assert.rejects(
    () => authorizeAccessApproval(lowTier.opened, lowTier.request, lowTier.approval, lowTier.masterPublicKey, policy(), { now: NOW }),
    (error: unknown) => error instanceof MobileError && error.code === 'TIER_DENIED',
  );
});
