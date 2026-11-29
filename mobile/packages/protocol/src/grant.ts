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
import { isNfcName } from './validation.js';
import type {
  ControllerGrant,
  ControllerRevokeRecord,
  ControllerScope,
  DeviceCertificate,
  SecurityTier,
} from './types.js';

const TIER_RANK: Record<SecurityTier, number> = { low: 1, medium: 2, high: 3 };
const SECURITY_TIERS: ReadonlySet<string> = new Set(['low', 'medium', 'high']);
const CONTROLLER_SCOPES: ReadonlySet<string> = new Set([
  'access.approve',
  'access.invite',
  'task.submit',
  'task.read',
  'controller.self.revoke',
]);
const GRANT_FIELDS = new Set([
  'v', 'grantId', 'network', 'subject', 'issuer', 'scope', 'maxSecurityTier',
  'issuedAt', 'expiresAt', 'nonce', 'sigAlg', 'signature',
]);
const NETWORK_FIELDS = new Set(['id', 'name', 'masterPublicKey']);
const SUBJECT_FIELDS = new Set(['id', 'signPublicKey', 'encPublicKey', 'platform', 'name']);
const ISSUER_FIELDS = new Set(['deviceId', 'certificateChain']);
const CERTIFICATE_FIELDS = new Set([
  'deviceId', 'devicePublicKey', 'createdAt', 'metadata', 'signature', 'issuer',
]);
const CERTIFICATE_ISSUER_FIELDS = new Set(['deviceId', 'publicKey']);
export const MAX_CONTROLLER_GRANT_TTL_MS = 90 * 24 * 60 * 60_000;
export const MAX_CERTIFICATE_CHAIN_HOPS = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function isBase64UrlBytes(value: unknown, length?: number): value is string {
  if (typeof value !== 'string') return false;
  try {
    const bytes = base64UrlToBytes(value);
    return length === undefined || bytes.length === length;
  } catch {
    return false;
  }
}

function isStandardBase64(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    base64ToBytes(value);
    return true;
  } catch {
    return false;
  }
}

function isHexBytes(value: unknown, length: number): value is string {
  return typeof value === 'string' && new RegExp(`^[0-9a-f]{${length}}$`, 'i').test(value);
}

export function validateDeviceCertificateShape(certificate: unknown): certificate is DeviceCertificate {
  if (!isRecord(certificate) || !hasOnlyKeys(certificate, CERTIFICATE_FIELDS)) return false;
  if (typeof certificate.deviceId !== 'string' || certificate.deviceId.length === 0) return false;
  if (!isHexBytes(certificate.devicePublicKey, 64)) return false;
  if (!Number.isSafeInteger(certificate.createdAt) || (certificate.createdAt as number) <= 0) return false;
  if (certificate.metadata !== undefined
    && (!isRecord(certificate.metadata))) return false;
  if (!isStandardBase64(certificate.signature) || certificate.signature.length === 0) return false;
  if (certificate.issuer !== undefined) {
    if (!isRecord(certificate.issuer) || !hasOnlyKeys(certificate.issuer, CERTIFICATE_ISSUER_FIELDS)) return false;
    if (typeof certificate.issuer.deviceId !== 'string' || certificate.issuer.deviceId.length === 0) return false;
    if (!isHexBytes(certificate.issuer.publicKey, 64)) return false;
  }
  return true;
}

/**
 * Structural guard for untrusted grants. It never throws: callers receive
 * `false` for null/missing/wrongly typed fields so verification can fail closed
 * with `{ ok: false, reason }` instead of a TypeError.
 */
