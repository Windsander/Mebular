// Capability 幂等重放（0.4）：按路由从结果引用重建响应，命中绝不 execute。
//
// L2 只保存引用：
// - write/detail:write/update：紧凑 receipt（id/status/计数，无正文）。
// - delete/archive/retire/detail:delete：id 列表与 partial（无正文）。
// - sync：计数。
// - internal-object：nodeId + revision（+ compact stale）；重放时读图并用现有
//   view 重建。节点删除/过期/revision 不符 → 永久 409；读图临时失败 → 503。
//
// detail get/list 不进入幂等；partial/failed 结果不缓存。

import { createHash } from 'node:crypto';

export const IDEMPOTENCY_KEY_SCOPE_VERSION = 2;

const WRITE_RESULT_KEYS = [
  'clientItemId', 'status', 'id', 'type', 'kind', 'domain', 'ownerType', 'ownerId',
  'duplicate', 'superseded',
];
const DETAIL_WRITE_RESULT_KEYS = [
  'clientItemId', 'status', 'id', 'type', 'kind', 'domain', 'detailKind', 'contentHash',
  'ownerType', 'ownerId', 'duplicate',
];
const UPDATE_RESULT_KEYS = ['id', 'status', 'domain', 'ownerType', 'ownerId', 'updatedAt', 'validTo'];
const ID_RESULT_KEYS = [
  'deleted', 'detailsDeleted', 'notFound', 'forbidden', 'internal', 'partial',
  'archived', 'unarchived', 'skipped', 'retired', 'id', 'count',
];
const SYNC_RESULT_KEYS = [
  'synced', 'peerId', 'applied', 'pushed', 'duplicates', 'conflicts', 'tookMs',
];

export class ReplayUnavailableError extends Error {
  constructor(message = '幂等结果无法重建') {
    super(message);
    this.name = 'ReplayUnavailableError';
    this.code = 'replay_unavailable';
    this.status = 409;
    this.retryable = false;
  }
}

export class ReplayTransientError extends Error {
  constructor(message = '幂等结果暂时不可读') {
    super(message);
    this.name = 'ReplayTransientError';
    this.code = 'replay_unavailable';
    this.status = 503;
    this.retryable = true;
  }
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function pick(source, keys) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = cloneJson(source[key]);
  }
  return out;
}

/** key scope：sha256([2, device_id, agent_id, route, Idempotency-Key])；token 只认证。 */
export function idempotencyScopeHash({ deviceId, agentId, route, idemKey } = {}) {
  return createHash('sha256')
    .update(JSON.stringify([
      IDEMPOTENCY_KEY_SCOPE_VERSION,
      typeof deviceId === 'string' ? deviceId : '',
      typeof agentId === 'string' ? agentId : '',
      typeof route === 'string' ? route : '',
      typeof idemKey === 'string' ? idemKey : '',
    ]))
    .digest('hex');
}

/** 稳定 agent 作用域：agent:<id> / user / system；sync 无 actor 时为空。 */
export function agentScopeOf(actor) {
  if (!actor || typeof actor !== 'object') return '';
  if (actor.type === 'agent' && typeof actor.agentId === 'string') return `agent:${actor.agentId}`;
  if (actor.type === 'user' || actor.type === 'system') return actor.type;
  return '';
}

function isAllSuccessWrite(route, payload, data) {
  if (!Array.isArray(payload?.items) || !Array.isArray(data?.results)) return false;
  if (data.partial === true || (typeof data.failed === 'number' && data.failed > 0)) return false;
  if (data.results.length !== payload.items.length) return false;
  if (data.results.some((entry) => entry?.status !== 'created' && entry?.status !== 'duplicate')) return false;
  const expectedIds = payload.items.map((item) => item?.clientItemId).filter((id) => typeof id === 'string');
  const actualIds = data.results.map((entry) => entry?.clientItemId).filter((id) => typeof id === 'string');
  const allHaveClientItemIds = expectedIds.length === payload.items.length;
  if (allHaveClientItemIds) {
    if (actualIds.some((id) => !expectedIds.includes(id))) return false;
    if (expectedIds.some((id) => !actualIds.includes(id))) return false;
  }
  return data.results.every((entry) => {
    if (typeof entry?.id !== 'string' || entry.id.trim().length === 0) return false;
    if (typeof entry.domain !== 'string' || entry.domain.trim().length === 0) return false;
    if (route === 'detail:write'
      && (typeof entry.detailKind !== 'string' || entry.detailKind.trim().length === 0)) return false;
    return true;
  });
}

function isAllSuccessUpdate(data) {
  if (!data || !Array.isArray(data.results)) return false;
  if (data.failed !== 0 || data.partial === true) return false;
  return data.results.every((entry) => entry?.status === 'updated');
}

function buildReceipt(route, data) {
  if (route === 'write' || route === 'detail:write') {
    const resultKeys = route === 'detail:write' ? DETAIL_WRITE_RESULT_KEYS : WRITE_RESULT_KEYS;
    return {
      results: (data.results ?? []).map((entry) => pick(entry, resultKeys)),
      created: data.created,
      duplicates: data.duplicates,
      failed: 0,
      partial: false,
      ...(route === 'detail:write' && Array.isArray(data.evicted) ? { evicted: [...data.evicted] } : {}),
    };
  }
  return {
    results: (data.results ?? []).map((entry) => pick(entry, UPDATE_RESULT_KEYS)),
    updated: data.updated,
    failed: 0,
    partial: false,
  };
}

