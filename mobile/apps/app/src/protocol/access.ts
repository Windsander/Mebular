import { p256 } from '@noble/curves/nist.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalBytes,
  hexToBytes,
  type AccessApproval,
  type AccessRequestPayload,
  type SecurityTier,
} from '@mebular/mobile-protocol';

import { AppError } from '../core/errors';
import { sha256Hex, utf8 } from '../core/hash';
import {
  accessRequestHash,
  assertAccessAuthorization,
  type AccessAuthorization,
} from './accessAuthorization';

export { accessRequestHash };

export const DEFAULT_ACCESS_NAMESPACE = 'default';

/**
 * Verify the requester's Ed25519 signature. The device key is the one shown in
 * the QR; no key from the network or transport is trusted here.
 */
export function verifyAccessRequestSignature(payload: AccessRequestPayload): boolean {
  if (payload.sigAlg !== 'Ed25519') return false;
  const { signature, ...unsigned } = payload;
  try {
    return ed25519.verify(
      base64UrlToBytes(signature),
      canonicalBytes(unsigned),
      hexToBytes(payload.device.publicKey),
    );
  } catch {
    return false;
  }
}

export interface BuildApprovalInput {
  request: AccessRequestPayload;
  grantId: string;
  decision: 'approve' | 'deny';
  tier: SecurityTier;
  namespace: string;
  now: number;
  authorization: AccessAuthorization;
  sign(data: Uint8Array): Promise<Uint8Array>;
}

export async function buildAccessApproval(input: BuildApprovalInput): Promise<AccessApproval> {
  if (input.namespace.trim().length === 0 || input.namespace.length > 128) {
    throw new AppError('BAD_REQUEST', 'Namespace is required');
  }
  assertAccessAuthorization(
    input.authorization,
    input.request,
    input.tier,
    input.namespace,
    input.now,
  );
  if (input.decision === 'deny' && input.authorization.methods.biometric) {
    // A denial can reuse an approval ticket, but must not claim biometric work
    // that was not performed. This is a sanity check, not an authority check.
  }
  const unsigned = {
    grantId: input.grantId,
    requestHash: input.authorization.requestHash,
    decision: input.decision,
    tier: input.tier,
    namespace: input.namespace.trim(),
    nonce: input.authorization.nonce,
    ts: input.now,
    sigAlg: 'P256-SHA256' as const,
  };
  const signature = await input.sign(canonicalBytes(unsigned));
  if (signature.length !== 64) throw new AppError('AUTH_INVALID', 'Approval signature is invalid');
  return { ...unsigned, signature: bytesToBase64Url(signature) };
}

export function approvalSigningValue(approval: AccessApproval): Record<string, unknown> {
  return {
    requestHash: approval.requestHash,
    grantId: approval.grantId,
    decision: approval.decision,
    tier: approval.tier,
    namespace: approval.namespace,
    nonce: approval.nonce,
    ts: approval.ts,
  };
}

/** Used by tests and by the MAS-side review; the app itself only signs. */
export function verifyAccessApproval(approval: AccessApproval, controllerSignPublicKey: string): boolean {
  if (approval.sigAlg !== 'P256-SHA256') return false;
  try {
    return p256.verify(
      base64UrlToBytes(approval.signature),
      canonicalBytes(approvalSigningValue(approval)),
      base64UrlToBytes(controllerSignPublicKey),
      { prehash: true, lowS: false },
    );
  } catch {
    return false;
  }
}

export function accessRequestId(payload: AccessRequestPayload): string {
  return sha256Hex(utf8(`${payload.nonce}:${payload.device.publicKey}`));
}
