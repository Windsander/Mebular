// 真实 MemoryService 读路径集成：中文长 query、RRF、failure-open 与 ACL 前移。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Mebular } from '../../src/mebular.js';
import { IdentityManager } from '../../src/crypto/IdentityManager.js';
import { MemoryService } from '../../src/memory/MemoryService.js';
import type { Node } from '../../src/types/index.js';
import type { VectorIndex, VectorIndexHit } from '../../src/memory/VectorIndex.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

interface FakeVectorOptions {
  /** 固定返回顺序；只返回已索引节点。 */
  order?: string[];
  /** 查询时抛错，模拟 embedding/索引失败。 */
  failQuery?: boolean;
}

class FakeVectorIndex implements VectorIndex {
  readonly indexed = new Set<string>();
  readonly order: string[];
  private readonly failQuery: boolean;

  constructor(options: FakeVectorOptions = {}) {
    this.order = options.order ?? [];
    this.failQuery = options.failQuery === true;
  }

  async index(node: Node): Promise<void> {
    this.indexed.add(node.id);
  }

  async remove(nodeId: string): Promise<void> {
    this.indexed.delete(nodeId);
  }

  async query(_text: string, k: number): Promise<VectorIndexHit[]> {
    if (this.failQuery) throw new Error('fake embedding failure');
    return this.order
      .filter((id) => this.indexed.has(id))
      .slice(0, k)
      .map((nodeId, index) => ({ nodeId, score: 1 - index * 0.05 }));
  }

  get size(): number {
    return this.indexed.size;
  }
}

