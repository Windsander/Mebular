// LAN direct WebSocket client with hello/welcome handshake, health, dedupe and
// reconnect/backoff. Same envelope bytes as the relay path; E2E crypto is
// unchanged. See MOBILE_CONTRACT.md §11.2.

import WebSocket from 'ws';
import type {
  ClientEnvelopeHandler,
  ClientPublishResult,
  ClientTransport,
  Envelope,
  TransportHealthState,
} from '@mebular/mobile-protocol';
import {
  EnvelopeDedupe,
  TransportError,
  backoffDelay,
  parseEnvelopeFrame,
  type BackoffOptions,
  type NtfyLogger,
  type RelayHealth,
} from '@mebular/mobile-transport-ntfy';
import {
  DIRECT_PROTOCOL_VERSION,
  parseJsonFrame,
  type DirectErrorFrame,
  type DirectHelloFrame,
  type DirectPongFrame,
  type DirectWelcomeFrame,
} from './frames.js';

export interface DirectTransportOptions {
  urls: string[];
  peerId: string;
  token?: string;
  capabilities?: string[];
  dedupe?: { ttlMs?: number; maxEntries?: number; now?: () => number };
  backoff?: BackoffOptions;
  handshakeTimeoutMs?: number;
  logger?: NtfyLogger;
  now?: () => number;
  webSocketFactory?: (url: string) => WebSocket;
}

interface EndpointState {
  readonly url: string;
  socket: WebSocket | null;
  connected: boolean;
  connecting: boolean;
  attempts: number;
  lastConnectedAt?: number;
  lastMessageAt?: number;
  lastError?: string;
  nextRetryAt?: number;
  reconnectTimer: NodeJS.Timeout | null;
  handshakeTimer: NodeJS.Timeout | null;
}

function sanitise(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 500);
}

function aggregateState(endpoints: EndpointState[]): TransportHealthState {
  if (endpoints.length === 0) return 'unreachable';
  const connected = endpoints.filter((endpoint) => endpoint.connected).length;
  if (connected === endpoints.length) return 'healthy';
  if (connected > 0) return 'degraded';
  return endpoints.some((endpoint) => endpoint.reconnectTimer !== null) ? 'degraded' : 'unreachable';
}

export class DirectTransport implements ClientTransport {
  readonly name = 'direct';
  private readonly peerId: string;
  private readonly token?: string;
  private readonly capabilities: string[];
  private readonly dedupe: EnvelopeDedupe;
  private readonly backoff: BackoffOptions;
  private readonly handshakeTimeoutMs: number;
  private readonly logger?: NtfyLogger;
  private readonly now: () => number;
  private readonly webSocketFactory: (url: string) => WebSocket;

  private readonly handlers = new Set<ClientEnvelopeHandler>();
  private readonly endpoints: EndpointState[];
  private started = false;
  private closed = false;
  private lastMessageAt: number | undefined;
  private lastPublishAt: number | undefined;

