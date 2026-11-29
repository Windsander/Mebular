// ControllerGrant issuance/verification and device certificate chain checks.
// See docs/MOBILE_CONTRACT.md §7.

import { canonicalBytes } from './canonical.js';
import {
  base64ToBytes,
  bytesToBase64,
  signEd25519,
  verifyEd25519,
} from './crypto.js';
import { MobileError } from './errors.js';
import { base64UrlToBytes, bytesToHex, sha256Hex } from './encoding.js';
import type {
  ControllerGrant,
  ControllerRevokeRecord,
  ControllerScope,
  DeviceCertificate,
  SecurityTier,
} from './types.js';

const TIER_RANK: Record<SecurityTier, number> = { low: 1, medium: 2, high: 3 };
export const MAX_CONTROLLER_GRANT_TTL_MS = 90 * 24 * 60 * 60_000;
export const MAX_CERTIFICATE_CHAIN_HOPS = 4;

export function tierRank(tier: SecurityTier): number {
  return TIER_RANK[tier];
}

export function tierAtMost(actual: SecurityTier, max: SecurityTier): boolean {
  return tierRank(actual) <= tierRank(max);
}

export function grantHasScope(grant: ControllerGrant, scope: ControllerScope): boolean {
  return grant.scope.includes(scope);
}

/** Mirrors @mebular/core canonicalCertificateData exactly. */
export function canonicalDeviceCertificateData(certificate: DeviceCertificate): string {
  const payload: Record<string, unknown> = {
    deviceId: certificate.deviceId,
    devicePublicKey: certificate.devicePublicKey,
    createdAt: certificate.createdAt,
    metadata: certificate.metadata ?? {},
  };
  if (certificate.issuer !== undefined) {
    payload.issuer = { deviceId: certificate.issuer.deviceId, publicKey: certificate.issuer.publicKey };
  }
  return JSON.stringify(payload);
}

/**
 * Verify a leaf -> root Ed25519 device certificate chain.
 * The root is signed by the user master key (base64url Ed25519 public key).
 */
export async function verifyDeviceCertificateChain(
  chain: readonly DeviceCertificate[],
  masterPublicKey: string,
): Promise<boolean> {
  if (!Array.isArray(chain) || chain.length === 0) return false;
  if (chain.length - 1 > MAX_CERTIFICATE_CHAIN_HOPS) return false;
  const masterHex = bytesToHex(base64UrlToBytes(masterPublicKey));
  for (let i = 0; i < chain.length; i += 1) {
    const cert = chain[i];
    if (cert === null || typeof cert !== 'object') return false;
    if (typeof cert.deviceId !== 'string' || typeof cert.devicePublicKey !== 'string' || typeof cert.signature !== 'string') {
      return false;
    }
    const data = new TextEncoder().encode(canonicalDeviceCertificateData(cert));
    if (i === chain.length - 1) {
      if (cert.issuer !== undefined) return false;
      if (!(await verifyEd25519(masterHex, base64ToBytes(cert.signature), data))) return false;
      continue;
    }
    const parent = chain[i + 1]!;
    if (cert.issuer === undefined) return false;
    if (cert.issuer.deviceId !== parent.deviceId || cert.issuer.publicKey !== parent.devicePublicKey) return false;
    if (!(await verifyEd25519(parent.devicePublicKey, base64ToBytes(cert.signature), data))) return false;
  }
  return true;
}

export function controllerGrantSigningBytes(grant: ControllerGrant): Uint8Array {
  const { signature: _signature, ...unsigned } = grant;
  return canonicalBytes(unsigned);
}

export interface VerifyControllerGrantOptions {
  masterPublicKey: string;
  now?: number;
  requiredScope?: ControllerScope;
  requiredTier?: SecurityTier;
  revokedGrantIds?: ReadonlySet<string>;
  revokedSubjects?: ReadonlySet<string>;
  /** Device ids revoked by the network policy; the grant issuer leaf must not be in this set. */
  revokedIssuerDeviceIds?: ReadonlySet<string>;
  isIssuerAdmitted?: (deviceId: string) => boolean | Promise<boolean>;
  /** Bind the grant subject to the envelope sender's signing key. */
  expectedSubjectSignPublicKey?: string;
}

export type GrantFailure =
  | 'version'
  | 'network'
  | 'chain'
  | 'issuer'
  | 'signature'
  | 'subject'
  | 'scope'
  | 'tier'
  | 'expired'
  | 'revoked'
  | 'not-admitted';

export type VerifyControllerGrantResult =
  | { ok: true; grant: ControllerGrant }
  | { ok: false; reason: GrantFailure };

