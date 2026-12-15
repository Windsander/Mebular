import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, readFile, rm, writeFile, lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  MemoryStorage,
  JsonFileStorage,
  SqliteStorage,
  StorageWriteCoordinator,
  acquireSafeLock,
  readSafeLock,
  SafeLockUnsupportedError,
  validateInternalObjectOpData,
  computeDeleteScopeHash,
  computeDeleteRequestHash,
  computeDeleteTargetDigest,
} from '../../src/index.js';
import type { WritePermit, MaintenanceFence } from '../../src/index.js';
import type { Node, Event } from '../../src/types/index.js';
import { setSafeLockTestHooks } from '../../src/storage/safe-lock.js';

jest.setTimeout(60000);

const dirs: string[] = [];
async function tempDir(prefix = 'ab-core-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  setSafeLockTestHooks(null);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function makeNode(id: string, text = id, updatedAt = 1): Node {
  return {
    id,
    type: 'fact',
    content: { text },
    labels: [],
    createdBy: 'device-A',
    signature: '',
    createdAt: updatedAt,
    updatedAt,
    validFrom: updatedAt,
    validTo: 9999999999999,
    tags: [],
  };
}

function makeMaintenanceFence(log: string[], result: 'ok' | 'fail' = 'ok'): MaintenanceFence {
  return {
    ownerToken: 'maint-owner',
    epoch: 1,
    token: { ownerToken: 'maint-owner', epoch: 1 },
    async assert() {
      log.push('maintenance.assert');
      if (result === 'fail') {
        const error = new Error('maintenance fence failed');
        (error as { code?: string }).code = 'maintenance_fence_failed';
        throw error;
      }
    },
  };
}

describe('safe-lock 稳定发布与回收', () => {
  it('symlink/link 原子无覆盖并发获取仅一个赢家；live holder 期间其他请求超时', async () => {
    const dir = await tempDir();
    const fixed = join(dir, 'guard');
    const acquired = await acquireSafeLock(fixed, { ownerToken: 'holder', kind: 'guard' }, { timeoutMs: 1000 });
    expect((await lstat(fixed)).isSymbolicLink()).toBe(true);
    const observed = await readSafeLock(fixed);
    expect(observed.state).toBe('live');
    expect(observed.record?.ownerToken).toBe('holder');
    await expect(acquireSafeLock(fixed, { ownerToken: 'other', kind: 'guard' }, { timeoutMs: 80 }))
      .rejects.toMatchObject({ code: 'SAFE_LOCK_TIMEOUT' });
    await acquired.release();
    const next = await acquireSafeLock(fixed, { ownerToken: 'next', kind: 'guard' }, { timeoutMs: 1000 });
    expect(next.record.ownerToken).toBe('next');
    await next.release();
  });

  it('旧 plain JSON 回收 guard：live 不抢；dead 经 winner chain 安全回收', async () => {
    const dir = await tempDir();
    const fixed = join(dir, 'rotation.reclaim');
    const now = Date.now();
    await writeFile(fixed, JSON.stringify({
      version: 1,
      owner: 'legacy-live',
      pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      acquiredAt: now,
      leaseUntil: now + 1000,
      heartbeatAt: now,
    }), { mode: 0o600 });
    const live = await readSafeLock(fixed);
    expect(live.state).toBe('live');
    expect(live.legacy).toBe(true);
    await expect(acquireSafeLock(fixed, { ownerToken: 'new', kind: 'reclaim' }, { timeoutMs: 80 }))
      .rejects.toMatchObject({ code: 'SAFE_LOCK_TIMEOUT' });

    await writeFile(fixed, JSON.stringify({
      version: 1,
      owner: 'legacy-dead',
      pid: 2_147_483_647,
      processStartTime: 1,
      acquiredAt: now - 60_000,
      leaseUntil: now - 30_000,
      heartbeatAt: now - 60_000,
    }), { mode: 0o600 });
    const stale = await readSafeLock(fixed);
    expect(stale.state).toBe('stale');
    const handle = await acquireSafeLock(fixed, { ownerToken: 'winner-1', kind: 'reclaim' }, { timeoutMs: 500 });
    expect(handle.record.ownerToken).toBe('winner-1');
    await handle.release();
  });

  it('损坏对象/空目录 quarantine 后发布完整 record，不永久阻塞', async () => {
    const dir = await tempDir();
    const fixed = join(dir, 'guard');
    await writeFile(fixed, '{broken-json', { mode: 0o600 });
    expect((await readSafeLock(fixed)).state).toBe('corrupt');
    const handle = await acquireSafeLock(fixed, { ownerToken: 'after-corrupt', kind: 'guard' }, { timeoutMs: 500 });
    expect(handle.record.ownerToken).toBe('after-corrupt');
    const names = await readdir(dir);
    expect(names.some((name) => name.includes('.corrupt-'))).toBe(true);
    await handle.release();
  });

  it('symlink 与 link 均不可用 fail-closed SAFE_LOCK_UNSUPPORTED', async () => {
    const dir = await tempDir();
    setSafeLockTestHooks({
      symlink: () => {
        const error = new Error('unsupported') as NodeJS.ErrnoException;
        error.code = 'ENOTSUP';
        throw error;
      },
      link: () => {
        const error = new Error('unsupported') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      },
    });
    await expect(acquireSafeLock(join(dir, 'guard'), { ownerToken: 'x', kind: 'guard' }, { timeoutMs: 200 }))
      .rejects.toBeInstanceOf(SafeLockUnsupportedError);
  });
});

