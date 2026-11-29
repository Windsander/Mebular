import { gcm } from '@noble/ciphers/aes.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { p256 } from '@noble/curves/nist.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalBytes,
  hexToBytes,
  type Envelope,
  type EnvelopeEncryption,
  type EnvelopeKind,
  type PartyRef,
} from '@mebular/mobile-protocol';

import { AppError } from '../core/errors';
import { randomBytes, uuidv4 } from '../core/ids';
import { utf8 } from '../core/hash';
import type { Clock, RandomSource } from '../core/types';

export const ENVELOPE_KDF_LABEL = 'mebular-mobile-envelope-v1';
const MAX_SKEW_MS = 5 * 60_000;

export interface EnvelopeSigner {
  publicKey: string;
  sign(data: Uint8Array): Promise<Uint8Array>;
}

export interface EnvelopeEcdh {
  ecdh(peerPublicKey: string): Promise<Uint8Array>;
}

export interface SealArguments {
  kind: EnvelopeKind;
  from: PartyRef;
  to: PartyRef;
  payload: unknown;
  networkId: string;
  signer: EnvelopeSigner;
  clock: Clock;
  random: RandomSource;
  seq: number;
  auth?: { grant: import('@mebular/mobile-protocol').ControllerGrant };
  id?: string;
  nonce?: Uint8Array;
}

export interface OpenArguments {
  /** R1 H-03: match the complete recipient PartyRef, not only the id. */
  recipient?: PartyRef;
  recipientId?: string;
  networkId: string;
  ecdh: EnvelopeEcdh;
  clock: Clock;
  maxSkewMs?: number;
  seenNonces?: Set<string>;
  verifySender?: (envelope: Envelope) => boolean | Promise<boolean>;
}

export interface OpenedEnvelope<T = unknown> {
  envelope: Envelope;
  payload: T;
}

function headerWithoutTag(
  envelope: Pick<Envelope, 'v' | 'id' | 'kind' | 'from' | 'to' | 'seq' | 'ts' | 'nonce'> & {
    enc: Pick<EnvelopeEncryption, 'alg' | 'epk' | 'iv'>;
  },
): Record<string, unknown> {
  return {
    v: envelope.v,
    id: envelope.id,
    kind: envelope.kind,
    from: envelope.from,
    to: envelope.to,
    seq: envelope.seq,
    ts: envelope.ts,
    nonce: envelope.nonce,
    enc: {
      alg: envelope.enc.alg,
      epk: envelope.enc.epk,
      iv: envelope.enc.iv,
    },
  };
}

function signingValue(envelope: Envelope): Record<string, unknown> {
  return {
    v: envelope.v,
    id: envelope.id,
    kind: envelope.kind,
    from: envelope.from,
    to: envelope.to,
    seq: envelope.seq,
    ts: envelope.ts,
    nonce: envelope.nonce,
    enc: envelope.enc,
    ciphertext: envelope.ciphertext,
    ...(envelope.auth !== undefined ? { auth: envelope.auth } : {}),
    sigAlg: envelope.sigAlg,
  };
}

function ecdhSecret(shared: Uint8Array): Uint8Array {
  // P-256 ECDH x-coordinate. Noble's uncompressed form starts with 0x04.
  if (shared.length === 32) return shared;
  if (shared.length === 65 && shared[0] === 0x04) return shared.slice(1);
  if (shared.length === 33) return shared.slice(1);
  throw new AppError('AUTH_INVALID', 'Unexpected ECDH shared secret length');
}

async function deriveKey(
  shared: Uint8Array,
  networkId: string,
  kind: EnvelopeKind,
  fromId: string,
  toId: string,
): Promise<Uint8Array> {
  const salt = sha256(utf8(`${ENVELOPE_KDF_LABEL}|${networkId}`));
  const info = utf8(`${ENVELOPE_KDF_LABEL}|${kind}|${fromId}|${toId}`);
  return hkdf(sha256, shared, salt, info, 32);
}

