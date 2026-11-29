// Strict wire validation helpers. These are deliberately shared by the app,
// MAS, access client and tests so a field cannot be "valid" in one place and
// invalid in another.

import { base64UrlToBytes, bytesToHex, sha256Hex } from './encoding.js';

export function assertP256PublicKey(value: unknown, label: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be base64url`);
  let bytes: Uint8Array;
  try {
    bytes = base64UrlToBytes(value);
  } catch {
    throw new Error(`${label} must be base64url`);
  }
  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new Error(`${label} must be an uncompressed P-256 public key (65 bytes, 0x04)`);
  }
  return bytes;
}

export function assertEd25519PublicKeyHex(value: unknown, label: string): Uint8Array {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label} must be a 32-byte Ed25519 public key in hex`);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function partyIdFromP256SignKey(signPublicKey: string): Promise<string> {
  return sha256Hex(assertP256PublicKey(signPublicKey, 'signPublicKey'));
}

export async function assertPartyId(id: string, signPublicKey: string, label: string): Promise<void> {
  const expected = await partyIdFromP256SignKey(signPublicKey);
  if (id !== expected) throw new Error(`${label}.id must equal sha256(signPublicKey)`);
}

export async function deviceIdFromPublicKey(publicKeyHex: string): Promise<string> {
  return sha256Hex(assertEd25519PublicKeyHex(publicKeyHex, 'device.publicKey'));
}

/** Display fingerprint: first 32 hex of networkId, 8 groups of 4. */
export function networkFingerprint(networkId: string): string {
  if (!/^[0-9a-f]{64}$/i.test(networkId)) throw new Error('networkId must be 64 hex chars');
  return (networkId.toLowerCase().slice(0, 32).match(/.{4}/g) ?? []).join('-');
}

export function assertNetworkId(networkId: unknown, masterPublicKey: string): Promise<string> {
  if (typeof networkId !== 'string' || !/^[0-9a-f]{64}$/i.test(networkId)) {
    return Promise.reject(new Error('network.id must be 64 hex chars'));
  }
  return sha256Hex(base64UrlToBytes(masterPublicKey)).then((derived) => {
    if (derived !== networkId.toLowerCase()) throw new Error('network.id does not match masterPublicKey');
    return derived;
  });
}

export function assertMasterPublicKey(value: unknown): Uint8Array {
  if (typeof value !== 'string') throw new Error('masterPublicKey must be base64url');
  const bytes = base64UrlToBytes(value);
  if (bytes.length !== 32) throw new Error('masterPublicKey must be 32 bytes');
  return bytes;
}

export function assertSecret(value: unknown, label = 'secret'): Uint8Array {
  if (typeof value !== 'string') throw new Error(`${label} must be base64url`);
  const bytes = base64UrlToBytes(value);
  if (bytes.length !== 32) throw new Error(`${label} must be 32 bytes`);
  return bytes;
}

/**
 * Signed display names must already be NFC. Verifiers must reject a name the
 * signer did not normalize, not silently rewrite it after signing (contract §4).
 */
export function isNfcName(value: unknown, max = 64): value is string {
  return typeof value === 'string'
    && value === value.normalize('NFC')
    && value.trim().length > 0
    && value.length <= max;
}

export function assertNfcName(value: unknown, label: string, max = 64): string {
  if (!isNfcName(value, max)) {
    throw new Error(`${label} must be an NFC string of 1-${max} chars`);
  }
  return value;
}

export function assertSafeTimestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer timestamp`);
  }
  return value;
}

export function assertTtl(issuedAt: unknown, expiresAt: unknown, maxMs: number, label: string): void {
  const issued = assertSafeTimestamp(issuedAt, `${label}.issuedAt`);
  const expires = assertSafeTimestamp(expiresAt, `${label}.expiresAt`);
  if (expires <= issued) throw new Error(`${label}.expiresAt must be after issuedAt`);
  if (expires - issued > maxMs) throw new Error(`${label} TTL exceeds ${maxMs}ms`);
}

export function validateTopicId(value: unknown, label = 'topicId'): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) {
    throw new Error(`${label} must be 16-128 chars of base64url/base32 alphabet`);
  }
  return value;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/** Relay URL allowlist primitive. The MAS still checks its configured allowlist. */
export function validateRelayUrl(value: unknown, label = 'relayUrl'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new Error(`${label} must be a URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (url.username !== '' || url.password !== '') throw new Error(`${label} must not include credentials`);
  if (url.search !== '' || url.hash !== '') throw new Error(`${label} must not include query or fragment`);
  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'wss:') {
    if (!((protocol === 'http:' || protocol === 'ws:') && isLoopbackHost(url.hostname))) {
      throw new Error(`${label} must use https/wss (http/ws only for loopback)`);
    }
  }
  return url.toString().replace(/\/$/, '');
}

export function validateOptionalString(value: unknown, label: string, max = 128): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string ≤ ${max} chars`);
  }
  return value;
}
