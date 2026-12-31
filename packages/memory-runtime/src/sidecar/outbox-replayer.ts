// Outbox 重放：capability 暂不可用时的有界重试。
//
// 规则（contract v2 §5.2、sidecar §6.5）：
// - 一项 = 一个 capability 写请求 + 幂等键；成功立即删除；
// - 启动时 + 定时重放；指数退避到上限，尊重永久失败（移动到 dead/）；
// - outbox 不是第二权威，不保存无限历史。
//
// 本模块不 import @mebular/core，不打开图/事件日志。

import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { CapabilityClient, CapabilityClientError, type CapabilityOutboxHeaderOptions } from './capability-client.js';
import { SidecarSettlementError } from './errors.js';
import type { IngestErrorView, OutboxReplaySummary, SidecarDeletionMirrorStore } from './ingest.js';
import type { LifecycleGate } from './lifecycle-gate.js';
import { OUTBOX_READER_HEARTBEAT_MS } from './outbox-rotation.js';
import { redactText } from './text.js';
import * as deletionCore from './outbox/types.js';
import {
  classifyDeletionBatchItems,
  filterB1WriteEvidence,
  filterDetailSpanEntries,
  minimizeOutboxValue,
  parseRebatchActorValue,
  parseRebatchThreadIdField,
  validateDetailItemCapabilityMirror,
  validateWriteItemCapabilityMirror,
  type DeletionBatchAuditEntry,
} from './outbox/codec.js';
import type { OutboxHost } from './outbox/host.js';
import {
  reconcileDeletionReplacements,
  replaceForDeletion,
  retireQuarantinedOutboxBatch,
  type DeletionRebatchChild,
} from './outbox/intents-replacement.js';
import {
  finalizeB1DetailProvenance,
  finalizeB1WriteProvenance,
} from './b1-ingest.js';
import {
  buildDetailAttestationBody,
  buildWriteAttestationBody,
  computeDetailItemDigests,
  computeWriteItemDigests,
  sortDetailSpans,
} from './provenance-attestation.js';
import {
  LocalLayerError,
  OUTBOX_REPLAY_LEASE_MS,
  type BoundedOutbox,
  type OutboxFailureView,
  type OutboxItem,
  type OutboxReplayCompletion,
} from './local-layer.js';

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60_000;
const REPLAY_LEASE_MARGIN_MS = 5_000;
/** 失败代 reader 清理必须有界：unregisterReader 挂起/超时不能拖死 stop/drain 或清理 gate。 */
const READER_CLEANUP_TIMEOUT_MS = 1_000;
/** 超时后保留 needsCleanup 并异步续清理，防止晚到 heartbeat 被遗留。 */
const READER_CLEANUP_RETRY_MS = 100;
/** 租约冲突只能协作重试有限次；超过后必须显式 dead，不能永久占位。 */
const MAX_LEASE_CONFLICT_ATTEMPTS = 6;
/** replacement active/lineage 冲突最多三次，之后 replacement_conflict，不拖到 30 天。 */
const MAX_REPLACEMENT_CONFLICT_ATTEMPTS = 3;

const DIAGNOSTIC_DETAIL_KEYS = [
  'agentId',
  'threadId',
  'domain',
  'hostId',
  'until',
  'currentRevision',
  'expectedRevision',
  'operation',
  'phase',
] as const;

export interface OutboxSettlementDead {
  outcome: 'dead';
  failure: OutboxFailureView;
}

export type OutboxSettlementResult = void | boolean | OutboxSettlementDead;

export interface OutboxReplayerOptions {
  outbox: BoundedOutbox;
  client: CapabilityClient | null;
  intervalMs?: number;
  maxPerRun?: number;
  now?: () => number;
  onSummary?: (summary: OutboxReplaySummary) => void;
  /** false=原批 retry；{outcome:'dead'}=逐项永久失败已确认，可带真实失败诊断。 */
  onSettled?: (item: OutboxItem, data: unknown) => OutboxSettlementResult | Promise<OutboxSettlementResult>;
  /** 一次 replay 尝试最终以 retry/dead 结束时通知；成功由 onSettled 自行收口。 */
  onComplete?: (item: OutboxItem, outcome: OutboxReplayCompletion) => void | boolean | Promise<void | boolean>;
  /** 跨 WP 门闩：drain 后晚到的响应只能 skipped，不得写 outbox/staging/cache。 */
  lifecycle?: LifecycleGate | null;
  /** S2：只读删除账本镜像（409 刷新/分类/preflight）。 */
  deletionMirror?: SidecarDeletionMirrorStore | null;
  /** S2 R4：replaceForDeletion 前持久化 cleanup/extraction 对账 marker；失败则不替换父项（fail-closed retry）。 */
  onDeletionRebatchPrepare?: (
    parent: OutboxItem,
    children: readonly DeletionRebatchChild[],
    removedStagingIds: readonly string[],
  ) => void | Promise<void>;
  /** S2 R4：replaceForDeletion 失败且父项仍 active 时撤回预持久化 marker（幂等；失败由 stale-job 清理兜底）。 */
  onDeletionRebatchAbort?: (parent: OutboxItem) => void | Promise<void>;
  /** S2 部分 409 rebatch 后更新 extraction/清理已删 staging；失败返回 retry。 */
  onDeletionRebatch?: (
    parent: OutboxItem,
    children: readonly OutboxItem[],
    removedStagingIds: readonly string[],
  ) => void | Promise<void>;
  /** S2 全部 409 已删收口：strict staging 清理 + extraction/BatchLedger 终态。 */
  onDeletionSettled?: (item: OutboxItem) => void | Promise<void>;
  /** 409 重查退避（测试可注入 0 延迟）。 */
  sleep?: (ms: number) => Promise<void>;
}

interface ItemOutcome {
  outcome: 'settled' | 'retry' | 'dead' | 'skipped';
  count?: number;
  error?: ReplayErrorView;
}

