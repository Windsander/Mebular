// Deletion ledger core: canonical JSONL ledger, guard-state CRDT accumulator, rebuild/query/guard entry points.
// S0 pure-library layer: no HTTP routing / runtime wiring here (S1/S2 wire this into capability & sidecar).
import fs from 'node:fs';
import path from 'node:path';
import {
  REASONS, RETENTION_MS, INCOMPLETE_REASON_CODES,
  isPlainObject, isSafeTime, safeStr, normalizeDomainValue, sha256Hex, canonicalJsonStrict, omitUndefinedKeys,
  parseAdditiveDeletion, parseMalScopeItem, parseV1ScopePlaceholder, parseScopeLossItem,
  encodeMalScopeItem, encodeV1ScopePlaceholder, encodeScopeLossItem,
  maxClock, deriveRealClockForDomain,
  normalizeEntryView, createDeletionIndex, indexViews,
  evaluateDeletion, queryDeletionService, pendingViewsForIntent, tombstoneIdForTarget, scopeTombstoneIdFor,
  validateWindowObservation, collectNodeOrigin, extractClientItemIdFromMetadata, isTypedHashFormat,
  HASH_KINDS, scopeWatermarkCoversEvent,
} from './deletion-origin-v2.mjs';
import {
  readLedgerFile, appendDeletionLedgerRow, rewriteDeletionLedgerFile, serializeLedgerRows,
  writeJsonAtomicDurable, readJsonFileSafe, ensureDir0700, statSignature, quarantineCorruptFile,
  parseLedgerBytes, validateDeletionLedgerRows, appendLineDurable, writeFileAtomicDurable,
} from './ledger-jsonl.mjs';

export const DELETION_LEDGER_FILE = 'deletion-ledger.jsonl';
export const DELETION_GUARD_STATE_FILE = 'deletion-guard-state.json';
export const DELETION_LEDGER_MIRROR_FILE = 'deletion-ledger-mirror.jsonl';

function _localUnavailable(message) {
  const error = new Error(message);
  error.code = 'deletion_ledger_unavailable';
  error.httpStatus = 503;
  return error;
}

function _localClone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function _localUtf8Compare(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

function _localUniqueSortedStrings(list) {
  const set = new Set();
  if (Array.isArray(list)) {
    for (const entry of list) if (typeof entry === 'string' && entry.length > 0) set.add(entry);
  }
  return [...set].sort(_localUtf8Compare);
}

function _localMaxOpt(a, b) {
  if (!isSafeTime(a)) return isSafeTime(b) ? b : undefined;
  if (!isSafeTime(b)) return a;
  return a >= b ? a : b;
}

function _localMinOpt(a, b) {
  if (!isSafeTime(a)) return isSafeTime(b) ? b : undefined;
  if (!isSafeTime(b)) return a;
  return a <= b ? a : b;
}

function _localMergeClockField(target, key, clock) {
  const merged = maxClock(target[key], clock);
  if (Object.keys(merged).length > 0) target[key] = merged;
  else delete target[key];
  return target;
}

// ---------- Guard-state CRDT accumulator ----------

function _localEmptyAcc() {
  return {
    tombCands: {},
    scopeCands: {},
    nonMalNodes: {},
    validScopeIds: {},
    scopeMaxT: {},
    scopeTMin: {},
    scopeTMax: {},
    scopeVcMax: {},
    sidCoverKeys: {},
    itemClock: {},
    nodeVc: {},
    maxSince: {},
    reasons: {},
    wmBase: {},
    validScopeVc: {},
  };
}

function _localEnsureStringList(acc, field, domain) {
  if (!isPlainObject(acc[field])) acc[field] = {};
  if (!Array.isArray(acc[field][domain])) acc[field][domain] = [];
  return acc[field][domain];
}

function _localEnsureMap(acc, field, domain) {
  if (!isPlainObject(acc[field])) acc[field] = {};
  if (!isPlainObject(acc[field][domain])) acc[field][domain] = {};
  return acc[field][domain];
}

export function createEmptyGuardState(initializedAt = 0) {
  return {
    version: 1,
    initializedAt: isSafeTime(initializedAt) ? initializedAt : 0,
    incompleteNamespaces: {},
    scopeGuardWatermark: {},
    acc: _localEmptyAcc(),
  };
}

function _localCanonicalizeAccValue(value) {
  if (Array.isArray(value)) {
    if (value.every((entry) => typeof entry === 'string')) return _localUniqueSortedStrings(value);
    return value.map((entry) => _localCanonicalizeAccValue(entry));
  }
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort(_localUtf8Compare)) {
    out[key] = _localCanonicalizeAccValue(value[key]);
  }
  return out;
}

function _localSeedAccFromState(state) {
  if (isPlainObject(state.acc)) {
    const cloned = _localClone(state.acc);
    for (const field of Object.keys(_localEmptyAcc())) {
      if (!isPlainObject(cloned[field])) cloned[field] = {};
    }
    return _localCanonicalizeAccValue(cloned);
  }
  const acc = _localEmptyAcc();
  const incomplete = isPlainObject(state.incompleteNamespaces) ? state.incompleteNamespaces : {};
  for (const [domain, ns] of Object.entries(incomplete)) {
    if (!isPlainObject(ns)) continue;
    const tombList = _localEnsureStringList(acc, 'tombCands', domain);
    for (const id of _localUniqueSortedStrings(ns.unresolvedTombstoneIds)) if (!tombList.includes(id)) tombList.push(id);
    const scopeList = _localEnsureStringList(acc, 'scopeCands', domain);
    for (const id of _localUniqueSortedStrings(ns.unresolvedScopeIds)) if (!scopeList.includes(id)) scopeList.push(id);
    acc.maxSince[domain] = _localMaxOpt(acc.maxSince[domain], isSafeTime(ns.since) ? ns.since : 0);
    if (isPlainObject(ns.reasonCodes)) {
      acc.reasons[domain] = _localUniqueSortedStrings([...(acc.reasons[domain] ?? []), ...Object.keys(ns.reasonCodes)]);
    } else {
      acc.reasons[domain] = _localUniqueSortedStrings([...(acc.reasons[domain] ?? []), ...(Array.isArray(ns.reasonCodes) ? ns.reasonCodes : [])]);
    }
    const clock = isPlainObject(ns.markedClock) ? maxClock(ns.markedClock, undefined) : {};
    const itemClock = _localEnsureMap(acc, 'itemClock', domain);
    for (const id of _localUniqueSortedStrings(ns.unresolvedTombstoneIds)) {
      itemClock[`t:${id}`] = maxClock(itemClock[`t:${id}`], clock);
    }
    for (const id of _localUniqueSortedStrings(ns.unresolvedScopeIds)) {
      itemClock[`s:${id}`] = maxClock(itemClock[`s:${id}`], clock);
    }
  }
  const wm = isPlainObject(state.scopeGuardWatermark) ? state.scopeGuardWatermark : {};
  for (const [domain, clock] of Object.entries(wm)) {
    if (!isPlainObject(clock)) continue;
    acc.wmBase[domain] = maxClock(acc.wmBase[domain], clock);
  }
  const deferred = isPlainObject(state.deferredScopeClocks) ? state.deferredScopeClocks : {};
  for (const [domain, clock] of Object.entries(deferred)) {
    if (!isPlainObject(clock)) continue;
    acc.validScopeVc[domain] = maxClock(acc.validScopeVc[domain], clock);
  }
  return _localCanonicalizeAccValue(acc);
}
export function ensureAcc(state) {
  const next = _localClone(state);
  if (!isPlainObject(next)) return createEmptyGuardState(0);
  if (!isPlainObject(next.incompleteNamespaces)) next.incompleteNamespaces = {};
  if (!isPlainObject(next.scopeGuardWatermark)) next.scopeGuardWatermark = {};
  next.version = 1;
  next.initializedAt = isSafeTime(next.initializedAt) ? next.initializedAt : 0;
  next.acc = _localSeedAccFromState(next);
  return next;
}

