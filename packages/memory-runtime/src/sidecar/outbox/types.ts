// Outbox 共享数据类型与错误（纯类型模块；不读写磁盘、不依赖 local-layer）。
import { type LifecycleGate } from '../lifecycle-gate.js';
import { type OutboxAmbiguity, type OutboxReaderHeartbeat, type OutboxRotationArm, type OutboxRotationIntent, type OutboxRotationLockRecord, type OutboxState } from '../outbox-rotation.js';

export type LocalLayerErrorCode =
  | 'outbox_full'
  | 'outbox_conflict'
  | 'storage_full'
  | 'lifecycle_blocked'
  | 'invalid_outbox_item'
  | 'invalid_cache_key'
  | 'rotation_blocked_reader_upgrade'
  | 'rotation_parent_leased'
  | 'rotation_parent_missing'
  | 'rotation_conflict'
  | 'rotation_lock_held'
  | 'rotation_readers_running'
  | 'rotation_arm_required'
  | 'rotation_arm_active'
  | 'rebuild_blocked_ambiguous'
  | 'rebuild_generation_exhausted'
  | 'generation_reset_not_allowed'
  | 'ambiguous_not_resolved'
  | 'lineage_normalization_blocked'
  | 'sidecar_running'
  | 'outbox_in_flight'
  | 'outbox_not_found'
  | 'outbox_replaced'
  | 'body_unchanged'
  | 'recovery_blocked'
  | 'proof_consumption_corrupt'
  | 'terminal_summary_invalid';

export class LocalLayerError extends Error {
  readonly code: LocalLayerErrorCode;

  constructor(code: LocalLayerErrorCode, message: string) {
    super(message);
    this.name = 'LocalLayerError';
    this.code = code;
  }
}

export type OutboxFailureDisposition = 'conflict' | 'retryable' | 'permanent' | 'ambiguous';

/** 脱敏后的失败诊断；只允许稳定 code/阶段/业务冲突字段，不保存正文或凭据。 */
export interface OutboxFailureView {
  code: string;
  message?: string;
  at: number;
  status?: number;
  retryable?: boolean;
  disposition?: OutboxFailureDisposition;
  /** 失败阶段：enqueue / replay / settle / finalize / readback。 */
  stage?: string;
  /** 409 revision/lease 诊断；只保留明确 allowlist 字段。 */
  details?: Record<string, string | number | boolean>;
  /** timeout/partial 等结果未知：可能已经提交，需权威回读对账。 */
  possibleCommit?: boolean;
}

export interface OutboxDetailFailure {
  code: string;
  retryable: boolean;
}

export type OutboxReplacementPhase =
  | 'before-intent'
  | 'intent-prepared'
  | 'parent-retired'
  | 'child-written'
  | 'parent-dead'
  | 'pending-cleared';

export interface OutboxReplacementIntent<TChild = unknown> {
  version: 1;
  accepted: true;
  reason: 'permanent_mixed';
  createdAt: number;
  owner?: string;
  parentId: string;
  lineageRootId: string;
  generation: number;
  child: TChild;
  childBodyHash: string;
  childRequestId: string;
  error: string;
  failure: OutboxFailureView;
}

