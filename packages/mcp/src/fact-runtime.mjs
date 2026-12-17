// C2.2 capability 侧 FactRuntime 组合根：
// 持有 FactIndex / PredicateCardinalityRegistry / conflict marker 只读查询 / 冲突扫描 IPC 查询。
// 只做只读能力；零写 graph/outbox/L2/job/conflict marker/barrier。

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { FactIndex } from './fact-index.mjs';
import {
  PredicateCardinalityRegistry,
  discoverPredicateCardinality,
} from './predicate-cardinality.mjs';
import {
  FactResolveError,
  createConflictMarkerReader,
  factConflictIdFor,
  factConflictKeyHash,
  resolveFacts,
  validateFactsResolveRequest,
} from './fact-resolve.mjs';
import {
  FactIndexConflictProvider,
  instrumentMemoryService,
} from './conflict-projection.mjs';

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function resolveDataDir(home, env) {
  const rawHome = typeof home === 'string' && home.length > 0
    ? home
    : (typeof env?.MEBULAR_HOME === 'string' && env.MEBULAR_HOME.trim().length > 0
      ? env.MEBULAR_HOME
      : join(homedir(), '.mebular'));
  const resolvedHome = resolve(rawHome);
  const override = typeof env?.MEBULAR_MEMORY_RUNTIME_HOME === 'string'
    && env.MEBULAR_MEMORY_RUNTIME_HOME.trim().length > 0
    ? env.MEBULAR_MEMORY_RUNTIME_HOME
    : null;
  return override ? resolve(override) : join(resolvedHome, 'memory-runtime');
}

function activeEntry(entry, now) {
  return entry && entry.lifecycleState === 'active'
    && (typeof entry.validTo === 'number' ? entry.validTo : 9999999999999) > now;
}

function isLegacyFreeformNoteEntry(entry, userId) {
  return Boolean(entry)
    && entry.legacyFreeformNoteCandidate === true
    && entry.subjectKey === userId
    && entry.predicateKey === 'note';
}

export const FACT_IPC_MAX_PAYLOAD_BYTES = 2048;
export const FACT_IPC_MAX_DEADLINE_MS = 1000;
export const FACT_IPC_MAX_LIMIT = 100;

const FACT_IPC_COMMON_FIELDS = new Set([
  'v', 'workerPid', 'workerStartTime', 'workerSession', 'workerTokenHash',
  'ownerToken', 'epoch', 'fence', 'deadlineAt',
]);
const FACT_IPC_MAX_FIELD_LEN = 128;
const FACT_IPC_MAX_UINT32 = 0xffffffff;
const FACT_IPC_MAX_INT32 = 2_147_483_647;
const FACT_IPC_HEX64 = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class FactConflictIpcValidationError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'FactConflictIpcValidationError';
    this.code = code ?? 'validation_error';
    this.retryable = false;
  }
}

function requireValid(condition, message) {
  if (!condition) throw new FactConflictIpcValidationError('validation_error', message);
}

function validBoundedString(value, maxLen = FACT_IPC_MAX_FIELD_LEN) {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLen;
}

function validUint32(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= FACT_IPC_MAX_UINT32;
}

/**
 * 冻结 supervisor -> FactRuntime 私有 IPC payload schema（零写校验）：
 * - canonical JSON ≤ 2048 bytes；
 * - 必填 v=1 + worker/fence common 字段（workerPid int、workerStartTime finite≥0、
 *   workerSession/ownerToken 1..128、workerTokenHash 64hex、epoch/fence.epoch uint32 整数）；
 * - deadlineAt 必填：有限数字且 ≤ now()+1000ms（防任意拉长巡检/缺省静默退化）；
 * - listConflictsPage: afterKeyHash null|64hex, limit int 1..100；
 * - inspectConflict: conflictKeyHash 64hex, conflictId cf_<32hex>；
 * - 仅允许 common + 方法专属字段，未知字段/超长/非法类型一律 validation_error。
 */
