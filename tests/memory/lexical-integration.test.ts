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
