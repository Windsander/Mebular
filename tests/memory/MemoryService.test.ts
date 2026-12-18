// MemoryService（G6.1 / D33）：记忆能力唯一实现的直接测试
//
// 覆盖 write（五类）/ query / search / profile / skills / history / graph /
// import / status / sync；并验证 provider 委托后行为一致。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Mebular } from '../../src/mebular.js';
import { IdentityManager } from '../../src/crypto/IdentityManager.js';
import { MemoryService } from '../../src/memory/MemoryService.js';
import { ConservativeConflictProvider, conflictKeyHash as conflictKeyHashForTest } from '../../src/memory/conflict-projection.js';
import { MemoryStore } from '../../src/memory/MemoryStore.js';
import { HermesMemoryProvider } from '../../src/hermes/HermesMemoryProvider.js';
import { InMemoryHub } from '../../src/p2p/transport/InMemoryTransport.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

describe('MemoryService', () => {
  let dir: string;
  let masterKeys: { userMasterKey: Uint8Array; userMasterPrivateKey: CryptoKey };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mebular-service-'));
    const master = await new IdentityManager().generateUserMasterKey();
    masterKeys = { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function makeService(deviceId = 'device-A'): Promise<{ app: Mebular; service: MemoryService }> {
    const app = new Mebular({
      storagePath: join(dir, `${deviceId}.jsonl`),
      deviceId,
      encryption: masterKeys,
      sync: { autoSync: false },
    });
    await app.initialize();
    return { app, service: new MemoryService(app) };
  }

  it('write：五类写入可写可查，preference/skill 语义正确', async () => {
    const { app, service } = await makeService();
    const stored = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: '咖啡因会提神' },
      { type: 'preference', content: '深色主题', metadata: { preferenceType: 'theme' } },
      { type: 'episode', content: '会议记录：讨论排期', metadata: { episodeType: 'conversation' } },
      { type: 'observation', content: '观察到用户常在夜间工作' },
      { type: 'skill', content: '跑测试\n先 build 再 test', metadata: { category: 'ops' } },
    ], { permit }));
    expect(stored).toHaveLength(5);
    expect(stored.map((s) => s.type)).toEqual(['fact', 'preference', 'episode', 'observation', 'skill']);

    // preference 以 Fact + preference 标签承载
    const prefs = await service.query({ types: ['preference'] });
    expect(prefs.memories).toHaveLength(1);
    expect(prefs.memories[0]!.content).toContain('深色主题');

    // skill：名称取首行、分类生效
    const skills = await service.skills({ category: 'ops' });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('跑测试');

    await app.shutdown();
  });

  it('query：关键词命中 + types/limit 过滤；search：includeRelations 出关系', async () => {
    const { app, service } = await makeService();
    const [fact, episode] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: 'Mebular 使用向量时钟' },
      { type: 'episode', content: '讨论同步协议', metadata: { episodeType: 'conversation' } },
    ], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.createEdge(fact!.id, episode!.id, 'related_to');

    const q = await service.query({ query: '向量时钟' });
    expect(q.totalMatches).toBe(1);
    expect(q.memories[0]!.content).toContain('向量时钟');

    const s = await service.search({ query: '向量时钟', includeRelations: true });
    expect(s.memories).toHaveLength(1);
    expect(s.relations.length).toBeGreaterThanOrEqual(1);
    expect(s.relations[0]!.targetId).toBe(episode!.id);

    await app.shutdown();
  });

  it('profile / history：偏好画像与会话历史', async () => {
    const { app, service } = await makeService();
    await withLegacyPermit(service, (permit) => service.write([
      { type: 'preference', content: '拿铁', metadata: { preferenceType: 'drink', confidence: 0.8 } },
      { type: 'episode', content: '对话 A 内容', metadata: { episodeType: 'conversation' } },
    ], { permit }));
    const profile = await service.profile();
    expect(profile.userId).toBe('user');
    expect(profile.preferences.some((p) => p.type === 'drink' && p.value === '拿铁')).toBe(true);

    const history = await service.history({});
    expect(history.totalCount).toBe(1);
    expect(history.episodes[0]!.content.episodeType).toBe('conversation');

    await app.shutdown();
  });

  it('graph：从起点 traverse', async () => {
    const { app, service } = await makeService();
    const [a, b] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: 'A' },
      { type: 'fact', content: 'B' },
    ], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.createEdge(a!.id, b!.id, 'related_to');
    const result = await service.graph(a!.id, { maxDepth: 1 });
    expect(result.visitedNodes.map((n) => n.id).sort()).toEqual([a!.id, b!.id].sort());

    await app.shutdown();
  });

  it('import：经内置适配器落图并带幂等', async () => {
    const { app, service } = await makeService();
    const first = await service.import({ kind: 'kv', data: { theme: 'dark', lang: 'zh' }, origin: 'kv-src' });
    expect(first.nodesCreated).toBe(2);
    const second = await service.import({ kind: 'kv', data: { theme: 'dark', lang: 'zh' }, origin: 'kv-src' });
    expect(second.skipped).toBe(2);

    await app.shutdown();
  });

  it('listRecords / namespaceStats：管理读面统一过滤、分页与域统计', async () => {
    const { app, service } = await makeService();
    const [keep, note, archived, deleted] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: '保留记录' },
      { type: 'fact', content: '笔记记录', metadata: { namespace: 'notes' } },
      { type: 'fact', content: '归档记录', metadata: { namespace: 'notes' } },
      { type: 'fact', content: '墓碑记录', metadata: { namespace: 'notes' } },
    ], { permit }));
    await withLegacyPermit(service, (permit) => service.archive([archived!.id], true, { permit }));
    await withLegacyPermit(service, (permit) => service.delete([deleted!.id], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const internal = await app.graph.createNode('compact', { summary: '内部摘要' }, undefined, {
      namespace: 'notes',
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(internal.id, {
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const reserved = await app.graph.createNode('fact', {
      subject: 'user', predicate: 'debug', object: 'raw',
    }, undefined, { namespace: '__raw__' });

    const ids = (result: { nodes: Array<{ id: string }> }) => result.nodes.map((node) => node.id).sort();
    const plain = await service.listRecords();
    expect(plain.total).toBe(2);
    expect(ids(plain)).toEqual([keep!.id, note!.id].sort());

    const withArchived = await service.listRecords({ includeArchived: true });
    expect(withArchived.total).toBe(3);
    expect(ids(withArchived)).toContain(archived!.id);

    const withDeleted = await service.listRecords({ includeDeleted: true });
    expect(withDeleted.total).toBe(3);
    expect(ids(withDeleted)).toContain(deleted!.id);

    const withInternal = await service.listRecords({ includeInternal: true });
    expect(withInternal.total).toBe(4);
    expect(ids(withInternal)).toEqual(expect.arrayContaining([internal.id, reserved.id]));

    const all = await service.listRecords({
      includeArchived: true,
      includeDeleted: true,
      includeInternal: true,
    });
    expect(all.total).toBe(6);

    const notesOnly = await service.listRecords({ namespace: 'notes' });
    expect(notesOnly.total).toBe(1);
    expect(ids(notesOnly)).toEqual([note!.id]);

    const notesHistory = await service.listRecords({
      namespace: 'notes',
      includeArchived: true,
      includeDeleted: true,
      includeInternal: true,
    });
    expect(notesHistory.total).toBe(4);

    const limited = await service.listRecords({ includeInternal: true, limit: 1 });
    expect(limited.total).toBe(4);
    expect(limited.nodes).toHaveLength(1);

    // 公共 query 默认可见性不受管理读接口影响。
    expect((await service.query({})).totalMatches).toBe(2);

    const reservedStats = await service.namespaceStats({ includeReserved: true });
    const notesStats = reservedStats.find((entry) => entry.domain === 'notes');
    expect(notesStats).toMatchObject({
      count: 3,
      memoryRecords: 1,
      internalObjects: 1,
      internalKinds: { compact: 1 },
    });
    expect((await service.stats()).counts.memoryRecords).toBe(plain.total);
    expect(reservedStats.some((entry) => entry.domain === '__raw__')).toBe(true);
    expect((await service.namespaceStats()).some((entry) => entry.domain === '__raw__')).toBe(false);
    expect((await service.stats()).domains).toEqual(await service.namespaceStats());

    await app.shutdown();
  });

  it('namespaceStats：所有 internal 节点都不进普通 count，internalObjects 仍可观测', async () => {
    const { app, service } = await makeService();
    await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: 'visible', metadata: { namespace: 'generic' } }], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const compact = await app.graph.createNode('compact', { summary: '内部摘要' }, undefined, { namespace: 'generic' });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(compact.id, {
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const arbitrary = await app.graph.createNode('fact', {
      subject: 'x', predicate: 'y', object: 'z',
    }, undefined, { namespace: 'generic' });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(arbitrary.id, {
      metadata: { internal: true, internalObject: { schema: 1, kind: 'arbitrary_internal_kind' } },
    });

    const stats = await service.namespaceStats({ includeReserved: true });
    const entry = stats.find((item) => item.domain === 'generic')!;
    expect(entry).toMatchObject({
      count: 1,
      memoryRecords: 1,
      internalObjects: 2,
      internalKinds: { compact: 1, arbitrary_internal_kind: 1 },
    });
    expect((await service.listRecords({ namespace: 'generic' })).total).toBe(1);

    await app.shutdown();
  });

  it('listRecords / stats：用户记忆类型白名单、有效计数与 Fleet 数据保留', async () => {
    const { app, service } = await makeService();
    const [fact, episode, archived, deleted] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: '有效事实' },
      { type: 'episode', content: '有效会话', metadata: { episodeType: 'conversation' } },
      { type: 'fact', content: '归档事实' },
      { type: 'fact', content: '墓碑事实' },
    ], { permit }));
    await withLegacyPermit(service, (permit) => service.archive([archived!.id], true, { permit }));
    await withLegacyPermit(service, (permit) => service.delete([deleted!.id], { permit }));

    // legacy/外部形状：只有 content.text 的事实仍属用户记忆记录。
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const textFact = await app.graph.createNode('fact', { text: '仅 text 字段正文' }, undefined, {
      namespace: 'default',
    });
    // Fleet chatter 走独立节点类型，不得进入默认记忆列表/有效计数，也不得被改标记。
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const chatter = await app.graph.createNode('chatter_message', {
      v: 1,
      messageId: 'm1@device-A',
      from: { device: 'device-A', agent: 'board' },
      topic: 'status',
      text: 'fleet hello',
    }, undefined, { namespace: 'tasks' });
    // 内部 detail / checkpoint 默认同样不可见。
    const detail = await withLegacyPermit(service, (permit) => service.writeDetails([{
      domain: 'default',
      detailKind: 'raw_chunk',
      role: 'user',
      text: 'detail evidence',
      recordIds: [fact!.id],
    }], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const checkpoint = await app.graph.createNode('context_checkpoint', { summary: 'checkpoint' }, undefined, {
      namespace: 'default',
      metadata: { internal: true, internalObject: { schema: 1, kind: 'context_checkpoint' } },
    });

    const plain = await service.listRecords();
    expect(plain.total).toBe(3);
    expect(plain.nodes.map((node) => node.id).sort())
      .toEqual([fact!.id, episode!.id, textFact.id].sort());

    const stats = await service.stats();
    expect(stats.counts.memoryRecords).toBe(plain.total);
    const status = await service.status();
    expect(status.counts.memoryRecords).toBe(plain.total);
    expect(status.nodeCount).toBe((await app.graph.listNodes()).length);
    expect(stats.counts.memoryRecords).toBe(status.counts.memoryRecords);

    const withDeleted = await service.listRecords({ includeDeleted: true });
    expect(withDeleted.nodes.map((node) => node.id)).toContain(deleted!.id);
    expect(withDeleted.nodes.map((node) => node.id)).not.toContain(chatter.id);

    const withInternal = await service.listRecords({ includeInternal: true });
    expect(withInternal.nodes.map((node) => node.id))
      .toEqual(expect.arrayContaining([detail.results[0]!.id, checkpoint.id]));
    expect(withInternal.nodes.map((node) => node.id)).not.toContain(chatter.id);

    // 只读接口不改 Fleet 节点：仍在图里、未删除、未设置内部标记。
    const storedChatter = await app.graph.getNode(chatter.id);
    expect(storedChatter).toMatchObject({
      id: chatter.id,
      type: 'chatter_message',
      namespace: 'tasks',
      content: {
        messageId: 'm1@device-A',
        text: 'fleet hello',
      },
    });
    expect(storedChatter?.deletedAt).toBeUndefined();
    expect(storedChatter?.metadata?.internal).not.toBe(true);

    await app.shutdown();
  });

  it('保留域 __policy__：普通写拒绝；既有 raw 节点在 list/count/namespaceStats 口径一致', async () => {
    const { app, service } = await makeService();
    await expect(withLegacyPermit(service, (permit) => service.write([{
      type: 'fact',
      content: 'policy probe',
      metadata: { namespace: '__policy__' },
    }], { permit }))).rejects.toThrow(/保留域|__policy__/);
    await expect(withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'user', predicate: 'note', object: 'policy probe 2' },
      namespace: '__policy__',
    }], { permit }))).rejects.toThrow(/保留域|__policy__/);
    expect((await app.graph.listNodes({ namespace: '__policy__' })).length).toBe(0);

    const [valid] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: '有效记忆' },
    ], { permit }));
    // 历史 raw 节点（绕过普通写路径）也不得进入默认记忆列表/有效计数。
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const rawPolicy = await app.graph.createNode('fact', {
      subject: 'policy', predicate: 'probe', object: 'legacy raw policy',
    }, undefined, { namespace: '__policy__' });

    const plain = await service.listRecords();
    expect(plain.total).toBe(1);
    expect(plain.nodes.map((node) => node.id)).toEqual([valid!.id]);
    expect((await service.query({})).totalMatches).toBe(1);
    expect((await service.query({ query: 'legacy raw policy' })).totalMatches).toBe(0);
    expect((await service.query({ filters: { namespace: '__policy__' } })).totalMatches).toBe(0);
    expect((await service.search({ query: 'legacy raw policy' })).memories).toHaveLength(0);
    const stats = await service.stats();
    const status = await service.status();
    expect(stats.counts.memoryRecords).toBe(plain.total);
    expect(status.counts.memoryRecords).toBe(plain.total);

    const namespaces = await service.namespaceStats({ includeReserved: true });
    expect(namespaces.find((entry) => entry.domain === '__policy__')).toMatchObject({
      count: 0,
      memoryRecords: 0,
      internalObjects: 1,
      internalKinds: { fact: 1 },
    });
    expect((await service.listRecords({ includeInternal: true })).nodes.map((node) => node.id))
      .toContain(rawPolicy.id);

    await app.shutdown();
  });

  it('status：设备/计数/状态哈希/开关字段', async () => {
    const { app, service } = await makeService();
    await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: 'x' }], { permit }));
    const status = await service.status();
    expect(status.deviceId).toBe('device-A');
    expect(status.nodeCount).toBe(1);
    expect(status.edgeCount).toBe(0);
    expect(status.counts.memoryRecords).toBe(1);
    expect(status.counts.nodes).toBe(1);
    expect(status.stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(status.running).toBe(false);
    expect(status.atRest).toBe(false);
    expect(status.semantic).toBe(false);
    expect(Number.isInteger(status.pendingEventCount)).toBe(true);
    await app.shutdown();
  });

  it('sync：连接对端并等待同步完成（InMemoryHub）', async () => {
    const hub = new InMemoryHub();
    const a = new Mebular({
      storagePath: join(dir, 'a.jsonl'),
      deviceId: 'device-A',
      encryption: masterKeys,
      network: { enabled: true, provider: hub },
      sync: {
        autoSync: true,
      },
    });
    const b = new Mebular({
      storagePath: join(dir, 'b.jsonl'),
      deviceId: 'device-B',
      encryption: masterKeys,
      network: { enabled: true, provider: hub },
      sync: {
        autoSync: true,
      },
    });
    await a.initialize();
    await b.initialize();
    const serviceA = new MemoryService(a);
    const serviceB = new MemoryService(b);
    const [written] = await withLegacyPermit(serviceA, (permit) => serviceA.write([{ type: 'fact', content: '跨设备记忆' }], { permit }));

    const result = await serviceB.sync(a.node!.peerId.id);
    expect(result).toBeDefined();
    const found = await serviceB.query({ query: '跨设备记忆' });
    expect(found.memories.some((m) => m.id === written!.id)).toBe(true);

    await a.shutdown();
    await b.shutdown();
  });

  it('provider 薄壳：与 MemoryService 结果一致（不回退）', async () => {
    const { app, service } = await makeService();
    const provider = new HermesMemoryProvider(app);
    const stored = await provider.storeMemory({ type: 'preference', content: '深色主题', metadata: { preferenceType: 'theme' } });
    expect(await service.query({ types: ['preference'] }).then((r) => r.totalMatches)).toBe(1);
    expect(provider.getService()).toBeInstanceOf(MemoryService);
    expect(stored.type).toBe('preference');
    await app.shutdown();
  });

  it('ConservativeConflictProvider：公开 fact note 不误判冲突组，archive includeArchived/解除归档 query totalMatches 保持 1 且无额外记录', async () => {
    const app = new Mebular({
      storagePath: join(dir, 'device-note-conflict.jsonl'),
      deviceId: 'device-note-conflict',
      encryption: masterKeys,
      sync: { autoSync: false },
    });
    await app.initialize();
    const service = new MemoryService(app, {
      conflictProvider: new ConservativeConflictProvider({ mebular: app }),
    });
    const [noteA, noteB] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: 'mcp-smoke-memory' },
      { type: 'fact', content: 'mcp-gml-lifecycle' },
    ], { permit }));
    expect((await app.graph.getNode(noteA!.id))?.metadata?.mebularEnvelope)
      .toBe('legacy-freeform-note-v1');
    expect((await app.graph.getNode(noteB!.id))?.metadata?.mebularEnvelope)
      .toBe('legacy-freeform-note-v1');
    await withLegacyPermit(service, (permit) => service.archive([noteB!.id], true, { permit }));

    const hidden = await service.query({ query: 'mcp-gml-lifecycle' });
    expect(hidden.totalMatches).toBe(0);
    expect(hidden.memories).toHaveLength(0);
    expect(hidden.conflictProjection).toBe('ready');
    expect(hidden.conflicts).toHaveLength(0);

    const shown = await service.query({ query: 'mcp-gml-lifecycle', includeArchived: true });
    expect(shown.totalMatches).toBe(1);
    expect(shown.memories.map((m) => m.id)).toEqual([noteB!.id]);
    expect(shown.conflictProjection).toBe('ready');
    expect(shown.conflicts).toHaveLength(0);
    expect(shown.memories[0]!.conflict).toBeUndefined();
    expect(shown.memories.some((m) => m.id === noteA!.id)).toBe(false);

    const unarchived = await withLegacyPermit(service, (permit) => service.archive([noteB!.id], false, { permit }));
    expect(unarchived.unarchived).toEqual([noteB!.id]);
    const recalled = await service.query({ query: 'mcp-gml-lifecycle' });
    expect(recalled.totalMatches).toBe(1);
    expect(recalled.memories.map((m) => m.id)).toEqual([noteB!.id]);
    expect(recalled.conflicts).toHaveLength(0);

    const removed = await withLegacyPermit(service, (permit) => service.delete([noteB!.id], { permit }));
    expect(removed.deleted).toEqual([noteB!.id]);
    const gone = await service.query({ query: 'mcp-gml-lifecycle' });
    expect(gone.totalMatches).toBe(0);
    expect(gone.memories).toHaveLength(0);
    expect(gone.conflictProjection).toBe('ready');
    expect(gone.conflicts).toHaveLength(0);
    const goneWithArchived = await service.query({ query: 'mcp-gml-lifecycle', includeArchived: true });
    expect(goneWithArchived.totalMatches).toBe(0);
    expect(goneWithArchived.conflictProjection).toBe('ready');
    expect(goneWithArchived.conflicts).toHaveLength(0);
    await app.shutdown();
  });

  it('ConservativeConflictProvider：结构化 fact(note)/preference(note) 在 query/search/profile/graph 仍成组，legacy 公开 note 不误冲突且 mixed 候选正常', async () => {
    const app = new Mebular({
      storagePath: join(dir, 'device-note-structured.jsonl'),
      deviceId: 'device-note-structured',
      encryption: masterKeys,
      sync: { autoSync: false },
    });
    await app.initialize();
    const service = new MemoryService(app, {
      conflictProvider: new ConservativeConflictProvider({ mebular: app }),
    });
    const [legacyA, legacyB] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: 'mixed legacy note alpha' },
      { type: 'fact', content: 'mixed legacy note beta' },
    ], { permit }));
    const [structuredA, structuredB] = await withLegacyPermit(service, (permit) => service.writeRecords([
      {
        kind: 'fact',
        namespace: 'default',
        content: { subject: 'project', predicate: 'note', object: 'structured alpha' },
        metadata: { provenance: { source: 'import' } },
      },
      {
        kind: 'fact',
        namespace: 'default',
        content: { subject: 'project', predicate: 'note', object: 'structured beta' },
        metadata: { provenance: { source: 'import' } },
      },
    ], { permit }));
    const [prefA, prefB] = await withLegacyPermit(service, (permit) => service.writeRecords([
      {
        kind: 'preference',
        namespace: 'default',
        content: { subject: 'user', predicate: 'note', object: 'pref dark' },
        metadata: { provenance: { source: 'structured' } },
      },
      {
        kind: 'preference',
        namespace: 'default',
        content: { subject: 'user', predicate: 'note', object: 'pref light' },
        metadata: { provenance: { source: 'structured' } },
      },
    ], { permit }));

    // query（mixed candidates）：结构化 fact(note) 成组展开全部 sides；legacy 公开 note 保持普通记录不误成组。
    const q = await service.query({ query: 'note', types: ['fact'], limit: 10 });
    expect(q.conflictProjection).toBe('ready');
    // preference 也是 fact 承载（带 preference 标签）：project/note 与 user/note(preference) 两组成组；
    // legacy 公开 note 与 preference 同 key 但必须被排除出 user/note 组。
    expect(q.conflicts).toHaveLength(2);
    const factGroup = q.conflicts!.find((group) => (
      group.keyHash === conflictKeyHashForTest('default', 'project', 'note')
    ))!;
    expect(factGroup).toBeDefined();
    expect(factGroup.sideIds.sort()).toEqual([structuredA!.id, structuredB!.id].sort());
    const prefGroupInQuery = q.conflicts!.find((group) => (
      group.keyHash === conflictKeyHashForTest('default', 'user', 'note')
    ))!;
    expect(prefGroupInQuery).toBeDefined();
    expect(prefGroupInQuery.sideIds.sort()).toEqual([prefA!.id, prefB!.id].sort());
    expect(prefGroupInQuery.sideIds).not.toContain(legacyA!.id);
    expect(prefGroupInQuery.sideIds).not.toContain(legacyB!.id);
    const qStructured = q.memories.filter((m) => [structuredA!.id, structuredB!.id].includes(m.id));
    expect(qStructured).toHaveLength(2);
    for (const memory of qStructured) {
      expect(memory.conflict).toMatchObject({ state: 'pending', sideCount: 2 });
    }
    const qLegacy = q.memories.filter((m) => [legacyA!.id, legacyB!.id].includes(m.id));
    expect(qLegacy.length).toBeGreaterThanOrEqual(1);
    for (const memory of qLegacy) expect(memory.conflict).toBeUndefined();
    expect(q.warnings).toContain('conflict_unresolved');

    // search：结构化 note 冲突组仍展开；legacy 不进入 conflict sideNodes。
    const s = await service.search({ query: 'note', types: ['fact'], limit: 10 });
    expect(s.conflictProjection).toBe('ready');
    expect(s.conflicts?.some((group) => (
      group.sideIds.length === 2
      && group.sideIds.includes(structuredA!.id)
      && group.sideIds.includes(structuredB!.id)
    ))).toBe(true);
    const searchUserGroup = s.conflicts?.find((group) => (
      group.keyHash === conflictKeyHashForTest('default', 'user', 'note')
    ));
    expect(searchUserGroup?.sideIds.sort()).toEqual([prefA!.id, prefB!.id].sort());
    expect(searchUserGroup?.sideIds).not.toContain(legacyA!.id);
    expect(s.memories.some((m) => m.id === legacyA!.id && m.conflict === undefined)).toBe(true);

    // profile：preferenceType='note' 两条不同 value 必须成组（不得被 legacy note 豁免误杀）；legacy 不混入。
    const profile = await service.profile();
    expect(profile.conflictProjection).toBe('ready');
    expect(profile.preferences).toEqual([]);
    expect(profile.conflicts).toHaveLength(1);
    expect(profile.conflicts![0]!.keyHash).toBe(conflictKeyHashForTest('default', 'user', 'note'));
    expect(profile.conflicts![0]!.sideIds.sort()).toEqual([prefA!.id, prefB!.id].sort());
    expect(profile.conflicts![0]!.sideIds).not.toContain(legacyA!.id);
    expect(profile.conflicts![0]!.sideIds).not.toContain(legacyB!.id);
    expect(profile.warnings).toContain('conflict_unresolved');

    // graph：从结构化 note 一侧起遍历也补齐另一侧 conflict metadata；legacy note 起遍历不产冲突。
    interface GraphWithConflict {
      conflictProjection?: string;
      conflicts?: Array<{ sideIds: string[] }>;
      visitedNodes: Array<{ id: string; conflict?: unknown }>;
    }
    const g = await service.graph(structuredA!.id, { domains: ['default'] }) as unknown as GraphWithConflict;
    expect(g.conflictProjection).toBe('ready');
    expect(g.visitedNodes.map((node) => node.id)).toEqual(
      expect.arrayContaining([structuredA!.id, structuredB!.id]),
    );
    for (const node of g.visitedNodes.filter((entry) => [structuredA!.id, structuredB!.id].includes(entry.id))) {
      expect(node.conflict).toMatchObject({ state: 'pending', sideCount: 2 });
    }
    expect(g.conflicts?.some((group) => group.sideIds.includes(structuredA!.id))).toBe(true);
    const legacyGraph = await service.graph(legacyA!.id, { domains: ['default'] }) as unknown as GraphWithConflict;
    expect(legacyGraph.conflictProjection).toBe('ready');
    expect(legacyGraph.conflicts).toEqual([]);
    expect(legacyGraph.visitedNodes.map((node) => node.id)).not.toContain(legacyB!.id);
    await app.shutdown();
  });

  it('结构化新写入不可伪造 legacy marker：writeRecords 剥离 marker（subject=user 默认形状仍成组）、MemoryStore.addFact 带 structured marker 仍成组、updateRecords 拒绝保留 marker', async () => {
    const app = new Mebular({
      storagePath: join(dir, 'device-note-forged.jsonl'),
      deviceId: 'device-note-forged',
      encryption: masterKeys,
      sync: { autoSync: false },
    });
    await app.initialize();
    const service = new MemoryService(app, {
      conflictProvider: new ConservativeConflictProvider({ mebular: app }),
    });
    const [legacy] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: 'legacy note' },
    ], { permit }));
    const [plainA, plainB] = await withLegacyPermit(service, (permit) => service.writeRecords([
      { kind: 'fact', namespace: 'default', content: { subject: 'user', predicate: 'note', object: 'plain alpha' } },
      { kind: 'fact', namespace: 'default', content: { subject: 'user', predicate: 'note', object: 'plain beta' } },
    ], { permit }));
    const [forgedA, forgedB] = await withLegacyPermit(service, (permit) => service.writeRecords([
      {
        kind: 'fact',
        namespace: 'default',
        content: { subject: 'user', predicate: 'note', object: 'forged alpha' },
        metadata: { mebularEnvelope: 'legacy-freeform-note-v1' },
      },
      {
        kind: 'fact',
        namespace: 'default',
        content: { subject: 'user', predicate: 'note', object: 'forged beta' },
        metadata: { mebularEnvelope: 'legacy-freeform-note-v1' },
      },
    ], { permit }));
    const addFactStore = new MemoryStore(app.graph);
    const [importedA, importedB] = await app.storage.getCoordinator().withWriteLock(async (session) => {
      const a = await addFactStore.addFact(
        { subject: 'user', predicate: 'note', object: 'import alpha' },
        { permit: session.permit },
      );
      const b = await addFactStore.addFact(
        { subject: 'user', predicate: 'note', object: 'import beta' },
        { permit: session.permit },
      );
      return [a, b];
    });
    const structuredIds = [
      plainA!.id, plainB!.id, forgedA!.id, forgedB!.id, importedA.id, importedB.id,
    ].sort();
    for (const id of structuredIds) {
      const stored = await app.graph.getNode(id);
      expect(stored?.metadata?.mebularEnvelope).toBe('structured-record-v1');
    }
    expect((await app.graph.getNode(legacy!.id))?.metadata?.mebularEnvelope)
      .toBe('legacy-freeform-note-v1');

    const q = await service.query({ query: 'note', types: ['fact'], limit: 20 });
    expect(q.conflictProjection).toBe('ready');
    expect(q.conflicts).toHaveLength(1);
    const group = q.conflicts![0]!;
    expect(group.keyHash).toBe(conflictKeyHashForTest('default', 'user', 'note'));
    expect([...group.sideIds].sort()).toEqual(structuredIds);
    expect(group.sideIds).not.toContain(legacy!.id);
    const legacyMemory = q.memories.find((memory) => memory.id === legacy!.id);
    expect(legacyMemory?.conflict).toBeUndefined();
    for (const id of structuredIds) {
      expect(q.memories.find((memory) => memory.id === id)?.conflict).toMatchObject({
        state: 'pending', sideCount: structuredIds.length,
      });
    }

    const updateOutcomes = await withLegacyPermit(service, (permit) => service.updateRecords([
      { id: plainA!.id, metadata: { mebularEnvelope: 'legacy-freeform-note-v1' } },
    ], { permit }));
    const rejectedOutcome = updateOutcomes[0] as unknown as { ok: boolean; id: string; error?: Error };
    expect(rejectedOutcome).toMatchObject({ ok: false, id: plainA!.id });
    expect(String(rejectedOutcome.error?.message ?? '')).toContain('受保护字段');
    expect((await app.graph.getNode(plainA!.id))?.metadata?.mebularEnvelope)
      .toBe('structured-record-v1');
    await app.shutdown();
  });
});
