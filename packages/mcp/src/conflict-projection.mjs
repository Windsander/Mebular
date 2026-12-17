// C2.2 Capability 侧 FactIndexConflictProvider + read-path 服务包装。
//
// 权限/一致性：
// - 只读 FactIndex（必须 ready 且 builtStorageEpoch 与 beginConsistentRead frozenEpoch/end currentEpoch 一致）；
// - 逐个 side 校验 allowedDomains + access.canRead(node)，未通过者不进入 sideIds/sides/sideNodes/sideCount/conflictId；
// - 单组最多 64 sides（>64 truncated:true + sideCount）；
// - marker 只读 enrichment（缺失默认 pending）；
// - 不写任何数据；不 import planner。

import { domainOfNamespace, isLegacyFreeformNoteNode } from '@mebular/core';
import {
  conflictFactTriple,
  factConflictIdFor,
  factConflictKeyHash,
  projectFactValue,
} from './fact-resolve.mjs';

const MAX_SIDES_PER_GROUP = 64;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isInternalNode(node) {
  if (!node) return false;
  if (node.metadata?.internal === true) return true;
  const namespace = node.namespace;
  return typeof namespace === 'string' && namespace.startsWith('__') && namespace !== '__policy__';
}

function activeFactEntry(entry, now) {
  return entry && entry.lifecycleState === 'active'
    && (typeof entry.validTo === 'number' ? entry.validTo : 9999999999999) > now;
}

function nodeReadable(node, domain, allowedDomains, access) {
  if (!node) return false;
  if (node.type !== 'fact' && node.type !== 'preference') return false;
  if (typeof node.deletedAt === 'number') return false;
  if (isInternalNode(node)) return false;
  if (!allowedDomains.has(domain)) return false;
  if (domain.startsWith('__')) return false;
  try {
    return access.canRead(node) === true;
  } catch {
    return false;
  }
}

function activeReadableNode(node, domain, access, allowedDomains, now) {
  if (!nodeReadable(node, domain, allowedDomains, access)) return false;
  const metadata = isPlainObject(node.metadata) ? node.metadata : {};
  if (typeof metadata.lifecycleState === 'string' && metadata.lifecycleState !== 'active') return false;
  if (typeof metadata.supersededBy === 'string' || typeof metadata.retiredAt === 'number') return false;
  const validTo = typeof node.validTo === 'number' ? node.validTo : 9999999999999;
  return validTo > now;
}

export class FactIndexConflictProvider {
  constructor(options = {}) {
    this.kind = 'fact-index';
    this.storage = options.storage ?? null;
    this.getStorage = options.getStorage ?? (() => options.storage ?? null);
    this.factIndex = options.factIndex;
    this.registry = options.registry;
    this.markerReader = options.markerReader ?? (async () => null);
    this.now = options.now ?? (() => Date.now());
    this.userId = options.userId ?? 'user';
    this.ensureFresh = options.ensureFresh ?? ((opts) => this.factIndex.ensureFresh(opts));
  }

