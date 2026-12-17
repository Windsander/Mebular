// C2.2 FactIndex：capability 进程内派生缓存（非权威、可重建、绝不写盘/L2）。
//
// 一致性契约（§5.1 / §7.1）：
// - 唯一数据源是 storage.beginConsistentRead() durable 快照；
// - 构建分页读取（每页 1000）并让出事件循环；
// - 仅当 end() 使用独立新连接/新快照返回 consistent===true 且 epoch===snapshotEpoch 才安装；
// - 不使用 getCommittedWriteEpoch() 判定，不先读 epoch 再另读；
// - 内部只保存 FactEntry 必要字段，硬上限 250k entries；超限 oversized 不继续增长内存。

import { createHash } from 'node:crypto';
import { domainOfNamespace, isLegacyFreeformNoteEnvelopeCandidate } from '@mebular/core';

export const FACT_INDEX_MAX_ENTRIES = 250_000;
export const FACT_INDEX_PAGE_SIZE = 1000;
export const FACT_INDEX_STATES = Object.freeze([
  'empty', 'building', 'ready', 'stale', 'oversized', 'failed',
]);
const OPEN_VALID_TO = 9999999999999;

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function factIndexKeyHash(domain, subjectKey, predicateKey) {
  return sha256Hex(`${domain}\u0000${subjectKey}\u0000${predicateKey}`);
}

export function factIndexObjectHash(objectKey) {
  return sha256Hex(`object\u0000${objectKey}`);
}

