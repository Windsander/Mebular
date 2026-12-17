// C2.2 FactIndex（内存派生、确定性、可重建、epoch 一致性、硬上限、不写盘）。
import { describe, it, expect } from '@jest/globals';
import {
  FACT_INDEX_MAX_ENTRIES,
  FactIndex,
  factIndexKeyHash,
  factTripleOf,
} from '../../packages/mcp/src/fact-index.mjs';
import { createPredicateCardinalityRegistry } from '../../packages/mcp/src/predicate-cardinality.mjs';

const NOW = 1_000_000;

function node(id, type, content, extra = {}) {
  return {
    id,
    type,
    content,
    createdBy: 'device-test',
    signature: '',
    createdAt: NOW - 1000,
    updatedAt: NOW - 500,
    validFrom: NOW - 1000,
    validTo: 9_999_999_999_999,
    namespace: 'default',
    tags: [],
    ...extra,
  };
}

function fakeStorage(initialNodes, opts = {}) {
  let nodes = [...initialNodes];
  let epoch = opts.epoch ?? 3;
  let beginCalls = 0;
  let listCalls = 0;
  let endCalls = 0;
  return {
    get beginCalls() { return beginCalls; },
    get listCalls() { return listCalls; },
    get endCalls() { return endCalls; },
    setNodes(next) { nodes = [...next]; },
    setEpoch(next) { epoch = next; },
    async beginConsistentRead() {
      beginCalls += 1;
      if (opts.throwBegin) throw new Error('authority down');
      const frozenEpoch = epoch;
      const snapshot = [...nodes];
      const currentAtBegin = opts.currentEpochAtEnd;
      return {
        frozenEpoch,
        async getNode(id) { return snapshot.find((n) => n.id === id) ?? null; },
        async listNodes(filter = {}) {
          listCalls += 1;
          const offset = filter.offset ?? 0;
          const limit = filter.limit ?? snapshot.length;
          return snapshot.slice(offset, offset + limit);
        },
        async listEdges() { return []; },
        async getEdge() { return null; },
        async listEvents() { return []; },
        async getEvent() { return null; },
        async getStorageMeta() { return {}; },
        async end() {
          endCalls += 1;
          if (opts.inconsistent) return { epoch: frozenEpoch + 1, consistent: false };
          const current = typeof currentAtBegin === 'function' ? currentAtBegin() : epoch;
          return { epoch: current, consistent: frozenEpoch === current };
        },
      };
    },
  };
}