  #resolveUserId() {
    if (typeof this.userId === 'function') {
      try {
        const value = this.userId();
        if (typeof value === 'string' && value.length > 0) return value;
      } catch { /* fallback */ }
      return 'user';
    }
    return typeof this.userId === 'string' && this.userId.length > 0 ? this.userId : 'user';
  }

  async #markerState(conflictId) {
    try {
      const marker = await this.markerReader(conflictId);
      return marker && marker.version === 1 && marker.conflictId === conflictId
        && marker.state === 'conflict_terminal'
        ? 'terminal'
        : 'pending';
    } catch {
      return 'pending';
    }
  }

  async #evaluateKeys(keys, { domains, access, deadlineAt }) {
    if (this.registry?.registryError) {
      return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
    }
    const allowedDomains = access?.allowedDomains;
    if (!allowedDomains || typeof allowedDomains.has !== 'function' || typeof access?.canRead !== 'function') {
      return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
    }
    const effectiveUserId = this.#resolveUserId();
    const domainFilter = domains && domains.length > 0 ? new Set(domains) : null;
    const filteredKeys = [];
    const seen = new Set();
    for (const key of keys ?? []) {
      if (!key || typeof key !== 'object') continue;
      const { domain, subject, predicate } = key;
      if (typeof domain !== 'string' || typeof subject !== 'string' || typeof predicate !== 'string') continue;
      if (!allowedDomains.has(domain)) continue;
      if (domainFilter && !domainFilter.has(domain)) continue;
      const signature = `${domain}\u0000${subject}\u0000${predicate}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      filteredKeys.push({ domain, subject, predicate });
    }
    if (filteredKeys.length === 0) {
      return { state: 'ready', groups: [], sideNodes: {}, retryable: false };
    }

    let lastState = 'stale';
    let lastRetryable = true;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let view = null;
      let ended = false;
      try {
        if (this.now() > deadlineAt) {
          return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
        }
        const storage = this.getStorage?.();
        if (!storage || typeof storage.beginConsistentRead !== 'function') {
          return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
        }
        view = await storage.beginConsistentRead();
        const viewEpoch = view.frozenEpoch;
        if (this.factIndex.state !== 'ready' || this.factIndex.builtStorageEpoch !== viewEpoch) {
          await view.end().catch(() => undefined);
          ended = true;
          view = null;
          if (attempt === 0) {
            const fresh = await this.ensureFresh({ expectedEpoch: viewEpoch, deadlineAt });
            if (fresh?.ok && this.now() < deadlineAt) continue;
            if (fresh?.state === 'oversized' || fresh?.state === 'failed') {
              return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
            }
          }
          return { state: 'stale', groups: [], sideNodes: {}, retryable: true };
        }
        const evaluatedAt = this.now();
        const groups = [];
        const sideNodes = {};
        const warnings = new Set();
        for (const key of filteredKeys) {
          if (this.now() > deadlineAt) {
            await view.end().catch(() => undefined);
            ended = true;
            view = null;
            return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
          }
          const entries = this.factIndex.lookup(key.domain, key.subject, key.predicate)
            .filter((entry) => activeFactEntry(entry, evaluatedAt));
          const cardinalityInfo = this.registry?.lookup
            ? this.registry.lookup(key.domain, key.predicate)
            : { cardinality: 'unknown', source: 'fallback' };
          const cardinality = cardinalityInfo.cardinality ?? 'unknown';
          if (entries.length === 0) continue;
          const readable = [];
          for (const entry of entries) {
            const node = await view.getNode(entry.nodeId);
            if (!node) continue;
            const nodeDomain = domainOfNamespace(node.namespace);
            if (nodeDomain !== key.domain) continue;
            if (!activeReadableNode(node, key.domain, access, allowedDomains, evaluatedAt)) continue;
            const triple = conflictFactTriple(node.content);
            if (!triple) continue;
            // legacy 公开自由文本 note 永不成组（与 Conservative/FactRuntime 同一共享判定）。
            if (isLegacyFreeformNoteNode(node, triple, effectiveUserId)) continue;
            readable.push({ entry, node, triple });
          }
          const sorted = readable.sort((a, b) => (a.entry.nodeId < b.entry.nodeId ? -1 : a.entry.nodeId > b.entry.nodeId ? 1 : 0));
          const distinctObjects = new Set(sorted.map((item) => item.entry.objectKey));
          if (distinctObjects.size > 1 && cardinality === 'unknown') {
            warnings.add('cardinality_unknown');
          }
          if (!(distinctObjects.size > 1 && cardinality === 'functional')) continue;
          const allIds = sorted.map((item) => item.entry.nodeId).sort();
          const keyHash = factConflictKeyHash(key.domain, key.subject, key.predicate);
          const conflictId = factConflictIdFor(keyHash, allIds);
          const shown = allIds.slice(0, MAX_SIDES_PER_GROUP);
          const sides = {};
          for (const item of sorted) {
            if (!shown.includes(item.entry.nodeId)) continue;
            const value = projectFactValue(item.entry, item.node, { userId: effectiveUserId });
            sides[item.entry.nodeId] = {
              subject: value.subject,
              predicate: value.predicate,
              object: value.object,
              nodeId: value.nodeId,
              provenance: value.provenance,
              validFrom: value.validFrom,
              ...(value.validTo !== null ? { validTo: value.validTo } : {}),
              lifecycleState: value.lifecycleState,
            };
            if (!sideNodes[item.entry.nodeId]) sideNodes[item.entry.nodeId] = item.node;
          }
          const markerState = await this.#markerState(conflictId);
          groups.push({
            conflictId,
            keyHash,
            domain: key.domain,
            state: markerState,
            cardinality,
            sideIds: shown,
            sideCount: allIds.length,
            truncated: allIds.length > shown.length,
            sides,
          });
          warnings.add('conflict_unresolved');
          if (markerState === 'terminal') warnings.add('conflict_terminal');
        }
        const end = await view.end();
        ended = true;
        view = null;
        const consistent = Boolean(end)
          && end.consistent === true
          && end.epoch === viewEpoch
          && end.epoch === this.factIndex.builtStorageEpoch;
        if (!consistent) {
          this.factIndex.invalidate('query_epoch_mismatch');
          lastState = 'stale';
          lastRetryable = true;
          if (attempt === 0 && this.now() < deadlineAt) continue;
          return { state: 'stale', groups: [], sideNodes: {}, retryable: true };
        }
        groups.sort((a, b) => a.keyHash.localeCompare(b.keyHash) || a.conflictId.localeCompare(b.conflictId));
        return {
          state: 'ready',
          groups,
          sideNodes,
          retryable: false,
          ...(warnings.size > 0 ? { warnings: [...warnings] } : {}),
        };
      } catch {
        if (view && !ended) await view.end().catch(() => undefined);
        lastState = 'unavailable';
        lastRetryable = attempt === 0;
        if (attempt === 0 && this.now() < deadlineAt) continue;
        return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
      }
    }
    return { state: lastState, groups: [], sideNodes: {}, retryable: lastRetryable };
  }

  async findGroupsForCandidateNodes(input) {
    const keys = [];
    const seen = new Set();
    const allowedDomains = input.access?.allowedDomains;
    const domainFilter = input.domains?.length ? new Set(input.domains) : null;
    const now = this.now();
    for (const node of input.candidates ?? []) {
      if (!node || (node.type !== 'fact' && node.type !== 'preference')) continue;
      if (typeof node.deletedAt === 'number' || isInternalNode(node)) continue;
      const domain = domainOfNamespace(node.namespace);
      if (domain.startsWith('__')) continue;
      if (!allowedDomains || !allowedDomains.has(domain)) continue;
      if (domainFilter && !domainFilter.has(domain)) continue;
      if (!activeReadableNode(node, domain, input.access, allowedDomains, now)) continue;
      const triple = conflictFactTriple(node.content);
      if (!triple) continue;
      const signature = `${domain}\u0000${triple.subject}\u0000${triple.predicate}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      keys.push({ domain, subject: triple.subject, predicate: triple.predicate });
    }
    return this.#evaluateKeys(keys, {
      domains: input.domains,
      access: input.access,
      deadlineAt: input.deadlineAt,
    });
  }

  async forKeys(input) {
    return this.#evaluateKeys(input.keys, {
      domains: input.domains,
      access: input.access,
      deadlineAt: input.deadlineAt,
    });
  }
}

