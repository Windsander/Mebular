// C2.2 ConflictProjection core：buildConflictUnits 原子组分页 + ConservativeConflictProvider 权限/预算/一致性。
import { describe, it, expect } from '@jest/globals';
import { createHash } from 'node:crypto';
import {
  buildConflictUnits,
  conflictFactTriple,
  conflictIdFor,
  conflictKeyHash,
  ConservativeConflictProvider,
  type ConflictAccess,
  type ConflictGroupView,
  type ConflictProviderResult,
} from '../../src/memory/conflict-projection.js';
import type { Node } from '../../src/types/index.js';

const now = 1_000_000;

function factNode(id: string, domain: string, subject: string, predicate: string, object: string, extra: Record<string, unknown> = {}): Node {
  return {
    id,
    type: 'fact',
    content: { subject, predicate, object },
    createdBy: 'device-test',
    signature: '',
    createdAt: now - 1000,
    updatedAt: now - 1000,
    validFrom: now - 1000,
    validTo: 9_999_999_999_999,
    namespace: domain,
    tags: [],
    metadata: { provenance: { source: 'runtime', writerType: 'user', writerId: 'user' } },
    ...extra,
  } as Node;
}

function groupView(domain: string, subject: string, predicate: string, nodes: Node[], state: 'pending' | 'terminal' = 'pending'): ConflictGroupView {
  const ids = nodes.map((n) => n.id).sort();
  const keyHash = conflictKeyHash(domain, subject, predicate);
  const sides: ConflictGroupView['sides'] = {};
  for (const node of nodes) {
    const triple = conflictFactTriple(node.content)!;
    sides[node.id] = {
      ...triple,
      nodeId: node.id,
      provenance: node.metadata?.provenance ?? { source: 'legacy' },
      validFrom: node.validFrom ?? 0,
      validTo: node.validTo ?? 9_999_999_999_999,
      lifecycleState: 'active',
    };
  }
  return {
    conflictId: conflictIdFor(keyHash, ids),
    keyHash,
    domain,
    state,
    cardinality: 'functional',
    sideIds: ids,
    sideCount: ids.length,
    truncated: ids.length > 64,
    sides,
  };
}

function readyResult(groups: ConflictGroupView[], sideNodes: Record<string, Node>): ConflictProviderResult {
  return { state: 'ready', groups, sideNodes, retryable: false };
}

describe('C2.2 冻结 hash / conflictId 契约（Chief 决策 1/3）', () => {
  it('keyHash=sha256(domain\\0subject\\0predicate)，conflictId=cf_+sha256(keyHash\\0sorted sideIds NUL)[0:32]', () => {
    const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
    const keyHash = conflictKeyHash('default', 'project', 'timezone');
    expect(keyHash).toBe(sha('default\u0000project\u0000timezone'));
    expect(keyHash).toMatch(/^[0-9a-f]{64}$/);
    const conflictId = conflictIdFor(keyHash, ['n_b', 'n_a', 'n_b']);
    expect(conflictId).toBe(`cf_${sha(`${keyHash}\u0000n_a\u0000n_b`).slice(0, 32)}`);
    expect(conflictId).toMatch(/^cf_[0-9a-f]{32}$/);
    // 逐字节精确：不做 trim/NFC/case fold
    expect(conflictKeyHash('default', 'Project', 'timezone')).not.toBe(keyHash);
    expect(conflictKeyHash('default', 'project ', 'timezone')).not.toBe(keyHash);
    expect(conflictKeyHash('user', 'project', 'timezone')).not.toBe(keyHash);
  });
});

