import { AppError } from '../core/errors';
import type {
  PushToken,
  Transport,
  TransportFactory,
  TransportNetworkConfig,
  TransportState,
} from '../core/types';
import type { Envelope } from '@mebular/mobile-protocol';

/**
 * E4 registers the ntfy/direct adapter here during app startup. The app never
 * imports a concrete transport and never surfaces transport details in the UI.
 */
let registeredFactory: TransportFactory | null = null;

export function registerTransportFactory(factory: TransportFactory): void {
  registeredFactory = factory;
}

export function hasTransportFactory(): boolean {
  return registeredFactory !== null;
}

export function createTransport(): Transport {
  return registeredFactory?.() ?? new UnavailableTransport();
}

export class UnavailableTransport implements Transport {
  async connect(_config: TransportNetworkConfig): Promise<void> {
    throw new AppError('TRANSPORT_UNAVAILABLE', 'No network transport is installed in this build');
  }

  async disconnect(): Promise<void> {
    return undefined;
  }

  async publish(_envelope: Envelope): Promise<void> {
    throw new AppError('NETWORK_UNREACHABLE', 'Network unreachable', { retryable: true });
  }

  async pull(): Promise<Envelope[]> {
    return [];
  }

  onEnvelope(_listener: (envelope: Envelope) => void | Promise<void>): () => void {
    return () => undefined;
  }

  onState(listener: (state: TransportState) => void): () => void {
    listener('unreachable');
    return () => undefined;
  }

  async registerPushToken(_token: PushToken): Promise<void> {
    throw new AppError('TRANSPORT_UNAVAILABLE', 'Push registration is not installed');
  }
}