function _localConflictCovered(acc, domain, sid) {
  const tmax = acc.scopeTMax?.[domain]?.[sid];
  const keys = acc.sidCoverKeys?.[domain]?.[sid];
  if (!isSafeTime(tmax) || !Array.isArray(keys) || keys.length === 0) return false;
  for (const key of keys) {
    const maxT = acc.scopeMaxT?.[domain]?.[key];
    if (!isSafeTime(maxT) || !(maxT > tmax)) return false;
  }
  return true;
}

function _localSettleScopeCands(acc, domain, rawCands) {
  const maxTMap = isPlainObject(acc.scopeMaxT?.[domain]) ? acc.scopeMaxT[domain] : {};
  const validScopeIds = new Set(Array.isArray(acc.validScopeIds?.[domain]) ? acc.validScopeIds[domain] : []);
  const remaining = [];
  for (const item of _localUniqueSortedStrings(rawCands)) {
    if (item.startsWith('v1scope:')) {
      const p = parseV1ScopePlaceholder(item);
      if (p === null) { remaining.push(item); continue; }
      const key = `${p.scope}|${p.scope === 'thread' ? p.threadId : ''}`;
      const maxT = maxTMap[key];
      if (isSafeTime(maxT) && maxT >= p.deletedAt) continue;
      remaining.push(item);
      continue;
    }
    if (item.startsWith('malscope:')) {
      const m = parseMalScopeItem(item);
      if (m === null) { remaining.push(item); continue; }
      const key = `${m.scope}|${m.scope === 'thread' ? m.threadId : ''}`;
      const maxT = maxTMap[key];
      if (isSafeTime(maxT) && maxT >= m.deletedAt) continue;
      remaining.push(item);
      continue;
    }
    if (item.startsWith('sclost:')) {
      const m = parseScopeLossItem(item);
      if (m !== null && m.domain === domain && validScopeIds.has(m.scopeId)) continue;
      remaining.push(item);
      continue;
    }
    if (validScopeIds.has(item)) continue;
    remaining.push(item);
  }
  const tMinMap = isPlainObject(acc.scopeTMin?.[domain]) ? acc.scopeTMin[domain] : {};
  const tMaxMap = isPlainObject(acc.scopeTMax?.[domain]) ? acc.scopeTMax[domain] : {};
  const conflicts = [];
  for (const sid of Object.keys(tMaxMap)) {
    if (isSafeTime(tMinMap[sid]) && isSafeTime(tMaxMap[sid]) && tMinMap[sid] !== tMaxMap[sid]) {
      if (!_localConflictCovered(acc, domain, sid)) conflicts.push(sid);
    }
  }
  return { remaining, conflicts };
}

function _localDeriveDomainIncomplete(acc, domain) {
  const tombCands = _localUniqueSortedStrings(acc.tombCands?.[domain]);
  const nonMalNodes = new Set(_localUniqueSortedStrings(acc.nonMalNodes?.[domain]));
  const uT = tombCands.filter((id) => !nonMalNodes.has(id));
  const settled = _localSettleScopeCands(acc, domain, acc.scopeCands?.[domain]);
  const uSSet = new Set(settled.remaining);
  for (const conflictSid of settled.conflicts) uSSet.add(conflictSid);
  const uS = [...uSSet].sort(_localUtf8Compare);
  if (uT.length === 0 && uS.length === 0) return null;
  const itemClock = isPlainObject(acc.itemClock?.[domain]) ? acc.itemClock[domain] : {};
  const nodeVc = isPlainObject(acc.nodeVc?.[domain]) ? acc.nodeVc[domain] : {};
  const scopeVcMax = isPlainObject(acc.scopeVcMax?.[domain]) ? acc.scopeVcMax[domain] : {};
  const tMaxMap = isPlainObject(acc.scopeTMax?.[domain]) ? acc.scopeTMax[domain] : {};
  let markedClock = {};
  for (const id of uT) {
    markedClock = maxClock(markedClock, itemClock[`t:${id}`]);
    markedClock = maxClock(markedClock, nodeVc[id]);
  }
  for (const id of uS) {
    if (id.startsWith('v1scope:') || id.startsWith('malscope:') || id.startsWith('sclost:')) {
      markedClock = maxClock(markedClock, itemClock[`s:${id}`]);
    } else {
      markedClock = maxClock(markedClock, itemClock[`s:${id}`]);
      markedClock = maxClock(markedClock, scopeVcMax[id]);
    }
  }
  let since = isSafeTime(acc.maxSince?.[domain]) ? acc.maxSince[domain] : 0;
  for (const sid of settled.conflicts) since = _localMaxOpt(since, tMaxMap[sid]) ?? since;
  const reasons = new Set(Array.isArray(acc.reasons?.[domain]) ? acc.reasons[domain] : []);
  if (uS.some((id) => id.startsWith('malscope:')) || settled.conflicts.length > 0) reasons.add('malformed_scope_additive');
  if (uS.some((id) => id.startsWith('v1scope:'))) reasons.add('legacy_v1_scope_without_signed_evidence');
  if (uS.some((id) => id.startsWith('sclost:'))) reasons.add('scope_evidence_lost');
  let reasonCodes = [...reasons].filter((r) => INCOMPLETE_REASON_CODES.includes(r)).sort(_localUtf8Compare);
  if (reasonCodes.length === 0) reasonCodes = ['scope_evidence_lost'];
  return {
    domain,
    since,
    markedClock: _localCanonicalizeAccValue(markedClock),
    unresolvedTombstoneIds: uT,
    unresolvedScopeIds: uS,
    reasonCodes,
  };
}

export function deriveGuardStateView(state) {
  const s = _localClone(state);
  const base = isPlainObject(s) ? s : createEmptyGuardState(0);
  if (!isPlainObject(base.incompleteNamespaces)) base.incompleteNamespaces = {};
  if (!isPlainObject(base.scopeGuardWatermark)) base.scopeGuardWatermark = {};
  base.version = 1;
  base.initializedAt = isSafeTime(base.initializedAt) ? base.initializedAt : 0;
  const acc = _localSeedAccFromState(base);
  const domains = new Set();
  for (const field of Object.keys(_localEmptyAcc())) {
    for (const domain of Object.keys(acc[field] ?? {})) domains.add(domain);
  }
  const incompleteNamespaces = {};
  for (const domain of [...domains].sort(_localUtf8Compare)) {
    const entry = _localDeriveDomainIncomplete(acc, domain);
    if (entry !== null) incompleteNamespaces[domain] = entry;
  }
  const scopeGuardWatermark = {};
  const deferredScopeClocks = {};
  for (const domain of [...domains].sort(_localUtf8Compare)) {
    const wmBase = isPlainObject(acc.wmBase?.[domain]) ? acc.wmBase[domain] : {};
    const validVc = isPlainObject(acc.validScopeVc?.[domain]) ? acc.validScopeVc[domain] : {};
    if (incompleteNamespaces[domain]) {
      if (Object.keys(wmBase).length > 0) scopeGuardWatermark[domain] = _localCanonicalizeAccValue(wmBase);
      if (Object.keys(validVc).length > 0) deferredScopeClocks[domain] = _localCanonicalizeAccValue(validVc);
    } else {
      const merged = maxClock(wmBase, validVc);
      if (Object.keys(merged).length > 0) scopeGuardWatermark[domain] = _localCanonicalizeAccValue(merged);
    }
  }
  const out = {
    version: 1,
    initializedAt: base.initializedAt,
    incompleteNamespaces,
    scopeGuardWatermark,
  };
  if (Object.keys(deferredScopeClocks).length > 0) out.deferredScopeClocks = deferredScopeClocks;
  out.acc = _localCanonicalizeAccValue(acc);
  return out;
}

export function filterVerifiedGuardPool(candidateEvents, verifyEventFn) {
  if (typeof verifyEventFn !== 'function') throw _localUnavailable('verifyEventFn must be a function');
  const byId = new Map();
  const canonicalById = new Map();
  const events = Array.isArray(candidateEvents) ? candidateEvents : [];
  for (const event of events) {
    if (!isPlainObject(event)) continue;
    if (event.type !== 'node_deleted') continue;
    if (safeStr(event.id, 256) === undefined) continue;
    if (safeStr(event.namespace, 256) === undefined) continue;
    if (!isPlainObject(event.data)) continue;
    const vr = verifyEventFn(event);
    if (vr !== true && vr !== false) throw _localUnavailable('verifyEventFn must return boolean synchronously');
    if (vr !== true) continue;
    let canonical;
    try {
      canonical = canonicalJsonStrict(event);
    } catch {
      canonical = JSON.stringify(event);
    }
    if (byId.has(event.id)) {
      if (canonicalById.get(event.id) !== canonical) throw _localUnavailable(`duplicate event id with divergent bytes: ${event.id}`);
      continue;
    }
    byId.set(event.id, event);
    canonicalById.set(event.id, canonical);
  }
  return [...byId.values()].sort((a, b) => _localUtf8Compare(a.id, b.id));
}