function domainsOfReadOptions(method, options) {
  if (!isPlainObject(options)) return [];
  const raw = method === 'query' || method === 'search'
    ? (options.filters?.namespace ?? options.domains)
    : options.domains;
  if (typeof raw === 'string' && raw.length > 0) return [raw];
  if (Array.isArray(raw)) return raw.filter((value) => typeof value === 'string' && value.length > 0);
  return [];
}

export function createConflictAccessForDomains(domains) {
  const allowedDomains = new Set(Array.isArray(domains) ? domains : []);
  return {
    allowedDomains,
    canRead(node) {
      if (!node) return false;
      if (isInternalNode(node)) return false;
      const domain = domainOfNamespace(node.namespace);
      if (!allowedDomains.has(domain)) return false;
      return !domain.startsWith('__');
    },
  };
}

/**
 * 为 capability handler 的 service() 提供只读包装：
 * - 读路径附 conflictProvider/conflictAccess/conflictDeadlineAt；
 * - 其余方法与属性透明委托给原 service（绑定 this）。
 */
export function instrumentMemoryService(service, provider, { now = () => Date.now() } = {}) {
  if (!service || !provider) return service;
  const cache = instrumentMemoryService._cache ?? (instrumentMemoryService._cache = new WeakMap());
  if (cache.has(service)) return cache.get(service);
  const readMethods = new Set(['query', 'search', 'graph', 'profile', 'history']);
  const proxy = new Proxy(service, {
    get(target, prop) {
      if (typeof prop === 'string' && readMethods.has(prop) && typeof target[prop] === 'function') {
        return (...args) => {
          const optionIndex = prop === 'graph' ? 1 : 0;
          const options = isPlainObject(args[optionIndex]) ? args[optionIndex] : {};
          const access = options.conflictAccess
            ?? createConflictAccessForDomains(domainsOfReadOptions(prop, options));
          const next = {
            ...options,
            conflictProvider: options.conflictProvider ?? provider,
            conflictAccess: access,
            conflictDeadlineAt: options.conflictDeadlineAt ?? (now() + 500),
          };
          if (prop === 'graph') {
            return target.graph(args[0], next, ...args.slice(2));
          }
          return target[prop](next, ...args.slice(1));
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  cache.set(service, proxy);
  return proxy;
}
