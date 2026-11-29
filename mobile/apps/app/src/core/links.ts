import {
  decodeAccessRequestPayload,
  decodePairingPayload,
  type AccessRequestPayload,
  type PairingPayload,
} from '@mebular/mobile-protocol';

import { AppError } from './errors';
import { hexToBytes, isBase64Url, isP256PublicKey, isUuidV4, isValidHex } from './encoding';
import { networkFingerprint, normalizeFingerprint, sha256Hex } from './hash';
import { requesterFingerprint } from './hash';
import { decodeBase64Url } from './encoding';

export type MebularLink =
  | { type: 'pair'; payload: PairingPayload; uri: string }
  | { type: 'access'; payload: AccessRequestPayload; uri: string };

const PAIR_PREFIX = 'mebular://pair?d=';
const ACCESS_PREFIX = 'mebular://access?d=';
const MAX_PAIRING_TTL_MS = 10 * 60_000;
const MAX_ACCESS_TTL_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 60_000;

export interface AccessRequestView {
  payload: AccessRequestPayload;
  fingerprint: string;
  requesterName: string;
  expiresAt: number;
  issuedAt: number;
  networkHint?: { id?: string; name?: string };
}

export function parseMebularLink(value: string): MebularLink {
  const uri = value.trim();
  if (uri.startsWith(PAIR_PREFIX)) {
    return { type: 'pair', payload: validatePairingUri(uri), uri };
  }
  if (uri.startsWith(ACCESS_PREFIX)) {
    return { type: 'access', payload: validateAccessUri(uri), uri };
  }
  throw new AppError('INVALID_LINK', 'Link is not a Mebular pairing or access link');
}

export function validatePairingUri(uri: string, now = Date.now()): PairingPayload {
  let payload: PairingPayload;
  try {
    payload = decodePairingPayload(uri.trim());
  } catch {
    throw new AppError('INVALID_LINK', 'Pairing link is malformed');
  }

  if (!isUuidV4(payload.session.id)) {
    throw new AppError('INVALID_LINK', 'Pairing session id is invalid');
  }
  if (!isBase64Url(payload.session.secret, 32)) {
    throw new AppError('INVALID_LINK', 'Pairing secret is invalid');
  }
  if (!isValidHex(payload.network.id, 32)) {
    throw new AppError('INVALID_LINK', 'Network id is invalid');
  }
  if (!isBase64Url(payload.network.masterPublicKey, 32)) {
    throw new AppError('INVALID_LINK', 'Network master key is invalid');
  }
  if (!isP256PublicKey(payload.mas.signPublicKey) || !isP256PublicKey(payload.mas.encPublicKey)) {
    throw new AppError('INVALID_LINK', 'Network service keys are invalid');
  }
  // R1 C-01: never trust the QR display id. The transport identity must be the
  // hash of the announced P-256 signing key.
  if (sha256Hex(decodeBase64Url(payload.mas.signPublicKey)) !== payload.mas.id.toLowerCase()) {
    throw new AppError('INVALID_LINK', 'Network service id does not match its signing key');
  }
  if (!Array.isArray(payload.mas.relayUrls) || payload.mas.relayUrls.length === 0) {
    throw new AppError('INVALID_LINK', 'Pairing link has no transport address');
  }
  if (typeof payload.mas.topicId !== 'string' || payload.mas.topicId.length === 0) {
    throw new AppError('INVALID_LINK', 'Pairing link has no transport topic');
  }
  if (!Number.isSafeInteger(payload.session.expiresAt) || !Number.isSafeInteger(payload.issuedAt)) {
    throw new AppError('INVALID_LINK', 'Pairing timestamps are invalid');
  }
  if (payload.issuedAt > now + CLOCK_SKEW_MS) {
    throw new AppError('INVALID_LINK', 'Pairing link was issued in the future');
  }
  if (payload.session.expiresAt - payload.issuedAt > MAX_PAIRING_TTL_MS + CLOCK_SKEW_MS) {
    throw new AppError('INVALID_LINK', 'Pairing session lifetime is too long');
  }
  if (payload.session.expiresAt <= now) {
    throw new AppError('PAIRING_EXPIRED', 'Pairing session expired');
  }

  const derivedNetworkId = sha256Hex(decodeBase64Url(payload.network.masterPublicKey));
  if (derivedNetworkId !== payload.network.id.toLowerCase()) {
    throw new AppError('INVALID_LINK', 'Network fingerprint does not match the network key');
  }
  const derivedFingerprint = networkFingerprint(derivedNetworkId);
  if (normalizeFingerprint(payload.network.fingerprint) !== normalizeFingerprint(derivedFingerprint)) {
    throw new AppError('INVALID_LINK', 'Displayed network fingerprint does not match the network key');
  }
  if (typeof payload.network.name !== 'string' || payload.network.name.trim().length === 0) {
    throw new AppError('INVALID_LINK', 'Network name is missing');
  }
  return payload;
}

