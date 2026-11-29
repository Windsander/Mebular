// One ntfy relay subscription (WebSocket or JSON stream) with reconnect/backoff.
// This is a raw ntfy message source: envelope parsing/dedupe happens in the
// NtfyTransport; the push sidecar uses the same source for generic push hints.

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import WebSocket from 'ws';
import { backoffDelay, type BackoffOptions } from './backoff.js';
import type {
  NtfyMessage,
  NtfyRelayConfig,
  RelayHealth,
  NtfyLogger,
} from './types.js';

export interface WebSocketLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export interface NtfyRelaySubscriberOptions {
  relay: NtfyRelayConfig;
  onMessage: (message: NtfyMessage) => void | Promise<void>;
  backoff?: BackoffOptions;
  logger?: NtfyLogger;
  now?: () => number;
  webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocketLike;
}

/** Build the HTTP endpoint for a relay topic. Path prefixes on the relay are preserved. */
export function relayHttpUrl(relay: NtfyRelayConfig, suffix = ''): URL {
  const base = new URL(relay.url);
  if (base.protocol === 'wss:') base.protocol = 'https:';
  else if (base.protocol === 'ws:') base.protocol = 'http:';
  const prefix = base.pathname.replace(/\/+$/, '');
  base.pathname = `${prefix}/${encodeURIComponent(relay.topic)}${suffix}`;
  base.search = '';
  base.hash = '';
  return base;
}

export function relayWebSocketUrl(relay: NtfyRelayConfig, since?: string): URL {
  const url = relayHttpUrl(relay, '/ws');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (since !== undefined && since.length > 0) url.searchParams.set('since', since);
  return url;
}

function authHeaders(relay: NtfyRelayConfig): Record<string, string> {
  return relay.token !== undefined && relay.token.length > 0
    ? { authorization: `Bearer ${relay.token}` }
    : {};
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 500);
}

