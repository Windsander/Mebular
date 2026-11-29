// Pairing and access-request payloads. See docs/MOBILE_CONTRACT.md §6 and §8.
// All decoders are strict: a payload that cannot be reproduced/verified is rejected.

import { canonicalBytes, canonicalJson, withoutSignature } from './canonical.js';
import {
  base64ToBytes,
  bytesToBase64,
  signEd25519,
  signP256,
  verifyEd25519,
  verifyP256,
} from './crypto.js';
import { MobileError } from './errors.js';
import { assertUuid, base64UrlToBytes, bytesToBase64Url, sha256Hex, utf8 } from './encoding.js';
import { tierAtMost, verifyDeviceCertificateChain } from './grant.js';
import type {
  AccessApproval,
  AccessRequestPayload,
  ControllerGrant,
  DeviceCertificate,
  PairingMasRef,
  PairingPayload,
  PairRequest,
  SecurityTier,
} from './types.js';
import {
  assertEd25519PublicKeyHex,
  assertMasterPublicKey,
  assertNetworkId,
  assertP256PublicKey,
  assertPartyId,
  assertSecret,
  assertSafeTimestamp,
  assertTtl,
  deviceIdFromPublicKey,
  isNfcName,
  networkFingerprint,
  validateRelayUrl,
  validateTopicId,
} from './validation.js';

export const PAIR_URI_PREFIX = 'mebular://pair?d=';
export const ACCESS_URI_PREFIX = 'mebular://access?d=';
export const PAIRING_MAX_TTL_MS = 10 * 60_000;
export const ACCESS_MAX_TTL_MS = 10 * 60_000;
export const MAX_CLOCK_SKEW_MS = 60_000;

export function encodePayloadUri(prefix: string, payload: unknown): string {
  return `${prefix}${bytesToBase64Url(utf8(canonicalJson(payload)))}`;
}

export function decodePayloadUri<T>(uri: string, prefix: string): T {
  if (!uri.startsWith(prefix)) throw new MobileError('BAD_REQUEST', 'unexpected QR payload type');
  const encoded = uri.slice(prefix.length);
  try {
    const json = new TextDecoder().decode(base64UrlToBytes(encoded));
    return JSON.parse(json) as T;
  } catch {
    throw new MobileError('BAD_REQUEST', 'QR payload is not valid canonical JSON');
  }
}

function assertName(value: unknown, label: string): string {
  if (!isNfcName(value)) {
    throw new MobileError('BAD_REQUEST', `${label} must be an NFC string of 1-64 chars`);
  }
  return value;
}

const PAIRING_FIELDS = new Set(['v', 'type', 'network', 'mas', 'additionalMas', 'session', 'issuedAt', 'issuer', 'signature']);
const PAIRING_NETWORK_FIELDS = new Set(['id', 'name', 'masterPublicKey', 'fingerprint']);
const PAIRING_SESSION_FIELDS = new Set(['id', 'secret', 'expiresAt']);
const PAIRING_ISSUER_FIELDS = new Set(['deviceId', 'certificateChain']);
const PAIRING_MAS_FIELDS = new Set(['id', 'signPublicKey', 'encPublicKey', 'relayUrls', 'topicId', 'topicToken']);

