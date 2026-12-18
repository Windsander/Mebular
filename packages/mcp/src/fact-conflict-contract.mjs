// C2.2/C2.3 frozen fact_conflict marker contract (shared pure constants/builders).

import { canonicalJson, sha256Hex } from './reconcile-safe-lock.mjs';

export const FACT_CONFLICT_MARKER_REASON = 'functional_multiple_values';
export const FACT_CONFLICT_MARKER_MAX_BYTES = 1024;
export const FACT_CONFLICT_MAX_MARKER_SIDES = 64;
export const FACT_CONFLICT_SIDE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const FACT_CONFLICT_ID_RE = /^cf_[0-9a-f]{32}$/;
export const FACT_CONFLICT_STATES = Object.freeze(['reconcile_pending', 'conflict_terminal']);
export const FACT_CONFLICT_ZERO_SIDE_TERMINAL_REASONS = Object.freeze([
  'fact_job_limits_exhausted',
  'fact_conflict_inspect_failed',
  'fact_inspect_invalid',
]);
export const FACT_CONFLICT_MARKER_PARAM_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const FACT_CONFLICT_HEX64_RE = /^[0-9a-f]{64}$/;

export class FactConflictMarkerError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'FactConflictMarkerError';
    this.code = code;
  }
}

/** sideIdsHash = sha256(canonicalJson(实际写入 marker 的 sorted sideIds 前缀))。 */
export function factConflictSideIdsHash(sideIds) {
  return sha256Hex(canonicalJson(sideIds));
}

/**
 * Build the frozen C2.2 fact_conflict marker (≤1024 JSON+canonical bytes, sorted max prefix).
 * n=0 is legal (C2.2 zero-side terminal marker branch).
 */
export function buildFactConflictMarker({
  conflictId,
  keyHash,
  jobId = null,
  reason = FACT_CONFLICT_MARKER_REASON,
  state = 'conflict_terminal',
  sideIds = [],
  createdAt,
  updatedAt,
} = {}) {
  if (typeof conflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(conflictId)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'conflictId 非法');
  }
  if (typeof keyHash !== 'string' || !FACT_CONFLICT_HEX64_RE.test(keyHash)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'keyHash 非法');
  }
  if (!FACT_CONFLICT_STATES.includes(state)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'marker state 非法');
  }
  if (typeof reason !== 'string' || !FACT_CONFLICT_MARKER_PARAM_RE.test(reason)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'reason 非法');
  }
  if (jobId !== null && (typeof jobId !== 'string' || !FACT_CONFLICT_MARKER_PARAM_RE.test(jobId))) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'jobId 非法');
  }
  if (!Array.isArray(sideIds)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'sideIds 必须是数组');
  }
  if (sideIds.length > FACT_CONFLICT_MAX_MARKER_SIDES) {
    throw new FactConflictMarkerError('fact_conflict_side_limit_exceeded', 'sideIds 超过 64 fail-closed');
  }
  const unique = new Set();
  for (const id of sideIds) {
    if (typeof id !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(id)) {
      throw new FactConflictMarkerError('fact_conflict_side_id_invalid', 'sideId 非法 fail-closed');
    }
    if (unique.has(id)) {
      throw new FactConflictMarkerError('fact_conflict_side_id_invalid', 'sideId 重复 fail-closed');
    }
    unique.add(id);
  }
  const at = typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : Date.now();
  const created = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : at;
  const sorted = [...sideIds].sort();
  const total = sorted.length;
  for (let n = total; n >= 0; n -= 1) {
    const prefix = sorted.slice(0, n);
    const marker = {
      version: 1,
      conflictId,
      keyHash,
      sideIds: prefix,
      state,
      reason,
      jobId,
      createdAt: created,
      updatedAt: at,
      sideCount: total,
      truncated: n < total,
      sideIdsHash: factConflictSideIdsHash(prefix),
    };
    const jsonBytes = Buffer.byteLength(JSON.stringify(marker), 'utf8');
    const canonicalBytes = Buffer.byteLength(canonicalJson(marker), 'utf8');
    if (jsonBytes <= FACT_CONFLICT_MARKER_MAX_BYTES && canonicalBytes <= FACT_CONFLICT_MARKER_MAX_BYTES) {
      return marker;
    }
  }
  throw new FactConflictMarkerError('fact_conflict_marker_too_large', 'marker 超过 1024B fail-closed');
}
