// 向量候选 ACL 过滤：域外命中 >1000 时仍必须完整扫描后才能满足授权域窗口。

import { describe, it, expect } from '@jest/globals';
import { GraphStore } from '../../src/core/GraphStore.js';
import { MemoryStorage } from '../../src/storage/MemoryStorage.js';
import { MemoryStore } from '../../src/memory/MemoryStore.js';
import type { Node } from '../../src/types/index.js';
import type { VectorIndex, VectorIndexHit } from '../../src/memory/VectorIndex.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
class OrderedVectorIndex implements VectorIndex {
  readonly indexed = new Set<string>();
  readonly order: string[];

  constructor(order: string[]) {
    this.order = order;
  }

  async index(node: Node): Promise<void> {
    this.indexed.add(node.id);
  }

  async remove(nodeId: string): Promise<void> {
    this.indexed.delete(nodeId);
  }

  async query(_text: string, k: number): Promise<VectorIndexHit[]> {
    return this.order
      .filter((id) => this.indexed.has(id))
      .slice(0, k)
      .map((nodeId, index) => ({ nodeId, score: 1 - index * 0.000001 }));
  }

  get size(): number {
    return this.indexed.size;
  }
}

describe('MemoryStore.vectorQuery ACL 前移', () => {
  it('前 1000+ 命中都在域外时，授权域结果仍不能为空', async () => {
    const graph = new GraphStore({ storage: new MemoryStorage(), author: 'device-A' });
    const outOfScope: string[] = [];
    for (let index = 0; index < 1001; index += 1) {
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
      const created = await graph.createNode('fact', {
        subject: 'beta',
        predicate: 'value',
        object: `outside ${index}`,
      }, undefined, { namespace: 'beta' });
      outOfScope.push(created.id);
    }
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const inScope = await graph.createNode('fact', {
      subject: 'alpha',
      predicate: 'value',
      object: 'inside authorized scope',
    }, undefined, { namespace: 'alpha' });

    // 模拟向量排序：全部域外命中都排在授权域命中的前面。
    const index = new OrderedVectorIndex([...outOfScope, inScope.id]);
    const memory = new MemoryStore(graph, index);

    const hits = await memory.vectorQuery('anything', 5, {
      filter: (node) => node.namespace === 'alpha',
    });
    expect(hits.map((hit) => hit.node.id)).toEqual([inScope.id]);
  });

  it('最老索引无 size/ids/queryAll 时用指数 probe 完整扫描', async () => {
    const graph = new GraphStore({ storage: new MemoryStorage(), author: 'device-A' });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const outside = await graph.createNode('fact', { subject: 'beta', predicate: 'v', object: 'x' }, undefined, { namespace: 'beta' });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const inside = await graph.createNode('fact', { subject: 'alpha', predicate: 'v', object: 'x' }, undefined, { namespace: 'alpha' });
    const order = [outside.id, inside.id];
    const index: VectorIndex = {
      async index() {},
      async remove() {},
      async query(_text, k) {
        return order.slice(0, k).map((nodeId, position) => ({ nodeId, score: 1 - position * 0.1 }));
      },
    };
    const memory = new MemoryStore(graph, index);

    const hits = await memory.vectorQuery('anything', 1, {
      filter: (node) => node.namespace === 'alpha',
    });
    expect(hits.map((hit) => hit.node.id)).toEqual([inside.id]);

    const total = await memory.vectorQueryWithTotal('anything', 1, {
      filter: (node) => node.namespace === 'alpha',
    });
    expect(total.hits.map((hit) => hit.node.id)).toEqual([inside.id]);
    expect(total.totalMatches).toBe(1);
  });

  it('最老索引下 total 是完整总数，不受调用窗口 k 限制', async () => {
    const graph = new GraphStore({ storage: new MemoryStorage(), author: 'device-A' });
    const ids: string[] = [];
    for (let position = 0; position < 100; position += 1) {
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
      const created = await graph.createNode('fact', {
        subject: 'legacy',
        predicate: 'vector',
        object: `row ${position}`,
      });
      ids.push(created.id);
    }
    const index: VectorIndex = {
      async index() {},
      async remove() {},
      async query(_text, k) {
        return ids.slice(0, k).map((nodeId, position) => ({ nodeId, score: 1 - position * 0.001 }));
      },
    };
    const memory = new MemoryStore(graph, index);

    const window = await memory.vectorQueryWithTotal('anything', 10);
    expect(window.hits).toHaveLength(10);
    expect(window.totalMatches).toBe(100);

    const single = await memory.vectorQueryWithTotal('anything', 1);
    expect(single.hits).toHaveLength(1);
    expect(single.totalMatches).toBe(100);
  });
});
