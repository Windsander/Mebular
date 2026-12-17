// C2.2 零人工 E2E：真实 daemon HTTP capability + 真实 fork worker/supervisor/LCK-3/IPC：
// worker 自动扫描 FactIndex functional 冲突 → fact_conflict job → conflict_terminal marker/done；
// C2.2 永不修改记忆事实（graph nodes/events/epoch 完全不变）；/facts/resolve 与读路径展示全部 sides。
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { createFactRuntime } from '../../packages/mcp/src/fact-runtime.mjs';
import { factConflictIdFor, factConflictKeyHash } from '../../packages/mcp/src/fact-resolve.mjs';
import { factConflictSideIdsHash } from '../../packages/mcp/src/fact-reconcile-job.mjs';
import { readConflictMarker } from '../../packages/mcp/src/reconcile-jobs.mjs';

jest.setTimeout(120000);
const savedEnv = {};
const ENV_KEYS = [
  'MEBULAR_CLOUD_ROOT', 'MEBULAR_CAPABILITY_TOKEN',
  'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL', 'MEBULAR_FACT_CARDINALITY',
];
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function waitFor(predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('C2.2 zero-human fact_conflict job E2E（真实 worker/supervisor/HTTP/FS）', () => {
  it('worker 自动写 conflict_terminal marker + job done，不停止 sidecar、不改图；resolve/query 读取全部 sides 与 terminal warning', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'capability-c22-e2e-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
    const master = await new IdentityManager().generateUserMasterKey();
    const app = new Mebular({
      storagePath: join(dir, 'store.jsonl'),
      deviceId: 'device-c22-e2e',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      sync: { autoSync: false },
    });
    await app.initialize();
    const service = new MemoryService(app);
    const config = {
      deviceId: 'device-c22-e2e',
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    };
    const server = await startHttpServer({
      home: dir,
      app,
      service,
      config,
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
    const tokenRecord = await readCapabilityToken({ home: dir, env: process.env });
    const token = tokenRecord?.token;
    const request = (path, { method = 'GET', body } = {}) => new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const url = new URL(`http://127.0.0.1:${server.port}${path}`);
      const req = http.request({
        hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method,
        headers: {
          ...(payload ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, text, body: JSON.parse(text) });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
    const post = (path, body) => request(`/internal/memory/v1${path}`, { method: 'POST', body });
    const resolveFacts = (body) => post('/facts/resolve', { v: 1, actor: { type: 'user' }, ...body });

    async function addFact(subject, predicate, object, domain = 'default') {
      let created;
      await app.storage.getCoordinator().withWriteLock(async (session) => {
        created = await app.graph.createNode(
          'fact',
          { subject, predicate, object },
          undefined,
          { namespace: domain, validFrom: Date.now() - 1000, validTo: 9_999_999_999_999 },
          session.permit,
        );
      });
      return created;
    }
    const left = await addFact('team', 'timezone', 'UTC');
    const right = await addFact('team', 'timezone', 'CET');
    await addFact('team', 'timezone', 'PST', 'user');
    const crossDef = await addFact('cross', 'timezone', 'UTC', 'default');
    const crossUser = await addFact('cross', 'timezone', 'CET', 'user');
    const expectedKeyHash = factConflictKeyHash('default', 'team', 'timezone');
    const expectedConflictId = factConflictIdFor(expectedKeyHash, [left.id, right.id].sort());
    const nodesBefore = await app.storage.listNodes();
    const eventsBefore = await app.storage.listEvents();
    const epochBefore = await app.storage.getCommittedWriteEpoch();

    const dataDir = join(dir, 'memory-runtime');
    const factRuntime = createFactRuntime({
      home: dir,
      env: process.env,
      getConfig: () => config,
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user' }),
      now: () => Date.now(),
    });
    const supervisor = new ReconcileSupervisor({
      home: dir,
      dataDir,
      getApp: () => app,
      capability: { factRuntime },
      sidecarSupervisor: null,
      tickIntervalMs: 120,
      heartbeatTimeoutMs: 5000,
      now: () => Date.now(),
      env: {
        ...process.env,
        MEBULAR_RECONCILE_TICK_MS: '120',
        MEBULAR_RECONCILE_HEARTBEAT_MS: '120',
        MEBULAR_RECONCILE_LEASE_MS: '60000',
      },
    });
    cleanups.push(() => supervisor.dispose());
    await supervisor.start();

    const conflictsDir = join(dataDir, 'reconcile', 'conflicts');
    const markerFile = await waitFor(async () => {
      const names = (await readdir(conflictsDir).catch(() => [])).filter((name) => name.endsWith('.json'));
      if (names.length === 0) return null;
      const raw = await readConflictMarker(dataDir, names[0].replace(/\.json$/, ''));
      return raw?.state === 'conflict_terminal' ? names[0] : null;
    });
    expect(markerFile).toBe(`${expectedConflictId}.json`);
    const conflictId = markerFile.replace(/\.json$/, '');
    const markerFiles = (await readdir(conflictsDir)).filter((name) => name.endsWith('.json'));
    expect(markerFiles).toHaveLength(1);
    expect(conflictId).toMatch(/^cf_[0-9a-f]{32}$/);
    const marker = await readConflictMarker(dataDir, conflictId);
    expect(marker).toMatchObject({
      version: 1,
      conflictId,
      keyHash: expectedKeyHash,
      state: 'conflict_terminal',
      reason: 'functional_multiple_values',
      sideCount: 2,
      truncated: false,
    });
    expect(marker.sideIds).toEqual([left.id, right.id].sort());
    expect(marker.sideIdsHash).toBe(factConflictSideIdsHash([left.id, right.id].sort()));
    const markerRaw = await readFile(join(conflictsDir, markerFile), 'utf8');
    expect(Buffer.byteLength(markerRaw, 'utf8')).toBeLessThanOrEqual(1024);
    if (process.platform !== 'win32') {
      expect((await stat(join(conflictsDir, markerFile))).mode & 0o777).toBe(0o600);
    }
    const jobsDir = join(dataDir, 'reconcile', 'jobs');
    const doneDir = join(dataDir, 'reconcile', 'done');
    const jobFile = await waitFor(async () => {
      const names = (await readdir(jobsDir).catch(() => [])).filter((name) => name.startsWith('rj_'));
      if (names.length === 0) return null;
      const raw = JSON.parse(await readFile(join(jobsDir, names[0]), 'utf8'));
      return raw.status === 'conflict_terminal' ? names[0] : null;
    });
    const job = JSON.parse(await readFile(join(jobsDir, jobFile), 'utf8'));
    expect(job).toMatchObject({
      kind: 'fact_conflict',
      status: 'conflict_terminal',
      outcome: 'conflict_terminal',
      conflictId,
      reopenCondition: 'evidence_changed',
      result: { outcome: 'conflict_terminal', outboxId: null },
    });
    const doneNames = await waitFor(async () => {
      const names = (await readdir(doneDir).catch(() => [])).filter((name) => name.startsWith('rj_'));
      return names.length >= 1 ? names : null;
    });
    const done = JSON.parse(await readFile(join(doneDir, doneNames[0]), 'utf8'));
    expect(done).toMatchObject({ kind: 'reconcile_job_done', status: 'conflict_terminal' });

    // C2.2 永不修改图事实：nodes/events/epoch 完全一致
    expect((await app.storage.listNodes()).length).toBe(nodesBefore.length);
    expect((await app.storage.listEvents()).length).toBe(eventsBefore.length);
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBefore);

    // /facts/resolve 与 query 读路径看到全部 sides + terminal marker enrichment；仍不改图
    const resolved = await resolveFacts({
      domains: ['default'],
      keys: [{ key: 'tz', subject: 'team', predicate: 'timezone' }],
    });
    expect(resolved.status).toBe(200);
    const result = resolved.body.data.results[0];
    expect(result).toMatchObject({
      status: 'conflict',
      cardinality: 'functional',
      conflictState: 'terminal',
      reconcilePending: true,
      conflictId,
      candidateCount: 2,
    });
    expect(conflictId).toBe(expectedConflictId);
    expect(result.candidates.map((c) => c.nodeId).sort()).toEqual([left.id, right.id].sort());
    expect(result.warnings).toEqual(expect.arrayContaining(['conflict_terminal']));
    expect(resolved.body.warnings).toContain('conflict_terminal');

    // 跨域同 key：per-domain conflict 仍匹配同一 default marker；cross 每域单值不产生 marker/job
    const crossResolved = await resolveFacts({
      domains: ['default', 'user'],
      keys: [
        { key: 'tz', subject: 'team', predicate: 'timezone' },
        { key: 'cross', subject: 'cross', predicate: 'timezone' },
      ],
    });
    expect(crossResolved.status).toBe(200);
    const crossTeam = crossResolved.body.data.results.find((entry) => entry.key === 'tz');
    expect(crossTeam).toMatchObject({
      status: 'conflict', conflictState: 'terminal', conflictId: expectedConflictId, candidateCount: 2,
    });
    expect(crossTeam.candidates.map((c) => c.nodeId).sort()).toEqual([left.id, right.id].sort());
    expect(crossTeam.warnings).toContain('multi_domain_key');
    const crossKey = crossResolved.body.data.results.find((entry) => entry.key === 'cross');
    expect(crossKey).toMatchObject({
      status: 'multiple', cardinality: 'functional', reconcilePending: false, conflictState: 'none',
    });
    expect(crossKey.conflictId).toBeUndefined();
    expect(crossKey.candidates.map((c) => c.nodeId).sort()).toEqual([crossDef.id, crossUser.id].sort());
    expect(crossKey.warnings).toContain('multi_domain_key');
    expect((await readdir(conflictsDir)).filter((name) => name.endsWith('.json'))).toHaveLength(1);
    expect((await readdir(jobsDir)).filter((name) => name.startsWith('rj_'))).toHaveLength(1);

    const query = await post('/query', { actor: { type: 'user' }, domains: ['default'], limit: 10 });
    expect(query.status).toBe(200);
    expect(query.body.data.conflictProjection).toBe('ready');
    const tzRecords = query.body.data.records.filter((r) => (
      r.content?.subject === 'team' && r.content?.predicate === 'timezone'
    ));
    expect(tzRecords.map((r) => r.id).sort()).toEqual([left.id, right.id].sort());
    for (const record of tzRecords) {
      expect(record.conflict).toMatchObject({ conflictId, state: 'terminal', sideCount: 2 });
    }
    expect(query.body.warnings).toEqual(expect.arrayContaining(['conflict_unresolved', 'conflict_terminal']));
    expect((await app.storage.listNodes()).length).toBe(nodesBefore.length);
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBefore);

    expect(supervisor.snapshot().running).toBe(true);
    await supervisor.dispose();
  });
});
