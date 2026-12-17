// C2.2 deterministic /facts/resolve 解析器（严格只读、零写、不触发 planner）。
//
// - 输入校验先于任何 graph/FactIndex/storage 访问；
// - 一致性唯一判定源：beginConsistentRead 同快照 frozenEpoch + end() 独立新连接 currentEpoch；
// - 预算：keys 1..64 / records maxRecords 1..256 / bytes maxBytes 1KiB..256KiB / deadline 20..1000ms；
// - 确定性输出：按 nodeId 字典序；conflict 不选 winner；unknown cardinality 按 multi 行为；
// - 输出仅报告本地已有 conflict marker 状态（只读），绝不写 marker/job/outbox/L2/图。

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { domainOfNamespace } from '@mebular/core';

export const FACT_RESOLVE_MAX_KEYS = 64;
export const FACT_RESOLVE_MAX_FIELD_BYTES = 1024;
export const FACT_RESOLVE_MAX_KEY_CHARS = 64;
export const FACT_RESOLVE_MAX_RECORDS = 256;
export const FACT_RESOLVE_DEFAULT_RECORDS = 128;
export const FACT_RESOLVE_MIN_BYTES = 1024;
export const FACT_RESOLVE_MAX_BYTES = 262144;
export const FACT_RESOLVE_DEFAULT_BYTES = 131072;
export const FACT_RESOLVE_MAX_DEADLINE_MS = 1000;
export const FACT_RESOLVE_MIN_DEADLINE_MS = 20;
export const FACT_RESOLVE_DEFAULT_DEADLINE_MS = 200;
export const FACT_RESOLVE_CANDIDATE_LIMIT = 16;
export const FACT_RESOLVE_ENVELOPE_RESERVE_BYTES = 512;
export const FACT_RESOLVE_CARDINALITY_REGISTRY_CONFLICT = 'cardinality_registry_conflict';

const OPEN_VALID_TO = 9999999999999;

