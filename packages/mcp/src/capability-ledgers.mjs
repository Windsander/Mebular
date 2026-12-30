// W2 S1 capability ledger coordinator: shared deletion guard singleton, HTTP write guard wrapper,
// external window collector coordination and shared-lock compaction.
import fs from 'node:fs';
import path from 'node:path';
import { ProvenanceAuthorityError } from './provenance-authority.mjs';
import {
  evaluateDeletion as evaluateDeletionPure,
  routeDecision as routeDecisionPure,
  collectNodeOrigin,
  normalizeDomainValue,
  normalizeOrigin,
  indexViews,
  isPlainObject,
  isSafeTime,
  safeStr,
  canonicalJsonStrict,
  parseAdditiveDeletion,
  encodeScopeLossItem,
  encodeMalScopeItem,
  tombstoneIdForTarget,
  scopeTombstoneIdFor,
} from './deletion-origin-v2.mjs';
import {
  createDeletionLedger,
  markNamespaceIncomplete,
  recordSignedNodeDeletedToGuardState,
  deriveGuardStateView,
  ensureAcc,
} from './deletion-ledger.mjs';
import { createCapabilityReceiptLedger } from './capability-receipt-ledger.mjs';

export const GUARDED_WRITE_ROUTES = new Set(['write', 'detail:write', 'update', 'retire', 'internal-object']);

const WRITE_GUARD_PROP_KEYS = Object.freeze(['deletionGuard', 'guardHandle', 'writeGuard']);
const WRITE_GUARD_FACTORY_FNS = Object.freeze(['createWriteGuard', 'makeWriteGuard', 'buildWriteGuard']);

const DEFAULT_COLLECTOR_TIMEOUT_MS = 250;
const sharedGuards = new Map();

function resolveGuardDataDir(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return null;
  const abs = path.resolve(raw);
  const base = path.basename(abs);
  if (base === 'memory-runtime') return abs;
  let home = abs;
  try {
    if (fs.statSync(abs).isFile()) home = path.dirname(abs);
  } catch {
    if (/\.(jsonl?|sqlite|sqlite3|db)$/i.test(base) || /\.identity\.json$/i.test(base)) home = path.dirname(abs);
  }
  const override = process.env.MEBULAR_MEMORY_RUNTIME_HOME;
  if (typeof override === 'string' && override.trim().length > 0) return path.resolve(override);
  return path.join(home, 'memory-runtime');
}

function _localUtf8Compare(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

function _localEarliestValid(...values) {
  let min;
  for (const value of values) {
    if (!isSafeTime(value)) continue;
    if (min === undefined || value < min) min = value;
  }
  return min;
}

function _localPushStrings(out, value, maxLen = 256) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const s = safeStr(entry, maxLen);
      if (s !== undefined) out.push(s);
    }
    return;
  }
  const s = safeStr(value, maxLen);
  if (s !== undefined) out.push(s);
}

function _localUniqSorted(list) {
  const set = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    const s = safeStr(entry, 256);
    if (s !== undefined) set.add(s);
  }
  return [...set].sort(_localUtf8Compare);
}

function _localCollectParentIds(item) {
  const out = [];
  if (!isPlainObject(item)) return out;
  _localPushStrings(out, item.recordIds, 256);
  if (isPlainObject(item.content)) _localPushStrings(out, item.content.recordIds, 256);
  if (isPlainObject(item.metadata) && isPlainObject(item.metadata.internalObject)) {
    _localPushStrings(out, item.metadata.internalObject.recordIds, 256);
  }
  return _localUniqSorted(out);
}