describe('WritePermit / StorageWriteCoordinator', () => {
  it('无 permit fail closed；permit 撤销/释放后拒绝；epoch 单调且持久文件删除锁后不回退', async () => {
    const dir = await tempDir();
    const base = join(dir, 'store.jsonl');
    const coordinator = new StorageWriteCoordinator({
      lockPath: `${base}.writer.lock`,
      epochPath: `${base}.writer.epoch`,
    });
    const storage = new MemoryStorage({ coordinator });
    await expect((storage as unknown as { putNode: (node: Node) => Promise<void> }).putNode(makeNode('n1')))
      .rejects.toMatchObject({ code: 'STORAGE_WRITE_UNGUARDED' });
    let captured: WritePermit | null = null;
    await coordinator.withWriteLock(async (session) => {
      captured = session.permit;
      await storage.putNode(makeNode('n1'), session.permit);
      expect(await storage.getNode('n1')).not.toBeNull();
    });
    expect(captured!.state).toBe('revoked');
    await expect(storage.putNode(makeNode('n2'), captured!)).rejects.toMatchObject({
      code: 'STORAGE_WRITE_PERMIT_REVOKED',
    });
    expect(await storage.getNode('n2')).toBeNull();
    const epochFile = await readFile(`${base}.writer.epoch`, 'utf-8');
    expect(JSON.parse(epochFile).epoch).toBe(1);
    expect(await storage.getCommittedWriteEpoch()).toBe(1);

    const coordinator2 = new StorageWriteCoordinator({
      lockPath: `${base}.writer.lock`,
      epochPath: `${base}.writer.epoch`,
    });
    const storage2 = new MemoryStorage({ coordinator: coordinator2 });
    await coordinator2.withWriteLock(async (session) => {
      expect(session.epoch).toBe(2);
      await storage2.putNode(makeNode('n3'), session.permit);
    });
    expect(JSON.parse(await readFile(`${base}.writer.epoch`, 'utf-8')).epoch).toBe(2);
    // 删除锁文件不会使 epoch 回退
    await rm(`${base}.writer.lock`, { force: true });
    const coordinator3 = new StorageWriteCoordinator({
      lockPath: `${base}.writer.lock`,
      epochPath: `${base}.writer.epoch`,
    });
    const storage3 = new MemoryStorage({ coordinator: coordinator3 });
    await coordinator3.withWriteLock(async (session) => {
      expect(session.epoch).toBe(3);
      await storage3.putNode(makeNode('n4'), session.permit);
    });
  });

  it('detached 写与嵌套 permit：release 等待 in-flight，释放后 late 写被拒', async () => {
    const coordinator = new StorageWriteCoordinator({
      lockPath: `memory://${Math.random()}.writer.lock`,
      epochPath: `memory://${Math.random()}.writer.epoch`,
      inMemory: true,
    });
    const storage = new MemoryStorage({ coordinator });
    const events: string[] = [];
    let nestedPermit: WritePermit | null = null;
    await coordinator.withWriteLock(async (session) => {
      const write = storage.putNode(makeNode('a'), session.permit);
      events.push('after-write-call');
      await write;
      await session.nested(async (permit) => {
        nestedPermit = permit;
        await storage.putNode(makeNode('b'), permit);
        events.push('nested-done');
      });
      await expect(storage.putNode(makeNode('c'), nestedPermit!)).rejects.toMatchObject({
        code: 'STORAGE_WRITE_PERMIT_REVOKED',
      });
      // 无 permit 的 detached Promise.then 拒绝零写
      await expect(Promise.resolve().then(() =>
        (storage as unknown as { putNode: (node: Node) => Promise<void> }).putNode(makeNode('d'))))
        .rejects.toMatchObject({ code: 'STORAGE_WRITE_UNGUARDED' });
    });
    await expect(storage.putNode(makeNode('e'), nestedPermit!)).rejects.toMatchObject({
      code: 'STORAGE_WRITE_PERMIT_REVOKED',
    });
    expect(await storage.getNode('a')).not.toBeNull();
    expect(await storage.getNode('b')).not.toBeNull();
    expect(await storage.getNode('d')).toBeNull();
    expect(await storage.getNode('e')).toBeNull();
  });

  it('verifyOwner 失锁（锁文件被替换/过期）→ STORAGE_WRITE_LOCK_LOST 零写回滚；维护事务顺序与必填 fence', async () => {
    const dir = await tempDir();
    const base = join(dir, 'store.jsonl');
    const coordinator = new StorageWriteCoordinator({
      lockPath: `${base}.writer.lock`,
      epochPath: `${base}.writer.epoch`,
    });
    const storage = new MemoryStorage({ coordinator });
    // 普通事务 commit 顺序 verifyOwner → durableCommit
    await coordinator.withWriteLock(async (session) => {
      const order: string[] = [];
      const orig = (coordinator as unknown as { verifyLockOwner: (s: unknown) => Promise<void> }).verifyLockOwner.bind(coordinator);
      (coordinator as unknown as { verifyLockOwner: (s: unknown) => Promise<void> }).verifyLockOwner = async (s: unknown) => {
        order.push('verifyOwner');
        return orig(s);
      };
      await session.transaction(session.permit, async (txn) => {
        await txn.commit(async () => {
          order.push('durableCommit');
          expect(await storage.getNode('txn1')).toBeNull();
        });
      });
      expect(order).toEqual(['verifyOwner', 'verifyOwner', 'durableCommit']);
      // 维护事务 commit 顺序 verifyOwner → maintenance.assert → durableCommit
      const maintOrder: string[] = [];
      const fence = makeMaintenanceFence(maintOrder);
      await coordinator.runMaintenanceTransaction(session.permit, async (txn) => {
        await txn.commit(async () => {
          maintOrder.push('durableCommit');
        });
      }, fence);
      expect(maintOrder).toEqual(['maintenance.assert', 'durableCommit']);
      // 缺失 fence 运行时拒绝
      await expect(coordinator.runMaintenanceTransaction(session.permit, async (txn) => {
        await txn.commit(async () => undefined);
      }, undefined as unknown as MaintenanceFence)).rejects.toMatchObject({ code: 'maintenance_fence_required' });
      // 维护 fence 失败零写
      const failing = makeMaintenanceFence([], 'fail');
      await expect(coordinator.runMaintenanceTransaction(session.permit, async (txn) => {
        await txn.commit(async () => {
          await storage.putNode(makeNode('txn3'), session.permit);
        });
      }, failing)).rejects.toMatchObject({ code: 'maintenance_fence_failed' });
      expect(await storage.getNode('txn3')).toBeNull();
    });

    // 失锁：在事务内篡改锁文件 ownerToken/epoch → commit 前 verifyOwner 失败零写
    await coordinator.withWriteLock(async (session) => {
      const beforeEpoch = await storage.getCommittedWriteEpoch();
      const lockRaw = JSON.parse(await readFile(`${base}.writer.lock`, 'utf-8'));
      await writeFile(`${base}.writer.lock`, JSON.stringify({ ...lockRaw, epoch: lockRaw.epoch + 99 }), { mode: 0o600 });
      await expect(session.transaction(session.permit, async (txn) => {
        await txn.commit(async () => {
          await storage.putNode(makeNode('lost-lock-write'), session.permit);
        });
      })).rejects.toMatchObject({ code: 'STORAGE_WRITE_LOCK_LOST' });
      expect(await storage.getNode('lost-lock-write')).toBeNull();
      expect(await storage.getCommittedWriteEpoch()).toBe(beforeEpoch);
    });
  });

  it('progressWatchdog：renewProgress 延长总时长；默认 root watchdog 到期 fence', async () => {
    const dir = await tempDir();
    const base = join(dir, 'store.jsonl');
    const coordinator = new StorageWriteCoordinator({
      lockPath: `${base}.writer.lock`,
      epochPath: `${base}.writer.epoch`,
      progressInactivityMs: 80,
      rootTimeoutMs: 80,
    });
    const storage = new MemoryStorage({ coordinator });
    await coordinator.withWriteLock(async (session) => {
      for (let i = 0; i < 4; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        session.renewProgress();
        await storage.commitDurableBatch({ puts: [makeNode(`p${i}`)] }, session.permit);
      }
    }, { mode: 'progress', inactivityMs: 80 });
    expect((await storage.listNodes()).length).toBeGreaterThanOrEqual(4);

    await expect(coordinator.withWriteLock(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    })).rejects.toMatchObject({ code: 'STORAGE_WRITE_LOCK_LOST' });
  });

  it('root watchdog：同一 session 首次 commit 结束后仍继续生效', async () => {
    const dir = await tempDir();
    const base = join(dir, 'store.jsonl');
    const coordinator = new StorageWriteCoordinator({
      lockPath: `${base}.writer.lock`,
      epochPath: `${base}.writer.epoch`,
      progressInactivityMs: 80,
      rootTimeoutMs: 100,
    });
    const storage = new MemoryStorage({ coordinator });
    await expect(coordinator.withWriteLock(async (session) => {
      await storage.commitDurableBatch({ puts: [makeNode('root-first')] }, session.permit);
      expect(await storage.getNode('root-first')).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 350));
    })).rejects.toMatchObject({ code: 'STORAGE_WRITE_LOCK_LOST' });
  });
});

