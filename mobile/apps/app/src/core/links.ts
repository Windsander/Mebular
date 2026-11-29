import {
  ACCESS_MAX_TTL_MS,
  ACCESS_URI_PREFIX,
  MAX_CLOCK_SKEW_MS,
  PAIRING_MAX_TTL_MS,
  PAIR_URI_PREFIX,
  assertMasterPublicKey,
  assertP256PublicKey,
  assertSecret,
  assertTtl,
  decodePayloadUri,
  networkFingerprint,
  validateRelayUrl,
  validateTopicId,
  verifyPairingPayloadSignature,
  type AccessRequestPayload,
  type PairingMasRef,
  type PairingPayload,
} from '@mebular/mobile-protocol';

import { AppError } from './errors';
import {
  decodeBase64Url,
  hexToBytes,
  isBase64Url,
  isP256PublicKey,
  isUuidV4,
  isValidHex,
} from './encoding';
import { sha256Hex } from './hash';
import { requesterFingerprint } from './hash';
import { verifyAccessRequestSignature } from '../protocol/access';

export type MebularLink =
  | { type: 'pair'; payload: PairingPayload; uri: string }
  | { type: 'access'; payload: AccessRequestPayload; uri: string };

export interface AccessRequestView {
  payload: AccessRequestPayload;
  requestId: string;
  fingerprint: string;
  requesterName: string;
  expiresAt: number;
  issuedAt: number;
  networkHint?: { id?: string; name?: string };
}

export async function parseMebularLink(value: string): Promise<MebularLink> {
  const uri = value.trim();
  if (uri.startsWith(PAIR_URI_PREFIX)) {
    return { type: 'pair', payload: await validatePairingUri(uri), uri };
  }
  if (uri.startsWith(ACCESS_URI_PREFIX)) {
    return { type: 'access', payload: await validateAccessUri(uri), uri };
  }
  throw new AppError('INVALID_LINK', 'Link is not a Mebular pairing or access link');
}

export async function validatePairingUri(uri: string, now = Date.now()): Promise<PairingPayload> {
  let payload: PairingPayload;
  try {
    payload = decodePayloadUri<PairingPayload>(uri.trim(), PAIR_URI_PREFIX);
  } catch {
    throw new AppError('INVALID_LINK', 'Pairing link is malformed');
  }
  return validatePairingPayloadLocal(payload, now);
}

/** Local (Noble-hash) adapter for the shared protocol pairing validator. */
export async function validatePairingPayloadLocal(
  payload: PairingPayload,
  now = Date.now(),
): Promise<PairingPayload> {
  if (payload === null || typeof payload !== 'object' || payload.v !== 1 || payload.type !== 'pair') {
    throw new AppError('INVALID_LINK', 'Pairing link has the wrong type');
  }

  const network = payload.network;
  if (network === null || typeof network !== 'object') {
    throw new AppError('INVALID_LINK', 'Pairing link is missing its network');
  }
  try {
    assertMasterPublicKey(network.masterPublicKey);
  } catch {
    throw new AppError('INVALID_LINK', 'Network master key is invalid');
  }
  const derivedNetworkId = sha256Hex(decodeBase64Url(network.masterPublicKey));
  if (!isValidHex(network.id, 32) || network.id.toLowerCase() !== derivedNetworkId) {
    throw new AppError('INVALID_LINK', 'Network id does not match its master key');
  }
  if (network.fingerprint !== networkFingerprint(derivedNetworkId)) {
    throw new AppError('INVALID_LINK', 'Displayed network fingerprint does not match the network key');
  }
  validateName(network.name, 'Network name');

  await validateMasRef(payload.mas, 'Network service');
  if (payload.additionalMas !== undefined) {
    if (!Array.isArray(payload.additionalMas) || payload.additionalMas.length > 8) {
      throw new AppError('INVALID_LINK', 'Additional network services are invalid');
    }
    const seen = new Set<string>([payload.mas.id]);
    for (const entry of payload.additionalMas) {
      await validateMasRef(entry, 'Additional network service');
      if (seen.has(entry.id)) {
        throw new AppError('INVALID_LINK', 'Duplicate network service entry');
      }
      seen.add(entry.id);
    }
  }

  if (payload.session === null || typeof payload.session !== 'object') {
    throw new AppError('INVALID_LINK', 'Pairing session is missing');
  }
  if (!isUuidV4(payload.session.id)) {
    throw new AppError('INVALID_LINK', 'Pairing session id is invalid');
  }
  try {
    assertSecret(payload.session.secret, 'session.secret');
    assertTtl(payload.issuedAt, payload.session.expiresAt, PAIRING_MAX_TTL_MS, 'pairing session');
  } catch {
    throw new AppError('INVALID_LINK', 'Pairing session is invalid');
  }
  if (!Number.isSafeInteger(payload.issuedAt) || payload.issuedAt > now + MAX_CLOCK_SKEW_MS) {
    throw new AppError('INVALID_LINK', 'Pairing link was issued in the future');
  }
  if (payload.session.expiresAt <= now) {
    throw new AppError('PAIRING_EXPIRED', 'Pairing session expired');
  }
  try {
    await verifyPairingPayloadSignature(payload);
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new AppError(code === 'AUTH_INVALID' ? 'AUTH_INVALID' : 'INVALID_LINK', 'Pairing payload signature is invalid');
  }
  return payload;
}

