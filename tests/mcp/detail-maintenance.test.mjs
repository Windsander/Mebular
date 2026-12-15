// C1b：详情过期维护调度（启动一次 + 每 24h）与 MCP 生命周期接入。
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import {
  createDetailMaintenance,
  DETAIL_MAINTENANCE_INTERVAL_MS,
} from '../../packages/mcp/src/detail-maintenance.mjs';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

const DAY = 24 * 60 * 60 * 1000;
const cleanups = [];
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
});

function fakeTimer() {
  const timer = { unref: jest.fn() };
  return timer;
}

function waitFor(check, timeoutMs = 2_000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      try {
        if (check()) {
          resolve();
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        reject(new Error('waitFor 超时'));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

function withCoordinator(serviceFn, result) {
  const service = {
    pruneExpiredDetails: serviceFn,
    getStorageCoordinator: () => ({
      withWriteLock: async (fn) => fn({ permit: { test: 'detail-maintenance-permit' } }),
    }),
  };
  void result;
  return service;
}

describe('createDetailMaintenance', () => {
  it('service 就绪后启动一次，注册 24h timer 并 unref；定时器触发再次扫描', async () => {
    let now = Date.UTC(2026, 0, 1, 9, 0, 0);
    const service = withCoordinator(jest.fn(async () => ['detail-1']));
    let callback = null;
    const timer = fakeTimer();
    const setIntervalFn = jest.fn((fn, ms) => {
      callback = fn;
      expect(ms).toBe(DETAIL_MAINTENANCE_INTERVAL_MS);
      return timer;
    });
    const clearIntervalFn = jest.fn();
    const maintenance = createDetailMaintenance({
      getService: () => service,
      now: () => now,
      setIntervalFn,
      clearIntervalFn,
      logger: { error: jest.fn() },
    });

    maintenance.start();
    await maintenance.idle();
    expect(service.pruneExpiredDetails).toHaveBeenCalledTimes(1);
    expect(service.pruneExpiredDetails).toHaveBeenCalledWith(expect.objectContaining({
      now,
      permit: expect.anything(),
      onBatchCommitted: expect.any(Function),
    }));
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(timer.unref).toHaveBeenCalledTimes(1);
    expect(maintenance.status()).toMatchObject({
      running: true,
      lastSuccessAt: now,
      lastSuccessDay: '2026-1-1',
      lastResult: { reason: 'startup', pruned: 1, at: now },
      lastError: null,
    });

    now += DAY;
    callback();
    await maintenance.idle();
    expect(service.pruneExpiredDetails).toHaveBeenCalledTimes(2);
    expect(service.pruneExpiredDetails).toHaveBeenLastCalledWith(expect.objectContaining({
      now,
      permit: expect.anything(),
      onBatchCommitted: expect.any(Function),
    }));
  });

  it('service 未就绪时不建 timer；热切换后就绪再启动，当天已成功则跳过重复扫描', async () => {
    let now = Date.UTC(2026, 0, 2, 8, 0, 0);
    let service = null;
    const prune = jest.fn(async () => []);
    const timer = fakeTimer();
    const setIntervalFn = jest.fn(() => timer);
    const maintenance = createDetailMaintenance({
      getService: () => service,
      now: () => now,
      setIntervalFn,
      clearIntervalFn: jest.fn(),
      logger: { error: jest.fn() },
    });

    maintenance.start();
    await maintenance.idle();
    expect(setIntervalFn).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();

    service = withCoordinator(prune);
    maintenance.start();
    await maintenance.idle();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledTimes(1);

    // 同一进程内再次热切换：复用 timer，不重复扫描。
    maintenance.start();
    await maintenance.idle();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledTimes(1);

    // 下一次 24h 周期照常执行。
    now += DAY;
    await maintenance.runOnce({ reason: 'interval' });
    expect(prune).toHaveBeenCalledTimes(2);
  });

  it('扫描失败只记录 status 与日志，不抛出，也不影响下一次定时扫描', async () => {
    const now = Date.UTC(2026, 0, 3, 8, 0, 0);
    const sentinels = [
      'sk-maintenance-secret-123456',
      'ghp_abcdefghijklmnop',
      'xoxb-1234567890',
      'AKIAABCDEFGHIJKLMNOP',
      'AIzaabcdefghijklmnopqrstuvwxyz',
      '-----BEGIN PRIVATE KEY-----\nmaintenance-private-key-sentinel\n-----END PRIVATE KEY-----',
      'maintenance-private-key-sentinel',
    ];
    const failure = Object.assign(new Error(`disk unavailable api_key=${sentinels[0]} ${sentinels.slice(1, -1).join(' ')}`), { code: 'EIO' });
    const service = withCoordinator(jest.fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(['detail-2']));
    let callback = null;
    const timer = fakeTimer();
    const logger = { error: jest.fn() };
    const maintenance = createDetailMaintenance({
      getService: () => service,
      now: () => now,
      setIntervalFn: jest.fn((fn) => {
        callback = fn;
        return timer;
      }),
      clearIntervalFn: jest.fn(),
      logger,
    });

    maintenance.start();
    await expect(maintenance.idle()).resolves.toMatchObject({ code: 'EIO' });
    expect(maintenance.status()).toMatchObject({
      running: true,
      lastError: { reason: 'startup', code: 'EIO', at: now },
    });
    expect(maintenance.status().lastError.message).toContain('api_key=[redacted]');
    expect(logger.error).toHaveBeenCalledTimes(1);
    const diagnosticText = `${maintenance.status().lastError.message}\n${logger.error.mock.calls[0][0]}`;
    for (const sentinel of sentinels) expect(diagnosticText).not.toContain(sentinel);

    callback();
    await maintenance.idle();
    expect(service.pruneExpiredDetails).toHaveBeenCalledTimes(2);
    expect(maintenance.status()).toMatchObject({
      lastSuccessAt: now,
      lastResult: { reason: 'interval', pruned: 1, at: now },
      lastError: null,
    });
  });

  it('stop 清理 timer 和回调，不再执行扫描', async () => {
    const service = withCoordinator(jest.fn(async () => []));
    let callback = null;
    const timer = fakeTimer();
    const clearIntervalFn = jest.fn();
    const maintenance = createDetailMaintenance({
      getService: () => service,
      now: () => Date.UTC(2026, 0, 4),
      setIntervalFn: jest.fn((fn) => {
        callback = fn;
        return timer;
      }),
      clearIntervalFn,
      logger: { error: jest.fn() },
    });

    maintenance.start();
    await maintenance.idle();
    expect(maintenance.stop()).toMatchObject({ running: false });
    expect(clearIntervalFn).toHaveBeenCalledWith(timer);

    callback();
    await maintenance.idle();
    expect(service.pruneExpiredDetails).toHaveBeenCalledTimes(1);
    expect(maintenance.status().running).toBe(false);
  });
  it('pruneExpiredDetails 走 progress 模式，每批提交回调 session.renewProgress', async () => {
    const now = Date.UTC(2026, 0, 7);
    const renewProgress = jest.fn();
    let lockOptions = null;
    const session = { permit: { test: 'progress-permit' }, renewProgress };
    const prune = jest.fn(async (options) => {
      expect(typeof options.onBatchCommitted).toBe('function');
      options.onBatchCommitted();
      options.onBatchCommitted();
      return ['d1', 'd2'];
    });
    const maintenance = createDetailMaintenance({
      getService: () => ({
        pruneExpiredDetails: prune,
        getStorageCoordinator: () => ({
          withWriteLock: async (fn, options) => {
            lockOptions = options;
            return fn(session);
          },
        }),
      }),
      now: () => now,
      setIntervalFn: jest.fn(),
      clearIntervalFn: jest.fn(),
      logger: { error: jest.fn() },
    });
    maintenance.start();
    await maintenance.idle();
    expect(lockOptions).toMatchObject({ mode: 'progress' });
    expect(renewProgress).toHaveBeenCalledTimes(2);
    expect(maintenance.status()).toMatchObject({ lastResult: { pruned: 2 }, lastError: null });
  });

  it('大 backlog 多 tick：每 tick 只处理一个有界分片并 renewProgress，跨日续跑直至清空', async () => {
    let now = Date.UTC(2026, 0, 8, 8, 0, 0);
    const slices = [['d1'], ['d2'], []];
    let tick = 0;
    const renewProgress = jest.fn();
    const prune = jest.fn(async (options) => {
      const slice = slices[Math.min(tick, slices.length - 1)];
      tick += 1;
      options.onBatchCommitted();
      return slice;
    });
    const maintenance = createDetailMaintenance({
      getService: () => ({
        pruneExpiredDetails: prune,
        getStorageCoordinator: () => ({
          withWriteLock: async (fn, options) => {
            expect(options).toMatchObject({ mode: 'progress' });
            return fn({ permit: { test: 'tick-permit' }, renewProgress });
          },
        }),
      }),
      now: () => now,
      setIntervalFn: jest.fn(),
      clearIntervalFn: jest.fn(),
      logger: { error: jest.fn() },
    });
    maintenance.start();
    await maintenance.idle();
    expect(maintenance.status().lastResult).toMatchObject({ pruned: 1 });
    expect(maintenance.status().lastSuccessDay).toBe('2026-1-8');
    now += DAY;
    await maintenance.runOnce({ reason: 'interval' });
    expect(maintenance.status().lastResult).toMatchObject({ pruned: 1 });
    expect(maintenance.status().lastSuccessDay).toBe('2026-1-9');
    now += DAY;
    await maintenance.runOnce({ reason: 'interval' });
    expect(maintenance.status().lastResult).toMatchObject({ pruned: 0 });
    expect(maintenance.status().lastSuccessDay).toBe('2026-1-10');
    expect(prune).toHaveBeenCalledTimes(3);
    expect(renewProgress).toHaveBeenCalledTimes(3);
    expect(maintenance.status().lastError).toBeNull();
  });

  it('detailRetentionBacklog 可观测 + 同 tick 连续分片直到清空，并允许同日 force 续跑', async () => {
    const now = Date.UTC(2026, 0, 11, 8, 0, 0);
    const renewProgress = jest.fn();
    const slices = [['d1'], ['d2'], []];
    const backlogs = [
      { remaining: 2, oldestExpiredAt: 1000 },
      { remaining: 1, oldestExpiredAt: 1000 },
      { remaining: 0, oldestExpiredAt: null },
    ];
    let sliceIndex = 0;
    let backlogIndex = 0;
    const prune = jest.fn(async (options) => {
      options.onBatchCommitted();
      const slice = slices[Math.min(sliceIndex, slices.length - 1)];
      sliceIndex += 1;
      return slice;
    });
    const backlog = jest.fn(async () => backlogs[Math.min(backlogIndex++, backlogs.length - 1)]);
    const maintenance = createDetailMaintenance({
      getService: () => ({
        pruneExpiredDetails: prune,
        detailRetentionBacklog: backlog,
        getStorageCoordinator: () => ({
          withWriteLock: async (fn, options) => {
            expect(options).toMatchObject({ mode: 'progress' });
            return fn({ permit: { test: 'continuous-tick-permit' }, renewProgress });
          },
        }),
      }),
      now: () => now,
      setIntervalFn: jest.fn(),
      clearIntervalFn: jest.fn(),
      logger: { error: jest.fn() },
    });
    maintenance.start();
    await maintenance.idle();
    expect(prune).toHaveBeenCalledTimes(3);
    expect(renewProgress.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(maintenance.status()).toMatchObject({
      lastSuccessDay: '2026-1-11',
      lastResult: { pruned: 2, remainingExpired: 0, oldestExpiredAt: null },
      lastError: null,
    });
    // 同日显式 force 仍可续跑（不被 lastSuccessDay 跳过）。
    await maintenance.runOnce({ reason: 'forced', force: true });
    expect(prune).toHaveBeenCalledTimes(4);
  });

  it('coordinator 缺失显式 capability_unavailable 503，不无 permit 调用 pruneExpiredDetails', async () => {
    const prune = jest.fn(async () => []);
    const maintenance = createDetailMaintenance({
      getService: () => ({ pruneExpiredDetails: prune }),
      now: () => Date.UTC(2026, 0, 6),
      setIntervalFn: jest.fn(),
      clearIntervalFn: jest.fn(),
      logger: { error: jest.fn() },
    });
    maintenance.start();
    await maintenance.idle();
    expect(prune).not.toHaveBeenCalled();
    expect(maintenance.status().lastError).toMatchObject({ code: 'capability_unavailable' });
    expect(maintenance.status().lastSuccessAt).toBeNull();
  });
});

describe('capability 幂等账本周期维护', () => {
  it('零请求推进完整间隔：24h 账本物理过期、脱敏且保持 0600/0700', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mebular-capability-ledger-idle-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    let now = Date.UTC(2026, 0, 5);
    let callback = null;
    const timer = fakeTimer();
    const sentinels = [
      'sk-ledger-content-sentinel-123456',
      'ghp_abcdefghijklmnop',
      'xoxb-1234567890',
      'AKIAABCDEFGHIJKLMNOP',
      'AIzaabcdefghijklmnopqrstuvwxyz',
      '-----BEGIN PRIVATE KEY-----\nledger-private-key-sentinel\n-----END PRIVATE KEY-----',
      'ledger-private-key-sentinel',
    ];
    const service = {
      writeDetails: async (items) => ({
        results: items.map((item, index) => ({
          clientItemId: item.clientItemId,
          status: 'created',
          id: `detail-ledger-${index}`,
          type: 'detail_record',
          kind: 'detail_record',
          domain: item.domain,
          detailKind: item.detailKind,
          contentHash: item.contentHash,
          message: `api_key=${sentinels[0]} ${sentinels.slice(1, -1).join(' ')}`,
        })),
        created: items.length,
        duplicates: 0,
        failed: 0,
        partial: false,
        evicted: [],
      }),
    };
    const handler = createMemoryCapabilityHandler({
      home,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getService: () => service,
      now: () => now,
      idempotencyMaintenanceIntervalMs: 1_000,
      setIntervalFn: (fn) => {
        callback = fn;
        return timer;
      },
      clearIntervalFn: jest.fn(),
    });
    cleanups.push(async () => { await handler.dispose(); });
    await handler.prepare();
    await handler.idempotencyIdle();
    expect(callback).not.toBeNull();
    const capabilityToken = (await readCapabilityToken({ home, env: {} }))?.token;
    expect(typeof capabilityToken).toBe('string');

    const res = {
      statusCode: 200,
      body: '',
      setHeader() {},
      end(body) { this.body = body; },
    };
    await handler({
      req: {
        method: 'POST',
        socket: { remoteAddress: '127.0.0.1' },
        headers: {
          'idempotency-key': 'ledger-idle-expiry',
          authorization: `Bearer ${capabilityToken}`,
          host: '127.0.0.1',
        },
      },
      res,
      url: new URL('http://127.0.0.1/internal/memory/v1/detail'),
      body: Buffer.from(JSON.stringify({
        actor: { type: 'user' },
        op: 'write',
        items: [{
          clientItemId: 'detail-ledger-item',
          domain: 'default',
          detailKind: 'raw_chunk',
          role: 'user',
          recordIds: ['record-1'],
          text: 'detail response contains no body',
        }],
      })),
    });
    expect(res.body).toContain('"ok":true');
    expect(res.statusCode).toBe(200);
    // AB-on：L2 仅本机 SQLite 幂等元数据缓存（0600），不创建/读写旧 JSON 账本，存 IDs/hashes/enums 无正文/敏感数据。
    const l2Path = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    const readL2Bytes = async () => Buffer.concat([
      await readFile(l2Path).catch(() => Buffer.alloc(0)),
      await readFile(`${l2Path}-wal`).catch(() => Buffer.alloc(0)),
    ]).toString('utf8');
    const initial = await readL2Bytes();
    for (const sentinel of sentinels) expect(initial).not.toContain(sentinel);
    expect(initial).not.toContain('detail response contains no body');

    now += 24 * 60 * 60 * 1000 + 1_000;
    callback();
    await handler.idempotencyIdle();
    const expired = await readL2Bytes();
    for (const sentinel of sentinels) expect(expired).not.toContain(sentinel);
    expect(handler.idempotencyMaintenance().lastResult).toMatchObject({
      removed: 1,
      count: 0,
    });
    expect(handler.idempotencyMaintenance().lastResult.bytes).toBeGreaterThan(0);
    if (process.platform !== 'win32') {
      expect((await stat(l2Path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(home, 'memory-runtime'))).mode & 0o777).toBe(0o700);
    }
  });
});

describe('MCP daemon 详情维护生命周期', () => {
  it('启动即墓碑过期详情；不触碰 record.updatedAt；close 清理 timer', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mebular-detail-maintenance-'));
    process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
    const master = await new IdentityManager().generateUserMasterKey();
    const app = new Mebular({
      storagePath: join(home, 'store.jsonl'),
      deviceId: 'device-detail-maintenance',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      sync: { autoSync: false },
    });
    await app.initialize();
    cleanups.push(async () => {
      await app.shutdown().catch(() => undefined);
      await rm(home, { recursive: true, force: true });
    });
    const service = new MemoryService(app);
    const [record] = await withLegacyPermit(service, (permit) => service.write([{
      type: 'observation',
      content: 'maintenance record',
      metadata: { namespace: 'agent:maintenance' },
    }], { permit }));
    const recordBefore = await app.graph.getNode(record.id);
    const written = await withLegacyPermit(service, (permit) => service.writeDetails([{
      domain: 'agent:maintenance',
      detailKind: 'raw_chunk',
      role: 'user',
      text: 'expired detail',
      recordIds: [record.id],
      expiresAt: Date.now() - 1_000,
      provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
    }], { permit }));
    const detailId = written.results[0].id;

    const server = await startHttpServer({
      home,
      app,
      service,
      config: { deviceId: 'device-detail-maintenance', sync: { namespaces: [] } },
      buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
      host: '127.0.0.1',
      port: 0,
      auth: 'none',
    });
    cleanups.push(async () => { await server.close(); });

    await waitFor(() => server.getState().detailMaintenance.lastSuccessAt !== null);
    const state = server.getState();
    expect(state.detailMaintenance).toMatchObject({ running: true, lastError: null });
    expect(state.detailMaintenance.lastResult.pruned).toBe(1);

    const detail = await app.graph.getNode(detailId);
    expect(detail.deletedAt).toBeGreaterThan(0);
    expect(detail.metadata.deletedReason).toBe('retention_expired');
    const recordAfter = await app.graph.getNode(record.id);
    expect(recordAfter.updatedAt).toBe(recordBefore.updatedAt);
    expect(recordAfter.metadata?.detailAvailable).toBeUndefined();
    expect(await service.detailAvailabilityForRecords([record.id]))
      .toEqual(new Map([[record.id, false]]));

    await server.close();
    expect(server.getState().detailMaintenance.running).toBe(false);
  }, 15_000);
});
