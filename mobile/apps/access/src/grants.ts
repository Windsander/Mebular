import {
  grantFailureToError,
  tierAtMost,
  verifyControllerGrant,
  type ControllerGrant,
  type ControllerScope,
  type PartyRef,
  type SecurityTier,
} from '@mebular/mobile-protocol';
import type { PolicySnapshot } from './daemon/policy.js';
import type { NetworkIdentity } from './identity.js';

export interface GrantRequirements {
  scope?: ControllerScope;
  tier?: SecurityTier;
  now?: number;
}

export class GrantVerifier {
  constructor(private readonly network: NetworkIdentity) {}

  async verify(
    grant: ControllerGrant | undefined,
    from: PartyRef,
    policy: PolicySnapshot,
    requirements: GrantRequirements = {},
  ): Promise<ControllerGrant> {
    if (grant === undefined || grant === null || typeof grant !== 'object') {
      throw grantFailureToError('subject');
    }
    if (from === undefined || from === null || typeof from !== 'object' || from.role !== 'controller') {
      throw grantFailureToError('subject');
    }
    const subject = grant.subject;
    if (subject === null || typeof subject !== 'object') throw grantFailureToError('subject');
    if (subject.signPublicKey !== from.signPublicKey) throw grantFailureToError('subject');
    if (subject.encPublicKey !== from.encPublicKey) throw grantFailureToError('subject');
    if (requirements.tier !== undefined && !tierAtMost(requirements.tier, grant.maxSecurityTier)) {
      throw grantFailureToError('tier');
    }
    const chain = Array.isArray(grant.issuer?.certificateChain) ? grant.issuer.certificateChain : [];
    const root = chain.length > 0 ? chain[chain.length - 1] : undefined;
    const rootDeviceId = root !== null && typeof root === 'object' && typeof root.deviceId === 'string'
      ? root.deviceId
      : undefined;
    const now = requirements.now ?? Date.now();
    const result = await verifyControllerGrant(grant, {
      masterPublicKey: this.network.masterPublicKey,
      now,
      ...(requirements.scope !== undefined ? { requiredScope: requirements.scope } : {}),
      ...(requirements.tier !== undefined ? { requiredTier: requirements.tier } : {}),
      revokedGrantIds: policy.revokedGrantIds,
      revokedSubjects: policy.revokedSubjects,
      revokedIssuerDeviceIds: policy.revokedIssuerDeviceIds,
      // Fail closed: an empty admitted list only trusts the network root issuer
      // (the last certificate in the grant chain). A non-empty list must admit
      // the signing leaf explicitly.
      isIssuerAdmitted: (deviceId) => policy.admitted.size === 0
        ? rootDeviceId !== undefined && deviceId === rootDeviceId
        : policy.admitted.has(deviceId),
    });
    if (!result.ok) throw grantFailureToError(result.reason);
    return result.grant;
  }
}