async function validateMasRef(mas: PairingMasRef, label: string): Promise<void> {
  if (mas === null || typeof mas !== 'object') {
    throw new AppError('INVALID_LINK', `${label} is missing`);
  }
  try {
    assertP256PublicKey(mas.signPublicKey, 'signPublicKey');
    assertP256PublicKey(mas.encPublicKey, 'encPublicKey');
  } catch {
    throw new AppError('INVALID_LINK', `${label} keys are invalid`);
  }
  if (!isValidHex(mas.id, 32) || sha256Hex(decodeBase64Url(mas.signPublicKey)) !== mas.id.toLowerCase()) {
    throw new AppError('INVALID_LINK', `${label} id does not match its signing key`);
  }
  if (!Array.isArray(mas.relayUrls) || mas.relayUrls.length === 0 || mas.relayUrls.length > 8) {
    throw new AppError('INVALID_LINK', `${label} transport addresses are invalid`);
  }
  for (const relayUrl of mas.relayUrls) {
    try {
      validateRelayUrl(relayUrl, 'relayUrl');
    } catch {
      throw new AppError('INVALID_LINK', `${label} transport address is not allowed`);
    }
  }
  try {
    validateTopicId(mas.topicId, 'topicId');
  } catch {
    throw new AppError('INVALID_LINK', `${label} transport topic is invalid`);
  }
  if (mas.topicToken !== undefined && !isTopicToken(mas.topicToken)) {
    throw new AppError('INVALID_LINK', `${label} transport credential is invalid`);
  }
}

export async function validateAccessUri(uri: string, now = Date.now()): Promise<AccessRequestPayload> {
  let payload: AccessRequestPayload;
  try {
    payload = decodePayloadUri<AccessRequestPayload>(uri.trim(), ACCESS_URI_PREFIX);
  } catch {
    throw new AppError('INVALID_LINK', 'Access link is malformed');
  }
  return validateAccessPayloadLocal(payload, now);
}

