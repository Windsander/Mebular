import { gcm } from '@noble/ciphers/aes.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { p256 } from '@noble/curves/nist.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  assertEd25519PublicKeyHex,
  assertP256PublicKey,
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalBytes,
  hexToBytes,
  validateEnvelopePayload,
  type Envelope,
  type EnvelopeEncryption,
  type EnvelopeKind,
  type PartyRef,
  type PartyRole,
} from '@mebular/mobile-protocol';

import { AppError } from '../core/errors';
import { randomBytes, uuidv4 } from '../core/ids';
import { sha256Hex, utf8 } from '../core/hash';
import type { Clock, RandomSource } from '../core/types';

export const ENVELOPE_KDF_LABEL = 'mebular-mobile-envelope-v1';
const MAX_SKEW_MS = 5 * 60_000;

const KNOWN_FIELDS = new Set([
  'v', 'id', 'kind', 'from', 'to', 'seq', 'ts', 'nonce', 'enc', 'ciphertext', 'auth', 'sigAlg', 'sig',
]);

const DIRECTIONS: Record<EnvelopeKind, ReadonlyArray<readonly [PartyRole, PartyRole]>> = {
  'pair.request': [['controller', 'mas']],
  'pair.response': [['mas', 'controller']],
  'session.hello': [['controller', 'mas'], ['mas', 'controller']],
  'session.ack': [['controller', 'mas'], ['mas', 'controller']],
  'access.request': [['controller', 'mas']],
  'access.granted': [['mas', 'device']],
  'access.denied': [['mas', 'device']],
  'access.list': [['controller', 'mas']],
  'access.list.response': [['mas', 'controller']],
  'access.status': [['mas', 'controller']],
  'task.submit': [['controller', 'mas']],
  'task.accepted': [['mas', 'controller']],
  'task.update': [['mas', 'controller']],
  'task.result': [['mas', 'controller']],
  'task.list': [['controller', 'mas']],
  'task.list.response': [['mas', 'controller']],
  'task.cancel': [['controller', 'mas']],
  'task.retry': [['controller', 'mas']],
  'mas.announce': [['mas', 'controller']],
  error: [['controller', 'mas'], ['mas', 'controller'], ['mas', 'device']],
};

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
  /** Contract rev 2: match the complete local PartyRef. */
  recipientParty: PartyRef;
  networkId: string;
  ecdh: EnvelopeEcdh;
  clock: Clock;
  maxSkewMs?: number;
  seenNonces?: Set<string>;
  verifySender?: (envelope: Envelope) => boolean | Promise<boolean>;
  /** Test seam; production uses the strict per-kind schema by default. */
  validatePayload?: (payload: unknown, envelope: Envelope) => void | Promise<void>;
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
  if (shared.length === 32) return shared;
  if (shared.length === 65 && shared[0] === 0x04) return shared.slice(1, 33);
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

function sameParty(a: PartyRef, b: PartyRef): boolean {
  return (
    a.role === b.role &&
    a.id === b.id &&
    a.signPublicKey === b.signPublicKey &&
    a.encPublicKey === b.encPublicKey
  );
}

function assertParty(party: PartyRef, label: string): void {
  if (party === null || typeof party !== 'object') {
    throw new AppError('BAD_REQUEST', `${label} is required`);
  }
  for (const key of Object.keys(party)) {
    if (!['role', 'id', 'signPublicKey', 'encPublicKey'].includes(key)) {
      throw new AppError('BAD_REQUEST', `Unknown ${label} field: ${key}`);
    }
  }
  if (party.role !== 'controller' && party.role !== 'mas' && party.role !== 'device') {
    throw new AppError('BAD_REQUEST', `${label} role is invalid`);
  }
  if (typeof party.id !== 'string' || party.id.length === 0) {
    throw new AppError('BAD_REQUEST', `${label} id is required`);
  }
  try {
    if (party.role === 'device') {
      assertEd25519PublicKeyHex(party.signPublicKey, `${label}.signPublicKey`);
      if (!/^[0-9a-f]{64}$/i.test(party.id)) throw new Error('device id');
    } else {
      assertP256PublicKey(party.signPublicKey, `${label}.signPublicKey`);
      if (sha256Hex(base64UrlToBytes(party.signPublicKey)) !== party.id.toLowerCase()) {
        throw new Error('party id');
      }
    }
    assertP256PublicKey(party.encPublicKey, `${label}.encPublicKey`);
  } catch {
    throw new AppError('BAD_REQUEST', `${label} keys or id are invalid`);
  }
}