/** 与 capability factTriple 相同语义：兼容 entity/preferenceType/value。 */
export function factTripleOf(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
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

export function factLifecycleStateOf(metadata) {
  if (!metadata || typeof metadata !== 'object') return 'active';
  const explicit = metadata.lifecycleState;
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  if (typeof metadata.retiredAt === 'number') return 'retired';
  if (typeof metadata.supersededBy === 'string') return 'superseded';
  return 'active';
}

function isExcludedFactNode(node) {
  if (!node || typeof node !== 'object') return true;
  if (node.type !== 'fact' && node.type !== 'preference') return true;
  if (typeof node.deletedAt === 'number') return true;
  const metadata = node.metadata;
  if (metadata && typeof metadata === 'object' && metadata.internal === true) return true;
  const domain = domainOfNamespace(node.namespace);
  if (domain.startsWith('__')) return true;
  return false;
}

function normalizeValidTo(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : OPEN_VALID_TO;
}

function normalizeValidFrom(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export class FactIndex {
  constructor(options = {}) {
    this.storage = options.storage ?? null;
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? FACT_INDEX_MAX_ENTRIES));
    this.pageSize = Math.max(1, Math.trunc(options.pageSize ?? FACT_INDEX_PAGE_SIZE));
    this.yieldFn = options.yieldFn ?? (() => new Promise((resolve) => { setImmediate(resolve); }));
    this.version = 0;
    this.builtStorageEpoch = 0;
    this.state = 'empty';
    this.byDomainKey = new Map();
    this.byNodeId = new Map();
    this.lastReason = null;
    this.lastError = null;
    this.builtAt = null;
    this.generation = 0;
    this.buildSequence = 0;
    this.buildingPromise = null;
  }

  #clearMaps() {
    this.byDomainKey = new Map();
    this.byNodeId = new Map();
  }

  stats() {
    return {
      version: this.version,
      state: this.state,
      builtStorageEpoch: this.builtStorageEpoch,
      entries: this.byNodeId.size,
      domains: this.byDomainKey.size,
      maxEntries: this.maxEntries,
      pageSize: this.pageSize,
      building: this.buildingPromise !== null,
      ...(this.lastReason !== null ? { reason: this.lastReason } : {}),
      ...(this.builtAt !== null ? { builtAt: this.builtAt } : {}),
    };
  }

  lookup(domain, subjectKey, predicateKey) {
    const domainMap = this.byDomainKey.get(domain);
    if (!domainMap) return [];
    const bucket = domainMap.get(`${subjectKey}\u0000${predicateKey}`);
    if (!bucket || bucket.length === 0) return [];
    return bucket.slice();
  }

  lookupExact(domain, subjectKey, predicateKey, objectKey) {
    return this.lookup(domain, subjectKey, predicateKey)
      .filter((entry) => entry.objectKey === objectKey);
  }

  byNode(nodeId) {
    const info = this.byNodeId.get(nodeId);
    return info ? { ...info } : null;
  }

  /** 只读遍历全部条目（发现/诊断/测试用）。 */
  *entries() {
    for (const domainMap of this.byDomainKey.values()) {
      for (const bucket of domainMap.values()) {
        for (const entry of bucket) yield entry;
      }
    }
  }

  /**
   * 按 registry 当前 lookup 分组（不缓存 cardinality）：
   * 返回确定性结构；不修改索引。
   */
  conflictsFor(domain, subjectKey, predicateKey, registry) {
    const entries = this.lookup(domain, subjectKey, predicateKey);
    const cardinalityInfo = registry && typeof registry.lookup === 'function'
      ? registry.lookup(domain, predicateKey)
      : { cardinality: 'unknown', source: 'fallback', version: 0 };
    const cardinality = cardinalityInfo.cardinality ?? 'unknown';
    const objectKeys = [];
    for (const entry of entries) {
      if (!objectKeys.includes(entry.objectKey)) objectKeys.push(entry.objectKey);
    }
    const sideIds = entries.map((entry) => entry.nodeId).sort();
    return {
      domain,
      subjectKey,
      predicateKey,
      cardinality,
      cardinalityInfo,
      entries,
      sideIds,
      distinctObjects: objectKeys,
      isConflict: cardinality === 'functional' && objectKeys.length > 1,
      isMultiple: (cardinality === 'multi' || cardinality === 'unknown') && objectKeys.length > 1,
      objectCount: objectKeys.length,
      duplicateCount: entries.length - objectKeys.length,
    };
  }

  invalidate(reason = 'invalidate') {
    this.generation += 1;
    if (this.state !== 'building') {
      this.state = 'stale';
    }
    this.lastReason = typeof reason === 'string' ? reason : 'invalidate';
    this.version += 1;
    return this.stats();
  }

  /**
   * 单飞重建。永不抛出（返回 {ok,state,reason,...}），不写任何磁盘/L2。
   */
  rebuild() {
    if (this.buildingPromise) return this.buildingPromise;
    if (!this.storage || typeof this.storage.beginConsistentRead !== 'function') {
      this.state = 'failed';
      this.lastReason = 'authority_unavailable';
      this.lastError = 'authority_unavailable';
      this.version += 1;
      return Promise.resolve({ ok: false, state: 'failed', reason: 'authority_unavailable' });
    }
    const generationAtStart = this.generation;
    const buildSeq = ++this.buildSequence;
    this.state = 'building';
    this.lastReason = null;
    this.lastError = null;
    const run = async () => {
      let view = null;
      let viewEnded = false;
      const closeView = async () => {
        if (view && !viewEnded) {
          viewEnded = true;
          await view.end().catch(() => undefined);
        }
      };
      try {
        view = await this.storage.beginConsistentRead();
        if (!view || typeof view.frozenEpoch !== 'number') {
          await closeView();
          if (this.buildSequence === buildSeq) {
            this.state = 'failed';
            this.lastReason = 'authority_unavailable';
            this.lastError = 'authority_unavailable';
            this.version += 1;
          }
          return { ok: false, state: 'failed', reason: 'authority_unavailable' };
        }
        const snapshotEpoch = view.frozenEpoch;
        const localByDomain = new Map();
        const localByNode = new Map();
        let count = 0;
        let oversized = false;
        let offset = 0;
        for (;;) {
          const page = await view.listNodes({ limit: this.pageSize, offset });
          if (!Array.isArray(page)) {
            await closeView();
            this.state = 'failed';
            this.lastReason = 'scan_failed';
            this.lastError = 'scan_failed';
            this.version += 1;
            return { ok: false, state: 'failed', reason: 'failed' };
          }
          if (page.length === 0) break;
          for (const node of page) {
            if (isExcludedFactNode(node)) continue;
            const triple = factTripleOf(node.content);
            if (!triple) continue;
            if (count >= this.maxEntries) {
              oversized = true;
              break;
            }
            const domain = domainOfNamespace(node.namespace);
            const subjectKey = triple.subject;
            const predicateKey = triple.predicate;
            const objectKey = triple.object;
            const legacyFreeformNoteCandidate = isLegacyFreeformNoteEnvelopeCandidate({
              nodeType: node.type,
              predicate: triple.predicate,
              subject: triple.subject,
              object: triple.object,
              tags: node.tags,
              metadata: node.metadata ?? null,
            });
            const entry = {
              nodeId: node.id,
              domain,
              subject: triple.subject,
              predicate: triple.predicate,
              object: triple.object,
              subjectKey,
              predicateKey,
              objectKey,
              objectHash: factIndexObjectHash(objectKey),
              validFrom: normalizeValidFrom(node.validFrom),
              validTo: normalizeValidTo(node.validTo),
              lifecycleState: factLifecycleStateOf(node.metadata),
              updatedAt: typeof node.updatedAt === 'number' ? node.updatedAt
                : typeof node.createdAt === 'number' ? node.createdAt : 0,
              sourceEpoch: snapshotEpoch,
              legacyFreeformNoteCandidate,
            };
            let domainMap = localByDomain.get(domain);
            if (!domainMap) {
              domainMap = new Map();
              localByDomain.set(domain, domainMap);
            }
            const bucketKey = `${subjectKey}\u0000${predicateKey}`;
            let bucket = domainMap.get(bucketKey);
            if (!bucket) {
              bucket = [];
              domainMap.set(bucketKey, bucket);
            }
            bucket.push(entry);
            localByNode.set(entry.nodeId, {
              domain,
              subjectKey,
              predicateKey,
              objectKey,
              objectHash: entry.objectHash,
              nodeId: entry.nodeId,
            });
            count += 1;
          }
          if (oversized) break;
          if (page.length < this.pageSize) break;
          offset += page.length;
          await this.yieldFn();
        }
        if (oversized) {
          await closeView();
          if (this.buildSequence !== buildSeq) {
            return { ok: false, state: 'stale', reason: 'invalidated' };
          }
          if (this.generation === generationAtStart) {
            this.#clearMaps();
            this.state = 'oversized';
            this.builtStorageEpoch = snapshotEpoch;
            this.lastReason = 'index_oversized';
            this.builtAt = this.now();
            this.version += 1;
          } else {
            this.state = 'stale';
            this.lastReason = 'invalidated';
          }
          return { ok: false, state: this.state, reason: 'index_oversized', builtStorageEpoch: snapshotEpoch, entries: 0 };
        }
        const end = await view.end();
        viewEnded = true;
        const consistent = Boolean(end)
          && end.consistent === true
          && typeof end.epoch === 'number'
          && end.epoch === snapshotEpoch;
        if (!consistent) {
          if (this.buildSequence === buildSeq && this.generation === generationAtStart) {
            this.state = 'stale';
            this.lastReason = 'epoch_changed';
            this.version += 1;
          }
          return { ok: false, state: this.state === 'building' ? 'stale' : this.state, reason: 'epoch_changed' };
        }
        if (this.generation !== generationAtStart) {
          this.state = 'stale';
          this.lastReason = 'invalidated';
          this.version += 1;
          return { ok: false, state: 'stale', reason: 'invalidated' };
        }
        for (const domainMap of localByDomain.values()) {
          for (const bucket of domainMap.values()) {
            bucket.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
          }
        }
        this.byDomainKey = localByDomain;
        this.byNodeId = localByNode;
        this.state = 'ready';
        this.builtStorageEpoch = snapshotEpoch;
        this.builtAt = this.now();
        this.lastReason = null;
        this.lastError = null;
        this.version += 1;
        return {
          ok: true,
          state: 'ready',
          builtStorageEpoch: snapshotEpoch,
          entries: count,
          version: this.version,
        };
      } catch {
        await closeView();
        if (this.buildSequence === buildSeq && this.generation === generationAtStart) {
          this.state = 'failed';
          this.lastReason = 'authority_unavailable';
          this.lastError = 'authority_unavailable';
          this.version += 1;
        }
        return { ok: false, state: this.state, reason: 'failed' };
      }
    };
    let promise;
    promise = run().finally(() => {
      if (this.buildingPromise === promise) this.buildingPromise = null;
    });
    this.buildingPromise = promise;
    return promise;
  }

  async #waitForBuilding(deadlineAt) {
    const pending = this.buildingPromise;
    if (!pending) return;
    if (deadlineAt === undefined || deadlineAt === null) {
      await pending;
      return;
    }
    const remaining = deadlineAt - this.now();
    if (!(remaining > 0)) return;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, remaining);
      timer.unref?.();
      pending.then(finish, finish);
    });
  }

  /**
   * 确保索引 ready 且与 expectedEpoch（若提供）一致；必要时触发单飞重建并在 deadline 内等待。
   * 返回 {ok, state, reason?, builtStorageEpoch, entries?}；不抛错。
   */
  async ensureFresh({ expectedEpoch, deadlineAt } = {}) {
    const atStart = this.now();
    const deadlinePassed = typeof deadlineAt === 'number' && !(deadlineAt > atStart);
    if (this.state === 'ready'
      && (expectedEpoch === undefined || this.builtStorageEpoch === expectedEpoch)) {
      return {
        ok: true, state: 'ready', builtStorageEpoch: this.builtStorageEpoch, entries: this.byNodeId.size,
      };
    }
    if (this.state === 'oversized') {
      return { ok: false, state: 'oversized', reason: 'index_oversized', builtStorageEpoch: this.builtStorageEpoch };
    }
    if (!(this.state === 'building')) {
      void this.rebuild();
    }
    await this.#waitForBuilding(deadlineAt);
    if (this.state === 'ready') {
      if (expectedEpoch === undefined || this.builtStorageEpoch === expectedEpoch) {
        return {
          ok: true, state: 'ready', builtStorageEpoch: this.builtStorageEpoch, entries: this.byNodeId.size,
        };
      }
      return {
        ok: false, state: 'ready', reason: 'index_stale', builtStorageEpoch: this.builtStorageEpoch,
      };
    }
    if (this.state === 'building') {
      return {
        ok: false,
        state: 'building',
        reason: deadlinePassed ? 'index_building' : 'index_building',
        builtStorageEpoch: this.builtStorageEpoch,
      };
    }
    if (this.state === 'oversized') {
      return { ok: false, state: 'oversized', reason: 'index_oversized', builtStorageEpoch: this.builtStorageEpoch };
    }
    if (this.state === 'failed') {
      return { ok: false, state: 'failed', reason: 'authority_unavailable', builtStorageEpoch: this.builtStorageEpoch };
    }
    return {
      ok: false,
      state: this.state,
      reason: this.lastReason === 'invalidated' ? 'index_stale' : (this.lastReason ?? 'index_stale'),
      builtStorageEpoch: this.builtStorageEpoch,
    };
  }

  reset() {
    this.#clearMaps();
    this.state = 'empty';
    this.builtStorageEpoch = 0;
    this.lastReason = null;
    this.lastError = null;
    this.builtAt = null;
    this.generation += 1;
    this.version += 1;
  }
}

export function createFactIndex(options) {
  return new FactIndex(options);
}
