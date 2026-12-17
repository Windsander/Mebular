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
  function keyMapForIndex() {
    if (keyMapCache.version === factIndex.version && keyMapCache.epoch === factIndex.builtStorageEpoch
      && keyMapCache.map) {
      return keyMapCache.map;
    }
    const map = new Map();
    for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
      for (const bucketKey of buckets.keys()) {
        const sep = bucketKey.indexOf('\u0000');
        const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
        const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
        const keyHash = factConflictKeyHash(domain, subjectKey, predicateKey);
        map.set(keyHash, { domain, subjectKey, predicateKey });
      }
    }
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

  function conflictSummaryForBucket(domain, subjectKey, predicateKey, entries, evaluatedAt) {
    const active = entries.filter((entry) => activeEntry(entry, evaluatedAt));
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

  /**
   * daemon 内部只读冲突页（worker IPC capability.factConflicts）：
   * 返回 IDs/hashes/enums，不含 key 文本/对象内容；预算 ≤100 entries 且序列化 ≤64KiB。
   */
  async function listConflictsPage({ afterKeyHash = null, limit = 100, deadlineAt } = {}) {
    syncRegistry();
    if (registry.registryError) {
      throw errorFactory(503, 'cardinality_registry_conflict', 'predicate cardinality 配置冲突', undefined, false);
    }
    const effectiveDeadline = typeof deadlineAt === 'number' ? deadlineAt : now() + 200;
    const maxEntries = Math.max(1, Math.min(100, Math.trunc(limit) || 100));
    const fresh = await factIndex.ensureFresh({ deadlineAt: effectiveDeadline });
    if (!fresh?.ok) {
      return {
        state: factIndex.state === 'ready' ? 'stale' : 'unavailable',
        retryable: true,
        conflicts: [],
        nextAfterKeyHash: afterKeyHash,
        hasMore: false,
      };
    }
    const evaluatedAt = now();
    const candidates = [];
    for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
      for (const [bucketKey, entries] of buckets.entries()) {
        const sep = bucketKey.indexOf('\u0000');
        const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
        const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
        const summary = conflictSummaryForBucket(domain, subjectKey, predicateKey, entries, evaluatedAt);
        if (!summary) continue;
        // >64 sides fail-closed（不创建 marker/job；由 resolver 以 truncated 展示并以 warning 指示）。
        if (summary.sideCount > 64 || summary.sideIds.length > 64) continue;
        if (afterKeyHash && !(summary.keyHash > afterKeyHash)) continue;
        candidates.push(summary);
      }
    }
    candidates.sort((a, b) => a.keyHash.localeCompare(b.keyHash) || a.conflictId.localeCompare(b.conflictId));
    const page = [];
    let bytes = 2;
    let hasMore = false;
    for (let i = 0; i < candidates.length; i += 1) {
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
      if (now() > effectiveDeadline) {
        if (i + 1 < candidates.length) hasMore = true;
        break;
      }
    }
    const last = page[page.length - 1];
    return {
      state: 'ready',
      retryable: false,
      conflicts: page,
      nextAfterKeyHash: last ? last.keyHash : afterKeyHash,
      hasMore,
      index: {
        state: 'ready',
        builtStorageEpoch: factIndex.builtStorageEpoch,
      },
    };
  }

  /**
   * daemon 内部只读单 conflict 验证（worker IPC capability.factConflictInspect）：
   * 冷读完整组（不因 16 展示上限只取子集）；只返回 IDs/hashes/enums。
   */
  async function inspectConflict({ conflictId, keyHash, deadlineAt } = {}) {
    syncRegistry();
    if (registry.registryError) {
      throw errorFactory(503, 'cardinality_registry_conflict', 'predicate cardinality 配置冲突', undefined, false);
    }
    const effectiveDeadline = typeof deadlineAt === 'number' ? deadlineAt : now() + 200;
    const fresh = await factIndex.ensureFresh({ deadlineAt: effectiveDeadline });
    if (!fresh?.ok) {
      return {
        state: 'stale',
        retryable: true,
        code: 'index_stale',
        complete: false,
      };
    }
    if (typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(keyHash)) {
      return { state: 'ready', complete: true, conflict: false, reason: 'key_invalid' };
    }
    const keyInfo = keyMapForIndex().get(keyHash);
    if (!keyInfo) {
      return {
        state: 'ready',
        complete: true,
        conflict: false,
        reason: 'key_absent',
        keyHash,
        index: { state: 'ready', builtStorageEpoch: factIndex.builtStorageEpoch },
      };
    }
    const evaluatedAt = now();
    const entries = factIndex.lookup(keyInfo.domain, keyInfo.subjectKey, keyInfo.predicateKey);
    const summary = conflictSummaryForBucket(
      keyInfo.domain, keyInfo.subjectKey, keyInfo.predicateKey, entries, evaluatedAt,
    );
    if (!summary) {
      return {
        state: 'ready',
        complete: true,
        conflict: false,
        reason: 'resolved_or_non_functional',
        keyHash,
        index: { state: 'ready', builtStorageEpoch: factIndex.builtStorageEpoch },
      };
    }
    if (now() > effectiveDeadline) {
      return { state: 'ready', complete: false, retryable: true, code: 'fact_page_budget_exceeded' };
    }
    if (typeof conflictId === 'string' && conflictId !== summary.conflictId) {
      return {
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
    }
    return {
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
      index: { state: 'ready', builtStorageEpoch: factIndex.builtStorageEpoch },
    };
  }

  const provider = new FactIndexConflictProvider({
    storage: storageProxy,
    factIndex,
    registry,
    markerReader,
    now,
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
