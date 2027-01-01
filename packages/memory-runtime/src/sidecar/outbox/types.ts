// Outbox 共享数据类型与错误（纯类型模块；不读写磁盘、不依赖 local-layer）。
import { createHash } from 'node:crypto';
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

// ---- Deletion origin v2 pure dual-host implementation (mirrors packages/mcp/src/deletion-origin-v2.mjs) ----

export const RETENTION_MS: number = 30 * 24 * 3600 * 1000;
export const SCOPES: any = Object.freeze(['record', 'detail', 'domain', 'thread', 'batch', 'request']);
export const REASONS: any = Object.freeze([
  'user_requested',
  'record_deleted',
  'detail_deleted',
  'retention_expired',
  'quota_evicted',
  'checkpoint_deleted',
  'internal_object_deleted',
  'remote_delete',
  'graph_tombstone_rebuild',
  'memory_forget',
  'namespace_purged',
  'policy_redaction',
  'manual_governance',
]);
export const HASH_KINDS: any = Object.freeze(['chunk_text', 'detail_text', 'record_semantic']);
export const ACTOR_TYPES: any = Object.freeze(['user', 'agent', 'system']);
export const INCOMPLETE_REASON_CODES: any = Object.freeze([
  'snapshot_untraceable_tombstone',
  'scope_evidence_lost',
  'malformed_scope_additive',
  'legacy_v1_scope_without_signed_evidence',
]);
export const DOMAIN_PATTERN: RegExp = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const ADDITIVE_SCHEMA_V1: any = Object.freeze({
  schemaId: 'deletion-additive-v1-canonical',
  scopeKey: 'deletionScopeV1',
  originKey: 'deletionOriginV1',
  budgetBytes: { deletionScopeV1: 1024, deletionOriginV1: 2048, combinedMax: 3072 },
  scopeProps: {
    v: { const: 1, req: true },
    scope: { enum: ['domain', 'thread'], req: true },
    scopeId: { str: [1, 160], req: true },
    domain: { pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$', req: true },
    threadId: { str: [1, 160], reqWhen: "scope=='thread'", forbidWhen: "scope=='domain'" },
    deletedAt: { safeIntGte0: true, req: false, eq: 'event.data.deletionTime' },
  },
  originProps: {
    v: { const: 1, req: true },
    targetType: { enum: ['record', 'detail'], req: true },
    domain: { pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$', req: true },
    threadId: { str: [1, 160] },
    clientItemId: { str: [1, 256] },
    sourceChunkIds: { arr: [1, 256], max: 64 },
    batchIds: { arr: [1, 256], max: 32 },
    requestIds: { arr: [1, 256], max: 16 },
    contentHash: { typedWith: 'hashKind' },
    hashKind: { enum: ['chunk_text', 'detail_text', 'record_semantic'] },
    reason: { enumRef: 'REASONS' },
    deletionEpoch: { safeIntGte0: true },
    operationId: { str: [1, 160] },
    deleteRequestId: { str: [1, 256] },
    actor: { obj: { type: ['user', 'agent', 'system'], agentId: [1, 160], userId: [1, 160] }, noExtra: true },
  },
  arrRule: 'dedup+sort, elem len 1..256; count>max or non-string => malformed',
  additionalProperties: false,
  hashPair: 'contentHash+hashKind both present and format-ok else drop both only',
  metadataMirror: { extraKey: 'evidenceEventIds', rule: 'non-empty string[] max 16 items (len 1..128) inside metadata mirror object' },
});

function _localUtf8Compare(a: any, b: any): any {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

function _localHasLoneSurrogate(text: any): any {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

export function isPlainObject(value: any): any {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSafeInt(value: any): any {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0);
}

export function isSafeTime(value: any): any {
  return isSafeInt(value) && value >= 0;
}

export function safeStr(value: any, max: any = 256): any {
  return typeof value === 'string' && value.length >= 1 && value.length <= max ? value : undefined;
}

export function normalizeDomainValue(value: any): any {
  return typeof value === 'string' && DOMAIN_PATTERN.test(value) ? value : undefined;
}

export function normalizeNamespace(value: any): any {
  return normalizeDomainValue(value);
}

export function sha256Hex(input: any): any {
  const h = createHash('sha256');
  return typeof input === 'string' ? h.update(input, 'utf8').digest('hex') : h.update(input).digest('hex');
}

export function canonicalJsonStrict(value: any): any {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('canonicalJsonStrict number must be safe integer');
    return String(value);
  }
  if (t === 'string') {
    if (_localHasLoneSurrogate(value)) throw new Error('canonicalJsonStrict string has lone surrogate');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStrict).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value).filter((k: any) => value[k] !== undefined).sort(_localUtf8Compare);
    return `{${keys.map((k: any) => `${JSON.stringify(k)}:${canonicalJsonStrict(value[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJsonStrict unsupported type: ${t}`);
}

export function omitUndefinedKeys(value: any): any {
  if (Array.isArray(value)) return value.map((entry: any) => omitUndefinedKeys(entry));
  if (!isPlainObject(value)) return value;
  const out: any = {};
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (entry === undefined) continue;
    Object.defineProperty(out, key, {
      value: omitUndefinedKeys(entry),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

export function uniqSorted(list: any, maxLen: any = 256): any {
  const arr = Array.isArray(list) ? list : [list];
  const set: any = new Set();
  for (const entry of arr) {
    const s = safeStr(entry, maxLen);
    if (s !== undefined) set.add(s);
  }
  return [...set].sort(_localUtf8Compare);
}

export function computeTypedHash(hashKind: any, input: any): any {
  if (hashKind === 'chunk_text') {
    if (typeof input !== 'string') return undefined;
    if (/^[0-9a-f]{64}$/.test(input)) return input;
    return sha256Hex(input);
  }
  if (hashKind === 'detail_text') {
    if (typeof input !== 'string') return undefined;
    if (/^sha256:[0-9a-f]{64}$/.test(input)) return input;
    return `sha256:${sha256Hex(input)}`;
  }
  if (hashKind === 'record_semantic') {
    if (!isPlainObject(input)) return undefined;
    try {
      return `sha256:${sha256Hex(canonicalJsonStrict(input))}`;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function isTypedHashFormat(hashKind: any, value: any): any {
  if (typeof value !== 'string') return false;
  if (hashKind === 'chunk_text') return /^[0-9a-f]{64}$/.test(value);
  if (hashKind === 'detail_text' || hashKind === 'record_semantic') return /^sha256:[0-9a-f]{64}$/.test(value);
  return false;
}

function _localOriginBytes(obj: any): any {
  return Buffer.byteLength(canonicalJsonStrict(obj), 'utf8');
}

function _localTrimArraysToBudget(out: any): any {
  if (_localOriginBytes(out) <= 2048) return true;
  if (out.deleteRequestId !== undefined) {
    delete out.deleteRequestId;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  if (out.contentHash !== undefined || out.hashKind !== undefined) {
    delete out.contentHash;
    delete out.hashKind;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  for (const field of ['requestIds', 'batchIds']) {
    if (Array.isArray(out[field])) {
      while (out[field].length > 0 && _localOriginBytes(out) > 2048) out[field].pop();
      if (out[field].length === 0) delete out[field];
      if (_localOriginBytes(out) <= 2048) return true;
    }
  }
  if (Array.isArray(out.sourceChunkIds)) {
    while (out.sourceChunkIds.length > 1 && _localOriginBytes(out) > 2048) out.sourceChunkIds.pop();
    if (out.sourceChunkIds.length === 0) delete out.sourceChunkIds;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  if (out.actor !== undefined) {
    delete out.actor;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  if (out.threadId !== undefined) {
    delete out.threadId;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  return _localOriginBytes(out) <= 2048;
}

export function buildDeletionScopeV1(input: any): any {
  const raw = isPlainObject(input) ? omitUndefinedKeys(input) : {};
  if (raw.scope !== 'domain' && raw.scope !== 'thread') return undefined;
  const scopeId = safeStr(raw.scopeId, 160);
  const domain = normalizeDomainValue(raw.domain);
  if (scopeId === undefined || domain === undefined) return undefined;
  const out: any = { v: 1, scope: raw.scope, scopeId, domain };
  if (raw.scope === 'thread') {
    const threadId = safeStr(raw.threadId, 160);
    if (threadId === undefined) return undefined;
    out.threadId = threadId;
  } else if (raw.threadId !== undefined) {
    return undefined;
  }
  if (raw.deletedAt !== undefined) {
    if (!isSafeTime(raw.deletedAt)) return undefined;
    out.deletedAt = raw.deletedAt;
  }
  return _localOriginBytes(out) <= 1024 ? out : undefined;
}

function _localNormalizeActor(raw: any): any {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw).filter((k: any) => raw[k] !== undefined);
  if (keys.some((k: any) => !['type', 'agentId', 'userId'].includes(k))) return null;
  if (!ACTOR_TYPES.includes(raw.type)) return null;
  const out: any = { type: raw.type };
  if (raw.agentId !== undefined) {
    const agentId = safeStr(raw.agentId, 160);
    if (agentId === undefined) return null;
    out.agentId = agentId;
  }
  if (raw.userId !== undefined) {
    const userId = safeStr(raw.userId, 160);
    if (userId === undefined) return null;
    out.userId = userId;
  }
  return out;
}

export function buildDeletionOriginV1(input: any): any {
  const raw = isPlainObject(input) ? omitUndefinedKeys(input) : {};
  if (raw.targetType !== 'record' && raw.targetType !== 'detail') return undefined;
  const domain = normalizeDomainValue(raw.domain);
  if (domain === undefined) return undefined;
  const out: any = { v: 1, targetType: raw.targetType, domain };
  const threadId = safeStr(raw.threadId, 160);
  if (threadId !== undefined) out.threadId = threadId;
  const clientItemId = safeStr(raw.clientItemId, 256);
  if (clientItemId !== undefined) out.clientItemId = clientItemId;
  for (const [field, max] of ([['sourceChunkIds', 64], ['batchIds', 32], ['requestIds', 16]] as any[])) {
    if (raw[field] === undefined) continue;
    if (Array.isArray(raw[field])) {
      const arr = uniqSorted(raw[field]).slice(0, max);
      if (arr.length > 0) out[field] = arr;
    }
  }
  if (raw.contentHash !== undefined && raw.hashKind !== undefined
    && HASH_KINDS.includes(raw.hashKind) && isTypedHashFormat(raw.hashKind, raw.contentHash)) {
    out.contentHash = raw.contentHash;
    out.hashKind = raw.hashKind;
  }
  if (REASONS.includes(raw.reason)) out.reason = raw.reason;
  if (isSafeTime(raw.deletionEpoch)) out.deletionEpoch = raw.deletionEpoch;
  const operationId = safeStr(raw.operationId, 160);
  if (operationId !== undefined) out.operationId = operationId;
  const deleteRequestId = safeStr(raw.deleteRequestId, 256);
  if (deleteRequestId !== undefined) out.deleteRequestId = deleteRequestId;
  const actor = _localNormalizeActor(raw.actor);
  if (actor !== null) out.actor = actor;
  return _localTrimArraysToBudget(out) ? out : undefined;
}

const _LOCAL_SCOPE_KEYS = new Set(['v', 'scope', 'scopeId', 'domain', 'threadId', 'deletedAt']);
const _LOCAL_ORIGIN_KEYS = new Set([
  'v', 'targetType', 'domain', 'threadId', 'clientItemId', 'sourceChunkIds', 'batchIds', 'requestIds',
  'contentHash', 'hashKind', 'reason', 'deletionEpoch', 'operationId', 'deleteRequestId', 'actor',
]);

function _localParseScopeV1(raw: any, namespace: any, deletionTime: any): any {
  if (!isPlainObject(raw) || raw.v !== 1) return { malformed: true };
  if (Object.keys(raw).some((k: any) => !_LOCAL_SCOPE_KEYS.has(k))) return { malformed: true };
  if (raw.scope !== 'domain' && raw.scope !== 'thread') return { malformed: true };
  const scopeId = safeStr(raw.scopeId, 160);
  const domain = normalizeDomainValue(raw.domain);
  const normNs = normalizeDomainValue(namespace);
  if (scopeId === undefined || domain === undefined || normNs === undefined || domain !== normNs) return { malformed: true };
  const out: any = { v: 1, scope: raw.scope, scopeId, domain };
  if (raw.scope === 'thread') {
    const threadId = safeStr(raw.threadId, 160);
    if (threadId === undefined) return { malformed: true };
    out.threadId = threadId;
  } else if (raw.threadId !== undefined) {
    return { malformed: true };
  }
  if (raw.deletedAt !== undefined) {
    if (!isSafeTime(raw.deletedAt) || !isSafeTime(deletionTime) || raw.deletedAt !== deletionTime) return { malformed: true };
    out.deletedAt = raw.deletedAt;
  }
  if (_localOriginBytes(out) > 1024) return { malformed: true };
  return { malformed: false, obj: out };
}

function _localParseOriginV1(raw: any, namespace: any, scopeBytes: any): any {
  if (!isPlainObject(raw) || raw.v !== 1) return { malformed: true, dropped: [], hashPairStripped: false };
  if (Object.keys(raw).some((k: any) => !_LOCAL_ORIGIN_KEYS.has(k))) return { malformed: true, dropped: [], hashPairStripped: false };
  const domain = normalizeDomainValue(raw.domain);
  const normNs = normalizeDomainValue(namespace);
  if (domain === undefined || normNs === undefined || domain !== normNs) return { malformed: true, dropped: [], hashPairStripped: false };
  if (raw.targetType !== 'record' && raw.targetType !== 'detail') return { malformed: true, dropped: [], hashPairStripped: false };
  const out: any = { v: 1, targetType: raw.targetType, domain };
  const dropped: any[] = [];
  let hashPairStripped = false;
  const scalarSpecs: any[] = [
    ['threadId', 160], ['clientItemId', 256], ['operationId', 160], ['deleteRequestId', 256],
  ];
  for (const [field, max] of scalarSpecs) {
    if (raw[field] === undefined) continue;
    const value = safeStr(raw[field], max);
    if (value === undefined) dropped.push(field);
    else out[field] = value;
  }
  if (raw.reason !== undefined) {
    if (REASONS.includes(raw.reason)) out.reason = raw.reason;
    else dropped.push('reason');
  }
  if (raw.deletionEpoch !== undefined) {
    if (isSafeTime(raw.deletionEpoch)) out.deletionEpoch = raw.deletionEpoch;
    else dropped.push('deletionEpoch');
  }
  if (raw.actor !== undefined) {
    const actor = _localNormalizeActor(raw.actor);
    if (actor === null) dropped.push('actor');
    else out.actor = actor;
  }
  for (const [field, max] of ([['sourceChunkIds', 64], ['batchIds', 32], ['requestIds', 16]] as any[])) {
    if (raw[field] === undefined) continue;
    if (!Array.isArray(raw[field]) || raw[field].length > max) {
      dropped.push(field);
      continue;
    }
    const kept: any[] = [];
    let hadInvalid = false;
    for (const entry of raw[field]) {
      if (typeof entry === 'string' && entry.length >= 1 && entry.length <= 256) kept.push(entry);
      else hadInvalid = true;
    }
    if (hadInvalid) dropped.push(field);
    out[field] = uniqSorted(kept);
  }
  if (raw.contentHash !== undefined || raw.hashKind !== undefined) {
    if (raw.contentHash !== undefined && raw.hashKind !== undefined
      && HASH_KINDS.includes(raw.hashKind) && isTypedHashFormat(raw.hashKind, raw.contentHash)) {
      out.contentHash = raw.contentHash;
      out.hashKind = raw.hashKind;
    } else {
      hashPairStripped = true;
    }
  }
  if (_localOriginBytes(out) > 2048) return { malformed: true, dropped: [], hashPairStripped: false };
  if (scopeBytes > 0 && scopeBytes + _localOriginBytes(out) > 3072) return { malformed: true, dropped: [], hashPairStripped: false };
  return { malformed: false, obj: out, dropped: uniqSorted(dropped), hashPairStripped };
}

export function parseAdditiveDeletion(data: any, namespace: any, deletionTime: any): any {
  const d = isPlainObject(data) ? data : {};
  const hasScopeKey = Object.prototype.hasOwnProperty.call(d, 'deletionScopeV1');
  const hasOriginKey = Object.prototype.hasOwnProperty.call(d, 'deletionOriginV1');
  const ignoredVersionKeys: any[] = [];
  let malformedScope = false;
  let malformedOrigin = false;
  let deletionScopeV1;
  let deletionOriginV1;
  let originDroppedFields = [];
  let hashPairStripped = false;
  if (hasScopeKey) {
    const raw = d.deletionScopeV1;
    if (isPlainObject(raw) && raw.v === 1) {
      const parsed = _localParseScopeV1(raw, namespace, deletionTime);
      if (parsed.obj !== undefined) deletionScopeV1 = parsed.obj;
      else malformedScope = true;
    } else {
      ignoredVersionKeys.push('deletionScopeV1');
    }
  }
  if (hasOriginKey) {
    const raw = d.deletionOriginV1;
    if (isPlainObject(raw) && raw.v === 1) {
      const scopeBytes = deletionScopeV1 !== undefined ? _localOriginBytes(deletionScopeV1) : 0;
      const parsed = _localParseOriginV1(raw, namespace, scopeBytes);
      if (parsed.obj !== undefined) {
        deletionOriginV1 = parsed.obj;
        originDroppedFields = parsed.dropped;
        hashPairStripped = parsed.hashPairStripped;
      } else {
        malformedOrigin = true;
      }
    } else {
      ignoredVersionKeys.push('deletionOriginV1');
    }
  }
  let state = 'absent';
  if (deletionScopeV1 !== undefined || deletionOriginV1 !== undefined) state = 'ok';
  else if (ignoredVersionKeys.length > 0) state = 'ignored_version';
  else if (hasScopeKey || hasOriginKey) state = 'malformed_ignored';
  const out: any = {
    state,
    malformedScope,
    malformedOrigin,
    originDroppedFields: uniqSorted(originDroppedFields),
    hashPairStripped,
    ignoredVersionKeys: uniqSorted(ignoredVersionKeys),
  };
  if (deletionScopeV1 !== undefined) out.deletionScopeV1 = deletionScopeV1;
  if (deletionOriginV1 !== undefined) out.deletionOriginV1 = deletionOriginV1;
  return omitUndefinedKeys(out);
}

export function extractClientItemIdFromMetadata(metadata: any): any {
  if (!isPlainObject(metadata)) return undefined;
  const values: any[] = [metadata.clientItemId, isPlainObject(metadata.idempotency) ? metadata.idempotency.clientItemId : undefined];
  for (const value of values) {
    const s = safeStr(value, 256);
    if (s !== undefined) return s;
  }
  return undefined;
}

function _localPushStrings(out: any, value: any, maxLen: any = 256): any {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const s = safeStr(entry, maxLen);
      if (s !== undefined) out.push(s);
    }
  } else {
    const s = safeStr(value, maxLen);
    if (s !== undefined) out.push(s);
  }
}

function _localCollectChunks(out: any, container: any): any {
  if (!isPlainObject(container)) return;
  _localPushStrings(out, container.sourceChunkId, 256);
  _localPushStrings(out, container.sourceChunkIds, 256);
  _localPushStrings(out, container.stagingChunkId, 256);
  _localPushStrings(out, container.stagingChunkIds, 256);
  for (const field of ['evidence', 'spans', 'evidenceRefs']) {
    if (!Array.isArray(container[field])) continue;
    for (const entry of container[field]) {
      if (isPlainObject(entry)) _localPushStrings(out, entry.sourceChunkId, 256);
    }
  }
  if (isPlainObject(container.detailRef)) _localPushStrings(out, container.detailRef.sourceChunkId, 256);
}

function _localNodeHash(n: any, content: any, meta: any, detail: any): any {
  if (detail) {
    const text = typeof content.text === 'string' ? content.text
      : (typeof content.content === 'string' ? content.content : undefined);
    if (text !== undefined) return { hashKind: 'detail_text', contentHash: computeTypedHash('detail_text', text) };
  } else {
    const kind = typeof n.type === 'string' ? n.type : 'record';
    const hashContent = kind === 'observation' && isPlainObject(content) ? { content: content.content } : content;
    const input: any = { kind, content: hashContent };
    if (isSafeTime(n.validFrom)) input.validFrom = n.validFrom;
    const computed = computeTypedHash('record_semantic', input);
    if (computed !== undefined) return { hashKind: 'record_semantic', contentHash: computed };
  }
  if (HASH_KINDS.includes(meta.hashKind) && isTypedHashFormat(meta.hashKind, meta.contentHash)) {
    return { hashKind: meta.hashKind, contentHash: meta.contentHash };
  }
  return {};
}

export function collectNodeOrigin(node: any, hint: any): any {
  const n = isPlainObject(node) ? node : {};
  const meta = isPlainObject(n.metadata) ? n.metadata : {};
  const prov = isPlainObject(meta.provenance) ? meta.provenance : {};
  const internal = isPlainObject(meta.internalObject) ? meta.internalObject : {};
  const idem = isPlainObject(meta.idempotency) ? meta.idempotency : {};
  const content = isPlainObject(n.content) ? n.content : {};
  const h = isPlainObject(hint) ? hint : {};
  const detail = n.type === 'detail_record' || internal.kind === 'detail_record';
  const batchIds: any[] = [];
  _localPushStrings(batchIds, isPlainObject(prov.extraction) ? prov.extraction.batchId : undefined, 256);
  _localPushStrings(batchIds, prov.batchId, 256);
  _localPushStrings(batchIds, meta.batchId, 256);
  _localPushStrings(batchIds, idem.batchId, 256);
  const requestIds: any[] = [];
  _localPushStrings(requestIds, idem.requestId, 256);
  _localPushStrings(requestIds, meta.requestId, 256);
  _localPushStrings(requestIds, prov.requestId, 256);
  const sourceChunkIds: any[] = [];
  _localCollectChunks(sourceChunkIds, prov);
  _localCollectChunks(sourceChunkIds, meta);
  const threadId = safeStr(content.threadId, 160)
    ?? safeStr(internal.threadId, 160)
    ?? safeStr(prov.threadId, 160)
    ?? safeStr(h.threadId, 160);
  const domain = normalizeDomainValue(n.namespace) ?? normalizeDomainValue(h.domain);
  const clientItemId = extractClientItemIdFromMetadata(meta) ?? safeStr(idem.clientItemId, 256);
  const id = safeStr(n.id, 256);
  const out: any = {
    domain,
    threadId,
    clientItemId,
    batchIds: uniqSorted(batchIds),
    requestIds: uniqSorted(requestIds),
    sourceChunkIds: uniqSorted(sourceChunkIds).slice(0, 128),
    createdAt: isSafeTime(n.createdAt) ? n.createdAt : undefined,
    explicit: h.explicit === true,
    b1: h.b1 === true || prov.evidenceVersion === 1,
  };
  if (detail) {
    out.detailId = id;
    const related: any[] = [];
    _localPushStrings(related, content.recordIds, 256);
    _localPushStrings(related, internal.recordIds, 256);
    out.relatedRecordIds = uniqSorted(related);
  } else if (id !== undefined) {
    out.recordId = id;
  }
  Object.assign(out, _localNodeHash(n, content, meta, detail));
  return omitUndefinedKeys(out);
}

export function normalizeOrigin(raw: any): any {
  const r = isPlainObject(raw) ? raw : {};
  const batchIds: any[] = [];
  _localPushStrings(batchIds, r.batchIds, 256);
  _localPushStrings(batchIds, r.batchId, 256);
  const requestIds: any[] = [];
  _localPushStrings(requestIds, r.requestIds, 256);
  _localPushStrings(requestIds, r.requestId, 256);
  const sourceChunkIds: any[] = [];
  _localPushStrings(sourceChunkIds, r.sourceChunkIds, 256);
  _localPushStrings(sourceChunkIds, r.sourceChunkId, 256);
  const b1 = Boolean(r.b1 || r.isB1 || r.extraction || r.rebatch
    || r.sourceKind === 'b1_extraction' || r.sourceKind === 'rebatch');
  const out: any = {
    recordId: safeStr(r.recordId, 256),
    detailId: safeStr(r.detailId, 256),
    clientItemId: safeStr(r.clientItemId, 256),
    domain: normalizeDomainValue(r.domain),
    threadId: safeStr(r.threadId, 160),
    createdAt: isSafeTime(r.createdAt) ? r.createdAt : undefined,
    batchIds: uniqSorted(batchIds),
    requestIds: uniqSorted(requestIds),
    sourceChunkIds: uniqSorted(sourceChunkIds),
    b1,
    explicit: r.explicit === true,
  };
  if (HASH_KINDS.includes(r.hashKind) && isTypedHashFormat(r.hashKind, r.contentHash)) {
    out.contentHash = r.contentHash;
    out.hashKind = r.hashKind;
  }
  return omitUndefinedKeys(out);
}

export function entryClassOf(e: any): any {
  if (!isPlainObject(e)) return 'invalid';
  if (e.scope === 'domain' || e.scope === 'thread') return 'scope';
  if (e.scope === 'record' || e.scope === 'detail') return 'narrow';
  if (e.scope === 'batch' || e.scope === 'request') return 'batch';
  if (_localHasNarrowIdentity(e)) return 'narrow';
  if (_localNonEmpty(e.batchIds) || safeStr(e.batchId, 256) !== undefined
    || _localNonEmpty(e.requestIds) || safeStr(e.requestId, 256) !== undefined) return 'batch';
  return 'narrow';
}

function _localNonEmpty(value: any): any {
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

function _localHasNarrowIdentity(e: any): any {
  return _localNonEmpty(e.targetRecordIds) || _localNonEmpty(e.targetDetailIds) || _localNonEmpty(e.targets)
    || safeStr(e.recordId, 256) !== undefined || safeStr(e.detailId, 256) !== undefined
    || safeStr(e.clientItemId, 256) !== undefined || _localNonEmpty(e.sourceChunkIds)
    || (Array.isArray(e.sourceChunkIds) && e.sourceChunkIds.length > 0);
}

export function normalizeEntryView(raw: any): any {
  const r = isPlainObject(raw) ? raw : {};
  const cls = entryClassOf(r);
  const targetRecordIds: any[] = [];
  const targetDetailIds: any[] = [];
  _localPushStrings(targetRecordIds, r.targetRecordIds, 256);
  _localPushStrings(targetDetailIds, r.targetDetailIds, 256);
  _localPushStrings(targetRecordIds, r.recordId, 256);
  _localPushStrings(targetDetailIds, r.detailId, 256);
  const relatedRecordIds: any[] = [];
  _localPushStrings(relatedRecordIds, r.relatedRecordIds, 256);
  _localPushStrings(relatedRecordIds, r.recordIds, 256);
  const batchIds: any[] = [];
  _localPushStrings(batchIds, r.batchIds, 256);
  _localPushStrings(batchIds, r.batchId, 256);
  const requestIds: any[] = [];
  _localPushStrings(requestIds, r.requestIds, 256);
  _localPushStrings(requestIds, r.requestId, 256);
  const sourceChunkIds: any[] = [];
  _localPushStrings(sourceChunkIds, r.sourceChunkIds, 256);
  _localPushStrings(sourceChunkIds, r.sourceChunkId, 256);
  const targets: any[] = [];
  if (Array.isArray(r.targets)) {
    for (const t of r.targets) {
      if (!isPlainObject(t)) continue;
      const targetType = t.targetType === 'detail' ? 'detail' : (t.targetType === 'record' ? 'record' : undefined);
      const targetId = safeStr(t.targetId, 256) ?? safeStr(t.targetRecordId, 256) ?? safeStr(t.targetDetailId, 256);
      if (targetType === undefined || targetId === undefined) continue;
      const entry: any = { targetType, targetId };
      if (isPlainObject(t.origin)) entry.origin = normalizeOrigin(t.origin);
      targets.push(entry);
      if (targetType === 'record') targetRecordIds.push(targetId);
      else targetDetailIds.push(targetId);
    }
  }
  const out: any = {
    cls,
    scope: typeof r.scope === 'string' && SCOPES.includes(r.scope) ? r.scope : undefined,
    scopeId: safeStr(r.scopeId, 160),
    operationId: safeStr(r.operationId, 160),
    tombstoneId: safeStr(r.tombstoneId, 160),
    event: typeof r.event === 'string' ? r.event : undefined,
    state: r.state === 'pending_intent' || r.event === 'delete_intent' ? 'pending_intent' : 'committed',
    targetType: r.targetType === 'record' || r.targetType === 'detail' ? r.targetType : undefined,
    domain: normalizeDomainValue(r.domain),
    threadId: safeStr(r.threadId, 160),
    deletedAt: isSafeTime(r.deletedAt) ? r.deletedAt : undefined,
    requestedAt: isSafeTime(r.requestedAt) ? r.requestedAt : undefined,
    reason: REASONS.includes(r.reason) ? r.reason : undefined,
    originIncomplete: r.originIncomplete === true,
    recordId: safeStr(r.recordId, 256),
    detailId: safeStr(r.detailId, 256),
    clientItemId: safeStr(r.clientItemId, 256),
    targetRecordIds: uniqSorted(targetRecordIds),
    targetDetailIds: uniqSorted(targetDetailIds),
    relatedRecordIds: uniqSorted(relatedRecordIds),
    batchIds: uniqSorted(batchIds),
    requestIds: uniqSorted(requestIds),
    sourceChunkIds: uniqSorted(sourceChunkIds),
    seq: isSafeTime(r.seq) ? r.seq : undefined,
    targets,
  };
  if (HASH_KINDS.includes(r.hashKind) && isTypedHashFormat(r.hashKind, r.contentHash)) {
    out.contentHash = r.contentHash;
    out.hashKind = r.hashKind;
  }
  return omitUndefinedKeys(out);
}

function _localIntersects(a: any, b: any): any {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return false;
  const set = new Set(a);
  return b.some((entry: any) => set.has(entry));
}

export function freshExplicit(o: any): any {
  if (!isPlainObject(o)) return false;
  return o.explicit === true && !o.b1 && Boolean(o.clientItemId)
    && Array.isArray(o.requestIds) && o.requestIds.length > 0 && !o.recordId && !o.detailId;
}

export function provenNewB1(o: any): any {
  return Boolean(isPlainObject(o) && Array.isArray(o.batchIds) && o.batchIds.length > 0
    && Array.isArray(o.requestIds) && o.requestIds.length > 0
    && Array.isArray(o.sourceChunkIds) && o.sourceChunkIds.length > 0);
}

export function provenNewNonB1(o: any): any {
  return Boolean(isPlainObject(o) && Array.isArray(o.requestIds) && o.requestIds.length > 0
    && ((Array.isArray(o.sourceChunkIds) && o.sourceChunkIds.length > 0)
      || (Array.isArray(o.batchIds) && o.batchIds.length > 0)));
}

function _localViewForMatch(e: any): any {
  if (isPlainObject(e) && typeof e.cls === 'string' && Array.isArray(e.targetRecordIds) && Array.isArray(e.targetDetailIds)) return e;
  return normalizeEntryView(e);
}

export function matchEntryView(eView: any, rawOrigin: any): any {
  if (!isPlainObject(eView) || !isPlainObject(rawOrigin)) return false;
  const e = _localViewForMatch(eView);
  const o = isPlainObject(rawOrigin.batchIds) && typeof rawOrigin.explicit === 'boolean' && Array.isArray(rawOrigin.requestIds)
    ? rawOrigin : normalizeOrigin(rawOrigin);
  if (e.cls === 'scope') {
    if (e.scope === 'domain') {
      if (!o.domain || o.domain !== e.domain) return false;
    } else if (e.scope === 'thread') {
      if (!e.threadId || !o.threadId || o.threadId !== e.threadId || !e.domain || o.domain !== e.domain) return false;
    } else {
      return false;
    }
    if (!isSafeTime(e.deletedAt) || !isSafeTime(o.createdAt)) return true;
    if (o.createdAt < e.deletedAt) return true;
    const fe = freshExplicit(o);
    if (o.createdAt === e.deletedAt) return !fe;
    if (fe) return false;
    return !(o.b1 ? provenNewB1(o) : provenNewNonB1(o));
  }
  if (e.cls === 'batch') {
    return _localIntersects(o.batchIds, e.batchIds) || _localIntersects(o.requestIds, e.requestIds);
  }
  if (o.recordId && Array.isArray(e.targetRecordIds) && e.targetRecordIds.includes(o.recordId)) return true;
  if (o.detailId && Array.isArray(e.targetDetailIds) && e.targetDetailIds.includes(o.detailId)) return true;
  if (o.clientItemId && e.clientItemId && o.clientItemId === e.clientItemId
    && (!e.domain || !o.domain || e.domain === o.domain)) return true;
  const distinctClient = Boolean(o.clientItemId && e.clientItemId && o.clientItemId !== e.clientItemId);
  return !distinctClient && _localIntersects(o.sourceChunkIds, e.sourceChunkIds);
}

export function createDeletionIndex(): any {
  return {
    byRecordId: new Map(),
    byDetailId: new Map(),
    byClientItemId: new Map(),
    bySourceChunkId: new Map(),
    byBatchId: new Map(),
    byRequestId: new Map(),
    byDomain: new Map(),
    byThreadId: new Map(),
    byQueryBatchId: new Map(),
    byQueryRequestId: new Map(),
    all: [],
  };
}

function _localIndexPush(map: any, key: any, view: any): any {
  if (typeof key !== 'string' || key.length === 0) return;
  const bucket = map.get(key);
  if (bucket) bucket.push(view);
  else map.set(key, [view]);
}

export function foldViewIntoIndex(index: any, rawView: any): any {
  const view = isPlainObject(rawView) && typeof rawView.cls === 'string' ? rawView : normalizeEntryView(rawView);
  index.all.push(view);
  if (view.cls === 'scope') {
    _localIndexPush(index.byDomain, view.domain, view);
    _localIndexPush(index.byThreadId, view.threadId, view);
    return index;
  }
  if (view.cls === 'batch') {
    for (const id of view.batchIds ?? []) _localIndexPush(index.byBatchId, id, view);
    for (const id of view.requestIds ?? []) _localIndexPush(index.byRequestId, id, view);
    for (const id of view.batchIds ?? []) _localIndexPush(index.byQueryBatchId, id, view);
    for (const id of view.requestIds ?? []) _localIndexPush(index.byQueryRequestId, id, view);
    return index;
  }
  if (view.cls !== 'narrow') return index;
  for (const id of view.targetRecordIds ?? []) _localIndexPush(index.byRecordId, id, view);
  for (const id of view.targetDetailIds ?? []) _localIndexPush(index.byDetailId, id, view);
  _localIndexPush(index.byClientItemId, view.clientItemId, view);
  for (const id of view.sourceChunkIds ?? []) _localIndexPush(index.bySourceChunkId, id, view);
  for (const id of view.batchIds ?? []) _localIndexPush(index.byQueryBatchId, id, view);
  for (const id of view.requestIds ?? []) _localIndexPush(index.byQueryRequestId, id, view);
  return index;
}

export function indexViews(views: any): any {
  const index = createDeletionIndex();
  if (Array.isArray(views)) {
    for (const view of views) foldViewIntoIndex(index, view);
  }
  return index;
}

function _localGather(map: any, keys: any, out: any, seen: any): any {
  if (!Array.isArray(keys)) return;
  for (const key of keys) {
    const bucket = map.get(key);
    if (!bucket) continue;
    for (const view of bucket) {
      if (seen.has(view)) continue;
      seen.add(view);
      out.push(view);
    }
  }
}

export function collectNarrowBatchCandidates(index: any, rawOrigin: any, externalTombstoneViews: any): any {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  const out: any[] = [];
  const seen: any = new Set();
  if (index) {
    _localGather(index.byRecordId, o.recordId ? [o.recordId] : [], out, seen);
    _localGather(index.byDetailId, o.detailId ? [o.detailId] : [], out, seen);
    _localGather(index.byClientItemId, o.clientItemId ? [o.clientItemId] : [], out, seen);
    _localGather(index.bySourceChunkId, o.sourceChunkIds ?? [], out, seen);
    _localGather(index.byBatchId, o.batchIds ?? [], out, seen);
    _localGather(index.byRequestId, o.requestIds ?? [], out, seen);
  }
  if (Array.isArray(externalTombstoneViews)) {
    for (const rawView of externalTombstoneViews) {
      const view = isPlainObject(rawView) && typeof rawView.cls === 'string' ? rawView : normalizeEntryView(rawView);
      if (view.cls !== 'narrow' && view.cls !== 'batch') continue;
      if (seen.has(view)) continue;
      seen.add(view);
      out.push(view);
    }
  }
  return out;
}

export function collectScopeCandidates(index: any, rawOrigin: any): any {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  const out: any[] = [];
  const seen: any = new Set();
  if (!index) return out;
  _localGather(index.byDomain, o.domain ? [o.domain] : [], out, seen);
  _localGather(index.byThreadId, o.threadId ? [o.threadId] : [], out, seen);
  return out.filter((view: any) => view.cls === 'scope');
}

function _localSortCandidates(candidates: any): any {
  const rank = (view: any) => (view.state === 'pending_intent' ? 1 : 0);
  return [...candidates].sort((a: any, b: any) => {
    const dr = rank(a) - rank(b);
    if (dr !== 0) return dr;
    const sa = isSafeTime(a.seq) ? a.seq : 0;
    const sb = isSafeTime(b.seq) ? b.seq : 0;
    if (sa !== sb) return sa - sb;
    return _localUtf8Compare(a.tombstoneId ?? '', b.tombstoneId ?? '');
  });
}

function _localBlockResult(state: any, matchedClass: any, matched: any, code: any = 'deleted_tombstone_prevents_resurrection'): any {
  return omitUndefinedKeys({
    action: 'block',
    code,
    httpStatus: 409,
    state,
    matchedClass,
    tombstoneId: matched?.tombstoneId,
    operationId: matched?.operationId,
    matched: matched ?? undefined,
  });
}

export function evaluateDeletion(index: any, rawOrigin: any, guardCtx: any = {}): any {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  const g = isPlainObject(guardCtx) ? guardCtx : {};
  const ledgerState = typeof g.ledgerState === 'string' ? g.ledgerState : 'healthy';
  if (ledgerState === 'unavailable') {
    return omitUndefinedKeys({
      action: 'unavailable',
      code: 'deletion_ledger_unavailable',
      httpStatus: 503,
      state: 'unavailable',
      ledgerState: 'unavailable',
      retryable: true,
    });
  }
  if (g.parentRecordDeleted === true) return _localBlockResult('committed', 'parent', undefined);
  const narrowBatch = _localSortCandidates(collectNarrowBatchCandidates(index, o, g.externalTombstoneViews));
  for (const view of narrowBatch) {
    if (!matchEntryView(view, o)) continue;
    const state = view.state === 'pending_intent' ? 'pending_intent' : 'committed';
    return _localBlockResult(state, view.cls === 'batch' ? 'batch' : 'narrow', view);
  }
  const nsMap = isPlainObject(g.incompleteNs) ? g.incompleteNs
    : (isPlainObject(g.incompleteNamespaces) ? g.incompleteNamespaces : null);
  const incompleteActive = Boolean(nsMap && Object.keys(nsMap).length > 0);
  const ns = o.domain && nsMap ? nsMap[o.domain] : undefined;
  if (incompleteActive) {
    if (!o.domain || !isPlainObject(ns)) {
      return _localBlockResult('incomplete_unproven', 'incomplete', undefined, 'scope_guard_incomplete');
    }
    if (trustedFreshInIncomplete(o, ns, { proof: g.proof, mode: g.mode, guardCtx: g })) {
      return omitUndefinedKeys({
        action: 'allow',
        code: 'proven_fresh_in_incomplete',
        state: 'proven_fresh',
        ledgerState: 'incomplete_scope_guard',
      });
    }
    return _localBlockResult('incomplete_unproven', 'incomplete', undefined, 'scope_guard_incomplete');
  }
  const scopeCandidates = _localSortCandidates(collectScopeCandidates(index, o));
  for (const view of scopeCandidates) {
    if (!matchEntryView(view, o)) continue;
    const state = view.state === 'pending_intent' ? 'pending_intent' : 'committed';
    return _localBlockResult(state, 'scope', view);
  }
  return omitUndefinedKeys({ action: 'allow', code: 'allow', state: 'none', ledgerState });
}

function _localValidMarkedClock(clock: any): any {
  if (!isPlainObject(clock)) return false;
  const keys = Object.keys(clock);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key.length === 0 || key === 'legacy') return false;
    if (!isSafeTime(clock[key])) return false;
  }
  return true;
}

export function trustedFreshInIncomplete(rawOrigin: any, ns: any, ctx: any = {}): any {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  if (!isPlainObject(ns)) return false;
  const since = isSafeTime(ns.since) ? ns.since : undefined;
  if (since === undefined) return false;
  const c = isPlainObject(ctx) ? ctx : {};
  const proof = isPlainObject(c.proof) ? c.proof : c;
  const mode = proof.mode === 'sync_event' || c.mode === 'sync_event' ? 'sync_event' : 'http';
  if (mode === 'http') {
    if (proof.isReplay !== false) return false;
    if (!o.clientItemId || !Array.isArray(o.requestIds) || o.requestIds.length === 0) return false;
    if (!isSafeTime(proof.serverFirstSeenAt) || proof.serverFirstSeenAt < since) return false;
    if (o.b1 && (!isSafeTime(proof.stagingReceivedAt) || proof.stagingReceivedAt < since)) return false;
    return true;
  }
  if (proof.signatureVerified !== true || proof.eventAlreadyHeld !== false) return false;
  if (typeof proof.eventAuthor !== 'string' || proof.eventAuthor.length === 0 || proof.eventAuthor === 'legacy') return false;
  if (!_localValidMarkedClock(ns.markedClock)) return false;
  const vc = proof.eventVectorClock;
  if (!isPlainObject(vc)) return false;
  const author = proof.eventAuthor;
  const marked = ns.markedClock;
  const counter = vc[author];
  if (!isSafeInt(counter) || counter < 1) return false;
  for (const key of Object.keys(marked)) {
    if (!isSafeInt(vc[key]) || vc[key] < marked[key]) return false;
  }
  if (Object.prototype.hasOwnProperty.call(marked, author)) {
    if (!(counter > marked[author])) return false;
  } else if (!(counter > 0)) {
    return false;
  }
  if (!o.clientItemId) return false;
  const kind = proof.eventKind;
  if (kind === 'node_created') {
    if (proof.targetExistedLocally !== false || proof.clientItemSeenBefore !== false) return false;
  } else if (kind === 'node_updated') {
    if (proof.targetExistedLocally !== true || proof.targetLocalDeleted !== false
      || proof.causalNewerThanLocal !== true || proof.clientItemMatchesLocalLive !== true) return false;
  } else {
    return false;
  }
  if (proof.isDetail === true && proof.allParentsLive !== true) return false;
  return true;
}

export function routeDecision(evaluation: any, surface: any = 'http_write'): any {
  const e = isPlainObject(evaluation) ? evaluation : {};
  const unavailable = e.action === 'unavailable' || e.code === 'deletion_ledger_unavailable';
  const block = e.action === 'block';
  const pending = e.state === 'pending_intent';
  const scopeIncomplete = e.code === 'scope_guard_incomplete';
  if (surface === 'http_write') {
    if (unavailable) return { outcome: 'http_unavailable', httpStatus: 503, status: 503, code: 'deletion_ledger_unavailable', writesGraph: false, recordsReceipt: false, retryable: true };
    if (block) return { outcome: 'http_block', httpStatus: 409, status: 409, code: e.code, state: e.state, writesGraph: false, recordsReceipt: false };
    return { outcome: 'http_allow', httpStatus: 200, status: 200, code: e.code ?? 'allow', writesGraph: true, recordsReceipt: true };
  }
  if (surface === 'http_checkpoint') {
    if (unavailable) return { outcome: 'http_unavailable', httpStatus: 503, status: 503, code: 'deletion_ledger_unavailable', writesGraph: false, recordsReceipt: false };
    if (block) {
      if (!scopeIncomplete && e.matchedClass !== 'parent' && e.matchedClass !== 'scope'
        && (e.matchedClass === 'narrow' || e.matchedClass === 'batch')) {
        return { outcome: 'http_checkpoint_skip_id_guard', httpStatus: null, writesGraph: false, recordsReceipt: false, nativeCasOr404: true };
      }
      return { outcome: 'http_block', httpStatus: 409, status: 409, code: e.code, state: e.state, writesGraph: false, recordsReceipt: false };
    }
    return { outcome: 'http_checkpoint_allow', httpStatus: 200, status: 200, nativeCasOr404: true, writesGraph: true, recordsReceipt: true };
  }
  if (surface === 'sync_event') {
    if (unavailable) {
      return { outcome: 'sync_throw_retryable', acksEvent: false, writesGraph: false, advancesClock: false, retryable: true, reason: 'deletion_ledger_unavailable' };
    }
    if (block) {
      if (pending) {
        return { outcome: 'sync_throw_retryable', acksEvent: false, writesGraph: false, advancesClock: false, retryable: true, reason: 'deletion_intent_pending' };
      }
      return {
        outcome: 'sync_stale_exactEvents_conflict', acksEvent: true, writesGraph: false, advancesClock: true,
        emitsConflict: true, commitsExactEventsOnly: true, code: e.code, state: e.state,
      };
    }
    return { outcome: 'sync_apply', acksEvent: true, writesGraph: true, advancesClock: true, emitsConflict: false, commitsExactEventsOnly: false };
  }
  if (surface === 'sync_snapshot_live') {
    if (unavailable) {
      return { outcome: 'snapshot_abort_throw', mergesLocalSnapshotClocks: false, sendsSnapshotAppliedTrue: false, advancesScopeGuardWatermark: false, reason: 'deletion_ledger_unavailable' };
    }
    if (block) {
      if (pending) {
        return { outcome: 'snapshot_abort_throw', mergesLocalSnapshotClocks: false, sendsSnapshotAppliedTrue: false, advancesScopeGuardWatermark: false, reason: 'deletion_intent_pending' };
      }
      return {
        outcome: 'snapshot_skip_conflict', writesProjectedPut: false, countsInAppliedBatch: false,
        abortSnapshot: false, emitsConflict: true, advancesScopeGuardWatermark: false,
      };
    }
    return {
      outcome: 'snapshot_put', writesProjectedPut: true, countsInAppliedBatch: true,
      abortSnapshot: false, emitsConflict: false, advancesScopeGuardWatermark: false,
    };
  }
  throw new Error(`routeDecision unknown surface: ${surface}`);
}

export function isRecordTargetDeleted(index: any, recordId: any, guardCtx: any = {}): any {
  const targetId = safeStr(recordId, 256);
  if (targetId === undefined) return false;
  const g = isPlainObject(guardCtx) ? guardCtx : {};
  const o = normalizeOrigin({ recordId: targetId, domain: g.domain });
  const candidates = _localSortCandidates(collectNarrowBatchCandidates(index, o, g.externalTombstoneViews));
  return candidates.some((view: any) => view.cls === 'narrow' && matchEntryView(view, o));
}

export function classifyBatchMatch(index: any, batchOrigin: any, items: any, guardCtx: any = {}): any {
  const bo = normalizeOrigin(batchOrigin);
  const list = Array.isArray(items) ? items : [];
  const removed: any[] = [];
  const kept: any[] = [];
  for (const rawItem of list) {
    const item = isPlainObject(rawItem) ? rawItem : {};
    const originInput = isPlainObject(item.origin) ? item.origin : item;
    const detailLike = item.targetType === 'detail' || safeStr(item.detailId, 256) !== undefined;
    let parentsDead = true;
    if (detailLike && Array.isArray(item.parentRecordIds)) {
      parentsDead = item.parentRecordIds.length === 0
        || item.parentRecordIds.every((pid: any) => isRecordTargetDeleted(index, pid, guardCtx));
    }
    const evaluation = evaluateDeletion(index, originInput, guardCtx);
    const isRemoved = evaluation.action === 'block' && evaluation.state === 'committed' && parentsDead;
    if (isRemoved) removed.push(rawItem);
    else kept.push(rawItem);
  }
  let batchPrimaryHit = false;
  if (index) {
    const seen: any = new Set();
    const buckets: any[] = [];
    for (const id of bo.batchIds ?? []) {
      for (const view of index.byBatchId.get(id) ?? []) if (!seen.has(view)) { seen.add(view); buckets.push(view); }
    }
    for (const id of bo.requestIds ?? []) {
      for (const view of index.byRequestId.get(id) ?? []) if (!seen.has(view)) { seen.add(view); buckets.push(view); }
    }
    batchPrimaryHit = buckets.some((view: any) => view.cls === 'batch' && matchEntryView(view, bo));
  }
  const wholeBatch = batchPrimaryHit || (list.length > 0 && removed.length === list.length);
  const action = (wholeBatch || kept.length === 0) ? 'settled' : (removed.length > 0 ? 'rebatch' : 'allow');
  return { action, wholeBatch, batchPrimaryHit, removed, kept };
}

export function tombstoneIdForTarget(operationId: any, targetType: any, targetId: any): any {
  const op = safeStr(operationId, 160);
  const type = targetType === 'detail' ? 'detail' : (targetType === 'record' ? 'record' : undefined);
  const id = safeStr(targetId, 256);
  if (op === undefined || type === undefined || id === undefined) return undefined;
  return `tmb_n_${sha256Hex(canonicalJsonStrict({ v: 1, kind: 'target', operationId: op, targetType: type, targetId: id })).slice(0, 40)}`;
}

export function scopeTombstoneIdFor(scopeId: any, scope: any, domain: any, threadId: any): any {
  const sid = safeStr(scopeId, 160);
  const sc = scope === 'domain' || scope === 'thread' ? scope : undefined;
  const dom = normalizeDomainValue(domain);
  if (sid === undefined || sc === undefined || dom === undefined) return undefined;
  const tid = sc === 'thread' ? safeStr(threadId, 160) : undefined;
  if (sc === 'thread' && tid === undefined) return undefined;
  const input: any = { v: 1, kind: 'scope', scopeId: sid, scope: sc, domain: dom };
  if (tid !== undefined) input.threadId = tid;
  return `tmb_s_${sha256Hex(canonicalJsonStrict(input)).slice(0, 40)}`;
}

function _localResolvedSets(resolved: any): any {
  const tombstones: any = new Set();
  const targetKeys: any = new Set();
  if (resolved instanceof Set) {
    for (const v of resolved) if (typeof v === 'string') tombstones.add(v);
  } else if (Array.isArray(resolved)) {
    for (const v of resolved) if (typeof v === 'string') tombstones.add(v);
  } else if (isPlainObject(resolved)) {
    for (const field of ['tombstoneIds', 'committedTombstoneIds']) {
      if (Array.isArray(resolved[field])) for (const v of resolved[field]) if (typeof v === 'string') tombstones.add(v);
    }
    for (const field of ['targetKeys', 'committedTargetKeys']) {
      if (Array.isArray(resolved[field])) for (const v of resolved[field]) if (typeof v === 'string') targetKeys.add(v);
    }
  }
  return { tombstones, targetKeys };
}

export function pendingViewsForIntent(intent: any, resolved: any = {}): any {
  if (!isPlainObject(intent)) return [];
  if (intent.event === 'aborted' || intent.event === 'committed') return [];
  const operationId = safeStr(intent.operationId, 160);
  if (operationId === undefined) return [];
  const requestedAt = isSafeTime(intent.requestedAt) ? intent.requestedAt : undefined;
  if (requestedAt === undefined) return [];
  const { tombstones, targetKeys } = _localResolvedSets(resolved);
  const views: any[] = [];
  const base: any = {
    operationId,
    event: 'delete_intent',
    state: 'pending_intent',
    requestedAt,
    deletedAt: requestedAt,
    domain: normalizeDomainValue(intent.domain),
    threadId: safeStr(intent.threadId, 160),
  };
  if (intent.scope === 'domain' || intent.scope === 'thread') {
    const scopeId = safeStr(intent.scopeId, 160) ?? operationId;
    const tombstoneId = scopeTombstoneIdFor(scopeId, intent.scope, intent.domain, intent.threadId);
    if (tombstoneId !== undefined && !tombstones.has(tombstoneId)) {
      views.push(omitUndefinedKeys({
        ...base,
        cls: 'scope',
        scope: intent.scope,
        scopeId,
        tombstoneId,
        targetRecordIds: [],
        targetDetailIds: [],
        relatedRecordIds: [],
        batchIds: [],
        requestIds: [],
        sourceChunkIds: [],
      }));
    }
  }
  const targets = Array.isArray(intent.targets) ? intent.targets : [];
  for (const target of targets) {
    if (!isPlainObject(target)) continue;
    const targetType = target.targetType === 'detail' ? 'detail' : (target.targetType === 'record' ? 'record' : undefined);
    const targetId = safeStr(target.targetId, 256);
    if (targetType === undefined || targetId === undefined) continue;
    const tombstoneId = tombstoneIdForTarget(operationId, targetType, targetId);
    if (tombstoneId === undefined) continue;
    if (targetKeys.has(`${targetType}:${targetId}`) || tombstones.has(tombstoneId)) continue;
    const origin = normalizeOrigin(isPlainObject(target.origin) ? target.origin : {});
    const view: any = {
      ...base,
      cls: 'narrow',
      scope: targetType,
      targetType,
      tombstoneId,
      domain: origin.domain ?? base.domain,
      threadId: origin.threadId ?? base.threadId,
      clientItemId: origin.clientItemId,
      targetRecordIds: targetType === 'record' ? [targetId] : [],
      targetDetailIds: targetType === 'detail' ? [targetId] : [],
      relatedRecordIds: [],
      batchIds: origin.batchIds ?? [],
      requestIds: origin.requestIds ?? [],
      sourceChunkIds: origin.sourceChunkIds ?? [],
      contentHash: origin.contentHash,
      hashKind: origin.hashKind,
    };
    if (targetType === 'record') view.recordId = targetId;
    else view.detailId = targetId;
    views.push(omitUndefinedKeys(view));
  }
  return views;
}

function _localValidationError(message: any): any {
  const error: any = new Error(message);
  error.status = 422;
  error.httpStatus = 422;
  error.code = 'validation_failed';
  return error;
}

function _localValidateStringArray(value: any, field: any): any {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw _localValidationError(`${field} must be an array`);
  if (value.length > 100) throw _localValidationError(`${field} exceeds 100`);
  for (const entry of value) if (typeof entry !== 'string' || entry.length === 0) throw _localValidationError(`${field} entries must be non-empty strings`);
}

export function encodeCursor(offset: any): any {
  if (!isSafeTime(offset)) throw _localValidationError('offset invalid');
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: any): any {
  if (typeof cursor !== 'string' || cursor.length === 0 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw _localValidationError('cursor invalid');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw _localValidationError('cursor invalid');
  }
  if (!isPlainObject(parsed) || !isSafeTime(parsed.o)) throw _localValidationError('cursor invalid');
  return parsed.o;
}

export function filterViewsByQuery(views: any, query: any): any {
  const q = isPlainObject(query) ? query : {};
  if (q.scope !== undefined && !SCOPES.includes(q.scope)) throw _localValidationError('scope invalid');
  for (const field of ['domain', 'threadId', 'recordId', 'detailId', 'batchId', 'requestId', 'sourceChunkId']) {
    if (q[field] !== undefined && (typeof q[field] !== 'string' || q[field].length === 0)) throw _localValidationError(`${field} invalid`);
  }
  for (const field of ['recordIds', 'detailIds', 'clientItemIds', 'batchIds', 'requestIds', 'sourceChunkIds']) {
    _localValidateStringArray(q[field], field);
  }
  if (q.since !== undefined && !isSafeTime(q.since)) throw _localValidationError('since invalid');
  if (q.onlyContentHash !== undefined && q.onlyContentHash !== true && typeof q.onlyContentHash !== 'string') {
    throw _localValidationError('onlyContentHash invalid');
  }
  const list = Array.isArray(views) ? views : [];
  return list.filter((rawView: any) => {
    const view = isPlainObject(rawView) && typeof rawView.cls === 'string' ? rawView : normalizeEntryView(rawView);
    if (q.scope !== undefined && view.scope !== q.scope) return false;
    if (q.domain !== undefined && view.domain !== q.domain) return false;
    if (q.threadId !== undefined && view.threadId !== q.threadId) return false;
    if (q.recordId !== undefined && !(view.targetRecordIds ?? []).includes(q.recordId)) return false;
    if (q.detailId !== undefined && !(view.targetDetailIds ?? []).includes(q.detailId)) return false;
    if (q.batchId !== undefined && !(view.batchIds ?? []).includes(q.batchId)) return false;
    if (q.requestId !== undefined && !(view.requestIds ?? []).includes(q.requestId)) return false;
    if (q.sourceChunkId !== undefined && !(view.sourceChunkIds ?? []).includes(q.sourceChunkId)) return false;
    if (q.recordIds && !_localIntersects(q.recordIds, view.targetRecordIds ?? [])) return false;
    if (q.detailIds && !_localIntersects(q.detailIds, view.targetDetailIds ?? [])) return false;
    if (q.clientItemIds && !q.clientItemIds.includes(view.clientItemId)) return false;
    if (q.batchIds && !_localIntersects(q.batchIds, view.batchIds ?? [])) return false;
    if (q.requestIds && !_localIntersects(q.requestIds, view.requestIds ?? [])) return false;
    if (q.sourceChunkIds && !_localIntersects(q.sourceChunkIds, view.sourceChunkIds ?? [])) return false;
    if (q.since !== undefined) {
      const at = isSafeTime(view.deletedAt) ? view.deletedAt : view.requestedAt;
      if (!isSafeTime(at) || at < q.since) return false;
    }
    if (q.onlyContentHash !== undefined) {
      if (typeof view.contentHash !== 'string') return false;
      if (q.onlyContentHash !== true && view.contentHash !== q.onlyContentHash) return false;
    }
    return true;
  });
}

export function compareViews(a: any, b: any): any {
  const ad = isSafeTime(a?.deletedAt) ? a.deletedAt : 0;
  const bd = isSafeTime(b?.deletedAt) ? b.deletedAt : 0;
  if (ad !== bd) return bd - ad;
  const as = isSafeTime(a?.seq) ? a.seq : 0;
  const bs = isSafeTime(b?.seq) ? b.seq : 0;
  if (as !== bs) return bs - as;
  const tc = _localUtf8Compare(a?.tombstoneId ?? '', b?.tombstoneId ?? '');
  if (tc !== 0) return tc;
  return _localUtf8Compare(a?.state ?? '', b?.state ?? '');
}

function _localStateOut(ledgerState: any): any {
  if (ledgerState === 'incomplete' || ledgerState === 'incomplete_scope_guard') return 'incomplete_scope_guard';
  if (ledgerState === 'origin_incomplete') return 'origin_incomplete';
  if (ledgerState === 'unavailable') return 'unavailable';
  return 'healthy';
}

function _localQueryGuardCheck(q: any, c: any, stateOut: any): any {
  if (!Array.isArray(q.items) || q.items.length > 100 || q.items.some((item: any) => !isPlainObject(item))) {
    throw _localValidationError('items invalid');
  }
  if (stateOut === 'unavailable') {
    return {
      httpStatus: 503, status: 'unavailable', code: 'deletion_ledger_unavailable', mode: 'guard_check',
      ledgerState: 'unavailable', decisions: [], matches: [], committed: [], pendingIntents: [],
      blocked: true, retryable: true,
    };
  }
  const index = c.index && c.index.all ? c.index : indexViews(c.views ?? []);
  const guardCtx = { ...(isPlainObject(c.guardCtx) ? c.guardCtx : {}), ledgerState: stateOut };
  const decisions = q.items.map((item: any) => {
    const evaluation = evaluateDeletion(index, item, guardCtx);
    return {
      allow: evaluation.action === 'allow',
      code: evaluation.code ?? 'none',
      state: evaluation.state ?? evaluation.action,
    };
  });
  return {
    httpStatus: 200, status: 'ok', mode: 'guard_check', ledgerState: stateOut,
    decisions, matches: [], committed: [], pendingIntents: [],
  };
}

function _localQueryList(q: any, c: any, stateOut: any): any {
  if (q.limit !== undefined && (!isSafeInt(q.limit) || q.limit < 1)) throw _localValidationError('limit invalid');
  let limit = q.limit === undefined ? 50 : q.limit;
  if (limit > 200) limit = 200;
  let offset = 0;
  if (q.offset !== undefined) {
    if (!isSafeTime(q.offset)) throw _localValidationError('offset invalid');
    offset = q.offset;
  }
  if (q.cursor !== undefined) offset = decodeCursor(q.cursor);
  if (q.since !== undefined && !isSafeTime(q.since)) throw _localValidationError('since invalid');
  if (stateOut !== 'healthy') {
    const out: any = {
      httpStatus: 200, status: 'unavailable', mode: 'list', ledgerState: stateOut,
      matches: [], committed: [], pendingIntents: [], blocked: true, hasMore: false, nextOffset: null, nextCursor: null,
    };
    if (stateOut === 'unavailable') out.code = 'deletion_ledger_unavailable';
    if (q.onlyContentHash !== undefined) out.contentHashCandidates = [];
    return out;
  }
  const allViews = Array.isArray(c.views) ? c.views.map((v: any) => (isPlainObject(v) && typeof v.cls === 'string' ? v : normalizeEntryView(v))) : [];
  const filtered = filterViewsByQuery(allViews, q).slice().sort(compareViews);
  const pendingFromViews = filtered.filter((view: any) => view.state === 'pending_intent');
  const committedAll = filtered.filter((view: any) => view.state !== 'pending_intent');
  const pendingExtra = Array.isArray(c.pendingIntents)
    ? c.pendingIntents.map((v: any) => (isPlainObject(v) && typeof v.cls === 'string' ? v : normalizeEntryView(v)))
    : [];
  const seenPending = new Set(pendingFromViews.map((v: any) => `${v.operationId ?? ''}|${v.tombstoneId ?? ''}`));
  const pendingIntents = [
    ...pendingFromViews,
    ...pendingExtra.filter((v: any) => !seenPending.has(`${v.operationId ?? ''}|${v.tombstoneId ?? ''}`)),
  ];
  const base: any = {
    httpStatus: 200, status: 'ok', mode: 'list', ledgerState: 'healthy',
    pendingIntents,
  };
  if (q.onlyContentHash !== undefined) {
    return {
      ...base, matches: [], committed: [], contentHashCandidates: committedAll,
      hasMore: false, nextOffset: null, nextCursor: null,
    };
  }
  const page = committedAll.slice(offset, offset + limit);
  const hasMore = offset + limit < committedAll.length;
  return {
    ...base,
    matches: page,
    committed: page,
    hasMore,
    nextOffset: hasMore ? offset + limit : null,
    nextCursor: hasMore ? encodeCursor(offset + limit) : null,
  };
}

export function queryDeletionService(query: any, ctx: any = {}): any {
  const q = isPlainObject(query) ? query : {};
  const c = isPlainObject(ctx) ? ctx : {};
  const rawState = typeof c.ledgerState === 'string' ? c.ledgerState : 'healthy';
  const stateOut = _localStateOut(rawState);
  if (Object.prototype.hasOwnProperty.call(q, 'items')) return _localQueryGuardCheck(q, c, stateOut);
  return _localQueryList(q, c, stateOut);
}

export function validateWindowObservation(obs: any, expectedEpoch: any): any {
  const fields: any[] = [
    'nonTerminalBatch', 'activeOutbox', 'activeStagingRefs', 'inFlightWrites', 'reconcileQueue',
    'activeOrUnreclaimedPins', 'knownPeerCount', 'unclosedPeerCount', 'daemonEpoch',
  ];
  if (!isPlainObject(obs)) return { ok: false, blockedReason: 'observation_invalid', blockingFields: [] };
  for (const field of fields) {
    if (!isSafeTime(obs[field])) return { ok: false, blockedReason: 'observation_invalid', blockingFields: [] };
  }
  if (expectedEpoch !== undefined && (!isSafeTime(expectedEpoch) || obs.daemonEpoch !== expectedEpoch)) {
    return { ok: false, blockedReason: 'epoch_mismatch', blockingFields: [] };
  }
  const blocking: any[] = [
    'nonTerminalBatch', 'activeOutbox', 'activeStagingRefs', 'inFlightWrites', 'reconcileQueue',
    'activeOrUnreclaimedPins', 'unclosedPeerCount',
  ];
  const blockingFields = blocking.filter((field: any) => obs[field] > 0);
  if (blockingFields.length > 0) return { ok: false, blockedReason: 'window_open', blockingFields };
  return { ok: true, blockedReason: null, blockingFields: [] };
}

export function isB1AttestationPayload(payload: any): any {
  if (!isPlainObject(payload)) return false;
  if (payload.evidenceVersion === 1) return true;
  return isPlainObject(payload.provenance) && payload.provenance.evidenceVersion === 1;
}

export function maxClock(a: any, b: any): any {
  const out: any = {};
  for (const [label, value] of ([['a', a], ['b', b]] as any[])) {
    if (value === null || value === undefined) continue;
    if (!isPlainObject(value)) throw Object.assign(new Error(`maxClock invalid (${label})`), { code: 'deletion_ledger_unavailable' });
    for (const key of Object.keys(value)) {
      if (key.length === 0 || !isSafeTime(value[key])) {
        throw Object.assign(new Error(`maxClock invalid component (${label}:${key})`), { code: 'deletion_ledger_unavailable' });
      }
    }
  }
  const merge = (src: any) => {
    if (!isPlainObject(src)) return;
    for (const key of Object.keys(src)) {
      const cur = out[key];
      out[key] = cur === undefined || src[key] > cur ? src[key] : cur;
    }
  };
  merge(a);
  merge(b);
  return out;
}

export function isPlainClock(value: any): any {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key.length === 0 || key === 'legacy') return false;
    if (!isSafeTime(value[key])) return false;
  }
  return true;
}

export function scopeWatermarkCoversEvent(state: any, event: any): any {
  if (!isPlainObject(state) || !isPlainObject(event)) return false;
  const wm = isPlainObject(state.scopeGuardWatermark) ? state.scopeGuardWatermark : state;
  const domain = normalizeDomainValue(event.namespace);
  const clock = event.vectorClock;
  if (!domain || !isPlainObject(clock)) return false;
  const keys = Object.keys(clock);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key.length === 0 || !isSafeTime(clock[key])) return false;
  }
  const domainWm = isPlainObject(wm) && isPlainObject(wm[domain]) ? wm[domain] : null;
  if (!domainWm) return false;
  for (const key of keys) {
    if (!isSafeTime(domainWm[key]) || domainWm[key] < clock[key]) return false;
  }
  return true;
}

export function encodeMalScopeItem(domain: any, data: any, event: any): any {
  const d = isPlainObject(data) ? data : {};
  const raw = isPlainObject(d.deletionScopeV1) ? d.deletionScopeV1 : null;
  let scope = 'domain';
  let threadId;
  if (raw && raw.scope === 'thread' && safeStr(raw.threadId, 160) !== undefined) {
    scope = 'thread';
    threadId = raw.threadId;
  }
  const deletedAt = isSafeTime(d.deletionTime) ? d.deletionTime : 0;
  const ev = isPlainObject(event) ? event : {};
  let evKey = safeStr(ev.id, 256);
  if (evKey === undefined) {
    evKey = sha256Hex(JSON.stringify({
      author: ev.author ?? null,
      namespace: domain,
      nodeId: d.nodeId ?? null,
      deletionTime: d.deletionTime ?? null,
    }));
  }
  const obj = omitUndefinedKeys({ domain, scope, threadId, deletedAt, ev: evKey });
  return `malscope:${canonicalJsonStrict(obj)}`;
}

export function parseMalScopeItem(id: any): any {
  if (typeof id !== 'string' || !id.startsWith('malscope:')) return null;
  let obj;
  try {
    obj = JSON.parse(id.slice('malscope:'.length));
  } catch {
    return null;
  }
  if (!isPlainObject(obj)) return null;
  const allowed = new Set(['domain', 'scope', 'threadId', 'deletedAt', 'ev']);
  if (Object.keys(obj).some((k: any) => !allowed.has(k))) return null;
  if (safeStr(obj.domain, 256) === undefined || safeStr(obj.ev, 256) === undefined) return null;
  if (!isSafeTime(obj.deletedAt)) return null;
  if (obj.scope === 'thread') {
    if (safeStr(obj.threadId, 160) === undefined) return null;
  } else if (obj.scope === 'domain') {
    if (obj.threadId !== undefined) return null;
  } else {
    return null;
  }
  return omitUndefinedKeys({ domain: obj.domain, scope: obj.scope, threadId: obj.threadId, deletedAt: obj.deletedAt, ev: obj.ev });
}

export function encodeV1ScopePlaceholder(scope: any, domain: any, threadId: any, deletedAt: any): any {
  const sc = scope === 'domain' || scope === 'thread' ? scope : undefined;
  const dom = normalizeDomainValue(domain);
  if (sc === undefined || dom === undefined || !isSafeTime(deletedAt)) return null;
  const obj: any = { scope: sc, domain: dom };
  if (sc === 'thread') {
    if (safeStr(threadId, 160) === undefined) return null;
    obj.threadId = threadId;
  } else if (threadId !== undefined) {
    return null;
  }
  obj.deletedAt = deletedAt;
  return `v1scope:${canonicalJsonStrict(obj)}`;
}

export function parseV1ScopePlaceholder(id: any): any {
  if (typeof id !== 'string' || !id.startsWith('v1scope:')) return null;
  let obj;
  try {
    obj = JSON.parse(id.slice('v1scope:'.length));
  } catch {
    return null;
  }
  if (!isPlainObject(obj)) return null;
  const allowed = new Set(['scope', 'domain', 'threadId', 'deletedAt']);
  if (Object.keys(obj).some((k: any) => !allowed.has(k))) return null;
  if (obj.scope !== 'domain' && obj.scope !== 'thread') return null;
  if (normalizeDomainValue(obj.domain) === undefined || !isSafeTime(obj.deletedAt)) return null;
  if (obj.scope === 'thread') {
    if (safeStr(obj.threadId, 160) === undefined) return null;
  } else if (obj.threadId !== undefined) {
    return null;
  }
  return omitUndefinedKeys({ scope: obj.scope, domain: obj.domain, threadId: obj.threadId, deletedAt: obj.deletedAt });
}

function _localRangeCovers(marker: any, validScope: any, deletionTime: any): any {
  if (!isPlainObject(marker) || !isPlainObject(validScope) || validScope.v !== 1) return false;
  if (validScope.domain !== marker.domain || validScope.scope !== marker.scope) return false;
  if (marker.scope === 'thread' && validScope.threadId !== marker.threadId) return false;
  return isSafeTime(deletionTime) && deletionTime >= marker.deletedAt;
}

export function scopeEvidenceCoversV1Placeholder(placeholderId: any, validScopeObj: any, deletionTime: any): any {
  const p = parseV1ScopePlaceholder(placeholderId);
  if (p === null) return false;
  return _localRangeCovers(p, validScopeObj, deletionTime);
}

export function encodeScopeLossItem(domain: any, scope: any, threadId: any, scopeId: any, deletedAt: any): any {
  const dom = normalizeDomainValue(domain);
  if (dom === undefined || !isSafeTime(deletedAt)) return null;
  const sc = scope === 'domain' || scope === 'thread' ? scope : 'domain';
  const sid = safeStr(scopeId, 256) ?? 'unknown';
  const obj: any = { domain: dom, scope: sc, scopeId: sid, deletedAt };
  if (sc === 'thread' && safeStr(threadId, 160) !== undefined) obj.threadId = threadId;
  return `sclost:${canonicalJsonStrict(obj)}`;
}

export function parseScopeLossItem(id: any): any {
  if (typeof id !== 'string' || !id.startsWith('sclost:')) return null;
  let obj;
  try {
    obj = JSON.parse(id.slice('sclost:'.length));
  } catch {
    return null;
  }
  if (!isPlainObject(obj)) return null;
  const allowed = new Set(['domain', 'scope', 'threadId', 'scopeId', 'deletedAt']);
  if (Object.keys(obj).some((k: any) => !allowed.has(k))) return null;
  if (normalizeDomainValue(obj.domain) === undefined || !isSafeTime(obj.deletedAt)) return null;
  if (safeStr(obj.scopeId, 256) === undefined) return null;
  if (obj.scope !== 'domain' && obj.scope !== 'thread') return null;
  if (obj.scope === 'thread' && safeStr(obj.threadId, 160) === undefined) return null;
  if (obj.scope === 'domain' && obj.threadId !== undefined) return null;
  return omitUndefinedKeys({ domain: obj.domain, scope: obj.scope, threadId: obj.threadId, scopeId: obj.scopeId, deletedAt: obj.deletedAt });
}

export function deriveRealClockForDomain(domain: any, namespaceClocksByDomain: any, markedClockByDomain: any, signedNodeDeletedEvents: any, verifyEventFn: any): any {
  const dom = normalizeDomainValue(domain);
  if (dom === undefined) return {};
  const candidates: any[] = [
    isPlainObject(namespaceClocksByDomain) ? namespaceClocksByDomain[dom] : undefined,
    isPlainObject(markedClockByDomain) ? markedClockByDomain[dom] : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const merged = maxClock(candidate, undefined);
    if (Object.prototype.hasOwnProperty.call(merged, 'legacy')) continue;
    if (Object.keys(merged).length > 0) return merged;
  }
  if (typeof verifyEventFn !== 'function') {
    throw Object.assign(new Error('verifyEventFn must be a function'), { code: 'deletion_ledger_unavailable' });
  }
  let acc: any = {};
  const events = Array.isArray(signedNodeDeletedEvents) ? signedNodeDeletedEvents : [];
  for (const event of events) {
    if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
    const vr = verifyEventFn(event);
    if (vr !== true && vr !== false) {
      throw Object.assign(new Error('verifyEventFn must return boolean synchronously'), { code: 'deletion_ledger_unavailable' });
    }
    if (vr !== true) continue;
    if (event.namespace !== dom) continue;
    const vc = event.vectorClock;
    if (!isPlainObject(vc)) continue;
    if (Object.prototype.hasOwnProperty.call(vc, 'legacy')) continue;
    acc = maxClock(acc, vc);
  }
  return acc;
}

export function computeDeletionRequireClock(tombstoneClock: any, eventClock: any, fallbackNamespaceClock: any): any {
  let out = maxClock(tombstoneClock, eventClock);
  if (Object.keys(out).length === 0 && isPlainObject(fallbackNamespaceClock)
    && !Object.prototype.hasOwnProperty.call(fallbackNamespaceClock, 'legacy')) {
    out = maxClock(out, fallbackNamespaceClock);
  }
  return out;
}

export function traceMetadataAdditiveMirror(mirror: any, nodeId: any, verifyEventFn: any, eventsById: any): any {
  if (!isPlainObject(mirror)) return { present: false, traceable: false };
  const ids = mirror.evidenceEventIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 16) return { present: true, traceable: false };
  if (ids.some((id: any) => safeStr(id, 128) === undefined)) return { present: true, traceable: false };
  const stripped: any = { ...mirror };
  delete stripped.evidenceEventIds;
  let strippedCanonical;
  try {
    strippedCanonical = canonicalJsonStrict(stripped);
  } catch {
    return { present: true, traceable: false };
  }
  let verifiedById = eventsById;
  if (!(eventsById instanceof Map)) {
    if (typeof verifyEventFn !== 'function') return { present: true, traceable: false };
    verifiedById = new Map();
    for (const id of ids) {
      const event = isPlainObject(eventsById) ? eventsById[id] : undefined;
      if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
      const vr = verifyEventFn(event);
      if (vr !== true && vr !== false) {
        throw Object.assign(new Error('verifyEventFn must return boolean synchronously'), { code: 'deletion_ledger_unavailable' });
      }
      if (vr === true) verifiedById.set(id, event);
    }
  }
  for (const id of ids) {
    const event = verifiedById.get(id);
    if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
    if (!isPlainObject(event.data) || event.data.nodeId !== nodeId) continue;
    for (const key of ['deletionOriginV1', 'deletionScopeV1']) {
      if (!isPlainObject(event.data[key])) continue;
      try {
        if (canonicalJsonStrict(event.data[key]) === strippedCanonical) return { present: true, traceable: true, kind: key };
      } catch { /* ignore */ }
    }
  }
  return { present: true, traceable: false };
}
