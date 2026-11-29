// MAS-side adapter for the shared Mobile v1 Transport contract:
//   name / start(handler) / publish(envelope, route) / stop / health
//
// The MAS subscribes to one inbox topic but publishes to per-device response
// topics chosen after scanning an access request. Topic clients are created
// lazily and cached; this adapter does not assume a single topic.

import type {
  Envelope,
  InboundHandler,
  Transport as MasTransportContract,
  TransportHealth,
  TransportRoute,
} from '@mebular/mobile-protocol';
import { NtfyTopicTransport, type NtfyTopicTransportOptions } from './ntfy.js';
import type {
  NtfyLogger,
  NtfyRelayConfig,
  PublishResult,
  RelayHealth,
  TransportHealthState,
} from './types.js';
import { TransportError } from './types.js';

export interface MasTransportOptions {
  /** Relay origins with their inbox token; tokens are never logged. */
  relays: Array<Pick<NtfyRelayConfig, 'url' | 'token' | 'ttlSeconds' | 'priority' | 'subscribeMode'>>;
  /** MAS inbox topic subscribed by start(). */
  inboxTopic: string;
  /** Optional per-topic publish token (operator config; never from QR data). */
  topicToken?: (topicId: string, relayUrl: string) => string | undefined;
  /** Optional relay selection hook; default = all configured relays. */
  selectRelays?: (route: TransportRoute, relays: NtfyRelayConfig[]) => NtfyRelayConfig[];
  defaultTtlSeconds?: number;
  defaultPriority?: 1 | 2 | 3 | 4 | 5;
  dedupe?: NtfyTopicTransportOptions['dedupe'];
  backoff?: NtfyTopicTransportOptions['backoff'];
  logger?: NtfyLogger;
  now?: () => number;
  fetchImpl?: typeof fetch;
  webSocketFactory?: NtfyTopicTransportOptions['webSocketFactory'];
  publishTimeoutMs?: number;
}

function normaliseBase(relay: MasTransportOptions['relays'][number]): NtfyRelayConfig {
  const url = new URL(relay.url);
  if (url.protocol === 'wss:') url.protocol = 'https:';
  else if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TransportError('BAD_REQUEST', 'relay url must be http(s) or ws(s)');
  }
  return {
    ...relay,
    url: url.toString().replace(/\/+$/, ''),
    topic: '',
  };
}

function routeTopic(route: TransportRoute): string {
  if (route === null || typeof route !== 'object') {
    throw new TransportError('BAD_REQUEST', 'publish route is required');
  }
  if (typeof route.topicId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(route.topicId)) {
    throw new TransportError('BAD_REQUEST', 'publish route.topicId is invalid');
  }
  return route.topicId;
}

function aggregate(relays: RelayHealth[]): TransportHealthState {
  if (relays.length === 0) return 'unreachable';
  const connected = relays.filter((relay) => relay.connected).length;
  if (connected === relays.length) return 'healthy';
  if (connected > 0) return 'degraded';
  return relays.some((relay) => relay.state === 'degraded') ? 'degraded' : 'unreachable';
}

export class NtfyMasTransport implements MasTransportContract {
  readonly name = 'ntfy';
  private readonly bases: NtfyRelayConfig[];
  private readonly inboxTopic: string;
  private readonly options: MasTransportOptions;
  private readonly handlers = new Set<InboundHandler>();
  private readonly topicClients = new Map<string, NtfyTopicTransport>();
  private inbox: NtfyTopicTransport | null = null;
  private stopped = false;
  private lastSuccessAt: number | undefined;
  private lastErrorCode: string | undefined;

  constructor(options: MasTransportOptions) {
    if (!Array.isArray(options.relays) || options.relays.length === 0) {
      throw new TransportError('BAD_REQUEST', 'at least one relay is required');
    }
    if (typeof options.inboxTopic !== 'string' || options.inboxTopic.length === 0) {
      throw new TransportError('BAD_REQUEST', 'inboxTopic is required');
    }
    this.options = options;
    this.bases = options.relays.map(normaliseBase);
    this.inboxTopic = options.inboxTopic;
  }

