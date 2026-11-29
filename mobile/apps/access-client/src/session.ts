// Subscribe to the device response topic and turn access.granted/access.denied
// envelopes into a decision. The access client never needs an inbound port.

import {
  openEnvelope,
  type AccessDenied,
  type ClientTransport,
  type Envelope,
  type PartyRef,
} from '@mebular/mobile-protocol';
import {
  NtfyClientTransport,
  TransportError,
  backoffDelay,
} from '@mebular/mobile-transport-ntfy';
import { importResponsePrivateKey } from './keys.js';
import type {
  AccessDecision,
  AccessGrantedWithApproval,
  AccessSessionLogger,
  PendingAccessRequest,
} from './types.js';
import { AccessClientError } from './types.js';
import { verifyAccessGranted } from './verify.js';

export interface AccessTransportFactoryInput {
  relayUrl: string;
  topicId: string;
  token?: string;
}

export type AccessTransportFactory = (input: AccessTransportFactoryInput) => ClientTransport;

export interface WaitForAccessDecisionOptions {
  pending: PendingAccessRequest;
  /** Candidate network ids used for envelope KDF. At least one is required. */
  networkIds: string[];
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  transportFactory?: AccessTransportFactory;
  logger?: AccessSessionLogger;
  now?: () => number;
}

function normaliseNetworkIds(values: string[]): string[] {
  return [...new Set(values.map((value) => value.toLowerCase()).filter((value) => /^[0-9a-f]{64}$/.test(value)))];
}

function deniedReason(value: unknown): AccessDenied['reason'] {
  return value === 'user-denied' || value === 'expired' || value === 'policy' ? value : 'policy';
}

async function tryOpen(
  envelope: Envelope,
  pending: PendingAccessRequest,
  networkIds: string[],
  responsePrivateKey: CryptoKey,
  now: () => number,
): Promise<{ networkId: string; payload: unknown } | null> {
  if (envelope.from.role !== 'mas') return null;
  const recipientParty: PartyRef = {
    role: 'device',
    id: pending.deviceId,
    signPublicKey: pending.devicePublicKeyHex,
    encPublicKey: pending.responsePublicKey,
  };
  for (const networkId of networkIds) {
    try {
      const opened = await openEnvelope(envelope, {
        recipientEncPrivateKey: responsePrivateKey,
        recipientParty,
        networkId,
        now: now(),
      });
      return { networkId, payload: opened.payload };
    } catch {
      // The envelope may be for another network; try the next candidate.
    }
  }
  return null;
}

async function handleEnvelope(
  envelope: Envelope,
  options: WaitForAccessDecisionOptions,
  networkIds: string[],
  responsePrivateKey: CryptoKey,
): Promise<AccessDecision | null> {
  if (envelope.kind !== 'access.granted' && envelope.kind !== 'access.denied') return null;
  const now = options.now ?? (() => Date.now());
  const opened = await tryOpen(envelope, options.pending, networkIds, responsePrivateKey, now);
  if (opened === null) {
    options.logger?.({ type: 'ignored', messageId: envelope.id, reason: 'undecryptable' });
    return null;
  }
  if (envelope.kind === 'access.denied') {
    const denied = opened.payload as Partial<AccessDenied>;
    if (denied === null || typeof denied !== 'object' || denied.requestId !== options.pending.request.requestId) {
      options.logger?.({ type: 'ignored', messageId: envelope.id, reason: 'request-id-mismatch' });
      return null;
    }
    const decision: AccessDecision = {
      kind: 'denied',
      envelope,
      denied: {
        requestId: typeof denied.requestId === 'string' ? denied.requestId : '',
        reason: deniedReason(denied.reason),
      },
    };
    options.logger?.({ type: 'denied', messageId: envelope.id, reason: decision.denied.reason });
    return decision;
  }

  const granted = opened.payload as AccessGrantedWithApproval;
  try {
    await verifyAccessGranted(granted, options.pending, opened.networkId, { now: now() });
  } catch (error) {
    options.logger?.({
      type: 'invalid-grant',
      messageId: envelope.id,
      reason: error instanceof AccessClientError ? error.code : 'GRANT_INVALID',
    });
    return null;
  }
  options.logger?.({ type: 'granted', messageId: envelope.id });
  return { kind: 'granted', envelope, granted };
}

/**
 * Decode a single envelope (e.g. a grant file captured by an operator).
 * Returns null when it is not a decryptable access decision for this request.
 */
