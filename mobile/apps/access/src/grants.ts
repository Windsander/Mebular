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
    if (grant === undefined) {
      throw grantFailureToError('subject');
    }
    if (from.role !== 'controller') throw grantFailureToError('subject');
    if (grant.subject.signPublicKey !== from.signPublicKey) throw grantFailureToError('subject');
    if (grant.subject.encPublicKey !== from.encPublicKey) throw grantFailureToError('subject');
    if (requirements.tier !== undefined && !tierAtMost(requirements.tier, grant.maxSecurityTier)) {
      throw grantFailureToError('tier');
    }
    const now = requirements.now ?? Date.now();
    const result = await verifyControllerGrant(grant, {
      masterPublicKey: this.network.masterPublicKey,
      now,
      ...(requirements.scope !== undefined ? { requiredScope: requirements.scope } : {}),
      ...(requirements.tier !== undefined ? { requiredTier: requirements.tier } : {}),
      revokedGrantIds: policy.revokedGrantIds,
      revokedSubjects: policy.revokedSubjects,
      // An empty admitted list means the local policy layer has no deny-list
      // beyond certificate chains + explicit revocations (legacy low-tier daemon).
      isIssuerAdmitted: (deviceId) => policy.admitted.size === 0 || policy.admitted.has(deviceId),
    });
    if (!result.ok) throw grantFailureToError(result.reason);
    return result.grant;
  }
}
