// P1 图感知召回（issue #359）：派生实体键、alias、一跳白名单、asOf、
// 内容级否定、ACL 前移、扩展上限与确定性 provenance。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Mebular } from '../../src/mebular.js';
import { IdentityManager } from '../../src/crypto/IdentityManager.js';
import { MemoryService } from '../../src/memory/MemoryService.js';
import { normalizeEntityKey } from '../../src/memory/entityKey.js';
import {
  MAX_GRAPH_EDGES_PER_ENTITY,
  MAX_GRAPH_RAW_EDGES,
  derivedEntityKeys,
  entityAliasKeys,
  normalizeEntityKey as graphNormalizeEntityKey,
  nodeContainsNegatedTerm,
} from '../../src/memory/graphRetrieval.js';
import type { Node } from '../../src/types/index.js';
import type { VectorIndex, VectorIndexHit } from '../../src/memory/VectorIndex.js';

/** 固定顺序的假向量索引：只返回 order 中且已索引的节点。 */
class FakeVectorIndex implements VectorIndex {
  readonly indexed = new Set<string>();
  readonly order: string[] = [];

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
      .map((nodeId, index) => ({ nodeId, score: 1 - index * 0.0001 }));
  }

  get size(): number {
    return this.indexed.size;
  }
}

function asNode(partial: Partial<Node> & { type: string }): Node {
  return {
    ...partial,
    id: partial.id ?? 'node-1',
    content: partial.content ?? {},
    labels: partial.labels ?? [],
    createdBy: partial.createdBy ?? 'device-A',
    signature: partial.signature ?? '',
    createdAt: partial.createdAt ?? 1,
    updatedAt: partial.updatedAt ?? 1,
    tags: partial.tags ?? [],
  } as Node;
}

describe('graphRetrieval 纯函数', () => {
  it('entityKey 归一化：NFKC / 大小写 / 空白 / 首尾标点', () => {
    expect(graphNormalizeEntityKey).toBe(normalizeEntityKey);
    expect(normalizeEntityKey('  ＡＣＭＥ   Corp  ')).toBe('acme corp');
    expect(normalizeEntityKey('「 Ｋｉｍｉ\t  Pro 」')).toBe('kimi pro');
    expect(normalizeEntityKey('（ＡＣＭＥ）')).toBe('acme');
    expect(normalizeEntityKey('Straße')).toBe('straße');
    expect(normalizeEntityKey(42)).toBe('');
    expect(normalizeEntityKey('')).toBe('');
  });

  it('实体 alias / entityKey / properties.aliases 全部可匹配', () => {
    const entity = asNode({
      type: 'entity',
      content: {
        entityType: 'organization',
        name: 'Acme',
        entityKey: 'legacy-top-level-key',
        properties: { entityKey: 'ACME-HQ', aliases: ['Acme Corp', 'acme-corp'] },
      },
      metadata: { aliases: ['ACME 集团'] },
    });
    expect(entityAliasKeys(entity)).toEqual([
      'acme',
      'legacy-top-level-key',
      'acme-hq',
      'acme corp',
      'acme-corp',
      'acme 集团',
    ]);
  });

  it('旧 entity 只有 name、没有 aliases/entityKey 时仍派生可读键', () => {
    const legacy = asNode({
      type: 'entity',
      content: { entityType: 'organization', name: '「 ＡＣＭＥ 」' },
    });
    expect(entityAliasKeys(legacy)).toEqual(['acme']);
    expect(derivedEntityKeys(legacy)).toEqual([{ key: 'acme', field: 'entity.name' }]);
  });

  it('fact → entity 只从 subject/object/entity/relatedEntities 派生，不猜 episode', () => {
    const fact = asNode({
      type: 'fact',
      content: {
        subject: 'Acme Corp',
        predicate: 'uses',
        object: 'Mebular',
        relatedEntities: ['team-alpha'],
      },
    });
    expect(derivedEntityKeys(fact)).toEqual([
      { key: 'acme corp', field: 'subject' },
      { key: 'mebular', field: 'object' },
      { key: 'team-alpha', field: 'relatedEntities' },
    ]);

    const episode = asNode({ type: 'episode', content: { content: 'Acme Corp 的会议记录' } });
    expect(derivedEntityKeys(episode)).toEqual([]);
  });

  it('内容级否定与 lexical must_not 使用同一 normalized 子串规则', () => {
    const node = asNode({
      type: 'fact',
      content: { subject: 'acme', predicate: 'status', object: 'alpha BETA disabled' },
    });
    expect(nodeContainsNegatedTerm(node, ['beta'])).toBe(true);
    expect(nodeContainsNegatedTerm(node, ['gamma'])).toBe(false);
  });
});

