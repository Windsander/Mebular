import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyControllerGrant, type ControllerGrant } from '@mebular/mobile-protocol';

import { verifyGrant } from '../src/protocol/grant';
import { createGrant, createMas, softwareController } from './helpers';

test('app grant verifier matches protocol vectors and enforces scope/tier/expiry', async () => {
  const controller = await softwareController();
  const masFixture = await createMas();
  const now = 1_700_000_000_000;
  const fixture = await createGrant({ controller, mas: masFixture, now });

  const valid = await verifyGrant(fixture.grant, {
    masterPublicKey: fixture.masterPublicKey,
    now,
    requiredScope: 'task.submit',
    requiredTier: 'high',
  });
  assert.equal(valid.ok, true);
  const protocolValid = await verifyControllerGrant(fixture.grant, {
    masterPublicKey: fixture.masterPublicKey,
    now,
    requiredScope: 'task.submit',
    requiredTier: 'high',
  });
  assert.equal(protocolValid.ok, true);

  const missingScope = await verifyGrant(fixture.grant, {
    masterPublicKey: fixture.masterPublicKey,
    now,
    requiredScope: 'controller.self.revoke',
  });
  assert.deepEqual(missingScope, { ok: false, reason: 'scope' });

  const tooHigh = await verifyGrant(fixture.grant, {
    masterPublicKey: fixture.masterPublicKey,
    now,
    requiredTier: 'high',
  });
  assert.equal(tooHigh.ok, true);

  const expired = await verifyGrant(fixture.grant, {
    masterPublicKey: fixture.masterPublicKey,
    now: fixture.grant.expiresAt,
  });
  assert.deepEqual(expired, { ok: false, reason: 'expired' });

  const tampered: ControllerGrant = {
    ...fixture.grant,
    scope: [...fixture.grant.scope, 'access.invite'],
  };
  const tamperedResult = await verifyGrant(tampered, {
    masterPublicKey: fixture.masterPublicKey,
    now,
  });
  assert.deepEqual(tamperedResult, { ok: false, reason: 'signature' });

  const wrongNetwork = await verifyGrant(fixture.grant, {
    masterPublicKey: 'A'.repeat(43),
    now,
  });
  assert.equal(wrongNetwork.ok, false);
});

test('app grant verifier rejects tier above grant and revoked grants', async () => {
  const controller = await softwareController();
  const masFixture = await createMas();
  const now = 1_700_000_000_000;
  const fixture = await createGrant({ controller, mas: masFixture, now, tier: 'low' });

  const tooHigh = await verifyGrant(fixture.grant, {
    masterPublicKey: fixture.masterPublicKey,
    now,
    requiredTier: 'medium',
  });
  assert.deepEqual(tooHigh, { ok: false, reason: 'tier' });

  const revoked = await verifyGrant(fixture.grant, {
    masterPublicKey: fixture.masterPublicKey,
    now,
    revokedGrantIds: new Set([fixture.grant.grantId]),
  });
  assert.deepEqual(revoked, { ok: false, reason: 'revoked' });
});
