import type { TaskResult, TaskUpdate } from '@mebular/mobile-protocol';

import type { AccessRecord, AppSettings, PairedNetwork, TaskRecord } from '../core/models';
import { DEFAULT_SETTINGS } from '../core/models';
import {
  applyTaskAccepted,
  applyTaskResult,
  applyTaskUpdate,
  isTerminal,
} from '../core/taskState';
import type { EncryptedCache } from '../core/encryptedCache';
import type { JsonStore } from '../core/types';
import type { AccessStatus } from '@mebular/mobile-protocol';

export class SettingsRepository {
  constructor(private readonly store: JsonStore) {}

  async load(): Promise<AppSettings> {
    const stored = await this.store.read<Partial<AppSettings>>('settings');
    return normalizeSettings(stored);
  }

  async save(settings: AppSettings): Promise<void> {
    await this.store.write('settings', settings);
  }
}

export function normalizeSettings(stored: Partial<AppSettings> | null): AppSettings {
  if (stored === null || typeof stored !== 'object') return { ...DEFAULT_SETTINGS };
  return {
    language: stored.language === 'en' || stored.language === 'zh' ? stored.language : 'system',
    theme: stored.theme === 'light' || stored.theme === 'dark' ? stored.theme : 'system',
    controllerName:
      typeof stored.controllerName === 'string' ? stored.controllerName.slice(0, 64) : '',
    notificationsEnabled: stored.notificationsEnabled === true,
    biometricApprovals: stored.biometricApprovals !== false,
    biometricKeyProtection: stored.biometricKeyProtection !== false,
    activeNetworkId:
      typeof stored.activeNetworkId === 'string' ? stored.activeNetworkId : undefined,
    totpConfigured: stored.totpConfigured === true,
    cacheTtlHours:
      typeof stored.cacheTtlHours === 'number' &&
      Number.isFinite(stored.cacheTtlHours) &&
      stored.cacheTtlHours >= 1 &&
      stored.cacheTtlHours <= 168
        ? Math.floor(stored.cacheTtlHours)
        : DEFAULT_SETTINGS.cacheTtlHours,
  };
}

export class NetworkRepository {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: JsonStore) {}

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.lock.then(operation, operation);
    this.lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  list(): Promise<PairedNetwork[]> {
    return this.serial(async () => this.loadUnsafe());
  }

  get(networkId: string): Promise<PairedNetwork | null> {
    return this.serial(async () => {
      const networks = await this.loadUnsafe();
      return networks.find((network) => network.id === networkId) ?? null;
    });
  }

  upsert(network: PairedNetwork): Promise<void> {
    return this.serial(async () => {
      const networks = await this.loadUnsafe();
      const index = networks.findIndex((candidate) => candidate.id === network.id);
      if (index < 0) networks.push(network);
      else networks[index] = network;
      await this.store.write('networks', networks);
    });
  }

  update(networkId: string, patch: Partial<PairedNetwork>): Promise<PairedNetwork | null> {
    return this.serial(async () => {
      const networks = await this.loadUnsafe();
      const index = networks.findIndex((candidate) => candidate.id === networkId);
      if (index < 0) return null;
      const updated = { ...networks[index]!, ...patch, id: networkId };
      networks[index] = updated;
      await this.store.write('networks', networks);
      return updated;
    });
  }

  remove(networkId: string): Promise<void> {
    return this.serial(async () => {
      const networks = await this.loadUnsafe();
      await this.store.write(
        'networks',
        networks.filter((network) => network.id !== networkId),
      );
    });
  }

  /** Monotonic per-controller sequence. The returned value is the seq to use. */
  nextSequence(networkId: string): Promise<number> {
    return this.serial(async () => {
      const networks = await this.loadUnsafe();
      const index = networks.findIndex((network) => network.id === networkId);
      if (index < 0) throw new Error('network is not paired');
      const network = networks[index]!;
      const seq = Math.max(1, network.outboundSeq);
      networks[index] = { ...network, outboundSeq: seq + 1 };
      await this.store.write('networks', networks);
      return seq;
    });
  }

  private async loadUnsafe(): Promise<PairedNetwork[]> {
    const stored = await this.store.read<PairedNetwork[]>('networks');
    if (!Array.isArray(stored)) return [];
    return stored.filter(isPairedNetwork);
  }
}

function isPairedNetwork(value: unknown): value is PairedNetwork {
  if (typeof value !== 'object' || value === null) return false;
  const network = value as Record<string, unknown>;
  const mas = network.mas as Record<string, unknown> | undefined;
  const additional = network.additionalMas;
  return (
    typeof network.id === 'string' &&
    typeof network.name === 'string' &&
    typeof network.fingerprint === 'string' &&
    typeof network.masterPublicKey === 'string' &&
    typeof network.grant === 'object' &&
    network.grant !== null &&
    typeof mas === 'object' &&
    mas !== null &&
    typeof mas.id === 'string' &&
    typeof mas.signPublicKey === 'string' &&
    typeof mas.encPublicKey === 'string' &&
    typeof mas.topicId === 'string' &&
    Array.isArray(mas.relayUrls) &&
    Array.isArray(additional) &&
    typeof network.outboundSeq === 'number'
  );
}