function _localBuildWriteItemOrigin(item, payload, route) {
  const it = isPlainObject(item) ? item : {};
  const prov = isPlainObject(it.provenance) ? it.provenance : {};
  const detail = route === 'detail:write' || it.type === 'detail_record' || it.kind === 'detail_record';
  const meta = {
    provenance: prov,
    ...(it.clientItemId !== undefined ? { clientItemId: it.clientItemId } : {}),
    ...(it.metadata !== undefined && isPlainObject(it.metadata) ? it.metadata : {}),
    ...(it.batchId !== undefined || payload?.batchId !== undefined
      ? { batchId: it.batchId ?? payload?.batchId }
      : {}),
    ...(it.requestId !== undefined || payload?.requestId !== undefined
      ? { requestId: it.requestId ?? payload?.requestId }
      : {}),
    idempotency: {
      ...(payload?.requestId !== undefined ? { requestId: payload.requestId } : {}),
      ...(payload?.batchId !== undefined ? { batchId: payload.batchId } : {}),
    },
  };
  const content = isPlainObject(it.content) ? it.content : {};
  const synthetic = {
    type: detail ? 'detail_record' : (typeof it.kind === 'string' ? it.kind : 'record'),
    namespace: it.domain,
    content,
    metadata: meta,
    ...(isSafeTime(it.createdAt) ? { createdAt: it.createdAt } : {}),
  };
  const collected = collectNodeOrigin(synthetic, {
    domain: normalizeDomainValue(it.domain),
    explicit: false,
    b1: prov.evidenceVersion === 1,
  });
  const evidenceTimes = Array.isArray(prov.evidence)
    ? prov.evidence.map((entry) => (isPlainObject(entry) ? entry.at : undefined))
    : [];
  const createdAt = _localEarliestValid(payload?.originCreatedAt, prov.at, ...evidenceTimes, it.createdAt);
  const origin = { ...collected, ...(createdAt !== undefined ? { createdAt } : {}) };
  delete origin.recordId;
  delete origin.detailId;
  return { origin, parentIds: detail ? _localCollectParentIds(it) : [] };
}

function _localBuildPayloadOrigin(payload) {
  const p = isPlainObject(payload) ? payload : {};
  const out = {};
  const domain = normalizeDomainValue(p.domain)
    ?? normalizeDomainValue(p.namespace)
    ?? normalizeDomainValue(Array.isArray(p.domains) ? p.domains[0] : undefined);
  if (domain !== undefined) out.domain = domain;
  const ci = safeStr(p.clientItemId, 256) ?? safeStr(p.idempotency?.clientItemId, 256);
  if (ci !== undefined) out.clientItemId = ci;
  const threadId = safeStr(p.threadId, 160) ?? safeStr(p.threadId, 160);
  if (threadId !== undefined) out.threadId = threadId;
  const batchIds = [];
  _localPushStrings(batchIds, p.batchId, 256);
  _localPushStrings(batchIds, p.batchIds, 256);
  if (batchIds.length > 0) out.batchIds = _localUniqSorted(batchIds);
  const requestIds = [];
  _localPushStrings(requestIds, p.requestId, 256);
  _localPushStrings(requestIds, p.requestIds, 256);
  if (requestIds.length > 0) out.requestIds = _localUniqSorted(requestIds);
  const sourceChunkIds = [];
  _localPushStrings(sourceChunkIds, p.sourceChunkId, 256);
  _localPushStrings(sourceChunkIds, p.sourceChunkIds, 256);
  if (sourceChunkIds.length > 0) out.sourceChunkIds = _localUniqSorted(sourceChunkIds);
  const createdAt = _localEarliestValid(p.originCreatedAt, p.provenance?.at);
  if (createdAt !== undefined) out.createdAt = createdAt;
  out.explicit = false;
  return out;
}

function _localDecisionError(decision) {
  if (decision.action === 'unavailable' || decision.code === 'deletion_ledger_unavailable') {
    return new ProvenanceAuthorityError(
      503,
      'deletion_ledger_unavailable',
      '删除账本不可用',
      { retryable: true, writesGraphAllowed: false, ...(decision.ledgerState ? { ledgerState: decision.ledgerState } : {}) },
      true,
    );
  }
  if (decision.code === 'scope_guard_incomplete') {
    return new ProvenanceAuthorityError(
      409,
      'scope_guard_incomplete',
      '目标 scope 删除守卫不完整（incomplete/unproven）',
      { code: 'scope_guard_incomplete', state: decision.state ?? 'incomplete_unproven', writesGraphAllowed: false },
      false,
    );
  }
  return new ProvenanceAuthorityError(
    409,
    'deleted_tombstone_prevents_resurrection',
    decision.state === 'pending_intent' ? '目标删除尚未完成（pending intent）' : '目标已删除（committed tombstone）',
    {
      state: decision.state === 'pending_intent' ? 'pending_intent' : 'committed',
      ...(decision.matchedClass ? { matchedClass: decision.matchedClass } : {}),
      ...(decision.tombstoneId ? { tombstoneId: decision.tombstoneId } : {}),
      ...(decision.operationId ? { operationId: decision.operationId } : {}),
      writesGraphAllowed: false,
    },
    false,
  );
}

