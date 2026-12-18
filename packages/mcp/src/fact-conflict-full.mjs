// C2.3 fact_conflict marker full domain predicate (daemon side, read-only).
//
// Reuses C2.2 frozen formulas + 06f987ad legacy freeform note filtering + internal exclusion:
//   - active canonical group from filtered FactIndex active entries (or supplied group provider);
//   - readable-side node/history proof all-side/anti-forgery hardened (r14 P2-2);
//   - zero-side/deleted/purged/legacy-only require job/done domain binding via kept job (r14 P2-3/P2-5);
//   - historical old-H→new-H evolution only compares current canonical H when same conflictId + same evidence.

import { domainOfNamespace, isLegacyFreeformNoteNode } from '@mebular/core';
import { canonicalJson, sha256Hex } from './reconcile-safe-lock.mjs';
import { factConflictIdFor, factConflictKeyHash, conflictFactTriple } from './fact-resolve.mjs';
import { factIndexObjectHash } from './fact-index.mjs';
import { isFactConflictMarkerShape } from './fact-conflict-shape.mjs';
import { FACT_CONFLICT_HEX64_RE } from './fact-conflict-contract.mjs';
import { jobDedupeKey, jobIdOf } from './reconcile-jobs.mjs';

const OPEN_VALID_TO = 9999999999999;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isInternalNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.metadata && node.metadata.internal === true) return true;
  const namespace = typeof node.namespace === 'string' ? node.namespace : '';
  return namespace.startsWith('__') && namespace !== '__policy__';
}

export function factConflictEvidenceHash({ keyHash, conflictId, sideIds, objectHashes }) {
  return sha256Hex(canonicalJson({
    v: 1,
    kind: 'fact_conflict',
    keyHash,
    conflictId,
    sideIds,
    objectHashes,
  }));
}

function activeEntry(entry, now) {
  return entry && entry.lifecycleState === 'active'
    && (typeof entry.validTo === 'number' ? entry.validTo : OPEN_VALID_TO) > now;
}

function isLegacyNoteEntry(entry, userId) {
  return Boolean(entry)
    && entry.legacyFreeformNoteCandidate === true
    && entry.subjectKey === userId
    && entry.predicateKey === 'note';
}

function buildGroupFromEntries({ domain, subjectKey, predicateKey, entries, cardinality, now }) {
  const active = [];
  for (const entry of entries ?? []) {
    if (!activeEntry(entry, now)) continue;
    if (entry.internal === true) continue;
    active.push(entry);
  }
  if (active.length < 2) return null;
  if (cardinality !== 'functional') return null;
  const objectKeys = [];
  for (const entry of active) {
    if (!objectKeys.includes(entry.objectKey)) objectKeys.push(entry.objectKey);
  }
  if (objectKeys.length <= 1) return null;
  const sorted = [...active].sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  const sideIds = sorted.map((entry) => entry.nodeId);
  const keyHash = factConflictKeyHash(domain, subjectKey, predicateKey);
  const conflictId = factConflictIdFor(keyHash, sideIds);
  const objectHashes = [...new Set(sorted.map((entry) => entry.objectHash))].sort();
  return {
    keyHash,
    conflictId,
    sideIds,
    sideCount: sideIds.length,
    cardinality,
    objectHashes,
    evidenceHash: factConflictEvidenceHash({ keyHash, conflictId, sideIds, objectHashes }),
  };
}

