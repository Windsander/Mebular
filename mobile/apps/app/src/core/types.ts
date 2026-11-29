import type { ControllerGrant, Envelope, EnvelopeKind, PartyRef } from '@mebular/mobile-protocol';

export type ConnectionState = 'unreachable' | 'connecting' | 'healthy' | 'degraded';

export interface ConnectionSnapshot {
  state: ConnectionState;
  lastSyncAt?: number;
  compatibility: 'unknown' | 'ok' | 'unsupported';
  lastErrorCode?: string;
}

export interface Clock {
  now(): number;
}

export interface RandomSource {
  bytes(length: number): Uint8Array;
}

export interface JsonStore {
  read<T>(key: string): Promise<T | null>;
  write<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface ControllerPublicIdentity {
  keyId: string;
  controllerId: string;
  signPublicKey: string;
  encPublicKey: string;
  platform: 'ios' | 'android';
  name: string;
  hardwareBacked: boolean;
  biometricProtected: boolean;
}

/** The only crypto surface the app uses. Production wires this to native keys. */
export interface ControllerCrypto {
  readonly identity: ControllerPublicIdentity;
  sign(data: Uint8Array, reason: string): Promise<Uint8Array>;
  ecdh(peerPublicKey: string, reason: string): Promise<Uint8Array>;
  authenticate(reason: string): Promise<boolean>;
}

export interface TransportNetworkConfig {
  networkId: string;
  controllerId: string;
  mas: {
    id: string;
    signPublicKey: string;
    encPublicKey: string;
  };
  /** Internal transport detail. Never rendered in the app UI. */
  relayUrls: string[];
  /** Internal transport detail. Never rendered in the app UI. */
  topicId: string;
}

export interface PushToken {
  platform: 'ios' | 'android';
  kind: 'apns' | 'fcm';
  token: string;
}

export type TransportState = Exclude<ConnectionState, 'connecting'>;

/**
 * E4 owns the concrete adapters. The app depends only on this interface and
 * must remain fully usable (queued/offline) when no adapter is registered.
 */
export interface Transport {
  connect(config: TransportNetworkConfig): Promise<void>;
  disconnect(): Promise<void>;
  publish(envelope: Envelope): Promise<void>;
  /** Pull ciphertext envelopes after a generic push wake. */
  pull(): Promise<Envelope[]>;
  onEnvelope(listener: (envelope: Envelope) => void | Promise<void>): () => void;
  onState(listener: (state: TransportState) => void): () => void;
  registerPushToken?(token: PushToken): Promise<void>;
}

export type TransportFactory = () => Transport;

export interface ControllerGrantSummary {
  grant: ControllerGrant;
  networkId: string;
  networkName: string;
  fingerprint: string;
}

export interface OutboundEnvelopeMeta {
  kind: EnvelopeKind;
  from: PartyRef;
  to: PartyRef;
}

export interface AppVersionInfo {
  appVersion: string;
  buildNumber: string;
  protocolVersion: 1;
  coreCompatibility: string;
}