describe('MemoryService 图感知召回', () => {
  let dir: string;
  let masterKeys: { userMasterKey: Uint8Array; userMasterPrivateKey: CryptoKey };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mebular-graph-'));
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

  async function writeAcmeEntity(service: MemoryService) {
    const [entity] = await service.writeRecords([{
      kind: 'entity',
      content: {
        entityType: 'organization',
        name: 'Acme',
        properties: { aliases: ['acme-corp'] },
      },
    }]);
    return entity!;
  }

  it('writeRecord 原样保留 properties；name-only 旧实体可读，派生/检索不新增边或事件', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const properties = {
      aliases: ['  ＡＣＭＥ   Corp  ', 'Acme-Corp'],
      entityKey: '「 ＡＣＭＥ   HQ 」',
    };
    const [stored] = await service.writeRecords([{
      kind: 'entity',
      content: { entityType: 'organization', name: 'Acme', properties },
    }]);
    expect(stored!.node.content).toEqual({
      entityType: 'organization',
      name: 'Acme',
      properties,
    });

    const readback = await app.graph.getNode(stored!.id);
    expect(readback?.content).toEqual(stored!.node.content);
    expect(entityAliasKeys(readback!)).toEqual([
      'acme',
      'acme hq',
      'acme corp',
      'acme-corp',
    ]);

    const [legacy] = await service.writeRecords([{
      kind: 'entity',
      content: { entityType: 'organization', name: 'Legacy Only' },
    }]);
    expect((await app.graph.getNode(legacy!.id))?.content).toEqual({
      entityType: 'organization',
      name: 'Legacy Only',
    });

    const eventCount = (await app.eventLog.listEvents()).length;
    const edgeCount = (await app.graph.listEdges()).length;
    const entityCount = (await app.graph.listNodes({ type: 'entity' })).length;
    expect(derivedEntityKeys(readback!)).toEqual([{ key: 'acme', field: 'entity.name' }]);
    const result = await service.query({ query: 'Acme' });
    expect(result.memories.map((memory) => memory.id)).toContain(stored!.id);
    expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
    expect((await app.graph.listEdges())).toHaveLength(edgeCount);
    expect((await app.graph.listNodes({ type: 'entity' }))).toHaveLength(entityCount);
    expect(readback?.metadata?.mergedInto).toBeUndefined();
    expect(readback?.metadata?.lifecycleState).toBeUndefined();

    await app.shutdown();
  });

  it('alias 派生事实 → 实体 → 一跳白名单扩展，并给出稳定 provenance', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const [related] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'Acme', predicate: 'deploys', object: 'kubernetes cluster' },
      relatedTo: [entity.id],
    }]);
    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha launch ready' },
      relatedTo: [entity.id],
    }]);

    const response = await service.query({ query: 'alpha launch' });
    // 即使图扩展候选先创建（ULID 更小），直接词法命中仍排在前面。
    expect(response.memories[0]?.id).toBe(seed!.id);
    expect(response.memories.map((memory) => memory.id)).toContain(related!.id);

    const direct = response.memories.find((memory) => memory.id === seed!.id)!;
    expect(direct.provenance?.sources).toEqual(['lexical']);

    const expanded = response.memories.find((memory) => memory.id === related!.id)!;
    expect(expanded.provenance?.sources).toEqual(['graph']);
    expect(expanded.provenance?.expanded).toBe(true);
    expect(expanded.provenance?.reasons.join(' ')).toContain('acme-corp');
    expect(expanded.provenance?.reasons.join(' ')).toContain('related_to');

    // search 走同一套图扩展与 provenance 契约。
    const searched = await service.search({ query: 'alpha launch' });
    const searchedExpanded = searched.memories.find((memory) => memory.id === related!.id)!;
    expect(searchedExpanded).toBeDefined();
    expect(searchedExpanded.provenance?.expanded).toBe(true);

    await app.shutdown();
  });

  it('找不到实体时 fail-open：不造节点、不报错', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const before = (await app.graph.listNodes({ type: 'entity' })).length;

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'ghost-entity', predicate: 'status', object: 'alpha phantom' },
    }]);

    const response = await service.query({ query: 'alpha phantom' });
    expect(response.memories.map((memory) => memory.id)).toEqual([seed!.id]);
    expect((await app.graph.listNodes({ type: 'entity' })).length).toBe(before);

    await app.shutdown();
  });

  it('superseded 事实默认不召回；includeHistory 作为历史证据返回', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const now = Date.now();
    const [oldFact] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha old value' },
      validFrom: now - 10_000,
      validTo: now + 10_000,
      relatedTo: [entity.id],
    }]);
    const [newFact] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha new value' },
      validFrom: now,
      relatedTo: [entity.id],
    }]);
    const superseded = await service.supersedeRecords([oldFact!.id], {
      validTo: now,
      supersededBy: newFact!.id,
    });
    expect(superseded.superseded).toEqual([oldFact!.id]);

    const current = await service.query({ query: 'alpha value' });
    expect(current.memories.map((memory) => memory.id)).toContain(newFact!.id);
    expect(current.memories.map((memory) => memory.id)).not.toContain(oldFact!.id);

    const history = await service.query({ query: 'alpha value', includeHistory: true });
    expect(history.memories.map((memory) => memory.id)).toEqual(
      expect.arrayContaining([oldFact!.id, newFact!.id]),
    );

    // asOf 落在修正之前：旧事实仍是当时的“当前事实”，新事实尚未生效。
    const before = await service.query({ query: 'alpha value', asOf: now - 1_000 });
    expect(before.memories.map((memory) => memory.id)).toEqual([oldFact!.id]);

    await app.shutdown();
  });

  it('asOf 在有效期内把旧事实视为当前；过期后默认排除、includeHistory 仍保留', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);

    const now = Date.now();
    const [fact] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'temporal', predicate: 'value', object: 'alpha temporal window' },
      validFrom: now - 1_000,
      validTo: now - 500,
    }]);

    const during = await service.query({ query: 'alpha temporal window', asOf: now - 750 });
    expect(during.memories.map((memory) => memory.id)).toEqual([fact!.id]);
    const searchedDuring = await service.search({ query: 'alpha temporal window', asOf: now - 750 });
    expect(searchedDuring.memories.map((memory) => memory.id)).toEqual([fact!.id]);

    const after = await service.query({ query: 'alpha temporal window', asOf: now });
    expect(after.memories).toEqual([]);
    const searchedAfter = await service.search({ query: 'alpha temporal window', asOf: now });
    expect(searchedAfter.memories).toEqual([]);

    const history = await service.query({
      query: 'alpha temporal window',
      asOf: now,
      includeHistory: true,
    });
    expect(history.memories.map((memory) => memory.id)).toEqual([fact!.id]);

    await app.shutdown();
  });

  it('扩展候选不得重新引入 lexical must_not 命中的内容', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha enabled' },
      relatedTo: [entity.id],
    }]);
    const [negated] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha beta disabled' },
      relatedTo: [entity.id],
    }]);

    const response = await service.query({ query: 'alpha，不要 beta' });
    expect(response.memories.map((memory) => memory.id)).toEqual([seed!.id]);
    expect(response.memories.map((memory) => memory.id)).not.toContain(negated!.id);

    await app.shutdown();
  });

  it('ACL/namespace/type/archived/internal 在扩展前生效，不跨域泄漏', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);

    const [entity] = await service.writeRecords([{
      kind: 'entity',
      content: { entityType: 'organization', name: 'Scoped', properties: { aliases: ['scoped-hub'] } },
      namespace: 'team-a',
    }]);
    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'scoped-hub', predicate: 'status', object: 'alpha scoped seed' },
      namespace: 'team-a',
      relatedTo: [entity!.id],
    }]);
    const [crossDomain] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'scoped-hub', predicate: 'status', object: 'alpha cross domain' },
      namespace: 'team-b',
      relatedTo: [entity!.id],
    }]);
    const [archived] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'scoped-hub', predicate: 'status', object: 'alpha archived' },
      namespace: 'team-a',
      relatedTo: [entity!.id],
      metadata: { archivedAt: Date.now() },
    }]);
    const [internal] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'scoped-hub', predicate: 'status', object: 'alpha internal' },
      namespace: 'team-a',
      relatedTo: [entity!.id],
      metadata: { internal: true },
    }]);

    const scoped = await service.query({ query: 'alpha scoped seed', domains: ['team-a'] });
    const ids = scoped.memories.map((memory) => memory.id);
    expect(ids).toEqual([seed!.id]);
    expect(ids).not.toContain(crossDomain!.id);
    expect(ids).not.toContain(archived!.id);
    expect(ids).not.toContain(internal!.id);

    const factOnly = await service.query({ query: 'alpha scoped seed', domains: ['team-a'], types: ['fact'] });
    expect(factOnly.memories.every((memory) => memory.type === 'fact')).toBe(true);

    await app.shutdown();
  });

  it('60 个一跳邻居 total 完整（不再被 40 候选截断）；二跳不扩散、顺序稳定', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha needle' },
      relatedTo: [entity.id],
    }]);
    const NEIGHBORS = 60;
    for (let index = 0; index < NEIGHBORS; index += 1) {
      await service.writeRecords([{
        kind: 'fact',
        content: { subject: 'acme-corp', predicate: 'spoke', object: `spoke ${index}` },
        relatedTo: [entity.id],
      }]);
    }

    // 第二层：spoke 连到另一个实体，再连到 deep fact；不应被二跳带入。
    const [deepEntity] = await service.writeRecords([{
      kind: 'entity',
      content: { entityType: 'concept', name: 'Deep', properties: { aliases: ['deep-hub'] } },
    }]);
    const [deepFact] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'deep-hub', predicate: 'hidden', object: 'deep omega' },
      relatedTo: [deepEntity!.id],
    }]);
    // 让其中一个 spoke 同时指向 deepEntity，制造二跳路径。
    const spokes = await app.graph.listNodes({ type: 'fact' });
    const spoke = spokes.find((node) => String((node.content as { object?: string }).object).startsWith('spoke '));
    await app.graph.createEdge(spoke!.id, deepEntity!.id, 'related_to');

    const first = await service.query({ query: 'alpha needle' });
    const second = await service.query({ query: 'alpha needle' });
    const ids = first.memories.map((memory) => memory.id);

    expect(ids).toEqual(second.memories.map((memory) => memory.id));
    expect(first.memories).toHaveLength(1 + NEIGHBORS);
    expect(first.totalMatches).toBe(1 + NEIGHBORS);
    expect(first.truncated).toBeFalsy();
    expect(ids).not.toContain(deepFact!.id);

    await app.shutdown();
  });

  it('>256 邻居触发显式 truncated：total 不是完整总数', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha needle' },
      relatedTo: [entity.id],
    }]);
    const NEIGHBORS = 260;
    for (let index = 0; index < NEIGHBORS; index += 1) {
      const neighbor = await app.graph.createNode('fact', {
        subject: 'acme-corp',
        predicate: 'spoke',
        object: `bulk ${index}`,
      });
      await app.graph.createEdge(neighbor.id, entity.id, 'related_to');
    }

    const response = await service.query({ query: 'alpha needle', limit: 500 });
    expect(response.truncated).toBe(true);
    expect(response.totalMatches).toBeLessThan(1 + NEIGHBORS);
    expect(response.totalMatches).toBe(1 + MAX_GRAPH_EDGES_PER_ENTITY);
    expect(response.memories).toHaveLength(response.totalMatches);
    expect(response.memories[0]?.id).toBe(seed!.id);

    await app.shutdown();
  });

  it('archived 邻居不消耗 accepted 预算：96 archived + 1 current 仍能取到 current', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha needle' },
      relatedTo: [entity.id],
    }]);
    for (let index = 0; index < 96; index += 1) {
      const archived = await app.graph.createNode('fact', {
        subject: 'acme-corp',
        predicate: 'spoke',
        object: `archived ${index}`,
      }, undefined, { metadata: { archivedAt: Date.now() } });
      await app.graph.createEdge(archived.id, entity.id, 'related_to');
    }
    const [current] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'current neighbor' },
      relatedTo: [entity.id],
    }]);

    const response = await service.query({ query: 'alpha needle' });
    const ids = response.memories.map((memory) => memory.id);
    expect(ids).toContain(current!.id);
    expect(response.totalMatches).toBe(2);
    expect(response.truncated).toBeFalsy();

    await app.shutdown();
  });

  it('分页扫描能越过密集无效边：300 conflicts_with 后仍找到合法 current', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha needle' },
      relatedTo: [entity.id],
    }]);
    for (let index = 0; index < 300; index += 1) {
      const noise = await app.graph.createNode('fact', {
        subject: 'noise',
        predicate: 'clutter',
        object: `noise ${index}`,
      });
      await app.graph.createEdge(noise.id, entity.id, 'conflicts_with');
    }
    const [current] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'paged current neighbor' },
      relatedTo: [entity.id],
    }]);

    const response = await service.query({ query: 'alpha needle' });
    const ids = response.memories.map((memory) => memory.id);
    expect(ids[0]).toBe(seed!.id);
    expect(ids).toContain(current!.id);
    expect(response.totalMatches).toBe(2);
    expect(response.truncated).toBeFalsy();

    await app.shutdown();
  });

  it('raw 边读取达到独立上限时 truncated=true，不假装完整', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha needle' },
      relatedTo: [entity.id],
    }]);
    for (let index = 0; index < MAX_GRAPH_RAW_EDGES + 1; index += 1) {
      const noise = await app.graph.createNode('fact', {
        subject: 'noise',
        predicate: 'clutter',
        object: `noise ${index}`,
      });
      await app.graph.createEdge(noise.id, entity.id, 'conflicts_with');
    }
    const [current] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'beyond raw cap' },
      relatedTo: [entity.id],
    }]);

    const response = await service.query({ query: 'alpha needle' });
    expect(response.truncated).toBe(true);
    expect(response.totalMatches).toBe(1);
    expect(response.memories.map((memory) => memory.id)).toEqual([seed!.id]);
    expect(response.memories.map((memory) => memory.id)).not.toContain(current!.id);

    await app.shutdown();
  });

  it('search 的图邻居与直接命中使用同一套 filters（tags/time/entity/minConfidence）', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha needle' },
      confidence: 0.9,
      tags: ['wanted'],
      relatedTo: [entity.id],
    }]);
    const [taggedNeighbor] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'tagged neighbor' },
      confidence: 0.9,
      tags: ['wanted'],
      relatedTo: [entity.id],
    }]);
    const [untaggedNeighbor] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'untagged neighbor' },
      confidence: 0.9,
      relatedTo: [entity.id],
    }]);
    const [lowConfidence] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'low confidence neighbor' },
      confidence: 0.2,
      tags: ['wanted'],
      relatedTo: [entity.id],
    }]);
    const [wrongEntity] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'other-corp', predicate: 'spoke', object: 'wrong entity neighbor' },
      confidence: 0.9,
      tags: ['wanted'],
      relatedTo: [entity.id],
    }]);

    const searched = await service.search({
      query: 'alpha needle',
      filters: { tags: ['wanted'], entity: 'acme-corp', minConfidence: 0.5 },
    });
    const ids = searched.memories.map((memory) => memory.id);
    expect(ids).toEqual([seed!.id, taggedNeighbor!.id]);
    expect(ids).not.toContain(untaggedNeighbor!.id);
    expect(ids).not.toContain(lowConfidence!.id);
    expect(ids).not.toContain(wrongEntity!.id);

    await app.shutdown();
  });

  it('边预算在过滤后计数：48 条 conflicts_with 不会挤掉合法 related_to', async () => {
    const app = await makeApp();
    const service = new MemoryService(app);
    const entity = await writeAcmeEntity(service);

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'alpha needle' },
      relatedTo: [entity.id],
    }]);
    for (let index = 0; index < 48; index += 1) {
      const [noise] = await service.writeRecords([{
        kind: 'fact',
        content: { subject: 'noise', predicate: 'clutter', object: `noise ${index}` },
      }]);
      await app.graph.createEdge(noise!.id, entity.id, 'conflicts_with');
    }
    const [related] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'legal related neighbor' },
      relatedTo: [entity.id],
    }]);

    const response = await service.query({ query: 'alpha needle' });
    const ids = response.memories.map((memory) => memory.id);
    expect(ids[0]).toBe(seed!.id);
    expect(ids).toContain(related!.id);

    await app.shutdown();
  });

  it('vector 种子使用稳定窗口：limit/offset 不改变图扩展 total 与邻居', async () => {
    const app = await makeApp();
    const index = new FakeVectorIndex();
    const service = new MemoryService(app, { vectorIndex: index });
    const entity = await writeAcmeEntity(service);

    const [seed] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'status', object: 'vector seed' },
      relatedTo: [entity.id],
    }]);
    const [neighbor] = await service.writeRecords([{
      kind: 'fact',
      content: { subject: 'acme-corp', predicate: 'spoke', object: 'graph neighbor' },
      relatedTo: [entity.id],
    }]);
    const unrelated: string[] = [];
    for (let position = 0; position < 60; position += 1) {
      const [fact] = await service.writeRecords([{
        kind: 'fact',
        content: { subject: 'vector', predicate: 'row', object: `row ${position}` },
      }]);
      unrelated.push(fact!.id);
    }
    // seed 排在第 23 位：旧的 windowSize 种子窗口在 limit=5 时只取前 20 条。
    index.order.push(...unrelated.slice(0, 22), seed!.id, ...unrelated.slice(22));
    expect(index.order).not.toContain(neighbor!.id);

    const firstPage = await service.query({ query: 'zzz-vector-probe', limit: 5, offset: 0 });
    const laterPage = await service.query({ query: 'zzz-vector-probe', limit: 5, offset: 100 });
    expect(firstPage.totalMatches).toBe(62);
    expect(laterPage.totalMatches).toBe(62);

    const all = await service.query({ query: 'zzz-vector-probe', limit: 200, offset: 0 });
    const expanded = all.memories.find((memory) => memory.id === neighbor!.id);
    expect(expanded).toBeDefined();
    expect(expanded?.provenance?.expanded).toBe(true);

    await app.shutdown();
  });
});