/** 重放诊断在基础 IngestErrorView 上保留冲突字段；不写入正文。 */
interface ReplayErrorView extends IngestErrorView {
  status?: number;
  retryable?: boolean;
  disposition?: 'conflict' | 'retryable' | 'permanent' | 'ambiguous';
  stage?: string;
  details?: Record<string, string | number | boolean>;
  possibleCommit?: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function diagnosticDetails(value: unknown): Record<string, string | number | boolean> | undefined {
  if (!isObject(value)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const key of DIAGNOSTIC_DETAIL_KEYS) {
    const entry = value[key];
    if (typeof entry === 'string') {
      const redacted = redactText(entry).text
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .slice(0, 128);
      if (redacted.length > 0) out[key] = redacted;
    } else if (typeof entry === 'number' && Number.isFinite(entry)) {
      out[key] = entry;
    } else if (typeof entry === 'boolean') {
      out[key] = entry;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function dispositionOf(code: string, status: number, retryableValue: boolean): ReplayErrorView['disposition'] {
  if (code === 'revision_mismatch' || code === 'checkpoint_lease_held'
    || code === 'idempotency_conflict' || code === 'mode_mismatch') return 'conflict';
  if (code === 'timeout' || code === 'network_error' || code === 'partial_failure') return 'ambiguous';
  if (code === 'retention_expired' || code === 'validation_failed' || code === 'invalid_request'
    || code === 'content_hash_mismatch' || code === 'domain_mismatch'
    || code === 'domain_write_forbidden' || code === 'forbidden_scope'
    || code === 'invalid_outbox_item' || code === 'invalid_cache_key') return 'permanent';
  if (retryableValue || status === 0 || status === 401 || status === 408 || status === 429 || status >= 500) {
    return 'retryable';
  }
  return 'permanent';
}

function errorView(
  error: unknown,
  at: number,
  stage = 'replay',
  { afterResponse = false }: { afterResponse?: boolean } = {},
): ReplayErrorView {
  if (error instanceof CapabilityClientError) {
    const details = diagnosticDetails(error.details);
    return {
      code: error.code,
      message: redactText(error.message).text.slice(0, 512),
      at,
      status: error.status,
      retryable: error.retryable,
      disposition: dispositionOf(error.code, error.status, error.retryable),
      stage,
      ...(details ? { details } : {}),
      ...(error.code === 'timeout' || error.code === 'network_error' || afterResponse
        ? { possibleCommit: true }
        : {}),
    };
  }
  if (error instanceof SidecarSettlementError) {
    const details = diagnosticDetails(error.details);
    return {
      code: error.code,
      message: redactText(error.message).text.slice(0, 512),
      at,
      status: error.status,
      retryable: error.retryable,
      disposition: dispositionOf(error.code, error.status, error.retryable),
      stage,
      ...(details ? { details } : {}),
      ...(afterResponse ? { possibleCommit: true } : {}),
    };
  }
  if (error instanceof LocalLayerError) {
    const replacementConflict = error.code === 'outbox_conflict';
    const retryableValue = replacementConflict
      || (error.code !== 'invalid_outbox_item' && error.code !== 'invalid_cache_key');
    return {
      code: error.code,
      message: redactText(error.message).text.slice(0, 512),
      at,
      retryable: retryableValue,
      disposition: replacementConflict ? 'conflict' : retryableValue ? 'retryable' : 'permanent',
      stage,
      ...(afterResponse ? { possibleCommit: true } : {}),
    };
  }
  // 普通本地 settle/回读错误没有结构化永久语义：保持有界重试，
  // 不能因为一次本地异常就把可能已提交的写操作推进 dead。
  return {
    code: 'internal',
    message: redactText((error as Error)?.message ?? 'outbox 重放失败').text.slice(0, 512),
    at,
    retryable: true,
    disposition: 'retryable',
    stage,
    ...(afterResponse ? { possibleCommit: true } : {}),
  };
}

function failureOf(view: ReplayErrorView): OutboxFailureView {
  return {
    code: view.code,
    message: view.message,
    at: view.at,
    ...(view.status !== undefined ? { status: view.status } : {}),
    ...(view.retryable !== undefined ? { retryable: view.retryable } : {}),
    ...(view.disposition ? { disposition: view.disposition } : {}),
    ...(view.stage ? { stage: view.stage } : {}),
    ...(view.details ? { details: view.details } : {}),
    ...(view.possibleCommit ? { possibleCommit: true } : {}),
  };
}

function leaseConflictExhausted(view: ReplayErrorView, attempts: number, now: number): boolean {
  if (view.code !== 'checkpoint_lease_held') return false;
  if (attempts >= MAX_LEASE_CONFLICT_ATTEMPTS) return true;
  const until = typeof view.details?.until === 'number' ? view.details.until : null;
  // 租约已过期仍冲突，再给一次协作重试；之后不再无限等待。
  return until !== null && until <= now && attempts >= 2;
}

function revoked(error: unknown): boolean {
  return error instanceof CapabilityClientError
    && (error.code === 'capability_disabled' || error.code === 'mode_mismatch');
}

function settledCount(data: unknown): number {
  if (!isObject(data)) return 0;
  const results = Array.isArray(data.results) ? data.results : [];
  if (results.length === 0) {
    return typeof data.created === 'number' && Number.isFinite(data.created)
      ? Math.max(0, Math.floor(data.created))
      : 0;
  }
  return results.filter((result) => isObject(result)
    && (result.status === 'created' || result.status === 'duplicate')).length;
}

export class OutboxReplayer {
  readonly outbox: BoundedOutbox;
  readonly intervalMs: number;
  readonly maxPerRun: number;

  private readonly client: CapabilityClient | null;
  private readonly now: () => number;
  private readonly onSummary?: (summary: OutboxReplaySummary) => void;
  private readonly onSettled?: (
    item: OutboxItem,
    data: unknown,
  ) => OutboxSettlementResult | Promise<OutboxSettlementResult>;
  private readonly onComplete?: (
    item: OutboxItem,
    outcome: OutboxReplayCompletion,
  ) => void | boolean | Promise<void | boolean>;
  private readonly lifecycle: LifecycleGate | null;
  private readonly deletionMirror: SidecarDeletionMirrorStore | null;
  private readonly onDeletionRebatchPrepare?: (
    parent: OutboxItem,
    children: readonly DeletionRebatchChild[],
    removedStagingIds: readonly string[],
  ) => void | Promise<void>;
  private readonly onDeletionRebatchAbort?: (parent: OutboxItem) => void | Promise<void>;
  private readonly onDeletionRebatch?: (
    parent: OutboxItem,
    children: readonly OutboxItem[],
    removedStagingIds: readonly string[],
  ) => void | Promise<void>;
  private readonly onDeletionSettled?: (item: OutboxItem) => void | Promise<void>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly readerInstanceBase = `reader_${randomUUID()}`;
  private readerInstanceId = this.readerInstanceBase;
  private readonly readerTouchedIds = new Set<string>();
  private readonly readerNeedsCleanup = new Set<string>();
  private readonly readerCleanupRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly readerCleanups = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readerTimer: ReturnType<typeof setInterval> | null = null;
  private readerRegistered = false;
  private readerRegistration: Promise<void> | null = null;
  private readerLifecycle: 'active' | 'prepared' | 'stopping' | 'draining' | 'stopped' = 'active';
  private activationGeneration = 0;
  private readonly readerOps = new Set<Promise<unknown>>();
  private readonly replayOps = new Set<Promise<unknown>>();
  private inFlight: Promise<OutboxReplaySummary> | null = null;
  private drainCleanup: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private unregisterOp: Promise<void> | null = null;
  private readerUnregistered = false;

  constructor(options: OutboxReplayerOptions) {
    this.outbox = options.outbox;
    this.client = options.client;
    this.intervalMs = Math.max(100, Math.floor(options.intervalMs ?? 5000));
    this.maxPerRun = Math.max(1, Math.floor(options.maxPerRun ?? 20));
    this.now = options.now ?? Date.now;
    this.onSummary = options.onSummary;
    this.onSettled = options.onSettled;
    this.onComplete = options.onComplete;
    this.lifecycle = options.lifecycle ?? null;
    this.deletionMirror = options.deletionMirror ?? null;
    this.onDeletionRebatchPrepare = options.onDeletionRebatchPrepare;
    this.onDeletionRebatchAbort = options.onDeletionRebatchAbort;
    this.onDeletionRebatch = options.onDeletionRebatch;
    this.onDeletionSettled = options.onDeletionSettled;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      timer.unref?.();
    }));
  }

  /** true=stop 已返回但 in-flight replay 尚未结束，heartbeat 会保留到 replay settle。 */
  get draining(): boolean {
    return this.readerLifecycle === 'draining';
  }

  /** true=当前没有 draining/stopping 且不是 recoveryBlocked，可安全预检/激活。 */
  get startable(): boolean {
    return !this.outbox.recoveryBlocked
      && this.readerLifecycle !== 'stopping'
      && this.readerLifecycle !== 'draining';
  }

  private nextReaderGeneration(): string {
    const generation = ++this.activationGeneration;
    const instanceId = `${this.readerInstanceBase}_g${generation}`;
    const previousId = this.readerInstanceId;
    this.readerInstanceId = instanceId;
    this.readerRegistered = false;
    this.readerRegistration = null;
    this.readerUnregistered = false;
    if (previousId !== instanceId && this.readerTouchedIds.has(previousId)) {
      // 切换代际时旧 heartbeat 只能由旧代清理路径删除，绝不触碰新代 instanceId；
      // 从未调用过 registerReader 的代（如 prepared 预检）不触发无谓 unregister gate。
      void this.cleanupReaderInstance(previousId);
    }
    return instanceId;
  }

  private isCurrentReaderInstance(instanceId: string): boolean {
    return this.readerInstanceId === instanceId
      && this.readerRegistered
      && (this.readerLifecycle === 'active' || this.readerLifecycle === 'prepared');
  }

  private beginRuntimeTimers(): void {
    this.readerLifecycle = 'active';
    this.readerUnregistered = false;
    const instanceId = this.readerInstanceId;
    this.readerTimer = setInterval(() => {
      if (this.readerLifecycle !== 'active' || this.readerInstanceId !== instanceId) return;
      this.trackReaderOp(this.outbox.heartbeatReader(instanceId, { now: this.now() })
        .catch(() => undefined));
    }, OUTBOX_READER_HEARTBEAT_MS);
    this.readerTimer.unref?.();
    this.timer = setInterval(() => {
      if (this.readerInstanceId !== instanceId) return;
      void this.replayOnce().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /**
   * 启动定时器；deferRuntime=true 只做不启动任何 timer/reader 的 prepared 状态预检，
   * 真正运行必须随后调用 activate()。返回 false 表示 recoveryBlocked 或 stop/drain 未收口。
   */
  start({
    registerReader = true,
    deferRuntime = false,
  }: { registerReader?: boolean; deferRuntime?: boolean } = {}): boolean {
    if (this.outbox.recoveryBlocked) return false;
    // stopping/draining 期间 start() 不得抢占注册或启动第二次 replay；
    // 需要等 stop/drain 完成后再显式 start（sidecar resume 会先 waitForDrain）。
    if (this.readerLifecycle === 'stopping' || this.readerLifecycle === 'draining') return false;
    if (deferRuntime) {
      if (this.timer !== null) return true;
      this.readerLifecycle = 'prepared';
      return true;
    }
    if (this.timer !== null) {
      if (registerReader) void this.ensureReaderRegistered().catch(() => undefined);
      return true;
    }
    // 普通 start 也属于一次新 activation generation：失败/停止后的重试绝不复用旧
    // readerInstanceId，避免旧代清理/晚到注册删除新代 heartbeat（cleanup gate）。
    this.nextReaderGeneration();
    // stop() 完成后可被后续 start() 重新激活（sidecar drain -> resume）。
    this.beginRuntimeTimers();
    if (registerReader) void this.ensureReaderRegistered().catch(() => undefined);
    return true;
  }

  private clearReaderCleanupRetry(instanceId: string): void {
    const timer = this.readerCleanupRetries.get(instanceId);
    if (!timer) return;
    clearTimeout(timer);
    this.readerCleanupRetries.delete(instanceId);
  }

  private scheduleReaderCleanupRetry(instanceId: string): void {
    if (this.readerCleanupRetries.has(instanceId)) return;
    const timer = setTimeout(() => {
      this.readerCleanupRetries.delete(instanceId);
      if (!this.readerNeedsCleanup.has(instanceId) || this.isCurrentReaderInstance(instanceId)) return;
      // 已有在途清理链会在自身超时/完成路径继续续清理；避免并发重复 unregister。
      if (this.readerCleanups.has(instanceId)) return;
      void this.cleanupReaderInstance(instanceId, { force: true }).catch(() => undefined);
    }, READER_CLEANUP_RETRY_MS);
    timer.unref?.();
    this.readerCleanupRetries.set(instanceId, timer);
  }

  private cleanupReaderInstance(instanceId: string, { force = false }: { force?: boolean } = {}): Promise<void> {
    // cleanup gate：当前活跃/已注册代只能由其自己的 stop/unregister 收口；
    // 失败代/晚到清理只能触碰自身唯一 instanceId。
    if (this.isCurrentReaderInstance(instanceId)) return Promise.resolve();
    const existing = this.readerCleanups.get(instanceId);
    if (existing && !force) return existing;
    if (existing && force) {
      // 旧 cleanup 可能即将超时返回；强制续清理必须在它结束后再跑一次，避免复用已超时 promise。
      const chained = existing.catch(() => undefined).then(() => {
        if (this.readerCleanups.get(instanceId) === chained) this.readerCleanups.delete(instanceId);
        return this.cleanupReaderInstance(instanceId, { force: true });
      });
      this.readerCleanups.set(instanceId, chained);
      return chained;
    }
    this.readerNeedsCleanup.add(instanceId);
    const cleanup = (async () => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let cleaned = false;
      const operation = this.outbox.unregisterReader(instanceId).then(() => true, () => true);
      try {
        cleaned = await Promise.race([
          operation,
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), READER_CLEANUP_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      if (cleaned) {
        this.readerNeedsCleanup.delete(instanceId);
        this.clearReaderCleanupRetry(instanceId);
      } else {
        // 底层 unregister 仍 pending：保留 needsCleanup 并异步续清理；
        // 晚到 register 写入的旧 heartbeat 会在下一次 attempt 被清理，不触碰新代。
        this.scheduleReaderCleanupRetry(instanceId);
      }
    })().finally(() => {
      if (this.readerCleanups.get(instanceId) === cleanup) this.readerCleanups.delete(instanceId);
    });
    this.readerCleanups.set(instanceId, cleanup);
    return cleanup;
  }

  private resetAfterActivationFailure(instanceId: string, generation: number): void {
    if (generation === this.activationGeneration) {
      this.activationGeneration += 1;
      if (this.readerLifecycle === 'active' || this.readerLifecycle === 'prepared') {
        this.readerLifecycle = 'stopped';
        this.readerUnregistered = true;
      }
      this.readerRegistered = false;
      this.readerRegistration = null;
      if (this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
      if (this.readerTimer !== null) {
        clearInterval(this.readerTimer);
        this.readerTimer = null;
      }
    }
    // 该代使用独立 instanceId：无论是否已有更新代，清理只触碰本代 heartbeat（有界超时）。
    void this.cleanupReaderInstance(instanceId);
  }

  /**
   * ready 前一次性激活运行态：有界等待注册 reader（超时/失败/取消均统一清理为 stopped，
   * 不启动任何 timer 并返回 false），成功后再启动 readerTimer 与 replayTimer。
   */
  async activate({ timeoutMs = 2000 }: { timeoutMs?: number } = {}): Promise<boolean> {
    if (this.outbox.recoveryBlocked) return false;
    if (this.readerLifecycle === 'stopping' || this.readerLifecycle === 'draining') return false;
    const alreadyRunning = this.timer !== null;
    if (alreadyRunning) {
      return this.readerLifecycle === 'active' && this.readerRegistered;
    }
    // 注册期间保持 prepared：replayOnce/ensureReaderRegistered 均 no-op，不会提前自注册或 POST。
    // 每代 activation 使用唯一 readerInstanceId，旧代清理只会删除自己的 heartbeat 文件。
    const instanceId = this.nextReaderGeneration();
    const generation = this.activationGeneration;
    this.readerLifecycle = 'prepared';
    const registration = (async () => {
      this.readerTouchedIds.add(instanceId);
      await this.outbox.registerReader(instanceId, { now: this.now() });
      if (generation !== this.activationGeneration
        || this.readerLifecycle !== 'prepared'
        || this.readerInstanceId !== instanceId) {
        await this.cleanupReaderInstance(instanceId);
        return;
      }
      this.readerRegistered = true;
    })();
    this.trackReaderOp(registration.catch(() => undefined));
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ok = false;
    try {
      ok = await Promise.race([
        registration.then(() => true, () => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(false);
          }, Math.max(1, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (timedOut) ok = false;
    if (!ok || generation !== this.activationGeneration || this.readerLifecycle !== 'prepared'
      || this.outbox.recoveryBlocked || !this.readerRegistered) {
      this.resetAfterActivationFailure(instanceId, generation);
      return false;
    }
    // 注册成功后才一次性启动 timer 并切 active。
    this.beginRuntimeTimers();
    return true;
  }

  /**
   * 停止定时器；可选在退出前尝试一次有界 flush。
   * 只要还有 in-flight replay，heartbeat 就必须保留；stop 返回时进入 draining，
   * replay settle 后才异步删除 heartbeat。draining 期间不注册新 reader/不启动第二次 replay。
   */
  stop(options: { flushMs?: number } = {}): Promise<void> {
    // 并发第二次 stop 共享同一个 stop promise，调用方 await 到同一收口语义。
    if (this.stopPromise) return this.stopPromise;
    if (this.readerLifecycle === 'stopped') return Promise.resolve();
    if (this.readerLifecycle === 'draining') {
      // 第一次 stop 超时返回 draining 后，后续 stop 必须等待同一 drain 收口，而不是立即 resolve。
      const pendingDrain = this.drainCleanup ?? this.waitForDrain();
      const promise = Promise.resolve(pendingDrain).then(() => this.waitForDrain()).finally(() => {
        if (this.stopPromise === promise) this.stopPromise = null;
      });
      this.stopPromise = promise;
      return promise;
    }
    const promise = this.stopInternal(options).finally(() => {
      if (this.stopPromise === promise) this.stopPromise = null;
    });
    this.stopPromise = promise;
    return promise;
  }

  private async stopInternal({ flushMs = 2000 }: { flushMs?: number } = {}): Promise<void> {
    // prepared 且从未注册 reader：直接清理为 stopped，不调用 unregisterReader，
    // 避免无谓触发 unregister gate/draining 阻塞下一轮 recovery/resume。
    const preparedWithoutReader = this.readerLifecycle === 'prepared' && !this.readerRegistered;
    // 同步进入 stopping：这一窗口内外部 replayOnce() 只能 no-op，不能晚注册复活 reader。
    this.readerLifecycle = 'stopping';
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.readerTimer !== null) {
      clearInterval(this.readerTimer);
      this.readerTimer = null;
    }
    if (preparedWithoutReader) {
      this.activationGeneration += 1;
      this.readerRegistered = false;
      this.readerRegistration = null;
      this.readerUnregistered = true;
      this.readerLifecycle = 'stopped';
      return;
    }

    // 所有 register/heartbeat/replay 共享同一个绝对时间预算；超时后 stop 不能被挂起。
    const deadline = Date.now() + Math.max(0, Math.floor(flushMs));
    if (flushMs > 0) {
      try {
        const flush = this.startReplay({ allowDuringStop: true });
        // replay 自身失败不能跳过统一收口。
        await this.waitForPromises([flush], deadline);
      } catch {
        // replay 同步失败也继续走收口/保留 heartbeat 决策。
      }
    }

    // 关键不变量：任一 reader/replay op 未 settle 时不能 unregisterReader，
    // 否则 quiesce 会把 live replay 误判为 reader 已停止并提前 arm。
    if (!await this.waitForPending(deadline)) {
      this.beginDrainCleanup();
      return;
    }
    await this.finishStopCleanup(deadline);
  }

  private pendingStopWork(): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [...this.readerOps, ...this.replayOps];
    if (this.unregisterOp) pending.push(this.unregisterOp);
    return pending;
  }

  private startUnregister(): Promise<void> {
    if (this.readerUnregistered) return Promise.resolve();
    if (!this.unregisterOp) {
      this.unregisterOp = this.outbox.unregisterReader(this.readerInstanceId)
        .catch(() => undefined)
        .finally(() => {
          this.readerUnregistered = true;
          this.readerRegistered = false;
          this.unregisterOp = null;
        });
    }
    return this.unregisterOp;
  }

  private async waitForPromises(promises: readonly Promise<unknown>[], deadline: number): Promise<boolean> {
    if (promises.length === 0) return true;
    if (!Number.isFinite(deadline)) {
      await Promise.allSettled(promises);
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), remaining);
      timer.unref?.();
    });
    const settled = await Promise.race([
      Promise.allSettled(promises).then(() => true as const),
      timeout,
    ]);
    if (timer !== null) clearTimeout(timer);
    return settled;
  }

  private async waitForPending(deadline: number): Promise<boolean> {
    for (;;) {
      const pending = this.pendingStopWork();
      if (pending.length === 0) return true;
      if (!await this.waitForPromises(pending, deadline)) return false;
      // 让已 settle 的 op 的 finally 清理 inFlight/readerOps，再快照一次。
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private beginDrainCleanup(): void {
    this.readerLifecycle = 'draining';
    const cleanup = (async () => {
      try {
        // draining 不设截止：op 完成后立即清理；若进程退出，heartbeat 由 dead PID 回收。
        await this.waitForPending(Number.POSITIVE_INFINITY);
      } finally {
        await this.finishStopCleanup(Number.POSITIVE_INFINITY);
      }
    })();
    this.drainCleanup = cleanup;
    void cleanup
      .catch(() => {
        // 清理异常不能把状态留在 draining；heartbeat 文件即使残留也会按 PID 回收。
        this.readerLifecycle = 'stopped';
      })
      .finally(() => {
        if (this.drainCleanup === cleanup) this.drainCleanup = null;
      });
  }

  private async finishStopCleanup(deadline = Number.POSITIVE_INFINITY): Promise<void> {
    if (this.pendingStopWork().length > 0) {
      // 防御：仍有 op 在途时保持 draining，绝不提前删 heartbeat。
      if (this.readerLifecycle !== 'draining') this.beginDrainCleanup();
      return;
    }
    if (!this.readerUnregistered) {
      const op = this.startUnregister();
      // 最终 unregister 同样严格受 stop 的绝对 deadline 约束。
      const withinBudget = await this.waitForPromises([op], deadline);
      if (!withinBudget) {
        // unregister 也被同一绝对 deadline 约束：超时进入 draining，
        // 由异步 cleanup 在 unregister settle 后完成，stop 绝不挂起。
        this.beginDrainCleanup();
        return;
      }
    }
    if (this.pendingStopWork().length > 0) {
      if (this.readerLifecycle !== 'draining') this.beginDrainCleanup();
      return;
    }
    this.readerRegistered = false;
    this.readerRegistration = null;
    this.readerLifecycle = 'stopped';
  }

  /** 等待 stop() 返回后的 draining 清理完成；非 draining 时立即返回。 */
  async waitForDrain(): Promise<void> {
    while (this.drainCleanup) {
      await this.drainCleanup.catch(() => undefined);
    }
  }

  private trackReaderOp<T>(operation: Promise<T>): Promise<T> {
    const tracked = operation.finally(() => {
      this.readerOps.delete(tracked);
    });
    this.readerOps.add(tracked);
    return tracked;
  }

  private async ensureReaderRegistered({ allowDuringStop = false }: { allowDuringStop?: boolean } = {}): Promise<void> {
    if (this.outbox.recoveryBlocked) return;
    if (this.readerRegistered) return;
    if (!allowDuringStop && this.readerLifecycle !== 'active') return;
    if (!this.readerRegistration) {
      const instanceId = this.readerInstanceId;
      const registration = (async () => {
        if (!allowDuringStop && this.readerLifecycle !== 'active') return;
        this.readerTouchedIds.add(instanceId);
        await this.outbox.registerReader(instanceId, { now: this.now() });
        // cleanup gate：注册期间若代数已切换/停止/进入 draining，本次晚到 heartbeat
        // 绝不能被标记为当前 reader，只由该代自身唯一 instanceId 清理。
        if (this.readerInstanceId !== instanceId
          || this.readerLifecycle === 'stopped'
          || (!allowDuringStop && this.readerLifecycle !== 'active')) {
          // 晚到注册已完成写入 heartbeat：强制重新清理（不复用可能已超时的旧 cleanup promise）。
          this.readerNeedsCleanup.add(instanceId);
          await this.cleanupReaderInstance(instanceId, { force: true });
          return;
        }
        this.readerRegistered = true;
      })();
      const settledRegistration = registration.finally(() => {
        if (this.readerRegistration === settledRegistration) this.readerRegistration = null;
      });
      this.readerRegistration = settledRegistration;
      this.trackReaderOp(registration.catch(() => undefined));
    }
    await this.readerRegistration;
  }

  private async skippedSummary(): Promise<OutboxReplaySummary> {
    const remaining = await this.outbox.stats()
      .then((stats) => stats.items)
      .catch(() => 0);
    return { settled: 0, retried: 0, dead: 0, remaining, errors: [] };
  }

  replayOnce(): Promise<OutboxReplaySummary> {
    // recoveryBlocked 期间 fail-closed：不注册 reader、不取 lease、不 POST、不写 outbox。
    if (this.outbox.recoveryBlocked) return this.skippedSummary();
    // stop() 已开始/完成：不再注册 reader，也不在没有 heartbeat 保护时执行 outbox。
    if (this.readerLifecycle !== 'active') return this.skippedSummary();
    return this.startReplay({ allowDuringStop: false });
  }

  private startReplay({ allowDuringStop }: { allowDuringStop: boolean }): Promise<OutboxReplaySummary> {
    if (this.outbox.recoveryBlocked) return this.skippedSummary();
    if (this.inFlight) return this.inFlight;
    const run = this.replayUnlocked({ allowDuringStop }).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
      this.replayOps.delete(run);
    });
    this.inFlight = run;
    this.replayOps.add(run);
    return run;
  }

  private async replayUnlocked({ allowDuringStop }: { allowDuringStop: boolean }): Promise<OutboxReplaySummary> {
    if (this.outbox.recoveryBlocked) return this.skippedSummary();
    const errors: ReplayErrorView[] = [];
    let settled = 0;
    let retried = 0;
    let dead = 0;

    await this.ensureReaderRegistered({ allowDuringStop });
    if (this.outbox.recoveryBlocked) return this.skippedSummary();
    // 每次 replay 前刷新 heartbeat：arm 过期后 readOnly 身份必须立即失效并回到 active，
    // 不能凭旧 arm 绑定的 readOnly heartbeat 继续 POST。
    await this.outbox.heartbeatReader(this.readerInstanceId, { now: this.now() }).catch(() => undefined);
    const now = this.now();
    // arm 窗口内新 reader 只读：不取 lease、不发送、不写 dead。
    if (await this.outbox.rotationArmActive(now)) {
      const stats = await this.outbox.stats();
      return { settled, retried, dead, remaining: stats.items, errors };
    }

    if (!this.client) {
      const stats = await this.outbox.stats();
      return { settled, retried, dead, remaining: stats.items, errors };
    }

    // S2 §3.5：启动/重放前幂等收口 deletion rebatch 崩溃窗口（解除/清理 blockedByParent）。
    await reconcileDeletionReplacements(this.outbox as unknown as OutboxHost, now).catch(() => undefined);
    const items = (await this.outbox.list())
      .filter((item) => typeof item.nextAttemptAt !== 'number' || item.nextAttemptAt <= now)
      .slice(0, this.maxPerRun);
    for (const item of items) {
      const result = await this.replayItem(item);
      if (result.outcome === 'settled') {
        settled += result.count ?? 0;
      } else if (result.outcome === 'dead') {
        dead += 1;
      } else if (result.outcome === 'retry') {
        retried += 1;
      } else {
        continue;
      }
      if (result.error) errors.push(result.error);
    }

    const stats = await this.outbox.stats();
    const summary: OutboxReplaySummary = {
      settled,
      retried,
      dead,
      remaining: stats.items,
      errors,
    };
    this.onSummary?.(summary);
    return summary;
  }

  private leaseMs(): number {
    const timeoutMs = typeof (this.client as { timeoutMs?: unknown } | null)?.timeoutMs === 'number'
      ? (this.client as unknown as { timeoutMs: number }).timeoutMs
      : 0;
    return Math.max(OUTBOX_REPLAY_LEASE_MS, Math.max(0, timeoutMs) + REPLAY_LEASE_MARGIN_MS);
  }

  private async notifyComplete(id: string, outcome: OutboxReplayCompletion): Promise<void> {
    if (!this.onComplete || outcome === 'settled' || outcome === 'skipped') return;
    const item = await this.outbox.get(id) ?? await this.outbox.getDead(id);
    if (!item) return;
    await this.onComplete(item, outcome);
  }

  /** 409 scope_guard_incomplete：本地终结隔离（dead/ 保留原始记录可审计，不 rm/不清 staging）。 */
  private async isolateScopeGuardIncomplete(
    leased: OutboxItem,
    owner: string | undefined,
    error: CapabilityClientError,
  ): Promise<ItemOutcome> {
    const now = this.now();
    const failure: OutboxFailureView = {
      code: 'scope_guard_incomplete',
      message: redactText(error.message || '目标 scope 删除守卫不完整（incomplete/unproven）').text.slice(0, 256),
      at: now,
      status: 409,
      retryable: false,
      disposition: 'permanent',
      stage: 'replay',
    };
    const completion = await this.outbox.completeReplay(leased.id, {
      outcome: 'dead',
      owner,
      now,
      error: 'scope_guard_incomplete',
      failure,
    });
    await this.notifyComplete(leased.id, completion);
    return {
      outcome: completion === 'skipped' ? 'skipped' : 'dead',
      error: {
        code: 'scope_guard_incomplete',
        message: failure.message ?? 'scope_guard_incomplete',
        at: now,
        status: 409,
        retryable: false,
        disposition: 'permanent',
        stage: 'replay',
      },
    };
  }

  private recordDeletionRebatchAudit(parentId: string, audit: readonly DeletionBatchAuditEntry[]): void {
    if (audit.length === 0) return;
    const payload = JSON.stringify({
      at: this.now(),
      parentId,
      entries: audit.map((entry) => ({
        index: entry.index,
        clientItemId: entry.clientItemId,
        reason: entry.reason,
      })),
    });
    const roots = new Set<string>([this.outbox.root]);
    const mirrorDataDir = this.deletionMirror?.dataDir;
    if (typeof mirrorDataDir === 'string' && mirrorDataDir.length > 0) roots.add(mirrorDataDir);
    for (const root of roots) {
      try {
        const file = join(root, 'deletion-rebatch-audit.jsonl');
        appendFileSync(file, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
        try { chmodSync(file, 0o600); } catch { /* ignore */ }
      } catch {
        // 审计写失败不覆盖原始记录（dead/replaced 仍保留）；另一路径或调用方继续保守处理。
      }
    }
  }

  /** S2 §3.3–§3.5：outbox POST 409 → 刷新 mirror → 全删/部分 rebatch/无法解释重查。 */
  private async handleDeletionConflict(
    leased: OutboxItem,
    owner: string | undefined,
    error: CapabilityClientError,
    leaseMs: number,
  ): Promise<ItemOutcome | null> {
    const mirror = this.deletionMirror;
    const host = this.outbox as unknown as OutboxHost;
    const retryFailure = async (
      code: string,
      message: string,
      status: number,
      retryable: boolean,
    ): Promise<ItemOutcome> => {
      const now = this.now();
      const failure: OutboxFailureView = {
        code,
        message,
        at: now,
        status,
        retryable,
        disposition: retryable ? 'retryable' : 'permanent',
        stage: 'replay',
      };
      if (!retryable) {
        const completion = await this.outbox.completeReplay(leased.id, {
          outcome: 'dead',
          owner,
          now,
          error: code,
          failure,
        });
        await this.notifyComplete(leased.id, completion);
        return {
          outcome: completion === 'skipped' ? 'skipped' : 'dead',
          error: { ...failure, code, message, at: now },
        };
      }
      const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(6, leased.attempts));
      const completion = await this.outbox.completeReplay(leased.id, {
        outcome: 'retry',
        owner,
        now,
        error: code,
        retryDelayMs: delay,
        failure,
      });
      await this.notifyComplete(leased.id, completion);
      return {
        outcome: completion === 'retry' ? 'retry' : completion === 'dead' ? 'dead' : 'skipped',
        error: { ...failure, code, message, at: now },
      };
    };
    if (!mirror) {
      return retryFailure('deletion_ledger_unavailable', '删除账本镜像不可用', 503, true);
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        mirror.refreshIfFileChanged();
      } catch {
        return retryFailure('deletion_ledger_unavailable', '删除账本镜像刷新失败', 503, true);
      }
      if (!mirror.available || mirror.ledgerState === 'unavailable') {
        return retryFailure('deletion_ledger_unavailable', '删除账本不可用', 503, true);
      }
      const plan = classifyReplayDeletionPlan(mirror, leased, this.now());
      if (plan.mirrorUnavailable) {
        return retryFailure('deletion_ledger_unavailable', '删除账本不可用', 503, true);
      }
      if (plan.scopeGuardIncomplete) {
        return retryFailure('scope_guard_incomplete', '目标 scope 删除守卫不完整（incomplete/unproven）', 409, false);
      }
      if (plan.mode === 'invalid') {
        if (plan.audit.length > 0) this.recordDeletionRebatchAudit(leased.id, plan.audit);
        return retryFailure(
          'deletion_rebatch_schema_invalid',
          `deletion rebatch 剔除 ${plan.audit.length} 个 schema 非法项（原记录保留 dead/ 审计）`,
          422,
          false,
        );
      }
      if (plan.mode === 'none') {
        if (plan.audit.length > 0) this.recordDeletionRebatchAudit(leased.id, plan.audit);
        if (attempt < 2) {
          await this.sleep(50 * 2 ** attempt);
          continue;
        }
        // 重查 3 次退避仍无法解释 409：有界 dead（不清未匹配 staging）。
        return retryFailure('unexplained_deletion_409', '删除账本无法解释 capability 409', 409, false);
      }

      if (plan.mode === 'all') {
        const renewedAll = await this.outbox.renewReplayLease(leased.id, {
          owner, now: this.now(), leaseMs,
        });
        if (!renewedAll) return { outcome: 'skipped' };
        try {
          await this.onDeletionSettled?.(leased);
        } catch (callbackError) {
          const code = callbackError instanceof SidecarSettlementError
            ? callbackError.code
            : callbackError instanceof LocalLayerError
              ? callbackError.code
              : 'staging_cleanup_failed';
          const retryable = code === 'staging_cleanup_failed'
            || code === 'deletion_ledger_unavailable'
            || code === 'storage_full'
            || code === 'outbox_conflict';
          if (retryable) {
            return retryFailure(code, '删除 409 清理失败，保持 retry', 503, true);
          }
          return retryFailure(code, '删除 409 收口失败', 503, false);
        }
        const completion = await this.outbox.completeReplay(leased.id, {
          outcome: 'settled',
          owner,
          now: this.now(),
        });
        if (completion === 'settled') {
          return { outcome: 'settled', count: plan.removedCount };
        }
        return { outcome: completion === 'skipped' ? 'skipped' : completion };
      }

      // partial：先校验父 actor/threadId 可解析；确定性 rebuild/终检失败绝不无限 retry，按 invalid 原样保留 dead/ 审计。
      const parentBodyForActor = isReplayObject(leased.body) ? leased.body : {};
      if (!parseRebatchActorValue(parentBodyForActor.actor) || !parseRebatchThreadIdField(parentBodyForActor.threadId).ok) {
        if (plan.audit.length > 0) this.recordDeletionRebatchAudit(leased.id, plan.audit);
        return retryFailure(
          'deletion_rebatch_actor_or_thread_invalid',
          'deletion rebatch 父请求 actor/threadId 非法，保留原记录审计',
          422,
          false,
        );
      }

      let buildOutcome: DeletionRebatchBuildOutcome;
      try {
        buildOutcome = buildDeletionRebatchChildren(leased, plan, this.client, this.now());
      } catch (buildError) {
        const view = errorView(buildError, this.now(), 'replay');
        if (plan.audit.length > 0) this.recordDeletionRebatchAudit(leased.id, plan.audit);
        return retryFailure(
          'deletion_rebatch_build_invalid',
          `deletion rebatch 构建自检失败（${view.code}），保留原记录审计`,
          422,
          false,
        );
      }
      const auditAll = [...plan.audit, ...buildOutcome.audit];
      if (auditAll.length > 0) this.recordDeletionRebatchAudit(leased.id, auditAll);
      if (buildOutcome.children.length === 0) {
        return retryFailure(
          'deletion_rebatch_schema_invalid',
          `deletion rebatch 剔除 ${auditAll.length} 个 schema/post-rebuild 非法项后无存活子项（原记录保留 dead/ 审计）`,
          422,
          false,
        );
      }

      const renewed = await this.outbox.renewReplayLease(leased.id, {
        owner,
        now: this.now(),
        leaseMs,
      });
      if (!renewed) return { outcome: 'skipped' };

      const children = buildOutcome.children;
      if (this.onDeletionRebatchPrepare || this.onDeletionRebatch) {
        try {
          if (this.onDeletionRebatchPrepare) {
            await this.onDeletionRebatchPrepare(leased, children, plan.removedStagingIds);
          } else {
            await this.onDeletionRebatch?.(
              leased,
              children as unknown as OutboxItem[],
              plan.removedStagingIds,
            );
          }
        } catch (prepareError) {
          const code = prepareError instanceof SidecarSettlementError
            ? prepareError.code
            : prepareError instanceof LocalLayerError
              ? prepareError.code
              : 'staging_cleanup_failed';
          return retryFailure(code, 'deletion rebatch marker 持久化失败，未替换父项，保持 retry', 503, true);
        }
      }
      let result;
      try {
        result = await replaceForDeletion(host, leased.id, children, {
          owner,
          now: this.now(),
          ...(auditAll.length > 0 ? { audit: auditAll } : {}),
        });
      } catch (replaceError) {
        const activeAfterFailure = await this.outbox.get(leased.id).catch(() => null);
        if (activeAfterFailure) {
          try { await this.onDeletionRebatchAbort?.(leased); } catch { /* stale job 由 retry 状态校验丢弃 */ }
        } else {
          // 已过原子 rename 提交点后才出错：先幂等收口 outbox 替换与解除子项 block，保留 marker 供 staging/extraction 对账。
          await reconcileDeletionReplacements(host, this.now()).catch(() => undefined);
        }
        const code = replaceError instanceof LocalLayerError ? replaceError.code : 'storage_full';
        if (!activeAfterFailure) return { outcome: 'skipped' };
        const view: ReplayErrorView = {
          code,
          message: redactText((replaceError as Error)?.message ?? 'deletion rebatch 失败').text.slice(0, 512),
          at: this.now(),
          retryable: true,
          disposition: 'retryable',
          stage: 'replay',
        };
        const completion = await this.outbox.completeReplay(leased.id, {
          outcome: 'retry',
          owner,
          now: this.now(),
          error: code,
          retryDelayMs: Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(6, leased.attempts)),
          failure: failureOf(view),
        });
        await this.notifyComplete(leased.id, completion);
        return {
          outcome: completion === 'retry' ? 'retry' : completion === 'dead' ? 'dead' : 'skipped',
          error: view,
        };
      }
      if (result.outcome === 'skipped') {
        const activeAfterSkip = await this.outbox.get(leased.id).catch(() => null);
        if (activeAfterSkip) {
          try { await this.onDeletionRebatchAbort?.(leased); } catch { /* stale job 由 retry 状态校验丢弃 */ }
        } else {
          await reconcileDeletionReplacements(host, this.now()).catch(() => undefined);
        }
        return { outcome: 'skipped' };
      }
      try {
        await this.onDeletionRebatch?.(leased, result.children, plan.removedStagingIds);
      } catch (callbackError) {
        const code = callbackError instanceof SidecarSettlementError
          ? callbackError.code
          : callbackError instanceof LocalLayerError
            ? callbackError.code
            : 'staging_cleanup_failed';
        const view: ReplayErrorView = {
          code,
          message: 'deletion rebatch 后清理失败，重试清理（子项保持活动）',
          at: this.now(),
          status: 503,
          retryable: true,
          disposition: 'retryable',
          stage: 'settle',
        };
        return { outcome: 'retry', error: view };
      }
      return { outcome: 'skipped' };
    }
    return { outcome: 'skipped' };
  }

  /**
   * Design C 第 3 层（运行期兜底防毒死）：非 409 的永久性 4xx（400/403/413/422）发生在发送阶段时，
   * 不再把多 item 子批直接整批 dead（capability handleWrite 为整批原子校验，单 item 坏会毒死全部 sibling）。
   * 改为逐项以确定性幂等键 qReqId 做 singleton 消解探测：
   * - 任一 singleton 遇到 409/5xx/网络/超时等未定结果 → 立即中止并保原子批 retry（绝不 dead、不写部分结算）；
   * - 本地 canonical 编码抛错（浮点/孤立代理项等）视为该 item 确定性编码失败 → 归入失败集 F，不拖住 S；
   * - 全部 item 均得确定结论后：S 项经 onSettled 正常落账与 extraction completed，F 项以独立 quarantineOnly dead 记录
   *   写入 dead/（不带 extractionIds、不写 needsFinalize marker、不触发存活 extraction 失败依赖），原子批以 settled 移除。
   * 崩溃安全：qReqId/qDeadId 均为确定性哈希，重启后重放重入 quarantine 时 singleton 幂等命中，最终收敛到同一终态。
   */
  private async tryQuarantineFailingBatchItems(
    leased: OutboxItem,
    owner: string | undefined,
    leaseMs: number,
    originalError: unknown,
  ): Promise<ItemOutcome | null> {
    void originalError;
    if (!this.client) return null;
    const parentBody = isReplayObject(leased.body) ? leased.body : {};
    const rawBodyItems = Array.isArray(parentBody.items) ? parentBody.items : [];
    const rawItems = rawBodyItems.filter(isReplayObject);
    if (rawItems.length === 0 || rawItems.length !== rawBodyItems.length) return null;

    const renew = await this.outbox.renewReplayLease(leased.id, { owner, now: this.now(), leaseMs });
    if (!renew) return { outcome: 'skipped' };
    const freshBefore = await this.outbox.get(leased.id);
    if (!freshBefore) return { outcome: 'skipped' };

    const keepRetry = async (reason: string): Promise<ItemOutcome> => {
      const now = this.now();
      const view: ReplayErrorView = {
        code: reason,
        message: 'rebatch quarantine 遇到非终态子探针结果，保持子批重试',
        at: now,
        status: 503,
        retryable: true,
        disposition: 'retryable',
        stage: 'replay',
        possibleCommit: true,
      };
      const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(6, leased.attempts));
      const completion = await this.outbox.completeReplay(leased.id, {
        outcome: 'retry', owner, now, error: reason, retryDelayMs: delay, failure: failureOf(view),
      });
      await this.notifyComplete(leased.id, completion);
      return {
        outcome: completion === 'retry' ? 'retry' : completion === 'dead' ? 'dead' : completion === 'settled' ? 'settled' : 'skipped',
        error: { ...view, code: reason },
      };
    };

    type SingletonOk = { index: number; item: Record<string, unknown>; result: Record<string, unknown>; envelopeData: unknown };
    type SingletonFail = { index: number; item: Record<string, unknown>; code: string; status: number; message: string };
    const okList: SingletonOk[] = [];
    const failList: SingletonFail[] = [];
    const tombList: Array<{ index: number; item: Record<string, unknown> }> = [];
    const threadField = parseRebatchThreadIdField(parentBody.threadId);
    const requestThreadId = threadField.ok ? threadField.threadId : null;
    const originCreatedAt = deletionCore.isSafeTime(parentBody.originCreatedAt) ? parentBody.originCreatedAt as number : undefined;

    for (let i = 0; i < rawItems.length; i += 1) {
      if (this.lifecycle && (!this.lifecycle.acceptsWork() || (typeof leased.replayLeaseGeneration === 'number' && this.lifecycle.generation() !== leased.replayLeaseGeneration))) {
        return { outcome: 'skipped' };
      }
      const rawItem = rawItems[i]!;
      const seedHash = deletionCore.sha256Hex([leased.id, leased.requestId, String(i), JSON.stringify(rawItem)].join('\u0000'));
      const qReqId = `req_q_${seedHash.slice(0, 32)}`;
      const qBatchId = `b_q_${seedHash.slice(16, 48)}`;
      const isB1Item = isReplayObject(rawItem.provenance) && (rawItem.provenance as Record<string, unknown>).evidenceVersion === 1;
      const endpointKind = leased.endpoint === '/detail' ? 'detail' : 'write';

      let singleBody: Record<string, unknown> | null = null;
      let singleItemForBody: Record<string, unknown> | null = null;
      try {
        const singleItem = cloneReplayJson(rawItem);
        singleItem.requestId = qReqId;
        if (endpointKind === 'write' || endpointKind === 'detail') singleItem.batchId = qBatchId;
        if (isB1Item) {
          const prov = singleItem.provenance as Record<string, unknown>;
          const ext = isReplayObject(prov.extraction) ? { ...prov.extraction } : {};
          if (endpointKind === 'write') {
            ext.batchId = qBatchId;
            ext.schemaVersion = 'b1';
            delete ext.requestId;
            prov.extraction = ext;
            delete prov.requestId;
            const digests = computeWriteItemDigests(singleItem);
            singleItem.provenanceDigest = digests.provenanceDigest;
            singleItem.evidenceDigest = digests.evidenceDigest;
            const actorObj = isReplayObject(parentBody.actor) ? parentBody.actor as { type: string; agentId?: string; displayName?: string } : { type: 'agent' as const };
            singleBody = buildWriteAttestationBody({ requestId: qReqId, actor: actorObj, items: [singleItem], batchId: qBatchId });
            if (originCreatedAt !== undefined) singleBody.originCreatedAt = originCreatedAt;
          } else {
            const actorObj = isReplayObject(parentBody.actor) ? parentBody.actor as { type: string; agentId?: string; displayName?: string } : { type: 'agent' as const };
            singleBody = buildDetailAttestationBody({ requestId: qReqId, actor: actorObj, items: [singleItem] });
            singleBody.batchId = qBatchId;
            if (originCreatedAt !== undefined) singleBody.originCreatedAt = originCreatedAt;
          }
          if (requestThreadId !== null) singleBody.threadId = requestThreadId;
        } else {
          delete singleItem.provenanceDigest;
          delete singleItem.evidenceDigest;
          singleBody = {
            ...(endpointKind === 'detail' ? { op: 'write' } : {}),
            requestId: qReqId,
            actor: cloneReplayJson(isReplayObject(parentBody.actor) ? parentBody.actor : { type: 'agent' }),
            items: [singleItem],
            batchId: qBatchId,
            ...(requestThreadId !== null ? { threadId: requestThreadId } : {}),
            ...(originCreatedAt !== undefined ? { originCreatedAt } : {}),
          };
        }
        singleItemForBody = singleItem;
      } catch {
        // 本地构造/canonical 编码异常（如浮点 confidence 的 canonicalJsonV1 拒绝）→ 该 item 确定性不可发送，归入 F。
        failList.push({ index: i, item: rawItem, code: 'local_singleton_encode_failed', status: 422, message: 'local singleton encode failed' });
        continue;
      }

      const singleView = { ...leased, body: singleBody } as OutboxItem;
      const outboxHeadersSingle = isB1Item ? null : legacyOutboxHeadersFor(singleView);
      try {
        const envelope = await this.client.post(leased.endpoint, singleBody!, {
          idempotencyKey: qReqId,
          retries: 0,
          ...(outboxHeadersSingle ? { outbox: outboxHeadersSingle } : {}),
          ...(!isB1Item ? { skipProvenanceAttestation: true } : {}),
        });
        const dataObj = isReplayObject(envelope.data) ? envelope.data : {};
        const results = Array.isArray(dataObj.results) ? dataObj.results : [];
        const first = results.length > 0 && isReplayObject(results[0]) ? results[0] as Record<string, unknown> : null;
        if (!first) {
          // 非逐项结果端点但 HTTP 200：整包视为成功。
          okList.push({ index: i, item: singleItemForBody!, result: {}, envelopeData: envelope.data });
          continue;
        }
        if (first.status === 'created' || first.status === 'duplicate') {
          okList.push({ index: i, item: singleItemForBody!, result: first, envelopeData: envelope.data });
          continue;
        }
        if (first.retryable === true) {
          return keepRetry('rebatch_quarantine_item_retryable_failed');
        }
        const failCode = typeof first.code === 'string' && first.code.length > 0 ? first.code : 'item_permanent_failed';
        failList.push({ index: i, item: rawItem, code: failCode.slice(0, 80), status: 422, message: 'singleton item failed' });
      } catch (err) {
        if (err instanceof CapabilityClientError) {
          if (err.status === 409 && isReplayDeletionConflictCode(err.code)) {
            // singleton 命中已提交墓碑：确定性已删终态（服务端已拒绝复活），归入 T 路，不属未定错误。
            tombList.push({ index: i, item: rawItem });
            continue;
          }
          if ((err.status === 400 || err.status === 403 || err.status === 413 || err.status === 422) && err.code !== 'scope_guard_incomplete') {
            failList.push({
              index: i, item: rawItem, code: err.code.slice(0, 80), status: err.status ?? 422,
              message: redactText(err.message).text.slice(0, 160),
            });
            continue;
          }
          // 409/401/429/5xx/网络传输错：结果未定，中止 quarantine 保子批 retry。
          return keepRetry('rebatch_quarantine_inconclusive_singleton');
        }
        // 非 CapabilityClientError（如发送前本地 canonical TypeError）：确定性本地编码失败，归 F。
        failList.push({ index: i, item: rawItem, code: 'local_request_encode_failed', status: 422, message: 'local request encode failed' });
      }
    }


    // 无正文审计：仅 index / clientItemId / 稳定 code（不记 message、不记正文）。
    if (failList.length > 0) {
      const auditEntries: DeletionBatchAuditEntry[] = failList.map((f) => ({
        index: f.index,
        clientItemId: typeof f.item.clientItemId === 'string' ? f.item.clientItemId : null,
        reason: `quarantine_${f.status}_${f.code}`.slice(0, 120),
      }));
      this.recordDeletionRebatchAudit(leased.id, auditEntries);
    }

    // 全部命中 tombstone（无成功、无坏项）：等价 mode='all' 全删收口（strict staging 清理 + settled）。
    if (okList.length === 0 && failList.length === 0) {
      if (this.onDeletionSettled) await this.onDeletionSettled(freshBefore);
      const completionAllTomb = await this.outbox.completeReplay(leased.id, { outcome: 'settled', owner, now: this.now() });
      if (completionAllTomb === 'settled') return { outcome: 'settled', count: tombList.length };
      return { outcome: 'skipped' };
    }
    // 所有非 tomb 项单独也全部失败且无其它成功项：无无辜存活写需要挽救 → 交回原有整批路径处理（若无 tomb 则整批 dead）。
    if (okList.length === 0 && tombList.length === 0) return null;
    // 有 tomb 但 S 为 0（其余全为确定坏项 F）：同样把 F 隔离 dead、把 S 空视图跳过 onSettled，仅对 tomb 已删事实收口。


    okList.sort((a, b) => a.index - b.index);
    failList.sort((a, b) => a.index - b.index);
    const now = this.now();
    const viewItems = okList.map((s) => s.item);
    const viewResults = okList.map((s) => s.result);
    const firstData = isReplayObject(okList[0]?.envelopeData) ? (okList[0]!.envelopeData as Record<string, unknown>) : {};
    const combinedData: Record<string, unknown> = {
      ...cloneReplayJson(firstData),
      results: viewResults,
      failed: 0,
    };
    const currentItem = await this.outbox.get(leased.id) ?? freshBefore;
    const viewItem: OutboxItem = {
      ...currentItem,
      body: { ...parentBody, items: viewItems } as OutboxItem['body'],
    };

    if (this.onSettled && okList.length > 0) {
      try {
        const settleResult = await this.onSettled(viewItem, combinedData);
        if (settleResult === false || (isObject(settleResult) && settleResult.outcome === 'dead')) {
          return keepRetry('rebatch_quarantine_settlement_retry');
        }
      } catch {
        return keepRetry('rebatch_quarantine_settlement_exception');
      }
    }

    if (failList.length === 0) {
      const completion = await this.outbox.completeReplay(leased.id, { outcome: 'settled', owner, now: this.now() });
      if (completion === 'settled') return { outcome: 'settled', count: okList.length };
      if (completion === 'skipped') return { outcome: 'skipped' };
      return keepRetry('rebatch_quarantine_complete_retry');
    }

    // 混合：写独立 quarantineOnly dead 记录并原子退休原子批（在 intent-replacement 内同一 exclusive + mutation lock 完成）。
    const quarantineRecords = failList.map((f) => {
      const qSeed = deletionCore.sha256Hex(`${leased.id}\u0000qdead\u0000${f.index}\u0000${String(f.item.clientItemId ?? '')}`);
      const qId = `ob_qd_${qSeed.slice(0, 36)}`;
      const failure: OutboxFailureView = {
        code: f.code,
        message: f.message || 'quarantined item permanent failure',
        at: now,
        status: f.status,
        retryable: false,
        disposition: 'permanent',
        stage: 'replay',
      };
      const rec: OutboxItem = {
        version: 1,
        id: qId,
        requestId: `req_qdead_${qSeed.slice(0, 32)}`,
        endpoint: leased.endpoint,
        method: leased.method,
        body: minimizeOutboxValue({ items: [f.item] }) as OutboxItem['body'],
        createdAt: leased.createdAt,
        attempts: 1,
        lastAttemptAt: now,
        lastError: f.code,
        lineageRootId: qId,
        generation: 0,
        splitDepth: 0,
        state: 'dead',
        ...(typeof f.item.expiresAt === 'number' ? { expiresAt: f.item.expiresAt } : {}),
        error: 'rebatch_item_quarantine',
        deadAt: now,
        lastFailure: failure,
        meta: {
          kind: typeof currentItem.meta?.kind === 'string' ? currentItem.meta.kind : 'record',
          quarantineOnly: true,
          quarantineFromOutboxId: leased.id,
          quarantineItemIndex: f.index,
          ...(typeof f.item.clientItemId === 'string' ? { clientItemIds: [f.item.clientItemId] } : {}),
        } as OutboxItem['meta'],
      } as OutboxItem;
      return rec;
    });

    const host = this.outbox as unknown as OutboxHost;
    const retired = await retireQuarantinedOutboxBatch(host, leased.id, quarantineRecords, { owner, now: this.now() });
    if (!retired) return keepRetry('rebatch_quarantine_retire_retry');
    return {
      outcome: 'settled',
      count: okList.length,
      error: {
        code: 'rebatch_item_quarantined',
        message: `rebatch quarantine settled ${okList.length} surviving items and isolated ${failList.length} failing items`,
        at: this.now(),
        status: originalError instanceof CapabilityClientError ? (originalError.status ?? 422) : 422,
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      },
    };
  }

  private async replayItem(item: OutboxItem): Promise<ItemOutcome> {
    const leaseMs = this.leaseMs();
    const lease = await this.outbox.acquireReplayLease(item.id, { now: this.now(), leaseMs });
    if (lease.state !== 'acquired') {
      if (lease.state === 'expired') {
        await this.notifyComplete(item.id, 'dead');
        return {
          outcome: 'dead',
          error: {
            code: 'retention_expired',
            message: 'outbox 操作已超过截止时间',
            at: this.now(),
            disposition: 'permanent',
            stage: 'replay',
          },
        };
      }
      return { outcome: 'skipped' };
    }
    const leased = lease.item;
    const owner = leased.replayLeaseOwner;
    const leaseGeneration = leased.replayLeaseGeneration;
    const staleLeaseGeneration = (): boolean => Boolean(
      this.lifecycle
      && typeof leaseGeneration === 'number'
      && this.lifecycle.generation() !== leaseGeneration,
    );
    let phase: 'replay' | 'settle' = 'replay';
    try {
      const outboxHeaders = legacyOutboxHeadersFor(leased);
      const envelope = await this.client!.post(leased.endpoint, leased.body, {
        idempotencyKey: leased.requestId,
        retries: 0,
        ...(outboxHeaders ? { outbox: outboxHeaders } : {}),
        ...(outboxHeaders ? { skipProvenanceAttestation: true } : {}),
      });
      // 响应在 drain/恢复后才到达（含跨 generation）：capability 可能已提交，
      // 但旧 lease generation 的响应不得进 onSettled/本地结算，必须记 late ambiguous。
      if (this.lifecycle && (!this.lifecycle.acceptsWork() || staleLeaseGeneration())) {
        if (staleLeaseGeneration()) {
          // stale generation 的晚到成功无论是否 draining 都进入持久 lateAmbiguityReasons。
          this.lifecycle.noteLateGenerationSuccess('replay_late_success');
        } else {
          this.lifecycle.noteAmbiguousSuccess('replay_late_success');
        }
        return { outcome: 'skipped' };
      }
      phase = 'settle';
      // 响应已确认：把 lease 续到覆盖本地回读/详情写入阶段；owner 不符/已过期/
      // parent 已被 rotation 退休时必须 skipped，不能继续 onSettled 或写回旧父项。
      const renewed = await this.outbox.renewReplayLease(leased.id, {
        owner,
        now: this.now(),
        leaseMs,
      });
      if (!renewed) return { outcome: 'skipped' };
      // 权威回读/必需项确认失败不能吞掉；交由同一 retry/dead/deadline 路径处理。
      const settlement = await this.onSettled?.(leased, envelope.data);
      if (isObject(settlement) && settlement.outcome === 'dead') {
        const failure = settlement.failure as OutboxFailureView;
        const completion = await this.outbox.completeReplay(leased.id, {
          outcome: 'dead',
          owner,
          now: this.now(),
          error: failure.code,
          failure,
        });
        await this.notifyComplete(leased.id, completion);
        const error: ReplayErrorView = {
          ...failure,
          code: failure.code,
          message: failure.message ?? '逐项永久失败',
          at: failure.at,
        };
        return {
          outcome: completion === 'skipped' ? 'skipped' : completion,
          error,
        };
      }
      const keepForRetry = settlement === false;
      if (keepForRetry) {
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(6, leased.attempts));
        const partialFailure: ReplayErrorView = {
          code: 'partial_failure',
          message: '部分写入未完成；可能已有对象提交，需要权威回读对账',
          at: this.now(),
          disposition: 'ambiguous',
          stage: 'settle',
          possibleCommit: true,
        };
        const completion = await this.outbox.completeReplay(leased.id, {
          outcome: 'retry',
          owner,
          now: this.now(),
          error: 'partial_failure',
          retryDelayMs: delay,
          failure: failureOf(partialFailure),
        });
        await this.notifyComplete(leased.id, completion);
        return { outcome: completion === 'skipped' ? 'skipped' : completion, error: partialFailure };
      }
      // HTTP/capability 已确认且本地必需项对账完成；即使响应在 deadline 后到达，
      // 也只能按 committed 移除活动项，不能再由 cleanup 写成 dead。
      const completion = await this.outbox.completeReplay(leased.id, {
        outcome: 'settled',
        owner,
        now: this.now(),
      });
      await this.notifyComplete(leased.id, completion);
      if (completion === 'skipped') return { outcome: 'skipped' };
      return { outcome: 'settled', count: settledCount(envelope.data) };
    } catch (error) {
      if (revoked(error)) {
        // 撤销后晚到的失败/晚到的成功都不得改写 pending：不重试、不死信、不删除。
        // 旧 lease generation 的晚到结果（含 CapabilityClient 抛出的 mode_mismatch 晚到成功）
        // 必须持久记 late ambiguity；纯 capability_disabled 撤销响应保持既有 clean 语义。
        const code = error instanceof CapabilityClientError ? error.code : null;
        if (this.lifecycle && staleLeaseGeneration()
          && (this.lifecycle.acceptsWork() || code === 'mode_mismatch')) {
          this.lifecycle.noteLateGenerationSuccess(
            code === 'mode_mismatch' ? 'replay_late_success' : 'replay_late_generation_result',
          );
        }
        return { outcome: 'skipped' };
      }
      if (this.lifecycle && staleLeaseGeneration() && this.lifecycle.acceptsWork()) {
        this.lifecycle.noteLateGenerationSuccess('replay_late_generation_result');
        return { outcome: 'skipped' };
      }
      if (this.lifecycle && (!this.lifecycle.acceptsWork() || staleLeaseGeneration())) {
        // drain/跨 generation 后晚到的失败/超时同样只能 skipped：不 recordAttempt、不写 dead。
        return { outcome: 'skipped' };
      }
      if (error instanceof CapabilityClientError
        && error.status === 409
        && error.code === 'scope_guard_incomplete') {
        // §3.3/§1144：IN unproven 不是已删目标；本地终结隔离到 dead/（保留原始 body 审计，
        // 停止自动重发、不清 staging、不伪造 deleted_target_skipped）。
        return this.isolateScopeGuardIncomplete(leased, owner, error);
      }
      if (error instanceof CapabilityClientError
        && error.status === 409
        && isReplayDeletionConflictCode(error.code)) {
        const deletionOutcome = await this.handleDeletionConflict(leased, owner, error, leaseMs);
        if (deletionOutcome) return deletionOutcome;
      }
      const isLocalCanonicalEncodeFailure = phase === 'replay' && error instanceof TypeError
        && typeof error.message === 'string' && error.message.startsWith('canonical:v1 rejects');
      if (phase === 'replay'
        && ((error instanceof CapabilityClientError
          && (error.status === 400 || error.status === 403 || error.status === 413 || error.status === 422))
          || isLocalCanonicalEncodeFailure)
        && (leased.endpoint === '/write' || (leased.endpoint === '/detail' && isReplayObject(leased.body) && leased.body.op === 'write'))) {
        const quarOutcome = await this.tryQuarantineFailingBatchItems(leased, owner, leaseMs, error);
        if (quarOutcome) return quarOutcome;
      }
      const view = errorView(error, this.now(), phase, { afterResponse: phase === 'settle' });
      const conflictExhausted = leaseConflictExhausted(view, leased.attempts, this.now());
      const replacementConflictExhausted = view.code === 'outbox_conflict'
        && (leased.replacementConflictAttempts ?? 0) + 1 >= MAX_REPLACEMENT_CONFLICT_ATTEMPTS;
      const retryableConflict = view.code === 'checkpoint_lease_held'
        || (view.code === 'outbox_conflict' && !replacementConflictExhausted);
      const canRetry = !conflictExhausted
        && view.disposition !== 'permanent'
        && (view.disposition !== 'conflict' || retryableConflict);
      const completionView: ReplayErrorView = view.code === 'outbox_conflict' && !canRetry
        ? {
          ...view,
          code: 'replacement_conflict',
          message: 'retry child 冲突超过有界尝试，原项显式 dead',
          retryable: false,
          disposition: 'permanent',
        }
        : view;
      const until = typeof view.details?.until === 'number' ? view.details.until : null;
      const leaseWait = view.code === 'checkpoint_lease_held' && until !== null
        ? Math.max(0, until - this.now() + 100)
        : 0;
      const delay = Math.min(
        RETRY_MAX_MS,
        Math.max(leaseWait, RETRY_BASE_MS * 2 ** Math.min(6, leased.attempts)),
      );
      const completion = await this.outbox.completeReplay(leased.id, {
        outcome: canRetry ? 'retry' : 'dead',
        owner,
        now: this.now(),
        error: completionView.code,
        retryDelayMs: delay,
        failure: failureOf(completionView),
      });
      await this.notifyComplete(leased.id, completion);
      if (completion === 'retry') {
        return {
          outcome: 'retry',
          error: completionView,
        };
      }
      if (completion === 'skipped') return { outcome: 'skipped' };
      return { outcome: 'dead', error: completionView };
    }
  }
}

// ---------------------------------------------------------------------------
// S2 Q6 头 / 409 删除分类 / 确定性 partial rebatch（纯函数辅助）
// ---------------------------------------------------------------------------

function isReplayDeletionConflictCode(code: string): boolean {
  // scope_guard_incomplete 独立走本地终结隔离；绝不按已删目标清理/rm。
  return code === 'deleted_tombstone_prevents_resurrection'
    || code === 'deletion_epoch_conflict';
}

function isReplayObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function replayEarliestSafeTime(...values: unknown[]): number | undefined {
  let min: number | undefined;
  for (const value of values) {
    if (!deletionCore.isSafeTime(value)) continue;
    const at = value as number;
    if (min === undefined || at < min) min = at;
  }
  return min;
}

function isAttestedOutboxItem(item: OutboxItem): boolean {
  const meta = isReplayObject(item.meta) ? item.meta : {};
  // Design C：按 (endpoint, cls) 拆出的 legacy 子批即使父 meta 带 b1Extraction 也走 Q6 legacy 非签名通道。
  if ((meta as Record<string, unknown>).rebatchClass === 'legacy') return false;
  if (isReplayObject(meta.b1) && meta.b1.releaseGate === true) return true;
  if (isReplayObject(meta.b1Extraction)) return true;
  const body = isReplayObject(item.body) ? item.body : {};
  if (isReplayObject(body.provenance) && body.provenance.evidenceVersion === 1) return true;
  if (Array.isArray(body.items) && body.items.some((entry) => isReplayObject(entry)
    && isReplayObject(entry.provenance) && entry.provenance.evidenceVersion === 1)) return true;
  return false;
}

/** 仅 legacy 非 attested outbox replay 携带 Q6 三内部头；空批/checkpoint 保持旧 wire 形状。 */
function legacyOutboxHeadersFor(item: OutboxItem): CapabilityOutboxHeaderOptions | null {
  if (isAttestedOutboxItem(item)) return null;
  const body = isReplayObject(item.body) ? item.body : {};
  const items = Array.isArray(body.items) ? body.items : [];
  if (item.endpoint === '/write' || item.endpoint === '/detail') {
    if (items.length === 0) return null;
  } else if (item.endpoint === '/internal-object') {
    if (body.kind === 'context_checkpoint') return null;
  } else {
    return null;
  }
  const meta = (isReplayObject(item.meta) ? item.meta : {}) as Record<string, unknown>;
  const times: unknown[] = [meta.originCreatedAt, item.createdAt, body.originCreatedAt];
  for (const entry of items) {
    if (!isReplayObject(entry)) continue;
    times.push(entry.createdAt);
    const prov = isReplayObject(entry.provenance) ? entry.provenance : {};
    times.push(prov.at);
    for (const key of ['spans', 'evidenceRefs', 'evidence']) {
      const list = Array.isArray(prov[key]) ? prov[key] as unknown[] : [];
      for (const ev of list) if (isReplayObject(ev)) times.push(ev.at);
    }
  }
  const originCreatedAt = replayEarliestSafeTime(...times);
  return {
    ...(originCreatedAt !== undefined ? { originCreatedAt } : {}),
    originExplicit: meta.originExplicit === true,
  };
}

interface ReplayDeletionPlan {
  mirrorUnavailable: boolean;
  scopeGuardIncomplete: boolean;
  mode: 'all' | 'partial' | 'none' | 'invalid';
  removed: number[];
  kept: number[];
  removedCount: number;
  removedStagingIds: string[];
  liveParentIds: Map<string, string[]>;
  removedSourceIds: Set<string>;
  audit: DeletionBatchAuditEntry[];
  prunedDetailIndices: number[];
}

function classifyReplayDeletionPlan(
  mirror: SidecarDeletionMirrorStore,
  item: OutboxItem,
  now: number,
): ReplayDeletionPlan {
  const empty: ReplayDeletionPlan = {
    mirrorUnavailable: false,
    scopeGuardIncomplete: false,
    mode: 'none',
    removed: [],
    kept: [],
    removedCount: 0,
    removedStagingIds: [],
    liveParentIds: new Map(),
    removedSourceIds: new Set(),
    audit: [],
    prunedDetailIndices: [],
  };
  if ((item.endpoint !== '/write' && item.endpoint !== '/detail') || !isReplayObject(item.body)) return empty;
  const items = Array.isArray(item.body.items) ? item.body.items : [];
  if (items.length === 0) return empty;
  const endpoint = item.endpoint === '/detail' ? 'detail' : 'write';
  const classification = classifyDeletionBatchItems({
    endpoint,
    items,
    item,
    now,
    mirror: {
      available: mirror.available,
      ledgerState: mirror.ledgerState,
      index: mirror.index,
      incompleteNamespaces: mirror.incompleteNamespaces,
    },
  });
  if (classification.mirrorUnavailable) {
    return { ...empty, mirrorUnavailable: true };
  }
  if (classification.scopeGuardIncomplete) {
    return { ...empty, scopeGuardIncomplete: true, kept: classification.kept };
  }
  const removed = classification.removed;
  const kept = classification.kept;
  let mode: ReplayDeletionPlan['mode'] = 'none';
  if (kept.length === 0) {
    if (classification.audit.length > 0) {
      // 存在非删除致 schema 坏项且无存活项：逐项剔除后保留原项于 dead/，不伪造 deleted_target_skipped。
      mode = 'invalid';
    } else if (removed.length > 0) {
      mode = 'all';
    }
  } else if (removed.length > 0
    || classification.audit.length > 0
    || classification.prunedDetailIndices.length > 0) {
    mode = 'partial';
  }
  return {
    mirrorUnavailable: false,
    scopeGuardIncomplete: false,
    mode,
    removed,
    kept,
    removedCount: removed.length,
    removedStagingIds: classification.removedStagingIds,
    liveParentIds: classification.liveParentIds,
    removedSourceIds: classification.removedSourceIds,
    audit: classification.audit,
    prunedDetailIndices: classification.prunedDetailIndices,
  };
}

function cloneReplayJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sortedStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string'))].sort();
}

