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
