// C2.3 bounded planner broker helpers (owned by MemoryRuntimeSupervisor thin public methods).
//
// Reuses the supervisor's already validated discovery/identity/token/401-refresh/secret-scrub
// via an injected bounded host API callback. Never logs body/token/model output; enforces
// request/response byte caps and strict envelope/schema validation.

import { canonicalJson, sha256Hex } from './reconcile-safe-lock.mjs';
import {
  RECONCILE_OUTPUT_RELATIONS,
  RECONCILE_CONFIDENCES,
  RECONCILE_RATIONALE_CODES,
} from '@mebular/memory-runtime';

export const PLANNER_BROKER_META_MAX_REQUEST_BYTES = 0;
export const PLANNER_BROKER_META_MAX_RESPONSE_BYTES = 2048;
export const PLANNER_BROKER_PLAN_MAX_REQUEST_BYTES = 12288;
export const PLANNER_BROKER_PLAN_MAX_RESPONSE_BYTES = 4096;
export const PLANNER_BROKER_INPUT_MAX_BYTES = 4096;
export const PLANNER_BROKER_MAX_TIMEOUT_MS = 5000;
export const PLANNER_BROKER_META_SAFE_TIMEOUT_MS = 150;

const GATES = new Set(['off', 'heuristic', 'model']);
const ERROR_CODES = new Set([
  'planner_gate_changed', 'planner_input_invalid', 'validation_error', 'payload_too_large',
  'barrier_corrupt', 'planner_paused', 'planner_busy', 'planner_busy_priority',
  'planner_unavailable', 'planner_timeout', 'planner_invalid_output', 'model_timeout',
  'model_circuit_open', 'model_unavailable', 'engine_unavailable', 'remote_not_allowed',
  'api_not_configured', 'credential_missing', 'host_plan_missing', 'planner_response_too_large',
  'cancelled', 'deadline', 'invalid_output', 'schema_mismatch',
]);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function errorResult(code, retryable = false) {
  return { ok: false, code, retryable };
}

function mapTransportResult(result, { maxResponseBytes }) {
  if (!result || typeof result !== 'object') return errorResult('planner_sidecar_unavailable', true);
  if (result.tooLarge === true) return errorResult('planner_response_too_large', false);
  if (result.available !== true) {
    if (result.disabled === true) return errorResult('planner_sidecar_unavailable', false);
    const code = result.error?.code;
    if (code === 'sidecar_timeout') return errorResult('planner_timeout', true);
    return errorResult('planner_sidecar_unavailable', true);
  }
  if (result.error?.code === 'sidecar_timeout' || result.error?.code === 'sidecar_unreachable') {
    return errorResult(
      result.error.code === 'sidecar_timeout' ? 'planner_timeout' : 'planner_sidecar_unavailable',
      true,
    );
  }
  if (!result.ok) {
    const envelope = isObject(result.body) ? result.body : {};
    const rawCode = isObject(envelope.error) ? envelope.error.code : envelope.error;
    const status = Number.isInteger(result.statusCode) ? result.statusCode : 502;
    if (status === 401 || status === 403) {
      return errorResult('planner_sidecar_unavailable', true);
    }
    const code = typeof rawCode === 'string' && ERROR_CODES.has(rawCode) ? rawCode : 'planner_sidecar_unavailable';
    const retryable = isObject(envelope.error) ? envelope.error.retryable === true : false;
    const sourceClass = isObject(envelope.error)
      && ['local', 'api', 'host'].includes(envelope.error.sourceClass)
      ? envelope.error.sourceClass : null;
    return { ok: false, code, retryable, ...(sourceClass ? { sourceClass } : {}) };
  }
  const envelope = result.body;
  if (!isObject(envelope) || envelope.ok !== true || envelope.apiVersion !== 1
    || typeof envelope.requestId !== 'string' || envelope.requestId.length === 0) {
    return errorResult('planner_sidecar_unavailable', false);
  }
  let canonicalBytes;
  try {
    canonicalBytes = Buffer.byteLength(canonicalJson(envelope), 'utf8');
  } catch {
    return errorResult('planner_sidecar_unavailable', false);
  }
  if (canonicalBytes > maxResponseBytes) return errorResult('planner_response_too_large', false);
  return { ok: true, envelope };
}

