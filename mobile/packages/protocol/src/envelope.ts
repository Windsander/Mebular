// E2E envelope seal/open. See docs/MOBILE_CONTRACT.md §5.

import { canonicalBytes, canonicalJson } from './canonical.js';
import {
  ENVELOPE_KDF_LABEL,
  aesGcmDecrypt,
  aesGcmEncrypt,
  deriveP256,
  envelopeSalt,
  generateP256EcdhKeyPair,
  hkdf,
  signP256,
  verifyEd25519,
  verifyP256,
} from './crypto.js';
import { MobileError } from './errors.js';
import { base64UrlToBytes, bytesToBase64Url, randomBytes, sha256, utf8, uuidv4, assertUuid } from './encoding.js';
import { validateEnvelopePayload } from './payload.js';
import type { Envelope, EnvelopeEncryption, EnvelopeKind, PartyRef, PartyRole } from './types.js';
import type { EnvelopeReplayGuard } from './replay.js';
import {
  assertEd25519PublicKeyHex,
  assertP256PublicKey,
  assertPartyId,
  assertSafeTimestamp,
} from './validation.js';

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
  /** Preferred strict check: the full local PartyRef (role/id/sign/enc keys). */
  recipientParty?: PartyRef;
  /** Legacy fallback; use recipientParty in production. */
  recipientId?: string;
  now?: number;
  maxSkewMs?: number;
  seenNonces?: Set<string>;
  /** Sender-scoped atomic nonce/seq guard; preferred over seenNonces in production. */
  replayGuard?: EnvelopeReplayGuard;
  verifySender?: (envelope: Envelope) => boolean | Promise<boolean>;
  /**
   * Optional payload check after decrypt/parse and before the replay
   * reservation is committed. Throwing releases the nonce/seq reservation.
   * When omitted, the strict per-kind schema from validateEnvelopePayload runs.
   */
  validatePayload?: (payload: unknown, envelope: Envelope) => void | Promise<void>;
}

export interface OpenedEnvelope<T = unknown> {
  envelope: Envelope;
  payload: T;
}

const KNOWN_FIELDS = new Set([
  'v', 'id', 'kind', 'from', 'to', 'seq', 'ts', 'nonce', 'enc', 'ciphertext', 'auth', 'sigAlg', 'sig',
]);
const PARTY_FIELDS = new Set(['role', 'id', 'signPublicKey', 'encPublicKey']);
const ENCRYPTION_FIELDS = new Set(['alg', 'epk', 'iv', 'tag']);
const AUTH_FIELDS = new Set(['grant']);

function assertKnownFields(value: unknown, allowed: ReadonlySet<string>, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MobileError('BAD_REQUEST', `${label} is required`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new MobileError('BAD_REQUEST', `unknown ${label} field: ${key}`);
  }
}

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

async function validateParty(party: PartyRef, label: string): Promise<void> {
  assertKnownFields(party, PARTY_FIELDS, label);
  if (party.role !== 'controller' && party.role !== 'mas' && party.role !== 'device') {
    throw new MobileError('BAD_REQUEST', `${label}.role is invalid`);
  }
  if (typeof party.id !== 'string' || party.id.length === 0) throw new MobileError('BAD_REQUEST', `${label}.id is required`);
  if (typeof party.signPublicKey !== 'string' || typeof party.encPublicKey !== 'string') {
    throw new MobileError('BAD_REQUEST', `${label} keys are required`);
  }
  if (party.role === 'device') {
    assertEd25519PublicKeyHex(party.signPublicKey, `${label}.signPublicKey`);
    if (!/^[0-9a-f]{64}$/i.test(party.id)) throw new MobileError('BAD_REQUEST', `${label}.id must be a device hash`);
  } else {
    assertP256PublicKey(party.signPublicKey, `${label}.signPublicKey`);
    await assertPartyId(party.id, party.signPublicKey, label);
  }
  assertP256PublicKey(party.encPublicKey, `${label}.encPublicKey`);
}