export async function decideAccessEnvelope(options: {
  envelope: Envelope;
  pending: PendingAccessRequest;
  networkIds: string[];
  now?: number;
  logger?: AccessSessionLogger;
}): Promise<AccessDecision | null> {
  const networkIds = normaliseNetworkIds(options.networkIds);
  if (networkIds.length === 0) {
    throw new AccessClientError(
      'NETWORK_UNKNOWN',
      'a network id is required to decrypt access.granted (set networkHint.id or pass --network-id)',
    );
  }
  const responsePrivateKey = await importResponsePrivateKey(options.pending.responsePrivateKeyPkcs8);
  const now = options.now ?? Date.now();
  return await handleEnvelope(
    options.envelope,
    {
      pending: options.pending,
      networkIds,
      now: () => now,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    },
    networkIds,
    responsePrivateKey,
  );
}

/**
 * Wait for the MAS response. Transport reconnects are handled by the client
 * transport; `retries` only covers failures before the subscription is established.
 */
export async function waitForAccessDecision(
  options: WaitForAccessDecisionOptions,
): Promise<AccessDecision> {
  const networkIds = normaliseNetworkIds(options.networkIds);
  if (networkIds.length === 0) {
    throw new AccessClientError(
      'NETWORK_UNKNOWN',
      'a network id is required to decrypt access.granted (set networkHint.id or pass --network-id)',
    );
  }
  const now = options.now ?? (() => Date.now());
  const remaining = options.pending.expiresAt - now();
  if (remaining <= 0) {
    throw new AccessClientError('ACCESS_EXPIRED', 'access request has expired; create a new request');
  }
  const timeoutMs = Math.min(options.timeoutMs ?? remaining, remaining);
  const responsePrivateKey = await importResponsePrivateKey(options.pending.responsePrivateKeyPkcs8);
  const transport = options.transportFactory !== undefined
    ? options.transportFactory({
      relayUrl: options.pending.relayUrl,
      topicId: options.pending.topicId,
      ...(options.pending.topicToken !== undefined ? { token: options.pending.topicToken } : {}),
    })
    : new NtfyClientTransport({
      relays: [{
        url: options.pending.relayUrl,
        ...(options.pending.topicToken !== undefined ? { token: options.pending.topicToken } : {}),
        subscribeMode: 'websocket',
      }],
      backoff: { initialMs: 250, maxMs: 10_000, multiplier: 2, jitter: 0.2 },
    });

  return await new Promise<AccessDecision>((resolve, reject) => {
    let settled = false;
    let subscription: (() => void) | null = null;
    let timer: NodeJS.Timeout | null = null;
    const retries = options.retries ?? 3;
    const retryDelayMs = options.retryDelayMs ?? 500;

    const cleanup = async (): Promise<void> => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const current = subscription;
      subscription = null;
      if (current !== null) {
        try {
          current();
        } catch {
          // ignore
        }
      }
      try {
        await transport.close();
      } catch {
        // ignore
      }
    };

    const finish = (decision: AccessDecision): void => {
      if (settled) return;
      settled = true;
      void cleanup();
      resolve(decision);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      void cleanup();
      reject(error);
    };

    timer = setTimeout(() => {
      fail(new AccessClientError('ACCESS_EXPIRED', 'timed out waiting for access decision'));
    }, timeoutMs);
    timer.unref?.();

    void (async () => {
      let attempt = 0;
      while (true) {
        try {
          subscription = await transport.subscribe(options.pending.topicId, async (envelope) => {
            if (settled) return;
            const decision = await handleEnvelope(envelope, options, networkIds, responsePrivateKey);
            if (decision !== null) finish(decision);
          });
          if (settled) {
            const late = subscription;
            subscription = null;
            if (late !== null) late();
            return;
          }
          options.logger?.({ type: 'subscribed' });
          return;
        } catch (error) {
          if (settled) return;
          attempt += 1;
          if (attempt > retries) {
            fail(new AccessClientError(
              'TRANSPORT',
              error instanceof TransportError ? error.message : 'cannot subscribe to the response topic',
            ));
            return;
          }
          options.logger?.({ type: 'transport', reason: 'subscribe-retry' });
          await new Promise((resolve) => setTimeout(resolve, backoffDelay(attempt - 1, {
            initialMs: retryDelayMs,
            maxMs: Math.max(retryDelayMs, 5_000),
            jitter: 0,
          })));
        }
      }
    })();
  });
}

/**
 * Publish an already-sealed access.request envelope. The request content is
 * opaque ciphertext; the access client only uses this helper when a caller has
 * MAS keys. The QR flow itself publishes nothing in plaintext.
 */
export async function publishAccessRequestEnvelope(
  transport: ClientTransport,
  topicId: string,
  envelope: Envelope,
): Promise<{ relayUrl?: string }> {
  if (envelope.kind !== 'access.request') {
    throw new AccessClientError('USAGE', 'only access.request envelopes may be published here');
  }
  if (typeof topicId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(topicId)) {
    throw new AccessClientError('USAGE', 'topicId is invalid');
  }
  return await transport.publish(topicId, envelope, { ttlSeconds: 600, priority: 4 });
}
