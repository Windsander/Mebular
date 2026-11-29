import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MAX_CERTIFICATE_CHAIN_HOPS,
  MAX_CONTROLLER_GRANT_TTL_MS,
  base64ToBytes,
  base64UrlToBytes,
  bytesToHex,
  canonicalDeviceCertificateData,
  controllerGrantSigningBytes,
  grantHasScope,
  tierAtMost,
  type ControllerGrant,
  type ControllerScope,
  type DeviceCertificate,
  type SecurityTier,
} from '@mebular/mobile-protocol';

import { sha256Hex } from '../core/hash';
import { utf8 } from '../core/hash';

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

export interface VerifyGrantOptions {
  masterPublicKey: string;
  now?: number;
  requiredScope?: ControllerScope;
  requiredTier?: SecurityTier;
  revokedGrantIds?: ReadonlySet<string>;
  revokedSubjects?: ReadonlySet<string>;
  isIssuerAdmitted?: (deviceId: string) => boolean | Promise<boolean>;
}

export type VerifyGrantResult =
  | { ok: true; grant: ControllerGrant }
  | { ok: false; reason: GrantFailure };

function verifyEd25519(publicKeyHex: string, signature: Uint8Array, data: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, data, hexBytes(publicKeyHex));
  } catch {
    return false;
  }
}

function hexBytes(value: string): Uint8Array {
  const clean = value.toLowerCase();
  if (!/^[0-9a-f]*$/.test(clean) || clean.length % 2 !== 0) throw new Error('invalid hex');
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Mirrors the protocol package's chain verifier without WebCrypto. */
export async function verifyDeviceCertificateChain(
  chain: readonly DeviceCertificate[],
  masterPublicKey: string,
): Promise<boolean> {
  if (!Array.isArray(chain) || chain.length === 0) return false;
  if (chain.length - 1 > MAX_CERTIFICATE_CHAIN_HOPS) return false;
  const masterHex = bytesToHex(base64UrlToBytes(masterPublicKey));
  for (let i = 0; i < chain.length; i += 1) {
    const certificate = chain[i]!;
    if (
      typeof certificate.deviceId !== 'string' ||
      typeof certificate.devicePublicKey !== 'string' ||
      typeof certificate.signature !== 'string'
    ) {
      return false;
    }
    const data = utf8(canonicalDeviceCertificateData(certificate));
    if (i === chain.length - 1) {
      if (certificate.issuer !== undefined) return false;
      if (!verifyEd25519(masterHex, base64ToBytes(certificate.signature), data)) return false;
      continue;
    }
    const parent = chain[i + 1]!;
    if (certificate.issuer === undefined) return false;
    if (
      certificate.issuer.deviceId !== parent.deviceId ||
      certificate.issuer.publicKey !== parent.devicePublicKey
    ) {
      return false;
    }
    if (!verifyEd25519(parent.devicePublicKey, base64ToBytes(certificate.signature), data)) return false;
  }
  return true;
}

export async function verifyGrant(
  grant: ControllerGrant,
  options: VerifyGrantOptions,
): Promise<VerifyGrantResult> {
  if (grant.v !== 1 || grant.sigAlg !== 'Ed25519') return { ok: false, reason: 'version' };
  if (grant.network.masterPublicKey !== options.masterPublicKey) return { ok: false, reason: 'network' };
  const expectedNetworkId = sha256Hex(base64UrlToBytes(options.masterPublicKey));
  if (grant.network.id !== expectedNetworkId) return { ok: false, reason: 'network' };
  if (!Array.isArray(grant.issuer.certificateChain) || grant.issuer.certificateChain.length === 0) {
    return { ok: false, reason: 'chain' };
  }
  if (!(await verifyDeviceCertificateChain(grant.issuer.certificateChain, options.masterPublicKey))) {
    return { ok: false, reason: 'chain' };
  }
  const leaf = grant.issuer.certificateChain[0]!;
  if (leaf.deviceId !== grant.issuer.deviceId) return { ok: false, reason: 'issuer' };
  if (options.isIssuerAdmitted !== undefined && !(await options.isIssuerAdmitted(leaf.deviceId))) {
    return { ok: false, reason: 'not-admitted' };
  }
  if (!verifyEd25519(leaf.devicePublicKey, base64ToBytes(grant.signature), controllerGrantSigningBytes(grant))) {
    return { ok: false, reason: 'signature' };
  }
  const expectedSubjectId = sha256Hex(base64UrlToBytes(grant.subject.signPublicKey));
  if (grant.subject.id !== expectedSubjectId) return { ok: false, reason: 'subject' };
  if (options.requiredScope !== undefined && !grantHasScope(grant, options.requiredScope)) {
    return { ok: false, reason: 'scope' };
  }
  if (options.requiredTier !== undefined && !tierAtMost(options.requiredTier, grant.maxSecurityTier)) {
    return { ok: false, reason: 'tier' };
  }
  const now = options.now ?? Date.now();
  if (
    !Number.isSafeInteger(grant.issuedAt) ||
    !Number.isSafeInteger(grant.expiresAt) ||
    grant.issuedAt > now + 60_000 ||
    grant.expiresAt <= grant.issuedAt ||
    grant.expiresAt - grant.issuedAt > MAX_CONTROLLER_GRANT_TTL_MS ||
    now >= grant.expiresAt
  ) {
    return { ok: false, reason: 'expired' };
  }
  if (
    options.revokedGrantIds?.has(grant.grantId) ||
    options.revokedSubjects?.has(grant.subject.id)
  ) {
    return { ok: false, reason: 'revoked' };
  }
  return { ok: true, grant };
}

export function grantFailureMessage(reason: GrantFailure): string {
  switch (reason) {
    case 'network':
    case 'chain':
    case 'issuer':
    case 'signature':
    case 'subject':
      return 'The network signed an invalid controller grant';
    case 'scope':
      return 'The grant does not allow this action';
    case 'tier':
      return 'The requested security level exceeds the grant';
    case 'expired':
      return 'The controller grant expired';
    case 'revoked':
      return 'The controller grant was revoked';
    case 'not-admitted':
      return 'The grant issuer is not admitted';
    default:
      return 'The controller grant is invalid';
  }
}

export function grantFailureCode(reason: GrantFailure): 'GRANT_INVALID' | 'GRANT_EXPIRED' | 'GRANT_REVOKED' | 'SCOPE_DENIED' | 'TIER_DENIED' {
  if (reason === 'expired') return 'GRANT_EXPIRED';
  if (reason === 'revoked') return 'GRANT_REVOKED';
  if (reason === 'scope') return 'SCOPE_DENIED';
  if (reason === 'tier') return 'TIER_DENIED';
  return 'GRANT_INVALID';
}
