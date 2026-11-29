import { randomBytes as nodeRandomBytes } from 'node:crypto';
import {
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  canonicalDeviceCertificateData,
  encodePairingPayload,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  networkFingerprint,
  signControllerGrant,
  signEd25519,
  signPairingPayload,
  sha256Hex,
  uuidv4,
  type ControllerGrant,
  type DeviceCertificate,
  type PairingMasRef,
  type PairingPayload,
} from '@mebular/mobile-protocol';

import type {
  Clock,
  ControllerCrypto,
  ControllerPublicIdentity,
  JsonStore,
  KeyValueStore,
  RandomSource,
} from '../src/core/types';
import type { AppSettings } from '../src/core/models';

export const random: RandomSource = {
  bytes(length: number): Uint8Array {
    return new Uint8Array(nodeRandomBytes(length));
  },
};

export function clockAt(value: number): Clock & { set(value: number): void; advance(ms: number): void } {
  let now = value;
  return {
    now: () => now,
    set: (next: number) => {
      now = next;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

export class MemoryKeyValueStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }
  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }
}

export class MemoryJsonStore implements JsonStore {
  readonly values = new Map<string, unknown>();
  async read<T>(key: string): Promise<T | null> {
    return (this.values.get(key) as T | undefined) ?? null;
  }
  async write<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }
  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }
}

export interface SoftwareController extends ControllerCrypto {
  signPrivateKey: CryptoKey;
  encPrivateKey: CryptoKey;
  signPublicKey: string;
  encPublicKey: string;
}

export async function softwareController(
  overrides: Partial<AppSettings> = {},
): Promise<SoftwareController> {
  const sign = await generateP256SignKeyPair();
  const enc = await generateP256EcdhKeyPair();
  const controllerId = await sha256Hex(base64UrlToBytes(sign.publicKey));
  const identity: ControllerPublicIdentity = {
    keyId: 'test-key',
    controllerId,
    signPublicKey: sign.publicKey,
    encPublicKey: enc.publicKey,
    platform: 'ios',
    name: overrides.controllerName || 'Test controller',
    hardwareBacked: true,
    biometricProtected: false,
  };
  return {
    identity,
    signPrivateKey: sign.privateKey,
    encPrivateKey: enc.privateKey,
    signPublicKey: sign.publicKey,
    encPublicKey: enc.publicKey,
    async sign(data: Uint8Array): Promise<Uint8Array> {
      const { signP256 } = await import('@mebular/mobile-protocol');
      return signP256(sign.privateKey, data);
    },
    async ecdh(peer: string): Promise<Uint8Array> {
      const { deriveP256 } = await import('@mebular/mobile-protocol');
      return deriveP256(enc.privateKey, peer);
    },
    async authenticate(): Promise<boolean> {
      return true;
    },
  };
}

export interface MasFixture {
  id: string;
  signPrivateKey: CryptoKey;
  encPrivateKey: CryptoKey;
  signPublicKey: string;
  encPublicKey: string;
  mas: PairingMasRef;
}

export async function createMas(topicSuffix = 'primary'): Promise<MasFixture> {
  const sign = await generateP256SignKeyPair();
  const enc = await generateP256EcdhKeyPair();
  const id = await sha256Hex(base64UrlToBytes(sign.publicKey));
  return {
    id,
    signPrivateKey: sign.privateKey,
    encPrivateKey: enc.privateKey,
    signPublicKey: sign.publicKey,
    encPublicKey: enc.publicKey,
    mas: {
      id,
      signPublicKey: sign.publicKey,
      encPublicKey: enc.publicKey,
      relayUrls: ['https://ntfy.example'],
      topicId: `mebular-topic-${topicSuffix}-0123456789`,
      topicToken: `topic-token-${topicSuffix}-0123456789`,
    },
  };
}

export interface GrantFixture {
  grant: ControllerGrant;
  networkId: string;
  masterPublicKey: string;
  masterPrivateKey: CryptoKey;
  issuerPrivateKey: CryptoKey;
  issuerPublicKey: string;
}

