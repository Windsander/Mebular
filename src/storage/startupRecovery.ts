// AB startup recovery（两阶段：只读严格全量 scan/validate + 幂等 apply）
// - 阶段 1 权威零写：校验 storage meta KV / internal_object_op / namespace marker /
//   内部对象投影，构建不可变 repair plan；任一错误抛 idempotency_authority_unavailable /
//   internal_op_record_corrupt，零写且 epoch 不变。
// - 阶段 2 在 LCK-4 + progressWatchdog 下应用 plan，幂等可重入。

import type { StorageAdapter } from './StorageAdapter.js';
import { DurableBatchError } from './StorageAdapter.js';
import type { Node, Event } from '../types/index.js';
import {
  validateInternalObjectOpData,
} from './internal-objects.js';
import type { StorageWriteCoordinator } from './WritePermit.js';

export interface StartupRepairPlan {
  storageWriteEpoch: number;
  nodePuts: Node[];
  nodeDeletes: string[];
  issues: Array<{ kind: string; id: string }>;
  opIndexCount: number;
  markerCount: number;
  supersessionCount: number;
}

const INTERNAL_KINDS = new Set(['compact', 'self_record', 'context_checkpoint']);

function nodeHasInternalHint(node: Node | null | undefined): boolean {
  if (!node) return false;
  const metadata = node.metadata;
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.internal === true) return true;
  const internalObject = (metadata as Record<string, unknown>).internalObject;
  if (!internalObject || typeof internalObject !== 'object') return false;
  const kind = (internalObject as Record<string, unknown>).kind;
  return typeof kind === 'string' && INTERNAL_KINDS.has(kind);
}

function validateMetaShape(meta: Record<string, unknown>): void {
  const schema = meta.schema as Record<string, unknown> | undefined;
  if (!schema || schema.formatVersion !== 2 || schema.logicalVersion !== 1) {
    throw new DurableBatchError('idempotency_authority_unavailable', 'storage meta schema 非法', {}, true);
  }
  if (typeof meta.authorCounter !== 'number' || !Number.isFinite(meta.authorCounter) || meta.authorCounter < 0) {
    throw new DurableBatchError('idempotency_authority_unavailable', 'storage meta authorCounter 非法', {}, true);
  }
  if (typeof meta.storageWriteEpoch !== 'number' || !Number.isFinite(meta.storageWriteEpoch) || meta.storageWriteEpoch < 0) {
    throw new DurableBatchError('idempotency_authority_unavailable', 'storage meta storageWriteEpoch 非法', {}, true);
  }
  if (!meta.vectorClock || typeof meta.vectorClock !== 'object' || Array.isArray(meta.vectorClock)) {
    throw new DurableBatchError('idempotency_authority_unavailable', 'storage meta vectorClock 非法', {}, true);
  }
  for (const [author, count] of Object.entries(meta.vectorClock as Record<string, unknown>)) {
    if (typeof author !== 'string' || typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
      throw new DurableBatchError('idempotency_authority_unavailable', 'storage meta vectorClock 字段非法', {}, true);
    }
  }
  if (!meta.opPurgeFilters || typeof meta.opPurgeFilters !== 'object' || Array.isArray(meta.opPurgeFilters)) {
    throw new DurableBatchError('idempotency_authority_unavailable', 'storage meta opPurgeFilters 非法', {}, true);
  }
  for (const [opId, filter] of Object.entries(meta.opPurgeFilters as Record<string, unknown>)) {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
      throw new DurableBatchError('idempotency_authority_unavailable', `opPurgeFilters[${opId}] 非法`, {}, true);
    }
    const record = filter as Record<string, unknown>;
    if (!Array.isArray(record.purgedNamespaces)
      || !record.purgedNamespaces.every((ns) => typeof ns === 'string')) {
      throw new DurableBatchError('idempotency_authority_unavailable', `opPurgeFilters[${opId}] purgedNamespaces 非法`, {}, true);
    }
  }
  for (const [key, value] of Object.entries(meta)) {
    if (key.startsWith('progress:')) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new DurableBatchError('idempotency_authority_unavailable', `storage meta ${key} 损坏`, {}, true);
      }
      const record = value as Record<string, unknown>;
      if (record.operationId !== key.slice('progress:'.length)
        || typeof record.subOpKey !== 'string'
        || typeof record.index !== 'number' || !Number.isInteger(record.index) || record.index < 0
        || typeof record.payloadHash !== 'string'
        || typeof record.final !== 'boolean'
        || typeof record.updatedAt !== 'number'
        || typeof record.expiresAt !== 'number') {
        throw new DurableBatchError('idempotency_authority_unavailable', `storage meta ${key} 字段非法`, {}, true);
      }
    } else if (key.startsWith('request:')) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new DurableBatchError('idempotency_authority_unavailable', `storage meta ${key} 损坏`, {}, true);
      }
      const record = value as Record<string, unknown>;
      if (record.operationId !== key.slice('request:'.length)
        || typeof record.requestHash !== 'string'
        || typeof record.completedAt !== 'number'
        || typeof record.expiresAt !== 'number') {
        throw new DurableBatchError('idempotency_authority_unavailable', `storage meta ${key} 字段非法`, {}, true);
      }
    }
  }
}