function _localEventClock(event) {
  const vc = isPlainObject(event) ? event.vectorClock : undefined;
  if (vc === undefined || vc === null) return {};
  return maxClock(vc, undefined);
}

export function recordSignedNodeDeletedToGuardState(state, event, parseResult, nowFn) {
  void parseResult;
  void nowFn;
  let gs = ensureAcc(state);
  const domainRaw = isPlainObject(event) ? event.namespace : undefined;
  if (typeof domainRaw !== 'string' || domainRaw.length === 0) return deriveGuardStateView(gs);
  const domain = normalizeDomainValue(domainRaw);
  if (domain === undefined) return deriveGuardStateView(gs);
  const data = isPlainObject(event.data) ? event.data : {};
  const deletionTime = data.deletionTime;
  const pr = parseAdditiveDeletion(data, domainRaw, deletionTime);
  const scopeBadTime = Boolean(pr.deletionScopeV1 && !isSafeTime(deletionTime));
  const malScope = pr.malformedScope === true || scopeBadTime;
  const validScope = malScope ? undefined : pr.deletionScopeV1;
  const evClock = _localEventClock(event);
  const acc = gs.acc;
  const nodeId = safeStr(data.nodeId, 256);
  if (!malScope) {
    if (nodeId !== undefined) {
      const nonMal = _localEnsureStringList(acc, 'nonMalNodes', domain);
      if (!nonMal.includes(nodeId)) nonMal.push(nodeId);
      const nodeVcMap = _localEnsureMap(acc, 'nodeVc', domain);
      if (Object.keys(evClock).length > 0) nodeVcMap[nodeId] = maxClock(nodeVcMap[nodeId], evClock);
      const itemClock = _localEnsureMap(acc, 'itemClock', domain);
      if (Object.keys(evClock).length > 0) itemClock[`t:${nodeId}`] = maxClock(itemClock[`t:${nodeId}`], evClock);
    }
    if (validScope !== undefined) {
      const sid = validScope.scopeId;
      const validIds = _localEnsureStringList(acc, 'validScopeIds', domain);
      if (!validIds.includes(sid)) validIds.push(sid);
      const coverKey = `${validScope.scope}|${validScope.scope === 'thread' ? validScope.threadId : ''}`;
      const maxTMap = _localEnsureMap(acc, 'scopeMaxT', domain);
      maxTMap[coverKey] = _localMaxOpt(maxTMap[coverKey], deletionTime) ?? 0;
      const tMinMap = _localEnsureMap(acc, 'scopeTMin', domain);
      tMinMap[sid] = _localMinOpt(tMinMap[sid], deletionTime) ?? 0;
      const tMaxMap = _localEnsureMap(acc, 'scopeTMax', domain);
      tMaxMap[sid] = _localMaxOpt(tMaxMap[sid], deletionTime) ?? 0;
      const coverKeysMap = _localEnsureMap(acc, 'sidCoverKeys', domain);
      const keys = Array.isArray(coverKeysMap[sid]) ? coverKeysMap[sid] : [];
      if (!keys.includes(coverKey)) keys.push(coverKey);
      keys.sort(_localUtf8Compare);
      coverKeysMap[sid] = keys;
      if (Object.keys(evClock).length > 0) {
        const scopeVcMap = _localEnsureMap(acc, 'scopeVcMax', domain);
        scopeVcMap[sid] = maxClock(scopeVcMap[sid], evClock);
        const validVc = isPlainObject(acc.validScopeVc?.[domain]) ? acc.validScopeVc[domain] : {};
        acc.validScopeVc[domain] = maxClock(validVc, evClock);
        const itemClock = _localEnsureMap(acc, 'itemClock', domain);
        itemClock[`s:${sid}`] = maxClock(itemClock[`s:${sid}`], evClock);
      }
    }
  } else {
    const marker = encodeMalScopeItem(domain, data, event);
    const scopeCands = _localEnsureStringList(acc, 'scopeCands', domain);
    if (!scopeCands.includes(marker)) scopeCands.push(marker);
    const itemClock = _localEnsureMap(acc, 'itemClock', domain);
    if (Object.keys(evClock).length > 0) itemClock[`s:${marker}`] = maxClock(itemClock[`s:${marker}`], evClock);
    acc.maxSince[domain] = _localMaxOpt(acc.maxSince[domain], 0) ?? 0;
    acc.maxSince[domain] = _localMaxOpt(acc.maxSince[domain], isSafeTime(deletionTime) ? deletionTime : 0) ?? 0;
  }
  return deriveGuardStateView(gs);
}

export function markNamespaceIncomplete(state, mark) {
  if (!isPlainObject(mark)) throw _localUnavailable('markNamespaceIncomplete requires object');
  const domain = normalizeDomainValue(mark.domain);
  if (domain === undefined) throw _localUnavailable('markNamespaceIncomplete invalid domain');
  if (!isSafeTime(mark.now)) throw _localUnavailable('markNamespaceIncomplete invalid now');
  if (!INCOMPLETE_REASON_CODES.includes(mark.reasonCode)) throw _localUnavailable('markNamespaceIncomplete invalid reasonCode');
  const markedClock = isPlainObject(mark.markedClock) ? maxClock(mark.markedClock, undefined) : {};
  const gs = ensureAcc(state);
  const acc = gs.acc;
  const tombIds = _localUniqueSortedStrings(mark.unresolvedTombstoneIds);
  const scopeIds = _localUniqueSortedStrings(mark.unresolvedScopeIds);
  const tombCands = _localEnsureStringList(acc, 'tombCands', domain);
  for (const id of tombIds) if (!tombCands.includes(id)) tombCands.push(id);
  const scopeCands = _localEnsureStringList(acc, 'scopeCands', domain);
  for (const id of scopeIds) if (!scopeCands.includes(id)) scopeCands.push(id);
  acc.maxSince[domain] = _localMaxOpt(acc.maxSince[domain], mark.now) ?? mark.now;
  const reasons = _localEnsureStringList(acc, 'reasons', domain);
  if (!reasons.includes(mark.reasonCode)) reasons.push(mark.reasonCode);
  const itemClock = _localEnsureMap(acc, 'itemClock', domain);
  for (const id of tombIds) itemClock[`t:${id}`] = maxClock(itemClock[`t:${id}`], markedClock);
  for (const id of scopeIds) itemClock[`s:${id}`] = maxClock(itemClock[`s:${id}`], markedClock);
  return deriveGuardStateView(gs);
}

export function applyGuardInputs(priorGuardState, candidateEvents, externalMarks, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.verifyEventFn !== 'function') throw _localUnavailable('applyGuardInputs requires verifyEventFn');
  const pool = filterVerifiedGuardPool(candidateEvents, opts.verifyEventFn);
  let gs = isPlainObject(priorGuardState) ? ensureAcc(priorGuardState) : createEmptyGuardState(0);
  for (const event of pool) gs = recordSignedNodeDeletedToGuardState(gs, event, null, null);
  const marks = Array.isArray(externalMarks) ? externalMarks.filter((m) => isPlainObject(m)) : [];
  marks.sort((a, b) => _localUtf8Compare(canonicalJsonStrict(a), canonicalJsonStrict(b)));
  for (const mark of marks) gs = markNamespaceIncomplete(gs, mark);
  return deriveGuardStateView(gs);
}

export function scopeWatermarkCoversEventForState(state, event) {
  return scopeWatermarkCoversEvent(state, event);
}

export function listUncoveredScopeEvents(state, events) {
  const list = Array.isArray(events) ? events : [];
  return list.filter((event) => {
    if (!isPlainObject(event)) return false;
    const pr = parseAdditiveDeletion(event.data, event.namespace, event.data?.deletionTime);
    if (pr.deletionScopeV1 === undefined) return false;
    if (!isSafeTime(event.data?.deletionTime)) return false;
    return !scopeWatermarkCoversEvent(state, event);
  });
}

