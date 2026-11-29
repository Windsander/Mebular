// React Native ntfy transport for the app. The Node transport package uses
// node:http for the JSON stream, which Metro cannot bundle; this adapter uses
// the platform's fetch + WebSocket and the same wire format/envelopes.
//
// It never renders relay/topic details and never stores a token in a URL.

import type {
  ClientEnvelopeHandler,
  ClientPublishResult,
  Envelope,
  PairingMasRef,
} from '@mebular/mobile-protocol';
import { AppError } from '../core/errors';
import type {
  PushToken,
  Transport,
  TransportNetworkConfig,
  TransportState,
} from '../core/types';

type Socket = {
  relayUrl: string;
  topicId: string;
  close(): void;
};

const PUSH_URL = process.env.EXPO_PUBLIC_PUSH_URL;
const PUSH_TOKEN = process.env.EXPO_PUBLIC_PUSH_TOKEN;

function relayBase(url: string): string {
  return url.replace(/\/$/, '');
}

function websocketUrl(relayUrl: string, topicId: string): string {
  const url = new URL(relayBase(relayUrl));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(topicId)}/ws`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function jsonUrl(relayUrl: string, topicId: string): string {
  const url = new URL(relayBase(relayUrl));
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(topicId)}/json`;
  url.search = 'poll=1&since=all';
  return url.toString();
}

function isEnvelope(value: unknown): value is Envelope {
  return value !== null && typeof value === 'object' && (value as { v?: unknown }).v === 1
    && typeof (value as { id?: unknown }).id === 'string'
    && typeof (value as { kind?: unknown }).kind === 'string';
}

