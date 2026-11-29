import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
} from '@mebular/mobile-protocol';

import { sha256Hex } from './hash';

export { bytesToHex, hexToBytes };

export function assertUuidV4(value: string, label: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error(`${label} must be a UUID v4`);
  }
}

export function isUuidV4(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function isValidHex(value: string, bytes?: number): boolean {
  if (!/^[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) return false;
  return bytes === undefined || value.length === bytes * 2;
}

export function isP256PublicKey(value: string): boolean {
  try {
    const bytes = base64UrlToBytes(value);
    return bytes.length === 65 && bytes[0] === 0x04;
  } catch {
    return false;
  }
}

export function isBase64Url(value: string, bytes?: number): boolean {
  try {
    const decoded = base64UrlToBytes(value);
    return bytes === undefined || decoded.length === bytes;
  } catch {
    return false;
  }
}

export const encodeBase64Url = bytesToBase64Url;
export const decodeBase64Url = base64UrlToBytes;

export function controllerIdFromSignKey(signPublicKey: string): string {
  return sha256Hex(base64UrlToBytes(signPublicKey));
}

export function requestIdForDevice(nonce: string, devicePublicKey: string): string {
  return sha256Hex(new TextEncoder().encode(`${nonce}:${devicePublicKey}`));
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let value = 0;
  let bits = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(value: string): Uint8Array {
  const clean = value.toUpperCase().replace(/[\s=-]/g, '');
  let buffer = 0;
  let bits = 0;
  const output: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('invalid base32');
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(output);
}

/** Only used for display; never for wire encoding. */
export function groupHex(value: string, group = 4): string {
  const clean = value.toLowerCase().replace(/[^0-9a-f]/g, '');
  const parts: string[] = [];
  for (let i = 0; i < clean.length; i += group) parts.push(clean.slice(i, i + group));
  return parts.join(' ');
}

export function fingerprintGroupCount(value: string): string {
  return groupHex(value).split(' ').slice(0, 8).join(' ');
}
