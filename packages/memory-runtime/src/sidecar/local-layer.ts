// Memory Runtime sidecar 本地层：兼容 barrel + 组合根。
//
// Outbox 协议实现已迁移到 ./outbox/* 模块；本文件仅保留兼容导出、
// LocalLayerError 转出以及尚未拆分的 JsonCache / SidecarLocalLayer 组合根。
// 新增 C2 逻辑不得写入本文件（架构守卫见 tests/architecture 与 scripts/check-architecture.mjs）。

export { LocalLayerError } from './outbox/types.js';
export type {
  LocalLayerErrorCode,
  OutboxFailureDisposition,
  OutboxFailureView,
  OutboxDetailFailure,
  OutboxReplacementPhase,
  OutboxReplacementIntent,
  OutboxItem,
  OutboxCommittedObject,
  OutboxCommitted,
  OutboxFinalizeMarker,
  OutboxEnqueueInput,
  OutboxEnqueueResult,
  OutboxReplacementResult,
  OutboxStats,
  OutboxCleanupResult,
  OutboxReplayLeaseResult,
  OutboxReplayCompletion,
  OutboxRotationPhase,
  OutboxRotationInput,
  OutboxRotationResult,
  OutboxRotationStatus,
  OutboxReaderQuiesceBlockerKind,
  OutboxReaderQuiesceBlocker,
  OutboxReaderQuiesceResult,
  OutboxReaderQuiesceOptions,
  CacheEntry,
  CacheStats,
  LocalMaintenanceStatus,
  SidecarLocalLayerOptions,
  SidecarLocalLayerStats,
  ProjectedOutboxLineage,
} from './outbox/types.js';
export {
  ensureSidecarDirectories,
  OUTBOX_MAX_QUEUE_MS,
  OUTBOX_DEAD_RETENTION_DAYS,
  OUTBOX_REPLAY_LEASE_MS,
  LOCAL_MAINTENANCE_INTERVAL_MS,
} from './outbox/paths.js';
export { projectOutboxLineages } from './outbox/lineage.js';

import { createHash } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type RuntimeLocalCleanupResult, RuntimeLocalStore } from '../runtime/local-store.js';
import { type RawChunk } from '../runtime/types.js';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from './atomic-json.js';
import { type LifecycleGate } from './lifecycle-gate.js';
import { OUTBOX_LOCKS_DIR, OUTBOX_READERS_DIR, OUTBOX_READER_LEASE_MS, OUTBOX_REPLACED_DIR, OUTBOX_ROTATION_ARM_TTL_MS, type OutboxReaderHeartbeat, type OutboxRotationArm, type OutboxRotationIntent, type OutboxRotationLockRecord, type OutboxRotationReclaimGuard } from './outbox-rotation.js';
import { itemBytes } from './outbox/codec.js';
import { finishReplacementPending, recoverReplacementsUnlocked, removeExecutablePath, replaceWithRetryChild, replaceWithRetryChildLocked, rollbackReplacementToParent } from './outbox/intents-replacement.js';
import { activateFromDeadWithIntent, recoverReenqueueIntent, recoverRevivalIntentsUnlocked, rollbackRevivalIntent } from './outbox/intents-revival.js';
import { buildRotationChild, clearRotationIntent, completeRotation, finalizeRotationParent, rotateActiveParentLocked, rotateLineage, rotateLineageWithMutationLock, rotateReplacedIdempotent } from './outbox/intents-rotation.js';
import { deadlineOf, findItemPath, readDeadItems, readItemAnywhere, readItems, readRawItems, readReplacedItems, statsUnlocked } from './outbox/items.js';
import { assertLineageUnambiguous, assertNoOtherExecutableLeaf, otherExecutableLineageLeaves, readLineageMembers } from './outbox/lineage-ops.js';
import { sameNormalizationMemberDefinition, sameRevivalDefinition, sameRevivalTerminalIdentity } from './outbox/lineage.js';
import { acquireReclaimGuard, acquireRotationLock, createExclusiveJsonFile, liveLockPid, lockIsAlive, mutationLockActive, readReclaimGuard, readRotationArm, refreshRotationLock, releaseReclaimGuard, releaseRotationLock, restoreFileNoClobber, restoreReclaimGuard, rotationArmActive, withLineageLock, withLineageLocks } from './outbox/locks.js';
import { assertNormalizationApplied, blockedLineageKeys, enforceSingleExecutableLeaf, enqueue, exclusive, hasExecutionFence, init, isBlockedLineageItem, isNonExecutableItem, lifecycleAllows, lifecycleWorkOpen, normalizeLineages, normalizeLineagesUnlocked, recoverRotations, recoverRotationsUnderMutationLock, resolveAmbiguousNotCommitted, setRecoveryBlocked } from './outbox/mutations.js';
import { DAY_MS, LOCAL_MAINTENANCE_INTERVAL_MS, OUTBOX_DEAD_RETENTION_DAYS, OUTBOX_REPLAY_LEASE_MS, deadPathFor, finalizePathFor, lineageLockPath, pathFor, readerPathFor, reclaimGuardPath, reenqueueAsidePathFor, replacedPathFor, replacementPendingPathFor, revivalIntentPathFor, rotationArmPath, rotationLockPath } from './outbox/paths.js';
import { armRotation, checkRotationBarrier, heartbeatReader, listReaders, quiesceReadersAndArmRotation, registerReader, rotationStatus, unregisterReader } from './outbox/readers.js';
import { acquireReplayLease, cleanup, cleanupDead, cleanupDeadUnlocked, cleanupDependencies, clearFinalizeMarker, completeReplay, completeReplayUnlocked, deadCount, deadLetter, deadLetterUnderLineageLock, deadLetterUnlocked, deadStats, ensureFinalizeMarkerUnlocked, get, getDead, linkExtraction, list, listDead, listNeedsFinalize, markCommitted, markNeedsFinalize, markNeedsFinalizeLocked, recordAttempt, remove, renewReplayLease, stats, withActiveLineageItem, withLeasedStagingProtected } from './outbox/replay.js';
import { type CacheEntry, type CacheStats, LocalLayerError, type LocalMaintenanceStatus, type OutboxCleanupResult, type OutboxCommitted, type OutboxDetailFailure, type OutboxEnqueueInput, type OutboxEnqueueResult, type OutboxFailureView, type OutboxFinalizeMarker, type OutboxItem, type OutboxReaderQuiesceOptions, type OutboxReaderQuiesceResult, type OutboxReplacementPhase, type OutboxReplacementResult, type OutboxReplayCompletion, type OutboxReplayLeaseResult, type OutboxRotationInput, type OutboxRotationPhase, type OutboxRotationResult, type OutboxRotationStatus, type OutboxStats, type SidecarLocalLayerOptions, type SidecarLocalLayerStats, type StoredRevivalIntent } from './outbox/types.js';
import { type SafeLockHandle } from './safe-lock.js';
import { type OutboxHost } from './outbox/host.js';

export class BoundedOutbox {
  readonly root: string;

  readonly deadRoot: string;

  readonly reconcileRoot: string;

  readonly replacementPendingRoot: string;

  readonly replacedRoot: string;

  readonly readersRoot: string;

  readonly locksRoot: string;

  readonly maxItems: number;

  readonly maxBytes: number;

  readonly readerFloor: 'C1' | null;

  private readonly now: () => number;

  private readonly lifecycle: LifecycleGate | null;

  private readonly sleep: (ms: number) => Promise<void>;

  private readonly rotationFault?: (phase: OutboxRotationPhase) => void | Promise<void>;

  private readonly replacementFault?: (phase: OutboxReplacementPhase) => void | Promise<void>;

  private readonly replayLeaseFault?: (phase: 'after-lineage-lock') => void | Promise<void>;

  private readonly rotationLockFault?: (phase: 'stale-observed' | 'reclaim-guard-acquired') => void | Promise<void>;

  private readonly restoreFault?: (phase: 'link' | 'fallback-read' | 'fallback-write') => void | Promise<void>;

  private readonly replacementIoFault?: (
    phase:
      | 'child-write'
      | 'restore-parent'
      | 'clear-child'
      | 'clear-pending'
      | 'rename-parent'
      | 'enqueue-rename-dead'
      | 'enqueue-write-active'
      | 'enqueue-clear-aside'
  ) => void | Promise<void>;

  private readonly revivalFault?: (
    phase: 'after-intent' | 'after-rename' | 'after-active-write' | 'after-reconcile-removed' | 'before-rollback' | 'before-remove-active'
  ) => void | Promise<void>;