export async function verifyControllerGrant(
  grant: ControllerGrant,
  options: VerifyControllerGrantOptions,
): Promise<VerifyControllerGrantResult> {
  if (grant.v !== 1) return { ok: false, reason: 'version' };
  if (grant.sigAlg !== 'Ed25519') return { ok: false, reason: 'version' };
  const network = (grant as { network?: unknown }).network;
  if (network === null || typeof network !== 'object') return { ok: false, reason: 'network' };
  const expectedNetworkId = await sha256Hex(base64UrlToBytes(options.masterPublicKey));
  const networkValue = network as { id?: unknown; masterPublicKey?: unknown };
  if (networkValue.id !== expectedNetworkId) return { ok: false, reason: 'network' };
  if (networkValue.masterPublicKey !== options.masterPublicKey) return { ok: false, reason: 'network' };
  if (typeof grant.signature !== 'string') return { ok: false, reason: 'signature' };
  const issuer = (grant as { issuer?: unknown }).issuer;
  if (issuer === null || typeof issuer !== 'object') return { ok: false, reason: 'chain' };
  const rawChain = (issuer as { certificateChain?: unknown }).certificateChain;
  if (!Array.isArray(rawChain) || rawChain.length === 0) {
    return { ok: false, reason: 'chain' };
  }
  const certificateChain = rawChain as DeviceCertificate[];
  if (!(await verifyDeviceCertificateChain(certificateChain, options.masterPublicKey))) {
    return { ok: false, reason: 'chain' };
  }
  const leaf = certificateChain[0]!;
  if (leaf.deviceId !== (issuer as { deviceId?: unknown }).deviceId) return { ok: false, reason: 'issuer' };
  if (options.revokedIssuerDeviceIds !== undefined) {
    for (const certificate of certificateChain) {
      if (
        certificate !== null
        && typeof certificate === 'object'
        && typeof certificate.deviceId === 'string'
        && options.revokedIssuerDeviceIds.has(certificate.deviceId)
      ) {
        return { ok: false, reason: 'revoked' };
      }
    }
  }
  if (options.isIssuerAdmitted !== undefined && !(await options.isIssuerAdmitted(leaf.deviceId))) {
    return { ok: false, reason: 'not-admitted' };
  }
  const signatureOk = await verifyEd25519(
    leaf.devicePublicKey,
    base64ToBytes(grant.signature),
    controllerGrantSigningBytes(grant),
  );
  if (!signatureOk) return { ok: false, reason: 'signature' };
  const subject = (grant as { subject?: unknown }).subject;
  if (subject === null || typeof subject !== 'object') return { ok: false, reason: 'subject' };
  const subjectValue = subject as { id?: unknown; signPublicKey?: unknown };
  if (typeof subjectValue.signPublicKey !== 'string') return { ok: false, reason: 'subject' };
  const expectedSubjectId = await sha256Hex(base64UrlToBytes(subjectValue.signPublicKey));
  if (subjectValue.id !== expectedSubjectId) return { ok: false, reason: 'subject' };
  if (options.expectedSubjectSignPublicKey !== undefined
    && subjectValue.signPublicKey !== options.expectedSubjectSignPublicKey) {
    return { ok: false, reason: 'subject' };
  }
  if (options.requiredScope !== undefined
    && (!Array.isArray(grant.scope) || !grantHasScope(grant, options.requiredScope))) {
    return { ok: false, reason: 'scope' };
  }
  if (options.requiredTier !== undefined && !tierAtMost(options.requiredTier, grant.maxSecurityTier)) {
    return { ok: false, reason: 'tier' };
  }
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(grant.issuedAt)
    || !Number.isSafeInteger(grant.expiresAt)
    || grant.issuedAt > now + 60_000
    || grant.expiresAt <= grant.issuedAt
    || grant.expiresAt - grant.issuedAt > MAX_CONTROLLER_GRANT_TTL_MS
    || now >= grant.expiresAt) {
    return { ok: false, reason: 'expired' };
  }
  if (options.revokedGrantIds?.has(grant.grantId) || options.revokedSubjects?.has(grant.subject.id)) {
    return { ok: false, reason: 'revoked' };
  }
  return { ok: true, grant };
}

export interface SignControllerGrantInput {
  grant: Omit<ControllerGrant, 'signature' | 'sigAlg'>;
  issuerPrivateKey: CryptoKey;
}

export async function signControllerGrant(input: SignControllerGrantInput): Promise<ControllerGrant> {
  const unsigned = { ...input.grant, sigAlg: 'Ed25519' as const };
  const signature = await signEd25519(input.issuerPrivateKey, canonicalBytes(unsigned));
  return { ...unsigned, signature: bytesToBase64(signature) };
}

export function grantFailureToError(reason: GrantFailure): MobileError {
  switch (reason) {
    case 'expired':
      return new MobileError('GRANT_EXPIRED', 'controller grant expired');
    case 'revoked':
      return new MobileError('GRANT_REVOKED', 'controller grant revoked');
    case 'scope':
      return new MobileError('SCOPE_DENIED', 'controller grant lacks required scope');
    case 'tier':
      return new MobileError('TIER_DENIED', 'requested security tier exceeds grant');
    case 'not-admitted':
      return new MobileError('AUTH_INVALID', 'grant issuer is not an admitted device');
    case 'version':
      return new MobileError('VERSION_UNSUPPORTED', 'controller grant version is unsupported');
    case 'network':
    case 'chain':
    case 'issuer':
    case 'signature':
    case 'subject':
      return new MobileError('GRANT_INVALID', `controller grant invalid: ${reason}`);
    default:
      return new MobileError('GRANT_INVALID', `controller grant invalid: ${reason}`);
  }
}

export function revokedGrantIds(records: readonly ControllerRevokeRecord[]): Set<string> {
  return new Set(records.map((record) => record.grantId));
}

export function revokedSubjects(records: readonly ControllerRevokeRecord[]): Set<string> {
  return new Set(records.map((record) => record.subject));
}
