// Pairing and access-request payloads. See docs/MOBILE_CONTRACT.md §6 and §8.

import { canonicalBytes, canonicalJson } from './canonical.js';
import { signP256, verifyEd25519, verifyP256 } from './crypto.js';
import { MobileError } from './errors.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  sha256Hex,
  utf8,
} from './encoding.js';
import type {
  AccessApproval,
  AccessRequestPayload,
  ControllerGrant,
  PairingPayload,
} from './types.js';

export const PAIR_URI_PREFIX = 'mebular://pair?d=';
export const ACCESS_URI_PREFIX = 'mebular://access?d=';

export function encodePayloadUri(prefix: string, payload: unknown): string {
  return `${prefix}${bytesToBase64Url(utf8(canonicalJson(payload)))}`;
}

export function decodePayloadUri<T>(uri: string, prefix: string): T {
  if (!uri.startsWith(prefix)) throw new MobileError('BAD_REQUEST', 'unexpected QR payload type');
  const encoded = uri.slice(prefix.length);
  try {
    const json = new TextDecoder().decode(base64UrlToBytes(encoded));
    return JSON.parse(json) as T;
  } catch {
    throw new MobileError('BAD_REQUEST', 'QR payload is not valid canonical JSON');
  }
}

export function encodePairingPayload(payload: PairingPayload): string {
  return encodePayloadUri(PAIR_URI_PREFIX, payload);
}

export function decodePairingPayload(uri: string): PairingPayload {
  const payload = decodePayloadUri<PairingPayload>(uri, PAIR_URI_PREFIX);
  if (payload.v !== 1 || payload.type !== 'pair') throw new MobileError('BAD_REQUEST', 'invalid pairing payload');
  if (typeof payload.network?.id !== 'string' || typeof payload.network?.masterPublicKey !== 'string') {
    throw new MobileError('BAD_REQUEST', 'pairing payload missing network');
  }
  if (typeof payload.mas?.signPublicKey !== 'string' || typeof payload.mas?.encPublicKey !== 'string') {
    throw new MobileError('BAD_REQUEST', 'pairing payload missing MAS keys');
  }
  if (typeof payload.session?.id !== 'string' || typeof payload.session?.secret !== 'string') {
    throw new MobileError('BAD_REQUEST', 'pairing payload missing session');
  }
  return payload;
}

export function encodeAccessRequestPayload(payload: AccessRequestPayload): string {
  return encodePayloadUri(ACCESS_URI_PREFIX, payload);
}

export function decodeAccessRequestPayload(uri: string): AccessRequestPayload {
  const payload = decodePayloadUri<AccessRequestPayload>(uri, ACCESS_URI_PREFIX);
  if (payload.v !== 1 || payload.type !== 'access') throw new MobileError('BAD_REQUEST', 'invalid access payload');
  if (typeof payload.device?.publicKey !== 'string' || typeof payload.device?.id !== 'string') {
    throw new MobileError('BAD_REQUEST', 'access payload missing device');
  }
  if (typeof payload.response?.publicKey !== 'string' || typeof payload.response?.topicId !== 'string') {
    throw new MobileError('BAD_REQUEST', 'access payload missing response channel');
  }
  return payload;
}

export async function accessRequestHash(payload: AccessRequestPayload): Promise<string> {
  return sha256Hex(canonicalBytes(payload));
}

export async function verifyAccessRequestSignature(payload: AccessRequestPayload): Promise<boolean> {
  if (payload.sigAlg !== 'Ed25519') return false;
  const { signature, ...unsigned } = payload;
  return verifyEd25519(
    payload.device.publicKey,
    base64UrlToBytes(signature),
    canonicalBytes(unsigned),
  );
}

export function accessApprovalSigningPayload(
  approval: Pick<AccessApproval, 'requestHash' | 'grantId' | 'decision' | 'tier' | 'namespace' | 'nonce' | 'ts'>,
): Record<string, unknown> {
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

export function accessApprovalSigningBytes(
  approval: Pick<AccessApproval, 'requestHash' | 'grantId' | 'decision' | 'tier' | 'namespace' | 'nonce' | 'ts'>,
): Uint8Array {
  return canonicalBytes(accessApprovalSigningPayload(approval));
}

export async function verifyAccessApprovalSignature(
  approval: AccessApproval,
  grant: ControllerGrant,
): Promise<boolean> {
  if (approval.sigAlg !== 'P256-SHA256') return false;
  return verifyP256(
    grant.subject.signPublicKey,
    base64UrlToBytes(approval.signature),
    accessApprovalSigningBytes(approval),
  );
}

export async function signAccessApproval(
  approval: Omit<AccessApproval, 'signature' | 'sigAlg'>,
  controllerSignPrivateKey: CryptoKey,
): Promise<AccessApproval> {
  const unsigned = { ...approval, sigAlg: 'P256-SHA256' as const };
  const signature = await signP256(controllerSignPrivateKey, accessApprovalSigningBytes(unsigned));
  return { ...unsigned, signature: bytesToBase64Url(signature) };
}

export function assertPairingFresh(payload: PairingPayload, now = Date.now()): void {
  if (payload.session.expiresAt <= now) throw new MobileError('PAIRING_EXPIRED', 'pairing session expired');
}

export function assertAccessFresh(payload: AccessRequestPayload, now = Date.now()): void {
  if (payload.expiresAt <= now) throw new MobileError('ACCESS_EXPIRED', 'access request expired');
}