async function resolveActiveGroup(marker, readContext, actualUserId, now) {
  if (typeof readContext.activeGroupFor === 'function') {
    try {
      const group = await readContext.activeGroupFor(marker.keyHash);
      if (!group) return null;
      if (group.keyHash && group.keyHash !== marker.keyHash) return null;
      return {
        keyHash: marker.keyHash,
        conflictId: group.conflictId,
        sideIds: [...group.sideIds].sort(),
        sideCount: group.sideCount ?? group.sideIds.length,
        cardinality: group.cardinality ?? 'functional',
        objectHashes: group.objectHashes ?? [],
        evidenceHash: group.evidenceHash ?? factConflictEvidenceHash({
          keyHash: marker.keyHash,
          conflictId: group.conflictId,
          sideIds: [...group.sideIds].sort(),
          objectHashes: group.objectHashes ?? [],
        }),
      };
    } catch {
      return null;
    }
  }
  const factIndex = readContext.factIndex;
  if (!factIndex || !factIndex.byDomainKey) return null;
  const registry = readContext.registry;
  for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
    for (const [bucketKey, rawEntries] of buckets.entries()) {
      const sep = bucketKey.indexOf('\u0000');
      const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
      const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
      if (factConflictKeyHash(domain, subjectKey, predicateKey) !== marker.keyHash) continue;
      const entries = (rawEntries ?? []).filter((entry) => !isLegacyNoteEntry(entry, actualUserId));
      const cardinality = registry && typeof registry.lookup === 'function'
        ? (registry.lookup(domain, predicateKey)?.cardinality ?? 'unknown')
        : (readContext.cardinalityFor?.(domain, predicateKey) ?? 'unknown');
      return buildGroupFromEntries({
        domain, subjectKey, predicateKey, entries, cardinality, now,
      });
    }
  }
  return null;
}

async function readNodeFor(marker, readContext, nodeId) {
  if (isPlainObject(readContext.nodesById) && readContext.nodesById[nodeId] !== undefined) {
    return readContext.nodesById[nodeId];
  }
  if (typeof readContext.readNode === 'function') {
    try {
      return await readContext.readNode(nodeId);
    } catch {
      return null;
    }
  }
  if (readContext.view && typeof readContext.view.getNode === 'function') {
    try {
      return await readContext.view.getNode(nodeId);
    } catch {
      return null;
    }
  }
  if (typeof readContext.getNode === 'function') {
    try {
      return await readContext.getNode(nodeId);
    } catch {
      return null;
    }
  }
  return null;
}

async function collectJobs(marker, readContext) {
  const byId = new Map();
  if (Array.isArray(readContext.jobs)) {
    for (const job of readContext.jobs) {
      if (isPlainObject(job) && typeof job.jobId === 'string') byId.set(job.jobId, job);
    }
  }
  if (typeof readContext.listJobs === 'function') {
    try {
      const jobs = await readContext.listJobs();
      if (Array.isArray(jobs)) {
        for (const job of jobs) {
          if (isPlainObject(job) && typeof job.jobId === 'string') byId.set(job.jobId, job);
        }
      }
    } catch { /* ignore */ }
  }
  if (typeof readContext.readJob === 'function') {
    const ids = new Set();
    if (typeof marker.jobId === 'string') ids.add(marker.jobId);
    for (const id of ids) {
      try {
        const job = await readContext.readJob(id);
        if (isPlainObject(job) && typeof job.jobId === 'string') byId.set(job.jobId, job);
      } catch { /* ignore */ }
    }
  }
  // Also load jobs referenced by done summaries.
  const doneMap = new Map();
  const addDone = (doneValue, filenameHint = null) => {
    let done = doneValue;
    let filename = filenameHint;
    if (isPlainObject(doneValue) && isPlainObject(doneValue.done)) {
      done = doneValue.done;
      if (typeof doneValue.filename === 'string') filename = doneValue.filename;
      else if (typeof doneValue.name === 'string') filename = doneValue.name;
    }
    if (!isPlainObject(done)) return;
    if (typeof filename !== 'string') {
      const byIdMap = readContext.doneFilenames ?? readContext.doneFileNames ?? readContext.filenames;
      if (isPlainObject(byIdMap) && typeof done.jobId === 'string' && typeof byIdMap[done.jobId] === 'string') {
        filename = byIdMap[done.jobId];
      } else if (typeof done._filename === 'string') {
        filename = done._filename;
      } else if (typeof done.filename === 'string') {
        filename = done.filename;
      }
    }
    const key = done.jobId ?? Symbol('done');
    doneMap.set(key, { done, filename: typeof filename === 'string' ? filename : null });
  };
  if (Array.isArray(readContext.dones)) {
    for (const entry of readContext.dones) addDone(entry);
  }
  if (typeof readContext.listDones === 'function') {
    try {
      const list = await readContext.listDones();
      if (Array.isArray(list)) {
        for (const entry of list) addDone(entry);
      }
    } catch { /* ignore */ }
  }
  if (typeof marker.jobId === 'string' && typeof readContext.readDone === 'function') {
    try {
      const done = await readContext.readDone(marker.jobId);
      if (isPlainObject(done)) addDone(done, readContext.doneFilename ?? null);
    } catch { /* ignore */ }
  }
  const relevantDones = [...doneMap.values()].filter(({ done }) => {
    if (!isPlainObject(done)) return false;
    if (typeof marker.jobId === 'string') return done.jobId === marker.jobId;
    return true;
  });
  for (const { done } of relevantDones) {
    const jobId = typeof done.jobId === 'string' ? done.jobId : null;
    if (jobId && !byId.has(jobId) && typeof readContext.readJob === 'function') {
      try {
        const job = await readContext.readJob(jobId);
        if (isPlainObject(job) && typeof job.jobId === 'string') byId.set(job.jobId, job);
      } catch { /* ignore */ }
    }
  }
  return { jobs: byId, dones: relevantDones };
}