export function completeScopeWatermarkAfterVerifiedGapClosure(state, domain, localClock) {
  const dom = normalizeDomainValue(domain);
  if (dom === undefined) throw _localUnavailable('invalid domain');
  const clock = maxClock(localClock, undefined);
  const normalized = deriveGuardStateView(state);
  if (isPlainObject(normalized.incompleteNamespaces) && normalized.incompleteNamespaces[dom]) {
    throw _localUnavailable('cannot complete scope watermark while namespace incomplete');
  }
  const gs = ensureAcc(state);
  const acc = gs.acc;
  _localEnsureMap(acc, 'wmBase', dom);
  const validVc = isPlainObject(acc.validScopeVc?.[dom]) ? acc.validScopeVc[dom] : {};
  acc.wmBase[dom] = maxClock(maxClock(acc.wmBase[dom], clock), validVc);
  return deriveGuardStateView(gs);
}

export function deriveRealClockForDomainState(domain, state, signedNodeDeletedEvents, verifyEventFn) {
  const s = isPlainObject(state) ? state : {};
  const namespaceClocksByDomain = isPlainObject(s.namespaceClocksByDomain) ? s.namespaceClocksByDomain : {};
  const markedClockByDomain = isPlainObject(s.markedClockByDomain) ? s.markedClockByDomain : {};
  return deriveRealClockForDomain(domain, namespaceClocksByDomain, markedClockByDomain, signedNodeDeletedEvents, verifyEventFn);
}

export function migrateV1LedgerRows(rows, priorGuardState, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.verifyEventFn !== 'function') throw _localUnavailable('migrateV1LedgerRows requires verifyEventFn');
  const list = Array.isArray(rows) ? rows : [];
  const marks = [];
  const migratedRows = [];
  const clockCache = new Map();
  for (const row of list) {
    if (!isPlainObject(row)) continue;
    const isV1Scope = row.event === 'committed' && (row.scope === 'domain' || row.scope === 'thread');
    if (!isV1Scope) {
      migratedRows.push(row);
      continue;
    }
    const domain = normalizeDomainValue(row.domain);
    if (domain === undefined) throw _localUnavailable('v1 scope row missing valid domain');
    const scope = row.scope;
    if (!isSafeTime(row.deletedAt)) throw _localUnavailable('v1 scope row missing deletedAt');
    if (scope === 'thread' && safeStr(row.threadId, 160) === undefined) {
      throw _localUnavailable('v1 thread scope row missing threadId');
    }
    const placeholder = encodeV1ScopePlaceholder(scope, domain, row.threadId, row.deletedAt);
    if (placeholder === null) throw _localUnavailable('v1 scope placeholder invalid');
    if (!clockCache.has(domain)) {
      clockCache.set(domain, deriveRealClockForDomain(
        domain,
        opts.namespaceClocksByDomain,
        opts.markedClockByDomain,
        opts.signedNodeDeletedEvents,
        opts.verifyEventFn,
      ));
    }
    marks.push({
      domain,
      reasonCode: 'legacy_v1_scope_without_signed_evidence',
      now: row.deletedAt,
      markedClock: clockCache.get(domain),
      unresolvedTombstoneIds: [],
      unresolvedScopeIds: [placeholder],
    });
  }
  const guardState = applyGuardInputs(priorGuardState, [], marks, { verifyEventFn: opts.verifyEventFn });
  return { migratedRows, guardState, marks };
}

export function settleLegacyV1ScopeByGovernanceRedelete(state, evidenceEvents, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.verifyEventFn !== 'function') throw _localUnavailable('settleLegacyV1ScopeByGovernanceRedelete requires verifyEventFn');
  const pool = filterVerifiedGuardPool(evidenceEvents, opts.verifyEventFn);
  const valid = pool.filter((event) => {
    const d = isPlainObject(event.data) ? event.data : {};
    if (!isSafeTime(d.deletionTime)) return false;
    const pr = parseAdditiveDeletion(d, event.namespace, d.deletionTime);
    return pr.deletionScopeV1 !== undefined && pr.malformedScope !== true;
  });
  if (valid.length === 0) throw _localUnavailable('governance redeletes require valid signed ScopeV1 evidence');
  let gs = isPlainObject(state) ? ensureAcc(state) : createEmptyGuardState(0);
  for (const event of valid) gs = recordSignedNodeDeletedToGuardState(gs, event, null, null);
  return deriveGuardStateView(gs);
}

// ---------- Rebuild from graph + signed events ----------

function _localTraceMirror(mirror, nodeId, verifiedEventsById) {
  const ids = isPlainObject(mirror) ? mirror.evidenceEventIds : undefined;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 16) return { present: true, traceable: false };
  if (ids.some((id) => safeStr(id, 128) === undefined)) return { present: true, traceable: false };
  const stripped = { ...mirror };
  delete stripped.evidenceEventIds;
  let strippedCanonical;
  try {
    strippedCanonical = canonicalJsonStrict(stripped);
  } catch {
    return { present: true, traceable: false };
  }
  for (const id of ids) {
    const event = verifiedEventsById.get(id);
    if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
    if (!isPlainObject(event.data) || event.data.nodeId !== nodeId) continue;
    for (const key of ['deletionOriginV1', 'deletionScopeV1']) {
      if (!isPlainObject(event.data[key])) continue;
      try {
        if (canonicalJsonStrict(event.data[key]) === strippedCanonical) return { present: true, traceable: true, kind: key };
      } catch { /* ignore */ }
    }
  }
  return { present: true, traceable: false };
}

function _localMetadataOrigin(meta, domain) {
  const prov = isPlainObject(meta.provenance) ? meta.provenance : {};
  const internal = isPlainObject(meta.internalObject) ? meta.internalObject : {};
  const content = isPlainObject(meta.content) ? meta.content : {};
  const idem = isPlainObject(meta.idempotency) ? meta.idempotency : {};
  let originIncomplete = false;
  const stringsFrom = (value, field) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { originIncomplete = true; return []; }
    const kept = [];
    for (const entry of value) {
      if (typeof entry === 'string' && entry.length >= 1 && entry.length <= 256) kept.push(entry);
      else originIncomplete = true;
    }
    void field;
    return kept;
  };
  const batchIds = [];
  const addOne = (value) => {
    if (value === undefined) return;
    if (typeof value === 'string' && value.length >= 1 && value.length <= 256) batchIds.push(value);
    else originIncomplete = true;
  };
  addOne(isPlainObject(prov.extraction) ? prov.extraction.batchId : undefined);
  addOne(prov.batchId);
  addOne(meta.batchId);
  addOne(idem.batchId);
  if (Array.isArray(meta.batchIds)) batchIds.push(...stringsFrom(meta.batchIds, 'batchIds'));
  const requestIds = [];
  const addReq = (value) => {
    if (value === undefined) return;
    if (typeof value === 'string' && value.length >= 1 && value.length <= 256) requestIds.push(value);
    else originIncomplete = true;
  };
  addReq(idem.requestId);
  addReq(meta.requestId);
  addReq(prov.requestId);
  if (Array.isArray(meta.requestIds)) requestIds.push(...stringsFrom(meta.requestIds, 'requestIds'));
  const sourceChunkIds = stringsFrom(meta.sourceChunkIds, 'sourceChunkIds');
  if (meta.sourceChunkId !== undefined) addOneChunk(sourceChunkIds, meta.sourceChunkId, () => { originIncomplete = true; });
  for (const container of [prov, meta]) {
    if (!isPlainObject(container)) continue;
    if (container.sourceChunkIds !== undefined) sourceChunkIds.push(...stringsFrom(container.sourceChunkIds, 'sourceChunkIds'));
    if (container.sourceChunkId !== undefined) addOneChunk(sourceChunkIds, container.sourceChunkId, () => { originIncomplete = true; });
    for (const field of ['evidence', 'spans', 'evidenceRefs']) {
      if (!Array.isArray(container[field])) continue;
      for (const entry of container[field]) {
        if (isPlainObject(entry) && typeof entry.sourceChunkId === 'string') sourceChunkIds.push(entry.sourceChunkId);
      }
    }
    if (isPlainObject(container.detailRef) && typeof container.detailRef.sourceChunkId === 'string') {
      sourceChunkIds.push(container.detailRef.sourceChunkId);
    }
  }
  const threadId = safeStr(content.threadId, 160) ?? safeStr(internal.threadId, 160) ?? safeStr(prov.threadId, 160);
  const clientItemId = extractClientItemIdFromMetadata(meta) ?? safeStr(idem.clientItemId, 256);
  return {
    originIncomplete,
    domain,
    threadId,
    clientItemId,
    batchIds: _localUniqueSortedStrings(batchIds),
    requestIds: _localUniqueSortedStrings(requestIds),
    sourceChunkIds: _localUniqueSortedStrings(sourceChunkIds).slice(0, 128),
  };
}