/** Strict shape validation; unknown fields/kinds are rejected before dispatch. */
export function validateEnvelopeShape(envelope: Envelope): void {
  if (envelope === null || typeof envelope !== 'object') {
    throw new AppError('BAD_REQUEST', 'Envelope is required');
  }
  for (const key of Object.keys(envelope)) {
    if (!KNOWN_FIELDS.has(key)) throw new AppError('BAD_REQUEST', `Unknown envelope field: ${key}`);
  }
  if (envelope.v !== 1) throw new AppError('VERSION_UNSUPPORTED', 'Unsupported envelope version');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(envelope.id)) {
    throw new AppError('BAD_REQUEST', 'Envelope id is not a UUID v4');
  }
  if (
    typeof envelope.kind !== 'string'
    || !Object.prototype.hasOwnProperty.call(DIRECTIONS, envelope.kind)
  ) {
    throw new AppError('VERSION_UNSUPPORTED', 'Unknown envelope kind');
  }
  if (!Number.isSafeInteger(envelope.seq) || envelope.seq <= 0) {
    throw new AppError('BAD_REQUEST', 'Envelope seq must be positive');
  }
  if (!Number.isSafeInteger(envelope.ts) || envelope.ts <= 0) {
    throw new AppError('BAD_REQUEST', 'Envelope timestamp is invalid');
  }
  try {
    if (base64UrlToBytes(envelope.nonce).length !== 16) throw new Error('nonce');
  } catch {
    throw new AppError('BAD_REQUEST', 'Envelope nonce must be 16 bytes base64url');
  }
  assertParty(envelope.from, 'from');
  assertParty(envelope.to, 'to');
  const direction = DIRECTIONS[envelope.kind];
  if (!direction.some(([from, to]) => from === envelope.from.role && to === envelope.to.role)) {
    throw new AppError('AUTH_INVALID', `${envelope.kind} direction is not allowed`);
  }
  if (envelope.auth !== undefined && (envelope.from.role !== 'controller' || envelope.to.role !== 'mas')) {
    throw new AppError('AUTH_INVALID', 'Grant is only allowed from controller to network service');
  }
  const enc = envelope.enc;
  if (enc === null || typeof enc !== 'object' || enc.alg !== 'P256-HKDF-SHA256-A256GCM') {
    throw new AppError('VERSION_UNSUPPORTED', 'Unsupported envelope encryption');
  }
  for (const key of Object.keys(enc)) {
    if (!['alg', 'epk', 'iv', 'tag'].includes(key)) {
      throw new AppError('BAD_REQUEST', `Unknown encryption field: ${key}`);
    }
  }
  try {
    assertP256PublicKey(enc.epk, 'enc.epk');
    if (base64UrlToBytes(enc.iv).length !== 12) throw new Error('iv');
    if (base64UrlToBytes(enc.tag).length !== 16) throw new Error('tag');
  } catch {
    throw new AppError('BAD_REQUEST', 'Envelope encryption header is invalid');
  }
  if (typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length === 0) {
    throw new AppError('BAD_REQUEST', 'Envelope ciphertext is required');
  }
  const expectedAlg = envelope.from.role === 'device' ? 'Ed25519' : 'P256-SHA256';
  if (envelope.sigAlg !== expectedAlg) {
    throw new AppError('AUTH_INVALID', 'Envelope signature algorithm does not match sender role');
  }
  if (typeof envelope.sig !== 'string' || envelope.sig.length === 0) {
    throw new AppError('AUTH_INVALID', 'Envelope signature is required');
  }
}

export async function sealEnvelope(args: SealArguments): Promise<Envelope> {
  if (args.from.signPublicKey !== args.signer.publicKey) {
    throw new AppError('AUTH_INVALID', 'Signer public key does not match sender');
  }
  const recipientKey = base64UrlToBytes(args.to.encPublicKey);
  if (recipientKey.length !== 65 || recipientKey[0] !== 0x04) {
    throw new AppError('AUTH_INVALID', 'Recipient encryption key is not a P-256 key');
  }

  const ephemeralSecret = p256.utils.randomSecretKey(randomBytes(args.random, 48));
  const ephemeralPublicKey = p256.getPublicKey(ephemeralSecret, false);
  const shared = ecdhSecret(p256.getSharedSecret(ephemeralSecret, recipientKey, false));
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
  const envelope: Envelope = { ...unsigned, sig: bytesToBase64Url(signature) };
  validateEnvelopeShape(envelope);
  return envelope;
}

export async function openEnvelope<T = unknown>(
  envelope: Envelope,
  args: OpenArguments,
): Promise<OpenedEnvelope<T>> {
  validateEnvelopeShape(envelope);
  if (!sameParty(envelope.to, args.recipientParty)) {
    throw new AppError('AUTH_INVALID', 'Envelope recipient does not match this controller');
  }
  const now = args.clock.now();
  if (Math.abs(now - envelope.ts) > (args.maxSkewMs ?? MAX_SKEW_MS)) {
    throw new AppError('CLOCK_SKEW', 'Envelope timestamp outside the allowed window');
  }
  if (args.seenNonces?.has(envelope.nonce)) {
    throw new AppError('REPLAY', 'Envelope nonce already seen');
  }

  const signingBytes = canonicalBytes(signingValue(envelope));
  const signature = base64UrlToBytes(envelope.sig);
  const signatureValid =
    envelope.sigAlg === 'P256-SHA256'
      ? p256.verify(signature, signingBytes, base64UrlToBytes(envelope.from.signPublicKey), {
          prehash: true,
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
  try {
    if (args.validatePayload !== undefined) await args.validatePayload(payload, envelope);
    else validateEnvelopePayload(envelope.kind, payload);
  } catch {
    throw new AppError('BAD_REQUEST', 'Envelope payload does not match its kind');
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