function jobMatchesMarker(job, marker, requireExactJobId) {
  if (!isPlainObject(job)) return false;
  if (job.kind !== 'fact_conflict') return false;
  if (job.conflictId !== marker.conflictId) return false;
  if (job.scopeHash !== marker.keyHash) return false;
  if (typeof job.evidenceHash !== 'string' || !FACT_CONFLICT_HEX64_RE.test(job.evidenceHash)) return false;
  if (requireExactJobId) {
    if (typeof job.jobId !== 'string' || job.jobId !== marker.jobId) return false;
  }
  return true;
}

async function readableHistoricalEvidenceHash(marker, readContext) {
  if (marker.truncated === true || marker.sideCount !== marker.sideIds.length
    || marker.sideIds.length < 2) return null;
  const objectHashes = [];
  for (const sideId of marker.sideIds) {
    const node = await readNodeFor(marker, readContext, sideId);
    if (!node || (node.type !== 'fact' && node.type !== 'preference')) return null;
    if (typeof node.deletedAt === 'number' || node.deleted === true
      || node.type === 'tombstone' || node.metadata?.tombstone === true) return null;
    if (isInternalNode(node)) return null;
    const triple = conflictFactTriple(node.content);
    if (!triple || typeof triple.object !== 'string') return null;
    objectHashes.push(factIndexObjectHash(triple.object));
  }
  const sortedObjects = [...new Set(objectHashes)].sort();
  if (factConflictIdFor(marker.keyHash, marker.sideIds) !== marker.conflictId) return null;
  return factConflictEvidenceHash({
    keyHash: marker.keyHash,
    conflictId: marker.conflictId,
    sideIds: [...marker.sideIds].sort(),
    objectHashes: sortedObjects,
  });
}

async function sameCompleteEvidence(marker, readContext, group) {
  if (!group) return false;
  if (group.conflictId !== marker.conflictId) return false;
  if (group.sideCount !== marker.sideCount || group.sideIds.length !== marker.sideIds.length) return false;
  if (!marker.sideIds.every((id, index) => group.sideIds[index] === id)) return false;
  const computed = await readableHistoricalEvidenceHash(marker, readContext);
  return computed !== null && computed === group.evidenceHash;
}

/**
 * Resolve a valid job/done domain binding.
 * done summaries must link through done.jobId to a retained job with same binding.
 */