function _localToDecision(routeDecisionOutcome, evaluation) {
  if (routeDecisionOutcome.outcome === 'http_allow' || routeDecisionOutcome.outcome === 'http_checkpoint_allow'
    || routeDecisionOutcome.outcome === 'http_checkpoint_skip_id_guard') {
    return { allow: true };
  }
  if (routeDecisionOutcome.outcome === 'http_unavailable') {
    return { allow: false, error: _localDecisionError({ action: 'unavailable', code: 'deletion_ledger_unavailable', ledgerState: evaluation?.ledgerState }) };
  }
  return { allow: false, error: _localDecisionError(evaluation) };
}

function _localCreateGuard(dataDir, options = {}) {
  const resolvedDataDir = resolveGuardDataDir(dataDir);
  if (!resolvedDataDir) throw new Error('deletion guard requires dataDir or home');
  const receiptLedger = createCapabilityReceiptLedger({ dataDir: resolvedDataDir, now: () => Date.now() });
  let internalLock = Promise.resolve();
  let pendingDeletes = new Map();
  let ledgerInstance = null;
  const guard = {
    dataDir: resolvedDataDir,
    get ledger() { return ensureLedger(); },
    receiptLedger,
    _rawWindowCollector: typeof options.rawWindowCollector === 'function' ? options.rawWindowCollector : null,
    _windowCollectorTimeoutMs: Number.isFinite(options.windowCollectorTimeoutMs)
      ? Math.max(1, Math.trunc(options.windowCollectorTimeoutMs))
      : DEFAULT_COLLECTOR_TIMEOUT_MS,
  };

  const defaultObservation = () => {
    let pinCount = 0;
    try {
      receiptLedger.refreshIfFileChanged();
      pinCount = receiptLedger.summary().unreclaimedPinCount;
    } catch {
      pinCount = 0;
    }
    return {
      nonTerminalBatch: 0,
      activeOutbox: 0,
      activeStagingRefs: 0,
      inFlightWrites: 0,
      reconcileQueue: 0,
      activeOrUnreclaimedPins: pinCount,
      knownPeerCount: 0,
      unclosedPeerCount: 0,
      daemonEpoch: guard.ledger ? guard.ledger.daemonEpoch : 0,
    };
  };

  const externalWindowCollector = async () => {
    const raw = typeof guard._rawWindowCollector === 'function'
      ? guard._rawWindowCollector
      : defaultObservation;
    const timeoutMs = guard._windowCollectorTimeoutMs;
    const work = Promise.resolve().then(() => raw());
    // Attach a no-op catch immediately so a late reject after timeout can never become unhandledRejection.
    work.catch(() => {});
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('deletion_window_collector_timeout')), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  function ensureLedger() {
    if (ledgerInstance !== null) return ledgerInstance;
    const instance = createDeletionLedger({
      dataDir: resolvedDataDir,
      now: () => Date.now(),
      daemonEpoch: isSafeTime(options.daemonEpoch) ? options.daemonEpoch : 0,
      externalWindowCollector,
    });
    if (instance.missing) {
      try { instance.initialize(2); } catch { /* leave unavailable for fail-closed guard */ }
    } else {
      instance.refreshIfFileChanged();
    }
    ledgerInstance = instance;
    return ledgerInstance;
  }

  const ledger = new Proxy({}, {
    get(_target, prop) {
      const instance = ensureLedger();
      const value = instance[prop];
      return typeof value === 'function' ? value.bind(instance) : value;
    },
    set(_target, prop, value) {
      const instance = ensureLedger();
      instance[prop] = value;
      return true;
    },
  });

  guard.evaluateWriteRoute = (route, reqPayload, context, app) => evaluateForRoute(route, reqPayload, guard, context, app);

  guard.refreshIfFileChanged = function refreshIfFileChanged() {
    ledger.refreshIfFileChanged();
    try { receiptLedger.refreshIfFileChanged(); } catch { /* receipt ledger is auxiliary */ }
    return guard;
  };

  guard.configureWindowCollector = function configureWindowCollector(fn, timeoutMs) {
    guard._rawWindowCollector = typeof fn === 'function' ? fn : null;
    if (Number.isFinite(timeoutMs)) guard._windowCollectorTimeoutMs = Math.max(1, Math.trunc(timeoutMs));
    return guard;
  };

  guard.evaluateDeletion = function evaluateDeletion(rawOrigin, guardCtx = {}) {
    try {
      ledger.refreshIfFileChanged();
      const state = ledger.currentLedgerState();
      if (state === 'unavailable') {
        return evaluateDeletionPure(null, rawOrigin, { ledgerState: 'unavailable' });
      }
      const gs = ledger.guardState ?? ledger.loadGuardState();
      const combined = [...ledger.views(), ...ledger.pendingViews()];
      const index = indexViews(combined);
      return evaluateDeletionPure(index, rawOrigin, {
        ledgerState: state,
        incompleteNs: gs.incompleteNamespaces,
        ...(isPlainObject(guardCtx) ? guardCtx : {}),
      });
    } catch {
      return {
        action: 'unavailable',
        code: 'deletion_ledger_unavailable',
        httpStatus: 503,
        state: 'unavailable',
        ledgerState: 'unavailable',
        retryable: true,
      };
    }
  };

  guard.recordSeen = function recordSeen(route, payload, _context) {
    try {
      ledger.refreshIfFileChanged();
      if (!ledger.available) {
        throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '删除账本不可用', { retryable: true, writesGraphAllowed: false }, true);
      }
      const p = isPlainObject(payload) ? payload : {};
      const items = Array.isArray(p.items) ? p.items : null;
      const receiptKind = route === 'detail:write' ? 'detail'
        : route === 'internal-object' ? 'internal_object' : 'write';
      const nowMs = Date.now();
      const entries = [];
      if (items) {
        for (const item of items) {
          if (!isPlainObject(item)) continue;
          if (item.provenance?.evidenceVersion !== 1 && p.provenance?.evidenceVersion !== 1) continue;
          const domain = normalizeDomainValue(item.domain);
          const ci = safeStr(item.clientItemId, 256);
          const reqId = safeStr(item.requestId, 256) ?? safeStr(p.requestId, 256);
          if (!ci && !reqId && domain === undefined) continue;
          entries.push({
            receiptKind,
            ...(domain !== undefined ? { domain } : {}),
            ...(ci !== undefined ? { clientItemId: ci } : {}),
            ...(reqId !== undefined ? { requestId: reqId } : {}),
            serverFirstSeenAt: nowMs,
          });
        }
      } else if (p.provenance?.evidenceVersion === 1) {
        const origin = normalizeOrigin(p);
        if (origin.clientItemId || origin.recordId || origin.detailId || (origin.requestIds?.length ?? 0) > 0) {
          entries.push({
            receiptKind,
            ...(origin.domain !== undefined ? { domain: origin.domain } : {}),
            ...(origin.clientItemId !== undefined ? { clientItemId: origin.clientItemId } : {}),
            ...(origin.requestIds?.[0] !== undefined ? { requestId: origin.requestIds[0] } : {}),
            ...(origin.recordId !== undefined ? { operationId: origin.recordId } : {}),
            serverFirstSeenAt: nowMs,
          });
        }
      }
      for (const entry of entries) {
        try { receiptLedger.recordReceipt(entry); } catch { /* auxiliary receipt ledger never blocks deletion guard */ }
      }
    } catch (error) {
      if (error instanceof ProvenanceAuthorityError) throw error;
      throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '删除账本不可用', { retryable: true, writesGraphAllowed: false }, true);
    }
    return undefined;
  };

  guard.recordCommitted = function recordCommitted(_route, _payload, _context, _result) {
    ledger.refreshIfFileChanged();
    return undefined;
  };

  const buildRouteOrigins = async (route, reqPayload, app) => {
    const p = isPlainObject(reqPayload) ? reqPayload : {};
    const out = [];
    if (route === 'write' || route === 'detail:write') {
      const items = Array.isArray(p.items) ? p.items : [];
      for (const item of items) {
        const built = _localBuildWriteItemOrigin(item, p, route);
        out.push({ origin: built.origin, parentIds: built.parentIds });
      }
      if (out.length === 0) out.push({ origin: _localBuildPayloadOrigin(p), parentIds: [] });
      return out;
    }
    if (route === 'update') {
      const items = Array.isArray(p.items) ? p.items : [];
      for (const item of items) {
        const it = isPlainObject(item) ? item : {};
        const id = safeStr(it.id, 256);
        const node = id && app?.graph?.getNode ? await app.graph.getNode(id).catch(() => null) : null;
        const collected = node ? collectNodeOrigin(node) : {};
        const detail = node ? (node.type === 'detail_record' || node.metadata?.internalObject?.kind === 'detail_record') : false;
        const origin = {
          ...collected,
          ...(id ? (detail ? { detailId: id } : { recordId: id }) : {}),
          ...(it.domain !== undefined && collected.domain === undefined ? { domain: normalizeDomainValue(it.domain) } : {}),
        };
        out.push({ origin, parentIds: _localCollectParentIds(it) });
      }
      if (out.length === 0) out.push({ origin: _localBuildPayloadOrigin(p), parentIds: [] });
      return out;
    }
    if (route === 'retire') {
      const ids = [];
      _localPushStrings(ids, p.ids, 256);
      _localPushStrings(ids, p.itemIds, 256);
      for (const id of ids) {
        const node = app?.graph?.getNode ? await app.graph.getNode(id).catch(() => null) : null;
        const collected = node ? collectNodeOrigin(node) : {};
        out.push({ origin: { ...collected, recordId: id }, parentIds: [] });
      }
      if (out.length === 0) out.push({ origin: _localBuildPayloadOrigin(p), parentIds: [] });
      return out;
    }
    if (route === 'internal-object') {
      const kind = typeof p.kind === 'string' ? p.kind : '';
      const targetId = safeStr(p.id, 256) ?? safeStr(p.objectId, 256);
      const base = _localBuildPayloadOrigin(p);
      const origin = {
        ...base,
        ...(targetId !== undefined ? { recordId: targetId } : {}),
        ...(kind === 'self_record' && base.domain === undefined && safeStr(p.agentId, 160) !== undefined
          ? { domain: normalizeDomainValue(`agent:${p.agentId}`) }
          : {}),
      };
      return [{ origin, parentIds: [], surface: kind === 'context_checkpoint' ? 'http_checkpoint' : 'http_write' }];
    }
    return out;
  };

  const evaluateForRoute = async (route, reqPayload, guardHandle, context, app) => {
    const entries = await buildRouteOrigins(route, reqPayload, app);
    for (const entry of entries) {
      const surface = entry.surface ?? 'http_write';
      const proof = {
        isReplay: false,
        serverFirstSeenAt: Date.now(),
        ...(entry.origin.b1 === true ? { stagingReceivedAt: Date.now() } : {}),
      };
      const evaluation = guardHandle.evaluateDeletion(entry.origin, { proof });
      if (evaluation.action === 'block' && entry.origin.matchedClass === undefined) {
        // no-op: evaluation itself carries matchedClass; placeholder keeps branch coverage deterministic below
      }
      if (entry.parentIds.length > 0) {
        for (const parentId of entry.parentIds) {
          const parentEval = guardHandle.evaluateDeletion({ recordId: parentId, domain: entry.origin.domain }, { proof });
          if (parentEval.action === 'block' && parentEval.state !== 'pending_intent') {
            const parentDecision = {
              ...parentEval,
              action: 'block',
              code: 'deleted_tombstone_prevents_resurrection',
              state: 'committed',
              matchedClass: 'parent',
            };
            return { allow: false, error: _localDecisionError(parentDecision) };
          }
          if (parentEval.action === 'unavailable') return { allow: false, error: _localDecisionError(parentEval) };
        }
      }
      const routed = routeDecisionPure(evaluation, surface);
      const decision = _localToDecision(routed, evaluation);
      if (!decision.allow) return decision;
    }
    return { allow: true };
  };

  guard.beginSyncNodeDeleted = function beginSyncNodeDeleted(event, context = {}) {
    ledger.refreshIfFileChanged();
    if (!ledger.available) {
      throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '删除账本不可用', { retryable: true, writesGraphAllowed: false }, true);
    }
    const data = isPlainObject(event?.data) ? event.data : {};
    const nodeId = safeStr(data.nodeId, 256);
    const deletionTime = data.deletionTime;
    if (nodeId === undefined || !isSafeTime(deletionTime)) return null;
    const domain = normalizeDomainValue(event?.namespace);
    if (domain === undefined) return null;
    const detailLike = data.internalObjectKind === 'detail_record'
      || context?.local?.type === 'detail_record'
      || context?.local?.metadata?.internalObject?.kind === 'detail_record';
    const targetType = detailLike ? 'detail' : 'record';
    const parsed = parseAdditiveDeletion(data, event.namespace, deletionTime);
    const scope = parsed.deletionScopeV1;
    const originV1 = parsed.deletionOriginV1;
    const localCollected = context?.local ? collectNodeOrigin(context.local) : {};
    const targetOrigin = {
      ...(originV1 ?? {}),
      ...(localCollected.domain === undefined && domain !== undefined ? { domain } : {}),
      ...(localCollected.clientItemId !== undefined && originV1?.clientItemId === undefined ? { clientItemId: localCollected.clientItemId } : {}),
      ...(localCollected.threadId !== undefined && originV1?.threadId === undefined ? { threadId: localCollected.threadId } : {}),
      ...(originV1?.sourceChunkIds === undefined && (localCollected.sourceChunkIds?.length ?? 0) > 0 ? { sourceChunkIds: localCollected.sourceChunkIds } : {}),
      ...(originV1?.batchIds === undefined && (localCollected.batchIds?.length ?? 0) > 0 ? { batchIds: localCollected.batchIds } : {}),
      ...(originV1?.requestIds === undefined && (localCollected.requestIds?.length ?? 0) > 0 ? { requestIds: localCollected.requestIds } : {}),
    };
    if (targetOrigin.domain === undefined) targetOrigin.domain = domain;
    if (targetOrigin.v !== undefined) targetOrigin.v = 1;
    if (targetOrigin.targetType === undefined) targetOrigin.targetType = targetType;

    let narrowOperationId = safeStr(originV1?.operationId, 160) ?? `delop_sync_${event.id}`;
    if (scope !== undefined && narrowOperationId === scope.scopeId) narrowOperationId = `delop_sync_${event.id}`;
    const narrowTombstoneId = tombstoneIdForTarget(narrowOperationId, targetType, nodeId);
    const reason = originV1?.reason ?? 'remote_delete';
    const existingCommitted = ledger.rows.some((r) => isPlainObject(r) && r.event === 'committed'
      && (r.operationId === narrowOperationId || (scope !== undefined && r.operationId === scope.scopeId)));
    const pending = {
      narrow: null,
      scope: null,
      signatureEvent: isPlainObject(event) ? event : null,
      verified: context?.signatureVerified === true,
      done: false,
    };
    if (!existingCommitted && narrowTombstoneId !== undefined) {
      const intent = {
        operationId: narrowOperationId,
        tombstoneId: narrowTombstoneId,
        scope: targetType,
        targetType,
        domain,
        requestedAt: deletionTime,
        reason,
        origin: { source: 'sync', deviceId: safeStr(event.author, 256) ?? 'sync' },
        targets: [{ targetType, targetId: nodeId, origin: targetOrigin }],
        ...(targetType === 'record' ? { recordId: nodeId } : { detailId: nodeId }),
        ...(safeStr(targetOrigin.threadId, 160) !== undefined ? { threadId: targetOrigin.threadId } : {}),
        ...(targetOrigin.clientItemId !== undefined ? { clientItemId: targetOrigin.clientItemId } : {}),
        ...(Array.isArray(targetOrigin.sourceChunkIds) && targetOrigin.sourceChunkIds.length > 0 ? { sourceChunkIds: targetOrigin.sourceChunkIds } : {}),
        ...(Array.isArray(targetOrigin.batchIds) && targetOrigin.batchIds.length > 0 ? { batchIds: targetOrigin.batchIds } : {}),
        ...(Array.isArray(targetOrigin.requestIds) && targetOrigin.requestIds.length > 0 ? { requestIds: targetOrigin.requestIds } : {}),
      };
      const hasIntent = ledger.rows.some((r) => isPlainObject(r) && r.event === 'delete_intent' && r.operationId === narrowOperationId);
      if (!hasIntent) {
        try { ledger.appendIntent(intent); } catch { /* existing terminal/duplicate intent: finish step handles */ }
      }
      pending.narrow = { intent };
    }
    if (scope !== undefined) {
      const scopeTombstoneId = scopeTombstoneIdFor(scope.scopeId, scope.scope, scope.domain, scope.threadId);
      if (scopeTombstoneId !== undefined && !existingCommitted) {
        const scopeIntent = {
          operationId: scope.scopeId,
          scopeId: scope.scopeId,
          tombstoneId: scopeTombstoneId,
          scope: scope.scope,
          domain: scope.domain,
          requestedAt: deletionTime,
          reason,
          origin: { source: 'sync', deviceId: safeStr(event.author, 256) ?? 'sync' },
          targets: [],
          ...(scope.scope === 'thread' ? { threadId: scope.threadId } : {}),
        };
        const hasScopeIntent = ledger.rows.some((r) => isPlainObject(r) && r.event === 'delete_intent' && r.operationId === scope.scopeId);
        if (!hasScopeIntent) {
          try { ledger.appendIntent(scopeIntent); } catch { /* tolerate existing terminal */ }
        }
        pending.scope = { scope, scopeTombstoneId, reason };
      }
    }
    pendingDeletes.set(event.id, pending);
    return pending;
  };

  guard.finishSyncNodeDeleted = function finishSyncNodeDeleted(event, context = {}) {
    ledger.refreshIfFileChanged();
    const pending = pendingDeletes.get(event?.id);
    if (!pending || pending.done) return undefined;
    if (!ledger.available) {
      throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '删除账本不可用', { retryable: true, writesGraphAllowed: false }, true);
    }
    const data = isPlainObject(event?.data) ? event.data : {};
    const nodeId = safeStr(data.nodeId, 256);
    const deletionTime = data.deletionTime;
    if (nodeId !== undefined && isSafeTime(deletionTime)) {
      const deviceId = safeStr(event.author, 256) ?? 'sync';
      if (pending.narrow) {
        const { intent } = pending.narrow;
        const { requestedAt: _requestedAt, targets, ...base } = intent;
        const existing = ledger.rows.some((r) => isPlainObject(r) && r.event === 'committed' && r.operationId === intent.operationId);
        if (!existing) {
          try {
            ledger.appendCommitted({
              ...base,
              deletedAt: deletionTime,
              deletedBy: deviceId,
              origin: { source: 'sync', deviceId },
              targets,
            });
          } catch { /* already terminal from concurrent retry */ }
        }
      }
      if (pending.scope) {
        const { scope, scopeTombstoneId, reason } = pending.scope;
        const existing = ledger.rows.some((r) => isPlainObject(r) && r.event === 'committed' && r.operationId === scope.scopeId);
        if (!existing) {
          try {
            ledger.appendCommitted({
              operationId: scope.scopeId,
              scopeId: scope.scopeId,
              tombstoneId: scopeTombstoneId,
              scope: scope.scope,
              domain: scope.domain,
              deletedAt: deletionTime,
              reason,
              origin: { source: 'sync', deviceId },
              targets: [],
              deletedBy: deviceId,
              ...(scope.scope === 'thread' ? { threadId: scope.threadId } : {}),
            });
          } catch { /* already terminal from concurrent retry */ }
        }
      }
    }
    if (context?.signatureVerified === true || pending.verified) {
      try {
        const prior = ledger.guardState ?? ledger.loadGuardState();
        const gs = recordSignedNodeDeletedToGuardState(ensureAcc(prior), event, null, null);
        ledger.saveGuardState(deriveGuardStateView(gs));
      } catch {
        // guard state update failure leaves rows intact; next rebuild/mark recovers
      }
    }
    pending.done = true;
    pendingDeletes.delete(event.id);
    return undefined;
  };

  guard.recordSnapshotTombstones = async function recordSnapshotTombstones(nodes, storage, _trustedPeerDeviceId) {
    const list = Array.isArray(nodes) ? nodes : [];
    const marks = [];
    for (const node of list) {
      if (!isPlainObject(node) || !isSafeTime(node.deletedAt)) continue;
      const meta = isPlainObject(node.metadata) ? node.metadata : {};
      if (meta.deletionScopeV1 === undefined && meta.deletionOriginV1 === undefined) continue;
      let traceableScope = false;
      for (const key of ['deletionScopeV1', 'deletionOriginV1']) {
        const mirror = meta[key];
        if (!isPlainObject(mirror)) continue;
        const ids = Array.isArray(mirror.evidenceEventIds) ? mirror.evidenceEventIds : [];
        const stripped = { ...mirror };
        delete stripped.evidenceEventIds;
        let strippedCanonical;
        try { strippedCanonical = canonicalJsonStrict(stripped); } catch { strippedCanonical = null; }
        let ok = false;
        if (strippedCanonical !== null && ids.length >= 1 && ids.length <= 16 && storage?.getEvent) {
          for (const id of ids) {
            if (safeStr(id, 128) === undefined) continue;
            let ev = null;
            try { ev = await storage.getEvent(id); } catch { ev = null; }
            if (!isPlainObject(ev) || ev.type !== 'node_deleted') continue;
            if (!isPlainObject(ev.data) || ev.data.nodeId !== node.id) continue;
            for (const candidateKey of ['deletionScopeV1', 'deletionOriginV1']) {
              const candidate = ev.data[candidateKey];
              if (!isPlainObject(candidate)) continue;
              try {
                if (canonicalJsonStrict(candidate) === strippedCanonical) { ok = true; break; }
              } catch { /* ignore */ }
            }
            if (ok) break;
          }
        }
        if (key === 'deletionScopeV1') traceableScope = ok;
      }
      const domain = normalizeDomainValue(node.namespace);
      if (domain === undefined) continue;
      if (meta.deletionScopeV1 !== undefined && !traceableScope) {
        const raw = isPlainObject(meta.deletionScopeV1) ? meta.deletionScopeV1 : {};
        const scope = raw.scope === 'thread' ? 'thread' : 'domain';
        const scopeId = safeStr(raw.scopeId, 256) ?? `lostscope:${node.id}`;
        const scopeDeletedAt = isSafeTime(raw.deletedAt) ? raw.deletedAt : node.deletedAt;
        const loss = encodeScopeLossItem(domain, scope, safeStr(raw.threadId, 160), scopeId, scopeDeletedAt);
        const unresolvedScopeIds = loss !== null
          ? [loss]
          : [encodeMalScopeItem(domain, { deletionScopeV1: meta.deletionScopeV1 }, { id: node.id, namespace: domain })];
        marks.push({
          domain,
          reasonCode: 'scope_evidence_lost',
          now: node.deletedAt,
          markedClock: isPlainObject(node.vectorClock) ? node.vectorClock : {},
          unresolvedTombstoneIds: [],
          unresolvedScopeIds,
        });
      }
    }
    if (marks.length === 0) return { marked: 0 };
    ledger.refreshIfFileChanged();
    if (!ledger.available) {
      throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '删除账本不可用', { retryable: true, writesGraphAllowed: false }, true);
    }
    let gs = ensureAcc(ledger.guardState ?? ledger.loadGuardState());
    for (const mark of marks) gs = markNamespaceIncomplete(gs, mark);
    ledger.saveGuardState(deriveGuardStateView(gs));
    return { marked: marks.length };
  };

  const runWithInternalLock = async (fn) => {
    let release;
    const previous = internalLock;
    internalLock = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  guard.compact = async function compact(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const run = async () => {
      ledger.refreshIfFileChanged();
      return ledger.compact();
    };
    const app = opts.app ?? guard._boundApp ?? null;
    const coordinator = app?.storage?.getCoordinator?.();
    if (coordinator && typeof coordinator.withWriteLock === 'function' && opts.useCoordinator !== false) {
      return coordinator.withWriteLock(run, { mode: 'default' });
    }
    return runWithInternalLock(run);
  };

  return guard;
}

