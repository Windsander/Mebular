// Memory Runtime sidecar 本地层：staging / Trace / cache / detail cache / outbox。
//
// 这些都是本机过程数据，可重建、非权威；删除不影响已沉降到忆云的记忆。
// staging/Trace 复用现有 RuntimeLocalStore，但 root 固定为 `<home>/memory-runtime`，
// 不再使用 MCP daemon 的 `<home>/runtime`。
//
// outbox 是有界重试队列：一项 = 一个 capability 写请求 + 幂等键；
// 满时停止接收新写（outbox_full），不丢已有项。cache 是通用有界 TTL 缓存。

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  RuntimeLocalStore,
  type RuntimeLocalCleanupResult,
} from '../runtime/local-store.js';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from './atomic-json.js';
import type { SidecarPaths } from './config.js';
import type { LifecycleGate } from './lifecycle-gate.js';
import {
  OUTBOX_FAILURE_HISTORY_MAX,
  OUTBOX_LINEAGE_LOCKS_DIR,
  OUTBOX_LOCKS_DIR,
  OUTBOX_MAX_GENERATION,
  OUTBOX_READER_LEASE_MS,
  OUTBOX_READERS_DIR,
  OUTBOX_REPLACED_DIR,
  OUTBOX_ROTATION_ARM_FILE,
  OUTBOX_ROTATION_ARM_TTL_MS,
  OUTBOX_ROTATION_LOCK_FILE,
  OUTBOX_ROTATION_LOCK_LEASE_MS,
  OUTBOX_ROTATION_RECLAIM_FILE,
  OUTBOX_ROTATION_RECLAIM_LEASE_MS,
  isExecutableOutboxState,
  isRotationIntent,
  lineageLockName,
  outboxBodyHash,
  type OutboxAmbiguity,
  type OutboxReaderHeartbeat,
  type OutboxRotationArm,
  type OutboxRotationIntent,
  type OutboxRotationLockRecord,
  type OutboxRotationReclaimGuard,
  type OutboxState,
} from './outbox-rotation.js';
import { redactText } from './text.js';
import type { RawChunk } from '../runtime/types.js';

const OUTBOX_ITEM_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const LINEAGE_LOCK_WAIT_MS = 1_000;
export const OUTBOX_MAX_QUEUE_MS = 30 * DAY_MS;
export const OUTBOX_DEAD_RETENTION_DAYS = 30;
export const OUTBOX_REPLAY_LEASE_MS = 60_000;
export const LOCAL_MAINTENANCE_INTERVAL_MS = 60_000;
const SENSITIVE_FIELD_RE = /^(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|credential|private[-_]?key)$/i;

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
  | 'recovery_blocked';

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

function isReplacementIntent(value: unknown): value is OutboxReplacementIntent<OutboxItem> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const intent = value as Partial<OutboxReplacementIntent<OutboxItem>>;
  return intent.version === 1
    && intent.accepted === true
    && intent.reason === 'permanent_mixed'
    && typeof intent.parentId === 'string'
    && typeof intent.lineageRootId === 'string'
    && typeof intent.generation === 'number'
    && typeof intent.childBodyHash === 'string'
    && typeof intent.childRequestId === 'string'
    && typeof intent.error === 'string'
    && intent.failure !== undefined
    && intent.child !== undefined;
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
  /** possibleCommit 粘滞闩：按 lineage 阻断 rotation/purge/requeue/reset-lineage。 */
  ambiguousUnresolved?: OutboxAmbiguity;
  /** C1 rotation durability intent；accepted:false 的 intent 永不执行。 */
  rotationIntent?: OutboxRotationIntent<OutboxItem>;
  /** C1.1 permanent-mixed replacement durability intent；parent 先退休再写 child。 */
  replacementIntent?: OutboxReplacementIntent<OutboxItem>;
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
    /** record clientItemId → 实际支撑它的 staging/message 证据。 */
    evidence?: Record<string, { stagingChunkIds: string[]; messageIds: string[] }>;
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
    /** CLI 人工 rebuild/rotate/requeue 审计。 */
    manualRebuild?: boolean;
    rebuiltAt?: number;
    manualExpectedRevision?: number;
    manualRotation?: boolean;
    manualRotationRevive?: boolean;
    manualRotationRevivedAt?: number;
    manualRequeue?: boolean;
    requeuedAt?: number;
  };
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

interface StoredFinalizeMarker {
  version: 1;
  id: string;
  outcome: OutboxReplayCompletion;
  attempts: number;
  at: number;
  item: OutboxItem;
}

interface StoredRevivalIntent {
  version: 1;
  id: string;
  createdAt: number;
  lineageRootId: string;
  kind?: 'revival' | 'reenqueue';
  originalDead: OutboxItem;
  revived: OutboxItem;
}

function revivalIntentOf(value: unknown): StoredRevivalIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const intent = value as Partial<StoredRevivalIntent>;
  return intent.version === 1
    && typeof intent.id === 'string'
    && typeof intent.createdAt === 'number'
    && typeof intent.lineageRootId === 'string'
    && (intent.kind === undefined || intent.kind === 'revival' || intent.kind === 'reenqueue')
    && isOutboxItem(intent.originalDead)
    && isOutboxItem(intent.revived)
    ? intent as StoredRevivalIntent
    : null;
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

/** 创建 sidecar 本地目录（全部 0700）。 */
export async function ensureSidecarDirectories(paths: SidecarPaths): Promise<void> {
  await Promise.all([
    ensurePrivateDir(paths.dataDir),
    ensurePrivateDir(paths.policyDir),
    ensurePrivateDir(paths.stagingDir),
    ensurePrivateDir(paths.cacheDir),
    ensurePrivateDir(paths.detailCacheDir),
    ensurePrivateDir(paths.outboxDir),
    ensurePrivateDir(paths.outboxDeadDir),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_REPLACED_DIR)),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_READERS_DIR)),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_LOCKS_DIR)),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_LINEAGE_LOCKS_DIR)),
    ensurePrivateDir(paths.logsDir),
    ensurePrivateDir(paths.tmpDir),
    ensurePrivateDir(paths.modelsDir),
  ]);
}

function itemBytes(item: unknown): number {
  return Buffer.byteLength(JSON.stringify(item), 'utf8');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sameEnqueueDefinition(existing: OutboxItem, input: OutboxEnqueueInput, id: string): boolean {
  const endpoint = input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`;
  return existing.id === id
    && existing.requestId === (input.requestId ?? id)
    && existing.endpoint === endpoint
    && existing.method === (input.method ?? 'POST')
    && stableJson(existing.body) === stableJson(minimizeOutboxValue(input.body));
}

function cliRotationRequestId(source: OutboxItem, expectedRevision: number, body: Record<string, unknown>): string {
  const base = { ...body };
  delete base.requestId;
  return `req_${sha256Hex(`${source.requestId}\u0000${expectedRevision}\u0000${JSON.stringify(base)}`).slice(0, 40)}`;
}

/** 只用于内部 outbox 定义对账；键序不同但语义相同的 JSON 必须判等。 */
function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`);
  return `{${entries.join(',')}}`;
}

/**
 * outbox 的最后持久化边界：保留重放所需结构，但脱敏所有字符串并覆盖显式机密字段。
 * 认证材料本应只在 Authorization 头中；若调用方误放进 body，也绝不落盘。
 */
function minimizeOutboxValue(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key && SENSITIVE_FIELD_RE.test(key)) return '[redacted]';
    return redactText(value).text;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => minimizeOutboxValue(entry));
  const out: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (entryValue !== undefined) out[entryKey] = minimizeOutboxValue(entryValue, entryKey);
  }
  return out;
}

function mergeCommitted(
  existing: OutboxCommitted | undefined,
  update: OutboxCommitted | undefined,
): OutboxCommitted | undefined {
  if (!update) return existing;
  const mergeList = (
    current: OutboxCommittedObject[] | undefined,
    next: OutboxCommittedObject[] | undefined,
  ): OutboxCommittedObject[] | undefined => {
    if (!next || next.length === 0) return current;
    const merged = new Map<string, OutboxCommittedObject>();
    for (const entry of current ?? []) merged.set(`${entry.kind ?? ''}\u0000${entry.id}`, { ...entry });
    for (const entry of next) {
      const key = `${entry.kind ?? ''}\u0000${entry.id}`;
      merged.set(key, { ...merged.get(key), ...entry });
    }
    return [...merged.values()];
  };
  return {
    ...(existing?.records || update.records ? { records: mergeList(existing?.records, update.records) } : {}),
    ...(existing?.details || update.details ? { details: mergeList(existing?.details, update.details) } : {}),
    ...(existing?.objects || update.objects ? { objects: mergeList(existing?.objects, update.objects) } : {}),
  };
}

function mergeDetailFailures(
  existing: OutboxDetailFailure[] | undefined,
  update: readonly OutboxDetailFailure[] | undefined,
): OutboxDetailFailure[] | undefined {
  if (!update || update.length === 0) return existing;
  const merged = new Map<string, OutboxDetailFailure>();
  for (const failure of [...(existing ?? []), ...update]) {
    if (typeof failure.code !== 'string' || failure.code.length === 0) continue;
    merged.set(`${failure.code}\u0000${failure.retryable}`, {
      code: failure.code,
      retryable: failure.retryable === true,
    });
  }
  return [...merged.values()];
}

function finalizeSnapshot(source: OutboxItem): OutboxItem {
  return {
    version: 1,
    id: source.id,
    requestId: source.requestId,
    endpoint: source.endpoint,
    method: source.method,
    body: {},
    createdAt: source.createdAt,
    attempts: source.attempts,
    lastAttemptAt: source.lastAttemptAt,
    lastError: source.lastError,
    ...(source.lastFailure ? { lastFailure: minimizeOutboxValue(source.lastFailure) as OutboxItem['lastFailure'] } : {}),
    ...(source.failureStage ? { failureStage: source.failureStage } : {}),
    ...(source.meta ? { meta: minimizeOutboxValue(source.meta) as OutboxItem['meta'] } : {}),
    ...(source.committed
      ? { committed: minimizeOutboxValue(source.committed) as OutboxItem['committed'] }
      : {}),
    ...(source.detailUnknown !== undefined ? { detailUnknown: source.detailUnknown } : {}),
    ...(source.detailFailures
      ? { detailFailures: minimizeOutboxValue(source.detailFailures) as OutboxItem['detailFailures'] }
      : {}),
    ...(source.lineageRootId ? { lineageRootId: source.lineageRootId } : {}),
    ...(source.generation !== undefined ? { generation: source.generation } : {}),
    ...(source.splitDepth !== undefined ? { splitDepth: source.splitDepth } : {}),
    ...(source.parentId !== undefined ? { parentId: source.parentId } : {}),
    ...(source.replacedBy ? { replacedBy: source.replacedBy } : {}),
    ...(source.state ? { state: source.state } : {}),
    ...(source.ambiguousUnresolved
      ? { ambiguousUnresolved: minimizeOutboxValue(source.ambiguousUnresolved) as OutboxItem['ambiguousUnresolved'] }
      : {}),
    ...(source.replayLeaseOwner ? { replayLeaseOwner: source.replayLeaseOwner } : {}),
  };
}

function isOutboxItem(value: unknown): value is OutboxItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<OutboxItem>;
  return item.version === 1
    && typeof item.id === 'string'
    && typeof item.requestId === 'string'
    && typeof item.endpoint === 'string'
    && (item.method === 'GET' || item.method === 'POST')
    && typeof item.createdAt === 'number'
    && typeof item.attempts === 'number';
}

/** 进程启动时间近似值：用于识别 PID 复用，不依赖平台命令。 */
const PROCESS_START_TIME = Math.floor(Date.now() - process.uptime() * 1000);

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 当前进程启动时间的可比容差；ps 精度与 Date.now()-uptime 近似值不会完全相等。 */
const PROCESS_START_TOLERANCE_MS = 5_000;

/**
 * 取得指定 PID 的启动时间。当前进程直接使用本进程近似值；其他进程用 POSIX
 * `ps -o lstart=` 探测。Windows/探测失败返回 null：此时绝不因 lease 过期回收活进程。
 */
function processStartTimeOf(pid: number): number | null {
  if (pid === process.pid) return PROCESS_START_TIME;
  if (process.platform === 'win32') return null;
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1_000,
    }).trim();
    if (output.length === 0) return null;
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * PID 存活且 processStartTime 匹配才是同一 reader/holder。lease 不参与身份判定：
 * 过期 heartbeat 只说明漏发，不能把仍活着的进程当作已停止；lease 只用于清理已死 PID。
 */
function processIdentityLive(pid: number, recordedStartTime: number): boolean {
  if (!pidAlive(pid)) return false;
  const actual = processStartTimeOf(pid);
  if (actual === null) return true;
  return Math.abs(actual - recordedStartTime) <= PROCESS_START_TOLERANCE_MS;
}

function isAmbiguousItem(item: OutboxItem | null | undefined): boolean {
  if (!item) return false;
  return item.ambiguousUnresolved?.possibleCommit === true
    || item.lastFailure?.possibleCommit === true;
}

function ambiguityOfFailure(failure: OutboxFailureView | undefined, at: number): OutboxAmbiguity | null {
  if (!failure?.possibleCommit) return null;
  return {
    code: failure.code,
    at: failure.at ?? at,
    possibleCommit: true,
  };
}

interface NormalizedLineageValue {
  generation: number;
  splitDepth: number;
  lineageRootId: string;
  createdAt: number;
}

interface LineageNormalizationResult {
  values: Map<string, NormalizedLineageValue>;
  resetRootIds: Set<string>;
  error?: string;
}

/**
 * 按真实 lineage edge 重算 generation/splitDepth：
 * - meta.replacementOf / parent dead + replacementOf -> splitDepth+1
 * - replacedBy -> generation+1
 * 旧 generation 不参与推导；无法判定 edge 类型/链断裂时整条 lineage fail closed。
 */
function normalizeLineageMembers(members: readonly OutboxItem[]): LineageNormalizationResult {
  const byId = new Map(members.map((member) => [member.id, member]));
  const parentOf = new Map<string, { id: string; kind: 'rotation' | 'replacement' } | null>();
  const resetRootIds = new Set<string>();
  let error: string | undefined;

  for (const member of members) {
    if (typeof member.meta?.lineageResetAt === 'number'
      && (member.parentId === null || member.parentId === undefined)) {
      // 只承认真正的 reset 节点（parentId==null）；后代继承的 reset 字段不可绕过 generation cap。
      resetRootIds.add(member.id);
      parentOf.set(member.id, null);
      continue;
    }
    const candidates = new Map<string, Set<'rotation' | 'replacement'>>();
    const add = (parentId: string, kind: 'rotation' | 'replacement'): void => {
      const kinds = candidates.get(parentId) ?? new Set();
      kinds.add(kind);
      candidates.set(parentId, kinds);
    };
    if (typeof member.parentId === 'string') {
      if (!byId.has(member.parentId)) {
        error = `lineage chain broken：${member.id} parentId=${member.parentId} 不存在`;
      } else {
        // parentId 单独出现时，由 replacementOf / replacedBy 决定边类型。
        candidates.set(member.parentId, candidates.get(member.parentId) ?? new Set());
      }
    }
    if (typeof member.meta?.replacementOf === 'string') {
      if (!byId.has(member.meta.replacementOf)) {
        error = `lineage chain broken：${member.id} replacementOf=${member.meta.replacementOf} 不存在`;
      } else {
        add(member.meta.replacementOf, 'replacement');
      }
    }
    for (const parent of members) {
      if (parent.replacedBy !== member.id) continue;
      if (!byId.has(parent.id)) {
        error = `lineage chain broken：${member.id} replacedBy parent=${parent.id} 不存在`;
      } else {
        add(parent.id, 'rotation');
      }
    }
    if (candidates.size > 1) {
      error = `lineage chain ambiguous：${member.id} 有多个 parent`;
      parentOf.set(member.id, null);
      continue;
    }
    if (candidates.size === 0) {
      parentOf.set(member.id, null);
      continue;
    }
    const [parentId, kinds] = [...candidates.entries()][0]!;
    if (kinds.size > 1) {
      error = `lineage edge ambiguous：${member.id} 同时像 rotation 与 replacement`;
      parentOf.set(member.id, null);
      continue;
    }
    const kind = kinds.size === 1 ? [...kinds][0]! : null;
    if (kind === null) {
      error = `lineage edge undecidable：${member.id} parentId=${parentId} 缺少 replacementOf/replacedBy`;
      parentOf.set(member.id, null);
      continue;
    }
    parentOf.set(member.id, { id: parentId, kind });
  }

  const children = new Map<string, string[]>();
  for (const [childId, parent] of parentOf) {
    if (!parent) continue;
    const list = children.get(parent.id) ?? [];
    list.push(childId);
    children.set(parent.id, list);
  }
  const roots = [...parentOf.entries()].filter(([, parent]) => parent === null).map(([id]) => id);
  if (roots.length === 0) {
    error = 'lineage 没有 root（可能存在环）';
  }
  const resetRoots = roots.filter((id) => typeof byId.get(id)?.meta?.lineageResetAt === 'number');
  if (roots.length > 1 && resetRoots.length === 0) {
    error = 'lineage 存在多个 root（链断裂或混合 lineage）';
  }

  const values = new Map<string, NormalizedLineageValue>();
  const queue: Array<{
    id: string;
    generation: number;
    splitDepth: number;
    lineageRootId: string;
    createdAt: number;
  }> = [];
  for (const rootId of roots) {
    const root = byId.get(rootId)!;
    const reset = resetRootIds.has(rootId);
    queue.push({
      id: rootId,
      // root 没有入边：保留既有正 generation（exhausted/reset 审计）与 splitDepth；
      // 有真实边的子节点完全按 edge 重算，不信任旧 generation。
      generation: reset ? 0
        : typeof root.generation === 'number' && root.generation >= 0
          ? root.generation
          : 0,
      splitDepth: typeof root.splitDepth === 'number' && root.splitDepth >= 0
        ? root.splitDepth
        : 0,
      lineageRootId: rootId,
      createdAt: root.createdAt,
    });
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (values.has(current.id)) {
      error = `lineage 节点存在多父/环：${current.id}`;
      continue;
    }
    values.set(current.id, {
      generation: current.generation,
      splitDepth: current.splitDepth,
      lineageRootId: current.lineageRootId,
      createdAt: current.createdAt,
    });
    for (const childId of children.get(current.id) ?? []) {
      const edge = parentOf.get(childId);
      if (!edge) continue;
      const child = byId.get(childId)!;
      queue.push({
        id: childId,
        generation: current.generation + (edge.kind === 'rotation' ? 1 : 0),
        splitDepth: current.splitDepth + (edge.kind === 'replacement' ? 1 : 0),
        lineageRootId: current.lineageRootId,
        // 真实 58cb child 与 parent 同 createdAt；自动 replacement edge 归一化为严格递增，
        // 兼容旧 comparator 与 C1.1 tuple 复用校验。
        createdAt: edge.kind === 'replacement'
          ? Math.max(child.createdAt, current.createdAt + 1)
          : child.createdAt,
      });
    }
  }
  if (values.size !== members.length) {
    error ??= `lineage 存在不可达/孤立节点：${[...byId.keys()].filter((id) => !values.has(id)).join(',')}`;
  }
  return { values, resetRootIds, ...(error ? { error } : {}) };
}

function hasLegacyLineageMetadata(members: readonly OutboxItem[]): boolean {
  const byId = new Map(members.map((member) => [member.id, member]));
  return members.some((member) => (
    !(Number.isInteger(member.splitDepth) && (member.splitDepth as number) >= 0)
    || typeof member.meta?.lineageNormalizationError === 'string'
    || (typeof member.meta?.lineageResetAt === 'number'
      && member.parentId !== null && member.parentId !== undefined)
    || (typeof member.meta?.replacementOf === 'string'
      && byId.get(member.meta.replacementOf)?.createdAt !== undefined
      && member.createdAt <= byId.get(member.meta.replacementOf)!.createdAt)
  ));
}

export interface ProjectedOutboxLineage {
  generation: number;
  splitDepth: number;
  lineageRootId?: string;
  createdAt?: number;
  normalizationError?: string;
}

/**
 * 只读投影：doctor/list/diagnostics 用它显示 legacy lineage 的推导值，但不写盘。
 * 持久化迁移只允许走 BoundedOutbox.normalizeLineages（mutation + lineage lock）。
 */
export function projectOutboxLineages(
  items: readonly OutboxItem[],
): Map<string, ProjectedOutboxLineage> {
  const projection = new Map<string, ProjectedOutboxLineage>();
  for (const item of items) {
    projection.set(item.id, {
      generation: Number.isInteger(item.generation) && (item.generation as number) >= 0
        ? item.generation as number : 0,
      splitDepth: Number.isInteger(item.splitDepth) && (item.splitDepth as number) >= 0
        ? item.splitDepth as number : 0,
      lineageRootId: typeof item.lineageRootId === 'string' && item.lineageRootId.length > 0
        ? item.lineageRootId : item.id,
      createdAt: item.createdAt,
      ...(typeof item.meta?.lineageNormalizationError === 'string'
        ? { normalizationError: item.meta.lineageNormalizationError } : {}),
    });
  }
  if (items.length === 0) return projection;
  const effectiveItems = [...items];
  const byId = new Map(effectiveItems.map((item) => [item.id, item]));
  const idCounts = new Map<string, number>();
  for (const item of effectiveItems) idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
  const duplicates = new Set([...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id));

  const rootParent = new Map<string, string>();
  for (const item of effectiveItems) rootParent.set(item.id, item.id);
  const find = (id: string): string => {
    let current = id;
    while (rootParent.get(current) !== current) current = rootParent.get(current)!;
    return current;
  };
  const union = (left: string, right: string): void => {
    const l = find(left);
    const r = find(right);
    if (l !== r) rootParent.set(r, l);
  };
  for (const item of effectiveItems) {
    const links = [
      typeof item.parentId === 'string' ? item.parentId : null,
      typeof item.meta?.replacementOf === 'string' ? item.meta.replacementOf : null,
      typeof item.replacedBy === 'string' ? item.replacedBy : null,
      ...effectiveItems.filter((candidate) => candidate.replacedBy === item.id).map((candidate) => candidate.id),
    ];
    for (const link of links) {
      if (link && byId.has(link)) union(item.id, link);
    }
  }
  const components = new Map<string, OutboxItem[]>();
  for (const item of effectiveItems) {
    const key = find(item.id);
    const group = components.get(key) ?? [];
    group.push(item);
    components.set(key, group);
  }
  for (const members of components.values()) {
    if (members.some((member) => duplicates.has(member.id))) {
      for (const member of members) {
        projection.set(member.id, {
          ...projection.get(member.id)!,
          normalizationError: 'lineage id 同时存在于多个状态目录，拒绝跨状态覆盖',
        });
      }
      continue;
    }
    if (!hasLegacyLineageMetadata(members)) continue;
    const result = normalizeLineageMembers(members);
    for (const member of members) {
      if (result.error) {
        projection.set(member.id, {
          ...projection.get(member.id)!,
          normalizationError: result.error,
        });
      } else {
        const value = result.values.get(member.id);
        if (value) {
          projection.set(member.id, {
            generation: value.generation,
            splitDepth: value.splitDepth,
            lineageRootId: value.lineageRootId,
            createdAt: value.createdAt,
          });
        }
      }
    }
  }
  return projection;
}

function appendFailureHistory(
  item: OutboxItem,
  failure: OutboxFailureView | undefined,
): OutboxFailureView[] | undefined {
  if (!failure) return item.failures;
  const entry = minimizeOutboxValue({
    ...failure,
    code: redactText(failure.code).text.slice(0, 128),
    ...(failure.message ? { message: redactText(failure.message).text.slice(0, 256) } : {}),
  }) as OutboxFailureView;
  return [...(item.failures ?? []), entry].slice(-OUTBOX_FAILURE_HISTORY_MAX);
}

function lockRecordOf(value: unknown): OutboxRotationLockRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Partial<OutboxRotationLockRecord>;
  return record.version === 1
    && typeof record.owner === 'string'
    && typeof record.pid === 'number'
    && typeof record.processStartTime === 'number'
    && typeof record.acquiredAt === 'number'
    && typeof record.leaseUntil === 'number'
    && typeof record.heartbeatAt === 'number'
    && (record.kind === 'mutation' || record.kind === 'lineage')
    ? record as OutboxRotationLockRecord
    : null;
}

function reclaimGuardOf(value: unknown): OutboxRotationReclaimGuard | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const guard = value as Partial<OutboxRotationReclaimGuard>;
  return guard.version === 1
    && typeof guard.owner === 'string'
    && typeof guard.pid === 'number'
    && typeof guard.processStartTime === 'number'
    && typeof guard.acquiredAt === 'number'
    && typeof guard.leaseUntil === 'number'
    && typeof guard.heartbeatAt === 'number'
    ? guard as OutboxRotationReclaimGuard
    : null;
}

function sameLockIdentity(left: OutboxRotationLockRecord | null, right: OutboxRotationLockRecord | null): boolean {
  if (!left || !right) return left === right;
  return left.owner === right.owner
    && left.pid === right.pid
    && left.processStartTime === right.processStartTime
    && left.acquiredAt === right.acquiredAt
    && left.kind === right.kind
    && left.lineageRootId === right.lineageRootId;
}

