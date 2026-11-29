import type { Envelope } from '@mebular/mobile-protocol';
import type { InboundHandler, Transport, TransportHealth, TransportRoute } from '../../src/transport/types.js';

export interface RoutedEnvelope {
  topicId: string;
  envelope: Envelope;
  route: TransportRoute;
}

/**
 * Test adapter with the same shape as E4's `createMasTransport`: dynamic topic
 * subscription (the harness delivers into the MAS inbox) and dynamic publish by
 * `route.topicId`. It deliberately does not assume one topic.
 */
export class TopicTransportFixture implements Transport {
  readonly name = 'topic-fixture';
  readonly published: RoutedEnvelope[] = [];
  private handler: InboundHandler | null = null;
  private started = false;

  async start(handler: InboundHandler): Promise<void> {
    this.handler = handler;
    this.started = true;
  }

  async publish(envelope: Envelope, route: TransportRoute): Promise<void> {
    if (!this.started) throw new Error('topic transport not started');
    this.published.push({ topicId: route.topicId, envelope, route });
  }

  async deliver(topicId: string, envelope: Envelope, relayUrl?: string): Promise<void> {
    if (!this.started || this.handler === null) throw new Error('topic transport not started');
    await this.handler(envelope, {
      transport: this,
      route: { topicId, ...(relayUrl !== undefined ? { relayUrl } : {}) },
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.handler = null;
  }

  async health(): Promise<TransportHealth> {
    return { name: this.name, status: this.started ? 'healthy' : 'unreachable' };
  }

  take(): RoutedEnvelope[] {
    return this.published.splice(0, this.published.length);
  }
}
