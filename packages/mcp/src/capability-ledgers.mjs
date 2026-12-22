// Thin runtime wiring for CapabilityReceiptLedger (+ DeletionLedger in PR-3b
// slice 3) used by memory-capability.mjs so the router stays thin.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CapabilityReceiptLedger,
  DurableLedgerError,
  ReceiptLedgerError,
} from './capability-receipt-ledger.mjs';
import { DELETION_LEDGER_REASONS, DeletionLedger, DeletionLedgerError } from './deletion-ledger.mjs';

const MAX_INTERNAL_COMMIT_OPS = 500;
const MAX_INTERNAL_COMMIT_BYTES = 1024 * 1024;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function canonicalizeLedgerValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => canonicalizeLedgerValue(entry));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalizeLedgerValue(value[key]);
  }
  return out;
}

function strictCanonicalJson(value) {
  return JSON.stringify(canonicalizeLedgerValue(value));
}

function detailContentHashOf(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function domainOfNode(node) {
  return typeof node?.namespace === 'string' && node.namespace.trim().length > 0
    ? node.namespace.trim()
    : 'default';
}

function collectNodeDeletionOrigin(node) {
  const metadata = isObject(node?.metadata) ? node.metadata : {};
  const provenance = isObject(metadata.provenance) ? metadata.provenance : {};
  const identity = isObject(metadata.idempotency) ? metadata.idempotency : {};
  const internalObject = isObject(metadata.internalObject) ? metadata.internalObject : {};
  const content = isObject(node?.content) ? node.content : {};
  const clientItemId = typeof metadata.clientItemId === 'string'
    ? metadata.clientItemId
    : (typeof identity.clientItemId === 'string' ? identity.clientItemId : undefined);
  const contentHash = typeof metadata.contentHash === 'string'
    ? metadata.contentHash
    : (typeof internalObject.contentHash === 'string'
      ? internalObject.contentHash
      : (typeof content.contentHash === 'string' ? content.contentHash : undefined));
  const batchIds = [];
  if (isObject(provenance.extraction) && typeof provenance.extraction.batchId === 'string' && provenance.extraction.batchId.length > 0) {
    batchIds.push(provenance.extraction.batchId);
  }
  if (typeof provenance.batchId === 'string' && provenance.batchId.length > 0) batchIds.push(provenance.batchId);
  if (typeof metadata.batchId === 'string' && metadata.batchId.length > 0) batchIds.push(metadata.batchId);
  if (typeof identity.batchId === 'string' && identity.batchId.length > 0) batchIds.push(identity.batchId);
  const requestIds = [];
  if (typeof identity.requestId === 'string' && identity.requestId.length > 0) requestIds.push(identity.requestId);
  if (typeof metadata.requestId === 'string' && metadata.requestId.length > 0) requestIds.push(metadata.requestId);
  const sourceChunkIds = [];
  if (Array.isArray(provenance.sourceChunkIds)) {
    for (const value of provenance.sourceChunkIds) {
      if (typeof value === 'string' && value.length > 0) sourceChunkIds.push(value);
    }
  }
  if (Array.isArray(provenance.evidence)) {
    for (const entry of provenance.evidence) {
      if (isObject(entry) && typeof entry.sourceChunkId === 'string' && entry.sourceChunkId.length > 0) {
        sourceChunkIds.push(entry.sourceChunkId);
      }
    }
  }
  const threadId = typeof content.threadId === 'string'
    ? content.threadId
    : (typeof internalObject.threadId === 'string'
      ? internalObject.threadId
      : (typeof provenance.threadId === 'string' ? provenance.threadId : undefined));
  const recordIds = Array.isArray(content.recordIds)
    ? content.recordIds.filter((value) => typeof value === 'string' && value.length > 0)
    : [];
  return {
    ...(node ? { domain: domainOfNode(node) } : {}),
    ...(recordIds.length === 1 ? { recordId: recordIds[0] } : {}),
    ...(clientItemId ? { clientItemId } : {}),
    ...(contentHash ? { contentHash } : {}),
    ...(batchIds.length > 0 ? { batchIds: [...new Set(batchIds)] } : {}),
    ...(requestIds.length > 0 ? { requestIds: [...new Set(requestIds)] } : {}),
    ...(sourceChunkIds.length > 0 ? { sourceChunkIds: [...new Set(sourceChunkIds)].slice(0, 128) } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

function collectItemOrigin(route, item, key, requestId, payload = null) {
  if (!isObject(item)) return null;
  const provenance = isObject(item.provenance) ? item.provenance : {};
  const batchIds = [];
  if (typeof item.batchId === 'string' && item.batchId.length > 0) batchIds.push(item.batchId);
  if (isObject(item.extraction) && typeof item.extraction.batchId === 'string') batchIds.push(item.extraction.batchId);
  if (typeof provenance.batchId === 'string' && provenance.batchId.length > 0) batchIds.push(provenance.batchId);
  if (isObject(provenance.extraction) && typeof provenance.extraction.batchId === 'string' && provenance.extraction.batchId.length > 0) {
    batchIds.push(provenance.extraction.batchId);
  }
  const sourceChunkIds = [];
  if (Array.isArray(provenance.sourceChunkIds)) {
    for (const value of provenance.sourceChunkIds) {
      if (typeof value === 'string' && value.length > 0) sourceChunkIds.push(value);
    }
  }
  if (Array.isArray(provenance.evidence)) {
    for (const entry of provenance.evidence) {
      if (isObject(entry) && typeof entry.sourceChunkId === 'string' && entry.sourceChunkId.length > 0) {
        sourceChunkIds.push(entry.sourceChunkId);
      }
    }
  }
  const requestIds = [];
  for (const value of [
    key,
    requestId,
    typeof item.requestId === 'string' ? item.requestId : null,
    typeof provenance.requestId === 'string' ? provenance.requestId : null,
    typeof payload?.requestId === 'string' ? payload.requestId : null,
  ]) {
    if (typeof value === 'string' && value.length > 0 && !requestIds.includes(value)) requestIds.push(value);
  }
  const domain = typeof item.domain === 'string' && item.domain.length > 0
    ? item.domain
    : (typeof payload?.domain === 'string' && payload.domain.length > 0 ? payload.domain : undefined);
  const threadId = typeof item.threadId === 'string' && item.threadId.length > 0
    ? item.threadId
    : (typeof provenance.threadId === 'string' && provenance.threadId.length > 0
      ? provenance.threadId
      : (typeof payload?.threadId === 'string' && payload.threadId.length > 0 ? payload.threadId : undefined));
  const common = {
    requestIds,
    batchIds: [...new Set(batchIds)],
    sourceChunkIds: [...new Set(sourceChunkIds)],
    ...(domain ? { domain } : {}),
    ...(threadId ? { threadId } : {}),
  };
  if (route === 'detail:write') {
    const recordIds = Array.isArray(item.recordIds)
      ? item.recordIds.filter((value) => typeof value === 'string' && value.length > 0)
      : [];
    const hasClientItemId = typeof item.clientItemId === 'string' && item.clientItemId.length > 0;
    const contentHash = typeof item.text === 'string'
      ? detailContentHashOf(item.text)
      : (typeof item.contentHash === 'string' && item.contentHash.length > 0 ? item.contentHash : undefined);
    return {
      ...common,
      ...(hasClientItemId ? { detailId: item.clientItemId, clientItemId: item.clientItemId } : {}),
      ...(contentHash ? { contentHash } : {}),
      recordIds,
    };
  }
  const hasClientItemId = typeof item.clientItemId === 'string' && item.clientItemId.length > 0;
  return {
    ...common,
    ...(hasClientItemId ? { clientItemId: item.clientItemId } : {}),
    ...(typeof item.contentHash === 'string' && item.contentHash.length > 0 ? { contentHash: item.contentHash } : {}),
  };
}

function intentActor(intent) {
  if (isObject(intent?.actor) && typeof intent.actor.type === 'string') {
    const type = intent.actor.type;
    if (type === 'agent') {
      return typeof intent.actor.agentId === 'string' && intent.actor.agentId.length > 0
        ? { type: 'agent', agentId: intent.actor.agentId }
        : null;
    }
    if (type === 'user' || type === 'system') return { type };
    return null;
  }
  const label = typeof intent?.origin?.actorId === 'string' && intent.origin.actorId.length > 0
    ? intent.origin.actorId
    : (typeof intent?.deletedBy === 'string' ? intent.deletedBy : '');
  if (label === 'user' || label === 'system') return { type: label };
  if (label.startsWith('agent:')) return { type: 'agent', agentId: label.slice('agent:'.length) };
  if (label.startsWith('agent:') === false && label.length > 0 && !label.includes(':') && intent?.scope === 'detail') {
    return { type: 'agent', agentId: label };
  }
  return null;
}

function canRecoverTarget(intent, target, node) {
  const actor = intentActor(intent);
  if (!actor) return false;
  if (actor.type === 'user' || actor.type === 'system') return true;
  if (actor.type !== 'agent') return false;
  if (domainOfNode(node) !== `agent:${actor.agentId}`) return false;
  const provenance = isObject(node?.metadata?.provenance) ? node.metadata.provenance : {};
  return provenance.writerId === actor.agentId;
}

function isConfirmedPreCommitError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (!code) return false;
  return new Set([
    'DURABLE_BATCH_TOO_LARGE',
    'validation_failed',
    'progress_conflict',
    'progress_missing',
    'progress_expired',
    'progress_capacity_exceeded',
    'op_purge_filters_full',
    'STORAGE_META_FULL',
    'invalid_namespace',
    'STORAGE_WRITE_REENTRANT',
    'STORAGE_WRITE_PERMIT_REVOKED',
    'maintenance_fence_required',
  ]).has(code);
}

export function createCapabilityRefPredicate(dataDir) {
  const batchLedgerPath = join(dataDir, 'extraction-batch-ledger.jsonl');
  const stagingPath = join(dataDir, 'staging', 'chunks.jsonl');
  const outboxDir = join(dataDir, 'outbox');
  const receiptLedgerPath = join(dataDir, 'capability-receipt-ledger.jsonl');
  const readJsonLines = (path) => {
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, lines: [] };
      return { ok: false, lines: [] };
    }
    const lines = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        lines.push(JSON.parse(line));
      } catch {
        return { ok: false, lines: [] };
      }
    }
    return { ok: true, lines };
  };
  return (view) => {
    const refs = {
      req: new Set((Array.isArray(view?.requestIds) ? view.requestIds : []).filter((v) => typeof v === 'string' && v.length > 0)),
      ci: new Set((Array.isArray(view?.clientItemIds) ? view.clientItemIds : []).filter((v) => typeof v === 'string' && v.length > 0)),
      batch: new Set((Array.isArray(view?.batchIds) ? view.batchIds : []).filter((v) => typeof v === 'string' && v.length > 0)),
    };
    if (refs.req.size === 0 && refs.ci.size === 0 && refs.batch.size === 0) return false;
    const matches = (value, kind) => typeof value === 'string' && value.length > 0 && refs[kind].has(value);
    try {
      // Active sidecar extraction batches (non-terminal, including pending/prewrite_rejected).
      const batchFile = readJsonLines(batchLedgerPath);
      if (!batchFile.ok) return true;
      const batches = new Map();
      for (const record of batchFile.lines) {
        if (!isObject(record) || record.recordType !== 'batch' || typeof record.batchId !== 'string') return true;
        let entry = batches.get(record.batchId);
        if (!entry) {
          entry = { terminal: false, req: new Set(), ci: new Set() };
          batches.set(record.batchId, entry);
        }
        if (record.event === 'terminal') entry.terminal = true;
        if (typeof record.requestId === 'string') entry.req.add(record.requestId);
        if (typeof record.clientItemId === 'string') entry.ci.add(record.clientItemId);
      }
      for (const [batchId, entry] of batches) {
        if (entry.terminal) continue;
        if (matches(batchId, 'batch')) return true;
        for (const value of entry.req) if (matches(value, 'req')) return true;
        for (const value of entry.ci) if (matches(value, 'ci')) return true;
      }
      // Local staging chunks still awaiting settlement.
      const stagingFile = readJsonLines(stagingPath);
      if (!stagingFile.ok) return true;
      for (const record of stagingFile.lines) {
        if (!isObject(record)) return true;
        const chunk = isObject(record.chunk) ? record.chunk : record;
        if (matches(chunk.batchId, 'batch') || matches(chunk.requestId, 'req') || matches(chunk.clientItemId, 'ci')) return true;
      }
      // Active outbox entries (dead/ subdir excluded).
      let outboxEntries;
      try {
        outboxEntries = readdirSync(outboxDir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === 'ENOENT') outboxEntries = [];
        else return true;
      }
      const walk = (value, depth) => {
        if (depth > 8 || value === null || typeof value !== 'object') return false;
        if (Array.isArray(value)) {
          for (const entry of value) if (walk(entry, depth + 1)) return true;
          return false;
        }
        for (const [key, entry] of Object.entries(value)) {
          if (key === 'requestId' && matches(entry, 'req')) return true;
          if (key === 'requestIds' && Array.isArray(entry) && entry.some((v) => matches(v, 'req'))) return true;
          if (key === 'clientItemId' && matches(entry, 'ci')) return true;
          if (key === 'clientItemIds' && Array.isArray(entry) && entry.some((v) => matches(v, 'ci'))) return true;
          if (key === 'batchId' && matches(entry, 'batch')) return true;
          if (key === 'batchIds' && Array.isArray(entry) && entry.some((v) => matches(v, 'batch'))) return true;
          if (entry && typeof entry === 'object' && walk(entry, depth + 1)) return true;
        }
        return false;
      };
      for (const entry of outboxEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        let parsed;
        try {
          parsed = JSON.parse(readFileSync(join(outboxDir, entry.name), 'utf8'));
        } catch {
          return true;
        }
        if (walk(parsed, 0)) return true;
      }
      // Capability receipt ledger itself: seen without committed is an unfinalized reference.
      const receiptFile = readJsonLines(receiptLedgerPath);
      if (!receiptFile.ok) return true;
      const receiptState = new Map();
      for (const record of receiptFile.lines) {
        if (!isObject(record) || record.recordType !== 'receipt') continue;
        if (typeof record.requestId !== 'string') return true;
        if (record.event === 'committed') receiptState.set(record.requestId, 'committed');
        else if (record.event === 'seen' && receiptState.get(record.requestId) !== 'committed') receiptState.set(record.requestId, 'seen');
      }
      for (const [requestId, state] of receiptState) {
        if (state === 'seen' && matches(requestId, 'req')) return true;
      }
      return false;
    } catch {
      return true;
    }
  };
}