describe('C2.2 buildConflictUnits（冲突组原子分页契约）', () => {
  it('冲突组不可拆分：total 计入全部 sides；offset 落组内向下对齐并 warning；组内按 nodeId 排序并附 conflict metadata', () => {
    const normal = factNode('n_a', 'default', 'project', 'note', 'hello');
    const left = factNode('n_c', 'default', 'project', 'timezone', 'UTC');
    const right = factNode('n_b', 'default', 'project', 'timezone', 'Asia/Shanghai');
    const group = groupView('default', 'project', 'timezone', [left, right]);
    const result = readyResult([group], { [left.id]: left, [right.id]: right });
    const records = [normal, left, right];
    const units = buildConflictUnits(records, result, { offset: 2, limit: 10, maxSidesPerGroup: 64 });
    // offset=2 落在 group unit [1,3) 内 -> 对齐到 1；返回 group 两条 + 后续无
    expect(units.total).toBe(3);
    expect(units.offset).toBe(1);
    expect(units.records.map((r) => r.id)).toEqual(['n_b', 'n_c']);
    expect(units.warnings).toContain('offset_adjusted_to_conflict_group');
    expect(units.warnings).toContain('conflict_unresolved');
    expect(units.hasMore).toBe(false);
    expect(units.truncated).toBe(false);
    const annotated = units.records[0] as Node & { conflict?: { conflictId: string; state: string; sideCount: number } };
    expect(annotated.conflict).toMatchObject({
      conflictId: group.conflictId,
      state: 'pending',
      sideCount: 2,
    });
    expect(units.groups.map((g) => g.conflictId)).toEqual([group.conflictId]);
  });

  it('分页填充：下个 group 超过 limit 且当前页已有记录时停止在组前 hasMore=true 不置 truncated；空页遇到超大组整组返回 + warning', () => {
    const before = factNode('n_1', 'default', 'project', 'a', '1');
    const g1 = factNode('n_2', 'default', 'project', 'timezone', 'UTC');
    const g2 = factNode('n_3', 'default', 'project', 'timezone', 'CET');
    const after = factNode('n_4', 'default', 'project', 'b', '2');
    const group = groupView('default', 'project', 'timezone', [g1, g2]);
    const result = readyResult([group], { [g1.id]: g1, [g2.id]: g2 });
    const records = [before, g1, g2, after];
    const page1 = buildConflictUnits(records, result, { offset: 0, limit: 2, maxSidesPerGroup: 64 });
    // unit1 [before] len1; group len2 would exceed limit 2 -> stop before group
    expect(page1.records.map((r) => r.id)).toEqual(['n_1']);
    expect(page1.hasMore).toBe(true);
    expect(page1.truncated).toBe(false);
    expect(page1.total).toBe(4);
    // offset=1 对齐 group 起始；limit=1 小于组长度且当前页空 -> 整组返回 + exceeds warning
    const page2 = buildConflictUnits(records, result, { offset: 2, limit: 1, maxSidesPerGroup: 64 });
    expect(page2.records.map((r) => r.id)).toEqual(['n_2', 'n_3']);
    expect(page2.warnings).toContain('conflict_group_exceeds_limit');
    expect(page2.warnings).toContain('offset_adjusted_to_conflict_group');
    expect(page2.hasMore).toBe(true);
  });

  it('>maxSides 截断：truncated=true + warning conflict_group_truncated；terminal warning；unknown cardinality warning', () => {
    const nodes = Array.from({ length: 70 }, (_, i) => factNode(
      `n_${String(i).padStart(3, '0')}`, 'default', 'project', 'timezone', `obj_${i}`,
    ));
    const group: ConflictGroupView = {
      ...groupView('default', 'project', 'timezone', nodes, 'terminal'),
      cardinality: 'unknown',
    };
    const sideNodes: Record<string, Node> = {};
    for (const node of nodes) sideNodes[node.id] = node;
    const result = readyResult([group], sideNodes);
    const units = buildConflictUnits(nodes as unknown as Node[], result, { offset: 0, limit: 10, maxSidesPerGroup: 64 });
    expect(units.truncated).toBe(true);
    expect(units.records.length).toBe(64);
    expect(units.groups[0]!.sideCount).toBe(70);
    expect(units.groups[0]!.truncated).toBe(true);
    expect(units.warnings).toEqual(expect.arrayContaining([
      'conflict_group_truncated', 'conflict_unresolved', 'conflict_terminal', 'cardinality_unknown',
    ]));
  });

  it('provider stale/unavailable：不做分组，保留原记录 + 稳定 warning，不伪造 conflict 结论', () => {
    const records = [factNode('n_1', 'default', 'project', 'timezone', 'UTC')];
    const stale = buildConflictUnits(records, {
      state: 'stale', groups: [], sideNodes: {}, retryable: true,
    }, { offset: 0, limit: 10, maxSidesPerGroup: 64 });
    expect(stale.records.map((r) => r.id)).toEqual(['n_1']);
    expect(stale.groups).toEqual([]);
    expect(stale.warnings).toEqual(['conflict_projection_stale']);
    const unavailable = buildConflictUnits(records, {
      state: 'unavailable', groups: [], sideNodes: {}, retryable: false,
    }, { offset: 0, limit: 10, maxSidesPerGroup: 64 });
    expect(unavailable.warnings).toEqual(['conflict_projection_unavailable']);
  });
});