function rebuildB1WriteItem(
  item: Record<string, unknown>,
  removedSourceIds: ReadonlySet<string>,
  newRequestId: string,
  newBatchId: string,
  originAt: number | undefined,
  parentBody: Record<string, unknown>,
): void {
  const prov = isReplayObject(item.provenance) ? item.provenance as Record<string, unknown> : {};
  item.provenance = prov;
  // 仅补缺省值以对齐 capability buildWriteProvenance 默认（显式非法值由 pre/post 校验拒绝并审计，绝不静默改写）。
  if (prov.source === undefined) prov.source = 'runtime';
  const actorForDefault = isReplayObject(parentBody.actor) ? parentBody.actor : {};
  if (prov.extractor === undefined) prov.extractor = actorForDefault.type === 'user' ? 'user' : 'heuristic';
  item.requestId = newRequestId;
  item.batchId = newBatchId;
  const oldExtraction = isReplayObject(prov.extraction) ? { ...(prov.extraction as Record<string, unknown>) } : {};
  oldExtraction.batchId = newBatchId;
  oldExtraction.schemaVersion = 'b1';
  delete oldExtraction.requestId;
  prov.extraction = oldExtraction;
  delete prov.requestId;
  const evidence = filterB1WriteEvidence(prov.evidence, removedSourceIds)
    .map((entry) => cloneReplayJson(entry));
  if (evidence.length === 0) {
    throw new LocalLayerError('invalid_outbox_item', 'B1 write evidence 过滤后为空，不应进入 rebatch 子项');
  }
  prov.evidence = evidence;
  for (const field of ['sourceChunkIds', 'rawChunkIds']) {
    if (Array.isArray(prov[field])) {
      prov[field] = (prov[field] as unknown[]).filter((id) => typeof id === 'string' && !removedSourceIds.has(id));
    }
  }
  prov.messageIds = deletionCore.uniqSorted(
    evidence.map((entry) => entry.messageId).filter((id) => typeof id === 'string'),
    256,
  );
  const actor = isReplayObject(parentBody.actor) ? parentBody.actor : {};
  const at = deletionCore.isSafeTime(prov.at) ? prov.at as number : originAt;
  const finalized = finalizeB1WriteProvenance({
    kind: typeof item.kind === 'string' ? item.kind : '',
    confirmation: typeof prov.confirmation === 'string' ? prov.confirmation : 'none',
    evidence,
    evidenceStatus: prov.evidenceStatus ?? 'summary_only',
    trustScore: prov.trustScore ?? 'unverified',
    extraction: oldExtraction,
    source: typeof prov.source === 'string' ? prov.source : 'runtime',
    extractor: typeof prov.extractor === 'string' ? prov.extractor : 'heuristic',
    model: typeof prov.model === 'string' ? prov.model : null,
    agentId: typeof prov.agentId === 'string'
      ? prov.agentId
      : typeof actor.agentId === 'string' ? actor.agentId : 'runtime',
    agentName: typeof prov.agentName === 'string'
      ? prov.agentName
      : typeof actor.displayName === 'string' ? actor.displayName : null,
    threadId: typeof prov.threadId === 'string'
      ? prov.threadId
      : typeof item.threadId === 'string' ? item.threadId : null,
    messageIds: prov.messageIds as string[],
    rawChunkIds: Array.isArray(prov.rawChunkIds) ? prov.rawChunkIds as string[] : [],
    at: at as number,
    identity: {
      hostId: typeof prov.hostId === 'string' ? prov.hostId : null,
      deviceId: typeof prov.deviceId === 'string' ? prov.deviceId : null,
    },
    validFrom: typeof item.validFrom === 'number' ? item.validFrom : undefined,
  } as any);
  prov.evidence = finalized.evidence;
  prov.evidenceStatus = finalized.evidenceStatus;
  prov.trustScore = finalized.trustScore;
  prov.trustPolicyVersion = finalized.trustPolicyVersion;
  if (at !== undefined) prov.at = at;
  (prov.extraction as Record<string, unknown>).batchId = newBatchId;
  if (finalized.validFrom !== undefined) item.validFrom = finalized.validFrom;
  const digests = computeWriteItemDigests(item);
  item.provenanceDigest = digests.provenanceDigest;
  item.evidenceDigest = digests.evidenceDigest;
}