function validateEncryption(enc: EnvelopeEncryption): void {
  assertKnownFields(enc, ENCRYPTION_FIELDS, 'enc');
  if (enc.alg !== 'P256-HKDF-SHA256-A256GCM') throw new MobileError('VERSION_UNSUPPORTED', 'unsupported envelope encryption');
  assertP256PublicKey(enc.epk, 'enc.epk');
  try {
    if (base64UrlToBytes(enc.iv).length !== 12) throw new Error('iv');
    if (base64UrlToBytes(enc.tag).length !== 16) throw new Error('tag');
  } catch {
    throw new MobileError('BAD_REQUEST', 'enc.iv/tag must be base64url 12/16 bytes');
  }
  if (typeof enc.tag !== 'string' || enc.tag.length === 0) throw new MobileError('BAD_REQUEST', 'enc.tag is required');
}

export async function validateEnvelopeShape(envelope: Envelope): Promise<void> {
  if (envelope === null || typeof envelope !== 'object') throw new MobileError('BAD_REQUEST', 'envelope is required');
  for (const key of Object.keys(envelope)) {
    if (!KNOWN_FIELDS.has(key)) throw new MobileError('BAD_REQUEST', `unknown envelope field: ${key}`);
  }
  if (envelope.v !== 1) throw new MobileError('VERSION_UNSUPPORTED', 'unsupported envelope version');
  assertUuid(envelope.id, 'envelope.id');
  // Use an own-property check: `kind in DIRECTIONS` also matches prototype
  // members such as toString/__proto__/constructor and would hand a function
  // to the direction check instead of rejecting the kind.
  if (typeof envelope.kind !== 'string'
    || !Object.prototype.hasOwnProperty.call(DIRECTIONS, envelope.kind)) {
    throw new MobileError('VERSION_UNSUPPORTED', 'unknown envelope kind');
  }
  if (!Number.isSafeInteger(envelope.seq) || envelope.seq <= 0) throw new MobileError('BAD_REQUEST', 'envelope.seq must be positive');
  assertSafeTimestamp(envelope.ts, 'envelope.ts');
  try {
    if (base64UrlToBytes(envelope.nonce).length !== 16) throw new Error('nonce');
  } catch {
    throw new MobileError('BAD_REQUEST', 'envelope.nonce must be 16 bytes base64url');
  }
  await validateParty(envelope.from, 'from');
  await validateParty(envelope.to, 'to');
  const direction = DIRECTIONS[envelope.kind];
  if (!direction.some(([from, to]) => from === envelope.from.role && to === envelope.to.role)) {
    throw new MobileError('AUTH_INVALID', `${envelope.kind} direction is not allowed`);
  }
  if (envelope.auth !== undefined) {
    assertKnownFields(envelope.auth, AUTH_FIELDS, 'auth');
    if (envelope.auth.grant === undefined || envelope.auth.grant === null
      || typeof envelope.auth.grant !== 'object' || Array.isArray(envelope.auth.grant)) {
      throw new MobileError('BAD_REQUEST', 'auth.grant is required');
    }
    if (envelope.from.role !== 'controller' || envelope.to.role !== 'mas') {
      throw new MobileError('AUTH_INVALID', 'auth grant is only allowed from controller to MAS');
    }
  }
  validateEncryption(envelope.enc);
  if (typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length === 0) {
    throw new MobileError('BAD_REQUEST', 'ciphertext is required');
  }
  const expectedAlg = envelope.from.role === 'device' ? 'Ed25519' : 'P256-SHA256';
  if (envelope.sigAlg !== expectedAlg) throw new MobileError('AUTH_INVALID', 'sigAlg does not match sender role');
  if (typeof envelope.sig !== 'string' || envelope.sig.length === 0) throw new MobileError('AUTH_INVALID', 'signature is required');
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

function signingBytes(envelope: Envelope): Uint8Array {
  const { sig: _sig, ...unsigned } = envelope;
  return canonicalBytes(unsigned);
}

function sameParty(a: PartyRef, b: PartyRef): boolean {
  return a.role === b.role && a.id === b.id && a.signPublicKey === b.signPublicKey && a.encPublicKey === b.encPublicKey;
}

export async function sealEnvelope(args: SealEnvelopeArgs): Promise<Envelope> {
  if (args.from.signPublicKey !== args.signer.publicKey) {
    throw new MobileError('AUTH_INVALID', 'signer public key does not match from.signPublicKey');
  }
  if (args.seq === undefined || !Number.isSafeInteger(args.seq) || args.seq <= 0) {
    throw new MobileError('BAD_REQUEST', 'sealEnvelope requires an explicit positive seq');
  }
  const ephemeral = await generateP256EcdhKeyPair();
  const shared = await deriveP256(ephemeral.privateKey, args.to.encPublicKey);
  const salt = await sha256(envelopeSalt(args.networkId));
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
    seq: args.seq,
    ts: args.now ?? Date.now(),
    nonce: bytesToBase64Url(args.nonce ?? randomBytes(16)),
    enc,
  };
  const aad = canonicalBytes(envelopeHeader(header));
  const plaintext = canonicalBytes(args.payload);
  const encrypted = await aesGcmEncrypt(key, iv, plaintext, aad);
  enc.tag = bytesToBase64Url(encrypted.tag);

  const unsigned: Omit<Envelope, 'sig'> = {
    ...header,
    ciphertext: bytesToBase64Url(encrypted.ciphertext),
    ...(args.auth !== undefined ? { auth: args.auth } : {}),
    sigAlg: args.signer.alg,
  };
  const signature = await args.signer.sign(canonicalBytes(unsigned));
  const envelope: Envelope = { ...unsigned, sig: bytesToBase64Url(signature) };
  await validateEnvelopeShape(envelope);
  return envelope;
}