export class FactResolveError extends Error {
  constructor(status, code, message, details, retryable = false) {
    super(message);
    this.name = 'FactResolveError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable === true;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function uniqueStrings(values) {
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  const n = Math.trunc(value);
  return Math.min(Math.max(n, min), max);
}

/**
 * 纯输入校验（无任何存储/图/FactIndex/域访问）。
 * 未知字段忽略；已知字段类型错误拒绝。
 */
export function validateFactsResolveRequest(payload) {
  if (!isPlainObject(payload)) {
    throw new FactResolveError(400, 'invalid_request', '请求体必须是 JSON 对象');
  }
  if (payload.v !== undefined && payload.v !== 1) {
    throw new FactResolveError(400, 'validation_failed', 'v 必须为 1', { field: 'v' });
  }
  if (!Array.isArray(payload.keys) || payload.keys.length === 0) {
    throw new FactResolveError(400, 'invalid_request', 'keys 必须是非空数组');
  }
  if (payload.keys.length > FACT_RESOLVE_MAX_KEYS) {
    throw new FactResolveError(413, 'payload_too_large', 'keys 数量超过上限', {
      maxKeys: FACT_RESOLVE_MAX_KEYS,
    });
  }
  const seenKeys = new Set();
  const keys = [];
  for (let index = 0; index < payload.keys.length; index += 1) {
    const raw = payload.keys[index];
    if (!isPlainObject(raw)) {
      throw new FactResolveError(400, 'validation_failed', 'keys 项必须是对象', { field: 'keys', index });
    }
    if (typeof raw.key !== 'string' || raw.key.length === 0
      || raw.key.length > FACT_RESOLVE_MAX_KEY_CHARS || seenKeys.has(raw.key)) {
      throw new FactResolveError(400, 'invalid_request', 'key 必须是非空唯一字符串（≤64 字符）', {
        field: 'key', index,
      });
    }
    seenKeys.add(raw.key);
    for (const field of ['subject', 'predicate']) {
      if (typeof raw[field] !== 'string' || raw[field].length === 0) {
        throw new FactResolveError(400, 'validation_failed', `${field} 必须是非空字符串`, { field, index });
      }
      if (byteLength(raw[field]) > FACT_RESOLVE_MAX_FIELD_BYTES) {
        throw new FactResolveError(413, 'payload_too_large', `${field} 超过 1024 字节`, {
          field, maxBytes: FACT_RESOLVE_MAX_FIELD_BYTES, index,
        });
      }
    }
    let object;
    if (raw.object !== undefined) {
      if (typeof raw.object !== 'string' || raw.object.length === 0) {
        throw new FactResolveError(400, 'validation_failed', 'object 若提供必须是非空字符串', { field: 'object', index });
      }
      if (byteLength(raw.object) > FACT_RESOLVE_MAX_FIELD_BYTES) {
        throw new FactResolveError(413, 'payload_too_large', 'object 超过 1024 字节', {
          field: 'object', maxBytes: FACT_RESOLVE_MAX_FIELD_BYTES, index,
        });
      }
      object = raw.object;
    }
    keys.push({
      key: raw.key,
      subject: raw.subject,
      predicate: raw.predicate,
      ...(object !== undefined ? { object } : {}),
    });
  }
  const numericField = (field) => {
    if (payload[field] === undefined || payload[field] === null) return undefined;
    if (typeof payload[field] !== 'number' || !Number.isFinite(payload[field])) {
      throw new FactResolveError(400, 'validation_failed', `${field} 必须是有限数字`, { field });
    }
    return payload[field];
  };
  if (payload.strictDomains !== undefined && typeof payload.strictDomains !== 'boolean') {
    throw new FactResolveError(400, 'validation_failed', 'strictDomains 必须是布尔值', { field: 'strictDomains' });
  }
  if (payload.domains !== undefined && !Array.isArray(payload.domains)) {
    throw new FactResolveError(400, 'invalid_request', 'domains 必须是字符串数组');
  }
  if (Array.isArray(payload.domains) && payload.domains.length > 16) {
    throw new FactResolveError(400, 'invalid_request', 'domains 最多 16 个', { maxDomains: 16 });
  }
  if (Array.isArray(payload.domains) && payload.domains.some((domain) => typeof domain !== 'string')) {
    throw new FactResolveError(400, 'domain_invalid', 'domains 含非字符串');
  }
  const maxRecordsRaw = numericField('maxRecords');
  const maxBytesRaw = numericField('maxBytes');
  const deadlineMsRaw = numericField('deadlineMs');
  return {
    v: 1,
    actorRaw: payload.actor,
    threadIdRaw: payload.threadId,
    domainsRaw: payload.domains,
    strictDomains: payload.strictDomains === true,
    keys,
    maxRecords: clampInt(maxRecordsRaw, FACT_RESOLVE_DEFAULT_RECORDS, 1, FACT_RESOLVE_MAX_RECORDS),
    maxBytes: clampInt(maxBytesRaw, FACT_RESOLVE_DEFAULT_BYTES, FACT_RESOLVE_MIN_BYTES, FACT_RESOLVE_MAX_BYTES),
    deadlineMs: clampInt(deadlineMsRaw, FACT_RESOLVE_DEFAULT_DEADLINE_MS, FACT_RESOLVE_MIN_DEADLINE_MS, FACT_RESOLVE_MAX_DEADLINE_MS),
  };
}

function deriveOwner(domain, userId = 'user') {
  if (domain === 'user') return { ownerType: 'user', ownerId: userId };
  if (domain.startsWith('agent:')) return { ownerType: 'agent', ownerId: domain.slice('agent:'.length) };
  return { ownerType: 'other', ownerId: domain };
}

/** 与 capability recordView provenance 投影同口径（不含 detail 正文）。 */
export function projectFactProvenance(node, domain, userId = 'user') {
  const metadata = isPlainObject(node?.metadata) ? node.metadata : {};
  const stored = isPlainObject(metadata.provenance) ? metadata.provenance : {};
  const owner = deriveOwner(domain, userId);
  const agentIdFromDomain = domain.startsWith('agent:') ? domain.slice('agent:'.length) : null;
  const threadIdFromDomain = domain.startsWith('task:') ? domain.slice('task:'.length) : null;
  return {
    source: typeof stored.source === 'string' ? stored.source : 'legacy',
    writerType: typeof stored.writerType === 'string'
      ? stored.writerType
      : owner.ownerType === 'agent'
        ? 'agent'
        : owner.ownerType === 'user'
          ? 'user'
          : 'system',
    writerId: typeof stored.writerId === 'string' ? stored.writerId : owner.ownerId,
    extractor: typeof stored.extractor === 'string' ? stored.extractor : null,
    model: typeof stored.model === 'string' ? stored.model : null,
    version: typeof stored.version === 'string' ? stored.version : null,
    deviceId: typeof stored.deviceId === 'string'
      ? stored.deviceId
      : typeof metadata.deviceId === 'string'
        ? metadata.deviceId
        : node?.createdBy ?? null,
    hostId: typeof stored.hostId === 'string'
      ? stored.hostId
      : typeof metadata.hostId === 'string'
        ? metadata.hostId
        : null,
    threadId: threadIdFromDomain ?? (typeof stored.threadId === 'string' ? stored.threadId : null),
    agentId: agentIdFromDomain ?? (typeof stored.agentId === 'string' ? stored.agentId : null),
    agentName: typeof stored.agentName === 'string'
      ? stored.agentName
      : typeof metadata.agentName === 'string'
        ? metadata.agentName
        : null,
    messageIds: Array.isArray(stored.messageIds)
      ? stored.messageIds.filter((id) => typeof id === 'string').slice(0, 64)
      : [],
    rawChunkIds: Array.isArray(stored.rawChunkIds)
      ? stored.rawChunkIds.filter((id) => typeof id === 'string').slice(0, 64)
      : [],
    confirmation: typeof stored.confirmation === 'string' ? stored.confirmation : null,
    at: typeof stored.at === 'number' ? stored.at : node?.createdAt ?? null,
  };
}

export function conflictFactTriple(content) {
  if (!isPlainObject(content)) return null;
  const subject = typeof content.subject === 'string'
    ? content.subject
    : typeof content.entity === 'string' ? content.entity : null;
  const predicate = typeof content.predicate === 'string'
    ? content.predicate
    : typeof content.preferenceType === 'string' ? content.preferenceType : null;
  const object = typeof content.object === 'string'
    ? content.object
    : typeof content.value === 'string' ? content.value : null;
  if (subject === null || predicate === null || object === null) return null;
  return { subject, predicate, object };
}

export function projectFactValue(entry, node, { userId = 'user' } = {}) {
  const metadata = isPlainObject(node?.metadata) ? node.metadata : {};
  const lifecycleState = typeof metadata.lifecycleState === 'string' && metadata.lifecycleState.length > 0
    ? metadata.lifecycleState
    : typeof metadata.retiredAt === 'number'
      ? 'retired'
      : typeof metadata.supersededBy === 'string' ? 'superseded' : 'active';
  const validFrom = typeof node?.validFrom === 'number'
    ? node.validFrom
    : (typeof entry.validFrom === 'number' ? entry.validFrom : 0);
  const rawValidTo = typeof node?.validTo === 'number'
    ? node.validTo
    : (typeof entry.validTo === 'number' ? entry.validTo : OPEN_VALID_TO);
  return {
    subject: entry.subject ?? entry.subjectKey,
    predicate: entry.predicate ?? entry.predicateKey,
    object: entry.object ?? entry.objectKey,
    nodeId: entry.nodeId,
    domain: entry.domain,
    lifecycleState,
    validFrom,
    validTo: rawValidTo === OPEN_VALID_TO ? null : rawValidTo,
    provenance: projectFactProvenance(node, entry.domain, userId),
  };
}

function makeDeferredResult(key, reason, cardinality = 'unknown', warnings = []) {
  return {
    key,
    status: 'deferred',
    reason,
    cardinality,
    truncated: false,
    candidateCount: 0,
    reconcilePending: false,
    conflictState: 'none',
    warnings: uniqueStrings(warnings),
  };
}

function makeForbiddenResult(key, cardinality = 'unknown', warnings = []) {
  return {
    key,
    status: 'forbidden',
    cardinality,
    truncated: false,
    candidateCount: 0,
    reconcilePending: false,
    conflictState: 'none',
    warnings: uniqueStrings(warnings),
  };
}

function resultRecordsUsed(result) {
  if (result.status === 'resolved') return Array.isArray(result.matches) ? result.matches.length : 0;
  if (result.status === 'conflict' || result.status === 'multiple') {
    return Array.isArray(result.candidates) ? result.candidates.length : 0;
  }
  return 0;
}

function mapIndexState(factIndex) {
  const state = factIndex?.state ?? 'empty';
  if (state === 'ready') return 'ready';
  if (state === 'stale') return 'stale';
  return 'deferred';
}

function combineCardinalityInfo(domains, predicate, registry) {
  const lookup = (domain) => {
    if (registry && typeof registry.lookup === 'function') {
      return registry.lookup(domain, predicate);
    }
    return { predicate, cardinality: 'unknown', source: 'fallback', version: 0 };
  };
  if (!Array.isArray(domains) || domains.length === 0) {
    return lookup(undefined);
  }
  if (domains.length === 1) return lookup(domains[0]);
  const infos = domains.map((domain) => lookup(domain));
  const functional = infos.find((info) => info.cardinality === 'functional');
  if (functional) return functional;
  const unknown = infos.find((info) => info.cardinality === 'unknown');
  if (unknown) return unknown;
  return infos[0];
}

class StaleIndexError extends Error {}

/**
 * 确定性 resolve 核心。返回 {data, warnings, degraded}；registryError fail-closed 抛 FactResolveError。
 */
export async function resolveFacts({
  request,
  domains,
  domainWarnings = [],
  storage,
  factIndex,
  registry,
  markerReader,
  now = () => Date.now(),
  userId = 'user',
}) {
  if (registry?.registryError) {
    throw new FactResolveError(503, FACT_RESOLVE_CARDINALITY_REGISTRY_CONFLICT, 'cardinality registry 配置冲突', undefined, false);
  }
  if (!storage || typeof storage.beginConsistentRead !== 'function') {
    throw new FactResolveError(503, 'capability_unavailable', '记忆存储尚未初始化', undefined, true);
  }
  const startedAt = now();
  const deadlineAt = startedAt + request.deadlineMs;
  const allowedDomains = [...new Set(domains)];
  const domainCodes = uniqueStrings(domainWarnings.map((warning) => (
    typeof warning === 'string' ? warning : warning?.code
  )));
  const registryVersion = registry?.version ?? 1;
  const evaluatedAt = startedAt;
  const hardDataLimit = Math.min(
    request.maxBytes,
    FACT_RESOLVE_MAX_BYTES - FACT_RESOLVE_ENVELOPE_RESERVE_BYTES,
  );

  const buildData = ({
    results,
    recordsUsed,
    bytesUsed,
    indexState,
    builtStorageEpoch,
    storageEpoch,
    degraded,
    warnings,
    complete,
    truncated,
    omittedCount = 0,
  }) => {
    const deferredCount = results.filter((entry) => entry.status === 'deferred').length;
    const truncatedCount = results.filter((entry) => entry.truncated === true).length;
    return {
      v: 1,
      complete,
      truncated,
      results,
      deferredCount,
      truncatedCount,
      ...(omittedCount > 0 ? { omittedCount } : {}),
      budget: {
        keys: request.keys.length,
        records: request.maxRecords,
        bytes: request.maxBytes,
        deadlineMs: request.deadlineMs,
        plannerCalls: 0,
        recordsUsed,
        bytesUsed,
        plannerCallsUsed: 0,
      },
      index: {
        state: indexState,
        builtStorageEpoch,
        storageEpoch,
      },
      registryVersion,
      degraded,
      warnings,
    };
  };

  const rebuildTrimmedData = (source, results, omittedCount) => {
    const concrete = results.filter((entry) => entry.status !== 'deferred');
    const recordsUsed = results.reduce((sum, entry) => sum + resultRecordsUsed(entry), 0);
    const bytesUsed = concrete.reduce((sum, entry) => sum + byteLength(JSON.stringify(entry)), 0);
    const warnings = uniqueStrings([
      ...(source.warnings ?? []).filter((warning) => warning !== 'results_truncated'),
      ...results.flatMap((entry) => entry.warnings ?? []),
      ...(omittedCount > 0 ? ['results_truncated'] : []),
    ]);
    return buildData({
      results,
      recordsUsed,
      bytesUsed,
      indexState: source.index.state,
      builtStorageEpoch: source.index.builtStorageEpoch,
      storageEpoch: source.index.storageEpoch,
      degraded: source.degraded,
      warnings,
      complete: false,
      truncated: true,
      omittedCount,
    });
  };

  // 最终响应大小契约：data 序列化 UTF-8 字节 ≤ min(request.maxBytes, 256KiB-reserve)。
  // 依次将最后 concrete result 降级 deferred/budget；全部 deferred 仍超限时从尾部省略
  // 可容纳数量之外的 result（top-level omittedCount + warning results_truncated 明示），
  // 绝不输出超 maxBytes 的 data（64 keys×maxBytes=1024/4096 边界同样成立）。
  const trimData = (initial) => {
    let data = initial;
    while (byteLength(JSON.stringify(data)) > hardDataLimit) {
      const results = data.results;
      let omittedCount = data.omittedCount ?? 0;
      let lastConcrete = -1;
      for (let i = results.length - 1; i >= 0; i -= 1) {
        if (results[i].status !== 'deferred') { lastConcrete = i; break; }
      }
      if (lastConcrete >= 0) {
        const next = results.slice();
        const prev = next[lastConcrete];
        next[lastConcrete] = makeDeferredResult(
          prev.key,
          'budget',
          prev.cardinality ?? combineCardinalityInfo(
            allowedDomains, request.keys[lastConcrete]?.predicate ?? '', registry,
          ).cardinality,
          ['conflict_deferred_budget'],
        );
        data = rebuildTrimmedData(data, next, omittedCount);
      } else if (results.length > 0) {
        omittedCount += 1;
        data = rebuildTrimmedData(data, results.slice(0, -1), omittedCount);
      } else {
        break;
      }
    }
    return data;
  };

  const allDeferredData = (reason, extraWarnings = [], indexStateOverride = null) => {
    const results = request.keys.map((key) => {
      const cardinality = combineCardinalityInfo(allowedDomains, key.predicate, registry).cardinality;
      return makeDeferredResult(
        key.key,
        reason,
        cardinality,
        [...extraWarnings, ...factResolveWarningsForDeferred(reason)],
      );
    });
    const indexState = indexStateOverride ?? mapIndexState(factIndex);
    const degraded = indexState !== 'ready' || reason === 'index_stale' || reason === 'index_building'
      || reason === 'index_oversized' || reason === 'authority_unavailable';
    const warnings = uniqueStrings([
      ...domainCodes,
      ...extraWarnings,
      ...results.flatMap((entry) => entry.warnings),
    ]);
    return trimData(buildData({
      results,
      recordsUsed: 0,
      bytesUsed: 0,
      indexState,
      builtStorageEpoch: typeof factIndex?.builtStorageEpoch === 'number' ? factIndex.builtStorageEpoch : 0,
      storageEpoch: typeof factIndex?.builtStorageEpoch === 'number' ? factIndex.builtStorageEpoch : 0,
      degraded,
      warnings,
      complete: false,
      truncated: false,
    }));
  };

  if (allowedDomains.length === 0) {
    const results = request.keys.map((key) => makeForbiddenResult(key.key, 'unknown', ['domain_read_forbidden']));
    const warnings = uniqueStrings([...domainCodes, 'domain_read_forbidden']);
    // forbidden 属非 deferred results：bytesUsed 必须累计其序列化字节（与通用契约一致）。
    const forbiddenBytesUsed = results.reduce(
      (sum, entry) => sum + byteLength(JSON.stringify(entry)),
      0,
    );
    const data = trimData(buildData({
      results,
      recordsUsed: 0,
      bytesUsed: forbiddenBytesUsed,
      indexState: mapIndexState(factIndex),
      builtStorageEpoch: typeof factIndex?.builtStorageEpoch === 'number' ? factIndex.builtStorageEpoch : 0,
      storageEpoch: typeof factIndex?.builtStorageEpoch === 'number' ? factIndex.builtStorageEpoch : 0,
      degraded: false,
      warnings,
      complete: true,
      truncated: false,
    }));
    return {
      data,
      warnings: data.warnings,
      degraded: false,
    };
  }

  const markerCache = new Map();
  const readMarkerState = async (conflictId) => {
    if (!conflictId) return 'pending';
    if (markerCache.has(conflictId)) return markerCache.get(conflictId);
    let state = 'pending';
    try {
      const marker = markerReader
        ? await markerReader(conflictId)
        : await readConflictMarkerReadOnly(conflictId);
      if (marker && marker.version === 1 && marker.conflictId === conflictId
        && marker.state === 'conflict_terminal') {
        state = 'terminal';
      }
    } catch {
      state = 'pending';
    }
    markerCache.set(conflictId, state);
    return state;
  };

  // 预算契约：budget.bytesUsed 仅累计非 deferred results 的 canonical JSON 字节
  // （JSON.stringify 结果数组项，顺序无关字段长度；deferred placeholder 不计入 bytesUsed）；
  // 组装前预留 FACT_RESOLVE_ENVELOPE_RESERVE_BYTES 信封余量；最终 data 序列化字节若超
  // request.maxBytes 则逐个回退最后完整 result 为 deferred/budget；硬响应上限
  // FACT_RESOLVE_MAX_BYTES=256KiB 永不超过。
  const effectiveBytesLimit = Math.max(
    64,
    request.maxBytes - FACT_RESOLVE_ENVELOPE_RESERVE_BYTES,
  );

  let retried = false;
  for (;;) {
    let view = null;
    try {
      view = await storage.beginConsistentRead();
      const viewEpoch = view.frozenEpoch;
      const fresh = await factIndex.ensureFresh({ expectedEpoch: viewEpoch, deadlineAt });
      if (!fresh?.ok) {
        await view.end().catch(() => undefined);
        if (fresh?.state === 'ready' && fresh?.reason === 'index_stale' && !retried && now() < deadlineAt) {
          // 重建安装到更新 epoch：重新开启视图重试一次（不无限重试）。
          retried = true;
          continue;
        }
        const reason = fresh?.reason === 'index_oversized'
          ? 'index_oversized'
          : fresh?.reason === 'index_building'
            ? 'index_building'
            : fresh?.reason === 'authority_unavailable' || factIndex.state === 'failed'
              ? 'authority_unavailable'
              : 'index_stale';
        const extra = ['index_stale', 'index_building', 'index_oversized', 'authority_unavailable'].includes(reason)
          ? [reason]
          : [];
        const indexStateForReason = reason === 'index_stale'
          ? 'stale'
          : mapIndexState(factIndex);
        const data = allDeferredData(
          reason,
          [...extra, ...(factIndex.state === 'failed' ? ['fact_index_unavailable'] : [])],
          indexStateForReason,
        );
        data.index.storageEpoch = typeof viewEpoch === 'number' ? viewEpoch : data.index.storageEpoch;
        const warnings = uniqueStrings(data.warnings);
        data.warnings = warnings;
        return { data, warnings, degraded: data.degraded };
      }

      const nodeCache = new Map();
      const loadNode = async (nodeId) => {
        if (nodeCache.has(nodeId)) return nodeCache.get(nodeId);
        const node = await view.getNode(nodeId);
        nodeCache.set(nodeId, node);
        return node;
      };
      const results = [];
      let recordsUsed = 0;
      let bytesUsed = 0;
      let anyTruncated = false;
      let budgetStopped = false;
      let deadlineStopped = false;
      let fatalStale = false;

      for (let index = 0; index < request.keys.length; index += 1) {
        const key = request.keys[index];
        const cardinalityDefault = combineCardinalityInfo(
          allowedDomains, key.predicate, registry,
        ).cardinality;
        if (budgetStopped || deadlineStopped) {
          const deferredReason = budgetStopped ? 'budget' : 'deadline';
          const extra = deferredReason === 'budget' ? ['conflict_deferred_budget'] : [];
          results.push(makeDeferredResult(key.key, deferredReason, cardinalityDefault, extra));
          continue;
        }
        if (now() > deadlineAt) {
          deadlineStopped = true;
          results.push(makeDeferredResult(key.key, 'deadline', cardinalityDefault, ['deadline']));
          continue;
        }

        // 从索引按可读域聚合 + 活跃过滤（未删除/非内部/lifecycle active/validTo>evaluatedAt）。
        const entriesById = new Map();
        for (const domain of allowedDomains) {
          for (const entry of factIndex.lookup(domain, key.subject, key.predicate)) {
            if (entry.lifecycleState !== 'active') continue;
            if (!(entry.validTo > evaluatedAt)) continue;
            if (!allowedDomains.includes(entry.domain)) continue;
            entriesById.set(entry.nodeId, entry);
          }
        }
        const activeEntries = [...entriesById.values()]
          .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));

        const projected = new Map();
        const projectEntry = async (entry) => {
          if (projected.has(entry.nodeId)) return projected.get(entry.nodeId);
          const node = await loadNode(entry.nodeId);
          if (!node || typeof node.deletedAt === 'number') throw new StaleIndexError('node_missing');
          if (node.type !== 'fact' && node.type !== 'preference') throw new StaleIndexError('node_type');
          if (node.metadata?.internal === true) throw new StaleIndexError('node_internal');
          const domain = domainOfNamespace(node.namespace);
          if (!allowedDomains.includes(domain) || domain !== entry.domain) throw new StaleIndexError('node_domain');
          const value = projectFactValue(entry, node, { userId });
          projected.set(entry.nodeId, value);
          return value;
        };

        try {
          const entryDomains = uniqueStrings(activeEntries.map((entry) => entry.domain));
          const cardinalityInfo = combineCardinalityInfo(
            entryDomains.length > 0 ? entryDomains : allowedDomains,
            key.predicate,
            registry,
          );
          const cardinality = cardinalityInfo.cardinality ?? 'unknown';
          // C2.2 Chief 决策：conflict units/markers 严格 per-domain。
          // 先按 domain 分组并各自按 registry 判定；不得把跨域不同 domain 的值聚合进同一
          // conflictId/keyHash/marker（coordinator 也按域扫描/写 job+marker）。
          const byDomain = new Map();
          for (const entry of activeEntries) {
            const list = byDomain.get(entry.domain) ?? [];
            list.push(entry);
            byDomain.set(entry.domain, list);
          }
          const domainGroups = [...byDomain.keys()].sort().map((domain) => {
            const allEntries = byDomain.get(domain);
            // legacy 公开自由文本 note 永不成组（与 Conservative/FactIndexConflictProvider 同一判定）。
            const entries = allEntries.filter((entry) => !(
              entry.legacyFreeformNoteCandidate === true
              && entry.subjectKey === userId
              && entry.predicateKey === 'note'
            ));
            const objects = [];
            for (const entry of entries) {
              if (!objects.includes(entry.objectKey)) objects.push(entry.objectKey);
            }
            const groupCardinality = (registry && typeof registry.lookup === 'function'
              ? registry.lookup(domain, key.predicate).cardinality
              : 'unknown') ?? 'unknown';
            return {
              domain,
              entries,
              objects,
              cardinality: groupCardinality,
              conflict: groupCardinality === 'functional' && objects.length > 1,
              multiple: (groupCardinality === 'multi' || groupCardinality === 'unknown') && objects.length > 1,
            };
          });
          const conflictGroups = domainGroups.filter((group) => group.conflict);
          const multipleGroups = domainGroups.filter((group) => group.multiple);
          const crossDomain = domainGroups.length > 1;
          const conflictIdentity = async (group) => {
            const keyHash = conflictKeyHashCompat(group.domain, key.subject, key.predicate);
            const conflictId = conflictIdForCompat(keyHash, group.entries.map((entry) => entry.nodeId));
            const markerState = await readMarkerState(conflictId);
            return { keyHash, conflictId, markerState };
          };
          let result;

          if (activeEntries.length === 0) {
            result = {
              key: key.key,
              status: 'missing',
              cardinality,
              truncated: false,
              candidateCount: 0,
              reconcilePending: false,
              conflictState: 'none',
              warnings: [],
            };
          } else if (key.object !== undefined) {
            const exactEntries = activeEntries.filter((entry) => entry.objectKey === key.object);
            const otherEntries = activeEntries.filter((entry) => entry.objectKey !== key.object);
            const warnings = [];
            let conflictId;
            let conflictState = 'none';
            if (conflictGroups.length > 0) {
              const identity = await conflictIdentity(conflictGroups[0]);
              conflictId = identity.conflictId;
              conflictState = identity.markerState;
              if (identity.markerState === 'terminal') warnings.push('conflict_terminal');
            }
            if (otherEntries.length > 0) {
              warnings.push('key_has_other_active_values');
              if (crossDomain) warnings.push('multi_domain_key');
            }
            if (exactEntries.length === 0) {
              result = {
                key: key.key,
                status: 'missing',
                cardinality,
                truncated: false,
                candidateCount: 0,
                reconcilePending: false,
                conflictState,
                ...(conflictId ? { conflictId } : {}),
                warnings: uniqueStrings(warnings),
              };
            } else {
              const matches = [];
              for (const entry of exactEntries) {
                const value = await projectEntry(entry);
                matches.push({
                  nodeId: value.nodeId,
                  object: value.object,
                  provenance: value.provenance,
                });
              }
              const value = await projectEntry(exactEntries[0]);
              if (matches.length > 1) warnings.unshift('duplicate_fact_nodes');
              result = {
                key: key.key,
                status: 'resolved',
                cardinality,
                value,
                matches,
                truncated: false,
                candidateCount: 0,
                reconcilePending: false,
                conflictState,
                ...(conflictId ? { conflictId } : {}),
                warnings: uniqueStrings(warnings),
              };
            }
          } else if (conflictGroups.length > 0) {
            // 只取确定性最早的 per-domain conflict group（domain 字典序）；其他域冲突仍各自
            // 有独立 coordinator job/marker，可通过按域查询取得；跨域时显式 warning。
            const primaryConflict = conflictGroups[0];
            const identity = await conflictIdentity(primaryConflict);
            const groupEntries = primaryConflict.entries;
            const total = groupEntries.length;
            const truncated = total > FACT_RESOLVE_CANDIDATE_LIMIT;
            const displayed = groupEntries.slice(0, FACT_RESOLVE_CANDIDATE_LIMIT);
            const candidates = [];
            for (const entry of displayed) candidates.push(await projectEntry(entry));
            const warnings = [];
            if (identity.markerState === 'terminal') warnings.push('conflict_terminal');
            else warnings.push('conflict_unresolved');
            if (crossDomain) warnings.push('multi_domain_key');
            if (conflictGroups.length > 1) warnings.push('conflict_multiple_domains');
            if (truncated) anyTruncated = true;
            result = {
              key: key.key,
              status: 'conflict',
              cardinality: primaryConflict.cardinality,
              candidates,
              truncated,
              candidateCount: total,
              reconcilePending: true,
              conflictState: identity.markerState,
              conflictId: identity.conflictId,
              warnings: uniqueStrings(warnings),
            };
          } else {
            const distinctObjects = [];
            for (const entry of activeEntries) {
              if (!distinctObjects.includes(entry.objectKey)) distinctObjects.push(entry.objectKey);
            }
            if (distinctObjects.length <= 1) {
              const matches = [];
              for (const entry of activeEntries) {
                const value = await projectEntry(entry);
                matches.push({
                  nodeId: value.nodeId,
                  object: value.object,
                  provenance: value.provenance,
                });
              }
              const value = await projectEntry(activeEntries[0]);
              result = {
                key: key.key,
                status: 'resolved',
                cardinality,
                value,
                matches,
                truncated: false,
                candidateCount: 0,
                reconcilePending: false,
                conflictState: 'none',
                warnings: uniqueStrings([
                  ...(matches.length > 1 ? ['duplicate_fact_nodes'] : []),
                  ...(crossDomain ? ['multi_domain_key'] : []),
                ]),
              };
            } else {
              // 跨域不同值（每个域自身单值/非 conflict）或 per-domain multi/unknown：
              // 不标记冲突 marker；返回全部可读域 candidates + multi_domain_key/cardinality_unknown。
              const total = activeEntries.length;
              const truncated = total > FACT_RESOLVE_CANDIDATE_LIMIT;
              const displayed = activeEntries.slice(0, FACT_RESOLVE_CANDIDATE_LIMIT);
              const candidates = [];
              for (const entry of displayed) candidates.push(await projectEntry(entry));
              const warnings = [];
              if (cardinality === 'unknown' || multipleGroups.some((group) => group.cardinality === 'unknown')) {
                warnings.push('cardinality_unknown');
              }
              if (crossDomain) warnings.push('multi_domain_key');
              if (truncated) anyTruncated = true;
              result = {
                key: key.key,
                status: 'multiple',
                cardinality,
                candidates,
                truncated,
                candidateCount: total,
                reconcilePending: truncated,
                conflictState: 'none',
                warnings: uniqueStrings(warnings),
              };
            }
          }

          const records = resultRecordsUsed(result);
          const resultBytes = byteLength(JSON.stringify(result));
          if (recordsUsed + records > request.maxRecords
            || bytesUsed + resultBytes > effectiveBytesLimit) {
            budgetStopped = true;
            anyTruncated = true;
            results.push(makeDeferredResult(
              key.key, 'budget', cardinality, ['conflict_deferred_budget'],
            ));
            continue;
          }
          recordsUsed += records;
          bytesUsed += resultBytes;
          results.push(result);
        } catch (error) {
          if (error instanceof StaleIndexError) {
            fatalStale = true;
            break;
          }
          throw error;
        }
      }

      const end = await view.end();
      view = null;
      const consistent = Boolean(end)
        && end.consistent === true
        && typeof end.epoch === 'number'
        && end.epoch === viewEpoch
        && end.epoch === factIndex.builtStorageEpoch;
      if (!consistent) {
        factIndex.invalidate('query_epoch_mismatch');
        if (!retried && now() < deadlineAt) {
          retried = true;
          continue;
        }
        const data = allDeferredData('index_stale', ['index_stale'], 'stale');
        data.index.storageEpoch = typeof end?.epoch === 'number' ? end.epoch : viewEpoch;
        const warnings = uniqueStrings(data.warnings);
        data.warnings = warnings;
        return { data, warnings, degraded: true };
      }
      if (fatalStale) {
        factIndex.invalidate('index_node_mismatch');
        if (!retried && now() < deadlineAt) {
          retried = true;
          continue;
        }
        const data = allDeferredData('index_stale', ['index_stale'], 'stale');
        data.index.storageEpoch = viewEpoch;
        const warnings = uniqueStrings(data.warnings);
        data.warnings = warnings;
        return { data, warnings, degraded: true };
      }

      const hasDeferred = results.some((entry) => entry.status === 'deferred');
      const resultTruncated = anyTruncated || results.some((entry) => entry.truncated === true);
      const complete = !hasDeferred && !results.some((entry) => entry.truncated === true)
        && results.every((entry) => ['resolved', 'multiple', 'conflict', 'missing', 'forbidden'].includes(entry.status));
      const resultWarnings = uniqueStrings(results.flatMap((entry) => entry.warnings ?? []));
      const warnings = uniqueStrings([...domainCodes, ...resultWarnings]);
      let data = buildData({
        results,
        recordsUsed,
        bytesUsed,
        indexState: 'ready',
        builtStorageEpoch: factIndex.builtStorageEpoch,
        storageEpoch: viewEpoch,
        degraded: false,
        warnings,
        complete,
        truncated: resultTruncated,
      });
      data = trimData(data);
      return { data, warnings: data.warnings, degraded: data.degraded };
    } catch (error) {
      if (view) await view.end().catch(() => undefined);
      if (error instanceof FactResolveError) throw error;
      if (error instanceof StaleIndexError) {
        factIndex.invalidate('index_node_mismatch');
        if (!retried && now() < deadlineAt) {
          retried = true;
          continue;
        }
        const data = allDeferredData('index_stale', ['index_stale'], 'stale');
        const warnings = uniqueStrings(data.warnings);
        data.warnings = warnings;
        return { data, warnings, degraded: true };
      }
      // beginConsistentRead/end/authority 失败：deferred authority_unavailable，不猜结论。
      const data = allDeferredData('authority_unavailable', ['authority_unavailable', 'fact_index_unavailable']);
      const warnings = uniqueStrings(data.warnings);
      data.warnings = warnings;
      return { data, warnings, degraded: true };
    }
  }
}