describe('durable batch / internal object / progress / author clock', () => {
  it('Memory/Json/Sqlite：commitDurableBatch 原子写 epoch+1、读一致、跨实例读刷新', async () => {
    const dir = await tempDir();
    const adapters: Array<{ name: string; make: () => Promise<MemoryStorage | JsonFileStorage | SqliteStorage> }> = [
      { name: 'memory', make: async () => new MemoryStorage() },
      { name: 'json', make: async () => JsonFileStorage.open(join(dir, 'a.jsonl')) },
      {
        name: 'sqlite',
        make: async () => {
          const storage = await SqliteStorage.open(join(dir, 'a.sqlite'));
          if ((await SqliteStorage.inspect(join(dir, 'a.sqlite'))).state !== 'ready') {
            await storage.getCoordinator().withBootWriteLock(async (s) => {
              await storage.migrateSchema(s.permit);
            }, { mode: 'progress' });
          }
          return storage;
        },
      },
    ];
    for (const adapter of adapters) {
      const storage = await adapter.make();
      const coordinator = storage.getCoordinator();
      await coordinator.withWriteLock(async (session) => {
        const r = await storage.commitDurableBatch({
          puts: [makeNode('n1', 'v1')],
          eventSpecs: [{ type: 'node_created', data: { node: makeNode('n1', 'v1') } }],
          opRecord: undefined,
        }, session.permit).catch((e) => e);
        expect(r.status).toBe('committed');
        expect(r.localEvents).toHaveLength(1);
      });
      expect(await storage.getCommittedWriteEpoch()).toBe(1);
      const meta = await storage.getStorageMeta();
      expect(meta.schema).toMatchObject({ formatVersion: 2, logicalVersion: 1 });
      expect(meta.authorCounter).toBeGreaterThanOrEqual(1);
      await coordinator.withWriteLock(async (session) => {
        const dup = await storage.commitDurableBatch({
          exactEvents: [((await storage.listEvents())[0] as Event)],
        }, session.permit);
        expect(dup.status).toBe('duplicate');
      });
      expect(await storage.getCommittedWriteEpoch()).toBe(1);
      const view = await storage.beginConsistentRead();
      expect(view.frozenEpoch).toBe(1);
      await coordinator.withWriteLock(async (session) => {
        await storage.commitDurableBatch({ puts: [makeNode('n1', 'v2', 2)] }, session.permit);
      });
      expect(await storage.getCommittedWriteEpoch()).toBe(2);
      expect((await view.getNode('n1'))?.content).toEqual({ text: 'v1' });
      expect(await view.end()).toEqual({ epoch: 2, consistent: false });
      expect((await storage.getNode('n1'))?.content).toEqual({ text: 'v2' });
      await storage.close();
    }
  });

  it('batch 上限双重复核：500 ops 成功，501 ops 与 1MiB+1 拒绝零写零 epoch', async () => {
    const storage = new MemoryStorage();
    const coordinator = storage.getCoordinator();
    await coordinator.withWriteLock(async (session) => {
      const nodes = Array.from({ length: 500 }, (_, i) => makeNode(`n${i}`));
      const ok = await storage.commitDurableBatch({ puts: nodes }, session.permit);
      expect(ok.status).toBe('committed');
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(1);
    await coordinator.withWriteLock(async (session) => {
      const nodes = Array.from({ length: 501 }, (_, i) => makeNode(`o${i}`));
      await expect(storage.commitDurableBatch({ puts: nodes }, session.permit))
        .rejects.toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE' });
      const huge = makeNode('huge', 'x'.repeat(1024 * 1024 + 1024));
      await expect(storage.commitDurableBatch({ puts: [huge] }, session.permit))
        .rejects.toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE' });
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(1);
    expect(await storage.getNode('o0')).toBeNull();
    expect(await storage.getNode('huge')).toBeNull();
  });

  it('durable progress：顺序推进/duplicate 零写/冲突/缺失/过期/TTL 清理/final-only', async () => {
    let clock = 1_000_000;
    const storage = new MemoryStorage({ now: () => clock });
    const coordinator = storage.getCoordinator();
    const operationId = 'snap_abcdefghijklmnop1234';
    const sub = (index: number) => {
      // 与 core 公式一致
      const canon = (value: unknown): string => {
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
        return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canon((value as Record<string, unknown>)[k])}`).join(',')}}`;
      };
      return createHash('sha256').update(canon({ v: 1, operationId, index })).digest('hex');
    };
    await coordinator.withWriteLock(async (session) => {
      const first = await storage.commitDurableBatch({
        puts: [makeNode('p0')],
        progress: { operationId, subOpKey: sub(0), index: 0, payloadHash: 'h0', nextCursor: 'c0', final: false },
      }, session.permit);
      expect(first.progress).toMatchObject({ committed: true, index: 0, final: false });
      const dup = await storage.commitDurableBatch({
        puts: [makeNode('p1')],
        progress: { operationId, subOpKey: sub(0), index: 0, payloadHash: 'h0', nextCursor: 'c0', final: false },
      }, session.permit);
      expect(dup.status).toBe('duplicate');
      await expect(storage.commitDurableBatch({
        progress: { operationId, subOpKey: sub(0), index: 0, payloadHash: 'different', final: false },
      }, session.permit)).rejects.toMatchObject({ code: 'progress_conflict' });
      await expect(storage.commitDurableBatch({
        progress: { operationId, subOpKey: sub(2), index: 2, payloadHash: 'h2', final: false },
      }, session.permit)).rejects.toMatchObject({ code: 'progress_conflict' });
      const finalBatch = await storage.commitDurableBatch({
        progress: {
          operationId,
          subOpKey: sub(1),
          index: 1,
          payloadHash: 'final-hash',
          final: true,
          watermark: 'w1',
        },
      }, session.permit);
      expect(finalBatch.progress).toMatchObject({ committed: true, final: true });
      const meta = await storage.getStorageMeta() as Record<string, unknown>;
      expect(meta[`request:${operationId}`]).toMatchObject({ operationId, expiresAt: clock + 24 * 60 * 60 * 1000 });
      const finalDup = await storage.commitDurableBatch({
        progress: {
          operationId,
          subOpKey: sub(1),
          index: 1,
          payloadHash: 'final-hash',
          final: true,
          watermark: 'w1',
        },
      }, session.permit);
      expect(finalDup.status).toBe('duplicate');
      await expect(storage.commitDurableBatch({
        progress: {
          operationId,
          subOpKey: sub(1),
          index: 1,
          payloadHash: 'other-final',
          final: true,
          watermark: 'w1',
        },
      }, session.permit)).rejects.toMatchObject({ code: 'progress_conflict' });
      await expect(storage.commitDurableBatch({
        progress: { operationId: 'bad', subOpKey: 'x', index: 0, payloadHash: 'h', final: false },
      }, session.permit)).rejects.toMatchObject({ code: 'invalid_operation_id' });
    });
    const beforeEpoch = await storage.getCommittedWriteEpoch();
    clock += 25 * 60 * 60 * 1000;
    await coordinator.withWriteLock(async (session) => {
      // 过期后同 operationId index>0 重试 -> progress_expired
      await expect(storage.commitDurableBatch({
        progress: { operationId, subOpKey: sub(2), index: 2, payloadHash: 'h2', final: false },
      }, session.permit)).rejects.toMatchObject({ code: 'progress_expired' });
    });
    expect(await storage.getCommittedWriteEpoch()).toBe(beforeEpoch);
  });

  it('commitInternalObject：delete/reintent 重算哈希不变量、duplicate 零新写零 counter/event/epoch、128/129 边界与 tamper 拒绝', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const namespace = 'default';
    const keyHash = 'a'.repeat(64);
    const tokens = ['t1', 't2', 't3'];
    const targets = tokens.map((id) => ({ id, namespace })).sort((a, b) => (a.id < b.id ? -1 : 1));
    const targetDigest = computeDeleteTargetDigest(targets);
    const scopeHash = computeDeleteScopeHash(namespace, keyHash);
    const requestHash = computeDeleteRequestHash(namespace, keyHash, targets);
    const deleteData = {
      v: 1,
      opId: 'op_delete_1',
      op: 'delete',
      scopeHash,
      requestHash,
      at: 100,
      namespace,
      keyHash,
      targets,
      targetCount: targets.length,
      targetDigest,
      result: { deletedIds: tokens, count: tokens.length, notFoundIds: [], partial: false },
    };
    expect(validateInternalObjectOpData(deleteData).op).toBe('delete');
    await coordinator.withWriteLock(async (session) => {
      const first = await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: deleteData }],
        puts: [],
        tombstones: tokens.map((id) => ({ ...makeNode(id), deletedAt: 100, validTo: 100, metadata: { internal: true } })),
        opRecord: { scopeHash, requestHash },
        expect: { marker: null },
      }, session.permit);
      expect(first).toMatchObject({ status: 'committed', opId: 'op_delete_1', opAt: 100 });
      const epoch = await storage.getCommittedWriteEpoch();
      const events = await storage.listEvents();
      const meta = await storage.getStorageMeta();
      const dup = await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: { ...deleteData, opId: 'op_delete_should_not_write' } }],
        puts: [makeNode('extra')],
        tombstones: [],
        opRecord: { scopeHash, requestHash },
        expect: { marker: null },
      }, session.permit);
      expect(dup).toMatchObject({ status: 'duplicate', opId: 'op_delete_1', opAt: 100 });
      expect(await storage.getCommittedWriteEpoch()).toBe(epoch);
      expect(await storage.listEvents()).toHaveLength(events.length);
      expect(await storage.getStorageMeta()).toMatchObject({ authorCounter: meta.authorCounter });
      expect(await storage.getNode('extra')).toBeNull();
      // 同 scope 不同 requestHash -> conflict 零写
      await expect(storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: { ...deleteData, requestHash: 'b'.repeat(64) } }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash, requestHash: 'b'.repeat(64) },
        expect: { marker: null },
      }, session.permit)).rejects.toMatchObject({ code: 'validation_failed' });
      // 普通 internal upsert 禁止 opRecord；无 op event 有 opRecord 拒绝
      await expect(storage.commitInternalObject({
        eventSpecs: [{ type: 'node_created', data: { node: makeNode('x') } }],
        puts: [makeNode('x')],
        tombstones: [],
        opRecord: { scopeHash, requestHash },
        expect: { marker: null },
      }, session.permit)).rejects.toMatchObject({ code: 'validation_failed' });
      // tamper: targetDigest 不一致 -> 新提交拒绝零写
      const tampered = { ...deleteData, opId: 'op_delete_2', scopeHash: computeDeleteScopeHash(namespace, keyHash), requestHash: computeDeleteRequestHash(namespace, keyHash, [...targets, { id: 't4', namespace }]), targets: [...targets, { id: 't4', namespace }], targetCount: 4, targetDigest: 'c'.repeat(64), result: { deletedIds: ['t1', 't2', 't3', 't4'], count: 4, notFoundIds: [], partial: false } };
      await expect(storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: tampered }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: tampered.scopeHash, requestHash: tampered.requestHash },
        expect: { marker: null },
      }, session.permit)).rejects.toMatchObject({ code: 'validation_failed' });
      // zero-target delete op record（无投影/无 tombstone；duplicate 零写）
      const zKeyHash = 'e'.repeat(64);
      const zScope = computeDeleteScopeHash(namespace, zKeyHash);
      const zReq = computeDeleteRequestHash(namespace, zKeyHash, []);
      const zeroData = {
        v: 1,
        opId: 'op_delete_zero',
        op: 'delete',
        scopeHash: zScope,
        requestHash: zReq,
        at: 110,
        namespace,
        keyHash: zKeyHash,
        targets: [],
        targetCount: 0,
        targetDigest: computeDeleteTargetDigest([]),
        result: { deletedIds: [], count: 0, notFoundIds: [], partial: false },
      };
      const zeroEpoch = await storage.getCommittedWriteEpoch();
      const zero = await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: zeroData }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: zScope, requestHash: zReq },
        expect: { marker: null },
      }, session.permit);
      expect(zero).toMatchObject({ status: 'committed', opId: 'op_delete_zero' });
      expect(await storage.getCommittedWriteEpoch()).toBe(zeroEpoch + 1);
      const zeroDup = await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: { ...zeroData, opId: 'op_delete_zero_dup' } }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: zScope, requestHash: zReq },
        expect: { marker: null },
      }, session.permit);
      expect(zeroDup).toMatchObject({ status: 'duplicate', opId: 'op_delete_zero' });
      expect(await storage.getCommittedWriteEpoch()).toBe(zeroEpoch + 1);
    });
  });

  it('129 targets 413 internal_op_targets_exceeded；128 允许；reintent 无 targets 且 duplicate 零写', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const namespaces = 'default';
    const makeDeleteInput = (count: number, key: string) => {
      const targets = Array.from({ length: count }, (_, i) => ({ id: `id${String(i).padStart(3, '0')}`, namespace: namespaces }));
      const keyHash = 'd'.repeat(64);
      const targetDigest = computeDeleteTargetDigest(targets);
      const scopeHash = computeDeleteScopeHash(namespaces, keyHash);
      const requestHash = computeDeleteRequestHash(namespaces, keyHash, targets);
      const data = {
        v: 1,
        opId: `op_${key}_uuid`,
        op: 'delete',
        scopeHash,
        requestHash,
        at: 200,
        namespace: namespaces,
        keyHash,
        targets,
        targetCount: count,
        targetDigest,
        result: { deletedIds: targets.map((t) => t.id), count, notFoundIds: [], partial: false },
      };
      return { data, scopeHash, requestHash };
    };
    await coordinator.withWriteLock(async (session) => {
      const tooMany = makeDeleteInput(129, 'many');
      await expect(storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: tooMany.data }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: tooMany.scopeHash, requestHash: tooMany.requestHash },
        expect: { marker: null },
      }, session.permit)).rejects.toMatchObject({ code: 'internal_op_targets_exceeded' });
      expect(await storage.getCommittedWriteEpoch()).toBe(0);
      const ok = makeDeleteInput(128, 'ok');
      const result = await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: ok.data }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: ok.scopeHash, requestHash: ok.requestHash },
        expect: { marker: null },
      }, session.permit);
      expect(result.status).toBe('committed');

      // reintent
      const from = { lineageRootId: 'ob_oldroot', leafId: 'ob_leaf', requestId: 'req_old' };
      const to = { lineageRootId: 'ob_newroot', id: 'ob_newroot', requestId: 'req_new' };
      const newBodyHash = 'e'.repeat(64);
      const oldScopeHash = 'f'.repeat(64);
      const reintentData = {
        v: 1,
        opId: 'op_reintent_1',
        op: 'reintent',
        scopeHash: '',
        requestHash: '',
        at: 300,
        from,
        to,
        newBodyHash,
        oldScopeHash,
        oldRequestId: from.requestId,
        supersedes: true,
      } as Record<string, unknown>;
      const { computeReintentScopeHash, computeReintentRequestHash } = await import('../../src/index.js');
      const rScope = computeReintentScopeHash(from.lineageRootId);
      const rReq = computeReintentRequestHash({
        from, to, newBodyHash, oldScopeHash, oldRequestId: from.requestId, supersedes: true,
      });
      reintentData.scopeHash = rScope;
      reintentData.requestHash = rReq;
      const first = await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: reintentData }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: rScope, requestHash: rReq },
        expect: { marker: null },
      }, session.permit);
      expect(first.status).toBe('committed');
      const epoch = await storage.getCommittedWriteEpoch();
      const dup = await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: reintentData }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: rScope, requestHash: rReq },
        expect: { marker: null },
      }, session.permit);
      expect(dup.status).toBe('duplicate');
      expect(await storage.getCommittedWriteEpoch()).toBe(epoch);
      // reintent 带 targets 字段 -> 拒绝
      await expect(storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: { ...reintentData, opId: 'op_r2', targets: [] } }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: rScope, requestHash: rReq },
        expect: { marker: null },
      }, session.permit)).rejects.toMatchObject({ code: 'validation_failed' });
    });
  });
});


