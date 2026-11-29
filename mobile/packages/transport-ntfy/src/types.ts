// Internal ntfy transport types plus the shared Mobile v1 contracts.
// Public client/MAS interfaces come from @mebular/mobile-protocol; this package
// must not define a second, incompatible Transport contract.

import type { Envelope, TransportHealthState } from '@mebular/mobile-protocol';

export type {
  ClientEnvelopeHandler,
  ClientPublishResult,
  ClientTransport,
  InboundContext,
  InboundHandler,
  Transport,
  TransportHealth,
  TransportHealthState,
  TransportRoute,
} from '@mebular/mobile-protocol';
export type {
  Transport as MasTransportContract,
  TransportHealth as SharedTransportHealth,
} from '@mebular/mobile-protocol';

export interface RelayHealth {
  url: string;
  topic: string;
  state: TransportHealthState;
  connected: boolean;
  lastConnectedAt?: number;
  lastMessageAt?: number;
  lastError?: string;
  reconnectAttempts: number;
  nextRetryAt?: number;
}

/** Detailed ntfy health for diagnostics. The shared contract exposes only the state. */
export interface NtfyHealth {
  state: TransportHealthState;
  relays: RelayHealth[];
  lastMessageAt?: number;
  lastPublishAt?: number;
}

export interface PublishOptions {
  /** ntfy X-TTL. Must be a positive integer number of seconds. */
  ttlSeconds?: number;
  /** ntfy X-Priority (1 lowest, 5 highest). */
  priority?: 1 | 2 | 3 | 4 | 5;
}

export interface RelayPublishResult {
  url: string;
  topic: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface PublishResult {
  messageId: string;
  delivered: number;
  failed: number;
  results: RelayPublishResult[];
}

export interface NtfyMessageMeta {
  relay: string;
  topic: string;
  receivedAt: number;
  /** ntfy's own message id, useful for `since` on reconnect. */
  relayMessageId?: string;
}

export type NtfyEnvelopeHandler = (
  envelope: Envelope,
  meta: NtfyMessageMeta,
) => void | Promise<void>;

export interface NtfySubscription {
  close(): Promise<void>;
}

export type NtfyLogEvent =
  | { type: 'connect'; relay: string; topic: string }
  | { type: 'disconnect'; relay: string; topic: string; error?: string }
  | { type: 'publish'; relay: string; topic: string; messageId: string; status?: number }
  | { type: 'message'; relay: string; topic: string; messageId: string }
  | { type: 'duplicate'; relay: string; topic: string; messageId: string }
  | { type: 'invalid-frame'; relay: string; topic: string; reason: string }
  | { type: 'error'; relay: string; topic: string; error: string };

export type NtfyLogger = (event: NtfyLogEvent) => void;

/** A relay-specific failure that callers can map to MobileError codes. */
export class TransportError extends Error {
  constructor(
    readonly code: 'NETWORK_UNREACHABLE' | 'BAD_REQUEST' | 'CLOSED',
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'TransportError';
  }
}

export interface NtfyRelayConfig {
  /** Relay origin, optionally with a path prefix, e.g. https://ntfy.sh or https://relay.example/ntfy. */
  url: string;
  /** Opaque topic id from the contract. Never a task or network name. */
  topic: string;
  /** Topic bearer token. Never logged, never put in a URL. */
  token?: string;
  /** Default TTL for publishes to this relay. */
  ttlSeconds?: number;
  /** Default priority for publishes to this relay. */
  priority?: 1 | 2 | 3 | 4 | 5;
  /** Subscription mechanism. WebSocket is the contract default. */
  subscribeMode?: 'websocket' | 'json';
}

export interface NtfyMessage {
  id: string;
  time?: number;
  event: string;
  topic?: string;
  message?: string;
  title?: string;
  priority?: number;
  tags?: string[];
}
