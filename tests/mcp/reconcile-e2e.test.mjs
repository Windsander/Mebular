// C2.1 零人工 E2E：真实 daemon HTTP capability + 真实 fork worker 子进程 + 真实 FS/SQLite/LCK-3/IPC。
// 不执行任何 CLI / 不调用任何 outbox/reconcile mutation 路由；worker 自动发现 ambiguous outbox、
// 写 reconcileHold → capability.settle 安装持久 barrier+清 receipt → confirmRenew proof →
// settleReconcileHold → 释放 barrier → job done，outbox 自动清空且记忆图不被 C2.1 修改。

import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService, l2ScopeHash } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { openCapabilityBarrier, listReleaseAudits } from '../../packages/mcp/src/reconcile-barrier.mjs';
import { readMaintenanceLock, maintenancePaths } from '../../packages/mcp/src/reconcile-maintenance.mjs';

jest.setTimeout(60000);
const savedEnv = {};
const ENV_KEYS = ['MEBULAR_CLOUD_ROOT', 'MEBULAR_CAPABILITY_TOKEN', 'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL'];
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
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

async function startDaemonCapability({ wired = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'capability-c21-e2e-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  const app = new Mebular({
    storagePath: join(dir, 'store.jsonl'),
    deviceId: 'device-c21-e2e',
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
      deviceId: 'device-c21-e2e',
      memoryRuntime: wired
        ? { enabled: true, command: join(dir, 'missing-sidecar-command') }
        : { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    manageMemoryRuntime: wired,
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
  const post = (path, body, headers = {}) => request(`/internal/memory/v1${path}`, { method: 'POST', body, headers });
  return { home: dir, dataDir: join(dir, 'memory-runtime'), app, service, server, token, tokenId: tokenRecord?.tokenId, request, post };
}

async function writeAmbiguousOutboxItem({ dataDir, id, scopeHash, requestId, body = { item: 'ambiguous' }, includeMeta = true }) {
  const outboxRoot = join(dataDir, 'outbox');
  await mkdir(join(outboxRoot, 'dead'), { recursive: true, mode: 0o700 });
  const now = Date.now();
  const item = {
    version: 1,
    id,
    requestId,
    endpoint: '/write',
    method: 'POST',
    body,
    createdAt: now,
    expiresAt: now + 30 * 24 * 60 * 60 * 1000,
    attempts: 1,
    lastAttemptAt: now,
    lastError: 'timeout',
    lineageRootId: id,
    generation: 0,
    splitDepth: 0,
    parentId: null,
    state: 'active',
    ambiguousUnresolved: { code: 'timeout', at: now, possibleCommit: true },
    ...(includeMeta ? {
      meta: {
        capabilityScope: {
          v: 1,
          scopeHash,
          route: 'write',
          requestId,
          bodyHash: 'b'.repeat(64),
        },
      },
    } : {}),
  };
  const itemPath = join(outboxRoot, `${id}.json`);
  await writeFile(itemPath, JSON.stringify(item));
  return itemPath;
}

async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
}

async function startWorker(daemon) {
  const supervisor = new ReconcileSupervisor({
    home: daemon.home,
    dataDir: daemon.dataDir,
    getApp: () => daemon.app,
    capability: null,
    sidecarSupervisor: null,
    tickIntervalMs: 150,
    heartbeatTimeoutMs: 5000,
    now: () => Date.now(),
    env: {
      ...process.env,
      MEBULAR_RECONCILE_TICK_MS: '150',
      MEBULAR_RECONCILE_HEARTBEAT_MS: '120',
      MEBULAR_RECONCILE_LEASE_MS: '60000',
    },
  });
  cleanups.push(() => supervisor.dispose());
  await supervisor.start();
  return supervisor;
}

describe('C2.1 零人工 E2E：daemon + fork worker 自动 reconcile/retire/restart-ready（真实进程/HTTP/FS/SQLite）', () => {
  it('ambiguous active item 已提交：worker 自动写 hold→settle barrier→proof→settle→release→job done，outbox 自动清空，记忆图不变', async () => {
    const daemon = await startDaemonCapability();
    // 真实 capability v2 写入产生 committed graph marker；C2.1 永远不改图。
    const key = unique('idem-old-key');
    const headers = { 'idempotency-key': key, 'x-mebular-idempotency-scope': '2' };
    const body = { actor: actorUser, items: [factItem(unique('fact'))] };
    const first = await daemon.post('/write', body, headers);
    expect(first.status).toBe(200);
    const nodeId = first.body.data.results[0].id;
    const nodesBefore = await daemon.app.storage.listNodes();
    const eventsBefore = await daemon.app.storage.listEvents();
    const epochBefore = await daemon.app.storage.getCommittedWriteEpoch();

    const scopeHash = l2ScopeHash(daemon.tokenId ?? 'none', 'write', key);
    const itemPath = await writeAmbiguousOutboxItem({
      dataDir: daemon.dataDir,
      id: 'ob_e2e_committed',
      scopeHash,
      requestId: key,
      body,
    });
    const supervisor = await startWorker(daemon);
    await waitFor(async () => {
      try {
        await stat(itemPath);
        return false;
      } catch {
        return true;
      }
    });
    // 等 job done + barrier release audit 落盘
    await waitFor(async () => (await listReleaseAudits(daemon.dataDir)).length >= 1);
    const jobsDir = join(daemon.dataDir, 'reconcile', 'jobs');
    const doneDir = join(daemon.dataDir, 'reconcile', 'done');
    const doneFiles = await waitFor(async () => {
      const names = (await readdir(doneDir).catch(() => [])).filter((n) => n.startsWith('rj_') && n.endsWith('.json'));
      return names.length > 0 ? names : false;
    });
    const jobFiles = (await readdir(jobsDir)).filter((n) => n.startsWith('rj_') && n.endsWith('.json'));
    expect(jobFiles.length).toBe(1);
    const job = JSON.parse(await readFile(join(jobsDir, jobFiles[0]), 'utf8'));
    expect(job.status).toBe('done');
    expect(job.outcome).toBe('completed');
    expect(job.result).toMatchObject({ outcome: 'settled', outboxId: 'ob_e2e_committed', location: 'active' });
    const done = JSON.parse(await readFile(join(doneDir, doneFiles[0]), 'utf8'));
    expect(done).toMatchObject({ kind: 'reconcile_job_done', outcome: 'completed', status: 'done' });

    // barrier 已释放且无 active hold；LCK-3 maintenance lock/gate 已释放
    await waitFor(async () => (await readMaintenanceLock(daemon.dataDir)) === null);
    await waitFor(async () => {
      try { await stat(maintenancePaths(daemon.dataDir).gatePath); return false; } catch { return true; }
    });
    const audits = await listReleaseAudits(daemon.dataDir);
    expect(audits[0]).toMatchObject({
      scopeHash, oldRequestId: key, releaseReason: 'settled_committed',
    });
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir: daemon.dataDir, now: () => Date.now() });
    expect(barrier.isHealthy()).toBe(true);
    expect(await barrier.findActiveHold({ scopeHash, oldRequestId: key })).toBeNull();
    expect((await barrier.status()).db.settlementHolds.active).toBe(0);
    await barrier.close();

    // 记忆图未被 C2.1 修改：node/event/epoch 完全一致，仅 outbox local 元数据变化。
    const nodesAfter = await daemon.app.storage.listNodes();
    expect(nodesAfter.length).toBe(nodesBefore.length);
    expect(nodesAfter.find((n) => n.id === nodeId)?.content).toEqual(nodesBefore.find((n) => n.id === nodeId)?.content);
    expect((await daemon.app.storage.listEvents()).length).toBe(eventsBefore.length);
    expect(await daemon.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);

    // capability 状态健康，worker 进程仍在运行（无 CLI/人工干预）
    const status = await daemon.request('/internal/memory/v1/status?actor=user');
    expect(status.body.data.idempotency.ready).toBe(true);
    expect(status.body.data.idempotency.barrier.state).toBe('ok');
    expect(supervisor.snapshot().running).toBe(true);
    // 同 key 重试仍命中 graph marker 零新写
    const replay = await daemon.post('/write', body, headers);
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(await daemon.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
  });

  it('dead generation_exhausted 普通 S0 → worker 自动 re-intent S0-S4 + internalCommit + SupersessionIndex：旧 key 永久 409 superseded，新 root active，图事实不变', async () => {
    const daemon = await startDaemonCapability();
    const oldKey = unique('idem-dead-key');
    const scopeHash = l2ScopeHash(daemon.tokenId ?? 'none', 'write', oldKey);
    const outboxRoot = join(daemon.dataDir, 'outbox');
    await mkdir(join(outboxRoot, 'dead'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const oldDead = {
      version: 1,
      id: 'ob_e2e_dead_old',
      requestId: oldKey,
      endpoint: '/write',
      method: 'POST',
      body: { items: [{ clientItemId: 'c-dead', kind: 'fact' }] },
      createdAt: now - 5000,
      expiresAt: now + 30 * 24 * 60 * 60 * 1000,
      attempts: 6,
      lastAttemptAt: now - 2000,
      lastError: 'replay_unavailable',
      error: 'generation_exhausted',
      deadAt: now - 1000,
      lineageRootId: 'ob_e2e_dead_old',
      generation: 5,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      meta: {
        capabilityScope: { v: 1, scopeHash, route: 'write', requestId: oldKey, bodyHash: 'b'.repeat(64) },
      },
    };
    const deadPath = join(outboxRoot, 'dead', `${oldDead.id}.json`);
    await writeFile(deadPath, JSON.stringify(oldDead));
    const nodesBefore = await daemon.app.storage.listNodes();
    const eventsBefore = await daemon.app.storage.listEvents();
    const supervisor = await startWorker(daemon);
    const newActiveId = await waitFor(async () => {
      const active = (await readdir(outboxRoot).catch(() => [])).filter((n) => n.endsWith('.json'));
      for (const name of active) {
        if (name === `${oldDead.id}.json`) continue;
        const item = JSON.parse(await readFile(join(outboxRoot, name), 'utf8'));
        if (item.state === 'active' && item.meta?.reintentOf === oldDead.id) return item.id;
      }
      return false;
    });
    const newActive = JSON.parse(await readFile(join(outboxRoot, `${newActiveId}.json`), 'utf8'));
    expect(newActive).toMatchObject({
      id: newActiveId, lineageRootId: newActiveId, generation: 0, splitDepth: 0, parentId: null, state: 'active',
    });
    expect(newActive.meta).toMatchObject({ reintentOf: oldDead.id, supersedesLineageRootId: oldDead.id });
    // 旧 dead 保持 dead 位置（不改历史），protected 与 done completed 落盘
    const oldDeadAfter = JSON.parse(await readFile(deadPath, 'utf8'));
    expect(oldDeadAfter.state).toBe('dead');
    expect(oldDeadAfter.reintentIntent?.reintentKey).toMatch(/^[0-9a-f]{64}$/);
    await waitFor(async () => (await listReleaseAudits(daemon.dataDir)).length >= 1);
    const audits = await listReleaseAudits(daemon.dataDir);
    expect(audits.some((audit) => audit.releaseReason === 's2_supersedes' && audit.scopeHash === scopeHash)).toBe(true);
    const doneDir = join(daemon.dataDir, 'outbox', 'reconcile', 'done');
    const doneFiles = await waitFor(async () => {
      const names = (await readdir(doneDir).catch(() => [])).filter((n) => n.startsWith('reintent-') && n.endsWith('.json'));
      return names.length > 0 ? names : false;
    });
    expect(doneFiles.length).toBe(1);
    const done = JSON.parse(await readFile(join(doneDir, doneFiles[0]), 'utf8'));
    expect(done).toMatchObject({ outcome: 'completed', newId: newActiveId, oldLineageRootId: oldDead.id });
    const prot = JSON.parse(await readFile(join(daemon.dataDir, 'outbox', 'reconcile', 'protected', `${oldDead.id}.json`), 'utf8'));
    expect(prot).toMatchObject({ oldId: oldDead.id, reintentKey: done.reintentKey });
    expect(prot.protectionUntil).toBeGreaterThanOrEqual(now + 29 * 24 * 60 * 60 * 1000);
    // internal_object_op op record event 持久（事件 +1），记忆事实节点完全不变
    const eventsAfter = await daemon.app.storage.listEvents();
    expect(eventsAfter.length).toBe(eventsBefore.length + 1);
    const opEvent = eventsAfter.find((event) => event.type === 'internal_object_op');
    expect(opEvent?.data).toMatchObject({
      v: 1, op: 'reintent', oldScopeHash: scopeHash, oldRequestId: oldKey, supersedes: true,
      from: { lineageRootId: oldDead.id, leafId: oldDead.id, requestId: oldKey },
      to: { id: newActiveId, requestId: newActive.requestId },
    });
    const nodesAfter = await daemon.app.storage.listNodes();
    expect(nodesAfter.length).toBe(nodesBefore.length);
    // 旧 key 重试：SupersessionIndex 永久 409 idempotency_superseded 零写
    const writeOld = await daemon.post('/write', { actor: actorUser, items: [factItem(unique('old-retry'))] }, {
      'idempotency-key': oldKey, 'x-mebular-idempotency-scope': '2',
    });
    expect(writeOld.status).toBe(409);
    expect(writeOld.body.error.code).toBe('idempotency_superseded');
    expect(writeOld.body.error.retryable).toBe(false);
    expect((await daemon.app.storage.listEvents()).length).toBe(eventsAfter.length);
    // 等待 worker tick 结束并确认不会为已完成旧 dead 反复建新 job
    await waitFor(async () => {
      const jobs = (await readdir(join(daemon.dataDir, 'reconcile', 'jobs')).catch(() => [])).filter((n) => n.startsWith('rj_') && n.endsWith('.json'));
      if (jobs.length === 0) return false;
      for (const name of jobs) {
        const job = JSON.parse(await readFile(join(daemon.dataDir, 'reconcile', 'jobs', name), 'utf8'));
        if (job.status !== 'done') return false;
      }
      return true;
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
    const jobsNow = (await readdir(join(daemon.dataDir, 'reconcile', 'jobs'))).filter((n) => n.startsWith('rj_') && n.endsWith('.json'));
    expect(jobsNow.length).toBe(1);
    expect(supervisor.snapshot().running).toBe(true);
  });

  it('ambiguous active item 未提交：worker 自动 settle not_committed → 恢复 active + 清除 hold/latch + release barrier；下一次正常重放可用', async () => {
    const daemon = await startDaemonCapability();
    const key = unique('idem-uncommitted-key');
    const scopeHash = l2ScopeHash(daemon.tokenId ?? 'none', 'write', key);
    const itemPath = await writeAmbiguousOutboxItem({
      dataDir: daemon.dataDir,
      id: 'ob_e2e_uncommitted',
      scopeHash,
      requestId: key,
    });
    const supervisor = await startWorker(daemon);
    const restored = await waitFor(async () => {
      try {
        const item = JSON.parse(await readFile(itemPath, 'utf8'));
        if (item.state === 'active' && !item.reconcileHold && item.meta?.ambiguousResolution === 'c2_not_committed') {
          return item;
        }
      } catch {
        // item 可能暂时不可读
      }
      return false;
    });
    expect(restored.id).toBe('ob_e2e_uncommitted');
    expect(restored.ambiguousUnresolved).toBeUndefined();
    expect(restored.reconcileHold).toBeUndefined();
    await waitFor(async () => (await listReleaseAudits(daemon.dataDir)).length >= 1);
    const audits = await listReleaseAudits(daemon.dataDir);
    expect(audits.some((audit) => audit.releaseReason === 'restore_active_retry' && audit.scopeHash === scopeHash)).toBe(true);
    const job = await waitFor(async () => {
      const jobFiles = (await readdir(join(daemon.dataDir, 'reconcile', 'jobs'))).filter((n) => n.startsWith('rj_') && n.endsWith('.json'));
      for (const name of jobFiles) {
        const candidate = JSON.parse(await readFile(join(daemon.dataDir, 'reconcile', 'jobs', name), 'utf8'));
        if (candidate.status === 'done') return candidate;
      }
      return false;
    });
    expect(job.status).toBe('done');
    expect(job.result).toMatchObject({ outcome: 'settled', decision: 'restore_active' });
    // 图未被修改，也没有误写 node
    expect((await daemon.app.storage.listEvents()).length).toBe(0);
    expect(supervisor.snapshot().running).toBe(true);
  });

  it('生产 daemon 装配（startHttpServer manageMemoryRuntime=true）自动 fork coordinator worker；无需手工启动/CLI；server.close 清理 worker', async () => {
    const daemon = await startDaemonCapability({ wired: true });
    const key = unique('idem-wired-key');
    const headers = { 'idempotency-key': key, 'x-mebular-idempotency-scope': '2' };
    const body = { actor: actorUser, items: [factItem(unique('wired-fact'))] };
    const first = await daemon.post('/write', body, headers);
    expect(first.status).toBe(200);
    const scopeHash = l2ScopeHash(daemon.tokenId ?? 'none', 'write', key);
    const itemPath = await writeAmbiguousOutboxItem({
      dataDir: daemon.dataDir,
      id: 'ob_wired_committed',
      scopeHash,
      requestId: key,
      body,
    });
    // 生产事件触发：同 key 不同 body 的 409 idempotency_conflict 经私有 IPC job.notify 触发 worker 立即 tick（无需等 30s timer）。
    const conflict = await daemon.post('/write', { actor: actorUser, items: [factItem(unique('wired-different'))] }, headers);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');
    // 不手动启动 supervisor/worker：生产 serve 装配在 listen 后自动 fork。
    await waitFor(async () => {
      try { await stat(itemPath); return false; } catch { return true; }
    }, 20000);
    await waitFor(async () => (await listReleaseAudits(daemon.dataDir)).length >= 1, 10000);
    const audits = await listReleaseAudits(daemon.dataDir);
    expect(audits.some((audit) => audit.releaseReason === 'settled_committed' && audit.scopeHash === scopeHash)).toBe(true);
    const status = await daemon.request('/internal/memory/v1/status?actor=user');
    expect(status.body.data.idempotency.ready).toBe(true);
    expect(status.body.data.idempotency.barrier.state).toBe('ok');
    // close 清理 daemon fork 的 worker 子进程（无遗留活 worker 持锁）。
    await daemon.server.close();
    await waitFor(async () => {
      const lock = await readMaintenanceLock(daemon.dataDir);
      if (!lock) return true;
      return !pidAlive(lock.pid);
    }, 8000);
  });

  it('legacy pre-upgrade outbox item（无 meta.capabilityScope）：worker 经 capability.resolveLegacyScope 派生/持久迁移后自动 settle/release', async () => {
    const daemon = await startDaemonCapability();
    const key = unique('idem-legacy-key');
    const headers = { 'idempotency-key': key, 'x-mebular-idempotency-scope': '2' };
    const body = { actor: actorUser, items: [factItem(unique('legacy-fact'))] };
    const first = await daemon.post('/write', body, headers);
    expect(first.status).toBe(200);
    const scopeHash = l2ScopeHash(daemon.tokenId ?? 'none', 'write', key);
    const itemPath = await writeAmbiguousOutboxItem({
      dataDir: daemon.dataDir,
      id: 'ob_e2e_legacy_scope',
      scopeHash,
      requestId: key,
      body,
      includeMeta: false,
    });
    const supervisor = await startWorker(daemon);
    await waitFor(async () => {
      try {
        await stat(itemPath);
        return false;
      } catch {
        return true;
      }
    }, 15000);
    await waitFor(async () => (await listReleaseAudits(daemon.dataDir)).length >= 1, 10000);
    const audits = await listReleaseAudits(daemon.dataDir);
    expect(audits.some((audit) => audit.releaseReason === 'settled_committed' && audit.scopeHash === scopeHash)).toBe(true);
    expect(supervisor.snapshot().running).toBe(true);
  });
});

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}