function addOneChunk(list, value, onInvalid) {
  if (typeof value === 'string' && value.length >= 1 && value.length <= 256) list.push(value);
  else onInvalid();
}

function _localOriginForTarget(origin, targetType, _targetId) {
  const o = {
    v: 1,
    targetType,
    domain: origin.domain,
  };
  for (const field of ['threadId', 'clientItemId', 'sourceChunkIds', 'batchIds', 'requestIds', 'contentHash', 'hashKind',
    'reason', 'deletionEpoch', 'operationId', 'deleteRequestId', 'actor']) {
    if (origin[field] !== undefined) o[field] = origin[field];
  }
  if (o.sourceChunkIds && o.sourceChunkIds.length === 0) delete o.sourceChunkIds;
  if (o.batchIds && o.batchIds.length === 0) delete o.batchIds;
  if (o.requestIds && o.requestIds.length === 0) delete o.requestIds;
  return o;
}

export function rebuildFromGraphModel(graphTombstones, signedNodeDeletedEvents, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.verifyEventFn !== 'function') throw _localUnavailable('rebuildFromGraphModel requires verifyEventFn');
  const pool = filterVerifiedGuardPool(signedNodeDeletedEvents, opts.verifyEventFn);
  const verifiedById = new Map(pool.map((event) => [event.id, event]));
  const eventsByNode = new Map();
  for (const event of pool) {
    const nodeId = safeStr(event.data?.nodeId, 256);
    if (nodeId === undefined) continue;
    if (!eventsByNode.has(nodeId)) eventsByNode.set(nodeId, []);
    eventsByNode.get(nodeId).push(event);
  }
  const graphByNode = new Map();
  for (const node of Array.isArray(graphTombstones) ? graphTombstones : []) {
    if (!isPlainObject(node)) continue;
    const id = safeStr(node.id, 256);
    if (id === undefined || !isSafeTime(node.deletedAt)) continue;
    const meta = isPlainObject(node.metadata) ? node.metadata : {};
    const internal = isPlainObject(meta.internalObject) ? meta.internalObject : {};
    const isDetail = node.type === 'detail_record' || internal.kind === 'detail_record';
    if (meta.internal === true && !isDetail) continue;
    graphByNode.set(id, node);
  }
  const nodeIds = new Set([...graphByNode.keys(), ...eventsByNode.keys()]);
  const rows = [];
  const marks = [];
  const seenTombstones = new Map();
  const scopeGroups = new Map();
  const localEpochByDomain = isPlainObject(opts.localEpochByDomain) ? opts.localEpochByDomain : {};
  for (const nodeId of [...nodeIds].sort(_localUtf8Compare)) {
    const node = graphByNode.get(nodeId) ?? null;
    const events = eventsByNode.get(nodeId) ?? [];
    const firstEvent = events[0] ?? null;
    const meta = node && isPlainObject(node.metadata) ? node.metadata : {};
    const internal = isPlainObject(meta.internalObject) ? meta.internalObject : {};
    const content = node && isPlainObject(node.content) ? node.content : {};
    const nodeDomain = node ? normalizeDomainValue(node.namespace) : undefined;
    const evDomain = firstEvent ? normalizeDomainValue(firstEvent.namespace) : undefined;
    if (node && node.namespace !== undefined && normalizeDomainValue(node.namespace) === undefined && firstEvent) {
      // invalid node namespace with a valid event namespace is a conflict only when both exist as strings
      throw _localUnavailable(`invalid namespace on node ${nodeId}`);
    }
    if (nodeDomain && evDomain && nodeDomain !== evDomain) throw _localUnavailable(`namespace conflict for ${nodeId}`);
    if (node && node.namespace !== undefined && normalizeDomainValue(node.namespace) === undefined && firstEvent === null) {
      throw _localUnavailable(`invalid namespace for graph tombstone ${nodeId}`);
    }
    const domain = nodeDomain ?? evDomain;
    if (domain === undefined) throw _localUnavailable(`missing domain for tombstone ${nodeId}`);
    const detailByNode = Boolean(node && (node.type === 'detail_record' || internal.kind === 'detail_record'));
    const detailByEvent = events.some((ev) => ev.data?.internalObjectKind === 'detail_record' || ev.data?.isDetail === true);
    const targetType = detailByNode || detailByEvent ? 'detail' : 'record';
    const deletedAt = node && isSafeTime(node.deletedAt)
      ? node.deletedAt
      : events.map((ev) => ev.data?.deletionTime).find((t) => isSafeTime(t));
    if (!isSafeTime(deletedAt)) throw _localUnavailable(`missing deletedAt for ${nodeId}`);
    let selectedOrigin;
    let malformedOriginSeen = false;
    let droppedFields = [];
    for (const event of events) {
      const pr = parseAdditiveDeletion(event.data, event.namespace, event.data?.deletionTime);
      if (pr.malformedOrigin === true) malformedOriginSeen = true;
      if (pr.originDroppedFields.length > 0) droppedFields = [...new Set([...droppedFields, ...pr.originDroppedFields])];
      if (pr.deletionOriginV1 !== undefined && selectedOrigin === undefined) selectedOrigin = pr.deletionOriginV1;
      if (pr.deletionScopeV1 !== undefined && isSafeTime(event.data?.deletionTime)) {
        const sig = canonicalJsonStrict({
          scopeId: pr.deletionScopeV1.scopeId,
          scope: pr.deletionScopeV1.scope,
          domain: pr.deletionScopeV1.domain,
          threadId: pr.deletionScopeV1.threadId ?? null,
          deletionTime: event.data.deletionTime,
        });
        if (!scopeGroups.has(pr.deletionScopeV1.scopeId)) scopeGroups.set(pr.deletionScopeV1.scopeId, []);
        scopeGroups.get(pr.deletionScopeV1.scopeId).push({
          scope: pr.deletionScopeV1, deletionTime: event.data.deletionTime, event, sig,
        });
      }
    }
    const metaOrigin = _localMetadataOrigin(meta, domain);
    let originIncomplete = malformedOriginSeen || droppedFields.length > 0 || metaOrigin.originIncomplete;
    if (meta.deletionOriginV1 !== undefined) {
      const trace = _localTraceMirror(meta.deletionOriginV1, nodeId, verifiedById);
      if (trace.present && !trace.traceable && selectedOrigin === undefined) originIncomplete = true;
    }
    if (selectedOrigin !== undefined && selectedOrigin.targetType !== targetType) {
      throw _localUnavailable(`origin targetType conflict for ${nodeId}`);
    }
    if (selectedOrigin !== undefined && selectedOrigin.domain !== domain) {
      throw _localUnavailable(`origin domain conflict for ${nodeId}`);
    }
    const operationId = selectedOrigin?.operationId
      ?? (firstEvent ? `delop_sync_${firstEvent.id}` : `delop_graph_${sha256Hex(`${nodeId}:${deletedAt}`).slice(0, 24)}`);
    const tombstoneId = tombstoneIdForTarget(operationId, targetType, nodeId);
    if (tombstoneId === undefined) throw _localUnavailable(`tombstoneId formula failed for ${nodeId}`);
    if (seenTombstones.has(tombstoneId)) {
      const prev = seenTombstones.get(tombstoneId);
      if (prev.nodeId !== nodeId || prev.deletedAt !== deletedAt || prev.targetType !== targetType) {
        throw _localUnavailable(`tombstoneId collision: ${tombstoneId}`);
      }
      continue;
    }
    seenTombstones.set(tombstoneId, { nodeId, deletedAt, targetType });
    const threadId = selectedOrigin?.threadId ?? metaOrigin.threadId;
    const clientItemId = selectedOrigin?.clientItemId ?? metaOrigin.clientItemId;
    const sourceChunkIds = selectedOrigin?.sourceChunkIds?.length ? selectedOrigin.sourceChunkIds : metaOrigin.sourceChunkIds;
    const batchIds = selectedOrigin?.batchIds?.length ? selectedOrigin.batchIds : metaOrigin.batchIds;
    const requestIds = selectedOrigin?.requestIds?.length ? selectedOrigin.requestIds : metaOrigin.requestIds;
    const reason = selectedOrigin?.reason
      ?? (REASONS.includes(meta.deletedReason) ? meta.deletedReason : (firstEvent ? 'remote_delete' : 'graph_tombstone_rebuild'));
    const deletionEpoch = selectedOrigin?.deletionEpoch
      ?? (isSafeTime(meta.deletionEpoch) ? meta.deletionEpoch : undefined)
      ?? (isSafeTime(localEpochByDomain[domain]) ? localEpochByDomain[domain] : undefined);
    let hashKind;
    let contentHash;
    if (selectedOrigin?.contentHash !== undefined && selectedOrigin?.hashKind !== undefined) {
      hashKind = selectedOrigin.hashKind;
      contentHash = selectedOrigin.contentHash;
    } else if (node) {
      const collected = collectNodeOrigin(node);
      if (collected.contentHash !== undefined && collected.hashKind !== undefined) {
        hashKind = collected.hashKind;
        contentHash = collected.contentHash;
      } else if (typeof meta.contentHash === 'string' && HASH_KINDS.includes(meta.hashKind) && isTypedHashFormat(meta.hashKind, meta.contentHash)) {
        hashKind = meta.hashKind;
        contentHash = meta.contentHash;
      }
    }
    const targets = [{
      targetType,
      targetId: nodeId,
      origin: _localOriginForTarget({
        domain,
        threadId,
        clientItemId,
        sourceChunkIds,
        batchIds,
        requestIds,
        contentHash,
        hashKind,
        reason,
        deletionEpoch,
        operationId: selectedOrigin?.operationId,
        deleteRequestId: selectedOrigin?.deleteRequestId,
        actor: selectedOrigin?.actor,
      }, targetType, nodeId),
    }];
    const row = {
      event: 'committed',
      recordType: 'deletion',
      ledgerVersion: 1,
      operationId,
      tombstoneId,
      scope: targetType,
      targetType,
      domain,
      deletedAt,
      reason,
      origin: firstEvent ? { source: 'sync', deviceId: firstEvent.author } : { source: 'local' },
      targets,
    };
    if (targetType === 'record') row.recordId = nodeId;
    else row.detailId = nodeId;
    if (threadId !== undefined) row.threadId = threadId;
    if (selectedOrigin?.actor !== undefined) row.actor = selectedOrigin.actor;
    const deleteRequestId = selectedOrigin?.deleteRequestId ?? safeStr(meta.deleteRequestId, 256);
    if (deleteRequestId !== undefined) row.deleteRequestId = deleteRequestId;
    const deletedBy = safeStr(node?.deletedBy, 256) ?? safeStr(firstEvent?.author, 256);
    if (deletedBy !== undefined) row.deletedBy = deletedBy;
    if (deletionEpoch !== undefined) row.deletionEpoch = deletionEpoch;
    if (clientItemId !== undefined) row.clientItemId = clientItemId;
    if (sourceChunkIds.length > 0) row.sourceChunkIds = sourceChunkIds;
    if (batchIds.length > 0) row.batchIds = batchIds;
    if (requestIds.length > 0) row.requestIds = requestIds;
    if (contentHash !== undefined) { row.contentHash = contentHash; row.hashKind = hashKind; }
    if (targetType === 'detail') {
      const related = [];
      for (const value of [content.recordIds, internal.recordIds]) {
        if (Array.isArray(value)) for (const id of value) if (safeStr(id, 256) !== undefined) related.push(id);
      }
      const sortedRelated = _localUniqueSortedStrings(related);
      if (sortedRelated.length > 0) row.recordIds = sortedRelated;
    }
    if (originIncomplete) row.originIncomplete = true;
    rows.push(row);
    if (node && meta.deletionScopeV1 !== undefined) {
      const rawMirror = meta.deletionScopeV1;
      if (isPlainObject(rawMirror)) {
        const trace = _localTraceMirror(rawMirror, nodeId, verifiedById);
        if (trace.present && !trace.traceable) {
          const scope = rawMirror.scope === 'thread' ? 'thread' : 'domain';
          const scopeId = safeStr(rawMirror.scopeId, 256) ?? `lostscope:${nodeId}`;
          const scopeDeletedAt = isSafeTime(rawMirror.deletedAt) ? rawMirror.deletedAt : deletedAt;
          const loss = encodeScopeLossItem(domain, scope, safeStr(rawMirror.threadId, 160), scopeId, scopeDeletedAt);
          if (loss !== null) {
            marks.push({
              domain,
              reasonCode: 'scope_evidence_lost',
              now: deletedAt,
              markedClock: isPlainObject(node.vectorClock) ? node.vectorClock : {},
              unresolvedTombstoneIds: [],
              unresolvedScopeIds: [loss],
            });
          }
        }
      }
    }
  }
  for (const slices of scopeGroups.values()) {
    const first = slices[0];
    const minT = slices.reduce((acc, s) => Math.min(acc, s.deletionTime), first.deletionTime);
    const maxT = slices.reduce((acc, s) => Math.max(acc, s.deletionTime), first.deletionTime);
    if (minT !== maxT) continue;
    const sigs = new Set(slices.map((s) => s.sig));
    if (sigs.size !== 1) continue;
    const { scope, deletionTime, event } = first;
    const tombstoneId = scopeTombstoneIdFor(scope.scopeId, scope.scope, scope.domain, scope.threadId);
    if (tombstoneId === undefined) continue;
    if (seenTombstones.has(tombstoneId)) {
      const prev = seenTombstones.get(tombstoneId);
      if (prev.scopeId !== scope.scopeId || prev.deletedAt !== deletionTime) throw _localUnavailable(`scope tombstoneId collision: ${tombstoneId}`);
      continue;
    }
    seenTombstones.set(tombstoneId, { scopeId: scope.scopeId, deletedAt: deletionTime });
    const pr = parseAdditiveDeletion(event.data, event.namespace, event.data?.deletionTime);
    const ao = pr.deletionOriginV1;
    const row = {
      event: 'committed',
      recordType: 'deletion',
      ledgerVersion: 1,
      operationId: scope.scopeId,
      scopeId: scope.scopeId,
      tombstoneId,
      scope: scope.scope,
      domain: scope.domain,
      deletedAt: deletionTime,
      reason: ao?.reason ?? 'remote_delete',
      origin: { source: 'sync', deviceId: event.author },
      targets: [],
    };
    if (scope.scope === 'thread') row.threadId = scope.threadId;
    if (ao?.actor !== undefined) row.actor = ao.actor;
    if (ao?.deleteRequestId !== undefined) row.deleteRequestId = ao.deleteRequestId;
    if (isSafeTime(ao?.deletionEpoch)) row.deletionEpoch = ao.deletionEpoch;
    if (safeStr(event.author, 256) !== undefined) row.deletedBy = event.author;
    rows.push(row);
  }
  rows.sort((a, b) => _localUtf8Compare(a.tombstoneId, b.tombstoneId));
  const guardState = applyGuardInputs(opts.priorGuardState, pool, marks, { verifyEventFn: opts.verifyEventFn });
  return { available: true, rows, guardState, marks, pool };
}

