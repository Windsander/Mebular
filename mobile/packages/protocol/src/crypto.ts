// WebCrypto-based primitives shared by the MAS and protocol tests.
// The mobile app uses the same wire formats with hardware-backed P-256 keys via a native module.

import { base64UrlToBytes, bytesToBase64Url, bytesToHex, hexToBytes, utf8 } from './encoding.js';

export interface P256KeyPair {
  privateKey: CryptoKey;
  publicKey: string; // base64url uncompressed
}

export interface Ed25519KeyPair {
  privateKey: CryptoKey;
  publicKey: string; // hex
}

async function exportRawPublicKey(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', key));
}

export async function generateP256SignKeyPair(): Promise<P256KeyPair> {
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicKey: bytesToBase64Url(await exportRawPublicKey(pair.publicKey)) };
}

export async function generateP256EcdhKeyPair(): Promise<P256KeyPair> {
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicKey: bytesToBase64Url(await exportRawPublicKey(pair.publicKey)) };
}

export async function generateEd25519KeyPair(): Promise<Ed25519KeyPair> {
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicKey: bytesToHex(await exportRawPublicKey(pair.publicKey)) };
}

export async function importP256SignPublicKey(publicKey: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'raw',
    base64UrlToBytes(publicKey) as BufferSource,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
}

export async function importP256EcdhPublicKey(publicKey: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'raw',
    base64UrlToBytes(publicKey) as BufferSource,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
}

export async function importEd25519PublicKey(publicKeyHex: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'raw',
    hexToBytes(publicKeyHex) as BufferSource,
    { name: 'Ed25519' },
    false,
    ['verify'],
  );
}

export async function signP256(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const signature = await globalThis.crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    data as BufferSource,
  );
  return new Uint8Array(signature);
}

export async function verifyP256(publicKey: string, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  try {
    const key = await importP256SignPublicKey(publicKey);
    return await globalThis.crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      signature as BufferSource,
      data as BufferSource,
    );
  } catch {
    return false;
  }
}

export async function signEd25519(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const signature = await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, privateKey, data as BufferSource);
  return new Uint8Array(signature);
}

export async function verifyEd25519(publicKeyHex: string, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  try {
    const key = await importEd25519PublicKey(publicKeyHex);
    return await globalThis.crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      signature as BufferSource,
      data as BufferSource,
    );
  } catch {
    return false;
  }
}

export async function deriveP256(privateKey: CryptoKey, peerPublicKey: string): Promise<Uint8Array> {
  const peer = await importP256EcdhPublicKey(peerPublicKey);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: 'ECDH', public: peer },
    privateKey,
    256,
  );
  return new Uint8Array(bits);
}

export async function hkdf(
  sharedSecret: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length = 32,
): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey('raw', sharedSecret as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export interface AeadResult {
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

export async function aesGcmEncrypt(
  keyBytes: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<AeadResult> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );
  const encrypted = new Uint8Array(await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
    key,
    plaintext as BufferSource,
  ));
  return { ciphertext: encrypted.slice(0, -16), tag: encrypted.slice(-16) };
}

export async function aesGcmDecrypt(
  keyBytes: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.length);
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
    key,
    combined as BufferSource,
  );
  return new Uint8Array(plaintext);
}

// Standard base64 (device certificate signatures use base64, not base64url).
export function base64ToBytes(value: string): Uint8Array {
  const normalized = value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return base64UrlToBytes(normalized);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const encoded = bytesToBase64Url(bytes).replace(/-/g, '+').replace(/_/g, '/');
  return encoded + '='.repeat((4 - (encoded.length % 4)) % 4);
}

export const ENVELOPE_KDF_LABEL = 'mebular-mobile-envelope-v1';

/** Salt input for the envelope KDF: sha256(label || '|' || networkId). */
export function envelopeSalt(networkId: string): Uint8Array {
  return utf8(`${ENVELOPE_KDF_LABEL}|${networkId}`);
}
