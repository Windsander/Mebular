// C2.3 bounded local reconcile metadata files (IDs/hashes/enums/counters/timestamps only).
// All are 0700 dirs / 0600 files, canonical hard caps, and safely rebuildable if lost/corrupt.

import { join } from 'node:path';
import { canonicalJson, ensurePrivateDir, readJsonSafe, sha256Hex, writeJsonDurable } from './reconcile-safe-lock.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const CONFLICT_ID_RE = /^cf_[0-9a-f]{32}$/;
const KEY32_RE = /^[0-9a-f]{32}$/;

export const CONFLICT_SCAN_CURSOR_MAX_BYTES = 1024;
export const PHASE_S_SCAN_CURSOR_MAX_BYTES = 1024;
export const CLEANUP_CURSOR_MAX_BYTES = 512;
export const PENDING_MARKER_REPAIR_MAX_BYTES = 1024;
export const PHASE_Q_STATE_MAX_BYTES = 512;
export const PENDING_MARKER_REPAIR_MAX_ENTRIES = 8;
export const PENDING_MARKER_REPAIR_MAX_PER_KEY = 3;
export const PENDING_MARKER_REPAIR_TTL_MS = 24 * 60 * 60 * 1000;

function reconcileDir(dataDir) {
  return join(dataDir, 'reconcile');
}

async function writeBoundedState(dataDir, filename, value, maxBytes) {
  const dir = reconcileDir(dataDir);
  await ensurePrivateDir(dir);
  const bytes = Buffer.byteLength(canonicalJson(value), 'utf8');
  if (bytes > maxBytes) {
    throw Object.assign(new Error(`${filename} 超过 ${maxBytes}B`), { code: 'validation_error', details: { maxBytes } });
  }
  await writeJsonDurable(join(dir, filename), value);
  return value;
}

function validCursorObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export function defaultConflictScanStream() {
  return { after: null, epoch: null, pageSize: 100, timeoutFailures: 0, backoffUntil: 0 };
}

export function defaultConflictScanCursor() {
  return {
    v: 1,
    active: defaultConflictScanStream(),
    resolved: defaultConflictScanStream(),
    nextStream: 'active',
    updatedAt: 0,
  };
}

function validActiveCursor(after) {
  return after === null || (validCursorObject(after)
    && typeof after.keyHash === 'string' && HEX64.test(after.keyHash)
    && typeof after.conflictId === 'string' && CONFLICT_ID_RE.test(after.conflictId)
    && after.scopeHash === after.keyHash);
}

function validResolvedCursor(after) {
  return after === null || (validCursorObject(after)
    && typeof after.conflictId === 'string' && CONFLICT_ID_RE.test(after.conflictId));
}

function validStream(value, kind) {
  if (!validCursorObject(value)) return false;
  if (kind === 'active' ? !validActiveCursor(value.after ?? null) : !validResolvedCursor(value.after ?? null)) return false;
  if (!(value.epoch === null || (Number.isInteger(value.epoch) && value.epoch >= 0))) return false;
  if (!Number.isInteger(value.pageSize) || value.pageSize < 1 || value.pageSize > 100) return false;
  if (!Number.isInteger(value.timeoutFailures) || value.timeoutFailures < 0) return false;
  if (typeof value.backoffUntil !== 'number' || !Number.isFinite(value.backoffUntil) || value.backoffUntil < 0) return false;
  return true;
}

export function conflictScanCursorPath(dataDir) {
  return join(reconcileDir(dataDir), 'conflict-scan-cursor.json');
}