function sameReclaimGuard(left: OutboxRotationReclaimGuard, right: OutboxRotationReclaimGuard): boolean {
  return left.owner === right.owner
    && left.pid === right.pid
    && left.processStartTime === right.processStartTime
    && left.acquiredAt === right.acquiredAt;
}

function armRecordOf(value: unknown): OutboxRotationArm | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const arm = value as Partial<OutboxRotationArm>;
  if (!(arm.version === 1
    && typeof arm.armedAt === 'number'
    && typeof arm.expiresAt === 'number'
    && arm.readersStopped === true)) return null;
  return {
    version: 1,
    // 旧 arm 文件无 id/generation：用稳定派生值兼容；新 heartbeat 绑定当前 arm。
    id: typeof arm.id === 'string' && arm.id.length > 0
      ? arm.id : `arm_legacy_${arm.armedAt}_${arm.expiresAt}`,
    generation: Number.isInteger(arm.generation) && (arm.generation as number) >= 0
      ? arm.generation as number : 0,
    armedAt: arm.armedAt,
    expiresAt: arm.expiresAt,
    readersStopped: true,
  };
}

function isBoundReadOnlyHeartbeat(
  reader: OutboxReaderHeartbeat,
  arm: OutboxRotationArm | null,
): boolean {
  return reader.version === 'C1'
    && reader.readOnly === true
    && arm !== null
    && reader.armId === arm.id
    && reader.armGeneration === arm.generation
    && reader.armExpiresAt === arm.expiresAt;
}

