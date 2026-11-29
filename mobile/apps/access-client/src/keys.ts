// Key material for the access client:
// - Ed25519 device identity key (existing Mebular device certificate scheme);
// - P-256 ECDH response key (contract correction: never X25519).

import {
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToHex,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  hexToBytes,
  randomBytes,
  sha256Hex,
} from '@mebular/mobile-protocol';

export interface AccessClientKeys {
  devicePublicKeyHex: string;
  devicePrivateKeyPkcs8: string;
  responsePublicKey: string;
  responsePrivateKeyPkcs8: string;
}

export async function generateAccessClientKeys(): Promise<AccessClientKeys> {
  const device = await generateEd25519KeyPair();
  const response = await generateP256EcdhKeyPair();
  const devicePkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', device.privateKey));
  const responsePkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', response.privateKey));
  return {
    devicePublicKeyHex: device.publicKey,
    devicePrivateKeyPkcs8: bytesToBase64(devicePkcs8),
    responsePublicKey: response.publicKey,
    responsePrivateKeyPkcs8: bytesToBase64(responsePkcs8),
  };
}

export async function importResponsePrivateKey(pkcs8Base64: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'pkcs8',
    base64UrlToBytes(pkcs8Base64.replace(/\+/g, '-').replace(/\//g, '_')) as BufferSource,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
}

export async function importDevicePrivateKey(pkcs8Base64: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'pkcs8',
    base64UrlToBytes(pkcs8Base64.replace(/\+/g, '-').replace(/\//g, '_')) as BufferSource,
    { name: 'Ed25519' },
    false,
    ['sign'],
  );
}

/** 24 random bytes encoded as lowercase base32 without padding (ntfy-safe). */
export function randomTopicId(bytes = 24): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const input = randomBytes(bytes);
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of input) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += alphabet[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) output += alphabet[(buffer << (5 - bits)) & 31];
  return output;
}

/** Display form of a public-key hash: groups of four lowercase hex chars. */
export async function deviceFingerprint(devicePublicKeyHex: string): Promise<string> {
  const digest = await sha256Hex(hexToBytes(devicePublicKeyHex));
  return digest.match(/.{1,4}/g)?.join('-') ?? digest;
}

/** Display form of a network id (already 64 hex chars). */
export function networkFingerprint(networkId: string): string {
  return networkId.slice(0, 32).match(/.{1,4}/g)?.join('-') ?? networkId;
}

export function bytesToStandardBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

export function base64UrlToStandardBase64(value: string): string {
  return bytesToBase64(base64UrlToBytes(value));
}

export { bytesToBase64Url, bytesToHex };
