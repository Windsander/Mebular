// Fail-closed authorization composition. Low-level verify helpers are crypto
// checks; production callers should use these functions so a grant cannot be
// detached from the envelope or the approval/request it authorizes.

import { grantFailureToError, tierAtMost, verifyControllerGrant } from './grant.js';
import { MobileError } from './errors.js';
import { verifyAccessApproval, type VerifyAccessApprovalOptions } from './pairing.js';
import type {
  AccessApproval,
  AccessRequestPayload,
  ControllerGrant,
  ControllerScope,
  Envelope,
  SecurityTier,
} from './types.js';

export interface ControllerPolicy {
  revokedGrantIds: ReadonlySet<string>;
  revokedSubjects: ReadonlySet<string>;
  /** Issuer device ids revoked by the network; fail closed when the leaf is present. */
  revokedIssuerDeviceIds?: ReadonlySet<string>;
  isIssuerAdmitted: (deviceId: string) => boolean | Promise<boolean>;
}

/**
 * Bind an envelope to its ControllerGrant and policy. Requires auth.grant on
 * the envelope, controller→MAS direction, subject key equality, grant
 * signature/chain/scope/tier/expiry/revocation/admission.
 */
export async function authorizeControllerRequest(
  envelope: Envelope,
  masterPublicKey: string,
  policy: ControllerPolicy,
  requiredScope: ControllerScope,
  requiredTier: SecurityTier,
  now = Date.now(),
): Promise<ControllerGrant> {
  if (envelope.auth?.grant === undefined) throw new MobileError('AUTH_INVALID', 'envelope is missing auth.grant');
  if (envelope.from.role !== 'controller' || envelope.to.role !== 'mas') {
    throw new MobileError('AUTH_INVALID', 'controller authorization requires controller→MAS direction');
  }
  const grant = envelope.auth.grant;
  if (grant.subject.id !== envelope.from.id) throw new MobileError('AUTH_INVALID', 'grant subject id does not match sender');
  if (grant.subject.signPublicKey !== envelope.from.signPublicKey) {
    throw new MobileError('AUTH_INVALID', 'grant subject signing key does not match sender');
  }
  if (grant.subject.encPublicKey !== envelope.from.encPublicKey) {
    throw new MobileError('AUTH_INVALID', 'grant subject encryption key does not match sender');
  }
  if (!tierAtMost(requiredTier, grant.maxSecurityTier)) throw grantFailureToError('tier');
  const result = await verifyControllerGrant(grant, {
    masterPublicKey,
    now,
    requiredScope,
    requiredTier,
    revokedGrantIds: policy.revokedGrantIds,
    revokedSubjects: policy.revokedSubjects,
    isIssuerAdmitted: policy.isIssuerAdmitted,
    expectedSubjectSignPublicKey: envelope.from.signPublicKey,
  });
  if (!result.ok) throw grantFailureToError(result.reason);
  return result.grant;
}

export interface AuthorizeAccessOptions extends VerifyAccessApprovalOptions {
  now?: number;
}

/** Authorize a device access request + phone approval in one fail-closed step. */
export async function authorizeAccessApproval(
  envelope: Envelope,
  request: AccessRequestPayload,
  approval: AccessApproval,
  masterPublicKey: string,
  policy: ControllerPolicy,
  options: AuthorizeAccessOptions = {},
): Promise<ControllerGrant> {
  const grant = await authorizeControllerRequest(
    envelope,
    masterPublicKey,
    policy,
    'access.approve',
    approval.tier,
    options.now,
  );
  await verifyAccessApproval(approval, request, grant, options);
  return grant;
}