async function resolveBinding(marker, readContext, group) {
  const { jobs, dones } = await collectJobs(marker, readContext);
  const exactJobId = typeof marker.jobId === 'string';
  const candidates = [];
  for (const job of jobs.values()) {
    if (!jobMatchesMarker(job, marker, exactJobId)) continue;
    candidates.push({ jobId: job.jobId, evidenceHash: job.evidenceHash, kind: 'job' });
  }
  let inconsistent = false;
  const validDoneShape = (done, doneFilename, requireFilename) => {
    if (!isPlainObject(done)) return false;
    if (done.version !== 1) return false;
    if (done.kind !== 'reconcile_job_done') return false;
    if (done.kindOfJob !== 'fact_conflict') return false;
    const legalPair = (done.status === 'done' && done.outcome === 'completed')
      || (done.status === 'conflict_terminal' && done.outcome === 'conflict_terminal')
      || (done.status === 'cancelled' && done.outcome === 'cancelled');
    if (!legalPair) return false;
    if (typeof done.jobId !== 'string' || !/^rj_[0-9a-f]{32}$/.test(done.jobId)) return false;
    if (typeof done.dedupeKey !== 'string' || !FACT_CONFLICT_HEX64_RE.test(done.dedupeKey)) return false;
    if (done.jobId !== jobIdOf(done.dedupeKey)) return false;
    if (typeof done.evidenceHash !== 'string' || !FACT_CONFLICT_HEX64_RE.test(done.evidenceHash)) return false;
    if (requireFilename && (typeof doneFilename !== 'string' || doneFilename.length === 0)) return false;
    if (typeof doneFilename === 'string' && doneFilename.length > 0) {
      const base = doneFilename.includes('/') ? doneFilename.slice(doneFilename.lastIndexOf('/') + 1)
        : (doneFilename.includes('\\') ? doneFilename.slice(doneFilename.lastIndexOf('\\') + 1) : doneFilename);
      if (base !== `rj_${done.jobId}.json`) return false;
    }
    if (done.reopenCondition !== undefined && done.reopenCondition !== null
      && done.reopenCondition !== 'evidence_changed') return false;
    let recomputed;
    try {
      recomputed = jobDedupeKey({
        v: 1,
        kind: 'fact_conflict',
        scopeHash: marker.keyHash,
        lineageRootId: null,
        conflictId: marker.conflictId,
        evidenceHash: done.evidenceHash,
      });
    } catch {
      return false;
    }
    return recomputed === done.dedupeKey;
  };
  for (const doneEntry of dones) {
    const done = doneEntry?.done;
    const doneFilename = doneEntry?.filename ?? null;
    if (!isPlainObject(done)) continue;
    const jobId = typeof done.jobId === 'string' ? done.jobId : null;
    if (!jobId) continue;
    if (exactJobId && jobId !== marker.jobId) continue;
    const job = jobs.get(jobId) ?? null;
    if (job) {
      // Retained job + done same jobId: both must be valid and consistent, else fail-closed.
      if (!jobMatchesMarker(job, marker, exactJobId)
        || !validDoneShape(done, doneFilename, false)
        || job.evidenceHash !== done.evidenceHash) {
        inconsistent = true;
        continue;
      }
      candidates.push({ jobId, evidenceHash: done.evidenceHash, kind: 'done' });
      continue;
    }
    // Historical done-only fallback: compact done summary can outlive the 24h job
    // (retained 30d with terminal marker). Require strict frozen schema + filename + recomputed dedupeKey.
    if (!validDoneShape(done, doneFilename, true)) continue;
    if (exactJobId && done.jobId !== marker.jobId) continue;
    candidates.push({ jobId: done.jobId, evidenceHash: done.evidenceHash, kind: 'done' });
  }
  if (inconsistent) return null;
  if (candidates.length === 0) return null;

  // Normal untruncated readable full sides: recompute historical canonical H and require
  // job/done H match (forged H fail-closed). If sides not fully readable, keep historical
  // binding H unrefuted. Same conflictId+complete evidence also compares current group H.
  const historicalH = await readableHistoricalEvidenceHash(marker, readContext);
  const currentGroupMatchesSides = Boolean(group
    && group.conflictId === marker.conflictId
    && group.sideCount === marker.sideCount
    && Array.isArray(group.sideIds) && group.sideIds.length === marker.sideIds.length
    && marker.sideIds.every((id, index) => group.sideIds[index] === id));
  const currentProjectionVerified = historicalH !== null && currentGroupMatchesSides
    && historicalH === group.evidenceHash;
  for (const candidate of candidates) {
    if (historicalH !== null && candidate.evidenceHash !== historicalH) {
      // readNode returns current nodes, not stored history: when current nodes match the
      // active canonical group, a candidate old H may be legitimate historical evolution.
      // Otherwise readable unchanged nodes prove the forged H mismatch -> fail closed.
      if (!currentProjectionVerified) continue;
      return candidate;
    }
    if (historicalH === null && await sameCompleteEvidence(marker, readContext, group)
      && candidate.evidenceHash !== group.evidenceHash) continue;
    return candidate;
  }
  return null;
}