describe('C2.2 FactIndex', () => {
  it('三元组语义兼容 entity/preferenceType/value；仅索引 fact/preference 且排除 deleted/internal/__* 域/非三元组节点', async () => {
    expect(factTripleOf({ entity: 'proj', preferenceType: 'theme', value: 'dark' })).toEqual({
      subject: 'proj', predicate: 'theme', object: 'dark',
    });
    const nodes = [
      node('n_fact', 'fact', { subject: 'proj', predicate: 'timezone', object: 'UTC' }, { metadata: { provenance: { source: 'runtime' } } }),
      node('n_pref', 'preference', { entity: 'user', preferenceType: 'theme', value: 'dark' }),
      node('n_deleted', 'fact', { subject: 'proj', predicate: 'timezone', object: 'DEL' }, { deletedAt: NOW }),
      node('n_internal', 'fact', { subject: 'proj', predicate: 'timezone', object: 'INT' }, { metadata: { internal: true } }),
      node('n_policy', 'fact', { subject: 'proj', predicate: 'timezone', object: 'POL' }, { namespace: '__policy__' }),
      node('n_entity', 'entity', { entityType: 'project', name: 'proj' }),
      node('n_notriple', 'fact', { content: 'legacy free text' }),
      node('n_retired', 'fact', { subject: 'proj', predicate: 'timezone', object: 'OLD' }, { metadata: { lifecycleState: 'retired' } }),
      node('n_expired', 'fact', { subject: 'proj', predicate: 'timezone', object: 'EXP' }, { validTo: NOW - 1 }),
    ];
    const index = new FactIndex({ storage: fakeStorage(nodes), now: () => NOW, pageSize: 2 });
    const rebuilt = await index.rebuild();
    expect(rebuilt).toMatchObject({ ok: true, state: 'ready', builtStorageEpoch: 3, entries: 4 });
    expect(index.state).toBe('ready');
    expect(index.builtStorageEpoch).toBe(3);
    expect(index.stats()).toMatchObject({
      state: 'ready', builtStorageEpoch: 3, entries: 4, domains: 1,
      maxEntries: FACT_INDEX_MAX_ENTRIES,
    });
    const bucket = index.lookup('default', 'proj', 'timezone');
    expect(bucket.map((entry) => entry.object)).toEqual(['EXP', 'UTC', 'OLD']);
    expect(bucket[1]).toMatchObject({
      nodeId: 'n_fact', domain: 'default', subject: 'proj', predicate: 'timezone', object: 'UTC',
      subjectKey: 'proj', predicateKey: 'timezone', objectKey: 'UTC',
      lifecycleState: 'active', sourceEpoch: 3,
    });
    expect(bucket[1].objectHash).toMatch(/^[0-9a-f]{64}$/);
    expect(bucket[2].lifecycleState).toBe('retired');
    expect(index.lookupExact('default', 'proj', 'timezone', 'UTC')).toHaveLength(1);
    expect(index.lookup('default', 'proj', 'timezone').length).toBe(3);
    expect(index.lookup('default', 'proj', 'theme')).toHaveLength(0);
    expect(index.byNode('n_pref')).toMatchObject({
      domain: 'default', subjectKey: 'user', predicateKey: 'theme', objectKey: 'dark', nodeId: 'n_pref',
    });
    expect(index.byNode('n_deleted')).toBeNull();
    // 返回副本，不暴露内部数组
    const copy = index.lookup('default', 'proj', 'timezone');
    copy.pop();
    expect(index.lookup('default', 'proj', 'timezone')).toHaveLength(3);
    expect(index.byDomainKey.get('default').get('proj\u0000timezone')).toHaveLength(3);
    expect(index.byDomainKey.get('default').get('user\u0000theme')).toHaveLength(1);
    expect(factIndexKeyHash('default', 'proj', 'timezone')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('按页读取并在页间让出事件循环；单飞 rebuild；invalidate 后 ensureFresh 触发重建并安装新 epoch', async () => {
    const nodes = Array.from({ length: 7 }, (_, i) => node(`n_${i}`, 'fact', { subject: 's', predicate: 'p', object: `o${i}` }));
    const storage = fakeStorage(nodes);
    let yields = 0;
    const index = new FactIndex({
      storage,
      now: () => NOW,
      pageSize: 2,
      yieldFn: async () => { yields += 1; },
    });
    const [first, second] = await Promise.all([index.rebuild(), index.rebuild()]);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(storage.beginCalls).toBe(1);
    expect(yields).toBeGreaterThanOrEqual(3);
    expect(storage.endCalls).toBe(1);
    expect(index.ensureFresh({ expectedEpoch: 3, deadlineAt: NOW + 50 })).resolves.toMatchObject({ ok: true });
    index.invalidate('write');
    expect(index.state).toBe('stale');
    expect(index.stats().reason).toBe('write');
    // 外部写入推进 epoch -> 重建安装新数据/epoch
    storage.setNodes([...nodes, node('n_new', 'fact', { subject: 's', predicate: 'p', object: 'o_new' })]);
    storage.setEpoch(4);
    const fresh = await index.ensureFresh({ expectedEpoch: 4, deadlineAt: NOW + 50 });
    expect(fresh).toMatchObject({ ok: true, state: 'ready', builtStorageEpoch: 4, entries: 8 });
    expect(index.lookup('default', 's', 'p').map((e) => e.object)).toContain('o_new');
  });

  it('end epoch 不一致/begin 失败：丢弃本次重建绝不安装旧数据；failed 后 ensureFresh deferred', async () => {
    const nodes = [node('n_1', 'fact', { subject: 's', predicate: 'p', object: 'o1' })];
    const inconsistent = new FactIndex({ storage: fakeStorage(nodes, { inconsistent: true }), now: () => NOW });
    const res = await inconsistent.rebuild();
    expect(res).toMatchObject({ ok: false, state: 'stale', reason: 'epoch_changed' });
    expect(inconsistent.state).toBe('stale');
    expect(inconsistent.stats().entries).toBe(0);
    expect(inconsistent.lookup('default', 's', 'p')).toEqual([]);
    const failed = new FactIndex({ storage: fakeStorage(nodes, { throwBegin: true }), now: () => NOW });
    const failedRes = await failed.rebuild();
    expect(failedRes).toMatchObject({ ok: false, state: 'failed' });
    expect(failed.state).toBe('failed');
    const ensured = await failed.ensureFresh({ deadlineAt: NOW + 10 });
    expect(ensured.ok).toBe(false);
    expect(['index_stale', 'authority_unavailable']).toContain(ensured.reason);

    // live write during rebuild（end current epoch 前进）-> 不安装
    let current = 3;
    const live = new FactIndex({
      storage: fakeStorage(nodes, { currentEpochAtEnd: () => current }),
      now: () => NOW,
      pageSize: 1,
      yieldFn: async () => { current = 4; },
    });
    const liveRes = await live.rebuild();
    expect(liveRes.ok).toBe(false);
    expect(live.state).toBe('stale');
    expect(live.stats().entries).toBe(0);
  });

  it('硬上限 maxEntries：超限 state=oversized 不继续增长内存/不保留部分索引；不自动反复重建', async () => {
    const nodes = Array.from({ length: 5 }, (_, i) => node(`n_${i}`, 'fact', { subject: 's', predicate: 'p', object: `o${i}` }));
    const storage = fakeStorage(nodes);
    const index = new FactIndex({ storage, now: () => NOW, maxEntries: 3, pageSize: 2 });
    const res = await index.rebuild();
    expect(res).toMatchObject({ ok: false, state: 'oversized', reason: 'index_oversized', entries: 0 });
    expect(index.state).toBe('oversized');
    expect(index.byDomainKey.size).toBe(0);
    expect(index.byNodeId.size).toBe(0);
    const before = storage.beginCalls;
    const ensured = await index.ensureFresh({ deadlineAt: NOW + 100 });
    expect(ensured).toMatchObject({ ok: false, state: 'oversized', reason: 'index_oversized' });
    expect(storage.beginCalls).toBe(before);
    // 恰好达到上限允许 ready
    const exact = new FactIndex({ storage: fakeStorage(nodes.slice(0, 3)), now: () => NOW, maxEntries: 3 });
    expect(await exact.rebuild()).toMatchObject({ ok: true, state: 'ready', entries: 3 });
  });

  it('conflictsFor 按 registry 当前 lookup：functional 多值 conflict；multi/unknown 多值 multiple；不缓存 cardinality', async () => {
    const nodes = [
      node('n_a', 'fact', { subject: 's', predicate: 'timezone', object: 'UTC' }),
      node('n_b', 'fact', { subject: 's', predicate: 'timezone', object: 'CET' }),
      node('n_c', 'fact', { subject: 's', predicate: 'favoriteFood', object: 'apple' }),
      node('n_d', 'fact', { subject: 's', predicate: 'favoriteFood', object: 'pear' }),
    ];
    const index = new FactIndex({ storage: fakeStorage(nodes), now: () => NOW });
    await index.rebuild();
    const registry = createPredicateCardinalityRegistry({
      config: { memoryRuntime: { factCardinality: { favoriteFood: 'multi' } } },
    });
    const conflict = index.conflictsFor('default', 's', 'timezone', registry);
    expect(conflict).toMatchObject({
      cardinality: 'functional', isConflict: true, isMultiple: false, objectCount: 2,
    });
    expect(conflict.sideIds).toEqual(['n_a', 'n_b']);
    const multi = index.conflictsFor('default', 's', 'favoriteFood', registry);
    expect(multi).toMatchObject({ cardinality: 'multi', isConflict: false, isMultiple: true, objectCount: 2 });
    const unknown = index.conflictsFor('default', 's', 'unregistered', registry);
    expect(unknown).toMatchObject({ cardinality: 'unknown', isConflict: false, isMultiple: false, objectCount: 0 });
    // registry 更新后 lookup 即时生效（索引不缓存 cardinality）
    registry.updateConfig({ config: { memoryRuntime: { factCardinality: { favoriteFood: 'functional' } } } });
    expect(index.conflictsFor('default', 's', 'favoriteFood', registry).isConflict).toBe(true);
  });

  it('完整性扫描失败/无 storage：failed 状态；不进行任何磁盘/L2 写入（FactIndex 无 fs import）', async () => {
    const badStorage = {
      async beginConsistentRead() {
        return {
          frozenEpoch: 1,
          async listNodes() { throw new Error('disk read failed'); },
          async end() { return { epoch: 1, consistent: true }; },
        };
      },
    };
    const index = new FactIndex({ storage: badStorage, now: () => NOW });
    const res = await index.rebuild();
    expect(res).toMatchObject({ ok: false, state: 'failed' });
    expect(index.stats().entries).toBe(0);
    const noStorage = new FactIndex({ now: () => NOW });
    expect(await noStorage.rebuild()).toMatchObject({ ok: false, state: 'failed', reason: 'authority_unavailable' });
  });
});