/** 阶段 1：严格只读全量扫描/校验，构建 repair plan（权威零写）。 */
export async function scanStartupRepairPlan(
  storage: StorageAdapter,
  options: { pageSize?: number; onPage?: () => void } = {},
): Promise<StartupRepairPlan> {
  // 阶段1使用单一 frozen consistent read 快照读取 meta/events/nodes；结束复核 epoch/consistent。
  const view = await storage.beginConsistentRead();
  let meta: Record<string, unknown>;
  let events: Event[];
  let nodes: Node[];
  const pageSize = Math.max(1, Math.min(options.pageSize ?? 500, 1000));
  try {
    meta = await view.getStorageMeta() as Record<string, unknown>;
    validateMetaShape(meta);
    const storageWriteEpoch = typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0;
    if (storageWriteEpoch !== view.frozenEpoch) {
      throw new DurableBatchError('idempotency_authority_unavailable', 'startup scan 快照 epoch 不一致', {
        frozenEpoch: view.frozenEpoch,
        metaEpoch: storageWriteEpoch,
      }, true);
    }
    events = [];
    let offset = 0;
    for (;;) {
      const page = await view.listEvents({ limit: pageSize, offset });
      events.push(...page);
      options.onPage?.();
      if (page.length < pageSize) break;
      offset += page.length;
    }
    nodes = [];
    offset = 0;
    for (;;) {
      const page = await view.listNodes({ limit: pageSize, offset });
      nodes.push(...page);
      options.onPage?.();
      if (page.length < pageSize) break;
      offset += page.length;
    }
    const end = await view.end();
    if (!end.consistent || (end.epoch >= 0 && end.epoch !== view.frozenEpoch)) {
      throw new DurableBatchError('idempotency_authority_unavailable', 'startup scan 期间 storageWriteEpoch 发生变化', {
        frozenEpoch: view.frozenEpoch,
        currentEpoch: end.epoch,
        consistent: end.consistent,
      }, true);
    }
  } catch (error) {
    try { await view.end(); } catch { /* ignore */ }
    throw error;
  }
  const storageWriteEpoch = view.frozenEpoch;
  const opPurgeFilters = meta.opPurgeFilters as Record<string, { purgedNamespaces: string[] }>;

  const nodeById = new Map<string, Node>();
  for (const node of nodes) nodeById.set(node.id, node);

  const opIndex = new Map<string, { opId: string; requestHash: string; data: ReturnType<typeof validateInternalObjectOpData> }>();
  const supersession = new Map<string, { oldRequestId: string }>();
  let markerCount = 0;
  for (const node of nodes) {
    const marker = node.metadata?.idempotency;
    if (marker && typeof marker === 'object') markerCount += 1;
  }
  const deleteOps: Array<Extract<ReturnType<typeof validateInternalObjectOpData>, { op: 'delete' }>> = [];
  const internalNodeEvents: Array<{ event: Event; node: Node }> = [];
  const deletedEvents: Array<{ nodeId: string; event: Event }> = [];
  const internalIds = new Set<string>();
  for (const node of nodes) {
    if (nodeHasInternalHint(node)) internalIds.add(node.id);
  }
  for (const event of events) {
    if (event.type === 'node_created' || event.type === 'node_updated') {
      const n = (event.type === 'node_created' ? event.data?.node : event.data?.newVersion) as Node | undefined;
      if (n?.id && nodeHasInternalHint(n)) internalIds.add(n.id);
    }
  }

  for (const event of events) {
    if (event.type === 'internal_object_op') {
      const data = validateInternalObjectOpData(event.data, { existing: true });
      const filter = data.op === 'delete' ? opPurgeFilters[data.opId] : undefined;
      const purgedNamespaces = Array.isArray(filter?.purgedNamespaces) ? filter.purgedNamespaces : [];
      const taintedDelete = data.op === 'delete' && purgedNamespaces.length > 0;
      if (!taintedDelete) {
        // op record scopeHash 重复且 requestHash 不同 -> 损坏；若旧记录带非空 purge filter 则跳过旧记录。
        let existing = opIndex.get(data.scopeHash);
        if (existing && existing.requestHash !== data.requestHash) {
          const existingFilter = existing.data.op === 'delete' ? opPurgeFilters[existing.data.opId] : undefined;
          const existingPurged = Array.isArray(existingFilter?.purgedNamespaces) ? existingFilter.purgedNamespaces : [];
          if (existingPurged.length > 0) {
            opIndex.delete(data.scopeHash);
            existing = undefined;
          } else {
            throw new DurableBatchError('internal_op_record_corrupt', '同 scopeHash 存在冲突 op record', {}, false);
          }
        }
        if (!existing) {
          opIndex.set(data.scopeHash, { opId: data.opId, requestHash: data.requestHash, data });
        }
        if (data.op === 'reintent') {
          supersession.set(data.oldScopeHash, { oldRequestId: data.oldRequestId });
        }
      }
      if (data.op === 'delete') {
        // 部分/全 namespace purge filter 过滤：按 filtered targets 参与修复，已 purge target 不得复活。
        const purged = new Set(purgedNamespaces);
        const activeTargets = data.targets.filter((target) => !purged.has(target.namespace));
        if (activeTargets.length > 0) {
          const activeIds = new Set(activeTargets.map((target) => target.id));
          deleteOps.push({
            ...data,
            targets: activeTargets,
            targetCount: activeTargets.length,
            result: {
              ...data.result,
              deletedIds: data.result.deletedIds.filter((id) => activeIds.has(id)),
              notFoundIds: data.result.notFoundIds.filter((id) => activeIds.has(id)),
              ...(Array.isArray(data.result.forbiddenIds)
                ? { forbiddenIds: data.result.forbiddenIds.filter((id) => activeIds.has(id)) } : {}),
              ...(Array.isArray(data.result.internalIds)
                ? { internalIds: data.result.internalIds.filter((id) => activeIds.has(id)) } : {}),
            },
          });
        }
      }
      continue;
    }
    if (event.type === 'node_created') {
      const node = event.data?.node as Node | undefined;
      if (node && node.id && nodeHasInternalHint(node)) internalNodeEvents.push({ event, node });
    } else if (event.type === 'node_updated') {
      const node = event.data?.newVersion as Node | undefined;
      if (node && node.id && nodeHasInternalHint(node)) internalNodeEvents.push({ event, node });
    } else if (event.type === 'node_deleted') {
      const nodeId = typeof event.data?.nodeId === 'string' ? event.data.nodeId : null;
      if (nodeId && (event.data?.internalObjectKind || event.data?.internal === true || internalIds.has(nodeId))) {
        deletedEvents.push({ nodeId, event });
      }
    }
  }

  const planPuts = new Map<string, Node>();
  const issues: StartupRepairPlan['issues'] = [];

  // 内部对象投影缺失/差异修复（仅显式内部 hint；按事件顺序取最新版本）
  const latestInternal = new Map<string, { event: Event; node: Node }>();
  for (const entry of internalNodeEvents) {
    latestInternal.set(entry.node.id, entry);
  }
  for (const [id, entry] of latestInternal) {
    if (nodeHasInternalHint(entry.node) && entry.node.deletedAt) continue;
    const stored = nodeById.get(id);
    // 若节点已被后续删除事件标记删除，不复活
    const deleted = deletedEvents.some((d) => d.nodeId === id) || deleteOps.some((op) => op.result.deletedIds.includes(id));
    if (deleted) continue;
    const needsRepair = !stored
      || stored.deletedAt
      || stored.updatedAt < entry.node.updatedAt
      || JSON.stringify(stored.content ?? null) !== JSON.stringify(entry.node.content ?? null)
      || JSON.stringify(stored.metadata ?? null) !== JSON.stringify(entry.node.metadata ?? null);
    if (needsRepair) {
      if (stored?.deletedAt) continue; // 不复活墓碑
      planPuts.set(id, {
        ...entry.node,
        clocks: { ...entry.event.vectorClock },
        vectorClock: { ...entry.event.vectorClock },
        namespace: entry.node.namespace ?? entry.event.namespace ?? 'default',
      });
      issues.push({ kind: 'internal_projection_repair', id });
    }
  }

  // 内部 node_deleted 缺失墓碑修复（仅显式内部 hint）
  for (const entry of deletedEvents) {
    const existing = planPuts.get(entry.nodeId) ?? nodeById.get(entry.nodeId);
    if (existing?.deletedAt) continue;
    const deletionTime = typeof entry.event.data?.deletionTime === 'number'
      ? entry.event.data.deletionTime as number : entry.event.timestamp;
    const latestKind = latestInternal.get(entry.nodeId)?.node.metadata?.internalObject
      && typeof latestInternal.get(entry.nodeId)?.node.metadata?.internalObject === 'object'
      ? String((latestInternal.get(entry.nodeId)!.node.metadata!.internalObject as { kind?: unknown }).kind ?? '')
      : '';
    const tombKind = typeof entry.event.data?.internalObjectKind === 'string'
      ? entry.event.data.internalObjectKind
      : (latestKind || 'compact');
    if (existing) {
      planPuts.set(entry.nodeId, {
        ...existing,
        deletedAt: deletionTime,
        deletedBy: entry.event.author,
        validTo: deletionTime,
        updatedAt: deletionTime,
        metadata: {
          ...(existing.metadata ?? {}),
          internal: true,
          internalObject: { schema: 1, kind: tombKind },
        },
      });
    } else {
      planPuts.set(entry.nodeId, {
        id: entry.nodeId,
        type: 'tombstone',
        content: {},
        labels: [],
        createdBy: entry.event.author,
        signature: '',
        createdAt: deletionTime,
        updatedAt: deletionTime,
        validFrom: 0,
        validTo: deletionTime,
        deletedAt: deletionTime,
        deletedBy: entry.event.author,
        tags: [],
        namespace: entry.event.namespace ?? 'default',
        metadata: {
          internal: true,
          internalObject: { schema: 1, kind: tombKind },
        },
        vectorClock: { ...entry.event.vectorClock },
      });
    }
    issues.push({ kind: 'internal_tombstone_repair', id: entry.nodeId });
  }

  // internal_object_op delete targets 投影修复（仅显式 deletedIds；不重新执行删除业务）
  for (const op of deleteOps) {
    for (const id of op.result.deletedIds) {
      const existing = planPuts.get(id) ?? nodeById.get(id);
      if (existing?.deletedAt) continue;
      const target = op.targets.find((t) => t.id === id);
      const namespace = target?.namespace ?? op.namespace;
      if (existing) {
        planPuts.set(id, {
          ...existing,
          deletedAt: op.at,
          deletedBy: 'internal_object_op',
          validTo: op.at,
          updatedAt: op.at,
          metadata: {
            ...(existing.metadata ?? {}),
            internal: true,
            internalObject: {
              ...((existing.metadata?.internalObject && typeof existing.metadata.internalObject === 'object')
                ? existing.metadata.internalObject as Record<string, unknown> : {}),
              schema: 1,
              kind: (existing.metadata?.internalObject as Record<string, unknown> | undefined)?.kind ?? 'compact',
            },
          },
        });
      } else {
        planPuts.set(id, {
          id,
          type: 'tombstone',
          content: {},
          labels: [],
          createdBy: 'internal_object_op',
          signature: '',
          createdAt: op.at,
          updatedAt: op.at,
          validFrom: 0,
          validTo: op.at,
          deletedAt: op.at,
          deletedBy: 'internal_object_op',
          tags: [],
          namespace,
          metadata: {
            internal: true,
            internalObject: { schema: 1, kind: 'compact' },
          },
        });
      }
      issues.push({ kind: 'delete_target_tombstone_repair', id });
    }
  }

  return {
    storageWriteEpoch,
    nodePuts: [...planPuts.values()],
    nodeDeletes: [],
    issues,
    opIndexCount: opIndex.size,
    markerCount,
    supersessionCount: supersession.size,
  };
}

