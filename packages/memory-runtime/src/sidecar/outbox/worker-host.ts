// C2.1 coordinator worker 使用的 outbox 维护 host（只操作 outbox 本地文件/LCK-5/6，
// 不打开 storage、不读写 L2/FactIndex）。仅供 reconcile worker / 测试通过 internal dist 使用。

import { ensurePrivateDir, readJsonFile } from '../atomic-json.js';
import { join } from 'node:path';
import { type SafeLockHandle } from '../safe-lock.js';
import { OUTBOX_LINEAGE_LOCKS_DIR, isExecutableOutboxState, isRotationIntent, type OutboxRotationIntent } from '../outbox-rotation.js';
import { isReplacementIntent } from './codec.js';
import { listReaders as listReadersHelper, registerReader as registerReaderHelper, heartbeatReader as heartbeatReaderHelper, unregisterReader as unregisterReaderHelper } from './readers.js';
import { refreshRotationLock as refreshRotationLockHelper, readRotationArm as readRotationArmHelper, rotationArmActive as rotationArmActiveHelper, liveLockPid as liveLockPidHelper } from './locks.js';
import {
  buildRotationChild as buildRotationChildHelper,
  clearRotationIntent as clearRotationIntentHelper,
  finalizeRotationParent as finalizeRotationParentHelper,
  completeRotation as completeRotationHelper,
} from './intents-rotation.js';
import type { OutboxRotationPhase, OutboxRotationResult } from './types.js';
import {
  acquireReclaimGuard,
  acquireRotationLock,
  createExclusiveJsonFile,
  lockIsAlive,
  readReclaimGuard,
  releaseReclaimGuard,
  releaseRotationLock,
  restoreFileNoClobber,
  restoreReclaimGuard,
  withLineageLock,
  withLineageLocks,
} from './locks.js';
import { deadlineOf, findItemPath, readItems, readRawItems, readReplacedItems, readItemAnywhere, statsUnlocked } from './items.js';
import { deadPathFor, pathFor, reclaimGuardPath, replacedPathFor, replacementPendingPathFor, revivalIntentPathFor, lineageLockPath, rotationLockPath, rotationArmPath, readerPathFor, reenqueueAsidePathFor } from './paths.js';
import { type OutboxHost } from './host.js';
import { LocalLayerError, type OutboxItem } from './types.js';

export interface OutboxWorkerHostOptions {
  dataDir: string;
  now?: () => number;
  maxItems?: number;
  maxBytes?: number;
  hostLockPaths?: string[];
  rotationFault?: (phase: OutboxRotationPhase) => void | Promise<void>;
}

