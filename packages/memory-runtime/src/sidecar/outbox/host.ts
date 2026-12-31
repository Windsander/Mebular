// Outbox 模块内部 host 契约（仅 type-only；不进入 local-layer 公共导出面）。
import { type LifecycleGate } from '../lifecycle-gate.js';
import { type OutboxReaderHeartbeat, type OutboxRotationArm, type OutboxRotationIntent, type OutboxRotationLockRecord, type OutboxRotationReclaimGuard } from '../outbox-rotation.js';
import { type SafeLockHandle } from '../safe-lock.js';
import { type OutboxCleanupResult, type OutboxCommitted, type OutboxDetailFailure, type OutboxEnqueueInput, type OutboxEnqueueResult, type OutboxFailureView, type OutboxFinalizeMarker, type OutboxItem, type OutboxReaderQuiesceOptions, type OutboxReaderQuiesceResult, type OutboxReplacementPhase, type OutboxReplacementResult, type OutboxReplayCompletion, type OutboxReplayLeaseResult, type OutboxRotationInput, type OutboxRotationPhase, type OutboxRotationResult, type OutboxRotationStatus, type OutboxStats, type StoredRevivalIntent } from './types.js';

export interface OutboxTransientLockRecord {
  readonly kind: 'lineage';
  readonly owner: string;
  readonly acquiredAt: number;
  readonly recordPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface OutboxHost {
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
  readonly now: () => number;
  readonly lifecycle: LifecycleGate | null;
  readonly sleep: (ms: number) => Promise<void>;
  readonly rotationFault?: (phase: OutboxRotationPhase) => void | Promise<void>;
  readonly replacementFault?: (phase: OutboxReplacementPhase) => void | Promise<void>;
  /** S2 deletion rebatch 原子替换故障注入点（可选；用于崩溃/恢复测试）。 */
  readonly deletionReplacementFault?: (
    phase: 'journal-prepared' | 'children-written' | 'parent-moved' | 'parent-replaced' | 'children-unblocking' | 'children-unblocked',
  ) => void | Promise<void>;
  readonly replayLeaseFault?: (phase: 'after-lineage-lock') => void | Promise<void>;
  readonly rotationLockFault?: (phase: 'stale-observed' | 'reclaim-guard-acquired') => void | Promise<void>;
  readonly restoreFault?: (phase: 'link' | 'fallback-read' | 'fallback-write') => void | Promise<void>;
  readonly replacementIoFault?: (phase: 'child-write' | 'restore-parent' | 'clear-child' | 'clear-pending' | 'rename-parent' | 'enqueue-rename-dead' | 'enqueue-write-active' | 'enqueue-clear-aside') => void | Promise<void>;
  readonly revivalFault?: (phase: 'after-intent' | 'after-rename' | 'after-active-write' | 'after-reconcile-removed' | 'before-rollback' | 'before-remove-active') => void | Promise<void>;
  readonly revivalIntentRoot: string;
  readonly hostLockPaths: string[];
  /** LCK-6b safe-lock handles keyed by reclaim owner。 */
  readonly reclaimGuardHandles: Map<string, SafeLockHandle>;
  lineagesNormalized: boolean;
  recoveryBlockedFlag: boolean;
  tail: Promise<void>;
  /** 启动/重启 recovery 因并发 rotation mutation lock 尚未完成：fail-closed 执行/写入 gate。 */
  readonly recoveryBlocked: boolean;
  setRecoveryBlocked(blocked: boolean): void;
  /** drain/dormant 期间任何会改写出站队列的动作都必须停止。 */
  lifecycleWorkOpen(): boolean;
  /** 同一 lease generation 才能写 dead/删除/修改 attempts；跨 drain/resume 的旧 attempt 只能 skipped。 */
  lifecycleAllows(item?: OutboxItem): boolean;
  init(): Promise<void>;
  pathFor(id: string): string;
  deadPathFor(id: string): string;
  replacedPathFor(id: string): string;
  replacementPendingPathFor(id: string): string;
  revivalIntentPathFor(id: string): string;
  reenqueueAsidePathFor(id: string): string;
  readerPathFor(instanceId: string): string;
  rotationArmPath(): string;
  rotationLockPath(): string;
  lineageLockPath(lineageRootId: string): string;
  readRawItems(root?: string): Promise<OutboxItem[]>;
  readReplacedItems(): Promise<OutboxItem[]>;
  readonly normalizeFault?: (phase: 'before-write' | 'after-renamed' | 'replay-after-read', path: string) => void | Promise<void>;
  readonly normalizeJournalFault?: (phase: 'partial-write' | 'before-fsync' | 'before-dir-fsync') => void;
  /**
   * C1.1 legacy 数据归一化：旧 replaceWithRetryChild 把 generation 当拆批计数，
   * 这里按 replacementOf/replacedBy 的真实 edge 重算 generation/splitDepth。
   * 幂等；active/dead/replaced 全部覆盖；无法判定的 lineage 写 fail-closed marker。
   * Report `normalized` counts items durably restored from replayed redo journal
   * plus items newly materialized by this call.
   */
  normalizeLineages({ now }?: {
      now?: number;
  }): Promise<{
      normalized: number;
      blocked: number;
      errors: Array<{
          lineageRootId: string;
          error: string;
      }>;
  }>;
  normalizeLineagesUnlocked(now: number): Promise<{
      normalized: number;
      blocked: number;
      errors: Array<{
          lineageRootId: string;
          error: string;
      }>;
  }>;
  assertNormalizationApplied(report: {
      errors: Array<{
          lineageRootId: string;
          error: string;
      }>;
  }): void;
  readItemAnywhere(id: string): Promise<OutboxItem | null>;
  deadlineOf(item: OutboxItem): number;
  exclusive<T>(operation: () => Promise<T>): Promise<T>;
  hasExecutionFence(item: OutboxItem): boolean;
  isNonExecutableItem(item: OutboxItem): boolean;
  /**
   * 写 active outbox path 的统一临界区：先读 active 拿 lineageRootId，再取同一
   * 跨进程 lineage lock，锁内 re-read 校验仍为可执行 active 且未被 rotation moved。
   * rotation 持 lineage 时直接返回 fallback，绝不等待 mutation 或重建 replaced 父项。
   */
  withActiveLineageItem<T>(id: string, now: number, fallback: T, operation: (item: OutboxItem, path: string) => Promise<T>): Promise<T>;
  readItems(limit?: number): Promise<OutboxItem[]>;
  statsUnlocked(): Promise<OutboxStats>;
  enqueue(input: OutboxEnqueueInput): Promise<OutboxEnqueueResult>;
  /**
   * permanent-mixed 的原子替换边界：在同一 outbox 锁内先持久化（或复用）retry child，
   * 再把原项移入 dead。容量计算排除将被替换的原项；中途崩溃只会留下可幂等恢复的 child。
   */
  replaceWithRetryChild(id: string, input: OutboxEnqueueInput, options: {
      owner?: string;
      error: string;
      failure: OutboxFailureView;
      now?: number;
  }): Promise<OutboxReplacementResult>;
  replaceWithRetryChildLocked(id: string, input: OutboxEnqueueInput, { owner, error, failure, now, }: {
      owner?: string;
      error: string;
      failure: OutboxFailureView;
      now?: number;
  }): Promise<OutboxReplacementResult>;
  /** 原子移除可执行路径（rename 到非 .json aside 后再删），避免 rm 失败留下 active leaf。 */
  removeExecutablePath(path: string): Promise<void>;
  /**
   * replacement 回滚：先 restore parent 成功，再清 child，最后清 pending。
   * 任意步骤失败都保留 pending/child 组合，使 recovery 仍可收口为单一 executable leaf。
   */
  rollbackReplacementToParent({ parentPath, parent, pendingPath, childPath, childWritten, }: {
      parentPath: string;
      parent: OutboxItem;
      pendingPath: string;
      childPath: string;
      childWritten: boolean;
  }): Promise<void>;
  /**
   * 共享 dead -> active 原子迁移：durable intent + rename dead aside + write active。
   * 用于 enqueue simple-dead 重入队；崩溃/失败可由
   * recoverReenqueueIntent 幂等恢复 dead 或完成迁移，绝不留下 active+dead 重复。
   */
  activateFromDeadWithIntent({ id, revived, originalDead, now, }: {
      id: string;
      revived: OutboxItem;
      originalDead: OutboxItem;
      now: number;
  }): Promise<void>;
  list(limit?: number): Promise<OutboxItem[]>;
  get(id: string): Promise<OutboxItem | null>;
  getDead(id: string): Promise<OutboxItem | null>;
  /** 只读 dead 项，用于 extraction 依赖终态收口与诊断。 */
  listDead(): Promise<OutboxItem[]>;
  readDeadItems(): Promise<OutboxItem[]>;
  remove(id: string): Promise<boolean>;
  /**
   * 持久化已确认提交对象。若清理已把活动项移入 dead，则合并写入 dead，
   * 保证 partial/dead 仍能披露已提交 ID/对象；绝不复活活动项。
   */
  markCommitted(id: string, committed: OutboxCommitted, { owner, detailFailures, detailUnknown, }?: {
      owner?: string;
      detailFailures?: readonly OutboxDetailFailure[];
      detailUnknown?: boolean;
  }): Promise<boolean>;
  /** 标记/清除该 outbox 的 extraction 收口待办；独立落盘，不随 active/dead 删除而丢失。 */
  markNeedsFinalize(id: string, needs: boolean, { outcome, owner, item }?: {
      outcome?: OutboxReplayCompletion;
      owner?: string;
      item?: OutboxItem;
  }): Promise<OutboxFinalizeMarker | null>;
  markNeedsFinalizeLocked(id: string, { needs, outcome, owner, }: {
      needs: boolean;
      outcome: OutboxReplayCompletion;
      owner?: string;
  }, snapshot: OutboxItem | undefined, now: number, updateOutboxPaths: boolean): Promise<OutboxFinalizeMarker | null>;
  /** 原子/可验证清除收口 marker；任一步失败返回 false，调用方必须保留失败状态。 */
  clearFinalizeMarker(id: string, { owner }?: {
      owner?: string;
  }): Promise<boolean>;
  /** dead 转移前先落独立 marker；之后即使进程停止/退出也仍可被发现。 */
  ensureFinalizeMarkerUnlocked(item: OutboxItem, outcome: OutboxReplayCompletion): Promise<void>;
  /** 重启/后台重试读取所有待收口项；独立 marker 优先于 active/dead 上的旧标记。 */
  listNeedsFinalize(): Promise<OutboxFinalizeMarker[]>;
  finalizePathFor(id: string): string;
  /** 把活动 outbox 项关联到所属 extraction；重放清理时用其排除自身 pending 证据。 */
  linkExtraction(id: string, extractionId: string): Promise<boolean>;
  /** 续租当前 replay；只延长租约，验证 owner 且租约未过期，绝不复用默认短租。 */
  renewReplayLease(id: string, { owner, now, leaseMs, }?: {
      owner?: string;
      now?: number;
      leaseMs?: number;
  }): Promise<boolean>;
  /**
   * 在 outbox 锁内计算仍被 in-flight lease 持有的 staging，并执行调用方的
   * staging 物理清理。lease 获取与清理因此线性化：要么清理先看到 lease，
   * 要么清理完成后才允许新的 replay 取得 lease。
   */
  withLeasedStagingProtected<T>(now: number, operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T): Promise<T>;
  /**
   * 在 outbox 锁内使过期/依赖已删除的证据对应活动项显式 dead（跳过 leased/in-flight），
   * 并返回受 lease 保护的 staging；调用方随后在同一锁内执行 staging 清理。
   */
  cleanupDependencies<T>(now: number, expiredStagingIds: readonly string[], operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T, onDead?: (item: OutboxItem) => void | Promise<void>): Promise<{
      expired: number;
      result: T;
  }>;
  deadLetterUnlocked(item: OutboxItem, errorCode: string, failure?: OutboxFailureView): Promise<boolean>;
  /** 永久失败（400/403/422）移入 dead/，保留审计但不无限重试。 */
  deadLetter(id: string, errorCode: string, failure?: OutboxFailureView): Promise<boolean>;
  deadLetterUnderLineageLock(id: string, errorCode: string, failure: OutboxFailureView | undefined, now: number): Promise<boolean>;
  /** 记录一次失败尝试；retryDelayMs 为 0 时立即允许下一次重放。 */
  recordAttempt(id: string, { error, retryDelayMs }: {
      error: string;
      retryDelayMs?: number;
  }): Promise<OutboxItem | null>;
  /**
   * 在发送前原子取得有界 replay lease。
   * 最终 read/验证/write 必须在同一 lineage 跨进程锁内，且不能持 lineage 等 mutation：
   * 若 rotation 已持 mutation/arm，立即 blocked 并释放 lineage，避免与 rotation 死锁。
   */
  acquireReplayLease(id: string, { now, leaseMs }?: {
      now?: number;
      leaseMs?: number;
  }): Promise<OutboxReplayLeaseResult>;
  /** 按同一 deadline 完成 replay；验证 owner，retry/dead 还要求租约未过期。 */
  completeReplay(id: string, options: {
      outcome: OutboxReplayCompletion;
      owner?: string;
      now?: number;
      error?: string;
      retryDelayMs?: number;
      failure?: OutboxFailureView;
  }): Promise<OutboxReplayCompletion>;
  completeReplayUnlocked(id: string, { outcome, owner, now, error, retryDelayMs, failure, }: {
      outcome: OutboxReplayCompletion;
      owner?: string;
      now?: number;
      error?: string;
      retryDelayMs?: number;
      failure?: OutboxFailureView;
  }): Promise<OutboxReplayCompletion>;
  lockIsAlive(record: Pick<OutboxRotationLockRecord, 'pid' | 'processStartTime'> | null, _now: number): boolean;
  mutationLockActive(now?: number): Promise<boolean>;
  reclaimGuardPath(): string;
  readReclaimGuard(): Promise<OutboxRotationReclaimGuard | null>;
  /**
   * 无覆盖恢复：目标已存在（新 guard/lock）或 link 失败时保留 aside、绝不 clobber 新 owner。
   * 任何失败都绝不删除 aside：保留现场供重试/人工恢复，避免丢失 live guard/lock。
   */
  restoreFileNoClobber(aside: string, target: string): Promise<void>;
  restoreReclaimGuard(aside: string): Promise<void>;
  /** 原子独占创建 JSON 文件：temp + hard-link no-clobber，避免读者看到半写空文件。 */
  createExclusiveJsonFile(path: string, value: unknown): Promise<void>;
  /** 原子 reclaim guard（LCK-6b）：统一 safe-lock 完整 record + symlink/link 原子发布。 */
  acquireReclaimGuard(owner: string, now: number): Promise<OutboxRotationReclaimGuard>;
  releaseReclaimGuard(owner: string): Promise<void>;
  acquireRotationLock(path: string, kind: 'mutation' | 'lineage', owner: string, now: number, lineageRootId?: string, options?: {
    durable?: boolean;
    sharedRecord?: OutboxTransientLockRecord;
    beforePublish?: () => void | Promise<void>;
    afterPublish?: () => void | Promise<void>;
  }): Promise<OutboxRotationLockRecord>;
  releaseRotationLock(path: string, owner: string, options?: { afterUnlink?: () => void | Promise<void> }): Promise<void>;
  refreshRotationLock(path: string, owner: string, now: number): Promise<boolean>;
  /** 收集 lineage 相关项：同 root + parentId/replacedBy/meta.replacementOf 链，覆盖 active/dead/replaced。 */
  readLineageMembers(item: OutboxItem): Promise<OutboxItem[]>;
  /** C1 粘滞闩按 lineage 生效：祖先/已退休项在 dead/replaced 里也不能被新 child 绕过。 */
  assertLineageUnambiguous(item: OutboxItem): Promise<void>;
  /** 与 item 同一 lineage 的其他 executable active leaf/descendant。 */
  otherExecutableLineageLeaves(item: OutboxItem): Promise<OutboxItem[]>;
  assertNoOtherExecutableLeaf(item: OutboxItem, code?: 'outbox_conflict' | 'rotation_conflict'): Promise<void>;
  /** 找到 item 当前所在路径（active/dead/replaced）；不存在返回 null。 */
  findItemPath(id: string): Promise<string | null>;
  withLineageLock<T>(lineageRootId: string, owner: string, now: number, operation: () => Promise<T>, options?: { durableLock?: boolean }): Promise<T>;
  /**
   * 按字典序同时持有多个 lineage lock（去重），避免 old-root/canonical-root 两套 fencing
   * 域交叉与 ABBA 死锁；若锁被并发持有时有界等待，超时 fail closed rotation_lock_held。
   */
  withLineageLocks<T>(roots: readonly string[], owner: string, now: number, operation: (state: { fastPath: boolean }) => Promise<T>, options?: { durableLocks?: boolean; sharedLockRecord?: OutboxTransientLockRecord; waitMs?: number }): Promise<T>;
  sameNormalizationMemberDefinition(current: OutboxItem, expected: OutboxItem): boolean;
  readRotationArm(now?: number): Promise<OutboxRotationArm | null>;
  rotationArmActive(now?: number): Promise<boolean>;
  /** C1 reader 心跳；rotation arm 期间启动的 reader 只读，不执行 outbox。 */
  registerReader(instanceId: string, { now }?: {
      now?: number;
  }): Promise<OutboxReaderHeartbeat>;
  heartbeatReader(instanceId: string, { now }?: {
      now?: number;
  }): Promise<OutboxReaderHeartbeat>;
  unregisterReader(instanceId: string): Promise<void>;
  listReaders(_now?: number, { cleanup }?: {
      cleanup?: boolean;
  }): Promise<OutboxReaderHeartbeat[]>;
  /**
   * 操作员确认旧 reader 已停止后的 10 分钟 quiet window。
   * 没有 readersStopped 确认、仍有心跳、或 sidecar/daemon 锁存活时拒绝。
   */
  armRotation({ readersStopped, now, ttlMs, hostLockPaths, }: {
      readersStopped: boolean;
      now?: number;
      ttlMs?: number;
      hostLockPaths?: string[];
  }): Promise<OutboxRotationArm>;
  liveLockPid(path: string): Promise<number | null>;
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
  quiesceReadersAndArmRotation({ timeoutMs, pollIntervalMs, hostLockPaths, parentId, }?: OutboxReaderQuiesceOptions): Promise<OutboxReaderQuiesceResult>;
  rotationStatus(now?: number): Promise<OutboxRotationStatus>;
  /**
   * rotation 的 reader barrier：arm 只是准入之一；真正 rotate 前必须再确认
   * start.lock/host lock 与可归属的非 readOnly C1 reader 没有在 arm 后新出现。
   * readOnly C1 reader 不执行 outbox，可安全放行。
   */
  checkRotationBarrier(_parent: OutboxItem, now: number): Promise<void>;
  buildRotationChild(parent: OutboxItem, input: OutboxRotationInput, now: number): OutboxItem;
  clearRotationIntent(path: string, _item?: OutboxItem): Promise<void>;
  finalizeRotationParent(parent: OutboxItem, childId: string): Promise<OutboxItem>;
  /**
   * 完成一个 accepted intent。调用方必须已持有 mutation lock（以及 lineage lock）。
   * 顺序：父项 rename -> 写 replaced 状态 -> child 原子写 active root -> 清 intent。
   * 任何阶段崩溃都可由 recoverRotations 幂等收口；replaced/ 永不重放。
   */
  completeRotation(parent: OutboxItem, intent: OutboxRotationIntent<OutboxItem>, { now, inRoot, }: {
      now: number;
      inRoot: boolean;
  }): Promise<OutboxRotationResult>;
  /**
   * C1 rotation：body-change 时在同一 lineage 内退休父项并创建 child。
   * C1 只允许显式 arm（readersStopped 确认）；readerFloor 不再自动放行。
   */
  rotateLineage(input: OutboxRotationInput): Promise<OutboxRotationResult>;
  rotateLineageWithMutationLock(input: OutboxRotationInput, now: number, mutationOwner: string): Promise<OutboxRotationResult>;
  rotateReplacedIdempotent(input: OutboxRotationInput, now: number): Promise<OutboxRotationResult>;
  /** 调用方已持有 mutation + 当前 lineage lock。 */
  rotateActiveParentLocked(input: OutboxRotationInput, now: number, { mutationOwner, lineageOwner, }: {
      mutationOwner: string;
      lineageOwner: string;
  }): Promise<OutboxRotationResult>;
  /**
   * 启动 recovery：只执行 accepted intent；prepared intent 一律清除。
   * 先把所有 intent 收口，再强制每个 lineage 至多一个可执行 leaf。
   */
  /**
   * C1.1 replacement intent recovery：只处理 accepted replacementIntent。
   * parent 可能仍在 active（intent-prepared 崩溃）或已在 pending-replacements；
   * 统一在 lineage lock 内恢复为 child active + parent dead，绝不留双 active leaf。
   */
  recoverReplacementsUnlocked(now: number, blocked?: ReadonlySet<string>): Promise<void>;
  finishReplacementPending(id: string, now: number): Promise<void>;
  recoverRotations({ now }?: {
      now?: number;
  }): Promise<void>;
  /** 调用方已持有 mutation lock。normalize 有 error 时 fail closed，绝不在 legacy generation 上继续。 */
  recoverRotationsUnderMutationLock(now: number): Promise<void>;
  blockedLineageKeys(): Promise<Set<string>>;
  isBlockedLineageItem(item: OutboxItem, blocked: ReadonlySet<string>): boolean;
  sameRevivalDefinition(current: OutboxItem, expected: OutboxItem): boolean;
  /** 终端 dead（如 generation-exhausted dead-letter）与 revived 项同一身份，仅终态字段不同。 */
  sameRevivalTerminalIdentity(current: OutboxItem, expected: OutboxItem): boolean;
  recoverRevivalIntentsUnlocked(now: number): Promise<void>;
  /**
   * 幂等回滚 revival intent：先恢复原 dead，再移除 active；任一步失败保留 intent 供后续恢复。
   * 只回滚与 intent 定义（id+请求/正文/lineage/meta）完全匹配的项，绝不删除后来同 ID 的不同定义。
   */
  rollbackRevivalIntent(path: string, intent: StoredRevivalIntent): Promise<void>;
  /** 幂等收口 simple-dead 原子 re-enqueue intent：active 成功则只清 aside/intent；否则恢复 dead。 */
  recoverReenqueueIntent(path: string, intent: StoredRevivalIntent): Promise<void>;
  /**
   * 同一 lineage（含 parentId/replacementOf/replacedBy/lineageRootId 传递闭包）至多一个
   * executable active leaf。即使非 winner 仍有 live replay lease，也必须立即转为非可执行，
   * 绝不能等 lease 过期后出现双执行；in-flight replayer 的 renew 会因 active 消失返回 false。
   */
  enforceSingleExecutableLeaf(now: number, blocked?: ReadonlySet<string>): Promise<void>;
  /** 内部/C2 清除整条 lineage 的 possibleCommit 粘滞闩（仅内部/测试调用，不出 CLI/HTTP/MCP）。 */
  resolveAmbiguousNotCommitted(id: string, { now }?: {
      now?: number;
  }): Promise<OutboxItem | null>;
  /** 清理超过保留期的 dead letter；返回删除数量。 */
  cleanupDead(now?: number, retentionDays?: number): Promise<number>;
  /** D2：活动项最长排队 30 天（或更早操作 deadline），dead 再保留 30 天。 */
  cleanup(now?: number, retentionDays?: number): Promise<OutboxCleanupResult>;
  cleanupDeadUnlocked(now: number, retentionDays: number): Promise<number>;
  stats(): Promise<OutboxStats>;
  deadStats(): Promise<OutboxStats>;
  deadCount(): Promise<number>;
}