export function validateFactConflictIpcPayload(method, payload, { now = () => Date.now() } = {}) {
  if (!isPlainObject(payload)) {
    throw new FactConflictIpcValidationError('validation_error', 'payload 必须是对象');
  }
  let bytes;
  try {
    bytes = Buffer.byteLength(canonicalJson(payload), 'utf8');
  } catch {
    throw new FactConflictIpcValidationError('validation_error', 'payload 不可序列化');
  }
  if (bytes > FACT_IPC_MAX_PAYLOAD_BYTES) {
    throw new FactConflictIpcValidationError('validation_error', `payload 超过 ${FACT_IPC_MAX_PAYLOAD_BYTES} bytes`);
  }
  requireValid(payload.v === 1, 'payload.v 必须为 1');
  requireValid(
    typeof payload.workerPid === 'number' && Number.isInteger(payload.workerPid)
      && payload.workerPid > 0 && payload.workerPid <= FACT_IPC_MAX_INT32,
    'workerPid 必须为正 int32 整数',
  );
  requireValid(
    typeof payload.workerStartTime === 'number' && Number.isFinite(payload.workerStartTime)
      && payload.workerStartTime >= 0,
    'workerStartTime 必须为有限非负数',
  );
  requireValid(validBoundedString(payload.workerSession), 'workerSession 必须为 1..128 字符串');
  requireValid(
    typeof payload.workerTokenHash === 'string' && FACT_IPC_HEX64.test(payload.workerTokenHash),
    'workerTokenHash 必须为 64hex',
  );
  requireValid(validBoundedString(payload.ownerToken), 'ownerToken 必须为 1..128 字符串');
  requireValid(validUint32(payload.epoch), 'epoch 必须为 uint32 整数');
  requireValid(isPlainObject(payload.fence), 'fence 必须为对象');
  for (const key of Object.keys(payload.fence)) {
    requireValid(key === 'ownerToken' || key === 'epoch', `fence 含未知字段 ${key}`);
  }
  requireValid(validBoundedString(payload.fence.ownerToken), 'fence.ownerToken 必须为 1..128 字符串');
  requireValid(validUint32(payload.fence.epoch), 'fence.epoch 必须为 uint32 整数');
  requireValid(
    payload.ownerToken === payload.fence.ownerToken && payload.epoch === payload.fence.epoch,
    'ownerToken/epoch 必须与 fence 一致',
  );
  requireValid(
    typeof payload.deadlineAt === 'number' && Number.isFinite(payload.deadlineAt)
      && payload.deadlineAt > 0 && payload.deadlineAt <= now() + FACT_IPC_MAX_DEADLINE_MS,
    'deadlineAt 必填且为有限数字 ≤ now()+1000ms',
  );
  const allowed = new Set(FACT_IPC_COMMON_FIELDS);
  if (method === 'capability.factConflicts') {
    allowed.add('afterKeyHash');
    allowed.add('limit');
    if (payload.afterKeyHash !== undefined && payload.afterKeyHash !== null
      && (typeof payload.afterKeyHash !== 'string' || !FACT_IPC_HEX64.test(payload.afterKeyHash))) {
      throw new FactConflictIpcValidationError('validation_error', 'afterKeyHash 非法');
    }
    if (payload.limit !== undefined && (
      typeof payload.limit !== 'number' || !Number.isInteger(payload.limit)
      || payload.limit < 1 || payload.limit > FACT_IPC_MAX_LIMIT
    )) {
      throw new FactConflictIpcValidationError('validation_error', 'limit 必须在 1..100');
    }
  } else if (method === 'capability.factConflictInspect') {
    allowed.add('conflictKeyHash');
    allowed.add('conflictId');
    if (typeof payload.conflictKeyHash !== 'string' || !FACT_IPC_HEX64.test(payload.conflictKeyHash)) {
      throw new FactConflictIpcValidationError('validation_error', 'conflictKeyHash 非法');
    }
    if (typeof payload.conflictId !== 'string' || !/^cf_[0-9a-f]{32}$/.test(payload.conflictId)) {
      throw new FactConflictIpcValidationError('validation_error', 'conflictId 非法');
    }
  } else {
    throw new FactConflictIpcValidationError('validation_error', '未知 fact IPC method');
  }
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) {
      throw new FactConflictIpcValidationError('validation_error', `payload 含未知字段 ${key}`);
    }
  }
  return payload;
}