export function getSharedDeletionGuardForDataDir(dataDir, options = {}) {
  const resolved = resolveGuardDataDir(dataDir);
  if (!resolved) throw new Error('deletion guard requires dataDir or home');
  const existing = sharedGuards.get(resolved);
  if (existing) return existing;
  const guard = _localCreateGuard(resolved, options);
  sharedGuards.set(resolved, guard);
  return guard;
}

export function wrapExecuteWithDeletionGuard(route, innerExecute, wrapOptions) {
  if (!GUARDED_WRITE_ROUTES.has(route)) return innerExecute;
  const sharedHandle = getSharedDeletionGuardForDataDir(wrapOptions.home);
  const writeGuardOptions = { writeGuard: sharedHandle };
  const guardHandle = writeGuardOptions.writeGuard;
  return async (context) => {
    if (sharedHandle !== getSharedDeletionGuardForDataDir(wrapOptions.home) || guardHandle !== sharedHandle) {
      throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '写 guard 句柄非共享单例', { writesGraphAllowed: false }, true);
    }
    const reqPayload = wrapOptions.payload;
    if (wrapOptions.app) sharedHandle._boundApp = wrapOptions.app;
    await guardHandle.refreshIfFileChanged();
    const decision1 = await guardHandle.evaluateWriteRoute(route, reqPayload, context, wrapOptions.app);
    if (!decision1.allow) throw decision1.error;
    await guardHandle.recordSeen(route, reqPayload, context);
    const decision2 = await guardHandle.evaluateWriteRoute(route, reqPayload, context, wrapOptions.app);
    if (!decision2.allow) throw decision2.error;
    const result = await innerExecute(context);
    await guardHandle.recordCommitted(route, reqPayload, context, result);
    return result;
  };
}

export { WRITE_GUARD_PROP_KEYS, WRITE_GUARD_FACTORY_FNS };