function sha256HexText(value) {
  // 与 core conflictKeyHash/conflictIdFor 完全一致的公式（NUL 分隔）。
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function conflictKeyHashCompat(domain, subjectKey, predicateKey) {
  return sha256HexText(`${domain}\u0000${subjectKey}\u0000${predicateKey}`);
}

function conflictIdForCompat(keyHash, sideIds) {
  const sorted = [...new Set(sideIds)].sort();
  return `cf_${sha256HexText(`${keyHash}\u0000${sorted.join('\u0000')}`).slice(0, 32)}`;
}

export function factConflictKeyHash(domain, subjectKey, predicateKey) {
  return conflictKeyHashCompat(domain, subjectKey, predicateKey);
}

export function factConflictIdFor(keyHash, sideIds) {
  return conflictIdForCompat(keyHash, sideIds);
}

/**
 * 只读 conflict marker 查询：<dataDir>/reconcile/conflicts/<conflictId>.json。
 * 缺失/不可读 -> null（enrichment 默认 pending）；绝不创建/修改任何文件。
 */
export function createConflictMarkerReader({ dataDir, now = () => Date.now() } = {}) {
  void now;
  return async (conflictId) => {
    if (typeof conflictId !== 'string' || !/^cf_[0-9a-f]{32}$/.test(conflictId)) return null;
    try {
      const bytes = await readFile(join(dataDir, 'reconcile', 'conflicts', `${conflictId}.json`), 'utf8');
      if (Buffer.byteLength(bytes, 'utf8') > 1024) return null;
      const parsed = JSON.parse(bytes);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
}

async function readConflictMarkerReadOnly(conflictId) {
  void conflictId;
  return null;
}

export function factResolveWarningsForDeferred(reason) {
  if (reason === 'budget') return ['conflict_deferred_budget'];
  return [reason];
}

export function factResolveJsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