export async function openEnvelope<T = unknown>(
  envelope: Envelope,
  options: OpenEnvelopeOptions,
): Promise<OpenedEnvelope<T>> {
  await validateEnvelopeShape(envelope);
  if (options.recipientParty === undefined && options.recipientId === undefined) {
    throw new MobileError('AUTH_INVALID', 'recipientParty or recipientId is required');
  }
  if (options.recipientParty !== undefined) {
    if (!sameParty(envelope.to, options.recipientParty)) {
      throw new MobileError('AUTH_INVALID', 'envelope recipient mismatch');
    }
  } else if (options.recipientId !== undefined && envelope.to.id !== options.recipientId) {
    throw new MobileError('AUTH_INVALID', 'envelope recipient mismatch');
  }
  const now = options.now ?? Date.now();
  const skew = options.maxSkewMs ?? 5 * 60_000;
  if (Math.abs(now - envelope.ts) > skew) {
    throw new MobileError('CLOCK_SKEW', 'envelope timestamp outside allowed window');
  }
  if (options.seenNonces?.has(envelope.nonce)) {
    throw new MobileError('REPLAY', 'envelope nonce already seen');
  }

  const signature = base64UrlToBytes(envelope.sig);
  const signatureOk = envelope.sigAlg === 'Ed25519'
    ? await verifyEd25519(envelope.from.signPublicKey, signature, signingBytes(envelope))
    : await verifyP256(envelope.from.signPublicKey, signature, signingBytes(envelope));
  if (!signatureOk) throw new MobileError('AUTH_INVALID', 'envelope signature invalid');
  if (options.verifySender !== undefined && !(await options.verifySender(envelope))) {
    throw new MobileError('AUTH_INVALID', 'envelope sender rejected');
  }

  const reservation = options.replayGuard?.reserve(envelope.from.id, envelope.nonce, envelope.seq, envelope.ts);
  let parsed: T;
  try {
    const shared = await deriveP256(options.recipientEncPrivateKey, envelope.enc.epk);
    const salt = await sha256(envelopeSalt(options.networkId));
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
    parsed = JSON.parse(new TextDecoder().decode(plaintext)) as T;
  } catch (error) {
    reservation?.release();
    if (error instanceof MobileError) throw error;
    throw new MobileError('AUTH_INVALID', 'envelope authentication failed');
  }

  try {
    if (options.validatePayload !== undefined) {
      await options.validatePayload(parsed, envelope);
    } else {
      validateEnvelopePayload(envelope.kind, parsed);
    }
    reservation?.commit(envelope.id);
    if (options.seenNonces !== undefined) options.seenNonces.add(envelope.nonce);
    return { envelope, payload: parsed };
  } catch (error) {
    reservation?.release();
    throw error;
  }
}

export function envelopeAad(envelope: Envelope): string {
  return canonicalJson(envelopeHeader(envelope));
}
