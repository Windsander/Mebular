import {
  canonicalBytes,
  withoutSignature,
  type AccessRequestPayload,
  type SecurityTier,
} from '@mebular/mobile-protocol';

import { AppError } from '../core/errors';
import { sha256Hex } from '../core/hash';

/** Contract rev 2: hash excludes the request signature. */
export function accessRequestHash(request: AccessRequestPayload): string {
  return sha256Hex(canonicalBytes(withoutSignature(request)));
}

/**
 * R1 H-01: the local human-authorization result is a first-class object bound
 * to the exact request, requester key, tier, and namespace. The approval nonce
 * comes from this ticket, so reusing an authorization for a different request
 * changes the signed message and is rejected by the MAS replay cache.
 */
export interface AccessAuthorization {
  v: 1;
  requestHash: string;
  devicePublicKey: string;
  tier: SecurityTier;
  namespace: string;
  nonce: string;
  verifiedAt: number;
  expiresAt: number;
  methods: {
    biometric: boolean;
    totp: boolean;
  };
}

export function createAccessAuthorization(input: {
  request: AccessRequestPayload;
  tier: SecurityTier;
  namespace: string;
  nonce: string;
  now: number;
  methods: { biometric: boolean; totp: boolean };
}): AccessAuthorization {
  return {
    v: 1,
    requestHash: accessRequestHash(input.request),
    devicePublicKey: input.request.device.publicKey,
    tier: input.tier,
    namespace: input.namespace.trim(),
    nonce: input.nonce,
    verifiedAt: input.now,
    expiresAt: input.now + 5 * 60_000,
    methods: { ...input.methods },
  };
}

export function assertAccessAuthorization(
  authorization: AccessAuthorization,
  request: AccessRequestPayload,
  tier: SecurityTier,
  namespace: string,
  now: number,
): void {
  if (authorization.v !== 1) {
    throw new AppError('AUTH_INVALID', 'Authorization ticket version is invalid');
  }
  if (authorization.requestHash !== accessRequestHash(request)) {
    throw new AppError('AUTH_INVALID', 'Authorization is not bound to this access request');
  }
  if (authorization.devicePublicKey !== request.device.publicKey) {
    throw new AppError('AUTH_INVALID', 'Authorization is not bound to this requester key');
  }
  if (authorization.tier !== tier) {
    throw new AppError('TIER_DENIED', 'Authorization is not bound to this tier');
  }
  if (authorization.namespace !== namespace.trim()) {
    throw new AppError('AUTH_INVALID', 'Authorization is not bound to this namespace');
  }
  if (!Number.isSafeInteger(authorization.verifiedAt) || authorization.verifiedAt > now + 30_000) {
    throw new AppError('AUTH_INVALID', 'Authorization timestamp is invalid');
  }
  if (authorization.expiresAt <= now) {
    throw new AppError('TIMEOUT', 'Authorization expired before signing');
  }
  if (tier === 'medium' || tier === 'high') {
    if (!authorization.methods.biometric) {
      throw new AppError('BIOMETRIC_FAILED', 'Medium and high tiers require biometric authorization');
    }
  }
  if (tier === 'high' && !authorization.methods.totp) {
    throw new AppError('TOTP_REQUIRED', 'High tier requires TOTP authorization');
  }
}
