// P1b-2-1 生命周期闭环：非 fact retire、legacy 读面、entity eligibility、
// skills/profile 与 explicit history/asOf 语义。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mebular } from '../../src/mebular.js';
import { IdentityManager } from '../../src/crypto/IdentityManager.js';
import { MemoryService } from '../../src/memory/MemoryService.js';
import { MemoryStore, isLifecycleInactive } from '../../src/memory/MemoryStore.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

jest.setTimeout(60000);

const OPEN_VALID_TO = 9999999999999;

describe('P1b-2-1 生命周期闭环', () => {
  let dir: string;
  let masterKeys: { userMasterKey: Uint8Array; userMasterPrivateKey: CryptoKey };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mebular-p1b2-lifecycle-'));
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

  it('legacy supersededBy/retiredAt（validTo 开放）默认全部读面排除；history/asOf 语义分离', async () => {
    const { app, service } = await makeService();
    const now = Date.now();
    const marker = `legacy-inactive-${now}`;
    const [anchor] = await withLegacyPermit(service, (permit) => service.write([{ type: 'fact', content: `${marker}-anchor` }], { permit }));

// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const legacySuperseded = await app.graph.createNode('fact', {
      subject: 'legacy', predicate: 'superseded', object: `${marker}-superseded`,
    }, undefined, { namespace: 'default', validFrom: now - 10_000 });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(legacySuperseded.id, {
      metadata: { supersededBy: anchor!.id, supersededAt: now - 1_000 },
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const legacyRetired = await app.graph.createNode('fact', {
      subject: 'legacy', predicate: 'retired', object: `${marker}-retired`,
    }, undefined, { namespace: 'default', validFrom: now - 10_000 });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(legacyRetired.id, {
      metadata: { retiredAt: now - 1_000 },
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    const legacyEpisode = await app.graph.createNode('episode', {
      episodeType: 'other', content: `${marker}-episode`,
    }, undefined, { namespace: 'default' });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.updateNode(legacyEpisode.id, {
      metadata: { retiredAt: now - 1_000 },
    });

    expect(isLifecycleInactive(await app.graph.getNode(anchor!.id))).toBe(false);
    expect(isLifecycleInactive(await app.graph.getNode(legacySuperseded.id))).toBe(true);
    expect(isLifecycleInactive({ metadata: { lifecycleState: 'merged' } })).toBe(true);

    // validTo 仍开放：旧实现在默认 query/listActiveFacts 会泄漏。
    expect((await app.graph.getNode(legacySuperseded.id))?.validTo).toBe(OPEN_VALID_TO);
    expect((await service.query({ query: marker })).memories.map((memory) => memory.id))
      .not.toEqual(expect.arrayContaining([legacySuperseded.id, legacyRetired.id, legacyEpisode.id]));
    expect((await service.search({ query: marker })).memories.map((memory) => memory.id))
      .not.toContain(legacySuperseded.id);
    expect((await service.query({ types: ['fact'] })).memories.map((memory) => memory.id))
      .not.toEqual(expect.arrayContaining([legacySuperseded.id, legacyRetired.id]));
    expect((await service.query({ types: ['episode'] })).memories.map((memory) => memory.id))
      .not.toContain(legacyEpisode.id);
    expect((await app.graph.listNodes({ type: 'fact' })).length).toBeGreaterThanOrEqual(3);
    expect((await service.listRecords()).nodes.map((node) => node.id))
      .not.toEqual(expect.arrayContaining([legacySuperseded.id, legacyRetired.id, legacyEpisode.id]));

    // listActiveFacts 同样排除 legacy transition。
    const activeFacts = await new MemoryStore(app.graph).listActiveFacts();
    expect(activeFacts.map((fact) => fact.id)).not.toEqual(
      expect.arrayContaining([legacySuperseded.id, legacyRetired.id]),
    );

    // 显式历史：全部返回（含非 fact）。
    const history = await service.listRecords({ includeHistory: true });
    expect(history.nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining([legacySuperseded.id, legacyRetired.id, legacyEpisode.id]),
    );
    expect((await service.query({ query: marker, includeHistory: true })).memories.map((memory) => memory.id))
      .toEqual(expect.arrayContaining([legacySuperseded.id, legacyRetired.id, legacyEpisode.id]));

    // fact 的 asOf < retiredAt/supersededAt 仍按 valid-time 历史返回。
    const before = await service.query({ query: marker, asOf: now - 2_000 });
    expect(before.memories.map((memory) => memory.id)).toEqual(
      expect.arrayContaining([legacySuperseded.id, legacyRetired.id]),
    );
    // 非 fact 的 asOf 不回卷 lifecycle。
    expect(before.memories.map((memory) => memory.id)).not.toContain(legacyEpisode.id);
    const after = await service.query({ query: marker, asOf: now - 500 });
    expect(after.memories.map((memory) => memory.id)).not.toEqual(
      expect.arrayContaining([legacySuperseded.id, legacyRetired.id, legacyEpisode.id]),
    );

    // graph 默认排除 inactive 端点；显式 includeHistory 才保留节点与边。
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.createEdge(anchor!.id, legacySuperseded.id, 'related_to');
    const graphDefault = await service.graph(anchor!.id, { maxDepth: 1 });
    expect(graphDefault.visitedNodes.map((node) => node.id)).not.toContain(legacySuperseded.id);
    expect(graphDefault.visitedEdges.some((edge) => edge.target === legacySuperseded.id)).toBe(false);
    const graphHistory = await service.graph(anchor!.id, { maxDepth: 1, includeHistory: true });
    expect(graphHistory.visitedNodes.map((node) => node.id)).toContain(legacySuperseded.id);
    expect(graphHistory.visitedEdges.some((edge) => edge.target === legacySuperseded.id)).toBe(true);

    await app.shutdown();
  });

  it('非 fact retire：metadata-only 保留 archivedAt/validTo，entity/skill/profile/canonical 不再复用', async () => {
    const { app, service } = await makeService();
    const marker = `nonfact-retire-${Date.now()}`;
    const [skill] = await withLegacyPermit(service, (permit) => service.write([{
      type: 'skill',
      content: `${marker}-skill\nstep`,
      metadata: { category: 'ops' },
    }], { permit }));
    const [episode] = await withLegacyPermit(service, (permit) => service.write([{
      type: 'episode',
      content: `${marker}-episode`,
      metadata: { episodeType: 'other' },
    }], { permit }));
    const [observation] = await withLegacyPermit(service, (permit) => service.write([{
      type: 'observation',
      content: `${marker}-observation`,
    }], { permit }));
    const [entity] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'entity',
      content: {
        entityType: 'organization',
        name: 'Acme',
        properties: { aliases: ['Acme Corp'] },
      },
    }], { permit }));
    const [userEntity] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'entity',
      content: {
        entityType: 'user',
        name: 'user',
        properties: { theme: 'dark' },
      },
    }], { permit }));
    await withLegacyPermit(service, (permit) => service.archive([skill!.id], true, { permit }));
    const skillDetail = await withLegacyPermit(service, (permit) => service.writeDetails([{
      domain: 'default',
      detailKind: 'raw_chunk',
      role: 'user',
      text: `${marker} skill evidence`,
      recordIds: [skill!.id],
    }], { permit }));
    const episodeDetail = await withLegacyPermit(service, (permit) => service.writeDetails([{
      domain: 'default',
      detailKind: 'raw_chunk',
      role: 'user',
      text: `${marker} episode evidence`,
      recordIds: [episode!.id],
    }], { permit }));
    expect(skillDetail.results[0]).toMatchObject({ status: 'created' });
    expect(episodeDetail.results[0]).toMatchObject({ status: 'created' });
    const [seedFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'Acme Corp', predicate: 'status', object: `${marker}-fact` },
    }], { permit }));
    const [otherAcmeFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'Acme Corp', predicate: 'owner', object: `${marker}-other` },
    }], { permit }));

    const skillBefore = await app.graph.getNode(skill!.id);
    const episodeBefore = await app.graph.getNode(episode!.id);
    const observationBefore = await app.graph.getNode(observation!.id);
    expect(await service.skills({ includeArchived: true })).toHaveLength(1);
    expect((await service.profile()).properties).toEqual({ theme: 'dark' });
    expect(await service.resolveCanonicalEntityForWrite({
      keys: ['Acme'], namespace: 'default',
    })).toMatchObject({ status: 'unique', entity: { id: entity!.id } });
    const beforeFilter = await service.query({ types: ['fact'], filters: { entity: 'Acme' } });
    expect(beforeFilter.memories.map((memory) => memory.id)).toEqual(
      expect.arrayContaining([seedFact!.id, otherAcmeFact!.id]),
    );

    const retireAt = Math.max(Date.now(), (skillBefore?.updatedAt ?? 0) + 1);
    const beforeEvents = (await app.eventLog.listEvents()).length;
    const result = await withLegacyPermit(service, (permit) => service.retireRecords([skill!.id, episode!.id, observation!.id, entity!.id, userEntity!.id], { ...({ now: retireAt, reason: 'cleanup', actor: 'user' }), permit }));
    expect(result.retired.sort()).toEqual(
      [skill!.id, episode!.id, observation!.id, entity!.id, userEntity!.id].sort(),
    );
    expect(result.skipped).toEqual([]);
    // 5 条非 fact，各一条 node_updated；无额外事件。
    expect((await app.eventLog.listEvents()).length).toBe(beforeEvents + 5);

    for (const [id, before] of [
      [skill!.id, skillBefore],
      [episode!.id, episodeBefore],
      [observation!.id, observationBefore],
    ] as const) {
      const after = await app.graph.getNode(id);
      expect(after?.validTo).toBe(before?.validTo);
      expect(after?.metadata).toMatchObject({
        lifecycleState: 'retired',
        retiredAt: retireAt,
        retiredBy: 'user',
        retiredReason: 'cleanup',
      });
    }
    // 归档标志正交保留。
    expect((await app.graph.getNode(skill!.id))?.metadata?.archivedAt).toBe(skillBefore?.metadata?.archivedAt);
    // detail/citation 仍可按 recordId 回溯，不因 retire 级联删除。
    const skillDetails = await service.listDetails({ recordIds: [skill!.id] });
    expect(skillDetails.details.map((entry) => entry.id)).toContain(skillDetail.results[0]!.id);
    const episodeDetails = await service.listDetails({ recordIds: [episode!.id] });
    expect(episodeDetails.details.map((entry) => entry.id)).toContain(episodeDetail.results[0]!.id);

    // 默认读面排除；显式历史仍可回溯。
    expect(await service.skills()).toHaveLength(0);
    expect(await service.skills({ includeArchived: true })).toHaveLength(0);
    expect((await service.query({ types: ['episode'], asOf: retireAt - 1 })).memories).toHaveLength(0);
    expect((await service.query({ types: ['episode'], includeHistory: true })).memories
      .map((memory) => memory.id)).toContain(episode!.id);
    expect((await service.profile()).properties).toEqual({});

    // canonical resolver / write index 不再把 retired entity 当作 survivor。
    expect(await service.resolveCanonicalEntityForWrite({
      keys: ['Acme'], namespace: 'default',
    })).toEqual({ status: 'none' });
    const index = service.createCanonicalEntityWriteIndex('default');
    expect(await index.resolve(['Acme'])).toEqual({ status: 'none' });

    // filters.entity alias 展开不再复用 retired entity。
    const afterFilter = await service.query({ types: ['fact'], filters: { entity: 'Acme' } });
    expect(afterFilter.memories.map((memory) => memory.id)).not.toEqual(
      expect.arrayContaining([seedFact!.id, otherAcmeFact!.id]),
    );

    // 重放幂等：无新事件。
    const eventsAfter = (await app.eventLog.listEvents()).length;
    expect(await withLegacyPermit(service, (permit) => service.retireRecords([skill!.id, entity!.id], { ...({ now: retireAt + 1_000 }), permit })))
      .toEqual({ retired: [], skipped: [skill!.id, entity!.id] });
    expect((await app.eventLog.listEvents()).length).toBe(eventsAfter);

    await app.shutdown();
  });

  it('retired entity 不再作为 query graph 扩展种子', async () => {
    const { app, service } = await makeService();
    const marker = `graph-inactive-entity-${Date.now()}`;
    const [entity] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'entity',
      content: {
        entityType: 'organization',
        name: 'GraphAcme',
        properties: { aliases: ['Graph Acme'] },
      },
    }], { permit }));
    const [seed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'Graph Acme', predicate: 'mentions', object: marker },
    }], { permit }));
    const [neighbor] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject: 'graph', predicate: 'neighbor', object: 'unrelated-neighbor' },
    }], { permit }));
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await app.graph.createEdge(entity!.id, neighbor!.id, 'related_to');

    const expanded = await service.query({ query: marker });
    expect(expanded.memories.map((memory) => memory.id)).toContain(neighbor!.id);
    expect(expanded.memories.map((memory) => memory.id)).toContain(seed!.id);

    await withLegacyPermit(service, (permit) => service.retireRecords([entity!.id], { ...({ now: Date.now() }), permit }));
    const after = await service.query({ query: marker });
    expect(after.memories.map((memory) => memory.id)).toContain(seed!.id);
    expect(after.memories.map((memory) => memory.id)).not.toContain(neighbor!.id);

    await app.shutdown();
  });
});
