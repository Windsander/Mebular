import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  sha256Hex,
  signP256,
  type PartyRef,
} from '@mebular/mobile-protocol';
import { ensurePrivateDir, readJsonFile, writeJsonFileAtomic } from './fsutil.js';
import type { MasConfig } from './config.js';

export interface NetworkIdentity {
  id: string;
  name: string;
  /** base64url Ed25519 public key. */
  masterPublicKey: string;
  /** Display form: 8 groups of 4 hex chars. */
  fingerprint: string;
}

export interface MasIdentity {
  id: string;
  signPublicKey: string;
  encPublicKey: string;
  signingKey: CryptoKey;
  encryptionKey: CryptoKey;
}

export function isP256PublicKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const bytes = base64UrlToBytes(value);
    return bytes.length === 65 && bytes[0] === 0x04;
  } catch {
    return false;
  }
}

export function assertP256PublicKey(value: unknown, label: string): string {
  if (!isP256PublicKey(value)) throw new Error(`${label} must be an uncompressed P-256 public key`);
  return value;
}

/** Normalize a standard-base64 or base64url 32-byte Ed25519 key. */
function normalizeMasterPublicKey(value: string): string {
  const raw = value.trim();
  let bytes: Uint8Array;
  if (/^[A-Za-z0-9_-]+$/.test(raw) && !raw.includes('+') && !raw.includes('/')) {
    bytes = base64UrlToBytes(raw);
  } else {
    bytes = new Uint8Array(Buffer.from(raw, 'base64'));
  }
  if (bytes.length !== 32) throw new Error('master public key must be 32 bytes');
  return bytesToBase64Url(bytes);
}

export function networkFingerprint(networkId: string): string {
  if (!/^[0-9a-f]{64}$/i.test(networkId)) throw new Error('network id must be 64 hex chars');
  const short = networkId.toLowerCase().slice(0, 32);
  return short.match(/.{4}/g)!.join('-');
}

async function readPublicKeyFile(path: string): Promise<string | null> {
  const parsed = await readJsonFile<{ publicKey?: unknown }>(path);
  if (parsed === null || typeof parsed.publicKey !== 'string') return null;
  return normalizeMasterPublicKey(parsed.publicKey);
}

interface DaemonNetworkInfo {
  config(): Promise<{ config?: Record<string, unknown> }>;
  overview(): Promise<Record<string, unknown> | null>;
}

function candidatePublicKeyFiles(config: MasConfig): string[] {
  const candidates: string[] = [];
  if (config.daemon.masterPublicKeyFile !== undefined) candidates.push(config.daemon.masterPublicKeyFile);
  if (config.daemon.home !== undefined) {
    candidates.push(join(config.daemon.home, 'user-master-key.json'));
    candidates.push(join(config.daemon.home, 'master-key.json'));
  }
  return [...new Set(candidates)];
}

async function publicKeyFromFiles(config: MasConfig): Promise<string | null> {
  for (const file of candidatePublicKeyFiles(config)) {
    const key = await readPublicKeyFile(file).catch(() => null);
    if (key !== null) return key;
  }
  return null;
}

async function publicKeyFromDaemon(config: MasConfig, daemon: DaemonNetworkInfo): Promise<string | null> {
  const local = await publicKeyFromFiles(config);
  if (local !== null) return local;
  // The daemon exposes its config read-only; only the public key file path is used.
  try {
    const view = await daemon.config();
    const encryption = (view.config?.encryption ?? {}) as Record<string, unknown>;
    const candidate = typeof encryption.userMasterPublicKeyFile === 'string'
      ? encryption.userMasterPublicKeyFile
      : typeof encryption.keyFile === 'string'
        ? encryption.keyFile
        : undefined;
    if (candidate !== undefined && config.daemon.home !== undefined) {
      const key = await readPublicKeyFile(join(config.daemon.home, candidate)).catch(() => null);
      if (key !== null) return key;
    }
  } catch {
    // fall through to the explicit configuration error below
  }
  return null;
}

/**
 * Resolve the network trust root. The MAS never reads the master private key:
 * it only accepts an explicit public key or the public-only key file produced by
 * the daemon (`user-master-key.json` contains the private half for a root device;
 * we intentionally extract `publicKey` only and never persist the private half).
 */
