import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Mebular, IdentityManager, MemoryService } from '../../src/index.js';
import { JsonFileStorage } from '../../src/storage/JsonFileStorage.js';
import { EventLog, computeEventId } from '../../src/eventlog/EventLog.js';
import { applyRemoteEvent } from '../../src/sync/apply.js';
import type { Event } from '../../src/types/event.js';

jest.setTimeout(60000);
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeApp(): Promise<{ dir: string; app: Mebular; service: MemoryService }> {
  const dir = await mkdtemp(join(tmpdir(), 'ab-integration-'));
  dirs.push(dir);
  const master = await new IdentityManager().generateUserMasterKey();
  const app = new Mebular({
    storagePath: join(dir, 'store.jsonl'),
    deviceId: 'device-A',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false, syncStatePath: join(dir, 'sync-state.json') },
  });
  await app.initialize();
  return { dir, app, service: new MemoryService(app) };
}

describe('AB 集成：GraphStore / MemoryService / EventLog / Sync 旁路写', () => {
  it('GraphStore 每个逻辑写单 batch +1 epoch；EventLog 本地事件恰好一次发射；duplicate/remote 不发射；listener 异常隔离', async () => {
    const { app } = await makeApp();
    const storage = app.storage;
    const coordinator = storage.getCoordinator();
    const log = app.eventLog;
    let emitted = 0;
    const received: string[] = [];
    log.on('event-appended', (event: Event) => {
      emitted += 1;
      received.push(event.type);
    });
    const thrower = () => {
      throw new Error('listener boom');
    };
    log.on('event-appended', thrower);
    const stable = jest.fn(() => undefined);
    log.on('event-appended', stable as never);

    const epoch0 = await storage.getCommittedWriteEpoch();
    let node: Awaited<ReturnType<typeof app.graph.createNode>> | undefined;
    await coordinator.withWriteLock(async (session) => {
      node = await app.graph.createNode('fact', { subject: 's', predicate: 'p', object: 'o' }, undefined, { namespace: 'default' }, session.permit);
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
    expect(emitted).toBe(1);
    expect(stable).toHaveBeenCalledTimes(1);
    expect(received).toEqual(['node_created']);
    expect((await storage.listEvents())).toHaveLength(1);

    await coordinator.withWriteLock(async (session) => {
      await app.graph.updateNode(node!.id, { content: { subject: 's', predicate: 'p', object: 'o2' } }, session.permit);
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(epoch0 + 2);
    expect(emitted).toBe(2);
    expect(received).toEqual(['node_created', 'node_updated']);

    // EventLog.append 经同一 batch 引擎只发射一次（不双发）
    await coordinator.withWriteLock(async (session) => {
      await log.append({ type: 'node_created', data: { nodeId: 'custom-1' }, namespace: 'default' }, session.permit);
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(epoch0 + 3);
    expect(emitted).toBe(3);
    expect(received[2]).toBe('node_created');

    // appendRemote duplicate 不写 event、不增 epoch、不发射
    const events = await storage.listEvents();
    const remoteEvent = events[0]!;
    await coordinator.withWriteLock(async (session) => {
      expect(await log.appendRemote(remoteEvent, session.permit)).toBe('duplicate');
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(epoch0 + 3);
    expect(emitted).toBe(3);
    log.off('event-appended', thrower);
    log.off('event-appended', stable as never);
    await app.shutdown();
  });

  it('MemoryService.writeRecords 多记录单请求单 batch（epoch +1）；updateRecord 带 marker 单 batch', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    const epoch0 = await app.storage.getCommittedWriteEpoch();
    let stored: Array<{ id: string }> = [];
    await coordinator.withWriteLock(async (session) => {
      stored = await service.writeRecords([
        { kind: 'fact', content: { subject: 's', predicate: 'p', object: 'one' } },
        { kind: 'fact', content: { subject: 's', predicate: 'p', object: 'two' } },
      ], { permit: session.permit });
    });
    expect(stored).toHaveLength(2);
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
    expect((await app.storage.listEvents()).length).toBe(2);

    const epoch1 = await app.storage.getCommittedWriteEpoch();
    const marker = { v: 2, scopeHash: 'a'.repeat(64), requestHash: 'b'.repeat(64), kind: 'update', at: 1 };
    await coordinator.withWriteLock(async (session) => {
      const updated = await service.updateRecord({
        id: stored[0]!.id,
        content: { subject: 's', predicate: 'p', object: 'one-updated' },
        metadata: { idempotency: marker },
      }, { permit: session.permit });
      expect(updated?.node.content).toMatchObject({ object: 'one-updated' });
    });
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch1 + 1);
    const node = await app.graph.getNode(stored[0]!.id);
    expect(node?.metadata?.idempotency).toMatchObject(marker);
    await app.shutdown();
  });

  it('applyRemoteEvent 单 batch exactEvent+projection；duplicate 零写零 epoch；SyncManager persistSyncState 不改 storageWriteEpoch', async () => {
    const { app } = await makeApp();
    const storage = app.storage;
    const coordinator = storage.getCoordinator();
    const remoteNode = {
      id: 'remote-node-1',
      type: 'fact',
      content: { subject: 'r', predicate: 'p', object: 'remote' },
      labels: [],
      createdBy: 'device-B',
      signature: '',
      createdAt: 500,
      updatedAt: 500,
      validFrom: 500,
      validTo: 9999999999999,
      tags: [],
      namespace: 'default',
    };
    const unsigned = {
      type: 'node_created',
      data: { node: remoteNode },
      timestamp: 500,
      vectorClock: { 'device-B': 1 },
      author: 'device-B',
      namespace: 'default',
    };
    const remoteEvent: Event = {
      ...unsigned,
      id: await computeEventId(unsigned),
      signature: '',
    };
    const epoch0 = await storage.getCommittedWriteEpoch();
    let result: Awaited<ReturnType<typeof applyRemoteEvent>> | null = null;
    await coordinator.withWriteLock(async (session) => {
      result = await applyRemoteEvent(storage, remoteEvent, session.permit);
    });
    expect(result!.status).toBe('applied');
    expect(await storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
    expect((await storage.getNode('remote-node-1'))?.content).toMatchObject({ object: 'remote' });
    expect((await storage.listEvents()).length).toBe(1);

    const epoch1 = await storage.getCommittedWriteEpoch();
    await coordinator.withWriteLock(async (session) => {
      const dup = await applyRemoteEvent(storage, remoteEvent, session.permit);
      expect(dup.status).toBe('duplicate');
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(epoch1);
    expect((await storage.listEvents()).length).toBe(1);

    // 旁路 sync-state 文件写（temp+fsync+rename）不计入 storageWriteEpoch
    await app.sync.resetPeerWatermarks('device-B');
    expect(await storage.getCommittedWriteEpoch()).toBe(epoch1);
    const dir = (app as unknown as { config: { sync: { syncStatePath: string } } }).config.sync.syncStatePath;
    expect((await stat(dir)).isFile()).toBe(true);
    const parsed = JSON.parse(await readFile(dir, 'utf-8'));
    expect(parsed.version).toBe(2);
    await app.shutdown();
  });

  it('WritePermit release 等待 in-flight 写 settle；adapter durable 失锁失败零写', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ab-permit-'));
    dirs.push(dir);
    const path = join(dir, 'store.jsonl');
    let delay = false;
    const storage = await JsonFileStorage.open(path, {
      faultHook: async (phase) => {
        if (delay && phase === 'json-append') {
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      },
    });
    const coordinator = storage.getCoordinator();
    const node = {
      id: 'slow-1',
      type: 'fact',
      content: { text: 'slow' },
      labels: [],
      createdBy: 'd',
      signature: '',
      createdAt: 1,
      updatedAt: 1,
      validFrom: 1,
      validTo: 9999999999999,
      tags: [],
    };
    delay = true;
    let started: Promise<void> | null = null;
    const start = Date.now();
    await coordinator.withWriteLock(async (session) => {
      // 不 await：释放前必须等待 in-flight settle
      started = storage.putNode(node, session.permit);
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(70);
    await started;
    expect((await storage.getNode('slow-1'))?.content).toMatchObject({ text: 'slow' });
    // 锁文件已释放
    await expect(stat(join(dir, 'store.jsonl.writer.lock'))).rejects.toThrow();
    await storage.close();
  });

  it('author clock/vectorClock 跨 EventLog 实例交错严格递增无重复缺失（JSON 存储）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ab-clock-'));
    dirs.push(dir);
    const path = join(dir, 'store.jsonl');
    const storage = await JsonFileStorage.open(path);
    const logA = await EventLog.restore(storage, 'device-A');
    const logB = await EventLog.restore(storage, 'device-A');
    const coordinator = storage.getCoordinator();
    for (let i = 0; i < 10; i += 1) {
      await coordinator.withWriteLock(async (session) => {
        await logA.append({ type: 'node_created', data: { i } }, session.permit);
      });
      await coordinator.withWriteLock(async (session) => {
        await logB.append({ type: 'node_created', data: { i } }, session.permit);
      });
    }
    const events = await storage.listEvents();
    expect(events).toHaveLength(20);
    const aCounters = events.map((e) => e.vectorClock['device-A']);
    expect(aCounters).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    const meta = await storage.getAuthorClock();
    expect(meta.authorCounter).toBe(20);
    expect(meta.vectorClock['device-A']).toBe(20);
    // reopen 恢复不回退
    await storage.close();
    const storage2 = await JsonFileStorage.open(path);
    const logA2 = await EventLog.restore(storage2, 'device-A');
    const next = await storage2.getCoordinator().withWriteLock(async (session) =>
      logA2.append({ type: 'node_created', data: { after: true } }, session.permit));
    expect(next.vectorClock['device-A']).toBe(21);
    await storage2.close();
    void createHash;
  });
});


describe('AB P1 修复回归：单 batch 原子 / contentHash epoch 缓存 / snapshot digest', () => {
  it('writeRecords supersedes、updateRecord(content+tags+validTo)、retire/archive/delete 多 id 均单 commit', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    const spy = jest.spyOn(app.storage, 'commitDurableBatch');
    try {
      let oldFact: Awaited<ReturnType<typeof service.writeRecords>>[number] | undefined;
      await coordinator.withWriteLock(async (session) => {
        [oldFact] = await service.writeRecords([{
          kind: 'fact',
          content: { subject: 's', predicate: 'p', object: 'old' },
          tags: ['tag-a'],
        }], { permit: session.permit });
      });
      const epoch0 = await app.storage.getCommittedWriteEpoch();

      // 1) 新 fact + supersedes 旧 fact 同一个 commit（含 validity update + edge）
      spy.mockClear();
      let newFact: Awaited<ReturnType<typeof service.writeRecords>>[number] | undefined;
      await coordinator.withWriteLock(async (session) => {
        [newFact] = await service.writeRecords([{
          kind: 'fact',
          content: { subject: 's', predicate: 'p', object: 'new' },
          supersedes: [oldFact!.id],
          supersedeOptions: { reason: 'supersede', now: Date.now() },
        }], { permit: session.permit });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
      expect(newFact?.superseded).toEqual([oldFact!.id]);
      const oldAfter = await app.graph.getNode(oldFact!.id);
      expect(oldAfter?.metadata?.supersededBy).toBe(newFact!.id);
      expect(oldAfter?.metadata?.lifecycleState).toBe('superseded');
      const supersedeEdges = await app.graph.listEdges({ source: newFact!.id, relation: 'supersedes' });
      expect(supersedeEdges.map((e) => e.target)).toContain(oldFact!.id);

      // 2) updateRecord content + tags + validTo 单 commit（独立 fact，避免已 superseded 不可重开）
      let updateBase: Awaited<ReturnType<typeof service.writeRecords>>[number] | undefined;
      await coordinator.withWriteLock(async (session) => {
        [updateBase] = await service.writeRecords([{
          kind: 'fact',
          content: { subject: 'u', predicate: 'p', object: 'before' },
          tags: ['tag-a'],
        }], { permit: session.permit });
      });
      const epoch1 = await app.storage.getCommittedWriteEpoch();
      spy.mockClear();
      await coordinator.withWriteLock(async (session) => {
        const updated = await service.updateRecord({
          id: updateBase!.id,
          content: { subject: 'u', predicate: 'p', object: 'after' },
          tags: ['tag-b'],
          validTo: Date.now() + 10_000,
        }, { permit: session.permit });
        expect(updated?.node.content).toMatchObject({ object: 'after' });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch1 + 1);
      const updatedNode = await app.graph.getNode(updateBase!.id);
      expect(updatedNode?.tags).toEqual(['tag-b']);
      expect(updatedNode?.validTo).toBeGreaterThan(Date.now());

      // 3) retire/archive/delete 多 id 各单 commit
      let facts: Awaited<ReturnType<typeof service.writeRecords>> = [];
      await coordinator.withWriteLock(async (session) => {
        facts = await service.writeRecords([
          { kind: 'fact', content: { subject: 's2', predicate: 'p', object: 'a' } },
          { kind: 'fact', content: { subject: 's2', predicate: 'p', object: 'b' } },
        ], { permit: session.permit });
      });
      let epoch = await app.storage.getCommittedWriteEpoch();
      spy.mockClear();
      await coordinator.withWriteLock(async (session) => {
        await service.retireRecords(facts.map((f) => f.id), { now: Date.now(), reason: 'test', permit: session.permit });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch + 1);
      for (const fact of facts) expect((await app.graph.getNode(fact.id))?.metadata?.lifecycleState).toBe('retired');
      epoch = await app.storage.getCommittedWriteEpoch();
      // 归档 retired? archive skips deleted only; retired can be archived; reset not needed
      spy.mockClear();
      await coordinator.withWriteLock(async (session) => {
        await service.archive(facts.map((f) => f.id), true, { permit: session.permit });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch + 1);
      epoch = await app.storage.getCommittedWriteEpoch();
      spy.mockClear();
      await coordinator.withWriteLock(async (session) => {
        await service.delete(facts.map((f) => f.id), { permit: session.permit });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch + 1);
      for (const fact of facts) expect((await app.graph.getNode(fact.id))?.deletedAt).toBeGreaterThan(0);

      // 4) 子写失败（commit 抛错）零部分投影/零 epoch
      let failBase: Awaited<ReturnType<typeof service.writeRecords>>[number] | undefined;
      await coordinator.withWriteLock(async (session) => {
        [failBase] = await service.writeRecords([{
          kind: 'fact', content: { subject: 'f', predicate: 'p', object: 'base' },
        }], { permit: session.permit });
      });
      const beforeFailEpoch = await app.storage.getCommittedWriteEpoch();
      const failSpy = jest.spyOn(app.storage, 'commitDurableBatch').mockRejectedValueOnce(new Error('injected commit failure'));
      await expect(coordinator.withWriteLock(async (session) => {
        await service.writeRecords([{
          kind: 'fact',
          content: { subject: 'f', predicate: 'p', object: 'new-fail' },
          supersedes: [failBase!.id],
          supersedeOptions: { now: Date.now() },
        }], { permit: session.permit });
      })).rejects.toThrow('injected commit failure');
      failSpy.mockRestore();
      expect(await app.storage.getCommittedWriteEpoch()).toBe(beforeFailEpoch);
      expect((await app.graph.getNode(failBase!.id))?.metadata?.supersededBy).toBeUndefined();
      const allNodes = await app.storage.listNodes();
      expect(allNodes.some((n) => (n.content as { object?: string })?.object === 'new-fail')).toBe(false);
    } finally {
      spy.mockRestore();
      await app.shutdown();
    }
  });

  it('contentHash 去重缓存：冷启动/双 MemoryService/写后命中均 NOOP（epoch 不变）', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    const record = {
      kind: 'entity' as const,
      content: { entityType: 'organization', name: 'Same Entity', properties: { aliases: ['same-entity'] } },
      namespace: 'default',
    };
    let firstId = '';
    await coordinator.withWriteLock(async (session) => {
      const [stored] = await service.writeRecords([record], { permit: session.permit });
      firstId = stored!.id;
    });
    const epoch1 = await app.storage.getCommittedWriteEpoch();
    // 同实例再次写
    await coordinator.withWriteLock(async (session) => {
      const [again] = await service.writeRecords([record], { permit: session.permit });
      expect(again!.status).toBe('duplicate');
      expect(again!.id).toBe(firstId);
    });
    // 第二个 MemoryService（冷缓存）同内容
    const service2 = new MemoryService(app);
    await coordinator.withWriteLock(async (session) => {
      const [again] = await service2.writeRecords([record], { permit: session.permit });
      expect(again!.status).toBe('duplicate');
      expect(again!.id).toBe(firstId);
    });
    // 再冷启动第三个实例
    const service3 = new MemoryService(app);
    await coordinator.withWriteLock(async (session) => {
      const [again] = await service3.writeRecords([record], { permit: session.permit });
      expect(again!.status).toBe('duplicate');
      expect(again!.id).toBe(firstId);
    });
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch1);
    await app.shutdown();
  });

  it('applySnapshot：同 id/updatedAt 不同 content 生成不同 operationId/payloadHash 并应用新内容', async () => {
    const { app } = await makeApp();
    const baseNode = {
      id: 'snap-node-1',
      type: 'fact' as const,
      content: { subject: 's', predicate: 'p', object: 'v1' },
      labels: [],
      createdBy: 'device-peer',
      signature: '',
      createdAt: 100,
      updatedAt: 100,
      validFrom: 100,
      validTo: 9999999999999,
      tags: [],
      namespace: 'default',
      vectorClock: { 'device-peer': 1 },
    };
    const sync = app.sync as unknown as {
      applySnapshot: (snapshot: Record<string, unknown>, peer: string) => Promise<number>;
    };
    const applied1 = await sync.applySnapshot({
      nodes: [baseNode],
      edges: [],
      namespaceClocks: { default: { 'device-peer': 1 } },
      namespaces: ['default'],
    }, 'device-peer');
    expect(applied1).toBe(1);
    expect((await app.graph.getNode('snap-node-1'))?.content).toMatchObject({ object: 'v1' });
    const applied2 = await sync.applySnapshot({
      nodes: [{ ...baseNode, content: { subject: 's', predicate: 'p', object: 'v2' }, vectorClock: { 'device-peer': 2 } }],
      edges: [],
      namespaceClocks: { default: { 'device-peer': 2 } },
      namespaces: ['default'],
    }, 'device-peer');
    expect(applied2).toBe(1);
    expect((await app.graph.getNode('snap-node-1'))?.content).toMatchObject({ object: 'v2' });
    await app.shutdown();
  });
});


describe('AB P2：MemoryService 写面显式 permit fail-closed（无隐式 fallback）', () => {
  it('service.write/writeRecords 无 permit 抛 STORAGE_WRITE_UNGUARDED 且零写零 epoch', async () => {
    const { app, service } = await makeApp();
    const epoch0 = await app.storage.getCommittedWriteEpoch();
    await expect((service as unknown as { write: (items: unknown[]) => Promise<unknown> }).write([{
      type: 'fact', content: 'should-not-write',
    }])).rejects.toMatchObject({ code: 'STORAGE_WRITE_UNGUARDED' });
    await expect((service as unknown as { writeRecords: (records: unknown[]) => Promise<unknown> }).writeRecords([{
      kind: 'fact', content: { subject: 's', predicate: 'p', object: 'x' },
    }])).rejects.toMatchObject({ code: 'STORAGE_WRITE_UNGUARDED' });
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch0);
    expect(await app.storage.listNodes()).toHaveLength(0);
    await app.shutdown();
  });
});

describe('AB 第二轮 P1/P2：detail 单 batch / contentHash fallback / applySnapshot peer/order / TS 负例', () => {
  function detailInput(domain: string, recordIds: string[], text: string, extra: Record<string, unknown> = {}) {
    return {
      domain,
      detailKind: 'raw_chunk' as const,
      role: 'user' as const,
      text,
      recordIds,
      provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
      ...extra,
    };
  }

  it('writeDetails/deleteDetails/pruneExpiredDetails/配额淘汰各恰好 1 次 commit + epoch +1；故障零写；超 1MiB/500ops 整体拒绝', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    const recordsByDomain = new Map<string, string>();
    const recordFor = async (domain: string): Promise<string> => {
      const existing = recordsByDomain.get(domain);
      if (existing) return existing;
      let id = '';
      await coordinator.withWriteLock(async (session) => {
        const [stored] = await service.writeRecords([{
          kind: 'observation', content: { content: `detail-record-${domain}` }, namespace: domain,
        }], { permit: session.permit });
        id = stored!.id;
      });
      recordsByDomain.set(domain, id);
      return id;
    };
    const recordId = await recordFor('agent:core');
    const spy = jest.spyOn(app.storage, 'commitDurableBatch');
    try {
      // 多 item writeDetails 单 batch
      let epoch = await app.storage.getCommittedWriteEpoch();
      let written: Awaited<ReturnType<typeof service.writeDetails>> | undefined;
      await coordinator.withWriteLock(async (session) => {
        written = await service.writeDetails([
          detailInput('agent:core', [recordId], 'detail-one'),
          detailInput('agent:core', [recordId], 'detail-two'),
        ], { permit: session.permit, userId: 'user' });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch + 1);
      expect(written).toMatchObject({ created: 2, duplicates: 0, failed: 0, partial: false });
      const [d1, d2] = written!.results.map((r) => r.id!);

      // 配额淘汰 + 新详情同一 batch（update+delete 墓碑 + create）
      spy.mockClear();
      epoch = await app.storage.getCommittedWriteEpoch();
      const quotaDomain = 'agent:quota-detail';
      const limits = { domainBytes: 20, cloudBytes: 1_000_000, threadBytes: 1_000_000 };
      const quotaRecord = await recordFor(quotaDomain);
      let firstId = '';
      await coordinator.withWriteLock(async (session) => {
        const first = await service.writeDetails([detailInput(quotaDomain, [quotaRecord], 'a'.repeat(12))], {
          permit: session.permit, detailLimits: limits,
        });
        firstId = first.results[0]!.id!;
      });
      spy.mockClear();
      epoch = await app.storage.getCommittedWriteEpoch();
      let second: Awaited<ReturnType<typeof service.writeDetails>> | undefined;
      await coordinator.withWriteLock(async (session) => {
        second = await service.writeDetails([detailInput(quotaDomain, [quotaRecord], 'b'.repeat(12))], {
          permit: session.permit, detailLimits: limits,
        });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch + 1);
      expect(second?.created).toBe(1);
      expect(second?.evicted).toContain(firstId);
      const evictedNode = await app.graph.getNode(firstId);
      expect(evictedNode?.deletedAt).toBeGreaterThan(0);
      expect(evictedNode?.metadata?.deletedReason).toBe('quota_evicted');

      // 多 id deleteDetails 单 batch
      spy.mockClear();
      epoch = await app.storage.getCommittedWriteEpoch();
      await coordinator.withWriteLock(async (session) => {
        const del = await service.deleteDetails([d1!, d2!], { permit: session.permit, actorType: 'user' });
        expect(del.deleted.sort()).toEqual([d1!, d2!].sort());
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch + 1);
      expect((await app.graph.getNode(d1!))?.deletedAt).toBeGreaterThan(0);
      expect((await app.graph.getNode(d2!))?.deletedAt).toBeGreaterThan(0);

      // 多过期详情 pruneExpiredDetails 单 batch
      const expiredAt = Date.now() - 1_000;
      const pruneRecord = await recordFor('agent:prune');
      await coordinator.withWriteLock(async (session) => {
        await service.writeDetails([
          detailInput('agent:prune', [pruneRecord], 'expired-a', { expiresAt: expiredAt }),
          detailInput('agent:prune', [pruneRecord], 'expired-b', { expiresAt: expiredAt }),
        ], { permit: session.permit });
      });
      spy.mockClear();
      epoch = await app.storage.getCommittedWriteEpoch();
      let pruned: string[] = [];
      await coordinator.withWriteLock(async (session) => {
        pruned = await service.pruneExpiredDetails({ permit: session.permit });
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch + 1);
      expect(pruned).toHaveLength(2);
      for (const id of pruned) {
        const node = await app.graph.getNode(id);
        expect(node?.deletedAt).toBeGreaterThan(0);
        expect(node?.metadata?.deletedReason).toBe('retention_expired');
      }

      // 故障注入：commit 抛错 -> 零半写、epoch 不变
      const failRecord = await recordFor('agent:fail');
      const beforeFailEpoch = await app.storage.getCommittedWriteEpoch();
      const beforeNodes = (await app.storage.listNodes()).length;
      spy.mockRejectedValueOnce(new Error('injected detail commit failure'));
      await expect(coordinator.withWriteLock(async (session) => {
        await service.writeDetails([
          detailInput('agent:fail', [failRecord], 'must-not-half-write-a'),
          detailInput('agent:fail', [failRecord], 'must-not-half-write-b'),
        ], { permit: session.permit });
      })).rejects.toThrow('injected detail commit failure');
      expect(await app.storage.getCommittedWriteEpoch()).toBe(beforeFailEpoch);
      expect((await app.storage.listNodes()).length).toBe(beforeNodes);
      expect((await app.storage.listNodes()).some((n) => (n.content as { text?: string })?.text === 'must-not-half-write-a')).toBe(false);

      // 1MiB 超限写前拒绝（整体 413 语义 / DURABLE_BATCH_TOO_LARGE），零写零 epoch
      const hugeRecord = await recordFor('agent:huge');
      const beforeBytesEpoch = await app.storage.getCommittedWriteEpoch();
      const huge = Array.from({ length: 5 }, (_, i) => detailInput('agent:huge', [hugeRecord], `${i}${'z'.repeat(250 * 1024)}`));
      await expect(coordinator.withWriteLock(async (session) => {
        await service.writeDetails(huge, { permit: session.permit });
      })).rejects.toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE' });
      expect(await app.storage.getCommittedWriteEpoch()).toBe(beforeBytesEpoch);
      expect((await app.storage.listNodes({ namespace: 'agent:huge', type: 'detail_record' }))).toHaveLength(0);

      // >500 ops（130 次配额淘汰 *4 + create 2）写前整体拒绝，旧详情保持 live 零写零 epoch
      const opsRecord = await recordFor('agent:ops');
      for (const chunk of [Array.from({ length: 100 }, (_, i) => i), Array.from({ length: 30 }, (_, i) => i + 100)]) {
        await coordinator.withWriteLock(async (session) => {
          await service.writeDetails(
            chunk.map((i) => detailInput('agent:ops', [opsRecord], `o${String(i).padStart(3, '0')}`)),
            { permit: session.permit },
          );
        });
      }
      const beforeOpsEpoch = await app.storage.getCommittedWriteEpoch();
      const beforeOpsLive = (await app.storage.listNodes({ namespace: 'agent:ops', type: 'detail_record' })).filter((n) => !n.deletedAt).length;
      expect(beforeOpsLive).toBe(130);
      await expect(coordinator.withWriteLock(async (session) => {
        await service.writeDetails([detailInput('agent:ops', [opsRecord], 'new')], {
          permit: session.permit,
          detailLimits: { domainBytes: 4, cloudBytes: 1_000_000, threadBytes: 1_000_000 },
        });
      })).rejects.toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE' });
      expect(await app.storage.getCommittedWriteEpoch()).toBe(beforeOpsEpoch);
      expect((await app.storage.listNodes({ namespace: 'agent:ops', type: 'detail_record' })).filter((n) => !n.deletedAt)).toHaveLength(130);
    } finally {
      spy.mockRestore();
      await app.shutdown();
    }
  });

  it('contentHash 缓存回退路径也校验快照 epoch/consistent，持续不稳定 fail-closed 零写', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    const originalBegin = app.storage.beginConsistentRead.bind(app.storage);
    const spy = jest.spyOn(app.storage, 'beginConsistentRead').mockImplementation(async () => {
      const view = await originalBegin();
      return {
        ...view,
        end: async () => ({ epoch: view.frozenEpoch + 1, consistent: false }),
      };
    });
    const epoch0 = await app.storage.getCommittedWriteEpoch();
    try {
      await expect(coordinator.withWriteLock(async (session) => {
        await service.writeRecords([{
          kind: 'fact',
          content: { subject: 's', predicate: 'p', object: 'unstable' },
          namespace: 'default',
        }], { permit: session.permit });
      })).rejects.toMatchObject({ code: 'idempotency_authority_unavailable', retryable: true });
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epoch0);
      expect((await app.storage.listNodes()).some((n) => (n.content as { object?: string })?.object === 'unstable')).toBe(false);
    } finally {
      spy.mockRestore();
      await app.shutdown();
    }
  });

  it('applySnapshot：operationId 绑定 peer；乱序同内容输出同一 operationId/payloadHash', async () => {
    const { app } = await makeApp();
    const sync = app.sync as unknown as {
      applySnapshot: (snapshot: Record<string, unknown>, peer: string) => Promise<number>;
    };
    const node = (id: string, v: number) => ({
      id,
      type: 'fact',
      content: { subject: 's', predicate: 'p', object: `value-${id}` },
      labels: [],
      createdBy: 'device-peer',
      signature: '',
      createdAt: 100,
      updatedAt: 100,
      validFrom: 100,
      validTo: 9999999999999,
      tags: [],
      namespace: 'default',
      vectorClock: { 'device-peer': v },
    });
    const n1 = node('snap-order-1', 1);
    const n2 = node('snap-order-2', 1);
    const spy = jest.spyOn(app.storage, 'commitDurableBatch');
    try {
      await sync.applySnapshot({
        nodes: [n2, n1], edges: [], namespaceClocks: { default: { 'device-peer': 1 } }, namespaces: ['default'],
      }, 'peer-A');
      const callA1 = spy.mock.calls[spy.mock.calls.length - 1]![0] as { progress?: { operationId?: string; payloadHash?: string } };
      expect(callA1.progress?.operationId).toMatch(/^snap_/);
      spy.mockClear();
      await sync.applySnapshot({
        nodes: [n1, n2], edges: [], namespaceClocks: { default: { 'device-peer': 1 } }, namespaces: ['default'],
      }, 'peer-A');
      const callA2 = spy.mock.calls[spy.mock.calls.length - 1]![0] as { progress?: { operationId?: string; payloadHash?: string } };
      expect(callA2.progress?.operationId).toBe(callA1.progress?.operationId);
      expect(callA2.progress?.payloadHash).toBe(callA1.progress?.payloadHash);
      spy.mockClear();
      await sync.applySnapshot({
        nodes: [n2, n1], edges: [], namespaceClocks: { default: { 'device-peer': 1 } }, namespaces: ['default'],
      }, 'peer-B');
      const callB = spy.mock.calls[spy.mock.calls.length - 1]![0] as { progress?: { operationId?: string; payloadHash?: string } };
      expect(callB.progress?.operationId).not.toBe(callA1.progress?.operationId);
      expect(callB.progress?.payloadHash).not.toBe(callA1.progress?.payloadHash);
    } finally {
      spy.mockRestore();
      await app.shutdown();
    }
  });

  it('TS 编译负例：MemoryService 公共写方法/选项缺 permit 必须编译失败', async () => {
    const { app, service } = await makeApp();
    const compileNegative = () => {
      // @ts-expect-error write 必须传 options.permit
      void service.write([]);
      // @ts-expect-error write 的 options 缺 permit
      void service.write([], {});
      // @ts-expect-error writeRecords 必须传 options.permit
      void service.writeRecords([]);
      // @ts-expect-error delete 必须传 options.permit
      void service.delete([]);
      // @ts-expect-error archive 必须传 options.permit
      void service.archive([], true);
      // @ts-expect-error updateRecord 必须传 options.permit
      void service.updateRecord({ id: 'x' });
      // @ts-expect-error updateRecords 必须传 options.permit
      void service.updateRecords([]);
      // @ts-expect-error deleteDetails 必须传 options.permit
      void service.deleteDetails([]);
      // @ts-expect-error pruneExpiredDetails 必须传 options.permit
      void service.pruneExpiredDetails();
      // @ts-expect-error supersedeRecords 必须传 options.permit
      void service.supersedeRecords([], { validTo: 1, supersededBy: 'x' });
      // @ts-expect-error retireRecords 必须传 options.permit
      void service.retireRecords([]);
    };
    expect(typeof compileNegative).toBe('function');
    await app.shutdown();
  });
});

describe('AB 第三轮 P1/P2：prune bounded 分片 / L2 超限恢复 / boot corrupt state', () => {
  function detailInput(domain: string, recordIds: string[], text: string, extra: Record<string, unknown> = {}) {
    return {
      domain,
      detailKind: 'raw_chunk' as const,
      role: 'user' as const,
      text,
      recordIds,
      provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
      ...extra,
    };
  }

  it('pruneExpiredDetails 过期 backlog 126 条 + 大正文：有界多批清理全部墓碑、epoch 递增、不报 DURABLE_BATCH_TOO_LARGE', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    try {
      let recordId = '';
      await coordinator.withWriteLock(async (session) => {
        const [stored] = await service.writeRecords([{
          kind: 'observation', content: { content: 'prune-backlog-record' }, namespace: 'agent:prune',
        }], { permit: session.permit });
        recordId = stored!.id;
      });
      const expiredAt = Date.now() - 10_000;
      for (let chunk = 0; chunk < 2; chunk += 1) {
        const count = chunk === 0 ? 100 : 26;
        const items = Array.from({ length: count }, (_, index) =>
          detailInput('agent:prune', [recordId], `expired-${chunk}-${index}`, { expiresAt: expiredAt }));
        await coordinator.withWriteLock(async (session) => {
          const written = await service.writeDetails(items, { permit: session.permit });
          expect(written.failed).toBe(0);
        });
      }
      for (let i = 0; i < 4; i += 1) {
        await coordinator.withWriteLock(async (session) => {
          const written = await service.writeDetails([
            detailInput('agent:prune', [recordId], `${i}${'x'.repeat(240 * 1024)}`, { expiresAt: expiredAt }),
          ], { permit: session.permit });
          expect(written.failed).toBe(0);
        });
      }
      const expiring = (await app.graph.listNodes({ type: 'detail_record' }))
        .filter((node) => !node.deletedAt && node.namespace === 'agent:prune');
      expect(expiring.length).toBe(130);
      const backlogBefore = await service.detailRetentionBacklog({ now: Date.now() });
      expect(backlogBefore).toEqual({ remaining: 130, oldestExpiredAt: expiredAt });
      const commitsBefore = jest.spyOn(app.storage, 'commitDurableBatch');
      const epochBefore = await app.storage.getCommittedWriteEpoch();
      // prune 是内部维护：每次调用只处理一个有界分片（≤100 条、≤1MiB）单 commit；
      // 多 tick 续跑直到 backlog 清空。
      const ticks: number[] = [];
      const onBatchCommitted = jest.fn();
      for (let tick = 0; tick < 16; tick += 1) {
        let slice: string[] = [];
        const before = commitsBefore.mock.calls.length;
        await coordinator.withWriteLock(async (session) => {
          slice = await service.pruneExpiredDetails({ now: Date.now(), permit: session.permit, onBatchCommitted });
        });
        const commitsThisTick = commitsBefore.mock.calls.length - before;
        if (slice.length === 0) {
          expect(commitsThisTick).toBe(0);
          break;
        }
        expect(slice.length).toBeLessThanOrEqual(100);
        expect(commitsThisTick).toBe(1);
        ticks.push(slice.length);
      }
      expect(ticks.reduce((sum, n) => sum + n, 0)).toBe(130);
      expect(ticks.length).toBeGreaterThanOrEqual(2);
      const pruneCommits = commitsBefore.mock.calls.length;
      expect(onBatchCommitted).toHaveBeenCalledTimes(pruneCommits);
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBefore + pruneCommits);
      const backlogAfter = await service.detailRetentionBacklog({ now: Date.now() });
      expect(backlogAfter).toEqual({ remaining: 0, oldestExpiredAt: null });
      const allPruned = (await app.graph.listNodes({ type: 'detail_record' }))
        .filter((node) => node.namespace === 'agent:prune');
      expect(allPruned).toHaveLength(130);
      for (const node of allPruned) {
        expect(node.deletedAt).toBeGreaterThan(0);
        expect(node.metadata?.deletedReason).toBe('retention_expired');
      }
      commitsBefore.mockRestore();
    } finally {
      await app.shutdown().catch(() => undefined);
    }
  });
});


describe('AB 第四轮 P0/P1：单批 413 零写与客户端分批删除协议', () => {
  function detailInput(domain: string, recordIds: string[], text: string, extra: Record<string, unknown> = {}) {
    return {
      domain,
      detailKind: 'raw_chunk' as const,
      role: 'user' as const,
      text,
      recordIds,
      provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
      ...extra,
    };
  }

  it('writeDetails 多 item：前项暂存 create 后后项触发超 500ops 配额淘汰，整体 413 零写零 epoch/无重复事件', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    try {
      let recordId = '';
      await coordinator.withWriteLock(async (session) => {
        const [stored] = await service.writeRecords([{
          kind: 'observation', content: { content: 'write-details-reset-record' }, namespace: 'agent:reset',
        }], { permit: session.permit });
        recordId = stored!.id;
      });
      const expiresAt = Date.now() + 60_000;
      for (let chunk = 0; chunk < 2; chunk += 1) {
        const count = chunk === 0 ? 100 : 30;
        const items = Array.from({ length: count }, (_, i) =>
          detailInput('agent:reset', [recordId], `${String(i + (chunk === 0 ? 0 : 100)).padStart(3, '0')}${'o'.repeat(97)}`, {
            detailKind: 'tool_output', retentionClass: 'tool_output', role: 'tool', expiresAt,
          }));
        await coordinator.withWriteLock(async (session) => {
          const seeded = await service.writeDetails(items, { permit: session.permit });
          expect(seeded.failed).toBe(0);
        });
      }
      const spy = jest.spyOn(app.storage, 'commitDurableBatch');
      const epochBefore = await app.storage.getCommittedWriteEpoch();
      const eventsBefore = (await app.storage.listEvents()).length;
      await expect(coordinator.withWriteLock(async (session) => {
        await service.writeDetails([
          detailInput('agent:reset', [recordId], 's'.repeat(10), {
            detailKind: 'tool_output', retentionClass: 'tool_output', role: 'tool', expiresAt,
          }),
          detailInput('agent:reset', [recordId], `h${'x'.repeat(12500)}`, {
            detailKind: 'tool_output', retentionClass: 'tool_output', role: 'tool', expiresAt,
          }),
        ], {
          permit: session.permit,
          detailLimits: { domainBytes: 13110, cloudBytes: 100_000_000, threadBytes: 100_000_000 },
        });
      })).rejects.toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE' });
      expect(spy).not.toHaveBeenCalled();
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
      expect((await app.storage.listEvents()).length).toBe(eventsBefore);
      const live = (await app.graph.listNodes({ type: 'detail_record' }))
        .filter((node) => !node.deletedAt && node.namespace === 'agent:reset');
      expect(live).toHaveLength(130);
      spy.mockRestore();
    } finally {
      await app.shutdown().catch(() => undefined);
    }
  });

  it('单条详情触发 >124 旧详情配额淘汰：整体 413 零写零 epoch，旧详情全部保持 live', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    try {
      let recordId = '';
      await coordinator.withWriteLock(async (session) => {
        const [stored] = await service.writeRecords([{
          kind: 'observation', content: { content: 'quota-413-record' }, namespace: 'agent:quota413',
        }], { permit: session.permit });
        recordId = stored!.id;
      });
      const expiresAt = Date.now() + 60_000;
      for (let chunk = 0; chunk < 2; chunk += 1) {
        const count = chunk === 0 ? 100 : 30;
        const items = Array.from({ length: count }, (_, index) =>
          detailInput('agent:quota413', [recordId], `${chunk}-${index}`.padEnd(100, 'o'), {
            detailKind: 'tool_output', retentionClass: 'tool_output', role: 'tool', expiresAt,
          }));
        await coordinator.withWriteLock(async (session) => {
          const seeded = await service.writeDetails(items, { permit: session.permit });
          expect(seeded.failed).toBe(0);
        });
      }
      const spy = jest.spyOn(app.storage, 'commitDurableBatch');
      const epochBefore = await app.storage.getCommittedWriteEpoch();
      const eventsBefore = (await app.storage.listEvents()).length;
      await expect(coordinator.withWriteLock(async (session) => {
        await service.writeDetails([
          detailInput('agent:quota413', [recordId], 'n'.repeat(1000), {
            detailKind: 'tool_output', retentionClass: 'tool_output', role: 'tool', expiresAt,
          }),
        ], {
          permit: session.permit,
          detailLimits: { domainBytes: 1510, cloudBytes: 100_000_000, threadBytes: 100_000_000 },
        });
      })).rejects.toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE' });
      expect(spy).not.toHaveBeenCalled();
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
      expect((await app.storage.listEvents()).length).toBe(eventsBefore);
      const live = (await app.storage.listNodes({ namespace: 'agent:quota413', type: 'detail_record' }))
        .filter((node) => !node.deletedAt);
      expect(live).toHaveLength(130);
      spy.mockRestore();
    } finally {
      await app.shutdown().catch(() => undefined);
    }
  });

  it('MemoryService.delete 关联 130 详情：单 batch 超限整体 413 零写；客户端先分批删详情再删记录成功无半写', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    try {
      let recordId = '';
      await coordinator.withWriteLock(async (session) => {
        const [stored] = await service.writeRecords([{
          kind: 'observation', content: { content: 'delete-cascade-large-record' }, namespace: 'agent:cascade-large',
        }], { permit: session.permit });
        recordId = stored!.id;
      });
      const expiresAt = Date.now() + 60_000;
      const detailIds: string[] = [];
      for (let chunk = 0; chunk < 2; chunk += 1) {
        const count = chunk === 0 ? 100 : 30;
        const items = Array.from({ length: count }, (_, index) =>
          detailInput('agent:cascade-large', [recordId], `cascade-${chunk}-${index}-${'c'.repeat(200)}`, {
            retentionClass: 'conversation', expiresAt,
          }));
        await coordinator.withWriteLock(async (session) => {
          const written = await service.writeDetails(items, { permit: session.permit });
          expect(written.failed).toBe(0);
          detailIds.push(...written.results.map((entry) => entry.id!));
        });
      }
      const spy = jest.spyOn(app.storage, 'commitDurableBatch');
      const epochBefore = await app.storage.getCommittedWriteEpoch();
      const eventsBefore = (await app.storage.listEvents()).length;
      await expect(coordinator.withWriteLock(async (session) => {
        await service.delete([recordId], { permit: session.permit });
      })).rejects.toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE' });
      expect(spy).not.toHaveBeenCalled();
      expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
      expect((await app.storage.listEvents()).length).toBe(eventsBefore);
      expect((await app.graph.getNode(recordId))?.deletedAt).toBeUndefined();
      const liveBefore = (await app.graph.listNodes({ type: 'detail_record' }))
        .filter((node) => !node.deletedAt && node.namespace === 'agent:cascade-large');
      expect(liveBefore).toHaveLength(130);

      // 客户端显式分批删除详情（100 + 30），每批独立提交，再删除记录。
      for (const chunk of [detailIds.slice(0, 100), detailIds.slice(100)]) {
        await coordinator.withWriteLock(async (session) => {
          const removed = await service.deleteDetails(chunk, { permit: session.permit, actorType: 'user' });
          expect(removed.deleted.sort()).toEqual(chunk.slice().sort());
          expect(removed.notFound).toEqual([]);
        });
      }
      let deleted!: Awaited<ReturnType<typeof service.delete>>;
      await coordinator.withWriteLock(async (session) => {
        deleted = await service.delete([recordId], { permit: session.permit });
      });
      expect(deleted.deleted).toEqual([recordId]);
      expect((await app.graph.getNode(recordId))?.deletedAt).toBeGreaterThan(0);
      const events = await app.storage.listEvents();
      for (const id of detailIds) {
        const node = await app.graph.getNode(id);
        expect(node?.deletedAt).toBeGreaterThan(0);
        expect(events.filter((event) => event.type === 'node_deleted' && event.data?.nodeId === id)).toHaveLength(1);
      }
      expect(events.filter((event) => event.type === 'node_deleted' && event.data?.nodeId === recordId)).toHaveLength(1);
      spy.mockRestore();
    } finally {
      await app.shutdown().catch(() => undefined);
    }
  });
});

describe('AB 第五轮 P1/P2：supersedes 投影 vectorClock 对齐 / extraSupersedes namespace 锁', () => {
  it('单 draft 多 target / 两 drafts / extraSupersedes 多 target：每个投影 node/edge vectorClock 等于对应 event.vectorClock', async () => {
    const { app, service } = await makeApp();
    const coordinator = app.storage.getCoordinator();
    const namespace = 'agent:clock';
    try {
      const oldIds: string[] = [];
      await coordinator.withWriteLock(async (session) => {
        const stored = await service.writeRecords(
          Array.from({ length: 6 }, (_, index) => ({
            kind: 'fact' as const,
            content: { subject: 'clock', predicate: 'old', object: `old-${index}` },
            namespace,
          })),
          { permit: session.permit },
        );
        oldIds.push(...stored.map((entry) => entry.id));
      });
      const assertNodeClock = async (id: string): Promise<void> => {
        const node = await app.graph.getNode(id);
        expect(node).not.toBeNull();
        const events = await app.storage.listEvents();
        const matching = events.filter((event) =>
          event.type === 'node_updated'
          && (event.data as { nodeId?: string } | undefined)?.nodeId === id);
        expect(matching).toHaveLength(1);
        expect(node!.vectorClock).toEqual(matching[0]!.vectorClock);
        expect(node!.clocks).toEqual(matching[0]!.vectorClock);
      };
      const assertEdgeClock = async (sourceId: string, targetId: string): Promise<void> => {
        const edges = await app.graph.listEdges({ source: sourceId, target: targetId, relation: 'supersedes' });
        expect(edges).toHaveLength(1);
        const edge = edges[0]!;
        const events = await app.storage.listEvents();
        const matching = events.filter((event) =>
          event.type === 'edge_created'
          && (event.data as { edge?: { id?: string } } | undefined)?.edge?.id === edge.id);
        expect(matching).toHaveLength(1);
        expect(edge.vectorClock).toEqual(matching[0]!.vectorClock);
        expect(edge.clocks).toEqual(matching[0]!.vectorClock);
      };

      // 1) 单 draft supersedes 2 个 target（历史上第2个 node/第1条 edge 会错位）
      let single: Awaited<ReturnType<typeof service.writeRecords>> = [];
      await coordinator.withWriteLock(async (session) => {
        single = await service.writeRecords([{
          kind: 'fact',
          content: { subject: 'clock', predicate: 'new', object: 'single-multi-target' },
          namespace,
          supersedes: [oldIds[0]!, oldIds[1]!],
          supersedeOptions: { now: Date.now(), reason: 'supersede' },
        }], { permit: session.permit });
      });
      const singleId = single[0]!.id;
      await assertNodeClock(oldIds[0]!);
      await assertNodeClock(oldIds[1]!);
      await assertEdgeClock(singleId, oldIds[0]!);
      await assertEdgeClock(singleId, oldIds[1]!);

      // 2) 两 drafts 各自 supersede 不同 target
      let multi: Awaited<ReturnType<typeof service.writeRecords>> = [];
      await coordinator.withWriteLock(async (session) => {
        multi = await service.writeRecords([
          {
            kind: 'fact',
            content: { subject: 'clock', predicate: 'new', object: 'draft-a' },
            namespace,
            supersedes: [oldIds[2]!],
            supersedeOptions: { now: Date.now(), reason: 'supersede' },
          },
          {
            kind: 'fact',
            content: { subject: 'clock', predicate: 'new', object: 'draft-b' },
            namespace,
            supersedes: [oldIds[3]!],
            supersedeOptions: { now: Date.now(), reason: 'supersede' },
          },
        ], { permit: session.permit });
      });
      await assertNodeClock(oldIds[2]!);
      await assertNodeClock(oldIds[3]!);
      await assertEdgeClock(multi[0]!.id, oldIds[2]!);
      await assertEdgeClock(multi[1]!.id, oldIds[3]!);

      // 3) extraSupersedes-only 多 target：投影 clock 正确且 replacement/target namespace 进入 withWriteLocks
      let replacementId = '';
      await coordinator.withWriteLock(async (session) => {
        const stored = await service.writeRecords([{
          kind: 'fact',
          content: { subject: 'clock', predicate: 'new', object: 'extra-replacement' },
          namespace,
        }], { permit: session.permit });
        replacementId = stored[0]!.id;
      });
      const lockSpy = jest.spyOn(service as unknown as { acquireWriteLock: (ns: string) => Promise<() => void> }, 'acquireWriteLock');
      try {
        let extraResult: Awaited<ReturnType<typeof service.writeRecords>> = [];
        await coordinator.withWriteLock(async (session) => {
          extraResult = await service.writeRecords([], {
            permit: session.permit,
            extraSupersedes: [{
              ids: [oldIds[4]!, oldIds[5]!],
              supersededBy: replacementId,
              supersedeOptions: { now: Date.now(), reason: 'supersede', actor: 'test' },
            }],
          });
        });
        expect(extraResult).toEqual([]);
        expect(lockSpy).toHaveBeenCalledWith(namespace);
      } finally {
        lockSpy.mockRestore();
      }
      await assertNodeClock(oldIds[4]!);
      await assertNodeClock(oldIds[5]!);
      await assertEdgeClock(replacementId, oldIds[4]!);
      await assertEdgeClock(replacementId, oldIds[5]!);
    } finally {
      await app.shutdown().catch(() => undefined);
    }
  });
});