describe('AB P1 新增：safe-lock 公共导出面与测试 hook 隔离', () => {
  it('setSafeLockTestHooks 不出现在 core / sidecar 公共入口；内部模块仅测试环境可注入', async () => {
    const core = await import('../../src/index.js');
    expect((core as unknown as Record<string, unknown>).setSafeLockTestHooks).toBeUndefined();
    const sidecar = await import('../../packages/memory-runtime/src/sidecar/index.js');
    expect((sidecar as unknown as Record<string, unknown>).setSafeLockTestHooks).toBeUndefined();
    // 公开 publish 正常可用且不依赖 env 切换
    expect(typeof core.publishSafeLockNoClobber).toBe('function');
  });
});


describe('AB P1-8：safe-lock 发布持久化 fsync 断言', () => {
  it('record 文件 fsync 后发布，symlink/link 成功后父目录 fsync，record 可恢复读取', async () => {
    const dir = await tempDir();
    const guardPath = join(dir, 'publish-fsync.guard');
    const fsyncedDirs: string[] = [];
    setSafeLockTestHooks({
      fsyncDir: (path: string) => { fsyncedDirs.push(path); },
    });
    try {
      const handle = await acquireSafeLock(guardPath, { ownerToken: 'fsync-owner', kind: 'test' }, { timeoutMs: 1000 });
      const link = await lstat(guardPath);
      expect(link.isSymbolicLink() || link.isFile()).toBe(true);
      // records 目录（writeRecordFile）与发布父目录都在 fsync 列表
      expect(fsyncedDirs.some((p) => p.endsWith('.guard.records'))).toBe(true);
      expect(fsyncedDirs).toContain(dir);
      await handle.release();
    } finally {
      setSafeLockTestHooks(null);
    }
  });
});

