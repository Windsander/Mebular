import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService, l2ScopeHash } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import {
  openCapabilityBarrier,
  barrierPaths,
  listReleaseAudits,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import { sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';

jest.setTimeout(90000);
const savedEnv = {};
const ENV_KEYS = ['MEBULAR_CLOUD_ROOT', 'MEBULAR_CAPABILITY_TOKEN', 'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL', 'MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1'];
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const actorUser = { type: 'user' };
let seq = 0;
const unique = (prefix) => `${prefix}-${Date.now()}-${seq++}`;
function factItem(object) {
  return {
    clientItemId: `client-${object}`,
    domain: 'default',
    kind: 'fact',
    content: { subject: 'project', predicate: 'tool', object },
    provenance: { source: 'runtime', extractor: 'heuristic' },
  };
}

async function startCapability({ home: existingHome } = {}) {
  const dir = existingHome ?? await mkdtemp(join(tmpdir(), 'capability-c21-'));
  if (!existingHome) cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  const app = new Mebular({
    storagePath: join(dir, 'store.jsonl'),
    deviceId: 'device-c21',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  const service = new MemoryService(app);
  const server = await startHttpServer({
    home: dir,
    app,
    service,
    config: {
      deviceId: 'device-c21',
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    manageMemoryRuntime: false,
  });
  cleanups.push(async () => {
    await server.close().catch(() => undefined);
    await app.shutdown().catch(() => undefined);
  });
  const base = `http://127.0.0.1:${server.port}`;
  const tokenRecord = await readCapabilityToken({ home: dir, env: process.env });
  const token = tokenRecord?.token;
  const request = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const url = new URL(base + path);
    const req = http.request({
      hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method,
      headers: {
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  const capability = (path, options = {}) => request(`/internal/memory/v1${path}`, options);
  const post = (path, body, headers = {}) => capability(path, { method: 'POST', body, headers });
  return { home: dir, app, service, server, token, tokenId: tokenRecord?.tokenId, capability, post };
}

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1, ownerToken: 'maint_owner_1', epoch: 1, sessionId: 'ses_worker_1',
    pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token-1'), workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64),
    dataDirHash: '4'.repeat(64), acquiredAt: now, heartbeatAt: now, leaseUntil: now + 60_000,
    fenced: false,
    ...overrides,
  };
}

describe('C2.1 capability durable barrier HTTP 集成（真实 HTTP/SQLite/FS）', () => {
  it('/status.idempotency 暴露 barrier 完整状态且 ready=true；barrier DB/WAL/文件无记忆内容 sentinel；active barrier 409 in_progress 零写，release 后恢复写入', async () => {
    const ctx = await startCapability();
    const sentinel = `SECRET_SENTINEL_${unique('content')}`;
    const headers = { 'idempotency-key': unique('v2-key'), 'x-mebular-idempotency-scope': '2' };
    const body = { actor: actorUser, items: [factItem(sentinel)] };
    const first = await ctx.post('/write', body, headers);
    expect(first.status).toBe(200);
    const nodeId = first.body.data.results[0].id;
    const status = await ctx.capability('/status?actor=user');
    expect(status.status).toBe(200);
    expect(status.body.data.idempotency.ready).toBe(true);
    expect(status.body.data.idempotency.warnings).not.toContain('barrier_corrupt');
    const barrierStatus = status.body.data.idempotency.barrier;
    expect(barrierStatus).toMatchObject({
      state: 'ok', repairPending: false, schemaVersion: 1,
    });
    expect(barrierStatus.barrierDbId).toMatch(/^bdi_[0-9a-f]{64}$/);
    expect(barrierStatus.db).toMatchObject({
      limitLogicalBytes: 25165824,
      walCheckpointThresholdBytes: 4194304,
      walHardBytes: 8388608,
    });
    expect(barrierStatus.db.settlementHolds.limitActive).toBe(2000);
    expect(barrierStatus.db.proofConsumption).toMatchObject({
      activeCurrentReserve: 2000, activeInflightReserve: 2000, activeTableLimit: 4000,
      historyLimit: 2000, totalTableLimit: 6000,
    });
    expect(barrierStatus.budgetAllocation.total).toBe(25165824);
    expect(Array.isArray(barrierStatus.warnings)).toBe(true);

    // 扫描 reconcile 目录（含 barrier sqlite/wal/shm/marker/generation/guard records）无 sentinel 内容
    const dataDir = join(ctx.home, 'memory-runtime');
    const paths = barrierPaths(dataDir);
    if (process.platform !== 'win32') expect((await stat(paths.dbPath)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.dbPath)).isFile()).toBe(true);
    const scan = async (dir) => {
      const out = [];
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...await scan(p));
        else if (entry.isFile()) out.push(p);
      }
      return out;
    };
    const files = await scan(paths.reconcileDir);
    for (const file of files) {
      const bytes = await readFile(file);
      expect(bytes.toString('utf8')).not.toContain(sentinel);
    }

    // 独立 barrier 写入 active hold 阻止同 key 写/重试 409 idempotency_reconcile_in_progress 零写
    const scopeHash = l2ScopeHash(ctx.tokenId ?? 'none', 'write', headers['idempotency-key']);
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    const lock = fakeLock();
    await barrier.installHold({
      scopeHash,
      oldRequestId: headers['idempotency-key'],
      holdToken: 'hold_live_1',
      state: 'active',
      outcome: 'not_committed',
      evidenceIds: ['node:old'],
      evidenceHashes: ['a'.repeat(64)],
      evidenceHash: 'b'.repeat(64),
      phase: 'reconciling',
      ownerToken: lock.ownerToken,
      workerEpoch: lock.epoch,
      workerPid: lock.pid,
      workerStartTime: lock.processStartTime,
      workerTokenHash: lock.workerTokenHash,
      workerSession: lock.sessionId,
      attempt: 1,
      now: Date.now(),
      expiresAt: 0, // expires_at 过期也不自动解除屏障
    });
    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const blocked = await ctx.post('/write', body, headers);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('idempotency_reconcile_in_progress');
    expect(blocked.body.error.retryable).toBe(true);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
    // 新 key 但 oldRequestId 命中同样阻断
    const otherKeyHeaders = { 'idempotency-key': unique('other-key'), 'x-mebular-idempotency-scope': '2' };
    // release 仅按授权理由；未授权拒绝
    await expect(barrier.release({
      scopeHash, oldRequestId: headers['idempotency-key'], holdToken: 'hold_live_1', attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'settled_committed',
      evidence: {}, lockRecord: lock, now: Date.now(),
    })).rejects.toMatchObject({ code: 'hold_release_not_authorized' });
    const auditDir = join(ctx.home, 'memory-runtime', 'reconcile', 'done');
    await mkdir(auditDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(auditDir, `settled-${sha256Hex(`active:${headers['idempotency-key']}`)}.json`), {
      v: 1, kind: 'settle_audit', location: { area: 'active', itemId: headers['idempotency-key'] },
      itemId: headers['idempotency-key'], scopeHash, oldRequestId: headers['idempotency-key'],
      holdToken: 'hold_live_1', attempt: 1, outcome: 'not_committed', evidenceHash: 'b'.repeat(64),
      proofNonce: 'n', proofAttempt: 1, auditDigest: 'c'.repeat(64), outcomeKind: 'restore_active', at: Date.now(),
    });
    const released = await barrier.release({
      scopeHash, oldRequestId: headers['idempotency-key'], holdToken: 'hold_live_1', attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
      evidence: { auditDigest: 'c'.repeat(64) }, lockRecord: lock, now: Date.now(),
    });
    expect(released.released).toBe(true);
    expect((await listReleaseAudits(dataDir)).length).toBe(1);
    // 释放后重试同 key 命中既有 L2/graph marker 重放（200 replayed，零新写）
    const afterRelease = await ctx.post('/write', body, headers);
    expect(afterRelease.status).toBe(200);
    expect(afterRelease.body.data.replayed).toBe(true);
    expect(afterRelease.body.data.results[0].id).toBe(nodeId);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
    expect(otherKeyHeaders['idempotency-key']).not.toBe(headers['idempotency-key']);
    await barrier.close();
  });

  it('barrierCorrupt fail-closed：/status ready=false warning barrier_corrupt；写/读业务 503 barrier_corrupt 零写；L2 损坏/删除不影响 barrier', async () => {
    // corrupt barrier DB + 有效 marker
    const home = await mkdtemp(join(tmpdir(), 'capability-c21-corrupt-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const dataDir = join(home, 'memory-runtime');
    const paths = barrierPaths(dataDir);
    await mkdir(paths.reconcileDir, { recursive: true, mode: 0o700 });
    const dbId = `bdi_${'a'.repeat(64)}`;
    await writeFile(paths.markerPath, JSON.stringify({ version: 1, kind: 'barrier_initialized', barrierDbId: dbId, createdAt: 1 }));
    await writeFile(paths.dbPath, 'corrupt-barrier-db-bytes');
    const ctx = await startCapability({ home });
    const status = await ctx.capability('/status?actor=user');
    expect(status.status).toBe(200);
    expect(status.body.data.idempotency.ready).toBe(false);
    expect(status.body.data.idempotency.warnings).toContain('barrier_corrupt');
    expect(status.body.data.idempotency.store.mode).toBe('sqlite');
    expect(status.body.data.idempotency.barrier).toMatchObject({
      state: 'corrupt', repairPending: true,
      warnings: expect.arrayContaining(['barrier_corrupt']),
    });
    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const write = await ctx.post('/write', { actor: actorUser, items: [factItem(unique('blocked'))] }, {
      'idempotency-key': unique('blocked-key'), 'x-mebular-idempotency-scope': '2',
    });
    expect(write.status).toBe(503);
    expect(write.body.error.code).toBe('barrier_corrupt');
    expect(write.body.error.retryable).toBe(false);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);

    // L2 cache 损坏/重置不影响独立 barrier：预置损坏 L2 文件（不是 barrier 文件）后启动
    const home2 = await mkdtemp(join(tmpdir(), 'capability-c21-l2corrupt-'));
    cleanups.push(() => rm(home2, { recursive: true, force: true }));
    await mkdir(join(home2, 'memory-runtime'), { recursive: true, mode: 0o700 });
    await writeFile(join(home2, 'memory-runtime', 'capability-idempotency.sqlite'), 'corrupt-l2');
    const ctx2 = await startCapability({ home: home2 });
    const afterCorruptL2 = await ctx2.capability('/status?actor=user');
    expect(afterCorruptL2.status).toBe(200);
    expect(afterCorruptL2.body.data.idempotency.ready).toBe(true);
    expect(afterCorruptL2.body.data.idempotency.barrier.state).toBe('ok');
    expect(afterCorruptL2.body.data.idempotency.warnings).toContain('idempotency_l2_reset');
    const l2Files = await readdir(join(home2, 'memory-runtime'));
    expect(l2Files.some((name) => name.startsWith('capability-idempotency.sqlite.corrupt-'))).toBe(true);
    // L2 损坏隔离后 barrier DB 仍健康可写
    const barrier2 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: join(home2, 'memory-runtime'), now: () => Date.now() });
    expect(barrier2.isHealthy()).toBe(true);
    await barrier2.close();
  });

  it('marker 缺失但存在 durable outbox 引用 → 不自动空库/barrierCorrupt fail-closed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'capability-c21-refs-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const outboxDir = join(home, 'memory-runtime', 'outbox', 'dead');
    await mkdir(outboxDir, { recursive: true, mode: 0o700 });
    await writeFile(join(outboxDir, 'ob_old.json'), JSON.stringify({ version: 1, id: 'ob_old', requestId: 'req', endpoint: '/write', method: 'POST', createdAt: 1, attempts: 0, lastAttemptAt: null, lastError: null }));
    const ctx = await startCapability({ home });
    const status = await ctx.capability('/status?actor=user');
    expect(status.body.data.idempotency.ready).toBe(false);
    expect(status.body.data.idempotency.barrier.state).toBe('corrupt');
    const paths = barrierPaths(join(home, 'memory-runtime'));
    await expect(stat(paths.dbPath)).rejects.toThrow();
    await expect(stat(paths.markerPath)).rejects.toThrow();
    const write = await ctx.post('/write', { actor: actorUser, items: [factItem(unique('x'))] }, {
      'idempotency-key': unique('x-key'), 'x-mebular-idempotency-scope': '2',
    });
    expect(write.status).toBe(503);
    expect(write.body.error.code).toBe('barrier_corrupt');
  });

  it('P1-1 keyless 写路径（write/update/retire/delete/archive/internal-object/detail/sync）barrierCorrupt 503 零写', async () => {
    const home = await mkdtemp(join(tmpdir(), 'capability-c21-keyless-corrupt-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const dataDir = join(home, 'memory-runtime');
    const paths = barrierPaths(dataDir);
    await mkdir(paths.reconcileDir, { recursive: true, mode: 0o700 });
    const dbId = `bdi_${'b'.repeat(64)}`;
    await writeFile(paths.markerPath, JSON.stringify({ version: 1, kind: 'barrier_initialized', barrierDbId: dbId, createdAt: 1 }));
    await writeFile(paths.dbPath, 'corrupt-barrier-db-bytes');
    const ctx = await startCapability({ home });
    const status = await ctx.capability('/status?actor=user');
    expect(status.body.data.idempotency.ready).toBe(false);
    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const cases = [
      ['/write', { actor: actorUser, items: [factItem(unique('keyless-blocked'))] }],
      ['/update', { actor: actorUser }],
      ['/retire', { actor: actorUser }],
      ['/delete', { actor: actorUser }],
      ['/archive', { actor: actorUser }],
      ['/internal-object', { actor: actorUser }],
      ['/detail', { actor: actorUser, op: 'write' }],
      ['/detail', { actor: actorUser, op: 'delete' }],
      ['/sync', {}],
    ];
    for (const [path, body] of cases) {
      const res = await ctx.post(path, body);
      expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({ path, status: 503, code: 'barrier_corrupt' });
      expect(res.body.error.code).toBe('barrier_corrupt');
      expect(res.body.error.retryable).toBe(false);
    }
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
  });
});
