import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const app = await import('../src/index.js');
const protocol = await import('@mebular/mobile-protocol');
const { createContext } = await import('./fixtures/context.js');

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

test('policy snapshot uses the controller policy endpoint and parses grant fields', async () => {
  const ctx = await createContext();
  try {
    ctx.fixture.admitted = [ctx.fixture.issuerDeviceId, 'another-device'];
    ctx.fixture.controllerGrants = ['grant-current'];
    ctx.fixture.controllerRevokes = [{ grantId: 'grant-revoked', subject: ctx.controller.id, issuedAt: Date.now() }];
    ctx.fixture.deviceRevokes = [{ subject: 'root-device' }, 'leaf-device'];
    const snapshot = await ctx.policy.read();
    assert.equal(snapshot.level, 'low');
    assert.equal(snapshot.admitted.has('another-device'), true);
    assert.equal(snapshot.controllerGrantIds.has('grant-current'), true);
    assert.equal(snapshot.revokedGrantIds.has('grant-revoked'), true);
    assert.equal(snapshot.revokedSubjects.has(ctx.controller.id), true);
    assert.equal(snapshot.revokedIssuerDeviceIds.has('root-device'), true);
    assert.equal(snapshot.revokedIssuerDeviceIds.has('leaf-device'), true);
    assert.equal(snapshot.revokedSubjects.has('root-device'), false);
    assert.equal(snapshot.revokedSubjects.has('leaf-device'), false);
    assert.equal(ctx.fixture.requests.some((request) => request.path === '/admin/api/policy'), false);
    assert.equal(ctx.fixture.requests.some((request) => request.path === '/admin/api/controllers/policy'), true);
  } finally {
    await ctx.close();
  }
});

test('grant verification enforces signature, subject, scope, tier, expiry and revocation', async () => {
  const ctx = await createContext();
  try {
    const verifier = new app.GrantVerifier(ctx.network);
    const snapshot = await ctx.policy.read();
    const grant = await ctx.grant();
    const valid = await verifier.verify(grant, ctx.controller.party, snapshot, { scope: 'task.submit', tier: 'high' });
    assert.equal(valid.grantId, grant.grantId);

    const limited = await ctx.fixture.issueGrant(ctx.controller, { scope: ['task.submit'] });
    await assert.rejects(
      () => verifier.verify(limited, ctx.controller.party, snapshot, { scope: 'access.invite' }),
      (error: unknown) => errorCode(error) === 'SCOPE_DENIED',
    );
    await assert.rejects(
      () => verifier.verify(grant, ctx.controller.party, { ...snapshot, admitted: new Set(['other-device']) }, { scope: 'task.submit', tier: 'high' }),
      (error: unknown) => errorCode(error) === 'AUTH_INVALID',
    );

    const expired = await ctx.fixture.issueGrant(ctx.controller, { expiresAt: Date.now() - 1_000 });
    await assert.rejects(
      () => verifier.verify(expired, ctx.controller.party, snapshot),
      (error: unknown) => errorCode(error) === 'GRANT_EXPIRED',
    );

    const lowTier = await ctx.fixture.issueGrant(ctx.controller, { maxSecurityTier: 'low' });
    await assert.rejects(
      () => verifier.verify(lowTier, ctx.controller.party, snapshot, { tier: 'high' }),
      (error: unknown) => errorCode(error) === 'TIER_DENIED',
    );

    await assert.rejects(
      () => verifier.verify(grant, { ...ctx.controller.party, signPublicKey: 'wrong' }, snapshot),
      (error: unknown) => errorCode(error) === 'GRANT_INVALID',
    );

    ctx.fixture.controllerRevokes = [{ grantId: grant.grantId, subject: ctx.controller.id, issuedAt: Date.now() }];
    const revokedSnapshot = await ctx.policy.read();
    await assert.rejects(
      () => verifier.verify(grant, ctx.controller.party, revokedSnapshot),
      (error: unknown) => errorCode(error) === 'GRANT_REVOKED',
    );
  } finally {
    await ctx.close();
  }
});