function rebuildB1DetailItem(
  item: Record<string, unknown>,
  removedSourceIds: ReadonlySet<string>,
  liveParents: readonly string[] | undefined,
  newRequestId: string,
  originAt: number | undefined,
  parentBody: Record<string, unknown>,
): void {
  const prov = isReplayObject(item.provenance) ? item.provenance as Record<string, unknown> : {};
  item.provenance = prov;
  const detailSource = typeof prov.sourceChunkId === 'string' ? prov.sourceChunkId : undefined;
  if (detailSource !== undefined && removedSourceIds.has(detailSource)) {
    throw new LocalLayerError('invalid_outbox_item', 'B1 detail sourceChunkId 已删，不应进入 rebatch 子项');
  }
  const originalParents = Array.isArray(item.recordIds)
    ? (item.recordIds as unknown[]).filter((id): id is string => typeof id === 'string')
    : [];
  const live = liveParents ?? originalParents;
  item.recordIds = [...live];
  item.requestId = newRequestId;
  const liveSet = new Set(live);
  let spans = filterDetailSpanEntries(prov.spans, liveSet, removedSourceIds)
    .map((entry) => cloneReplayJson(entry));
  let refs = filterDetailSpanEntries(prov.evidenceRefs, liveSet, removedSourceIds)
    .map((entry) => cloneReplayJson(entry));
  spans = sortDetailSpans(spans) as Array<Record<string, unknown>>;
  refs = sortDetailSpans(refs) as Array<Record<string, unknown>>;
  const actor = isReplayObject(parentBody.actor) ? parentBody.actor : {};
  const at = deletionCore.isSafeTime(prov.at) ? prov.at as number : originAt;
  const finalized = finalizeB1DetailProvenance({
    provenance: {
      ...prov,
      spans,
      evidenceRefs: refs,
      at,
    },
    agentId: typeof prov.agentId === 'string'
      ? prov.agentId
      : typeof actor.agentId === 'string' ? actor.agentId : 'runtime',
    agentName: typeof prov.agentName === 'string'
      ? prov.agentName
      : typeof actor.displayName === 'string' ? actor.displayName : null,
    threadId: typeof prov.threadId === 'string'
      ? prov.threadId
      : typeof item.threadId === 'string' ? item.threadId : null,
    source: typeof prov.source === 'string' ? prov.source : 'runtime',
    extractor: typeof prov.extractor === 'string' ? prov.extractor : 'heuristic',
    model: typeof prov.model === 'string' ? prov.model : null,
    confirmation: typeof prov.confirmation === 'string' ? prov.confirmation : 'none',
    spans,
    evidenceRefs: refs,
    at: at as number,
    identity: {
      hostId: typeof prov.hostId === 'string' ? prov.hostId : null,
      deviceId: typeof prov.deviceId === 'string' ? prov.deviceId : null,
    },
  } as any);
  prov.spans = finalized.spans;
  prov.evidenceRefs = finalized.evidenceRefs;
  if (at !== undefined) prov.at = at;
  delete prov.extraction;
  delete prov.contentHash;
  delete prov.requestId;
  const digests = computeDetailItemDigests(item);
  // 仅更新既有 digest 字段，避免向 capability schema 引入原本不存在的顶层字段。
  if (Object.prototype.hasOwnProperty.call(item, 'provenanceDigest')) {
    item.provenanceDigest = digests.provenanceDigest;
  }
  if (Object.prototype.hasOwnProperty.call(item, 'evidenceDigest')) {
    item.evidenceDigest = digests.evidenceDigest;
  }
}

