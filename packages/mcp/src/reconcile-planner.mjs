// C2.3 MemoryReconcilePlanner (relation-only advisory, never writes).
//
// - Gate off -> fallback gate_off, no queue/model/sidecar/planner I/O.
// - Heuristic -> local pure rules through shared reconcile queue (calls=1).
// - Model -> injected daemon broker callback only; maxRetries=0 provider side; strict output validation.
// - Deterministic resolver remains 100% authority; this module only returns advisory outcome + meta.
// - No storage/graph/event/outbox/file write imports; no content/object hashes/IDs logged or returned.

import {
  BoundedPlannerQueue,
  RECONCILE_FALLBACK_REASONS,
  heuristicReconcilePlan,
  mapPlannerAdvisory,
  normalizeReconcilePlanOutput,
  validateReconcilePlanInput,
  validateReconcilePlanOutput,
} from '@mebular/memory-runtime';
import { canonicalJson as canonicalLocal, sha256Hex } from './reconcile-safe-lock.mjs';

export const RECONCILE_QUEUE_CONCURRENCY = 1;
export const RECONCILE_QUEUE_MAX = 2;
export const RECONCILE_QUEUE_PRIORITY = 'low';
export const RECONCILE_QUEUE_OVERFLOW = 'reject-new';
export const PLANNER_GATE_MAX_BYTES = 1024;
export const PLANNER_PLAN_MAX_BYTES = 8192;
export const PLANNER_GATE_MAX_REQUEST_ID = 64;
export const RECONCILE_DEFAULT_TIMEOUT_MS = 750;
export const RECONCILE_DEFAULT_MAX_INPUT_SIDES = 16;
export const RECONCILE_MAX_INPUT_SIDES = 16;
export const RECONCILE_MIN_INPUT_SIDES = 2;
export const RECONCILE_TIMEOUT_MIN_MS = 50;
export const RECONCILE_TIMEOUT_MAX_MS = 2000;
export const RECONCILE_TICK_PLANNER_CAP_MS = 750;
export const RECONCILE_TICK_WORK_BUDGET_MS = 2000;
export const RECONCILE_TICK_PLANNER_RESERVE_MS = 50;
export const RECONCILE_PHASE_S_BUDGET_MS = 250;
export const RECONCILE_PHASE_G_BUDGET_MS = 150;

export { RECONCILE_FALLBACK_REASONS, mapPlannerAdvisory };

