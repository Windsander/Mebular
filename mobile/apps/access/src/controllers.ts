import { join } from 'node:path';
import type { ControllerGrant } from '@mebular/mobile-protocol';
import { JsonStore } from './state.js';

interface ControllerState {
  v: 1;
  grants: Record<string, { grant: ControllerGrant; storedAt: number; lastSeenAt: number }>;
}

/** Public controller grant cache (no private keys, no pairing secrets). */
export class ControllerStore {
  private readonly store: JsonStore<ControllerState>;

  constructor(stateDir: string) {
    this.store = new JsonStore<ControllerState>(join(stateDir, 'controllers.json'), () => ({ v: 1, grants: {} }));
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  async upsert(grant: ControllerGrant, now = Date.now()): Promise<void> {
    await this.store.update((state) => {
      const existing = state.grants[grant.grantId];
      state.grants[grant.grantId] = {
        grant,
        storedAt: existing?.storedAt ?? now,
        lastSeenAt: now,
      };
    });
  }

  async touch(grant: ControllerGrant, now = Date.now()): Promise<void> {
    const existing = this.store.current.grants[grant.grantId];
    if (existing === undefined) return this.upsert(grant, now);
    await this.store.update((state) => {
      state.grants[grant.grantId] = { ...existing, lastSeenAt: now };
    });
  }

  count(): number {
    return Object.keys(this.store.current.grants).length;
  }

  get(grantId: string): ControllerGrant | null {
    return this.store.current.grants[grantId]?.grant ?? null;
  }
}
