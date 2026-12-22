// Thin runtime wiring for CapabilityReceiptLedger (+ DeletionLedger in PR-3b
// slice 3) used by memory-capability.mjs so the router stays thin.

import {
  CapabilityReceiptLedger,
  DurableLedgerError,
  ReceiptLedgerError,
} from './capability-receipt-ledger.mjs';
import { DeletionLedger, DeletionLedgerError } from './deletion-ledger.mjs';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collectNodeDeletionOrigin(node) {
  const metadata = isObject(node?.metadata) ? node.metadata : {};
  const provenance = isObject(metadata.provenance) ? metadata.provenance : {};
  const identity = isObject(metadata.idempotency) ? metadata.idempotency : {};
  const clientItemId = typeof metadata.clientItemId === 'string'
    ? metadata.clientItemId
    : (typeof identity.clientItemId === 'string' ? identity.clientItemId : undefined);
  const contentHash = typeof metadata.contentHash === 'string' ? metadata.contentHash : undefined;
  const batchIds = [];
  if (isObject(provenance.extraction) && typeof provenance.extraction.batchId === 'string' && provenance.extraction.batchId.length > 0) {
    batchIds.push(provenance.extraction.batchId);
  }
  if (typeof metadata.batchId === 'string' && metadata.batchId.length > 0) batchIds.push(metadata.batchId);
  const requestIds = [];
  if (typeof identity.requestId === 'string' && identity.requestId.length > 0) requestIds.push(identity.requestId);
  const sourceChunkIds = [];
  if (Array.isArray(provenance.evidence)) {
    for (const entry of provenance.evidence) {
      if (isObject(entry) && typeof entry.sourceChunkId === 'string' && entry.sourceChunkId.length > 0) {
        sourceChunkIds.push(entry.sourceChunkId);
      }
    }
  }
  const threadId = isObject(node?.content) && typeof node.content.threadId === 'string'
    ? node.content.threadId
    : (typeof provenance.threadId === 'string' ? provenance.threadId : undefined);
  return {
    ...(clientItemId ? { clientItemId } : {}),
    ...(contentHash ? { contentHash } : {}),
    ...(batchIds.length > 0 ? { batchIds: [...new Set(batchIds)] } : {}),
    ...(requestIds.length > 0 ? { requestIds: [...new Set(requestIds)] } : {}),
    ...(sourceChunkIds.length > 0 ? { sourceChunkIds: [...new Set(sourceChunkIds)].slice(0, 128) } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

function collectItemOrigin(route, item, key, requestId) {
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
  if (Array.isArray(provenance.evidence)) {
    for (const entry of provenance.evidence) {
      if (isObject(entry) && typeof entry.sourceChunkId === 'string' && entry.sourceChunkId.length > 0) {
        sourceChunkIds.push(entry.sourceChunkId);
      }
    }
  }
  const requestIds = [];
  if (typeof key === 'string' && key.length > 0) requestIds.push(key);
  if (typeof requestId === 'string' && requestId.length > 0 && !requestIds.includes(requestId)) requestIds.push(requestId);
  if (route === 'detail:write') {
    const recordIds = Array.isArray(item.recordIds)
      ? item.recordIds.filter((value) => typeof value === 'string' && value.length > 0)
      : [];
    return { recordIds, detailId: item.clientItemId, requestIds, batchIds: [...new Set(batchIds)], sourceChunkIds };
  }
  return {
    ...(typeof item.clientItemId === 'string' && item.clientItemId.length > 0 ? { clientItemId: item.clientItemId } : {}),
    ...(typeof item.contentHash === 'string' && item.contentHash.length > 0 ? { contentHash: item.contentHash } : {}),
    requestIds,
    batchIds: [...new Set(batchIds)],
    sourceChunkIds,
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
  const ledger = typeof dataDir === 'string' && dataDir.length > 0
    ? new CapabilityReceiptLedger({ dataDir, now: () => now() })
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
    async rebuildDeletionLedgerFromGraph() {
      if (!deletionLedger) return { appended: 0 };
      if (!deletionLedger.available && !deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) return { appended: 0, unavailable: true };
      const app = getApp();
      const storage = app?.storage;
      if (!storage || typeof storage.listNodes !== 'function') return { appended: 0 };
      try {
        const nodes = await storage.listNodes();
        const candidates = nodes.filter((node) => isObject(node)
          && typeof node.id === 'string'
          && typeof node.deletedAt === 'number'
          && !(isObject(node.metadata) && node.metadata.internal === true && node.type !== 'detail_record'));
        return await deletionLedger.rebuildFromGraph(candidates);
      } catch {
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
      const requestIds = mergeField('requestIds', payload?.requestIds, ...orderedMeta.map((m) => m.requestIds));
      const clientItemId = typeof payload?.clientItemId === 'string' && payload.clientItemId.length > 0
        ? payload.clientItemId
        : orderedMeta.find((m) => typeof m.clientItemId === 'string')?.clientItemId;
      const contentHash = typeof payload?.contentHash === 'string' && payload.contentHash.length > 0
        ? payload.contentHash
        : orderedMeta.find((m) => typeof m.contentHash === 'string')?.contentHash;
      const reason = typeof payload?.reason === 'string' && payload.reason.length > 0
        ? payload.reason.slice(0, 160)
        : (recordIds.length > 0 ? 'record_deleted' : 'detail_deleted');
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
          domain: plan.domain,
          ...(plan.threadId ? { threadId: plan.threadId } : {}),
          ...(meta.clientItemId ? { clientItemId: meta.clientItemId } : {}),
          ...(meta.contentHash ? { contentHash: meta.contentHash } : {}),
          ...(meta.batchIds?.length ? { batchIds: meta.batchIds } : {}),
          ...(meta.sourceChunkIds?.length ? { sourceChunkIds: meta.sourceChunkIds } : {}),
          ...(plan.intent.requestIds?.length ? { requestIds: plan.intent.requestIds } : {}),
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
    async completeDetailDeletion({ plan, intent, deletedIds = [], payload, actor, domain, requestId = null, deletedBy, deletedAt = now() } = {}) {
      if (!deletionLedger || !intent) return null;
      const requested = plan?.targets?.length ?? 0;
      if (!Array.isArray(deletedIds) || deletedIds.length === 0) {
        await this.abortDeletionIntent(intent.operationId, 'no_detail_deleted');
        return null;
      }
      const exact = requested === deletedIds.length;
      if (!exact) await this.abortDeletionIntent(intent.operationId, 'partial_detail_delete');
      const actualPlan = exact ? plan : this.buildDeletionPlan({ payload, actor, nodes: new Map(), detailIds: deletedIds, domain, requestId });
      if (!actualPlan) return null;
      const tombstones = this.buildCommittedTombstones(actualPlan, { deletedAt, deletedBy, reason: 'detail_deleted' });
      if (!deletionLedger.available) {
        throw deletionFail503('detail 删除已提交但 committed 写入失败，保留 intent', 'deletion_ledger_committed_failed');
      }
      try {
        return await deletionLedger.appendCommitted({
          ...(exact ? { operationId: intent.operationId } : {}),
          tombstones,
        });
      } catch (error) {
        throw deletionFail503('detail 删除已提交但 committed 写入失败，保留 intent', 'deletion_ledger_committed_failed', { reason: error?.code ?? 'write_failed' });
      }
    },
    async abortDeletionIntent(operationId, reason = 'aborted') {
      if (!deletionLedger || !operationId || !deletionLedger.available) return null;
      try {
        return await deletionLedger.appendAborted({ operationId, reason });
      } catch {
        return null;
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
      let recovered = 0;
      for (const intent of pending) {
        try {
          const result = await coordinator.withWriteLock(async (session) => {
            const recordIds = [];
            const detailIds = [];
            for (const target of intent.targets ?? []) {
              if (!target?.targetId) continue;
              const node = await storage.getNode(target.targetId);
              if (!node || node.deletedAt) continue;
              if (target.targetType === 'detail') detailIds.push(target.targetId);
              else recordIds.push(target.targetId);
            }
            const extra = [];
            if (recordIds.length > 0 && typeof service?.delete === 'function') {
              const deleted = await service.delete(recordIds, { permit: session.permit, skipDeletionLedger: true });
              for (const id of deleted?.detailsDeleted ?? []) {
                if (typeof id === 'string') extra.push(id);
              }
            }
            if (detailIds.length > 0 && typeof service?.deleteDetails === 'function') {
              await service.deleteDetails(detailIds, {
                permit: session.permit, reason: 'user_requested', actorType: 'system', skipDeletionLedger: true,
              });
            }
            const tombstones = [];
            for (const target of intent.targets ?? []) {
              const node = await storage.getNode(target.targetId);
              let deletedAt = intent.requestedAt ?? now();
              let contentHash;
              let threadId = intent.threadId;
              let domain = intent.domain;
              if (node) {
                const originMeta = collectNodeDeletionOrigin(node);
                if (typeof originMeta.contentHash === 'string') contentHash = originMeta.contentHash;
                if (typeof originMeta.threadId === 'string') threadId = originMeta.threadId;
                if (typeof node.namespace === 'string' && node.namespace.length > 0) domain = node.namespace;
                if (typeof node.deletedAt === 'number') deletedAt = node.deletedAt;
              }
              tombstones.push({
                targetType: target.targetType,
                targetId: target.targetId,
                ...(target.targetType === 'detail' ? { detailId: target.targetId } : { recordId: target.targetId }),
                scope: target.targetType === 'detail'
                  ? (intent.scope === 'domain' || intent.scope === 'thread' ? intent.scope : 'detail')
                  : (intent.scope === 'domain' || intent.scope === 'thread' ? intent.scope : 'record'),
                domain: domain ?? intent.domain ?? 'default',
                ...(threadId ? { threadId } : {}),
                ...(contentHash ? { contentHash } : {}),
                ...(intent.clientItemId ? { clientItemId: intent.clientItemId } : {}),
                ...(intent.batchIds ? { batchIds: intent.batchIds } : {}),
                ...(intent.sourceChunkIds ? { sourceChunkIds: intent.sourceChunkIds } : {}),
                ...(intent.requestIds ? { requestIds: intent.requestIds } : {}),
                origin: intent.origin ?? { source: 'local', actorId: 'deletion_recovery' },
                deletedAt,
                deletedBy: intent.deletedBy ?? 'unknown',
                reason: intent.reason ?? 'delete',
              });
            }
            for (const id of extra) {
              if (tombstones.some((entry) => entry.detailId === id)) continue;
              const node = await storage.getNode(id);
              const originMeta = collectNodeDeletionOrigin(node);
              tombstones.push({
                targetType: 'detail',
                targetId: id,
                detailId: id,
                scope: 'detail',
                domain: node?.namespace ?? intent.domain ?? 'default',
                origin: intent.origin ?? { source: 'local', actorId: 'deletion_recovery' },
                deletedAt: typeof node?.deletedAt === 'number' ? node.deletedAt : (intent.requestedAt ?? now()),
                deletedBy: intent.deletedBy ?? 'unknown',
                reason: 'record_deleted',
                ...(originMeta.contentHash ? { contentHash: originMeta.contentHash } : {}),
              });
            }
            if (tombstones.length > 0) {
              await deletionLedger.appendCommitted({ operationId: intent.operationId, tombstones });
            }
            return tombstones.length;
          }, { mode: 'default' });
          if (result > 0) recovered += 1;
        } catch {
          // Fail-closed: keep pending intent for the next recovery attempt.
        }
      }
      return { recovered };
    },
    wrapRun(context, runInner) {
      const { key, route, payload, requestAttestation, sha256Hex, canonicalJson, stripTimeFields } = context;
      const guardDeletion = async () => {
        if (!deletionEnabled) return;
        if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
        if (!deletionLedger.available) {
          throw deletionFail503('DeletionLedger 不可用，写入 fail-closed');
        }
        if (route !== 'write' && route !== 'detail:write') return;
        if (key === null && !(requestAttestation?.attested === true)) return;
        const items = isObject(payload) && Array.isArray(payload.items) ? payload.items : [];
        const requestId = key ?? (isObject(payload) && typeof payload.requestId === 'string' ? payload.requestId : null);
        for (const item of items) {
          const origin = collectItemOrigin(route, item, key, requestId);
          if (!origin) continue;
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
            if (typeof origin.detailId === 'string' && origin.detailId.length > 0) {
              const match = deletionLedger.matchesDeletion({
                detailId: origin.detailId,
                clientItemId: origin.detailId,
                requestIds: origin.requestIds,
                batchIds: origin.batchIds,
                sourceChunkIds: origin.sourceChunkIds,
              });
              if (match.blocked) {
                throw makeError(409, 'deleted_tombstone_prevents_resurrection', '目标详情已被删除，拒绝旧请求重放', {
                  state: match.state, operationId: match.operationId ?? null, tombstoneId: match.tombstoneId ?? null,
                }, false);
              }
            }
            continue;
          }
          const match = deletionLedger.matchesDeletion({
            ...(origin.clientItemId ? { clientItemId: origin.clientItemId } : {}),
            ...(origin.contentHash ? { contentHash: origin.contentHash } : {}),
            ...(origin.requestIds?.length ? { requestIds: origin.requestIds, requestId: origin.requestIds[0] } : {}),
            ...(origin.batchIds?.length ? { batchIds: origin.batchIds, batchId: origin.batchIds[0] } : {}),
            ...(origin.sourceChunkIds?.length ? { sourceChunkIds: origin.sourceChunkIds } : {}),
          });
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
      if (!enabled || key === null) {
        if (!deletionEnabled) return runInner;
        return async (session) => {
          await guardDeletion();
          return runInner(session);
        };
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
        await guardDeletion();
        const result = await runInner(session);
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
          sendOk({ status: 'unavailable', ledgerState: 'unavailable', matches: [], committed: [], pendingIntents: [], blocked: true });
          return true;
        }
        if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
        const payload = requireObjectBody();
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