function collectReceiptRefs(payload) {
  const clientItemIds = [];
  const batchIds = [];
  const push = (target, value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) return;
    if (target.length >= 512 || target.includes(value)) return;
    target.push(value);
  };
  if (isObject(payload)) {
    push(batchIds, payload.batchId);
    if (isObject(payload.extraction)) push(batchIds, payload.extraction.batchId);
    push(clientItemIds, payload.clientItemId);
    if (isObject(payload.provenance)) {
      push(batchIds, payload.provenance.batchId);
      if (isObject(payload.provenance.extraction)) push(batchIds, payload.provenance.extraction.batchId);
    }
    if (Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (!isObject(item)) continue;
        push(clientItemIds, item.clientItemId);
        push(batchIds, item.batchId);
        if (isObject(item.extraction)) push(batchIds, item.extraction.batchId);
        if (isObject(item.provenance)) {
          push(batchIds, item.provenance.batchId);
          if (isObject(item.provenance.extraction)) push(batchIds, item.provenance.extraction.batchId);
        }
      }
    }
  }
  return { clientItemIds, batchIds };
}

function receiptActorLabel(payload) {
  const actor = isObject(payload) ? payload.actor : null;
  if (!isObject(actor)) return 'unknown';
  if (actor.type === 'agent' && typeof actor.agentId === 'string' && actor.agentId.length > 0) return `agent:${actor.agentId}`.slice(0, 160);
  if (actor.type === 'user') return 'user';
  if (actor.type === 'system') return 'system';
  return 'unknown';
}