  private readonly normalizeFault?: (phase: 'before-write' | 'after-renamed' | 'replay-after-read', path: string) => void | Promise<void>;

  private readonly normalizeJournalFault?: (phase: 'partial-write' | 'before-fsync' | 'before-dir-fsync') => void;

  readonly revivalIntentRoot: string;

  private readonly hostLockPaths: string[];

  /** LCK-6b safe-lock handles keyed by reclaim owner。 */
  private readonly reclaimGuardHandles = new Map<string, SafeLockHandle>();

  private lineagesNormalized = false;

  private recoveryBlockedFlag = false;

  private tail: Promise<void> = Promise.resolve();

  constructor({
    root,
    deadRoot,
    maxItems = 1000,
    maxBytes = 16_777_216,
    now = Date.now,
    lifecycle = null,
    readerFloor = null,
    sleep = (ms) => new Promise((resolvePromise) => {
      const timer = setTimeout(resolvePromise, Math.max(0, ms));
      timer.unref?.();
    }),
    rotationFault,
    replacementFault,
    replayLeaseFault,
    rotationLockFault,
    restoreFault,
    replacementIoFault,
    revivalFault,
    normalizeFault,
    normalizeJournalFault,
    hostLockPaths = [],
  }: {
    root: string;
    deadRoot: string;
    maxItems?: number;
    maxBytes?: number;
    now?: () => number;
    lifecycle?: LifecycleGate | null;
    readerFloor?: 'C1' | null;
    sleep?: (ms: number) => Promise<void>;
    rotationFault?: (phase: OutboxRotationPhase) => void | Promise<void>;
    replacementFault?: (phase: OutboxReplacementPhase) => void | Promise<void>;
    replayLeaseFault?: (phase: 'after-lineage-lock') => void | Promise<void>;
    rotationLockFault?: (phase: 'stale-observed' | 'reclaim-guard-acquired') => void | Promise<void>;
    restoreFault?: (phase: 'link' | 'fallback-read' | 'fallback-write') => void | Promise<void>;
    replacementIoFault?: (
      phase:
        | 'child-write'
        | 'restore-parent'
        | 'clear-child'
        | 'clear-pending'
        | 'rename-parent'
        | 'enqueue-rename-dead'
        | 'enqueue-write-active'
        | 'enqueue-clear-aside'
    ) => void | Promise<void>;
    revivalFault?: (
      phase: 'after-intent' | 'after-rename' | 'after-active-write' | 'after-reconcile-removed' | 'before-rollback' | 'before-remove-active'
    ) => void | Promise<void>;
    normalizeFault?: (phase: 'before-write' | 'after-renamed' | 'replay-after-read', path: string) => void | Promise<void>;
    normalizeJournalFault?: (phase: 'partial-write' | 'before-fsync' | 'before-dir-fsync') => void;
    hostLockPaths?: string[];
  }) {
    this.root = root;
    this.deadRoot = deadRoot;
    this.reconcileRoot = join(root, 'reconcile');
    this.replacementPendingRoot = join(root, 'pending-replacements');
    this.revivalIntentRoot = join(root, 'revive-intents');
    this.replacedRoot = join(root, OUTBOX_REPLACED_DIR);
    this.readersRoot = join(root, OUTBOX_READERS_DIR);
    this.locksRoot = join(root, OUTBOX_LOCKS_DIR);
    this.maxItems = Math.max(1, Math.floor(maxItems));
    this.maxBytes = Math.max(1, Math.floor(maxBytes));
    this.now = now;
    this.lifecycle = lifecycle;
    this.readerFloor = readerFloor;
    this.sleep = sleep;
    this.rotationFault = rotationFault;
    this.replacementFault = replacementFault;
    this.replayLeaseFault = replayLeaseFault;
    this.rotationLockFault = rotationLockFault;
    this.restoreFault = restoreFault;
    this.replacementIoFault = replacementIoFault;
    this.revivalFault = revivalFault;
    this.normalizeFault = normalizeFault;
    this.normalizeJournalFault = normalizeJournalFault;
    this.hostLockPaths = hostLockPaths;
  }

  /** 启动/重启 recovery 因并发 rotation mutation lock 尚未完成：fail-closed 执行/写入 gate。 */
  get recoveryBlocked(): boolean {
    return this.recoveryBlockedFlag;
  }

  setRecoveryBlocked(blocked: boolean): void  { return setRecoveryBlocked(this as unknown as OutboxHost, blocked); }

  /** drain/dormant 期间任何会改写出站队列的动作都必须停止。 */
  private lifecycleWorkOpen(): boolean  { return lifecycleWorkOpen(this as unknown as OutboxHost); }

  /** 同一 lease generation 才能写 dead/删除/修改 attempts；跨 drain/resume 的旧 attempt 只能 skipped。 */
  private lifecycleAllows(item?: OutboxItem): boolean  { return lifecycleAllows(this as unknown as OutboxHost, item); }

  async init(): Promise<void>  { return init(this as unknown as OutboxHost); }

  private pathFor(id: string): string  { return pathFor(this as unknown as OutboxHost, id); }

  private deadPathFor(id: string): string  { return deadPathFor(this as unknown as OutboxHost, id); }

  private replacedPathFor(id: string): string  { return replacedPathFor(this as unknown as OutboxHost, id); }

  private replacementPendingPathFor(id: string): string  { return replacementPendingPathFor(this as unknown as OutboxHost, id); }

  private revivalIntentPathFor(id: string): string  { return revivalIntentPathFor(this as unknown as OutboxHost, id); }

  private reenqueueAsidePathFor(id: string): string  { return reenqueueAsidePathFor(this as unknown as OutboxHost, id); }

  private readerPathFor(instanceId: string): string  { return readerPathFor(this as unknown as OutboxHost, instanceId); }

  private rotationArmPath(): string  { return rotationArmPath(this as unknown as OutboxHost); }

  private rotationLockPath(): string  { return rotationLockPath(this as unknown as OutboxHost); }

  private lineageLockPath(lineageRootId: string): string  { return lineageLockPath(this as unknown as OutboxHost, lineageRootId); }

  private async readRawItems(root = this.root): Promise<OutboxItem[]>  { return readRawItems(this as unknown as OutboxHost, root); }

  private async readReplacedItems(): Promise<OutboxItem[]>  { return readReplacedItems(this as unknown as OutboxHost); }

  /**
   * C1.1 legacy 数据归一化：旧 replaceWithRetryChild 把 generation 当拆批计数，
   * 这里按 replacementOf/replacedBy 的真实 edge 重算 generation/splitDepth。
   * 幂等；active/dead/replaced 全部覆盖；无法判定的 lineage 写 fail-closed marker。
   * Report `normalized` counts items durably restored from replayed redo journal
   * plus items newly materialized by this call.
   */
  async normalizeLineages({ now = this.now() }: { now?: number } = {}): Promise<{
    normalized: number;
    blocked: number;
    errors: Array<{ lineageRootId: string; error: string }>;
  }>  { return normalizeLineages(this as unknown as OutboxHost, { now }); }

  private async normalizeLineagesUnlocked(now: number): Promise<{
    normalized: number;
    blocked: number;
    errors: Array<{ lineageRootId: string; error: string }>;
  }>  { return normalizeLineagesUnlocked(this as unknown as OutboxHost, now); }

  private assertNormalizationApplied(report: {
    errors: Array<{ lineageRootId: string; error: string }>;
  }): void  { return assertNormalizationApplied(this as unknown as OutboxHost, report); }

  private async readItemAnywhere(id: string): Promise<OutboxItem | null>  { return readItemAnywhere(this as unknown as OutboxHost, id); }

  private deadlineOf(item: OutboxItem): number  { return deadlineOf(this as unknown as OutboxHost, item); }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T>  { return exclusive<T>(this as unknown as OutboxHost, operation); }

  private hasExecutionFence(item: OutboxItem): boolean  { return hasExecutionFence(this as unknown as OutboxHost, item); }

  private isNonExecutableItem(item: OutboxItem): boolean  { return isNonExecutableItem(this as unknown as OutboxHost, item); }

  /**
   * 写 active outbox path 的统一临界区：先读 active 拿 lineageRootId，再取同一
   * 跨进程 lineage lock，锁内 re-read 校验仍为可执行 active 且未被 rotation moved。
   * rotation 持 lineage 时直接返回 fallback，绝不等待 mutation 或重建 replaced 父项。
   */
  private async withActiveLineageItem<T>(
    id: string,
    now: number,
    fallback: T,
    operation: (item: OutboxItem, path: string) => Promise<T>,
  ): Promise<T>  { return withActiveLineageItem<T>(this as unknown as OutboxHost, id, now, fallback, operation); }

