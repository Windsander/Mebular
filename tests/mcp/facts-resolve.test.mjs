// C2.2 /facts/resolve 真实 HTTP/FS/SQLite 集成：零写、预算/规则、cardinality、冲突 marker 只读、
// ConflictProjection 读路径（query/search/graph/profile）、错误码与边界。
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import {
  FactIndex,
} from '../../packages/mcp/src/fact-index.mjs';
import {
  PredicateCardinalityRegistry,
} from '../../packages/mcp/src/predicate-cardinality.mjs';
import {
  resolveFacts,
  validateFactsResolveRequest,
} from '../../packages/mcp/src/fact-resolve.mjs';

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
    expect(conflict.conflictId).toMatch(/^[0-9a-f]{64}$/);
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
    const markerBody = JSON.stringify({
      version: 1,
      conflictId: conflict.conflictId,
      keyHash: 'f'.repeat(64),
      sideIds: conflict.candidates.map((c) => c.nodeId),
      state: 'conflict_terminal',
      reason: 'functional_multiple_values',
      jobId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sideCount: conflict.candidates.length,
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
    expect(bytesData.budget.bytesUsed).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(JSON.stringify(bytesData), 'utf8')).toBeLessThanOrEqual(4096);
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
    expect(Buffer.byteLength(JSON.stringify(tinyRes.body.data), 'utf8')).toBeLessThanOrEqual(1024);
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
