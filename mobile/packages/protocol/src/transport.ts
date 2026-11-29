// Transport contracts shared by the MAS, transports, access client and app.
// A transport moves opaque envelopes; it never decrypts or authorizes.

import type { Envelope } from './types.js';

export type TransportHealthState = 'healthy' | 'degraded' | 'unreachable';

export interface TransportRoute {
  /** Relay base URL (ntfy/direct). Omitted for the local/test transport. */
  relayUrl?: string;
  /** Opaque per-controller, per-device or MAS inbox topic. */
  topicId: string;
}

export interface TransportHealth {
  name: string;
  status: TransportHealthState;
  lastSuccessAt?: number;
  lastErrorCode?: string;
}

export interface InboundContext {
  transport: Transport;
  route: TransportRoute;
}

export type InboundHandler = (envelope: Envelope, context: InboundContext) => Promise<void>;

/**
 * MAS-side transport: one transport instance can subscribe to its inbox and
 * publish to arbitrary routes (controller topics, device response topics).
 * E4 provides the ntfy/direct implementations/adapters.
 */
export interface Transport {
  readonly name: string;
  start(handler: InboundHandler): Promise<void>;
  publish(envelope: Envelope, route: TransportRoute): Promise<void>;
  stop(): Promise<void>;
  health(): Promise<TransportHealth>;
}

export interface ClientPublishResult {
  relayMessageId?: string;
  relayUrl?: string;
}

export type ClientEnvelopeHandler = (envelope: Envelope, meta: { relayUrl?: string; relayMessageId?: string }) => void | Promise<void>;

/**
 * App / access-client side transport: explicitly topic-scoped publish/subscribe.
 * E4's ntfy/direct clients implement this shape.
 */
export interface ClientTransport {
  readonly name: string;
  publish(topicId: string, envelope: Envelope, options?: { ttlSeconds?: number; priority?: number }): Promise<ClientPublishResult>;
  subscribe(topicId: string, handler: ClientEnvelopeHandler): Promise<() => void>;
  health(): Promise<TransportHealthState>;
  close(): Promise<void>;
}