function buildInternalObjectRef(payload, data) {
  const kind = payload?.kind;
  const op = payload?.op;
  if (!['compact', 'self_record', 'context_checkpoint'].includes(kind)) return null;
  if (op === 'delete') {
    if (data?.deleted !== true || typeof data.id !== 'string') return null;
    return {
      resultKind: 'ids',
      resultRef: { data: pick(data, ID_RESULT_KEYS) },
    };
  }
  if (op !== 'upsert') return null;
  const object = data?.object;
  if (!object || typeof object.id !== 'string' || object.id.length === 0) return null;
  return {
    resultKind: 'internal_object',
    resultRef: {
      objectKind: kind,
      nodeId: object.id,
      revision: typeof object.revision === 'number' ? object.revision : 0,
      stale: object.stale === true,
      hasConflict: Object.prototype.hasOwnProperty.call(data, 'conflict'),
      conflict: data.conflict ?? null,
    },
  };
}

/**
 * 从业务结果构造可缓存引用；返回 null 表示“不全成功/不可重建”，不缓存。
 * @param {{route: string, payload: object, result: object, now: number, ttlMs: number}} input
 */
export function buildIdempotencyResult({ route, payload, result, now, ttlMs }) {
  const data = result?.data;
  if (!data || typeof data !== 'object') return null;
  if (route === 'write' || route === 'detail:write') {
    if (!isAllSuccessWrite(route, payload, data)) return null;
    return {
      resultKind: 'receipt',
      resultRef: { data: buildReceipt(route, data) },
      warnings: cloneJson(result.warnings ?? []),
      degraded: result.degraded === true,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
  }
  if (route === 'update') {
    if (!isAllSuccessUpdate(data)) return null;
    return {
      resultKind: 'receipt',
      resultRef: { data: buildReceipt(route, data) },
      warnings: cloneJson(result.warnings ?? []),
      degraded: result.degraded === true,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
  }
  if (route === 'delete' || route === 'archive' || route === 'retire' || route === 'detail:delete') {
    if (data.partial === true) return null;
    return {
      resultKind: 'ids',
      resultRef: { data: pick(data, ID_RESULT_KEYS) },
      warnings: cloneJson(result.warnings ?? []),
      degraded: result.degraded === true,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
  }
  if (route === 'sync') {
    if (data.synced !== true) return null;
    return {
      resultKind: 'sync',
      resultRef: { data: pick(data, SYNC_RESULT_KEYS) },
      warnings: cloneJson(result.warnings ?? []),
      degraded: result.degraded === true,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
  }
  if (route === 'internal-object') {
    const built = buildInternalObjectRef(payload, data);
    if (!built) return null;
    return {
      ...built,
      warnings: cloneJson(result.warnings ?? []),
      degraded: result.degraded === true,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
  }
  return null;
}

/**
 * 重放已存结果；绝不 execute。
 * @param {{
 *   record: object,
 *   app?: object|null,
 *   userId?: string,
 *   now?: number,
 *   objectSupport?: {
 *     kindOf: (node: object) => string|null,
 *     revisionOf: (node: object) => number,
 *     expired: (node: object, at: number) => boolean,
 *     view: (kind: string, node: object, options: {userId: string, stale: boolean}) => object|null,
 *     degraded?: (view: object) => boolean,
 *   },
 * }} input
 */
export async function replayStoredResult({
  record,
  app = null,
  userId = 'user',
  now = Date.now(),
  objectSupport = null,
}) {
  const ref = record?.resultRef;
  if (!ref || typeof ref !== 'object') throw new ReplayUnavailableError();
  const warnings = cloneJson(record.warnings ?? []);
  const degraded = record.degraded === true;
  if (record.resultKind === 'receipt' || record.resultKind === 'ids' || record.resultKind === 'sync') {
    if (!ref.data || typeof ref.data !== 'object') throw new ReplayUnavailableError();
    return {
      data: { ...cloneJson(ref.data), replayed: true },
      warnings,
      degraded,
    };
  }
  if (record.resultKind !== 'internal_object') throw new ReplayUnavailableError();
  if (!objectSupport || typeof ref.nodeId !== 'string' || ref.nodeId.length === 0) {
    throw new ReplayUnavailableError();
  }
  if (!app?.graph || typeof app.graph.getNode !== 'function') throw new ReplayTransientError();
  let node;
  try {
    node = await app.graph.getNode(ref.nodeId);
  } catch {
    throw new ReplayTransientError();
  }
  if (!node || node.deletedAt) throw new ReplayUnavailableError();
  let actualKind = null;
  let revision = 0;
  let expired = false;
  try {
    actualKind = objectSupport.kindOf(node);
    revision = objectSupport.revisionOf(node);
    expired = ref.objectKind === 'context_checkpoint' && objectSupport.expired(node, now);
  } catch {
    throw new ReplayUnavailableError();
  }
  if (actualKind !== ref.objectKind) throw new ReplayUnavailableError();
  if (typeof ref.revision === 'number' && ref.revision > 0 && revision !== ref.revision) {
    throw new ReplayUnavailableError();
  }
  if (expired) throw new ReplayUnavailableError();
  let view;
  try {
    view = objectSupport.view(ref.objectKind, node, { userId, stale: ref.stale === true });
  } catch {
    throw new ReplayUnavailableError();
  }
  if (!view || typeof view !== 'object') throw new ReplayUnavailableError();
  const recomputedWarnings = typeof objectSupport.warnings === 'function'
    ? objectSupport.warnings(ref.objectKind, view)
    : [];
  const mergedWarnings = [...new Set([...warnings, ...(Array.isArray(recomputedWarnings) ? recomputedWarnings : [])])];
  return {
    data: {
      object: view,
      ...(ref.hasConflict === true ? { conflict: ref.conflict ?? null } : {}),
      replayed: true,
    },
    warnings: mergedWarnings,
    degraded: degraded || (ref.objectKind === 'context_checkpoint'
      && objectSupport.degraded?.(view) === true),
  };
}