function rebuildLegacyRebatchItem(
  item: Record<string, unknown>,
  endpoint: 'write' | 'detail',
  removedSourceIds: ReadonlySet<string>,
  liveParents: readonly string[] | undefined,
  newRequestId: string,
  newBatchId: string,
): void {
  const prov = isReplayObject(item.provenance) ? item.provenance as Record<string, unknown> : {};
  item.provenance = prov;
  item.requestId = newRequestId;
  item.batchId = newBatchId;
  if (isReplayObject(prov.extraction)) {
    delete (prov.extraction as Record<string, unknown>).batchId;
    delete (prov.extraction as Record<string, unknown>).requestId;
  }
  delete prov.batchId;
  delete prov.requestId;
  delete item.provenanceDigest;
  delete item.evidenceDigest;
  // legacy rebatch 剥离依赖服务端 DB 现状的 supersedes（避免旧 supersede 目标失效/域变更整批 422 毒死 sibling）。
  delete item.supersedes;
  delete prov.sourceChunkId;
  for (const field of ['sourceChunkIds', 'rawChunkIds']) {
    if (Array.isArray(prov[field])) {
      prov[field] = (prov[field] as unknown[]).filter((id) => typeof id === 'string' && !removedSourceIds.has(id));
    }
  }
  if (endpoint === 'detail') {
    const originalParents = Array.isArray(item.recordIds)
      ? (item.recordIds as unknown[]).filter((id): id is string => typeof id === 'string')
      : [];
    const live = liveParents ?? originalParents;
    item.recordIds = [...live];
    // B1 spans/evidenceRefs 属于 detectB1PrivilegedFields 特权字段；legacy 非签名子批不得携带。
    delete prov.spans;
    delete prov.evidenceRefs;
  }
}