export function validateAccessUri(uri: string, now = Date.now()): AccessRequestPayload {
  let payload: AccessRequestPayload;
  try {
    payload = decodeAccessRequestPayload(uri.trim());
  } catch {
    throw new AppError('INVALID_LINK', 'Access link is malformed');
  }

  if (!isValidHex(payload.device.publicKey, 32)) {
    throw new AppError('INVALID_LINK', 'Requester public key is invalid');
  }
  if (!isValidHex(payload.device.id, 32)) {
    throw new AppError('INVALID_LINK', 'Requester id is invalid');
  }
  // R1 H-06 + core N1: device id is sha256 over the Ed25519 public key bytes.
  if (payload.device.id.toLowerCase() !== sha256Hex(hexToBytes(payload.device.publicKey))) {
    throw new AppError('INVALID_LINK', 'Requester id does not match its public key');
  }
  if (typeof payload.device.name !== 'string' || payload.device.name.trim().length === 0) {
    throw new AppError('INVALID_LINK', 'Requester name is missing');
  }
  // Contract correction: access response keys are P-256 ECDH, never X25519.
  if (!isP256PublicKey(payload.response.publicKey)) {
    throw new AppError('INVALID_LINK', 'Requester response key is not a P-256 key');
  }
  if (typeof payload.response.relayUrl !== 'string' || payload.response.relayUrl.length === 0) {
    throw new AppError('INVALID_LINK', 'Requester response transport is missing');
  }
  if (typeof payload.response.topicId !== 'string' || payload.response.topicId.length === 0) {
    throw new AppError('INVALID_LINK', 'Requester response topic is missing');
  }
  if (!isBase64Url(payload.nonce, 16)) {
    throw new AppError('INVALID_LINK', 'Requester nonce is invalid');
  }
  if (payload.sigAlg !== 'Ed25519') {
    throw new AppError('INVALID_LINK', 'Requester signature algorithm is unsupported');
  }
  if (!Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.expiresAt)) {
    throw new AppError('INVALID_LINK', 'Requester timestamps are invalid');
  }
  if (payload.issuedAt > now + CLOCK_SKEW_MS) {
    throw new AppError('INVALID_LINK', 'Access request was issued in the future');
  }
  if (payload.expiresAt - payload.issuedAt > MAX_ACCESS_TTL_MS + CLOCK_SKEW_MS) {
    throw new AppError('INVALID_LINK', 'Access request lifetime is too long');
  }
  if (payload.expiresAt <= now) {
    throw new AppError('ACCESS_EXPIRED', 'Access request expired');
  }
  if (payload.networkHint?.id !== undefined && payload.networkHint.id !== '') {
    if (!isValidHex(payload.networkHint.id, 32)) {
      throw new AppError('INVALID_LINK', 'Network hint is invalid');
    }
  }
  return payload;
}

export function accessRequestView(payload: AccessRequestPayload): AccessRequestView {
  return {
    payload,
    fingerprint: requesterFingerprint(payload.device.publicKey),
    requesterName: payload.device.name.normalize('NFC'),
    expiresAt: payload.expiresAt,
    issuedAt: payload.issuedAt,
    networkHint: payload.networkHint,
  };
}

export function isPairingLink(value: string): boolean {
  return value.trim().startsWith(PAIR_PREFIX);
}

export function isAccessLink(value: string): boolean {
  return value.trim().startsWith(ACCESS_PREFIX);
}
