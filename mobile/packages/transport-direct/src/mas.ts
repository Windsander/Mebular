// MAS-side LAN direct adapter for the shared Mobile v1 Transport contract.
// The server is the LAN endpoint; publish routes by envelope recipient party id.

import type {
  Envelope,
  InboundHandler,
  Transport as MasTransportContract,
  TransportHealth,
  TransportRoute,
} from '@mebular/mobile-protocol';
import { LanDirectServer, type LanDirectServerOptions } from './server.js';
import { TransportError } from '@mebular/mobile-transport-ntfy';

export interface DirectMasTransportOptions extends Omit<LanDirectServerOptions, 'onEnvelope'> {
  /** Optional route URL check; the advertised server URL is used by default. */
  allowAnyRelayUrl?: boolean;
}

export class DirectMasTransport implements MasTransportContract {
  readonly name = 'direct';
  private readonly options: DirectMasTransportOptions;
  private readonly handlers = new Set<InboundHandler>();
  private server: LanDirectServer | null = null;
  private stopped = false;
  private lastSuccessAt: number | undefined;
  private lastErrorCode: string | undefined;

  constructor(options: DirectMasTransportOptions = {}) {
    this.options = options;
  }

  /** Advertised LAN URL once started; useful for pairing/announce. */
  get url(): string | undefined {
    return this.server?.url;
  }

  async start(handler: InboundHandler): Promise<void> {
    if (this.stopped) throw new TransportError('CLOSED', 'transport is stopped');
    if (typeof handler !== 'function') throw new TransportError('BAD_REQUEST', 'handler is required');
    this.handlers.add(handler);
    if (this.server === null) {
      this.server = await LanDirectServer.start({
        ...this.options,
        onEnvelope: async (envelope) => {
          for (const registered of this.handlers) {
            await registered(envelope, { transport: this, route: { topicId: 'direct' } });
          }
        },
      });
    }
  }

  async publish(envelope: Envelope, route: TransportRoute): Promise<void> {
    if (this.stopped) throw new TransportError('CLOSED', 'transport is stopped');
    const server = this.server;
    if (server === null) throw new TransportError('NETWORK_UNREACHABLE', 'LAN direct server is not started');
    if (route === null || typeof route !== 'object' || typeof route.topicId !== 'string') {
      throw new TransportError('BAD_REQUEST', 'publish route is required');
    }
    if (route.relayUrl !== undefined && this.options.allowAnyRelayUrl !== true) {
      let routeUrl: string;
      try {
        routeUrl = new URL(route.relayUrl).toString().replace(/\/+$/, '');
      } catch {
        throw new TransportError('BAD_REQUEST', 'route.relayUrl is invalid');
      }
      if (routeUrl !== server.url.replace(/\/+$/, '')) {
        throw new TransportError('BAD_REQUEST', 'route.relayUrl is not this LAN direct server');
      }
    }
    if (server.publish(envelope, envelope.to.id) === 0) {
      this.lastErrorCode = 'NETWORK_UNREACHABLE';
      throw new TransportError('NETWORK_UNREACHABLE', 'no LAN direct peer is connected');
    }
    this.lastSuccessAt = Date.now();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.handlers.clear();
    const server = this.server;
    this.server = null;
    if (server !== null) await server.close();
  }

  async health(): Promise<TransportHealth> {
    const server = this.server;
    return {
      name: this.name,
      status: server === null ? 'unreachable' : server.health().state,
      ...(this.lastSuccessAt !== undefined ? { lastSuccessAt: this.lastSuccessAt } : {}),
      ...(this.lastErrorCode !== undefined ? { lastErrorCode: this.lastErrorCode } : {}),
    };
  }
}

export function createDirectMasTransport(options: DirectMasTransportOptions = {}): MasTransportContract {
  return new DirectMasTransport(options);
}