  constructor(options: DirectTransportOptions) {
    if (!Array.isArray(options.urls) || options.urls.length === 0) {
      throw new TransportError('BAD_REQUEST', 'at least one direct LAN URL is required');
    }
    if (typeof options.peerId !== 'string' || options.peerId.length === 0) {
      throw new TransportError('BAD_REQUEST', 'peerId is required');
    }
    this.peerId = options.peerId;
    this.token = options.token;
    this.capabilities = options.capabilities ?? [];
    this.dedupe = new EnvelopeDedupe(options.dedupe);
    this.backoff = { initialMs: 500, maxMs: 15_000, multiplier: 2, jitter: 0.2, ...options.backoff };
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
    const seen = new Set<string>();
    this.endpoints = options.urls.map((value) => {
      const url = new URL(value);
      if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
        throw new TransportError('BAD_REQUEST', 'direct URLs must be ws(s)');
      }
      const key = url.toString();
      if (seen.has(key)) throw new TransportError('BAD_REQUEST', 'duplicate direct URL');
      seen.add(key);
      return {
        url: key,
        socket: null,
        connected: false,
        connecting: false,
        attempts: 0,
        reconnectTimer: null,
        handshakeTimer: null,
      };
    });
  }

  async publish(
    topicId: string,
    envelope: Envelope,
    _options: { ttlSeconds?: number; priority?: number } = {},
  ): Promise<ClientPublishResult> {
    if (this.closed) throw new TransportError('CLOSED', 'transport is closed');
    if (typeof topicId !== 'string' || topicId.length === 0) {
      throw new TransportError('BAD_REQUEST', 'topicId is required');
    }
    if (envelope === null || typeof envelope !== 'object' || envelope.v !== 1 || typeof envelope.id !== 'string') {
      throw new TransportError('BAD_REQUEST', 'an envelope with v=1 and id is required');
    }
    this.start();
    let delivered = 0;
    let firstRelay: string | undefined;
    for (const endpoint of this.endpoints) {
      if (endpoint.connected && endpoint.socket !== null && endpoint.socket.readyState === WebSocket.OPEN) {
        try {
          endpoint.socket.send(JSON.stringify(envelope));
          delivered += 1;
          firstRelay ??= endpoint.url;
          this.logger?.({ type: 'publish', relay: endpoint.url, topic: 'direct', messageId: envelope.id });
        } catch (error) {
          endpoint.lastError = sanitise(error);
        }
      }
    }
    this.lastPublishAt = this.now();
    if (delivered === 0) {
      throw new TransportError('NETWORK_UNREACHABLE', 'no LAN direct peer is connected');
    }
    return {
      ...(firstRelay !== undefined ? { relayUrl: firstRelay } : {}),
    };
  }

  async subscribe(topicId: string, handler: ClientEnvelopeHandler): Promise<() => void> {
    if (this.closed) throw new TransportError('CLOSED', 'transport is closed');
    if (typeof topicId !== 'string' || topicId.length === 0) {
      throw new TransportError('BAD_REQUEST', 'topicId is required');
    }
    if (typeof handler !== 'function') throw new TransportError('BAD_REQUEST', 'handler is required');
    this.handlers.add(handler);
    this.start();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.handlers.delete(handler);
      if (this.handlers.size === 0) void this.stop();
    };
  }

  async health(): Promise<TransportHealthState> {
    return aggregateState(this.endpoints);
  }

  /** Detailed endpoint health for diagnostics/tests; not part of the shared contract. */
  healthDetail(): { state: TransportHealthState; relays: RelayHealth[] } {
    const relays: RelayHealth[] = this.endpoints.map((endpoint) => ({
      url: endpoint.url,
      topic: 'direct',
      state: endpoint.connected ? 'healthy' : endpoint.reconnectTimer !== null || endpoint.connecting ? 'degraded' : 'unreachable',
      connected: endpoint.connected,
      ...(endpoint.lastConnectedAt !== undefined ? { lastConnectedAt: endpoint.lastConnectedAt } : {}),
      ...(endpoint.lastMessageAt !== undefined ? { lastMessageAt: endpoint.lastMessageAt } : {}),
      ...(endpoint.lastError !== undefined ? { lastError: endpoint.lastError } : {}),
      reconnectAttempts: endpoint.attempts,
      ...(endpoint.nextRetryAt !== undefined ? { nextRetryAt: endpoint.nextRetryAt } : {}),
    }));
    return { state: aggregateState(this.endpoints), relays };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
    await this.stop();
  }

  private start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    for (const endpoint of this.endpoints) this.connect(endpoint);
  }

  private async stop(): Promise<void> {
    this.started = false;
    for (const endpoint of this.endpoints) {
      if (endpoint.reconnectTimer !== null) {
        clearTimeout(endpoint.reconnectTimer);
        endpoint.reconnectTimer = null;
      }
      if (endpoint.handshakeTimer !== null) {
        clearTimeout(endpoint.handshakeTimer);
        endpoint.handshakeTimer = null;
      }
      const socket = endpoint.socket;
      endpoint.socket = null;
      endpoint.connected = false;
      endpoint.connecting = false;
      endpoint.nextRetryAt = undefined;
      if (socket !== null) {
        try {
          socket.close();
        } catch {
          // ignore
        }
      }
    }
  }

  private connect(endpoint: EndpointState): void {
    if (this.closed || endpoint.connected || endpoint.connecting) return;
    let url: URL;
    try {
      url = new URL(endpoint.url);
    } catch {
      return;
    }
    if (this.token !== undefined && this.token.length > 0) url.searchParams.set('token', this.token);
    let socket: WebSocket;
    try {
      socket = this.webSocketFactory(url.toString());
    } catch (error) {
      endpoint.lastError = sanitise(error);
      this.scheduleReconnect(endpoint);
      return;
    }
    endpoint.socket = socket;
    endpoint.connecting = true;
    endpoint.nextRetryAt = undefined;

    const hello: DirectHelloFrame = {
      type: 'hello',
      v: DIRECT_PROTOCOL_VERSION,
      peerId: this.peerId,
      ...(this.capabilities.length > 0 ? { capabilities: this.capabilities } : {}),
    };

    socket.on('open', () => {
      if (this.closed) return;
      endpoint.handshakeTimer = setTimeout(() => {
        if (!endpoint.connected) {
          endpoint.lastError = 'handshake timeout';
          try {
            socket.close(1008, 'handshake timeout');
          } catch {
            // ignore
          }
        }
      }, this.handshakeTimeoutMs);
      endpoint.handshakeTimer.unref?.();
      socket.send(JSON.stringify(hello));
    });

    socket.on('message', (data: unknown) => {
      if (this.closed) return;
      const text = typeof data === 'string' ? data : String(data);
      const frame = parseJsonFrame(text);
      if (!endpoint.connected) {
        const welcome = frame as Partial<DirectWelcomeFrame> | null;
        if (welcome !== null && welcome.type === 'welcome' && welcome.v === DIRECT_PROTOCOL_VERSION) {
          endpoint.connected = true;
          endpoint.connecting = false;
          endpoint.attempts = 0;
          endpoint.lastConnectedAt = this.now();
          endpoint.lastError = undefined;
          if (endpoint.handshakeTimer !== null) {
            clearTimeout(endpoint.handshakeTimer);
            endpoint.handshakeTimer = null;
          }
          this.logger?.({ type: 'connect', relay: endpoint.url, topic: 'direct' });
          return;
        }
        const error = frame as Partial<DirectErrorFrame> | null;
        if (error !== null && error.type === 'error') {
          endpoint.lastError = typeof error.code === 'string' ? error.code : 'handshake rejected';
          try {
            socket.close(1002, 'handshake rejected');
          } catch {
            // ignore
          }
        }
        return;
      }

      if (frame !== null && typeof frame === 'object' && !Array.isArray(frame)) {
        const type = (frame as { type?: unknown }).type;
        if (type === 'ping') {
          const pong: DirectPongFrame = { type: 'pong', ts: Date.now() };
          try {
            socket.send(JSON.stringify(pong));
          } catch {
            // ignore
          }
          return;
        }
        if (type === 'pong') return;
        if (type === 'welcome' || type === 'hello') return;
        if (type === 'error') {
          endpoint.lastError = String((frame as { code?: unknown }).code ?? 'direct error').slice(0, 200);
          return;
        }
      }

      const envelope = parseEnvelopeFrame(frame);
      if (envelope === null) {
        this.logger?.({ type: 'invalid-frame', relay: endpoint.url, topic: 'direct', reason: 'not a v1 envelope' });
        return;
      }
      if (!this.dedupe.accept(envelope.id)) {
        this.logger?.({ type: 'duplicate', relay: endpoint.url, topic: 'direct', messageId: envelope.id });
        return;
      }
      endpoint.lastMessageAt = this.now();
      this.lastMessageAt = this.now();
      this.logger?.({ type: 'message', relay: endpoint.url, topic: 'direct', messageId: envelope.id });
      const meta = { relayUrl: endpoint.url };
      for (const handler of this.handlers) {
        try {
          const result = handler(envelope, meta);
          if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
            (result as Promise<void>).catch((error) => {
              this.logger?.({ type: 'error', relay: endpoint.url, topic: 'direct', error: sanitise(error) });
            });
          }
        } catch (error) {
          this.logger?.({ type: 'error', relay: endpoint.url, topic: 'direct', error: sanitise(error) });
        }
      }
    });

    socket.on('error', (error) => {
      endpoint.lastError = sanitise(error);
    });

    socket.on('close', () => {
      if (endpoint.handshakeTimer !== null) {
        clearTimeout(endpoint.handshakeTimer);
        endpoint.handshakeTimer = null;
      }
      if (this.closed) return;
      const wasConnected = endpoint.connected;
      endpoint.connected = false;
      endpoint.connecting = false;
      endpoint.socket = null;
      if (wasConnected) {
        this.logger?.({ type: 'disconnect', relay: endpoint.url, topic: 'direct', error: endpoint.lastError });
      }
      this.scheduleReconnect(endpoint);
    });
  }

  private scheduleReconnect(endpoint: EndpointState): void {
    if (this.closed || !this.started || endpoint.reconnectTimer !== null) return;
    const delay = backoffDelay(endpoint.attempts, this.backoff);
    endpoint.attempts += 1;
    endpoint.nextRetryAt = this.now() + delay;
    endpoint.reconnectTimer = setTimeout(() => {
      endpoint.reconnectTimer = null;
      this.connect(endpoint);
    }, delay);
    endpoint.reconnectTimer.unref?.();
  }
}
