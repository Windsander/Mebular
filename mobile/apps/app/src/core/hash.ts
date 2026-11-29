import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, networkFingerprint as protocolNetworkFingerprint } from '@mebular/mobile-protocol';

export function sha256Bytes(data: Uint8Array): Uint8Array {
  return sha256(data);
}

export function sha256Hex(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}

export function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/** Display form used by the contract: 8 groups of 4 hex characters. */
export function formatFingerprint(hex: string): string {
  const clean = hex.toLowerCase().replace(/[^0-9a-f]/g, '');
  const groups: string[] = [];
  for (let i = 0; i < clean.length && groups.length < 8; i += 4) {
    groups.push(clean.slice(i, i + 4));
  }
  return groups.join('-');
}

export function networkFingerprint(networkId: string): string {
  return protocolNetworkFingerprint(networkId);
}

/** Requester fingerprint is SHA-256 over the Ed25519 public key bytes. */
export function requesterFingerprint(publicKeyHex: string): string {
  return formatFingerprint(sha256Hex(hexToBytes(publicKeyHex)));
}

export function normalizeFingerprint(value: string): string {
  return value.toLowerCase().replace(/[^0-9a-f]/g, '');
}
