// LAN direct WebSocket server for the MAS side. It is transport only: every
// envelope is already end-to-end encrypted and signed by the protocol layer.
// A server can either hand envelopes to the local MAS (`onEnvelope`) or act as
// a dumb LAN relay when no local handler is configured.

import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { Envelope } from '@mebular/mobile-protocol';
import { parseEnvelopeFrame } from '@mebular/mobile-transport-ntfy';
import {
  DIRECT_PROTOCOL_VERSION,
  parseJsonFrame,
  type DirectErrorFrame,
  type DirectHelloFrame,
  type DirectWelcomeFrame,
} from './frames.js';

export type DirectLogger = (event: {
  type: 'connection' | 'disconnect' | 'envelope' | 'error';
  peerId?: string;
  error?: string;
  messageId?: string;
}) => void;

export interface LanDirectServerOptions {
  host?: string;
  port?: number;
  path?: string;
  serverId?: string;
  token?: string;
  maxMessageBytes?: number;
  handshakeTimeoutMs?: number;
  heartbeatMs?: number;
  onEnvelope?: (envelope: Envelope, context: { peerId?: string; remoteAddress?: string }) => void | Promise<void>;
  logger?: DirectLogger;
}

export interface LanDirectServerHealth {
  state: 'healthy' | 'unreachable';
  url: string;
  connections: number;
  startedAt: number;
  lastError?: string;
}

interface PeerState {
  socket: WebSocket;
  peerId?: string;
  handshaken: boolean;
  alive: boolean;
  handshakeTimer?: NodeJS.Timeout;
  remoteAddress?: string;
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 500);
}

function send(socket: WebSocket, value: unknown): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(value));
}