export function validateControllerGrantShape(grant: unknown): grant is ControllerGrant {
  if (!isRecord(grant) || !hasOnlyKeys(grant, GRANT_FIELDS)) return false;
  if (grant.v !== 1 || grant.sigAlg !== 'Ed25519') return false;
  if (typeof grant.grantId !== 'string' || grant.grantId.length === 0) return false;
  if (!isRecord(grant.network) || !hasOnlyKeys(grant.network, NETWORK_FIELDS)) return false;
  if (!isHexBytes(grant.network.id, 64)) return false;
  if (!isNfcName(grant.network.name)) return false;
  if (!isBase64UrlBytes(grant.network.masterPublicKey, 32)) return false;
  if (!isRecord(grant.subject) || !hasOnlyKeys(grant.subject, SUBJECT_FIELDS)) return false;
  if (!isHexBytes(grant.subject.id, 64)) return false;
  if (!isBase64UrlBytes(grant.subject.signPublicKey, 65)) return false;
  if (!isBase64UrlBytes(grant.subject.encPublicKey, 65)) return false;
  if (grant.subject.platform !== 'ios' && grant.subject.platform !== 'android') return false;
  if (!isNfcName(grant.subject.name)) return false;
  if (!isRecord(grant.issuer) || !hasOnlyKeys(grant.issuer, ISSUER_FIELDS)) return false;
  if (typeof grant.issuer.deviceId !== 'string' || grant.issuer.deviceId.length === 0) return false;
  if (!Array.isArray(grant.issuer.certificateChain) || grant.issuer.certificateChain.length === 0) return false;
  if (grant.issuer.certificateChain.length - 1 > MAX_CERTIFICATE_CHAIN_HOPS) return false;
  if (!grant.issuer.certificateChain.every(validateDeviceCertificateShape)) return false;
  if (!Array.isArray(grant.scope) || !grant.scope.every((scope) => typeof scope === 'string' && CONTROLLER_SCOPES.has(scope))) {
    return false;
  }
  if (typeof grant.maxSecurityTier !== 'string' || !SECURITY_TIERS.has(grant.maxSecurityTier)) return false;
  if (!Number.isSafeInteger(grant.issuedAt) || !Number.isSafeInteger(grant.expiresAt)) return false;
  if (typeof grant.nonce !== 'string' || grant.nonce.length === 0) return false;
  if (!isStandardBase64(grant.signature) || grant.signature.length === 0) return false;
  return true;
}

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
  if (!isBase64UrlBytes(masterPublicKey, 32)) return false;
  const masterHex = bytesToHex(base64UrlToBytes(masterPublicKey));
  try {
    for (let i = 0; i < chain.length; i += 1) {
      const cert = chain[i];
      if (!validateDeviceCertificateShape(cert)) return false;
      const data = new TextEncoder().encode(canonicalDeviceCertificateData(cert));
      if (i === chain.length - 1) {
        if (cert.issuer !== undefined) return false;
        if (!(await verifyEd25519(masterHex, base64ToBytes(cert.signature), data))) return false;
        continue;
      }
      const parent = chain[i + 1];
      if (parent === undefined || !validateDeviceCertificateShape(parent)) return false;
      if (cert.issuer === undefined) return false;
      if (cert.issuer.deviceId !== parent.deviceId || cert.issuer.publicKey !== parent.devicePublicKey) return false;
      if (!(await verifyEd25519(parent.devicePublicKey, base64ToBytes(cert.signature), data))) return false;
    }
  } catch {
    return false;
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
  | 'shape'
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
  grant: unknown,
  options: VerifyControllerGrantOptions,
): Promise<VerifyControllerGrantResult> {
  if (!isRecord(grant)) return { ok: false, reason: 'shape' };
  if (grant.v !== 1) return { ok: false, reason: 'version' };
  if (grant.sigAlg !== 'Ed25519') return { ok: false, reason: 'version' };
  if (!validateControllerGrantShape(grant)) return { ok: false, reason: 'shape' };
  let expectedNetworkId: string;
  try {
    expectedNetworkId = await sha256Hex(base64UrlToBytes(options.masterPublicKey));
  } catch {
    return { ok: false, reason: 'network' };
  }
  if (grant.network.id !== expectedNetworkId) return { ok: false, reason: 'network' };
  if (grant.network.masterPublicKey !== options.masterPublicKey) return { ok: false, reason: 'network' };
  if (!(await verifyDeviceCertificateChain(grant.issuer.certificateChain, options.masterPublicKey))) {
    return { ok: false, reason: 'chain' };
  }
  const leaf = grant.issuer.certificateChain[0]!;
  if (leaf.deviceId !== grant.issuer.deviceId) return { ok: false, reason: 'issuer' };
  if (options.revokedIssuerDeviceIds !== undefined) {
    for (const certificate of grant.issuer.certificateChain) {
      if (options.revokedIssuerDeviceIds.has(certificate.deviceId)) {
        return { ok: false, reason: 'revoked' };
      }
    }
  }
  if (options.isIssuerAdmitted !== undefined && !(await options.isIssuerAdmitted(leaf.deviceId))) {
    return { ok: false, reason: 'not-admitted' };
  }
  let signatureOk = false;
  try {
    signatureOk = await verifyEd25519(
      leaf.devicePublicKey,
      base64ToBytes(grant.signature),
      controllerGrantSigningBytes(grant),
    );
  } catch {
    return { ok: false, reason: 'signature' };
  }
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
    case 'shape':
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