  private async readItems(limit?: number): Promise<OutboxItem[]>  { return readItems(this as unknown as OutboxHost, limit); }

  private async statsUnlocked(): Promise<OutboxStats>  { return statsUnlocked(this as unknown as OutboxHost); }

  async enqueue(input: OutboxEnqueueInput): Promise<OutboxEnqueueResult>  { return enqueue(this as unknown as OutboxHost, input); }

  /**
   * permanent-mixed 的原子替换边界：在同一 outbox 锁内先持久化（或复用）retry child，
   * 再把原项移入 dead。容量计算排除将被替换的原项；中途崩溃只会留下可幂等恢复的 child。
   */
  async replaceWithRetryChild(
    id: string,
    input: OutboxEnqueueInput,
    options: {
      owner?: string;
      error: string;
      failure: OutboxFailureView;
      now?: number;
    },
  ): Promise<OutboxReplacementResult>  { return replaceWithRetryChild(this as unknown as OutboxHost, id, input, options); }

  private async replaceWithRetryChildLocked(
    id: string,
    input: OutboxEnqueueInput,
    {
      owner,
      error,
      failure,
      now = this.now(),
    }: {
      owner?: string;
      error: string;
      failure: OutboxFailureView;
      now?: number;
    },
  ): Promise<OutboxReplacementResult>  { return replaceWithRetryChildLocked(this as unknown as OutboxHost, id, input, { owner, error, failure, now }); }

  /** 原子移除可执行路径（rename 到非 .json aside 后再删），避免 rm 失败留下 active leaf。 */
  private async removeExecutablePath(path: string): Promise<void>  { return removeExecutablePath(path); }

  /**
   * replacement 回滚：先 restore parent 成功，再清 child，最后清 pending。
   * 任意步骤失败都保留 pending/child 组合，使 recovery 仍可收口为单一 executable leaf。
   */
  private async rollbackReplacementToParent({
    parentPath,
    parent,
    pendingPath,
    childPath,
    childWritten,
  }: {
    parentPath: string;
    parent: OutboxItem;
    pendingPath: string;
    childPath: string;
    childWritten: boolean;
  }): Promise<void>  { return rollbackReplacementToParent(this as unknown as OutboxHost, { parentPath, parent, pendingPath, childPath, childWritten }); }

  /**
   * 共享 dead -> active 原子迁移：durable intent + rename dead aside + write active。
   * 用于 enqueue simple-dead 重入队；崩溃/失败可由
   * recoverReenqueueIntent 幂等恢复 dead 或完成迁移，绝不留下 active+dead 重复。
   */
  private async activateFromDeadWithIntent({
    id,
    revived,
    originalDead,
    now,
  }: {
    id: string;
    revived: OutboxItem;
    originalDead: OutboxItem;
    now: number;
  }): Promise<void>  { return activateFromDeadWithIntent(this as unknown as OutboxHost, { id, revived, originalDead, now }); }

  async list(limit?: number): Promise<OutboxItem[]>  { return list(this as unknown as OutboxHost, limit); }

  async get(id: string): Promise<OutboxItem | null>  { return get(this as unknown as OutboxHost, id); }

  async getDead(id: string): Promise<OutboxItem | null>  { return getDead(this as unknown as OutboxHost, id); }

  /** 只读 dead 项，用于 extraction 依赖终态收口与诊断。 */
  async listDead(): Promise<OutboxItem[]>  { return listDead(this as unknown as OutboxHost); }

  private async readDeadItems(): Promise<OutboxItem[]>  { return readDeadItems(this as unknown as OutboxHost); }

  async remove(id: string): Promise<boolean>  { return remove(this as unknown as OutboxHost, id); }

  /**
   * 持久化已确认提交对象。若清理已把活动项移入 dead，则合并写入 dead，
   * 保证 partial/dead 仍能披露已提交 ID/对象；绝不复活活动项。
   */
  async markCommitted(
    id: string,
    committed: OutboxCommitted,
    {
      owner,
      detailFailures,
      detailUnknown,
    }: {
      owner?: string;
      detailFailures?: readonly OutboxDetailFailure[];
      detailUnknown?: boolean;
    } = {},
  ): Promise<boolean>  { return markCommitted(this as unknown as OutboxHost, id, committed, { owner, detailFailures, detailUnknown }); }

  /** 标记/清除该 outbox 的 extraction 收口待办；独立落盘，不随 active/dead 删除而丢失。 */
  async markNeedsFinalize(
    id: string,
    needs: boolean,
    {
      outcome = 'dead',
      owner,
      item: snapshot,
    }: { outcome?: OutboxReplayCompletion; owner?: string; item?: OutboxItem } = {},
  ): Promise<OutboxFinalizeMarker | null>  { return markNeedsFinalize(this as unknown as OutboxHost, id, needs, { outcome, owner, item: snapshot }); }

  private async markNeedsFinalizeLocked(
    id: string,
    {
      needs,
      outcome,
      owner,
    }: { needs: boolean; outcome: OutboxReplayCompletion; owner?: string },
    snapshot: OutboxItem | undefined,
    now: number,
    updateOutboxPaths: boolean,
  ): Promise<OutboxFinalizeMarker | null>  { return markNeedsFinalizeLocked(this as unknown as OutboxHost, id, { needs, outcome, owner }, snapshot, now, updateOutboxPaths); }

  /** 原子/可验证清除收口 marker；任一步失败返回 false，调用方必须保留失败状态。 */
  async clearFinalizeMarker(
    id: string,
    { owner }: { owner?: string } = {},
  ): Promise<boolean>  { return clearFinalizeMarker(this as unknown as OutboxHost, id, { owner }); }

  /** dead 转移前先落独立 marker；之后即使进程停止/退出也仍可被发现。 */
  private async ensureFinalizeMarkerUnlocked(item: OutboxItem, outcome: OutboxReplayCompletion): Promise<void>  { return ensureFinalizeMarkerUnlocked(this as unknown as OutboxHost, item, outcome); }

  /** 重启/后台重试读取所有待收口项；独立 marker 优先于 active/dead 上的旧标记。 */
  async listNeedsFinalize(): Promise<OutboxFinalizeMarker[]>  { return listNeedsFinalize(this as unknown as OutboxHost); }

  private finalizePathFor(id: string): string  { return finalizePathFor(this as unknown as OutboxHost, id); }

  /** 把活动 outbox 项关联到所属 extraction；重放清理时用其排除自身 pending 证据。 */
  async linkExtraction(id: string, extractionId: string): Promise<boolean>  { return linkExtraction(this as unknown as OutboxHost, id, extractionId); }

  /** 续租当前 replay；只延长租约，验证 owner 且租约未过期，绝不复用默认短租。 */
  async renewReplayLease(
    id: string,
    {
      owner,
      now = this.now(),
      leaseMs,
    }: { owner?: string; now?: number; leaseMs?: number } = {},
  ): Promise<boolean>  { return renewReplayLease(this as unknown as OutboxHost, id, { owner, now, leaseMs }); }

  /**
   * 在 outbox 锁内计算仍被 in-flight lease 持有的 staging，并执行调用方的
   * staging 物理清理。lease 获取与清理因此线性化：要么清理先看到 lease，
   * 要么清理完成后才允许新的 replay 取得 lease。
   */
  async withLeasedStagingProtected<T>(
    now: number,
    operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T,
  ): Promise<T>  { return withLeasedStagingProtected<T>(this as unknown as OutboxHost, now, operation); }

  /**
   * 在 outbox 锁内使过期/依赖已删除的证据对应活动项显式 dead（跳过 leased/in-flight），
   * 并返回受 lease 保护的 staging；调用方随后在同一锁内执行 staging 清理。
   */
  async cleanupDependencies<T>(
    now: number,
    expiredStagingIds: readonly string[],
    operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T,
    onDead?: (item: OutboxItem) => void | Promise<void>,
  ): Promise<{ expired: number; result: T }>  { return cleanupDependencies<T>(this as unknown as OutboxHost, now, expiredStagingIds, operation, onDead); }

  private async deadLetterUnlocked(
    item: OutboxItem,
    errorCode: string,
    failure?: OutboxFailureView,
  ): Promise<boolean>  { return deadLetterUnlocked(this as unknown as OutboxHost, item, errorCode, failure); }

  /** 永久失败（400/403/422）移入 dead/，保留审计但不无限重试。 */
  async deadLetter(
    id: string,
    errorCode: string,
    failure?: OutboxFailureView,
  ): Promise<boolean>  { return deadLetter(this as unknown as OutboxHost, id, errorCode, failure); }