  async start(handler: InboundHandler): Promise<void> {
    if (this.stopped) throw new TransportError('CLOSED', 'transport is stopped');
    if (typeof handler !== 'function') throw new TransportError('BAD_REQUEST', 'handler is required');
    this.handlers.add(handler);
    if (this.inbox === null) {
      this.inbox = new NtfyTopicTransport({
        relays: this.bases.map((base) => ({ ...base, topic: this.inboxTopic })),
        ...(this.options.dedupe !== undefined ? { dedupe: this.options.dedupe } : {}),
        ...(this.options.backoff !== undefined ? { backoff: this.options.backoff } : {}),
        ...(this.options.logger !== undefined ? { logger: this.options.logger } : {}),
        ...(this.options.now !== undefined ? { now: this.options.now } : {}),
        ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.webSocketFactory !== undefined ? { webSocketFactory: this.options.webSocketFactory } : {}),
        ...(this.options.publishTimeoutMs !== undefined ? { publishTimeoutMs: this.options.publishTimeoutMs } : {}),
      });
      await this.inbox.subscribe(async (envelope) => {
        for (const registered of this.handlers) {
          await registered(envelope, { transport: this, route: { topicId: this.inboxTopic } });
        }
      });
    }
  }

  async publish(envelope: Envelope, route: TransportRoute): Promise<void> {
    if (this.stopped) throw new TransportError('CLOSED', 'transport is stopped');
    const topicId = routeTopic(route);
    const options = {
      ttlSeconds: this.options.defaultTtlSeconds ?? 600,
      priority: this.options.defaultPriority ?? 4,
    };
    const selected = this.select(route);
    if (selected.length === 0) {
      this.lastErrorCode = 'NETWORK_UNREACHABLE';
      throw new TransportError('NETWORK_UNREACHABLE', 'no relay matches the publish route');
    }
    const client = this.clientFor(topicId, selected);
    try {
      await client.publish(envelope, options);
      this.lastSuccessAt = (this.options.now ?? (() => Date.now()))();
      this.lastErrorCode = undefined;
    } catch (error) {
      this.lastErrorCode = error instanceof TransportError ? error.code : 'INTERNAL';
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.handlers.clear();
    const inbox = this.inbox;
    this.inbox = null;
    if (inbox !== null) await inbox.close();
    const clients = [...this.topicClients.values()];
    this.topicClients.clear();
    await Promise.all(clients.map((client) => client.close()));
  }

  async health(): Promise<TransportHealth> {
    const inboxHealth = this.inbox?.health();
    const status = this.inbox !== null
      ? inboxHealth!.state
      : aggregate(this.bases.map((relay) => ({
        url: relay.url,
        topic: this.inboxTopic,
        state: 'unreachable',
        connected: false,
        reconnectAttempts: 0,
      })));
    return {
      name: this.name,
      status,
      ...(this.lastSuccessAt !== undefined ? { lastSuccessAt: this.lastSuccessAt } : {}),
      ...(this.lastErrorCode !== undefined ? { lastErrorCode: this.lastErrorCode } : {}),
    };
  }

  private select(route: TransportRoute): NtfyRelayConfig[] {
    if (this.options.selectRelays !== undefined) {
      return this.options.selectRelays(route, this.bases.map((base) => ({ ...base })));
    }
    if (route.relayUrl === undefined) {
      return this.bases.map((base) => this.relayFor(base, route.topicId));
    }
    let relayUrl: string;
    try {
      const routeRelay = new URL(route.relayUrl);
      if (routeRelay.protocol === 'wss:') routeRelay.protocol = 'https:';
      else if (routeRelay.protocol === 'ws:') routeRelay.protocol = 'http:';
      relayUrl = routeRelay.toString().replace(/\/+$/, '');
    } catch {
      throw new TransportError('BAD_REQUEST', 'route.relayUrl is invalid');
    }
    const configured = this.bases.find((base) => base.url === relayUrl);
    if (configured === undefined) {
      // QR/controller data must never make the MAS publish to an arbitrary URL
      // (SSRF). Only operator-configured relays are allowed.
      throw new TransportError('BAD_REQUEST', 'route.relayUrl is not a configured relay');
    }
    return [this.relayFor(configured, route.topicId)];
  }

  private relayFor(base: NtfyRelayConfig, topicId: string): NtfyRelayConfig {
    const { token: _inboxToken, ...rest } = base;
    const token = topicId === this.inboxTopic
      ? base.token
      : this.options.topicToken?.(topicId, base.url);
    return {
      ...rest,
      topic: topicId,
      ...(token !== undefined ? { token } : {}),
    };
  }

  private clientFor(topicId: string, relays: NtfyRelayConfig[]): NtfyTopicTransport {
    const key = `${topicId}|${relays.map((relay) => `${relay.url}#${relay.token ?? ''}`).join(',')}`;
    const existing = this.topicClients.get(key);
    if (existing !== undefined) return existing;
    const client = new NtfyTopicTransport({
      relays: relays.map((relay) => ({ ...relay, topic: topicId })),
      ...(this.options.backoff !== undefined ? { backoff: this.options.backoff } : {}),
      ...(this.options.logger !== undefined ? { logger: this.options.logger } : {}),
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
      ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.webSocketFactory !== undefined ? { webSocketFactory: this.options.webSocketFactory } : {}),
      ...(this.options.publishTimeoutMs !== undefined ? { publishTimeoutMs: this.options.publishTimeoutMs } : {}),
    });
    this.topicClients.set(key, client);
    return client;
  }
}

export function createMasTransport(options: MasTransportOptions): MasTransportContract {
  return new NtfyMasTransport(options);
}

export type { PublishResult };
