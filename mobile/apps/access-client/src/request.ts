// Access request creation: Ed25519 device identity key + P-256 ECDH response
// key, signed canonical payload, and the mebular://access QR/link.

import {
  ACCESS_URI_PREFIX,
  assertAccessFresh,
  bytesToBase64Url,
  canonicalBytes,
  deviceIdFromPublicKey,
  encodeAccessRequestPayload,
  signEd25519,
  uuidv4,
  validateAccessRequestPayload,
  validateRelayUrl,
  validateTopicId,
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
    throw new AccessClientError('USAGE', 'relayUrl must be a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'wss:') {
    throw new AccessClientError('USAGE', 'relayUrl must use https or wss');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new AccessClientError('USAGE', 'relayUrl must not embed credentials');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new AccessClientError('USAGE', 'relayUrl must not contain a query or fragment');
  }
  try {
    validateRelayUrl(value, 'relayUrl');
  } catch (error) {
    throw new AccessClientError('USAGE', (error as Error).message);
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
  try {
    validateTopicId(topicId, 'topicId');
  } catch (error) {
    throw new AccessClientError('USAGE', (error as Error).message);
  }
}

export function assertRelayAllowed(relayUrl: string, allowedRelayUrls: string[]): void {
  normaliseRelay(relayUrl, allowedRelayUrls);
}

/** Validate a decoded QR without treating an expired request as malformed. */
export async function validateAccessRequestShape(request: AccessRequestPayload): Promise<void> {
  try {
    await validateAccessRequestPayload(request, request.issuedAt + 1);
  } catch (error) {
    throw new AccessClientError('STATE_INVALID', error instanceof Error ? error.message : 'invalid access request');
  }
  if (request.issuedAt > Date.now() + 60_000) {
    throw new AccessClientError('STATE_INVALID', 'request issuedAt is in the future');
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
  const allowlist = options.allowedRelayUrls
    ?? (process.env.MEBULAR_ACCESS_RELAYS !== undefined
      ? process.env.MEBULAR_ACCESS_RELAYS.split(',').map((value) => value.trim()).filter((value) => value.length > 0)
      : ['https://ntfy.sh']);
  const relayUrl = normaliseRelay(options.relayUrl, allowlist);
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? 10 * 60_000;
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > 10 * 60_000) {
    throw new AccessClientError('USAGE', 'ttlMs must be a positive integer within 10 minutes');
  }
  const topicId = options.topicId ?? randomTopicId();
  assertAccessTopicId(topicId);
  if (options.topicToken !== undefined && (options.topicToken.length < 8 || options.topicToken.length > 512)) {
    throw new AccessClientError('USAGE', 'topicToken must be 8-512 characters');
  }

  const keys: AccessClientKeys = await generateAccessClientKeys();
  const deviceId = await deviceIdFromPublicKey(keys.devicePublicKeyHex);
  if (options.deviceId !== undefined && options.deviceId !== deviceId) {
    throw new AccessClientError('USAGE', 'deviceId must equal sha256(device public key)');
  }
  const requestId = uuidv4();
  const unsigned = {
    v: 1 as const,
    type: 'access' as const,
    requestId,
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
      ...(options.topicToken !== undefined ? { topicToken: options.topicToken } : {}),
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
  await validateAccessRequestShape(request);
  const uri = encodeAccessRequestPayload(request);

  const pending: PendingAccessRequest = {
    v: 1,
    requestId: request.requestId,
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
  await validateAccessRequestShape(request);
  if (pending.requestId !== request.requestId) {
    throw new AccessClientError('STATE_INVALID', 'request id does not match the pending request');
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
  if (request.response.topicToken !== pending.topicToken) {
    throw new AccessClientError('STATE_INVALID', 'response topic token mismatch');
  }
  if (pending.expiresAt !== request.expiresAt) {
    throw new AccessClientError('STATE_INVALID', 'pending expiry does not match request');
  }
  if (pending.createdAt !== request.issuedAt) {
    throw new AccessClientError('STATE_INVALID', 'pending createdAt does not match request');
  }
  if (pending.uri !== encodeAccessRequestPayload(request)) {
    throw new AccessClientError('STATE_INVALID', 'QR payload does not match request');
  }
}

export async function describeRequest(request: AccessRequestPayload): Promise<{
  requestId: string;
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
    requestId: request.requestId,
    deviceFingerprint: await deviceFingerprint(request.device.publicKey),
    expiresAt: request.expiresAt,
    topicId: request.response.topicId,
    relayUrl: request.response.relayUrl,
    ...(request.networkHint !== undefined ? { networkHint: request.networkHint } : {}),
  };
}

export { ACCESS_URI_PREFIX };