export function createOutboxWorkerHost(options: OutboxWorkerHostOptions): OutboxHost {
  const dataDir = options.dataDir;
  const root = join(dataDir, 'outbox');
  const deadRoot = join(root, 'dead');
  const reconcileRoot = join(root, 'reconcile');
  const replacedRoot = join(root, 'replaced');
  const replacementPendingRoot = join(root, 'pending-replacements');
  const revivalIntentRoot = join(root, 'revive-intents');
  const readersRoot = join(root, 'readers');
  const locksRoot = join(root, 'locks');
  const now = options.now ?? Date.now;
  const reclaimGuardHandles = new Map<string, SafeLockHandle>();
  let tail: Promise<void> = Promise.resolve();
  const self = {
    root,
    deadRoot,
    reconcileRoot,
    replacementPendingRoot,
    replacedRoot,
    readersRoot,
    locksRoot,
    maxItems: options.maxItems ?? 1000,
    maxBytes: options.maxBytes ?? 16_777_216,
    readerFloor: 'C1',
    now,
    lifecycle: null,
    sleep: (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      timer.unref?.();
    }),
    hostLockPaths: options.hostLockPaths ?? [],
    ...(options.rotationFault ? { rotationFault: options.rotationFault } : {}),
    reclaimGuardHandles,
    lineagesNormalized: false,
    recoveryBlockedFlag: false,
    tail,
    get recoveryBlocked(): boolean { return this.recoveryBlockedFlag; },
    setRecoveryBlocked(blocked: boolean): void { this.recoveryBlockedFlag = blocked; },
    lifecycleWorkOpen() { return true; },
    lifecycleAllows() { return true; },
    async init() {
      await Promise.all([
        ensurePrivateDir(root),
        ensurePrivateDir(deadRoot),
        ensurePrivateDir(reconcileRoot),
        ensurePrivateDir(replacementPendingRoot),
        ensurePrivateDir(revivalIntentRoot),
        ensurePrivateDir(replacedRoot),
        ensurePrivateDir(readersRoot),
        ensurePrivateDir(locksRoot),
        ensurePrivateDir(join(root, OUTBOX_LINEAGE_LOCKS_DIR)),
      ]);
    },
    pathFor(id: string) { return pathFor(self as unknown as OutboxHost, id); },
    deadPathFor(id: string) { return deadPathFor(self as unknown as OutboxHost, id); },
    replacedPathFor(id: string) { return replacedPathFor(self as unknown as OutboxHost, id); },
    replacementPendingPathFor(id: string) { return replacementPendingPathFor(self as unknown as OutboxHost, id); },
    revivalIntentPathFor(id: string) { return revivalIntentPathFor(self as unknown as OutboxHost, id); },
    reenqueueAsidePathFor(id: string) { return reenqueueAsidePathFor(self as unknown as OutboxHost, id); },
    readerPathFor(instanceId: string) { return readerPathFor(self as unknown as OutboxHost, instanceId); },
    rotationArmPath() { return rotationArmPath(self as unknown as OutboxHost); },
    rotationLockPath() { return rotationLockPath(self as unknown as OutboxHost); },
    lineageLockPath(lineageRootId: string) { return lineageLockPath(self as unknown as OutboxHost, lineageRootId); },
    reclaimGuardPath() { return reclaimGuardPath(self as unknown as OutboxHost); },
    async readRawItems(target = root) { return readRawItems(self as unknown as OutboxHost, target); },
    async readReplacedItems() { return readReplacedItems(self as unknown as OutboxHost); },
    async readItemAnywhere(id: string) { return readItemAnywhere(self as unknown as OutboxHost, id); },
    async findItemPath(id: string) { return findItemPath(self as unknown as OutboxHost, id); },
    deadlineOf(item: OutboxItem) { return deadlineOf(self as unknown as OutboxHost, item); },
    async exclusive<T>(operation: () => Promise<T>): Promise<T> {
      const run = tail.then(operation, operation);
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
    hasExecutionFence(item: OutboxItem): boolean {
      return isRotationIntent(item.rotationIntent)
        || isReplacementIntent(item.replacementIntent)
        || (item.reintentIntent?.version === 1 && item.reintentIntent.accepted === true)
        || (item.reconcileHold?.version === 1 && (item.state === 'pending' || item.state === 'dead'))
        || typeof item.meta?.lineageNormalizationError === 'string';
    },
    isNonExecutableItem(item: OutboxItem): boolean {
      return !isExecutableOutboxState(item.state)
        || Boolean(item.replacedBy)
        || self.hasExecutionFence(item);
    },
    async readItems(limit?: number) { return readItems(self as unknown as OutboxHost, limit); },
    async statsUnlocked() { return statsUnlocked(self as unknown as OutboxHost); },
    lockIsAlive(record: { pid: number; processStartTime: number } | null, at: number) {
      return lockIsAlive(self as unknown as OutboxHost, record, at);
    },
    async createExclusiveJsonFile(path: string, value: unknown) {
      return createExclusiveJsonFile(self as unknown as OutboxHost, path, value);
    },
    async acquireRotationLock(path: string, kind: 'mutation' | 'lineage', owner: string, at: number, lineageRootId?: string) {
      return acquireRotationLock(self as unknown as OutboxHost, path, kind, owner, at, lineageRootId);
    },
    async releaseRotationLock(path: string, owner: string) {
      return releaseRotationLock(self as unknown as OutboxHost, path, owner);
    },
    async acquireReclaimGuard(owner: string, at: number) {
      return acquireReclaimGuard(self as unknown as OutboxHost, owner, at);
    },
    async releaseReclaimGuard(owner: string) {
      return releaseReclaimGuard(self as unknown as OutboxHost, owner);
    },
    async readReclaimGuard() {
      return readReclaimGuard(self as unknown as OutboxHost);
    },
    async restoreFileNoClobber(aside: string, target: string) {
      return restoreFileNoClobber(self as unknown as OutboxHost, aside, target);
    },
    async restoreReclaimGuard(aside: string) {
      return restoreReclaimGuard(self as unknown as OutboxHost, aside);
    },
    async withLineageLock<T>(lineageRootId: string, owner: string, at: number, operation: () => Promise<T>): Promise<T> {
      return withLineageLock(self as unknown as OutboxHost, lineageRootId, owner, at, operation);
    },
    async withLineageLocks<T>(roots: readonly string[], owner: string, at: number, operation: () => Promise<T>): Promise<T> {
      return withLineageLocks(self as unknown as OutboxHost, roots, owner, at, operation);
    },
    async rotationArmActive(at = now()) {
      return rotationArmActiveHelper(self as unknown as OutboxHost, at);
    },
    async readRotationArm(at = now()) {
      return readRotationArmHelper(self as unknown as OutboxHost, at);
    },
    async refreshRotationLock(path: string, owner: string, at: number) {
      return refreshRotationLockHelper(self as unknown as OutboxHost, path, owner, at);
    },
    async liveLockPid(path: string) {
      return liveLockPidHelper(self as unknown as OutboxHost, path);
    },
    async listReaders(at = now(), listOptions: { cleanup?: boolean } = {}) {
      return listReadersHelper(self as unknown as OutboxHost, at, listOptions);
    },
    async registerReader(instanceId: string, readerOptions: { now?: number } = {}) {
      return registerReaderHelper(self as unknown as OutboxHost, instanceId, readerOptions);
    },
    async heartbeatReader(instanceId: string, readerOptions: { now?: number } = {}) {
      return heartbeatReaderHelper(self as unknown as OutboxHost, instanceId, readerOptions);
    },
    async unregisterReader(instanceId: string) {
      return unregisterReaderHelper(self as unknown as OutboxHost, instanceId);
    },
    buildRotationChild(parent: OutboxItem, input: unknown, at: number) {
      return buildRotationChildHelper(self as unknown as OutboxHost, parent, input as never, at);
    },
    async clearRotationIntent(path: string, item?: OutboxItem) {
      return clearRotationIntentHelper(self as unknown as OutboxHost, path, item);
    },
    async finalizeRotationParent(parent: OutboxItem, childId: string) {
      return finalizeRotationParentHelper(self as unknown as OutboxHost, parent, childId);
    },
    async completeRotation(parent: OutboxItem, intent: OutboxRotationIntent<OutboxItem>, opts: { now: number; inRoot: boolean }): Promise<OutboxRotationResult> {
      return completeRotationHelper(self as unknown as OutboxHost, parent, intent, opts);
    },
    async mutationLockActive(at = now()) {
      const record = await readJsonFile<Record<string, unknown>>(self.rotationLockPath());
      if (!record || typeof record.pid !== 'number' || typeof record.processStartTime !== 'number') return false;
      return lockIsAlive(self as unknown as OutboxHost, record as { pid: number; processStartTime: number }, at);
    },
  };
  return self as unknown as OutboxHost;
}

export interface OutboxWorkerFence {
  assert(): Promise<void>;
}

/** 取得 LCK-5 mutation lock（可重入顺序 LCK-5→LCK-6 由调用方保证）。 */
export async function withOutboxMutationLock<T>(
  host: OutboxHost,
  owner: string,
  now: number,
  operation: () => Promise<T>,
): Promise<T> {
  await host.init();
  await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
  try {
    return await operation();
  } finally {
    await host.releaseRotationLock(host.rotationLockPath(), owner);
  }
}

export async function withOutboxLineageLocks<T>(
  host: OutboxHost,
  roots: readonly string[],
  owner: string,
  now: number,
  operation: () => Promise<T>,
): Promise<T> {
  return host.withLineageLocks(roots, owner, now, operation);
}

export async function readOutboxActiveItem(host: OutboxHost, id: string): Promise<OutboxItem | null> {
  const item = await readJsonFile<OutboxItem>(host.pathFor(id));
  return item && typeof item === 'object' ? item : null;
}

export async function readOutboxDeadItem(host: OutboxHost, id: string): Promise<OutboxItem | null> {
  const item = await readJsonFile<OutboxItem>(host.deadPathFor(id));
  return item && typeof item === 'object' ? item : null;
}

export { LocalLayerError };
