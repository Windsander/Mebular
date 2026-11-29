import { AppError } from '../core/errors';
import type {
  PushToken,
  Transport,
  TransportFactory,
  TransportNetworkConfig,
} from '../core/types';

/**
 * E4 registers the ntfy/direct client adapter here during app startup. The app
 * only uses the shared protocol ClientTransport surface and never surfaces
 * transport names, relays, or topics in the UI.
 */
let registeredFactory: TransportFactory | null = null;

export function registerTransportFactory(factory: TransportFactory): void {
  registeredFactory = factory;
}

export function hasTransportFactory(): boolean {
  return registeredFactory !== null;
}

export function createTransport(config: TransportNetworkConfig): Transport {
  return registeredFactory?.(config) ?? new UnavailableTransport();
}

export class UnavailableTransport implements Transport {
  readonly name = 'unavailable';

  async publish(): Promise<never> {
    throw new AppError('NETWORK_UNREACHABLE', 'No network transport is installed in this build', {
      retryable: true,
    });
  }

  async subscribe(): Promise<never> {
    throw new AppError('TRANSPORT_UNAVAILABLE', 'No network transport is installed in this build');
  }

  async health(): Promise<'unreachable'> {
    return 'unreachable';
  }

  async close(): Promise<void> {
    return undefined;
  }

  async pull(): Promise<[]> {
    return [];
  }

  async registerPushToken(_token: PushToken): Promise<void> {
    throw new AppError('TRANSPORT_UNAVAILABLE', 'Push registration is not installed');
  }
}