/** 阶段 2：幂等 apply（调用方持 LCK-4；每个修复事务递增 epoch，可重入）。 */
export async function applyStartupRepairPlan(
  storage: StorageAdapter,
  coordinator: StorageWriteCoordinator,
  plan: StartupRepairPlan,
  options: { permit?: import('./WritePermit.js').WritePermit; batchSize?: number } = {},
): Promise<{ applied: number; batches: number }> {
  if (plan.nodePuts.length === 0 && plan.nodeDeletes.length === 0) {
    return { applied: 0, batches: 0 };
  }
  const currentEpoch = await storage.getCommittedWriteEpoch();
  if (currentEpoch !== plan.storageWriteEpoch) {
    throw new DurableBatchError('idempotency_authority_unavailable', 'startup repair plan 已过期：storageWriteEpoch 变化', {
      planEpoch: plan.storageWriteEpoch,
      currentEpoch,
    }, true);
  }
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 100, 500));
  let applied = 0;
  let batches = 0;
  const run = async (permit: import('./WritePermit.js').WritePermit, session: import('./WritePermit.js').WriteSession) => {
    for (let i = 0; i < plan.nodePuts.length; i += batchSize) {
      const puts = plan.nodePuts.slice(i, i + batchSize);
      const result = await storage.commitDurableBatch({ puts, operation: 'startup_recovery_repair' }, permit);
      if (result.status === 'committed') applied += puts.length;
      batches += 1;
      session.renewProgress();
    }
    if (plan.nodeDeletes.length > 0) {
      for (let i = 0; i < plan.nodeDeletes.length; i += batchSize) {
        const deleteNodes = plan.nodeDeletes.slice(i, i + batchSize);
        const result = await storage.commitDurableBatch({ deleteNodes, operation: 'startup_recovery_delete' }, permit);
        if (result.status === 'committed') applied += deleteNodes.length;
        batches += 1;
        session.renewProgress();
      }
    }
  };
  if (options.permit) {
    const session = options.permit.session;
    // apply uses commitDurableBatch (its own transaction) under existing permitted session
    await run(options.permit, session);
  } else {
    await coordinator.withWriteLock(async (session) => {
      await run(session.permit, session);
    }, { mode: 'progress', inactivityMs: 30_000 });
  }
  return { applied, batches };
}