export async function loadConflictScanCursor(dataDir) {
  const raw = await readJsonSafe(conflictScanCursorPath(dataDir), null);
  if (!validCursorObject(raw) || raw.v !== 1
    || !validStream(raw.active, 'active') || !validStream(raw.resolved, 'resolved')
    || (raw.nextStream !== 'active' && raw.nextStream !== 'resolved_marker')) {
    return defaultConflictScanCursor();
  }
  return {
    v: 1,
    active: {
      after: raw.active.after ?? null,
      epoch: raw.active.epoch ?? null,
      pageSize: raw.active.pageSize,
      timeoutFailures: raw.active.timeoutFailures,
      backoffUntil: raw.active.backoffUntil,
    },
    resolved: {
      after: raw.resolved.after ?? null,
      epoch: raw.resolved.epoch ?? null,
      pageSize: raw.resolved.pageSize,
      timeoutFailures: raw.resolved.timeoutFailures,
      backoffUntil: raw.resolved.backoffUntil,
    },
    nextStream: raw.nextStream,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

export async function saveConflictScanCursor(dataDir, cursor) {
  const value = {
    v: 1,
    active: cursor.active,
    resolved: cursor.resolved,
    nextStream: cursor.nextStream,
    updatedAt: cursor.updatedAt,
  };
  return writeBoundedState(dataDir, 'conflict-scan-cursor.json', value, CONFLICT_SCAN_CURSOR_MAX_BYTES);
}

export function defaultPhaseSScanCursor() {
  return { v: 1, outbox: null, classifier: null, updatedAt: 0 };
}

export function phaseSScanCursorPath(dataDir) {
  return join(reconcileDir(dataDir), 'phase-s-scan-cursor.json');
}

export async function loadPhaseSScanCursor(dataDir) {
  const raw = await readJsonSafe(phaseSScanCursorPath(dataDir), null);
  if (!validCursorObject(raw) || raw.v !== 1) return defaultPhaseSScanCursor();
  // outbox uses {dir, afterEntry}; classifier uses {area, afterEntry}
  const outboxValid = raw.outbox === null || (validCursorObject(raw.outbox)
    && ['active', 'dead', 'reintent', 'reintent-terminal'].includes(raw.outbox.dir)
    && (raw.outbox.afterEntry === null || (typeof raw.outbox.afterEntry === 'string' && raw.outbox.afterEntry.length <= 256)));
  const classifierValid = raw.classifier === null || (validCursorObject(raw.classifier)
    && ['active', 'replaced'].includes(raw.classifier.area)
    && (raw.classifier.afterEntry === null || (typeof raw.classifier.afterEntry === 'string' && raw.classifier.afterEntry.length <= 256)));
  if (!outboxValid || !classifierValid) return defaultPhaseSScanCursor();
  return {
    v: 1,
    outbox: raw.outbox,
    classifier: raw.classifier,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

export async function savePhaseSScanCursor(dataDir, cursor) {
  return writeBoundedState(dataDir, 'phase-s-scan-cursor.json', {
    v: 1,
    outbox: cursor.outbox ?? null,
    classifier: cursor.classifier ?? null,
    updatedAt: cursor.updatedAt,
  }, PHASE_S_SCAN_CURSOR_MAX_BYTES);
}

export function cleanupCursorPath(dataDir) {
  return join(reconcileDir(dataDir), 'cleanup-cursor.json');
}

export async function loadCleanupCursor(dataDir) {
  const raw = await readJsonSafe(cleanupCursorPath(dataDir), null);
  if (!validCursorObject(raw) || raw.v !== 1) return { v: 1, dir: 'done', afterEntry: null, updatedAt: 0 };
  const dirs = ['done', 'jobs', 'conflicts'];
  if (!dirs.includes(raw.dir)) return { v: 1, dir: 'done', afterEntry: null, updatedAt: 0 };
  return {
    v: 1,
    dir: raw.dir,
    afterEntry: typeof raw.afterEntry === 'string' && raw.afterEntry.length <= 256 ? raw.afterEntry : null,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

export async function saveCleanupCursor(dataDir, cursor) {
  return writeBoundedState(dataDir, 'cleanup-cursor.json', {
    v: 1, dir: cursor.dir, afterEntry: cursor.afterEntry ?? null, updatedAt: cursor.updatedAt,
  }, CLEANUP_CURSOR_MAX_BYTES);
}

export function pendingMarkerRepairPath(dataDir) {
  return join(reconcileDir(dataDir), 'pending-marker-repair.json');
}

export async function loadPendingMarkerRepair(dataDir, now = Date.now()) {
  const raw = await readJsonSafe(pendingMarkerRepairPath(dataDir), null);
  const empty = { v: 1, entries: [], updatedAt: 0 };
  if (!validCursorObject(raw) || raw.v !== 1 || !Array.isArray(raw.entries)) return empty;
  const cutoff = now - PENDING_MARKER_REPAIR_TTL_MS;
  const entries = [];
  for (const entry of raw.entries) {
    if (!validCursorObject(entry) || typeof entry.k !== 'string' || !KEY32_RE.test(entry.k)
      || !Array.isArray(entry.ts)) continue;
    const ts = entry.ts.filter((t) => typeof t === 'number' && Number.isFinite(t) && t > cutoff).slice(-PENDING_MARKER_REPAIR_MAX_PER_KEY);
    if (ts.length > 0) entries.push({ k: entry.k, ts });
  }
  return { v: 1, entries: entries.slice(0, PENDING_MARKER_REPAIR_MAX_ENTRIES), updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0 };
}

export function pendingMarkerRepairKey({ jobId, conflictId, scopeHash, evidenceHash }) {
  return sha256Hex(canonicalJson({ v: 1, jobId, conflictId, scopeHash, evidenceHash })).slice(0, 32);
}

/**
 * Fixed 8-entry store, no LRU eviction of unexpired entries; per-key <=3/24h.
 * Returns {allowed, warning, key}.
 */
export async function recordPendingMarkerRepair(dataDir, input, now = Date.now()) {
  const key = pendingMarkerRepairKey(input);
  const state = await loadPendingMarkerRepair(dataDir, now);
  const existing = state.entries.find((entry) => entry.k === key);
  if (existing) {
    if (existing.ts.length >= PENDING_MARKER_REPAIR_MAX_PER_KEY) {
      return { allowed: false, warning: 'pending_marker_repair_exhausted', key };
    }
    existing.ts.push(now);
    state.updatedAt = now;
    await writeBoundedState(dataDir, 'pending-marker-repair.json', state, PENDING_MARKER_REPAIR_MAX_BYTES);
    return { allowed: true, warning: null, key };
  }
  if (state.entries.length >= PENDING_MARKER_REPAIR_MAX_ENTRIES) {
    return { allowed: false, warning: 'pending_marker_repair_store_full', key };
  }
  state.entries.push({ k: key, ts: [now] });
  state.updatedAt = now;
  await writeBoundedState(dataDir, 'pending-marker-repair.json', state, PENDING_MARKER_REPAIR_MAX_BYTES);
  return { allowed: true, warning: null, key };
}

export function phaseQStatePath(dataDir) {
  return join(reconcileDir(dataDir), 'phase-q-state.json');
}

export function defaultPhaseQState() {
  return {
    v: 1,
    nextAttemptAt: 0,
    noProgressCount: 0,
    lastAttemptAt: 0,
    lastOutcome: 'idle',
    updatedAt: 0,
  };
}

export async function loadPhaseQState(dataDir) {
  const raw = await readJsonSafe(phaseQStatePath(dataDir), null);
  const outcomes = ['archived', 'cleaned', 'still_full', 'stop_failed', 'idle'];
  if (!validCursorObject(raw) || raw.v !== 1 || !outcomes.includes(raw.lastOutcome)
    || typeof raw.nextAttemptAt !== 'number' || typeof raw.noProgressCount !== 'number'
    || !Number.isInteger(raw.noProgressCount) || raw.noProgressCount < 0
    || typeof raw.lastAttemptAt !== 'number' || typeof raw.updatedAt !== 'number') {
    return defaultPhaseQState();
  }
  return {
    v: 1,
    nextAttemptAt: raw.nextAttemptAt,
    noProgressCount: raw.noProgressCount,
    lastAttemptAt: raw.lastAttemptAt,
    lastOutcome: raw.lastOutcome,
    updatedAt: raw.updatedAt,
  };
}

export async function savePhaseQState(dataDir, state) {
  return writeBoundedState(dataDir, 'phase-q-state.json', {
    v: 1,
    nextAttemptAt: state.nextAttemptAt ?? 0,
    noProgressCount: state.noProgressCount ?? 0,
    lastAttemptAt: state.lastAttemptAt ?? 0,
    lastOutcome: state.lastOutcome ?? 'idle',
    updatedAt: state.updatedAt ?? 0,
  }, PHASE_Q_STATE_MAX_BYTES);
}
