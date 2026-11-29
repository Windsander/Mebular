// Access request creation: Ed25519 device identity key + P-256 ECDH response
// key, signed canonical payload, and the mebular://access QR/link.

import {
  ACCESS_URI_PREFIX,
  assertAccessFresh,
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalBytes,
  canonicalJson,
  encodeAccessRequestPayload,
  hexToBytes,
  sha256Hex,
  signEd25519,
  verifyAccessRequestSignature,
  type AccessRequestPayload,
} from '@mebular/mobile-protocol';
import {
  deviceFingerprint,
  generateAccessClientKeys,
  importDevicePrivateKey,
  randomTopicId,
  type AccessClientKeys,
} from './keys.js';
import type { CreateAccessRequestOptions, CreatedAccessRequest, PendingAccessRequest } from './types.js';
import { AccessClientError } from './types.js';

function normaliseRelay(value: string, allowedRelayUrls?: string[]): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AccessClientError('USAGE', 'relayUrl must be a valid http(s) URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AccessClientError('USAGE', 'relayUrl must be http(s)');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new AccessClientError('USAGE', 'relayUrl must not embed credentials');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new AccessClientError('USAGE', 'relayUrl must not contain a query or fragment');
  }
  const normalised = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  if (allowedRelayUrls !== undefined) {
    const allowed = new Set(allowedRelayUrls.map((entry) => {
      const allowedUrl = new URL(entry);
      return `${allowedUrl.origin}${allowedUrl.pathname.replace(/\/+$/, '')}`;
    }));
    if (!allowed.has(normalised)) {
      throw new AccessClientError('USAGE', 'relayUrl is not in the configured relay allowlist');
    }
  }
  return normalised;
}

export function assertAccessTopicId(topicId: string): void {
  if (typeof topicId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(topicId)) {
    throw new AccessClientError('USAGE', 'topicId must be 8-64 URL-safe characters');
  }
}

export function assertRelayAllowed(relayUrl: string, allowedRelayUrls: string[]): void {
  normaliseRelay(relayUrl, allowedRelayUrls);
}

/**
 * Deterministic UUID-v4-shaped request id derived from the request nonce and
 * device public key. This is the binding H-07 requires: the MAS must key its
 * pending access record with the same value and echo it in access.granted.
 */
export async function deriveAccessRequestId(request: Pick<AccessRequestPayload, 'nonce' | 'device'>): Promise<string> {
  const digest = await sha256Hex(canonicalBytes({
    devicePublicKey: request.device.publicKey,
    nonce: request.nonce,
  }));
  const chars = digest.slice(0, 32).split('');
  chars[12] = '4';
  chars[16] = ((Number.parseInt(chars[16]!, 16) & 0x3) | 0x8).toString(16);
  const hex = chars.join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Reject QR relays/topics with path injection, SSRF shapes or unbounded TTL. */
export function validateAccessRequestShape(request: AccessRequestPayload, now = Date.now()): void {
  assertRequestFreshness(request, now);
  assertAccessTopicId(request.response.topicId);
  if (normaliseRelay(request.response.relayUrl) !== request.response.relayUrl) {
    throw new AccessClientError('STATE_INVALID', 'response.relayUrl must be normalized');
  }
  if (!/^[0-9a-f]{64}$/i.test(request.device.publicKey)) {
    throw new AccessClientError('STATE_INVALID', 'device public key must be 32-byte hex');
  }
  const responseKey = base64UrlToBytes(request.response.publicKey);
  if (responseKey.length !== 65 || responseKey[0] !== 4) {
    throw new AccessClientError('STATE_INVALID', 'response public key must be uncompressed P-256');
  }
  if (typeof request.device.name !== 'string' || request.device.name.trim().length === 0) {
    throw new AccessClientError('STATE_INVALID', 'device name is required');
  }
  canonicalJson(request);
}

function assertRequestFreshness(request: AccessRequestPayload, now = Date.now()): void {
  if (!Number.isSafeInteger(request.issuedAt) || !Number.isSafeInteger(request.expiresAt)) {
    throw new AccessClientError('STATE_INVALID', 'request timestamps are invalid');
  }
  const ttl = request.expiresAt - request.issuedAt;
  if (ttl <= 0 || ttl > 10 * 60_000) {
    throw new AccessClientError('STATE_INVALID', 'request TTL must be within 10 minutes');
  }
  if (request.issuedAt > now + 60_000) {
    throw new AccessClientError('STATE_INVALID', 'request issuedAt is in the future');
  }
  if (base64UrlToBytes(request.nonce).length !== 16) {
    throw new AccessClientError('STATE_INVALID', 'request nonce must be 16 bytes');
  }
}

function assertNetworkHint(networkHint: CreateAccessRequestOptions['networkHint']): void {
  if (networkHint === undefined) return;
  if (networkHint.id !== undefined && !/^[0-9a-f]{64}$/i.test(networkHint.id)) {
    throw new AccessClientError('USAGE', 'networkHint.id must be a 64-character hex network id');
  }
  if (networkHint.name !== undefined && networkHint.name.trim().length === 0) {
    throw new AccessClientError('USAGE', 'networkHint.name must not be empty');
  }
}

export async function createAccessRequest(options: CreateAccessRequestOptions): Promise<CreatedAccessRequest> {
  if (typeof options.deviceName !== 'string' || options.deviceName.trim().length === 0) {
    throw new AccessClientError('USAGE', 'deviceName is required');
  }
  assertNetworkHint(options.networkHint);
  const relayUrl = normaliseRelay(options.relayUrl, options.allowedRelayUrls);
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? 10 * 60_000;
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > 10 * 60_000) {
    throw new AccessClientError('USAGE', 'ttlMs must be a positive integer within 10 minutes');
  }
  const topicId = options.topicId ?? randomTopicId();
  assertAccessTopicId(topicId);

  const keys: AccessClientKeys = await generateAccessClientKeys();
  const deviceId = await sha256Hex(hexToBytes(keys.devicePublicKeyHex));
  if (options.deviceId !== undefined && options.deviceId !== deviceId) {
    throw new AccessClientError('USAGE', 'deviceId must equal sha256(device public key)');
  }
  const unsigned = {
    v: 1 as const,
    type: 'access' as const,
    device: {
      id: deviceId,
      publicKey: keys.devicePublicKeyHex,
      name: options.deviceName,
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
    },
    response: {
      publicKey: keys.responsePublicKey,
      relayUrl,
      topicId,
    },
    ...(options.networkHint !== undefined
      ? {
        networkHint: {
          ...(options.networkHint.id !== undefined ? { id: options.networkHint.id } : {}),
          ...(options.networkHint.name !== undefined ? { name: options.networkHint.name } : {}),
        },
      }
      : {}),
    nonce: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    issuedAt: now,
    expiresAt: now + ttlMs,
    sigAlg: 'Ed25519' as const,
  };
  const privateKey = await importDevicePrivateKey(keys.devicePrivateKeyPkcs8);
  const signature = bytesToBase64Url(await signEd25519(privateKey, canonicalBytes(unsigned)));
  const request: AccessRequestPayload = { ...unsigned, signature };
  const uri = encodeAccessRequestPayload(request);
  const requestId = await deriveAccessRequestId(request);

  const pending: PendingAccessRequest = {
    v: 1,
    requestId,
    deviceId,
    deviceName: options.deviceName,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    createdAt: now,
    expiresAt: request.expiresAt,
    devicePublicKeyHex: keys.devicePublicKeyHex,
    devicePrivateKeyPkcs8: keys.devicePrivateKeyPkcs8,
    responsePublicKey: keys.responsePublicKey,
    responsePrivateKeyPkcs8: keys.responsePrivateKeyPkcs8,
    relayUrl,
    topicId,
    ...(options.topicToken !== undefined ? { topicToken: options.topicToken } : {}),
    ...(options.networkHint !== undefined ? { networkHint: options.networkHint } : {}),
    request,
    uri,
  };
  return { pending, uri };
}

