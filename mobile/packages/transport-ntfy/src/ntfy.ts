// ntfy-compatible multi-relay transport. Wire contract: MOBILE_CONTRACT.md §11.1.
//
// - publish: POST <relay>/<topic> with a JSON envelope body and X-TTL/X-Priority.
// - subscribe: wss://<relay>/<topic>/ws or GET <relay>/<topic>/json (NDJSON).
// - multi-relay: publish to all, subscribe to all, dedupe by envelope id.
// - token: Authorization: Bearer <topicToken>; tokens never appear in logs/URLs.

import type { Envelope } from '@mebular/mobile-protocol';
import { EnvelopeDedupe, type DedupeOptions } from './dedupe.js';
import { parseEnvelopeFrame } from './envelope.js';
import { NtfyRelaySubscriber, relayHttpUrl, type WebSocketLike } from './relay-subscriber.js';
import type {
  NtfyRelayConfig,
  PublishOptions,
  PublishResult,
  RelayHealth,
  RelayPublishResult,
  NtfyEnvelopeHandler,
  NtfyHealth,
  NtfyLogger,
  TransportHealthState,
  NtfySubscription,
} from './types.js';
import { TransportError } from './types.js';
import type { BackoffOptions } from './backoff.js';

export interface NtfyTopicTransportOptions {
  relays: NtfyRelayConfig[];
  dedupe?: DedupeOptions;
  backoff?: BackoffOptions;
  logger?: NtfyLogger;
  now?: () => number;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocketLike;
  publishTimeoutMs?: number;
}

interface SubscriptionState {
  readonly relay: NtfyRelayConfig;
  readonly subscriber: NtfyRelaySubscriber;
}

function normaliseRelay(relay: NtfyRelayConfig): NtfyRelayConfig {
  if (typeof relay.url !== 'string' || relay.url.length === 0) {
    throw new TransportError('BAD_REQUEST', 'relay url is required');
  }
  if (typeof relay.topic !== 'string' || relay.topic.length === 0) {
    throw new TransportError('BAD_REQUEST', 'relay topic is required');
  }
  const parsed = new URL(relay.url);
  if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  else if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TransportError('BAD_REQUEST', 'relay url must be http(s) or ws(s)');
  }
  return {
    ...relay,
    url: parsed.toString().replace(/\/+$/, ''),
  };
}

function aggregateState(relays: RelayHealth[]): TransportHealthState {
  if (relays.length === 0) return 'unreachable';
  const connected = relays.filter((relay) => relay.connected).length;
  if (connected === relays.length) return 'healthy';
  if (connected > 0) return 'degraded';
  const retrying = relays.some((relay) => relay.state === 'degraded');
  return retrying ? 'degraded' : 'unreachable';
}

export class NtfyTopicTransport {
  readonly relays: NtfyRelayConfig[];
  private readonly dedupe: EnvelopeDedupe;
  private readonly backoff?: BackoffOptions;
  private readonly logger?: NtfyLogger;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocketLike;
  private readonly publishTimeoutMs: number;

  private readonly handlers = new Set<NtfyEnvelopeHandler>();
  private subscriptions: SubscriptionState[] = [];
  private subscribing = false;
  private closed = false;
  private lastMessageAt: number | undefined;
  private lastPublishAt: number | undefined;

  constructor(options: NtfyTopicTransportOptions) {
    if (!Array.isArray(options.relays) || options.relays.length === 0) {
      throw new TransportError('BAD_REQUEST', 'at least one ntfy relay is required');
    }
    const seen = new Set<string>();
    this.relays = options.relays.map((relay) => {
      const normalised = normaliseRelay(relay);
      const key = `${normalised.url}|${normalised.topic}`;
      if (seen.has(key)) throw new TransportError('BAD_REQUEST', 'duplicate ntfy relay/topic');
      seen.add(key);
      return normalised;
    });
    this.dedupe = new EnvelopeDedupe(options.dedupe);
    this.backoff = options.backoff;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory = options.webSocketFactory;
    this.publishTimeoutMs = options.publishTimeoutMs ?? 10_000;
  }

  async publish(envelope: Envelope, options: PublishOptions = {}): Promise<PublishResult> {
    if (this.closed) throw new TransportError('CLOSED', 'transport is closed');
    if (envelope === null || typeof envelope !== 'object' || envelope.v !== 1 || typeof envelope.id !== 'string') {
      throw new TransportError('BAD_REQUEST', 'an envelope with v=1 and id is required');
    }
    const body = JSON.stringify(envelope);
    const results = await Promise.all(
      this.relays.map((relay) => this.publishToRelay(relay, body, envelope.id, options)),
    );
    const delivered = results.filter((result) => result.ok).length;
    const failed = results.length - delivered;
    this.lastPublishAt = this.now();
    if (delivered === 0) {
      throw new TransportError('NETWORK_UNREACHABLE', 'no ntfy relay accepted the envelope', results);
    }
    return { messageId: envelope.id, delivered, failed, results };
  }