function fakeStorage(nodes: Node[], opts: { inconsistent?: boolean; throwBegin?: boolean; onList?: () => void } = {}) {
  let epoch = 7;
  return {
    setEpoch(next: number) { epoch = next; },
    async beginConsistentRead() {
      if (opts.throwBegin) throw new Error('storage unavailable');
      const frozenEpoch = epoch;
      return {
        frozenEpoch,
        async getNode(id: string) { return nodes.find((n) => n.id === id) ?? null; },
        async listNodes(filter?: { limit?: number; offset?: number }) {
          opts.onList?.();
          const offset = filter?.offset ?? 0;
          const limit = filter?.limit ?? nodes.length;
          return nodes.slice(offset, offset + limit);
        },
        async listEdges() { return []; },
        async getEdge() { return null; },
        async listEvents() { return []; },
        async getEvent() { return null; },
        async getStorageMeta() { return {}; },
        async end() {
          if (opts.inconsistent) return { epoch: epoch + 1, consistent: false };
          return { epoch, consistent: frozenEpoch === epoch };
        },
      };
    },
  } as any;
}

function accessFor(domains: string[], deniedIds = new Set<string>()): ConflictAccess {
  const allowedDomains = new Set(domains);
  return {
    allowedDomains,
    canRead(node) {
      if (deniedIds.has(node.id)) return false;
      return allowedDomains.has(node.namespace ?? 'default');
    },
  };
}

