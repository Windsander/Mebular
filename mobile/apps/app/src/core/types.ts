import type {
  ClientTransport,
  ControllerGrant,
  Envelope,
  EnvelopeKind,
  PairingMasRef,
  PartyRef,
} from '@mebular/mobile-protocol';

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
  /** Primary plus pinned additional service entries. Never rendered. */
  mas: PairingMasRef[];
  /** Union of relay origins; tokens are topic-scoped. Never rendered. */
  relayUrls: string[];
  topicTokens: Record<string, string>;
}

export interface PushToken {
  platform: 'ios' | 'android';
  kind: 'apns' | 'fcm';
  token: string;
}

export type TransportState = Exclude<ConnectionState, 'connecting'>;

/**
 * E4 owns the concrete adapters. This extends the shared protocol
 * `ClientTransport` (publish/subscribe per topic, health, close) with two app
 * conveniences: pull-after-push and opaque push-token registration. The app
 * remains fully usable (queued/offline) when no adapter is registered.
 */
export interface Transport extends ClientTransport {
  /** Pull ciphertext envelopes after a generic push wake, when supported. */
  pull?(topicId: string): Promise<Envelope[]>;
  registerPushToken?(token: PushToken): Promise<void>;
}

export type TransportFactory = (config: TransportNetworkConfig) => Transport;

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
