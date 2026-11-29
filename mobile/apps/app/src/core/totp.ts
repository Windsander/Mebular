import { hmac } from '@noble/hashes/hmac.js';
import { sha1 } from '@noble/hashes/legacy.js';

import { base32Decode, base32Encode } from './encoding';

export interface TotpEnrollment {
  secretBase32: string;
  uri: string;
}

export function generateTotpSecret(randomBytes: Uint8Array): string {
  if (randomBytes.length < 20) throw new Error('TOTP secret needs at least 20 bytes');
  return base32Encode(randomBytes.slice(0, 20));
}

export function hotp(secret: Uint8Array, counter: number, digits = 6): string {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('invalid counter');
  const buffer = new Uint8Array(8);
  let remaining = counter;
  for (let i = 7; i >= 0; i -= 1) {
    buffer[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  const digest = hmac(sha1, secret, buffer);
  const offset = digest[digest.length - 1]! & 0x0f;
  const code =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(code % 10 ** digits).padStart(digits, '0');
}

export function totp(secretBase32: string, timeMs: number, periodSeconds = 30, digits = 6): string {
  const counter = Math.floor(timeMs / 1000 / periodSeconds);
  return hotp(base32Decode(secretBase32), counter, digits);
}

/**
 * Accept the current step and one step either side to tolerate clock drift.
 * Comparison is constant-time for equal-length inputs.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  timeMs: number,
  options: { periodSeconds?: number; digits?: number; window?: number } = {},
): boolean {
  const normalized = code.replace(/\s/g, '');
  const digits = options.digits ?? 6;
  if (!new RegExp(`^[0-9]{${digits}}$`).test(normalized)) return false;
  const period = options.periodSeconds ?? 30;
  const window = options.window ?? 1;
  const counter = Math.floor(timeMs / 1000 / period);
  const secret = base32Decode(secretBase32);
  let match = 0;
  for (let offset = -window; offset <= window; offset += 1) {
    const expected = hotp(secret, counter + offset, digits);
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) {
      diff |= expected.charCodeAt(i) ^ normalized.charCodeAt(i);
    }
    match |= diff === 0 ? 1 : 0;
  }
  return match === 1;
}

export function totpEnrollment(secretBase32: string, account = 'Mebular', issuer = 'Mebular'): TotpEnrollment {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return {
    secretBase32,
    uri: `otpauth://totp/${label}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`,
  };
}