export async function createGrant(input: {
  controller: ControllerCrypto;
  mas: MasFixture;
  networkName?: string;
  scope?: ControllerGrant['scope'];
  tier?: ControllerGrant['maxSecurityTier'];
  expiresAt?: number;
  now?: number;
}): Promise<GrantFixture> {
  const now = input.now ?? Date.now();
  const master = await generateEd25519KeyPair();
  const issuer = await generateEd25519KeyPair();
  const masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
  const networkId = await sha256Hex(hexToBytes(master.publicKey));
  const unsignedCert: DeviceCertificate = {
    deviceId: 'issuer-device',
    devicePublicKey: issuer.publicKey,
    createdAt: 1,
    metadata: { name: 'issuer' },
    signature: '',
  };
  const certificate: DeviceCertificate = {
    ...unsignedCert,
    signature: bytesToBase64(
      await signEd25519(
        master.privateKey,
        new TextEncoder().encode(canonicalDeviceCertificateData(unsignedCert)),
      ),
    ),
  };
  const grant = await signControllerGrant({
    grant: {
      v: 1,
      grantId: uuidv4(),
      network: { id: networkId, name: input.networkName ?? 'Home', masterPublicKey },
      subject: {
        id: input.controller.identity.controllerId,
        signPublicKey: input.controller.identity.signPublicKey,
        encPublicKey: input.controller.identity.encPublicKey,
        platform: 'ios',
        name: input.controller.identity.name,
      },
      issuer: { deviceId: 'issuer-device', certificateChain: [certificate] },
      scope: input.scope ?? ['access.approve', 'access.invite', 'task.submit', 'task.read'],
      maxSecurityTier: input.tier ?? 'high',
      issuedAt: now - 1000,
      expiresAt: input.expiresAt ?? now + 60 * 60_000,
      nonce: bytesToBase64Url(random.bytes(16)),
    },
    issuerPrivateKey: issuer.privateKey,
  });
  return {
    grant,
    networkId,
    masterPublicKey,
    masterPrivateKey: master.privateKey,
    issuerPrivateKey: issuer.privateKey,
    issuerPublicKey: issuer.publicKey,
  };
}

export interface PairingFixture {
  payload: PairingPayload;
  uri: string;
  mas: MasFixture;
  grant: GrantFixture;
}

export async function createPairingFixture(input: {
  controller: ControllerCrypto;
  networkName?: string;
  additionalMas?: MasFixture[];
  now?: number;
}): Promise<PairingFixture> {
  const now = input.now ?? Date.now();
  const mas = await createMas();
  const grant = await createGrant({
    controller: input.controller,
    mas,
    networkName: input.networkName,
    now,
  });
  const unsignedPayload = {
    v: 1 as const,
    type: 'pair' as const,
    network: {
      id: grant.networkId,
      name: input.networkName ?? 'Home',
      masterPublicKey: grant.masterPublicKey,
      fingerprint: networkFingerprint(grant.networkId),
    },
    mas: mas.mas,
    ...(input.additionalMas !== undefined
      ? { additionalMas: input.additionalMas.map((entry) => entry.mas) }
      : {}),
    session: {
      id: uuidv4(),
      secret: bytesToBase64Url(random.bytes(32)),
      expiresAt: now + 5 * 60_000,
    },
    issuedAt: now,
  };
  const payload: PairingPayload = await signPairingPayload({
    payload: unsignedPayload,
    issuer: {
      deviceId: grant.grant.issuer.deviceId,
      privateKey: grant.issuerPrivateKey,
      certificateChain: grant.grant.issuer.certificateChain,
    },
  });
  return { payload, uri: encodePairingPayload(payload), mas, grant };
}

import type { Envelope } from '@mebular/mobile-protocol';
import { AppError } from '../src/core/errors';
import type { PushToken, Transport } from '../src/core/types';

type Listener = (
  envelope: Envelope,
  meta: { relayUrl?: string; relayMessageId?: string },
) => void | Promise<void>;

export class FakeTransport implements Transport {
  readonly name = 'fake';
  readonly handlers = new Map<string, Set<Listener>>();
  readonly published: Array<{ topicId: string; envelope: Envelope }> = [];
  readonly pulls = new Map<string, Envelope[]>();
  state: 'healthy' | 'degraded' | 'unreachable' = 'healthy';
  online = true;
  closed = false;
  pushTokens: PushToken[] = [];

  async publish(topicId: string, envelope: Envelope): Promise<{ relayMessageId?: string }> {
    if (this.closed) throw new AppError('TRANSPORT_UNAVAILABLE', 'closed');
    if (!this.online) throw new AppError('NETWORK_UNREACHABLE', 'offline', { retryable: true });
    this.published.push({ topicId, envelope });
    for (const handler of [...(this.handlers.get(topicId) ?? [])]) {
      await handler(envelope, { relayMessageId: `relay-${this.published.length}` });
    }
    return { relayMessageId: `relay-${this.published.length}` };
  }

  async subscribe(topicId: string, handler: Listener): Promise<() => void> {
    if (this.closed) throw new AppError('TRANSPORT_UNAVAILABLE', 'closed');
    const set = this.handlers.get(topicId) ?? new Set<Listener>();
    set.add(handler);
    this.handlers.set(topicId, set);
    return () => set.delete(handler);
  }

  async health(): Promise<'healthy' | 'degraded' | 'unreachable'> {
    return this.online ? this.state : 'unreachable';
  }

  async close(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
  }

  async pull(topicId: string): Promise<Envelope[]> {
    const envelopes = this.pulls.get(topicId) ?? [];
    this.pulls.set(topicId, []);
    return envelopes;
  }

  async registerPushToken(token: PushToken): Promise<void> {
    this.pushTokens.push(token);
  }

  async deliver(topicId: string, envelope: Envelope): Promise<void> {
    for (const handler of [...(this.handlers.get(topicId) ?? [])]) {
      await handler(envelope, { relayMessageId: `relay-${this.published.length}` });
    }
  }
}
