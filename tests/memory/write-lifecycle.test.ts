// P1b-1 写生命周期：ADD/NOOP/SUPERSEDE/RETIRE + valid-time + 墓碑幂等。
//
// 覆盖 core 写路径（公共 memory_write 与 capability 共用的 writeRecords）：
//  1) contentHash 去重、请求内去重与 namespace 写锁（并发同内容双写）；
//  2) supersede/retire 的 lifecycle metadata、单事件、默认排除与历史/asOf 可见性；
//  3) 旧记录无 contentHash 不回填；删除幂等；无文本 includeHistory 不泄漏墓碑；
//  4) detail recordIds 在 supersede/retire 后仍可回溯；
//  5) 乱序同步不覆盖已落库的 supersede 状态。

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mebular } from '../../src/mebular.js';
import { IdentityManager } from '../../src/crypto/IdentityManager.js';
import { MemoryService } from '../../src/memory/MemoryService.js';
import { legacyApplyRemoteEvent as applyRemoteEvent } from '../helpers/legacy-permit.js';
import type { Event } from '../../src/types/event.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

jest.setTimeout(60000);

const OPEN_VALID_TO = 9999999999999;

describe('P1b-1 写生命周期', () => {
  let dir: string;
  let masterKeys: { userMasterKey: Uint8Array; userMasterPrivateKey: CryptoKey };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mebular-write-lifecycle-'));
    const master = await new IdentityManager().generateUserMasterKey();
    masterKeys = { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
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

  async function countEvents(
    app: Mebular,
    type: string,
    predicate: (event: Event) => boolean = () => true,
  ): Promise<number> {
    return (await app.eventLog.listEvents()).filter((event) => event.type === type && predicate(event)).length;
  }

  it('public ADD/NOOP：同内容两次返回同 id、一条图、无新事件/边', async () => {
    const { app, service } = await makeService();
    const marker = `public-noop-${Date.now()}`;

    const [first] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: marker }], { permit }));
    const eventsAfterFirst = (await app.eventLog.listEvents()).length;
    const edgesAfterFirst = (await app.graph.listEdges()).length;

    const [second] = await withLegacyPermit(service, (permit) => service.write([{
      type: 'fact',
      content: marker,
      // NOOP 不能因为第二次带 relatedTo 就补边。
      metadata: { relatedTo: [first!.id] },
    }], { permit }));
    expect(second!.id).toBe(first!.id);

    const facts = (await app.graph.listNodes({ type: 'fact' }))
      .filter((node) => (node.content as Record<string, unknown> | undefined)?.object === marker);
    expect(facts).toHaveLength(1);
    expect(await app.eventLog.listEvents()).toHaveLength(eventsAfterFirst);
    expect(await app.graph.listEdges()).toHaveLength(edgesAfterFirst);

    const duplicate = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'user', predicate: 'note', object: marker },
    }], { permit }));
    expect(duplicate[0]).toMatchObject({ id: first!.id, status: 'duplicate' });

    // expiresAt 派生的 validFrom 不是显式输入，不进入 contentHash：重写仍是 NOOP。
    const expiringMarker = `public-expiring-${Date.now()}`;
    const expiresAt = Date.now() + 60_000;
    const [expiring] = await withLegacyPermit(service, (permit) => service.write([{
      type: 'fact',
      content: expiringMarker,
      metadata: { expiresAt },
    }], { permit }));
    const [expiringAgain] = await withLegacyPermit(service, (permit) => service.write([{
      type: 'fact',
      content: expiringMarker,
      metadata: { expiresAt },
    }], { permit }));
    expect(expiringAgain!.id).toBe(expiring!.id);
    expect((await app.graph.getNode(expiring!.id))?.metadata?.contentHashValidFrom).toBeUndefined();

    await app.shutdown();
  });

  it('旧记录无 contentHash 不回填；升级后首次同内容新建，之后稳定 NOOP', async () => {
    const { app, service } = await makeService();
    const marker = `legacy-no-hash-${Date.now()}`;
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const legacy = await app.graph.createNode('fact', {
      subject: 'user',
      predicate: 'note',
      object: marker,
    }, undefined, { namespace: 'default' });
    expect((await app.graph.getNode(legacy.id))?.metadata?.contentHash).toBeUndefined();

    const [first] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: marker }], { permit }));
    expect(first!.id).not.toBe(legacy.id);
    const [second] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: marker }], { permit }));
    expect(second!.id).toBe(first!.id);
    expect((await app.graph.getNode(legacy.id))?.metadata?.contentHash).toBeUndefined();

    await app.shutdown();
  });

  it('请求内同内容只创建一条；并发同内容由 namespace 写锁收敛为一条', async () => {
    const { app, service } = await makeService();
    const marker = `concurrent-${Date.now()}`;
    const record = {
      kind: 'fact' as const,
      content: { subject: 'concurrent', predicate: 'value', object: marker },
      namespace: 'agent:test',
    };

    const [one, two] = await Promise.all([
      withLegacyPermit(service, (permit) => service.writeRecords([record], { permit })),
      withLegacyPermit(service, (permit) => service.writeRecords([record], { permit })),
    ]);
    expect([one![0]!.status, two![0]!.status].sort()).toEqual(['created', 'duplicate']);
    expect(one![0]!.id).toBe(two![0]!.id);
    const facts = (await app.graph.listNodes({ type: 'fact', namespace: 'agent:test' }))
      .filter((node) => (node.content as Record<string, unknown> | undefined)?.object === marker);
    expect(facts).toHaveLength(1);

    // 同一请求内的重复项：第二项直接 NOOP。
    const batchMarker = `batch-${Date.now()}`;
    const batch = await withLegacyPermit(service, (permit) => service.writeRecords([
      { kind: 'fact', content: { subject: 'batch', predicate: 'value', object: batchMarker } },
      { kind: 'fact', content: { subject: 'batch', predicate: 'value', object: batchMarker } },
    ], { permit }));
    expect(batch.map((entry) => entry.status)).toEqual(['created', 'duplicate']);
    expect(batch[0]!.id).toBe(batch[1]!.id);

    await app.shutdown();
  });

  it('SUPERSEDE：单条 node_updated、metadata/边完整；默认排除，includeHistory/asOf 可见；重放不移动 validTo', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [oldFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'project', predicate: 'port', object: '7332' },
      validFrom: now - 10_000,
    }], { permit }));
    const [newFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'project', predicate: 'port', object: '7331' },
      validFrom: now,
    }], { permit }));
    const updatedBefore = await countEvents(app, 'node_updated', (event) => event.data?.nodeId === oldFact!.id);
    const edgesBefore = (await app.graph.listEdges()).length;

    const result = await withLegacyPermit(service, (permit) => service.supersedeRecords([oldFact!.id], { ...({
      validTo: now,
      supersededBy: newFact!.id,
      now,
      reason: 'port correction',
      actor: 'agent:test',
    }), permit }));
    expect(result).toEqual({ superseded: [oldFact!.id], skipped: [] });

    const oldNode = await app.graph.getNode(oldFact!.id);
    expect(oldNode?.validTo).toBe(now);
    expect(oldNode?.metadata).toMatchObject({
      lifecycleState: 'superseded',
      supersededBy: newFact!.id,
      supersededAt: now,
      previousValidTo: OPEN_VALID_TO,
      supersededReason: 'port correction',
      supersededByActor: 'agent:test',
    });
    // 生命周期 metadata 与 validTo 同一条 node_updated。
    expect(await countEvents(app, 'node_updated', (event) => event.data?.nodeId === oldFact!.id))
      .toBe(updatedBefore + 1);
    expect(await app.graph.listEdges()).toHaveLength(edgesBefore + 1);
    const edges = await app.graph.listEdges({
      source: newFact!.id,
      target: oldFact!.id,
      relation: 'supersedes',
    });
    expect(edges).toHaveLength(1);

    const current = await service.query({ query: '7332' });
    expect(current.memories.map((memory) => memory.id)).not.toContain(oldFact!.id);
    const history = await service.query({ query: '7332', includeHistory: true });
    expect(history.memories.map((memory) => memory.id)).toContain(oldFact!.id);
    const before = await service.query({ query: '7332', asOf: now - 1 });
    expect(before.memories.map((memory) => memory.id)).toEqual([oldFact!.id]);

    // 重放：同一新记录不移动 validTo，也不新增 node_updated/边。
    const validToAfterFirst = (await app.graph.getNode(oldFact!.id))?.validTo;
    const replay = await withLegacyPermit(service, (permit) => service.supersedeRecords([oldFact!.id], { ...({
      validTo: now - 5_000,
      supersededBy: newFact!.id,
      now: now + 1_000,
    }), permit }));
    expect(replay.superseded).toEqual([oldFact!.id]);
    expect((await app.graph.getNode(oldFact!.id))?.validTo).toBe(validToAfterFirst);
    expect(await countEvents(app, 'node_updated', (event) => event.data?.nodeId === oldFact!.id))
      .toBe(updatedBefore + 1);
    expect(await app.graph.listEdges()).toHaveLength(edgesBefore + 1);

    await app.shutdown();
  });

  it('SUPERSEDE 链：F1→F2 后不能用 F3 覆盖 F1；F2→F3 正常，F1 审计链不变', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [f1] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'chain', predicate: 'value', object: 'one' }, validFrom: now - 30_000,
    }], { permit }));
    const [f2] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'chain', predicate: 'value', object: 'two' }, validFrom: now - 20_000,
    }], { permit }));
    const [f3] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'chain', predicate: 'value', object: 'three' }, validFrom: now - 10_000,
    }], { permit }));

    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([f1!.id], { ...({
      validTo: now - 20_000,
      supersededBy: f2!.id,
      now: now - 20_000,
    }), permit }))).superseded).toEqual([f1!.id]);

    const f1AfterFirst = await app.graph.getNode(f1!.id);
    const hijack = await withLegacyPermit(service, (permit) => service.supersedeRecords([f1!.id], { ...({
      validTo: now - 10_000,
      supersededBy: f3!.id,
      now: now - 10_000,
    }), permit }));
    expect(hijack).toEqual({ superseded: [], skipped: [f1!.id] });
    const f1AfterHijack = await app.graph.getNode(f1!.id);
    expect(f1AfterHijack?.validTo).toBe(f1AfterFirst?.validTo);
    expect(f1AfterHijack?.metadata?.supersededBy).toBe(f2!.id);

    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([f2!.id], { ...({
      validTo: now - 10_000,
      supersededBy: f3!.id,
      now: now - 10_000,
    }), permit }))).superseded).toEqual([f2!.id]);
    expect((await app.graph.getNode(f2!.id))?.metadata?.supersededBy).toBe(f3!.id);
    expect((await app.graph.getNode(f1!.id))?.metadata?.supersededBy).toBe(f2!.id);

    await app.shutdown();
  });

  it('RETIRE：fact/preference/episode/skill；fact 用 validTo，非 fact metadata-only；默认排除，历史/asOf 语义分离', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [fact, preference, episode, skill] = await withLegacyPermit(service, (permit) => service.write([
      { type: 'fact', content: `retire-fact-${now}` },
      { type: 'preference', content: `retire-pref-${now}`, metadata: { preferenceType: 'theme' } },
      { type: 'episode', content: `retire-episode-${now}` },
      { type: 'skill', content: `retire-skill-${now}\nstep` },
    ], { permit }));
    const retiredAt = Math.max(now, Date.now());
    const episodeBefore = await app.graph.getNode(episode!.id);
    const skillBefore = await app.graph.getNode(skill!.id);

    const updatedBefore = await countEvents(app, 'node_updated', (event) => event.data?.nodeId === fact!.id);
    const episodeUpdatedBefore = await countEvents(app, 'node_updated', (event) => event.data?.nodeId === episode!.id);
    const skillUpdatedBefore = await countEvents(app, 'node_updated', (event) => event.data?.nodeId === skill!.id);
    const edgesBefore = (await app.graph.listEdges()).length;
    const result = await withLegacyPermit(service, (permit) => service.retireRecords([fact!.id, preference!.id, episode!.id, skill!.id], { ...({
      now: retiredAt,
      reason: 'no longer relevant',
      actor: 'user',
    }), permit }));
    expect(result.retired.sort()).toEqual([fact!.id, preference!.id, episode!.id, skill!.id].sort());
    expect(result.skipped).toEqual([]);

    // legacy observation 仍是 fact 节点：走 validTo + lifecycle。
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const legacyObservation = await app.graph.createNode('fact', {
      content: `legacy-observation-${now}`,
    }, undefined, { namespace: 'default' });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(legacyObservation.id, {
      metadata: { ...(legacyObservation.metadata ?? {}), kind: 'observation' },
    });
    const legacyRetireAt = Math.max(retiredAt, Date.now());
    const legacyRetire = await withLegacyPermit(service, (permit) => service.retireRecords([legacyObservation.id], { ...({ now: legacyRetireAt }), permit }));
    expect(legacyRetire).toEqual({ retired: [legacyObservation.id], skipped: [] });
    const legacyNode = await app.graph.getNode(legacyObservation.id);
    expect(legacyNode?.validTo).toBe(legacyRetireAt);
    expect(legacyNode?.metadata?.lifecycleState).toBe('retired');

    const factNode = await app.graph.getNode(fact!.id);
    expect(factNode?.validTo).toBe(retiredAt);
    expect(factNode?.metadata).toMatchObject({
      lifecycleState: 'retired',
      retiredAt,
      retiredBy: 'user',
      retiredReason: 'no longer relevant',
    });
    expect(await countEvents(app, 'node_updated', (event) => event.data?.nodeId === fact!.id))
      .toBe(updatedBefore + 1);

    // 非 fact：metadata-only，validTo 不变，单条 node_updated，不建边。
    const episodeNode = await app.graph.getNode(episode!.id);
    const skillNode = await app.graph.getNode(skill!.id);
    expect(episodeNode?.validTo).toBe(episodeBefore?.validTo);
    expect(skillNode?.validTo).toBe(skillBefore?.validTo);
    expect(episodeNode?.metadata).toMatchObject({
      lifecycleState: 'retired',
      retiredAt,
      retiredBy: 'user',
      retiredReason: 'no longer relevant',
    });
    expect(skillNode?.metadata?.lifecycleState).toBe('retired');
    expect(await countEvents(app, 'node_updated', (event) => event.data?.nodeId === episode!.id))
      .toBe(episodeUpdatedBefore + 1);
    expect(await countEvents(app, 'node_updated', (event) => event.data?.nodeId === skill!.id))
      .toBe(skillUpdatedBefore + 1);
    expect(await app.graph.listEdges()).toHaveLength(edgesBefore);

    // 默认召回全部排除；includeHistory 全部可见。
    expect((await service.query({ types: ['fact'] })).memories.map((memory) => memory.id))
      .not.toContain(fact!.id);
    expect((await service.query({ types: ['preference'] })).memories.map((memory) => memory.id))
      .not.toContain(preference!.id);
    expect((await service.query({ types: ['episode'] })).memories.map((memory) => memory.id))
      .not.toContain(episode!.id);
    expect(await service.skills()).toHaveLength(0);
    const history = await service.query({
      types: ['fact', 'preference', 'episode', 'skill'],
      includeHistory: true,
    });
    expect(history.memories.map((memory) => memory.id)).toEqual(
      expect.arrayContaining([fact!.id, preference!.id, episode!.id, skill!.id]),
    );

    // fact/preference：asOf < retiredAt 仍可按 valid-time 历史返回。
    expect((await service.query({ types: ['fact'], asOf: retiredAt - 1 })).memories
      .map((memory) => memory.id)).toContain(fact!.id);
    expect((await service.query({ types: ['preference'], asOf: retiredAt - 1 })).memories
      .map((memory) => memory.id)).toContain(preference!.id);
    expect((await service.query({ types: ['preference'], asOf: retiredAt })).memories)
      .toHaveLength(0);
    // 非 fact：asOf 不回卷 lifecycle，历史必须显式 includeHistory。
    expect((await service.query({ types: ['episode'], asOf: retiredAt - 1 })).memories)
      .toHaveLength(0);
    expect((await service.query({ types: ['skill'], asOf: retiredAt - 1 })).memories)
      .toHaveLength(0);

    const eventCountAfterRetire = (await app.eventLog.listEvents()).length;
    const replay = await withLegacyPermit(service, (permit) => service.retireRecords([fact!.id, preference!.id, episode!.id, skill!.id], { ...({
      now: retiredAt + 1_000,
    }), permit }));
    // legacy/retired metadata 已存在：直接 skip，不新增事件。
    expect(replay).toEqual({
      retired: [],
      skipped: [fact!.id, preference!.id, episode!.id, skill!.id],
    });
    expect(await app.eventLog.listEvents()).toHaveLength(eventCountAfterRetire);

    // retired 不能再被 supersede 覆盖审计状态。
    const [replacement] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: `replacement-${now}` }], { permit }));
    const superseded = await withLegacyPermit(service, (permit) => service.supersedeRecords([fact!.id], { ...({
      validTo: retiredAt,
      supersededBy: replacement!.id,
    }), permit }));
    expect(superseded).toEqual({ superseded: [], skipped: [fact!.id] });
    expect((await app.graph.getNode(fact!.id))?.metadata?.lifecycleState).toBe('retired');

    await app.shutdown();
  });

  it('legacy superseded（无 lifecycleState、validTo 仍开放）：RETIRE skip 且同内容不复用旧记录', async () => {
    const { app, service } = await makeService();
    const marker = `legacy-superseded-${Date.now()}`;
    const [replacement] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: `legacy-replacement-${Date.now()}` }], { permit }));
    const [legacy] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: marker }], { permit }));
    const legacyBefore = await app.graph.getNode(legacy!.id);
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(legacy!.id, {
      metadata: {
        ...(legacyBefore?.metadata ?? {}),
        supersededBy: replacement!.id,
        supersededAt: Date.now(),
      },
    });
    const legacyNode = await app.graph.getNode(legacy!.id);
    expect(legacyNode?.metadata?.lifecycleState).toBeUndefined();
    expect(legacyNode?.validTo).toBe(OPEN_VALID_TO);

    const eventCount = (await app.eventLog.listEvents()).length;
    const retired = await withLegacyPermit(service, (permit) => service.retireRecords([legacy!.id], { ...({ now: Date.now() }), permit }));
    expect(retired).toEqual({ retired: [], skipped: [legacy!.id] });
    expect(await app.eventLog.listEvents()).toHaveLength(eventCount);

    const [fresh] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: marker }], { permit }));
    expect(fresh!.id).not.toBe(legacy!.id);
    const [freshReplay] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: marker }], { permit }));
    expect(freshReplay!.id).toBe(fresh!.id);

    await app.shutdown();
  });

  it('并发 supersede：两个不同新记录争同一 F1，只一个成功且审计链不被覆盖', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [f1] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'race', predicate: 'value', object: 'base' }, validFrom: now - 30_000,
    }], { permit }));
    const [f2] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'race', predicate: 'value', object: 'two' }, validFrom: now - 20_000,
    }], { permit }));
    const [f3] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'race', predicate: 'value', object: 'three' }, validFrom: now - 10_000,
    }], { permit }));

    const [left, right] = await Promise.all([
      withLegacyPermit(service, (permit) => service.supersedeRecords([f1!.id], { ...({ validTo: now, supersededBy: f2!.id }), permit })),
      withLegacyPermit(service, (permit) => service.supersedeRecords([f1!.id], { ...({ validTo: now, supersededBy: f3!.id }), permit })),
    ]);
    const winners = [left, right].filter((entry) => entry.superseded.length === 1);
    const losers = [left, right].filter((entry) => entry.skipped.length === 1);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.skipped).toEqual([f1!.id]);

    const winnerNewId = left.superseded.length === 1 ? f2!.id : f3!.id;
    const f1Node = await app.graph.getNode(f1!.id);
    expect([f2!.id, f3!.id]).toContain(f1Node?.metadata?.supersededBy);
    expect(f1Node?.metadata?.supersededBy).toBe(winnerNewId);

    await app.shutdown();
  });

  it('并发 supersede vs retire：只能产生一个终态', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [fact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'race-kind', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
    const [replacement] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'race-kind', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));

    const [superseded, retired] = await Promise.all([
      withLegacyPermit(service, (permit) => service.supersedeRecords([fact!.id], { ...({ validTo: now, supersededBy: replacement!.id }), permit })),
      withLegacyPermit(service, (permit) => service.retireRecords([fact!.id], { ...({ now }), permit })),
    ]);
    const outcomes = [superseded.superseded.length === 1, retired.retired.length === 1];
    expect(outcomes.filter(Boolean)).toHaveLength(1);

    const node = await app.graph.getNode(fact!.id);
    if (superseded.superseded.length === 1) {
      expect(node?.metadata?.lifecycleState).toBe('superseded');
      expect(node?.metadata?.supersededBy).toBe(replacement!.id);
      expect(retired.skipped).toEqual([fact!.id]);
    } else {
      expect(node?.metadata?.lifecycleState).toBe('retired');
      expect(typeof node?.metadata?.retiredAt).toBe('number');
      expect(superseded.skipped).toEqual([fact!.id]);
    }

    await app.shutdown();
  });

  it('archive vs supersede：锁内合并 metadata，archivedAt 与 lifecycle/validTo 都不丢', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [fact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'archive-race', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
    const [replacement] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'archive-race', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));

    const [archived, superseded] = await Promise.all([
      withLegacyPermit(service, (permit) => service.archive([fact!.id], true, { permit })),
      withLegacyPermit(service, (permit) => service.supersedeRecords([fact!.id], { ...({ validTo: now, supersededBy: replacement!.id, now }), permit })),
    ]);
    expect([...archived.archived, ...archived.skipped]).toContain(fact!.id);
    expect(superseded.superseded).toEqual([fact!.id]);
    const node = await app.graph.getNode(fact!.id);
    expect(typeof node?.metadata?.archivedAt).toBe('number');
    expect(node?.metadata?.lifecycleState).toBe('superseded');
    expect(node?.metadata?.supersededBy).toBe(replacement!.id);
    expect(node?.validTo).toBe(now);

    await app.shutdown();
  });

  it('archive vs retire：锁内合并 metadata，终态 retired 且归档标志保留', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [fact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'archive-retire', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));

    const [archived, retired] = await Promise.all([
      withLegacyPermit(service, (permit) => service.archive([fact!.id], true, { permit })),
      withLegacyPermit(service, (permit) => service.retireRecords([fact!.id], { ...({ now }), permit })),
    ]);
    expect([...archived.archived, ...archived.skipped]).toContain(fact!.id);
    expect(retired.retired).toEqual([fact!.id]);
    const node = await app.graph.getNode(fact!.id);
    expect(typeof node?.metadata?.archivedAt).toBe('number');
    expect(node?.metadata?.lifecycleState).toBe('retired');
    expect(node?.validTo).toBe(now);

    await app.shutdown();
  });

  it('archive vs delete：删除最终优先，归档不能复活墓碑', async () => {
    const { app, service } = await makeService();
    const marker = `archive-delete-${Date.now()}`;
    const [fact] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: marker }], { permit }));
    const [archived, deleted] = await Promise.all([
      withLegacyPermit(service, (permit) => service.archive([fact!.id], true, { permit })),
      withLegacyPermit(service, (permit) => service.delete([fact!.id], { permit })),
    ]);
    expect(deleted.deleted).toEqual([fact!.id]);
    expect([...archived.archived, ...archived.skipped]).toContain(fact!.id);
    const node = await app.graph.getNode(fact!.id);
    expect(typeof node?.deletedAt).toBe('number');
    expect((await service.query({ query: marker, includeArchived: true })).memories
      .map((memory) => memory.id)).not.toContain(fact!.id);

    await app.shutdown();
  });

  it('并发 supersede vs delete：删除最终优先，validity 更新不能复活墓碑', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [fact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'race-delete', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
    const [replacement] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'race-delete', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));

    const [deleted, superseded] = await Promise.all([
      withLegacyPermit(service, (permit) => service.delete([fact!.id], { permit })),
      withLegacyPermit(service, (permit) => service.supersedeRecords([fact!.id], { ...({ validTo: now, supersededBy: replacement!.id }), permit })),
    ]);
    expect(deleted.deleted).toEqual([fact!.id]);
    const node = await app.graph.getNode(fact!.id);
    expect(typeof node?.deletedAt).toBe('number');
    // 若 supersede 先拿到锁，delete 仍会在其后写墓碑；若 delete 先，supersede 必须 skip。
    if (superseded.superseded.length === 0) {
      expect(superseded.skipped).toEqual([fact!.id]);
      expect(node?.metadata?.lifecycleState).toBeUndefined();
    }
    // GraphStore 层再补一刀：墓碑不能被 validity 更新复活。
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await expect(app.graph.updateNodeValidity(fact!.id, now + 1_000, {
      lifecycleState: 'active',
    })).resolves.toBeNull();
    expect(typeof (await app.graph.getNode(fact!.id))?.deletedAt).toBe('number');

    await app.shutdown();
  });

  it('并发 replay：同一 supersede 重放不重复 node_updated / supersedes 边', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [oldFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'replay-race', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
    const [newFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'replay-race', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));
    const updatedBefore = await countEvents(app, 'node_updated', (event) => event.data?.nodeId === oldFact!.id);
    const edgesBefore = (await app.graph.listEdges()).length;

    const [first, second] = await Promise.all([
      withLegacyPermit(service, (permit) => service.supersedeRecords([oldFact!.id], { ...({ validTo: now, supersededBy: newFact!.id }), permit })),
      withLegacyPermit(service, (permit) => service.supersedeRecords([oldFact!.id], { ...({ validTo: now, supersededBy: newFact!.id }), permit })),
    ]);
    expect(first.superseded).toEqual([oldFact!.id]);
    expect(second.superseded).toEqual([oldFact!.id]);
    expect(await countEvents(app, 'node_updated', (event) => event.data?.nodeId === oldFact!.id))
      .toBe(updatedBefore + 1);
    expect(await app.graph.listEdges()).toHaveLength(edgesBefore + 1);

    await app.shutdown();
  });

  it('core updateRecord 与 capability 一致：episode/observation content 不可变', async () => {
    const { app, service } = await makeService();
    const episodeText = `immutable-${Date.now()}`;
    const [episode] = await withLegacyPermit(service, (permit) => service.write([{ type: 'episode', content: episodeText }], { permit }));
    await expect(withLegacyPermit(service, (permit) => service.updateRecord({
      id: episode!.id,
      content: { episodeType: 'other', content: 'rewritten' },
    }, { permit }))).rejects.toMatchObject({ details: { code: 'immutable_content' } });
    const episodeNode = await app.graph.getNode(episode!.id);
    expect((episodeNode?.content as Record<string, unknown>)?.content).toBe(episodeText);

    const observationText = `immutable-obs-${Date.now()}`;
    const [observation] = await withLegacyPermit(service, (permit) => service.write([{ type: 'observation', content: observationText }], { permit }));
    await expect(withLegacyPermit(service, (permit) => service.updateRecord({
      id: observation!.id,
      content: { content: 'rewritten-observation' },
    }, { permit }))).rejects.toMatchObject({ details: { code: 'immutable_content' } });
    const observationNode = await app.graph.getNode(observation!.id);
    expect((observationNode?.content as Record<string, unknown>)?.content).toBe(observationText);

    // 非正文 metadata/tags 仍可更新。
    const updated = await withLegacyPermit(service, (permit) => service.updateRecord({
      id: episode!.id,
      metadata: { note: 'allowed' },
      tags: ['allowed-tag'],
    }, { permit }));
    expect(updated?.node.metadata?.note).toBe('allowed');

    await app.shutdown();
  });

  it('cache：A/B 两个 namespace 并发首次写互不覆盖；同内容后续稳定 NOOP', async () => {
    const { app, service } = await makeService();
    const markerA = `cache-a-${Date.now()}`;
    const markerB = `cache-b-${Date.now()}`;
    const recordA = {
      kind: 'fact' as const,
      namespace: 'agent:cache-a',
      content: { subject: 'cache', predicate: 'value', object: markerA },
    };
    const recordB = {
      kind: 'fact' as const,
      namespace: 'agent:cache-b',
      content: { subject: 'cache', predicate: 'value', object: markerB },
    };
    const [firstA, firstB] = await Promise.all([
      withLegacyPermit(service, (permit) => service.writeRecords([recordA], { permit })),
      withLegacyPermit(service, (permit) => service.writeRecords([recordB], { permit })),
    ]);
    expect(firstA[0]!.status).toBe('created');
    expect(firstB[0]!.status).toBe('created');

    const [secondA, secondB] = await Promise.all([
      withLegacyPermit(service, (permit) => service.writeRecords([recordA], { permit })),
      withLegacyPermit(service, (permit) => service.writeRecords([recordB], { permit })),
    ]);
    expect(secondA[0]).toMatchObject({ status: 'duplicate', id: firstA[0]!.id });
    expect(secondB[0]).toMatchObject({ status: 'duplicate', id: firstB[0]!.id });

    await app.shutdown();
  });

  it('cache：build 期间 invalidate 不安装旧快照，下一写重新扫描', async () => {
    const { app, service } = await makeService();
    const namespace = 'agent:cache-epoch';
    const record = {
      kind: 'fact' as const,
      namespace,
      content: { subject: 'cache', predicate: 'value', object: `epoch-${Date.now()}` },
    };
    const originalBegin = app.storage.beginConsistentRead.bind(app.storage);
    let scans = 0;
    const spy = jest.spyOn(app.storage, 'beginConsistentRead').mockImplementation(async () => {
      const view = await originalBegin();
      const originalList = view.listNodes.bind(view);
      return {
        ...view,
        listNodes: async (filter) => {
          scans += 1;
          const result = await originalList(filter);
          // 前三次扫描后模拟同步失效，迫使 build 放弃旧 epoch 快照。
          if (scans <= 3) app.sync.emit('sync-completed', {});
          return result;
        },
      };
    });
    try {
      const [created] = await withLegacyPermit(service, (permit) => service.writeRecords([record], { permit }));
      expect(created!.status).toBe('created');
      const scansAfterFirst = scans;
      expect(scansAfterFirst).toBeGreaterThanOrEqual(4);

      const [replayed] = await withLegacyPermit(service, (permit) => service.writeRecords([record], { permit }));
      expect(replayed).toMatchObject({ status: 'duplicate', id: created!.id });
      // 旧快照未被安装，下一写必须重新扫描后才能命中。
      expect(scans).toBeGreaterThan(scansAfterFirst);
    } finally {
      spy.mockRestore();
    }

    await app.shutdown();
  });

  it('cache：all-entity 快速路径把新实体同步进已有 namespace 缓存，mixed 写不重复', async () => {
    const { app, service } = await makeService();
    const namespace = 'agent:entity-cache';
    await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      namespace,
      content: { subject: 'cache', predicate: 'bootstrap', object: `bootstrap-${Date.now()}` },
    }], { permit }));
    const entityRecord = {
      kind: 'entity' as const,
      namespace,
      content: {
        entityType: 'organization' as const,
        name: `Cache Entity ${Date.now()}`,
        description: 'all-entity fast path',
      },
    };
    const [entity] = await withLegacyPermit(service, (permit) => service.writeRecords([entityRecord], { permit }));
    expect(entity!.status).toBe('created');

    const [mixedEntity, mixedFact] = await withLegacyPermit(service, (permit) => service.writeRecords([
      entityRecord,
      {
        kind: 'fact',
        namespace,
        content: { subject: 'cache', predicate: 'mixed', object: `mixed-${Date.now()}` },
      },
    ], { permit }));
    expect(mixedEntity).toMatchObject({ status: 'duplicate', id: entity!.id });
    expect(mixedFact!.status).toBe('created');

    await app.shutdown();
  });

  it('core updateRecord 修改 content 时重算 contentHash；旧内容不复用、新内容稳定 NOOP', async () => {
    const { app, service } = await makeService();
    const oldText = `content-hash-old-${Date.now()}`;
    const newText = `content-hash-new-${Date.now()}`;
    const [fact] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: oldText }], { permit }));
    const oldHash = (await app.graph.getNode(fact!.id))?.metadata?.contentHash;
    const updated = await withLegacyPermit(service, (permit) => service.updateRecord({
      id: fact!.id,
      content: { subject: 'user', predicate: 'note', object: newText },
    }, { permit }));
    expect(updated).not.toBeNull();
    expect(updated!.node.metadata?.contentHash).toBeDefined();
    expect(updated!.node.metadata?.contentHash).not.toBe(oldHash);

    const [oldAgain] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: oldText }], { permit }));
    expect(oldAgain!.id).not.toBe(fact!.id);
    const [newAgain] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: newText }], { permit }));
    expect(newAgain!.id).toBe(fact!.id);

    await app.shutdown();
  });

  it('supersede fail-closed：replacement 缺失/墓碑/retired/superseded/过期时都不标记旧记录', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const createTarget = async (label: string) => {
      const [node] = await withLegacyPermit(service, (permit) => service.writeRecords([{
        kind: 'fact',
        content: { subject: `gap-${label}`, predicate: 'value', object: 'old' },
        validFrom: now - 10_000,
      }], { permit }));
      return node!;
    };
    const createReplacement = async (label: string) => {
      const [node] = await withLegacyPermit(service, (permit) => service.writeRecords([{
        kind: 'fact',
        content: { subject: `gap-${label}`, predicate: 'value', object: 'new' },
        validFrom: now,
      }], { permit }));
      return node!;
    };

    const missingTarget = await createTarget('missing');
    expect(await withLegacyPermit(service, (permit) => service.supersedeRecords([missingTarget.id], { ...({
      validTo: now,
      supersededBy: 'missing-replacement',
    }), permit }))).toEqual({ superseded: [], skipped: [missingTarget.id] });
    expect((await app.graph.getNode(missingTarget.id))?.metadata?.supersededBy).toBeUndefined();

    const deletedTarget = await createTarget('deleted');
    const deletedReplacement = await createReplacement('deleted');
    await withLegacyPermit(service, (permit) => service.delete([deletedReplacement.id], { permit }));
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([deletedTarget.id], { ...({
      validTo: now,
      supersededBy: deletedReplacement.id,
    }), permit }))).skipped).toEqual([deletedTarget.id]);

    const retiredTarget = await createTarget('retired');
    const retiredReplacement = await createReplacement('retired');
    await withLegacyPermit(service, (permit) => service.retireRecords([retiredReplacement.id], { ...({ now }), permit }));
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([retiredTarget.id], { ...({
      validTo: now,
      supersededBy: retiredReplacement.id,
    }), permit }))).skipped).toEqual([retiredTarget.id]);

    const supersededTarget = await createTarget('superseded');
    const supersededReplacement = await createReplacement('superseded');
    const replacementOfReplacement = await createReplacement('superseded-2');
    await withLegacyPermit(service, (permit) => service.supersedeRecords([supersededReplacement.id], { ...({
      validTo: now,
      supersededBy: replacementOfReplacement.id,
    }), permit }));
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([supersededTarget.id], { ...({
      validTo: now,
      supersededBy: supersededReplacement.id,
    }), permit }))).skipped).toEqual([supersededTarget.id]);

    const expiredTarget = await createTarget('expired');
    const [expiredReplacement] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'gap-expired', predicate: 'value', object: 'expired' },
      validFrom: now - 10_000,
      validTo: now - 5_000,
    }], { permit }));
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([expiredTarget.id], { ...({
      validTo: now,
      supersededBy: expiredReplacement!.id,
    }), permit }))).skipped).toEqual([expiredTarget.id]);
    expect((await app.graph.listEdges()).filter((edge) => edge.relation === 'supersedes')).toHaveLength(1);

    await app.shutdown();
  });

  it('supersede 状态缺口：无 supersededBy 的 superseded、未知非 active 均 skip；同 active replacement 重放幂等', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [gapTarget] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'gap-state', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(gapTarget!.id, {
      metadata: { ...(gapTarget!.node?.metadata ?? {}), lifecycleState: 'superseded' },
    });
    const [replacement] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'gap-state', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([gapTarget!.id], { ...({
      validTo: now,
      supersededBy: replacement!.id,
    }), permit }))).skipped).toEqual([gapTarget!.id]);

    const [unknownTarget] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'unknown-state', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(unknownTarget!.id, {
      metadata: { lifecycleState: 'mystery' },
    });
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([unknownTarget!.id], { ...({
      validTo: now,
      supersededBy: replacement!.id,
    }), permit }))).skipped).toEqual([unknownTarget!.id]);

    const [replayTarget] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'replay-state', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
    const [replayReplacement] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'replay-state', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));
    const updatedBefore = await countEvents(app, 'node_updated', (event) => event.data?.nodeId === replayTarget!.id);
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([replayTarget!.id], { ...({
      validTo: now,
      supersededBy: replayReplacement!.id,
    }), permit }))).superseded).toEqual([replayTarget!.id]);
    expect((await withLegacyPermit(service, (permit) => service.supersedeRecords([replayTarget!.id], { ...({
      validTo: now - 1_000,
      supersededBy: replayReplacement!.id,
    }), permit }))).superseded).toEqual([replayTarget!.id]);
    expect(await countEvents(app, 'node_updated', (event) => event.data?.nodeId === replayTarget!.id))
      .toBe(updatedBefore + 1);

    await app.shutdown();
  });

  it('valid-time 边界：validFrom 含、validTo 不含；asOf 不改变 includeHistory 历史语义', async () => {
    const { app, service } = await makeService();
    const marker = `valid-window-${Date.now()}`;
    const [fact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'window', predicate: 'value', object: marker },
      validFrom: 1_000,
      validTo: 2_000,
    }], { permit }));
    expect((await service.query({ query: marker, asOf: 1_000 })).memories.map((memory) => memory.id))
      .toEqual([fact!.id]);
    expect((await service.query({ query: marker, asOf: 1_999 })).memories.map((memory) => memory.id))
      .toEqual([fact!.id]);
    expect((await service.query({ query: marker, asOf: 2_000 })).memories).toHaveLength(0);
    expect((await service.query({ query: marker, asOf: 2_000, includeHistory: true })).memories
      .map((memory) => memory.id)).toEqual([fact!.id]);

    await app.shutdown();
  });

  it('无文本 includeHistory 不泄漏墓碑；delete 幂等不重复 node_deleted', async () => {
    const { app, service } = await makeService();
    const [fact] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: `tombstone-${Date.now()}` }], { permit }));

    const first = await withLegacyPermit(service, (permit) => service.delete([fact!.id, fact!.id], { permit }));
    expect(first.deleted).toEqual([fact!.id]);
    const deletedEvents = await countEvents(app, 'node_deleted', (event) => event.data?.nodeId === fact!.id);
    expect(deletedEvents).toBe(1);

    const leaked = await service.query({ types: ['fact'], includeHistory: true });
    expect(leaked.memories.map((memory) => memory.id)).not.toContain(fact!.id);

    const second = await withLegacyPermit(service, (permit) => service.delete([fact!.id], { permit }));
    expect(second.deleted).toEqual([fact!.id]);
    expect(await countEvents(app, 'node_deleted', (event) => event.data?.nodeId === fact!.id))
      .toBe(1);

    // superseded/retired 记录仍允许删除（墓碑传播优先）。
    const [oldFact] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: `delete-retired-${Date.now()}` }], { permit }));
    await withLegacyPermit(service, (permit) => service.retireRecords([oldFact!.id], { permit }));
    expect((await withLegacyPermit(service, (permit) => service.delete([oldFact!.id], { permit }))).deleted).toEqual([oldFact!.id]);
    expect(typeof (await app.graph.getNode(oldFact!.id))?.deletedAt).toBe('number');

    await app.shutdown();
  });

  it('detail recordIds 在 supersede/retire 后仍可回溯', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [oldFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'detail', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
    const [newFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'detail', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));
    const detail = await withLegacyPermit(service, (permit) => service.writeDetails([{
      domain: 'default',
      detailKind: 'raw_chunk',
      role: 'user',
      text: '证据文本 old',
      recordIds: [oldFact!.id],
    }], { permit }));
    expect(detail.results[0]).toMatchObject({ status: 'created' });
    const detailId = detail.results[0]!.id;
    const newDetail = await withLegacyPermit(service, (permit) => service.writeDetails([{
      domain: 'default',
      detailKind: 'raw_chunk',
      role: 'user',
      text: '证据文本 new',
      recordIds: [newFact!.id],
    }], { permit }));
    expect(newDetail.results[0]).toMatchObject({ status: 'created' });
    const newDetailId = newDetail.results[0]!.id;

    await withLegacyPermit(service, (permit) => service.supersedeRecords([oldFact!.id], { ...({ validTo: now, supersededBy: newFact!.id, now }), permit }));
    const byOld = await service.listDetails({ recordIds: [oldFact!.id] });
    expect(byOld.details.map((entry) => entry.id)).toContain(detailId);
    expect((await service.getDetail(detailId!, { includeText: true }))?.text).toContain('证据文本');

    await withLegacyPermit(service, (permit) => service.retireRecords([newFact!.id], { ...({ now: now + 1_000 }), permit }));
    const byNew = await service.listDetails({ recordIds: [newFact!.id] });
    expect(byNew.details.map((entry) => entry.id)).toContain(newDetailId);
    expect((await service.getDetail(newDetailId!, { includeText: true }))?.text).toContain('证据文本 new');

    // 级联只针对本次 newlyDeleted；重复 delete/重复输入 id 不再重复级联。
    const removed = await withLegacyPermit(service, (permit) => service.delete([oldFact!.id, oldFact!.id], { permit }));
    expect(removed.deleted).toEqual([oldFact!.id]);
    expect(removed.detailsDeleted).toEqual(expect.arrayContaining([detailId]));
    const removedAgain = await withLegacyPermit(service, (permit) => service.delete([oldFact!.id], { permit }));
    expect(removedAgain.deleted).toEqual([oldFact!.id]);
    expect(removedAgain.detailsDeleted).toBeUndefined();

    await app.shutdown();
  });

  it('乱序同步：落后/重复的 node_updated 不覆盖已落库的 supersede 状态', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const [oldFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'ooo', predicate: 'value', object: 'old' }, validFrom: now - 10_000,
    }], { permit }));
    const events = await app.eventLog.listEvents();
    const created = events.find((event) => event.type === 'node_created'
      && (event.data?.node as { id?: string } | undefined)?.id === oldFact!.id);
    expect(created).toBeDefined();
    const beforeSupersede = created!.data.node as Record<string, unknown>;

    const [newFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact', content: { subject: 'ooo', predicate: 'value', object: 'new' }, validFrom: now,
    }], { permit }));
    await withLegacyPermit(service, (permit) => service.supersedeRecords([oldFact!.id], { ...({ validTo: now, supersededBy: newFact!.id, now }), permit }));

    const staleEvent: Event = {
      ...created!,
      id: `${created!.id}-stale`,
      type: 'node_updated',
      data: { nodeId: oldFact!.id, newVersion: beforeSupersede },
    };
    const applied = await applyRemoteEvent(app.storage, staleEvent);
    expect(applied.status).not.toBe('applied');
    const node = await app.graph.getNode(oldFact!.id);
    expect(node?.metadata?.lifecycleState).toBe('superseded');
    expect(node?.metadata?.supersededBy).toBe(newFact!.id);
    expect(node?.validTo).toBe(now);

    await app.shutdown();
  });
});