export interface OutboxItem {
  version: 1;
  id: string;
  requestId: string;
  endpoint: string;
  method: 'GET' | 'POST';
  body: unknown;
  createdAt: number;
  attempts: number;
  /** 只累计 replacement 定义/lineage 冲突；不消费普通 network/malformed retry 预算。 */
  replacementConflictAttempts?: number;
  lastAttemptAt: number | null;
  lastError: string | null;
  /** 最近一次失败的完整脱敏诊断；保留原 revision/hostId/until。 */
  lastFailure?: OutboxFailureView;
  /** 失败阶段；重放逻辑项在多次尝试间保持稳定。 */
  failureStage?: string;
  /** dead 项的中文/英文稳定原因码。 */
  error?: string;
  /** dead 时间；只在 dead/ 中写入。 */
  deadAt?: number;
  /** 指数退避后的下次可尝试时间；缺省表示立即可尝试。 */
  nextAttemptAt?: number;
  /** 操作级截止时间；缺省为 createdAt + 30 天。 */
  expiresAt?: number;
  /** 有界重放租约；仅用于 cleanup/in-flight 协调，不延长操作 deadline。 */
  replayLeaseUntil?: number;
  /** 当前 replay attempt 的唯一 owner；旧 attempt 不得续租或完成新 attempt。 */
  replayLeaseOwner?: string;
  /** 取得租约时使用的时长；后续续租不得退回到更短的默认值。 */
  replayLeaseMs?: number;
  /** 取得租约时的 lifecycle generation；跨 drain/resume 的旧 attempt 不得落盘。 */
  replayLeaseGeneration?: number;
  /**
   * 已由 capability 确认提交、但本地后续对账未完成的记录/详情。
   * 用于 partial/dead 时如实披露，绝不因本地 staging 缺失而隐去已提交对象。
   */
  committed?: OutboxCommitted;
  /** 当前 attempt 的 Detail 响应不可判定；finalize 据此迁移旧 cache，忽略 legacy permanent。 */
  detailUnknown?: boolean;
  /** replay 中已确认的逐项 Detail 结果；用于 dead/extraction 诊断，不进入 wire。 */
  detailFailures?: OutboxDetailFailure[];
  /** C1 lineage 根；缺省表示该项自身就是根（旧数据兼容）。 */
  lineageRootId?: string;
  /** C1 lineage generation；根为 0，每次手动 rotation +1（封顶 5）。 */
  generation?: number;
  /** C1.1 自动拆批深度；根为 0，每次 replaceWithRetryChild +1，不受 generation 上限约束。 */
  splitDepth?: number;
  /** 直接父项；根为 null/缺省。 */
  parentId?: string | null;
  /** 退休父项指向接替它的 child；replaced/ 中持久化。 */
  replacedBy?: string | null;
  /** 缺省等价 active（旧 reader 的判定）；replaced/dead 不可执行。 */
  state?: OutboxState;
  /** possibleCommit 粘滞闩：按 lineage 阻断 rotation/replacement/ambiguous 自动操作。 */
  ambiguousUnresolved?: OutboxAmbiguity;
  /** C1 rotation durability intent；accepted:false 的 intent 永不执行。 */
  rotationIntent?: OutboxRotationIntent<OutboxItem>;
  /** C1.1 permanent-mixed replacement durability intent；parent 先退休再写 child。 */
  replacementIntent?: OutboxReplacementIntent<OutboxItem>;
  /** C2.1 re-intent 旧 leaf 上的执行 fence（与 intent 的 expectedReintentIntent 完全一致）。 */
  reintentIntent?: OutboxReintentIntentRef;
  /** C2.1 dead 旧项附加标记（与 reintentIntent 并存）。 */
  reintentPrepared?: OutboxReintentPrepared;
  /** C2.1 结算竞态封闭 hold：仅维护原语可处理。 */
  reconcileHold?: OutboxReconcileHold;
  /** 脱敏后的失败历史（有界）；lastFailure 仍保留最近一次。 */
  failures?: OutboxFailureView[];
  /**
   * 本地重放元数据（不发给 capability）：
   * 成功后清理对应 staging chunk / detail cache。
   */
  meta?: {
    kind?: 'detail' | 'record' | 'object';
    stagingChunkIds?: string[];
    detailIds?: string[];
    domain?: string;
    threadId?: string;
    originCreatedAt?: number;
    originExplicit?: boolean;
    rebatch?: boolean;
    requestId?: string;
    clientItemId?: string;
    clientItemIds?: string[];
    /** B1 extraction batch ledger linkage (IDs only, never body text). */
    batchId?: string;
    ledgerBatchId?: string;
    ledgerRequestId?: string;
    extractionBatchId?: string;
    /** 该 outbox 操作所属的抽取任务；重放成功清理时不得把它当作他人 pending 证据。 */
    extractionIds?: string[];
    /** dead/expiry 收口失败时持久化，供重启或后台有界重试。 */
    needsFinalize?: boolean;
    finalizeOutcome?: OutboxReplayCompletion;
    /** record clientItemId → 实际支撑它的 staging/message 证据（B1 含完整 evidence meta）。 */
    evidence?: Record<string, {
      stagingChunkIds: string[];
      messageIds: string[];
      b1Evidence?: unknown[];
    }>;
    /** B1 replay context: preserve gate/unicode + extraction across outbox replay. */
    b1?: {
      releaseGate?: boolean;
      runtimeUnicodeSupported?: boolean;
      runtimeUnicodeVersion?: string;
      provenanceAvailable?: boolean;
      active?: boolean;
    };
    b1Extraction?: {
      batchId?: string | null;
      promptVersion?: string | null;
      schemaVersion?: string;
      extractor?: string;
      degraded?: boolean;
      fallbackReason?: string | null;
    };
    /** permanent-mixed retry child 的直接父项；防止同 hash 的无关项被误复用。 */
    replacementOf?: string;
    /** C1：人工/C2 清除 possibleCommit 的时间与来源（只审计，不进入 wire）。 */
    ambiguousResolvedAt?: number;
    ambiguousResolution?: 'manual_not_committed' | 'c2_committed' | 'c2_not_committed';
    /** C1：generation reset 审计。 */
    lineageResetAt?: number;
    lineageResetFromGeneration?: number;
    /** C1.1：无法安全推导 legacy lineage generation/splitDepth 时 fail closed。 */
    lineageNormalizationError?: string;
    /** 旧版人工维护/恢复审计字段（仅数据兼容读取）。 */
    manualRebuild?: boolean;
    rebuiltAt?: number;
    manualExpectedRevision?: number;
    manualRotation?: boolean;
    manualRotationRevive?: boolean;
    manualRotationRevivedAt?: number;
    manualRequeue?: boolean;
    requeuedAt?: number;
    /** C2.1 re-intent 退休审计（不设置 replacedBy）。 */
    reintentRetired?: { at: number; byLineageRootId: string; reason: string };
    /** C2.1 新 operation 指向旧 root。 */
    reintentOf?: string;
    supersedesLineageRootId?: string;
    reintentKey?: string;
    /** C2.1 dead 旧项 intent-bound 结算审计。 */
    reintentCommittedSettled?: {
      kind: 'reintent';
      at: number;
      holdToken: string;
      attempt: number;
      evidenceHash: string;
      reintentKey: string;
      oldLineageRootId: string;
      auditDigest: string;
    };
    /** 普通 dead ambiguous committed 审计（非 re-intent）。 */
    deadSettlement?: {
      kind: 'ambiguous_committed';
      at: number;
      holdToken: string;
      attempt: number;
      evidenceHash: string;
      auditNonce?: string;
      auditDigest: string;
    };
    /** capability 入队时持久化的只读 scope 元数据（仅 IDs/hashes；无正文）。 */
    capabilityScope?: { v: 1; scopeHash: string; route: string; requestId: string; bodyHash: string; tokenId?: string };
  };
}