function heartbeatOf(value: unknown): OutboxReaderHeartbeat | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const heartbeat = value as Partial<OutboxReaderHeartbeat>;
  return typeof heartbeat.version === 'string'
    && typeof heartbeat.instanceId === 'string'
    && typeof heartbeat.pid === 'number'
    && typeof heartbeat.processStartTime === 'number'
    && typeof heartbeat.startedAt === 'number'
    && typeof heartbeat.heartbeatAt === 'number'
    && typeof heartbeat.leaseUntil === 'number'
    ? { ...heartbeat, readOnly: heartbeat.readOnly === true } as OutboxReaderHeartbeat
    : null;
}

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
  readonly revivalIntentRoot: string;
  private readonly hostLockPaths: string[];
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
    this.hostLockPaths = hostLockPaths;
  }

  /** 启动/重启 recovery 因并发 rotation mutation lock 尚未完成：fail-closed 执行/写入 gate。 */
  get recoveryBlocked(): boolean {
    return this.recoveryBlockedFlag;
  }

  setRecoveryBlocked(blocked: boolean): void {
    this.recoveryBlockedFlag = blocked;
  }

  /** drain/dormant 期间任何会改写出站队列的动作都必须停止。 */
  private lifecycleWorkOpen(): boolean {
    return !this.lifecycle || this.lifecycle.acceptsWork();
  }

  /** 同一 lease generation 才能写 dead/删除/修改 attempts；跨 drain/resume 的旧 attempt 只能 skipped。 */
  private lifecycleAllows(item?: OutboxItem): boolean {
    const gate = this.lifecycle;
    if (!gate) return true;
    if (!gate.acceptsWork()) return false;
    if (item && typeof item.replayLeaseGeneration === 'number'
      && item.replayLeaseGeneration !== gate.generation()) return false;
    return true;
  }

  async init(): Promise<void> {
    await ensurePrivateDir(this.root);
    await ensurePrivateDir(this.deadRoot);
    await ensurePrivateDir(this.reconcileRoot);
    await ensurePrivateDir(this.replacementPendingRoot);
    await ensurePrivateDir(this.revivalIntentRoot);
    await ensurePrivateDir(this.replacedRoot);
    await ensurePrivateDir(this.readersRoot);
    await ensurePrivateDir(this.locksRoot);
    await ensurePrivateDir(join(this.root, OUTBOX_LINEAGE_LOCKS_DIR));
  }

  private pathFor(id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(this.root, `${id}.json`);
  }

  private deadPathFor(id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(this.deadRoot, `${id}.json`);
  }

  private replacedPathFor(id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(this.replacedRoot, `${id}.json`);
  }

  private replacementPendingPathFor(id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(this.replacementPendingRoot, `${id}.json`);
  }

  private revivalIntentPathFor(id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(this.revivalIntentRoot, `${id}.json`);
  }

  private reenqueueAsidePathFor(id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    // 非 .json 后缀：readRawItems/deadStats/旧 reader 均不可见。
    return join(this.deadRoot, `${id}.reenqueue-aside`);
  }

  private readerPathFor(instanceId: string): string {
    if (!OUTBOX_ITEM_RE.test(instanceId)) {
      throw new LocalLayerError('invalid_outbox_item', 'reader instanceId 格式非法');
    }
    return join(this.readersRoot, `${instanceId}.json`);
  }

  private rotationArmPath(): string {
    return join(this.root, OUTBOX_ROTATION_ARM_FILE);
  }

  private rotationLockPath(): string {
    return join(this.root, OUTBOX_ROTATION_LOCK_FILE);
  }

  private lineageLockPath(lineageRootId: string): string {
    return join(this.root, OUTBOX_LINEAGE_LOCKS_DIR, lineageLockName(lineageRootId));
  }

  private async readRawItems(root = this.root): Promise<OutboxItem[]> {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const items: OutboxItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const item = await readJsonFile<OutboxItem>(join(root, entry.name));
      if (isOutboxItem(item)) items.push(item);
    }
    items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items;
  }

  private async readReplacedItems(): Promise<OutboxItem[]> {
    return this.readRawItems(this.replacedRoot);
  }

  /**
   * C1.1 legacy 数据归一化：旧 replaceWithRetryChild 把 generation 当拆批计数，
   * 这里按 replacementOf/replacedBy 的真实 edge 重算 generation/splitDepth。
   * 幂等；active/dead/replaced 全部覆盖；无法判定的 lineage 写 fail-closed marker。
   */
  async normalizeLineages({ now = this.now() }: { now?: number } = {}): Promise<{
    normalized: number;
    blocked: number;
    errors: Array<{ lineageRootId: string; error: string }>;
  }> {
    return this.exclusive(async () => {
      // 不在只读诊断路径上 init/创建目录：outbox root 不存在视为无 legacy 数据。
      const entries = await readdir(this.root).catch(() => null);
      if (entries === null) return { normalized: 0, blocked: 0, errors: [] };
      const owner = `normalize_${randomUUID()}`;
      // mutation lock 串行 rotation/CLI normalize；并发 normalize 有界等待后重读快照。
      const deadline = Date.now() + LINEAGE_LOCK_WAIT_MS;
      for (;;) {
        try {
          await this.acquireRotationLock(this.rotationLockPath(), 'mutation', owner, now);
          break;
        } catch (error) {
          if (!(error instanceof LocalLayerError) || error.code !== 'rotation_lock_held'
            || Date.now() >= deadline) throw error;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 20);
            timer.unref?.();
          });
        }
      }
      try {
        return await this.normalizeLineagesUnlocked(now);
      } finally {
        await this.releaseRotationLock(this.rotationLockPath(), owner);
      }
    });
  }

  private async normalizeLineagesUnlocked(now: number): Promise<{
    normalized: number;
    blocked: number;
    errors: Array<{ lineageRootId: string; error: string }>;
  }> {
    const active = await this.readRawItems(this.root);
    const dead = await this.readRawItems(this.deadRoot);
    const replaced = await this.readRawItems(this.replacedRoot);
    const all = [...active, ...dead, ...replaced];
    const paths = new Map<OutboxItem, string>();
    for (const item of active) paths.set(item, this.pathFor(item.id));
    for (const item of dead) paths.set(item, this.deadPathFor(item.id));
    for (const item of replaced) paths.set(item, this.replacedPathFor(item.id));
    const idCounts = new Map<string, number>();
    for (const item of all) idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
    const duplicateIds = new Set([...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id));

    const byId = new Map(all.map((item) => [item.id, item]));
    // 按真实 lineage 链接做连通分量（不信任 lineageRootId）；无链接的项各自成组。
    const parent = new Map<string, string>();
    for (const item of all) parent.set(item.id, item.id);
    const find = (id: string): string => {
      let current = id;
      while (parent.get(current) !== current) current = parent.get(current)!;
      let cursor = id;
      while (parent.get(cursor) !== cursor) {
        const next = parent.get(cursor)!;
        parent.set(cursor, current);
        cursor = next;
      }
      return current;
    };
    const union = (left: string, right: string): void => {
      const rootLeft = find(left);
      const rootRight = find(right);
      if (rootLeft !== rootRight) parent.set(rootRight, rootLeft);
    };
    for (const item of all) {
      const links = [
        typeof item.parentId === 'string' ? item.parentId : null,
        typeof item.meta?.replacementOf === 'string' ? item.meta.replacementOf : null,
        typeof item.replacedBy === 'string' ? item.replacedBy : null,
        ...all.filter((candidate) => candidate.replacedBy === item.id).map((candidate) => candidate.id),
      ];
      for (const link of links) {
        if (link && byId.has(link)) union(item.id, link);
      }
    }
    const components = new Map<string, OutboxItem[]>();
    for (const item of all) {
      const key = find(item.id);
      const group = components.get(key) ?? [];
      group.push(item);
      components.set(key, group);
    }

    let normalized = 0;
    let blocked = 0;
    let allApplied = true;
    const errors: Array<{ lineageRootId: string; error: string }> = [];
    for (const members of components.values()) {
      const hasDuplicateIds = members.some((member) => duplicateIds.has(member.id));
      if (!hasDuplicateIds && !hasLegacyLineageMetadata(members)) continue;
      const result: LineageNormalizationResult = hasDuplicateIds
        ? {
          values: new Map(),
          resetRootIds: new Set(),
          error: 'lineage id 同时存在于多个状态目录，拒绝跨状态覆盖',
        }
        : normalizeLineageMembers(members);
      const firstValue = result.values.get(members[0]?.id ?? '');
      const lineageRootId = result.error
        ? (members[0]?.lineageRootId ?? members[0]?.id ?? 'unknown')
        : (firstValue?.lineageRootId
          ?? members[0]?.lineageRootId
          ?? members[0]?.id
          ?? 'unknown');
      const lineageOwner = `normalize_lineage_${randomUUID()}`;
      const lockRoots = new Set<string>([lineageRootId]);
      for (const member of members) {
        lockRoots.add(member.lineageRootId ?? member.id);
        const value = result.values.get(member.id);
        if (value) lockRoots.add(value.lineageRootId);
      }
      try {
        await this.withLineageLocks([...lockRoots], lineageOwner, now, async () => {
          if (result.error) {
            blocked += 1;
            errors.push({ lineageRootId, error: result.error });
          }
          for (const member of members) {
            const path = paths.get(member);
            if (!path) continue;
            // 双锁内重新读取当前路径/身份/定义；缺失或定义已变绝不写回，lease/owner 等并发字段保留。
            const current = await readJsonFile<OutboxItem>(path);
            if (!isOutboxItem(current) || current.id !== member.id) continue;
            if (!this.sameNormalizationMemberDefinition(current, member)) continue;
            const desired = result.error ? null : result.values.get(member.id) ?? null;
            const meta = { ...(current.meta ?? {}) };
            if (result.error) {
              meta.lineageNormalizationError = result.error.slice(0, 256);
            } else {
              delete meta.lineageNormalizationError;
              if (!result.resetRootIds.has(current.id)) {
                delete meta.lineageResetAt;
                delete meta.lineageResetFromGeneration;
              }
            }
            const next: OutboxItem = {
              ...current,
              ...(desired
                ? {
                  lineageRootId: desired.lineageRootId,
                  generation: desired.generation,
                  splitDepth: desired.splitDepth,
                  createdAt: desired.createdAt,
                }
                : {}),
            };
            if (desired && !result.error) {
              const root = desired.lineageRootId;
              if (isRotationIntent(next.rotationIntent) && isOutboxItem(next.rotationIntent.child)) {
                const childGeneration = desired.generation + 1;
                next.rotationIntent = {
                  ...next.rotationIntent,
                  generation: childGeneration,
                  child: {
                    ...next.rotationIntent.child,
                    lineageRootId: root,
                    parentId: next.id,
                    generation: childGeneration,
                    splitDepth: desired.splitDepth,
                  },
                };
              }
              if (isReplacementIntent(next.replacementIntent) && isOutboxItem(next.replacementIntent.child)) {
                const childGeneration = desired.generation;
                const childSplitDepth = desired.splitDepth + 1;
                next.replacementIntent = {
                  ...next.replacementIntent,
                  generation: childGeneration,
                  lineageRootId: root,
                  child: {
                    ...next.replacementIntent.child,
                    lineageRootId: root,
                    parentId: next.id,
                    generation: childGeneration,
                    splitDepth: childSplitDepth,
                  },
                };
              }
            }
            if (Object.keys(meta).length > 0) next.meta = meta;
            else delete next.meta;
            const changed = next.generation !== current.generation
              || next.splitDepth !== current.splitDepth
              || next.lineageRootId !== current.lineageRootId
              || next.createdAt !== current.createdAt
              || JSON.stringify(next.meta ?? {}) !== JSON.stringify(current.meta ?? {})
              || JSON.stringify(next.rotationIntent ?? null) !== JSON.stringify(current.rotationIntent ?? null)
              || JSON.stringify(next.replacementIntent ?? null) !== JSON.stringify(current.replacementIntent ?? null);
            if (!changed) continue;
            await writeJsonAtomic(path, next);
            normalized += 1;
          }
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          allApplied = false;
          blocked += 1;
          errors.push({ lineageRootId, error: 'rotation_lock_held' });
          continue;
        }
        throw error;
      }
    }
    if (allApplied) this.lineagesNormalized = true;
    return { normalized, blocked, errors };
  }

  private assertNormalizationApplied(report: {
    errors: Array<{ lineageRootId: string; error: string }>;
  }): void {
    if (!report.errors || report.errors.length === 0) return;
    const first = report.errors[0]!.error;
    if (first === 'rotation_lock_held') {
      throw new LocalLayerError(
        'rotation_lock_held',
        'outbox lineage normalize 被并发 lineage lock 阻塞，拒绝继续执行',
      );
    }
    throw new LocalLayerError(
      'lineage_normalization_blocked',
      `outbox lineage normalize 未完成（${first}），拒绝继续执行`,
    );
  }

  private async readItemAnywhere(id: string): Promise<OutboxItem | null> {
    for (const path of [this.pathFor(id), this.deadPathFor(id), this.replacedPathFor(id)]) {
      const item = await readJsonFile<OutboxItem>(path);
      if (isOutboxItem(item)) return item;
    }
    return null;
  }

  private deadlineOf(item: OutboxItem): number {
    const createdDeadline = item.createdAt + OUTBOX_MAX_QUEUE_MS;
    return typeof item.expiresAt === 'number' && item.expiresAt > 0
      ? Math.min(createdDeadline, item.expiresAt)
      : createdDeadline;
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private hasExecutionFence(item: OutboxItem): boolean {
    return isRotationIntent(item.rotationIntent)
      || isReplacementIntent(item.replacementIntent)
      || typeof item.meta?.lineageNormalizationError === 'string';
  }

  private isNonExecutableItem(item: OutboxItem): boolean {
    return !isExecutableOutboxState(item.state)
      || Boolean(item.replacedBy)
      || this.hasExecutionFence(item);
  }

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
  ): Promise<T> {
    if (this.recoveryBlockedFlag) return fallback;
    const initial = await readJsonFile<OutboxItem>(this.pathFor(id));
    if (!isOutboxItem(initial) || this.isNonExecutableItem(initial)) {
      return fallback;
    }
    const lineageRootId = initial.lineageRootId ?? initial.id;
    const lineageOwner = `active_write_${randomUUID()}`;
    try {
      return await this.withLineageLock(lineageRootId, lineageOwner, now, async () => {
        const current = await readJsonFile<OutboxItem>(this.pathFor(id));
        if (!isOutboxItem(current) || this.isNonExecutableItem(current)) {
          return fallback;
        }
        return operation(current, this.pathFor(id));
      });
    } catch (error) {
      if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return fallback;
      throw error;
    }
  }

  private async readItems(limit?: number): Promise<OutboxItem[]> {
    const items = (await this.readRawItems(this.root))
      .filter((item) => !this.isNonExecutableItem(item));
    return limit !== undefined ? items.slice(0, Math.max(0, limit)) : items;
  }

  private async statsUnlocked(): Promise<OutboxStats> {
    const items = await this.readItems();
    let bytes = 0;
    let oldestAt: number | null = null;
    for (const item of items) {
      bytes += itemBytes(item);
      if (oldestAt === null || item.createdAt < oldestAt) oldestAt = item.createdAt;
    }
    return { items: items.length, bytes, oldestAt };
  }

  async enqueue(input: OutboxEnqueueInput): Promise<OutboxEnqueueResult> {
    return this.exclusive(async () => {
      if (this.recoveryBlockedFlag) {
        throw new LocalLayerError('recovery_blocked', 'outbox recovery 尚未完成：拒绝新增/写入');
      }
      // mode_mismatch/drain 后绝不新增 outbox 项。
      if (!this.lifecycleWorkOpen()) {
        throw new LocalLayerError('lifecycle_blocked', 'Memory Runtime 已休眠：拒绝新增 outbox');
      }
      await this.init();
      const id = input.id ?? input.requestId ?? `ob_${randomUUID()}`;
      if (!OUTBOX_ITEM_RE.test(id)) {
        throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
      }
      const now = this.now();
      const mutationOwner = `enqueue_mut_${randomUUID()}`;
      await this.acquireRotationLock(this.rotationLockPath(), 'mutation', mutationOwner, now);
      try {
        const preActive = await readJsonFile<OutboxItem>(this.pathFor(id));
        const preDead = await readJsonFile<OutboxItem>(this.deadPathFor(id));
        const preReplaced = await readJsonFile<OutboxItem>(this.replacedPathFor(id));
        const prePending = await readJsonFile<OutboxItem>(this.replacementPendingPathFor(id));
        const prePendingItems = await this.readRawItems(this.replacementPendingRoot);
        const preIntent = revivalIntentOf(await readJsonFile<unknown>(this.revivalIntentPathFor(id)));
        const pendingChildParent = prePendingItems.find((entry) => (
          isReplacementIntent(entry.replacementIntent)
          && isOutboxItem(entry.replacementIntent.child)
          && entry.replacementIntent.child.id === id
        ));
        const candidate = [
          preActive, preDead, preReplaced, prePending,
          preIntent?.originalDead, preIntent?.revived,
        ].find((entry): entry is OutboxItem => isOutboxItem(entry))
          ?? pendingChildParent
          ?? null;
        const lineageRootId = candidate
          ? (candidate.lineageRootId ?? candidate.id)
          : id;
        const lineageOwner = `enqueue_lineage_${randomUUID()}`;
        return await this.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          const path = this.pathFor(id);
          const deadPath = this.deadPathFor(id);
          const replacedPath = this.replacedPathFor(id);
          const pendingPath = this.replacementPendingPathFor(id);
          const intentPath = this.revivalIntentPathFor(id);

          // 先收口本 id 的 durable enqueue 遗留 intent，再统一检查跨状态冲突。
          const existingIntent = revivalIntentOf(await readJsonFile<unknown>(intentPath));
          if (existingIntent) {
            if ((existingIntent.kind ?? 'revival') === 'reenqueue') {
              await this.recoverReenqueueIntent(intentPath, existingIntent);
            } else {
              throw new LocalLayerError('outbox_conflict', 'outbox id 存在 pending revival intent，拒绝同 ID 入队');
            }
          }

          const pendingItems = await this.readRawItems(this.replacementPendingRoot);
          const pendingHit = isOutboxItem(await readJsonFile<OutboxItem>(pendingPath))
            || pendingItems.some((entry) => entry.id === id
              || (isReplacementIntent(entry.replacementIntent)
                && isOutboxItem(entry.replacementIntent.child)
                && entry.replacementIntent.child.id === id));
          if (pendingHit) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 处于 pending replacement，拒绝同 ID 入队');
          }
          const replacedExisting = await readJsonFile<OutboxItem>(replacedPath);
          if (isOutboxItem(replacedExisting)) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 已存在于 replaced，拒绝重建父项');
          }
          const active = await readJsonFile<OutboxItem>(path);
          const deadExisting = await readJsonFile<OutboxItem>(deadPath);
          if (isOutboxItem(active) && isOutboxItem(deadExisting)) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 同时存在于 active 与 dead，拒绝重复/覆盖');
          }
          const all = [
            ...await this.readRawItems(this.root),
            ...await this.readRawItems(this.deadRoot),
            ...await this.readRawItems(this.replacedRoot),
            ...pendingItems,
          ];
          const hasLineageReference = all.some((entry) => entry.id !== id && (
            entry.parentId === id
            || entry.meta?.replacementOf === id
            || entry.replacedBy === id
            || (typeof entry.lineageRootId === 'string' && entry.lineageRootId === id)
          ));
          if (hasLineageReference) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 属于已存在 lineage，拒绝重建父项/leaf');
          }
          const assertDeadReenqueueAllowed = (candidateDead: OutboxItem): void => {
            const hasLineageHistory = Boolean(
              (candidateDead.lineageRootId && candidateDead.lineageRootId !== id)
              || candidateDead.parentId
              || candidateDead.replacedBy
              || (typeof candidateDead.generation === 'number' && candidateDead.generation > 0)
              || (typeof candidateDead.splitDepth === 'number' && candidateDead.splitDepth > 0)
              || candidateDead.rotationIntent
              || candidateDead.replacementIntent
              || candidateDead.error === 'rebuild_generation_exhausted',
            );
            if (hasLineageHistory) {
              throw new LocalLayerError('outbox_conflict', 'outbox id 属于已退休 lineage，拒绝重建父项');
            }
          };

          let clearSimpleDead = false;
          let originalDeadForReenqueue: OutboxItem | null = null;
          if (isOutboxItem(deadExisting)) {
            assertDeadReenqueueAllowed(deadExisting);
            clearSimpleDead = true;
            originalDeadForReenqueue = deadExisting;
          }
          if (isOutboxItem(active)) {
            if (this.isNonExecutableItem(active)) {
              throw new LocalLayerError('outbox_conflict', 'outbox id 处于 pending/intent/blocked 状态，拒绝同 ID 入队');
            }
            if (this.deadlineOf(active) > now) {
              if (!sameEnqueueDefinition(active, input, id)) {
                throw new LocalLayerError('outbox_conflict', 'outbox id 已存在但 request/body 定义不一致');
              }
              return { item: active, duplicate: true };
            }
            // 过期 active：此前已确认无 dead/replaced/pending 冲突；dead-letter 后同样走原子
            // intent 重入队，不让 active+dead 重复或覆盖既有 dead audit。
            if (isOutboxItem(deadExisting)) {
              throw new LocalLayerError('outbox_conflict', 'outbox id 同时存在于 active 与 dead，拒绝过期覆盖');
            }
            if (!await this.deadLetterUnlocked(active, 'retention_expired')) {
              throw new LocalLayerError('outbox_conflict', '过期 outbox 项状态已变化，拒绝重建');
            }
            const freshDead = await readJsonFile<OutboxItem>(deadPath);
            if (!isOutboxItem(freshDead)) {
              throw new LocalLayerError('outbox_conflict', '过期 dead-letter 未落盘，拒绝重建');
            }
            assertDeadReenqueueAllowed(freshDead);
            clearSimpleDead = true;
            originalDeadForReenqueue = freshDead;
          }

          const createdAt = input.createdAt ?? now;
          const item: OutboxItem = {
            version: 1,
            id,
            requestId: input.requestId ?? id,
            endpoint: input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`,
            method: input.method ?? 'POST',
            body: minimizeOutboxValue(input.body),
            createdAt,
            expiresAt: Math.min(
              createdAt + OUTBOX_MAX_QUEUE_MS,
              typeof input.expiresAt === 'number' && input.expiresAt > 0
                ? input.expiresAt
                : Number.POSITIVE_INFINITY,
            ),
            attempts: 0,
            lastAttemptAt: null,
            lastError: null,
            lineageRootId: id,
            generation: 0,
            splitDepth: 0,
            parentId: null,
            state: 'active',
            ...(input.meta ? { meta: minimizeOutboxValue(input.meta) as OutboxItem['meta'] } : {}),
          };

          let bytes: number;
          try {
            bytes = itemBytes(item);
          } catch {
            throw new LocalLayerError('invalid_outbox_item', 'outbox 请求体不可序列化');
          }
          const stats = await this.statsUnlocked();
          if (stats.items + 1 > this.maxItems || stats.bytes + bytes > this.maxBytes) {
            throw new LocalLayerError('outbox_full', 'outbox 已满，停止接收新写');
          }

          if (clearSimpleDead && originalDeadForReenqueue) {
            await this.activateFromDeadWithIntent({
              id,
              revived: item,
              originalDead: originalDeadForReenqueue,
              now,
            });
            return { item, duplicate: false };
          }

          try {
            await writeJsonAtomic(path, item);
          } catch (error) {
            throw new LocalLayerError(
              'storage_full',
              `outbox 写入失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
            );
          }
          return { item, duplicate: false };
        });
      } finally {
        await this.releaseRotationLock(this.rotationLockPath(), mutationOwner);
      }
    });
  }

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
  ): Promise<OutboxReplacementResult> {
    const now = options.now ?? this.now();
    return this.exclusive(async () => {
      if (this.recoveryBlockedFlag) return { outcome: 'skipped', child: null, duplicate: false };
      await this.init();
      const mutationOwner = `replace_mut_${randomUUID()}`;
      try {
        await this.acquireRotationLock(this.rotationLockPath(), 'mutation', mutationOwner, now);
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          return { outcome: 'skipped', child: null, duplicate: false };
        }
        throw error;
      }
      try {
        if (!this.lineagesNormalized) {
          const report = await this.normalizeLineagesUnlocked(now);
          this.assertNormalizationApplied(report);
        }
        const initial = await readJsonFile<OutboxItem>(this.pathFor(id));
        if (!isOutboxItem(initial) || !isExecutableOutboxState(initial.state)
          || initial.replacedBy || isReplacementIntent(initial.replacementIntent)
          || isRotationIntent(initial.rotationIntent) || !this.lifecycleAllows(initial)) {
          return { outcome: 'skipped', child: null, duplicate: false };
        }
        const lineageRootId = initial.lineageRootId ?? initial.id;
        const lineageOwner = `replace_${randomUUID()}`;
        try {
          return await this.withLineageLock(
            lineageRootId,
            lineageOwner,
            now,
            async () => this.replaceWithRetryChildLocked(id, input, options),
          );
        } catch (error) {
          // rotation 持 lineage：replacement 让位，不重建/退休 parent。
          if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
            return { outcome: 'skipped', child: null, duplicate: false };
          }
          throw error;
        }
      } finally {
        await this.releaseRotationLock(this.rotationLockPath(), mutationOwner);
      }
    });
  }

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
  ): Promise<OutboxReplacementResult> {
      const parentPath = this.pathFor(id);
      const parent = await readJsonFile<OutboxItem>(parentPath);
      if (!isOutboxItem(parent) || !isExecutableOutboxState(parent.state)
        || parent.replacedBy || !this.lifecycleAllows(parent)) {
        return { outcome: 'skipped', child: null, duplicate: false };
      }
      if (owner !== undefined && (parent.replayLeaseOwner !== owner
        || typeof parent.replayLeaseUntil !== 'number' || parent.replayLeaseUntil <= now)) {
        return { outcome: 'skipped', child: null, duplicate: false };
      }
      // body-change replacement 与 rotation 共用同一 lineage 粘滞闩；祖先在 dead/replaced 也要查。
      await this.assertLineageUnambiguous(parent);

      const childId = input.id ?? input.requestId ?? `ob_${randomUUID()}`;
      if (!OUTBOX_ITEM_RE.test(childId) || childId === id) {
        throw new LocalLayerError('invalid_outbox_item', 'retry child id 格式非法或与原项相同');
      }
      const requestedCreatedAt = input.createdAt ?? parent.createdAt;
      // 旧 comparator 同 generation 会按 createdAt 保留较新项：自动 child 必须严格更新，
      // 同时 expiresAt 保持原计算基准，不因 +1ms 延长 queue TTL。
      const createdAt = Math.max(parent.createdAt + 1, requestedCreatedAt);
      const child: OutboxItem = {
        version: 1,
        id: childId,
        requestId: input.requestId ?? childId,
        endpoint: input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`,
        method: input.method ?? 'POST',
        body: minimizeOutboxValue(input.body),
        createdAt,
        expiresAt: Math.min(
          requestedCreatedAt + OUTBOX_MAX_QUEUE_MS,
          typeof input.expiresAt === 'number' && input.expiresAt > 0
            ? input.expiresAt
            : Number.POSITIVE_INFINITY,
        ),
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        lineageRootId: parent.lineageRootId ?? parent.id,
        // 自动拆批不是 rotation：generation 保持父项代数，只用 splitDepth 记录拆批深度。
        generation: parent.generation ?? 0,
        splitDepth: (parent.splitDepth ?? 0) + 1,
        parentId: id,
        state: 'active',
        meta: (() => {
          const meta = minimizeOutboxValue({
            ...(input.meta ?? {}),
            replacementOf: id,
          }) as NonNullable<OutboxItem['meta']>;
          delete meta.lineageResetAt;
          delete meta.lineageResetFromGeneration;
          return meta;
        })(),
      };
      const sameDefinition = (entry: OutboxItem): boolean => entry.requestId === child.requestId
        && entry.endpoint === child.endpoint && entry.method === child.method
        && stableJson(entry.body) === stableJson(child.body)
        && outboxBodyHash(entry.body) === outboxBodyHash(child.body);
      const sameLineageTuple = (entry: OutboxItem, state: 'active' | 'dead'): boolean => (
        entry.id === child.id
        && entry.lineageRootId === child.lineageRootId
        && entry.parentId === child.parentId
        && entry.generation === child.generation
        && entry.splitDepth === child.splitDepth
        && entry.meta?.replacementOf === id
        && entry.state === state
        && entry.createdAt === child.createdAt
        && entry.expiresAt === child.expiresAt
      );
      const conflict = (message: string): never => {
        throw new LocalLayerError('outbox_conflict', message);
      };

      const childPath = this.pathFor(childId);
      const existing = await readJsonFile<OutboxItem>(childPath);
      if (isOutboxItem(existing)) {
        // 活动 child 只有 lineage tuple 与定义完全一致时才属于崩溃恢复幂等复用。
        if (!sameDefinition(existing) || !sameLineageTuple(existing, 'active')) {
          conflict('retry child 与当前 parent 的定义或 lineage 不一致');
        }
        if (this.deadlineOf(existing) <= now) {
          conflict('retry child 已过期；原项保持 retry，不改写真实 permanent code');
        }
        if (!await this.deadLetterUnlocked(parent, error, failure)) {
          return { outcome: 'skipped', child: existing, duplicate: true };
        }
        return { outcome: 'dead', child: existing, duplicate: true };
      }
      const existingDead = await readJsonFile<OutboxItem>(this.deadPathFor(childId));
      if (isOutboxItem(existingDead)) {
        if (!sameDefinition(existingDead)) conflict('retry child dead 项与当前请求定义不一致');
        if (existingDead.meta?.replacementOf === id) {
          if (!sameLineageTuple(existingDead, 'dead')) {
            conflict('retry child dead 项与当前 parent 的 lineage tuple 不一致');
          }
          // 同 parent 的 dead child 是明确终态：parent 以独立 code dead，绝不冒领/覆盖 child。
          const terminalFailure: OutboxFailureView = {
            code: 'retry_child_dead',
            message: 'retry child 已进入 dead；原 permanent 项终止且不重排全批',
            at: now,
            retryable: false,
            disposition: 'permanent',
            stage: 'settle',
            details: { replacementCause: error },
          };
          if (!await this.deadLetterUnlocked(parent, 'retry_child_dead', terminalFailure)) {
            return { outcome: 'skipped', child: existingDead, duplicate: true };
          }
          return { outcome: 'dead', child: existingDead, duplicate: true, failure: terminalFailure };
        }
        // 无关旧 dead 不是复用：允许同定义的新 parent 写入新的 active child，保留旧 dead 审计。
      }

      let bytes: number;
      try {
        bytes = itemBytes(child);
      } catch {
        throw new LocalLayerError('invalid_outbox_item', 'retry child 请求体不可序列化');
      }
      const remaining = (await this.readItems()).filter((entry) => entry.id !== id && entry.id !== childId);
      const remainingBytes = remaining.reduce((total, entry) => total + itemBytes(entry), 0);
      if (remaining.length + 1 > this.maxItems || remainingBytes + bytes > this.maxBytes) {
        throw new LocalLayerError('outbox_full', 'outbox 无法容纳 retry child；原项保持活动');
      }

      // parent-first durability intent：先让 parent 离开 active root，再写 child，
      // 任何崩溃阶段 active root 至多一个可执行 leaf；recovery 可幂等完成。
      const intent: OutboxReplacementIntent<OutboxItem> = {
        version: 1,
        accepted: true,
        reason: 'permanent_mixed',
        createdAt: now,
        ...(owner !== undefined ? { owner } : {}),
        parentId: id,
        lineageRootId: child.lineageRootId ?? id,
        generation: child.generation ?? 0,
        child,
        childBodyHash: outboxBodyHash(child.body),
        childRequestId: child.requestId,
        error,
        failure,
      };
      await this.replacementFault?.('before-intent');
      const parentWithIntent: OutboxItem = { ...parent, state: 'pending', replacementIntent: intent };
      await writeJsonAtomic(parentPath, parentWithIntent);
      await this.replacementFault?.('intent-prepared');

      const pendingPath = this.replacementPendingPathFor(id);
      await ensurePrivateDir(this.replacementPendingRoot);
      try {
        await this.replacementIoFault?.('rename-parent');
        await rename(parentPath, pendingPath);
      } catch (renameError) {
        // rename 失败：先恢复 active parent（无 intent），成功后才清理可能存在的 pending。
        try {
          await this.replacementIoFault?.('restore-parent');
          await writeJsonAtomic(parentPath, parent);
        } catch (restoreError) {
          const code = (restoreError as NodeJS.ErrnoException)?.code ?? (renameError as NodeJS.ErrnoException)?.code ?? 'storage_error';
          throw new LocalLayerError(
            'storage_full',
            `replacement parent restore 失败（${code}）：保留 pending/intent 待恢复`,
          );
        }
        const pendingExists = await readJsonFile<OutboxItem>(pendingPath);
        if (isOutboxItem(pendingExists)) {
          try {
            await this.replacementIoFault?.('clear-pending');
            await rm(pendingPath, { force: true });
          } catch (clearError) {
            await this.removeExecutablePath(parentPath).catch(() => undefined);
            throw new LocalLayerError(
              'storage_full',
              `replacement pending 清理失败（${(clearError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 pending 待恢复`,
            );
          }
        }
        throw renameError;
      }
      await this.replacementFault?.('parent-retired');

      let childWritten = false;
      try {
        await this.replacementIoFault?.('child-write');
        await writeJsonAtomic(childPath, child);
        childWritten = true;
      } catch (writeError) {
        // 非崩溃失败：先恢复 parent 成功后再清理 child/pending；恢复失败保留 pending/child 供恢复。
        try {
          await this.rollbackReplacementToParent({
            parentPath,
            parent,
            pendingPath,
            childPath,
            childWritten: false,
          });
        } catch (rollbackError) {
          if (rollbackError instanceof LocalLayerError) throw rollbackError;
          throw new LocalLayerError(
            'storage_full',
            `retry child 写入失败且 parent 恢复失败（${(writeError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
          );
        }
        throw new LocalLayerError(
          'storage_full',
          `retry child 写入失败（${(writeError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
        );
      }
      await this.replacementFault?.('child-written');

      const pendingParent = await readJsonFile<OutboxItem>(pendingPath) ?? parentWithIntent;
      const deadParent: OutboxItem = { ...pendingParent };
      delete deadParent.replacementIntent;
      if (!await this.deadLetterUnlocked(deadParent, error, failure)) {
        // drain/lifecycle 阻断：恢复 parent 成功后才撤销 child/pending。
        await this.rollbackReplacementToParent({
          parentPath,
          parent,
          pendingPath,
          childPath,
          childWritten,
        });
        return { outcome: 'skipped', child: null, duplicate: false };
      }
      await this.replacementFault?.('parent-dead');
      try {
        await this.replacementIoFault?.('clear-pending');
        await rm(pendingPath, { force: true });
      } catch (clearError) {
        throw new LocalLayerError(
          'storage_full',
          `replacement pending 清理失败（${(clearError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：parent/child 已一致，pending 待 recovery 幂等清理`,
        );
      }
      await this.replacementFault?.('pending-cleared');
      return { outcome: 'dead', child, duplicate: false };
  }

  /** 原子移除可执行路径（rename 到非 .json aside 后再删），避免 rm 失败留下 active leaf。 */
  private async removeExecutablePath(path: string): Promise<void> {
    const aside = `${path}.removing-${process.pid}-${randomUUID()}`;
    try {
      await rename(path, aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    await rm(aside, { force: true }).catch(() => undefined);
  }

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
  }): Promise<void> {
    if (childWritten) {
      // parent 在 pending+intent 中保持 non-executable；child 清理成功后才发布 active parent，
      // 任一步二次失败都不会出现 parent+child 双 active leaf。
      try {
        await this.replacementIoFault?.('clear-child');
        await this.removeExecutablePath(childPath);
      } catch (error) {
        throw new LocalLayerError(
          'storage_full',
          `replacement rollback clear child 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 pending/intent 与 child 待恢复`,
        );
      }
    }
    try {
      await this.replacementIoFault?.('restore-parent');
      await writeJsonAtomic(parentPath, parent);
    } catch (error) {
      throw new LocalLayerError(
        'storage_full',
        `replacement rollback restore parent 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 pending/intent 待恢复`,
      );
    }
    try {
      await this.replacementIoFault?.('clear-pending');
      await rm(pendingPath, { force: true });
    } catch (error) {
      // pending 仍含 intent：移除恢复的 parent，保持 recovery 单一事实来源。
      await this.removeExecutablePath(parentPath).catch(() => undefined);
      throw new LocalLayerError(
        'storage_full',
        `replacement rollback clear pending 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
      );
    }
  }

  /**
   * 共享 dead -> active 原子迁移：durable intent + rename dead aside + write active。
   * 用于 enqueue simple-dead 重入队及 CLI rebuild/requeue/reset；崩溃/失败可由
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
  }): Promise<void> {
    const path = this.pathFor(id);
    const deadPath = this.deadPathFor(id);
    const intentPath = this.revivalIntentPathFor(id);
    const asidePath = this.reenqueueAsidePathFor(id);
    const reconcilePath = join(this.reconcileRoot, `${id}.json`);
    const intent: StoredRevivalIntent = {
      version: 1,
      kind: 'reenqueue',
      id,
      createdAt: now,
      lineageRootId: originalDead.lineageRootId ?? id,
      originalDead,
      revived,
    };
    await ensurePrivateDir(this.revivalIntentRoot);
    await writeJsonAtomic(intentPath, intent);
    try {
      await this.replacementIoFault?.('enqueue-rename-dead');
      await rename(deadPath, asidePath);
    } catch (renameError) {
      await rm(intentPath, { force: true }).catch(() => undefined);
      throw new LocalLayerError(
        'storage_full',
        `outbox 旧 dead 移出失败（${(renameError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
      );
    }
    try {
      await this.replacementIoFault?.('enqueue-write-active');
      await writeJsonAtomic(path, revived);
    } catch (writeError) {
      try {
        const asideNow = await readJsonFile<OutboxItem>(asidePath);
        if (isOutboxItem(asideNow)) {
          await rename(asidePath, deadPath);
        } else if (!isOutboxItem(await readJsonFile<OutboxItem>(deadPath))) {
          await writeJsonAtomic(deadPath, originalDead);
        }
      } catch (restoreError) {
        throw new LocalLayerError(
          'storage_full',
          `outbox 写入失败且旧 dead 恢复失败（${(restoreError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent/aside 待恢复`,
        );
      }
      await rm(intentPath, { force: true }).catch(() => undefined);
      throw new LocalLayerError(
        'storage_full',
        `outbox 写入失败（${(writeError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
      );
    }
    try {
      await this.replacementIoFault?.('enqueue-clear-aside');
      await rm(asidePath, { force: true });
      await rm(reconcilePath, { force: true });
      await rm(intentPath, { force: true });
    } catch (cleanupError) {
      throw new LocalLayerError(
        'storage_full',
        `outbox active 已写入但 aside/reconcile 清理失败（${(cleanupError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：intent 待 recovery 幂等清理`,
      );
    }
  }

  async list(limit?: number): Promise<OutboxItem[]> {
    return this.exclusive(() => this.readItems(limit));
  }

  async get(id: string): Promise<OutboxItem | null> {
    return this.exclusive(async () => {
      const item = await readJsonFile<OutboxItem>(this.pathFor(id));
      return isOutboxItem(item) ? item : null;
    });
  }

  async getDead(id: string): Promise<OutboxItem | null> {
    return this.exclusive(async () => {
      const item = await readJsonFile<OutboxItem>(this.deadPathFor(id));
      return isOutboxItem(item) ? item : null;
    });
  }

  /** 只读 dead 项，用于 extraction 依赖终态收口与诊断。 */
  async listDead(): Promise<OutboxItem[]> {
    return this.exclusive(() => this.readDeadItems());
  }

  private async readDeadItems(): Promise<OutboxItem[]> {
    const entries = await readdir(this.deadRoot, { withFileTypes: true }).catch(() => []);
    const items: OutboxItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const item = await readJsonFile<OutboxItem>(join(this.deadRoot, entry.name));
      if (isOutboxItem(item)) items.push(item);
    }
    items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items;
  }

  async remove(id: string): Promise<boolean> {
    if (this.recoveryBlockedFlag) return false;
    return this.exclusive(async () => {
      if (!this.lifecycleWorkOpen()) return false;
      const now = this.now();
      return this.withActiveLineageItem(id, now, false, async (item, path) => {
        if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) return false;
        await rm(path, { force: true });
        return true;
      });
    });
  }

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
  ): Promise<boolean> {
    const hasCommitted = Boolean(committed && Object.keys(committed).length > 0);
    const mergedFailures = mergeDetailFailures(undefined, detailFailures);
    if (!hasCommitted && !mergedFailures?.length && detailUnknown === undefined
      && detailFailures === undefined) return false;
    if (this.recoveryBlockedFlag) return false;
    if (!this.lifecycleWorkOpen()) return false;
    const mergeInto = (base: OutboxItem): OutboxItem => ({
      ...base,
      ...(hasCommitted ? { committed: mergeCommitted(base.committed, committed) } : {}),
      ...(detailUnknown !== undefined ? { detailUnknown } : {}),
      // valid attempt 传 [] 也要清除旧 attempt；undefined 才表示保留。
      ...(detailFailures !== undefined ? { detailFailures: mergedFailures ?? [] } : {}),
    });
    return this.exclusive(async () => {
      if (!this.lifecycleWorkOpen()) return false;
      const activePath = this.pathFor(id);
      const activeInitial = await readJsonFile<OutboxItem>(activePath);
      if (isOutboxItem(activeInitial)) {
        return this.withActiveLineageItem(id, this.now(), false, async (active, path) => {
          if (!this.lifecycleWorkOpen()) return false;
          if (!this.lifecycleAllows(active)) return false;
          if (owner !== undefined && active.replayLeaseOwner !== owner) return false;
          const merged = mergeInto(active);
          if (JSON.stringify(merged) === JSON.stringify(active)) return true;
          await writeJsonAtomic(path, merged);
          return true;
        });
      }
      const deadPath = this.deadPathFor(id);
      const deadInitial = await readJsonFile<OutboxItem>(deadPath);
      if (!isOutboxItem(deadInitial) || this.hasExecutionFence(deadInitial)) return false;
      const lineageRootId = deadInitial.lineageRootId ?? deadInitial.id;
      const lineageOwner = `mark_committed_dead_${randomUUID()}`;
      try {
        return await this.withLineageLock(lineageRootId, lineageOwner, this.now(), async () => {
          if (!this.lifecycleWorkOpen()) return false;
          const dead = await readJsonFile<OutboxItem>(deadPath);
          if (!isOutboxItem(dead) || !this.lifecycleAllows(dead)) return false;
          if (this.hasExecutionFence(dead)) return false;
          if (owner !== undefined && dead.replayLeaseOwner !== owner) return false;
          const merged = mergeInto(dead);
          if (JSON.stringify(merged) === JSON.stringify(dead)) return true;
          await writeJsonAtomic(deadPath, merged);
          return true;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return false;
        throw error;
      }
    });
  }

  /** 标记/清除该 outbox 的 extraction 收口待办；独立落盘，不随 active/dead 删除而丢失。 */
  async markNeedsFinalize(
    id: string,
    needs: boolean,
    {
      outcome = 'dead',
      owner,
      item: snapshot,
    }: { outcome?: OutboxReplayCompletion; owner?: string; item?: OutboxItem } = {},
  ): Promise<OutboxFinalizeMarker | null> {
    if (this.recoveryBlockedFlag) return null;
    return this.exclusive(async () => {
      const active = await readJsonFile<OutboxItem>(this.pathFor(id));
      const dead = await readJsonFile<OutboxItem>(this.deadPathFor(id));
      const initialSource = isOutboxItem(active)
        ? active
        : isOutboxItem(dead) ? dead : null;
      if (initialSource && this.hasExecutionFence(initialSource)) return null;
      if (!initialSource) {
        // item 已离开 active/dead（例如 rotation 已退休）：只允许写独立 reconcile marker，
        // 不触碰 active/dead path，避免重建父项。
        return this.markNeedsFinalizeLocked(id, { needs, outcome, owner }, snapshot, this.now(), false);
      }
      const lineageRootId = initialSource.lineageRootId ?? initialSource.id;
      const lineageOwner = `mark_finalize_${randomUUID()}`;
      try {
        return await this.withLineageLock(lineageRootId, lineageOwner, this.now(), async () => (
          this.markNeedsFinalizeLocked(id, { needs, outcome, owner }, snapshot, this.now(), true)
        ));
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return null;
        throw error;
      }
    });
  }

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
  ): Promise<OutboxFinalizeMarker | null> {
    const active = await readJsonFile<OutboxItem>(this.pathFor(id));
    const dead = await readJsonFile<OutboxItem>(this.deadPathFor(id));
    const fileSource = isOutboxItem(active)
      ? active
      : isOutboxItem(dead) ? dead : null;
    if (fileSource && this.hasExecutionFence(fileSource)) return null;
    const source = fileSource ?? snapshot;
    if (!source) return null;
    if (owner !== undefined && source.replayLeaseOwner !== undefined
      && source.replayLeaseOwner !== owner) return null;

    const markerPath = this.finalizePathFor(id);
    if (!needs) {
      await rm(markerPath, { force: true });
      if (updateOutboxPaths) {
        for (const path of [this.pathFor(id), this.deadPathFor(id)]) {
          const current = await readJsonFile<OutboxItem>(path);
          if (!isOutboxItem(current)) continue;
          const meta = { ...(current.meta ?? {}) };
          delete meta.needsFinalize;
          delete meta.finalizeOutcome;
          await writeJsonAtomic(path, { ...current, meta });
        }
      }
      return null;
    }

    const existing = await readJsonFile<StoredFinalizeMarker>(markerPath);
    const attempts = (typeof existing?.attempts === 'number' ? existing.attempts : 0) + 1;
    const safeItem = finalizeSnapshot(source);
    const marker: StoredFinalizeMarker = {
      version: 1,
      id,
      outcome,
      attempts,
      at: now,
      item: safeItem,
    };
    await writeJsonAtomic(markerPath, marker);

    if (updateOutboxPaths) {
      for (const path of [this.pathFor(id), this.deadPathFor(id)]) {
        const current = await readJsonFile<OutboxItem>(path);
        if (!isOutboxItem(current)) continue;
        const meta = { ...(current.meta ?? {}) };
        meta.needsFinalize = true;
        meta.finalizeOutcome = outcome;
        await writeJsonAtomic(path, { ...current, meta });
      }
    }
    return {
      item: safeItem,
      outcome,
      attempts,
      exhausted: attempts >= 3,
    };
  }

  /** 原子/可验证清除收口 marker；任一步失败返回 false，调用方必须保留失败状态。 */
  async clearFinalizeMarker(
    id: string,
    { owner }: { owner?: string } = {},
  ): Promise<boolean> {
    if (this.recoveryBlockedFlag) return false;
    // drain/stop 后保留可恢复 marker；只有恢复准入后才允许删除。
    if (!this.lifecycleWorkOpen()) return false;
    return this.exclusive(async () => {
      if (!this.lifecycleWorkOpen()) return false;
      const initialSource = await this.readItemAnywhere(id);
      if (initialSource && this.hasExecutionFence(initialSource)) return false;
      if (!initialSource) {
        try {
          await rm(this.finalizePathFor(id), { force: true });
          return true;
        } catch {
          return false;
        }
      }
      const lineageRootId = initialSource.lineageRootId ?? initialSource.id;
      const lineageOwner = `clear_finalize_${randomUUID()}`;
      try {
        return await this.withLineageLock(lineageRootId, lineageOwner, this.now(), async () => {
          if (!this.lifecycleWorkOpen()) return false;
          try {
            await rm(this.finalizePathFor(id), { force: true });
          } catch {
            return false;
          }
          for (const path of [this.pathFor(id), this.deadPathFor(id)]) {
            const current = await readJsonFile<OutboxItem>(path);
            if (!isOutboxItem(current)) continue;
            if (this.hasExecutionFence(current)) return false;
            if (owner !== undefined && current.replayLeaseOwner !== undefined
              && current.replayLeaseOwner !== owner) return false;
            const meta = { ...(current.meta ?? {}) };
            delete meta.needsFinalize;
            delete meta.finalizeOutcome;
            try {
              await writeJsonAtomic(path, { ...current, meta });
            } catch {
              return false;
            }
          }
          return true;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return false;
        throw error;
      }
    });
  }

  /** dead 转移前先落独立 marker；之后即使进程停止/退出也仍可被发现。 */
  private async ensureFinalizeMarkerUnlocked(item: OutboxItem, outcome: OutboxReplayCompletion): Promise<void> {
    if (!item.meta?.extractionIds || item.meta.extractionIds.length === 0) return;
    const markerPath = this.finalizePathFor(item.id);
    const existing = await readJsonFile<StoredFinalizeMarker>(markerPath);
    if (existing) return;
    const marker: StoredFinalizeMarker = {
      version: 1,
      id: item.id,
      outcome,
      attempts: 1,
      at: this.now(),
      item: finalizeSnapshot(item),
    };
    await writeJsonAtomic(markerPath, marker);
  }

  /** 重启/后台重试读取所有待收口项；独立 marker 优先于 active/dead 上的旧标记。 */
  async listNeedsFinalize(): Promise<OutboxFinalizeMarker[]> {
    return this.exclusive(async () => {
      if (this.recoveryBlockedFlag) return [];
      const activeRaw = await this.readRawItems(this.root);
      const deadRaw = await this.readRawItems(this.deadRoot);
      const replacedRaw = await this.readReplacedItems();
      const blockedKeys = new Set<string>();
      for (const item of [...activeRaw, ...deadRaw, ...replacedRaw]) {
        if (typeof item.meta?.lineageNormalizationError !== 'string') continue;
        blockedKeys.add(item.id);
        blockedKeys.add(item.lineageRootId ?? item.id);
      }
      const isBlocked = (item: OutboxItem): boolean => (
        typeof item.meta?.lineageNormalizationError === 'string'
        || blockedKeys.has(item.id)
        || blockedKeys.has(item.lineageRootId ?? item.id)
      );
      const currentBlockedIds = new Set(
        [...activeRaw, ...deadRaw, ...replacedRaw].filter(isBlocked).map((item) => item.id),
      );
      const markers = new Map<string, OutboxFinalizeMarker>();
      const entries = await readdir(this.reconcileRoot, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const stored = await readJsonFile<StoredFinalizeMarker>(join(this.reconcileRoot, entry.name));
        if (!stored || stored.version !== 1 || !isOutboxItem(stored.item)) continue;
        if (isBlocked(stored.item) || currentBlockedIds.has(stored.id)) continue;
        markers.set(stored.id, {
          item: stored.item,
          outcome: stored.outcome ?? 'dead',
          attempts: typeof stored.attempts === 'number' ? stored.attempts : 1,
          exhausted: (typeof stored.attempts === 'number' ? stored.attempts : 1) >= 3,
        });
      }
      const activeExecutable = activeRaw.filter((item) => !this.isNonExecutableItem(item));
      for (const item of [...activeExecutable, ...deadRaw]) {
        if (isBlocked(item)) continue;
        if (item.meta?.needsFinalize !== true || markers.has(item.id)) continue;
        markers.set(item.id, {
          item,
          outcome: item.meta?.finalizeOutcome ?? 'dead',
          attempts: 1,
          exhausted: false,
        });
      }
      return [...markers.values()];
    });
  }

  private finalizePathFor(id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(this.reconcileRoot, `${id}.json`);
  }

  /** 把活动 outbox 项关联到所属 extraction；重放清理时用其排除自身 pending 证据。 */
  async linkExtraction(id: string, extractionId: string): Promise<boolean> {
    if (this.recoveryBlockedFlag) return false;
    return this.exclusive(async () => {
      const initial = await readJsonFile<OutboxItem>(this.pathFor(id));
      if (!isOutboxItem(initial) || this.isNonExecutableItem(initial)) {
        return false;
      }
      // 已关联同一 extraction 时不写盘也不取 lineage lock（高频幂等调用）。
      if (initial.meta?.extractionIds?.includes(extractionId)) return true;
      const lineageRootId = initial.lineageRootId ?? initial.id;
      const lineageOwner = `link_extraction_${randomUUID()}`;
      try {
        return await this.withLineageLock(lineageRootId, lineageOwner, this.now(), async () => {
          const item = await readJsonFile<OutboxItem>(this.pathFor(id));
          if (!isOutboxItem(item) || this.isNonExecutableItem(item)) {
            return false;
          }
          if (item.meta?.extractionIds?.includes(extractionId)) return true;
          const extractionIds = [...new Set([...(item.meta?.extractionIds ?? []), extractionId])];
          const updated: OutboxItem = {
            ...item,
            meta: { ...(item.meta ?? {}), extractionIds },
          };
          await writeJsonAtomic(this.pathFor(id), updated);
          return true;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return false;
        throw error;
      }
    });
  }


  /** 续租当前 replay；只延长租约，验证 owner 且租约未过期，绝不复用默认短租。 */
  async renewReplayLease(
    id: string,
    {
      owner,
      now = this.now(),
      leaseMs,
    }: { owner?: string; now?: number; leaseMs?: number } = {},
  ): Promise<boolean> {
    return this.exclusive(async () => (
      this.withActiveLineageItem(id, now, false, async (item, path) => {
        if (!this.lifecycleAllows(item)) return false;
        if (!owner || item.replayLeaseOwner !== owner) return false;
        if (typeof item.replayLeaseUntil !== 'number' || item.replayLeaseUntil <= now) return false;
        const effectiveLeaseMs = Math.max(
          1,
          Math.floor(leaseMs ?? item.replayLeaseMs ?? OUTBOX_REPLAY_LEASE_MS),
        );
        const until = now + effectiveLeaseMs;
        const updated: OutboxItem = {
          ...item,
          replayLeaseUntil: Math.max(
            until,
            typeof item.replayLeaseUntil === 'number' ? item.replayLeaseUntil : 0,
          ),
          replayLeaseMs: Math.max(effectiveLeaseMs, item.replayLeaseMs ?? 0),
        };
        await writeJsonAtomic(path, updated);
        return true;
      })
    ));
  }

  /**
   * 在 outbox 锁内计算仍被 in-flight lease 持有的 staging，并执行调用方的
   * staging 物理清理。lease 获取与清理因此线性化：要么清理先看到 lease，
   * 要么清理完成后才允许新的 replay 取得 lease。
   */
  async withLeasedStagingProtected<T>(
    now: number,
    operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T,
  ): Promise<T> {
    return this.exclusive(async () => {
      await this.init();
      const protectedStagingIds = new Set<string>();
      for (const item of await this.readItems()) {
        if (typeof item.replayLeaseUntil !== 'number' || item.replayLeaseUntil <= now) continue;
        for (const id of item.meta?.stagingChunkIds ?? []) protectedStagingIds.add(id);
      }
      return operation(protectedStagingIds);
    });
  }

  /**
   * 在 outbox 锁内使过期/依赖已删除的证据对应活动项显式 dead（跳过 leased/in-flight），
   * 并返回受 lease 保护的 staging；调用方随后在同一锁内执行 staging 清理。
   */
  async cleanupDependencies<T>(
    now: number,
    expiredStagingIds: readonly string[],
    operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T,
    onDead?: (item: OutboxItem) => void | Promise<void>,
  ): Promise<{ expired: number; result: T }> {
    if (this.recoveryBlockedFlag) {
      const result = await operation(new Set<string>());
      return { expired: 0, result };
    }
    const deadItems: OutboxItem[] = [];
    const outcome = await this.exclusive(async () => {
      await this.init();
      const expiredEvidence = new Set(expiredStagingIds);
      let expired = 0;
      const protectedStagingIds = new Set<string>();
      for (const item of await this.readItems()) {
        if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) {
          for (const id of item.meta?.stagingChunkIds ?? []) protectedStagingIds.add(id);
          continue;
        }
        const needsExpiredEvidence = (item.meta?.stagingChunkIds ?? [])
          .some((id) => expiredEvidence.has(id));
        if (needsExpiredEvidence || this.deadlineOf(item) <= now) {
          if (await this.deadLetterUnderLineageLock(item.id, 'retention_expired', undefined, now)) {
            expired += 1;
            deadItems.push(item);
          }
        }
      }
      const result = await operation(protectedStagingIds);
      return { expired, result };
    });
    for (const item of deadItems) await onDead?.(item);
    return outcome;
  }

  private async deadLetterUnlocked(
    item: OutboxItem,
    errorCode: string,
    failure?: OutboxFailureView,
  ): Promise<boolean> {
    // mode_mismatch/drain 后不得新增 dead 副本；保留活动项等待恢复。
    if (!this.lifecycleWorkOpen()) return false;
    const path = this.pathFor(item.id);
    await this.ensureFinalizeMarkerUnlocked(item, 'dead');
    const deadAt = this.now();
    const safeFailure = failure
      ? minimizeOutboxValue({
        ...failure,
        code: redactText(failure.code).text.slice(0, 128),
        ...(failure.message ? { message: redactText(failure.message).text.slice(0, 256) } : {}),
      }) as OutboxFailureView
      : undefined;
    const failureHistory = appendFailureHistory(item, safeFailure);
    const ambiguity = item.ambiguousUnresolved ?? ambiguityOfFailure(safeFailure, deadAt);
    const dead: OutboxItem & { deadAt: number; error: string } = {
      ...item,
      body: minimizeOutboxValue(item.body),
      state: 'dead',
      rotationIntent: undefined,
      replacementIntent: undefined,
      deadAt,
      error: redactText(errorCode).text.slice(0, 128),
      ...(safeFailure ? { lastFailure: safeFailure } : {}),
      ...(failure?.stage ? { failureStage: redactText(failure.stage).text.slice(0, 64) } : {}),
      ...(failureHistory ? { failures: failureHistory } : {}),
      ...(ambiguity ? { ambiguousUnresolved: ambiguity } : {}),
    };
    await writeJsonAtomic(this.deadPathFor(item.id), dead);
    await rm(path, { force: true });
    return true;
  }

  /** 永久失败（400/403/422）移入 dead/，保留审计但不无限重试。 */
  async deadLetter(
    id: string,
    errorCode: string,
    failure?: OutboxFailureView,
  ): Promise<boolean> {
    if (!this.lifecycleWorkOpen()) return false;
    return this.exclusive(async () => {
      await this.init();
      if (!this.lifecycleWorkOpen()) return false;
      return this.deadLetterUnderLineageLock(id, errorCode, failure, this.now());
    });
  }

  private async deadLetterUnderLineageLock(
    id: string,
    errorCode: string,
    failure: OutboxFailureView | undefined,
    now: number,
  ): Promise<boolean> {
    return this.withActiveLineageItem(id, now, false, async (item) => {
      if (!this.lifecycleWorkOpen()) return false;
      if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) return false;
      return this.deadLetterUnlocked(item, errorCode, failure);
    });
  }

  /** 记录一次失败尝试；retryDelayMs 为 0 时立即允许下一次重放。 */
  async recordAttempt(id: string, { error, retryDelayMs = 0 }: { error: string; retryDelayMs?: number }): Promise<OutboxItem | null> {
    if (!this.lifecycleWorkOpen()) return null;
    return this.exclusive(async () => {
      if (!this.lifecycleWorkOpen()) return null;
      const now = this.now();
      return this.withActiveLineageItem(id, now, null, async (item, path) => {
        const updated: OutboxItem = {
          ...item,
          attempts: item.attempts + 1,
          lastAttemptAt: now,
          lastError: error,
          nextAttemptAt: now + Math.max(0, Math.floor(retryDelayMs)),
        };
        await writeJsonAtomic(path, updated);
        return updated;
      });
    });
  }

  /**
   * 在发送前原子取得有界 replay lease。
   * 最终 read/验证/write 必须在同一 lineage 跨进程锁内，且不能持 lineage 等 mutation：
   * 若 rotation 已持 mutation/arm，立即 blocked 并释放 lineage，避免与 rotation 死锁。
   */
  async acquireReplayLease(
    id: string,
    { now = this.now(), leaseMs = OUTBOX_REPLAY_LEASE_MS }: { now?: number; leaseMs?: number } = {},
  ): Promise<OutboxReplayLeaseResult> {
    return this.exclusive(async () => {
      if (this.recoveryBlockedFlag) return { state: 'blocked' };
      if (!this.lifecycleWorkOpen()) return { state: 'blocked' };
      const initial = await readJsonFile<OutboxItem>(this.pathFor(id));
      // active 缺失可能是 rotation 已把 parent 移入 replaced/dead 或已被结算：
      // 一律 blocked/skipped，不能误报 expired 并触发 retention_expired。
      if (!isOutboxItem(initial)) return { state: 'blocked' };
      if (this.isNonExecutableItem(initial)) return { state: 'blocked' };
      const lineageRootId = initial.lineageRootId ?? initial.id;
      const lineageOwner = `replay_lease_${randomUUID()}`;
      try {
        return await this.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          // drain/dormant：不取得新 lease、不把过期项写 dead，保持 pending 原样。
          if (!this.lifecycleWorkOpen()) return { state: 'blocked' };
          // armed quiet window / in-progress rotation：持 lineage 时发现即 blocked，绝不等 mutation。
          if (await this.rotationArmActive(now) || await this.mutationLockActive(now)) {
            return { state: 'blocked' };
          }
          // re-read：父项可能刚被 rotation/replay 改过；不得据此重建/复活父项。
          const item = await readJsonFile<OutboxItem>(this.pathFor(id));
          if (!isOutboxItem(item)) return { state: 'blocked' };
          if (this.isNonExecutableItem(item)) return { state: 'blocked' };
          if (this.deadlineOf(item) <= now) {
            await this.deadLetterUnlocked(item, 'retention_expired');
            return { state: 'expired' };
          }
          if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) {
            return { state: 'leased' };
          }
          await this.replayLeaseFault?.('after-lineage-lock');
          const effectiveLeaseMs = Math.max(1, Math.floor(leaseMs));
          const generation = this.lifecycle?.generation();
          const updated: OutboxItem = {
            ...item,
            replayLeaseUntil: now + effectiveLeaseMs,
            replayLeaseOwner: randomUUID(),
            replayLeaseMs: effectiveLeaseMs,
            ...(generation !== undefined ? { replayLeaseGeneration: generation } : {}),
          };
          await writeJsonAtomic(this.pathFor(id), updated);
          return { state: 'acquired', item: updated };
        });
      } catch (error) {
        // rotation/lineage 锁被占用：让 replay 等待下一轮，不能绕过锁写 lease。
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          return { state: 'blocked' };
        }
        throw error;
      }
    });
  }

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
  ): Promise<OutboxReplayCompletion> {
    return this.exclusive(async () => {
      if (this.recoveryBlockedFlag) return 'skipped';
      const active = await readJsonFile<OutboxItem>(this.pathFor(id));
      const dead = await readJsonFile<OutboxItem>(this.deadPathFor(id));
      const source = isOutboxItem(active) ? active : isOutboxItem(dead) ? dead : null;
      // active/dead 都缺失（已 settled 或 rotation 已移入 replaced）：不再写回，
      // 一律 skipped，避免伪造 settled 汇总或误删/重建父项。
      if (!source) return 'skipped';
      const lineageRootId = source.lineageRootId ?? source.id;
      const lineageOwner = `replay_complete_${randomUUID()}`;
      try {
        return await this.withLineageLock(
          lineageRootId,
          lineageOwner,
          options.now ?? this.now(),
          async () => this.completeReplayUnlocked(id, options),
        );
      } catch (error) {
        // rotation 已持 lineage：晚到 replay 结果不能改写/复活父项，留给下一轮或 rotation 收口。
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return 'skipped';
        throw error;
      }
    });
  }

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
  ): Promise<OutboxReplayCompletion> {
    const item = await readJsonFile<OutboxItem>(this.pathFor(id));
    if (!isOutboxItem(item)) {
      // 清理可能已把同一逻辑操作移入 dead；成功确认仍必须消除该过期 dead，
      // 避免 committed + dead 双态。partial/retry 不得复活已 dead 的项。
      const dead = await readJsonFile<OutboxItem>(this.deadPathFor(id));
      if (isOutboxItem(dead) && this.hasExecutionFence(dead)) return 'skipped';
      // 跨 drain/resume 的晚到结果：不删除 dead、不改写任何终态。
      if (!this.lifecycleAllows(isOutboxItem(dead) ? dead : undefined)) return 'skipped';
      if (owner !== undefined && dead?.replayLeaseOwner !== undefined
        && dead.replayLeaseOwner !== owner) {
        return 'skipped';
      }
      if (outcome === 'settled') {
        await rm(this.deadPathFor(id), { force: true });
        return 'settled';
      }
      return isOutboxItem(dead) ? 'dead' : outcome;
    }
    if (this.hasExecutionFence(item)) return 'skipped';
    // 所有终态（settled/dead/retry）落盘前校验同一 lifecycle generation。
    if (!this.lifecycleAllows(item)) return 'skipped';
    if (owner !== undefined) {
      if (item.replayLeaseOwner !== owner) return 'skipped';
      if (outcome !== 'settled'
        && (typeof item.replayLeaseUntil !== 'number' || item.replayLeaseUntil <= now)) {
        return 'skipped';
      }
    }
    if (outcome === 'settled') {
      await rm(this.pathFor(id), { force: true });
      await rm(this.deadPathFor(id), { force: true });
      return 'settled';
    }
    if (outcome === 'dead' || this.deadlineOf(item) <= now) {
      await this.deadLetterUnlocked(
        item,
        this.deadlineOf(item) <= now ? 'retention_expired' : error,
        failure,
      );
      return 'dead';
    }
    const failureHistory = appendFailureHistory(item, failure);
    const ambiguity = item.ambiguousUnresolved ?? ambiguityOfFailure(failure, now);
    const updated: OutboxItem = {
      ...item,
      state: 'active',
      attempts: item.attempts + 1,
      ...(failure?.code === 'outbox_conflict'
        ? { replacementConflictAttempts: (item.replacementConflictAttempts ?? 0) + 1 }
        : {}),
      lastAttemptAt: now,
      lastError: redactText(error).text.slice(0, 128),
      ...(failure ? { lastFailure: minimizeOutboxValue(failure) as OutboxFailureView } : {}),
      ...(failure?.stage ? { failureStage: redactText(failure.stage).text.slice(0, 64) } : {}),
      ...(failureHistory ? { failures: failureHistory } : {}),
      ...(ambiguity ? { ambiguousUnresolved: ambiguity } : {}),
      nextAttemptAt: now + Math.max(0, Math.floor(retryDelayMs)),
      replayLeaseUntil: 0,
      replayLeaseOwner: undefined,
      replayLeaseGeneration: undefined,
    };
    await writeJsonAtomic(this.pathFor(id), updated);
    return 'retry';
  }

  // ---------------------------------------------------------------------------
  // C1 lineage / rotation / reader heartbeat
  // ---------------------------------------------------------------------------

  private lockIsAlive(
    record: Pick<OutboxRotationLockRecord, 'pid' | 'processStartTime'> | null,
    _now: number,
  ): boolean {
    if (!record) return false;
    // 活 PID 的 lease 过期不能成为抢锁理由；只有 PID 死亡/复用（startTime 不匹配）才 stale。
    return processIdentityLive(record.pid, record.processStartTime);
  }

  private async mutationLockActive(now = this.now()): Promise<boolean> {
    const record = lockRecordOf(await readJsonFile<unknown>(this.rotationLockPath()));
    return this.lockIsAlive(record, now);
  }

  private reclaimGuardPath(): string {
    return join(this.root, OUTBOX_ROTATION_RECLAIM_FILE);
  }

  private async readReclaimGuard(): Promise<OutboxRotationReclaimGuard | null> {
    return reclaimGuardOf(await readJsonFile<unknown>(this.reclaimGuardPath()));
  }

  /**
   * 无覆盖恢复：目标已存在（新 guard/lock）时丢弃 aside，绝不 clobber 新 owner。
   * 非 EEXIST 故障绝不删除 aside：保留现场供重试/人工恢复，避免丢失 live guard/lock。
   */
  private async restoreFileNoClobber(aside: string, target: string): Promise<void> {
    try {
      // hard link 在同一目录内是原子且不覆盖已存在目标的（EEXIST）。
      await this.restoreFault?.('link');
      await link(aside, target);
      await rm(aside, { force: true }).catch(() => undefined);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        await rm(aside, { force: true }).catch(() => undefined);
        return;
      }
      // 某些文件系统不支持 hard link：退回 O_EXCL 创建，同样不覆盖。
      let content: string;
      try {
        await this.restoreFault?.('fallback-read');
        content = await readFile(aside, 'utf8');
      } catch {
        throw new LocalLayerError(
          'rotation_lock_held',
          '锁文件无覆盖恢复读取 aside 失败；已保留 aside 不删除',
        );
      }
      try {
        await this.restoreFault?.('fallback-write');
        await writeFile(target, content, { mode: 0o600, flag: 'wx' });
        await rm(aside, { force: true }).catch(() => undefined);
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException)?.code === 'EEXIST') {
          await rm(aside, { force: true }).catch(() => undefined);
          return;
        }
        throw new LocalLayerError(
          'rotation_lock_held',
          '锁文件无覆盖恢复写入失败；已保留 aside 不删除，拒绝覆盖目标',
        );
      }
    }
  }

  private async restoreReclaimGuard(aside: string): Promise<void> {
    await this.restoreFileNoClobber(aside, this.reclaimGuardPath());
  }

  /** 原子独占创建 JSON 文件：temp + hard-link no-clobber，避免读者看到半写空文件。 */
  private async createExclusiveJsonFile(path: string, value: unknown): Promise<void> {
    const content = `${JSON.stringify(value)}\n`;
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await writeFile(tmp, content, { mode: 0o600 });
      try {
        await link(tmp, path);
        return;
      } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') throw linkError;
        // 文件系统不支持 hard link 时退回 O_EXCL；仍不覆盖既有 owner。
        await writeFile(path, content, { mode: 0o600, flag: 'wx' });
      }
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  /** 原子 reclaim guard：只有 guard 持有者可以 rename/delete stale rotation lock。 */
  private async acquireReclaimGuard(owner: string, now: number): Promise<OutboxRotationReclaimGuard> {
    const path = this.reclaimGuardPath();
    await ensurePrivateDir(dirname(path));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const guard: OutboxRotationReclaimGuard = {
        version: 1,
        owner,
        pid: process.pid,
        processStartTime: PROCESS_START_TIME,
        acquiredAt: now,
        leaseUntil: now + OUTBOX_ROTATION_RECLAIM_LEASE_MS,
        heartbeatAt: now,
      };
      try {
        await this.createExclusiveJsonFile(path, guard);
        return guard;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }

      const existing = await this.readReclaimGuard();
      if (!existing) {
        // guard 在 EEXIST 后被释放/轮换：等待重试，绝不 rename 可能刚写入的新 live guard。
        if (attempt === 3) {
          throw new LocalLayerError('rotation_lock_held', 'outbox stale-lock reclaim guard 状态变化，无法取得 guard');
        }
        await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
        continue;
      }
      if (this.lockIsAlive(existing, now)) {
        throw new LocalLayerError('rotation_lock_held', 'outbox stale-lock reclaim guard 正在被运行中的进程持有');
      }
      // 原子 claim 旧 guard；只有 rename 成功者才能继续校验/删除。
      const aside = `${path}.stale-${process.pid}-${randomUUID()}`;
      try {
        await rename(path, aside);
      } catch {
        continue;
      }
      const claimed = reclaimGuardOf(await readJsonFile<unknown>(aside));
      if (!claimed) {
        // 损坏的 guard：claim 后直接删除。
        await rm(aside, { force: true }).catch(() => undefined);
        continue;
      }
      if (!existing || !sameReclaimGuard(existing, claimed)) {
        // rename 到的是别人刚创建的新 guard：恢复，绝不误删。
        await this.restoreReclaimGuard(aside);
        continue;
      }
      if (this.lockIsAlive(claimed, now)) {
        await this.restoreReclaimGuard(aside);
        throw new LocalLayerError('rotation_lock_held', 'outbox stale-lock reclaim guard 仍存活');
      }
      await rm(aside, { force: true }).catch(() => undefined);
    }
    throw new LocalLayerError('rotation_lock_held', '无法取得 outbox stale-lock reclaim guard');
  }

  private async releaseReclaimGuard(owner: string): Promise<void> {
    const existing = await this.readReclaimGuard();
    if (!existing || existing.owner !== owner) return;
    await rm(this.reclaimGuardPath(), { force: true }).catch(() => undefined);
  }

  private async acquireRotationLock(
    path: string,
    kind: 'mutation' | 'lineage',
    owner: string,
    now: number,
    lineageRootId?: string,
  ): Promise<OutboxRotationLockRecord> {
    const record: OutboxRotationLockRecord = {
      version: 1,
      owner,
      pid: process.pid,
      processStartTime: PROCESS_START_TIME,
      acquiredAt: now,
      leaseUntil: now + OUTBOX_ROTATION_LOCK_LEASE_MS,
      heartbeatAt: now,
      kind,
      ...(lineageRootId !== undefined ? { lineageRootId } : {}),
    };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // 新锁写入前先检查 reclaim guard；活 guard 时不直接写锁（短暂等待后重试，
      // 避免 stale 回收 guard 释放的微任务窗口误伤另一个合法 owner）。
      const guard = await this.readReclaimGuard();
      if (guard) {
        if (this.lockIsAlive(guard, now)) {
          if (attempt < 5) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 20);
            });
            continue;
          }
          throw new LocalLayerError('rotation_lock_held', 'outbox stale-lock reclaim guard 正在被运行中的进程持有');
        }
        const cleanupOwner = `guard_cleanup_${randomUUID()}`;
        const cleaned = await this.acquireReclaimGuard(cleanupOwner, now);
        await this.releaseReclaimGuard(cleaned.owner);
      }

      try {
        await this.createExclusiveJsonFile(path, record);
        return record;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          // 目录通常已由 init 建好；避免每次取锁都 mkdir+chmod 的固定开销。
          await ensurePrivateDir(dirname(path));
          try {
            await this.createExclusiveJsonFile(path, record);
            return record;
          } catch (retryError) {
            if ((retryError as NodeJS.ErrnoException).code !== 'EEXIST') throw retryError;
          }
        } else if (code !== 'EEXIST') {
          throw error;
        }
      }

      const existing = lockRecordOf(await readJsonFile<unknown>(path));
      if (existing && this.lockIsAlive(existing, now)) {
        throw new LocalLayerError('rotation_lock_held', `outbox ${kind} lock 正在被运行中的进程持有`);
      }
      await this.rotationLockFault?.('stale-observed');

      const reclaimOwner = `reclaim_${randomUUID()}`;
      const reclaimGuard = await this.acquireReclaimGuard(reclaimOwner, now);
      try {
        // fault hook 也必须在 try/finally 内；抛错时释放 guard，绝不泄漏 live guard。
        await this.rotationLockFault?.('reclaim-guard-acquired');
        const guardNow = await this.readReclaimGuard();
        if (!guardNow || !sameReclaimGuard(guardNow, reclaimGuard)) {
          throw new LocalLayerError('rotation_lock_held', 'outbox stale-lock reclaim guard 已被替换/丢失');
        }
        const current = lockRecordOf(await readJsonFile<unknown>(path));
        if (current && this.lockIsAlive(current, now)) {
          throw new LocalLayerError('rotation_lock_held', `outbox ${kind} lock 正在被运行中的进程持有`);
        }
        if (existing && current && !sameLockIdentity(existing, current)) {
          throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 在回收前已被其他进程替换');
        }
        if (!existing && current) {
          // 初次读为空/损坏，但 guard 内看到新锁：不能按旧快照删除。
          throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 在回收前出现新持有者');
        }
        if (current) {
          const aside = `${path}.stale-${process.pid}-${randomUUID()}`;
          try {
            await rename(path, aside);
            const claimed = lockRecordOf(await readJsonFile<unknown>(aside));
            if (!claimed || !existing || !sameLockIdentity(existing, claimed)
              || this.lockIsAlive(claimed, now)) {
              // rename 到的是新锁或身份不符：无覆盖恢复，绝不误删新 owner。
              await this.restoreFileNoClobber(aside, path);
              throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 回收身份复核失败');
            }
            await rm(aside, { force: true }).catch(() => undefined);
          } catch (error) {
            if (error instanceof LocalLayerError) throw error;
            // 其他进程已回收；下一轮重试。
          }
        } else {
          // 损坏文件：同样只在 guard 内尝试移除；若 rename 到新锁则恢复。
          const aside = `${path}.stale-${process.pid}-${randomUUID()}`;
          try {
            await rename(path, aside);
            const claimed = lockRecordOf(await readJsonFile<unknown>(aside));
            if (claimed && this.lockIsAlive(claimed, now)) {
              await this.restoreFileNoClobber(aside, path);
              throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 在回收前出现新持有者');
            }
            await rm(aside, { force: true }).catch(() => undefined);
          } catch (error) {
            if (error instanceof LocalLayerError) throw error;
          }
        }
      } finally {
        await this.releaseReclaimGuard(reclaimGuard.owner);
      }
    }
    throw new LocalLayerError('rotation_lock_held', '无法取得 outbox rotation lock');
  }

  private async releaseRotationLock(path: string, owner: string): Promise<void> {
    const existing = lockRecordOf(await readJsonFile<unknown>(path));
    if (!existing || existing.owner !== owner) return;
    await rm(path, { force: true }).catch(() => undefined);
  }

  private async refreshRotationLock(path: string, owner: string, now: number): Promise<boolean> {
    const existing = lockRecordOf(await readJsonFile<unknown>(path));
    if (!existing || existing.owner !== owner) return false;
    const refreshed: OutboxRotationLockRecord = {
      ...existing,
      leaseUntil: now + OUTBOX_ROTATION_LOCK_LEASE_MS,
      heartbeatAt: now,
    };
    await writeJsonAtomic(path, refreshed);
    return true;
  }

  /** 收集 lineage 相关项：同 root + parentId/replacedBy/meta.replacementOf 链，覆盖 active/dead/replaced。 */
  private async readLineageMembers(item: OutboxItem): Promise<OutboxItem[]> {
    const all = [
      ...await this.readRawItems(this.root),
      ...await this.readRawItems(this.deadRoot),
      ...await this.readRawItems(this.replacedRoot),
      ...await this.readRawItems(this.replacementPendingRoot),
    ];
    const rootOf = (entry: OutboxItem): string => entry.lineageRootId ?? entry.id;
    const existingIds = new Set(all.map((entry) => entry.id));
    const ids = new Set<string>([item.id, rootOf(item)]);
    const roots = new Set<string>([rootOf(item)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const member of all) {
        const memberRoot = rootOf(member);
        const linked = roots.has(memberRoot)
          || ids.has(member.id)
          || (typeof member.parentId === 'string' && ids.has(member.parentId))
          || (typeof member.replacedBy === 'string' && ids.has(member.replacedBy))
          || (typeof member.meta?.replacementOf === 'string' && ids.has(member.meta.replacementOf));
        if (!linked) continue;
        if (!ids.has(member.id)) {
          ids.add(member.id);
          changed = true;
        }
        if (!roots.has(memberRoot)) {
          roots.add(memberRoot);
          changed = true;
        }
        for (const link of [member.parentId, member.replacedBy, member.meta?.replacementOf]) {
          if (typeof link === 'string' && existingIds.has(link) && !ids.has(link)) {
            ids.add(link);
            changed = true;
          }
        }
      }
    }
    return all.filter((member) => ids.has(member.id) || roots.has(rootOf(member)));
  }

  /** C1 粘滞闩按 lineage 生效：祖先/已退休项在 dead/replaced 里也不能被新 child 绕过。 */
  private async assertLineageUnambiguous(item: OutboxItem): Promise<void> {
    const members = await this.readLineageMembers(item);
    const unresolved = members.find((member) => typeof member.meta?.lineageNormalizationError === 'string');
    if (unresolved) {
      throw new LocalLayerError(
        'lineage_normalization_blocked',
        `outbox lineage 无法安全归一化（${unresolved.id}）：${unresolved.meta?.lineageNormalizationError}`,
      );
    }
    const latched = members.find((member) => isAmbiguousItem(member));
    if (latched) {
      throw new LocalLayerError(
        'rebuild_blocked_ambiguous',
        `outbox lineage 存在 possibleCommit 未解决（${latched.id}）：拒绝新的 body-change child`,
      );
    }
  }

  /** 与 item 同一 lineage 的其他 executable active leaf/descendant。 */
  private async otherExecutableLineageLeaves(item: OutboxItem): Promise<OutboxItem[]> {
    const members = await this.readLineageMembers(item);
    const memberIds = new Set(members.map((member) => member.id));
    const root = item.lineageRootId ?? item.id;
    const active = await this.readItems();
    return active.filter((entry) => (
      entry.id !== item.id
      && (memberIds.has(entry.id) || (entry.lineageRootId ?? entry.id) === root)
    ));
  }

  private async assertNoOtherExecutableLeaf(
    item: OutboxItem,
    code: 'outbox_conflict' | 'rotation_conflict' = 'outbox_conflict',
  ): Promise<void> {
    const others = await this.otherExecutableLineageLeaves(item);
    if (others.length === 0) return;
    throw new LocalLayerError(
      code,
      `lineage 已存在其他 executable leaf/descendant（${others.map((entry) => entry.id).join(',')}）：拒绝复活或新建 child`,
    );
  }

  /** 找到 item 当前所在路径（active/dead/replaced）；不存在返回 null。 */
  private async findItemPath(id: string): Promise<string | null> {
    for (const path of [this.pathFor(id), this.deadPathFor(id), this.replacedPathFor(id)]) {
      const item = await readJsonFile<OutboxItem>(path);
      if (isOutboxItem(item)) return path;
    }
    return null;
  }

  private async withLineageLock<T>(
    lineageRootId: string,
    owner: string,
    now: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const path = this.lineageLockPath(lineageRootId);
    await this.acquireRotationLock(path, 'lineage', owner, now, lineageRootId);
    try {
      return await operation();
    } finally {
      await this.releaseRotationLock(path, owner);
    }
  }

  /**
   * 按字典序同时持有多个 lineage lock（去重），避免 old-root/canonical-root 两套 fencing
   * 域交叉与 ABBA 死锁；若锁被并发持有时有界等待，超时 fail closed rotation_lock_held。
   */
  private async withLineageLocks<T>(
    roots: readonly string[],
    owner: string,
    now: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const sorted = [...new Set(roots.filter((root) => root.length > 0))].sort();
    if (sorted.length === 0) return operation();
    const waitMs = sorted.length > 1 ? Math.max(LINEAGE_LOCK_WAIT_MS, 3_000) : LINEAGE_LOCK_WAIT_MS;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const acquired: string[] = [];
      let failure: unknown = null;
      for (const root of sorted) {
        try {
          await this.acquireRotationLock(
            this.lineageLockPath(root),
            'lineage',
            owner,
            now,
            root,
          );
          acquired.push(root);
        } catch (error) {
          failure = error;
          break;
        }
      }
      if (!failure) {
        try {
          return await operation();
        } finally {
          for (let index = acquired.length - 1; index >= 0; index -= 1) {
            await this.releaseRotationLock(
              this.lineageLockPath(acquired[index]!),
              owner,
            );
          }
        }
      }
      for (let index = acquired.length - 1; index >= 0; index -= 1) {
        await this.releaseRotationLock(
          this.lineageLockPath(acquired[index]!),
          owner,
        );
      }
      const retryable = failure instanceof LocalLayerError
        && failure.code === 'rotation_lock_held';
      if (!retryable || Date.now() >= deadline) throw failure;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 20);
        timer.unref?.();
      });
    }
  }

  private sameNormalizationMemberDefinition(
    current: OutboxItem,
    expected: OutboxItem,
  ): boolean {
    return current.id === expected.id
      && current.requestId === expected.requestId
      && current.endpoint === expected.endpoint
      && current.method === expected.method
      && stableJson(current.body) === stableJson(expected.body)
      && current.createdAt === expected.createdAt
      && (current.expiresAt ?? null) === (expected.expiresAt ?? null)
      && (current.parentId ?? null) === (expected.parentId ?? null)
      && (current.meta?.replacementOf ?? null) === (expected.meta?.replacementOf ?? null)
      && (current.replacedBy ?? null) === (expected.replacedBy ?? null);
  }

  private async readRotationArm(now = this.now()): Promise<OutboxRotationArm | null> {
    const arm = armRecordOf(await readJsonFile<unknown>(this.rotationArmPath()));
    if (!arm || arm.expiresAt <= now) return null;
    return arm;
  }

  async rotationArmActive(now = this.now()): Promise<boolean> {
    return (await this.readRotationArm(now)) !== null;
  }

  /** C1 reader 心跳；rotation arm 期间启动的 reader 只读，不执行 outbox。 */
  async registerReader(
    instanceId: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxReaderHeartbeat> {
    await this.init();
    const arm = await this.readRotationArm(now);
    const heartbeat: OutboxReaderHeartbeat = {
      version: 'C1',
      instanceId,
      pid: process.pid,
      processStartTime: PROCESS_START_TIME,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + OUTBOX_READER_LEASE_MS,
      readOnly: arm !== null,
      ...(arm ? { armId: arm.id, armGeneration: arm.generation, armExpiresAt: arm.expiresAt } : {}),
    };
    await writeJsonAtomic(this.readerPathFor(instanceId), heartbeat);
    return heartbeat;
  }

  async heartbeatReader(
    instanceId: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxReaderHeartbeat> {
    const existing = heartbeatOf(await readJsonFile<unknown>(this.readerPathFor(instanceId)));
    if (!existing || existing.pid !== process.pid || existing.processStartTime !== PROCESS_START_TIME) {
      return this.registerReader(instanceId, { now });
    }
    const arm = await this.readRotationArm(now);
    const desiredReadOnly = arm !== null;
    const bindingUnchanged = existing.readOnly === desiredReadOnly
      && existing.armId === (arm?.id)
      && existing.armGeneration === (arm?.generation)
      && existing.armExpiresAt === (arm?.expiresAt);
    // 状态/arm 绑定未变且 lease 仍充足时跳过 fsync 写盘（高频 replayOnce 刷新）。
    if (bindingUnchanged && existing.leaseUntil > now + Math.floor(OUTBOX_READER_LEASE_MS / 2)) {
      return existing;
    }
    const heartbeat: OutboxReaderHeartbeat = {
      ...existing,
      heartbeatAt: now,
      leaseUntil: now + OUTBOX_READER_LEASE_MS,
      readOnly: desiredReadOnly,
      ...(arm ? { armId: arm.id, armGeneration: arm.generation, armExpiresAt: arm.expiresAt } : {}),
    };
    // arm 过期/更换后 readOnly 身份失效：清掉旧绑定，避免 stale readOnly 被误放行。
    if (!arm) {
      delete heartbeat.armId;
      delete heartbeat.armGeneration;
      delete heartbeat.armExpiresAt;
    }
    await writeJsonAtomic(this.readerPathFor(instanceId), heartbeat);
    return heartbeat;
  }

  async unregisterReader(instanceId: string): Promise<void> {
    await rm(this.readerPathFor(instanceId), { force: true }).catch(() => undefined);
  }

  async listReaders(
    _now = this.now(),
    { cleanup = true }: { cleanup?: boolean } = {},
  ): Promise<OutboxReaderHeartbeat[]> {
    const entries = await readdir(this.readersRoot, { withFileTypes: true }).catch(() => []);
    const readers: OutboxReaderHeartbeat[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(this.readersRoot, entry.name);
      const heartbeat = heartbeatOf(await readJsonFile<unknown>(path));
      if (!heartbeat) {
        if (cleanup) await rm(path, { force: true }).catch(() => undefined);
        continue;
      }
      // lease 过期只说明心跳漏发；PID+startTime 仍匹配时 reader 仍必须视为 live。
      const alive = processIdentityLive(heartbeat.pid, heartbeat.processStartTime);
      if (!alive) {
        if (cleanup) await rm(path, { force: true }).catch(() => undefined);
        continue;
      }
      readers.push(heartbeat);
    }
    return readers.sort((a, b) => a.startedAt - b.startedAt || a.instanceId.localeCompare(b.instanceId));
  }

  /**
   * 操作员确认旧 reader 已停止后的 10 分钟 quiet window。
   * 没有 --readers-stopped、仍有心跳、或 sidecar/daemon 锁存活时拒绝。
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
  }): Promise<OutboxRotationArm> {
    await this.init();
    if (!readersStopped) {
      throw new LocalLayerError('rotation_arm_required', 'rotation arm 需要显式 --readers-stopped 操作员确认');
    }
    const readers = await this.listReaders(now);
    if (readers.length > 0) {
      throw new LocalLayerError(
        'rotation_readers_running',
        `仍有 ${readers.length} 个活跃 C1 reader；请先停止 sidecar`,
      );
    }
    if (await this.readRotationArm(now)) {
      throw new LocalLayerError('rotation_arm_active', 'rotation 已完成 arm；等待过期或执行 rotation');
    }
    const lockPaths = [join(this.root, '..', 'start.lock'), ...hostLockPaths];
    for (const path of lockPaths) {
      if (await this.liveLockPid(path) !== null) {
        throw new LocalLayerError(
          'rotation_readers_running',
          'sidecar/daemon 仍在运行：拒绝 arm（先停止所有旧 reader）',
        );
      }
    }
    const arm: OutboxRotationArm = {
      version: 1,
      id: `arm_${randomUUID()}`,
      generation: this.lifecycle?.generation() ?? 0,
      armedAt: now,
      expiresAt: now + Math.max(1, Math.floor(ttlMs)),
      readersStopped: true,
    };
    await writeJsonAtomic(this.rotationArmPath(), arm);
    return arm;
  }

  private async liveLockPid(path: string): Promise<number | null> {
    const raw = await readJsonFile<Record<string, unknown>>(path);
    if (!raw) return null;
    const pid = typeof raw.pid === 'number' ? raw.pid : null;
    if (pid === null || !Number.isInteger(pid) || pid <= 0) return null;
    // C1 新锁若带 processStartTime，则按身份校验；旧 start.lock 没有该字段时退回 pidAlive。
    const live = typeof raw.processStartTime === 'number'
      ? processIdentityLive(pid, raw.processStartTime)
      : pidAlive(pid);
    return live ? pid : null;
  }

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
  }: OutboxReaderQuiesceOptions = {}): Promise<OutboxReaderQuiesceResult> {
    // release gate：自动 arm 只允许 readerFloor=C1；否则无法证明不存在 pre-C1 reader。
    if (this.readerFloor !== 'C1') {
      return {
        status: 'blocked',
        code: 'rotation_blocked_reader_upgrade',
        reason: 'release_gate_not_c1',
        message: '自动 quiesce 需要 readerFloor=C1：当前 release gate 未满足，拒绝自动 arm',
        retryable: true,
        waitedMs: 0,
        blockers: [{ kind: 'release_gate' }],
      };
    }
    await this.init();
    const startedAt = this.now();
    const deadline = startedAt + Math.max(0, Math.floor(timeoutMs));
    const interval = Math.max(1, Math.floor(pollIntervalMs));
    const knownActiveC1Pids = new Set<number>();
    const lockTargets: Array<{ kind: 'start_lock' | 'host_lock'; path: string }> = [
      { kind: 'start_lock', path: join(this.root, '..', 'start.lock') },
      ...hostLockPaths.map((path) => ({ kind: 'host_lock' as const, path })),
    ];

    const parentLeaseBlocker = async (
      at: number,
    ): Promise<OutboxReaderQuiesceBlocker | null> => {
      if (!parentId) return null;
      const parent = await readJsonFile<OutboxItem>(this.pathFor(parentId));
      if (!isOutboxItem(parent) || typeof parent.replayLeaseUntil !== 'number'
        || parent.replayLeaseUntil <= at) return null;
      return { kind: 'parent_replay_lease', leaseUntil: parent.replayLeaseUntil };
    };

    for (;;) {
      const now = this.now();
      const readers = await this.listReaders(now);
      const selfReader = readers.find((reader) => reader.pid === process.pid);
      if (selfReader) {
        return {
          status: 'blocked',
          code: 'rotation_blocked_reader_upgrade',
          reason: 'external_controller_required',
          message: 'quiesce 是 external-controller primitive：检测到当前进程持活的 reader heartbeat，拒绝 arm',
          retryable: false,
          waitedMs: Math.max(0, now - startedAt),
          blockers: [{
            kind: 'self_reader',
            pid: selfReader.pid,
            instanceId: selfReader.instanceId,
            version: selfReader.version,
            leaseUntil: selfReader.leaseUntil,
          }],
        };
      }
      const preC1Readers = readers.filter((reader) => reader.version !== 'C1');
      if (preC1Readers.length > 0) {
        return {
          status: 'blocked',
          code: 'rotation_blocked_reader_upgrade',
          reason: 'pre_c1_reader',
          message: '存在非 C1 reader 心跳：无法证明 pre-C1 reader 已停止，拒绝自动 arm；C2 应等待或进入明确终态',
          retryable: false,
          waitedMs: Math.max(0, now - startedAt),
          blockers: preC1Readers.map((reader) => ({
            kind: 'pre_c1_reader',
            pid: reader.pid,
            instanceId: reader.instanceId,
            version: reader.version,
            leaseUntil: reader.leaseUntil,
          })),
        };
      }

      const arm = await this.readRotationArm(now);
      const c1Readers = readers.filter((reader) => reader.version === 'C1');
      const activeC1Readers = c1Readers.filter((reader) => !isBoundReadOnlyHeartbeat(reader, arm));
      const readOnlyC1Pids = new Set(
        c1Readers.filter((reader) => isBoundReadOnlyHeartbeat(reader, arm)).map((reader) => reader.pid),
      );
      const activeC1Pids = new Set(activeC1Readers.map((reader) => reader.pid));
      for (const pid of activeC1Pids) knownActiveC1Pids.add(pid);
      const blockers: OutboxReaderQuiesceBlocker[] = activeC1Readers.map((reader) => ({
        kind: 'c1_reader',
        pid: reader.pid,
        instanceId: reader.instanceId,
        version: reader.version,
        leaseUntil: reader.leaseUntil,
      }));

      const unmatchedLocks: OutboxReaderQuiesceBlocker[] = [];
      for (const target of lockTargets) {
        const pid = await this.liveLockPid(target.path);
        if (pid === null) continue;
        if (pid === process.pid) {
          return {
            status: 'blocked',
            code: 'rotation_blocked_reader_upgrade',
            reason: 'self_lock_active',
            message: 'quiesce 是 external-controller primitive：当前进程持活 start/host lock，拒绝 arm',
            retryable: false,
            waitedMs: Math.max(0, now - startedAt),
            blockers: [{ kind: 'self_lock', pid }],
          };
        }
        // readOnly C1 reader 不执行 outbox；它的 start/host lock 不阻塞自动 arm。
        if (readOnlyC1Pids.has(pid) && !activeC1Pids.has(pid)) continue;
        const blocker: OutboxReaderQuiesceBlocker = { kind: target.kind, pid };
        blockers.push(blocker);
        // 没有对应 C1 heartbeat 的存活启动锁可能是 pre-C1 reader：等待它退出，
        // 但绝不据此自动 arm；超时后返回不可自动重试的 blocked。
        if (!activeC1Pids.has(pid) && !knownActiveC1Pids.has(pid)) unmatchedLocks.push(blocker);
      }

      const rotationLock = lockRecordOf(await readJsonFile<unknown>(this.rotationLockPath()));
      if (this.lockIsAlive(rotationLock, now)) {
        blockers.push({ kind: 'rotation_lock', pid: rotationLock?.pid });
      }
      const parentLease = await parentLeaseBlocker(now);
      if (parentLease) blockers.push(parentLease);

      if (blockers.length === 0) {
        const existing = await this.readRotationArm(now);
        if (existing) {
          return {
            status: 'armed',
            arm: existing,
            reused: true,
            waitedMs: Math.max(0, now - startedAt),
          };
        }
        const owner = `rot_quiesce_${randomUUID()}`;
        let acquired = false;
        try {
          // 最后检查与写 arm 必须在同一 rotation 临界区；否则检查后新出现的
          // start.lock/pre-C1 reader 会被漏掉。
          await this.acquireRotationLock(this.rotationLockPath(), 'mutation', owner, this.now());
          acquired = true;
          const lockedNow = this.now();
          const lockedReaders = await this.listReaders(lockedNow);
          const lockedSelfReader = lockedReaders.find((reader) => reader.pid === process.pid);
          if (lockedSelfReader) {
            return {
              status: 'blocked',
              code: 'rotation_blocked_reader_upgrade',
              reason: 'external_controller_required',
              message: '写 arm 前发现当前进程 reader heartbeat：external-controller primitive 拒绝 arm',
              retryable: false,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: [{
                kind: 'self_reader',
                pid: lockedSelfReader.pid,
                instanceId: lockedSelfReader.instanceId,
                version: lockedSelfReader.version,
                leaseUntil: lockedSelfReader.leaseUntil,
              }],
            };
          }
          const lockedPreC1 = lockedReaders.filter((reader) => reader.version !== 'C1');
          if (lockedPreC1.length > 0) {
            return {
              status: 'blocked',
              code: 'rotation_blocked_reader_upgrade',
              reason: 'pre_c1_reader',
              message: '写 arm 前发现非 C1 reader 心跳：无法证明 pre-C1 reader 已停止，拒绝自动 arm',
              retryable: false,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: lockedPreC1.map((reader) => ({
                kind: 'pre_c1_reader',
                pid: reader.pid,
                instanceId: reader.instanceId,
                version: reader.version,
                leaseUntil: reader.leaseUntil,
              })),
            };
          }

          const lockedArm = await this.readRotationArm(lockedNow);
          const lockedC1Readers = lockedReaders.filter((reader) => reader.version === 'C1');
          const lockedActiveReaders = lockedC1Readers.filter((reader) => (
            !isBoundReadOnlyHeartbeat(reader, lockedArm)
          ));
          const lockedReadOnlyPids = new Set(
            lockedC1Readers.filter((reader) => isBoundReadOnlyHeartbeat(reader, lockedArm))
              .map((reader) => reader.pid),
          );
          const lockedActivePids = new Set(lockedActiveReaders.map((reader) => reader.pid));
          const lockedBlockers: OutboxReaderQuiesceBlocker[] = lockedActiveReaders.map((reader) => ({
            kind: 'c1_reader',
            pid: reader.pid,
            instanceId: reader.instanceId,
            version: reader.version,
            leaseUntil: reader.leaseUntil,
          }));
          const lockedUnmatchedLocks: OutboxReaderQuiesceBlocker[] = [];
          for (const target of lockTargets) {
            const pid = await this.liveLockPid(target.path);
            if (pid === null) continue;
            if (pid === process.pid) {
              return {
                status: 'blocked',
                code: 'rotation_blocked_reader_upgrade',
                reason: 'self_lock_active',
                message: '写 arm 前发现当前进程持活 start/host lock：external-controller primitive 拒绝 arm',
                retryable: false,
                waitedMs: Math.max(0, lockedNow - startedAt),
                blockers: [{ kind: 'self_lock', pid }],
              };
            }
            if (lockedReadOnlyPids.has(pid) && !lockedActivePids.has(pid)) continue;
            const blocker: OutboxReaderQuiesceBlocker = { kind: target.kind, pid };
            lockedBlockers.push(blocker);
            if (!lockedActivePids.has(pid) && !knownActiveC1Pids.has(pid)) {
              lockedUnmatchedLocks.push(blocker);
            }
          }
          const lockedParentLease = await parentLeaseBlocker(lockedNow);
          if (lockedBlockers.length === 0 && lockedParentLease) {
            return {
              status: 'blocked',
              code: 'rotation_readers_running',
              reason: 'parent_replay_lease_active',
              message: '写 arm 前 parent replay lease 仍有效：拒绝自动 arm',
              retryable: true,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: [lockedParentLease],
            };
          }
          if (lockedBlockers.length > 0) {
            if (lockedUnmatchedLocks.length > 0) {
              return {
                status: 'blocked',
                code: 'rotation_blocked_reader_upgrade',
                reason: 'unattributed_lock',
                message: '写 arm 前发现无法归属到 C1 reader 的存活启动锁：无法证明 pre-C1 reader 已停止，拒绝自动 arm',
                retryable: false,
                waitedMs: Math.max(0, lockedNow - startedAt),
                blockers: lockedBlockers,
              };
            }
            const hasStartLock = lockedBlockers.some((blocker) => blocker.kind === 'start_lock'
              || blocker.kind === 'host_lock');
            return {
              status: 'blocked',
              code: 'rotation_readers_running',
              reason: hasStartLock ? 'start_lock_active' : 'c1_readers_running',
              message: hasStartLock
                ? '写 arm 前发现 sidecar/daemon 启动锁仍存活；拒绝自动 arm'
                : '写 arm 前发现 C1 reader 心跳仍存活；拒绝自动 arm',
              retryable: true,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: lockedBlockers,
            };
          }

          const existingAfterLock = await this.readRotationArm(lockedNow);
          if (existingAfterLock) {
            return {
              status: 'armed',
              arm: existingAfterLock,
              reused: true,
              waitedMs: Math.max(0, lockedNow - startedAt),
            };
          }
          const arm: OutboxRotationArm = {
            version: 1,
            id: `arm_${randomUUID()}`,
            generation: this.lifecycle?.generation() ?? 0,
            armedAt: lockedNow,
            expiresAt: lockedNow + OUTBOX_ROTATION_ARM_TTL_MS,
            readersStopped: true,
          };
          await writeJsonAtomic(this.rotationArmPath(), arm);
          return {
            status: 'armed',
            arm,
            reused: false,
            waitedMs: Math.max(0, lockedNow - startedAt),
          };
        } catch (error) {
          if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
            const held = lockRecordOf(await readJsonFile<unknown>(this.rotationLockPath()));
            return {
              status: 'blocked',
              code: 'rotation_lock_held',
              reason: 'rotation_lock_held',
              message: 'outbox rotation lock 被占用：未写 arm；C2 应等待或进入明确终态',
              retryable: true,
              waitedMs: Math.max(0, this.now() - startedAt),
              blockers: held ? [{ kind: 'rotation_lock', pid: held.pid }] : [],
            };
          }
          throw error;
        } finally {
          if (acquired) await this.releaseRotationLock(this.rotationLockPath(), owner);
        }
      }

      if (now >= deadline) {
        const waitedMs = Math.max(0, now - startedAt);
        if (unmatchedLocks.length > 0) {
          return {
            status: 'blocked',
            code: 'rotation_blocked_reader_upgrade',
            reason: 'unattributed_lock',
            message: '存在无法归属到 C1 reader 的存活启动锁：无法证明 pre-C1 reader 已停止，拒绝自动 arm；C2 应等待或进入明确终态',
            retryable: false,
            waitedMs,
            blockers,
          };
        }
        const hasReaders = blockers.some((blocker) => blocker.kind === 'c1_reader');
        const hasStartLock = blockers.some((blocker) => blocker.kind === 'start_lock'
          || blocker.kind === 'host_lock');
        const hasRotationLock = blockers.some((blocker) => blocker.kind === 'rotation_lock');
        const hasParentLease = blockers.some((blocker) => blocker.kind === 'parent_replay_lease');
        if (!hasReaders && !hasStartLock && hasRotationLock) {
          return {
            status: 'blocked',
            code: 'rotation_lock_held',
            reason: 'rotation_lock_held',
            message: 'outbox rotation lock 仍由存活进程持有；等待超时，C2 应继续等待或进入明确终态',
            retryable: true,
            waitedMs,
            blockers,
          };
        }
        if (!hasReaders && !hasStartLock && !hasRotationLock && hasParentLease) {
          return {
            status: 'blocked',
            code: 'rotation_readers_running',
            reason: 'parent_replay_lease_active',
            message: 'parent replay lease 仍有效；等待超时，C2 应继续等待或进入明确终态',
            retryable: true,
            waitedMs,
            blockers,
          };
        }
        const reason = hasStartLock ? 'start_lock_active' : 'c1_readers_running';
        return {
          status: 'blocked',
          code: 'rotation_readers_running',
          reason,
          message: hasStartLock
            ? 'C1 reader sidecar/daemon 启动锁仍存活；等待超时，C2 应继续等待或进入明确终态'
            : 'C1 reader 心跳仍存活；等待超时，C2 应继续等待或进入明确终态',
          retryable: true,
          waitedMs,
          blockers,
        };
      }

      await this.sleep(Math.min(interval, Math.max(1, deadline - now)));
    }
  }

  async rotationStatus(now = this.now()): Promise<OutboxRotationStatus> {
    const arm = await this.readRotationArm(now);
    const readers = await this.listReaders(now, { cleanup: false });
    const mutationLock = lockRecordOf(await readJsonFile<unknown>(this.rotationLockPath()));
    return {
      armed: arm !== null,
      arm,
      readers,
      readerFloor: this.readerFloor,
      mutationLock: this.lockIsAlive(mutationLock, now) ? mutationLock : null,
      startLockPid: await this.liveLockPid(join(this.root, '..', 'start.lock')),
    };
  }

  /**
   * rotation 的 reader barrier：arm 只是准入之一；真正 rotate 前必须再确认
   * start.lock/host lock 与可归属的非 readOnly C1 reader 没有在 arm 后新出现。
   * readOnly C1 reader 不执行 outbox，可安全放行。
   */
  private async checkRotationBarrier(_parent: OutboxItem, now: number): Promise<void> {
    const arm = await this.readRotationArm(now);
    if (!arm) {
      throw new LocalLayerError(
        'rotation_blocked_reader_upgrade',
        '无法证明旧 reader 已停止：rotation 拒绝',
      );
    }

    const readers = await this.listReaders(now);
    const legacyReaders = readers.filter((reader) => reader.version !== 'C1');
    if (legacyReaders.length > 0) {
      throw new LocalLayerError(
        'rotation_blocked_reader_upgrade',
        'arm 后存在非 C1 reader 心跳：无法证明 pre-C1 reader 已停止',
      );
    }
    // 只有绑定当前有效 arm 的 readOnly C1 heartbeat 才安全；stale/未绑定 arm 视为 active。
    const activeReaders = readers.filter((reader) => (
      reader.version === 'C1' && !isBoundReadOnlyHeartbeat(reader, arm)
    ));
    if (activeReaders.length > 0) {
      throw new LocalLayerError(
        'rotation_readers_running',
        'arm 后仍有非 readOnly 或 stale-readOnly C1 reader 心跳：rotation 拒绝',
      );
    }
    const readOnlyC1Pids = new Set(
      readers
        .filter((reader) => isBoundReadOnlyHeartbeat(reader, arm))
        .map((reader) => reader.pid),
    );
    for (const path of [join(this.root, '..', 'start.lock'), ...this.hostLockPaths]) {
      const pid = await this.liveLockPid(path);
      if (pid === null) continue;
      // 与 readOnly C1 reader 关联的 start/host lock 不执行 outbox，安全放行；
      // unattributed/pre-C1/非 readOnly C1 的锁仍阻止 rotation。
      if (readOnlyC1Pids.has(pid)) continue;
      throw new LocalLayerError(
        'rotation_readers_running',
        'arm 后 sidecar/daemon 启动锁仍存活：rotation 拒绝',
      );
    }
  }

  private buildRotationChild(
    parent: OutboxItem,
    input: OutboxRotationInput,
    now: number,
  ): OutboxItem {
    const childId = input.childId ?? `ob_${randomUUID()}`;
    if (!OUTBOX_ITEM_RE.test(childId) || childId === parent.id) {
      throw new LocalLayerError('invalid_outbox_item', 'rotation child id 格式非法或与父项相同');
    }
    const createdAt = input.createdAt ?? now;
    const parentExpiresAt = typeof parent.expiresAt === 'number' && parent.expiresAt > 0
      ? parent.expiresAt
      : Number.POSITIVE_INFINITY;
    const expiresAt = Math.min(
      createdAt + OUTBOX_MAX_QUEUE_MS,
      typeof input.expiresAt === 'number' && input.expiresAt > 0
        ? input.expiresAt
        : parentExpiresAt,
    );
    const childMeta = input.meta
      ? minimizeOutboxValue(input.meta) as OutboxItem['meta']
      : undefined;
    if (childMeta) {
      delete childMeta.lineageResetAt;
      delete childMeta.lineageResetFromGeneration;
    }
    return {
      version: 1,
      id: childId,
      requestId: input.requestId,
      endpoint: input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`,
      method: input.method ?? 'POST',
      body: minimizeOutboxValue(input.body),
      createdAt,
      expiresAt,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: parent.lineageRootId ?? parent.id,
      generation: (parent.generation ?? 0) + 1,
      // 手动 rotation 不增加自动拆批深度；child 继承父项的 splitDepth。
      splitDepth: parent.splitDepth ?? 0,
      parentId: parent.id,
      state: 'active',
      ...(childMeta ? { meta: childMeta } : {}),
    };
  }

  private async clearRotationIntent(path: string, _item?: OutboxItem): Promise<void> {
    const current = await readJsonFile<OutboxItem>(path);
    if (!isOutboxItem(current) || !current.rotationIntent) return;
    const next: OutboxItem = { ...current };
    delete next.rotationIntent;
    await writeJsonAtomic(path, next);
  }

  private async finalizeRotationParent(parent: OutboxItem, childId: string): Promise<OutboxItem> {
    const path = this.replacedPathFor(parent.id);
    const current = await readJsonFile<OutboxItem>(path);
    const source = isOutboxItem(current) ? current : parent;
    // 保留 rotationIntent 直到 child 已落盘；否则 replaced-state -> child 之间崩溃无法恢复。
    const next: OutboxItem = {
      ...source,
      state: 'replaced',
      replacedBy: childId,
    };
    await writeJsonAtomic(path, next);
    return next;
  }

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
  ): Promise<OutboxRotationResult> {
    const child = intent.child;
    if (!isOutboxItem(child)) {
      throw new LocalLayerError('rotation_conflict', 'rotation intent 缺少完整 child');
    }
    if (child.requestId !== intent.childRequestId
      || outboxBodyHash(child.body) !== intent.childBodyHash) {
      throw new LocalLayerError('rotation_conflict', 'rotation child bodyHash/requestId 校验失败');
    }
    const rootChildPath = this.pathFor(child.id);
    const existingChild = await readJsonFile<OutboxItem>(rootChildPath);
    const existingDeadChild = await readJsonFile<OutboxItem>(this.deadPathFor(child.id));
    const childExecutable = isOutboxItem(existingChild) && isExecutableOutboxState(existingChild.state);
    const childExists = childExecutable || isOutboxItem(existingDeadChild);
    const sameChild = (entry: OutboxItem | null, state: 'active' | 'dead'): boolean => Boolean(entry)
      && entry!.id === child.id
      && entry!.requestId === intent.childRequestId
      && entry!.endpoint === child.endpoint
      && entry!.method === child.method
      && entry!.createdAt === child.createdAt
      && entry!.state === state
      && entry!.lineageRootId === child.lineageRootId
      && entry!.parentId === child.parentId
      && entry!.generation === child.generation
      && entry!.splitDepth === child.splitDepth
      && entry!.expiresAt === child.expiresAt
      && entry!.meta?.replacementOf === child.meta?.replacementOf
      && outboxBodyHash(entry!.body) === intent.childBodyHash;
    if ((isOutboxItem(existingChild) && !sameChild(existingChild, 'active'))
      || (isOutboxItem(existingDeadChild) && !sameChild(existingDeadChild, 'dead'))) {
      throw new LocalLayerError('rotation_conflict', 'rotation child id 已被不同定义的项占用');
    }

    if (inRoot) {
      if (childExecutable) {
        // 正常 crash 不会出现 parent+child 同时可执行；这是人工复活/未知写。
        const failure: OutboxFailureView = {
          code: 'lineage_conflict',
          message: 'parent 与 child 同时出现在 active root：父项 dead，需人工处理',
          at: now,
          retryable: false,
          disposition: 'permanent',
          stage: 'rotation',
        };
        await this.deadLetterUnlocked(parent, 'lineage_conflict', failure);
        throw new LocalLayerError('rotation_conflict', 'lineage 同时存在两个可执行 leaf');
      }
      const parentPath = this.pathFor(parent.id);
      const replacedPath = this.replacedPathFor(parent.id);
      const conflictingReplaced = await readJsonFile<OutboxItem>(replacedPath);
      if (isOutboxItem(conflictingReplaced)) {
        throw new LocalLayerError('rotation_conflict', 'replaced/ 已存在同 id 的退休父项');
      }
      await mkdir(this.replacedRoot, { recursive: true, mode: 0o700 });
      // 先让父项离开 active root；旧 reader 只会看到 child 或空。
      try {
        await rename(parentPath, replacedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        throw new LocalLayerError('rotation_conflict', '父项在 rename 前已离开 active root');
      }
      await this.rotationFault?.('parent-renamed');
      const replacedParent: OutboxItem = {
        ...parent,
        state: 'replaced',
        replacedBy: child.id,
        ...(intent.accepted ? { rotationIntent: intent } : {}),
      };
      await writeJsonAtomic(replacedPath, replacedParent);
      await this.rotationFault?.('replaced-written');
    } else {
      // 父项已在 replaced/：把取代它的状态补齐（保留 intent），再写 child。
      await this.finalizeRotationParent(parent, child.id);
      await this.rotationFault?.('replaced-written');
    }

    if (!childExists) {
      try {
        await writeJsonAtomic(rootChildPath, child);
      } catch (error) {
        throw new LocalLayerError(
          'storage_full',
          `rotation child 写入失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
        );
      }
    }
    await this.rotationFault?.('child-written');

    const replacedPath = this.replacedPathFor(parent.id);
    const replaced = await readJsonFile<OutboxItem>(replacedPath);
    if (isOutboxItem(replaced)) {
      await this.clearRotationIntent(replacedPath, replaced);
    }
    await this.rotationFault?.('intent-cleared');
    // 成功的 rotation 消费 arm；后续启动的 C1 reader 可正常 replay。
    await rm(this.rotationArmPath(), { force: true }).catch(() => undefined);

    const finalChild = await readJsonFile<OutboxItem>(rootChildPath)
      ?? await readJsonFile<OutboxItem>(this.deadPathFor(child.id));
    const finalParent = await readJsonFile<OutboxItem>(replacedPath);
    if (!isOutboxItem(finalChild) || !isOutboxItem(finalParent)) {
      throw new LocalLayerError('rotation_conflict', 'rotation 完成后父/子项不可读');
    }
    return { parent: finalParent, child: finalChild };
  }

  /**
   * C1 rotation：body-change 时在同一 lineage 内退休父项并创建 child。
   * C1 只允许显式 `outbox rotation arm --readers-stopped`；readerFloor 不再自动放行。
   */
  async rotateLineage(input: OutboxRotationInput): Promise<OutboxRotationResult> {
    return this.exclusive(async () => {
      if (this.recoveryBlockedFlag) {
        throw new LocalLayerError('recovery_blocked', 'outbox recovery 尚未完成：拒绝 rotation');
      }
      await this.init();
      const now = input.now ?? this.now();
      const owner = `rot_${randomUUID()}`;
      await this.acquireRotationLock(this.rotationLockPath(), 'mutation', owner, now);
      try {
        return await this.rotateLineageWithMutationLock(input, now, owner);
      } finally {
        await this.releaseRotationLock(this.rotationLockPath(), owner);
      }
    });
  }

  private async rotateLineageWithMutationLock(
    input: OutboxRotationInput,
    now: number,
    mutationOwner: string,
  ): Promise<OutboxRotationResult> {
    if (!this.lineagesNormalized) {
      const report = await this.normalizeLineagesUnlocked(now);
      this.assertNormalizationApplied(report);
    }
    const parentPath = this.pathFor(input.parentId);
    const parent = await readJsonFile<OutboxItem>(parentPath);
    if (!isOutboxItem(parent)) {
      return this.rotateReplacedIdempotent(input, now);
    }
    const lineageRootId = parent.lineageRootId ?? parent.id;
    return await this.withLineageLock(lineageRootId, mutationOwner, now, async () => (
      this.rotateActiveParentLocked(input, now, {
        mutationOwner,
        lineageOwner: mutationOwner,
      })
    ));
  }

  private async rotateReplacedIdempotent(
    input: OutboxRotationInput,
    now: number,
  ): Promise<OutboxRotationResult> {
    const replaced = await readJsonFile<OutboxItem>(this.replacedPathFor(input.parentId));
    if (!isOutboxItem(replaced) || !replaced.replacedBy) {
      throw new LocalLayerError('rotation_parent_missing', 'rotation 父项不在 active root');
    }
    const existingChild = await readJsonFile<OutboxItem>(this.pathFor(replaced.replacedBy));
    if (!existingChild || !isExecutableOutboxState(existingChild.state)) {
      throw new LocalLayerError('rotation_parent_missing', 'rotation 父项不在 active root');
    }
    if (input.childId !== undefined && input.childId !== existingChild.id) {
      throw new LocalLayerError(
        'rotation_conflict',
        'replaced.replacedBy 幂等 child 与本次 input 的完整 tuple/definition 不一致',
      );
    }
    if (existingChild.id !== replaced.replacedBy) {
      throw new LocalLayerError(
        'rotation_conflict',
        'replaced.replacedBy 幂等 child 与本次 input 的完整 tuple/definition 不一致',
      );
    }
    const expectedChild = this.buildRotationChild({ ...replaced }, {
      ...input,
      childId: existingChild.id,
    }, now);
    const same = existingChild.requestId === expectedChild.requestId
      && existingChild.endpoint === expectedChild.endpoint
      && existingChild.method === expectedChild.method
      && existingChild.createdAt === expectedChild.createdAt
      && existingChild.expiresAt === expectedChild.expiresAt
      && existingChild.lineageRootId === expectedChild.lineageRootId
      && existingChild.parentId === expectedChild.parentId
      && existingChild.generation === expectedChild.generation
      && existingChild.splitDepth === expectedChild.splitDepth
      && existingChild.state === 'active'
      && stableJson(existingChild.meta ?? null) === stableJson(expectedChild.meta ?? null)
      && outboxBodyHash(existingChild.body) === outboxBodyHash(expectedChild.body)
      && typeof existingChild.meta?.lineageNormalizationError !== 'string';
    if (!same) {
      throw new LocalLayerError(
        'rotation_conflict',
        'replaced.replacedBy 幂等 child 与本次 input 的完整 tuple/definition 不一致',
      );
    }
    return { parent: replaced, child: existingChild };
  }

  /** 调用方已持有 mutation + 当前 lineage lock。 */
  private async rotateActiveParentLocked(
    input: OutboxRotationInput,
    now: number,
    {
      mutationOwner,
      lineageOwner,
    }: { mutationOwner: string; lineageOwner: string },
  ): Promise<OutboxRotationResult> {
    const parentPath = this.pathFor(input.parentId);
    let parent = await readJsonFile<OutboxItem>(parentPath);
    if (!isOutboxItem(parent)) {
      throw new LocalLayerError('rotation_parent_missing', 'rotation 父项在加锁后消失');
    }
    if (!isExecutableOutboxState(parent.state) || parent.replacedBy
      || isReplacementIntent(parent.replacementIntent)) {
      throw new LocalLayerError('rotation_conflict', '父项已不是 active leaf / 存在 pending replacement intent');
    }
    await this.assertLineageUnambiguous(parent);
    const lineageRootId = parent.lineageRootId ?? parent.id;
    const parentGeneration = typeof parent.generation === 'number' ? parent.generation : 0;
    const childGeneration = parentGeneration + 1;
    if (childGeneration > OUTBOX_MAX_GENERATION) {
      // 上限是 5 代；parent=5 不得生成 child=6。dead-letter 记录尝试代 6，
      // 这样 reset-lineage 仍按 generation>5 的既有语义放行（ambiguous 为空时）。
      const exhaustedGeneration = Math.max(parentGeneration, OUTBOX_MAX_GENERATION + 1);
      const failure: OutboxFailureView = {
        code: 'rebuild_generation_exhausted',
        message: `lineage child generation ${childGeneration} 超过上限 ${OUTBOX_MAX_GENERATION}`,
        at: now,
        retryable: false,
        disposition: 'permanent',
        stage: 'rotation',
      };
      await this.deadLetterUnlocked(
        { ...parent, generation: exhaustedGeneration },
        'rebuild_generation_exhausted',
        failure,
      );
      throw new LocalLayerError('rebuild_generation_exhausted', 'lineage generation 已耗尽');
    }
    if (isRotationIntent(parent.rotationIntent) && parent.rotationIntent.accepted !== true) {
      // 上次崩溃留下未 accepted 的 intent：没有 rename 发生，安全清除。
      await this.clearRotationIntent(parentPath, parent);
      parent = await readJsonFile<OutboxItem>(parentPath);
      if (!isOutboxItem(parent)) {
        throw new LocalLayerError('rotation_parent_missing', '清除未接受 intent 后父项消失');
      }
    }
    if (isRotationIntent(parent.rotationIntent) && parent.rotationIntent.accepted === true) {
      return this.completeRotation(parent, parent.rotationIntent, { now, inRoot: true });
    }
    // P1-1：同一 lineage 已有其他 executable leaf/descendant 时，绝不新建 rotation child。
    await this.assertNoOtherExecutableLeaf(parent, 'rotation_conflict');

    await this.checkRotationBarrier(parent, now);
    const child = this.buildRotationChild(parent, input, now);
    let childBytes: number;
    try {
      childBytes = itemBytes(child);
    } catch {
      throw new LocalLayerError('invalid_outbox_item', 'rotation child 请求体不可序列化');
    }
    const remaining = (await this.readItems())
      .filter((entry) => entry.id !== parent!.id && entry.id !== child.id);
    const remainingBytes = remaining.reduce((total, entry) => total + itemBytes(entry), 0);
    if (remaining.length + 1 > this.maxItems || remainingBytes + childBytes > this.maxBytes) {
      throw new LocalLayerError('outbox_full', 'outbox 无法容纳 rotation child；父项保持 active');
    }

    const intent: OutboxRotationIntent<OutboxItem> = {
      version: 1,
      accepted: false,
      reason: input.reason ?? 'body_change',
      createdAt: now,
      owner: lineageOwner,
      parentId: parent.id,
      lineageRootId,
      generation: child.generation ?? 0,
      child,
      childBodyHash: outboxBodyHash(child.body),
      childRequestId: child.requestId,
    };
    await this.rotationFault?.('before-intent');
    const prepared: OutboxItem = { ...parent, rotationIntent: intent };
    await writeJsonAtomic(parentPath, prepared);
    await this.rotationFault?.('intent-prepared');

    // 先写 intent 再等待父项 lease：等待期间新 replay 已被 mutation lock 挡住。
    let fresh = await readJsonFile<OutboxItem>(parentPath);
    if (!isOutboxItem(fresh)) {
      throw new LocalLayerError('rotation_parent_missing', '写 intent 后父项消失');
    }
    const leaseUntil = typeof fresh.replayLeaseUntil === 'number' ? fresh.replayLeaseUntil : 0;
    if (leaseUntil > this.now()) {
      const maxWait = Math.max(
        0,
        input.maxLeaseWaitMs ?? Math.max(OUTBOX_REPLAY_LEASE_MS, 65_000),
      );
      const wait = Math.min(Math.max(0, leaseUntil - this.now()), maxWait);
      let remainingWait = wait;
      while (remainingWait > 0) {
        // 分片等待并持续刷新 mutation/lineage lock heartbeat；30s lock lease 不应
        // 在 65s 父项 lease 等待期间过期。
        const chunk = Math.min(
          remainingWait,
          Math.max(1, Math.floor(OUTBOX_ROTATION_LOCK_LEASE_MS / 3)),
        );
        const mutationHeld = await this.refreshRotationLock(this.rotationLockPath(), mutationOwner, this.now());
        const lineageHeld = await this.refreshRotationLock(this.lineageLockPath(lineageRootId), lineageOwner, this.now());
        if (!mutationHeld || !lineageHeld) {
          throw new LocalLayerError('rotation_lock_held', '等待父项 lease 时失去 rotation lock');
        }
        await this.sleep(chunk);
        remainingWait -= chunk;
      }
      const mutationHeld = await this.refreshRotationLock(this.rotationLockPath(), mutationOwner, this.now());
      const lineageHeld = await this.refreshRotationLock(this.lineageLockPath(lineageRootId), lineageOwner, this.now());
      if (!mutationHeld || !lineageHeld) {
        throw new LocalLayerError('rotation_lock_held', '等待父项 lease 后失去 rotation lock');
      }
      fresh = await readJsonFile<OutboxItem>(parentPath);
      if (!isOutboxItem(fresh)) {
        throw new LocalLayerError('rotation_parent_missing', '等待 lease 后父项消失');
      }
      if (typeof fresh.replayLeaseUntil === 'number' && fresh.replayLeaseUntil > this.now()) {
        // 被拒绝的 rotation 必须清除 durable intent；recovery 不得执行它。
        await this.clearRotationIntent(parentPath, fresh);
        throw new LocalLayerError('rotation_parent_leased', '父项 replay lease 仍有效；rotation 拒绝');
      }
    }

    const accepted: OutboxItem = {
      ...fresh,
      rotationIntent: { ...intent, accepted: true },
    };
    await writeJsonAtomic(parentPath, accepted);
    await this.rotationFault?.('intent-accepted');
    return this.completeRotation(accepted, accepted.rotationIntent!, { now, inRoot: true });
  }

  /**
   * 启动 recovery：只执行 accepted intent；prepared intent 一律清除。
   * 先把所有 intent 收口，再强制每个 lineage 至多一个可执行 leaf。
   */
  /**
   * C1.1 replacement intent recovery：只处理 accepted replacementIntent。
   * parent 可能仍在 active（intent-prepared 崩溃）或已在 pending-replacements；
   * 统一在 lineage lock 内恢复为 child active + parent dead，绝不留双 active leaf。
   */
  private async recoverReplacementsUnlocked(now: number, blocked: ReadonlySet<string> = new Set()): Promise<void> {
    const active = await this.readRawItems(this.root);
    const activeIntents = active.filter((item) => (
      isReplacementIntent(item.replacementIntent) && !this.isBlockedLineageItem(item, blocked)
    ));
    const handled = new Set<string>();
    for (const item of activeIntents) {
      const lineageRootId = item.lineageRootId ?? item.id;
      await this.withLineageLock(lineageRootId, `replace_recovery_${randomUUID()}`, now, async () => {
        const current = await readJsonFile<OutboxItem>(this.pathFor(item.id));
        if (!isOutboxItem(current) || !isReplacementIntent(current.replacementIntent)
          || this.isBlockedLineageItem(current, blocked)) return;
        await ensurePrivateDir(this.replacementPendingRoot);
        await rename(this.pathFor(current.id), this.replacementPendingPathFor(current.id));
        await this.finishReplacementPending(current.id, now);
        handled.add(current.id);
      });
    }

    const entries = await readdir(this.replacementPendingRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -'.json'.length);
      if (handled.has(id)) continue;
      const pendingItem = await readJsonFile<OutboxItem>(this.replacementPendingPathFor(id));
      if (!isOutboxItem(pendingItem) || !isReplacementIntent(pendingItem.replacementIntent)) continue;
      if (this.isBlockedLineageItem(pendingItem, blocked)) continue;
      const lineageRootId = pendingItem.lineageRootId ?? pendingItem.id;
      await this.withLineageLock(lineageRootId, `replace_recovery_${randomUUID()}`, now, async () => {
        await this.finishReplacementPending(id, now);
      });
    }
  }

  private async finishReplacementPending(id: string, now: number): Promise<void> {
    const pendingPath = this.replacementPendingPathFor(id);
    const pendingItem = await readJsonFile<OutboxItem>(pendingPath);
    const intent = pendingItem?.replacementIntent;
    if (!isOutboxItem(pendingItem) || !isReplacementIntent(intent)) {
      if (pendingItem) {
        throw new LocalLayerError('rotation_conflict', 'replacement pending 文件缺少合法 intent');
      }
      return;
    }
    const child = intent.child;
    if (!isOutboxItem(child)
      || child.requestId !== intent.childRequestId
      || outboxBodyHash(child.body) !== intent.childBodyHash
      || child.lineageRootId !== (pendingItem.lineageRootId ?? pendingItem.id)
      || child.parentId !== pendingItem.id
      || child.generation !== (pendingItem.generation ?? 0)
      || child.splitDepth !== (pendingItem.splitDepth ?? 0) + 1
      || child.createdAt <= pendingItem.createdAt
      || child.meta?.replacementOf !== pendingItem.id) {
      throw new LocalLayerError('rotation_conflict', 'replacement intent 的 child tuple 不一致');
    }
    const sameDefinition = (entry: OutboxItem): boolean => entry.requestId === child.requestId
      && entry.endpoint === child.endpoint && entry.method === child.method
      && stableJson(entry.body) === stableJson(child.body)
      && outboxBodyHash(entry.body) === outboxBodyHash(child.body);
    const sameTuple = (entry: OutboxItem, state: 'active' | 'dead'): boolean => (
      entry.id === child.id
      && entry.lineageRootId === child.lineageRootId
      && entry.parentId === child.parentId
      && entry.generation === child.generation
      && entry.splitDepth === child.splitDepth
      && entry.meta?.replacementOf === pendingItem.id
      && entry.state === state
      && entry.createdAt === child.createdAt
      && entry.expiresAt === child.expiresAt
    );
    const childPath = this.pathFor(child.id);
    const existingChild = await readJsonFile<OutboxItem>(childPath);
    const existingDeadChild = await readJsonFile<OutboxItem>(this.deadPathFor(child.id));
    if (isOutboxItem(existingChild)) {
      if (!sameDefinition(existingChild) || !sameTuple(existingChild, 'active')) {
        throw new LocalLayerError('rotation_conflict', 'replacement recovery child 定义/lineage 不一致');
      }
    } else if (isOutboxItem(existingDeadChild)) {
      if (!sameDefinition(existingDeadChild) || !sameTuple(existingDeadChild, 'dead')) {
        throw new LocalLayerError('rotation_conflict', 'replacement recovery dead child 定义/lineage 不一致');
      }
    } else {
      const remaining = (await this.readItems()).filter((entry) => entry.id !== child.id);
      const childBytes = itemBytes(child);
      const remainingBytes = remaining.reduce((total, entry) => total + itemBytes(entry), 0);
      if (remaining.length + 1 > this.maxItems || remainingBytes + childBytes > this.maxBytes) {
        throw new LocalLayerError('outbox_full', 'replacement recovery 无法容纳 child');
      }
      await writeJsonAtomic(childPath, child);
    }
    const deadParent: OutboxItem = { ...pendingItem };
    delete deadParent.replacementIntent;
    if (!await this.deadLetterUnlocked(deadParent, intent.error, intent.failure)) {
      throw new LocalLayerError('rotation_conflict', 'replacement recovery 无法退休 parent');
    }
    await rm(pendingPath, { force: true }).catch(() => undefined);
    void now;
  }

  async recoverRotations({ now = this.now() }: { now?: number } = {}): Promise<void> {
    await this.exclusive(async () => {
      await this.init();
      const owner = `rot_recovery_${randomUUID()}`;
      // 不吞 rotation_lock_held：pending replacement/rotation 未恢复必须显式 blocked/retry。
      await this.acquireRotationLock(this.rotationLockPath(), 'mutation', owner, now);
      try {
        await this.recoverRotationsUnderMutationLock(now);
      } finally {
        await this.releaseRotationLock(this.rotationLockPath(), owner);
      }
    });
  }

  /** 调用方已持有 mutation lock。normalize 有 error 时 fail closed，绝不在 legacy generation 上继续。 */
  private async recoverRotationsUnderMutationLock(now: number): Promise<void> {
    const report = await this.normalizeLineagesUnlocked(now);
    const lockError = report.errors.find((entry) => entry.error === 'rotation_lock_held');
    if (lockError) {
      throw new LocalLayerError(
        'rotation_lock_held',
        'outbox lineage normalize 被并发 lineage lock 阻塞，拒绝继续 recovery',
      );
    }
    // 永久 normalization 错误已写 marker：只跳过 blocked lineage，不 winner/dead-letter。
    const blocked = await this.blockedLineageKeys();
    for (const error of report.errors) blocked.add(error.lineageRootId);
    const owner = `rot_recovery_${randomUUID()}`;
    const active = await this.readRawItems(this.root);
    for (const item of active) {
      if (!isRotationIntent(item.rotationIntent)) continue;
      if (this.isBlockedLineageItem(item, blocked)) continue;
      const lineageRootId = item.lineageRootId ?? item.id;
      await this.withLineageLock(lineageRootId, owner, now, async () => {
        const current = await readJsonFile<OutboxItem>(this.pathFor(item.id));
        if (!isOutboxItem(current) || !isRotationIntent(current.rotationIntent)) return;
        if (this.isBlockedLineageItem(current, blocked)) return;
        if (current.rotationIntent.accepted !== true) {
          await this.clearRotationIntent(this.pathFor(current.id), current);
          return;
        }
        try {
          await this.completeRotation(current, current.rotationIntent, { now, inRoot: true });
        } catch (error) {
          if (!(error instanceof LocalLayerError) || error.code !== 'rotation_conflict') throw error;
        }
      });
    }
    const replaced = await this.readReplacedItems();
    for (const item of replaced) {
      if (!isRotationIntent(item.rotationIntent)) continue;
      if (this.isBlockedLineageItem(item, blocked)) continue;
      const lineageRootId = item.lineageRootId ?? item.id;
      await this.withLineageLock(lineageRootId, owner, now, async () => {
        const current = await readJsonFile<OutboxItem>(this.replacedPathFor(item.id));
        if (!isOutboxItem(current) || !isRotationIntent(current.rotationIntent)) return;
        if (this.isBlockedLineageItem(current, blocked)) return;
        if (current.rotationIntent.accepted !== true) {
          await this.clearRotationIntent(this.replacedPathFor(current.id), current);
          return;
        }
        try {
          await this.completeRotation(current, current.rotationIntent, { now, inRoot: false });
        } catch (error) {
          if (!(error instanceof LocalLayerError) || error.code !== 'rotation_conflict') throw error;
        }
      });
    }
    await this.recoverReplacementsUnlocked(now, blocked);
    await this.recoverRevivalIntentsUnlocked(now);
    await this.enforceSingleExecutableLeaf(now, blocked);
  }

  private async blockedLineageKeys(): Promise<Set<string>> {
    const all = [
      ...await this.readRawItems(this.root),
      ...await this.readRawItems(this.deadRoot),
      ...await this.readReplacedItems(),
      ...await this.readRawItems(this.replacementPendingRoot),
    ];
    const blocked = new Set<string>();
    for (const item of all) {
      if (typeof item.meta?.lineageNormalizationError !== 'string') continue;
      blocked.add(item.id);
      blocked.add(item.lineageRootId ?? item.id);
    }
    return blocked;
  }

  private isBlockedLineageItem(item: OutboxItem, blocked: ReadonlySet<string>): boolean {
    return typeof item.meta?.lineageNormalizationError === 'string'
      || blocked.has(item.id)
      || blocked.has(item.lineageRootId ?? item.id);
  }

  private sameRevivalDefinition(current: OutboxItem, expected: OutboxItem): boolean {
    const stableMeta = (item: OutboxItem): string => {
      const meta = { ...(item.meta ?? {}) };
      // normalize 在 partial rollback window 可能写下的诊断 marker 不属于定义 fence。
      delete meta.lineageNormalizationError;
      return stableJson(meta);
    };
    return current.id === expected.id
      && current.requestId === expected.requestId
      && current.endpoint === expected.endpoint
      && current.method === expected.method
      && stableJson(current.body) === stableJson(expected.body)
      && current.createdAt === expected.createdAt
      && (current.expiresAt ?? null) === (expected.expiresAt ?? null)
      && (current.lineageRootId ?? current.id) === (expected.lineageRootId ?? expected.id)
      && (current.parentId ?? null) === (expected.parentId ?? null)
      && (current.generation ?? 0) === (expected.generation ?? 0)
      && (current.splitDepth ?? 0) === (expected.splitDepth ?? 0)
      && (current.state ?? 'active') === (expected.state ?? 'active')
      && current.attempts === expected.attempts
      && (current.lastAttemptAt ?? null) === (expected.lastAttemptAt ?? null)
      && (current.lastError ?? null) === (expected.lastError ?? null)
      && (current.nextAttemptAt ?? null) === (expected.nextAttemptAt ?? null)
      && (current.deadAt ?? null) === (expected.deadAt ?? null)
      && (current.error ?? null) === (expected.error ?? null)
      && (current.failureStage ?? null) === (expected.failureStage ?? null)
      && stableJson(current.lastFailure ?? null) === stableJson(expected.lastFailure ?? null)
      && stableJson(current.failures ?? null) === stableJson(expected.failures ?? null)
      && stableJson(current.rotationIntent ?? null) === stableJson(expected.rotationIntent ?? null)
      && stableJson(current.replacementIntent ?? null) === stableJson(expected.replacementIntent ?? null)
      && stableMeta(current) === stableMeta(expected);
  }

  /** 终端 dead（如 generation-exhausted dead-letter）与 revived 项同一身份，仅终态字段不同。 */
  private sameRevivalTerminalIdentity(current: OutboxItem, expected: OutboxItem): boolean {
    const stableMeta = (item: OutboxItem): string => {
      const meta = { ...(item.meta ?? {}) };
      delete meta.lineageNormalizationError;
      return stableJson(meta);
    };
    return current.id === expected.id
      && current.requestId === expected.requestId
      && current.endpoint === expected.endpoint
      && current.method === expected.method
      && stableJson(current.body) === stableJson(expected.body)
      && current.createdAt === expected.createdAt
      && (current.expiresAt ?? null) === (expected.expiresAt ?? null)
      && (current.lineageRootId ?? current.id) === (expected.lineageRootId ?? expected.id)
      && (current.parentId ?? null) === (expected.parentId ?? null)
      && current.state === 'dead'
      && stableMeta(current) === stableMeta(expected);
  }

  private async recoverRevivalIntentsUnlocked(
    now: number,
  ): Promise<void> {
    const entries = await readdir(this.revivalIntentRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(this.revivalIntentRoot, entry.name);
      const intent = revivalIntentOf(await readJsonFile<unknown>(path));
      if (!intent) continue;
      // 即使 partial rollback 暂时产生 active+dead 同 ID duplicate，也必须先按 definition fence
      // 收口 revival intent，避免 blocked lineage 永久阻塞唯一 parent 恢复。
      await this.withLineageLock(
        intent.lineageRootId,
        `revival_recovery_${randomUUID()}`,
        now,
        async () => (
          (intent.kind ?? 'revival') === 'reenqueue'
            ? this.recoverReenqueueIntent(path, intent)
            : this.rollbackRevivalIntent(path, intent)
        ),
      );
    }
  }

  /**
   * 幂等回滚 revival intent：先恢复原 dead，再移除 active；任一步失败保留 intent 供后续恢复。
   * 只回滚与 intent 定义（id+请求/正文/lineage/meta）完全匹配的项，绝不删除后来同 ID 的不同定义。
   */
  private async rollbackRevivalIntent(path: string, intent: StoredRevivalIntent): Promise<void> {
    const id = intent.id;
    const activePath = this.pathFor(id);
    const deadPath = this.deadPathFor(id);
    const replacedPath = this.replacedPathFor(id);
    const reconcilePath = join(this.reconcileRoot, `${id}.json`);
    const active = await readJsonFile<OutboxItem>(activePath);
    const dead = await readJsonFile<OutboxItem>(deadPath);
    const replaced = await readJsonFile<OutboxItem>(replacedPath);

    if (!isOutboxItem(active) && isOutboxItem(replaced)) {
      if (!isRotationIntent(replaced.rotationIntent)
        && (replaced.state === 'replaced' || replaced.replacedBy)) {
        await rm(path, { force: true });
        return;
      }
      // parent 已进入 replaced 且 rotationIntent 待 recovery 收口：保留 intent。
      return;
    }
    if (isOutboxItem(active)) {
      const matchesRevived = this.sameRevivalDefinition(active, intent.revived);
      const matchesOriginal = this.sameRevivalDefinition(active, intent.originalDead);
      if (!matchesRevived && !matchesOriginal) {
        // 定义 fence：后来同 ID 不同定义项；不触碰 active/dead，只清理过期 intent。
        await rm(path, { force: true });
        return;
      }
      if (!isOutboxItem(dead)) {
        try {
          await writeJsonAtomic(deadPath, intent.originalDead);
        } catch (error) {
          throw new LocalLayerError(
            'storage_full',
            `revival rollback restore dead 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent 待恢复`,
          );
        }
      } else {
        // deadPath 已有内容（原 dead / generation-exhausted 终态 / 后来同 ID 不同定义）：
        // 绝不无条件覆盖；只在匹配原/终态定义时清理 reconcile 辅助状态。
        const matchesDead = this.sameRevivalDefinition(dead, intent.originalDead)
          || this.sameRevivalTerminalIdentity(dead, intent.originalDead)
          || this.sameRevivalTerminalIdentity(dead, intent.revived);
        if (matchesDead) await rm(reconcilePath, { force: true }).catch(() => undefined);
      }
      try {
        await this.revivalFault?.('before-remove-active');
        await this.removeExecutablePath(activePath);
      } catch (error) {
        throw new LocalLayerError(
          'storage_full',
          `revival rollback remove active 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent 待恢复`,
        );
      }
      if (!isOutboxItem(dead)) {
        // dead 刚由 originalDead 恢复；清理 reconcile 辅助状态。
        await rm(reconcilePath, { force: true }).catch(() => undefined);
      }
      await rm(path, { force: true });
      return;
    }
    // active 缺失且没有 replaced：先看 dead path 是否已有内容（可能是原 dead、generation-
    // exhausted 等新终态，或后来同 ID 的不同定义 dead）。definition/terminal fence 下绝不覆盖。
    if (isOutboxItem(dead)) {
      const matchesOriginal = this.sameRevivalDefinition(dead, intent.originalDead);
      const matchesTerminal = this.sameRevivalTerminalIdentity(dead, intent.revived)
        || this.sameRevivalTerminalIdentity(dead, intent.originalDead);
      if (matchesOriginal || matchesTerminal) {
        await rm(reconcilePath, { force: true }).catch(() => undefined);
      }
      // 后来同 ID 不同定义 dead：只清 intent，保留 dead 不被 originalDead 覆盖。
      await rm(path, { force: true });
      return;
    }
    // dead 也缺失：从 intent durable snapshot 恢复原 dead，清理 reconcile/intent。
    try {
      await writeJsonAtomic(deadPath, intent.originalDead);
      await rm(reconcilePath, { force: true }).catch(() => undefined);
      await rm(path, { force: true });
    } catch (error) {
      throw new LocalLayerError(
        'storage_full',
        `revival rollback restore dead 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent 待恢复`,
      );
    }
  }

  /** 幂等收口 simple-dead 原子 re-enqueue intent：active 成功则只清 aside/intent；否则恢复 dead。 */
  private async recoverReenqueueIntent(
    path: string,
    intent: StoredRevivalIntent,
  ): Promise<void> {
    const id = intent.id;
    const activePath = this.pathFor(id);
    const deadPath = this.deadPathFor(id);
    const asidePath = this.reenqueueAsidePathFor(id);
    const reconcilePath = join(this.reconcileRoot, `${id}.json`);
    const active = await readJsonFile<OutboxItem>(activePath);
    const dead = await readJsonFile<OutboxItem>(deadPath);
    const aside = await readJsonFile<OutboxItem>(asidePath);
    if (isOutboxItem(active)) {
      if (this.sameRevivalDefinition(active, intent.revived)) {
        await rm(asidePath, { force: true });
        await rm(reconcilePath, { force: true }).catch(() => undefined);
        await rm(path, { force: true });
        return;
      }
      // 后来同 ID 不同定义 active：definition fence 不触碰 active/dead，仅清理旧 aside/intent。
      await rm(asidePath, { force: true }).catch(() => undefined);
      await rm(path, { force: true });
      return;
    }
    // active 缺失：回滚 enqueue，恢复旧 dead（不覆盖后来同 ID 不同定义 dead）。
    if (isOutboxItem(dead)) {
      if (!this.sameRevivalDefinition(dead, intent.originalDead)
        && !this.sameRevivalTerminalIdentity(dead, intent.originalDead)) {
        // dead path 是后来不同定义项：保留 dead，清理旧 aside/intent。
        await rm(asidePath, { force: true }).catch(() => undefined);
        await rm(path, { force: true });
        return;
      }
      await rm(asidePath, { force: true }).catch(() => undefined);
      await rm(reconcilePath, { force: true }).catch(() => undefined);
      await rm(path, { force: true });
      return;
    }
    if (isOutboxItem(aside) && this.sameRevivalDefinition(aside, intent.originalDead)) {
      await rename(asidePath, deadPath);
    } else {
      await writeJsonAtomic(deadPath, intent.originalDead);
      await rm(asidePath, { force: true }).catch(() => undefined);
    }
    await rm(reconcilePath, { force: true }).catch(() => undefined);
    await rm(path, { force: true });
  }

  private async revivalIntentsTouching(id: string): Promise<string[]> {
    const entries = await readdir(this.revivalIntentRoot, { withFileTypes: true }).catch(() => []);
    const matches: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(this.revivalIntentRoot, entry.name);
      const intent = revivalIntentOf(await readJsonFile<unknown>(path));
      if (!intent) {
        if (entry.name === `${id}.json`) matches.push(path);
        continue;
      }
      if (intent.id === id
        || intent.lineageRootId === id
        || intent.originalDead.id === id
        || intent.revived.id === id) {
        matches.push(path);
      }
    }
    return matches;
  }

  private async removeRevivalIntentsTouching(id: string): Promise<number> {
    let removed = 0;
    for (const path of await this.revivalIntentsTouching(id)) {
      try {
        await rm(path, { force: true });
        removed += 1;
      } catch {
        // 不存在/已清除即未删除。
      }
    }
    return removed;
  }

  /**
   * 同一 lineage（含 parentId/replacementOf/replacedBy/lineageRootId 传递闭包）至多一个
   * executable active leaf。即使非 winner 仍有 live replay lease，也必须立即转为非可执行，
   * 绝不能等 lease 过期后出现双执行；in-flight replayer 的 renew 会因 active 消失返回 false。
   */
  private async enforceSingleExecutableLeaf(now: number, blocked: ReadonlySet<string> = new Set()): Promise<void> {
    const active = await this.readItems();
    if (active.length <= 1) return;
    const all = [
      ...active,
      ...await this.readRawItems(this.deadRoot),
      ...await this.readReplacedItems(),
      ...await this.readRawItems(this.replacementPendingRoot),
    ];
    const parent = new Map<string, string>();
    const find = (key: string): string => {
      let current = key;
      while (parent.get(current) !== undefined && parent.get(current) !== current) {
        current = parent.get(current)!;
      }
      return current;
    };
    const ensure = (key: string): void => {
      if (!parent.has(key)) parent.set(key, key);
    };
    const union = (left: string, right: string): void => {
      ensure(left);
      ensure(right);
      const l = find(left);
      const r = find(right);
      if (l !== r) parent.set(r, l);
    };
    for (const item of all) {
      ensure(item.id);
      if (typeof item.lineageRootId === 'string' && item.lineageRootId.length > 0) {
        union(item.id, `root\u0000${item.lineageRootId}`);
      }
      if (typeof item.parentId === 'string') union(item.id, item.parentId);
      if (typeof item.replacedBy === 'string') union(item.id, item.replacedBy);
      if (typeof item.meta?.replacementOf === 'string') union(item.id, item.meta.replacementOf);
    }
    const groups = new Map<string, OutboxItem[]>();
    for (const item of active) {
      const root = find(item.id);
      const group = groups.get(root) ?? [];
      group.push(item);
      groups.set(root, group);
    }
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      if (group.some((item) => this.isBlockedLineageItem(item, blocked))) continue;
      const winner = [...group].sort((a, b) => (
        (b.generation ?? 0) - (a.generation ?? 0)
        || (b.splitDepth ?? 0) - (a.splitDepth ?? 0)
        || b.createdAt - a.createdAt
        || a.id.localeCompare(b.id)
      ))[0]!;
      for (const item of group) {
        if (item.id === winner.id) continue;
        const lineageRootId = item.lineageRootId ?? item.id;
        try {
          await this.withLineageLock(lineageRootId, `enforce_leaf_${randomUUID()}`, now, async () => {
            const currentActive = await readJsonFile<OutboxItem>(this.pathFor(item.id));
            if (!isOutboxItem(currentActive) || !isExecutableOutboxState(currentActive.state)
              || currentActive.replacedBy) return;
            const winnerActive = await readJsonFile<OutboxItem>(this.pathFor(winner.id));
            if (!isOutboxItem(winnerActive) || !isExecutableOutboxState(winnerActive.state)
              || winnerActive.replacedBy) return;
            const failure: OutboxFailureView = {
              code: 'lineage_conflict',
              message: '同一 lineage 存在多个可执行 leaf；保留最新 generation/splitDepth，其余显式 dead',
              at: now,
              retryable: false,
              disposition: 'permanent',
              stage: 'rotation',
            };
            await this.deadLetterUnlocked(currentActive, 'lineage_conflict', failure);
          });
        } catch (error) {
          if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') continue;
          throw error;
        }
      }
    }
  }

  /** 人工/C2 清除整条 lineage 的 possibleCommit 粘滞闩；C1 只提供 not-committed 路径。 */
  async resolveAmbiguousNotCommitted(
    id: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxItem | null> {
    if (this.recoveryBlockedFlag) return null;
    return this.exclusive(async () => {
      await this.init();
      const readPrimary = async (): Promise<OutboxItem | null> => {
        for (const path of [this.pathFor(id), this.deadPathFor(id), this.replacedPathFor(id)]) {
          const item = await readJsonFile<OutboxItem>(path);
          if (isOutboxItem(item)) return item;
        }
        return null;
      };
      const initial = await readPrimary();
      if (!initial) return null;
      if (typeof initial.replayLeaseUntil === 'number' && initial.replayLeaseUntil > now) return null;
      if (this.hasExecutionFence(initial)) {
        if (typeof initial.meta?.lineageNormalizationError === 'string') {
          throw new LocalLayerError(
            'lineage_normalization_blocked',
            'outbox lineage 无法安全归一化，拒绝 resolve 写入',
          );
        }
        return null;
      }
      const lineageRootId = initial.lineageRootId ?? initial.id;
      const lineageOwner = `resolve_${randomUUID()}`;
      try {
        return await this.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          const primary = await readPrimary();
          if (!primary) return null;
          if (typeof primary.replayLeaseUntil === 'number' && primary.replayLeaseUntil > now) return null;
          if (this.hasExecutionFence(primary)) {
            if (typeof primary.meta?.lineageNormalizationError === 'string') {
              throw new LocalLayerError(
                'lineage_normalization_blocked',
                'outbox lineage 无法安全归一化，拒绝 resolve 写入',
              );
            }
            return null;
          }
          let updatedPrimary = primary;
          const members = await this.readLineageMembers(primary);
          if (members.some((member) => typeof member.meta?.lineageNormalizationError === 'string')) {
            throw new LocalLayerError(
              'lineage_normalization_blocked',
              'outbox lineage 无法安全归一化，拒绝 resolve 写入',
            );
          }
          if (members.some((member) => (
            typeof member.replayLeaseUntil === 'number' && member.replayLeaseUntil > now
          ))) return null;
          for (const member of members) {
            if (!isAmbiguousItem(member)) continue;
            const path = await this.findItemPath(member.id);
            if (!path) continue;
            const next: OutboxItem = {
              ...member,
              meta: {
                ...(member.meta ?? {}),
                ambiguousResolvedAt: now,
                ambiguousResolution: 'manual_not_committed',
              },
            };
            delete next.ambiguousUnresolved;
            if (next.lastFailure) {
              const lastFailure = { ...next.lastFailure };
              delete lastFailure.possibleCommit;
              next.lastFailure = lastFailure;
            }
            await writeJsonAtomic(path, next);
            if (member.id === primary.id) updatedPrimary = next;
          }
          return updatedPrimary;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return null;
        throw error;
      }
    });
  }

  /** CLI 变更统一入口：exclusive + mutation lock + recovery/normalize fail-closed + enforce leaf。 */
  private async withCliMutation<T>(
    now: number,
    operation: (mutationOwner: string) => Promise<T>,
  ): Promise<T> {
    return this.exclusive(async () => {
      await this.init();
      const startLockPid = await this.liveLockPid(join(this.root, '..', 'start.lock'));
      if (startLockPid !== null) {
        throw new LocalLayerError('sidecar_running', 'sidecar 正在运行：拒绝修改 outbox');
      }
      const mutationOwner = `cli_mut_${randomUUID()}`;
      await this.acquireRotationLock(this.rotationLockPath(), 'mutation', mutationOwner, now);
      try {
        await this.recoverRotationsUnderMutationLock(now);
        const result = await operation(mutationOwner);
        await this.enforceSingleExecutableLeaf(now);
        return result;
      } finally {
        await this.releaseRotationLock(this.rotationLockPath(), mutationOwner);
      }
    });
  }

  private async readCliItem(
    id: string,
  ): Promise<{ item: OutboxItem; state: 'active' | 'dead' | 'replaced' } | null> {
    const active = await readJsonFile<OutboxItem>(this.pathFor(id));
    if (isOutboxItem(active)) return { item: active, state: 'active' };
    const dead = await readJsonFile<OutboxItem>(this.deadPathFor(id));
    if (isOutboxItem(dead)) return { item: dead, state: 'dead' };
    const replaced = await readJsonFile<OutboxItem>(this.replacedPathFor(id));
    if (isOutboxItem(replaced)) return { item: replaced, state: 'replaced' };
    return null;
  }

  private async withCliItemLineage<T>(
    id: string,
    now: number,
    operation: (
      entry: { item: OutboxItem; state: 'active' | 'dead' | 'replaced' },
      lineageOwner: string,
    ) => Promise<T>,
  ): Promise<T> {
    const initial = await this.readCliItem(id);
    if (!initial) throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
    const lineageRootId = initial.item.lineageRootId ?? initial.item.id;
    const lineageOwner = `cli_lineage_${randomUUID()}`;
    return await this.withLineageLock(lineageRootId, lineageOwner, now, async () => {
      const entry = await this.readCliItem(id);
      if (!entry) throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
      return operation(entry, lineageOwner);
    });
  }

  private async assertCliLeaseIdle(item: OutboxItem, now: number): Promise<void> {
    if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) {
      throw new LocalLayerError('outbox_in_flight', 'outbox 项正在重放：拒绝重建或清理');
    }
  }

  async rebuildForCli(
    id: string,
    { expectedRevision, now = this.now() }: { expectedRevision?: number; now?: number } = {},
  ): Promise<OutboxItem> {
    return this.withCliMutation(now, async (mutationOwner) => {
      const initial = await this.readCliItem(id);
      if (!initial || initial.state === 'replaced') {
        throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
      }
      const currentRevision = isPlainObject(initial.item.body)
        && typeof initial.item.body.expectedRevision === 'number'
        ? initial.item.body.expectedRevision
        : undefined;
      if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
        const rotated = await this.rotateBodyChangeForCliLocked(id, expectedRevision, now, mutationOwner);
        return rotated.child;
      }
      return await this.withCliItemLineage(id, now, async ({ item: source, state }) => {
        if (state === 'replaced') throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
        await this.assertCliLeaseIdle(source, now);
        await this.assertLineageUnambiguous(source);
        if (state === 'dead') {
          await this.assertNoOtherExecutableLeaf(source, 'outbox_conflict');
        }
        const body = isPlainObject(source.body) ? JSON.parse(JSON.stringify(source.body)) : {};
        if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
        const originalExpiresAt = typeof source.expiresAt === 'number'
          && Number.isFinite(source.expiresAt)
          && source.expiresAt > 0
          ? source.expiresAt
          : null;
        const rebuiltExpiresAt = originalExpiresAt === null
          ? now + OUTBOX_MAX_QUEUE_MS
          : Math.min(now + OUTBOX_MAX_QUEUE_MS, originalExpiresAt);
        const meta = { ...(isPlainObject(source.meta) ? source.meta : {}) };
        delete meta.needsFinalize;
        delete meta.finalizeOutcome;
        const rebuilt: OutboxItem = {
          ...source,
          body,
          state: 'active',
          createdAt: now,
          expiresAt: rebuiltExpiresAt,
          attempts: 0,
          lastAttemptAt: null,
          lastError: null,
          nextAttemptAt: undefined,
          replayLeaseUntil: undefined,
          replayLeaseOwner: undefined,
          replayLeaseMs: undefined,
          replayLeaseGeneration: undefined,
          meta: {
            ...meta,
            manualRebuild: true,
            rebuiltAt: now,
            ...(expectedRevision !== undefined ? { manualExpectedRevision: expectedRevision } : {}),
          },
        };
        delete rebuilt.deadAt;
        delete rebuilt.error;
        delete rebuilt.lastFailure;
        delete rebuilt.failureStage;
        delete rebuilt.rotationIntent;
        if (state === 'dead') {
          await this.activateFromDeadWithIntent({
            id,
            revived: rebuilt,
            originalDead: source,
            now,
          });
        } else {
          await writeJsonAtomic(this.pathFor(id), rebuilt);
          await rm(this.deadPathFor(id), { force: true });
          await rm(join(this.reconcileRoot, `${id}.json`), { force: true });
        }
        return rebuilt;
      });
    });
  }

  private async rotateBodyChangeForCliLocked(
    id: string,
    expectedRevision: number,
    now: number,
    mutationOwner: string,
  ): Promise<OutboxRotationResult> {
    const initial = await this.readCliItem(id);
    if (!initial || initial.state === 'replaced') {
      throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
    }
    const initialRevision = isPlainObject(initial.item.body)
      && typeof initial.item.body.expectedRevision === 'number'
      ? initial.item.body.expectedRevision
      : undefined;
    if (expectedRevision === initialRevision) {
      throw new LocalLayerError('body_unchanged', 'expectedRevision 未变化：同 body retry 请用 rebuild，body-change 用 rotate');
    }
    return await this.withCliItemLineage(id, now, async ({ item: source, state }, lineageOwner) => {
      const currentRevision = isPlainObject(source.body) && typeof source.body.expectedRevision === 'number'
        ? source.body.expectedRevision
        : undefined;
      if (expectedRevision === currentRevision) {
        throw new LocalLayerError('body_unchanged', 'expectedRevision 未变化：同 body retry 请用 rebuild，body-change 用 rotate');
      }
      await this.assertCliLeaseIdle(source, now);
      await this.assertLineageUnambiguous(source);
      const body = isPlainObject(source.body) ? JSON.parse(JSON.stringify(source.body)) : {};
      body.expectedRevision = expectedRevision;
      const requestId = cliRotationRequestId(source, expectedRevision, body);
      body.requestId = requestId;
      const childId = `ob_${sha256Hex(`rotate\u0000${source.id}\u0000${requestId}`).slice(0, 40)}`;
      const childMeta = { ...(isPlainObject(source.meta) ? source.meta : {}) };
      delete childMeta.needsFinalize;
      delete childMeta.finalizeOutcome;
      delete childMeta.replacementOf;
      childMeta.manualRotation = true;
      childMeta.manualExpectedRevision = expectedRevision;
      const input: OutboxRotationInput = {
        parentId: id,
        childId,
        requestId,
        endpoint: source.endpoint,
        method: source.method,
        body,
        createdAt: now,
        ...(typeof source.expiresAt === 'number' ? { expiresAt: source.expiresAt } : {}),
        meta: childMeta,
        reason: 'body_change_cli',
        now,
      };
      if (state === 'dead' || !isExecutableOutboxState(source.state) || source.replacedBy) {
        const arm = await this.readRotationArm(now);
        if (!arm) {
          throw new LocalLayerError(
            'rotation_blocked_reader_upgrade',
            '死信 body-change 需要先 outbox rotation arm --readers-stopped',
          );
        }
        await this.assertNoOtherExecutableLeaf(source, 'outbox_conflict');
        const stats = await this.statsUnlocked();
        if (stats.items + 1 > this.maxItems) {
          throw new LocalLayerError('outbox_full', 'outbox 已满：拒绝把 dead parent 复活为 active');
        }
        const revived: OutboxItem = {
          ...source,
          state: 'active',
          attempts: 0,
          lastAttemptAt: null,
          lastError: null,
          nextAttemptAt: undefined,
          replayLeaseUntil: undefined,
          replayLeaseOwner: undefined,
          replayLeaseMs: undefined,
          replayLeaseGeneration: undefined,
          createdAt: now,
          meta: {
            ...(isPlainObject(source.meta) ? source.meta : {}),
            manualRotationRevive: true,
            manualRotationRevivedAt: now,
          },
        };
        delete revived.deadAt;
        delete revived.error;
        delete revived.lastFailure;
        delete revived.failureStage;
        delete revived.rotationIntent;
        const intentPath = this.revivalIntentPathFor(id);
        const intent: StoredRevivalIntent = {
          version: 1,
          id,
          createdAt: now,
          lineageRootId: source.lineageRootId ?? source.id,
          originalDead: source,
          revived,
        };
        await ensurePrivateDir(this.revivalIntentRoot);
        let intentWritten = false;
        try {
          await writeJsonAtomic(intentPath, intent);
          intentWritten = true;
          await this.revivalFault?.('after-intent');
          const activePath = this.pathFor(id);
          const deadPath = this.deadPathFor(id);
          if (isOutboxItem(await readJsonFile<OutboxItem>(activePath))) {
            throw new LocalLayerError('outbox_conflict', 'revival active path 已存在，拒绝覆盖');
          }
          // 先原子 rename dead -> active（文件仍是 state:dead，旧 reader 不可执行），再写 active。
          await rename(deadPath, activePath);
          await this.revivalFault?.('after-rename');
          await writeJsonAtomic(activePath, revived);
          await this.revivalFault?.('after-active-write');
          await rm(join(this.reconcileRoot, `${id}.json`), { force: true });
          await this.revivalFault?.('after-reconcile-removed');
          const rotated = await this.rotateActiveParentLocked(input, now, { mutationOwner, lineageOwner });
          await rm(intentPath, { force: true });
          return rotated;
        } catch (error) {
          if (intentWritten) {
            await this.revivalFault?.('before-rollback');
            try {
              await this.rollbackRevivalIntent(intentPath, intent);
            } catch (rollbackError) {
              throw rollbackError instanceof LocalLayerError ? rollbackError : new LocalLayerError(
                'storage_full',
                `revival rollback 失败：${(rollbackError as NodeJS.ErrnoException)?.code ?? 'storage_error'}`,
              );
            }
          }
          throw error;
        }
      }
      return await this.rotateActiveParentLocked(input, now, { mutationOwner, lineageOwner });
    });
  }

  async rotateBodyChangeForCli(
    id: string,
    { expectedRevision, now = this.now() }: { expectedRevision: number; now?: number },
  ): Promise<OutboxRotationResult> {
    return this.withCliMutation(now, async (mutationOwner) => (
      this.rotateBodyChangeForCliLocked(id, expectedRevision, now, mutationOwner)
    ));
  }

  async purgeForCli(
    id: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<{ id: string; removed: number }> {
    return this.withCliMutation(now, async () => {
      const pendingPath = this.replacementPendingPathFor(id);
      const reconcilePath = join(this.reconcileRoot, `${id}.json`);
      const initial = await this.readCliItem(id);
      if (!initial) {
        const pending = await readJsonFile<OutboxItem>(pendingPath);
        const lineageRootId = isOutboxItem(pending)
          ? (pending.lineageRootId ?? id)
          : id;
        const lineageOwner = `cli_purge_${randomUUID()}`;
        return await this.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          const pendingNow = await readJsonFile<OutboxItem>(pendingPath);
          if (isOutboxItem(pendingNow)) {
            await this.assertLineageUnambiguous(pendingNow);
            throw new LocalLayerError(
              'outbox_conflict',
              'outbox id 存在于 pending-replacements 且尚未恢复，拒绝 purge 删除唯一 parent',
            );
          }
          let removed = 0;
          try {
            const info = await stat(reconcilePath);
            if (info.isFile()) {
              await rm(reconcilePath);
              removed += 1;
            }
          } catch {
            // 不存在即未删除。
          }
          removed += await this.removeRevivalIntentsTouching(id);
          return { id, removed };
        });
      }
      const lineageRootId = initial.item.lineageRootId ?? initial.item.id;
      const lineageOwner = `cli_purge_${randomUUID()}`;
      return await this.withLineageLock(lineageRootId, lineageOwner, now, async () => {
        const entry = await this.readCliItem(id);
        if (entry) {
          await this.assertCliLeaseIdle(entry.item, now);
          await this.assertLineageUnambiguous(entry.item);
        }
        const pendingNow = await readJsonFile<OutboxItem>(pendingPath);
        if (isOutboxItem(pendingNow)) {
          await this.assertLineageUnambiguous(pendingNow);
          throw new LocalLayerError(
            'outbox_conflict',
            'outbox id 同时存在 pending replacement，拒绝 purge',
          );
        }
        const paths = [
          this.pathFor(id),
          this.deadPathFor(id),
          this.replacedPathFor(id),
          reconcilePath,
          pendingPath,
        ];
        let removed = 0;
        for (const path of paths) {
          try {
            const info = await stat(path);
            if (!info.isFile()) continue;
            await rm(path);
            removed += 1;
          } catch {
            // 不存在即未删除。
          }
        }
        removed += await this.removeRevivalIntentsTouching(id);
        return { id, removed };
      });
    });
  }

  async requeueForCli(
    id: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxItem> {
    return this.withCliMutation(now, async () => {
      const initial = await this.readCliItem(id);
      if (!initial) throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
      if (initial.state === 'replaced' || initial.item.state === 'replaced') {
        throw new LocalLayerError('outbox_replaced', 'replaced 父项不可 requeue；请针对 active child 操作');
      }
      return await this.withCliItemLineage(id, now, async ({ item: source, state }) => {
        if (state === 'replaced' || source.state === 'replaced') {
          throw new LocalLayerError('outbox_replaced', 'replaced 父项不可 requeue；请针对 active child 操作');
        }
        await this.assertCliLeaseIdle(source, now);
        await this.assertLineageUnambiguous(source);
        await this.assertNoOtherExecutableLeaf(source, 'outbox_conflict');
        const requeued: OutboxItem = {
          ...source,
          state: 'active',
          attempts: 0,
          lastAttemptAt: null,
          lastError: null,
          nextAttemptAt: undefined,
          replayLeaseUntil: undefined,
          replayLeaseOwner: undefined,
          replayLeaseMs: undefined,
          replayLeaseGeneration: undefined,
          meta: {
            ...(isPlainObject(source.meta) ? source.meta : {}),
            manualRequeue: true,
            requeuedAt: now,
          },
        };
        delete requeued.deadAt;
        delete requeued.error;
        delete requeued.lastFailure;
        delete requeued.failureStage;
        delete requeued.rotationIntent;
        if (state === 'dead') {
          await this.activateFromDeadWithIntent({
            id,
            revived: requeued,
            originalDead: source,
            now,
          });
        } else {
          await writeJsonAtomic(this.pathFor(id), requeued);
          await rm(this.deadPathFor(id), { force: true });
          await rm(join(this.reconcileRoot, `${id}.json`), { force: true });
        }
        return requeued;
      });
    });
  }

  async resetLineageForCli(
    id: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<OutboxItem> {
    return this.withCliMutation(now, async () => {
      const initial = await this.readCliItem(id);
      if (!initial || initial.state === 'replaced') {
        throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
      }
      return await this.withCliItemLineage(id, now, async ({ item: source, state }) => {
        if (state === 'replaced') throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
        await this.assertCliLeaseIdle(source, now);
        await this.assertLineageUnambiguous(source);
        if ((await this.revivalIntentsTouching(id)).length > 0) {
          throw new LocalLayerError(
            'rotation_conflict',
            'outbox id 存在未能收口的 revival intent，拒绝 reset-lineage',
          );
        }
        await this.assertNoOtherExecutableLeaf(source, 'outbox_conflict');
        const generation = typeof source.generation === 'number' && Number.isInteger(source.generation) && source.generation >= 0
          ? source.generation
          : 0;
        if (generation <= OUTBOX_MAX_GENERATION) {
          throw new LocalLayerError(
            'generation_reset_not_allowed',
            `generation=${generation} 未超过 ${OUTBOX_MAX_GENERATION}，拒绝 reset-lineage`,
          );
        }
        const reset: OutboxItem = {
          ...source,
          state: 'active',
          generation: 0,
          parentId: null,
          lineageRootId: source.lineageRootId ?? source.id,
          attempts: 0,
          lastAttemptAt: null,
          lastError: null,
          nextAttemptAt: undefined,
          replayLeaseUntil: undefined,
          replayLeaseOwner: undefined,
          replayLeaseMs: undefined,
          replayLeaseGeneration: undefined,
          meta: {
            ...(isPlainObject(source.meta) ? source.meta : {}),
            lineageResetAt: now,
            lineageResetFromGeneration: generation,
          },
        };
        delete reset.deadAt;
        delete reset.error;
        delete reset.lastFailure;
        delete reset.failureStage;
        delete reset.rotationIntent;
        if (state === 'dead') {
          await this.activateFromDeadWithIntent({
            id,
            revived: reset,
            originalDead: source,
            now,
          });
        } else {
          await writeJsonAtomic(this.pathFor(id), reset);
          await rm(this.deadPathFor(id), { force: true });
          await rm(join(this.reconcileRoot, `${id}.json`), { force: true });
        }
        return reset;
      });
    });
  }

  async resolveAmbiguousForCli(
    id: string,
    { now = this.now() }: { now?: number } = {},
  ): Promise<{ item: OutboxItem; resolvedLineageMembers: number }> {
    return this.withCliMutation(now, async () => {
      const initial = await this.readCliItem(id);
      if (!initial) throw new LocalLayerError('outbox_not_found', 'outbox 项不存在');
      return await this.withCliItemLineage(id, now, async ({ item: primary }) => {
        await this.assertCliLeaseIdle(primary, now);
        let updatedPrimary = primary;
        let cleared = 0;
        const members = await this.readLineageMembers(primary);
        if (members.some((member) => typeof member.meta?.lineageNormalizationError === 'string')) {
          throw new LocalLayerError(
            'lineage_normalization_blocked',
            'outbox lineage 无法安全归一化，拒绝 resolve 写入',
          );
        }
        for (const member of members) {
          if (!isAmbiguousItem(member)) continue;
          const path = await this.findItemPath(member.id);
          if (!path) continue;
          const next: OutboxItem = {
            ...member,
            meta: {
              ...(member.meta ?? {}),
              ambiguousResolvedAt: now,
              ambiguousResolution: 'manual_not_committed',
            },
          };
          delete next.ambiguousUnresolved;
          if (next.lastFailure) {
            const lastFailure = { ...next.lastFailure };
            delete lastFailure.possibleCommit;
            next.lastFailure = lastFailure;
          }
          await writeJsonAtomic(path, next);
          cleared += 1;
          if (member.id === id) updatedPrimary = next;
        }
        return { item: updatedPrimary, resolvedLineageMembers: cleared };
      });
    });
  }

  /** 清理超过保留期的 dead letter；返回删除数量。 */
  async cleanupDead(now = this.now(), retentionDays = OUTBOX_DEAD_RETENTION_DAYS): Promise<number> {
    if (this.recoveryBlockedFlag) return 0;
    return this.exclusive(async () => {
      await this.init();
      return this.cleanupDeadUnlocked(now, retentionDays);
    });
  }
  /** D2：活动项最长排队 30 天（或更早操作 deadline），dead 再保留 30 天。 */
  async cleanup(now = this.now(), retentionDays = OUTBOX_DEAD_RETENTION_DAYS): Promise<OutboxCleanupResult> {
    if (this.recoveryBlockedFlag) return { expired: 0, deadRemoved: 0 };
    return this.exclusive(async () => {
      await this.init();
      let expired = 0;
      for (const item of await this.readItems()) {
        if (this.deadlineOf(item) > now) continue;
        if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) continue;
        if (await this.deadLetterUnderLineageLock(item.id, 'retention_expired', undefined, now)) {
          expired += 1;
        }
      }
      const deadRemoved = await this.cleanupDeadUnlocked(now, retentionDays);
      return { expired, deadRemoved };
    });
  }

  private async cleanupDeadUnlocked(now: number, retentionDays: number): Promise<number> {
    const entries = await readdir(this.deadRoot, { withFileTypes: true }).catch(() => []);
    const cutoff = now - Math.max(0, retentionDays) * DAY_MS;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(this.deadRoot, entry.name);
      const item = await readJsonFile<OutboxItem & { deadAt?: number }>(path);
      if (typeof item?.meta?.lineageNormalizationError === 'string') continue;
      const deadAt = typeof item?.deadAt === 'number' ? item.deadAt : null;
      if (deadAt === null || deadAt <= cutoff) {
        await rm(path, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  async stats(): Promise<OutboxStats> {
    return this.exclusive(() => this.statsUnlocked());
  }

  async deadStats(): Promise<OutboxStats> {
    return this.exclusive(async () => {
      const entries = await readdir(this.deadRoot, { withFileTypes: true }).catch(() => []);
      let bytes = 0;
      let oldestAt: number | null = null;
      let items = 0;
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const item = await readJsonFile<OutboxItem & { deadAt?: number }>(join(this.deadRoot, entry.name));
        if (!item) continue;
        items += 1;
        bytes += itemBytes(item);
        const at = typeof item.deadAt === 'number' ? item.deadAt : item.createdAt;
        if (oldestAt === null || at < oldestAt) oldestAt = at;
      }
      return { items, bytes, oldestAt };
    });
  }

  async deadCount(): Promise<number> {
    return (await this.deadStats()).items;
  }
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

/** sidecar 本地层门面：统一初始化/统计 staging、Trace、cache、detail cache、outbox。 */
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
      if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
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
      if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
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
