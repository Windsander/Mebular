import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

import type { JsonStore, KeyValueStore } from '../core/types';

export class AsyncKeyValueStore implements KeyValueStore {
  constructor(private readonly prefix = 'mebular.app.v1') {}

  private key(key: string): string {
    return `${this.prefix}.${key}`;
  }

  async get(key: string): Promise<string | null> {
    return AsyncStorage.getItem(this.key(key));
  }

  async set(key: string, value: string): Promise<void> {
    await AsyncStorage.setItem(this.key(key), value);
  }

  async remove(key: string): Promise<void> {
    await AsyncStorage.removeItem(this.key(key));
  }
}

export class SecureKeyValueStore implements KeyValueStore {
  private readonly options: SecureStore.SecureStoreOptions = {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  };

  async get(key: string): Promise<string | null> {
    return SecureStore.getItemAsync(key, this.options);
  }

  async set(key: string, value: string): Promise<void> {
    await SecureStore.setItemAsync(key, value, this.options);
  }

  async remove(key: string): Promise<void> {
    await SecureStore.deleteItemAsync(key, this.options);
  }
}

/** JSON over any string store. Corrupt records are treated as absent. */
export class JsonKeyValueStore implements JsonStore {
  constructor(private readonly store: KeyValueStore) {}

  async read<T>(key: string): Promise<T | null> {
    const raw = await this.store.get(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      await this.store.remove(key);
      return null;
    }
  }

  async write<T>(key: string, value: T): Promise<void> {
    await this.store.set(key, JSON.stringify(value));
  }

  async remove(key: string): Promise<void> {
    await this.store.remove(key);
  }
}