export function createFactRuntime(options = {}) {
  const {
    home,
    env = process.env,
    getConfig = () => ({}),
    getApp = () => null,
    getService = () => null,
    getIdentity = () => ({}),
    now = () => Date.now(),
    errorFactory = (status, code, message, details, retryable) => (
      new FactResolveError(status, code, message, details, retryable)
    ),
    parseActor = (value) => value,
    parseThreadId = (value) => (value === undefined || value === null ? null : value),
    resolveDomains = async () => ({ domains: [], warnings: [] }),
  } = options;
  const dataDir = resolveDataDir(home, env);
  const markerReader = createConflictMarkerReader({ dataDir, now });
  const storageProxy = {
    beginConsistentRead: () => {
      const storage = getApp?.()?.storage;
      if (!storage || typeof storage.beginConsistentRead !== 'function') {
        return Promise.reject(Object.assign(new Error('storage_unavailable'), { code: 'storage_unavailable' }));
      }
      return storage.beginConsistentRead();
    },
  };
  const factIndex = new FactIndex({
    storage: storageProxy,
    now,
    maxEntries: options.maxEntries,
    pageSize: options.pageSize,
    yieldFn: options.yieldFn,
  });
  const registry = new PredicateCardinalityRegistry({ config: getConfig(), env, now });

  const syncRegistry = () => {
    const result = registry.updateConfig({ config: getConfig(), env });
    if (result.changed) factIndex.invalidate('cardinality_registry');
    return result;
  };

  const userId = () => {
    try {
      const identity = getIdentity?.() ?? {};
      return typeof identity.userId === 'string' && identity.userId.length > 0 ? identity.userId : 'user';
    } catch {
      return 'user';
    }
  };

  async function handleResolve(payload) {
    try {
      const request = validateFactsResolveRequest(payload);
      const actor = parseActor(request.actorRaw);
      const threadId = parseThreadId(request.threadIdRaw);
      const currentService = getService?.() ?? null;
      if (!currentService) {
        throw errorFactory(503, 'capability_unavailable', '记忆服务尚未初始化', undefined, true);
      }
      syncRegistry();
      if (registry.registryError) {
        throw errorFactory(
          503,
          'cardinality_registry_conflict',
          'predicate cardinality 配置冲突',
          undefined,
          false,
        );
      }
      const resolved = await resolveDomains({
        requested: request.domainsRaw,
        endpoint: 'facts',
        actor,
        threadId,
        strictDomains: request.strictDomains,
        app: getApp?.() ?? null,
        config: getConfig(),
        service: currentService,
      });
      const storage = getApp?.()?.storage ?? null;
      const result = await resolveFacts({
        request,
        domains: resolved.domains,
        domainWarnings: resolved.warnings,
        storage,
        factIndex,
        registry,
        markerReader,
        now,
        userId: userId(),
      });
      return { data: result.data, warnings: result.warnings, degraded: result.degraded };
    } catch (error) {
      if (error && error.name === 'FactResolveError') {
        throw errorFactory(error.status, error.code, error.message, error.details, error.retryable);
      }
      throw error;
    }
  }

  async function status() {
    syncRegistry();
    const discovery = discoverPredicateCardinality({
      registry,
      factIndex,
      now: now(),
    });
    const indexStats = factIndex.stats();
    const unknownPredicates = typeof discovery.unknownPredicateCount === 'number'
      ? discovery.unknownPredicateCount
      : 0;
    const stats = registry.stats();
    const warnings = [...new Set([
      ...(registry.registryError ? [registry.registryError] : []),
      ...(discovery.warnings ?? []),
    ])];
    return {
      factIndex: {
        version: indexStats.version,
        state: indexStats.state,
        builtStorageEpoch: indexStats.builtStorageEpoch,
        entries: indexStats.entries,
        domains: indexStats.domains,
        maxEntries: indexStats.maxEntries,
      },
      cardinality: {
        version: stats.version,
        registryVersion: stats.registryVersion,
        registryError: stats.registryError,
        entries: stats.entries,
        builtinCount: stats.builtinCount,
        configCount: stats.configCount,
        source: stats.source,
        unknownPredicates,
        discoveredPredicates: discovery,
        warnings,
      },
    };
  }

  function noteWrite() {
    factIndex.invalidate('write');
  }

  function resolveConflictIdForKey(domain, subjectKey, predicateKey, sideIds) {
    const keyHash = factConflictKeyHash(domain, subjectKey, predicateKey);
    return {
      keyHash,
      conflictId: factConflictIdFor(keyHash, sideIds),
    };
  }

  // 冲突键索引缓存（keyHash -> {domain, subjectKey, predicateKey}）；按索引版本/epoch 失效。
  let keyMapCache = { version: -1, epoch: -1, map: null };
  function keyMapForIndex(deadlineAt) {
    if (typeof deadlineAt === 'number' && now() > deadlineAt) return null;
    if (keyMapCache.version === factIndex.version && keyMapCache.epoch === factIndex.builtStorageEpoch
      && keyMapCache.map) {
      return keyMapCache.map;
    }
    const map = new Map();
    for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
      for (const bucketKey of buckets.keys()) {
        if (typeof deadlineAt === 'number' && now() > deadlineAt) return null;
        const sep = bucketKey.indexOf('\u0000');
        const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
        const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
        const keyHash = factConflictKeyHash(domain, subjectKey, predicateKey);
        map.set(keyHash, { domain, subjectKey, predicateKey });
      }
    }
    if (typeof deadlineAt === 'number' && now() > deadlineAt) return null;
    keyMapCache = { version: factIndex.version, epoch: factIndex.builtStorageEpoch, map };
    return map;
  }

  function conflictEvidenceHash({ keyHash, conflictId, sideIds, objectHashes }) {
    return sha256Hex(canonicalJson({
      v: 1,
      kind: 'fact_conflict',
      keyHash,
      conflictId,
      sideIds,
      objectHashes,
    }));
  }

  function conflictSummaryForBucket(domain, subjectKey, predicateKey, entries, evaluatedAt, userId) {
    const active = entries.filter((entry) => (
      activeEntry(entry, evaluatedAt) && !isLegacyFreeformNoteEntry(entry, userId)
    ));
    if (active.length === 0) return null;
    const distinct = [];
    for (const entry of active) {
      if (!distinct.includes(entry.objectKey)) distinct.push(entry.objectKey);
    }
    const cardinalityInfo = registry.lookup(domain, predicateKey);
    const cardinality = cardinalityInfo.cardinality ?? 'unknown';
    if (distinct.length <= 1 || cardinality !== 'functional') return null;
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
      distinctObjects: distinct.length,
      cardinality,
      evidenceHash: conflictEvidenceHash({ keyHash, conflictId, sideIds, objectHashes }),
    };
  }

  function effectiveIpcDeadline(deadlineAt) {
    const at = now();
    const max = at + FACT_IPC_MAX_DEADLINE_MS;
    if (typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)) {
      return Math.min(deadlineAt, max);
    }
    return Math.min(at + 200, max);
  }

  let rebuildKickScheduled = false;
  function scheduleBackgroundRebuild() {
    if (rebuildKickScheduled) return;
    rebuildKickScheduled = true;
    const timer = setTimeout(() => {
      rebuildKickScheduled = false;
      if (factIndex.state === 'ready' || factIndex.state === 'stale' || factIndex.state === 'failed') {
        void factIndex.rebuild();
      }
    }, 0);
    timer.unref?.();
  }

  async function openFreshFactView(deadlineAt) {
    const storage = getApp?.()?.storage;
    if (!storage || typeof storage.beginConsistentRead !== 'function') {
      return { ok: false, state: 'unavailable', retryable: true, code: 'authority_unavailable' };
    }
    let view = null;
    try {
      view = await storage.beginConsistentRead();
      const frozenEpoch = view.frozenEpoch;
      const stateAtOpen = factIndex.state;
      // ready 但 epoch 已落后于 durable view：绝不基于旧索引返回冲突；本次 stale/deferred，
      // 后台单飞重建，下一次调用重新从 durable 视图校验（不阻塞/不写）。
      if (stateAtOpen === 'ready' && factIndex.builtStorageEpoch !== frozenEpoch) {
        await view.end().catch(() => undefined);
        scheduleBackgroundRebuild();
        return { ok: false, state: 'stale', retryable: true, code: 'index_stale' };
      }
      if (stateAtOpen === 'ready') {
        return { ok: true, view, frozenEpoch };
      }
      if (stateAtOpen === 'building') {
        await view.end().catch(() => undefined);
        return { ok: false, state: 'stale', retryable: true, code: 'index_building' };
      }
      if (stateAtOpen === 'oversized') {
        await view.end().catch(() => undefined);
        return {
          ok: false,
          state: 'unavailable',
          retryable: true,
          code: 'index_oversized',
        };
      }
      // empty/stale/failed（含 transient authority 失败）：ensureFresh 触发单飞重建并在
      // deadline 内等待，仍以同一 durable view frozenEpoch 验收；failed 不缓存为永久不可用，
      // 每次调用都可重试构建，storage 恢复后自动回到 ready。
      const fresh = await factIndex.ensureFresh({ expectedEpoch: frozenEpoch, deadlineAt });
      if (fresh?.ok) return { ok: true, view, frozenEpoch };
      await view.end().catch(() => undefined);
      const freshState = factIndex.state;
      if (freshState === 'ready' && factIndex.builtStorageEpoch !== frozenEpoch) {
        // 重建安装到更新 epoch：本次视图已过期，返回 stale；下一次调用重新取新视图。
        return { ok: false, state: 'stale', retryable: true, code: 'index_stale' };
      }
      return {
        ok: false,
        state: freshState === 'failed' || freshState === 'oversized' ? 'unavailable' : 'stale',
        retryable: true,
        code: fresh?.reason ?? 'index_stale',
      };
    } catch {
      if (view) await view.end().catch(() => undefined);
      return { ok: false, state: 'unavailable', retryable: true, code: 'authority_unavailable' };
    }
  }

  async function finishFreshFactView({ view, frozenEpoch }) {
    try {
      const end = await view.end();
      const ok = Boolean(end)
        && end.consistent === true
        && end.epoch === frozenEpoch
        && end.epoch === factIndex.builtStorageEpoch;
      if (!ok) factIndex.invalidate('query_epoch_mismatch');
      return ok;
    } catch {
      factIndex.invalidate('query_epoch_mismatch');
      return false;
    }
  }

  /**
   * daemon 内部只读冲突页（worker IPC capability.factConflicts）：
   * 返回 IDs/hashes/enums，不含 key 文本/对象内容；预算 ≤100 entries 且序列化 ≤64KiB。
   * 每次调用必须绑定 storage.beginConsistentRead() 的 frozenEpoch 并以 end() 独立新连接
   * 校验 currentEpoch/builtStorageEpoch 一致；任何 stale/unavailable 零 conflicts 返回。
   */
  async function listConflictsPage({ afterKeyHash = null, limit = 100, deadlineAt } = {}) {
    syncRegistry();
    if (registry.registryError) {
      throw errorFactory(503, 'cardinality_registry_conflict', 'predicate cardinality 配置冲突', undefined, false);
    }
    const effectiveDeadline = effectiveIpcDeadline(deadlineAt);
    const maxEntries = Math.max(1, Math.min(100, Math.trunc(limit) || 100));
    const fail = (state, code) => ({
      state,
      retryable: true,
      code,
      conflicts: [],
      nextAfterKeyHash: afterKeyHash,
      hasMore: false,
    });
    if (now() > effectiveDeadline) return fail('stale', 'fact_page_budget_exceeded');
    const opened = await openFreshFactView(effectiveDeadline);
    if (!opened.ok) return fail(opened.state, opened.code);
    let candidates = null;
    let budgetExceeded = false;
    try {
      const evaluatedAt = now();
      candidates = [];
      outer: for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
        if (now() > effectiveDeadline) { budgetExceeded = true; break; }
        for (const [bucketKey, entries] of buckets.entries()) {
          if (now() > effectiveDeadline) { budgetExceeded = true; break outer; }
          const sep = bucketKey.indexOf('\u0000');
          const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
          const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
          const summary = conflictSummaryForBucket(domain, subjectKey, predicateKey, entries, evaluatedAt, userId());
          if (!summary) continue;
          // >64 sides fail-closed（不创建 marker/job；由 resolver 以 truncated 展示并以 warning 指示）。
          if (summary.sideCount > 64 || summary.sideIds.length > 64) continue;
          if (afterKeyHash && !(summary.keyHash > afterKeyHash)) continue;
          candidates.push(summary);
        }
      }
    } catch {
      candidates = null;
    }
    const endOk = await finishFreshFactView(opened);
    if (!endOk) return fail('stale', 'index_stale');
    if (budgetExceeded) return fail('stale', 'fact_page_budget_exceeded');
    if (candidates === null) return fail('unavailable', 'fact_conflicts_scan_failed');
    if (now() > effectiveDeadline) return fail('stale', 'fact_page_budget_exceeded');
    candidates.sort((a, b) => a.keyHash.localeCompare(b.keyHash) || a.conflictId.localeCompare(b.conflictId));
    const page = [];
    let bytes = 2;
    let hasMore = false;
    let timedOut = false;
    for (let i = 0; i < candidates.length; i += 1) {
      if (now() > effectiveDeadline) {
        timedOut = true;
        if (i < candidates.length) hasMore = true;
        break;
      }
      const entry = candidates[i];
      if (page.length >= maxEntries) { hasMore = true; break; }
      const projected = {
        keyHash: entry.keyHash,
        conflictId: entry.conflictId,
        sideIds: entry.sideIds,
        sideCount: entry.sideCount,
        distinctObjects: entry.distinctObjects,
        cardinality: entry.cardinality,
        evidenceHash: entry.evidenceHash,
      };
      const size = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1;
      if (bytes + size > 64 * 1024) { hasMore = true; break; }
      page.push(projected);
      bytes += size;
    }
    // 打包阶段超时且尚未产出任何 entry：绝不能返回 state:'ready'+空页+旧 cursor，
    // 否则 worker 会把 nextAfterKeyHash===cursor 误判为扫描完成并清空 cursor/丢后段进度。
    if (page.length === 0 && timedOut) return fail('stale', 'fact_page_budget_exceeded');
    if (page.length === 0 && hasMore) return fail('unavailable', 'fact_conflicts_page_overflow');
    const last = page[page.length - 1];
    return {
      state: 'ready',
      retryable: false,
      conflicts: page,
      nextAfterKeyHash: last ? last.keyHash : afterKeyHash,
      hasMore: timedOut ? true : hasMore,
      index: {
        state: 'ready',
        builtStorageEpoch: opened.frozenEpoch,
      },
    };
  }

  /**
   * daemon 内部只读单 conflict 验证（worker IPC capability.factConflictInspect）：
   * 冷读完整组（不因 16 展示上限只取子集）；只返回 IDs/hashes/enums。
   * 每次调用绑定 beginConsistentRead frozenEpoch + end() 独立新连接 currentEpoch 校验；
   * stale/unavailable/budget 返回 retryable/complete=false，调用方零 job/marker 写。
   */
  async function inspectConflict({ conflictId, keyHash, deadlineAt } = {}) {
    syncRegistry();
    if (registry.registryError) {
      throw errorFactory(503, 'cardinality_registry_conflict', 'predicate cardinality 配置冲突', undefined, false);
    }
    const effectiveDeadline = effectiveIpcDeadline(deadlineAt);
    if (typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(keyHash)) {
      return { state: 'ready', complete: true, conflict: false, reason: 'key_invalid' };
    }
    const fail = (state, code) => ({
      state,
      retryable: true,
      code,
      complete: false,
    });
    if (now() > effectiveDeadline) return fail('stale', 'fact_page_budget_exceeded');
    const opened = await openFreshFactView(effectiveDeadline);
    if (!opened.ok) return fail(opened.state, opened.code);
    let response = null;
    let budgetExceeded = false;
    let computeError = false;
    try {
      const keyInfoMap = keyMapForIndex(effectiveDeadline);
      if (keyInfoMap === null) {
        budgetExceeded = true;
      } else {
        const keyInfo = keyInfoMap.get(keyHash);
        if (!keyInfo) {
          response = {
            state: 'ready',
            complete: true,
            conflict: false,
            reason: 'key_absent',
            keyHash,
            index: { state: 'ready', builtStorageEpoch: opened.frozenEpoch },
          };
        } else if (now() > effectiveDeadline) {
          budgetExceeded = true;
        } else {
          const evaluatedAt = now();
          const entries = factIndex.lookup(keyInfo.domain, keyInfo.subjectKey, keyInfo.predicateKey);
          const summary = conflictSummaryForBucket(
            keyInfo.domain, keyInfo.subjectKey, keyInfo.predicateKey, entries, evaluatedAt, userId(),
          );
          if (now() > effectiveDeadline) {
            budgetExceeded = true;
          } else if (!summary) {
            response = {
              state: 'ready',
              complete: true,
              conflict: false,
              reason: 'resolved_or_non_functional',
              keyHash,
              index: { state: 'ready', builtStorageEpoch: opened.frozenEpoch },
            };
          } else if (typeof conflictId === 'string' && conflictId !== summary.conflictId) {
            response = {
              state: 'ready',
              complete: true,
              conflict: summary.distinctObjects > 1,
              reason: 'conflict_changed',
              keyHash,
              conflictId: summary.conflictId,
              previousConflictId: conflictId,
              sideIds: summary.sideIds,
              sideCount: summary.sideCount,
              distinctObjects: summary.distinctObjects,
              cardinality: summary.cardinality,
              evidenceHash: summary.evidenceHash,
            };
          } else {
            response = {
              state: 'ready',
              complete: true,
              conflict: true,
              keyHash,
              conflictId: summary.conflictId,
              sideIds: summary.sideIds,
              sideCount: summary.sideCount,
              distinctObjects: summary.distinctObjects,
              cardinality: summary.cardinality,
              evidenceHash: summary.evidenceHash,
              index: { state: 'ready', builtStorageEpoch: opened.frozenEpoch },
            };
          }
        }
      }
    } catch {
      computeError = true;
    }
    const endOk = await finishFreshFactView(opened);
    if (!endOk) return fail('stale', 'index_stale');
    if (computeError) return fail('unavailable', 'fact_conflict_inspect_failed');
    if (budgetExceeded) return fail('stale', 'fact_page_budget_exceeded');
    return response;
  }

  const provider = new FactIndexConflictProvider({
    storage: storageProxy,
    factIndex,
    registry,
    markerReader,
    now,
    userId: () => userId(),
    getStorage: () => getApp?.()?.storage ?? null,
    ensureFresh: (opts) => factIndex.ensureFresh(opts),
  });

  function instrumentService(service) {
    return instrumentMemoryService(service, provider, { now });
  }

  function responseExtras(result) {
    if (!result || typeof result.conflictProjection !== 'string') return {};
    const out = {
      conflictProjection: result.conflictProjection,
      conflicts: Array.isArray(result.conflicts) ? result.conflicts : [],
      complete: result.complete !== false,
    };
    if (typeof result.total === 'number') out.total = result.total;
    if (typeof result.offset === 'number') out.offset = result.offset;
    if (typeof result.hasMore === 'boolean') out.hasMore = result.hasMore;
    return out;
  }

  function withWarnings(base, result) {
    const out = Array.isArray(base) ? [...base] : [];
    const codes = Array.isArray(result?.warnings) ? result.warnings : [];
    for (const code of codes) {
      if (typeof code !== 'string' || code.length === 0) continue;
      if (out.some((entry) => entry === code || entry?.code === code)) continue;
      out.push(code);
    }
    return out;
  }

  return {
    factIndex,
    registry,
    provider,
    markerReader,
    dataDir,
    syncRegistry,
    handleResolve,
    status,
    noteWrite,
    resolveConflictIdForKey,
    listConflictsPage,
    inspectConflict,
    instrumentService,
    responseExtras,
    withWarnings,
  };
}
