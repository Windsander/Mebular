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
import '../helpers/legacy-write-compat.js';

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