function sameGroupAsMarker(group, marker) {
  if (!group) return false;
  if (group.keyHash !== marker.keyHash) return false;
  if (group.conflictId !== marker.conflictId) return false;
  if (group.sideCount !== marker.sideCount) return false;
  if (group.sideIds.length < marker.sideIds.length) return false;
  for (let i = 0; i < marker.sideIds.length; i += 1) {
    if (group.sideIds[i] !== marker.sideIds[i]) return false;
  }
  return true;
}

/**
 * Full daemon-side domain predicate. Async read-only; never writes storage/marker/FactIndex.
 */
export async function isFactConflictMarkerFull(marker, readContext = {}) {
  if (!isFactConflictMarkerShape(marker)) return false;
  const context = isPlainObject(readContext) ? readContext : {};
  const actualUserId = typeof context.actualUserId === 'string' && context.actualUserId.length > 0
    ? context.actualUserId
    : 'user';
  const now = typeof context.now === 'number' ? context.now : Date.now();
  const group = await resolveActiveGroup(marker, context, actualUserId, now);
  const zeroSide = marker.sideIds.length === 0;

  // Zero-side C2.2 terminal marker always requires non-null jobId + binding (③).
  // Zero-side marker carries no side/object evidence identity, so a current group with the
  // same conflictId cannot prove same complete evidence; never refute historical H by new H.
  if (zeroSide) {
    if (typeof marker.jobId !== 'string' || marker.jobId.length === 0) return false;
    const binding = await resolveBinding(marker, context, group);
    return binding !== null;
  }

  // ① Active canonical group proof (filtered legacy note + internal excluded).
  if (sameGroupAsMarker(group, marker)) {
    if (typeof marker.jobId === 'string') {
      const binding = await resolveBinding(marker, context, group);
      if (!binding) return false;
      return true;
    }
    // Normal untruncated/truncated marker matching active canonical group; jobId null allowed here.
    return true;
  }

  // ② Readable-side node/history proof.
  let anyLegacy = false;
  let missing = false;
  let mismatch = false;
  const allNodes = [];
  for (const sideId of marker.sideIds) {
    const node = await readNodeFor(marker, context, sideId);
    if (!node) {
      missing = true;
      continue;
    }
    if (typeof node.deletedAt === 'number' || node.deleted === true
      || node.type === 'tombstone' || node.metadata?.tombstone === true) {
      // Deleted/tombstone sides cannot prove marker full; force branch ③ job/done binding.
      missing = true;
      continue;
    }
    if (isInternalNode(node)) return false;
    if (node.type !== 'fact' && node.type !== 'preference') {
      mismatch = true;
      continue;
    }
    const triple = conflictFactTriple(node.content);
    if (!triple) {
      mismatch = true;
      continue;
    }
    if (isLegacyFreeformNoteNode(node, triple, actualUserId)) {
      anyLegacy = true;
      allNodes.push({ node, triple, legacy: true });
      continue;
    }
    const domain = domainOfNamespace(typeof node.namespace === 'string' ? node.namespace : 'default');
    if (domain.startsWith('__') && domain !== '__policy__') return false;
    const nodeKeyHash = factConflictKeyHash(domain, triple.subject, triple.predicate);
    if (nodeKeyHash !== marker.keyHash) {
      mismatch = true;
      continue;
    }
    allNodes.push({ node, triple, legacy: false });
  }
  if (mismatch) return false;
  if (!missing && !anyLegacy && allNodes.length === marker.sideIds.length) {
    if (marker.truncated === true || marker.sideCount > marker.sideIds.length) {
      // B: must use job/done binding.
    } else {
      if (marker.sideCount !== marker.sideIds.length || marker.sideCount < 2) return false;
      if (factConflictIdFor(marker.keyHash, marker.sideIds) !== marker.conflictId) return false;
      if (typeof marker.jobId === 'string') {
        const binding = await resolveBinding(marker, context, group);
        if (!binding) return false;
        return true;
      }
      return true;
    }
  }

  // ③ job/done domain binding fallback.
  if (zeroSide && typeof marker.jobId !== 'string') return false;
  const binding = await resolveBinding(marker, context, group);
  return binding !== null;
}

export { isFactConflictMarkerShape };