function parseFrame(raw: string): Envelope | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isEnvelope(parsed)) return parsed;
    if (parsed !== null && typeof parsed === 'object') {
      const message = (parsed as { message?: unknown }).message;
      if (typeof message === 'string') {
        const inner = JSON.parse(message) as unknown;
        if (isEnvelope(inner)) return inner;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export class AppNtfyTransport implements Transport {
  readonly name = 'ntfy';
  private readonly config: TransportNetworkConfig;
  private readonly sockets: Socket[] = [];
  private readonly seen = new Set<string>();
  private lastSuccessAt = 0;
  private lastErrorCode: string | undefined;
  private closed = false;

  constructor(config: TransportNetworkConfig) {
    this.config = config;
  }

  async publish(
    topicId: string,
    envelope: Envelope,
    options?: { ttlSeconds?: number; priority?: number },
  ): Promise<ClientPublishResult> {
    if (this.closed) throw new AppError('TRANSPORT_UNAVAILABLE', 'transport is closed');
    const relays = this.relaysForTopic(topicId);
    if (relays.length === 0) throw new AppError('NETWORK_UNREACHABLE', 'no relay configured', { retryable: true });
    const body = JSON.stringify(envelope);
    let delivered = 0;
    let lastError: unknown;
    for (const relayUrl of relays) {
      try {
        const response = await fetch(`${relayBase(relayUrl)}/${encodeURIComponent(topicId)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.tokenFor(topicId) !== undefined
              ? { authorization: `Bearer ${this.tokenFor(topicId)!}` }
              : {}),
            ...(options?.ttlSeconds !== undefined ? { 'x-ttl': String(options.ttlSeconds) } : {}),
            ...(options?.priority !== undefined ? { 'x-priority': String(options.priority) } : {}),
          },
          body,
        });
        if (!response.ok) throw new Error(`relay HTTP ${response.status}`);
        delivered += 1;
      } catch (error) {
        lastError = error;
      }
    }
    if (delivered === 0) {
      this.lastErrorCode = 'NETWORK_UNREACHABLE';
      throw new AppError('NETWORK_UNREACHABLE', 'no relay accepted the envelope', {
        retryable: true,
        cause: lastError,
      });
    }
    this.lastSuccessAt = Date.now();
    this.lastErrorCode = undefined;
    return { relayUrl: relays[0] };
  }

  async subscribe(topicId: string, handler: ClientEnvelopeHandler): Promise<() => void> {
    if (this.closed) throw new AppError('TRANSPORT_UNAVAILABLE', 'transport is closed');
    const relays = this.relaysForTopic(topicId);
    if (relays.length === 0) throw new AppError('NETWORK_UNREACHABLE', 'no relay configured', { retryable: true });
    for (const relayUrl of relays) {
      const socket = this.openSocket(relayUrl, topicId, handler);
      if (socket !== null) this.sockets.push(socket);
    }
    if (this.sockets.length === 0) {
      throw new AppError('NETWORK_UNREACHABLE', 'no relay WebSocket available', { retryable: true });
    }
    return () => {
      for (const socket of this.sockets.splice(0)) socket.close();
    };
  }

  async pull(topicId: string): Promise<Envelope[]> {
    const relays = this.relaysForTopic(topicId);
    const result: Envelope[] = [];
    for (const relayUrl of relays) {
      try {
        const response = await fetch(jsonUrl(relayUrl, topicId), {
          headers: this.tokenFor(topicId) !== undefined
            ? { authorization: `Bearer ${this.tokenFor(topicId)!}` }
            : {},
        });
        if (!response.ok) continue;
        const text = await response.text();
        for (const line of text.split('\n')) {
          const envelope = parseFrame(line);
          if (envelope !== null && !this.seen.has(envelope.id)) {
            this.seen.add(envelope.id);
            result.push(envelope);
          }
        }
      } catch {
        // Another relay may still answer; push wake is best-effort.
      }
    }
    return result;
  }

  async registerPushToken(token: PushToken): Promise<void> {
    if (PUSH_URL === undefined || PUSH_URL.length === 0) {
      throw new AppError('TRANSPORT_UNAVAILABLE', 'push service is not configured');
    }
    const topicId = this.config.mas[0]?.topicId;
    if (topicId === undefined) throw new AppError('TRANSPORT_UNAVAILABLE', 'no MAS topic for push');
    const response = await fetch(`${relayBase(PUSH_URL)}/v1/push/tokens`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(PUSH_TOKEN !== undefined ? { authorization: `Bearer ${PUSH_TOKEN}` } : {}),
      },
      body: JSON.stringify({ topicId, platform: token.platform, token: token.token }),
    });
    if (!response.ok) throw new AppError('TRANSPORT_UNAVAILABLE', 'push service rejected the token');
  }

  async health(): Promise<TransportState> {
    if (this.closed) return 'unreachable';
    if (this.sockets.length > 0 || Date.now() - this.lastSuccessAt < 60_000) return 'healthy';
    return this.lastErrorCode === undefined ? 'degraded' : 'unreachable';
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const socket of this.sockets.splice(0)) socket.close();
    this.seen.clear();
  }

  private relaysForTopic(_topicId: string): string[] {
    return [...new Set(this.config.relayUrls)];
  }

  private tokenFor(topicId: string): string | undefined {
    return this.config.topicTokens[topicId]
      ?? this.config.mas.find((mas: PairingMasRef) => mas.topicId === topicId)?.topicToken;
  }

  private openSocket(relayUrl: string, topicId: string, handler: ClientEnvelopeHandler): Socket | null {
    const WebSocketImpl = globalThis.WebSocket;
    if (WebSocketImpl === undefined) return null;
    const socket = new WebSocketImpl(websocketUrl(relayUrl, topicId));
    const close = () => {
      try { socket.close(); } catch { /* already closed */ }
    };
    socket.onmessage = (event: MessageEvent) => {
      const envelope = parseFrame(typeof event.data === 'string' ? event.data : '');
      if (envelope === null || this.seen.has(envelope.id)) return;
      this.seen.add(envelope.id);
      this.lastSuccessAt = Date.now();
      void Promise.resolve(handler(envelope, { relayUrl })).catch(() => undefined);
    };
    socket.onerror = () => { this.lastErrorCode = 'NETWORK_UNREACHABLE'; };
    socket.onopen = () => { this.lastSuccessAt = Date.now(); this.lastErrorCode = undefined; };
    return { relayUrl, topicId, close };
  }
}

export function createNtfyAppTransport(config: TransportNetworkConfig): Transport {
  return new AppNtfyTransport(config);
}
