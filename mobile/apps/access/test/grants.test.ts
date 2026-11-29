import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const app = await import('../src/index.js');
const { createContext } = await import('./fixtures/context.js');

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

test('policy snapshot uses /admin/api/security only and parses controller fields', async () => {
  const ctx = await createContext();
  try {
    ctx.fixture.admitted = [ctx.fixture.issuerDeviceId, 'another-device'];
    ctx.fixture.controllerGrants = ['grant-current'];
    ctx.fixture.controllerRevokes = [{ grantId: 'grant-revoked', subject: ctx.controller.id, issuedAt: Date.now() }];
    ctx.fixture.deviceRevokes = ['device-revoked'];
    const snapshot = await ctx.policy.read();
    assert.equal(snapshot.level, 'low');
    assert.equal(snapshot.admitted.has('another-device'), true);
    assert.equal(snapshot.controllerGrantIds.has('grant-current'), true);
    assert.equal(snapshot.revokedGrantIds.has('grant-revoked'), true);
    assert.equal(snapshot.revokedSubjects.has(ctx.controller.id), true);
    assert.equal(snapshot.revokedSubjects.has('device-revoked'), true);
    assert.equal(ctx.fixture.requests.some((request) => request.path === '/admin/api/policy'), false);
    assert.equal(ctx.fixture.requests.some((request) => request.path === '/admin/api/security'), true);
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
      (error: unknown) => errorCode(error) === 'AUTH_INVALID',
    );

    ctx.fixture.controllerRevokes = [{ grantId: grant.grantId, subject: ctx.controller.id, issuedAt: Date.now() }];
    const revokedSnapshot = await ctx.policy.read();
    await assert.rejects(
      () => verifier.verify(grant, ctx.controller.party, revokedSnapshot),
      (error: unknown) => errorCode(error) === 'GRANT_REVOKED',
    );

    ctx.fixture.controllerRevokes = [];
    ctx.fixture.deviceRevokes = [ctx.controller.id];
    const subjectRevoked = await ctx.policy.read();
    await assert.rejects(
      () => verifier.verify(grant, ctx.controller.party, subjectRevoked),
      (error: unknown) => errorCode(error) === 'GRANT_REVOKED',
    );
  } finally {
    await ctx.close();
  }
});

test('file policy reader is a real read path and parses revoked subjects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mebular-mas-policy-'));
  try {
    const path = join(root, 'policy.json');
    await writeFile(path, JSON.stringify({
      level: 'high',
      admitted: ['device-a'],
      controllerRevokes: [{ grantId: 'grant-a', subject: 'controller-a', issuedAt: 1 }],
      controllerGrants: ['grant-current'],
      deviceRevokes: [{ subject: 'device-b' }],
    }));
    const reader = new app.FilePolicyReader(path);
    const snapshot = await reader.read();
    assert.equal(snapshot.level, 'high');
    assert.equal(snapshot.admitted.has('device-a'), true);
    assert.equal(snapshot.controllerGrantIds.has('grant-current'), true);
    assert.equal(snapshot.revokedGrantIds.has('grant-a'), true);
    assert.equal(snapshot.revokedSubjects.has('controller-a'), true);
    assert.equal(snapshot.revokedSubjects.has('device-b'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
