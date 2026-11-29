// Fail-closed authorization composition. Low-level verify helpers are crypto
// checks; production callers should use these functions so a grant cannot be
// detached from the envelope or the approval/request it authorizes.

import { grantFailureToError, tierAtMost, validateControllerGrantShape, verifyControllerGrant } from './grant.js';
import { MobileError } from './errors.js';
import { verifyAccessApproval, type VerifyAccessApprovalOptions } from './pairing.js';
import type { OpenedEnvelope } from './envelope.js';
import type {
  AccessApproval,
  AccessRequestPayload,
  ControllerGrant,
  ControllerScope,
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
 * Bind an opened (signature/decryption-verified) envelope to its ControllerGrant
 * and policy. Requires auth.grant on the envelope, controller→MAS direction,
 * subject key equality, grant signature/chain/scope/tier/expiry/revocation/
 * admission. The OpenedEnvelope parameter is deliberate: callers cannot pass a
 * raw, unopened envelope to the fail-closed authorizer.
 */
export async function authorizeControllerRequest(
  opened: OpenedEnvelope,
  masterPublicKey: string,
  policy: ControllerPolicy,
  requiredScope: ControllerScope,
  requiredTier: SecurityTier,
  now = Date.now(),
): Promise<ControllerGrant> {
  const envelope = opened.envelope;
  const grant = envelope.auth?.grant;
  if (grant === undefined) throw new MobileError('AUTH_INVALID', 'envelope is missing auth.grant');
  if (envelope.from.role !== 'controller' || envelope.to.role !== 'mas') {
    throw new MobileError('AUTH_INVALID', 'controller authorization requires controller→MAS direction');
  }
  // Validate the untrusted grant before reading nested fields, so a malformed
  // grant yields GRANT_INVALID rather than a TypeError.
  if (!validateControllerGrantShape(grant)) throw grantFailureToError('shape');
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
    ...(policy.revokedIssuerDeviceIds !== undefined
      ? { revokedIssuerDeviceIds: policy.revokedIssuerDeviceIds }
      : {}),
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
  opened: OpenedEnvelope,
  request: AccessRequestPayload,
  approval: AccessApproval,
  masterPublicKey: string,
  policy: ControllerPolicy,
  options: AuthorizeAccessOptions = {},
): Promise<ControllerGrant> {
  const grant = await authorizeControllerRequest(
    opened,
    masterPublicKey,
    policy,
    'access.approve',
    approval.tier,
    options.now,
  );
  await verifyAccessApproval(approval, request, grant, options);
  return grant;
}
