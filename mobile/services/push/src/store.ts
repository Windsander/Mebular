// Local push-token map. A token is never written to logs or included in a
// push payload; this store only answers "which provider tokens receive a hint
// for this opaque topic?".

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { PushPlatform, PushTarget } from './types.js';

export class PushStoreError extends Error {
  constructor(readonly code: 'PUSH_STORE_INVALID' | 'PUSH_STORE_WRITE', message: string) {
    super(message);
    this.name = 'PushStoreError';
  }
}

interface StoreFile {
  v: 1;
  targets: PushTarget[];
}

const PLATFORMS: PushPlatform[] = ['ios', 'android'];

function validTarget(value: unknown): value is PushTarget {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.token === 'string'
    && record.token.length > 0
    && record.token.length <= 4096
    && typeof record.topicId === 'string'
    && record.topicId.length > 0
    && PLATFORMS.includes(record.platform as PushPlatform)
    && typeof record.updatedAt === 'number';
}

export interface PushTokenStoreOptions {
  path?: string;
  now?: () => number;
}

export class PushTokenStore {
  private readonly path?: string;
  private readonly now: () => number;
  private targets: PushTarget[] = [];
  private loaded = false;

  constructor(options: PushTokenStoreOptions = {}) {
    this.path = options.path;
    this.now = options.now ?? (() => Date.now());
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (this.path === undefined) return;
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new PushStoreError('PUSH_STORE_INVALID', 'push token store cannot be read');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new PushStoreError('PUSH_STORE_INVALID', 'push token store is not valid JSON');
    }
    if (parsed === null || typeof parsed !== 'object') {
      throw new PushStoreError('PUSH_STORE_INVALID', 'push token store shape is invalid');
    }
    const record = parsed as Partial<StoreFile>;
    if (record.v !== 1 || !Array.isArray(record.targets)) {
      throw new PushStoreError('PUSH_STORE_INVALID', 'push token store version is unsupported');
    }
    this.targets = record.targets.filter((target): target is PushTarget => validTarget(target));
  }

  async add(input: { topicId: string; platform: PushPlatform; token: string }): Promise<void> {
    await this.load();
    if (typeof input.topicId !== 'string' || input.topicId.length === 0) throw new Error('topicId is required');
    if (!PLATFORMS.includes(input.platform)) throw new Error('platform must be ios or android');
    if (typeof input.token !== 'string' || input.token.length === 0 || input.token.length > 4096) {
      throw new Error('push token is invalid');
    }
    const existing = this.targets.find((target) => (
      target.topicId === input.topicId
      && target.platform === input.platform
      && target.token === input.token
    ));
    if (existing !== undefined) {
      existing.updatedAt = this.now();
    } else {
      this.targets.push({
        topicId: input.topicId,
        platform: input.platform,
        token: input.token,
        updatedAt: this.now(),
      });
    }
    await this.persist();
  }

  async remove(topicId: string, token: string): Promise<boolean> {
    await this.load();
    const next = this.targets.filter((target) => !(target.topicId === topicId && target.token === token));
    if (next.length === this.targets.length) return false;
    this.targets = next;
    await this.persist();
    return true;
  }

  async list(topicId: string): Promise<PushTarget[]> {
    await this.load();
    return this.targets
      .filter((target) => target.topicId === topicId)
      .map((target) => ({ ...target }));
  }

  async all(): Promise<PushTarget[]> {
    await this.load();
    return this.targets.map((target) => ({ ...target }));
  }

  async size(): Promise<number> {
    await this.load();
    return this.targets.length;
  }

  private async persist(): Promise<void> {
    if (this.path === undefined) return;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const payload: StoreFile = { v: 1, targets: this.targets };
      const temp = `${this.path}.tmp-${process.pid}`;
      await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
      if (process.platform === 'win32') await rm(this.path, { force: true });
      await rename(temp, this.path);
      if (process.platform !== 'win32') await chmod(this.path, 0o600);
    } catch (error) {
      throw new PushStoreError('PUSH_STORE_WRITE', `push token store cannot be written: ${(error as Error).message}`);
    }
  }
}