  private async deadLetterUnderLineageLock(
    id: string,
    errorCode: string,
    failure: OutboxFailureView | undefined,
    now: number,
  ): Promise<boolean>  { return deadLetterUnderLineageLock(this as unknown as OutboxHost, id, errorCode, failure, now); }

  /** 记录一次失败尝试；retryDelayMs 为 0 时立即允许下一次重放。 */
  async recordAttempt(id: string, { error, retryDelayMs = 0 }: { error: string; retryDelayMs?: number }): Promise<OutboxItem | null>  { return recordAttempt(this as unknown as OutboxHost, id, { error, retryDelayMs }); }

  /**
   * 在发送前原子取得有界 replay lease。
   * 最终 read/验证/write 必须在同一 lineage 跨进程锁内，且不能持 lineage 等 mutation：
   * 若 rotation 已持 mutation/arm，立即 blocked 并释放 lineage，避免与 rotation 死锁。
   */
  async acquireReplayLease(
    id: string,
    { now = this.now(), leaseMs = OUTBOX_REPLAY_LEASE_MS }: { now?: number; leaseMs?: number } = {},
  ): Promise<OutboxReplayLeaseResult>  { return acquireReplayLease(this as unknown as OutboxHost, id, { now, leaseMs }); }

  /** 按同一 deadline 完成 replay；验证 owner，retry/dead 还要求租约未过期。 */
  async completeReplay(
    id: string,
    options: {
      outcome: OutboxReplayCompletion;
      owner?: string;
      now?: number;
      error?: string;
      retryDelayMs?: number;
      failure?: OutboxFailureView;
    },
  ): Promise<OutboxReplayCompletion>  { return completeReplay(this as unknown as OutboxHost, id, options); }

  private async completeReplayUnlocked(
    id: string,
    {
      outcome,
      owner,
      now = this.now(),
      error = 'partial_failure',
      retryDelayMs = 0,
      failure,
    }: {
      outcome: OutboxReplayCompletion;
      owner?: string;
      now?: number;
      error?: string;
      retryDelayMs?: number;
      failure?: OutboxFailureView;
    },
  ): Promise<OutboxReplayCompletion>  { return completeReplayUnlocked(this as unknown as OutboxHost, id, { outcome, owner, now, error, retryDelayMs, failure }); }

  // ---------------------------------------------------------------------------
  // C1 lineage / rotation / reader heartbeat
  // ---------------------------------------------------------------------------
  private lockIsAlive(
    record: Pick<OutboxRotationLockRecord, 'pid' | 'processStartTime'> | null,
    _now: number,
  ): boolean  { return lockIsAlive(this as unknown as OutboxHost, record, _now); }

  private async mutationLockActive(now = this.now()): Promise<boolean>  { return mutationLockActive(this as unknown as OutboxHost, now); }

  private reclaimGuardPath(): string  { return reclaimGuardPath(this as unknown as OutboxHost); }

  private async readReclaimGuard(): Promise<OutboxRotationReclaimGuard | null>  { return readReclaimGuard(this as unknown as OutboxHost); }

  /**
   * 无覆盖恢复：目标已存在（新 guard/lock）或 link 失败时保留 aside、绝不 clobber 新 owner。
   * 任何失败都绝不删除 aside：保留现场供重试/人工恢复，避免丢失 live guard/lock。
   */
  private async restoreFileNoClobber(aside: string, target: string): Promise<void>  { return restoreFileNoClobber(this as unknown as OutboxHost, aside, target); }

  private async restoreReclaimGuard(aside: string): Promise<void>  { return restoreReclaimGuard(this as unknown as OutboxHost, aside); }

  /** 原子独占创建 JSON 文件：temp + hard-link no-clobber，避免读者看到半写空文件。 */
  private async createExclusiveJsonFile(path: string, value: unknown): Promise<void>  { return createExclusiveJsonFile(this as unknown as OutboxHost, path, value); }

  /** 原子 reclaim guard（LCK-6b）：统一 safe-lock 完整 record + symlink/link 原子发布。 */
  private async acquireReclaimGuard(owner: string, now: number): Promise<OutboxRotationReclaimGuard>  { return acquireReclaimGuard(this as unknown as OutboxHost, owner, now); }

  private async releaseReclaimGuard(owner: string): Promise<void>  { return releaseReclaimGuard(this as unknown as OutboxHost, owner); }

  private async acquireRotationLock(path: string, kind: 'mutation' | 'lineage', owner: string, now: number, lineageRootId?: string, options?: Parameters<typeof acquireRotationLock>[6]): Promise<OutboxRotationLockRecord>  { return acquireRotationLock(this as unknown as OutboxHost, path, kind, owner, now, lineageRootId, options); }

  private async releaseRotationLock(path: string, owner: string, options?: Parameters<typeof releaseRotationLock>[3]): Promise<void>  { return releaseRotationLock(this as unknown as OutboxHost, path, owner, options); }

  private async refreshRotationLock(path: string, owner: string, now: number): Promise<boolean>  { return refreshRotationLock(this as unknown as OutboxHost, path, owner, now); }

  /** 收集 lineage 相关项：同 root + parentId/replacedBy/meta.replacementOf 链，覆盖 active/dead/replaced。 */
  private async readLineageMembers(item: OutboxItem): Promise<OutboxItem[]>  { return readLineageMembers(this as unknown as OutboxHost, item); }

  /** C1 粘滞闩按 lineage 生效：祖先/已退休项在 dead/replaced 里也不能被新 child 绕过。 */
  private async assertLineageUnambiguous(item: OutboxItem): Promise<void>  { return assertLineageUnambiguous(this as unknown as OutboxHost, item); }

  /** 与 item 同一 lineage 的其他 executable active leaf/descendant。 */
  private async otherExecutableLineageLeaves(item: OutboxItem): Promise<OutboxItem[]>  { return otherExecutableLineageLeaves(this as unknown as OutboxHost, item); }

  private async assertNoOtherExecutableLeaf(
    item: OutboxItem,
    code: 'outbox_conflict' | 'rotation_conflict' = 'outbox_conflict',
  ): Promise<void>  { return assertNoOtherExecutableLeaf(this as unknown as OutboxHost, item, code); }

  /** 找到 item 当前所在路径（active/dead/replaced）；不存在返回 null。 */
  private async findItemPath(id: string): Promise<string | null>  { return findItemPath(this as unknown as OutboxHost, id); }

  private async withLineageLock<T>(
    lineageRootId: string,
    owner: string,
    now: number,
    operation: () => Promise<T>,
    options?: { durableLock?: boolean },
  ): Promise<T>  { return withLineageLock<T>(this as unknown as OutboxHost, lineageRootId, owner, now, operation, options); }

  /**
   * 按字典序同时持有多个 lineage lock（去重），避免 old-root/canonical-root 两套 fencing
   * 域交叉与 ABBA 死锁；若锁被并发持有时有界等待，超时 fail closed rotation_lock_held。
   */
  private async withLineageLocks<T>(
    roots: readonly string[],
    owner: string,
    now: number,
    operation: () => Promise<T>,
    options?: Parameters<typeof withLineageLocks>[5],
  ): Promise<T>  { return withLineageLocks<T>(this as unknown as OutboxHost, roots, owner, now, operation, options); }

  private sameNormalizationMemberDefinition(
    current: OutboxItem,
    expected: OutboxItem,
  ): boolean  { return sameNormalizationMemberDefinition(current, expected); }

  private async readRotationArm(now = this.now()): Promise<OutboxRotationArm | null>  { return readRotationArm(this as unknown as OutboxHost, now); }

  async rotationArmActive(now = this.now()): Promise<boolean>  { return rotationArmActive(this as unknown as OutboxHost, now); }