export class LanDirectServer {
  static async start(options: LanDirectServerOptions = {}): Promise<LanDirectServer> {
    const host = options.host ?? '127.0.0.1';
    const path = options.path ?? '/mebular';
    const wss = new WebSocketServer({
      host,
      port: options.port ?? 0,
      path,
      maxPayload: options.maxMessageBytes ?? 512 * 1024,
      clientTracking: true,
    });
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', () => resolve());
      wss.once('error', reject);
    });
    const address = wss.address();
    const port = typeof address === 'object' && address !== null ? address.port : (options.port ?? 0);
    return new LanDirectServer(wss, { ...options, host, port, path });
  }

  readonly serverId: string;
  readonly port: number;
  readonly path: string;
  private readonly host: string;
  private readonly wss: WebSocketServer;
  private readonly token?: string;
  private readonly onEnvelope?: LanDirectServerOptions['onEnvelope'];
  private readonly logger?: DirectLogger;
  private readonly heartbeatMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly startedAt = Date.now();
  private readonly peers = new Map<WebSocket, PeerState>();
  private readonly byPeerId = new Map<string, WebSocket>();
  private readonly heartbeat: NodeJS.Timeout;
  private closed = false;
  private lastError: string | undefined;

  private constructor(wss: WebSocketServer, options: LanDirectServerOptions & { host: string; port: number; path: string }) {
    this.wss = wss;
    this.serverId = options.serverId ?? randomUUID();
    this.port = options.port;
    this.path = options.path;
    this.host = options.host;
    this.token = options.token;
    this.onEnvelope = options.onEnvelope;
    this.logger = options.logger;
    this.heartbeatMs = options.heartbeatMs ?? 30_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;

    this.wss.on('connection', (socket, request) => this.handleConnection(socket, request.url ?? '', request.socket.remoteAddress));
    this.wss.on('error', (error) => {
      this.lastError = safeError(error);
      this.logger?.({ type: 'error', error: this.lastError });
    });
    this.heartbeat = setInterval(() => this.checkHeartbeats(), this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  /** Advertised URL. Tokens are never included; clients pass the token separately. */
  get url(): string {
    const host = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    return `ws://${host}:${this.port}${this.path}`;
  }

  health(): LanDirectServerHealth {
    return {
      state: this.closed ? 'unreachable' : 'healthy',
      url: this.url,
      connections: this.handshakenPeers().length,
      startedAt: this.startedAt,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }

  /** Send an envelope to one peer, or to every handshaken peer. Returns recipients. */
  publish(envelope: Envelope, targetPeerId?: string): number {
    if (this.closed) return 0;
    const payload = JSON.stringify(envelope);
    if (targetPeerId !== undefined) {
      const socket = this.byPeerId.get(targetPeerId);
      if (socket === undefined || socket.readyState !== WebSocket.OPEN) return 0;
      socket.send(payload);
      return 1;
    }
    let sent = 0;
    for (const peer of this.handshakenPeers()) {
      if (peer.socket.readyState !== WebSocket.OPEN) continue;
      peer.socket.send(payload);
      sent += 1;
    }
    return sent;
  }

  /** Intentionally drop every LAN connection. Clients reconnect with backoff. */
  disconnectAll(): void {
    for (const peer of this.peers.values()) {
      try {
        peer.socket.terminate();
      } catch {
        // ignore
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const peer of this.peers.values()) {
      if (peer.handshakeTimer !== undefined) clearTimeout(peer.handshakeTimer);
      try {
        peer.socket.close(1001, 'server shutdown');
      } catch {
        // ignore
      }
    }
    this.peers.clear();
    this.byPeerId.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private handshakenPeers(): PeerState[] {
    return [...this.peers.values()].filter((peer) => peer.handshaken);
  }

  private handleConnection(socket: WebSocket, rawUrl: string, remoteAddress?: string): void {
    let requestUrl: URL;
    try {
      requestUrl = new URL(rawUrl, 'http://127.0.0.1');
    } catch {
      socket.close(1008, 'bad url');
      return;
    }
    if (this.token !== undefined && requestUrl.searchParams.get('token') !== this.token) {
      this.logger?.({ type: 'error', error: 'lan direct token rejected' });
      socket.close(1008, 'unauthorized');
      return;
    }
    const peer: PeerState = {
      socket,
      handshaken: false,
      alive: true,
      ...(remoteAddress !== undefined ? { remoteAddress } : {}),
    };
    this.peers.set(socket, peer);
    peer.handshakeTimer = setTimeout(() => {
      if (!peer.handshaken) socket.close(1008, 'handshake timeout');
    }, this.handshakeTimeoutMs);
    peer.handshakeTimer.unref?.();
    this.logger?.({ type: 'connection' });

    socket.on('pong', () => {
      peer.alive = true;
    });
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        socket.close(1003, 'binary frames are not supported');
        return;
      }
      void this.handleMessage(peer, data.toString());
    });
    socket.on('error', (error) => {
      this.lastError = safeError(error);
      this.logger?.({ type: 'error', peerId: peer.peerId, error: this.lastError });
    });
    socket.on('close', () => {
      if (peer.handshakeTimer !== undefined) clearTimeout(peer.handshakeTimer);
      this.peers.delete(socket);
      if (peer.peerId !== undefined && this.byPeerId.get(peer.peerId) === socket) {
        this.byPeerId.delete(peer.peerId);
      }
      this.logger?.({ type: 'disconnect', peerId: peer.peerId });
    });
  }

  private async handleMessage(peer: PeerState, text: string): Promise<void> {
    const value = parseJsonFrame(text);
    if (value === null) {
      send(peer.socket, { type: 'error', code: 'BAD_REQUEST', message: 'invalid JSON frame' } satisfies DirectErrorFrame);
      peer.socket.close(1003, 'invalid frame');
      return;
    }
    if (!peer.handshaken) {
      const hello = value as Partial<DirectHelloFrame>;
      if (hello.type !== 'hello' || hello.v !== DIRECT_PROTOCOL_VERSION || typeof hello.peerId !== 'string' || hello.peerId.length === 0) {
        send(peer.socket, {
          type: 'error',
          code: 'VERSION_UNSUPPORTED',
          message: 'hello v1 is required',
        } satisfies DirectErrorFrame);
        peer.socket.close(1002, 'handshake failed');
        return;
      }
      const existing = this.byPeerId.get(hello.peerId);
      if (existing !== undefined && existing !== peer.socket) {
        existing.close(1000, 'superseded by a newer connection');
      }
      peer.peerId = hello.peerId;
      peer.handshaken = true;
      peer.alive = true;
      if (peer.handshakeTimer !== undefined) {
        clearTimeout(peer.handshakeTimer);
        peer.handshakeTimer = undefined;
      }
      this.byPeerId.set(hello.peerId, peer.socket);
      send(peer.socket, {
        type: 'welcome',
        v: DIRECT_PROTOCOL_VERSION,
        serverId: this.serverId,
        ts: Date.now(),
        heartbeatMs: this.heartbeatMs,
      } satisfies DirectWelcomeFrame);
      return;
    }

    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const type = (value as { type?: unknown }).type;
      if (type === 'ping') {
        send(peer.socket, { type: 'pong', ts: Date.now() });
        return;
      }
      if (type === 'pong') {
        peer.alive = true;
        return;
      }
      if (type === 'hello' || type === 'welcome' || type === 'error') return;
    }

    const envelope = parseEnvelopeFrame(value);
    if (envelope === null) {
      send(peer.socket, { type: 'error', code: 'BAD_REQUEST', message: 'expected a v1 envelope' } satisfies DirectErrorFrame);
      return;
    }
    this.logger?.({ type: 'envelope', peerId: peer.peerId, messageId: envelope.id });
    if (this.onEnvelope !== undefined) {
      try {
        await this.onEnvelope(envelope, {
          ...(peer.peerId !== undefined ? { peerId: peer.peerId } : {}),
          ...(peer.remoteAddress !== undefined ? { remoteAddress: peer.remoteAddress } : {}),
        });
      } catch (error) {
        this.lastError = safeError(error);
        this.logger?.({ type: 'error', peerId: peer.peerId, error: this.lastError });
      }
      return;
    }

    // Relay mode: route to the addressed peer, or broadcast to everyone else.
    const target = this.byPeerId.get(envelope.to.id);
    if (target !== undefined && target !== peer.socket && target.readyState === WebSocket.OPEN) {
      target.send(JSON.stringify(envelope));
      return;
    }
    const payload = JSON.stringify(envelope);
    for (const other of this.handshakenPeers()) {
      if (other.socket === peer.socket || other.socket.readyState !== WebSocket.OPEN) continue;
      other.socket.send(payload);
    }
  }

  private checkHeartbeats(): void {
    for (const peer of this.peers.values()) {
      if (!peer.handshaken) continue;
      if (!peer.alive) {
        peer.socket.terminate();
        continue;
      }
      peer.alive = false;
      try {
        peer.socket.ping();
      } catch {
        // ignore; close will follow
      }
    }
  }
}