describe('C2.2 ConservativeConflictProvider（core 保守 fallback）', () => {
  it('按 (domain,subject,predicate) 分组；>1 个不同 object 视为 conflict group（pending/unknown/cardinality_unknown）；权限过滤 forbidden 域/节点不泄漏', async () => {
    const a = factNode('n_a', 'default', 'project', 'favoriteFood', 'apple');
    const b = factNode('n_b', 'default', 'project', 'favoriteFood', 'banana');
    const denied = factNode('n_denied', 'default', 'project', 'favoriteFood', 'secret');
    const forbiddenDomain = factNode('n_other', 'agent:other', 'project', 'favoriteFood', 'cherry');
    const single = factNode('n_single', 'default', 'project', 'locale', 'zh-CN');
    const retired = factNode('n_retired', 'default', 'project', 'favoriteFood', 'old', {
      metadata: { lifecycleState: 'retired' },
    });
    const storage = fakeStorage([a, b, denied, forbiddenDomain, single, retired]);
    const provider = new ConservativeConflictProvider({ storage, now: () => now });
    const access = accessFor(['default'], new Set(['n_denied']));
    const result = await provider.forKeys({
      keys: [
        { domain: 'default', subject: 'project', predicate: 'favoriteFood' },
        { domain: 'default', subject: 'project', predicate: 'locale' },
        { domain: 'agent:other', subject: 'project', predicate: 'favoriteFood' },
      ],
      domains: ['default'],
      access,
      deadlineAt: now + 200,
    });
    expect(result.state).toBe('ready');
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0]!;
    expect(group).toMatchObject({
      domain: 'default',
      state: 'pending',
      cardinality: 'unknown',
      sideCount: 2,
      truncated: false,
    });
    expect(group.sideIds).toEqual(['n_a', 'n_b']);
    expect(group.sideIds).not.toContain('n_denied');
    expect(group.sideIds).not.toContain('n_other');
    expect(Object.keys(result.sideNodes).sort()).toEqual(['n_a', 'n_b']);
    expect(result.warnings).toContain('cardinality_unknown');
    // candidate nodes 模式：候选只命中一侧也补入另一侧；禁止节点不扩出
    const found = await provider.findGroupsForCandidateNodes({
      candidates: [a],
      domains: ['default'],
      access,
      deadlineAt: now + 200,
    });
    expect(found.state).toBe('ready');
    expect(found.groups[0]!.sideIds).toEqual(['n_a', 'n_b']);
    expect(found.sideNodes.n_b?.id).toBe('n_b');
  });

  it('legacy 自由文本信封排除收窄：仅 marker 或严格历史形状（subject=userId/default/非 preference/无 provenance）排除；结构化 note/preference(note) 仍分组；三条 provider 路径共享判定', async () => {
    const legacyA = factNode('n_legacy_a', 'default', 'user', 'note', 'mcp-smoke-memory');
    const legacyB = factNode('n_legacy_b', 'default', 'user', 'note', 'mcp-gml-lifecycle');
    legacyA.metadata = {};
    legacyB.metadata = {};
    const marked = factNode('n_marked', 'notes', 'user', 'note', 'marked public write');
    marked.metadata = { mebularEnvelope: 'legacy-freeform-note-v1' };
    // 历史非 default namespace 公共 note（无 marker）也应命中 legacy 兼容豁免。
    const oldNsA = factNode('n_old_ns_a', 'notes', 'user', 'note', 'old notes a');
    const oldNsB = factNode('n_old_ns_b', 'notes', 'user', 'note', 'old notes b');
    oldNsA.metadata = {};
    oldNsB.metadata = {};
    // 伪造 marker 的结构化 fact(note)（subject=project）与 preference(note) 仍必须成组。
    const structuredA = factNode('n_struct_a', 'default', 'project', 'note', 'alpha');
    const structuredB = factNode('n_struct_b', 'default', 'project', 'note', 'beta');
    structuredA.metadata = { mebularEnvelope: 'legacy-freeform-note-v1' };
    structuredB.metadata = { mebularEnvelope: 'legacy-freeform-note-v1' };
    const prefA = factNode('n_pref_a', 'default', 'user', 'note', 'dark');
    const prefB = factNode('n_pref_b', 'default', 'user', 'note', 'light');
    prefA.tags = ['preference'];
    prefB.tags = ['preference'];
    prefA.metadata = { mebularEnvelope: 'legacy-freeform-note-v1' };
    prefB.metadata = { mebularEnvelope: 'legacy-freeform-note-v1' };
    const favA = factNode('n_fav_a', 'default', 'project', 'favoriteFood', 'apple');
    const favB = factNode('n_fav_b', 'default', 'project', 'favoriteFood', 'banana');
    const nodes = [legacyA, legacyB, marked, oldNsA, oldNsB, structuredA, structuredB, prefA, prefB, favA, favB];
    const provider = new ConservativeConflictProvider({
      storage: fakeStorage(nodes),
      now: () => now,
    });
    const access = accessFor(['default', 'notes']);
    const result = await provider.forKeys({
      keys: [
        { domain: 'default', subject: 'user', predicate: 'note' },
        { domain: 'notes', subject: 'user', predicate: 'note' },
        { domain: 'default', subject: 'project', predicate: 'note' },
        { domain: 'default', subject: 'project', predicate: 'favoriteFood' },
      ],
      domains: ['default', 'notes'],
      access,
      deadlineAt: now + 200,
    });
    expect(result.state).toBe('ready');
    // structured fact(note)、preference(note) 与 favoriteFood 三组保留；legacy/marked 被排除。
    const byKey = new Map(result.groups.map((group) => [group.keyHash, group]));
    const structuredKey = conflictKeyHash('default', 'project', 'note');
    const prefKey = conflictKeyHash('default', 'user', 'note');
    const favKey = conflictKeyHash('default', 'project', 'favoriteFood');
    expect(byKey.get(structuredKey)?.sideIds).toEqual(['n_struct_a', 'n_struct_b']);
    expect(byKey.get(prefKey)?.sideIds).toEqual(['n_pref_a', 'n_pref_b']);
    expect(byKey.get(favKey)?.sideIds).toEqual(['n_fav_a', 'n_fav_b']);
    expect(byKey.size).toBe(3);
    expect(result.sideNodes).not.toHaveProperty('n_legacy_a');
    expect(result.sideNodes).not.toHaveProperty('n_legacy_b');
    expect(result.sideNodes).not.toHaveProperty('n_marked');
    expect(result.sideNodes).not.toHaveProperty('n_old_ns_a');
    expect(result.sideNodes).not.toHaveProperty('n_old_ns_b');
    expect(Object.keys(result.sideNodes).sort()).toEqual([
      'n_fav_a', 'n_fav_b', 'n_pref_a', 'n_pref_b', 'n_struct_a', 'n_struct_b',
    ]);

    // candidate 模式（findGroupsForCandidateNodes -> scanGroups 同一 helper）：legacy/marked 不产组；
    // 结构化 note 候选只命中一侧也补入另一侧；preference(note) 候选同样成组。
    const legacyCandidates = await provider.findGroupsForCandidateNodes({
      candidates: [legacyA, marked, oldNsA],
      domains: ['default', 'notes'],
      access,
      deadlineAt: now + 200,
    });
    expect(legacyCandidates).toMatchObject({ state: 'ready', groups: [], sideNodes: {} });
    const structuredCandidates = await provider.findGroupsForCandidateNodes({
      candidates: [structuredA],
      domains: ['default'],
      access,
      deadlineAt: now + 200,
    });
    expect(structuredCandidates.state).toBe('ready');
    expect(structuredCandidates.groups).toHaveLength(1);
    expect(structuredCandidates.groups[0]!.keyHash).toBe(structuredKey);
    expect(structuredCandidates.groups[0]!.sideIds).toEqual(['n_struct_a', 'n_struct_b']);
    expect(structuredCandidates.sideNodes.n_struct_b?.id).toBe('n_struct_b');
    const prefCandidates = await provider.findGroupsForCandidateNodes({
      candidates: [prefA],
      domains: ['default'],
      access,
      deadlineAt: now + 200,
    });
    expect(prefCandidates.groups).toHaveLength(1);
    expect(prefCandidates.groups[0]!.sideIds).toEqual(['n_pref_a', 'n_pref_b']);

    // 混合候选：legacy note + favoriteFood 候选只返回 favoriteFood 组，不混入 legacy note。
    const mixed = await provider.findGroupsForCandidateNodes({
      candidates: [legacyA, favA],
      domains: ['default'],
      access,
      deadlineAt: now + 200,
    });
    expect(mixed.state).toBe('ready');
    expect(mixed.groups).toHaveLength(1);
    expect(mixed.groups[0]!.keyHash).toBe(favKey);
    expect(mixed.sideNodes).not.toHaveProperty('n_legacy_a');
    expect(mixed.sideNodes).not.toHaveProperty('n_legacy_b');
  });

  it('历史遗留边界披露：pre-marker 公开 fact note 若自带 preference 标签与 preference(note) 不可区分，保持非豁免（fail-safe 上报冲突而非静默隐藏）', async () => {
    const oldPrefTagA = factNode('n_old_tag_a', 'default', 'user', 'note', 'old public note with preference tag a');
    const oldPrefTagB = factNode('n_old_tag_b', 'default', 'user', 'note', 'old public note with preference tag b');
    oldPrefTagA.tags = ['preference'];
    oldPrefTagB.tags = ['preference'];
    oldPrefTagA.metadata = {};
    oldPrefTagB.metadata = {};
    const provider = new ConservativeConflictProvider({
      storage: fakeStorage([oldPrefTagA, oldPrefTagB]),
      now: () => now,
    });
    const result = await provider.forKeys({
      keys: [{ domain: 'default', subject: 'user', predicate: 'note' }],
      domains: ['default'],
      access: accessFor(['default']),
      deadlineAt: now + 200,
    });
    expect(result.state).toBe('ready');
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.sideIds).toEqual(['n_old_tag_a', 'n_old_tag_b']);
  });

  it('预算超限/扫描失败返回 unavailable(retryable:false)；end epoch 不一致返回 stale(retryable:true)；绝不返回单侧结论', async () => {
    const nodes = Array.from({ length: 6 }, (_, i) => factNode(`n_${i}`, 'default', 'p', 'q', i % 2 === 0 ? 'x' : 'y'));
    const providerBudget = new ConservativeConflictProvider({
      storage: fakeStorage(nodes),
      now: () => now,
      budgetNodes: 3,
    });
    const unavailable = await providerBudget.forKeys({
      keys: [{ domain: 'default', subject: 'p', predicate: 'q' }],
      domains: ['default'],
      access: accessFor(['default']),
      deadlineAt: now + 200,
    });
    expect(unavailable).toMatchObject({ state: 'unavailable', retryable: false, groups: [] });
    const staleProvider = new ConservativeConflictProvider({
      storage: fakeStorage(nodes, { inconsistent: true }),
      now: () => now,
    });
    const stale = await staleProvider.forKeys({
      keys: [{ domain: 'default', subject: 'p', predicate: 'q' }],
      domains: ['default'],
      access: accessFor(['default']),
      deadlineAt: now + 200,
    });
    expect(stale).toMatchObject({ state: 'stale', retryable: true, groups: [] });
    const failProvider = new ConservativeConflictProvider({
      storage: fakeStorage(nodes, { throwBegin: true }),
      now: () => now,
    });
    const failed = await failProvider.forKeys({
      keys: [{ domain: 'default', subject: 'p', predicate: 'q' }],
      domains: ['default'],
      access: accessFor(['default']),
      deadlineAt: now + 200,
    });
    expect(failed).toMatchObject({ state: 'unavailable', retryable: false, groups: [] });
  });

  it('分页扫描（pageSize）并保持确定性 sideIds 排序；active 过滤 validTo/内部对象', async () => {
    const nodes = [
      factNode('n_z', 'default', 'p', 'q', 'b'),
      factNode('n_a', 'default', 'p', 'q', 'a'),
      factNode('n_exp', 'default', 'p', 'q', 'c', { validTo: now - 1 }),
      factNode('n_internal', 'default', 'p', 'q', 'd', { metadata: { internal: true } }),
    ];
    let listCalls = 0;
    const provider = new ConservativeConflictProvider({
      storage: fakeStorage(nodes, { onList: () => { listCalls += 1; } }),
      now: () => now,
      pageSize: 1,
    });
    const result = await provider.forKeys({
      keys: [{ domain: 'default', subject: 'p', predicate: 'q' }],
      domains: ['default'],
      access: accessFor(['default']),
      deadlineAt: now + 200,
    });
    expect(result.state).toBe('ready');
    expect(result.groups[0]!.sideIds).toEqual(['n_a', 'n_z']);
    expect(result.groups[0]!.sideCount).toBe(2);
    expect(listCalls).toBeGreaterThanOrEqual(4);
  });
});