export class TaskRepository {
  constructor(
    private readonly cache: EncryptedCache,
    private readonly ttlHours: () => number,
  ) {}

  private key(networkId: string): string {
    return `tasks.${networkId}`;
  }

  async list(networkId: string, now = Date.now()): Promise<TaskRecord[]> {
    const tasks = (await this.cache.read<TaskRecord[]>(this.key(networkId))) ?? [];
    const ttlMs = this.ttlHours() * 60 * 60_000;
    const kept = tasks.filter((task) => {
      if (!isTerminal(task.state)) return true;
      return now - (task.completedAt ?? task.updatedAt) <= ttlMs;
    });
    if (kept.length !== tasks.length) await this.cache.write(this.key(networkId), kept);
    return kept;
  }

  async save(networkId: string, tasks: TaskRecord[]): Promise<void> {
    await this.cache.write(this.key(networkId), tasks);
  }

  async upsert(networkId: string, record: TaskRecord): Promise<TaskRecord[]> {
    const tasks = await this.list(networkId);
    const index = tasks.findIndex((task) => task.localId === record.localId);
    if (index < 0) tasks.push(record);
    else tasks[index] = record;
    await this.save(networkId, tasks);
    return tasks;
  }

  async patch(
    networkId: string,
    localId: string,
    patch: (record: TaskRecord) => TaskRecord,
  ): Promise<TaskRecord | null> {
    const tasks = await this.list(networkId);
    const index = tasks.findIndex((task) => task.localId === localId);
    if (index < 0) return null;
    const updated = patch(tasks[index]!);
    tasks[index] = updated;
    await this.save(networkId, tasks);
    return updated;
  }

  async applyAccepted(
    networkId: string,
    accepted: { clientRequestId: string; taskId: string },
  ): Promise<TaskRecord | null> {
    const tasks = await this.list(networkId);
    const index = tasks.findIndex((task) => task.clientRequestId === accepted.clientRequestId);
    if (index < 0) return null;
    tasks[index] = applyTaskAccepted(tasks[index]!, accepted, Date.now());
    await this.save(networkId, tasks);
    return tasks[index]!;
  }

  async applyUpdate(networkId: string, update: TaskUpdate): Promise<TaskRecord | null> {
    const tasks = await this.list(networkId);
    const index = tasks.findIndex(
      (task) => task.taskId === update.taskId || task.localId === update.taskId,
    );
    if (index < 0) return null;
    tasks[index] = applyTaskUpdate(tasks[index]!, update);
    await this.save(networkId, tasks);
    return tasks[index]!;
  }

  async applyResult(networkId: string, result: TaskResult): Promise<TaskRecord | null> {
    const tasks = await this.list(networkId);
    const index = tasks.findIndex(
      (task) => task.taskId === result.taskId || task.localId === result.taskId,
    );
    if (index < 0) return null;
    tasks[index] = applyTaskResult(tasks[index]!, result);
    await this.save(networkId, tasks);
    return tasks[index]!;
  }

  async clear(networkId: string): Promise<void> {
    await this.cache.write(this.key(networkId), []);
  }

  async clearResults(networkId: string): Promise<void> {
    const tasks = await this.list(networkId);
    await this.save(
      networkId,
      tasks.map((task) =>
        isTerminal(task.state) ? { ...task, result: undefined, artifacts: undefined } : task,
      ),
    );
  }
}

export class AccessRepository {
  constructor(private readonly cache: EncryptedCache) {}

  private key(networkId: string): string {
    return `access.${networkId}`;
  }

  async list(networkId: string): Promise<AccessRecord[]> {
    return (await this.cache.read<AccessRecord[]>(this.key(networkId))) ?? [];
  }

  async save(networkId: string, records: AccessRecord[]): Promise<void> {
    await this.cache.write(this.key(networkId), records.slice(0, 50));
  }

  async upsert(networkId: string, record: AccessRecord): Promise<AccessRecord[]> {
    const records = await this.list(networkId);
    const index = records.findIndex((candidate) => candidate.requestId === record.requestId);
    if (index < 0) records.unshift(record);
    else records[index] = record;
    await this.save(networkId, records);
    return records;
  }

  async patch(
    networkId: string,
    requestId: string,
    patch: Partial<AccessRecord> | ((record: AccessRecord) => AccessRecord),
  ): Promise<AccessRecord | null> {
    const records = await this.list(networkId);
    const index = records.findIndex((record) => record.requestId === requestId);
    if (index < 0) return null;
    const current = records[index]!;
    records[index] = typeof patch === 'function' ? patch(current) : { ...current, ...patch };
    await this.save(networkId, records);
    return records[index]!;
  }

  async applyStatus(networkId: string, status: AccessStatus): Promise<AccessRecord | null> {
    return this.patch(networkId, status.requestId, (record) => ({
      ...record,
      state:
        status.state === 'pending' || status.state === 'approved'
          ? 'submitted'
          : status.state === 'denied'
            ? 'denied'
            : status.state,
      updatedAt: status.updatedAt,
      errorCode: status.reason,
      pendingSync: false,
    }));
  }

  async clear(networkId: string): Promise<void> {
    await this.cache.write(this.key(networkId), []);
  }
}