/** C2.1 旧 leaf 的 re-intent 执行 fence 引用。 */
export interface OutboxReintentIntentRef {
  version: 1;
  reintentKey: string;
  accepted: true;
  parentId: string;
  lineageRootId: string;
  generation: 0;
  newId: string;
  newRequestId: string;
  newBodyHash: string;
  createdAt: number;
}

/** C2.1 dead 旧项附加标记（reintentIntent 已含完整 expected 对象）。 */
export interface OutboxReintentPrepared {
  reintentKey: string;
  holdToken?: string;
  attempt?: number;
  updatedAt: number;
}

/** C2.1 reconcileHold：settlement 进行中/崩溃残留的不可执行 fence。 */
export interface OutboxReconcileHold {
  version: 1;
  holdToken: string;
  scopeHash: string;
  oldRequestId: string;
  requestId: string;
  oldState: 'active' | 'pending' | 'dead' | 'replaced';
  baseRevision?: number;
  definitionDigest: string;
  latchSnapshot: string;
  attempt: number;
  originalAttempt?: number;
  boundWorker: {
    ownerToken: string;
    epoch: number;
    sessionId: string;
    pid: number;
    startTime: number;
    workerTokenHash: string;
  };
  holdExpiresAt: number;
  heartbeatAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface OutboxCommittedObject {
  id: string;
  clientItemId?: string;
  status?: string;
  domain?: string;
  kind?: string;
}

export interface OutboxCommitted {
  records?: OutboxCommittedObject[];
  details?: OutboxCommittedObject[];
  objects?: OutboxCommittedObject[];
}

export interface OutboxFinalizeMarker {
  item: OutboxItem;
  outcome: OutboxReplayCompletion;
  attempts: number;
  exhausted: boolean;
}

export interface StoredFinalizeMarker {
  version: 1;
  id: string;
  outcome: OutboxReplayCompletion;
  attempts: number;
  at: number;
  item: OutboxItem;
}

export interface StoredRevivalIntent {
  version: 1;
  id: string;
  createdAt: number;
  lineageRootId: string;
  kind?: 'revival' | 'reenqueue';
  originalDead: OutboxItem;
  revived: OutboxItem;
}

export interface OutboxEnqueueInput {
  id?: string;
  requestId?: string;
  endpoint: string;
  method?: 'GET' | 'POST';
  body: unknown;
  createdAt?: number;
  expiresAt?: number;
  meta?: OutboxItem['meta'];
}

export interface OutboxEnqueueResult {
  item: OutboxItem;
  duplicate: boolean;
}

/** permanent-mixed replacement：child 持久化/复用后才允许原项进入 dead。 */
export interface OutboxReplacementResult {
  outcome: 'dead' | 'skipped';
  child: OutboxItem | null;
  duplicate: boolean;
  /** 同 parent dead child 等终态可覆盖原 permanent failure，明确说明 replacement 失败原因。 */
  failure?: OutboxFailureView;
}

export interface OutboxStats {
  items: number;
  bytes: number;
  oldestAt: number | null;
}

export interface OutboxCleanupResult {
  expired: number;
  deadRemoved: number;
}

export type OutboxReplayLeaseResult =
  | { state: 'acquired'; item: OutboxItem }
  | { state: 'leased' | 'expired' | 'blocked' };

export type OutboxReplayCompletion = 'settled' | 'retry' | 'dead' | 'skipped';

/** C1 rotation 的六阶段崩溃边界；测试注入点也为运维诊断提供稳定命名。 */
export type OutboxRotationPhase =
  | 'before-intent'
  | 'intent-prepared'
  | 'intent-accepted'
  | 'parent-renamed'
  | 'replaced-written'
  | 'child-written'
  | 'intent-cleared';

export interface OutboxRotationInput {
  parentId: string;
  childId?: string;
  requestId: string;
  endpoint: string;
  method?: 'GET' | 'POST';
  body: unknown;
  createdAt?: number;
  expiresAt?: number;
  meta?: OutboxItem['meta'];
  /** 人工/自动化稳定原因；写入 intent，便于审计。 */
  reason?: string;
  now?: number;
  /** 等待父项 replay lease 的上限；默认 65 秒（一个默认租约 + 余量）。 */
  maxLeaseWaitMs?: number;
}

export interface OutboxRotationResult {
  parent: OutboxItem;
  child: OutboxItem;
}

export interface OutboxRotationStatus {
  armed: boolean;
  arm: OutboxRotationArm | null;
  readers: OutboxReaderHeartbeat[];
  readerFloor: 'C1' | null;
  mutationLock: OutboxRotationLockRecord | null;
  startLockPid: number | null;
}

/** C2 自动 rotation 的 reader quiesce 结果；blocked 不是异常，由上层决定等待/终态。 */
export type OutboxReaderQuiesceBlockerKind =
  | 'release_gate'
  | 'self_reader'
  | 'self_lock'
  | 'parent_replay_lease'
  | 'c1_reader'
  | 'pre_c1_reader'
  | 'start_lock'
  | 'host_lock'
  | 'rotation_lock';

export interface OutboxReaderQuiesceBlocker {
  kind: OutboxReaderQuiesceBlockerKind;
  pid?: number;
  instanceId?: string;
  version?: string;
  leaseUntil?: number;
}

export type OutboxReaderQuiesceResult =
  | {
    status: 'armed';
    arm: OutboxRotationArm;
    /** true 表示沿用了仍在 TTL 内的已有 arm。 */
    reused: boolean;
    waitedMs: number;
  }
  | {
    status: 'blocked';
    code: 'rotation_blocked_reader_upgrade' | 'rotation_readers_running' | 'rotation_lock_held';
    reason:
      | 'release_gate_not_c1'
      | 'external_controller_required'
      | 'self_lock_active'
      | 'parent_replay_lease_active'
      | 'pre_c1_reader'
      | 'unattributed_lock'
      | 'c1_readers_running'
      | 'start_lock_active'
      | 'rotation_lock_held';
    message: string;
    /** false=无法证明可以自动重试；C2 应进入明确等待/终态，而不是等人工。 */
    retryable: boolean;
    waitedMs: number;
    blockers: OutboxReaderQuiesceBlocker[];
  };

export interface OutboxReaderQuiesceOptions {
  /** 最长等待时间；默认一个 reader lease + 余量。 */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** 额外 host/daemon 启动锁；默认使用构造时的 outboxHostLockPaths。 */
  hostLockPaths?: string[];
  /** 即将 rotation 的 parent id；存在 live replayLeaseUntil > now 时 blocked，不 arm。 */
  parentId?: string;
}

export interface CacheEntry<T = unknown> {
  key: string;
  value: T;
  createdAt: number;
  lastAccessAt?: number;
  expiresAt: number;
}

export interface CacheStats {
  entries: number;
  bytes: number;
  oldestAt?: number | null;
}

export interface LocalMaintenanceStatus {
  running: boolean;
  intervalMs: number;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: { code: string; at: number } | null;
  lastResult: {
    stagingChunks: number;
    traces: number;
    cacheRemoved: number;
    detailCacheRemoved: number;
    outboxExpired: number;
    deadRemoved: number;
    bytes: number;
    oldestAgeMs: number | null;
  } | null;
}

export interface SidecarLocalLayerOptions {
  root: string;
  /** staging chunk 保留小时数（默认 24）。 */
  stagingHours?: number;
  /** staging 总字节上限（默认 256 MiB）。 */
  stagingBytes?: number;
  traceRetentionDays?: number;
  traceMaxEntries?: number;
  maxOutboxItems?: number;
  maxOutboxBytes?: number;
  /** 通用缓存（幂等/抽取任务）上限。 */
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  /** 详情只读缓存保留天数（默认 30）。 */
  detailCacheDays?: number;
  /** 详情只读缓存总字节上限（默认 256 MiB）。 */
  detailCacheBytes?: number;
  /** 详情只读缓存条目上限（默认 5000）。 */
  detailCacheMaxEntries?: number;
  /** 跨 WP 生命周期门闩；缺省表示不启用（独立本地层测试）。 */
  lifecycle?: LifecycleGate | null;
  /** release gate 的 reader floor（仅诊断）；C1 rotation 一律要求显式 arm。 */
  outboxReaderFloor?: 'C1' | null;
  /** arm 时额外检查的 host/daemon 锁文件；alive pid 拒绝 arm。 */
  outboxHostLockPaths?: string[];
  /** rotation lease 等待注入点；测试可推进时钟。 */
  outboxSleep?: (ms: number) => Promise<void>;
  /** rotation 六阶段崩溃注入点；生产不设置。 */
  outboxRotationFault?: (phase: OutboxRotationPhase) => void | Promise<void>;
  now?: () => number;
}

export interface SidecarLocalLayerStats {
  stagingChunks: number;
  stagingBytes: number;
  stagingOldestAt: number | null;
  traces: number;
  traceBytes: number;
  traceOldestAt: number | null;
  cacheEntries: number;
  cacheBytes: number;
  cacheOldestAt: number | null;
  detailCacheEntries: number;
  detailCacheBytes: number;
  detailCacheOldestAt: number | null;
  outboxItems: number;
  outboxBytes: number;
  outboxOldestAt: number | null;
  deadLetter: number;
  deadLetterBytes: number;
  deadLetterOldestAt: number | null;
}

export interface ProjectedOutboxLineage {
  generation: number;
  splitDepth: number;
  lineageRootId?: string;
  createdAt?: number;
  normalizationError?: string;
}
