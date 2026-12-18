// Unified per-session internal generation coordinator.
//
// - hostPlan + hostExtract (and any future internal kind) share one session
//   serial lane; at most one underlying `session.generate` call is in flight
//   globally via AsyncSemaphore(1).
// - Global bounded queue (default 8).
// - Honest timeout/cancel: when host cannot confirm AbortSignal support the
//   underlying promise is only logically cancelled and keeps holding the
//   global semaphore slot until settle; late output is suppressed for TTL10min.
// - Orphan descriptors are bounded to 64 globally and never LRU-evicted while
//   unsettled. At 64 descriptors new host generate is globally rejected
//   (`orphanSlotsFull`); heuristic remains allowed by callers.
// - Pending Quarantine (capture snapshots + events) drains only after all
//   active/late-guard/orphan records for the session settle.

import { randomUUID } from 'node:crypto';
import {
  GENERATION_TTL_MS,
  PendingQuarantine,
  attachGenerationOutput,
  createGenerationRecord,
  eventMessageId,
  eventTextOf,
  isExplicitInternalEvent,
  isExplicitInternalMessage,
  isObject,
  messageIdOf,
  messageRoleOf,
  messageTextOf,
  recordContainsInternalText,
} from './generation-isolation.js';

export const INTERNAL_GENERATION_TIMEOUT_MS = 15_000;
export const INTERNAL_GENERATION_QUEUE_MAX = 8;
export const INTERNAL_GENERATION_ORPHAN_MAX = 64;
export const INTERNAL_GENERATION_PER_SESSION_MAX = 3;
export const INTERNAL_GENERATION_SESSION_WINDOW_MS = 10 * 60_000;
export const INTERNAL_GENERATION_CIRCUIT_THRESHOLD = 2;
export const INTERNAL_GENERATION_CIRCUIT_COOLDOWN_MS = 60_000;

function codedError(code, message) {
  const error = new Error(message ?? code);
  error.code = code;
  return error;
}

/** Bounded FIFO async semaphore (default global concurrency 1). */
export class AsyncSemaphore {
  constructor(limit = 1) {
    this.limit = Math.max(1, Math.trunc(limit));
    this.active = 0;
    this.waiters = [];
    this.disposed = false;
  }

  get pending() {
    return this.waiters.length;
  }

  tryAcquire() {
    if (this.disposed) return null;
    if (this.active >= this.limit) return null;
    if (this.waiters.length > 0) return null;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.pump();
    };
  }

  acquire(signal) {
    if (this.disposed) return Promise.reject(codedError('semaphore_disposed'));
    if (signal?.aborted) return Promise.reject(codedError('aborted'));
    const immediate = this.tryAcquire();
    if (immediate) return Promise.resolve(immediate);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal && typeof signal.addEventListener === 'function') {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(codedError('aborted'));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  pump() {
    while (!this.disposed && this.active < this.limit && this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (!waiter) break;
      if (waiter.onAbort && waiter.signal) {
        waiter.signal.removeEventListener?.('abort', waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(codedError('aborted'));
        continue;
      }
      this.active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);
        this.pump();
      };
      waiter.resolve(release);
    }
  }

  dispose() {
    this.disposed = true;
    for (const waiter of this.waiters.splice(0)) {
      if (waiter.onAbort && waiter.signal) {
        waiter.signal.removeEventListener?.('abort', waiter.onAbort);
      }
      waiter.reject(codedError('semaphore_disposed'));
    }
  }
}

