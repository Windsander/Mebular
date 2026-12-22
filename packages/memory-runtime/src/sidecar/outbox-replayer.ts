// Outbox 重放：capability 暂不可用时的有界重试。
//
// 规则（contract v2 §5.2、sidecar §6.5）：
// - 一项 = 一个 capability 写请求 + 幂等键；成功立即删除；
// - 启动时 + 定时重放；指数退避到上限，尊重永久失败（移动到 dead/）；
// - outbox 不是第二权威，不保存无限历史。
//
// 本模块不 import @mebular/core，不打开图/事件日志。

import { randomUUID } from 'node:crypto';
import { CapabilityClient, CapabilityClientError } from './capability-client.js';
import { SidecarSettlementError } from './errors.js';
import type { IngestErrorView, OutboxReplaySummary } from './ingest.js';
import type { LifecycleGate } from './lifecycle-gate.js';
import { OUTBOX_READER_HEARTBEAT_MS } from './outbox-rotation.js';
import { redactText } from './text.js';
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
  /** Pre-flight deletion filter ran after lease acquisition and before any capability POST. */
  onBeforeReplay?: (item: OutboxItem) => Promise<{ action: 'allow' | 'settled' | 'dead'; reason?: string }> | { action: 'allow' | 'settled' | 'dead'; reason?: string };
  /** Capability 409 deleted_tombstone_prevents_resurrection after preflight race. */
  onDeletionRace?: (item: OutboxItem) => Promise<void> | void;
  /** 跨 WP 门闩：drain 后晚到的响应只能 skipped，不得写 outbox/staging/cache。 */
  lifecycle?: LifecycleGate | null;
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
  private readonly onBeforeReplay?: (
    item: OutboxItem,
  ) => Promise<{ action: 'allow' | 'settled' | 'dead'; reason?: string }> | { action: 'allow' | 'settled' | 'dead'; reason?: string };
  private readonly onDeletionRace?: (item: OutboxItem) => Promise<void> | void;
  private readonly lifecycle: LifecycleGate | null;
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
    this.onBeforeReplay = options.onBeforeReplay;
    this.onDeletionRace = options.onDeletionRace;
    this.lifecycle = options.lifecycle ?? null;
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

  private async notifyComplete(
    id: string,
    outcome: OutboxReplayCompletion,
    options: { includeSettled?: boolean; item?: OutboxItem } = {},
  ): Promise<void> {
    if (!this.onComplete || outcome === 'skipped') return;
    if (outcome === 'settled' && !options.includeSettled) return;
    const item = options.item ?? await this.outbox.get(id) ?? await this.outbox.getDead(id);
    if (!item) return;
    await this.onComplete(item, outcome);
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
      if (this.onBeforeReplay) {
        if (this.lifecycle && !this.lifecycle.acceptsWork()) return { outcome: 'skipped' };
        const decision = await this.onBeforeReplay(leased);
        if (decision?.action === 'settled') {
          const completion = await this.outbox.completeReplay(leased.id, {
            outcome: 'settled',
            owner,
            now: this.now(),
          });
          // P1-B: deletion-filtered settled path must still run onComplete
          // (finalizeReplayedOutbox/pending-extraction cleanup), not skip cleanup.
          await this.notifyComplete(leased.id, completion, {
            includeSettled: true,
            item: leased,
          });
          return { outcome: completion === 'skipped' ? 'skipped' : 'settled', count: 0 };
        }
        if (decision?.action === 'dead') {
          const code = typeof decision.reason === 'string' && decision.reason.length > 0
            ? decision.reason : 'partial_rebatch_provenance_invalid';
          const failure = {
            code,
            message: '删除重排后的 provenance 无效，原项终态 dead',
            at: this.now(),
            retryable: false,
            disposition: 'permanent' as const,
            stage: 'replay' as const,
          };
          const completion = await this.outbox.completeReplay(leased.id, {
            outcome: 'dead',
            owner,
            now: this.now(),
            error: code,
            failure,
          });
          await this.notifyComplete(leased.id, completion, { item: leased });
          const error: ReplayErrorView = {
            ...failure,
            message: failure.message,
            at: failure.at,
          };
          return {
            outcome: completion === 'skipped' ? 'skipped' : 'dead',
            error,
          };
        }
      }
      const envelope = await this.client!.post(leased.endpoint, leased.body, {
        idempotencyKey: leased.requestId,
        retries: 0,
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
      let effectiveError: unknown = error;
      if (error instanceof CapabilityClientError
        && error.code === 'deleted_tombstone_prevents_resurrection'
        && (!this.lifecycle || this.lifecycle.acceptsWork())) {
        let raceCleanupFailure: unknown = null;
        if (!this.onDeletionRace) {
          raceCleanupFailure = new SidecarSettlementError(
            'staging_cleanup_failed',
            '删除竞态缺少本地清理回调，保留 outbox 重试',
            { status: 503, retryable: true },
          );
        } else {
          try {
            await this.onDeletionRace(leased);
          } catch (cleanupError) {
            raceCleanupFailure = cleanupError;
          }
        }
        if (raceCleanupFailure === null) {
          const done = await this.outbox.completeReplay(leased.id, {
            outcome: 'settled',
            owner,
            now: this.now(),
          });
          await this.notifyComplete(leased.id, done, { includeSettled: true, item: leased });
          return { outcome: done === 'skipped' ? 'skipped' : 'settled', count: 0 };
        }
        effectiveError = raceCleanupFailure instanceof SidecarSettlementError
          && raceCleanupFailure.code === 'staging_cleanup_failed'
          ? raceCleanupFailure
          : new SidecarSettlementError(
            'staging_cleanup_failed',
            '删除竞态清理失败，保留原 outbox 重试',
            { status: 503, retryable: true },
          );
      }
      if (revoked(effectiveError)) {
        // 撤销后晚到的失败/晚到的成功都不得改写 pending：不重试、不死信、不删除。
        // 旧 lease generation 的晚到结果（含 CapabilityClient 抛出的 mode_mismatch 晚到成功）
        // 必须持久记 late ambiguity；纯 capability_disabled 撤销响应保持既有 clean 语义。
        const code = effectiveError instanceof CapabilityClientError ? effectiveError.code : null;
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
      const view = errorView(effectiveError, this.now(), phase, { afterResponse: phase === 'settle' });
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