export async function runStartupRecovery(
  storage: StorageAdapter,
  coordinator: StorageWriteCoordinator,
  options: {
    permit?: import('./WritePermit.js').WritePermit;
    pageSize?: number;
    batchSize?: number;
    onPhase?: (phase: 'scan' | 'apply') => void;
  } = {},
): Promise<{ plan: StartupRepairPlan; applied: number; batches: number }> {
  const execute = async (permit?: import('./WritePermit.js').WritePermit, session?: import('./WritePermit.js').WriteSession) => {
    options.onPhase?.('scan');
    // 阶段 1 只读严格全量扫描（权威零写；frozen snapshot + epoch 复核）
    const plan = await scanStartupRepairPlan(storage, {
      pageSize: options.pageSize,
      onPage: () => session?.renewProgress(),
    });
    options.onPhase?.('apply');
    if (plan.nodePuts.length === 0 && plan.nodeDeletes.length === 0) {
      return { plan, applied: 0, batches: 0 };
    }
    const applied = await applyStartupRepairPlan(storage, coordinator, plan, {
      ...(permit ? { permit } : {}),
      ...(options.batchSize ? { batchSize: options.batchSize } : {}),
    });
    return { plan, ...applied };
  };
  if (options.permit) {
    return execute(options.permit, options.permit.session);
  }
  // 单个 LCK-4 progress session 包住 scan+apply；每页/每批 renewProgress，apply 前 epoch 复核。
  return coordinator.withWriteLock((session) => execute(session.permit, session), {
    mode: 'progress',
    inactivityMs: 30_000,
  });
}