export class InternalGenerationCoordinator {
  constructor(options = {}) {
    this.generate = typeof options.generate === 'function' ? options.generate : null;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : setTimeout;
    this.clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : clearTimeout;
    this.generateTimeoutMs = Number.isFinite(options.generateTimeoutMs)
      ? options.generateTimeoutMs
      : INTERNAL_GENERATION_TIMEOUT_MS;
    this.generationTtlMs = Number.isFinite(options.generationTtlMs)
      ? options.generationTtlMs
      : GENERATION_TTL_MS;
    this.maxQueue = Number.isFinite(options.maxQueue) ? options.maxQueue : INTERNAL_GENERATION_QUEUE_MAX;
    this.maxOrphans = Number.isFinite(options.maxOrphans) ? options.maxOrphans : INTERNAL_GENERATION_ORPHAN_MAX;
    this.perSessionMax = Number.isFinite(options.perSessionMax)
      ? options.perSessionMax
      : INTERNAL_GENERATION_PER_SESSION_MAX;
    this.sessionWindowMs = Number.isFinite(options.sessionWindowMs)
      ? options.sessionWindowMs
      : INTERNAL_GENERATION_SESSION_WINDOW_MS;
    this.circuitThreshold = Number.isFinite(options.circuitThreshold)
      ? options.circuitThreshold
      : INTERNAL_GENERATION_CIRCUIT_THRESHOLD;
    this.circuitCooldownMs = Number.isFinite(options.circuitCooldownMs)
      ? options.circuitCooldownMs
      : INTERNAL_GENERATION_CIRCUIT_COOLDOWN_MS;
    this.abortSupportedOption = typeof options.abortSupported === 'function'
      ? options.abortSupported
      : typeof options.abortSupported === 'boolean'
        ? () => options.abortSupported === true
        : () => false;
    this.semaphore = options.semaphore ?? new AsyncSemaphore(1);
    this.quarantine = options.quarantine ?? new PendingQuarantine({
      now: this.now,
      onDeadLetter: options.onQuarantineDeadLetter,
    });
    this.jobs = [];
    this.activeJob = null;
    this.records = [];
    this.orphans = [];
    this.sessionAttempts = new Map();
    this.consecutiveFailures = 0;
    this.circuitUntil = 0;
    this.disposed = false;
    this.pumping = false;
    this.stats = {
      started: 0,
      succeeded: 0,
      failed: 0,
      timeouts: 0,
      queueTimeouts: 0,
      cancelled: 0,
      lateSuppressed: 0,
      queueOverflow: 0,
      budgetRejected: 0,
      circuitRejected: 0,
      circuitOpened: 0,
      orphanSlotsFull: 0,
      sessionOrphanBlocked: 0,
      disposed: 0,
      byKind: { host_plan: 0, host_extract: 0 },
      suppressedCapture: 0,
      suppressedEvents: 0,
      quarantined: 0,
      replayed: 0,
      deadLetteredEvents: 0,
    };
  }

  abortSupported() {
    try {
      return this.abortSupportedOption() === true;
    } catch {
      return false;
    }
  }

  prune(now = this.now()) {
    const stillOrphan = [];
    for (const descriptor of this.orphans) {
      if (descriptor.settled
        && descriptor.isolationExpiresAt !== null
        && now >= descriptor.isolationExpiresAt) {
        continue;
      }
      stillOrphan.push(descriptor);
    }
    this.orphans = stillOrphan;
    this.records = this.records.filter((record) => !(
      record.settled
      && record.isolationExpiresAt !== null
      && now >= record.isolationExpiresAt
    ));
  }

  recordsForSession(sessionKey, now = this.now()) {
    this.prune(now);
    return this.records.filter((record) => record.sessionKey === sessionKey);
  }

  sessionHasUnsettledRecord(sessionKey, now = this.now()) {
    return this.recordsForSession(sessionKey, now).some((record) => !record.settled && record.orphan === true);
  }

  sessionIsBusy(sessionKey, now = this.now()) {
    return this.recordsForSession(sessionKey, now).some((record) => !record.settled);
  }

  checkSessionBudget(sessionKey, now) {
    const list = this.sessionAttempts.get(sessionKey) ?? [];
    const fresh = list.filter((timestamp) => now - timestamp < this.sessionWindowMs);
    if (fresh.length === 0) this.sessionAttempts.delete(sessionKey);
    else this.sessionAttempts.set(sessionKey, fresh);
    return fresh.length < this.perSessionMax;
  }

  recordSessionAttempt(sessionKey, now) {
    const list = this.sessionAttempts.get(sessionKey) ?? [];
    list.push(now);
    this.sessionAttempts.set(sessionKey, list);
  }

