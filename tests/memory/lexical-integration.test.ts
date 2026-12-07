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
    await service.writeRecords([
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
    ]);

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
    for (let index = 0; index < 230; index += 1) {
      await app.graph.createNode('fact', {
        subject: 'pagination',
        predicate: 'marker',
        object: `pagination marker ${index}`,
      });
    }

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

    for (let index = 0; index < 220; index += 1) {
      await app.graph.createNode('fact', {
        subject: `expired-${index}`,
        predicate: 'status',
        object: 'recall eligibility '.repeat(12),
      }, undefined, {
        namespace,
        validFrom: now - 20_000,
        validTo: now - 10_000,
      });
    }
    const current = await app.graph.createNode('fact', {
      subject: 'current',
      predicate: 'status',
      object: 'recall eligibility',
    }, undefined, {
      namespace,
      validFrom: now - 1_000,
      validTo: now + 60_000,
    });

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
    for (let index = 0; index < 100; index += 1) {
      await app.graph.createNode('fact', {
        subject: 'nolimit',
        predicate: 'marker',
        object: `nolimit marker ${index}`,
      });
    }

    const response = await service.query({ query: 'nolimit marker', offset: 40 });
    expect(response.totalMatches).toBe(100);
    expect(response.memories).toHaveLength(60);

    await app.shutdown();
  });

  it('vector-only total 是完整授权总数，offset=40 时仍稳定', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });
    const ids: string[] = [];
    for (let position = 0; position < 100; position += 1) {
      const created = await app.graph.createNode('fact', {
        subject: 'vector',
        predicate: 'only',
        object: `row ${position}`,
      });
      ids.push(created.id);
    }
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
      const created = await app.graph.createNode('fact', {
        subject: 'ordinary',
        predicate: 'value',
        object: `ordinary row ${position}`,
      });
      facts.push(created.id);
    }
    const [preference] = await service.writeRecords([{
      kind: 'preference',
      content: { entity: 'user', preferenceType: 'theme', value: 'dark' },
    }]);
    const wanted = await app.graph.createNode('fact', {
      subject: 'wanted',
      predicate: 'value',
      object: 'high confidence',
      confidence: 0.9,
    });
    const lowEntity = await app.graph.createNode('fact', {
      subject: 'other',
      predicate: 'value',
      object: 'low entity',
      confidence: 0.9,
    });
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
  });

  it('RRF：词法与向量共同命中的候选置顶，重复查询顺序确定', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });

    const stored = await service.writeRecords([
      { kind: 'episode', content: { episodeType: 'task', title: 'both', content: 'fusion term shared memory' } },
      { kind: 'episode', content: { episodeType: 'task', title: 'lexical', content: 'fusion term lexical only' } },
      { kind: 'episode', content: { episodeType: 'task', title: 'vector', content: 'unrelated weather text' } },
    ]);
    const both = stored[0]!.id;
    const vectorOnly = stored[2]!.id;
    index.order.push(vectorOnly, both);

    const first = await service.query({ query: 'fusion term shared' });
    const second = await service.query({ query: 'fusion term shared' });

    expect(first.memories.map((memory) => memory.id)).toEqual(second.memories.map((memory) => memory.id));
    expect(first.memories[0]?.id).toBe(both);
    expect(first.memories.some((memory) => memory.id === vectorOnly)).toBe(true);
    expect(first.totalMatches).toBeGreaterThanOrEqual(2);

    await app.shutdown();
  });

  it('failure-open：向量查询抛错时词法仍返回结果', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex({ failQuery: true });
    const service = new MemoryService(app, { vectorIndex: index });
    await service.writeRecords([
      { kind: 'episode', content: { episodeType: 'task', title: '词法', content: 'failure open lexical memory' } },
    ]);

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

    const stored = await service.writeRecords([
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
    ]);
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
});