describe('MemoryService 词法/RRF/failure-open 集成', () => {
  let dir: string;
  let masterKeys: { userMasterKey: Uint8Array; userMasterPrivateKey: CryptoKey };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mebular-lexical-'));
    const master = await new IdentityManager().generateUserMasterKey();
    masterKeys = { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function makeApp(deviceId = 'device-A'): Promise<Mebular> {
    const app = new Mebular({
      storagePath: join(dir, `${deviceId}.jsonl`),
      deviceId,
      encryption: masterKeys,
      sync: { autoSync: false },
    });
    await app.initialize();
    return app;
  }

  it('真实 query/search：长中文 query 命中隔词记录', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    await withLegacyPermit(service, (permit) => service.writeRecords([
      {
        kind: 'episode',
        content: {
          episodeType: 'task',
          title: '设置界面',
          content: 'Mebular 设置界面偏好紧凑排版，页签名称要短。',
        },
      },
      {
        kind: 'episode',
        content: {
          episodeType: 'conversation',
          title: '天气',
          content: '今天天气晴朗，适合散步。',
        },
      },
    ], { permit }));

    const response = await service.query({ query: 'Mebular 设置界面紧凑排版 页签短名称' });
    expect(response.totalMatches).toBe(1);
    expect(response.memories[0]?.content).toContain('设置界面');

    const searched = await service.search({ query: '设置界面紧凑排版 页签短名称' });
    expect(searched.memories).toHaveLength(1);
    expect(searched.memories[0]?.content).toContain('设置界面');

    await app.shutdown();
  });

  it('分页正确：>200 匹配时 totalMatches 不被候选截断，offset>=200 仍能取到结果', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.batchAddNodes(Array.from({ length: 200 }, (_, index) => ({
      type: 'fact',
      content: { subject: 'pagination', predicate: 'marker', object: `pagination marker ${index}` },
    })));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.batchAddNodes(Array.from({ length: 30 }, (_, index) => ({
      type: 'fact',
      content: { subject: 'pagination', predicate: 'marker', object: `pagination marker ${index + 200}` },
    })));

    const firstPage = await service.query({ query: 'pagination marker', limit: 10, offset: 0 });
    expect(firstPage.totalMatches).toBe(230);
    expect(firstPage.memories).toHaveLength(10);

    const latePage = await service.query({ query: 'pagination marker', limit: 10, offset: 200 });
    expect(latePage.totalMatches).toBe(230);
    expect(latePage.memories).toHaveLength(10);

    await app.shutdown();
  });

  it('search/query 契约一致：asOf 过滤先于候选窗口，过期高分 fact 不挤占当前 fact', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const now = Date.now();
    const namespace = 'recall-p0';

    const eligibilityRecords = [
      ...Array.from({ length: 220 }, (_, index) => ({
        kind: 'fact' as const,
        content: { subject: `expired-${index}`, predicate: 'status', object: 'recall eligibility '.repeat(12) },
        namespace,
        validFrom: now - 20_000,
        validTo: now - 10_000,
      })),
      {
        kind: 'fact' as const,
        content: { subject: 'current', predicate: 'status', object: 'recall eligibility' },
        namespace,
        validFrom: now - 1_000,
        validTo: now + 60_000,
      },
    ];
    const seededEligibility = await withLegacyPermit(service, (permit) => service.writeRecords(eligibilityRecords, { permit }));
    const current = seededEligibility[seededEligibility.length - 1]!.node;

    const request = {
      query: 'recall eligibility',
      asOf: now,
      limit: 10,
      filters: { namespace },
    };
    const queried = await service.query(request);
    expect(queried.memories.map((memory) => memory.id)).toEqual([current.id]);

    const searched = await service.search(request);
    expect(searched.memories.map((memory) => memory.id)).toEqual([current.id]);

    await app.shutdown();
  });

  it('省略 limit：返回 offset 后全部匹配，不被候选窗口截断', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.batchAddNodes(Array.from({ length: 100 }, (_, index) => ({
      type: 'fact',
      content: { subject: 'nolimit', predicate: 'marker', object: `nolimit marker ${index}` },
    })));

    const response = await service.query({ query: 'nolimit marker', offset: 40 });
    expect(response.totalMatches).toBe(100);
    expect(response.memories).toHaveLength(60);

    await app.shutdown();
  });

  it('vector-only total 是完整授权总数，offset=40 时仍稳定', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const createdRows = await app.graph.batchAddNodes(Array.from({ length: 100 }, (_, position) => ({
      type: 'fact',
      content: { subject: 'vector', predicate: 'only', object: `row ${position}` },
    })));
    const ids = createdRows.map((node) => node.id);
    index.order.push(...ids);

    const first = await service.query({ query: 'zzz-vector-only-probe', limit: 10 });
    expect(first.totalMatches).toBe(100);
    expect(first.memories).toHaveLength(10);

    const offset = await service.query({ query: 'zzz-vector-only-probe', limit: 10, offset: 40 });
    expect(offset.totalMatches).toBe(100);
    expect(offset.memories).toHaveLength(10);

    await app.shutdown();
  });

  it('过期 fact 即使仍在向量索引中也不计入 total', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const expired = await app.graph.createNode('fact', {
      subject: 'vector',
      predicate: 'expired',
      object: 'old value',
    }, undefined, { validTo: Date.now() - 1 });
    index.order.push(expired.id);

    const response = await service.query({ query: 'zzz-expired-probe', limit: 10 });
    expect(response.memories).toEqual([]);
    expect(response.totalMatches).toBe(0);

    await app.shutdown();
  });

  it('vector 过滤在候选预算前应用 type/entity/minConfidence', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });

    const facts: string[] = [];
    for (let position = 0; position < 50; position += 1) {
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
      const created = await app.graph.createNode('fact', {
        subject: 'ordinary',
        predicate: 'value',
        object: `ordinary row ${position}`,
      });
      facts.push(created.id);
    }
    const [preference] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'preference',
      content: { entity: 'user', preferenceType: 'theme', value: 'dark' },
    }], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const wanted = await app.graph.createNode('fact', {
      subject: 'wanted',
      predicate: 'value',
      object: 'high confidence',
      confidence: 0.9,
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const lowEntity = await app.graph.createNode('fact', {
      subject: 'other',
      predicate: 'value',
      object: 'low entity',
      confidence: 0.9,
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const lowConfidence = await app.graph.createNode('fact', {
      subject: 'wanted',
      predicate: 'value',
      object: 'low confidence',
      confidence: 0.2,
    });
    index.order.push(...facts, preference!.id, lowEntity.id, lowConfidence.id, wanted.id);

    const preferenceOnly = await service.query({
      query: 'zzz-preference-probe',
      limit: 5,
      types: ['preference'],
    });
    expect(preferenceOnly.totalMatches).toBe(1);
    expect(preferenceOnly.memories.map((memory) => memory.id)).toEqual([preference!.id]);

    const filtered = await service.query({
      query: 'zzz-entity-probe',
      limit: 5,
      filters: { entity: 'wanted', minConfidence: 0.5 },
    });
    expect(filtered.totalMatches).toBe(1);
    expect(filtered.memories.map((memory) => memory.id)).toEqual([wanted.id]);

    await app.shutdown();
  }, 180000);

  it('RRF：词法与向量共同命中的候选置顶，重复查询顺序确定', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });

    const stored = await withLegacyPermit(service, (permit) => service.writeRecords([
      { kind: 'episode', content: { episodeType: 'task', title: 'both', content: 'fusion term shared memory' } },
      { kind: 'episode', content: { episodeType: 'task', title: 'lexical', content: 'fusion term lexical only' } },
      { kind: 'episode', content: { episodeType: 'task', title: 'vector', content: 'unrelated weather text' } },
    ], { permit }));
    const both = stored[0]!.id;
    const vectorOnly = stored[2]!.id;
    index.order.push(vectorOnly, both);

    const first = await service.query({ query: 'fusion term shared' });
    const second = await service.query({ query: 'fusion term shared' });

    expect(first.memories.map((memory) => memory.id)).toEqual(second.memories.map((memory) => memory.id));
    expect(first.memories[0]?.id).toBe(both);
    // 多路融合的 relevance 语义显式标记为 rrf，不能被误认成 lexical 单路归一化。
    expect(first.memories.every((memory) => memory.provenance?.relevanceKind === 'rrf')).toBe(true);
    expect(first.memories.some((memory) => memory.id === vectorOnly)).toBe(true);
    expect(first.totalMatches).toBeGreaterThanOrEqual(2);

    await app.shutdown();
  });

  it('failure-open：向量查询抛错时词法仍返回结果', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex({ failQuery: true });
    const service = new MemoryService(app, { vectorIndex: index });
    await withLegacyPermit(service, (permit) => service.writeRecords([
      { kind: 'episode', content: { episodeType: 'task', title: '词法', content: 'failure open lexical memory' } },
    ], { permit }));

    const response = await service.query({ query: 'failure open lexical memory' });
    expect(response.totalMatches).toBe(1);
    expect(response.memories[0]?.content).toContain('failure open');

    // 写路径不受查询失败影响，读路径仍可继续。
    expect((await service.search({ query: 'failure open lexical' })).memories).toHaveLength(1);

    await app.shutdown();
  });

  it('ACL/type 过滤在向量候选扩展前生效，有限域不被域外高相似命中挤空', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });

    const stored = await withLegacyPermit(service, (permit) => service.writeRecords([
      {
        kind: 'fact',
        namespace: 'alpha',
        content: { subject: 'alpha', predicate: 'scope', object: 'shared scope value' },
      },
      {
        kind: 'fact',
        namespace: 'beta',
        content: { subject: 'beta', predicate: 'scope', object: 'shared scope value' },
      },
    ], { permit }));
    const alpha = stored[0]!.id;
    const beta = stored[1]!.id;
    // 模拟域外节点在向量通道排名更高。
    index.order.push(beta, alpha);

    const scoped = await service.query({
      query: 'shared scope value',
      filters: { namespace: 'alpha' },
    });
    expect(scoped.memories.map((memory) => memory.id)).toEqual([alpha]);

    const wrongType = await service.query({
      query: 'shared scope value',
      types: ['episode'],
    });
    expect(wrongType.memories).toEqual([]);

    await app.shutdown();
  });

  it('W1-A lexical-only query：relevance 为相对最高分归一化，raw score 保留在 provenance', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const stored = await withLegacyPermit(service, (permit) => service.writeRecords([
      {
        kind: 'fact',
        content: { subject: 'deploy', predicate: 'release', object: 'version v1.2.3 ready' },
      },
      {
        kind: 'fact',
        content: { subject: 'deploy', predicate: 'release', object: 'version v1.2.2 notes' },
      },
    ], { permit }));

    const response = await service.query({ query: 'deploy release v1.2.3' });
    expect(response.memories.map((memory) => memory.id)).toEqual([stored[0]!.id, stored[1]!.id]);
    const top = response.memories[0]!;
    const second = response.memories[1]!;

    // 不把 raw BM25F 直接当 0-1、也不截断到 1：top 通过相对归一化为 1，
    // 其余按 raw score 比例；顶层 raw 分数实际 > 1（exact boost）。
    expect(top.relevance).toBe(1);
    expect(second.relevance).toBeGreaterThan(0);
    expect(second.relevance).toBeLessThan(1);
    expect(top.provenance?.relevanceKind).toBe('lexical');
    expect(second.provenance?.relevanceKind).toBe('lexical');
    const rawScoreOf = (memory: typeof top): number => {
      const match = /lexical:(?:exact )?score=([0-9.]+)/.exec(memory.provenance?.reasons.join(' ') ?? '');
      expect(match).not.toBeNull();
      return Number(match![1]);
    };
    const rawTop = rawScoreOf(top);
    const rawSecond = rawScoreOf(second);
    expect(rawTop).toBeGreaterThan(1);
    expect(rawTop).toBeGreaterThan(rawSecond);
    expect(second.relevance).toBeCloseTo(rawSecond / rawTop, 4);

    // 归一化以完整候选窗口的最高分为基准：limit/offset 不改变同一条记录的 relevance。
    const page = await service.query({ query: 'deploy release v1.2.3', limit: 1 });
    expect(page.memories).toHaveLength(1);
    expect(page.memories[0]!.relevance).toBe(1);
    const offset = await service.query({ query: 'deploy release v1.2.3', limit: 1, offset: 1 });
    expect(offset.memories[0]!.relevance).toBe(second.relevance);

    await app.shutdown();
  });

  it('W1-A query/search lexical-only：direct 带 relevance，graph-only 不补 relevance', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const [entity] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'entity',
      content: { entityType: 'organization', name: 'ReleaseHub', properties: { aliases: ['release-hub'] } },
    }], { permit }));
    const [seed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'release-hub', predicate: 'status', object: 'alpha launch ready' },
      relatedTo: [entity!.id],
    }], { permit }));
    const [neighbor] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'release-hub', predicate: 'spoke', object: 'graph neighbor only' },
      relatedTo: [entity!.id],
    }], { permit }));

    const queried = await service.query({ query: 'alpha launch' });
    const queryDirect = queried.memories.find((memory) => memory.id === seed!.id)!;
    const queryExpanded = queried.memories.find((memory) => memory.id === neighbor!.id)!;
    expect(queryDirect.relevance).toBe(1);
    expect(queryDirect.provenance?.sources).toEqual(['lexical']);
    expect(queryDirect.provenance?.relevanceKind).toBe('lexical');
    expect(queryExpanded).toBeDefined();
    expect(queryExpanded.relevance).toBeUndefined();
    expect(queryExpanded.provenance?.sources).toEqual(['graph']);
    expect(queryExpanded.provenance?.relevanceKind).toBeUndefined();
    expect(queryExpanded.provenance?.expanded).toBe(true);

    // search 保留 legacy 图扩展；只有 direct lexical 命中带 relevance。
    const searched = await service.search({ query: 'alpha launch' });
    const searchDirect = searched.memories.find((memory) => memory.id === seed!.id)!;
    const searchExpanded = searched.memories.find((memory) => memory.id === neighbor!.id)!;
    expect(searchDirect.relevance).toBe(1);
    expect(searchDirect.provenance?.reasons.join(' ')).toContain('score=');
    expect(searchDirect.provenance?.relevanceKind).toBe('lexical');
    expect(searchExpanded).toBeDefined();
    expect(searchExpanded.relevance).toBeUndefined();
    expect(searchExpanded.provenance?.relevanceKind).toBeUndefined();
    expect(searchExpanded.provenance?.expanded).toBe(true);
    expect(searched.memories.map((memory) => memory.id).slice(0, 2)).toEqual([seed!.id, neighbor!.id]);

    await app.shutdown();
  });

  it('W1-A 单条弱命中 top=1 只是相对归一化，不是绝对置信度', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const [only] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: {
        subject: 'solo',
        predicate: 'note',
        object: 'weak alpha marker buried in a long unrelated transcript without the other term',
      },
    }], { permit }));

    // query 有两个词项，记录只覆盖其中一个（coverage=0.5，刚好过词法门槛）：
    // 这是弱命中，但因为它是窗口内唯一/最高分，relevance 仍是 1。
    const response = await service.query({ query: 'alpha beta' });
    expect(response.memories).toHaveLength(1);
    const top = response.memories[0]!;
    expect(top.id).toBe(only!.id);
    expect(top.relevance).toBe(1);
    expect(top.provenance?.relevanceKind).toBe('lexical');
    const raw = Number(
      /lexical:score=([0-9.]+)/.exec(top.provenance?.reasons.join(' ') ?? '')?.[1],
    );
    expect(Number.isFinite(raw)).toBe(true);
    // raw BM25F < 1，而 public relevance = 1：证明 1 表示“本次窗口最高”，
    // 不是绝对相关/置信度，消费方不能把 top=1 当强相关阈值。
    expect(raw).toBeLessThan(1);
    expect(top.provenance?.reasons.join(' ')).toContain('coverage=0.5');

    await app.shutdown();
  });

  it('W1-B search 单条弱命中 top=1 同样只是窗口内相对归一化', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const [only] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: {
        subject: 'solo',
        predicate: 'note',
        object: 'weak alpha marker buried in a long unrelated transcript without the other term',
      },
    }], { permit }));

    // search 与 query 使用同一词法窗口口径：单条弱命中仍会是 relevance=1，
    // 但 raw score < 1 且 coverage 只有一半，不能当作绝对强相关。
    const response = await service.search({ query: 'alpha beta' });
    expect(response.memories).toHaveLength(1);
    const top = response.memories[0]!;
    expect(top.id).toBe(only!.id);
    expect(top.relevance).toBe(1);
    expect(top.provenance?.relevanceKind).toBe('lexical');
    expect(top.provenance?.sources).toEqual(['lexical']);
    const reasons = top.provenance?.reasons.join(' ') ?? '';
    expect(reasons).toContain('lexical:search hit score=');
    const raw = Number(/lexical:search hit score=([0-9.]+)/.exec(reasons)?.[1]);
    expect(Number.isFinite(raw)).toBe(true);
    expect(raw).toBeLessThan(1);
    expect(reasons).toContain('coverage=0.5');

    await app.shutdown();
  });
});
