// C2.2 /facts/resolve 真实 HTTP/FS/SQLite 集成：零写、预算/规则、cardinality、冲突 marker 只读、
// ConflictProjection 读路径（query/search/graph/profile）、错误码与边界。
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService, ConservativeConflictProvider, conflictIdFor, conflictKeyHash } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import {
  FactIndex,
  factIndexKeyHash,
} from '../../packages/mcp/src/fact-index.mjs';
import {
  PredicateCardinalityRegistry,
} from '../../packages/mcp/src/predicate-cardinality.mjs';
import {
  FACT_RESOLVE_MAX_BYTES,
  factConflictIdFor,
  factConflictKeyHash,
  resolveFacts,
  validateFactsResolveRequest,
} from '../../packages/mcp/src/fact-resolve.mjs';
import {
  createFactRuntime,
  validateFactConflictIpcPayload,
} from '../../packages/mcp/src/fact-runtime.mjs';
import {
  FactIndexConflictProvider,
  createConflictAccessForDomains,
} from '../../packages/mcp/src/conflict-projection.mjs';
import { ReconcileJobStore } from '../../packages/mcp/src/reconcile-jobs.mjs';
import { buildFactConflictMarker } from '../../packages/mcp/src/fact-reconcile-job.mjs';

jest.setTimeout(120000);
const savedEnv = {};
const ENV_KEYS = [
  'MEBULAR_CLOUD_ROOT',
  'MEBULAR_CAPABILITY_TOKEN',
  'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL',
  'MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1',
  'MEBULAR_FACT_CARDINALITY',
  'MEBULAR_MEMORY_RUNTIME_HOME',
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

const actorUser = { type: 'user' };

async function startCapability({ configExtra = {}, env = {} } = {}) {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const dir = await mkdtemp(join(tmpdir(), 'capability-c22-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  const app = new Mebular({
    storagePath: join(dir, 'store.jsonl'),
    deviceId: 'device-c22',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  const service = new MemoryService(app);
  const config = {
    deviceId: 'device-c22',
    memoryRuntime: { enabled: true, ...configExtra },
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
  const resolve = (body) => post('/facts/resolve', { v: 1, actor: actorUser, ...body });
  return {
    home: dir, dataDir: join(dir, 'memory-runtime'), app, service, server, config, token,
    tokenId: tokenRecord?.tokenId, capability, post, resolve,
  };
}

async function addFact(app, {
  domain = 'default', type = 'fact', subject, predicate, object,
  metadata = {}, validFrom = Date.now() - 10_000, validTo = 9_999_999_999_999, contentOverride, tags = [],
}) {
  let created = null;
  await app.storage.getCoordinator().withWriteLock(async (session) => {
    const node = await app.graph.createNode(
      type,
      contentOverride ?? { subject, predicate, object },
      undefined,
      { namespace: domain, validFrom, validTo, metadata },
      session.permit,
    );
    for (const tag of tags) await app.graph.addTag(node.id, tag, session.permit);
    created = node;
  });
  return created;
}

async function snapshotTree(dir) {
  const out = {};
  const walk = async (current, rel) => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(full, key);
      else if (entry.isFile()) {
        const bytes = await readFile(full);
        out[key] = {
          size: bytes.length,
          hash: createHash('sha256').update(bytes).digest('hex'),
        };
      }
    }
  };
  await walk(dir, '');
  return out;
}

function byKey(data, key) {
  return data.results.find((entry) => entry.key === key);
}

describe('C2.2 /facts/resolve 真实 HTTP：语义、只读零写、status、marker enrichment', () => {
  it('冻结 hash/formula 一致：core / fact-index / fact-resolve 的 keyHash 与 cf_<32hex> conflictId 相同', () => {
    const keyHash = conflictKeyHash('default', 'team', 'timezone');
    expect(factIndexKeyHash('default', 'team', 'timezone')).toBe(keyHash);
    expect(factConflictKeyHash('default', 'team', 'timezone')).toBe(keyHash);
    expect(keyHash).toBe(createHash('sha256').update('default\u0000team\u0000timezone').digest('hex'));
    const ids = ['n_b', 'n_a'];
    const cid = conflictIdFor(keyHash, ids);
    expect(cid).toBe(`cf_${createHash('sha256').update(`${keyHash}\u0000n_a\u0000n_b`).digest('hex').slice(0, 32)}`);
    expect(cid).toMatch(/^cf_[0-9a-f]{32}$/);
    expect(factConflictIdFor(keyHash, ids)).toBe(cid);
  });

  it('resolved/multiple/conflict/missing/exact/duplicate/excluded 完整语义 + 预算字段 + 零写（graph/event/outbox/L2/barrier 文件不变）', async () => {
    const ctx = await startCapability({
      configExtra: { factCardinality: { projectTool: 'functional' } },
    });
    const tzA = await addFact(ctx.app, { subject: 'project', predicate: 'timezone', object: 'UTC' });
    const tzA2 = await addFact(ctx.app, { subject: 'project', predicate: 'timezone', object: 'UTC' });
    const tzB = await addFact(ctx.app, { subject: 'project', predicate: 'timezone', object: 'CET' });
    const localeA = await addFact(ctx.app, { subject: 'project', predicate: 'locale', object: 'zh-CN' });
    const localeA2 = await addFact(ctx.app, { subject: 'project', predicate: 'locale', object: 'zh-CN' });
    const freeA = await addFact(ctx.app, { subject: 'project', predicate: 'freeForm', object: 'a' });
    const freeB = await addFact(ctx.app, { subject: 'project', predicate: 'freeForm', object: 'b' });
    const toolA = await addFact(ctx.app, { subject: 'project', predicate: 'projectTool', object: 'mcp' });
    const toolB = await addFact(ctx.app, { subject: 'project', predicate: 'projectTool', object: 'cli' });
    const pref = await addFact(ctx.app, {
      type: 'preference',
      contentOverride: { entity: 'user', preferenceType: 'theme', value: 'dark' },
    });
    // 排除项：deleted / retired / expired / internal / __policy__
    const deleted = await addFact(ctx.app, { subject: 'excluded', predicate: 'p', object: 'deleted' });
    await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
      await ctx.app.graph.deleteNode(deleted.id, session.permit);
    });
    await addFact(ctx.app, {
      subject: 'excluded', predicate: 'p', object: 'retired',
      metadata: { lifecycleState: 'retired' },
    });
    await addFact(ctx.app, {
      subject: 'excluded', predicate: 'p', object: 'expired',
      validTo: Date.now() - 1000,
    });
    await addFact(ctx.app, {
      subject: 'excluded', predicate: 'p', object: 'internal',
      metadata: { internal: true },
    });
    await addFact(ctx.app, {
      domain: '__policy__', subject: 'excluded', predicate: 'p', object: 'policy',
    });

    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const nodesBefore = await ctx.app.storage.listNodes();
    const treeBefore = await snapshotTree(ctx.dataDir);

    const response = await ctx.resolve({
      domains: ['default'],
      keys: [
        { key: 'resolved-dup', subject: 'project', predicate: 'locale' },
        { key: 'conflict-tz', subject: 'project', predicate: 'timezone' },
        { key: 'multiple-unknown', subject: 'project', predicate: 'freeForm' },
        { key: 'conflict-config', subject: 'project', predicate: 'projectTool' },
        { key: 'missing', subject: 'project', predicate: 'nope' },
        { key: 'exact-hit', subject: 'project', predicate: 'timezone', object: 'UTC' },
        { key: 'exact-miss', subject: 'project', predicate: 'timezone', object: 'Mars' },
        { key: 'preference-alias', subject: 'user', predicate: 'theme' },
        { key: 'excluded', subject: 'excluded', predicate: 'p' },
        { key: 'ignore-unknown-fields', subject: 'project', predicate: 'locale', futureField: { x: 1 } },
      ],
    });
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    const data = response.body.data;
    expect(data.v).toBe(1);
    expect(data.complete).toBe(true);
    expect(data.truncated).toBe(false);
    expect(data.deferredCount).toBe(0);
    expect(data.budget).toMatchObject({
      keys: 10, records: 128, bytes: 131072, deadlineMs: 200, plannerCalls: 0, plannerCallsUsed: 0,
    });
    expect(data.budget.recordsUsed).toBeGreaterThan(0);
    expect(data.budget.bytesUsed).toBeGreaterThan(0);
    expect(data.index).toMatchObject({
      state: 'ready', builtStorageEpoch: epochBefore + 0, storageEpoch: epochBefore + 0,
    });
    expect(data.registryVersion).toBe(1);
    expect(data.degraded).toBe(false);
    expect(Array.isArray(data.warnings)).toBe(true);

    const resolved = byKey(data, 'resolved-dup');
    expect(resolved).toMatchObject({
      status: 'resolved', cardinality: 'functional', truncated: false, candidateCount: 0,
      reconcilePending: false, conflictState: 'none',
    });
    expect(resolved.matches.map((m) => m.nodeId).sort()).toEqual([localeA.id, localeA2.id].sort());
    expect(resolved.value.nodeId).toBe([localeA.id, localeA2.id].sort()[0]);
    expect(resolved.value.object).toBe('zh-CN');
    expect(resolved.warnings).toContain('duplicate_fact_nodes');
    expect(resolved.value.provenance).toMatchObject({ source: 'legacy' });
    expect(JSON.stringify(resolved)).not.toContain('SECRET_DETAIL_BODY');

    const conflict = byKey(data, 'conflict-tz');
    expect(conflict).toMatchObject({
      status: 'conflict', cardinality: 'functional', truncated: false, candidateCount: 3,
      reconcilePending: true, conflictState: 'pending',
    });
    expect(conflict.value).toBeUndefined();
    expect(conflict.candidates).toHaveLength(3);
    expect(conflict.candidates.map((c) => c.nodeId)).toEqual(
      [tzA.id, tzA2.id, tzB.id].sort(),
    );
    expect(conflict.conflictId).toMatch(/^cf_[0-9a-f]{32}$/);
    expect(conflict.warnings).toEqual(expect.arrayContaining(['conflict_unresolved']));
    expect(conflict.candidates.map((c) => c.object).sort()).toEqual(['CET', 'UTC', 'UTC']);

    const multiple = byKey(data, 'multiple-unknown');
    expect(multiple).toMatchObject({
      status: 'multiple', cardinality: 'unknown', truncated: false, candidateCount: 2,
      reconcilePending: false, conflictState: 'none',
    });
    expect(multiple.value).toBeUndefined();
    expect(multiple.candidates.map((c) => c.nodeId)).toEqual([freeA.id, freeB.id].sort());
    expect(multiple.warnings).toContain('cardinality_unknown');
    expect(multiple.conflictId).toBeUndefined();

    const configConflict = byKey(data, 'conflict-config');
    expect(configConflict).toMatchObject({
      status: 'conflict', cardinality: 'functional', candidateCount: 2, reconcilePending: true,
    });
    expect(configConflict.candidates.map((c) => c.nodeId)).toEqual([toolA.id, toolB.id].sort());

    expect(byKey(data, 'missing')).toMatchObject({
      status: 'missing', cardinality: 'unknown', candidateCount: 0, reconcilePending: false,
      conflictState: 'none', warnings: [],
    });

    const exactHit = byKey(data, 'exact-hit');
    expect(exactHit).toMatchObject({ status: 'resolved', cardinality: 'functional', truncated: false });
    expect(exactHit.matches.map((m) => m.nodeId).sort()).toEqual([tzA.id, tzA2.id].sort());
    expect(exactHit.value.nodeId).toBe([tzA.id, tzA2.id].sort()[0]);
    expect(exactHit.warnings).toContain('key_has_other_active_values');
    expect(exactHit.conflictId).toBe(conflict.conflictId);
    expect(exactHit.conflictState).toBe('pending');

    const exactMiss = byKey(data, 'exact-miss');
    expect(exactMiss).toMatchObject({
      status: 'missing', cardinality: 'functional', conflictState: 'pending',
    });
    expect(exactMiss.warnings).toContain('key_has_other_active_values');
    expect(exactMiss.conflictId).toBe(conflict.conflictId);

    const prefResult = byKey(data, 'preference-alias');
    expect(prefResult).toMatchObject({ status: 'resolved', cardinality: 'functional' });
    expect(prefResult.value.nodeId).toBe(pref.id);
    expect(prefResult.value.object).toBe('dark');

    expect(byKey(data, 'excluded')).toMatchObject({ status: 'missing', candidateCount: 0 });
    expect(byKey(data, 'ignore-unknown-fields')).toMatchObject({ status: 'resolved' });

    // 顶层与 result warnings 汇总；信封无错误
    expect(response.body.warnings).toEqual(expect.arrayContaining([
      'duplicate_fact_nodes', 'conflict_unresolved', 'cardinality_unknown',
    ]));

    // 严格零写：storage epoch/events/nodes、dataDir 全部文件 bytes 不变；无 outbox/conflict 新文件
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
    expect((await ctx.app.storage.listNodes()).length).toBe(nodesBefore.length);
    const treeAfter = await snapshotTree(ctx.dataDir);
    expect(treeAfter).toEqual(treeBefore);
    expect(Object.keys(treeAfter).some((path) => path.startsWith('reconcile/conflicts/'))).toBe(false);
    await expect(stat(join(ctx.dataDir, 'outbox'))).rejects.toThrow();

    // /status 暴露 factIndex/cardinality 元数据（无正文）且发现 functional 多值 warning
    const statusRes = await ctx.capability('/status?actor=user');
    expect(statusRes.status).toBe(200);
    const status = statusRes.body.data;
    expect(status.factIndex).toMatchObject({ state: 'ready', builtStorageEpoch: epochBefore });
    expect(status.factIndex.entries).toBeGreaterThan(0);
    expect(status.cardinality).toMatchObject({
      version: 1, registryVersion: 1, registryError: null,
    });
    expect(status.cardinality.discoveredPredicates.available).toBe(true);
    expect(status.cardinality.warnings).toContain('predicate_cardinality_observed_multi');
    expect(JSON.stringify(status)).not.toContain('SECRET_DETAIL_BODY');

    // 只读 marker enrichment：terminal marker -> conflictState terminal + warning；marker 文件本身不变
    const markerDir = join(ctx.dataDir, 'reconcile', 'conflicts');
    await mkdir(markerDir, { recursive: true, mode: 0o700 });
    const markerPath = join(markerDir, `${conflict.conflictId}.json`);
    const markerSideIds = conflict.candidates.map((c) => c.nodeId).sort();
    const markerBody = JSON.stringify({
      version: 1,
      conflictId: conflict.conflictId,
      keyHash: conflictKeyHash('default', 'project', 'timezone'),
      sideIds: markerSideIds,
      state: 'conflict_terminal',
      reason: 'functional_multiple_values',
      jobId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sideCount: markerSideIds.length,
      truncated: false,
      sideIdsHash: createHash('sha256').update(JSON.stringify(markerSideIds)).digest('hex'),
    });
    await writeFile(markerPath, markerBody, { mode: 0o600 });
    const markerBefore = await readFile(markerPath, 'utf8');
    const treeWithMarker = await snapshotTree(ctx.dataDir);
    const terminalRes = await ctx.resolve({
      domains: ['default'],
      keys: [{ key: 'conflict-tz', subject: 'project', predicate: 'timezone' }],
    });
    expect(terminalRes.status).toBe(200);
    const terminalResult = terminalRes.body.data.results[0];
    expect(terminalResult).toMatchObject({
      status: 'conflict', conflictState: 'terminal', reconcilePending: true,
    });
    expect(terminalResult.warnings).toEqual(expect.arrayContaining(['conflict_terminal']));
    expect(terminalRes.body.warnings).toContain('conflict_terminal');
    expect(await readFile(markerPath, 'utf8')).toBe(markerBefore);
    expect(await snapshotTree(ctx.dataDir)).toEqual(treeWithMarker);
  });

  it('跨域同 key per-domain 语义：resolver/coordinator/job/marker 的 keyHash/cf conflictId 一致，无跨域假冲突/重复或漏冲突', async () => {
    const ctx = await startCapability();
    const defA = await addFact(ctx.app, {
      domain: 'default', subject: 'team', predicate: 'timezone', object: 'UTC',
    });
    const defB = await addFact(ctx.app, {
      domain: 'default', subject: 'team', predicate: 'timezone', object: 'CET',
    });
    const userA = await addFact(ctx.app, {
      domain: 'user', subject: 'team', predicate: 'timezone', object: 'PST',
    });
    // 每个域自身单值不同对象：per-domain 非冲突，不得生成跨域 marker/job
    const crossDef = await addFact(ctx.app, {
      domain: 'default', subject: 'cross', predicate: 'timezone', object: 'UTC',
    });
    const crossUser = await addFact(ctx.app, {
      domain: 'user', subject: 'cross', predicate: 'timezone', object: 'CET',
    });
    const keyHashDefaultTeam = conflictKeyHash('default', 'team', 'timezone');
    const cidDefaultTeam = factConflictIdFor(keyHashDefaultTeam, [defA.id, defB.id].sort());

    const both = await ctx.resolve({
      domains: ['default', 'user'],
      keys: [
        { key: 'team', subject: 'team', predicate: 'timezone' },
        { key: 'cross', subject: 'cross', predicate: 'timezone' },
      ],
    });
    expect(both.status).toBe(200);
    const teamResult = byKey(both.body.data, 'team');
    expect(teamResult).toMatchObject({
      status: 'conflict',
      cardinality: 'functional',
      candidateCount: 2,
      conflictId: cidDefaultTeam,
      conflictState: 'pending',
      reconcilePending: true,
    });
    // 仅 default 域的 per-domain conflict sides；user PST 不混入同一 conflict unit/marker
    expect(teamResult.candidates.map((c) => c.nodeId)).toEqual([defA.id, defB.id].sort());
    expect(teamResult.warnings).toEqual(expect.arrayContaining(['conflict_unresolved', 'multi_domain_key']));
    const crossResult = byKey(both.body.data, 'cross');
    expect(crossResult).toMatchObject({
      status: 'multiple',
      cardinality: 'functional',
      reconcilePending: false,
      conflictState: 'none',
    });
    expect(crossResult.conflictId).toBeUndefined();
    expect(crossResult.candidates.map((c) => c.nodeId)).toEqual([crossDef.id, crossUser.id].sort());
    expect(crossResult.warnings).toContain('multi_domain_key');

    // 按 user 域单独查询解析为单值 resolved
    const userOnly = await ctx.resolve({
      domains: ['user'],
      keys: [{ key: 'team', subject: 'team', predicate: 'timezone' }],
    });
    expect(userOnly.body.data.results[0]).toMatchObject({ status: 'resolved' });
    expect(userOnly.body.data.results[0].value.nodeId).toBe(userA.id);

    // coordinator 按域扫描：只产生 default team 冲突，无跨域 cross/user 重复冲突
    const runtime = createFactRuntime({
      home: ctx.home,
      env: process.env,
      getConfig: () => ctx.config,
      getApp: () => ctx.app,
      getService: () => ctx.service,
      getIdentity: () => ({ userId: 'user' }),
      now: () => Date.now(),
    });
    const page = await runtime.listConflictsPage({ limit: 100, deadlineAt: Date.now() + 1000 });
    expect(page.state).toBe('ready');
    const teamConflicts = page.conflicts.filter((entry) => entry.keyHash === keyHashDefaultTeam);
    expect(teamConflicts).toHaveLength(1);
    expect(teamConflicts[0]).toMatchObject({
      keyHash: keyHashDefaultTeam,
      conflictId: cidDefaultTeam,
      sideIds: [defA.id, defB.id].sort(),
      sideCount: 2,
    });
    expect(page.conflicts.some((entry) => entry.keyHash === conflictKeyHash('user', 'team', 'timezone'))).toBe(false);
    expect(page.conflicts.some((entry) => entry.keyHash === conflictKeyHash('default', 'cross', 'timezone'))).toBe(false);
    expect(page.conflicts.some((entry) => entry.keyHash === conflictKeyHash('user', 'cross', 'timezone'))).toBe(false);

    // marker（per-domain keyHash/cf conflictId）被 resolver 精确识别为 terminal
    const store = new ReconcileJobStore({ dataDir: ctx.dataDir, now: () => Date.now() });
    await store.init();
    const marker = buildFactConflictMarker({
      conflictId: cidDefaultTeam,
      keyHash: keyHashDefaultTeam,
      jobId: `rj_${'2'.repeat(32)}`,
      reason: 'functional_multiple_values',
      state: 'conflict_terminal',
      sideIds: teamConflicts[0].sideIds,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await store.writeConflict({ ...marker, now: Date.now() });
    const marked = await ctx.resolve({
      domains: ['default', 'user'],
      keys: [{ key: 'team', subject: 'team', predicate: 'timezone' }],
    });
    const markedResult = marked.body.data.results[0];
    expect(markedResult).toMatchObject({
      status: 'conflict',
      conflictState: 'terminal',
      conflictId: cidDefaultTeam,
      candidateCount: 2,
    });
    expect(markedResult.candidates.map((c) => c.nodeId)).toEqual([defA.id, defB.id].sort());
    expect(markedResult.warnings).toContain('conflict_terminal');
    expect(marked.body.warnings).toContain('conflict_terminal');
  });

  it('conflict IPC 一致读/epoch 绑定：真实第二进程写图后 factConflicts/inspect 返回 stale/retryable 零写，重建后恢复新证据', async () => {
    const ctx = await startCapability();
    const left = await addFact(ctx.app, {
      subject: 'epoch', predicate: 'timezone', object: 'UTC',
    });
    const right = await addFact(ctx.app, {
      subject: 'epoch', predicate: 'timezone', object: 'CET',
    });
    const makeRuntime = () => createFactRuntime({
      home: ctx.home,
      env: process.env,
      getConfig: () => ctx.config,
      getApp: () => ctx.app,
      getService: () => ctx.service,
      getIdentity: () => ({ userId: 'user' }),
      now: () => Date.now(),
    });
    const inspectRuntime = makeRuntime();
    const listRuntime = makeRuntime();
    const keyHash = conflictKeyHash('default', 'epoch', 'timezone');
    const conflictId0 = factConflictIdFor(keyHash, [left.id, right.id].sort());
    const warmInspect = await inspectRuntime.inspectConflict({
      keyHash, conflictId: conflictId0, deadlineAt: Date.now() + 1000,
    });
    expect(warmInspect).toMatchObject({
      state: 'ready', complete: true, conflict: true, sideCount: 2, conflictId: conflictId0,
    });
    const warmList = await listRuntime.listConflictsPage({
      limit: 100, deadlineAt: Date.now() + 1000,
    });
    expect(warmList.state).toBe('ready');
    const entry0 = warmList.conflicts.find((entry) => entry.keyHash === keyHash);
    expect(entry0).toMatchObject({ conflictId: conflictId0, sideCount: 2 });

    // 真实第二进程追加第三个同 key object：父进程 FactIndex 仍停留在旧 epoch。
    const script = `
      import { Mebular } from '@mebular/core';
      const app = new Mebular({
        storagePath: process.env.C22_STORE,
        deviceId: 'device-c22',
        sync: { autoSync: false },
      });
      await app.initialize();
      await app.storage.getCoordinator().withWriteLock(async (session) => {
        await app.graph.createNode(
          'fact',
          { subject: 'epoch', predicate: 'timezone', object: 'PST' },
          undefined,
          {
            namespace: 'default',
            validFrom: Date.now() - 10_000,
            validTo: 9_999_999_999_999,
            metadata: {},
          },
          session.permit,
        );
      });
      await app.shutdown();
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      env: { ...process.env, C22_STORE: join(ctx.home, 'store.jsonl') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const exit = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    expect({ ...exit, stderr }).toMatchObject({ code: 0, signal: null, stderr: '' });
    const epochAfterChild = await ctx.app.storage.getCommittedWriteEpoch();
    const nodesBefore = (await ctx.app.storage.listNodes()).length;
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const reconcileBefore = await snapshotTree(join(ctx.dataDir, 'reconcile'));

    const staleInspect = await inspectRuntime.inspectConflict({
      keyHash, conflictId: conflictId0, deadlineAt: Date.now() + 1000,
    });
    expect(staleInspect).toMatchObject({
      state: 'stale', retryable: true, complete: false, code: 'index_stale',
    });
    expect(staleInspect.conflict).toBeUndefined();
    expect(staleInspect.evidenceHash).toBeUndefined();
    expect(staleInspect.sideIds).toBeUndefined();
    const staleList = await listRuntime.listConflictsPage({
      limit: 100, deadlineAt: Date.now() + 1000,
    });
    expect(staleList).toMatchObject({
      state: 'stale', retryable: true, code: 'index_stale', conflicts: [], hasMore: false,
    });
    // 只读零写：epoch/节点/事件不变，不产生 job/marker。
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochAfterChild);
    expect((await ctx.app.storage.listNodes()).length).toBe(nodesBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
    expect(await snapshotTree(join(ctx.dataDir, 'reconcile'))).toEqual(reconcileBefore);

    // 后台单飞重建完成后，新调用重新绑定新 epoch 并看到 3 侧新 conflictId/evidenceHash。
    let recovered = null;
    for (let i = 0; i < 100 && !recovered; i += 1) {
      const page = await listRuntime.listConflictsPage({
        limit: 100, deadlineAt: Date.now() + 1000,
      });
      if (page.state === 'ready') recovered = page;
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(recovered).not.toBeNull();
    const entry1 = recovered.conflicts.find((entry) => entry.keyHash === keyHash);
    expect(entry1).toBeDefined();
    expect(entry1.sideCount).toBe(3);
    expect(entry1.conflictId).not.toBe(conflictId0);
    expect(entry1.evidenceHash).not.toBe(entry0.evidenceHash);
    const recoveredInspect = await inspectRuntime.inspectConflict({
      keyHash, conflictId: entry1.conflictId, deadlineAt: Date.now() + 1000,
    });
    expect(recoveredInspect).toMatchObject({
      state: 'ready',
      complete: true,
      conflict: true,
      keyHash,
      conflictId: entry1.conflictId,
      sideCount: 3,
      evidenceHash: entry1.evidenceHash,
    });
    expect(recoveredInspect.sideIds).toEqual(entry1.sideIds);
  });

  it('conflict IPC 打包阶段空页超时：返回 stale/fact_page_budget_exceeded 不返回 ready 空页丢 cursor', async () => {
    const ctx = await startCapability();
    for (const subject of ['pack-a', 'pack-b']) {
      await addFact(ctx.app, { subject, predicate: 'timezone', object: 'UTC' });
      await addFact(ctx.app, { subject, predicate: 'timezone', object: 'CET' });
    }
    const base = 1_000_000;
    let calls = 0;
    let jumpAt = Infinity;
    const now = () => {
      calls += 1;
      return calls >= jumpAt ? base + 500 : base;
    };
    const runtime = createFactRuntime({
      home: ctx.home,
      env: process.env,
      getConfig: () => ctx.config,
      getApp: () => ctx.app,
      getService: () => ctx.service,
      getIdentity: () => ({ userId: 'user' }),
      now,
    });
    const warm = await runtime.listConflictsPage({ limit: 100, deadlineAt: base + 1000 });
    expect(warm.state).toBe('ready');
    expect(warm.conflicts).toHaveLength(2);
    calls = 0;
    jumpAt = 8; // #1 effectiveDeadline..#7 pre-pack check 都 <= deadline；#8 首个 entry 打包检查超时
    const cursor = '0'.repeat(64);
    const packed = await runtime.listConflictsPage({
      limit: 100,
      afterKeyHash: cursor,
      deadlineAt: base + 200,
    });
    expect(packed).toMatchObject({
      state: 'stale',
      retryable: true,
      code: 'fact_page_budget_exceeded',
      conflicts: [],
      nextAfterKeyHash: cursor,
      hasMore: false,
    });
  });

  it('conflict IPC transient storage 失败一次：failed 不缓存为永久不可用，factConflicts/inspect 自动重试重建恢复且零写', async () => {
    const ctx = await startCapability();
    const left = await addFact(ctx.app, {
      subject: 'recover', predicate: 'timezone', object: 'UTC',
    });
    const right = await addFact(ctx.app, {
      subject: 'recover', predicate: 'timezone', object: 'CET',
    });
    const makeRuntime = () => createFactRuntime({
      home: ctx.home,
      env: process.env,
      getConfig: () => ctx.config,
      getApp: () => ctx.app,
      getService: () => ctx.service,
      getIdentity: () => ({ userId: 'user' }),
      now: () => Date.now(),
    });
    const keyHash = conflictKeyHash('default', 'recover', 'timezone');
    const conflictId = factConflictIdFor(keyHash, [left.id, right.id].sort());
    const originalBegin = ctx.app.storage.beginConsistentRead.bind(ctx.app.storage);
    let calls = 0;
    let failSecond = false;
    const spy = jest.spyOn(ctx.app.storage, 'beginConsistentRead').mockImplementation(async () => {
      calls += 1;
      if (failSecond && calls === 2) throw new Error('transient authority down');
      return originalBegin();
    });
    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const nodesBefore = (await ctx.app.storage.listNodes()).length;
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const reconcileBefore = await snapshotTree(join(ctx.dataDir, 'reconcile'));
    try {
      // listConflictsPage：首次 open view 成功，FactIndex.rebuild 内 begin 失败一次 -> state=failed/unavailable。
      calls = 0;
      failSecond = true;
      const listRuntime = makeRuntime();
      const failedList = await listRuntime.listConflictsPage({
        limit: 100, deadlineAt: Date.now() + 1000,
      });
      expect(failedList).toMatchObject({
        state: 'unavailable',
        retryable: true,
        code: 'authority_unavailable',
        conflicts: [],
        hasMore: false,
      });
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
      expect((await ctx.app.storage.listNodes()).length).toBe(nodesBefore);
      expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
      expect(await snapshotTree(join(ctx.dataDir, 'reconcile'))).toEqual(reconcileBefore);
      // storage 恢复后无需 daemon 重启：下一次调用重试 failed -> 重建 -> ready。
      failSecond = false;
      const recoveredList = await listRuntime.listConflictsPage({
        limit: 100, deadlineAt: Date.now() + 1000,
      });
      expect(recoveredList.state).toBe('ready');
      const entry = recoveredList.conflicts.find((item) => item.keyHash === keyHash);
      expect(entry).toMatchObject({ keyHash, conflictId, sideCount: 2 });

      // inspectConflict：同样经历 failed -> 下一次调用自动重建并返回 ready conflict。
      calls = 0;
      failSecond = true;
      const inspectRuntime = makeRuntime();
      const failedInspect = await inspectRuntime.inspectConflict({
        keyHash, conflictId, deadlineAt: Date.now() + 1000,
      });
      expect(failedInspect).toMatchObject({
        state: 'unavailable', retryable: true, complete: false, code: 'authority_unavailable',
      });
      failSecond = false;
      const recoveredInspect = await inspectRuntime.inspectConflict({
        keyHash, conflictId, deadlineAt: Date.now() + 1000,
      });
      expect(recoveredInspect).toMatchObject({
        state: 'ready', complete: true, conflict: true, keyHash, conflictId, sideCount: 2,
      });
      // 失败/恢复均只读：epoch/nodes/events/reconcile 元数据零变化。
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
      expect((await ctx.app.storage.listNodes()).length).toBe(nodesBefore);
      expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
      expect(await snapshotTree(join(ctx.dataDir, 'reconcile'))).toEqual(reconcileBefore);
    } finally {
      spy.mockRestore();
    }
  });

  it('conflict IPC 逐 bucket 预算：慢扫描超时返回 stale/fact_page_budget_exceeded 零冲突零写', async () => {
    const ctx = await startCapability();
    for (let i = 0; i < 6; i += 1) {
      await addFact(ctx.app, {
        subject: `slow-${i}`, predicate: 'timezone', object: 'UTC',
      });
      await addFact(ctx.app, {
        subject: `slow-${i}`, predicate: 'timezone', object: 'CET',
      });
    }
    const base = 1_000_000;
    let advancing = false;
    let clock = base;
    const now = () => {
      if (advancing) clock += 150;
      return clock;
    };
    const runtime = createFactRuntime({
      home: ctx.home,
      env: process.env,
      getConfig: () => ctx.config,
      getApp: () => ctx.app,
      getService: () => ctx.service,
      getIdentity: () => ({ userId: 'user' }),
      now,
    });
    const warm = await runtime.listConflictsPage({
      limit: 100, deadlineAt: base + 1000,
    });
    expect(warm.state).toBe('ready');
    expect(warm.conflicts.length).toBeGreaterThanOrEqual(6);
    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const reconcileBefore = await snapshotTree(join(ctx.dataDir, 'reconcile'));
    advancing = true;
    const slow = await runtime.listConflictsPage({
      limit: 100, deadlineAt: base + 1000,
    });
    expect(slow).toMatchObject({
      state: 'stale',
      retryable: true,
      code: 'fact_page_budget_exceeded',
      conflicts: [],
      hasMore: false,
    });
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect(await snapshotTree(join(ctx.dataDir, 'reconcile'))).toEqual(reconcileBefore);
  });

  it('index authority 失败/恢复：deferred authority_unavailable + fact_index_unavailable，零写；恢复后重建 ready', async () => {
    const ctx = await startCapability();
    const node = await addFact(ctx.app, {
      subject: 'fail', predicate: 'locale', object: 'zh-CN',
    });
    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const treeBefore = await snapshotTree(ctx.dataDir);
    const spy = jest.spyOn(ctx.app.storage, 'beginConsistentRead')
      .mockRejectedValueOnce(new Error('authority down'));
    const failed = await ctx.resolve({
      domains: ['default'],
      keys: [{ key: 'k', subject: 'fail', predicate: 'locale' }],
    });
    spy.mockRestore();
    expect(failed.status).toBe(200);
    expect(failed.body.data).toMatchObject({
      complete: false,
      truncated: false,
      degraded: true,
      index: { state: 'deferred' },
    });
    expect(failed.body.data.results[0]).toMatchObject({
      status: 'deferred', reason: 'authority_unavailable', cardinality: 'functional',
    });
    expect(failed.body.data.results[0].value).toBeUndefined();
    expect(failed.body.data.warnings).toEqual(expect.arrayContaining([
      'authority_unavailable', 'fact_index_unavailable',
    ]));
    expect(failed.body.data.budget.bytesUsed).toBe(0);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
    expect(await snapshotTree(ctx.dataDir)).toEqual(treeBefore);

    const recovered = await ctx.resolve({
      domains: ['default'],
      keys: [{ key: 'k', subject: 'fail', predicate: 'locale' }],
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body.data).toMatchObject({
      complete: true, degraded: false, index: { state: 'ready', builtStorageEpoch: epochBefore },
    });
    expect(recovered.body.data.results[0]).toMatchObject({ status: 'resolved' });
    expect(recovered.body.data.results[0].value.nodeId).toBe(node.id);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
    expect(await snapshotTree(ctx.dataDir)).toEqual(treeBefore);
  });

  it('>16 candidates 显式 truncated/candidateCount/reconcilePending；records/bytes budget 整 key deferred 不 partial；死线不置 truncated', async () => {
    const ctx = await startCapability();
    const ids = [];
    for (let i = 0; i < 17; i += 1) {
      const node = await addFact(ctx.app, {
        subject: 'big', predicate: 'timezone', object: `zone-${String(i).padStart(2, '0')}`,
      });
      ids.push(node.id);
    }
    const res = await ctx.resolve({
      domains: ['default'],
      keys: [{ key: 'big-conflict', subject: 'big', predicate: 'timezone' }],
    });
    expect(res.status).toBe(200);
    const result = res.body.data.results[0];
    expect(result).toMatchObject({
      status: 'conflict', truncated: true, candidateCount: 17, reconcilePending: true,
    });
    expect(result.candidates).toHaveLength(16);
    expect(result.candidates.map((c) => c.nodeId)).toEqual([...ids].sort().slice(0, 16));
    expect(res.body.data.truncated).toBe(true);
    expect(res.body.data.complete).toBe(false);
    expect(res.body.data.truncatedCount).toBe(1);

    // maxRecords=1：第二个 key 起 deferred budget，不 partial；顶层 truncated/complete false
    const budgetRes = await ctx.resolve({
      domains: ['default'],
      maxRecords: 1,
      keys: [
        { key: 'k1', subject: 'big', predicate: 'timezone', object: 'zone-00' },
        { key: 'k2', subject: 'big', predicate: 'timezone', object: 'zone-01' },
        { key: 'k3', subject: 'big', predicate: 'timezone', object: 'zone-02' },
      ],
    });
    expect(budgetRes.status).toBe(200);
    const budgetData = budgetRes.body.data;
    expect(budgetData.results[0].status).toBe('resolved');
    expect(budgetData.results[1]).toMatchObject({
      key: 'k2', status: 'deferred', reason: 'budget', truncated: false,
    });
    expect(budgetData.results[2]).toMatchObject({ key: 'k3', status: 'deferred', reason: 'budget' });
    expect(budgetData.results[1].candidates).toBeUndefined();
    expect(budgetData).toMatchObject({ complete: false, truncated: true, deferredCount: 2 });
    expect(budgetData.budget.recordsUsed).toBe(1);
    expect(budgetData.warnings).toContain('conflict_deferred_budget');

    // maxBytes：大 key/多 key 放不下时整 key deferred，不返回 partial/超限 JSON
    const bytesRes = await ctx.resolve({
      domains: ['default'],
      maxBytes: 4096,
      keys: Array.from({ length: 12 }, (_, i) => ({
        key: `b${i}`, subject: 'big', predicate: 'timezone', object: `zone-${String(i).padStart(2, '0')}`,
      })),
    });
    expect(bytesRes.status).toBe(200);
    const bytesData = bytesRes.body.data;
    expect(bytesData.budget.bytes).toBe(4096);
    const concreteResultBytes = bytesData.results.reduce((sum, entry) => (
      entry.status === 'deferred' ? sum : sum + Buffer.byteLength(JSON.stringify(entry), 'utf8')
    ), 0);
    // decision 7 冻结：budget.bytesUsed 只累计非 deferred results 的序列化字节；data 序列化 ≤ maxBytes；硬响应 ≤256KiB。
    expect(bytesData.budget.bytesUsed).toBe(concreteResultBytes);
    expect(bytesData.budget.bytesUsed).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(JSON.stringify(bytesData), 'utf8')).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(bytesRes.text, 'utf8')).toBeLessThanOrEqual(FACT_RESOLVE_MAX_BYTES);
    expect(bytesData.results.some((entry) => entry.status === 'deferred' && entry.reason === 'budget')).toBe(true);
    expect(bytesData.truncated).toBe(true);
    expect(bytesData.complete).toBe(false);
    for (const entry of bytesData.results) {
      if (entry.status === 'deferred') {
        expect(entry.candidates).toBeUndefined();
        expect(entry.value).toBeUndefined();
      }
    }
    const tinyRes = await ctx.resolve({
      domains: ['default'],
      maxBytes: 1024,
      keys: [
        { key: 'b0', subject: 'big', predicate: 'timezone', object: 'zone-00' },
        { key: 'b1', subject: 'big', predicate: 'timezone', object: 'zone-01' },
      ],
    });
    expect(tinyRes.status).toBe(200);
    expect(tinyRes.body.data.results.map((entry) => entry.status)).toEqual(['deferred', 'deferred']);
    expect(tinyRes.body.data.results.every((entry) => entry.reason === 'budget')).toBe(true);
    expect(tinyRes.body.data.budget.bytesUsed).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(tinyRes.body.data), 'utf8')).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(tinyRes.text, 'utf8')).toBeLessThanOrEqual(FACT_RESOLVE_MAX_BYTES);
  });

  it('maxBytes 契约：64 keys × maxBytes=1024/4096 真实响应 data≤maxBytes、省略明示、bytesUsed 仅非 deferred', async () => {
    const ctx = await startCapability();
    await addFact(ctx.app, {
      subject: 'cap', predicate: 'timezone', object: 'UTC',
    });
    for (const maxBytes of [1024, 4096]) {
      const keys = Array.from({ length: 64 }, (_, i) => ({
        key: `cap-${i}`,
        subject: i === 0 ? 'cap' : `missing-${i}`,
        predicate: 'timezone',
      }));
      const res = await ctx.resolve({
        domains: ['default'], maxBytes, maxRecords: 64, keys,
      });
      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(Buffer.byteLength(JSON.stringify(data), 'utf8')).toBeLessThanOrEqual(maxBytes);
      expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(FACT_RESOLVE_MAX_BYTES);
      expect(data.budget).toMatchObject({ keys: 64, records: 64, bytes: maxBytes });
      expect(data.budget.bytesUsed).toBe(data.results.reduce((sum, entry) => (
        entry.status === 'deferred' ? sum : sum + Buffer.byteLength(JSON.stringify(entry), 'utf8')
      ), 0));
      expect(data.truncated).toBe(true);
      expect(data.complete).toBe(false);
      expect(data.results.length).toBeLessThan(64);
      expect(data.omittedCount).toBe(64 - data.results.length);
      expect(data.warnings).toContain('results_truncated');
    }

    // 全 deferred（authority 失败）64 keys 同样不得超 maxBytes，必须省略 results 并给 omittedCount。
    for (const maxBytes of [1024, 4096]) {
      const spy = jest.spyOn(ctx.app.storage, 'beginConsistentRead')
        .mockRejectedValueOnce(new Error('authority down'));
      const res = await ctx.resolve({
        domains: ['default'],
        maxBytes,
        keys: Array.from({ length: 64 }, (_, i) => ({
          key: `deferred-${i}`, subject: 'cap', predicate: 'timezone',
        })),
      });
      spy.mockRestore();
      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.results.every((entry) => (
        entry.status === 'deferred' && entry.reason === 'authority_unavailable'
      ))).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(data), 'utf8')).toBeLessThanOrEqual(maxBytes);
      expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(FACT_RESOLVE_MAX_BYTES);
      expect(data.budget.keys).toBe(64);
      expect(data.budget.bytesUsed).toBe(0);
      expect(data.truncated).toBe(true);
      expect(data.complete).toBe(false);
      expect(data.results.length).toBeLessThan(64);
      expect(data.omittedCount).toBe(64 - data.results.length);
      expect(data.warnings).toContain('results_truncated');
    }
  });

  it('输入错误/边界/权限：400/403/405/413 零读零写；未知字段忽略；非法 cardinality env -> 503 fail closed', async () => {
    const ctx = await startCapability();
    const epoch0 = await ctx.app.storage.getCommittedWriteEpoch();
    const big = 'x'.repeat(1025);
    const tooMany = await ctx.resolve({
      domains: ['default'],
      keys: Array.from({ length: 65 }, (_, i) => ({
        key: `k${i}`, subject: 's', predicate: 'p',
      })),
    });
    expect(tooMany.status).toBe(413);
    expect(tooMany.body.error).toMatchObject({ code: 'payload_too_large', details: { maxKeys: 64 } });
    // >64 keys 在读取/重建索引前拒绝：factIndex 仍 empty
    const statusAfterTooMany = await ctx.capability('/status?actor=user');
    expect(statusAfterTooMany.body.data.factIndex.state).toBe('empty');

    const longField = await ctx.resolve({
      keys: [{ key: 'k', subject: big, predicate: 'p' }],
    });
    expect(longField.status).toBe(413);
    expect(longField.body.error).toMatchObject({
      code: 'payload_too_large', details: { field: 'subject', maxBytes: 1024 },
    });
    const longObject = await ctx.resolve({
      keys: [{ key: 'k', subject: 's', predicate: 'p', object: big }],
    });
    expect(longObject.status).toBe(413);
    expect(longObject.body.error.details).toMatchObject({ field: 'object', maxBytes: 1024 });

    const cases = [
      [{ keys: [] }, 400, 'invalid_request'],
      [{ keys: 'nope' }, 400, 'invalid_request'],
      [{ keys: [{ key: '', subject: 's', predicate: 'p' }] }, 400, 'invalid_request'],
      [{ keys: [{ key: 'a', subject: 's', predicate: 'p' }, { key: 'a', subject: 's', predicate: 'q' }] }, 400, 'invalid_request'],
      [{ keys: [{ key: 'k'.repeat(65), subject: 's', predicate: 'p' }] }, 400, 'invalid_request'],
      [{ keys: [{ key: 'k', subject: '', predicate: 'p' }] }, 400, 'validation_failed'],
      [{ keys: [{ key: 'k', subject: 's' }] }, 400, 'validation_failed'],
      [{ keys: [{ key: 'k', subject: 's', predicate: 'p', object: '' }] }, 400, 'validation_failed'],
      [{ keys: [{ key: 'k', subject: 's', predicate: 'p', object: 42 }] }, 400, 'validation_failed'],
      [{ v: 2, keys: [{ key: 'k', subject: 's', predicate: 'p' }] }, 400, 'validation_failed'],
      [{ keys: [{ key: 'k', subject: 's', predicate: 'p' }], maxRecords: '10' }, 400, 'validation_failed'],
      [{ keys: [{ key: 'k', subject: 's', predicate: 'p' }], strictDomains: 'yes' }, 400, 'validation_failed'],
      [{ keys: [{ key: 'k', subject: 's', predicate: 'p' }], domains: 'default' }, 400, 'invalid_request'],
      [{ keys: [{ key: 'k', subject: 's', predicate: 'p' }], domains: [1] }, 400, 'domain_invalid'],
    ];
    for (const [body, status, code] of cases) {
      const res = await ctx.resolve(body);
      expect({ status: res.status, code: res.body?.error?.code }).toEqual({ status, code });
    }
    const missingActor = await ctx.post('/facts/resolve', {
      keys: [{ key: 'k', subject: 's', predicate: 'p' }],
    });
    expect(missingActor.status).toBe(400);
    expect(missingActor.body.error.code).toBe('invalid_request');
    const getRes = await ctx.capability('/facts/resolve');
    expect(getRes.status).toBe(405);
    expect(getRes.body.error.code).toBe('method_not_allowed');
    const strictForbidden = await ctx.resolve({
      strictDomains: true,
      domains: ['never-exists-domain'],
      keys: [{ key: 'k', subject: 's', predicate: 'p' }],
    });
    expect(strictForbidden.status).toBe(403);
    expect(strictForbidden.body.error.code).toBe('domain_read_forbidden');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0);

    // env cardinality 非法/重复矛盾 -> 503 cardinality_registry_conflict（fail closed）；status 暴露 registryError
    const bad = await startCapability({
      env: { MEBULAR_FACT_CARDINALITY: '{"favoriteFood":"functional","favoriteFood":"multi"}' },
    });
    const badEpoch = await bad.app.storage.getCommittedWriteEpoch();
    const badRes = await bad.resolve({
      domains: ['default'],
      keys: [{ key: 'k', subject: 's', predicate: 'favoriteFood' }],
    });
    expect(badRes.status).toBe(503);
    expect(badRes.body.error.code).toBe('cardinality_registry_conflict');
    expect(await bad.app.storage.getCommittedWriteEpoch()).toBe(badEpoch);
    const badStatus = await bad.capability('/status?actor=user');
    expect(badStatus.body.data.cardinality.registryError).toBe('cardinality_registry_conflict');
    expect(badStatus.body.data.cardinality.warnings).toContain('cardinality_registry_conflict');
  });

  it('epoch 变化/索引陈旧：跨写重建返回新值；end 不一致时 deferred index_stale 不返回旧 resolved/missing；graph-only 模式只读可用', async () => {
    const ctx = await startCapability();
    const first = await addFact(ctx.app, {
      subject: 'live', predicate: 'locale', object: 'zh-CN',
    });
    const r1 = await ctx.resolve({
      domains: ['default'], keys: [{ key: 'k', subject: 'live', predicate: 'locale' }],
    });
    expect(r1.status).toBe(200);
    expect(r1.body.data.results[0]).toMatchObject({ status: 'resolved' });
    expect(r1.body.data.results[0].value.nodeId).toBe(first.id);
    const epoch1 = r1.body.data.index.builtStorageEpoch;

    // 外部/正常写推进 storageWriteEpoch：下一次 resolve 必须重建，看到新值（functional conflict）
    await addFact(ctx.app, { subject: 'live', predicate: 'locale', object: 'en-US' });
    const r2 = await ctx.resolve({
      domains: ['default'], keys: [{ key: 'k', subject: 'live', predicate: 'locale' }],
    });
    expect(r2.status).toBe(200);
    expect(r2.body.data.results[0]).toMatchObject({
      status: 'conflict', cardinality: 'functional',
    });
    expect(r2.body.data.index.builtStorageEpoch).toBeGreaterThan(epoch1);

    // 注入 end 独立新连接返回不一致 epoch（并发写语义）：绝不返回旧 resolved/conflict/missing
    const originalBegin = ctx.app.storage.beginConsistentRead.bind(ctx.app.storage);
    const beginSpy = jest.spyOn(ctx.app.storage, 'beginConsistentRead').mockImplementation(async () => {
      const view = await originalBegin();
      return {
        ...view,
        end: async () => ({ epoch: view.frozenEpoch + 1, consistent: false }),
      };
    });
    try {
      const stale = await ctx.resolve({
        domains: ['default'], keys: [{ key: 'k', subject: 'live', predicate: 'locale' }],
      });
      expect(stale.status).toBe(200);
      const staleData = stale.body.data;
      expect(staleData.complete).toBe(false);
      expect(staleData.results).toHaveLength(1);
      expect(staleData.results[0]).toMatchObject({
        status: 'deferred', reason: 'index_stale',
      });
      expect(staleData.results[0].value).toBeUndefined();
      expect(staleData.index.state).toBe('stale');
      expect(staleData.degraded).toBe(true);
    } finally {
      beginSpy.mockRestore();
    }
    // 恢复后可正常重建/返回
    const recovered = await ctx.resolve({
      domains: ['default'], keys: [{ key: 'k', subject: 'live', predicate: 'locale' }],
    });
    expect(recovered.body.data.results[0].status).toBe('conflict');
    expect(recovered.body.data.index.state).toBe('ready');

    // graph-only（AB-off）模式：不依赖 L2/SQLite 仍可只读 resolve/零写
    const graphOnly = await startCapability({
      env: { MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL: 'graph-only' },
    });
    await addFact(graphOnly.app, { subject: 'go', predicate: 'locale', object: 'ja-JP' });
    const goEpoch = await graphOnly.app.storage.getCommittedWriteEpoch();
    const goRes = await graphOnly.resolve({
      domains: ['default'], keys: [{ key: 'k', subject: 'go', predicate: 'locale' }],
    });
    expect(goRes.status).toBe(200);
    expect(goRes.body.data.results[0]).toMatchObject({ status: 'resolved' });
    expect(await graphOnly.app.storage.getCommittedWriteEpoch()).toBe(goEpoch);
    expect(Object.keys(await snapshotTree(join(graphOnly.home, 'memory-runtime'))).some((p) => p.endsWith('.sqlite'))).toBe(false);
  });
});

describe('C2.2 ConflictProjection 读路径真实 HTTP（query/search/graph/profile）', () => {
  it('query/search/graph/profile 返回冲突全部 sides + provenance + warning；offset 对齐/limit 原子组；不写数据', async () => {
    const ctx = await startCapability();
    const tzLeft = await addFact(ctx.app, {
      subject: 'team', predicate: 'timezone', object: 'UTC',
    });
    const tzRight = await addFact(ctx.app, {
      subject: 'team', predicate: 'timezone', object: 'Asia/Shanghai',
    });
    const other = await addFact(ctx.app, {
      subject: 'team', predicate: 'locale', object: 'zh-CN',
    });
    const prefLeft = await addFact(ctx.app, {
      subject: 'user', predicate: 'theme', object: 'dark', tags: ['preference'],
    });
    const prefRight = await addFact(ctx.app, {
      subject: 'user', predicate: 'theme', object: 'light', tags: ['preference'],
    });
    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const nodesBefore = await ctx.app.storage.listNodes();
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const treeBefore = await snapshotTree(ctx.dataDir);

    // warm FactIndex via /facts/resolve（只读）
    const warm = await ctx.resolve({
      domains: ['default'], keys: [{ key: 'tz', subject: 'team', predicate: 'timezone' }],
    });
    expect(warm.body.data.results[0].status).toBe('conflict');

    const query = await ctx.post('/query', {
      actor: actorUser, domains: ['default'], limit: 10, offset: 0,
    });
    expect(query.status).toBe(200);
    expect(query.body.data.conflictProjection).toBe('ready');
    expect(query.body.data.complete).toBe(true);
    expect(Array.isArray(query.body.data.conflicts)).toBe(true);
    const queryRecords = query.body.data.records;
    const queryTzIds = queryRecords
      .filter((record) => record.content?.predicate === 'timezone')
      .map((record) => record.id)
      .sort();
    expect(queryTzIds).toEqual([tzLeft.id, tzRight.id].sort());
    for (const record of queryRecords.filter((r) => r.content?.predicate === 'timezone')) {
      expect(record.conflict).toMatchObject({
        conflictId: expect.any(String), state: 'pending', sideCount: 2,
      });
      expect(record.provenance).toBeDefined();
    }
    expect(queryRecords.some((record) => record.id === other.id)).toBe(true);
    expect(query.body.warnings).toContain('conflict_unresolved');

    // limit=1：冲突组作为原子单元整组返回（可超过 limit）+ warning conflict_group_exceeds_limit
    const limited = await ctx.post('/query', {
      actor: actorUser, domains: ['default'], limit: 1, offset: 0,
    });
    expect(limited.status).toBe(200);
    const tzGroupRecords = limited.body.data.records.filter((r) => r.content?.predicate === 'timezone');
    if (limited.body.data.records.length === 2) {
      // group 在最前时整组返回
      expect(tzGroupRecords).toHaveLength(2);
      expect(limited.body.warnings).toContain('conflict_group_exceeds_limit');
    }
    // offset 落在组内 -> 向下对齐并 warning
    const ordered = queryRecords.map((r) => r.id);
    const groupStart = Math.min(ordered.indexOf(tzLeft.id), ordered.indexOf(tzRight.id));
    const groupEnd = Math.max(ordered.indexOf(tzLeft.id), ordered.indexOf(tzRight.id));
    if (groupEnd === groupStart + 1) {
      const aligned = await ctx.post('/query', {
        actor: actorUser, domains: ['default'], limit: 10, offset: groupStart + 1,
      });
      expect(aligned.status).toBe(200);
      expect(aligned.body.data.offset).toBe(groupStart);
      expect(aligned.body.warnings).toContain('offset_adjusted_to_conflict_group');
      expect(aligned.body.data.records.map((r) => r.id)).toEqual(
        expect.arrayContaining([tzLeft.id, tzRight.id]),
      );
    }

    const search = await ctx.post('/search', {
      actor: actorUser, domains: ['default'], query: 'team', limit: 10,
    });
    expect(search.status).toBe(200);
    expect(search.body.data.conflictProjection).toBe('ready');
    expect(search.body.data.records.map((r) => r.id).sort()).toEqual(
      expect.arrayContaining([tzLeft.id, tzRight.id].sort()),
    );
    const searchTz = search.body.data.records.filter((r) => r.content?.predicate === 'timezone');
    expect(searchTz).toHaveLength(2);
    for (const record of searchTz) expect(record.conflict?.conflictId).toBeTruthy();
    expect(search.body.data.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(search.body.warnings).toContain('conflict_unresolved');

    const graph = await ctx.post('/graph', {
      actor: actorUser, domains: ['default'], startId: tzLeft.id, maxDepth: 1,
    });
    expect(graph.status).toBe(200);
    expect(graph.body.data.conflictProjection).toBe('ready');
    expect(graph.body.data.nodes.map((node) => node.id)).toContain(tzRight.id);
    const graphSide = graph.body.data.nodes.find((node) => node.id === tzRight.id);
    expect(graphSide?.conflict).toMatchObject({ state: 'pending', sideCount: 2 });
    expect(graph.body.data.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(graph.body.warnings).toContain('conflict_unresolved');

    const profile = await ctx.post('/profile', {
      actor: actorUser, domains: ['default'],
    });
    expect(profile.status).toBe(200);
    expect(profile.body.data.conflictProjection).toBe('ready');
    expect(profile.body.data.preferences.map((p) => p.id)).not.toContain(prefLeft.id);
    expect(profile.body.data.preferences.map((p) => p.id)).not.toContain(prefRight.id);
    const prefConflict = profile.body.data.conflicts.find((group) => (
      group.sides?.[prefLeft.id] || group.sides?.[prefRight.id]
    ));
    expect(prefConflict).toBeTruthy();
    expect(prefConflict.sideIds.sort()).toEqual([prefLeft.id, prefRight.id].sort());
    expect(profile.body.warnings).toContain('conflict_unresolved');

    // 读路径严格零写
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listNodes()).length).toBe(nodesBefore.length);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
    expect(await snapshotTree(ctx.dataDir)).toEqual(treeBefore);
  });
  it('FactIndex/Conservative 两路径一致性：functional 结构化 fact(note) 冲突分组同 keyHash/conflictId/sideIds；默认 registry legacy 公开 note 两路径均不冲突', async () => {
    // 1) 配置 note=functional：结构化 fact(note) 在 capability FactIndexProvider 与 Conservative 均成组且 ID 一致。
    const structured = await startCapability({
      env: { MEBULAR_FACT_CARDINALITY: '{"note":"functional"}' },
    });
    const a = await addFact(structured.app, {
      subject: 'project', predicate: 'note', object: 'alpha',
    });
    const b = await addFact(structured.app, {
      subject: 'project', predicate: 'note', object: 'beta',
    });
    const keyHash = conflictKeyHash('default', 'project', 'note');
    const q = await structured.post('/query', {
      actor: actorUser, domains: ['default'], types: ['fact'], limit: 10,
    });
    expect(q.status).toBe(200);
    expect(q.body.data.conflictProjection).toBe('ready');
    const idxGroup = q.body.data.conflicts.find((group) => group.keyHash === keyHash);
    expect(idxGroup).toMatchObject({
      keyHash,
      conflictId: factConflictIdFor(keyHash, [a.id, b.id].sort()),
      sideIds: [a.id, b.id].sort(),
      sideCount: 2,
      domain: 'default',
      cardinality: 'functional',
    });
    const conservative = new ConservativeConflictProvider({ mebular: structured.app });
    const cons = await conservative.forKeys({
      keys: [{ domain: 'default', subject: 'project', predicate: 'note' }],
      domains: ['default'],
      access: {
        allowedDomains: new Set(['default']),
        userId: 'user',
        canRead: () => true,
      },
      deadlineAt: Date.now() + 1000,
    });
    expect(cons.state).toBe('ready');
    const consGroup = cons.groups.find((group) => group.keyHash === keyHash);
    expect(consGroup).toMatchObject({
      keyHash,
      sideIds: [a.id, b.id].sort(),
      sideCount: 2,
      cardinality: 'unknown',
    });
    expect(consGroup.conflictId).toBe(idxGroup.conflictId);
    expect(Object.keys(cons.sideNodes).sort()).toEqual([a.id, b.id].sort());

    // capability /update 不得伪造 legacy marker（受保护 metadata key -> 422 validation_failed，节点不变）。
    const forgedUpdate = await structured.post('/update', {
      actor: actorUser,
      items: [{ id: a.id, patch: { metadata: { mebularEnvelope: 'legacy-freeform-note-v1' } } }],
    });
    expect(forgedUpdate.status).toBe(422);
    expect(forgedUpdate.body.error).toMatchObject({
      code: 'validation_failed',
      details: { field: 'mebularEnvelope' },
    });
    expect((await structured.app.graph.getNode(a.id))?.metadata?.mebularEnvelope)
      .not.toBe('legacy-freeform-note-v1');

    // 3) note=functional + legacy 公开 freeform note：FactIndex/Conservative 均永不将其成组。
    await structured.app.storage.getCoordinator().withWriteLock(async (session) => {
      await structured.service.write([
        { type: 'fact', content: 'functional legacy one' },
        { type: 'fact', content: 'functional legacy two' },
      ], { permit: session.permit });
    });
    const legacyKeyHash = conflictKeyHash('default', 'user', 'note');
    const functionalQuery = await structured.post('/query', {
      actor: actorUser, domains: ['default'], types: ['fact'], limit: 20,
    });
    expect(functionalQuery.status).toBe(200);
    expect(functionalQuery.body.data.conflictProjection).toBe('ready');
    expect(functionalQuery.body.data.conflicts.some((group) => group.keyHash === legacyKeyHash)).toBe(false);
    expect(functionalQuery.body.data.conflicts.some((group) => group.keyHash === keyHash)).toBe(true);
    const legacyRecords = functionalQuery.body.data.records.filter((record) => (
      record.content?.subject === 'user' && record.content?.predicate === 'note'
    ));
    expect(legacyRecords).toHaveLength(2);
    for (const record of legacyRecords) expect(record.conflict).toBeUndefined();
    const functionalCons = await conservative.forKeys({
      keys: [
        { domain: 'default', subject: 'user', predicate: 'note' },
        { domain: 'default', subject: 'project', predicate: 'note' },
      ],
      domains: ['default'],
      access: {
        allowedDomains: new Set(['default']),
        userId: 'user',
        canRead: () => true,
      },
      deadlineAt: Date.now() + 1000,
    });
    expect(functionalCons.state).toBe('ready');
    expect(functionalCons.groups.some((group) => group.keyHash === legacyKeyHash)).toBe(false);
    expect(functionalCons.groups.find((group) => group.keyHash === keyHash)).toMatchObject({
      conflictId: idxGroup.conflictId,
      sideIds: [a.id, b.id].sort(),
    });
    expect(functionalCons.sideNodes).not.toHaveProperty(
      legacyRecords[0].id,
    );

    // 2) 默认 registry（note=unknown）：legacy 公开 memory_write note 两路径均不产生 conflict group。
    const legacyCtx = await startCapability();
    await legacyCtx.app.storage.getCoordinator().withWriteLock(async (session) => {
      await legacyCtx.service.write([
        { type: 'fact', content: 'legacy one' },
        { type: 'fact', content: 'legacy two' },
      ], { permit: session.permit });
    });
    const legacyQuery = await legacyCtx.post('/query', {
      actor: actorUser, domains: ['default'], types: ['fact'], limit: 10,
    });
    expect(legacyQuery.status).toBe(200);
    expect(legacyQuery.body.data.conflictProjection).toBe('ready');
    expect(legacyQuery.body.data.conflicts).toEqual([]);
    expect(legacyQuery.body.data.records).toHaveLength(2);
    for (const record of legacyQuery.body.data.records) {
      expect(record.conflict).toBeUndefined();
    }
    const legacyConservative = new ConservativeConflictProvider({ mebular: legacyCtx.app });
    const legacyCons = await legacyConservative.forKeys({
      keys: [{ domain: 'default', subject: 'user', predicate: 'note' }],
      domains: ['default'],
      access: {
        allowedDomains: new Set(['default']),
        userId: 'user',
        canRead: () => true,
      },
      deadlineAt: Date.now() + 1000,
    });
    expect(legacyCons).toMatchObject({ state: 'ready', groups: [], sideNodes: {} });
  });
});

describe('C2.2 resolveFacts 直接单测：deadline / index_building / oversized / stale / 预算确定性', () => {
  function fakeStorage(nodes, epoch = 3) {
    return {
      async beginConsistentRead() {
        return {
          frozenEpoch: epoch,
          async getNode(id) { return nodes.find((n) => n.id === id) ?? null; },
          async listNodes(filter = {}) {
            const offset = filter.offset ?? 0;
            const limit = filter.limit ?? nodes.length;
            return nodes.slice(offset, offset + limit);
          },
          async listEdges() { return []; },
          async getEdge() { return null; },
          async listEvents() { return []; },
          async getEvent() { return null; },
          async getStorageMeta() { return {}; },
          async end() { return { epoch, consistent: true }; },
        };
      },
    };
  }
  function fact(id, subject, predicate, object, extra = {}) {
    return {
      id, type: 'fact', content: { subject, predicate, object },
      createdBy: 'd', signature: '', createdAt: 1, updatedAt: 1,
      validFrom: 1, validTo: 9_999_999_999_999, namespace: 'default', tags: [], ...extra,
    };
  }
  async function readyIndex(storage, opts = {}) {
    const index = new FactIndex({ storage, now: () => 1000, ...opts });
    await index.rebuild();
    return index;
  }

  it('deadline 到：剩余 keys deferred deadline，不置顶层 truncated，complete=false', async () => {
    const nodes = [
      fact('n_a', 's', 'locale', 'zh-CN'),
      fact('n_b', 's', 'timezone', 'UTC'),
    ];
    const storage = fakeStorage(nodes, 3);
    const index = await readyIndex(storage);
    const registry = new PredicateCardinalityRegistry();
    let clock = 1000;
    const now = () => clock;
    const origBegin = storage.beginConsistentRead.bind(storage);
    // 读取第一个 key node 时推进时钟超过 20ms 死线
    storage.beginConsistentRead = async () => {
      const view = await origBegin();
      const origGet = view.getNode.bind(view);
      view.getNode = async (id) => {
        const node = await origGet(id);
        clock += 25;
        return node;
      };
      return view;
    };
    const request = validateFactsResolveRequest({
      v: 1,
      keys: [
        { key: 'k1', subject: 's', predicate: 'locale' },
        { key: 'k2', subject: 's', predicate: 'timezone' },
      ],
      deadlineMs: 20,
    });
    const result = await resolveFacts({
      request,
      domains: ['default'],
      domainWarnings: [],
      storage,
      factIndex: index,
      registry,
      markerReader: async () => null,
      now,
    });
    expect(result.data.results[0].status).toBe('resolved');
    expect(result.data.results[1]).toMatchObject({
      key: 'k2', status: 'deferred', reason: 'deadline',
    });
    expect(result.data.deferredCount).toBe(1);
    expect(result.data.truncated).toBe(false);
    expect(result.data.complete).toBe(false);
  });

  it('index building/oversized/authority_unavailable/stale 均 deferred 不猜；warning 稳定', async () => {
    const nodes = [fact('n_a', 's', 'locale', 'zh-CN'), fact('n_b', 's', 'locale', 'en-US')];
    const request = validateFactsResolveRequest({
      v: 1, keys: [{ key: 'k', subject: 's', predicate: 'locale' }], deadlineMs: 20,
    });
    const registry = new PredicateCardinalityRegistry();
    // oversized
    const oversizedIndex = await readyIndex(fakeStorage(nodes), { maxEntries: 1 });
    expect(oversizedIndex.state).toBe('oversized');
    const oversized = await resolveFacts({
      request,
      domains: ['default'],
      domainWarnings: [],
      storage: fakeStorage(nodes),
      factIndex: oversizedIndex,
      registry,
      markerReader: async () => null,
      now: () => 1000,
    });
    expect(oversized.data.results[0]).toMatchObject({
      status: 'deferred', reason: 'index_oversized',
    });
    expect(oversized.data.index.state).toBe('deferred');
    expect(oversized.degraded).toBe(true);

    // authority unavailable：begin 抛错（index failed）
    const brokenStorage = {
      async beginConsistentRead() { throw new Error('authority down'); },
    };
    const brokenIndex = new FactIndex({ storage: brokenStorage, now: () => 1000 });
    await brokenIndex.rebuild();
    const authority = await resolveFacts({
      request,
      domains: ['default'],
      domainWarnings: [],
      storage: brokenStorage,
      factIndex: brokenIndex,
      registry,
      markerReader: async () => null,
      now: () => 1000,
    });
    expect(authority.data.results[0]).toMatchObject({
      status: 'deferred', reason: 'authority_unavailable',
    });
    expect(authority.data.warnings).toContain('fact_index_unavailable');
    expect(authority.degraded).toBe(true);

    // building：beginConsistentRead 永久 pending -> deadline 超时 deferred index_building
    let resolvePending;
    const pendingStorage = {
      beginConsistentRead: () => new Promise((resolve) => { resolvePending = resolve; }),
    };
    const buildingIndex = new FactIndex({ storage: pendingStorage, now: () => Date.now() });
    const building = await resolveFacts({
      request,
      domains: ['default'],
      domainWarnings: [],
      storage: fakeStorage(nodes),
      factIndex: buildingIndex,
      registry,
      markerReader: async () => null,
      now: () => Date.now(),
    });
    expect(['index_building', 'index_stale']).toContain(building.data.results[0].reason);
    expect(building.data.results[0].status).toBe('deferred');
    expect(building.data.complete).toBe(false);
    expect(building.degraded).toBe(true);
    void resolvePending;
  });

  it('records/bytes 预算确定性：按 keys 顺序贪心，首个放不下及后续 deferred budget，不 partial key', async () => {
    const nodes = Array.from({ length: 16 }, (_, i) => fact(`n_${String(i).padStart(2, '0')}`, 's', 'timezone', `z${i}`));
    const index = await readyIndex(fakeStorage(nodes));
    const registry = new PredicateCardinalityRegistry();
    const request = validateFactsResolveRequest({
      v: 1,
      keys: [
        { key: 'k1', subject: 's', predicate: 'timezone', object: 'z0' },
        { key: 'k2', subject: 's', predicate: 'timezone', object: 'z1' },
        { key: 'k3', subject: 's', predicate: 'timezone', object: 'z2' },
      ],
      maxRecords: 1,
      maxBytes: 131072,
    });
    const result = await resolveFacts({
      request,
      domains: ['default'],
      domainWarnings: [],
      storage: fakeStorage(nodes),
      factIndex: index,
      registry,
      markerReader: async () => null,
      now: () => 1000,
    });
    expect(result.data.results.map((r) => r.status)).toEqual(['resolved', 'deferred', 'deferred']);
    expect(result.data.results[1].reason).toBe('budget');
    expect(result.data.results[2].reason).toBe('budget');
    expect(result.data.truncated).toBe(true);
    expect(result.data.complete).toBe(false);
    expect(result.data.budget.recordsUsed).toBe(1);
  });
});


describe('C2.2 conflict provider identity / supervisor fact IPC payload 冻结', () => {
  it('FactIndexConflictProvider 投影使用注入 actor userId：user 域 sides.provenance writerId/owner 与真实身份一致', async () => {
    const ctx = await startCapability();
    const left = await addFact(ctx.app, {
      domain: 'user', subject: 'actor', predicate: 'locale', object: 'zh-CN',
    });
    const right = await addFact(ctx.app, {
      domain: 'user', subject: 'actor', predicate: 'locale', object: 'en-US',
    });
    const index = new FactIndex({
      storage: ctx.app.storage,
      now: () => Date.now(),
    });
    const built = await index.rebuild();
    expect(built.ok).toBe(true);
    const provider = new FactIndexConflictProvider({
      storage: ctx.app.storage,
      getStorage: () => ctx.app.storage,
      factIndex: index,
      registry: new PredicateCardinalityRegistry(),
      markerReader: async () => null,
      now: () => Date.now(),
      userId: () => 'u_actor_custom',
    });
    const access = createConflictAccessForDomains(['user']);
    const result = await provider.forKeys({
      keys: [{ domain: 'user', subject: 'actor', predicate: 'locale' }],
      domains: ['user'],
      access,
      deadlineAt: Date.now() + 1000,
    });
    expect(result.state).toBe('ready');
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0];
    expect(group.sideIds.sort()).toEqual([left.id, right.id].sort());
    for (const id of [left.id, right.id]) {
      expect(group.sides[id].provenance).toMatchObject({
        writerType: 'user',
        writerId: 'u_actor_custom',
      });
    }
  });

  it('supervisor fact IPC payload schema 冻结：canonical≤2048B / deadline≤1000ms / 字段/ID/limit 非法 validation_error', () => {
    const now = () => 1_000_000;
    const common = {
      v: 1,
      workerPid: 123,
      workerStartTime: 900_000,
      workerSession: 'ses_1',
      workerTokenHash: 'b'.repeat(64),
      ownerToken: 'owner_1',
      epoch: 1,
      fence: { ownerToken: 'owner_1', epoch: 1 },
    };
    const validList = {
      ...common,
      afterKeyHash: 'a'.repeat(64),
      limit: 100,
      deadlineAt: 1_000_500,
    };
    expect(validateFactConflictIpcPayload('capability.factConflicts', validList, { now })).toBe(validList);
    const validInspect = {
      ...common,
      conflictKeyHash: 'a'.repeat(64),
      conflictId: `cf_${'b'.repeat(32)}`,
      deadlineAt: 1_000_500,
    };
    expect(validateFactConflictIpcPayload('capability.factConflictInspect', validInspect, { now }))
      .toBe(validInspect);
    expect(() => validateFactConflictIpcPayload('capability.factConflicts', {
      ...validList, afterKeyHash: null,
    }, { now })).not.toThrow();

    const { deadlineAt: _missingDeadline, ...listWithoutDeadline } = validList;
    const badCases = [
      ['capability.factConflicts', null],
      ['capability.factConflicts', { ...validList, v: 2 }],
      ['capability.factConflicts', listWithoutDeadline],
      ['capability.factConflicts', { ...validList, deadlineAt: 1_002_000 }],
      ['capability.factConflicts', { ...validList, deadlineAt: 'soon' }],
      ['capability.factConflicts', { ...validList, workerPid: '123' }],
      ['capability.factConflicts', { ...validList, workerPid: 0 }],
      ['capability.factConflicts', { ...validList, workerPid: 1.5 }],
      ['capability.factConflicts', { ...validList, workerStartTime: Infinity }],
      ['capability.factConflicts', { ...validList, workerStartTime: -1 }],
      ['capability.factConflicts', { ...validList, workerSession: '' }],
      ['capability.factConflicts', { ...validList, workerSession: 's'.repeat(129) }],
      ['capability.factConflicts', { ...validList, workerSession: 42 }],
      ['capability.factConflicts', { ...validList, workerTokenHash: 'not-hex' }],
      ['capability.factConflicts', { ...validList, ownerToken: 'o'.repeat(129) }],
      ['capability.factConflicts', { ...validList, epoch: -1 }],
      ['capability.factConflicts', { ...validList, epoch: 1.5 }],
      ['capability.factConflicts', { ...validList, epoch: '1' }],
      ['capability.factConflicts', { ...validList, fence: { ownerToken: 'owner_1', epoch: 1.5 } }],
      ['capability.factConflicts', { ...validList, fence: { ownerToken: 'owner_1', epoch: Infinity } }],
      ['capability.factConflicts', { ...validList, fence: { ownerToken: 'other', epoch: 1 } }],
      ['capability.factConflicts', { ...validList, ownerToken: 'other' }],
      ['capability.factConflicts', { ...validList, epoch: 2 }],
      ['capability.factConflicts', { ...validList, fence: { ownerToken: 'owner_1', epoch: 1, extra: 1 } }],
      ['capability.factConflicts', { ...validList, afterKeyHash: 'not-hex' }],
      ['capability.factConflicts', { ...validList, limit: 0 }],
      ['capability.factConflicts', { ...validList, limit: 101 }],
      ['capability.factConflicts', { ...validList, limit: 1.5 }],
      ['capability.factConflicts', { ...validList, forged: true }],
      ['capability.factConflicts', { ...validList, workerSession: 'x'.repeat(2100) }],
      ['capability.factConflictInspect', { ...validInspect, conflictKeyHash: 'short' }],
      ['capability.factConflictInspect', { ...validInspect, conflictId: 'cf_short' }],
      ['capability.factConflictInspect', { ...validInspect, forged: 1 }],
      ['capability.factConflictInspect', { ...validInspect, fence: { ownerToken: 'o' } }],
      ['capability.factConflictInspect', { ...validInspect, afterKeyHash: 'a'.repeat(64) }],
      ['unknown.method', validInspect],
    ];
    for (const [method, payload] of badCases) {
      let error = null;
      try {
        validateFactConflictIpcPayload(method, payload, { now });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ name: 'FactConflictIpcValidationError', code: 'validation_error', retryable: false });
    }
  });

  it('resolveFacts forbidden 早返回路径 bytesUsed 累计非 deferred 序列化字节；maxBytes 裁剪后仍一致', async () => {
    const nodes = [{
      id: 'n_x', type: 'fact', content: { subject: 's', predicate: 'locale', object: 'zh-CN' },
      createdBy: 'd', signature: '', createdAt: 1, updatedAt: 1,
      validFrom: 1, validTo: 9_999_999_999_999, namespace: 'default', tags: [],
    }];
    const storage = {
      async beginConsistentRead() {
        return {
          frozenEpoch: 3,
          async getNode(id) { return nodes.find((node) => node.id === id) ?? null; },
          async listNodes() { return nodes; },
          async listEdges() { return []; },
          async getEdge() { return null; },
          async listEvents() { return []; },
          async getEvent() { return null; },
          async getStorageMeta() { return {}; },
          async end() { return { epoch: 3, consistent: true }; },
        };
      },
    };
    const index = new FactIndex({ storage, now: () => 1000 });
    await index.rebuild();
    const registry = new PredicateCardinalityRegistry();
    const single = await resolveFacts({
      request: validateFactsResolveRequest({
        v: 1, keys: [{ key: 'f0', subject: 's', predicate: 'locale' }],
      }),
      domains: [],
      domainWarnings: [],
      storage,
      factIndex: index,
      registry,
      markerReader: async () => null,
      now: () => 1000,
    });
    expect(single.data.results[0]).toMatchObject({
      key: 'f0', status: 'forbidden',
    });
    expect(single.data.results[0].warnings).toContain('domain_read_forbidden');
    const singleBytes = Buffer.byteLength(JSON.stringify(single.data.results[0]), 'utf8');
    expect(singleBytes).toBeGreaterThan(0);
    expect(single.data.budget.bytesUsed).toBe(singleBytes);
    expect(Buffer.byteLength(JSON.stringify(single.data), 'utf8'))
      .toBeLessThanOrEqual(single.data.budget.bytes);

    const multi = await resolveFacts({
      request: validateFactsResolveRequest({
        v: 1,
        maxBytes: 1024,
        keys: Array.from({ length: 8 }, (_, i) => ({
          key: `f${i}`, subject: 's', predicate: 'locale',
        })),
      }),
      domains: [],
      domainWarnings: [],
      storage,
      factIndex: index,
      registry,
      markerReader: async () => null,
      now: () => 1000,
    });
    const concreteBytes = multi.data.results.reduce((sum, entry) => (
      entry.status === 'deferred' ? sum : sum + Buffer.byteLength(JSON.stringify(entry), 'utf8')
    ), 0);
    expect(multi.data.budget.bytesUsed).toBe(concreteBytes);
    expect(Buffer.byteLength(JSON.stringify(multi.data), 'utf8')).toBeLessThanOrEqual(1024);
    expect(multi.data.truncated).toBe(true);
    expect(multi.data.omittedCount).toBe(8 - multi.data.results.length);
  });
});
