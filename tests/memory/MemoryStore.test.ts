// MemoryStore 类型化记忆层测试（phase-4-plan 4.1）

import { describe, it, expect, beforeEach } from '@jest/globals';
import { GraphStore } from '../../src/core/GraphStore.js';
import { EventLog } from '../../src/eventlog/EventLog.js';
import { MemoryStorage } from '../../src/storage/MemoryStorage.js';
import { MemoryStore } from '../../src/memory/MemoryStore.js';
import { EdgeTypes } from '../../src/memory/types.js';
import { ValidationError } from '../../src/errors.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

describe('MemoryStore', () => {
  let storage: MemoryStorage;
  let eventLog: EventLog;
  let graph: GraphStore;
  let memory: MemoryStore;

  beforeEach(() => {
    storage = new MemoryStorage();
    eventLog = new EventLog(storage, 'device-A');
    graph = new GraphStore({ storage, author: 'device-A', eventLog });
    memory = new MemoryStore(graph);
  });

  it('五类节点写入与类型化读取', async () => {
    const entity = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'user', name: 'windsander' }, { permit }));
    expect(entity.type).toBe('entity');
    expect(entity.content.entityType).toBe('user');

    const fact = await withLegacyPermit(memory, (permit) => memory.addFact({ subject: 'windsander', predicate: 'likes', object: 'coffee' }, { permit }));
    expect(fact.content.predicate).toBe('likes');

    const episode = await withLegacyPermit(memory, (permit) => memory.addEpisode({ episodeType: 'conversation', content: '一次对话' }, { permit }));
    expect(episode.content.episodeType).toBe('conversation');

    const skill = await withLegacyPermit(memory, (permit) => memory.addSkill({ name: '部署', description: '如何部署', category: 'ops' }, { permit }));
    expect(skill.content.category).toBe('ops');

    const meta = await withLegacyPermit(memory, (permit) => memory.addMeta({ metaType: 'category', name: '偏好' }, { permit }));
    expect(meta.content.metaType).toBe('category');

    // 类型化读取（类型不匹配返回 null）
    expect(await memory.getEntity(entity.id)).not.toBeNull();
    expect(await memory.getFact(entity.id)).toBeNull();
  });

  it('Entity properties 中的 aliases/entityKey 原样读回，name-only 旧实体不回填', async () => {
    const properties = {
      aliases: ['  ＡＣＭＥ   Corp  ', 'Acme-Corp'],
      entityKey: '「 ＡＣＭＥ   HQ 」',
    };
    const entity = await withLegacyPermit(memory, (permit) => memory.addEntity({
      entityType: 'organization',
      name: 'Acme',
      properties,
    }, { permit }));
    expect(entity.content.properties).toEqual(properties);
    expect((await memory.getEntity(entity.id))?.content).toEqual({
      entityType: 'organization',
      name: 'Acme',
      properties,
    });

    const legacy = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'organization', name: 'Legacy Only' }, { permit }));
    expect((await memory.getEntity(legacy.id))?.content).toEqual({
      entityType: 'organization',
      name: 'Legacy Only',
    });
  });

  it('字段校验：必填缺失、枚举越界、置信度越界、时间窗倒挂均被拒', async () => {
    await expect(withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'user', name: '' }, { permit }))).rejects.toThrow(ValidationError);
    await expect(
      withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'alien' as never, name: 'x' }, { permit })),
    ).rejects.toThrow(ValidationError);
    await expect(
      withLegacyPermit(memory, (permit) => memory.addFact({ subject: '', predicate: 'p', object: 'o' }, { permit })),
    ).rejects.toThrow(ValidationError);
    await expect(
      withLegacyPermit(memory, (permit) => memory.addFact({ subject: 's', predicate: 'p', object: 'o', confidence: 1.5 }, { permit })),
    ).rejects.toThrow(ValidationError);
    await expect(
      withLegacyPermit(memory, (permit) => memory.addFact({ subject: 's', predicate: 'p', object: 'o', validFrom: 2000, validTo: 1000 }, { permit })),
    ).rejects.toThrow(ValidationError);
    await expect(
      withLegacyPermit(memory, (permit) => memory.addEpisode({ episodeType: 'alien' as never, content: 'x' }, { permit })),
    ).rejects.toThrow(ValidationError);
    await expect(
      withLegacyPermit(memory, (permit) => memory.addSkill({ name: 'n', description: '', category: 'c' }, { permit })),
    ).rejects.toThrow(ValidationError);
  });

  it('Fact 的时间有效性写入并在查询中生效', async () => {
    const past = await withLegacyPermit(memory, (permit) => memory.addFact({
      subject: 'a', predicate: 'was', object: 'b', validFrom: 1000, validTo: 2000,
    }, { permit }));
    expect(past.validFrom).toBe(1000);
    expect(past.validTo).toBe(2000);

    const current = await withLegacyPermit(memory, (permit) => memory.addFact({ subject: 'a', predicate: 'is', object: 'c' }, { permit }));

    const active = await memory.listActiveFacts();
    expect(active.map((f) => f.id)).toEqual([current.id]); // 过期事实被排除
  });

  it('标签经 GraphStore.addTag 写入且可过滤', async () => {
    const entity = await withLegacyPermit(memory, (permit) => memory.addEntity({
      entityType: 'project', name: 'mebular', tags: ['active', 'p0'],
    }, { permit }));
    expect((await graph.getNode(entity.id))?.tags).toEqual(['active', 'p0']);

    const byTag = await memory.listByType('entity', { tags: ['p0'] });
    expect(byTag.map((n) => n.id)).toEqual([entity.id]);
  });

  it('tags/labels 过滤在存储层生效（回归：多节点时只回匹配项）', async () => {
    const a = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'project', name: 'A', tags: ['p0'] }, { permit }));
    await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'project', name: 'B', tags: ['p1'] }, { permit }));

    const byTag = await memory.listByType('entity', { tags: ['p0'] });
    expect(byTag.map((n) => n.id)).toEqual([a.id]);

    const labeled = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'concept', name: 'C', labels: ['import:x'] }, { permit }));
    const byLabel = await graph.listNodes({ labels: ['import:x'] });
    expect(byLabel.map((n) => n.id)).toEqual([labeled.id]);
  });

  it('listByType 支持时间窗与删除过滤', async () => {
    const a = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'concept', name: 'A' }, { permit }));
    const b = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'concept', name: 'B' }, { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await graph.deleteNode(b.id);

    expect(await memory.listByType('entity')).toHaveLength(1); // 默认滤掉已删
    expect(await memory.listByType('entity', { includeDeleted: true })).toHaveLength(2);
    expect(
      await memory.listByType('entity', { createdAfter: a.createdAt + 1 }),
    ).toHaveLength(0);
  });

  it('每次写入都进入事件日志（同步前提）', async () => {
    await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'user', name: 'u', tags: ['t1'] }, { permit }));
    await withLegacyPermit(memory, (permit) => memory.addFact({ subject: 's', predicate: 'p', object: 'o' }, { permit }));

    const types = (await eventLog.listEvents()).map((e) => e.type).sort();
    expect(types).toEqual(['node_created', 'node_created', 'tag_added']);
  });

  it('EdgeTypes 常量可用于关系接线', async () => {
    const user = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'user', name: 'w' }, { permit }));
    const tool = await withLegacyPermit(memory, (permit) => memory.addEntity({ entityType: 'tool', name: 'kimi' }, { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const edge = await graph.createEdge(user.id, tool.id, EdgeTypes.USES);
    expect(edge.relation).toBe('uses');
  });
});