/** Local (Noble-hash) adapter for the shared protocol access validator. */
export async function validateAccessPayloadLocal(
  payload: AccessRequestPayload,
  now = Date.now(),
): Promise<AccessRequestPayload> {
  if (payload === null || typeof payload !== 'object' || payload.v !== 1 || payload.type !== 'access') {
    throw new AppError('INVALID_LINK', 'Access link has the wrong type');
  }
  if (payload.device === null || typeof payload.device !== 'object') {
    throw new AppError('INVALID_LINK', 'Access link is missing the requester');
  }
  if (payload.response === null || typeof payload.response !== 'object') {
    throw new AppError('INVALID_LINK', 'Access link is missing the response channel');
  }
  if (!isUuidV4(payload.requestId)) {
    throw new AppError('INVALID_LINK', 'Access request id is invalid');
  }
  if (!isValidHex(payload.device.publicKey, 32)) {
    throw new AppError('INVALID_LINK', 'Requester public key is invalid');
  }
  const expectedDeviceId = sha256Hex(hexToBytes(payload.device.publicKey));
  if (payload.device.id.toLowerCase() !== expectedDeviceId) {
    throw new AppError('INVALID_LINK', 'Requester id does not match its public key');
  }
  if (payload.device.name !== payload.device.name.normalize('NFC')) {
    throw new AppError('INVALID_LINK', 'Requester name is not normalized');
  }
  validateName(payload.device.name, 'Requester name');
  if (payload.device.platform !== undefined && typeof payload.device.platform !== 'string') {
    throw new AppError('INVALID_LINK', 'Requester platform is invalid');
  }

  // Contract rev 2: access response keys are P-256 ECDH, never X25519.
  if (!isP256PublicKey(payload.response.publicKey)) {
    throw new AppError('INVALID_LINK', 'Requester response key is not a P-256 key');
  }
  try {
    validateRelayUrl(payload.response.relayUrl, 'relayUrl');
    validateTopicId(payload.response.topicId, 'topicId');
  } catch {
    throw new AppError('INVALID_LINK', 'Requester response transport is invalid');
  }
  if (payload.response.topicToken !== undefined && !isTopicToken(payload.response.topicToken)) {
    throw new AppError('INVALID_LINK', 'Requester transport credential is invalid');
  }
  if (!isBase64Url(payload.nonce, 16)) {
    throw new AppError('INVALID_LINK', 'Requester nonce is invalid');
  }
  if (payload.sigAlg !== 'Ed25519') {
    throw new AppError('INVALID_LINK', 'Requester signature algorithm is unsupported');
  }
  if (payload.networkHint?.id !== undefined && payload.networkHint.id !== '') {
    if (!isValidHex(payload.networkHint.id, 32)) {
      throw new AppError('INVALID_LINK', 'Network hint is invalid');
    }
  }
  try {
    assertTtl(payload.issuedAt, payload.expiresAt, ACCESS_MAX_TTL_MS, 'access request');
  } catch {
    throw new AppError('INVALID_LINK', 'Access request lifetime is invalid');
  }
  if (!Number.isSafeInteger(payload.issuedAt) || payload.issuedAt > now + MAX_CLOCK_SKEW_MS) {
    throw new AppError('INVALID_LINK', 'Access request was issued in the future');
  }
  if (payload.expiresAt <= now) {
    throw new AppError('ACCESS_EXPIRED', 'Access request expired');
  }
  if (!verifyAccessRequestSignature(payload)) {
    throw new AppError('AUTH_INVALID', 'Requester signature is invalid');
  }
  return payload;
}

export function accessRequestView(payload: AccessRequestPayload): AccessRequestView {
  return {
    payload,
    requestId: payload.requestId,
    fingerprint: requesterFingerprint(payload.device.publicKey),
    requesterName: payload.device.name.normalize('NFC'),
    expiresAt: payload.expiresAt,
    issuedAt: payload.issuedAt,
    networkHint: payload.networkHint,
  };
}

export function isPairingLink(value: string): boolean {
  return value.trim().startsWith(PAIR_URI_PREFIX);
}

export function isAccessLink(value: string): boolean {
  return value.trim().startsWith(ACCESS_URI_PREFIX);
}

function validateName(value: unknown, label: string): void {
  if (typeof value !== 'string') throw new AppError('INVALID_LINK', `${label} is missing`);
  const normalized = value.normalize('NFC');
  if (normalized !== value || normalized.trim().length === 0 || normalized.length > 64) {
    throw new AppError('INVALID_LINK', `${label} is invalid`);
  }
}

function isTopicToken(value: unknown): boolean {
  return typeof value === 'string' && value.length >= 8 && value.length <= 512;
}
