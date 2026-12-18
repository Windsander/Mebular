// C2.3 fact_conflict marker structural predicate (store/worker: zero FactIndex/storage).
import {
  FACT_CONFLICT_HEX64_RE,
  FACT_CONFLICT_ID_RE,
  FACT_CONFLICT_MARKER_MAX_BYTES,
  FACT_CONFLICT_MARKER_PARAM_RE,
  FACT_CONFLICT_MAX_MARKER_SIDES,
  FACT_CONFLICT_SIDE_ID_RE,
  FACT_CONFLICT_STATES,
  FACT_CONFLICT_ZERO_SIDE_TERMINAL_REASONS,
  factConflictSideIdsHash,
} from './fact-conflict-contract.mjs';
import { canonicalJson } from './reconcile-safe-lock.mjs';

const LEGACY_OUTBOX_SIDE_RE = /^ob_[0-9a-fA-F-]{36}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const REQUIRED_FIELDS = [
  'version', 'conflictId', 'keyHash', 'sideIds', 'state', 'reason', 'jobId',
  'createdAt', 'updatedAt', 'sideCount', 'truncated', 'sideIdsHash',
];

/**
 * Pure structural shape predicate frozen by r12/r14:
 * - C2.2 full fields; normal branch sideCount 2..64 >= sideIds.length (prefix 1..64, sorted unique,
 *   valid ID regex, no legacy ob_ outbox leaf); truncated === sideCount > sideIds.length;
 *   sideIdsHash === sha256(canonicalJson(sideIds)); both JSON and canonical ≤1024B.
 * - Controlled C2.2 zero-side terminal branch: sideIds=[], sideCount=0, truncated=false,
 *   sideIdsHash=hash([]), state='conflict_terminal', reason in exact 3 C2.2-written reasons.
 * - Missing any C2.2 field (legacy writeConflict markers) or ob_ IDs are rejected.
 */
export function isFactConflictMarkerShape(marker) {
  if (!isPlainObject(marker)) return false;
  for (const field of REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(marker, field)) return false;
  }
  if (marker.version !== 1) return false;
  if (typeof marker.conflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(marker.conflictId)) return false;
  if (typeof marker.keyHash !== 'string' || !FACT_CONFLICT_HEX64_RE.test(marker.keyHash)) return false;
  if (!FACT_CONFLICT_STATES.includes(marker.state)) return false;
  if (typeof marker.reason !== 'string' || !FACT_CONFLICT_MARKER_PARAM_RE.test(marker.reason)) return false;
  if (marker.jobId !== null
    && (typeof marker.jobId !== 'string' || !FACT_CONFLICT_MARKER_PARAM_RE.test(marker.jobId))) return false;
  if (typeof marker.createdAt !== 'number' || !Number.isFinite(marker.createdAt)) return false;
  if (typeof marker.updatedAt !== 'number' || !Number.isFinite(marker.updatedAt)) return false;
  if (typeof marker.truncated !== 'boolean') return false;
  if (!Number.isInteger(marker.sideCount) || marker.sideCount < 0) return false;
  if (typeof marker.sideIdsHash !== 'string' || !FACT_CONFLICT_HEX64_RE.test(marker.sideIdsHash)) return false;
  if (!Array.isArray(marker.sideIds)) return false;
  try {
    const jsonBytes = Buffer.byteLength(JSON.stringify(marker), 'utf8');
    const canonicalBytes = Buffer.byteLength(canonicalJson(marker), 'utf8');
    if (jsonBytes > FACT_CONFLICT_MARKER_MAX_BYTES || canonicalBytes > FACT_CONFLICT_MARKER_MAX_BYTES) return false;
  } catch {
    return false;
  }

  // Controlled C2.2 zero-side terminal branch.
  if (marker.sideIds.length === 0) {
    if (marker.sideCount !== 0) return false;
    if (marker.truncated !== false) return false;
    if (marker.sideIdsHash !== factConflictSideIdsHash([])) return false;
    if (marker.state !== 'conflict_terminal') return false;
    if (!FACT_CONFLICT_ZERO_SIDE_TERMINAL_REASONS.includes(marker.reason)) return false;
    return true;
  }

  // Normal branch.
  if (marker.sideIds.length < 1 || marker.sideIds.length > FACT_CONFLICT_MAX_MARKER_SIDES) return false;
  if (marker.sideCount < 2 || marker.sideCount > FACT_CONFLICT_MAX_MARKER_SIDES) return false;
  if (marker.sideIds.length > marker.sideCount) return false;
  if (marker.truncated !== (marker.sideCount > marker.sideIds.length)) return false;
  let previous = null;
  for (const id of marker.sideIds) {
    if (typeof id !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(id)) return false;
    if (id.startsWith('ob_') || LEGACY_OUTBOX_SIDE_RE.test(id)) return false;
    if (previous !== null && !(previous < id)) return false; // strictly ascending unique
    previous = id;
  }
  if (marker.sideIdsHash !== factConflictSideIdsHash(marker.sideIds)) return false;
  return true;
}

export function isFactConflictMarkerZeroSideTerminal(marker) {
  return isFactConflictMarkerShape(marker) && marker.sideIds.length === 0;
}

export { LEGACY_OUTBOX_SIDE_RE };