describe('AB 第六轮 P2：delete op result 分类集合不变量', () => {
  const buildDeleteData = (resultPatch: Record<string, unknown>) => {
    const namespace = 'default';
    const keyHash = 'a'.repeat(64);
    const tokens = ['t1', 't2', 't3'];
    const targets = tokens.map((id) => ({ id, namespace })).sort((a, b) => (a.id < b.id ? -1 : 1));
    const targetDigest = computeDeleteTargetDigest(targets);
    const scopeHash = computeDeleteScopeHash(namespace, keyHash);
    const requestHash = computeDeleteRequestHash(namespace, keyHash, targets);
    return {
      v: 1,
      opId: 'op_delete_invariants',
      op: 'delete' as const,
      scopeHash,
      requestHash,
      at: 100,
      namespace,
      keyHash,
      targets,
      targetCount: targets.length,
      targetDigest,
      result: {
        deletedIds: ['t1'],
        count: 1,
        notFoundIds: ['t2', 't3'],
        partial: false,
        forbiddenIds: ['t2'],
        internalIds: ['t3'],
        detailsDeleted: ['detail-1'],
        ...resultPatch,
      },
    };
  };

  it('合法分类集合通过；forbidden/internal 非 notFound 子集、彼此重叠、detailsDeleted 与 targets 相交均拒绝', () => {
    expect(validateInternalObjectOpData(buildDeleteData({})).op).toBe('delete');
    expect(() => validateInternalObjectOpData(buildDeleteData({ forbiddenIds: ['t1'] })))
      .toThrow(/forbiddenIds/);
    expect(() => validateInternalObjectOpData(buildDeleteData({
      forbiddenIds: [], internalIds: ['t1'],
    }))).toThrow(/internalIds/);
    expect(() => validateInternalObjectOpData(buildDeleteData({
      notFoundIds: ['t2', 't3'], forbiddenIds: ['t2'], internalIds: ['t2'],
    }))).toThrow(/forbiddenIds 与 internalIds 相交/);
    expect(() => validateInternalObjectOpData(buildDeleteData({ detailsDeleted: ['t2'] })))
      .toThrow(/detailsDeleted 与 targets 相交/);
    // 已有 op record 损坏走 corrupt 错误码
    expect(() => validateInternalObjectOpData(
      buildDeleteData({ forbiddenIds: ['t1'] }),
      { existing: true },
    )).toThrow();
  });
});
