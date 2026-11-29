import { gcm } from '@noble/ciphers/aes.js';
import { base64UrlToBytes, bytesToBase64Url } from '@mebular/mobile-protocol';

import { randomBytes } from './ids';
import type { Clock, JsonStore, KeyValueStore, RandomSource } from './types';

interface Envelope {
  v: 1;
  iv: string;
  data: string;
  expiresAt?: number;
}

interface CacheIndex {
  names: string[];
}

const INDEX_KEY = '__mebular_cache_index__';

/**
 * AES-256-GCM cache for task intents/results, approvals, and the outbox.
 * The 32-byte key is kept in SecureStore/Keystore-backed storage, never in the
 * JS bundle or AsyncStorage. Corrupt or unreadable entries are dropped.
 */
export class EncryptedCache {
  constructor(
    private readonly store: KeyValueStore,
    private readonly key: Uint8Array,
    private readonly random: RandomSource,
    private readonly clock: Clock,
    private readonly namespace = 'mebular.app.v1.cache',
  ) {
    if (key.length !== 32) throw new Error('cache key must be 32 bytes');
  }

  private storageKey(name: string): string {
    return `${this.namespace}.${name}`;
  }

  private aad(name: string): Uint8Array {
    return new TextEncoder().encode(`${this.namespace}|${name}|v1`);
  }

  async read<T>(name: string): Promise<T | null> {
    const raw = await this.store.get(this.storageKey(name));
    if (raw === null) return null;
    try {
      const envelope = JSON.parse(raw) as Envelope;
      if (envelope.v !== 1 || typeof envelope.iv !== 'string' || typeof envelope.data !== 'string') {
        await this.remove(name);
        return null;
      }
      if (envelope.expiresAt !== undefined && envelope.expiresAt <= this.clock.now()) {
        await this.remove(name);
        return null;
      }
      const plaintext = gcm(
        this.key,
        base64UrlToBytes(envelope.iv),
        this.aad(name),
      ).decrypt(base64UrlToBytes(envelope.data));
      return JSON.parse(new TextDecoder().decode(plaintext)) as T;
    } catch {
      await this.remove(name);
      return null;
    }
  }

  async write<T>(name: string, value: T, ttlMs = 0): Promise<void> {
    const iv = randomBytes(this.random, 12);
    const plaintext = new TextEncoder().encode(JSON.stringify(value));
    const sealed = gcm(this.key, iv, this.aad(name)).encrypt(plaintext);
    const envelope: Envelope = {
      v: 1,
      iv: bytesToBase64Url(iv),
      data: bytesToBase64Url(sealed),
      ...(ttlMs > 0 ? { expiresAt: this.clock.now() + ttlMs } : {}),
    };
    await this.store.set(this.storageKey(name), JSON.stringify(envelope));
    await this.trackName(name);
  }

  async remove(name: string): Promise<void> {
    await this.store.remove(this.storageKey(name));
    await this.untrackName(name);
  }

  async clear(): Promise<void> {
    const index = await this.readIndex();
    await Promise.all(index.names.map((name) => this.store.remove(this.storageKey(name))));
    await this.store.remove(INDEX_KEY);
  }

  asJsonStore(): JsonStore {
    return {
      read: <T>(name: string) => this.read<T>(name),
      write: <T>(name: string, value: T) => this.write(name, value),
      remove: (name: string) => this.remove(name),
    };
  }

  private async readIndex(): Promise<CacheIndex> {
    const raw = await this.store.get(INDEX_KEY);
    if (raw === null) return { names: [] };
    try {
      const parsed = JSON.parse(raw) as CacheIndex;
      return { names: Array.isArray(parsed.names) ? parsed.names.filter((name) => typeof name === 'string') : [] };
    } catch {
      return { names: [] };
    }
  }

  private async trackName(name: string): Promise<void> {
    const index = await this.readIndex();
    if (index.names.includes(name)) return;
    index.names.push(name);
    await this.store.set(INDEX_KEY, JSON.stringify(index));
  }

  private async untrackName(name: string): Promise<void> {
    const index = await this.readIndex();
    if (!index.names.includes(name)) return;
    index.names = index.names.filter((entry) => entry !== name);
    await this.store.set(INDEX_KEY, JSON.stringify(index));
  }
}