test('file policy reader is a real read path and parses revoked subjects vs issuer devices', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mebular-mas-policy-'));
  try {
    const path = join(root, 'policy.json');
    await writeFile(path, JSON.stringify({
      level: 'high',
      admitted: ['device-a'],
      controllerRevokes: [{ grantId: 'grant-a', subject: 'controller-a', issuedAt: 1 }],
      controllerGrants: ['grant-current'],
      revokedSubjects: [{ subject: 'controller-subject-b' }],
      deviceRevokes: [{ subject: 'device-b' }, 'device-c', { deviceRevoke: { subject: 'device-d' } }],
    }));
    const reader = new app.FilePolicyReader(path);
    const snapshot = await reader.read();
    assert.equal(snapshot.level, 'high');
    assert.equal(snapshot.admitted.has('device-a'), true);
    assert.equal(snapshot.controllerGrantIds.has('grant-current'), true);
    assert.equal(snapshot.revokedGrantIds.has('grant-a'), true);
    assert.equal(snapshot.revokedSubjects.has('controller-a'), true);
    assert.equal(snapshot.revokedSubjects.has('controller-subject-b'), true);
    assert.equal(snapshot.revokedIssuerDeviceIds.has('device-b'), true);
    assert.equal(snapshot.revokedIssuerDeviceIds.has('device-c'), true);
    assert.equal(snapshot.revokedIssuerDeviceIds.has('device-d'), true);
    for (const deviceId of ['device-b', 'device-c', 'device-d']) {
      assert.equal(snapshot.revokedSubjects.has(deviceId), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('grant verifier fails closed for empty admitted policy and enforces issuer device revocation', async () => {
  const master = await protocol.generateEd25519KeyPair();
  const rootKey = await protocol.generateEd25519KeyPair();
  const leafKey = await protocol.generateEd25519KeyPair();
  const controllerSign = await protocol.generateP256SignKeyPair();
  const controllerEnc = await protocol.generateP256EcdhKeyPair();
  const masterPublicKey = protocol.bytesToBase64Url(protocol.hexToBytes(master.publicKey));
  const networkId = await protocol.sha256Hex(protocol.hexToBytes(master.publicKey));
  const network = {
    id: networkId,
    name: 'Policy Network',
    masterPublicKey,
    fingerprint: networkId.slice(0, 32).match(/.{4}/g)!.join('-'),
  };
  const rootUnsigned: protocol.DeviceCertificate = {
    deviceId: 'root-device',
    devicePublicKey: rootKey.publicKey,
    createdAt: 1,
    metadata: { name: 'root' },
    signature: '',
  };
  const rootCertificate: protocol.DeviceCertificate = {
    ...rootUnsigned,
    signature: protocol.bytesToBase64(
      await protocol.signEd25519(master.privateKey, protocol.utf8(protocol.canonicalDeviceCertificateData(rootUnsigned))),
    ),
  };
  const leafUnsigned: protocol.DeviceCertificate = {
    deviceId: 'leaf-device',
    devicePublicKey: leafKey.publicKey,
    createdAt: 1,
    metadata: { name: 'leaf' },
    issuer: { deviceId: rootCertificate.deviceId, publicKey: rootCertificate.devicePublicKey },
    signature: '',
  };
  const leafCertificate: protocol.DeviceCertificate = {
    ...leafUnsigned,
    signature: protocol.bytesToBase64(
      await protocol.signEd25519(rootKey.privateKey, protocol.utf8(protocol.canonicalDeviceCertificateData(leafUnsigned))),
    ),
  };
  const controllerId = await protocol.sha256Hex(protocol.base64UrlToBytes(controllerSign.publicKey));
  const party: protocol.PartyRef = {
    role: 'controller',
    id: controllerId,
    signPublicKey: controllerSign.publicKey,
    encPublicKey: controllerEnc.publicKey,
  };
  const snapshot = (
    admitted: string[],
    revokedIssuerDeviceIds: string[] = [],
  ): import('../src/daemon/policy.js').PolicySnapshot => ({
    level: 'low',
    admitted: new Set(admitted),
    revokedGrantIds: new Set(),
    revokedSubjects: new Set(),
    revokedIssuerDeviceIds: new Set(revokedIssuerDeviceIds),
    controllerGrantIds: new Set(),
    fetchedAt: 1,
    source: 'file',
  });
  const issue = async (
    chain: protocol.DeviceCertificate[],
    issuerPrivateKey: CryptoKey,
  ): Promise<protocol.ControllerGrant> => {
    const now = Date.now();
    return protocol.signControllerGrant({
      grant: {
        v: 1,
        grantId: crypto.randomUUID(),
        network: { id: networkId, name: 'Policy Network', masterPublicKey },
        subject: {
          id: controllerId,
          signPublicKey: controllerSign.publicKey,
          encPublicKey: controllerEnc.publicKey,
          platform: 'ios',
          name: 'Policy Phone',
        },
        issuer: { deviceId: chain[0]!.deviceId, certificateChain: chain },
        scope: ['access.approve', 'task.submit'],
        maxSecurityTier: 'high',
        issuedAt: now - 1_000,
        expiresAt: now + 60_000,
        nonce: crypto.randomUUID(),
      },
      issuerPrivateKey,
    });
  };
  const verifier = new app.GrantVerifier(network);
  const rootGrant = await issue([rootCertificate], rootKey.privateKey);
  const delegatedGrant = await issue([leafCertificate, rootCertificate], leafKey.privateKey);

  assert.equal((await verifier.verify(rootGrant, party, snapshot([]))).grantId, rootGrant.grantId);
  await assert.rejects(
    () => verifier.verify(delegatedGrant, party, snapshot([])),
    (error: unknown) => errorCode(error) === 'AUTH_INVALID',
  );
  assert.equal(
    (await verifier.verify(delegatedGrant, party, snapshot(['leaf-device']))).grantId,
    delegatedGrant.grantId,
  );
  await assert.rejects(
    () => verifier.verify(delegatedGrant, party, snapshot(['other-device'])),
    (error: unknown) => errorCode(error) === 'AUTH_INVALID',
  );
  await assert.rejects(
    () => verifier.verify(delegatedGrant, party, snapshot(['leaf-device'], ['leaf-device'])),
    (error: unknown) => errorCode(error) === 'GRANT_REVOKED',
  );
  await assert.rejects(
    () => verifier.verify(delegatedGrant, party, snapshot(['leaf-device'], ['root-device'])),
    (error: unknown) => errorCode(error) === 'GRANT_REVOKED',
  );
  const malformed = { ...delegatedGrant, issuer: undefined } as unknown as protocol.ControllerGrant;
  await assert.rejects(
    () => verifier.verify(malformed, party, snapshot([])),
    (error: unknown) => errorCode(error) === 'GRANT_INVALID',
  );
  const missingNetwork = { ...delegatedGrant, network: undefined } as unknown as protocol.ControllerGrant;
  await assert.rejects(
    () => verifier.verify(missingNetwork, party, snapshot([])),
    (error: unknown) => errorCode(error) === 'GRANT_INVALID',
  );
});