export async function getReconcilePlannerMeta({
  callHostApi, timeoutMs = 150, signal,
} = {}) {
  if (typeof callHostApi !== 'function') return errorResult('planner_sidecar_unavailable', false);
  const boundedTimeout = Math.max(1, Math.min(
    PLANNER_BROKER_META_SAFE_TIMEOUT_MS,
    Number.isFinite(timeoutMs) ? timeoutMs : PLANNER_BROKER_META_SAFE_TIMEOUT_MS,
  ));
  let result;
  try {
    result = await callHostApi('planner/reconcile/meta', {
      method: 'GET',
      timeoutMs: boundedTimeout,
      maxResponseBytes: PLANNER_BROKER_META_MAX_RESPONSE_BYTES,
      ...(signal ? { signal } : {}),
    });
  } catch {
    return errorResult('planner_sidecar_unavailable', true);
  }
  const mapped = mapTransportResult(result, {
    maxResponseBytes: PLANNER_BROKER_META_MAX_RESPONSE_BYTES,
  });
  if (!mapped.ok) return mapped;
  const data = mapped.envelope.data;
  if (!isObject(data)) return errorResult('planner_sidecar_unavailable', false);
  const allowed = new Set(['v', 'gate', 'source', 'sourcePresent', 'configFingerprint']);
  for (const key of Object.keys(data)) {
    if (!allowed.has(key)) return errorResult('planner_sidecar_unavailable', false);
  }
  if (data.v !== 1 || !GATES.has(data.gate) || typeof data.source !== 'string'
    || data.source.length < 1 || data.source.length > 64
    || typeof data.sourcePresent !== 'boolean'
    || !(data.configFingerprint === null
      || (typeof data.configFingerprint === 'string' && /^[0-9a-f]{64}$/.test(data.configFingerprint)))) {
    return errorResult('planner_sidecar_unavailable', false);
  }
  if (Buffer.byteLength(canonicalJson(data), 'utf8') > 1024) {
    return errorResult('planner_response_too_large', false);
  }
  return {
    ok: true,
    meta: {
      v: 1,
      gate: data.gate,
      source: data.source,
      sourcePresent: data.sourcePresent,
      configFingerprint: data.configFingerprint,
    },
    ...(Array.isArray(mapped.envelope.warnings) ? { warnings: mapped.envelope.warnings.filter((w) => typeof w === 'string') } : {}),
  };
}

export async function requestReconcilePlan({
  callHostApi, body, deadlineAt, timeoutMs, signal, now = () => Date.now(),
} = {}) {
  if (typeof callHostApi !== 'function') return errorResult('planner_sidecar_unavailable', false);
  const at = now();
  if (!isObject(body)) return errorResult('planner_input_invalid', false);
  let bodyBytes;
  try {
    bodyBytes = Buffer.byteLength(canonicalJson(body), 'utf8');
  } catch {
    return errorResult('planner_input_invalid', false);
  }
  if (bodyBytes > PLANNER_BROKER_PLAN_MAX_REQUEST_BYTES) {
    return errorResult('planner_input_invalid', false);
  }
  const inputBytes = (() => {
    try { return Buffer.byteLength(canonicalJson(body.input), 'utf8'); } catch { return Infinity; }
  })();
  if (inputBytes > PLANNER_BROKER_INPUT_MAX_BYTES) return errorResult('planner_input_invalid', false);
  const remainingDeadline = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)
    ? Math.min(PLANNER_BROKER_MAX_TIMEOUT_MS, Math.max(1, deadlineAt - at - 20))
    : PLANNER_BROKER_MAX_TIMEOUT_MS;
  const boundedTimeout = Math.max(1, Math.min(
    remainingDeadline,
    Number.isFinite(timeoutMs) ? timeoutMs : PLANNER_BROKER_MAX_TIMEOUT_MS,
    PLANNER_BROKER_MAX_TIMEOUT_MS,
  ));
  let result;
  try {
    result = await callHostApi('planner/reconcile', {
      method: 'POST',
      body,
      timeoutMs: boundedTimeout,
      maxResponseBytes: PLANNER_BROKER_PLAN_MAX_RESPONSE_BYTES,
      ...(signal ? { signal } : {}),
    });
  } catch {
    return errorResult('planner_sidecar_unavailable', true);
  }
  const mapped = mapTransportResult(result, {
    maxResponseBytes: PLANNER_BROKER_PLAN_MAX_RESPONSE_BYTES,
  });
  if (!mapped.ok) return mapped;
  const data = mapped.envelope.data;
  if (!isObject(data)) return errorResult('planner_invalid_output', false);
  const dataKeys = Object.keys(data);
  if (dataKeys.some((key) => key !== 'plan' && key !== 'meta')) {
    return errorResult('planner_invalid_output', false);
  }
  if (!isObject(data.plan) || !isObject(data.meta)) return errorResult('planner_invalid_output', false);
  const plan = data.plan;
  const planKeys = Object.keys(plan);
  if (planKeys.length !== 4 || plan.version !== 1
    || !RECONCILE_OUTPUT_RELATIONS.includes(plan.relation)
    || !RECONCILE_CONFIDENCES.includes(plan.confidence)
    || !RECONCILE_RATIONALE_CODES.includes(plan.rationaleCode)) {
    return errorResult('planner_invalid_output', false);
  }
  const meta = data.meta;
  const metaKeys = Object.keys(meta);
  if (metaKeys.some((key) => key !== 'sourceClass' && key !== 'latencyMs')
    || (meta.sourceClass !== 'local' && meta.sourceClass !== 'api')
    || typeof meta.latencyMs !== 'number' || !Number.isFinite(meta.latencyMs) || meta.latencyMs < 0) {
    return errorResult('planner_invalid_output', false);
  }
  if (Buffer.byteLength(canonicalJson(mapped.envelope), 'utf8') > PLANNER_BROKER_PLAN_MAX_RESPONSE_BYTES) {
    return errorResult('planner_response_too_large', false);
  }
  return {
    ok: true,
    data: {
      plan: {
        version: 1,
        relation: plan.relation,
        confidence: plan.confidence,
        rationaleCode: plan.rationaleCode,
      },
      meta: { sourceClass: meta.sourceClass, latencyMs: Math.max(0, meta.latencyMs) },
    },
  };
}

export function plannerJobIdHash(jobId) {
  return sha256Hex(String(jobId));
}