  run(input = {}) {
    if (this.disposed) return Promise.resolve({ ok: false, code: 'disposed', fallback: true });
    const now = this.now();
    this.prune(now);
    const sessionKey = String(input.sessionKey ?? 'default');
    if (!this.generate) return Promise.resolve({ ok: false, code: 'generate_unavailable', fallback: true });
    if (now < this.circuitUntil) {
      this.stats.circuitRejected += 1;
      return Promise.resolve({
        ok: false,
        code: 'circuit_open',
        reason: 'circuit_cooldown',
        fallback: true,
        preSend: true,
      });
    }
    if (this.orphans.length >= this.maxOrphans) {
      this.stats.orphanSlotsFull += 1;
      return Promise.resolve({
        ok: false,
        code: 'orphan_slots_full',
        orphanSlotsFull: true,
        fallback: true,
        preSend: true,
      });
    }
    if (this.sessionHasUnsettledRecord(sessionKey, now)) {
      this.stats.sessionOrphanBlocked += 1;
      return Promise.resolve({
        ok: false,
        code: 'session_orphan_pending',
        fallback: true,
        preSend: true,
      });
    }
    if (!this.checkSessionBudget(sessionKey, now)) {
      this.stats.budgetRejected += 1;
      return Promise.resolve({
        ok: false,
        code: 'session_budget_exhausted',
        fallback: true,
        preSend: true,
      });
    }
    if (this.jobs.length >= this.maxQueue) {
      this.stats.queueOverflow += 1;
      return Promise.resolve({
        ok: false,
        code: 'queue_overflow',
        fallback: true,
        preSend: true,
      });
    }
    if (input.signal?.aborted) {
      return Promise.resolve({ ok: false, code: 'cancelled', fallback: true, preSend: true });
    }
    return new Promise((resolve) => {
      const job = {
        sessionKey,
        kind: input.kind === 'host_plan' ? 'host_plan' : 'host_extract',
        ownerKind: input.ownerKind ?? 'plugin',
        prompt: String(input.prompt ?? ''),
        promptMessageIds: Array.isArray(input.promptMessageIds) ? input.promptMessageIds : [],
        messageIds: Array.isArray(input.messageIds) ? input.messageIds : [],
        transcriptHashes: Array.isArray(input.transcriptHashes) ? input.transcriptHashes : [],
        timeoutMs: Number.isFinite(input.timeoutMs) ? input.timeoutMs : this.generateTimeoutMs,
        externalSignal: input.signal ?? null,
        onLateSettle: typeof input.onLateSettle === 'function' ? input.onLateSettle : null,
        resolve,
        callerSettled: false,
        underlyingSettled: false,
        record: null,
        timer: null,
        abortController: null,
        releaseSemaphore: null,
        externalAbortListener: null,
        startedAt: null,
      };
      job.timer = this.setTimeoutFn(() => this.handleTimeout(job), Math.max(1, job.timeoutMs));
      job.timer?.unref?.();
      this.jobs.push(job);
      this.pump();
    });
  }

  pump() {
    if (this.pumping || this.disposed) return;
    if (this.activeJob !== null) return;
    if (this.semaphore.active > 0) return;
    this.pumping = true;
    try {
      const now = this.now();
      this.prune(now);
      if (now < this.circuitUntil) return;
      for (let index = 0; index < this.jobs.length; index += 1) {
        const job = this.jobs[index];
        if (!job) continue;
        if (this.sessionIsBusy(job.sessionKey, now)) continue;
        if (this.sessionHasUnsettledRecord(job.sessionKey, now)) {
          this.jobs.splice(index, 1);
          index -= 1;
          this.stats.sessionOrphanBlocked += 1;
          this.settleCaller(job, { ok: false, code: 'session_orphan_pending', fallback: true, preSend: true });
          continue;
        }
        if (!this.checkSessionBudget(job.sessionKey, now)) {
          this.jobs.splice(index, 1);
          index -= 1;
          this.stats.budgetRejected += 1;
          this.settleCaller(job, { ok: false, code: 'session_budget_exhausted', fallback: true, preSend: true });
          continue;
        }
        if (job.externalSignal?.aborted) {
          this.jobs.splice(index, 1);
          index -= 1;
          this.stats.cancelled += 1;
          this.settleCaller(job, { ok: false, code: 'cancelled', fallback: true, preSend: true });
          continue;
        }
        const release = this.semaphore.tryAcquire();
        if (!release) break;
        this.jobs.splice(index, 1);
        this.startJob(job, release, now);
        break;
      }
    } finally {
      this.pumping = false;
    }
  }