interface DeletionRebatchBuildOutcome {
  children: DeletionRebatchChild[];
  audit: DeletionBatchAuditEntry[];
  keptIndices: number[];
}

function computeRebatchIds(parent: OutboxItem, cls: 'b1' | 'legacy', survivors: readonly Record<string, unknown>[]) {
  const keptFP = survivors.map((item) => {
    const ci = typeof item.clientItemId === 'string' ? item.clientItemId : null;
    const fp = deletionCore.sha256Hex(deletionCore.canonicalJsonStrict({
      clientItemId: ci,
      domain: item.domain,
      kind: item.kind ?? item.detailKind,
      content: item.content ?? item.text,
      recIds: sortedStringList(item.recordIds),
    }));
    return { ci, fp };
  }).sort((a, b) => {
    const ac = a.ci ?? '';
    const bc = b.ci ?? '';
    return ac < bc ? -1 : ac > bc ? 1 : a.fp < b.fp ? -1 : a.fp > b.fp ? 1 : 0;
  });
  const seed = {
    contract: 'deletion-rebatch-v1',
    oldOutboxId: parent.id,
    oldRequestId: parent.requestId,
    endpoint: parent.endpoint,
    cls,
    kept: keptFP,
  };
  const newRequestId = `req_reb_${deletionCore.sha256Hex(deletionCore.canonicalJsonStrict({ ...seed, k: 'req' })).slice(0, 32)}`;
  const newBatchId = `b_rb_${deletionCore.sha256Hex(deletionCore.canonicalJsonStrict({ ...seed, k: 'batch' })).slice(0, 32)}`;
  const childOutboxId = `ob_${deletionCore.sha256Hex(`${newRequestId}\u0000${parent.endpoint}`).slice(0, 40)}`;
  return { newRequestId, newBatchId, childOutboxId };
}