export function safeRebuildFromGraphModel(graphTombstones, signedNodeDeletedEvents, options = {}) {
  try {
    return rebuildFromGraphModel(graphTombstones, signedNodeDeletedEvents, options);
  } catch (error) {
    return {
      available: false,
      code: 'deletion_ledger_unavailable',
      httpStatus: 503,
      error: String(error?.message ?? error),
      rows: [],
    };
  }
}

export function ledgerStateFromGuardAndRows(guardState, rows, available = true) {
  if (available !== true) return 'unavailable';
  const incomplete = isPlainObject(guardState?.incompleteNamespaces) ? guardState.incompleteNamespaces : {};
  if (Object.keys(incomplete).length > 0) return 'incomplete_scope_guard';
  const list = Array.isArray(rows) ? rows : [];
  if (list.some((row) => isPlainObject(row) && row.originIncomplete === true)) return 'origin_incomplete';
  return 'healthy';
}

function _localRowsToViews(rows) {
  const views = [];
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    if (!isPlainObject(row) || row.event === 'meta') continue;
    if (row.event === 'committed') {
      const view = normalizeEntryView(row);
      const keys = new Map();
      for (const t of Array.isArray(row.targets) ? row.targets : []) {
        if (isPlainObject(t) && safeStr(t.targetType, 16) && safeStr(t.targetId, 256)) {
          keys.set(`${t.targetType}:${t.targetId}`, true);
        }
      }
      void keys;
      view._rowSeq = row.seq;
      views.push(omitUndefinedKeys(view));
    }
  }
  return views;
}