  startJob(job, releaseSemaphore, now) {
    const record = createGenerationRecord({
      generationId: `gen_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      kind: job.kind,
      ownerKind: job.ownerKind,
      sessionKey: job.sessionKey,
      prompt: job.prompt,
      promptMessageIds: job.promptMessageIds,
      messageIds: job.messageIds,
      transcriptHashes: job.transcriptHashes,
      now,
      ttlMs: this.generationTtlMs,
      abortable: this.abortSupported(),
    });
    job.record = record;
    job.releaseSemaphore = releaseSemaphore;
    job.startedAt = now;
    this.activeJob = job;
    this.records.push(record);
    this.recordSessionAttempt(job.sessionKey, now);
    this.stats.started += 1;
    this.stats.byKind[job.kind] = (this.stats.byKind[job.kind] ?? 0) + 1;

    const abortSupported = record.abortable;
    if (abortSupported && typeof AbortController === 'function') {
      job.abortController = new AbortController();
    }
    if (job.externalSignal && typeof job.externalSignal.addEventListener === 'function') {
      job.externalAbortListener = () => this.cancelJob(job, 'cancelled');
      job.externalSignal.addEventListener('abort', job.externalAbortListener, { once: true });
    }

    const request = {
      sessionID: job.sessionKey,
      sessionKey: job.sessionKey,
      kind: job.kind,
      prompt: job.prompt,
      record,
      ...(abortSupported && job.abortController ? { signal: job.abortController.signal } : {}),
    };
    let promise;
    try {
      promise = Promise.resolve(this.generate(request));
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.then(
      (value) => this.handleUnderlyingResolve(job, value),
      (error) => this.handleUnderlyingReject(job, error),
    );
  }

  settleCaller(job, result) {
    if (job.callerSettled) return;
    job.callerSettled = true;
    if (job.timer !== null) {
      this.clearTimeoutFn(job.timer);
      job.timer = null;
    }
    if (job.externalAbortListener && job.externalSignal) {
      job.externalSignal.removeEventListener?.('abort', job.externalAbortListener);
      job.externalAbortListener = null;
    }
    job.resolve(result);
  }

  releaseUnderlying(job) {
    if (job.releaseSemaphore) {
      const release = job.releaseSemaphore;
      job.releaseSemaphore = null;
      release();
    }
    if (this.activeJob === job) this.activeJob = null;
  }

  handleTimeout(job) {
    if (job.underlyingSettled || job.callerSettled) return;
    job.timer = null;
    const now = this.now();
    const record = job.record;
    if (!record) {
      // Bounded queue wait: a queued job must not wait forever behind a
      // non-abortable active call that never settles.
      const index = this.jobs.indexOf(job);
      if (index >= 0) this.jobs.splice(index, 1);
      this.stats.timeouts += 1;
      this.stats.queueTimeouts += 1;
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.circuitThreshold) {
        this.circuitUntil = now + this.circuitCooldownMs;
        this.consecutiveFailures = 0;
        this.stats.circuitOpened += 1;
      }
      this.settleCaller(job, {
        ok: false,
        code: 'timeout',
        timeout: true,
        queued: true,
        fallback: true,
        preSend: true,
        fallbackReason: 'queue_wait_timeout',
      });
      return;
    }
    record.state = 'timed_out';
    record.timedOutAt = now;
    record.orphan = true;
    record.expiresAt = now + this.generationTtlMs;
    record.lastErrorCode = 'timeout';
    if (!this.orphans.includes(record)) this.orphans.push(record);
    if (job.abortController && !job.abortController.signal.aborted) {
      try {
        job.abortController.abort();
      } catch {
        // Best effort abort.
      }
    }
    this.stats.timeouts += 1;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.circuitThreshold) {
      this.circuitUntil = now + this.circuitCooldownMs;
      this.consecutiveFailures = 0;
      this.stats.circuitOpened += 1;
    }
    this.settleCaller(job, {
      ok: false,
      code: 'timeout',
      timeout: true,
      fallback: true,
      preSend: true,
      fallbackReason: 'host_generate_timeout',
      record,
    });
  }

  cancelJob(job, code = 'cancelled') {
    if (!job || job.underlyingSettled) return false;
    if (!job.record) {
      const index = this.jobs.indexOf(job);
      if (index >= 0) this.jobs.splice(index, 1);
      this.stats.cancelled += 1;
      this.settleCaller(job, { ok: false, code, fallback: true, preSend: true });
      return true;
    }
    if (job.callerSettled) return false;
    const now = this.now();
    const record = job.record;
    record.state = 'cancelled_late_guard';
    record.cancelledAt = now;
    record.orphan = true;
    record.expiresAt = now + this.generationTtlMs;
    record.lastErrorCode = code;
    if (!this.orphans.includes(record)) this.orphans.push(record);
    if (job.abortController && !job.abortController.signal.aborted) {
      try {
        job.abortController.abort();
      } catch {
        // Best effort abort.
      }
    }
    this.stats.cancelled += 1;
    if (code !== 'disposed') {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.circuitThreshold) {
        this.circuitUntil = now + this.circuitCooldownMs;
        this.consecutiveFailures = 0;
        this.stats.circuitOpened += 1;
      }
    }
    this.settleCaller(job, {
      ok: false,
      code,
      fallback: true,
      preSend: true,
      fallbackReason: `host_generate_${code}`,
      record,
    });
    return true;
  }

  handleUnderlyingResolve(job, value) {
    if (job.underlyingSettled) return;
    job.underlyingSettled = true;
    if (job.timer !== null) {
      this.clearTimeoutFn(job.timer);
      job.timer = null;
    }
    if (job.externalAbortListener && job.externalSignal) {
      job.externalSignal.removeEventListener?.('abort', job.externalAbortListener);
      job.externalAbortListener = null;
    }
    const now = this.now();
    const record = job.record;
    if (record) {
      attachGenerationOutput(record, value);
      record.settled = true;
      record.settledAt = now;
      record.isolationExpiresAt = now + this.generationTtlMs;
      if (job.callerSettled) {
        // Late resolve after timeout/cancel: suppress output, never success.
        this.stats.lateSuppressed += 1;
        try {
          job.onLateSettle?.({ record, value, suppressed: true });
        } catch {
          // Late hook failures are isolated.
        }
      } else {
        record.state = 'settled';
        this.consecutiveFailures = 0;
        this.stats.succeeded += 1;
        this.settleCaller(job, { ok: true, value, record });
      }
    } else if (!job.callerSettled) {
      this.settleCaller(job, { ok: true, value });
    }
    this.releaseUnderlying(job);
    this.pump();
  }

  handleUnderlyingReject(job, error) {
    if (job.underlyingSettled) return;
    job.underlyingSettled = true;
    if (job.timer !== null) {
      this.clearTimeoutFn(job.timer);
      job.timer = null;
    }
    if (job.externalAbortListener && job.externalSignal) {
      job.externalSignal.removeEventListener?.('abort', job.externalAbortListener);
      job.externalAbortListener = null;
    }
    const now = this.now();
    const record = job.record;
    const errorCode = typeof error?.code === 'string' ? error.code : 'generate_error';
    if (record) {
      record.settled = true;
      record.settledAt = now;
      record.isolationExpiresAt = now + this.generationTtlMs;
      record.lastErrorCode = errorCode;
      if (job.callerSettled) {
        this.stats.lateSuppressed += 1;
        try {
          job.onLateSettle?.({ record, error, suppressed: true });
        } catch {
          // Isolated.
        }
      } else {
        record.state = 'settled';
        this.stats.failed += 1;
        this.settleCaller(job, {
          ok: false,
          code: 'generate_error',
          errorCode,
          fallback: true,
          preSend: true,
          fallbackReason: 'host_generate_failed',
          record,
        });
      }
    } else if (!job.callerSettled) {
      this.settleCaller(job, { ok: false, code: 'generate_error', errorCode, fallback: true, preSend: true });
    }
    this.releaseUnderlying(job);
    this.pump();
  }

  cancelSession(sessionKey) {
    let cancelled = 0;
    for (const job of this.jobs.slice()) {
      if (job.sessionKey !== sessionKey) continue;
      this.jobs.splice(this.jobs.indexOf(job), 1);
      this.stats.cancelled += 1;
      cancelled += 1;
      this.settleCaller(job, { ok: false, code: 'cancelled', fallback: true, preSend: true });
    }
    if (this.activeJob && this.activeJob.sessionKey === sessionKey) {
      if (this.cancelJob(this.activeJob, 'cancelled')) cancelled += 1;
    }
    return cancelled;
  }

  cancelAll() {
    for (const job of this.jobs.splice(0)) {
      this.stats.cancelled += 1;
      this.settleCaller(job, { ok: false, code: 'cancelled', fallback: true, preSend: true });
    }
    if (this.activeJob) this.cancelJob(this.activeJob, 'cancelled');
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stats.disposed += 1;
    for (const job of this.jobs.splice(0)) {
      this.stats.cancelled += 1;
      this.settleCaller(job, { ok: false, code: 'disposed', fallback: true, preSend: true });
    }
    if (this.activeJob) {
      const job = this.activeJob;
      if (job.abortController && !job.abortController.signal.aborted) {
        try {
          job.abortController.abort();
        } catch {
          // Best effort.
        }
      }
      if (!job.callerSettled) {
        const record = job.record;
        if (record) {
          record.state = 'cancelled_late_guard';
          record.cancelledAt = this.now();
          record.orphan = true;
          record.lastErrorCode = 'disposed';
          if (!this.orphans.includes(record) && !record.settled) this.orphans.push(record);
        }
        this.stats.cancelled += 1;
        this.settleCaller(job, { ok: false, code: 'disposed', fallback: true, preSend: true });
      }
    }
    // Keep semaphore held for a non-abortable underlying call until it settles.
    // Pending promises are already catch-attached; no unhandled rejection.
  }

  isLateOutputSuppressed(sessionKey, input = {}, now = this.now()) {
    const records = this.recordsForSession(sessionKey, now);
    const text = isObject(input) ? String(input.text ?? '') : String(input ?? '');
    const messageId = isObject(input) ? String(input.messageId ?? '') : '';
    for (const record of records) {
      if (messageId && (record.messageIds.has(messageId) || record.promptMessageIds.has(messageId))) {
        return true;
      }
      if (recordContainsInternalText(record, text)) return true;
    }
    return false;
  }

  classifyCaptureMessage(sessionKey, message, now = this.now()) {
    if (isExplicitInternalMessage(message)) {
      return { action: 'suppress', reason: 'explicit_internal_provenance' };
    }
    const role = messageRoleOf(message);
    const messageId = messageIdOf(message);
    const records = this.recordsForSession(sessionKey, now);
    if (role === 'user' || role === 'synthetic') {
      // Positive internal provenance only: host-bound internal messageId.
      if (messageId && records.some((record) => (
        record.promptMessageIds.has(messageId) || record.messageIds.has(messageId)
      ))) {
        return { action: 'suppress', reason: 'host_bound_internal_message_id' };
      }
      return { action: 'normal', reason: 'real_user' };
    }
    if (records.length === 0) return { action: 'normal', reason: 'no_generation_window' };
    const unsettled = records.some((record) => !record.settled);
    if (unsettled) return { action: 'quarantine', reason: 'pending_generation_settle' };
    const text = messageTextOf(message);
    const matched = records.some((record) => (
      (messageId && (record.messageIds.has(messageId) || record.promptMessageIds.has(messageId)))
      || recordContainsInternalText(record, text)
    ));
    if (matched) return { action: 'suppress', reason: 'internal_fingerprint' };
    return { action: 'normal', reason: 'unrelated_real_event' };
  }

  classifyEvent(sessionKey, event, now = this.now()) {
    if (isExplicitInternalEvent(event)) {
      return { action: 'suppress', reason: 'explicit_internal_provenance' };
    }
    const records = this.recordsForSession(sessionKey, now);
    const messageId = eventMessageId(event);
    if (messageId && records.some((record) => (
      record.messageIds.has(messageId) || record.promptMessageIds.has(messageId)
    ))) {
      return { action: 'suppress', reason: 'host_bound_internal_message_id' };
    }
    const data = isObject(event?.data) ? event.data : {};
    const role = String(data.role ?? data.message?.role ?? '').toLowerCase();
    if (role === 'user') return { action: 'normal', reason: 'real_user' };
    if (records.length === 0) return { action: 'normal', reason: 'no_generation_window' };
    const unsettled = records.some((record) => !record.settled);
    if (unsettled) return { action: 'quarantine', reason: 'pending_generation_settle' };
    const text = eventTextOf(event);
    const matched = records.some((record) => recordContainsInternalText(record, text));
    if (matched) return { action: 'suppress', reason: 'internal_fingerprint' };
    return { action: 'normal', reason: 'unrelated_real_event' };
  }

  /** Queue a non-user capture snapshot/event in the unified quarantine. */
  quarantineCapture(sessionKey, message, now = this.now()) {
    const result = this.classifyCaptureMessage(sessionKey, message, now);
    if (result.action !== 'quarantine') return result;
    const messageId = messageIdOf(message);
    const text = messageTextOf(message);
    const added = this.quarantine.add({
      kind: 'capture',
      ownerKey: `session:${sessionKey}`,
      sessionKey,
      role: messageRoleOf(message),
      messageId,
      text,
      payload: { kind: 'capture', message },
    });
    if (!added.ok) {
      this.stats.deadLetteredEvents += 1;
      return { action: 'drop_overflow', reason: added.reason, deadLetter: added.deadLetter };
    }
    this.stats.quarantined += 1;
    return { action: 'quarantine', reason: result.reason };
  }

  quarantineEvent(sessionKey, event, now = this.now()) {
    const result = this.classifyEvent(sessionKey, event, now);
    if (result.action !== 'quarantine') return result;
    const added = this.quarantine.add({
      kind: 'event',
      ownerKey: `session:${sessionKey}`,
      sessionKey,
      role: String(event?.data?.role ?? 'event'),
      messageId: eventMessageId(event),
      text: eventTextOf(event),
      payload: { kind: 'event', event },
    });
    if (!added.ok) {
      this.stats.deadLetteredEvents += 1;
      return { action: 'drop_overflow', reason: added.reason, deadLetter: added.deadLetter };
    }
    this.stats.quarantined += 1;
    return { action: 'quarantine', reason: result.reason };
  }

  /**
   * Resolve quarantined items once every active/late-guard/orphan record for
   * the session has settled. Matching items are suppressed; confirmed
   * unrelated items are replayed via replay(item); still-ambiguous items stay
   * until TTL then dead-letter (never ingested).
   */
  drainQuarantine(sessionKey, replay = null, now = this.now()) {
    const records = this.recordsForSession(sessionKey, now);
    if (records.some((record) => !record.settled)) {
      const expired = this.quarantine.expireUnresolved(now, sessionKey);
      if (expired.length > 0) this.stats.deadLetteredEvents += expired.length;
      this.stats.quarantined = this.quarantine.items.length;
      return { deferred: true, suppressed: 0, replayed: 0, held: 0, deadLettered: expired.length };
    }
    let suppressed = 0;
    let replayed = 0;
    let held = 0;
    for (const item of this.quarantine.itemsForSession(sessionKey).slice()) {
      const matched = records.some((record) => (
        (item.messageId && (record.messageIds.has(item.messageId) || record.promptMessageIds.has(item.messageId)))
        || recordContainsInternalText(record, item.text)
      ));
      if (matched) {
        this.quarantine.remove(item);
        this.quarantine.stats.suppressed += 1;
        if (item.kind === 'event') this.stats.suppressedEvents += 1;
        else this.stats.suppressedCapture += 1;
        suppressed += 1;
        continue;
      }
      if (now >= item.expiresAt) {
        this.quarantine.remove(item);
        this.quarantine.stats.pendingQuarantineUnresolved += 1;
        this.quarantine.recordDeadLetter({
          sessionKey: item.sessionKey,
          ownerKey: item.ownerKey,
          reason: 'quarantine_unresolved_ttl',
          itemHash: item.itemHash,
          bytes: item.bytes,
          items: 1,
        });
        this.stats.deadLetteredEvents += 1;
        held += 0;
        continue;
      }
      // Records settled but isolation window still holds? Classify as
      // unrelated only when no unsettled records remain and no record matched.
      if (typeof replay === 'function') {
        try {
          replay({ kind: item.kind, payload: item.payload, messageId: item.messageId, text: item.text });
        } catch {
          // Keep replay failures bounded.
        }
      }
      this.quarantine.remove(item);
      this.quarantine.stats.replayed += 1;
      this.stats.replayed += 1;
      replayed += 1;
    }
    // Expire unresolved quarantine items per TTL as bounded dead-letter.
    const expired = this.quarantine.expireUnresolved(now, sessionKey);
    const deadLettered = expired.length;
    this.stats.deadLetteredEvents += deadLettered;
    this.stats.quarantined = this.quarantine.items.length;
    return { deferred: false, suppressed, replayed, held, deadLettered };
  }

  snapshot(now = this.now()) {
    this.prune(now);
    const unsettledOrphans = this.orphans.filter((descriptor) => !descriptor.settled).length;
    return {
      records: this.records.length,
      orphans: this.orphans.length,
      unsettledOrphans,
      queue: this.jobs.length,
      active: this.activeJob !== null,
      semaphoreActive: this.semaphore.active,
      semaphorePending: this.semaphore.pending,
      consecutiveFailures: this.consecutiveFailures,
      circuitUntil: this.circuitUntil,
      stats: { ...this.stats, byKind: { ...this.stats.byKind } },
      quarantine: this.quarantine.snapshot(),
    };
  }
}