export function createCapabilityReceiptRuntime({
  dataDir,
  now = () => Date.now(),
  makeError,
  getApp = () => null,
  getService = () => null,
}) {
  const capabilityRefPredicate = typeof dataDir === 'string' && dataDir.length > 0
    ? createCapabilityRefPredicate(dataDir)
    : null;
  const ledger = typeof dataDir === 'string' && dataDir.length > 0
    ? new CapabilityReceiptLedger({ dataDir, now: () => now(), ...(capabilityRefPredicate ? { capabilityRefPredicate } : {}) })
    : null;
  const enabled = ledger !== null;
  const deletionLedger = typeof dataDir === 'string' && dataDir.length > 0
    ? new DeletionLedger({ dataDir, now: () => now() })
    : null;
  const deletionEnabled = deletionLedger !== null;
  const fail503 = (message, details) => makeError(503, 'receipt_ledger_unavailable', message, details, true);
  const deletionFail503 = (message, code = 'deletion_ledger_unavailable', details) => makeError(503, code, message, details, true);

  function assertScope(record, required) {
    if (!record || !Array.isArray(record.scopes)) return;
    if (!record.scopes.includes(required)) {
      throw makeError(403, 'forbidden_scope', `能力令牌缺少 ${required} scope`, { required }, false);
    }
  }

  return {
    enabled,
    ledger,
    getLedger() { return ledger; },
    status() { return ledger?.status() ?? null; },
    compact(options = {}) { return ledger?.compact(options); },
    async init() {
      if (ledger) await ledger.init().catch(() => undefined);
      if (deletionLedger) await deletionLedger.init().catch(() => undefined);
    },
    getDeletionLedger() { return deletionLedger; },
    deletionLedgerStatus() { return deletionLedger?.status() ?? null; },
    compactDeletionLedger(options = {}) { return deletionLedger?.compact(options); },
    precheckCommitLimits({ eventSpecs = [], puts = [], tombstones = [], opRecord = null } = {}) {
      const ops = eventSpecs.length + puts.length + tombstones.length;
      if (ops > MAX_INTERNAL_COMMIT_OPS) {
        const error = new Error('durable batch 超过 500 ops / 1MiB 上限');
        error.code = 'DURABLE_BATCH_TOO_LARGE';
        error.details = { code: 'DURABLE_BATCH_TOO_LARGE', maxOps: MAX_INTERNAL_COMMIT_OPS, maxBytes: MAX_INTERNAL_COMMIT_BYTES, ops };
        throw error;
      }
      const bytes = Buffer.byteLength(strictCanonicalJson({
        eventSpecs,
        exactEvents: [],
        puts,
        edgePuts: [],
        deleteNodes: [],
        deleteEdges: [],
        tombstones,
        opRecord: opRecord ?? null,
        progress: null,
      }), 'utf8');
      if (bytes > MAX_INTERNAL_COMMIT_BYTES) {
        const error = new Error('durable batch 超过 500 ops / 1MiB 上限');
        error.code = 'DURABLE_BATCH_TOO_LARGE';
        error.details = { code: 'DURABLE_BATCH_TOO_LARGE', maxOps: MAX_INTERNAL_COMMIT_OPS, maxBytes: MAX_INTERNAL_COMMIT_BYTES, ops, bytes };
        throw error;
      }
    },
    isConfirmedPreCommitFailure(error) {
      return isConfirmedPreCommitError(error);
    },
    async rebuildDeletionLedgerFromGraph() {
      if (!deletionLedger) return { appended: 0 };
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) {
        if (deletionLedger.initialized) deletionLedger.markUnavailable(deletionLedger.unavailableReason ?? 'ledger_unavailable');
        return { appended: 0, unavailable: true };
      }
      const app = getApp();
      if (!app) return { appended: 0, deferred: true };
      const storage = app?.storage;
      if (!storage || typeof storage.listNodes !== 'function') {
        deletionLedger.markUnavailable('rebuild_storage_unavailable');
        return { appended: 0, failed: true };
      }
      try {
        const nodes = await storage.listNodes();
        if (!Array.isArray(nodes)) throw new Error('storage.listNodes did not return an array');
        const candidates = nodes.filter((node) => isObject(node)
          && typeof node.id === 'string'
          && typeof node.deletedAt === 'number'
          && !(isObject(node.metadata) && node.metadata.internal === true && node.type !== 'detail_record'));
        return await deletionLedger.rebuildFromGraph(candidates);
      } catch (error) {
        deletionLedger.markUnavailable(typeof error?.code === 'string' ? error.code : 'graph_rebuild_failed');
        return { appended: 0, failed: true };
      }
    },
    buildDeletionPlan({ payload, actor, nodes, recordIds = [], detailIds = [], domain, requestId = null } = {}) {
      if (!deletionLedger) return null;
      const nodeMap = nodes instanceof Map ? nodes : new Map();
      const targets = [];
      const targetMeta = new Map();
      for (const id of recordIds) {
        if (typeof id !== 'string' || id.length === 0) continue;
        targets.push({ targetType: 'record', targetId: id });
        targetMeta.set(`record:${id}`, collectNodeDeletionOrigin(nodeMap.get(id)));
      }
      for (const id of detailIds) {
        if (typeof id !== 'string' || id.length === 0) continue;
        if (targets.some((entry) => entry.targetId === id)) continue;
        targets.push({ targetType: 'detail', targetId: id });
        targetMeta.set(`detail:${id}`, collectNodeDeletionOrigin(nodeMap.get(id)));
      }
      if (targets.length === 0) return null;
      const orderedMeta = targets.map((entry) => targetMeta.get(`${entry.targetType}:${entry.targetId}`) ?? {});
      const firstMeta = orderedMeta[0] ?? {};
      const scope = ['domain', 'thread'].includes(payload?.scope)
        ? payload.scope
        : (recordIds.length > 0 ? 'record' : 'detail');
      const domainValue = typeof domain === 'string' && domain.length > 0
        ? domain
        : (typeof payload?.domain === 'string' && payload.domain.length > 0 ? payload.domain : 'default');
      const threadId = typeof payload?.threadId === 'string' && payload.threadId.length > 0
        ? payload.threadId
        : firstMeta.threadId;
      const actorLabel = actor?.type === 'agent'
        ? `agent:${actor.agentId}`
        : actor?.type === 'user'
          ? 'user'
          : actor?.type === 'system' ? 'system' : 'unknown';
      const origin = {
        source: 'local',
        actorId: actorLabel,
        ...(typeof requestId === 'string' && requestId.length > 0 ? { idempotencyKey: requestId.slice(0, 256) } : {}),
      };
      const mergeField = (field, ...values) => {
        const out = [];
        for (const value of values) {
          if (Array.isArray(value)) {
            for (const item of value) if (typeof item === 'string' && item.length > 0 && !out.includes(item)) out.push(item);
          } else if (typeof value === 'string' && value.length > 0 && !out.includes(value)) {
            out.push(value);
          }
        }
        return out;
      };
      const batchIds = mergeField('batchIds', payload?.batchIds, ...orderedMeta.map((m) => m.batchIds));
      const sourceChunkIds = mergeField('sourceChunkIds', payload?.sourceChunkIds, ...orderedMeta.map((m) => m.sourceChunkIds));
      const requestIds = mergeField('requestIds', payload?.requestIds, requestId, ...orderedMeta.map((m) => m.requestIds));
      const clientItemId = typeof payload?.clientItemId === 'string' && payload.clientItemId.length > 0
        ? payload.clientItemId
        : orderedMeta.find((m) => typeof m.clientItemId === 'string')?.clientItemId;
      const contentHash = typeof payload?.contentHash === 'string' && payload.contentHash.length > 0
        ? payload.contentHash
        : orderedMeta.find((m) => typeof m.contentHash === 'string')?.contentHash;
      const reason = typeof payload?.reason === 'string' && DELETION_LEDGER_REASONS.includes(payload.reason)
        ? payload.reason
        : (recordIds.length > 0 ? 'record_deleted' : 'detail_deleted');
      const actorValue = actor?.type === 'agent'
        ? { type: 'agent', agentId: String(actor.agentId ?? '').slice(0, 160) }
        : actor?.type === 'user'
          ? { type: 'user', ...(typeof actor.userId === 'string' ? { userId: actor.userId.slice(0, 160) } : {}) }
          : { type: 'system' };
      const intent = {
        scope,
        domain: domainValue,
        ...(threadId ? { threadId } : {}),
        targets,
        ...(clientItemId ? { clientItemId } : {}),
        ...(contentHash ? { contentHash } : {}),
        ...(batchIds.length > 0 ? { batchIds } : {}),
        ...(sourceChunkIds.length > 0 ? { sourceChunkIds } : {}),
        ...(requestIds.length > 0 ? { requestIds } : {}),
        origin,
        actor: actorValue,
        requestedAt: now(),
        deletedBy: actorLabel,
        reason,
      };
      return {
        intent, targets, targetMeta, scope, domain: domainValue, threadId, origin, deletedBy: actorLabel, reason,
      };
    },
    async beginDeletionIntent(plan) {
      if (!deletionLedger || !plan) return null;
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) {
        throw deletionFail503('DeletionLedger 不可用，拒绝删除（零 graph 修改）');
      }
      try {
        return await deletionLedger.appendIntent(plan.intent);
      } catch (error) {
        if (error instanceof DeletionLedgerError && error.status === 422) {
          throw makeError(422, error.code, error.message, error.details, false);
        }
        throw deletionFail503('delete_intent 写入失败，拒绝删除（零 graph 修改）', 'deletion_ledger_unavailable', { reason: error?.code ?? 'write_failed' });
      }
    },
    buildCommittedTombstones(plan, { deletedAt = now(), deletedBy, reason } = {}) {
      if (!plan) return [];
      return plan.targets.map((target) => {
        const meta = plan.targetMeta.get(`${target.targetType}:${target.targetId}`) ?? {};
        return {
          targetType: target.targetType,
          targetId: target.targetId,
          ...(target.targetType === 'detail' ? { detailId: target.targetId } : { recordId: target.targetId }),
          scope: target.targetType === 'detail'
            ? (plan.scope === 'domain' || plan.scope === 'thread' ? plan.scope : 'detail')
            : (plan.scope === 'domain' || plan.scope === 'thread' ? plan.scope : 'record'),
          domain: typeof meta.domain === 'string' && meta.domain.length > 0 ? meta.domain : plan.domain,
          ...(meta.recordId ? { recordId: meta.recordId } : {}),
          ...(plan.threadId || meta.threadId ? { threadId: meta.threadId ?? plan.threadId } : {}),
          ...(meta.clientItemId ? { clientItemId: meta.clientItemId } : {}),
          ...(meta.contentHash ? { contentHash: meta.contentHash } : {}),
          ...(meta.batchIds?.length ? { batchIds: meta.batchIds } : {}),
          ...(meta.sourceChunkIds?.length ? { sourceChunkIds: meta.sourceChunkIds } : {}),
          ...(meta.requestIds?.length || plan.intent.requestIds?.length
            ? { requestIds: [...new Set([...(meta.requestIds ?? []), ...(plan.intent.requestIds ?? [])])] }
            : {}),
          origin: plan.origin,
          deletedAt,
          deletedBy: deletedBy ?? plan.deletedBy ?? 'unknown',
          reason: reason ?? plan.reason ?? 'delete',
        };
      });
    },
    async completeDeletionIntent({ operationId, plan, deletedAt, deletedBy, reason, extraTombstones = [] } = {}) {
      if (!deletionLedger || !operationId) return null;
      if (!deletionLedger.available) {
        throw deletionFail503('DeletionLedger 不可用，删除结果待恢复', 'deletion_ledger_committed_failed');
      }
      const tombstones = [
        ...this.buildCommittedTombstones(plan, { deletedAt, deletedBy, reason }),
        ...(Array.isArray(extraTombstones) ? extraTombstones : []),
      ];
      if (tombstones.length === 0) return [];
      try {
        return await deletionLedger.appendCommitted({ operationId, tombstones });
      } catch (error) {
        throw deletionFail503(
          '删除已提交但 committed 写入失败，保留 intent 等待恢复',
          'deletion_ledger_committed_failed',
          { operationId, reason: error?.code ?? 'write_failed' },
        );
      }
    },
    async completeDeletionIntentIfApplied({ operationId, plan, deletedAt, deletedBy, reason } = {}) {
      if (!deletionLedger || !operationId || !plan) return false;
      const storage = getApp()?.storage;
      if (!storage || typeof storage.getNode !== 'function') return false;
      try {
        for (const target of plan.targets ?? []) {
          const node = await storage.getNode(target.targetId);
          if (node && typeof node.deletedAt !== 'number') return false;
        }
        await this.completeDeletionIntent({ operationId, plan, deletedAt, deletedBy, reason });
        return true;
      } catch {
        return false;
      }
    },
    async completeDetailDeletion({ plan, intent, deletedIds = [], payload, actor, domain, requestId = null, nodes = null, deletedBy, deletedAt = now() } = {}) {
      if (!deletionLedger || !intent) return null;
      const uniqueDeleted = Array.isArray(deletedIds)
        ? [...new Set(deletedIds.filter((id) => typeof id === 'string' && id.length > 0))]
        : [];
      const plannedTargets = Array.isArray(plan?.targets) ? plan.targets : [];
      const plannedIds = new Set(plannedTargets.map((target) => target.targetId));
      if (uniqueDeleted.length === 0) {
        await this.abortDeletionIntent(intent.operationId, 'no_detail_deleted');
        return null;
      }
      const exact = plannedTargets.length === uniqueDeleted.length
        && uniqueDeleted.every((id) => plannedIds.has(id));
      const actualPlan = exact
        ? plan
        : this.buildDeletionPlan({
          payload,
          actor,
          nodes: nodes instanceof Map ? nodes : new Map(),
          detailIds: uniqueDeleted,
          domain,
          requestId,
        });
      if (!actualPlan) return null;
      const tombstones = this.buildCommittedTombstones(actualPlan, { deletedAt, deletedBy, reason: 'detail_deleted' });
      if (!deletionLedger.available) {
        throw deletionFail503('detail 删除已提交但 committed 写入失败，保留 intent', 'deletion_ledger_committed_failed');
      }
      let committed;
      try {
        committed = await deletionLedger.appendCommitted({ operationId: intent.operationId, tombstones });
      } catch (error) {
        throw deletionFail503('detail 删除已提交但 committed 写入失败，保留 intent', 'deletion_ledger_committed_failed', { reason: error?.code ?? 'write_failed' });
      }
      if (!exact) await this.abortDeletionIntent(intent.operationId, 'partial_detail_delete');
      return committed;
    },
    async settleDeletionAfterCommitError({ operationId, plan, deletedAt, deletedBy, reason, error } = {}) {
      if (!deletionLedger || !operationId) return;
      if (isConfirmedPreCommitError(error)) {
        await this.abortDeletionIntent(operationId, 'commit_precheck_failed');
        return;
      }
      await this.completeDeletionIntentIfApplied({ operationId, plan, deletedAt, deletedBy, reason });
    },
    async settleDetailDeletionAfterError({ plan, intent, error, payload, actor, domain, requestId = null, nodes = null, deletedBy, deletedAt = now() } = {}) {
      if (!deletionLedger || !intent) return;
      if (isConfirmedPreCommitError(error)) {
        await this.abortDeletionIntent(intent.operationId, 'commit_precheck_failed');
        return;
      }
      const storage = getApp()?.storage;
      const deletedIds = [];
      if (storage && typeof storage.getNode === 'function') {
        for (const target of plan?.targets ?? []) {
          try {
            const node = await storage.getNode(target.targetId);
            if (!node || typeof node.deletedAt === 'number') deletedIds.push(target.targetId);
          } catch {
            // Unknown state: keep pending intent for recovery.
          }
        }
      }
      if (deletedIds.length === 0) return;
      await this.completeDetailDeletion({
        plan, intent, deletedIds, payload, actor, domain, requestId, nodes, deletedBy, deletedAt,
      }).catch(() => undefined);
    },
    async abortDeletionIntent(operationId, reason = 'aborted') {
      if (!deletionLedger || !operationId) return null;
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) {
        throw deletionFail503('DeletionLedger 不可用，abort 失败 fail-closed', 'deletion_ledger_unavailable');
      }
      try {
        return await deletionLedger.appendAborted({ operationId, reason });
      } catch (error) {
        throw deletionFail503(
          'delete intent abort 写入失败，保留 fail-closed',
          'deletion_ledger_unavailable',
          { operationId, reason: error?.code ?? 'write_failed' },
        );
      }
    },
    async recoverDeletions() {
      if (!deletionLedger) return { recovered: 0 };
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) return { recovered: 0, unavailable: true };
      let pending;
      try { pending = deletionLedger.pendingIntents() ?? []; } catch { return { recovered: 0, unavailable: true }; }
      if (pending.length === 0) return { recovered: 0 };
      const app = getApp();
      const service = getService();
      const coordinator = app?.storage?.getCoordinator?.() ?? null;
      const storage = app?.storage;
      if (!coordinator || !storage) return { recovered: 0, deferred: true };
      const detailReasons = new Set(['user_requested', 'record_deleted', 'retention_expired', 'quota_evicted', 'checkpoint_deleted']);
      const tombstoneFor = (intent, target, node) => {
        const meta = node ? collectNodeDeletionOrigin(node) : {};
        const domain = typeof meta.domain === 'string' && meta.domain.length > 0
          ? meta.domain
          : (typeof node?.namespace === 'string' && node.namespace.length > 0 ? node.namespace : (intent.domain ?? 'default'));
        const deletedAt = typeof node?.deletedAt === 'number'
          ? node.deletedAt
          : (typeof intent.requestedAt === 'number' ? intent.requestedAt : now());
        const requestIds = [...new Set([...(meta.requestIds ?? []), ...(intent.requestIds ?? [])])];
        const batchIds = meta.batchIds?.length ? meta.batchIds : (intent.batchIds ?? []);
        const sourceChunkIds = meta.sourceChunkIds?.length ? meta.sourceChunkIds : (intent.sourceChunkIds ?? []);
        const clientItemId = meta.clientItemId ?? intent.clientItemId;
        const contentHash = meta.contentHash ?? intent.contentHash;
        const threadId = meta.threadId ?? intent.threadId;
        return {
          targetType: target.targetType,
          targetId: target.targetId,
          ...(target.targetType === 'detail' ? { detailId: target.targetId } : { recordId: target.targetId }),
          ...(target.targetType === 'detail' && meta.recordId ? { recordId: meta.recordId } : {}),
          scope: target.targetType === 'detail'
            ? (intent.scope === 'domain' || intent.scope === 'thread' ? intent.scope : 'detail')
            : (intent.scope === 'domain' || intent.scope === 'thread' ? intent.scope : 'record'),
          domain,
          ...(threadId ? { threadId } : {}),
          ...(contentHash ? { contentHash } : {}),
          ...(clientItemId ? { clientItemId } : {}),
          ...(batchIds.length > 0 ? { batchIds } : {}),
          ...(sourceChunkIds.length > 0 ? { sourceChunkIds } : {}),
          ...(requestIds.length > 0 ? { requestIds } : {}),
          origin: intent.origin ?? { source: 'local', actorId: 'deletion_recovery' },
          deletedAt,
          deletedBy: intent.deletedBy ?? 'unknown',
          reason: intent.reason ?? 'delete',
        };
      };
      let recovered = 0;
      for (const intent of pending) {
        try {
          const result = await coordinator.withWriteLock(async (session) => {
            const targets = (Array.isArray(intent.targets) ? intent.targets : [])
              .filter((target) => target && typeof target.targetId === 'string' && target.targetId.length > 0);
            if (targets.length === 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_rejected' });
              return { resolved: true, tombstoned: 0 };
            }
            const before = new Map();
            const liveRecords = [];
            const liveDetails = [];
            const liveUnauthorized = [];
            for (const target of targets) {
              const key = `${target.targetType}:${target.targetId}`;
              const node = await storage.getNode(target.targetId);
              before.set(key, node);
              if (node && typeof node.deletedAt !== 'number') {
                if (canRecoverTarget(intent, target, node)) {
                  if (target.targetType === 'detail') liveDetails.push(target.targetId);
                  else liveRecords.push(target.targetId);
                } else {
                  liveUnauthorized.push(target);
                }
              }
            }
            let modified = false;
            let preCommitFailure = null;
            let extraDetails = [];
            if (liveRecords.length > 0 && typeof service?.delete === 'function') {
              try {
                const deleted = await service.delete(liveRecords, { permit: session.permit, skipDeletionLedger: true });
                modified = true;
                if (Array.isArray(deleted?.detailsDeleted)) {
                  extraDetails = deleted.detailsDeleted.filter((id) => typeof id === 'string');
                }
              } catch (error) {
                if (isConfirmedPreCommitError(error)) preCommitFailure = error;
                else throw error;
              }
            }
            if (liveDetails.length > 0 && typeof service?.deleteDetails === 'function') {
              const actor = intentActor(intent);
              const actorType = actor?.type ?? 'system';
              const agentId = actor?.type === 'agent' ? actor.agentId : undefined;
              try {
                const deleted = await service.deleteDetails(liveDetails, {
                  permit: session.permit,
                  reason: detailReasons.has(intent.reason) ? intent.reason : 'user_requested',
                  actorType,
                  ...(agentId ? { agentId } : {}),
                  skipDeletionLedger: true,
                });
                if (Array.isArray(deleted?.deleted) && deleted.deleted.length > 0) modified = true;
              } catch (error) {
                if (isConfirmedPreCommitError(error)) preCommitFailure = error;
                else throw error;
              }
            }
            const confirmed = [];
            const stillLiveAuthorized = [];
            const stillLiveUnauthorized = [];
            for (const target of targets) {
              const key = `${target.targetType}:${target.targetId}`;
              const prior = before.get(key);
              const node = await storage.getNode(target.targetId);
              const wasAuthorized = !prior || typeof prior.deletedAt === 'number'
                || canRecoverTarget(intent, target, prior);
              if (node && typeof node.deletedAt === 'number') {
                confirmed.push(tombstoneFor(intent, target, node));
              } else if (!node) {
                if (wasAuthorized && (modified || preCommitFailure === null)) {
                  confirmed.push(tombstoneFor(intent, target, null));
                } else if (!wasAuthorized) {
                  stillLiveUnauthorized.push(target);
                } else {
                  stillLiveAuthorized.push(target);
                }
              } else if (wasAuthorized) {
                stillLiveAuthorized.push(target);
              } else {
                stillLiveUnauthorized.push(target);
              }
            }
            const seenExtra = new Set(confirmed.map((entry) => entry.detailId).filter(Boolean));
            for (const id of extraDetails) {
              if (seenExtra.has(id)) continue;
              const node = await storage.getNode(id);
              if (!node || typeof node.deletedAt !== 'number') continue;
              confirmed.push(tombstoneFor(intent, { targetType: 'detail', targetId: id }, node));
            }
            if (confirmed.length > 0) {
              await deletionLedger.appendCommitted({ operationId: intent.operationId, tombstones: confirmed });
            }
            if (stillLiveAuthorized.length > 0) {
              return { resolved: false, tombstoned: confirmed.length };
            }
            if (stillLiveUnauthorized.length > 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_unauthorized_targets' });
              return { resolved: true, tombstoned: confirmed.length };
            }
            if (preCommitFailure !== null && confirmed.length === 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_rejected' });
              return { resolved: true, tombstoned: 0 };
            }
            if (confirmed.length === 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_rejected' });
              return { resolved: true, tombstoned: 0 };
            }
            return { resolved: true, tombstoned: confirmed.length };
          }, { mode: 'default' });
          if (result?.resolved) recovered += 1;
        } catch {
          // Fail-closed: keep the pending intent for the next recovery attempt.
        }
      }
      return { recovered };
    },
    wrapRun(context, runInner) {
      const { key, route, payload, requestAttestation, sha256Hex, canonicalJson, stripTimeFields } = context;
      const requestStartedAt = now();
      const requestEpochs = deletionEnabled && deletionLedger.initialized && deletionLedger.available
        ? (deletionLedger.epochs() ?? {})
        : null;
      const guardDeletion = async () => {
        if (!deletionEnabled) return;
        if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
        if (!deletionLedger.available) {
          throw deletionFail503('DeletionLedger 不可用，写入 fail-closed');
        }
        if (route !== 'write' && route !== 'detail:write') return;
        const items = isObject(payload) && Array.isArray(payload.items) ? payload.items : [];
        if (requestEpochs !== null) {
          const currentEpochs = deletionLedger.epochs() ?? {};
          const targetDomains = new Set();
          for (const item of items) {
            if (isObject(item) && typeof item.domain === 'string' && item.domain.length > 0) targetDomains.add(item.domain);
          }
          if (isObject(payload) && typeof payload.domain === 'string' && payload.domain.length > 0) targetDomains.add(payload.domain);
          for (const [domain, current] of Object.entries(currentEpochs)) {
            if (targetDomains.size > 0 && !targetDomains.has(domain)) continue;
            const previous = typeof requestEpochs[domain] === 'number' ? requestEpochs[domain] : 0;
            if (current > previous) {
              throw makeError(409, 'deletion_epoch_conflict', '删除 epoch 已变化，拒绝旧写请求', {
                domain, expectedEpoch: previous, currentEpoch: current,
              }, false);
            }
          }
        }
        const requestId = key ?? (isObject(payload) && typeof payload.requestId === 'string' ? payload.requestId : null);
        for (const item of items) {
          const origin = collectItemOrigin(route, item, key, requestId, payload);
          if (!origin) continue;
          const baseMatch = {
            ...(origin.clientItemId ? { clientItemId: origin.clientItemId } : {}),
            ...(origin.contentHash ? { contentHash: origin.contentHash } : {}),
            ...(origin.requestIds?.length ? { requestIds: origin.requestIds, requestId: origin.requestIds[0] } : {}),
            ...(origin.batchIds?.length ? { batchIds: origin.batchIds, batchId: origin.batchIds[0] } : {}),
            ...(origin.sourceChunkIds?.length ? { sourceChunkIds: origin.sourceChunkIds } : {}),
            ...(origin.domain ? { domain: origin.domain } : {}),
            ...(origin.threadId ? { threadId: origin.threadId } : {}),
            createdAt: requestStartedAt,
          };
          if (route === 'detail:write') {
            const recordIds = Array.isArray(origin.recordIds) ? origin.recordIds : [];
            for (const recordId of recordIds) {
              const match = deletionLedger.matchesDeletion({ recordId });
              if (match.blocked) {
                throw makeError(409, 'deleted_tombstone_prevents_resurrection', '目标记录已被删除，拒绝引用已删记录', {
                  state: match.state, operationId: match.operationId ?? null, tombstoneId: match.tombstoneId ?? null, recordId,
                }, false);
              }
            }
            const detailMatch = deletionLedger.matchesDeletion({
              ...(origin.detailId ? { detailId: origin.detailId } : {}),
              ...baseMatch,
            });
            if (detailMatch.blocked) {
              throw makeError(409, 'deleted_tombstone_prevents_resurrection', '目标详情已被删除，拒绝旧请求重放', {
                state: detailMatch.state, operationId: detailMatch.operationId ?? null, tombstoneId: detailMatch.tombstoneId ?? null,
              }, false);
            }
            continue;
          }
          const match = deletionLedger.matchesDeletion(baseMatch);
          if (match.blocked) {
            throw makeError(409, 'deleted_tombstone_prevents_resurrection', '旧请求/来源命中删除墓碑或被删除 intent 阻断', {
              state: match.state,
              operationId: match.operationId ?? null,
              tombstoneId: match.tombstoneId ?? null,
              ...(origin.clientItemId ? { clientItemId: origin.clientItemId } : {}),
            }, false);
          }
        }
      };
      if (!deletionEnabled) return async (session) => runInner(session, null);
      if (!enabled || key === null) {
        return async (session) => runInner(session, guardDeletion);
      }
      const at = () => now();
      const hashPayload = requestAttestation?.route === '/write'
        ? stripTimeFields(payload, '/write')
        : payload;
      const requestHash = sha256Hex(canonicalJson(hashPayload));
      const refs = collectReceiptRefs(payload);
      const actor = receiptActorLabel(payload);
      const capabilityMode = requestAttestation?.attested === true ? 'b1' : 'legacy';
      return async (session) => {
        try {
          await ledger.recordSeen({
            requestId: key,
            clientItemIds: refs.clientItemIds,
            batchIds: refs.batchIds,
            actor,
            route,
            bodyHash: requestHash,
            capabilityMode,
            now: at(),
          });
        } catch (error) {
          if (error instanceof ReceiptLedgerError || error instanceof DurableLedgerError) {
            throw fail503('CapabilityReceiptLedger 不可用，拒绝执行写入');
          }
          throw error;
        }
        const result = await runInner(session, guardDeletion);
        try {
          await ledger.recordCommitted({
            requestId: key,
            clientItemIds: refs.clientItemIds,
            batchIds: refs.batchIds,
            actor,
            route,
            bodyHash: requestHash,
            capabilityMode,
            capabilityResultDigest: sha256Hex(canonicalJson({ route, requestId: key, requestHash })).slice(0, 64),
            now: at(),
          });
        } catch (error) {
          if (error instanceof ReceiptLedgerError || error instanceof DurableLedgerError) {
            throw fail503('receipt committed 写入失败，结果需对账');
          }
          throw error;
        }
        return result;
      };
    },
    async handleRoute({ route, isPost, record, requireObjectBody, sendOk }) {
      if (route === 'deletions/query') {
        if (!isPost) throw makeError(405, 'method_not_allowed', 'deletions/query 仅接受 POST', undefined, false);
        assertScope(record, 'memory.read');
        if (!deletionLedger) {
          sendOk({ status: 'unavailable', ledgerState: 'unavailable', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [], blocked: true });
          return true;
        }
        if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
        const payload = requireObjectBody();
        if (deletionLedger.initialized && deletionLedger.available) {
          await this.rebuildDeletionLedgerFromGraph().catch(() => undefined);
        }
        const result = await deletionLedger.query(payload, { now: now() });
        sendOk(result);
        return true;
      }
      if (route !== 'receipts/query' && route !== 'receipts/pin') return false;
      if (!isPost) throw makeError(405, 'method_not_allowed', `${route} 仅接受 POST`, undefined, false);
      if (!ledger) {
        if (route === 'receipts/query') {
          sendOk({ status: 'unavailable', items: [], queryWindow: null, pins: [], pinnedUntil: null, ledgerState: 'unavailable' });
          return true;
        }
        throw fail503('CapabilityReceiptLedger 不可用');
      }
      if (route === 'receipts/query') {
        assertScope(record, 'memory.read');
        const payload = requireObjectBody();
        const result = await ledger.query(payload, { now: now() });
        sendOk(result);
        return true;
      }
      const payload = requireObjectBody();
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!['acquire', 'renew', 'release', 'query', 'reclaim'].includes(action)) {
        throw makeError(422, 'validation_failed', '未知 pin action', { field: 'action' }, false);
      }
      assertScope(record, action === 'query' ? 'memory.read' : 'memory.write');
      const result = await ledger.pin(payload, { now: now() });
      sendOk(result);
      return true;
    },
    mapError(error) {
      if (error instanceof ReceiptLedgerError) {
        return { status: error.status, code: error.code, message: error.message, details: error.details, retryable: error.retryable };
      }
      if (error instanceof DeletionLedgerError) {
        return { status: error.status, code: error.code, message: error.message, details: error.details, retryable: error.retryable };
      }
      if (error instanceof DurableLedgerError) {
        return { status: 503, code: 'receipt_ledger_unavailable', message: 'CapabilityReceiptLedger 不可用', details: undefined, retryable: true };
      }
      return null;
    },
  };
}