  /** C1 reader 心跳；rotation arm 期间启动的 reader 只读，不执行 outbox。 */
  async registerReader(
    instanceId: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxReaderHeartbeat>  { return registerReader(this as unknown as OutboxHost, instanceId, { now }); }

  async heartbeatReader(
    instanceId: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxReaderHeartbeat>  { return heartbeatReader(this as unknown as OutboxHost, instanceId, { now }); }

  async unregisterReader(instanceId: string): Promise<void>  { return unregisterReader(this as unknown as OutboxHost, instanceId); }

  async listReaders(
    _now = this.now(),
    { cleanup = true }: { cleanup?: boolean } = {},
  ): Promise<OutboxReaderHeartbeat[]>  { return listReaders(this as unknown as OutboxHost, _now, { cleanup }); }

  /**
   * 操作员确认旧 reader 已停止后的 10 分钟 quiet window。
   * 没有 readersStopped 确认、仍有心跳、或 sidecar/daemon 锁存活时拒绝。
   */
  async armRotation({
    readersStopped,
    now = this.now(),
    ttlMs = OUTBOX_ROTATION_ARM_TTL_MS,
    hostLockPaths = this.hostLockPaths,
  }: {
    readersStopped: boolean;
    now?: number;
    ttlMs?: number;
    hostLockPaths?: string[];
  }): Promise<OutboxRotationArm>  { return armRotation(this as unknown as OutboxHost, { readersStopped, now, ttlMs, hostLockPaths }); }

  private async liveLockPid(path: string): Promise<number | null>  { return liveLockPid(this as unknown as OutboxHost, path); }

  /**
   * C1.1 自动 quiesce：EXTERNAL-CONTROLLER PRIMITIVE。
   * 不得在持有 reader heartbeat / start.lock / host lock 的 sidecar 进程内调用；
   * C2.1 必须在独立 maintenance 进程（或自排除后的外部控制器）调用并补端到端测试。
   * 检测到 self reader/live lock 时返回 external_controller_required / self_lock_active blocked。
   * - readOnly C1 (external) reader 及其 start/host lock 可安全放行；
   * - pre-C1 reader 心跳或无法归属到 C1 reader 的存活启动锁：绝不在存活时自动 arm；
   * - 非 readOnly C1 reader/相关 start.lock/rotation.lock：有界等待其消失；
   * - parentId 指定时存在 live replay lease 也 blocked 不 arm；
   * - lease 过期本身不算停止：PID+processStartTime 仍匹配时必须继续等待。
   */
  async quiesceReadersAndArmRotation({
    timeoutMs = OUTBOX_READER_LEASE_MS + 5_000,
    pollIntervalMs = 250,
    hostLockPaths = this.hostLockPaths,
    parentId,
  }: OutboxReaderQuiesceOptions = {}): Promise<OutboxReaderQuiesceResult>  { return quiesceReadersAndArmRotation(this as unknown as OutboxHost, { timeoutMs, pollIntervalMs, hostLockPaths, parentId }); }

  async rotationStatus(now = this.now()): Promise<OutboxRotationStatus>  { return rotationStatus(this as unknown as OutboxHost, now); }

  /**
   * rotation 的 reader barrier：arm 只是准入之一；真正 rotate 前必须再确认
   * start.lock/host lock 与可归属的非 readOnly C1 reader 没有在 arm 后新出现。
   * readOnly C1 reader 不执行 outbox，可安全放行。
   */
  private async checkRotationBarrier(_parent: OutboxItem, now: number): Promise<void>  { return checkRotationBarrier(this as unknown as OutboxHost, _parent, now); }

  private buildRotationChild(
    parent: OutboxItem,
    input: OutboxRotationInput,
    now: number,
  ): OutboxItem  { return buildRotationChild(this as unknown as OutboxHost, parent, input, now); }

  private async clearRotationIntent(path: string, _item?: OutboxItem): Promise<void>  { return clearRotationIntent(this as unknown as OutboxHost, path, _item); }

  private async finalizeRotationParent(parent: OutboxItem, childId: string): Promise<OutboxItem>  { return finalizeRotationParent(this as unknown as OutboxHost, parent, childId); }

  /**
   * 完成一个 accepted intent。调用方必须已持有 mutation lock（以及 lineage lock）。
   * 顺序：父项 rename -> 写 replaced 状态 -> child 原子写 active root -> 清 intent。
   * 任何阶段崩溃都可由 recoverRotations 幂等收口；replaced/ 永不重放。
   */
  private async completeRotation(
    parent: OutboxItem,
    intent: OutboxRotationIntent<OutboxItem>,
    {
      now,
      inRoot,
    }: { now: number; inRoot: boolean },
  ): Promise<OutboxRotationResult>  { return completeRotation(this as unknown as OutboxHost, parent, intent, { now, inRoot }); }

  /**
   * C1 rotation：body-change 时在同一 lineage 内退休父项并创建 child。
   * C1 只允许显式 arm（readersStopped 确认）；readerFloor 不再自动放行。
   */
  async rotateLineage(input: OutboxRotationInput): Promise<OutboxRotationResult>  { return rotateLineage(this as unknown as OutboxHost, input); }

  private async rotateLineageWithMutationLock(
    input: OutboxRotationInput,
    now: number,
    mutationOwner: string,
  ): Promise<OutboxRotationResult>  { return rotateLineageWithMutationLock(this as unknown as OutboxHost, input, now, mutationOwner); }

  private async rotateReplacedIdempotent(
    input: OutboxRotationInput,
    now: number,
  ): Promise<OutboxRotationResult>  { return rotateReplacedIdempotent(this as unknown as OutboxHost, input, now); }

  /** 调用方已持有 mutation + 当前 lineage lock。 */
  private async rotateActiveParentLocked(
    input: OutboxRotationInput,
    now: number,
    {
      mutationOwner,
      lineageOwner,
    }: { mutationOwner: string; lineageOwner: string },
  ): Promise<OutboxRotationResult>  { return rotateActiveParentLocked(this as unknown as OutboxHost, input, now, { mutationOwner, lineageOwner }); }

  /**
   * 启动 recovery：只执行 accepted intent；prepared intent 一律清除。
   * 先把所有 intent 收口，再强制每个 lineage 至多一个可执行 leaf。
   */
  /**
   * C1.1 replacement intent recovery：只处理 accepted replacementIntent。
   * parent 可能仍在 active（intent-prepared 崩溃）或已在 pending-replacements；
   * 统一在 lineage lock 内恢复为 child active + parent dead，绝不留双 active leaf。
   */
  private async recoverReplacementsUnlocked(now: number, blocked: ReadonlySet<string> = new Set()): Promise<void>  { return recoverReplacementsUnlocked(this as unknown as OutboxHost, now, blocked); }

  private async finishReplacementPending(id: string, now: number): Promise<void>  { return finishReplacementPending(this as unknown as OutboxHost, id, now); }

  async recoverRotations({ now = this.now() }: { now?: number } = {}): Promise<void>  { return recoverRotations(this as unknown as OutboxHost, { now }); }

  /** 调用方已持有 mutation lock。normalize 有 error 时 fail closed，绝不在 legacy generation 上继续。 */
  private async recoverRotationsUnderMutationLock(now: number): Promise<void>  { return recoverRotationsUnderMutationLock(this as unknown as OutboxHost, now); }

  private async blockedLineageKeys(): Promise<Set<string>>  { return blockedLineageKeys(this as unknown as OutboxHost); }

  private isBlockedLineageItem(item: OutboxItem, blocked: ReadonlySet<string>): boolean  { return isBlockedLineageItem(this as unknown as OutboxHost, item, blocked); }

  private sameRevivalDefinition(current: OutboxItem, expected: OutboxItem): boolean  { return sameRevivalDefinition(current, expected); }

  /** 终端 dead（如 generation-exhausted dead-letter）与 revived 项同一身份，仅终态字段不同。 */
  private sameRevivalTerminalIdentity(current: OutboxItem, expected: OutboxItem): boolean  { return sameRevivalTerminalIdentity(current, expected); }

  private async recoverRevivalIntentsUnlocked(
    now: number,
  ): Promise<void>  { return recoverRevivalIntentsUnlocked(this as unknown as OutboxHost, now); }

  /**
   * 幂等回滚 revival intent：先恢复原 dead，再移除 active；任一步失败保留 intent 供后续恢复。
   * 只回滚与 intent 定义（id+请求/正文/lineage/meta）完全匹配的项，绝不删除后来同 ID 的不同定义。
   */
  private async rollbackRevivalIntent(path: string, intent: StoredRevivalIntent): Promise<void>  { return rollbackRevivalIntent(this as unknown as OutboxHost, path, intent); }

  /** 幂等收口 simple-dead 原子 re-enqueue intent：active 成功则只清 aside/intent；否则恢复 dead。 */
  private async recoverReenqueueIntent(
    path: string,
    intent: StoredRevivalIntent,
  ): Promise<void>  { return recoverReenqueueIntent(this as unknown as OutboxHost, path, intent); }

  /**
   * 同一 lineage（含 parentId/replacementOf/replacedBy/lineageRootId 传递闭包）至多一个
   * executable active leaf。即使非 winner 仍有 live replay lease，也必须立即转为非可执行，
   * 绝不能等 lease 过期后出现双执行；in-flight replayer 的 renew 会因 active 消失返回 false。
   */
  private async enforceSingleExecutableLeaf(now: number, blocked: ReadonlySet<string> = new Set()): Promise<void>  { return enforceSingleExecutableLeaf(this as unknown as OutboxHost, now, blocked); }

  /** 内部/C2 清除整条 lineage 的 possibleCommit 粘滞闩（仅内部/测试调用，不出 CLI/HTTP/MCP）。 */
  async resolveAmbiguousNotCommitted(
    id: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxItem | null>  { return resolveAmbiguousNotCommitted(this as unknown as OutboxHost, id, { now }); }

  /** 清理超过保留期的 dead letter；返回删除数量。 */
  async cleanupDead(now = this.now(), retentionDays = OUTBOX_DEAD_RETENTION_DAYS): Promise<number>  { return cleanupDead(this as unknown as OutboxHost, now, retentionDays); }

  /** D2：活动项最长排队 30 天（或更早操作 deadline），dead 再保留 30 天。 */
  async cleanup(now = this.now(), retentionDays = OUTBOX_DEAD_RETENTION_DAYS): Promise<OutboxCleanupResult>  { return cleanup(this as unknown as OutboxHost, now, retentionDays); }

  private async cleanupDeadUnlocked(now: number, retentionDays: number): Promise<number>  { return cleanupDeadUnlocked(this as unknown as OutboxHost, now, retentionDays); }

  async stats(): Promise<OutboxStats>  { return stats(this as unknown as OutboxHost); }

  async deadStats(): Promise<OutboxStats>  { return deadStats(this as unknown as OutboxHost); }

  async deadCount(): Promise<number>  { return deadCount(this as unknown as OutboxHost); }
}

export class JsonCache {
  readonly root: string;
  readonly maxEntries: number;
  readonly maxBytes: number;

  private readonly now: () => number;
  private tail: Promise<void> = Promise.resolve();

  constructor({
    root,
    maxEntries = 5000,
    maxBytes = 67_108_864,
    now = Date.now,
  }: {
    root: string;
    maxEntries?: number;
    maxBytes?: number;
    now?: () => number;
  }) {
    this.root = root;
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.maxBytes = Math.max(1, Math.floor(maxBytes));
    this.now = now;
  }

  async init(): Promise<void> {
    await ensurePrivateDir(this.root);
  }

  private pathFor(key: string): string {
    if (typeof key !== 'string' || key.length === 0) {
      throw new LocalLayerError('invalid_cache_key', 'cache key 不能为空');
    }
    const hash = createHash('sha256').update(key, 'utf8').digest('hex');
    return join(this.root, `${hash}.json`);
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async readEntriesUnlocked(): Promise<Array<CacheEntry & { path: string; bytes: number }>> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const out: Array<CacheEntry & { path: string; bytes: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(this.root, entry.name);
      const record = await readJsonFile<CacheEntry>(path);
      if (!record || typeof record.key !== 'string' || typeof record.createdAt !== 'number') continue;
      out.push({ ...record, path, bytes: itemBytes(record) });
    }
    out.sort((a, b) => (a.lastAccessAt ?? a.createdAt) - (b.lastAccessAt ?? b.createdAt)
      || a.createdAt - b.createdAt || a.key.localeCompare(b.key));
    return out;
  }

  async getEntry<T>(key: string): Promise<CacheEntry<T> | null> {
    return this.exclusive(async () => {
      const path = this.pathFor(key);
      const record = await readJsonFile<CacheEntry<T>>(path);
      if (!record || record.key !== key) return null;
      const expiresAt = typeof record.expiresAt === 'number' ? record.expiresAt : 0;
      const now = this.now();
      if (expiresAt > 0 && expiresAt <= now) {
        await rm(path, { force: true });
        return null;
      }
      if (record.lastAccessAt !== now) {
        const touched = { ...record, lastAccessAt: now };
        await writeJsonAtomic(path, touched).catch(() => undefined);
        return touched;
      }
      return record;
    });
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = await this.getEntry<T>(key);
    return entry ? entry.value : null;
  }

  async set<T>(
    key: string,
    value: T,
    { ttlMs = 0 }: { ttlMs?: number } = {},
  ): Promise<CacheEntry<T>> {
    return this.exclusive(async () => {
      await this.init();
      const path = this.pathFor(key);
      const now = this.now();
      const entry: CacheEntry<T> = {
        key,
        value,
        createdAt: now,
        lastAccessAt: now,
        expiresAt: Number.isFinite(ttlMs) && ttlMs > 0 ? now + Math.floor(ttlMs) : 0,
      };
      let bytes: number;
      try {
        bytes = itemBytes(entry);
      } catch {
        throw new LocalLayerError('invalid_cache_key', 'cache 值不可序列化');
      }
      if (bytes > this.maxBytes) {
        throw new LocalLayerError('storage_full', 'cache 条目超过单条上限');
      }

      const existing = await this.readEntriesUnlocked();
      const existingBytes = existing
        .filter((record) => record.key === key)
        .reduce((sum, record) => sum + record.bytes, 0);
      const existingCount = existing.filter((record) => record.key === key).length;
      let count = existing.length - existingCount;
      let totalBytes = existing.reduce((sum, record) => sum + record.bytes, 0) - existingBytes;

      for (const record of existing) {
        if (record.key === key) continue;
        if (count + 1 <= this.maxEntries && totalBytes + bytes <= this.maxBytes) break;
        await rm(record.path, { force: true });
        count -= 1;
        totalBytes -= record.bytes;
      }

      await writeJsonAtomic(path, entry);
      return entry;
    });
  }

  async delete(key: string): Promise<boolean> {
    return this.exclusive(async () => {
      const path = this.pathFor(key);
      const record = await readJsonFile<CacheEntry>(path);
      if (!record || record.key !== key) return false;
      await rm(path, { force: true });
      return true;
    });
  }

  async clear(): Promise<number> {
    return this.exclusive(async () => {
      const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
      let removed = 0;
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        await rm(join(this.root, entry.name), { force: true });
        removed += 1;
      }
      return removed;
    });
  }

  /** 内部维护/恢复读取；不暴露文件路径。 */
  async list<T = unknown>(keyPrefix?: string): Promise<Array<CacheEntry<T>>> {
    return this.exclusive(async () => {
      const now = this.now();
      const entries = await this.readEntriesUnlocked();
      const out: Array<CacheEntry<T>> = [];
      for (const entry of entries) {
        if (keyPrefix && !entry.key.startsWith(keyPrefix)) continue;
        if (entry.expiresAt > 0 && entry.expiresAt <= now) {
          await rm(entry.path, { force: true });
          continue;
        }
        out.push({
          key: entry.key,
          value: entry.value as T,
          createdAt: entry.createdAt,
          ...(typeof entry.lastAccessAt === 'number' ? { lastAccessAt: entry.lastAccessAt } : {}),
          expiresAt: entry.expiresAt,
        });
      }
      return out;
    });
  }

  /** TTL + LRU 条数/字节容量清理；返回实际物理删除数。 */
  async cleanup(now = this.now()): Promise<number> {
    return this.exclusive(async () => {
      await this.init();
      const entries = await this.readEntriesUnlocked();
      let removed = 0;
      const live: typeof entries = [];
      for (const entry of entries) {
        if (entry.expiresAt > 0 && entry.expiresAt <= now) {
          await rm(entry.path, { force: true });
          removed += 1;
        } else {
          live.push(entry);
        }
      }
      let bytes = live.reduce((sum, entry) => sum + entry.bytes, 0);
      while (live.length > this.maxEntries || bytes > this.maxBytes) {
        const oldest = live.shift();
        if (!oldest) break;
        await rm(oldest.path, { force: true });
        bytes -= oldest.bytes;
        removed += 1;
      }
      return removed;
    });
  }

  async stats(): Promise<CacheStats> {
    return this.exclusive(async () => {
      const entries = await this.readEntriesUnlocked();
      const ages = entries.map((entry) => entry.createdAt);
      return {
        entries: entries.length,
        bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
        oldestAt: ages.length > 0 ? Math.min(...ages) : null,
      };
    });
  }
}

export class SidecarLocalLayer {
  readonly root: string;
  readonly store: RuntimeLocalStore;
  readonly outbox: BoundedOutbox;
  readonly cache: JsonCache;
  readonly detailCache: JsonCache;

  private readonly now: () => number;
  private readonly stagingHours: number;
  private readonly detailCacheTtlMs: number;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private maintenanceInFlight: Promise<LocalMaintenanceStatus['lastResult']> | null = null;
  private maintenanceIntervalMs = LOCAL_MAINTENANCE_INTERVAL_MS;
  private maintenanceLastAttemptAt: number | null = null;
  private maintenanceLastSuccessAt: number | null = null;
  private maintenanceLastError: LocalMaintenanceStatus['lastError'] = null;
  private maintenanceLastResult: LocalMaintenanceStatus['lastResult'] = null;
  private recoveryPending = false;
  private lastCleanupAt = 0;
  private stagingDependencyHandler?: (ids: readonly string[]) => void | Promise<void>;
  private maintenanceDependencyHandler?: (ids: readonly string[]) => void | Promise<void>;
  private deadLetterHandler?: (item: OutboxItem) => void | Promise<void>;
  private stagingDeadLetterHandler?: (item: OutboxItem) => void | Promise<void>;

  constructor(options: SidecarLocalLayerOptions) {
    this.root = options.root;
    this.now = options.now ?? Date.now;
    this.stagingHours = Math.max(0.001, options.stagingHours ?? 24);
    this.detailCacheTtlMs = Math.max(0, options.detailCacheDays ?? 30) * DAY_MS;
    this.store = new RuntimeLocalStore({
      root: options.root,
      stagingHours: options.stagingHours,
      stagingMaxBytes: options.stagingBytes,
      traceRetentionDays: options.traceRetentionDays,
      traceMaxEntries: options.traceMaxEntries,
      now: options.now,
    });
    this.outbox = new BoundedOutbox({
      root: join(options.root, 'outbox'),
      deadRoot: join(options.root, 'outbox', 'dead'),
      maxItems: options.maxOutboxItems,
      maxBytes: options.maxOutboxBytes,
      ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
      ...(options.outboxReaderFloor !== undefined ? { readerFloor: options.outboxReaderFloor } : {}),
      ...(options.outboxHostLockPaths ? { hostLockPaths: options.outboxHostLockPaths } : {}),
      ...(options.outboxSleep ? { sleep: options.outboxSleep } : {}),
      ...(options.outboxRotationFault ? { rotationFault: options.outboxRotationFault } : {}),
      now: options.now,
    });
    this.cache = new JsonCache({
      root: join(options.root, 'cache'),
      maxEntries: options.maxCacheEntries,
      maxBytes: options.maxCacheBytes,
      now: options.now,
    });
    this.detailCache = new JsonCache({
      root: join(options.root, 'cache', 'details'),
      maxEntries: options.detailCacheMaxEntries,
      maxBytes: options.detailCacheBytes,
      now: options.now,
    });
  }

  async init(): Promise<void> {
    await ensurePrivateDir(this.root);
    await Promise.all([
      ensurePrivateDir(join(this.root, 'staging')),
      ensurePrivateDir(join(this.root, 'cache')),
      ensurePrivateDir(join(this.root, 'cache', 'details')),
      ensurePrivateDir(join(this.root, 'outbox')),
      ensurePrivateDir(join(this.root, 'outbox', 'dead')),
      ensurePrivateDir(join(this.root, 'logs')),
      ensurePrivateDir(join(this.root, 'tmp')),
      ensurePrivateDir(join(this.root, 'models')),
    ]);
    await this.store.load();
    await this.outbox.init();
    // C1：先收口 rotation intent/lineage，再允许 replayer 启动或接收新写。
    // CLI rotation 持 mutation lock（arm/readOnly 窗口）时不把整个 sidecar 判为
    // storage_unavailable：显式 blocked/degraded 启动，由 heartbeat 重试 recovery。
    try {
      await this.outbox.recoverRotations({ now: this.now() });
      this.recoveryPending = false;
      this.outbox.setRecoveryBlocked(false);
    } catch (error) {
      if (error instanceof LocalLayerError && (error.code === 'rotation_lock_held' || error.code === 'recovery_blocked')) {
        this.recoveryPending = true;
        this.outbox.setRecoveryBlocked(true);
      } else {
        throw error;
      }
    }
    await this.cache.init();
    await this.detailCache.init();
    // Settlement 的启动维护统一先通知 ingest/outbox 依赖，再物理清理。
    // 这里不得提前 prune staging，否则 pending extraction 会失去失败通知。
  }

  /** 启动时 recovery 被并发 rotation mutation lock 阻塞，等待 heartbeat 重试或显式 retry。 */
  get recoveryBlocked(): boolean {
    return this.recoveryPending;
  }

  async retryBlockedRecovery(): Promise<boolean> {
    if (!this.recoveryPending) return true;
    try {
      await this.outbox.recoverRotations({ now: this.now() });
      this.recoveryPending = false;
      this.outbox.setRecoveryBlocked(false);
      return true;
    } catch (error) {
      if (error instanceof LocalLayerError && (error.code === 'rotation_lock_held' || error.code === 'recovery_blocked')) {
        this.outbox.setRecoveryBlocked(true);
        return false;
      }
      throw error;
    }
  }

  async stats(): Promise<SidecarLocalLayerStats> {
    const [stagingStats, cacheStats, detailCacheStats, outboxStats, deadStats] = await Promise.all([
      this.store.stats(),
      this.cache.stats(),
      this.detailCache.stats(),
      this.outbox.stats(),
      this.outbox.deadStats(),
    ]);
    return {
      stagingChunks: stagingStats.stagingChunks,
      stagingBytes: stagingStats.stagingBytes,
      stagingOldestAt: stagingStats.stagingOldestAt,
      traces: stagingStats.traces,
      traceBytes: stagingStats.traceBytes,
      traceOldestAt: stagingStats.traceOldestAt,
      cacheEntries: cacheStats.entries,
      cacheBytes: cacheStats.bytes,
      cacheOldestAt: cacheStats.oldestAt ?? null,
      detailCacheEntries: detailCacheStats.entries,
      detailCacheBytes: detailCacheStats.bytes,
      detailCacheOldestAt: detailCacheStats.oldestAt ?? null,
      outboxItems: outboxStats.items,
      outboxBytes: outboxStats.bytes,
      outboxOldestAt: outboxStats.oldestAt,
      deadLetter: deadStats.items,
      deadLetterBytes: deadStats.bytes,
      deadLetterOldestAt: deadStats.oldestAt,
    };
  }

  setStagingDependencyHandler(handler: (ids: readonly string[]) => void | Promise<void>): void {
    this.stagingDependencyHandler = handler;
  }

  setMaintenanceDependencyHandler(handler: (ids: readonly string[]) => void | Promise<void>): void {
    this.maintenanceDependencyHandler = handler;
  }

  setDeadLetterHandler(handler: (item: OutboxItem) => void | Promise<void>): void {
    this.deadLetterHandler = handler;
  }

  setStagingDeadLetterHandler(handler: (item: OutboxItem) => void | Promise<void>): void {
    this.stagingDeadLetterHandler = handler;
  }

  private async notifyStagingDeadLetters(items: readonly OutboxItem[]): Promise<void> {
    const handler = this.stagingDeadLetterHandler;
    if (!handler || items.length === 0) return;
    for (const item of items) await handler(item);
  }

  private async notifyDeadLetters(
    items: readonly OutboxItem[],
    { wait = true }: { wait?: boolean } = {},
  ): Promise<void> {
    const handler = this.deadLetterHandler;
    if (!handler || items.length === 0) return;
    const run = Promise.all(items.map((item) =>
      Promise.resolve(handler(item)))).then(() => undefined);
    if (wait) {
      await run;
    } else {
      void run;
    }
  }

  /** staging 写入后核对容量/TTL 淘汰，依赖已消失证据的重放必须显式 dead。 */
  async putStagingChunk(cloudId: string, chunk: RawChunk) {
    const before = await this.store.listStagingChunks({ includeExpired: true });
    // 配额淘汰同样不得删除 in-flight replay 依赖；与 lease 获取共用 outbox 锁。
    const result = await this.outbox.withLeasedStagingProtected(
      this.now(),
      (protectedStagingIds) => this.store.putStagingChunk(cloudId, chunk, {
        keepIds: protectedStagingIds,
      }),
    );
    const after = new Set((await this.store.listStagingChunks({ includeExpired: true }))
      .map((entry) => entry.id));
    const removed = before.map((entry) => entry.id).filter((id) => !after.has(id));
    await this.failStagingDependents(removed);
    await this.stagingDependencyHandler?.(removed);
    return result;
  }

  private async failStagingDependents(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const expired = new Set(ids);
    let failed = 0;
    const deadItems: OutboxItem[] = [];
    for (const item of await this.outbox.list()) {
      const needed = item.meta?.stagingChunkIds ?? [];
      if (!needed.some((id) => expired.has(id))) continue;
      if (await this.outbox.deadLetter(item.id, 'retention_expired')) {
        failed += 1;
        deadItems.push(item);
      }
    }
    // putStagingChunk 在 ingest chain 内，使用不重新进入 chain 的直接收口并等待落盘。
    await this.notifyStagingDeadLetters(deadItems);
    return failed;
  }

  private expiredStagingIds(chunks: RawChunk[], now: number): string[] {
    const ageCutoff = now - this.stagingHours * 60 * 60 * 1000;
    return chunks.filter((chunk) => chunk.expiresAt <= now || chunk.at < ageCutoff)
      .map((chunk) => chunk.id);
  }

  async cleanup(now = this.now()): Promise<RuntimeLocalCleanupResult> {
    const staged = await this.store.listStagingChunks({ includeExpired: true });
    const expiredIds = this.expiredStagingIds(staged, now);
    await this.stagingDependencyHandler?.(expiredIds);
    const { result } = await this.outbox.cleanupDependencies(
      now,
      expiredIds,
      (protectedStagingIds) => this.store.cleanup(now, protectedStagingIds),
      (item) => this.notifyDeadLetters([item]),
    );
    this.lastCleanupAt = now;
    return result;
  }

  async cleanupIfDue(now = this.now()): Promise<RuntimeLocalCleanupResult | null> {
    if (now - this.lastCleanupAt < DAY_MS) return null;
    return this.cleanup(now);
  }

  /** 全量本地维护：staging/trace/cache/outbox/dead；每趟有界且幂等。 */
  runMaintenance(options: {
    now?: number;
    beforeStagingCleanup?: (ids: readonly string[]) => void | Promise<void>;
  } = {}): Promise<LocalMaintenanceStatus['lastResult']> {
    if (this.maintenanceInFlight) return this.maintenanceInFlight;
    const at = options.now ?? this.now();
    this.maintenanceLastAttemptAt = at;
    const run = (async () => {
      try {
        const staged = await this.store.listStagingChunks({ includeExpired: true });
        const expiredIds = this.expiredStagingIds(staged, at);
        const notify = options.beforeStagingCleanup ?? this.maintenanceDependencyHandler;
        await notify?.(expiredIds);
        const dependencyResult = await this.outbox.cleanupDependencies(
          at,
          expiredIds,
          (protectedStagingIds) => this.store.cleanup(at, protectedStagingIds),
          (item) => this.notifyDeadLetters([item]),
        );
        const storeResult = dependencyResult.result;
        this.lastCleanupAt = at;
        const [cacheRemoved, detailCacheRemoved, outboxResult] = await Promise.all([
          this.cache.cleanup(at),
          this.detailCache.cleanup(at),
          this.outbox.cleanup(at),
        ]);
        const stats = await this.stats();
        const oldestValues = [
          stats.stagingOldestAt,
          stats.traceOldestAt,
          stats.cacheOldestAt,
          stats.detailCacheOldestAt,
          stats.outboxOldestAt,
          stats.deadLetterOldestAt,
        ].filter((value): value is number => typeof value === 'number');
        const oldestAt = oldestValues.length > 0 ? Math.min(...oldestValues) : null;
        const bytes = stats.stagingBytes + stats.traceBytes + stats.cacheBytes
          + stats.detailCacheBytes + stats.outboxBytes + stats.deadLetterBytes;
        this.maintenanceLastResult = {
          stagingChunks: storeResult.stagingChunks,
          traces: storeResult.traces,
          cacheRemoved,
          detailCacheRemoved,
          outboxExpired: dependencyResult.expired + outboxResult.expired,
          deadRemoved: outboxResult.deadRemoved,
          bytes,
          oldestAgeMs: oldestAt === null ? null : Math.max(0, at - oldestAt),
        };
        this.maintenanceLastSuccessAt = at;
        this.maintenanceLastError = null;
        return this.maintenanceLastResult;
      } catch (error) {
        const rawCode = (error as { code?: unknown })?.code;
        const code = typeof rawCode === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rawCode)
          ? rawCode
          : 'maintenance_failed';
        this.maintenanceLastError = { code, at };
        throw error;
      }
    })().finally(() => {
      this.maintenanceInFlight = null;
    });
    this.maintenanceInFlight = run;
    return run;
  }

  startMaintenance(options: {
    intervalMs?: number;
    setIntervalFn?: typeof setInterval;
    clearIntervalFn?: typeof clearInterval;
    beforeStagingCleanup?: (ids: readonly string[]) => void | Promise<void>;
  } = {}): LocalMaintenanceStatus {
    if (this.maintenanceTimer) return this.maintenanceStatus();
    this.maintenanceIntervalMs = Math.max(10, Math.floor(options.intervalMs ?? LOCAL_MAINTENANCE_INTERVAL_MS));
    const setIntervalFn = options.setIntervalFn ?? setInterval;
    this.maintenanceClearIntervalFn = options.clearIntervalFn ?? clearInterval;
    this.maintenanceTimer = setIntervalFn(() => {
      void this.runMaintenance({ beforeStagingCleanup: options.beforeStagingCleanup }).catch(() => undefined);
    }, this.maintenanceIntervalMs);
    this.maintenanceTimer.unref?.();
    return this.maintenanceStatus();
  }

  private maintenanceClearIntervalFn: typeof clearInterval = clearInterval;

  stopMaintenance(): LocalMaintenanceStatus {
    if (this.maintenanceTimer) {
      this.maintenanceClearIntervalFn(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    return this.maintenanceStatus();
  }

  idleMaintenance(): Promise<LocalMaintenanceStatus['lastResult']> {
    return this.maintenanceInFlight ?? Promise.resolve(this.maintenanceLastResult);
  }

  maintenanceStatus(): LocalMaintenanceStatus {
    return {
      running: this.maintenanceTimer !== null,
      intervalMs: this.maintenanceIntervalMs,
      lastAttemptAt: this.maintenanceLastAttemptAt,
      lastSuccessAt: this.maintenanceLastSuccessAt,
      lastError: this.maintenanceLastError ? { ...this.maintenanceLastError } : null,
      lastResult: this.maintenanceLastResult ? { ...this.maintenanceLastResult } : null,
    };
  }

  /** 成功沉降后清理 staging；失败只保留到 TTL，不影响已写入记录。 */
  async clearStaging(ids: readonly string[]): Promise<number> {
    return this.store.deleteStagingChunks(ids);
  }

  // ---------- 详情只读缓存 ----------

  detailCacheKey(id: string): string {
    return `detail:v1:${id}`;
  }

  async getCachedDetail<T = unknown>(id: string): Promise<T | null> {
    const key = this.detailCacheKey(id);
    const cached = await this.detailCache.get<T>(key);
    const detail = (cached as { detail?: {
      expiresAt?: unknown;
      deletedAt?: unknown;
      availability?: unknown;
    } } | null)?.detail;
    const expiresAt = typeof detail?.expiresAt === 'number' ? detail.expiresAt : 0;
    const availability = Array.isArray(detail?.availability) ? detail.availability : [];
    const unavailable = (detail?.deletedAt !== undefined && detail?.deletedAt !== null)
      || (expiresAt > 0 && expiresAt <= this.now())
      || availability.some((value) => value === 'expired' || value === 'deleted' || value === 'quota_evicted');
    if (unavailable) {
      await this.detailCache.delete(key);
      return null;
    }
    return cached;
  }

  async putCachedDetail<T>(id: string, value: T, ttlMs?: number): Promise<void> {
    const detail = (value as { detail?: {
      expiresAt?: unknown;
      deletedAt?: unknown;
      availability?: unknown;
    } })?.detail;
    const expiresAt = typeof detail?.expiresAt === 'number' ? detail.expiresAt : 0;
    const availability = Array.isArray(detail?.availability) ? detail.availability : [];
    if ((detail?.deletedAt !== undefined && detail?.deletedAt !== null)
      || (expiresAt > 0 && expiresAt <= this.now())
      || availability.some((entry) => entry === 'expired' || entry === 'deleted' || entry === 'quota_evicted')) {
      await this.invalidateCachedDetail(id);
      return;
    }
    const retentionTtl = expiresAt > 0 ? Math.max(1, expiresAt - this.now()) : this.detailCacheTtlMs;
    const effectiveTtl = Math.max(1, Math.min(ttlMs ?? this.detailCacheTtlMs, retentionTtl));
    try {
      await this.detailCache.set(this.detailCacheKey(id), value, { ttlMs: effectiveTtl });
    } catch {
      // 缓存失败不影响读取能力；下一次重新向 capability 取。
    }
  }

  async invalidateCachedDetail(id: string): Promise<boolean> {
    return this.detailCache.delete(this.detailCacheKey(id));
  }
}