function rebuildOneForDeletionChild(
  item: Record<string, unknown>,
  cls: 'b1' | 'legacy',
  endpoint: 'write' | 'detail',
  removedSourceIds: ReadonlySet<string>,
  liveParents: readonly string[] | undefined,
  newRequestId: string,
  newBatchId: string,
  originAt: number | undefined,
  parentBody: Record<string, unknown>,
): Record<string, unknown> {
  const copy = cloneReplayJson(item);
  if (cls === 'b1' && endpoint === 'write') {
    rebuildB1WriteItem(copy, removedSourceIds, newRequestId, newBatchId, originAt, parentBody);
  } else if (cls === 'b1' && endpoint === 'detail') {
    rebuildB1DetailItem(copy, removedSourceIds, liveParents, newRequestId, originAt, parentBody);
  } else {
    rebuildLegacyRebatchItem(copy, endpoint, removedSourceIds, liveParents, newRequestId, newBatchId);
  }
  return copy;
}

function validateRebuiltDeletionItem(
  copy: Record<string, unknown>,
  cls: 'b1' | 'legacy',
  endpoint: 'write' | 'detail',
  actor: { type: 'agent' | 'user' | 'system'; agentId?: string; displayName?: string; userId?: string },
  requestThreadId: string | null,
  nowMs: number,
): { ok: true } | { ok: false; reason: string } {
  const ctx = {
    actor,
    requestThreadId,
    mode: cls === 'b1' ? ('attested' as const) : ('legacy' as const),
    checkRebuildFields: true,
    now: nowMs,
  };
  return endpoint === 'write'
    ? validateWriteItemCapabilityMirror(copy, ctx)
    : validateDetailItemCapabilityMirror(copy, ctx);
}

