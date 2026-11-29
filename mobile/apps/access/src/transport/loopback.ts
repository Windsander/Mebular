import type { Envelope } from '@mebular/mobile-protocol';
import type { InboundContext, InboundHandler, Transport, TransportHealth, TransportRoute } from './types.js';

export interface PublishedEnvelope {
  envelope: Envelope;
  route: TransportRoute;
  at: number;
}

/**
 * Test-only in-memory transport. It is intentionally not selectable by
 * configuration and is never registered by `main.ts`; production uses the E4
 * ntfy/direct adapters. Tests call `inject` as if a relay delivered an envelope.
 */
export class LoopbackTransport implements Transport {
  readonly name = 'loopback-test';
  readonly published: PublishedEnvelope[] = [];
  private handler: InboundHandler | null = null;
  private started = false;

  async start(handler: InboundHandler): Promise<void> {
    this.handler = handler;
    this.started = true;
  }

  async publish(envelope: Envelope, route: TransportRoute): Promise<void> {
    if (!this.started) throw new Error('loopback transport not started');
    this.published.push({ envelope, route, at: Date.now() });
  }

  async inject(envelope: Envelope, route: TransportRoute = { topicId: 'loopback' }): Promise<void> {
    if (!this.started || this.handler === null) throw new Error('loopback transport not started');
    const context: InboundContext = { transport: this, route };
    await this.handler(envelope, context);
  }

  async stop(): Promise<void> {
    this.started = false;
    this.handler = null;
  }

  async health(): Promise<TransportHealth> {
    return { name: this.name, status: this.started ? 'healthy' : 'unreachable' };
  }

  take(): PublishedEnvelope[] {
    return this.published.splice(0, this.published.length);
  }
}