export function createReconcilePlannerQueue(options = {}) {
  return new BoundedPlannerQueue({
    lane: 'reconcile',
    concurrency: RECONCILE_QUEUE_CONCURRENCY,
    maxQueue: RECONCILE_QUEUE_MAX,
    priority: RECONCILE_QUEUE_PRIORITY,
    overflow: RECONCILE_QUEUE_OVERFLOW,
    ...(options.now ? { now: options.now } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  });
}

const WIRE_TO_REASON = new Map([
  ['planner_gate_off', 'gate_off'],
  ['gate_off', 'gate_off'],
  ['planner_gate_heuristic', 'gate_changed'],
  ['planner_gate_changed', 'gate_changed'],
  ['gate_changed', 'gate_changed'],
  ['planner_input_invalid', 'invalid_input'],
  ['validation_error', 'invalid_input'],
  ['payload_too_large', 'invalid_input'],
  ['invalid_input', 'invalid_input'],
  ['evidence_changed', 'evidence_changed'],
  ['queue_overflow', 'queue_overflow'],
  ['planner_busy', 'busy'],
  ['busy', 'busy'],
  ['planner_busy_priority', 'busy_priority'],
  ['busy_priority', 'busy_priority'],
  ['planner_unavailable', 'model_unavailable'],
  ['queue_timeout', 'queue_timeout'],
  ['deadline', 'deadline'],
  ['planner_timeout', 'timeout'],
  ['timeout', 'timeout'],
  ['model_timeout', 'model_timeout'],
  ['cancelled', 'cancelled'],
  ['provider_unavailable', 'provider_unavailable'],
  ['failed', 'failed'],
  ['unexpected', 'unexpected'],
  ['planner_sidecar_unavailable', 'sidecar_unavailable'],
  ['sidecar_unavailable', 'sidecar_unavailable'],
  ['engine_unavailable', 'engine_unavailable'],
  ['model_unavailable', 'model_unavailable'],
  ['model_not_configured', 'model_unavailable'],
  ['model_not_found', 'model_unavailable'],
  ['model_circuit_open', 'model_circuit_open'],
  ['remote_not_allowed', 'remote_not_allowed'],
  ['api_not_configured', 'api_not_configured'],
  ['credential_missing', 'credential_missing'],
  ['host_plan_missing', 'host_plan_missing'],
  ['planner_invalid_output', 'invalid_output'],
  ['invalid_output', 'invalid_output'],
  ['schema_mismatch', 'schema_mismatch'],
  ['planner_response_too_large', 'response_too_large'],
  ['response_too_large', 'response_too_large'],
  ['barrier_corrupt', 'barrier_corrupt'],
  ['planner_paused', 'planner_paused'],
  ['ipc_unauthorized', 'worker_fence_failed'],
  ['maintenance_fence_required', 'worker_fence_failed'],
  ['maintenance_fence_failed', 'worker_fence_failed'],
  ['worker_fence_failed', 'worker_fence_failed'],
]);

/** Frozen wire/local error code -> canonical fallback reason mapping. */
export function mapWireErrorToFallbackReason(code) {
  if (typeof code !== 'string' || code.length === 0) return 'unexpected';
  const mapped = WIRE_TO_REASON.get(code);
  if (mapped) return mapped;
  return RECONCILE_FALLBACK_REASONS.includes(code) ? code : 'unexpected';
}

export function validatePlannerGatePayload(payload, { now = () => Date.now() } = {}) {
  const error = (message) => Object.assign(new Error(message), { code: 'validation_error' });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw error('planner.gate payload 必须为对象');
  let bytes;
  try { bytes = Buffer.byteLength(canonicalLocal(payload), 'utf8'); } catch { throw error('planner.gate payload 不可序列化'); }
  if (bytes > PLANNER_GATE_MAX_BYTES) throw error('planner.gate payload 超过 1024B');
  const allowed = new Set([
    'v', 'requestId', 'deadlineAt', 'tickStartAt', 'remainingTickBudgetMs', 'timeoutMs',
    'ownerToken', 'epoch', 'workerSession', 'workerPid', 'workerStartTime', 'workerTokenHash', 'fence',
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) throw error(`planner.gate 含未知字段 ${key}`);
  }
  if (payload.v !== 1) throw error('planner.gate.v 必须为 1');
  if (typeof payload.requestId !== 'string' || payload.requestId.length < 1
    || payload.requestId.length > PLANNER_GATE_MAX_REQUEST_ID
    || !/^[A-Za-z0-9._:-]+$/.test(payload.requestId)) throw error('requestId 非法');
  for (const field of ['deadlineAt', 'tickStartAt', 'remainingTickBudgetMs', 'timeoutMs']) {
    if (typeof payload[field] !== 'number' || !Number.isFinite(payload[field]) || payload[field] < 0) {
      throw error(`${field} 非法`);
    }
  }
  const nowMs = now();
  if (!(payload.deadlineAt > nowMs)) throw error('deadlineAt 必须在未来');
  if (payload.deadlineAt > nowMs + 200) throw error('deadlineAt 超过 200ms 上限');
  if (payload.tickStartAt > nowMs) throw error('tickStartAt 不得在未来');
  if (payload.timeoutMs < 1 || payload.timeoutMs > 200
    || payload.timeoutMs > Math.max(0, payload.deadlineAt - payload.tickStartAt)) {
    throw error('timeoutMs 非法/超过 deadline 声明上限');
  }
  if (typeof payload.ownerToken !== 'string' || payload.ownerToken.length < 1
    || payload.ownerToken.length > 128) throw error('ownerToken 非法');
  if (!Number.isInteger(payload.epoch) || payload.epoch < 0 || payload.epoch > 0xffffffff) throw error('epoch 非法');
  if (typeof payload.workerSession !== 'string' || payload.workerSession.length < 1
    || payload.workerSession.length > 64) throw error('workerSession 非法');
  if (!Number.isInteger(payload.workerPid) || payload.workerPid <= 0 || String(payload.workerPid).length > 7) {
    throw error('workerPid 非法');
  }
  if (typeof payload.workerStartTime !== 'number' || !Number.isFinite(payload.workerStartTime)
    || payload.workerStartTime < 0 || String(Math.trunc(payload.workerStartTime)).length > 16) {
    throw error('workerStartTime 非法');
  }
  if (typeof payload.workerTokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(payload.workerTokenHash)) {
    throw error('workerTokenHash 非法');
  }
  if (!payload.fence || typeof payload.fence !== 'object' || Array.isArray(payload.fence)) throw error('fence 非法');
  for (const key of Object.keys(payload.fence)) {
    if (key !== 'ownerToken' && key !== 'epoch') throw error(`fence 含未知字段 ${key}`);
  }
  if (payload.fence.ownerToken !== payload.ownerToken || payload.fence.epoch !== payload.epoch) {
    throw error('fence 必须与 ownerToken/epoch 一致');
  }
  return payload;
}

export function validatePlannerPlanPayload(payload, { now = () => Date.now(), maxInputSides = RECONCILE_DEFAULT_MAX_INPUT_SIDES } = {}) {
  const error = (message) => Object.assign(new Error(message), { code: 'validation_error' });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw error('planner.plan payload 必须为对象');
  let bytes;
  try { bytes = Buffer.byteLength(canonicalLocal(payload), 'utf8'); } catch { throw error('planner.plan payload 不可序列化'); }
  if (bytes > PLANNER_PLAN_MAX_BYTES) throw error('planner.plan payload 超过 8192B');
  const allowed = new Set([
    'v', 'requestId', 'jobIdHash', 'attemptKeyHash', 'expectedGateFingerprint', 'timeoutMs',
    'deadlineAt', 'input', 'ownerToken', 'epoch', 'workerSession', 'workerPid',
    'workerStartTime', 'workerTokenHash', 'fence',
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) throw error(`planner.plan 含未知字段 ${key}`);
  }
  if (payload.v !== 1) throw error('planner.plan.v 必须为 1');
  if (typeof payload.requestId !== 'string' || payload.requestId.length < 1 || payload.requestId.length > 128
    || !/^[A-Za-z0-9._:-]+$/.test(payload.requestId)) throw error('requestId 非法');
  if (typeof payload.jobIdHash !== 'string' || !/^[0-9a-f]{64}$/.test(payload.jobIdHash)) throw error('jobIdHash 非法');
  if (typeof payload.attemptKeyHash !== 'string' || !/^[0-9a-f]{64}$/.test(payload.attemptKeyHash)) throw error('attemptKeyHash 非法');
  if (typeof payload.expectedGateFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(payload.expectedGateFingerprint)) {
    throw error('expectedGateFingerprint 非法');
  }
  if (typeof payload.deadlineAt !== 'number' || !Number.isFinite(payload.deadlineAt)
    || payload.deadlineAt <= now() || payload.deadlineAt > now() + 2000) throw error('deadlineAt 非法');
  if (typeof payload.timeoutMs !== 'number' || !Number.isFinite(payload.timeoutMs)
    || payload.timeoutMs < 1 || payload.timeoutMs > 2000) throw error('timeoutMs 非法');
  if (typeof payload.ownerToken !== 'string' || payload.ownerToken.length < 1 || payload.ownerToken.length > 128) throw error('ownerToken 非法');
  if (!Number.isInteger(payload.epoch) || payload.epoch < 0 || payload.epoch > 0xffffffff) throw error('epoch 非法');
  if (typeof payload.workerSession !== 'string' || payload.workerSession.length < 1 || payload.workerSession.length > 64) throw error('workerSession 非法');
  if (!Number.isInteger(payload.workerPid) || payload.workerPid <= 0 || String(payload.workerPid).length > 7) throw error('workerPid 非法');
  if (typeof payload.workerStartTime !== 'number' || !Number.isFinite(payload.workerStartTime)
    || payload.workerStartTime < 0 || String(Math.trunc(payload.workerStartTime)).length > 16) throw error('workerStartTime 非法');
  if (typeof payload.workerTokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(payload.workerTokenHash)) throw error('workerTokenHash 非法');
  if (!payload.fence || typeof payload.fence !== 'object' || Array.isArray(payload.fence)) throw error('fence 非法');
  for (const key of Object.keys(payload.fence)) {
    if (key !== 'ownerToken' && key !== 'epoch') throw error(`fence 含未知字段 ${key}`);
  }
  if (payload.fence.ownerToken !== payload.ownerToken || payload.fence.epoch !== payload.epoch) throw error('fence 必须一致');
  const inputValidation = validateReconcilePlanInput(payload.input, { maxInputSides });
  if (!inputValidation.ok) throw error('planner input 非法');
  return { ...payload, input: inputValidation.input };
}

function canonicalizeAttemptHash(attemptKeyHash) {
  if (typeof attemptKeyHash === 'string' && /^[0-9a-f]{64}$/.test(attemptKeyHash)) return attemptKeyHash;
  return sha256Hex(canonicalLocal({ v: 1, attemptKeyHash: String(attemptKeyHash ?? '') }));
}

function resolvePlannerAuditSource(gate, gateSnapshot, responseSource = null) {
  const allowed = ['none', 'heuristic', 'local', 'api', 'host'];
  if (typeof responseSource === 'string' && allowed.includes(responseSource)) return responseSource;
  if (gate === 'heuristic') return 'heuristic';
  if (gate !== 'model') return 'none';
  const snapSource = gateSnapshot?.source;
  if (snapSource === 'api' || snapSource === 'host' || snapSource === 'local') return snapSource;
  if (snapSource === 'heuristic') return 'heuristic';
  if (snapSource === 'none') return 'none';
  return 'local';
}

export class MemoryReconcilePlanner {
  constructor(options = {}) {
    this.now = options.now ?? Date.now;
    this.queue = options.queue ?? createReconcilePlannerQueue({ now: this.now });
    this.invokePlan = options.invokePlan
      ?? options.callPlan
      ?? options.requestPlan
      ?? options.broker?.requestPlan?.bind(options.broker)
      ?? options.broker?.plan?.bind(options.broker)
      ?? options.plannerClient?.plan?.bind(options.plannerClient)
      ?? null;
  }

  getQueueMetrics() {
    return this.queue.metrics();
  }

  async plan(input, opts) {
    const startedAt = this.now();
    const gateSnapshot = opts?.gateSnapshot ?? { gate: 'off' };
    const gate = gateSnapshot.gate === 'heuristic' || gateSnapshot.gate === 'model'
      ? gateSnapshot.gate : 'off';
    const attemptKeyHash = canonicalizeAttemptHash(opts?.attemptKeyHash);
    const base = {
      gate,
      source: 'none',
      calls: 0,
      queueWaitMs: 0,
      latencyMs: 0,
    };
    if (gate === 'off' || gateSnapshot.degraded === true) {
      return {
        ...base,
        status: 'fallback',
        reason: 'gate_off',
        latencyMs: Math.max(0, this.now() - startedAt),
      };
    }
    const effectiveBase = {
      ...base,
      source: resolvePlannerAuditSource(gate, gateSnapshot),
    };
    const maxInputSides = Number.isInteger(gateSnapshot.maxInputSides)
      && gateSnapshot.maxInputSides >= RECONCILE_MIN_INPUT_SIDES
      && gateSnapshot.maxInputSides <= RECONCILE_MAX_INPUT_SIDES
      ? gateSnapshot.maxInputSides
      : RECONCILE_DEFAULT_MAX_INPUT_SIDES;
    const validatedInput = validateReconcilePlanInput(input, { maxInputSides });
    if (!validatedInput.ok) {
      this.queue.noteFallback();
      return {
        ...effectiveBase,
        status: 'fallback',
        reason: 'invalid_input',
        latencyMs: Math.max(0, this.now() - startedAt),
      };
    }
    const canonicalInput = validatedInput.input;
    if (gate === 'model'
      && (typeof gateSnapshot.configFingerprint !== 'string'
        || !/^[0-9a-f]{64}$/.test(gateSnapshot.configFingerprint))) {
      this.queue.noteFallback();
      return {
        ...effectiveBase,
        status: 'fallback',
        reason: 'gate_changed',
        latencyMs: Math.max(0, this.now() - startedAt),
      };
    }
    const deadlineAt = typeof opts?.deadlineAt === 'number' && Number.isFinite(opts.deadlineAt)
      ? opts.deadlineAt
      : this.now() + (typeof gateSnapshot.timeoutMs === 'number' ? gateSnapshot.timeoutMs : RECONCILE_DEFAULT_TIMEOUT_MS);
    const enqueuedAt = typeof opts?.enqueuedAt === 'number' ? opts.enqueuedAt : this.now();
    const timeoutMs = Math.max(0, deadlineAt - enqueuedAt);
    const enqueuedMonotonic = this.now();
    const queueResult = await this.queue.enqueue(async (ctx) => {
      if (gate === 'heuristic') {
        const output = normalizeReconcilePlanOutput(heuristicReconcilePlan(canonicalInput));
        return { output, source: 'heuristic' };
      }
      if (typeof this.invokePlan !== 'function') {
        return { error: { code: 'provider_unavailable', retryable: false } };
      }
      try {
        const response = await this.invokePlan({
          input: canonicalInput,
          expectedGateFingerprint: gateSnapshot.configFingerprint,
          timeoutMs: Math.max(1, ctx.deadlineAt - this.now()),
          deadlineAt: ctx.deadlineAt,
          attemptKeyHash,
        }, {
          signal: ctx.signal,
          deadlineAt: ctx.deadlineAt,
        });
        if (!response || response.ok !== true) {
          const code = response && typeof response.code === 'string' ? response.code : 'provider_unavailable';
          const responseSource = response?.sourceClass ?? response?.source ?? response?.meta?.sourceClass ?? null;
          return { error: { code, retryable: response?.retryable === true, source: responseSource } };
        }
        const data = response.plan ? response : response.data;
        const rawOutput = data?.plan ?? data;
        const checked = validateReconcilePlanOutput(rawOutput);
        if (!checked.ok) return { error: { code: 'invalid_output', retryable: false } };
        const sourceClass = data?.meta?.sourceClass;
        const source = sourceClass === 'local' || sourceClass === 'api' ? sourceClass : 'local';
        return { output: checked.output, source };
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'provider_unavailable';
        const errorSource = error?.sourceClass ?? error?.source ?? null;
        return { error: { code, retryable: error?.retryable === true, source: errorSource } };
      }
    }, {
      enqueuedAt,
      deadlineAt,
      timeoutMs,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    const latencyMs = Math.max(0, this.now() - startedAt);
    if (queueResult.status === 'overflow') {
      this.queue.noteFallback();
      return { ...effectiveBase, status: 'fallback', reason: 'queue_overflow', calls: 1, latencyMs };
    }
    if (queueResult.status === 'timeout') {
      this.queue.noteFallback();
      return { ...effectiveBase, status: 'fallback', reason: 'queue_timeout', calls: 1, latencyMs };
    }
    if (queueResult.status === 'cancelled') {
      this.queue.noteFallback();
      return { ...effectiveBase, status: 'fallback', reason: 'cancelled', calls: 1, latencyMs };
    }
    if (queueResult.status === 'failed') {
      this.queue.noteFallback();
      return { ...effectiveBase, status: 'fallback', reason: 'failed', calls: 1, latencyMs };
    }
    const value = queueResult.value;
    if (value?.error) {
      this.queue.noteFallback();
      const reason = mapWireErrorToFallbackReason(value.error.code);
      if (reason === 'invalid_output' || reason === 'schema_mismatch') this.queue.noteInvalidOutput();
      return {
        ...effectiveBase,
        status: 'fallback',
        reason,
        source: resolvePlannerAuditSource(gate, gateSnapshot, value.error.source),
        calls: 1,
        latencyMs,
      };
    }
    const output = value.output;
    return {
      ...effectiveBase,
      status: 'completed',
      gate,
      output,
      source: value.source ?? resolvePlannerAuditSource(gate, gateSnapshot),
      calls: 1,
      queueWaitMs: Math.max(0, this.now() - enqueuedMonotonic),
      latencyMs,
    };
  }
}

export function createMemoryReconcilePlanner(options) {
  return new MemoryReconcilePlanner(options);
}