/**
 * §3.4 rebatch 子批构造（Design C：单调收缩不动点逐项 dry-rebuild + post-rebuild 终检 + 干净 body/meta）。
 * 候选存活集只减不增，未收敛每轮严格缩小 → 有穷步内必收敛到 ids 与最终 items 完全一致的不动点；
 * 无终检剔除时子批 childOutboxId/requestId/batchId 与原 §3.4(3) 公式逐字节一致。
 */
function buildDeletionRebatchChildren(
  parent: OutboxItem,
  plan: ReplayDeletionPlan,
  client: CapabilityClient | null,
  nowMs: number = Date.now(),
): DeletionRebatchBuildOutcome {
  const parentBody = isReplayObject(parent.body) ? parent.body as Record<string, unknown> : {};
  const parentMeta = (isReplayObject(parent.meta) ? parent.meta : {}) as Record<string, unknown>;
  const allItems: unknown[] = Array.isArray(parentBody.items) ? parentBody.items : [];
  const endpoint = parent.endpoint === '/detail' ? 'detail' : 'write';
  const keptEntries = plan.kept
    .map((index) => ({ index, item: allItems[index] }))
    .filter((entry): entry is { index: number; item: Record<string, unknown> } => isReplayObject(entry.item));

  const parsedActor = parseRebatchActorValue(parentBody.actor);
  if (!parsedActor) throw new LocalLayerError('invalid_outbox_item', 'deletion rebatch parent actor 非法');
  const threadField = parseRebatchThreadIdField(parentBody.threadId);
  if (!threadField.ok) throw new LocalLayerError('invalid_outbox_item', 'deletion rebatch parent threadId 非法');
  const requestThreadId = threadField.threadId;
  const childActor = {
    type: parsedActor.type,
    ...(parsedActor.agentId !== undefined ? { agentId: parsedActor.agentId } : {}),
    ...(parsedActor.displayName !== undefined ? { displayName: parsedActor.displayName } : {}),
    ...(parsedActor.userId !== undefined ? { userId: parsedActor.userId } : {}),
  };

  const groups = new Map<'b1' | 'legacy', Array<{ index: number; item: Record<string, unknown> }>>();
  for (const entry of keptEntries) {
    const prov = isReplayObject(entry.item.provenance) ? entry.item.provenance : {};
    const cls: 'b1' | 'legacy' = prov.evidenceVersion === 1 ? 'b1' : 'legacy';
    const list = groups.get(cls) ?? [];
    list.push(entry);
    groups.set(cls, list);
  }

  const audit: DeletionBatchAuditEntry[] = [];
  const finalKeptIndices: number[] = [];
  const evidenceMeta = isReplayObject(parentMeta.evidence) ? parentMeta.evidence as Record<string, unknown> : {};
  const removedStaging = new Set(plan.removedStagingIds);
  const children: DeletionRebatchChild[] = [];

  for (const cls of (['b1', 'legacy'] as const)) {
    const entries = groups.get(cls) ?? [];
    if (entries.length === 0) continue;
    const originAt = replayEarliestSafeTime(
      parentMeta.originCreatedAt,
      parent.createdAt,
      ...entries.flatMap(({ item }) => {
        const prov = isReplayObject(item.provenance) ? item.provenance : {};
        const out: unknown[] = [prov.at, item.createdAt];
        for (const key of ['spans', 'evidenceRefs', 'evidence']) {
          const list = Array.isArray(prov[key]) ? prov[key] as unknown[] : [];
          for (const ev of list) if (isReplayObject(ev)) out.push(ev.at);
        }
        return out;
      }),
    );

    let candidate: Array<{ index: number; item: Record<string, unknown> }> = entries;
    let ids = computeRebatchIds(parent, cls, candidate.map((e) => e.item));
    let convergedItems: Record<string, unknown>[] = [];
    for (let round = 0; ; round += 1) {
      const nextCandidate: Array<{ index: number; item: Record<string, unknown> }> = [];
      const roundItems: Record<string, unknown>[] = [];
      for (const { index, item } of candidate) {
        const ci = typeof item.clientItemId === 'string' ? item.clientItemId : null;
        try {
          const copy = rebuildOneForDeletionChild(
            item, cls, endpoint, plan.removedSourceIds,
            ci !== null ? plan.liveParentIds.get(ci) : undefined,
            ids.newRequestId, ids.newBatchId, originAt, parentBody,
          );
          const check = validateRebuiltDeletionItem(copy, cls, endpoint, parsedActor, requestThreadId, nowMs);
          if (!check.ok) {
            audit.push({ index, clientItemId: ci, reason: `post_rebuild_${check.reason}`.slice(0, 120) });
            continue;
          }
          nextCandidate.push({ index, item });
          roundItems.push(copy);
        } catch (rebuildErr) {
          const code = rebuildErr && typeof rebuildErr === 'object' && 'code' in rebuildErr
            ? String((rebuildErr as { code?: unknown }).code ?? 'rebuild_error') : 'rebuild_error';
          audit.push({ index, clientItemId: ci, reason: `post_rebuild_rebuild_failed_${code}`.slice(0, 120) });
        }
      }
      if (nextCandidate.length === candidate.length) {
        convergedItems = roundItems;
        break;
      }
      candidate = nextCandidate;
      ids = computeRebatchIds(parent, cls, candidate.map((e) => e.item));
      if (round > entries.length + 2) {
        throw new LocalLayerError('invalid_outbox_item', 'deletion rebatch 收敛超限');
      }
    }
    if (candidate.length === 0 || convergedItems.length === 0) continue;

    const { newRequestId, newBatchId, childOutboxId } = ids;
    for (const c of candidate) finalKeptIndices.push(c.index);

    const mergedAudit = [...plan.audit, ...audit];
    let body: Record<string, unknown>;
    if (cls === 'b1' && endpoint === 'write') {
      body = buildWriteAttestationBody({
        requestId: newRequestId, actor: childActor, items: convergedItems, batchId: newBatchId,
      });
      body.originCreatedAt = originAt;
      if (requestThreadId !== null) body.threadId = requestThreadId;
    } else if (cls === 'b1' && endpoint === 'detail') {
      body = buildDetailAttestationBody({ requestId: newRequestId, actor: childActor, items: convergedItems });
      body.batchId = newBatchId;
      body.originCreatedAt = originAt;
      if (requestThreadId !== null) body.threadId = requestThreadId;
    } else {
      body = {
        ...(endpoint === 'detail' ? { op: 'write' } : {}),
        requestId: newRequestId,
        actor: childActor,
        items: convergedItems,
        batchId: newBatchId,
        ...(requestThreadId !== null ? { threadId: requestThreadId } : {}),
        ...(originAt !== undefined ? { originCreatedAt: originAt } : {}),
      };
    }

    const nextMeta: Record<string, unknown> = cloneReplayJson(parentMeta);
    delete nextMeta.clientItemId;
    delete nextMeta.ledgerBatchId;
    delete nextMeta.ledgerRequestId;
    delete nextMeta.extractionBatchId;
    delete nextMeta.capabilityScope;
    for (const legacyLineageKey of [
      'replacementOf', 'replacedBy', 'replacedReason',
      'supersedesLineageRootId', 'reintentOf', 'reintentKey', 'lineageNormalizationError',
    ]) {
      delete nextMeta[legacyLineageKey];
    }
    nextMeta.requestId = newRequestId;
    nextMeta.batchId = newBatchId;
    nextMeta.rebatch = true;
    nextMeta.rebatchClass = cls;
    if (originAt !== undefined) nextMeta.originCreatedAt = originAt;
    nextMeta.originExplicit = cls === 'b1' ? false : parentMeta.originExplicit === true;
    if (mergedAudit.length > 0) nextMeta.deletionRebatchAudit = mergedAudit;
    else delete nextMeta.deletionRebatchAudit;
    const keptCis = convergedItems
      .map((it) => it.clientItemId)
      .filter((value): value is string => typeof value === 'string');
    nextMeta.clientItemIds = keptCis;
    // 合同 §3.4(8)：b1Extraction.batchId 同步保留；legacy 传输由 isAttestedOutboxItem 对 rebatchClass==='legacy' 显式判非 attested。
    if (isReplayObject(nextMeta.b1Extraction)) {
      (nextMeta.b1Extraction as Record<string, unknown>).batchId = newBatchId;
    }
    const survivingStaging = new Set<string>();
    for (const ci of keptCis) {
      const entry = isReplayObject(evidenceMeta[ci]) ? evidenceMeta[ci] as Record<string, unknown> : null;
      if (entry && Array.isArray(entry.stagingChunkIds)) {
        for (const id of entry.stagingChunkIds) if (typeof id === 'string') survivingStaging.add(id);
      }
    }
    if (Array.isArray(parentMeta.stagingChunkIds)) {
      for (const id of parentMeta.stagingChunkIds) {
        if (typeof id === 'string' && !removedStaging.has(id)) survivingStaging.add(id);
      }
    }
    nextMeta.stagingChunkIds = [...survivingStaging];
    if (Object.keys(evidenceMeta).length > 0) {
      const filteredEvidence: Record<string, unknown> = {};
      for (const ci of keptCis) {
        if (isReplayObject(evidenceMeta[ci])) filteredEvidence[ci] = cloneReplayJson(evidenceMeta[ci]);
      }
      if (Object.keys(filteredEvidence).length > 0) nextMeta.evidence = filteredEvidence;
      else delete nextMeta.evidence;
    }
    const tokenId = typeof client?.tokenId === 'function' ? client.tokenId() : null;
    if (tokenId) {
      const route = endpoint === 'detail' ? 'detail:write' : 'write';
      const scopeHash = deletionCore.sha256Hex(deletionCore.canonicalJsonStrict({
        v: 1, scope: 'capability-idempotency', tokenId, route, key: newRequestId,
      }));
      nextMeta.capabilityScope = {
        v: 1, scopeHash, route, requestId: newRequestId,
        bodyHash: deletionCore.sha256Hex(deletionCore.canonicalJsonStrict(body)), tokenId,
      };
    } else {
      delete nextMeta.capabilityScope;
    }
    const oldBatchId = typeof parentBody.batchId === 'string'
      ? parentBody.batchId
      : isReplayObject(parentMeta.b1Extraction) && typeof parentMeta.b1Extraction.batchId === 'string'
        ? parentMeta.b1Extraction.batchId
        : typeof parentMeta.batchId === 'string' ? parentMeta.batchId : null;
    const serialized = JSON.stringify({ body, meta: nextMeta });
    if (serialized.includes(parent.requestId)
      || (oldBatchId !== null && oldBatchId.length > 0 && serialized.includes(oldBatchId))) {
      throw new LocalLayerError('invalid_outbox_item', 'deletion rebatch 自检发现旧 requestId/batchId 残留');
    }
    children.push({
      id: childOutboxId,
      requestId: newRequestId,
      endpoint: parent.endpoint,
      method: parent.method,
      body,
      createdAt: parent.createdAt,
      ...(parent.expiresAt !== undefined ? { expiresAt: parent.expiresAt } : {}),
      meta: nextMeta as OutboxItem['meta'],
    });
  }

  finalKeptIndices.sort((a, b) => a - b);
  return { children, audit, keptIndices: finalKeptIndices };
}