export async function sealEnvelope(args: SealArguments): Promise<Envelope> {
  if (args.from.signPublicKey !== args.signer.publicKey) {
    throw new AppError('AUTH_INVALID', 'Signer public key does not match sender');
  }
  const recipientKey = base64UrlToBytes(args.to.encPublicKey);
  if (recipientKey.length !== 65 || recipientKey[0] !== 0x04) {
    throw new AppError('AUTH_INVALID', 'Recipient encryption key is not a P-256 key');
  }

  const ephemeralSecret = p256.utils.randomSecretKey(randomBytes(args.random, 32));
  const ephemeralPublicKey = p256.getPublicKey(ephemeralSecret, false);
  const shared = ecdhSecret(
    p256.getSharedSecret(ephemeralSecret, recipientKey, false),
  );
  const key = await deriveKey(shared, args.networkId, args.kind, args.from.id, args.to.id);

  const iv = randomBytes(args.random, 12);
  const enc: EnvelopeEncryption = {
    alg: 'P256-HKDF-SHA256-A256GCM',
    epk: bytesToBase64Url(ephemeralPublicKey),
    iv: bytesToBase64Url(iv),
    tag: '',
  };
  const header = {
    v: 1 as const,
    id: args.id ?? uuidv4(args.random),
    kind: args.kind,
    from: args.from,
    to: args.to,
    seq: args.seq,
    ts: args.clock.now(),
    nonce: bytesToBase64Url(args.nonce ?? randomBytes(args.random, 16)),
    enc,
  };
  const aad = canonicalBytes(headerWithoutTag(header));
  const plaintext = canonicalBytes(args.payload);
  const sealed = gcm(key, iv, aad).encrypt(plaintext);
  enc.tag = bytesToBase64Url(sealed.slice(-16));

  const unsigned = {
    ...header,
    ciphertext: bytesToBase64Url(sealed.slice(0, -16)),
    ...(args.auth !== undefined ? { auth: args.auth } : {}),
    sigAlg: 'P256-SHA256' as const,
  };
  const signature = await args.signer.sign(canonicalBytes(unsigned));
  if (signature.length !== 64) {
    throw new AppError('AUTH_INVALID', 'P-256 signature must be 64 raw bytes');
  }
  return { ...unsigned, sig: bytesToBase64Url(signature) };
}

export async function openEnvelope<T = unknown>(
  envelope: Envelope,
  args: OpenArguments,
): Promise<OpenedEnvelope<T>> {
  if (envelope.v !== 1) throw new AppError('VERSION_UNSUPPORTED', 'Unsupported envelope version');
  if (args.recipient !== undefined) {
    if (
      envelope.to.role !== args.recipient.role ||
      envelope.to.id !== args.recipient.id ||
      envelope.to.signPublicKey !== args.recipient.signPublicKey ||
      envelope.to.encPublicKey !== args.recipient.encPublicKey
    ) {
      throw new AppError('AUTH_INVALID', 'Envelope recipient does not match this controller');
    }
  } else if (args.recipientId !== undefined && envelope.to.id !== args.recipientId) {
    throw new AppError('AUTH_INVALID', 'Envelope recipient mismatch');
  }
  const now = args.clock.now();
  if (!Number.isFinite(envelope.ts) || Math.abs(now - envelope.ts) > (args.maxSkewMs ?? MAX_SKEW_MS)) {
    throw new AppError('REPLAY', 'Envelope timestamp outside the allowed window');
  }
  if (args.seenNonces?.has(envelope.nonce)) {
    throw new AppError('REPLAY', 'Envelope nonce already seen');
  }
  if (!Number.isSafeInteger(envelope.seq) || envelope.seq < 0) {
    throw new AppError('BAD_REQUEST', 'Envelope sequence is invalid');
  }

  const signingBytes = canonicalBytes(signingValue(envelope));
  const signature = base64UrlToBytes(envelope.sig);
  const signatureValid =
    envelope.sigAlg === 'P256-SHA256'
      ? p256.verify(signature, signingBytes, base64UrlToBytes(envelope.from.signPublicKey), {
          prehash: true,
          // WebCrypto and platform ECDSA both emit high-S signatures sometimes.
          lowS: false,
        })
      : envelope.sigAlg === 'Ed25519'
        ? ed25519.verify(signature, signingBytes, hexToBytes(envelope.from.signPublicKey))
        : false;
  if (!signatureValid) throw new AppError('AUTH_INVALID', 'Envelope signature invalid');
  if (args.verifySender !== undefined && !(await args.verifySender(envelope))) {
    throw new AppError('AUTH_INVALID', 'Envelope sender rejected');
  }

  const shared = ecdhSecret(await args.ecdh.ecdh(envelope.enc.epk));
  const key = await deriveKey(shared, args.networkId, envelope.kind, envelope.from.id, envelope.to.id);
  const aad = canonicalBytes(headerWithoutTag(envelope));
  let plaintext: Uint8Array;
  try {
    plaintext = gcm(
      key,
      base64UrlToBytes(envelope.enc.iv),
      aad,
    ).decrypt(concat(base64UrlToBytes(envelope.ciphertext), base64UrlToBytes(envelope.enc.tag)));
  } catch {
    throw new AppError('AUTH_INVALID', 'Envelope authentication failed');
  }
  let payload: T;
  try {
    payload = JSON.parse(new TextDecoder().decode(plaintext)) as T;
  } catch {
    throw new AppError('BAD_REQUEST', 'Envelope payload is not valid JSON');
  }
  args.seenNonces?.add(envelope.nonce);
  return { envelope, payload };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const output = new Uint8Array(a.length + b.length);
  output.set(a, 0);
  output.set(b, a.length);
  return output;
}