  async subscribe(handler: NtfyEnvelopeHandler): Promise<NtfySubscription> {
    if (this.closed) throw new TransportError('CLOSED', 'transport is closed');
    if (typeof handler !== 'function') throw new TransportError('BAD_REQUEST', 'handler is required');
    this.handlers.add(handler);
    await this.startSubscriptions();
    return {
      close: async () => {
        this.handlers.delete(handler);
        if (this.handlers.size === 0) await this.stopSubscriptions();
      },
    };
  }

  health(): NtfyHealth {
    const relays = this.subscriptions.length > 0
      ? this.subscriptions.map(({ subscriber }) => subscriber.health())
      : this.relays.map((relay): RelayHealth => ({
        url: relay.url,
        topic: relay.topic,
        state: 'unreachable',
        connected: false,
        reconnectAttempts: 0,
      }));
    return {
      state: aggregateState(relays),
      relays,
      ...(this.lastMessageAt !== undefined ? { lastMessageAt: this.lastMessageAt } : {}),
      ...(this.lastPublishAt !== undefined ? { lastPublishAt: this.lastPublishAt } : {}),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
    await this.stopSubscriptions();
  }

  private async startSubscriptions(): Promise<void> {
    if (this.subscribing || this.subscriptions.length > 0 || this.closed) return;
    this.subscribing = true;
    try {
      for (const relay of this.relays) {
        const subscriber = new NtfyRelaySubscriber({
          relay,
          ...(this.backoff !== undefined ? { backoff: this.backoff } : {}),
          ...(this.logger !== undefined ? { logger: this.logger } : {}),
          ...(this.webSocketFactory !== undefined ? { webSocketFactory: this.webSocketFactory } : {}),
          now: this.now,
          onMessage: (message) => this.onRawMessage(relay, message),
        });
        this.subscriptions.push({ relay, subscriber });
        subscriber.start();
      }
    } finally {
      this.subscribing = false;
    }
  }

  private async stopSubscriptions(): Promise<void> {
    const subscriptions = this.subscriptions;
    this.subscriptions = [];
    await Promise.all(subscriptions.map(({ subscriber }) => subscriber.stop()));
  }

  private onRawMessage(relay: NtfyRelayConfig, message: { id: string; event: string; message?: string }): void {
    if (message.event !== 'message' || typeof message.message !== 'string') return;
    const envelope = parseEnvelopeFrame(message.message);
    if (envelope === null) {
      this.logger?.({ type: 'invalid-frame', relay: relay.url, topic: relay.topic, reason: 'not a v1 envelope' });
      return;
    }
    if (!this.dedupe.accept(envelope.id)) {
      this.logger?.({ type: 'duplicate', relay: relay.url, topic: relay.topic, messageId: envelope.id });
      return;
    }
    this.lastMessageAt = this.now();
    this.logger?.({ type: 'message', relay: relay.url, topic: relay.topic, messageId: envelope.id });
    const meta = {
      relay: relay.url,
      topic: relay.topic,
      receivedAt: this.now(),
      relayMessageId: message.id,
    };
    for (const handler of this.handlers) {
      try {
        const result = handler(envelope, meta);
        if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch((error) => {
            this.logger?.({ type: 'error', relay: relay.url, topic: relay.topic, error: String(error).slice(0, 500) });
          });
        }
      } catch (error) {
        this.logger?.({ type: 'error', relay: relay.url, topic: relay.topic, error: String(error).slice(0, 500) });
      }
    }
  }

  private async publishToRelay(
    relay: NtfyRelayConfig,
    body: string,
    messageId: string,
    options: PublishOptions,
  ): Promise<RelayPublishResult> {
    const url = relayHttpUrl(relay);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(relay.token !== undefined && relay.token.length > 0
        ? { authorization: `Bearer ${relay.token}` }
        : {}),
    };
    const ttl = options.ttlSeconds ?? relay.ttlSeconds;
    if (ttl !== undefined) {
      if (!Number.isInteger(ttl) || ttl <= 0 || ttl > 2_419_200) {
        throw new TransportError('BAD_REQUEST', 'ttlSeconds must be a positive integer within ntfy limits');
      }
      headers['x-ttl'] = String(ttl);
    }
    const priority = options.priority ?? relay.priority;
    if (priority !== undefined) {
      if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
        throw new TransportError('BAD_REQUEST', 'priority must be an integer from 1 to 5');
      }
      headers['x-priority'] = String(priority);
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), this.publishTimeoutMs);
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      if (!response.ok) {
        this.logger?.({
          type: 'publish',
          relay: relay.url,
          topic: relay.topic,
          messageId,
          status: response.status,
        });
        return {
          url: relay.url,
          topic: relay.topic,
          ok: false,
          status: response.status,
          error: `HTTP ${response.status}`,
        };
      }
      this.logger?.({
        type: 'publish',
        relay: relay.url,
        topic: relay.topic,
        messageId,
        status: response.status,
      });
      return { url: relay.url, topic: relay.topic, ok: true, status: response.status };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const safe = message.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 500);
      this.logger?.({ type: 'error', relay: relay.url, topic: relay.topic, error: safe });
      return {
        url: relay.url,
        topic: relay.topic,
        ok: false,
        error: safe,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