function parseNtfyLine(line: string): NtfyMessage | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.event !== 'string') return null;
  return {
    id: record.id,
    event: record.event,
    ...(typeof record.time === 'number' ? { time: record.time } : {}),
    ...(typeof record.topic === 'string' ? { topic: record.topic } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(typeof record.title === 'string' ? { title: record.title } : {}),
    ...(typeof record.priority === 'number' ? { priority: record.priority } : {}),
    ...(Array.isArray(record.tags) ? { tags: record.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
  };
}

export class NtfyRelaySubscriber {
  private readonly relay: NtfyRelayConfig;
  private readonly onMessage: (message: NtfyMessage) => void | Promise<void>;
  private readonly backoff: BackoffOptions;
  private readonly logger?: NtfyLogger;
  private readonly now: () => number;
  private readonly webSocketFactory: (url: string, headers: Record<string, string>) => WebSocketLike;

  private started = false;
  private stopped = false;
  private connected = false;
  private socket: WebSocketLike | null = null;
  private streamRequest: ReturnType<typeof httpRequest> | null = null;
  private streamResponse: import('node:http').IncomingMessage | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private lastId: string | undefined;
  private lastConnectedAt: number | undefined;
  private lastMessageAt: number | undefined;
  private lastError: string | undefined;
  private nextRetryAt: number | undefined;

  constructor(options: NtfyRelaySubscriberOptions) {
    this.relay = options.relay;
    this.onMessage = options.onMessage;
    this.backoff = {
      initialMs: 500,
      maxMs: 30_000,
      multiplier: 2,
      jitter: 0.2,
      ...options.backoff,
    };
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.webSocketFactory = options.webSocketFactory ?? ((url, headers) => {
      const socket = new WebSocket(url, { headers, handshakeTimeout: 10_000 });
      return socket as unknown as WebSocketLike;
    });
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.nextRetryAt = undefined;
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    const response = this.streamResponse;
    this.streamResponse = null;
    if (response !== null) {
      try {
        response.destroy();
      } catch {
        // ignore
      }
    }
    const request = this.streamRequest;
    this.streamRequest = null;
    if (request !== null) {
      try {
        request.destroy();
      } catch {
        // ignore
      }
    }
  }

  health(): RelayHealth {
    const nextRetryAt = this.nextRetryAt;
    const state: RelayHealth['state'] = this.connected
      ? 'healthy'
      : this.reconnectTimer !== null || this.nextRetryAt !== undefined
        ? 'degraded'
        : 'unreachable';
    return {
      url: this.relay.url,
      topic: this.relay.topic,
      state,
      connected: this.connected,
      ...(this.lastConnectedAt !== undefined ? { lastConnectedAt: this.lastConnectedAt } : {}),
      ...(this.lastMessageAt !== undefined ? { lastMessageAt: this.lastMessageAt } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      reconnectAttempts: this.attempts,
      ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
    };
  }

  private connect(): void {
    if (this.stopped || this.connected) return;
    if (this.relay.subscribeMode === 'json') this.connectJsonStream();
    else this.connectWebSocket();
  }

  private connectWebSocket(): void {
    const url = relayWebSocketUrl(this.relay, this.lastId);
    const headers = authHeaders(this.relay);
    let socket: WebSocketLike;
    try {
      socket = this.webSocketFactory(url.toString(), headers);
    } catch (error) {
      this.onDisconnected(error);
      return;
    }
    this.socket = socket;
    socket.on('open', () => {
      if (this.stopped) return;
      this.markHealthy();
    });
    socket.on('message', (data: unknown) => {
      if (this.stopped) return;
      const text = typeof data === 'string'
        ? data
        : data !== null && typeof data === 'object' && typeof (data as { toString?: unknown }).toString === 'function'
          ? String(data)
          : '';
      if (text.length === 0) return;
      const message = parseNtfyLine(text);
      if (message === null) {
        this.logger?.({ type: 'invalid-frame', relay: this.relay.url, topic: this.relay.topic, reason: 'invalid ntfy event' });
        return;
      }
      this.handleMessage(message);
    });
    socket.on('error', (error: unknown) => {
      if (this.stopped) return;
      this.lastError = errorMessage(error);
    });
    socket.on('close', () => {
      if (this.stopped) return;
      if (this.socket === socket) this.socket = null;
      this.onDisconnected(this.lastError);
    });
  }

  private connectJsonStream(): void {
    const url = relayHttpUrl(this.relay, '/json');
    if (this.lastId !== undefined) url.searchParams.set('since', this.lastId);
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    let request: ReturnType<typeof httpRequest>;
    try {
      request = transport(url, {
        method: 'GET',
        headers: {
          accept: 'application/x-ndjson',
          ...authHeaders(this.relay),
        },
      }, (response) => {
        if (this.stopped) {
          response.destroy();
          return;
        }
        if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
          response.resume();
          this.onDisconnected(new Error(`ntfy subscribe HTTP ${response.statusCode ?? 'unknown'}`));
          return;
        }
        this.streamResponse = response;
        this.markHealthy();
        let buffer = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          buffer += chunk;
          let newline = buffer.indexOf('\n');
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            const message = parseNtfyLine(line);
            if (message !== null) this.handleMessage(message);
            newline = buffer.indexOf('\n');
          }
        });
        response.on('end', () => {
          if (this.streamResponse === response) this.streamResponse = null;
          if (!this.stopped) this.onDisconnected(new Error('ntfy subscribe stream ended'));
        });
        response.on('error', (error) => {
          if (this.streamResponse === response) this.streamResponse = null;
          if (!this.stopped) this.onDisconnected(error);
        });
      });
    } catch (error) {
      this.onDisconnected(error);
      return;
    }
    this.streamRequest = request;
    request.setTimeout(60_000, () => request.destroy(new Error('ntfy subscribe timed out')));
    request.on('error', (error) => {
      if (this.streamRequest === request) this.streamRequest = null;
      if (!this.stopped) this.onDisconnected(error);
    });
    request.end();
  }

  private handleMessage(message: NtfyMessage): void {
    if (message.event === 'message' && typeof message.id === 'string' && message.id.length > 0) {
      this.lastId = message.id;
    }
    if (message.event !== 'message') return;
    this.lastMessageAt = this.now();
    try {
      const result = this.onMessage(message);
      if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((error) => {
          this.logger?.({ type: 'error', relay: this.relay.url, topic: this.relay.topic, error: errorMessage(error) });
        });
      }
    } catch (error) {
      this.logger?.({ type: 'error', relay: this.relay.url, topic: this.relay.topic, error: errorMessage(error) });
    }
  }

  private markHealthy(): void {
    this.connected = true;
    this.attempts = 0;
    this.lastConnectedAt = this.now();
    this.lastError = undefined;
    this.nextRetryAt = undefined;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.logger?.({ type: 'connect', relay: this.relay.url, topic: this.relay.topic });
  }

  private onDisconnected(error: unknown): void {
    if (this.stopped) return;
    this.connected = false;
    this.socket = null;
    this.streamResponse = null;
    this.streamRequest = null;
    this.lastError = errorMessage(error);
    this.logger?.({ type: 'disconnect', relay: this.relay.url, topic: this.relay.topic, error: this.lastError });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null || this.connected) return;
    const delay = backoffDelay(this.attempts, this.backoff);
    this.attempts += 1;
    this.nextRetryAt = this.now() + delay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.nextRetryAt = undefined;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
