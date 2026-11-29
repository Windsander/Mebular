// Transport abstraction shared by the MAS, transports and the app.
// A transport moves opaque envelopes; it never decrypts or authorizes.

import type { Envelope } from './types.js';

export type TransportHealth = 'healthy' | 'degraded' | 'unreachable';

export interface TransportPublishResult {
  relayMessageId?: string;
  relayUrl?: string;
}

export type EnvelopeHandler = (envelope: Envelope) => void | Promise<void>;

export interface Transport {
  readonly name: string;
  publish(topicId: string, envelope: Envelope): Promise<TransportPublishResult>;
  subscribe(topicId: string, handler: EnvelopeHandler): Promise<() => void>;
  health(): Promise<TransportHealth>;
  close(): Promise<void>;
}