function assertOnlyKeys(value: unknown, allowed: Set<string>, label: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MobileError('BAD_REQUEST', `${label} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new MobileError('BAD_REQUEST', `${label} has unknown field: ${key}`);
  }
}

export interface SignPairingPayloadInput {
  payload: Omit<PairingPayload, 'issuer' | 'signature'>;
  issuer: {
    deviceId: string;
    privateKey: CryptoKey;
    certificateChain: DeviceCertificate[];
  };
}

/** Sign the one-time pairing QR with the issuing device key. */
export async function signPairingPayload(input: SignPairingPayloadInput): Promise<PairingPayload> {
  if (!Array.isArray(input.issuer.certificateChain) || input.issuer.certificateChain.length === 0) {
    throw new MobileError('BAD_REQUEST', 'pairing issuer certificate chain is required');
  }
  if (input.issuer.certificateChain[0]?.deviceId !== input.issuer.deviceId) {
    throw new MobileError('BAD_REQUEST', 'pairing issuer leaf does not match deviceId');
  }
  const unsigned = {
    ...input.payload,
    issuer: {
      deviceId: input.issuer.deviceId,
      certificateChain: input.issuer.certificateChain.map((certificate) => ({ ...certificate })),
    },
  };
  const signature = await signEd25519(
    input.issuer.privateKey,
    canonicalBytes(unsigned),
  );
  return { ...unsigned, signature: bytesToBase64(signature) };
}

/** Verify the issuer chain to the network master and the Ed25519 payload signature. */
export async function verifyPairingPayloadSignature(payload: PairingPayload): Promise<void> {
  if (payload === null || typeof payload !== 'object') {
    throw new MobileError('BAD_REQUEST', 'pairing payload is required');
  }
  assertOnlyKeys(payload, PAIRING_FIELDS, 'pairing payload');
  assertOnlyKeys(payload.network, PAIRING_NETWORK_FIELDS, 'pairing network');
  assertOnlyKeys(payload.session, PAIRING_SESSION_FIELDS, 'pairing session');
  assertOnlyKeys(payload.mas, PAIRING_MAS_FIELDS, 'pairing mas');
  if (payload.additionalMas !== undefined) {
    for (const [index, entry] of payload.additionalMas.entries()) {
      assertOnlyKeys(entry, PAIRING_MAS_FIELDS, `pairing additionalMas[${index}]`);
    }
  }
  const issuer = payload.issuer;
  assertOnlyKeys(issuer, PAIRING_ISSUER_FIELDS, 'pairing issuer');
  if (typeof issuer.deviceId !== 'string' || issuer.deviceId.length === 0) {
    throw new MobileError('BAD_REQUEST', 'pairing issuer.deviceId is required');
  }
  if (!Array.isArray(issuer.certificateChain) || issuer.certificateChain.length === 0) {
    throw new MobileError('BAD_REQUEST', 'pairing issuer certificate chain is required');
  }
  if (issuer.certificateChain[0]?.deviceId !== issuer.deviceId) {
    throw new MobileError('AUTH_INVALID', 'pairing issuer leaf does not match deviceId');
  }
  if (!(await verifyDeviceCertificateChain(issuer.certificateChain, payload.network.masterPublicKey))) {
    throw new MobileError('AUTH_INVALID', 'pairing issuer certificate chain is invalid');
  }
  if (typeof payload.signature !== 'string' || payload.signature.length === 0) {
    throw new MobileError('BAD_REQUEST', 'pairing signature is required');
  }
  let signature: Uint8Array;
  try {
    signature = base64ToBytes(payload.signature);
  } catch {
    throw new MobileError('BAD_REQUEST', 'pairing signature is invalid');
  }
  const ok = await verifyEd25519(
    issuer.certificateChain[0]!.devicePublicKey,
    signature,
    canonicalBytes(withoutSignature(payload)),
  );
  if (!ok) throw new MobileError('AUTH_INVALID', 'pairing payload signature is invalid');
}

function assertNonce(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new MobileError('BAD_REQUEST', `${label} is required`);
  try {
    const bytes = base64UrlToBytes(value);
    if (bytes.length !== 16) throw new Error('nonce length');
  } catch {
    throw new MobileError('BAD_REQUEST', `${label} must be 16 bytes base64url`);
  }
  return value;
}

async function validateMasRef(mas: PairingMasRef, label: string): Promise<void> {
  if (mas === null || typeof mas !== 'object') throw new MobileError('BAD_REQUEST', `${label} is required`);
  if (typeof mas.id !== 'string' || typeof mas.signPublicKey !== 'string' || typeof mas.encPublicKey !== 'string') {
    throw new MobileError('BAD_REQUEST', `${label} keys are required`);
  }
  assertP256PublicKey(mas.signPublicKey, `${label}.signPublicKey`);
  assertP256PublicKey(mas.encPublicKey, `${label}.encPublicKey`);
  await assertPartyId(mas.id, mas.signPublicKey, label);
  if (!Array.isArray(mas.relayUrls) || mas.relayUrls.length === 0 || mas.relayUrls.length > 8) {
    throw new MobileError('BAD_REQUEST', `${label}.relayUrls must be 1-8 URLs`);
  }
  for (const url of mas.relayUrls) {
    try {
      validateRelayUrl(url, `${label}.relayUrls`);
    } catch (error) {
      throw new MobileError('BAD_REQUEST', (error as Error).message);
    }
  }
  try {
    validateTopicId(mas.topicId, `${label}.topicId`);
  } catch (error) {
    throw new MobileError('BAD_REQUEST', (error as Error).message);
  }
  if (mas.topicToken !== undefined) {
    if (typeof mas.topicToken !== 'string' || mas.topicToken.length < 8 || mas.topicToken.length > 512) {
      throw new MobileError('BAD_REQUEST', `${label}.topicToken must be 8-512 chars`);
    }
  }
}

export async function validatePairingPayload(payload: PairingPayload, now = Date.now()): Promise<PairingPayload> {
  if (payload === null || typeof payload !== 'object' || payload.v !== 1 || payload.type !== 'pair') {
    throw new MobileError('BAD_REQUEST', 'invalid pairing payload');
  }
  const network = payload.network;
  if (network === null || typeof network !== 'object' || typeof network.masterPublicKey !== 'string') {
    throw new MobileError('BAD_REQUEST', 'pairing payload missing network');
  }
  assertMasterPublicKey(network.masterPublicKey);
  const networkId = await assertNetworkId(network.id, network.masterPublicKey);
  if (network.fingerprint !== networkFingerprint(networkId)) {
    throw new MobileError('BAD_REQUEST', 'pairing fingerprint does not match the network key');
  }
  assertName(network.name, 'network.name');
  await validateMasRef(payload.mas, 'mas');
  if (payload.additionalMas !== undefined) {
    if (!Array.isArray(payload.additionalMas) || payload.additionalMas.length > 8) {
      throw new MobileError('BAD_REQUEST', 'additionalMas must be an array of ≤8 MAS entries');
    }
    const seen = new Set<string>([payload.mas.id]);
    for (let i = 0; i < payload.additionalMas.length; i += 1) {
      const entry = payload.additionalMas[i]!;
      await validateMasRef(entry, `additionalMas[${i}]`);
      if (seen.has(entry.id)) throw new MobileError('BAD_REQUEST', 'duplicate MAS id in pairing payload');
      seen.add(entry.id);
    }
  }
  const session = payload.session;
  if (session === null || typeof session !== 'object') throw new MobileError('BAD_REQUEST', 'pairing session is required');
  assertUuid(session.id, 'session.id');
  assertSecret(session.secret, 'session.secret');
  assertSafeTimestamp(payload.issuedAt, 'issuedAt');
  assertSafeTimestamp(session.expiresAt, 'session.expiresAt');
  try {
    assertTtl(payload.issuedAt, session.expiresAt, PAIRING_MAX_TTL_MS, 'pairing session');
  } catch (error) {
    throw new MobileError('BAD_REQUEST', (error as Error).message);
  }
  if (payload.issuedAt > now + MAX_CLOCK_SKEW_MS || session.expiresAt <= now) {
    throw new MobileError('PAIRING_EXPIRED', 'pairing session is expired or issued in the future');
  }
  await verifyPairingPayloadSignature(payload);
  return payload;
}

export function encodePairingPayload(payload: PairingPayload): string {
  return encodePayloadUri(PAIR_URI_PREFIX, payload);
}

export async function decodePairingPayload(uri: string, now = Date.now()): Promise<PairingPayload> {
  const payload = decodePayloadUri<PairingPayload>(uri, PAIR_URI_PREFIX);
  return validatePairingPayload(payload, now);
}

export async function validateAccessRequestPayload(payload: AccessRequestPayload, now = Date.now()): Promise<AccessRequestPayload> {
  if (payload === null || typeof payload !== 'object' || payload.v !== 1 || payload.type !== 'access') {
    throw new MobileError('BAD_REQUEST', 'invalid access payload');
  }
  assertUuid(payload.requestId, 'requestId');
  const device = payload.device;
  if (device === null || typeof device !== 'object') throw new MobileError('BAD_REQUEST', 'access payload missing device');
  assertEd25519PublicKeyHex(device.publicKey, 'device.publicKey');
  const expectedDeviceId = await deviceIdFromPublicKey(device.publicKey);
  if (device.id !== expectedDeviceId) throw new MobileError('BAD_REQUEST', 'device.id must equal sha256(device.publicKey)');
  assertName(device.name, 'device.name');
  if (device.platform !== undefined && typeof device.platform !== 'string') {
    throw new MobileError('BAD_REQUEST', 'device.platform must be a string');
  }
  const response = payload.response;
  if (response === null || typeof response !== 'object' || typeof response.publicKey !== 'string') {
    throw new MobileError('BAD_REQUEST', 'access payload missing response channel');
  }
  assertP256PublicKey(response.publicKey, 'response.publicKey');
  try {
    validateRelayUrl(response.relayUrl, 'response.relayUrl');
    validateTopicId(response.topicId, 'response.topicId');
  } catch (error) {
    throw new MobileError('BAD_REQUEST', (error as Error).message);
  }
  if (response.topicToken !== undefined) {
    if (typeof response.topicToken !== 'string' || response.topicToken.length < 8 || response.topicToken.length > 512) {
      throw new MobileError('BAD_REQUEST', 'response.topicToken must be 8-512 chars');
    }
  }
  if (payload.networkHint !== undefined) {
    if (payload.networkHint === null || typeof payload.networkHint !== 'object') {
      throw new MobileError('BAD_REQUEST', 'networkHint must be an object');
    }
    if (payload.networkHint.id !== undefined && !/^[0-9a-f]{64}$/i.test(payload.networkHint.id)) {
      throw new MobileError('BAD_REQUEST', 'networkHint.id must be 64 hex chars');
    }
    if (payload.networkHint.name !== undefined) assertName(payload.networkHint.name, 'networkHint.name');
  }
  assertNonce(payload.nonce, 'nonce');
  assertSafeTimestamp(payload.issuedAt, 'issuedAt');
  assertSafeTimestamp(payload.expiresAt, 'expiresAt');
  try {
    assertTtl(payload.issuedAt, payload.expiresAt, ACCESS_MAX_TTL_MS, 'access request');
  } catch (error) {
    throw new MobileError('BAD_REQUEST', (error as Error).message);
  }
  if (payload.issuedAt > now + MAX_CLOCK_SKEW_MS || payload.expiresAt <= now) {
    throw new MobileError('ACCESS_EXPIRED', 'access request is expired or issued in the future');
  }
  if (payload.sigAlg !== 'Ed25519') throw new MobileError('BAD_REQUEST', 'access request sigAlg must be Ed25519');
  if (!(await verifyAccessRequestSignature(payload))) {
    throw new MobileError('AUTH_INVALID', 'access request signature is invalid');
  }
  return payload;
}

export function encodeAccessRequestPayload(payload: AccessRequestPayload): string {
  return encodePayloadUri(ACCESS_URI_PREFIX, payload);
}

export async function decodeAccessRequestPayload(uri: string, now = Date.now()): Promise<AccessRequestPayload> {
  const payload = decodePayloadUri<AccessRequestPayload>(uri, ACCESS_URI_PREFIX);
  return validateAccessRequestPayload(payload, now);
}

/** Hash excludes the request signature; the signature is verified separately. */
export async function accessRequestHash(payload: AccessRequestPayload): Promise<string> {
  return sha256Hex(canonicalBytes(withoutSignature(payload)));
}

export async function verifyAccessRequestSignature(payload: AccessRequestPayload): Promise<boolean> {
  if (payload.sigAlg !== 'Ed25519') return false;
  const { signature, ...unsigned } = payload;
  return verifyEd25519(
    payload.device.publicKey,
    base64UrlToBytes(signature),
    canonicalBytes(unsigned),
  );
}

export function accessApprovalSigningPayload(
  approval: Pick<AccessApproval, 'requestHash' | 'grantId' | 'decision' | 'tier' | 'namespace' | 'nonce' | 'ts'>,
): Record<string, unknown> {
  return {
    requestHash: approval.requestHash,
    grantId: approval.grantId,
    decision: approval.decision,
    tier: approval.tier,
    namespace: approval.namespace,
    nonce: approval.nonce,
    ts: approval.ts,
  };
}

export function accessApprovalSigningBytes(
  approval: Pick<AccessApproval, 'requestHash' | 'grantId' | 'decision' | 'tier' | 'namespace' | 'nonce' | 'ts'>,
): Uint8Array {
  return canonicalBytes(accessApprovalSigningPayload(approval));
}

export async function verifyAccessApprovalSignature(
  approval: AccessApproval,
  grant: ControllerGrant,
): Promise<boolean> {
  if (approval.sigAlg !== 'P256-SHA256') return false;
  return verifyP256(
    grant.subject.signPublicKey,
    base64UrlToBytes(approval.signature),
    accessApprovalSigningBytes(approval),
  );
}

export async function signAccessApproval(
  approval: Omit<AccessApproval, 'signature' | 'sigAlg'>,
  controllerSignPrivateKey: CryptoKey,
): Promise<AccessApproval> {
  const unsigned = { ...approval, sigAlg: 'P256-SHA256' as const };
  const signature = await signP256(controllerSignPrivateKey, accessApprovalSigningBytes(unsigned));
  return { ...unsigned, signature: bytesToBase64Url(signature) };
}

export interface VerifyAccessApprovalOptions {
  now?: number;
  /** Policy-derived minimum tier; approval.tier must be at least this. */
  requiredTier?: SecurityTier;
  /** Optional namespace allowlist/policy. */
  allowedNamespace?: (namespace: string) => boolean;
}

/**
 * Fail-closed approval check: binds the approval to the grant, request, scope,
 * tier, namespace, timestamp and nonce. Use this from the MAS, not the bare
 * signature helper.
 */
export async function verifyAccessApproval(
  approval: AccessApproval,
  request: AccessRequestPayload,
  grant: ControllerGrant,
  options: VerifyAccessApprovalOptions = {},
): Promise<void> {
  if (approval.grantId !== grant.grantId) throw new MobileError('AUTH_INVALID', 'approval grantId does not match');
  if (approval.requestHash !== await accessRequestHash(request)) {
    throw new MobileError('AUTH_INVALID', 'approval requestHash does not match');
  }
  if (approval.decision !== 'approve') throw new MobileError('ACCESS_DENIED', 'approval decision is not approve');
  if (!grant.scope.includes('access.approve')) throw new MobileError('SCOPE_DENIED', 'grant lacks access.approve');
  if (options.requiredTier !== undefined && !tierAtMost(options.requiredTier, approval.tier)) {
    throw new MobileError('TIER_DENIED', 'approval tier is below policy minimum');
  }
  if (!tierAtMost(approval.tier, grant.maxSecurityTier)) {
    throw new MobileError('TIER_DENIED', 'approval tier exceeds grant');
  }
  if (typeof approval.namespace !== 'string' || approval.namespace.length === 0) {
    throw new MobileError('BAD_REQUEST', 'approval namespace is required');
  }
  if (options.allowedNamespace !== undefined && !options.allowedNamespace(approval.namespace)) {
    throw new MobileError('SCOPE_DENIED', 'approval namespace is not allowed');
  }
  assertNonce(approval.nonce, 'approval.nonce');
  assertSafeTimestamp(approval.ts, 'approval.ts');
  const now = options.now ?? Date.now();
  if (Math.abs(now - approval.ts) > MAX_CLOCK_SKEW_MS) {
    throw new MobileError('AUTH_INVALID', 'approval timestamp is outside the allowed window');
  }
  if (!(await verifyAccessApprovalSignature(approval, grant))) {
    throw new MobileError('AUTH_INVALID', 'approval signature is invalid');
  }
}

export function pairRequestProofSigningPayload(request: Pick<PairRequest, 'sessionId' | 'networkId' | 'masId' | 'controller'>): Record<string, unknown> {
  return {
    sessionId: request.sessionId,
    networkId: request.networkId,
    masId: request.masId,
    controller: request.controller,
  };
}

export async function verifyPairRequestProof(request: PairRequest): Promise<void> {
  if (request.controllerProof === null || typeof request.controllerProof !== 'object') {
    throw new MobileError('AUTH_INVALID', 'pair request controllerProof is required');
  }
  if (request.controllerProof.sigAlg !== 'P256-SHA256') {
    throw new MobileError('AUTH_INVALID', 'pair request proof sigAlg must be P256-SHA256');
  }
  if (request.controller === null || typeof request.controller !== 'object') {
    throw new MobileError('BAD_REQUEST', 'pair request controller is required');
  }
  if (!isNfcName(request.controller.name)) {
    throw new MobileError('BAD_REQUEST', 'pair request controller.name must be an NFC string of 1-64 chars');
  }
  if (typeof request.networkId !== 'string' || !/^[0-9a-f]{64}$/i.test(request.networkId)) {
    throw new MobileError('BAD_REQUEST', 'pair request networkId is invalid');
  }
  if (typeof request.masId !== 'string' || request.masId.length === 0) {
    throw new MobileError('BAD_REQUEST', 'pair request masId is required');
  }
  assertP256PublicKey(request.controller.signPublicKey, 'controller.signPublicKey');
  assertP256PublicKey(request.controller.encPublicKey, 'controller.encPublicKey');
  const expectedId = await sha256Hex(base64UrlToBytes(request.controller.signPublicKey));
  if (request.controller.id !== expectedId) throw new MobileError('AUTH_INVALID', 'controller id does not match signing key');
  const ok = await verifyP256(
    request.controller.signPublicKey,
    base64UrlToBytes(request.controllerProof.signature),
    canonicalBytes(pairRequestProofSigningPayload(request)),
  );
  if (!ok) throw new MobileError('AUTH_INVALID', 'pair request controllerProof is invalid');
}

export function assertPairingFresh(payload: PairingPayload, now = Date.now()): void {
  if (payload.session.expiresAt <= now) throw new MobileError('PAIRING_EXPIRED', 'pairing session expired');
}

export function assertAccessFresh(payload: AccessRequestPayload, now = Date.now()): void {
  if (payload.expiresAt <= now) throw new MobileError('ACCESS_EXPIRED', 'access request expired');
}
