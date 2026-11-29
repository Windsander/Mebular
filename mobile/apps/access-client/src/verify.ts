// Access.granted verification before any identity/config write. The device
// trusts the master key only when the network id binds it and the certificate
// chain verifies; the MAS envelope signature is checked by openEnvelope.

import {
  base64UrlToBytes,
  bytesToHex,
  deviceIdFromPublicKey,
  networkFingerprint,
  sha256Hex,
  verifyDeviceCertificateChain,
  type DeviceCertificate,
  type SecurityTier,
} from '@mebular/mobile-protocol';
import type {
  AccessGrantedWithApproval,
  PendingAccessRequest,
  SecurityApproval,
} from './types.js';
import { AccessClientError } from './types.js';

export function masterPublicKeyHex(masterPublicKey: string): string {
  const bytes = base64UrlToBytes(masterPublicKey);
  if (bytes.length !== 32) throw new AccessClientError('GRANT_INVALID', 'master public key must be 32 bytes');
  return bytesToHex(bytes);
}

function sameCertificate(actual: DeviceCertificate, expected: DeviceCertificate): boolean {
  return actual.deviceId === expected.deviceId
    && actual.devicePublicKey === expected.devicePublicKey
    && actual.createdAt === expected.createdAt
    && actual.signature === expected.signature
    && JSON.stringify(actual.metadata ?? {}) === JSON.stringify(expected.metadata ?? {})
    && JSON.stringify(actual.issuer ?? null) === JSON.stringify(expected.issuer ?? null);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertSecurityApproval(
  value: unknown,
  pending: PendingAccessRequest,
  tier: SecurityTier,
): asserts value is SecurityApproval | undefined {
  if (value === undefined) {
    if (tier === 'high') {
      throw new AccessClientError('GRANT_INVALID', 'high-tier grant requires securityApproval');
    }
    return;
  }
  if (!isRecord(value)) {
    throw new AccessClientError('GRANT_INVALID', 'securityApproval shape is invalid');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.approvalId !== 'string' || record.approvalId.length === 0) {
    throw new AccessClientError('GRANT_INVALID', 'securityApproval.approvalId is required');
  }
  if (typeof record.nonce !== 'string' || record.nonce.length === 0) {
    throw new AccessClientError('GRANT_INVALID', 'securityApproval.nonce is required');
  }
  if (record.initiator !== undefined && typeof record.initiator !== 'string') {
    throw new AccessClientError('GRANT_INVALID', 'securityApproval.initiator must be a string');
  }
  if (record.cosign !== undefined && !isRecord(record.cosign)) {
    throw new AccessClientError('GRANT_INVALID', 'securityApproval.cosign must be an object');
  }
  if (tier === 'high') {
    if (record.initiator !== pending.deviceId) {
      throw new AccessClientError('GRANT_INVALID', 'high-tier securityApproval.initiator does not match this device');
    }
    if (!isRecord(record.cosign) || Object.keys(record.cosign).length === 0) {
      throw new AccessClientError('GRANT_INVALID', 'high-tier securityApproval.cosign is required');
    }
  }
}

export interface VerifyAccessGrantedOptions {
  now?: number;
  maxSkewMs?: number;
}

/**
 * Verify a decrypted access.granted payload. Throws AccessClientError on any
 * mismatch; callers must not write identity/config after a failure.
 */
export async function verifyAccessGranted(
  granted: AccessGrantedWithApproval,
  pending: PendingAccessRequest,
  networkId: string,
  options: VerifyAccessGrantedOptions = {},
): Promise<{ masterPublicKeyHex: string; fingerprint: string }> {
  if (granted === null || typeof granted !== 'object' || Array.isArray(granted)) {
    throw new AccessClientError('GRANT_INVALID', 'grant payload is invalid');
  }
  const now = options.now ?? Date.now();
  const skew = options.maxSkewMs ?? 5 * 60_000;
  if (granted.tier !== 'low' && granted.tier !== 'medium' && granted.tier !== 'high') {
    throw new AccessClientError('GRANT_INVALID', 'grant tier is invalid');
  }
  if (!isRecord(granted.network)) {
    throw new AccessClientError('GRANT_INVALID', 'grant network is missing');
  }
  if (
    typeof granted.network.name !== 'string'
    || granted.network.name.trim().length === 0
    || granted.network.name.length > 128
    || /[\u0000-\u001f]/.test(granted.network.name)
  ) {
    throw new AccessClientError('GRANT_INVALID', 'grant network name is invalid');
  }
  if (granted.network.id !== networkId) {
    throw new AccessClientError('GRANT_INVALID', 'grant network id does not match the response channel');
  }
  const masterHex = masterPublicKeyHex(granted.network.masterPublicKey);
  const derivedNetworkId = await sha256Hex(base64UrlToBytes(granted.network.masterPublicKey));
  if (derivedNetworkId !== granted.network.id) {
    throw new AccessClientError('GRANT_INVALID', 'network id does not hash the master public key');
  }
  if (typeof granted.issuedAt !== 'number' || !Number.isFinite(granted.issuedAt)) {
    throw new AccessClientError('GRANT_INVALID', 'grant issuedAt is invalid');
  }
  if (granted.issuedAt > pending.expiresAt + skew) {
    throw new AccessClientError('ACCESS_EXPIRED', 'grant was issued after the request expired');
  }
  if (granted.issuedAt > now + skew) {
    throw new AccessClientError('GRANT_INVALID', 'grant issuedAt is in the future');
  }
  if (granted.issuedAt < pending.createdAt - skew) {
    throw new AccessClientError('GRANT_INVALID', 'grant predates the access request');
  }
  if (typeof granted.namespace !== 'string' || granted.namespace.trim().length === 0) {
    throw new AccessClientError('GRANT_INVALID', 'grant namespace is required');
  }
  if (granted.namespace.length > 128 || /[\u0000-\u001f/\\]/.test(granted.namespace)) {
    throw new AccessClientError('GRANT_INVALID', 'grant namespace is invalid');
  }
  if (typeof granted.requestId !== 'string' || granted.requestId.length === 0) {
    throw new AccessClientError('GRANT_INVALID', 'grant requestId is required');
  }
  if (granted.requestId !== pending.request.requestId) {
    throw new AccessClientError('GRANT_INVALID', 'grant requestId does not bind this access request');
  }
  if (granted.identity === null || typeof granted.identity !== 'object') {
    throw new AccessClientError('GRANT_INVALID', 'grant identity is missing');
  }
  const expectedDeviceId = await deviceIdFromPublicKey(pending.devicePublicKeyHex);
  if (granted.identity.deviceId !== pending.deviceId || expectedDeviceId !== pending.deviceId) {
    throw new AccessClientError('GRANT_INVALID', 'grant identity device id does not hash the device key');
  }
  if (!Array.isArray(granted.identity.certificateChain) || granted.identity.certificateChain.length === 0) {
    throw new AccessClientError('CERT_INVALID', 'grant certificate chain is missing');
  }
  if (!(await verifyDeviceCertificateChain(granted.identity.certificateChain, granted.network.masterPublicKey))) {
    throw new AccessClientError('CERT_INVALID', 'device certificate chain is invalid');
  }
  const leaf = granted.identity.certificateChain[0]!;
  if (leaf.deviceId !== granted.identity.deviceId) {
    throw new AccessClientError('CERT_INVALID', 'certificate leaf does not match identity device');
  }
  if (leaf.devicePublicKey !== pending.devicePublicKeyHex) {
    throw new AccessClientError('CERT_INVALID', 'certificate leaf does not match this device key');
  }
  if (!sameCertificate(granted.identity.certificate, leaf)) {
    throw new AccessClientError('CERT_INVALID', 'certificate does not match the chain leaf');
  }
  if (granted.inviter === null || typeof granted.inviter !== 'object' || typeof granted.inviter.deviceId !== 'string') {
    throw new AccessClientError('GRANT_INVALID', 'grant inviter is missing');
  }
  if (!Array.isArray(granted.inviter.multiaddrs) || granted.inviter.multiaddrs.length > 16) {
    throw new AccessClientError('GRANT_INVALID', 'grant inviter multiaddrs are invalid');
  }
  for (const address of granted.inviter.multiaddrs) {
    if (typeof address !== 'string' || address.length > 512 || !/^\/(ip4|ip6|dns4|dns6|dns)\/[^\s]+$/.test(address) || address.includes('://')) {
      throw new AccessClientError('GRANT_INVALID', 'grant inviter multiaddr is invalid');
    }
  }
  assertSecurityApproval(
    (granted as { securityApproval?: unknown }).securityApproval,
    pending,
    granted.tier,
  );
  const fingerprint = networkFingerprint(granted.network.id);
  return { masterPublicKeyHex: masterHex, fingerprint };
}