export async function resolveNetworkIdentity(
  config: MasConfig,
  daemon?: DaemonNetworkInfo,
): Promise<NetworkIdentity> {
  let masterPublicKey = config.network.masterPublicKey !== undefined
    ? normalizeMasterPublicKey(config.network.masterPublicKey)
    : null;
  let name = config.network.name;

  if (masterPublicKey === null) {
    masterPublicKey = await publicKeyFromFiles(config);
  }
  if (masterPublicKey === null && daemon !== undefined) {
    masterPublicKey = await publicKeyFromDaemon(config, daemon);
  }
  if (masterPublicKey === null) {
    throw new Error(
      'network master public key is unavailable: configure network.masterPublicKey, daemon.masterPublicKeyFile, or daemon.home',
    );
  }
  const derivedId = await sha256Hex(base64UrlToBytes(masterPublicKey));
  const networkId = (config.network.id ?? derivedId).toLowerCase();
  if (networkId !== derivedId) throw new Error('configured network.id does not match the master public key');
  if (name === undefined && daemon !== undefined) {
    try {
      const overview = await daemon.overview();
      const cloud = (overview?.cloud ?? null) as Record<string, unknown> | null;
      if (cloud !== null && typeof cloud.name === 'string' && cloud.name.trim() !== '') name = cloud.name.trim();
    } catch {
      // informational only
    }
  }
  return {
    id: derivedId,
    name: name ?? 'Mebular Network',
    masterPublicKey,
    fingerprint: networkFingerprint(derivedId),
  };
}

interface StoredMasIdentity {
  v: 1;
  sign: { publicKey: string; privateKey: JsonWebKey };
  enc: { publicKey: string; privateKey: JsonWebKey };
  createdAt: number;
}

async function importSigningKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
}

async function importEncryptionKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
}

/** Load or create the MAS transport key pair. Private material stays in 0600 state. */
export async function loadOrCreateMasIdentity(stateDir: string): Promise<MasIdentity> {
  await ensurePrivateDir(stateDir);
  const path = join(stateDir, 'mas-identity.json');
  const stored = await readJsonFile<StoredMasIdentity>(path);
  if (stored !== null) {
    if (stored.v !== 1 || !isP256PublicKey(stored.sign?.publicKey) || !isP256PublicKey(stored.enc?.publicKey)) {
      throw new Error('mas-identity.json is invalid');
    }
    return {
      id: await sha256Hex(base64UrlToBytes(stored.sign.publicKey)),
      signPublicKey: stored.sign.publicKey,
      encPublicKey: stored.enc.publicKey,
      signingKey: await importSigningKey(stored.sign.privateKey),
      encryptionKey: await importEncryptionKey(stored.enc.privateKey),
    };
  }

  const sign = await generateP256SignKeyPair();
  const enc = await generateP256EcdhKeyPair();
  const signJwk = await globalThis.crypto.subtle.exportKey('jwk', sign.privateKey);
  const encJwk = await globalThis.crypto.subtle.exportKey('jwk', enc.privateKey);
  const record: StoredMasIdentity = {
    v: 1,
    sign: { publicKey: sign.publicKey, privateKey: signJwk },
    enc: { publicKey: enc.publicKey, privateKey: encJwk },
    createdAt: Date.now(),
  };
  await writeJsonFileAtomic(path, record, 0o600);
  await chmod(path, 0o600).catch(() => undefined);
  return {
    id: await sha256Hex(base64UrlToBytes(sign.publicKey)),
    signPublicKey: sign.publicKey,
    encPublicKey: enc.publicKey,
    signingKey: sign.privateKey,
    encryptionKey: enc.privateKey,
  };
}

export function masParty(identity: MasIdentity): PartyRef {
  return {
    role: 'mas',
    id: identity.id,
    signPublicKey: identity.signPublicKey,
    encPublicKey: identity.encPublicKey,
  };
}

export function masSigner(identity: MasIdentity): {
  alg: 'P256-SHA256';
  publicKey: string;
  sign(data: Uint8Array): Promise<Uint8Array>;
} {
  return {
    alg: 'P256-SHA256',
    publicKey: identity.signPublicKey,
    sign: (data) => signP256(identity.signingKey, data),
  };
}

/** Read-only key fingerprint for health output (never the key itself). */
export async function identityFingerprint(publicKey: string): Promise<string> {
  return (await sha256Hex(base64UrlToBytes(publicKey))).slice(0, 16);
}
