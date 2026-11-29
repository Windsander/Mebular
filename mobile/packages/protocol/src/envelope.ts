// E2E envelope seal/open. See docs/MOBILE_CONTRACT.md §5.

import { canonicalBytes, canonicalJson } from './canonical.js';
import {
  ENVELOPE_KDF_LABEL,
  aesGcmDecrypt,
  aesGcmEncrypt,
  deriveP256,
  generateP256EcdhKeyPair,
  hkdf,
  signP256,
  verifyEd25519,
  verifyP256,
} from './crypto.js';
import { MobileError } from './errors.js';
import { base64UrlToBytes, bytesToBase64Url, randomBytes, sha256, utf8, uuidv4 } from './encoding.js';
import type { Envelope, EnvelopeEncryption, EnvelopeKind, PartyRef } from './types.js';

export interface EnvelopeSigner {
  alg: 'P256-SHA256' | 'Ed25519';
  publicKey: string;
  sign(data: Uint8Array): Promise<Uint8Array>;
}

export interface SealEnvelopeArgs {
  kind: EnvelopeKind;
  from: PartyRef;
  to: PartyRef;
  payload: unknown;
  networkId: string;
  signer: EnvelopeSigner;
  seq?: number;
  now?: number;
  auth?: { grant: import('./types.js').ControllerGrant };
  id?: string;
  nonce?: Uint8Array;
}

export interface OpenEnvelopeOptions {
  recipientEncPrivateKey: CryptoKey;
  networkId: string;
  recipientId?: string;
  now?: number;
  maxSkewMs?: number;
  seenNonces?: Set<string>;
  verifySender?: (envelope: Envelope) => boolean | Promise<boolean>;
}

export interface OpenedEnvelope<T = unknown> {
  envelope: Envelope;
  payload: T;
}

function envelopeHeader(envelope: Omit<Envelope, 'ciphertext' | 'auth' | 'sigAlg' | 'sig'>): Record<string, unknown> {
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

export async function sealEnvelope(args: SealEnvelopeArgs): Promise<Envelope> {
  if (args.from.signPublicKey !== args.signer.publicKey) {
    throw new MobileError('AUTH_INVALID', 'signer public key does not match from.signPublicKey');
  }
  const ephemeral = await generateP256EcdhKeyPair();
  const shared = await deriveP256(ephemeral.privateKey, args.to.encPublicKey);
  const salt = await sha256(utf8(`${ENVELOPE_KDF_LABEL}|${args.networkId}`));
  const info = utf8(`${ENVELOPE_KDF_LABEL}|${args.kind}|${args.from.id}|${args.to.id}`);
  const key = await hkdf(shared, salt, info, 32);

  const iv = randomBytes(12);
  const enc: EnvelopeEncryption = {
    alg: 'P256-HKDF-SHA256-A256GCM',
    epk: ephemeral.publicKey,
    iv: bytesToBase64Url(iv),
    tag: '',
  };
  const header = {
    v: 1 as const,
    id: args.id ?? uuidv4(),
    kind: args.kind,
    from: args.from,
    to: args.to,
    seq: args.seq ?? 1,
    ts: args.now ?? Date.now(),
    nonce: bytesToBase64Url(args.nonce ?? randomBytes(16)),
    enc,
  };
  const aad = canonicalBytes(envelopeHeader(header));
  const plaintext = canonicalBytes(args.payload);
  const encrypted = await aesGcmEncrypt(key, iv, plaintext, aad);
  enc.tag = bytesToBase64Url(encrypted.tag);

  const unsigned = {
    ...header,
    ciphertext: bytesToBase64Url(encrypted.ciphertext),
    ...(args.auth !== undefined ? { auth: args.auth } : {}),
    sigAlg: args.signer.alg,
  };
  const signature = await args.signer.sign(canonicalBytes(unsigned));
  return { ...unsigned, sig: bytesToBase64Url(signature) };
}

export async function openEnvelope<T = unknown>(
  envelope: Envelope,
  options: OpenEnvelopeOptions,
): Promise<OpenedEnvelope<T>> {
  if (envelope.v !== 1) throw new MobileError('VERSION_UNSUPPORTED', 'unsupported envelope version');
  if (options.recipientId !== undefined && envelope.to.id !== options.recipientId) {
    throw new MobileError('AUTH_INVALID', 'envelope recipient mismatch');
  }
  const now = options.now ?? Date.now();
  const skew = options.maxSkewMs ?? 5 * 60_000;
  if (!Number.isFinite(envelope.ts) || Math.abs(now - envelope.ts) > skew) {
    throw new MobileError('REPLAY', 'envelope timestamp outside allowed window', { retryable: false });
  }
  if (options.seenNonces?.has(envelope.nonce)) {
    throw new MobileError('REPLAY', 'envelope nonce already seen');
  }

  const signature = base64UrlToBytes(envelope.sig);
  const signingBytes = canonicalBytes({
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
  });
  const signatureOk = envelope.sigAlg === 'Ed25519'
    ? await verifyEd25519(envelope.from.signPublicKey, signature, signingBytes)
    : envelope.sigAlg === 'P256-SHA256'
      ? await verifyP256(envelope.from.signPublicKey, signature, signingBytes)
      : false;
  if (!signatureOk) throw new MobileError('AUTH_INVALID', 'envelope signature invalid');
  if (options.verifySender !== undefined && !(await options.verifySender(envelope))) {
    throw new MobileError('AUTH_INVALID', 'envelope sender rejected');
  }

  const ephemeralPublicKey = envelope.enc.epk;
  const shared = await deriveP256(options.recipientEncPrivateKey, ephemeralPublicKey);
  const salt = await sha256(utf8(`${ENVELOPE_KDF_LABEL}|${options.networkId}`));
  const info = utf8(`${ENVELOPE_KDF_LABEL}|${envelope.kind}|${envelope.from.id}|${envelope.to.id}`);
  const key = await hkdf(shared, salt, info, 32);
  const aad = canonicalBytes(envelopeHeader(envelope));
  const plaintext = await aesGcmDecrypt(
    key,
    base64UrlToBytes(envelope.enc.iv),
    base64UrlToBytes(envelope.ciphertext),
    base64UrlToBytes(envelope.enc.tag),
    aad,
  );
  const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as T;
  if (options.seenNonces !== undefined) options.seenNonces.add(envelope.nonce);
  return { envelope, payload: parsed };
}

export function envelopeAad(envelope: Envelope): string {
  return canonicalJson(envelopeHeader(envelope));
}
