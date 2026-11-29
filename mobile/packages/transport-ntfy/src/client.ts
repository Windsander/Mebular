// ClientTransport adapter for the shared Mobile v1 contract:
//   publish(topicId, envelope, options) / subscribe(topicId, handler) / health / close
// Topic clients are cached, so one instance can serve a controller and device topic.

import type {
  ClientEnvelopeHandler,
  ClientPublishResult,
  ClientTransport,
  Envelope,
  TransportHealthState,
} from '@mebular/mobile-protocol';
import type { BackoffOptions } from './backoff.js';
import { NtfyTopicTransport } from './ntfy.js';
import { TransportError, type NtfyLogger, type NtfyRelayConfig } from './types.js';
import type { WebSocketLike } from './relay-subscriber.js';
import type { DedupeOptions } from './dedupe.js';

export interface NtfyClientTransportOptions {
  /** Relay origins; topic is supplied per publish/subscribe call. */
  relays: Array<Pick<NtfyRelayConfig, 'url' | 'token' | 'ttlSeconds' | 'priority' | 'subscribeMode'>>;
  tokenForTopic?: (topicId: string, relayUrl: string) => string | undefined;
  dedupe?: DedupeOptions;
  backoff?: BackoffOptions;
  logger?: NtfyLogger;
  now?: () => number;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocketLike;
  publishTimeoutMs?: number;
}

function requireTopic(topicId: string): string {
  if (typeof topicId !== 'string' || topicId.length === 0) {
    throw new TransportError('BAD_REQUEST', 'topicId is required');
  }
  return topicId;
}

export class NtfyClientTransport implements ClientTransport {
  readonly name = 'ntfy';
  private readonly options: NtfyClientTransportOptions;
  private readonly topics = new Map<string, NtfyTopicTransport>();
  private closed = false;

  constructor(options: NtfyClientTransportOptions) {
    if (!Array.isArray(options.relays) || options.relays.length === 0) {
      throw new TransportError('BAD_REQUEST', 'at least one ntfy relay is required');
    }
    this.options = options;
  }

  async publish(
    topicId: string,
    envelope: Envelope,
    options: { ttlSeconds?: number; priority?: number } = {},
  ): Promise<ClientPublishResult> {
    if (this.closed) throw new TransportError('CLOSED', 'transport is closed');
    const topic = requireTopic(topicId);
    const client = this.clientFor(topic);
    const result = await client.publish(envelope, {
      ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
      ...(options.priority !== undefined ? { priority: options.priority as 1 | 2 | 3 | 4 | 5 } : {}),
    });
    const first = result.results.find((relay) => relay.ok);
    return {
      ...(first !== undefined ? { relayUrl: first.url } : {}),
    };
  }

  async subscribe(topicId: string, handler: ClientEnvelopeHandler): Promise<() => void> {
    if (this.closed) throw new TransportError('CLOSED', 'transport is closed');
    if (typeof handler !== 'function') throw new TransportError('BAD_REQUEST', 'handler is required');
    const topic = requireTopic(topicId);
    const client = this.clientFor(topic);
    const subscription = await client.subscribe((envelope, meta) => handler(envelope, {
      relayUrl: meta.relay,
      ...(meta.relayMessageId !== undefined ? { relayMessageId: meta.relayMessageId } : {}),
    }));
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      void subscription.close();
    };
  }

  async health(): Promise<TransportHealthState> {
    if (this.closed || this.topics.size === 0) return 'unreachable';
    const states = [...this.topics.values()].map((client) => client.health().state);
    if (states.every((state) => state === 'healthy')) return 'healthy';
    if (states.some((state) => state === 'healthy' || state === 'degraded')) return 'degraded';
    return 'unreachable';
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const clients = [...this.topics.values()];
    this.topics.clear();
    await Promise.all(clients.map((client) => client.close()));
  }

  private clientFor(topicId: string): NtfyTopicTransport {
    const existing = this.topics.get(topicId);
    if (existing !== undefined) return existing;
    const relays: NtfyRelayConfig[] = this.options.relays.map((relay) => {
      const token = relay.token ?? this.options.tokenForTopic?.(topicId, relay.url);
      return {
        ...relay,
        topic: topicId,
        ...(token !== undefined ? { token } : {}),
      };
    });
    const client = new NtfyTopicTransport({
      relays,
      ...(this.options.dedupe !== undefined ? { dedupe: this.options.dedupe } : {}),
      ...(this.options.backoff !== undefined ? { backoff: this.options.backoff } : {}),
      ...(this.options.logger !== undefined ? { logger: this.options.logger } : {}),
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
      ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.webSocketFactory !== undefined ? { webSocketFactory: this.options.webSocketFactory } : {}),
      ...(this.options.publishTimeoutMs !== undefined ? { publishTimeoutMs: this.options.publishTimeoutMs } : {}),
    });
    this.topics.set(topicId, client);
    return client;
  }
}

export function createNtfyClientTransport(options: NtfyClientTransportOptions): NtfyClientTransport {
  return new NtfyClientTransport(options);
}