// ---------- Ledger facade ----------

export function createDeletionLedger(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : null;
  if (!dataDir) throw new Error('deletion ledger requires dataDir');
  const nowFn = typeof opts.now === 'function' ? opts.now : () => 0;
  const externalWindowCollector = typeof opts.externalWindowCollector === 'function' ? opts.externalWindowCollector : null;
  ensureDir0700(dataDir);
  const ledgerPath = path.join(dataDir, DELETION_LEDGER_FILE);
  const guardStatePath = path.join(dataDir, DELETION_GUARD_STATE_FILE);
  const mirrorPath = path.join(dataDir, DELETION_LEDGER_MIRROR_FILE);

  const ledger = {
    dataDir,
    ledgerPath,
    guardStatePath,
    mirrorPath,
    daemonEpoch: isSafeTime(opts.daemonEpoch) ? opts.daemonEpoch : 0,
    available: false,
    reason: 'not_loaded',
    missing: true,
    tornTail: false,
    rows: [],
    metaSchema: null,
    fileSha256: null,
    statSig: null,
    guardState: null,
  };

  ledger.refreshIfFileChanged = function refreshIfFileChanged() {
    const sig = statSignature(ledgerPath);
    if (sig === ledger.statSig && ledger.reason !== 'not_loaded') return ledger;
    ledger.statSig = sig;
    const state = readLedgerFile(ledgerPath, { strictTail: false });
    ledger.available = state.available === true;
    ledger.missing = state.missing === true;
    ledger.reason = state.reason;
    ledger.tornTail = state.tornTail === true;
    ledger.rows = state.rows ?? [];
    ledger.metaSchema = state.metaSchema ?? null;
    ledger.fileSha256 = state.fileSha256 ?? null;
    ledger._validBytes = state.validBytes ?? 0;
    if (ledger.guardState === null) ledger.guardState = ledger.loadGuardState();
    return ledger;
  };

  ledger.requireAvailable = function requireAvailable() {
    ledger.refreshIfFileChanged();
    if (!ledger.available) throw _localUnavailable(`deletion ledger unavailable: ${ledger.reason}`);
    return ledger;
  };

  ledger.loadGuardState = function loadGuardState() {
    const read = readJsonFileSafe(guardStatePath);
    if (read.ok && isPlainObject(read.value)) {
      const state = read.value;
      if (!isPlainObject(state.incompleteNamespaces)) state.incompleteNamespaces = {};
      if (!isPlainObject(state.scopeGuardWatermark)) state.scopeGuardWatermark = {};
      state.version = 1;
      state.initializedAt = isSafeTime(state.initializedAt) ? state.initializedAt : 0;
      return deriveGuardStateView(ensureAcc(state));
    }
    return createEmptyGuardState(0);
  };

  ledger.saveGuardState = function saveGuardState(state) {
    const normalized = deriveGuardStateView(state);
    writeJsonAtomicDurable(guardStatePath, normalized, { mode: 0o600 });
    ledger.guardState = normalized;
    return normalized;
  };

  ledger.initialize = function initialize(schema = 2) {
    ledger.refreshIfFileChanged();
    if (!ledger.missing) return ledger;
    const meta = serializeLedgerRows([], schema === 1 ? 1 : 2);
    writeFileAtomicDurable(ledgerPath, meta.text, { mode: 0o600 });
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    if (!ledger.available) throw _localUnavailable(`deletion ledger unavailable after init: ${ledger.reason}`);
    return ledger;
  };

  ledger.repairTornTail = function repairTornTail() {
    const state = readLedgerFile(ledgerPath, { strictTail: false });
    if (!state.available) throw _localUnavailable(`cannot repair: ${state.reason}`);
    if (!state.tornTail) return { repaired: false };
    const buf = fs.readFileSync(ledgerPath);
    writeFileAtomicDurable(ledgerPath, buf.subarray(0, state.validBytes), { mode: 0o600 });
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return { repaired: true, droppedBytes: buf.length - state.validBytes };
  };

  ledger.migrateV1 = function migrateV1() {
    const state = readLedgerFile(ledgerPath, { strictTail: false });
    if (!state.available) throw _localUnavailable(`cannot migrate: ${state.reason}`);
    if (state.metaSchema !== 1) return { migrated: false, schema: state.metaSchema };
    const backupPath = `${ledgerPath}.bak`;
    fs.copyFileSync(ledgerPath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch { /* ignore */ }
    const { text } = serializeLedgerRows(state.rows, 2);
    writeFileAtomicDurable(ledgerPath, text, { mode: 0o600 });
    const verified = readLedgerFile(ledgerPath, { strictTail: false });
    if (!verified.available || verified.metaSchema !== 2) {
      throw _localUnavailable('migration readback verification failed');
    }
    let guarded = deriveGuardStateView(ensureAcc(ledger.loadGuardState()));
    if (Array.isArray(state.rows)) {
      const v1Scope = state.rows.filter((row) => isPlainObject(row) && row.event === 'committed' && (row.scope === 'domain' || row.scope === 'thread'));
      for (const row of v1Scope) {
        const domain = normalizeDomainValue(row.domain);
        if (domain === undefined || !isSafeTime(row.deletedAt)) continue;
        if (row.scope === 'thread' && safeStr(row.threadId, 160) === undefined) throw _localUnavailable('v1 thread scope row missing threadId');
        const placeholder = encodeV1ScopePlaceholder(row.scope, domain, row.threadId, row.deletedAt);
        if (placeholder === null) continue;
        guarded = markNamespaceIncomplete(guarded, {
          domain,
          reasonCode: 'legacy_v1_scope_without_signed_evidence',
          now: row.deletedAt,
          markedClock: {},
          unresolvedTombstoneIds: [],
          unresolvedScopeIds: [placeholder],
        });
      }
    }
    ledger.saveGuardState(guarded);
    try { fs.rmSync(backupPath, { force: true }); } catch { /* ignore */ }
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return { migrated: true, schema: 2 };
  };

  function _prepareWrite() {
    ledger.refreshIfFileChanged();
    if (ledger.missing) ledger.initialize(2);
    if (!ledger.available) throw _localUnavailable(`deletion ledger unavailable: ${ledger.reason}`);
    if (ledger.tornTail) ledger.repairTornTail();
    if (ledger.metaSchema === 1) ledger.migrateV1();
    return ledger.rows;
  }

  ledger.appendIntent = function appendIntent(intent) {
    const rows = _prepareWrite();
    const row = isPlainObject(intent) ? { recordType: 'deletion', ledgerVersion: 1, ...intent, event: 'delete_intent' } : {};
    const op = row.operationId;
    if (rows.some((r) => isPlainObject(r) && r.operationId === op && (r.event === 'committed' || r.event === 'aborted'))) {
      throw _localUnavailable(`operation already terminal: ${String(op)}`);
    }
    const result = appendDeletionLedgerRow(ledgerPath, row, {});
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return result.row;
  };

  ledger.appendCommitted = function appendCommitted(committed) {
    const rows = _prepareWrite();
    const row = isPlainObject(committed) ? { recordType: 'deletion', ledgerVersion: 1, ...committed, event: 'committed' } : {};
    const op = row.operationId;
    if (op !== undefined) {
      const existing = rows.filter((r) => isPlainObject(r) && r.operationId === op);
      if (existing.some((r) => r.event === 'committed')) throw _localUnavailable(`operation already committed: ${op}`);
      if (existing.some((r) => r.event === 'aborted')) throw _localUnavailable(`operation aborted; cannot commit: ${op}`);
      if (!existing.some((r) => r.event === 'delete_intent')) {
        throw _localUnavailable(`write-ahead intent required before committed: ${op}`);
      }
    }
    const result = appendDeletionLedgerRow(ledgerPath, row, {});
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return result.row;
  };

  ledger.appendAborted = function appendAborted(aborted) {
    const rows = _prepareWrite();
    const row = isPlainObject(aborted) ? { recordType: 'deletion', ledgerVersion: 1, ...aborted, event: 'aborted' } : {};
    const op = row.operationId;
    if (op !== undefined) {
      const existing = rows.filter((r) => isPlainObject(r) && r.operationId === op);
      if (existing.some((r) => r.event === 'committed')) throw _localUnavailable(`operation committed; cannot abort: ${op}`);
      if (existing.some((r) => r.event === 'aborted')) throw _localUnavailable(`operation already aborted: ${op}`);
      if (!existing.some((r) => r.event === 'delete_intent')) {
        throw _localUnavailable(`write-ahead intent required before aborted: ${op}`);
      }
    }
    const result = appendDeletionLedgerRow(ledgerPath, row, {});
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return result.row;
  };

  ledger.rewriteRows = function rewriteRows(rows, schema = 2) {
    const result = rewriteDeletionLedgerFile(ledgerPath, rows, schema);
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return result;
  };

  ledger.views = function views() {
    ledger.refreshIfFileChanged();
    if (!ledger.available) return [];
    return _localRowsToViews(ledger.rows).map((view) => {
      const copy = { ...view };
      delete copy._rowSeq;
      return copy;
    });
  };

  ledger.pendingViews = function pendingViews() {
    ledger.refreshIfFileChanged();
    if (!ledger.available) return [];
    const out = [];
    const committed = ledger.rows.filter((r) => isPlainObject(r) && r.event === 'committed');
    const committedTombstones = new Set(committed.map((r) => r.tombstoneId));
    const committedTargetKeys = new Set();
    for (const row of committed) {
      if (isPlainObject(row) && row.scope !== 'domain' && row.scope !== 'thread') {
        const targetType = row.targetType ?? (row.detailId ? 'detail' : 'record');
        const targetId = row.recordId ?? row.detailId;
        if (typeof targetId === 'string') committedTargetKeys.add(`${targetType}:${targetId}`);
      }
    }
    const resolved = { tombstoneIds: [...committedTombstones], targetKeys: [...committedTargetKeys] };
    for (const row of ledger.rows) {
      if (!isPlainObject(row) || row.event !== 'delete_intent') continue;
      out.push(...pendingViewsForIntent(row, resolved));
    }
    return out;
  };

  ledger.index = function index() {
    return indexViews(ledger.views());
  };

  ledger.currentLedgerState = function currentLedgerState() {
    ledger.refreshIfFileChanged();
    const gs = ledger.guardState ?? ledger.loadGuardState();
    return ledgerStateFromGuardAndRows(gs, ledger.rows, ledger.available);
  };

  ledger.query = function query(queryArg, ctx = {}) {
    ledger.refreshIfFileChanged();
    const state = ledger.currentLedgerState();
    const gs = ledger.guardState ?? ledger.loadGuardState();
    const views = ledger.available ? ledger.views() : [];
    const pending = ledger.available ? ledger.pendingViews() : [];
    const combined = [...views, ...pending];
    return queryDeletionService(queryArg, {
      views: combined,
      index: indexViews(combined),
      pendingIntents: pending,
      ledgerState: state,
      guardCtx: {
        incompleteNs: gs.incompleteNamespaces,
        ledgerState: state,
      },
      ...(isPlainObject(ctx) ? ctx : {}),
    });
  };

  ledger.evaluate = function evaluate(rawOrigin, guardCtx = {}) {
    ledger.refreshIfFileChanged();
    const state = ledger.currentLedgerState();
    if (state === 'unavailable') return evaluateDeletion(null, rawOrigin, { ledgerState: 'unavailable' });
    const gs = ledger.guardState ?? ledger.loadGuardState();
    const index = indexViews([...ledger.views(), ...ledger.pendingViews()]);
    return evaluateDeletion(index, rawOrigin, {
      ledgerState: state,
      incompleteNs: gs.incompleteNamespaces,
      ...(isPlainObject(guardCtx) ? guardCtx : {}),
    });
  };

  // Async zero-arg compact: callers (S1 capability-ledgers coordinator) must await this while holding
  // the shared ledger/coordinator write lock. Awaited collector errors/timeouts resolve to purged:0.
  ledger.compact = async function compact() {
    if (externalWindowCollector === null) return { purged: 0, blockedReason: 'collector_missing' };
    ledger.refreshIfFileChanged();
    if (!ledger.available) return { purged: 0, blockedReason: 'ledger_unavailable' };
    const epochBefore = ledger.daemonEpoch;
    let observation;
    try {
      observation = await externalWindowCollector();
    } catch {
      return { purged: 0, blockedReason: 'collector_error' };
    }
    ledger.refreshIfFileChanged();
    if (!ledger.available) return { purged: 0, blockedReason: 'ledger_unavailable' };
    if (!isPlainObject(observation)) return { purged: 0, blockedReason: 'observation_invalid' };
    const validation = validateWindowObservation(observation, epochBefore);
    if (!validation.ok) {
      return { purged: 0, blockedReason: validation.blockedReason, blockingFields: validation.blockingFields };
    }
    if (ledger.daemonEpoch !== epochBefore) return { purged: 0, blockedReason: 'epoch_mismatch' };
    const terminalOps = new Set(ledger.rows.filter((r) => isPlainObject(r) && (r.event === 'committed' || r.event === 'aborted')).map((r) => r.operationId));
    const pendingCount = ledger.rows.filter((r) => isPlainObject(r) && r.event === 'delete_intent' && !terminalOps.has(r.operationId)).length;
    if (pendingCount > 0) return { purged: 0, blockedReason: 'pending_intent' };
    const now = isSafeTime(opts.now) ? opts.now : nowFn();
    const cutoff = now - RETENTION_MS;
    const expiredOps = new Set();
    for (const row of ledger.rows) {
      if (isPlainObject(row) && row.event === 'committed' && isSafeTime(row.deletedAt) && row.deletedAt <= cutoff && typeof row.operationId === 'string') {
        expiredOps.add(row.operationId);
      }
    }
    const kept = [];
    let purged = 0;
    for (const row of ledger.rows) {
      if (isPlainObject(row) && row.event === 'committed' && isSafeTime(row.deletedAt) && row.deletedAt <= cutoff) {
        purged += 1;
        continue;
      }
      if (isPlainObject(row) && (row.event === 'delete_intent' || row.event === 'aborted') && expiredOps.has(row.operationId)) {
        continue;
      }
      kept.push(row);
    }
    if (purged === 0) return { purged: 0, blockedReason: 'none_expired' };
    ledger.rewriteRows(kept, 2);
    return { purged, remaining: kept.length };
  };

  ledger.quarantineCorrupt = function quarantineCorrupt() {
    const target = quarantineCorruptFile(ledgerPath);
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return target;
  };

  return ledger;
}

export function openDeletionLedger(options = {}) {
  const ledger = createDeletionLedger(options);
  ledger.refreshIfFileChanged();
  return ledger;
}

export function rebuildMirrorViews(ledgerFilePath) {
  const state = readLedgerFile(ledgerFilePath, { strictTail: true });
  if (!state.available) return { available: false, reason: state.reason, views: [], index: createDeletionIndex() };
  const views = _localRowsToViews(state.rows);
  return { available: true, reason: null, views, index: indexViews(views), rows: state.rows };
}

export { canonicalJsonStrict, parseLedgerBytes, validateDeletionLedgerRows, appendLineDurable, scopeWatermarkCoversEvent };