/** Decode and verify a QR/link without trusting the caller. */
export async function verifyPendingRequest(pending: PendingAccessRequest): Promise<void> {
  if (pending === null || pending.v !== 1) throw new AccessClientError('STATE_INVALID', 'pending request version is invalid');
  const request = pending.request;
  if (request === null || typeof request !== 'object' || request.v !== 1 || request.type !== 'access') {
    throw new AccessClientError('STATE_INVALID', 'pending request payload is invalid');
  }
  validateAccessRequestShape(request);
  const derivedDeviceId = await sha256Hex(hexToBytes(request.device.publicKey));
  if (request.device.id !== derivedDeviceId) {
    throw new AccessClientError('STATE_INVALID', 'device id must equal sha256(device public key)');
  }
  const derivedRequestId = await deriveAccessRequestId(request);
  if (pending.requestId !== derivedRequestId) {
    throw new AccessClientError('STATE_INVALID', 'request id does not bind this nonce/device key');
  }
  if (request.device.id !== pending.deviceId) throw new AccessClientError('STATE_INVALID', 'device id mismatch');
  if (request.device.publicKey !== pending.devicePublicKeyHex) {
    throw new AccessClientError('STATE_INVALID', 'device public key mismatch');
  }
  if (request.response.publicKey !== pending.responsePublicKey) {
    throw new AccessClientError('STATE_INVALID', 'response public key mismatch');
  }
  if (request.response.topicId !== pending.topicId || request.response.relayUrl !== pending.relayUrl) {
    throw new AccessClientError('STATE_INVALID', 'response channel mismatch');
  }
  if (pending.expiresAt !== request.expiresAt) {
    throw new AccessClientError('STATE_INVALID', 'pending expiry does not match request');
  }
  if (!(await verifyAccessRequestSignature(request))) {
    throw new AccessClientError('STATE_INVALID', 'access request signature invalid');
  }
  if (pending.uri !== encodeAccessRequestPayload(request)) {
    throw new AccessClientError('STATE_INVALID', 'QR payload does not match request');
  }
}

export async function describeRequest(request: AccessRequestPayload): Promise<{
  deviceFingerprint: string;
  expiresAt: number;
  topicId: string;
  relayUrl: string;
  networkHint?: AccessRequestPayload['networkHint'];
}> {
  try {
    assertAccessFresh(request);
  } catch {
    // Callers may need a description of an expired request.
  }
  return {
    deviceFingerprint: await deviceFingerprint(request.device.publicKey),
    expiresAt: request.expiresAt,
    topicId: request.response.topicId,
    relayUrl: request.response.relayUrl,
    ...(request.networkHint !== undefined ? { networkHint: request.networkHint } : {}),
  };
}

export { ACCESS_URI_PREFIX };
