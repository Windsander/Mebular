// W2b：/internal/memory/v1 写端点（write/update/delete/archive/internal-object/sync）。
// 真实 Mebular + MemoryService + 沙箱 home；不启网络/模型。
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { TOOL_NAMES, TOOL_SPECS } from '../../packages/mcp/src/tools.mjs';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

let home;
let cloudRoot;
let app;
let service;
let server;
let base;
let token;
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

const agent = { type: 'agent', agentId: 'opencode' };

function request(path, { method = 'GET', body, token: bearer, headers = {} } = {}) {
  const url = new URL(`${base}${path}`);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function post(path, body, options = {}) {
  return request(path, { method: 'POST', body, ...options });
}

function capability(path) {
  return `/internal/memory/v1${path}`;
}

function writeBody(items, extra = {}) {
  return { actor: agent, ...extra, items };
}

function unique(label) {
  return `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function writeOne(item, options = {}) {
  const res = await post(capability('/write'), writeBody([item]), { token, ...options });
  expect(res.status).toBe(200);
  expect(res.body.ok).toBe(true);
  return res;
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'memory-capability-write-'));
  cloudRoot = join(home, 'cloud');
  process.env.MEBULAR_CLOUD_ROOT = cloudRoot;
  delete process.env.MEBULAR_CAPABILITY_TOKEN;

  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-w2b',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);

  server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-w2b',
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
  base = `http://127.0.0.1:${server.port}`;
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  expect(typeof token).toBe('string');
});

afterAll(async () => {
  const bounded = (promise, ms, label) => new Promise((resolve) => {
    let done = false;
    const finish = (timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (timedOut) console.error(`TEARDOWN_TIMEOUT ${label}`);
      resolve();
    };
    const timer = setTimeout(() => finish(true), ms);
    Promise.resolve(promise).then(() => finish(), () => finish());
  });
  server?.server?.closeAllConnections?.();
  await bounded(server?.close(), 20000, 'server.close');
  await bounded(app?.shutdown(), 20000, 'app.shutdown');
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
  if (home) await bounded(rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined), 20000, 'rm');
}, 90000);

describe('版本与能力探测', () => {
  it('/version 如实声明写能力、幂等、内部对象与同步', async () => {
    const res = await request(capability('/version'), { token });
    expect(res.status).toBe(200);
    expect(res.body.data.features).toMatchObject({
      readOnly: false,
      batchWrite: true,
      idempotency: true,
      sync: true,
      internalObjects: ['compact', 'self_record', 'context_checkpoint'],
    });
    expect(res.body.data.features.writeEndpoints).toContain('write');
    expect(res.body.data.limits.maxBatchItems).toBe(100);
    expect(res.text).not.toContain(token);
  });
});

describe('POST /write', () => {
  it('单条写入：服务端推导 domain/owner/provenance，可被 read API 召回', async () => {
    const marker = unique('pnpm');
    const res = await writeOne({
      clientItemId: unique('cand_fact'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: 'project', predicate: 'tool', object: marker, confidence: 0.8 },
      tags: ['tooling'],
      provenance: {
        source: 'runtime',
        extractor: 'heuristic',
        threadId: 'th_write',
        messageIds: ['m1'],
        rawChunkIds: ['rc_1'],
        confirmation: 'none',
      },
    });
    const result = res.body.data.results[0];
    expect(res.body.data).toMatchObject({ created: 1, duplicates: 0, failed: 0, partial: false, replayed: false });
    expect(result).toMatchObject({
      status: 'created',
      domain: 'agent:opencode',
      ownerType: 'agent',
      ownerId: 'opencode',
      type: 'fact',
      kind: 'fact',
    });
    const node = await app.graph.getNode(result.id);
    expect(node.namespace).toBe('agent:opencode');
    expect(node.metadata.internal).toBeUndefined();
    expect(node.metadata.provenance).toMatchObject({
      source: 'runtime',
      writerType: 'agent',
      writerId: 'opencode',
      extractor: 'heuristic',
      deviceId: 'device-w2b',
      threadId: 'th_write',
    });
    expect(node.metadata.provenance.hostId).toMatch(/^h_[0-9a-f]{16}$/);
    expect(node.metadata.clientItemId).toBeTruthy();
    expect(node.metadata.contentHash).toMatch(/^sha256:/);

    const query = await post(capability('/query'), {
      actor: agent,
      query: marker,
      domains: ['agent:opencode'],
    }, { token });
    expect(query.status).toBe(200);
    const record = query.body.data.records.find((entry) => entry.id === result.id);
    expect(record).toMatchObject({
      domain: 'agent:opencode',
      ownerType: 'agent',
      ownerId: 'opencode',
      kind: 'fact',
    });
    expect(record.provenance.writerId).toBe('opencode');
    expect(record.provenance.deviceId).toBe('device-w2b');
  });

  it('批量写入：顺序一致、计数正确；observation 落为 episode 语义', async () => {
    const marker = unique('batch-observation');
    const res = await post(capability('/write'), writeBody([
      {
        clientItemId: unique('batch_default'),
        domain: 'default',
        kind: 'observation',
        content: { content: marker },
        provenance: { source: 'runtime', extractor: 'heuristic' },
      },
      {
        clientItemId: unique('batch_shared'),
        domain: 'shared',
        kind: 'preference',
        content: { entity: 'team', preferenceType: 'style', value: unique('concise') },
        provenance: { source: 'runtime', extractor: 'heuristic' },
      },
    ]), { token });
    expect(res.status).toBe(200);
    expect(res.body.data.created).toBe(2);
    expect(res.body.data.partial).toBe(false);
    expect(res.body.data.results.map((entry) => entry.status)).toEqual(['created', 'created']);
    const observation = res.body.data.results[0];
    expect(observation.type).toBe('episode');
    const node = await app.graph.getNode(observation.id);
    expect(node.type).toBe('episode');
    expect(node.content).toMatchObject({ episodeType: 'observation', content: marker });
    expect(node.metadata.kind).toBe('observation');

    const query = await post(capability('/query'), {
      actor: agent,
      query: marker,
      types: ['observation'],
    }, { token });
    expect(query.status).toBe(200);
    expect(query.body.data.records.map((entry) => entry.id)).toContain(observation.id);
    expect(query.body.data.records.every((entry) => entry.kind === 'observation')).toBe(true);
    expect(query.body.data.records.find((entry) => entry.id === observation.id)?.type).toBe('episode');
    expect(query.body.data.records.find((entry) => entry.id === observation.id)?.text).toBe(marker);
  });

  it('Idempotency-Key 重放返回首次结果；同键不同 body → 409', async () => {
    const key = unique('idem-key');
    const marker = unique('idem-content');
    const body = writeBody([{
      clientItemId: unique('idem_client'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]);
    const first = await post(capability('/write'), body, { token, headers: { 'idempotency-key': key } });
    expect(first.status).toBe(200);
    expect(first.body.data.replayed).toBe(false);
    const id = first.body.data.results[0].id;

    const replay = await post(capability('/write'), body, { token, headers: { 'idempotency-key': key } });
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.results[0].id).toBe(id);
    expect(replay.body.data.created).toBe(1);
    const count = (await app.storage.listNodes({ namespace: 'agent:opencode' }))
      .filter((node) => node.content?.content === marker).length;
    expect(count).toBe(1);

    const conflict = await post(capability('/write'), writeBody([{
      clientItemId: unique('idem_client_2'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('different') },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]), { token, headers: { 'idempotency-key': key } });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');

    if (process.platform !== 'win32') {
      // AB-on：只保留本机 SQLite L2（0600），不再创建/读写旧 JSON 账本。
      const l2 = await stat(join(home, 'memory-runtime', 'capability-idempotency.sqlite'));
      expect(l2.mode & 0o777).toBe(0o600);
      await expect(stat(join(home, 'memory-runtime', 'capability-idempotency.json'))).rejects.toThrow();
    }
  });

  it('malformed write 成功项空 id 不进入幂等账本', async () => {
    const key = unique('malformed-write-idem-key');
    const marker = unique('malformed-write-idem');
    const body = writeBody([{
      clientItemId: unique('malformed-write-client'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]);
    const spy = jest.spyOn(service, 'writeRecords');
    spy.mockResolvedValueOnce([{
      node: { id: '', type: 'episode', kind: 'observation' },
      vectorIndexed: true,
    }]);
    try {
      const first = await post(capability('/write'), body, { token, headers: { 'idempotency-key': key } });
      expect(first.status).toBe(200);
      expect(first.body.data.results[0].id).toBe('');
      const retry = await post(capability('/write'), body, { token, headers: { 'idempotency-key': key } });
      expect(retry.body.data.replayed).toBe(false);
      expect(retry.body.data.results[0].id).not.toBe('');
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('内容重复 / clientItemId 重复 → duplicate，不写第二条', async () => {
    const marker = unique('dup-content');
    const item = {
      clientItemId: unique('dup_client'),
      domain: 'default',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    };
    const first = await writeOne(item);
    const second = await writeOne(item);
    expect(second.body.data.created).toBe(0);
    expect(second.body.data.duplicates).toBe(1);
    expect(second.body.data.results[0]).toMatchObject({
      status: 'duplicate',
      duplicate: true,
      id: first.body.data.results[0].id,
    });

    const clientDup = await writeOne({
      clientItemId: item.clientItemId,
      domain: 'default',
      kind: 'observation',
      content: { content: unique('different-content-same-client') },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    expect(clientDup.body.data.results[0]).toMatchObject({
      status: 'duplicate',
      id: first.body.data.results[0].id,
    });

    // 同内容但显式 validFrom 不同 → 不是重复；同 validFrom → 重复。
    const versionedMarker = unique('versioned-content');
    const versionedBase = {
      domain: 'default',
      kind: 'observation',
      content: { content: versionedMarker },
      provenance: { source: 'runtime' },
    };
    const early = await writeOne({ ...versionedBase, validFrom: 1_000 });
    const later = await writeOne({ ...versionedBase, validFrom: 2_000 });
    expect(later.body.data.results[0].status).toBe('created');
    expect(later.body.data.results[0].id).not.toBe(early.body.data.results[0].id);
    const same = await writeOne({ ...versionedBase, validFrom: 1_000 });
    expect(same.body.data.results[0]).toMatchObject({
      status: 'duplicate',
      id: early.body.data.results[0].id,
    });
  });

  it('批量含非法项 → 422，且零写入（校验原子）', async () => {
    const marker = unique('atomic-must-not-exist');
    const res = await post(capability('/write'), writeBody([
      {
        domain: 'agent:opencode',
        kind: 'observation',
        content: { content: marker },
        provenance: { source: 'runtime' },
      },
      {
        domain: 'agent:opencode',
        kind: 'fact',
        content: { subject: 'x', predicate: 'y' },
      },
    ]), { token });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.details.index).toBe(1);
    const found = await post(capability('/query'), {
      actor: agent,
      query: marker,
      domains: ['agent:opencode'],
    }, { token });
    expect(found.body.data.records).toEqual([]);
  });

  it('批量落库单 batch 失败 → 整批零写、全部 failed；重试整批成功（无半写）', async () => {
    const markerA = unique('partial-a');
    const markerB = unique('partial-b');
    const originalCommit = app.storage.commitDurableBatch.bind(app.storage);
    let calls = 0;
    const commitSpy = jest.spyOn(app.storage, 'commitDurableBatch').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error('simulated create failure');
      return originalCommit(...args);
    });
    try {
      const res = await post(capability('/write'), writeBody([
        {
          domain: 'agent:opencode',
          kind: 'observation',
          content: { content: markerA },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        },
        {
          domain: 'agent:opencode',
          kind: 'observation',
          content: { content: markerB },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        },
      ]), { token });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ created: 0, failed: 2, partial: true });
      expect(res.body.data.results.map((entry) => entry.status)).toEqual(['failed', 'failed']);
      expect(calls).toBe(1);
      const queryA = await post(capability('/query'), {
        actor: agent,
        query: markerA,
        domains: ['agent:opencode'],
      }, { token });
      expect(queryA.body.data.records).toEqual([]);
      const queryB = await post(capability('/query'), {
        actor: agent,
        query: markerB,
        domains: ['agent:opencode'],
      }, { token });
      expect(queryB.body.data.records).toEqual([]);
      const retry = await post(capability('/write'), writeBody([
        {
          domain: 'agent:opencode',
          kind: 'observation',
          content: { content: markerA },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        },
        {
          domain: 'agent:opencode',
          kind: 'observation',
          content: { content: markerB },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        },
      ]), { token });
      expect(retry.body.data).toMatchObject({ created: 2, failed: 0, partial: false });
    } finally {
      commitSpy.mockRestore();
    }
  });

  it('owner 不一致 / 超量 / 非法域给出结构化错误，且不泄漏正文', async () => {
    const owner = await post(capability('/write'), writeBody([{
      domain: 'agent:opencode',
      ownerType: 'user',
      ownerId: 'u_x',
      kind: 'observation',
      content: { content: 'owner-mismatch-secret' },
    }]), { token });
    expect(owner.status).toBe(400);
    expect(owner.body.error.code).toBe('owner_mismatch');
    expect(owner.text).not.toContain('owner-mismatch-secret');

    const tooMany = await post(capability('/write'), writeBody(
      Array.from({ length: 101 }, (_, index) => ({
        domain: 'default',
        kind: 'observation',
        content: { content: `too-many-${index}` },
      })),
    ), { token });
    expect(tooMany.status).toBe(413);
    expect(tooMany.body.error.code).toBe('payload_too_large');

    const badDomain = await post(capability('/write'), writeBody([{
      domain: '__policy__',
      kind: 'observation',
      content: { content: 'x' },
    }]), { token });
    expect(badDomain.status).toBe(400);
    expect(badDomain.body.error.code).toBe('domain_invalid');

    const legacy = await post(capability('/write'), writeBody([{
      domain: 'default',
      kind: 'observation',
      content: { content: 'x' },
    }], { sync: 'cloud' }), { token });
    expect(legacy.status).toBe(400);
    expect(legacy.body.error.code).toBe('legacy_sync_unsupported');
  });
});

describe('幂等 in-flight 单飞', () => {
  function failureGate() {
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    let enteredResolve = () => {};
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    return { gate, release, entered, enter: enteredResolve };
  }

  it('并发同 key 同 batch 只执行一次；另一路等待同结果或重放，图内记录精确', async () => {
    const key = unique('idem-concurrent-key');
    const marker = unique('idem-concurrent-content');
    const body = writeBody([{
      clientItemId: unique('idem_concurrent_client'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]);
    const originalWriteRecords = service.writeRecords.bind(service);
    const gate = failureGate();
    let calls = 0;
    const spy = jest.spyOn(service, 'writeRecords').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) {
        gate.enter();
        await gate.gate;
      }
      return originalWriteRecords(...args);
    });
    try {
      const firstPending = post(capability('/write'), body, {
        token,
        headers: { 'idempotency-key': key },
      });
      const secondPending = post(capability('/write'), body, {
        token,
        headers: { 'idempotency-key': key },
      });
      await gate.entered;
      await new Promise((resolve) => setTimeout(resolve, 100));
      // 第一路仍被 gate 挡住时第二路不得开始第二次 execute。
      expect(calls).toBe(1);
      gate.release();
      const [first, second] = await Promise.all([firstPending, secondPending]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body.data).toMatchObject({ created: 1, duplicates: 0, failed: 0, partial: false });
      expect(second.body.data).toMatchObject({ created: 1, duplicates: 0, failed: 0, partial: false });
      expect(second.body.data.results[0].id).toBe(first.body.data.results[0].id);
      expect([false, true]).toContain(second.body.data.replayed);
      expect(calls).toBe(1);
      const records = (await app.storage.listNodes({ namespace: 'agent:opencode' }))
        .filter((node) => node.content?.content === marker);
      expect(records).toHaveLength(1);
    } finally {
      gate.release();
      spy.mockRestore();
    }
  });

  it('并发同 key 不同 body 立即 409，不执行第二路', async () => {
    const key = unique('idem-conflict-key');
    const firstBody = writeBody([{
      clientItemId: unique('idem_conflict_first'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('idem-conflict-first') },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]);
    const secondBody = writeBody([{
      clientItemId: unique('idem_conflict_second'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('idem-conflict-second') },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]);
    const originalWriteRecords = service.writeRecords.bind(service);
    const gate = failureGate();
    let calls = 0;
    const spy = jest.spyOn(service, 'writeRecords').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) {
        gate.enter();
        await gate.gate;
      }
      return originalWriteRecords(...args);
    });
    try {
      const firstPending = post(capability('/write'), firstBody, {
        token,
        headers: { 'idempotency-key': key },
      });
      await gate.entered;
      // AB：LCK-4 串行化请求；第二路在锁外等待，首路释放后按已提交 receipt 判定 409，不执行第二路。
      const conflictPending = post(capability('/write'), secondBody, {
        token,
        headers: { 'idempotency-key': key },
      });
      gate.release();
      const [first, conflict] = await Promise.all([firstPending, conflictPending]);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('idempotency_conflict');
      expect(first.status).toBe(200);
      expect(first.body.data.created).toBe(1);
      expect(calls).toBe(1);
    } finally {
      gate.release();
      spy.mockRestore();
    }
  });

  it('execute 抛错后清理 in-flight，后续同 key 请求可重试', async () => {
    const created = await writeOne({
      clientItemId: unique('idem_throw_client'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('idem-throw-record') },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const id = created.body.data.results[0].id;
    const key = unique('idem-throw-key');
    const body = { actor: agent, ids: [id] };
    const originalCommit = app.storage.commitInternalObject.bind(app.storage);
    let calls = 0;
    const spy = jest.spyOn(app.storage, 'commitInternalObject').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error('synthetic execute failure');
      return originalCommit(...args);
    });
    try {
      const first = await post(capability('/delete'), body, {
        token,
        headers: { 'idempotency-key': key },
      });
      expect(first.status).toBe(500);
      expect(first.body.error.code).toBe('internal');
      expect(calls).toBe(1);

      const retry = await post(capability('/delete'), body, {
        token,
        headers: { 'idempotency-key': key },
      });
      expect(retry.status).toBe(200);
      expect(retry.body.data.deleted).toContain(id);
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('partial/failed 不缓存，但并发同 key 只执行一次；完成后可重试', async () => {
    const key = unique('idem-partial-key');
    const marker = unique('idem-partial-content');
    const body = writeBody([{
      clientItemId: unique('idem_partial_client'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]);
    const originalWriteRecords = service.writeRecords.bind(service);
    const gate = failureGate();
    let calls = 0;
    const spy = jest.spyOn(service, 'writeRecords').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) {
        gate.enter();
        await gate.gate;
        throw new Error('synthetic item failure');
      }
      return originalWriteRecords(...args);
    });
    try {
      const firstPending = post(capability('/write'), body, {
        token,
        headers: { 'idempotency-key': key },
      });
      const secondPending = post(capability('/write'), body, {
        token,
        headers: { 'idempotency-key': key },
      });
      await gate.entered;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(calls).toBe(1);
      gate.release();
      const [first, second] = await Promise.all([firstPending, secondPending]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body.data).toMatchObject({ created: 0, duplicates: 0, failed: 1, partial: true });
      expect(first.body.data.results[0].status).toBe('failed');
      expect(first.body.data.replayed).toBe(false);
      // AB：partial/failed 不入幂等缓存；第二路在 LCK-4 释放后重新执行并成功。
      expect(second.body.data).toMatchObject({ created: 1, duplicates: 0, failed: 0, partial: false });
      expect(calls).toBe(2);

      // 成功后同键重试命中缓存，零新写。
      const retry = await post(capability('/write'), body, {
        token,
        headers: { 'idempotency-key': key },
      });
      expect(retry.status).toBe(200);
      expect(retry.body.data).toMatchObject({ created: 1, duplicates: 0, failed: 0, partial: false });
      expect(retry.body.data.replayed).toBe(true);
      expect(calls).toBe(2);
      const records = (await app.storage.listNodes({ namespace: 'agent:opencode' }))
        .filter((node) => node.content?.content === marker);
      expect(records).toHaveLength(1);
    } finally {
      gate.release();
      spy.mockRestore();
    }
  });

  it('同一幂等键不同 route 不互相重放', async () => {
    const created = await writeOne({
      clientItemId: unique('idem_route_client'),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('idem-route-record') },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const id = created.body.data.results[0].id;
    const key = unique('idem-route-key');
    const body = { actor: agent, ids: [id] };
    const deleted = await post(capability('/delete'), body, {
      token,
      headers: { 'idempotency-key': key },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toContain(id);

    const archived = await post(capability('/archive'), body, {
      token,
      headers: { 'idempotency-key': key },
    });
    expect(archived.status).toBe(200);
    expect(archived.body.data.replayed).toBe(false);
    expect(archived.body.data).toHaveProperty('archived');
    expect(archived.body.data).not.toHaveProperty('deleted');
  });
});

describe('统一 MemoryRecord 写路径', () => {
  const publicWrite = TOOL_SPECS.find((spec) => spec.name === 'memory_write');

  async function writeViaPublic(items) {
    expect(publicWrite).toBeDefined();
    const result = await publicWrite.handler(service, { items });
    expect(result.isError).toBeUndefined();
    return result.structuredContent.stored;
  }

  async function nodeCreatedEvent(id) {
    const events = await app.eventLog.listEvents();
    return events.find((event) => event.type === 'node_created' && event.data?.node?.id === id);
  }

  it('同一 observation：公共 memory_write 与 capability /write 跨路径 NOOP，落为 episode(observation)', async () => {
    const marker = unique('parity-observation');
    const tags = ['parity-observation-tag'];
    const publicStored = await writeViaPublic([{
      type: 'observation',
      content: marker,
      metadata: { tags, namespace: 'default' },
    }]);
    const capabilityWrite = await writeOne({
      domain: 'default',
      kind: 'observation',
      content: { content: marker },
      tags,
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const capabilityResult = capabilityWrite.body.data.results[0];

    expect(publicStored[0]).toMatchObject({ type: 'observation' });
    // core contentHash 与 capability 完全一致：capability 写同样内容命中公共写入。
    expect(capabilityResult).toMatchObject({
      status: 'duplicate',
      duplicate: true,
      id: publicStored[0].id,
      type: 'episode',
      kind: 'observation',
    });

    const publicNode = await app.graph.getNode(publicStored[0].id);
    const capabilityNode = await app.graph.getNode(capabilityResult.id);
    expect(capabilityNode?.id).toBe(publicNode?.id);
    for (const node of [publicNode]) {
      expect(node?.type).toBe('episode');
      expect(node?.content).toEqual({ episodeType: 'observation', content: marker });
      expect(node?.tags).toEqual(expect.arrayContaining(tags));
      expect(node?.namespace).toBe('default');
      expect(node?.metadata?.internal).toBeUndefined();
      expect(node?.deletedAt).toBeUndefined();
    }

    // 默认可见性：普通检索与 capability 语义查询都能召回（不需要 includeInternal）。
    const found = await service.search({ query: marker });
    expect(found.memories.map((memory) => memory.id)).toEqual([publicNode.id]);
    const capabilityQuery = await post(capability('/query'), {
      actor: agent,
      query: marker,
      types: ['observation'],
      domains: ['default'],
    }, { token });
    expect(capabilityQuery.status).toBe(200);
    expect(capabilityQuery.body.data.records.map((record) => record.id))
      .toEqual(expect.arrayContaining([publicNode.id]));
    expect(capabilityQuery.body.data.records.every((record) => record.kind === 'observation')).toBe(true);

    // 只产生一条记录/一条 node_created；NOOP 不新增节点或事件。
    const event = await nodeCreatedEvent(publicNode.id);
    expect(event).toBeDefined();
    expect(event.namespace).toBe('default');
    expect(event.author).toBe(app.deviceId);
    const createdEvents = (await app.eventLog.listEvents())
      .filter((entry) => entry.type === 'node_created'
        && entry.data?.node?.content?.content === marker);
    expect(createdEvents).toHaveLength(1);
  });

  it('legacy fact observation 仍可读，并与新 episode observation 按内容去重', async () => {
    const marker = unique('legacy-observation');
    const legacy = await app.graph.createNode('fact', { content: marker }, undefined, { namespace: 'default' });
    const contentHash = `sha256:${createHash('sha256')
      .update(JSON.stringify({ content: { content: marker }, kind: 'observation' }))
      .digest('hex')}`;
    await app.graph.updateNode(legacy.id, {
      metadata: { kind: 'observation', contentHash },
    });

    const query = await post(capability('/query'), {
      actor: agent,
      query: marker,
      types: ['observation'],
      domains: ['default'],
    }, { token });
    expect(query.status).toBe(200);
    expect(query.body.data.records.map((record) => record.id)).toContain(legacy.id);
    expect(query.body.data.records.find((record) => record.id === legacy.id)).toMatchObject({
      type: 'fact',
      kind: 'observation',
      text: marker,
    });

    const res = await writeOne({
      domain: 'default',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    expect(res.body.data.created).toBe(0);
    expect(res.body.data.duplicates).toBe(1);
    expect(res.body.data.results[0]).toMatchObject({ status: 'duplicate', id: legacy.id });
  });

  it('同一 preference：公共工具与 capability 跨路径 NOOP，fact + preference 标签、同一三元组', async () => {
    const value = unique('parity-preference');
    const tags = ['parity-preference-tag'];
    const publicStored = await writeViaPublic([{
      type: 'preference',
      content: value,
      metadata: { preferenceType: 'theme', tags, namespace: 'default' },
    }]);
    const capability = await writeOne({
      domain: 'default',
      kind: 'preference',
      content: { entity: 'user', preferenceType: 'theme', value },
      tags,
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const capabilityResult = capability.body.data.results[0];

    expect(publicStored[0].type).toBe('preference');
    expect(capabilityResult).toMatchObject({
      status: 'duplicate',
      duplicate: true,
      id: publicStored[0].id,
      type: 'fact',
      kind: 'preference',
    });
    const publicNode = await app.graph.getNode(publicStored[0].id);
    expect(publicNode?.type).toBe('fact');
    expect(publicNode?.content).toMatchObject({ subject: 'user', predicate: 'theme', object: value });
    expect(publicNode?.tags).toEqual(expect.arrayContaining(['preference', ...tags]));
    expect(publicNode?.namespace).toBe('default');
    expect(publicNode?.metadata?.internal).toBeUndefined();

    const preferences = await service.query({
      types: ['preference'],
      filters: { namespace: 'default' },
    });
    expect(preferences.memories.map((memory) => memory.id))
      .toEqual(expect.arrayContaining([publicNode.id]));
    expect(preferences.memories.filter((memory) => memory.content.includes(value))).toHaveLength(1);
  });

  it('fact 结构化字段保留；公共 fact 仍是 userId/note/content 形状', async () => {
    const object = unique('parity-fact');
    const capability = await writeOne({
      domain: 'default',
      kind: 'fact',
      content: {
        subject: 'service',
        predicate: 'port',
        object,
        confidence: 0.66,
        source: 'host-doc',
      },
      tags: ['parity-fact-tag'],
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const capabilityNode = await app.graph.getNode(capability.body.data.results[0].id);
    expect(capabilityNode.type).toBe('fact');
    expect(capabilityNode.content).toEqual({
      subject: 'service',
      predicate: 'port',
      object,
      confidence: 0.66,
      source: 'host-doc',
    });
    expect(capabilityNode.tags).toContain('parity-fact-tag');

    const publicMarker = unique('parity-public-fact');
    const publicStored = await writeViaPublic([{
      type: 'fact',
      content: publicMarker,
      metadata: { namespace: 'default' },
    }]);
    const publicNode = await app.graph.getNode(publicStored[0].id);
    expect(publicNode.type).toBe('fact');
    expect(publicNode.content).toMatchObject({ subject: 'user', predicate: 'note', object: publicMarker });
  });

  it('capability entity 原样保留 properties.aliases/entityKey 并可查询读回；public memory_write 不开放 entity', async () => {
    const marker = unique('Acme-Entity');
    const properties = {
      aliases: ['  ＡＣＭＥ   Corp  ', marker],
      entityKey: '「 ＡＣＭＥ   HQ 」',
    };
    const res = await writeOne({
      domain: 'default',
      kind: 'entity',
      content: { entityType: 'organization', name: marker, properties },
      provenance: { source: 'runtime', extractor: 'host' },
    });
    const id = res.body.data.results[0].id;
    const node = await app.graph.getNode(id);
    expect(node.content).toEqual({
      entityType: 'organization',
      name: marker,
      properties,
    });
    expect(node.content.aliases).toBeUndefined();
    expect(node.content.entityKey).toBeUndefined();
    expect(node.metadata.mergedInto).toBeUndefined();
    expect(node.metadata.lifecycleState).toBeUndefined();

    const eventCount = (await app.eventLog.listEvents()).length;
    const edgeCount = (await app.graph.listEdges()).length;
    const query = await post(capability('/query'), {
      actor: agent,
      query: marker,
      types: ['entity'],
      domains: ['default'],
    }, { token });
    expect(query.status).toBe(200);
    const record = query.body.data.records.find((entry) => entry.id === id);
    expect(record.content).toEqual(node.content);
    expect(record.content.properties).toEqual(properties);
    expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
    expect((await app.graph.listEdges())).toHaveLength(edgeCount);

    expect(publicWrite.inputSchema.safeParse({
      items: [{ type: 'entity', content: marker }],
    }).success).toBe(false);
  });

  it('entity contentHash 按原始 properties 幂等；不同 alias 按现有行为产生不同 hash', async () => {
    const marker = unique('Acme-Hash');
    const properties = {
      aliases: ['  ＡＣＭＥ   Corp  ', marker],
      entityKey: '「 ＡＣＭＥ   HQ 」',
    };
    const item = {
      domain: 'default',
      kind: 'entity',
      content: { entityType: 'organization', name: marker, properties },
      provenance: { source: 'runtime', extractor: 'host' },
    };
    const first = await writeOne(item);
    const firstId = first.body.data.results[0].id;
    const firstNode = await app.graph.getNode(firstId);
    const eventCount = (await app.eventLog.listEvents()).length;

    const duplicate = await writeOne(item);
    expect(duplicate.body.data).toMatchObject({ created: 0, duplicates: 1, failed: 0 });
    expect(duplicate.body.data.results[0]).toMatchObject({
      status: 'duplicate',
      duplicate: true,
      id: firstId,
    });
    expect((await app.eventLog.listEvents())).toHaveLength(eventCount);

    const changed = await writeOne({
      ...item,
      content: {
        ...item.content,
        properties: { ...properties, aliases: ['Different Alias'] },
      },
    });
    const changedId = changed.body.data.results[0].id;
    expect(changed.body.data.results[0].status).toBe('created');
    expect(changedId).not.toBe(firstId);
    const changedNode = await app.graph.getNode(changedId);
    expect(changedNode.metadata.contentHash).not.toBe(firstNode.metadata.contentHash);
    expect(changedNode.content.properties.aliases).toEqual(['Different Alias']);
  });

  it('relatedTo 统一由写入服务处理；内部对象与缺失目标不建边', async () => {
    const targetMarker = unique('related-target');
    const targetStored = await writeViaPublic([{
      type: 'fact',
      content: targetMarker,
      metadata: { namespace: 'default' },
    }]);
    const targetId = targetStored[0].id;
    const internal = await app.graph.createNode('compact', { summary: unique('related-internal') }, undefined, {
      namespace: 'default',
    });
    await app.graph.updateNode(internal.id, {
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    });
    const missingId = '01JDOESNOTEXIST0000000000000';

    const res = await writeOne({
      domain: 'default',
      kind: 'observation',
      content: { content: unique('related-source') },
      relatedTo: [targetId, internal.id, missingId],
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const id = res.body.data.results[0].id;
    const edges = await app.graph.listEdges({ source: id });
    expect(edges.map((edge) => edge.target)).toEqual([targetId]);
    expect(res.body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'related_to_skipped', id: internal.id }),
      expect.objectContaining({ code: 'related_to_skipped', id: missingId }),
    ]));
    expect(await app.graph.listEdges({ source: targetId })).toEqual([]);
    expect(await app.graph.listEdges({ target: internal.id })).toEqual([]);
  });
});

describe('写权限矩阵', () => {
  const item = (domain, extra = {}) => ({
    domain,
    kind: 'observation',
    content: { content: unique(`perm-${domain}`) },
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  });

  it('Agent 只能写自己的 agent 域；其他 Agent / system 被拒绝', async () => {
    const other = await post(capability('/write'), writeBody([item('agent:hermes')]), { token });
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('domain_write_forbidden');
    expect(other.body.error.details.allowedDomain).toBe('agent:opencode');

    const system = await post(capability('/write'), writeBody([item('system')]), { token });
    expect(system.status).toBe(403);
    expect(system.body.error.code).toBe('domain_write_forbidden');

    const own = await post(capability('/write'), writeBody([item('agent:opencode')]), { token });
    expect(own.status).toBe(200);
    expect(own.body.data.results[0].ownerType).toBe('agent');
  });

  it('task 域需要参与者且 threadId 匹配', async () => {
    const ok = await post(capability('/write'), writeBody([
      item('task:th_permission', { provenance: { source: 'runtime', threadId: 'th_permission' } }),
    ]), { token });
    expect(ok.status).toBe(200);
    expect(ok.body.data.results[0].domain).toBe('task:th_permission');

    const mismatch = await post(capability('/write'), writeBody([
      item('task:th_permission', { provenance: { source: 'runtime', threadId: 'th_other' } }),
    ]), { token });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error.code).toBe('domain_write_forbidden');

    const viaRequest = await post(capability('/write'), {
      actor: agent,
      threadId: 'th_permission',
      items: [item('task:th_permission')],
    }, { token });
    expect(viaRequest.status).toBe(200);
  });

  it('default / shared 对 Agent 开放', async () => {
    for (const domain of ['default', 'shared', 'notes']) {
      const res = await post(capability('/write'), writeBody([item(domain)]), { token });
      expect(res.status).toBe(200);
      expect(res.body.data.results[0]).toMatchObject({
        domain,
        ownerType: 'other',
        ownerId: domain,
      });
    }
  });

  it('user 域：Agent 必须 explicit + source；policy/none 拒绝；用户本人可直接写', async () => {
    const denied = await post(capability('/write'), writeBody([item('user')]), { token });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('domain_write_forbidden');
    expect(denied.body.error.details.allowedDomain).toBe('agent:opencode');

    const policy = await post(capability('/write'), writeBody([item('user', {
      provenance: { source: 'runtime', confirmation: 'policy' },
    })]), { token });
    expect(policy.status).toBe(403);

    const missingSource = await post(capability('/write'), writeBody([item('user', {
      provenance: { confirmation: 'explicit' },
    })]), { token });
    expect(missingSource.status).toBe(403);

    const confirmed = await post(capability('/write'), writeBody([item('user', {
      provenance: { source: 'runtime', extractor: 'host', confirmation: 'explicit' },
    })]), { token });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.results[0]).toMatchObject({ ownerType: 'user', ownerId: 'user' });

    const byUser = await post(capability('/write'), {
      actor: { type: 'user' },
      items: [item('user')],
    }, { token });
    expect(byUser.status).toBe(200);
    expect(byUser.body.data.results[0].ownerType).toBe('user');
  });

  it('user actor 可治理 agent:other / system；system actor 可写全部域', async () => {
    for (const domain of ['agent:hermes', 'system']) {
      const res = await post(capability('/write'), {
        actor: { type: 'user' },
        items: [item(domain)],
      }, { token });
      expect(res.status).toBe(200);
      expect(res.body.data.results[0].domain).toBe(domain);
    }
    for (const domain of ['user', 'agent:hermes', 'system']) {
      const res = await post(capability('/write'), {
        actor: { type: 'system' },
        items: [item(domain)],
      }, { token });
      expect(res.status).toBe(200);
      expect(res.body.data.results[0].domain).toBe(domain);
    }
  });
});

describe('POST /update', () => {
  async function createFact() {
    const res = await writeOne({
      clientItemId: unique('update_base'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: 'project', predicate: 'version', object: '0.2', confidence: 0.7 },
      tags: ['old'],
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    return res.body.data.results[0].id;
  }

  it('更新 content/tags/metadata；id/createdAt/domain/provenance 不变', async () => {
    const id = await createFact();
    const before = await app.graph.getNode(id);
    const res = await post(capability('/update'), {
      actor: agent,
      items: [{
        id,
        expectedUpdatedAt: before.updatedAt,
        patch: {
          content: { object: '0.3' },
          tags: ['new'],
          metadata: { userNote: 'corrected' },
        },
      }],
    }, { token });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ updated: 1, failed: 0, partial: false, replayed: false });
    const node = await app.graph.getNode(id);
    expect(node.id).toBe(id);
    expect(node.createdAt).toBe(before.createdAt);
    expect(node.namespace).toBe('agent:opencode');
    expect(node.content).toMatchObject({ subject: 'project', predicate: 'version', object: '0.3', confidence: 0.7 });
    expect(node.tags).toEqual(['new']);
    expect(node.metadata.userNote).toBe('corrected');
    expect(node.metadata.updatedBy).toMatchObject({ actorType: 'agent', actorId: 'opencode' });
    expect(node.metadata.provenance.writerId).toBe('opencode');

    // 更新后 contentHash 同步刷新：再写同样内容应视为 duplicate，而不是造第二条。
    const duplicate = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: 'project', predicate: 'version', object: '0.3', confidence: 0.7 },
      provenance: { source: 'runtime' },
    });
    expect(duplicate.body.data.results[0]).toMatchObject({ status: 'duplicate', id });
  });

  it('preference 更新兼容 entity/preferenceType/value 写入形状', async () => {
    const created = await writeOne({
      domain: 'agent:opencode',
      kind: 'preference',
      content: { entity: 'user', preferenceType: 'theme', value: 'dark' },
      provenance: { source: 'runtime' },
    });
    const id = created.body.data.results[0].id;
    const res = await post(capability('/update'), {
      actor: agent,
      items: [{ id, patch: { content: { value: 'light' } } }],
    }, { token });
    expect(res.status).toBe(200);
    const node = await app.graph.getNode(id);
    expect(node.content).toMatchObject({ subject: 'user', predicate: 'theme', object: 'light' });
    expect(node.tags).toContain('preference');
  });

  it('episode/observation 整体 content 不可变：/update content 直接 422；非正文元数据仍可更新', async () => {
    const marker = unique('update-observation');
    const created = await writeOne({
      domain: 'default',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const id = created.body.data.results[0].id;
    const updatedText = `${marker}-updated`;
    const res = await post(capability('/update'), {
      actor: { type: 'user' },
      items: [{ id, patch: { content: { content: updatedText } } }],
    }, { token });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('immutable_content');
    const node = await app.graph.getNode(id);
    expect(node.type).toBe('episode');
    expect(node.content).toEqual({ episodeType: 'observation', content: marker });
    expect(node.metadata.kind).toBe('observation');

    const metadataRes = await post(capability('/update'), {
      actor: { type: 'user' },
      items: [{ id, patch: { metadata: { note: 'governed-metadata' }, tags: ['governed-tag'] } }],
    }, { token });
    expect(metadataRes.status).toBe(200);
    const governed = await app.graph.getNode(id);
    expect(governed.content).toEqual({ episodeType: 'observation', content: marker });
    expect(governed.metadata.note).toBe('governed-metadata');
    expect(governed.tags).toEqual(expect.arrayContaining(['governed-tag']));

    const episode = await writeOne({
      domain: 'default',
      kind: 'episode',
      content: { episodeType: 'conversation', content: unique('immutable-episode') },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const episodeId = episode.body.data.results[0].id;
    const episodeUpdate = await post(capability('/update'), {
      actor: { type: 'user' },
      items: [{ id: episodeId, patch: { content: { content: 'rewritten' } } }],
    }, { token });
    expect(episodeUpdate.status).toBe(422);
    expect(episodeUpdate.body.error.code).toBe('immutable_content');
  });

  it('受保护字段与非法 patch 被拒绝（422），时间字段给出明确限制', async () => {
    const id = await createFact();
    for (const patch of [
      { metadata: { internal: true } },
      { metadata: { provenance: { source: 'host' } } },
      { metadata: { ownerType: 'user' } },
      { metadata: { archivedAt: 1 } },
      { domain: 'user' },
      { validFrom: 1 },
    ]) {
      const res = await post(capability('/update'), {
        actor: agent,
        items: [{ id, patch }],
      }, { token });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('validation_failed');
    }
    const after = await app.graph.getNode(id);
    expect(after.metadata.internal).toBeUndefined();
    expect(after.metadata.provenance.source).toBe('runtime');
  });

  it('旧 expectedUpdatedAt → 409 update_conflict；内部对象 → 404', async () => {
    const id = await createFact();
    const node = await app.graph.getNode(id);
    const conflict = await post(capability('/update'), {
      actor: agent,
      items: [{ id, expectedUpdatedAt: (node.updatedAt ?? 1) - 1, patch: { content: { object: 'x' } } }],
    }, { token });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('update_conflict');
    expect(conflict.body.error.details.currentUpdatedAt).toBe(node.updatedAt);

    const internal = await app.graph.createNode('compact', { summary: 'update-internal' }, undefined, { namespace: 'notes' });
    await app.graph.updateNode(internal.id, {
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    });
    const internalRes = await post(capability('/update'), {
      actor: { type: 'user' },
      items: [{ id: internal.id, patch: { content: { summary: 'x' } } }],
    }, { token });
    expect(internalRes.status).toBe(404);
    expect(internalRes.body.error.code).toBe('internal_object');
  });

  it('Agent 不能更新其他 Agent 或 user 域记录；user 可治理', async () => {
    const own = await createFact();
    const ok = await post(capability('/update'), {
      actor: agent,
      items: [{ id: own, patch: { content: { object: 'own-update' } } }],
    }, { token });
    expect(ok.status).toBe(200);

    const hermes = await post(capability('/write'), {
      actor: { type: 'agent', agentId: 'hermes' },
      items: [{
        domain: 'agent:hermes',
        kind: 'observation',
        content: { content: unique('hermes-update') },
        provenance: { source: 'runtime', extractor: 'heuristic' },
      }],
    }, { token });
    const hermesId = hermes.body.data.results[0].id;
    const denied = await post(capability('/update'), {
      actor: agent,
      items: [{ id: hermesId, patch: { content: { content: 'hijack' } } }],
    }, { token });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('forbidden_scope');

    const userRecord = await post(capability('/write'), {
      actor: { type: 'user' },
      items: [{
        domain: 'user',
        kind: 'observation',
        content: { content: unique('user-update') },
      }],
    }, { token });
    const userId = userRecord.body.data.results[0].id;
    const userDenied = await post(capability('/update'), {
      actor: agent,
      items: [{ id: userId, patch: { content: { content: 'hijack-user' } } }],
    }, { token });
    expect(userDenied.status).toBe(403);

    const governed = await post(capability('/update'), {
      actor: { type: 'user' },
      items: [{ id: hermesId, patch: { metadata: { note: 'governed' } } }],
    }, { token });
    expect(governed.status).toBe(200);
  });
});

describe('记录级修正（supersedes / validTo）', () => {
  async function createPortFact(object, extra = {}) {
    const subject = `project-${unique('port')}`;
    const res = await writeOne({
      clientItemId: unique('port_fact'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'localPort', object },
      provenance: { source: 'runtime', extractor: 'heuristic' },
      ...extra,
    });
    return { id: res.body.data.results[0].id, subject };
  }

  it('/write supersedes：旧 fact validTo=新 validFrom，保留内容/详情，默认 query 不再返回', async () => {
    const old = await createPortFact('7332');
    const detail = await post(capability('/detail'), {
      actor: agent,
      op: 'write',
      items: [{
        clientItemId: unique('port_detail'),
        domain: 'agent:opencode',
        detailKind: 'raw_chunk',
        threadId: 'th_supersede',
        recordIds: [old.id],
        role: 'user',
        text: '项目端口是 7332',
        retentionClass: 'conversation',
        expiresAt: 0,
        provenance: { source: 'runtime', extractor: 'heuristic' },
      }],
    }, { token });
    expect(detail.status).toBe(200);
    const detailId = detail.body.data.results[0].id;

    const clientItemId = unique('port_correction');
    const corrected = await post(capability('/write'), writeBody([{
      clientItemId,
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: old.subject, predicate: 'localPort', object: '7331' },
      supersedes: [old.id],
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]), { token });
    expect(corrected.status).toBe(200);
    expect(corrected.body.data.results[0]).toMatchObject({
      status: 'created',
      domain: 'agent:opencode',
      superseded: [old.id],
    });
    const newId = corrected.body.data.results[0].id;
    const oldNode = await app.graph.getNode(old.id);
    const newNode = await app.graph.getNode(newId);
    expect(oldNode.deletedAt).toBeUndefined();
    expect(oldNode.content).toMatchObject({ subject: old.subject, predicate: 'localPort', object: '7332' });
    expect(oldNode.validTo).toBe(newNode.validFrom);
    expect(oldNode.metadata.supersededBy).toBe(newId);
    expect(oldNode.metadata.supersededAt).toBeGreaterThan(0);
    expect(oldNode.metadata.lifecycleState).toBe('superseded');
    expect(oldNode.metadata.previousValidTo).toBeGreaterThan(oldNode.validTo);
    expect(oldNode.metadata.supersededReason).toBe('supersede');
    const edges = await app.graph.listEdges({ source: newId, target: old.id, relation: 'supersedes' });
    expect(edges).toHaveLength(1);

    const current = await post(capability('/query'), {
      actor: agent,
      query: '7332',
      domains: ['agent:opencode'],
    }, { token });
    expect(current.body.data.records.some((record) => record.id === old.id)).toBe(false);

    const history = await post(capability('/query'), {
      actor: agent,
      query: '7332',
      domains: ['agent:opencode'],
      includeHistory: true,
    }, { token });
    const historical = history.body.data.records.find((record) => record.id === old.id);
    expect(historical).toMatchObject({ validTo: newNode.validFrom, supersededBy: newId });
    expect(historical.content).toMatchObject({ object: '7332' });

    const detailAfter = await post(capability('/detail'), {
      actor: agent,
      op: 'get',
      id: detailId,
      includeText: true,
    }, { token });
    expect(detailAfter.status).toBe(200);
    expect(detailAfter.body.data.detail.text).toContain('7332');

    const newest = await post(capability('/query'), {
      actor: agent,
      query: '7331',
      domains: ['agent:opencode'],
    }, { token });
    expect(newest.body.data.records.some((record) => record.id === newId)).toBe(true);
  });

  it('supersedes 幂等：同一 clientItemId 重放返回 duplicate，旧 validTo 不回退/不重开', async () => {
    const old = await createPortFact('7332');
    const item = {
      clientItemId: unique('port_idempotent'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: old.subject, predicate: 'localPort', object: '7331' },
      supersedes: [old.id],
      provenance: { source: 'runtime', extractor: 'heuristic' },
    };
    const first = await post(capability('/write'), writeBody([item]), { token });
    expect(first.body.data.results[0].status).toBe('created');
    const oldAfterFirst = await app.graph.getNode(old.id);
    const replay = await post(capability('/write'), writeBody([item]), { token });
    expect(replay.status).toBe(200);
    expect(replay.body.data.results[0].status).toBe('duplicate');
    expect(replay.body.data.results[0].id).toBe(first.body.data.results[0].id);
    expect(replay.body.data.results[0].superseded).toEqual([old.id]);
    const oldAfterReplay = await app.graph.getNode(old.id);
    expect(oldAfterReplay.validTo).toBe(oldAfterFirst.validTo);
    expect(oldAfterReplay.deletedAt).toBeUndefined();
  });

  it('superseded / 过期 fact 再写同内容创建新 active；clientItemId 重放仍返回旧 id', async () => {
    // superseded：contentHash 不再索引旧记录，但 clientItemId 仍索引（重放语义）。
    const oldClient = unique('superseded_replay_old');
    const subject = `project-${unique('supersede-replay')}`;
    const oldWrite = await writeOne({
      clientItemId: oldClient,
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'localPort', object: '7442' },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    const oldId = oldWrite.body.data.results[0].id;
    const superseded = await post(capability('/write'), writeBody([{
      clientItemId: unique('superseded_new'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'localPort', object: '7441' },
      supersedes: [oldId],
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }]), { token });
    const newerId = superseded.body.data.results[0].id;

    const revived = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'localPort', object: '7442' },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    expect(revived.body.data.created).toBe(1);
    expect(revived.body.data.results[0].status).toBe('created');
    expect(revived.body.data.results[0].id).not.toBe(oldId);
    expect(revived.body.data.results[0].id).not.toBe(newerId);
    const revivedNode = await app.graph.getNode(revived.body.data.results[0].id);
    expect(revivedNode.metadata.lifecycleState).toBeUndefined();
    expect(revivedNode.validTo).toBe(9999999999999);

    // clientItemId replay：即使旧记录已 superseded，也返回旧 id。
    const replayOld = await writeOne({
      clientItemId: oldClient,
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'localPort', object: '7442' },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    });
    expect(replayOld.body.data.results[0].status).toBe('duplicate');
    expect(replayOld.body.data.results[0].id).toBe(oldId);

    // 过期 fact：hash 相同但 validTo<=now 不进入 contentHash 索引；新写入为 active。
    const expiredMarker = unique('expired-fact');
    const expired = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: expiredMarker, predicate: 'status', object: 'expired' },
      validFrom: 1_000,
      validTo: 2_000,
      provenance: { source: 'runtime' },
    });
    expect(expired.body.data.results[0].status).toBe('created');
    const active = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: expiredMarker, predicate: 'status', object: 'expired' },
      validFrom: 1_000,
      provenance: { source: 'runtime' },
    });
    expect(active.body.data.results[0].status).toBe('created');
    expect(active.body.data.results[0].id).not.toBe(expired.body.data.results[0].id);
    expect((await app.graph.getNode(active.body.data.results[0].id)).validTo).toBe(9999999999999);
    const activeReplay = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: expiredMarker, predicate: 'status', object: 'expired' },
      validFrom: 1_000,
      provenance: { source: 'runtime' },
    });
    expect(activeReplay.body.data.results[0]).toMatchObject({
      status: 'duplicate',
      id: active.body.data.results[0].id,
    });
  });

  it('sameReplay 必须按 contentHash：三元组相同但 hash 不同时 fail-closed', async () => {
    const first = await createPortFact('7662');
    const firstNode = await app.graph.getNode(first.id);
    const secondValidFrom = (firstNode?.validFrom ?? Date.now()) + 1;
    const second = await post(capability('/write'), writeBody([{
      clientItemId: unique('hash_replay_f2'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7661' },
      validFrom: secondValidFrom,
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(second.body.data.results[0].status).toBe('created');
    const secondId = second.body.data.results[0].id;

    const sameTripleDifferentHash = await post(capability('/write'), writeBody([{
      clientItemId: unique('hash_replay_f3'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7661' },
      validFrom: secondValidFrom + 1,
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(sameTripleDifferentHash.status).toBe(422);
    expect(sameTripleDifferentHash.body.error.details.supersedesCode).toBe('already_superseded');
    expect((await app.graph.getNode(first.id)).metadata.supersededBy).toBe(secondId);
    expect((await app.graph.listNodes({ namespace: 'agent:opencode' }))
      .filter((node) => node.validFrom === secondValidFrom + 1
        && node.content?.subject === first.subject
        && node.content?.object === '7661'))
      .toHaveLength(0);
  });

  it('legacy superseded（无 lifecycleState、validTo 开放）不被同内容 NOOP 复用', async () => {
    const subject = `project-${unique('legacy-superseded')}`;
    const old = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'localPort', object: '7772' },
      provenance: { source: 'runtime' },
    });
    const oldId = old.body.data.results[0].id;
    const oldNode = await app.graph.getNode(oldId);
    await app.graph.updateNode(oldId, {
      metadata: {
        ...(oldNode.metadata ?? {}),
        supersededBy: unique('legacy-new-id'),
        supersededAt: Date.now(),
      },
    });
    expect((await app.graph.getNode(oldId)).metadata.lifecycleState).toBeUndefined();
    expect((await app.graph.getNode(oldId)).validTo).toBe(9999999999999);

    const fresh = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'localPort', object: '7772' },
      provenance: { source: 'runtime' },
    });
    expect(fresh.body.data.results[0].status).toBe('created');
    expect(fresh.body.data.results[0].id).not.toBe(oldId);
  });

  it('sameReplay fail-closed：replacement retired/superseded/expired 时不能走 hash 重放', async () => {
    const first = await createPortFact('7912');
    const second = await post(capability('/write'), writeBody([{
      clientItemId: unique('inactive_f2'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7911' },
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    const secondId = second.body.data.results[0].id;
    await withLegacyPermit(service, (permit) => service.retireRecords([secondId], { ...({ now: Date.now(), reason: 'retired replacement' }), permit }));

    const retiredReplay = await post(capability('/write'), writeBody([{
      clientItemId: unique('inactive_f3_retired'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7911' },
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(retiredReplay.status).toBe(422);
    expect(retiredReplay.body.error.details.supersedesCode).toBe('already_superseded');
    expect((await app.graph.getNode(first.id)).metadata.supersededBy).toBe(secondId);

    const first2 = await createPortFact('7922');
    const second2 = await post(capability('/write'), writeBody([{
      clientItemId: unique('inactive2_f2'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first2.subject, predicate: 'localPort', object: '7921' },
      supersedes: [first2.id],
      provenance: { source: 'runtime' },
    }]), { token });
    const second2Id = second2.body.data.results[0].id;
    const third2 = await post(capability('/write'), writeBody([{
      clientItemId: unique('inactive2_f3'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first2.subject, predicate: 'localPort', object: '7920' },
      supersedes: [second2Id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(third2.body.data.results[0].status).toBe('created');

    const supersededReplay = await post(capability('/write'), writeBody([{
      clientItemId: unique('inactive2_replay'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first2.subject, predicate: 'localPort', object: '7921' },
      supersedes: [first2.id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(supersededReplay.status).toBe(422);
    expect(supersededReplay.body.error.details.supersedesCode).toBe('already_superseded');
    expect((await app.graph.getNode(first2.id)).metadata.supersededBy).toBe(second2Id);

    const base = Date.now() - 20_000;
    const expiredSubject = `project-${unique('expired')}`;
    const expiredTarget = await writeOne({
      clientItemId: unique('expired_target'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: expiredSubject, predicate: 'localPort', object: '7932' },
      validFrom: base,
      provenance: { source: 'runtime' },
    });
    const expiredTargetId = expiredTarget.body.data.results[0].id;
    const expiredReplacement = await writeOne({
      clientItemId: unique('expired_replacement'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: expiredSubject, predicate: 'localPort', object: '7931' },
      validFrom: base + 1_000,
      validTo: base + 2_000,
      provenance: { source: 'runtime' },
    });
    const expiredReplacementId = expiredReplacement.body.data.results[0].id;
    expect((await app.graph.getNode(expiredReplacementId)).validTo).toBe(base + 2_000);
    const expiredTargetNode = await app.graph.getNode(expiredTargetId);
    await app.graph.updateNode(expiredTargetId, {
      metadata: {
        ...(expiredTargetNode.metadata ?? {}),
        supersededBy: expiredReplacementId,
        supersededAt: Date.now(),
      },
    });
    const expiredReplay = await post(capability('/write'), writeBody([{
      clientItemId: unique('expired_replay'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: expiredSubject, predicate: 'localPort', object: '7931' },
      validFrom: base + 1_000,
      supersedes: [expiredTargetId],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(expiredReplay.status).toBe(422);
    expect(expiredReplay.body.error.details.supersedesCode).toBe('already_superseded');
  });

  it('sameReplay clientItemId 路径也拒绝 deleted/internal replacement', async () => {
    const first = await createPortFact('7942');
    const deletedClientId = unique('deleted_replacement_client');
    const second = await post(capability('/write'), writeBody([{
      clientItemId: deletedClientId,
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7941' },
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(second.body.data.results[0].status).toBe('created');
    const secondId = second.body.data.results[0].id;
    await withLegacyPermit(service, (permit) => service.delete([secondId], { permit }));

    const deletedReplay = await post(capability('/write'), writeBody([{
      clientItemId: deletedClientId,
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7941' },
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    // PR-3b DeletionLedger guard takes precedence: replaying the deleted origin is 409.
    expect(deletedReplay.status).toBe(409);
    expect(deletedReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect((await app.graph.getNode(first.id)).metadata.supersededBy).toBe(secondId);

    const firstInternal = await createPortFact('7952');
    const internalClientId = unique('internal_replacement_client');
    const internal = await app.graph.createNode('fact', {
      subject: firstInternal.subject,
      predicate: 'localPort',
      object: '7951',
    }, undefined, {
      namespace: 'agent:opencode',
      metadata: { internal: true, clientItemId: internalClientId, kind: 'fact' },
    });
    const firstInternalNode = await app.graph.getNode(firstInternal.id);
    await app.graph.updateNode(firstInternal.id, {
      metadata: {
        ...(firstInternalNode.metadata ?? {}),
        supersededBy: internal.id,
        supersededAt: Date.now(),
      },
    });

    const internalReplay = await post(capability('/write'), writeBody([{
      clientItemId: internalClientId,
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: firstInternal.subject, predicate: 'localPort', object: '7951' },
      supersedes: [firstInternal.id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(internalReplay.status).toBe(422);
    expect(internalReplay.body.error.details.supersedesCode).toBe('already_superseded');
    expect((await app.graph.getNode(firstInternal.id)).metadata.supersededBy).toBe(internal.id);
  });


  it('supersede 审计链：F1→F2 后 F3 不能覆盖 F1；F2→F3 正常', async () => {
    const first = await createPortFact('7552');
    const second = await post(capability('/write'), writeBody([{
      clientItemId: unique('chain_f2'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7551' },
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    const secondId = second.body.data.results[0].id;
    const firstAfterSecond = await app.graph.getNode(first.id);

    const hijack = await post(capability('/write'), writeBody([{
      clientItemId: unique('chain_f3_hijack'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7550' },
      supersedes: [first.id],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(hijack.status).toBe(422);
    expect(hijack.body.error.details.supersedesCode).toBe('already_superseded');
    const firstAfterHijack = await app.graph.getNode(first.id);
    expect(firstAfterHijack.validTo).toBe(firstAfterSecond.validTo);
    expect(firstAfterHijack.metadata.supersededBy).toBe(secondId);
    expect((await app.eventLog.listEvents()).filter((event) => event.type === 'node_created'
      && event.data?.node?.content?.object === '7550')).toHaveLength(0);

    const third = await post(capability('/write'), writeBody([{
      clientItemId: unique('chain_f3'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: first.subject, predicate: 'localPort', object: '7550' },
      supersedes: [secondId],
      provenance: { source: 'runtime' },
    }]), { token });
    expect(third.body.data.results[0].status).toBe('created');
    expect((await app.graph.getNode(secondId)).metadata.supersededBy).toBe(third.body.data.results[0].id);
    expect((await app.graph.getNode(first.id)).metadata.supersededBy).toBe(secondId);
  });

  it('并发同内容 /write：core 写锁保证只创建一条，另一个返回 duplicate', async () => {
    const marker = unique('concurrent-write');
    const item = {
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    };
    const [left, right] = await Promise.all([
      writeOne(item),
      writeOne(item),
    ]);
    const leftResult = left.body.data.results[0];
    const rightResult = right.body.data.results[0];
    expect([leftResult.status, rightResult.status].sort()).toEqual(['created', 'duplicate']);
    expect(leftResult.id).toBe(rightResult.id);
    const matches = (await app.graph.listNodes({ namespace: 'agent:opencode' }))
      .filter((node) => node.content?.content === marker);
    expect(matches).toHaveLength(1);
  });

  it('supersedes 结构化校验：跨域/内部对象/不同键/同值/无权限全部拒绝且不写新记录', async () => {
    const old = await createPortFact('7332');
    const base = {
      kind: 'fact',
      content: { subject: old.subject, predicate: 'localPort', object: '7331' },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    };
    const cross = await post(capability('/write'), writeBody([{
      ...base,
      clientItemId: unique('cross'),
      domain: 'default',
      supersedes: [old.id],
    }]), { token });
    expect(cross.status).toBe(422);
    expect(cross.body.error.details.supersedesCode).toBe('domain_mismatch');

    const internal = await app.graph.createNode('compact', { summary: 'internal' }, undefined, { namespace: 'agent:opencode' });
    await app.graph.updateNode(internal.id, {
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    });
    const internalRes = await post(capability('/write'), writeBody([{
      ...base,
      clientItemId: unique('internal'),
      domain: 'agent:opencode',
      supersedes: [internal.id],
    }]), { token });
    expect(internalRes.status).toBe(422);
    expect(internalRes.body.error.details.supersedesCode).toBe('internal_object');

    const keyMismatch = await post(capability('/write'), writeBody([{
      ...base,
      clientItemId: unique('key'),
      domain: 'agent:opencode',
      content: { subject: `${old.subject}-other`, predicate: 'localPort', object: '7331' },
      supersedes: [old.id],
    }]), { token });
    expect(keyMismatch.status).toBe(422);
    expect(keyMismatch.body.error.details.supersedesCode).toBe('key_mismatch');

    const sameObject = await post(capability('/write'), writeBody([{
      ...base,
      clientItemId: unique('same'),
      domain: 'agent:opencode',
      content: { subject: old.subject, predicate: 'localPort', object: '7332' },
      supersedes: [old.id],
    }]), { token });
    expect(sameObject.status).toBe(422);
    expect(sameObject.body.error.details.supersedesCode).toBe('same_object');

    const userOld = await post(capability('/write'), {
      actor: { type: 'agent', agentId: 'hermes' },
      items: [{
        clientItemId: unique('user_old'),
        domain: 'user',
        kind: 'fact',
        content: { subject: 'user', predicate: 'theme', object: 'dark' },
        provenance: { source: 'runtime', extractor: 'heuristic', confirmation: 'explicit' },
      }],
    }, { token });
    const forbidden = await post(capability('/write'), writeBody([{
      clientItemId: unique('forbidden'),
      domain: 'user',
      kind: 'fact',
      content: { subject: 'user', predicate: 'theme', object: 'light' },
      supersedes: [userOld.body.data.results[0].id],
      provenance: { source: 'runtime', extractor: 'heuristic', confirmation: 'explicit' },
    }]), { token });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('forbidden_scope');

    // 同一 Agent 在自己可写的 user 域写入的旧事实可以修正（writer/域/权限三者一致）。
    const ownUserOld = await post(capability('/write'), writeBody([{
      clientItemId: unique('own_user_old'),
      domain: 'user',
      kind: 'fact',
      content: { subject: 'user', predicate: 'editorTheme', object: 'dark' },
      provenance: { source: 'runtime', extractor: 'heuristic', confirmation: 'explicit' },
    }]), { token });
    const ownUserOldId = ownUserOld.body.data.results[0].id;
    const ownUserNew = await post(capability('/write'), writeBody([{
      clientItemId: unique('own_user_new'),
      domain: 'user',
      kind: 'fact',
      content: { subject: 'user', predicate: 'editorTheme', object: 'light' },
      supersedes: [ownUserOldId],
      provenance: { source: 'runtime', extractor: 'heuristic', confirmation: 'explicit' },
    }]), { token });
    expect(ownUserNew.status).toBe(200);
    expect(ownUserNew.body.data.results[0]).toMatchObject({ status: 'created', superseded: [ownUserOldId] });
    expect((await app.graph.getNode(ownUserOldId)).validTo).toBe(
      (await app.graph.getNode(ownUserNew.body.data.results[0].id)).validFrom,
    );

    const currentNode = await app.graph.getNode(old.id);
    expect(currentNode.validTo).toBe(9999999999999);
  });

  it('/update validTo：受控结束 fact；默认 query 排除，includeHistory 与管理面仍可见', async () => {
    const fact = await createPortFact('7332');
    const closedAt = Date.now();
    const res = await post(capability('/update'), {
      actor: agent,
      items: [{ id: fact.id, patch: { validTo: closedAt } }],
    }, { token });
    expect(res.status).toBe(200);
    expect(res.body.data.results[0]).toMatchObject({ status: 'updated', validTo: closedAt });
    const node = await app.graph.getNode(fact.id);
    expect(node.validTo).toBe(closedAt);
    expect(node.content.object).toBe('7332');
    const idempotent = await post(capability('/update'), {
      actor: agent,
      items: [{ id: fact.id, patch: { validTo: closedAt } }],
    }, { token });
    expect(idempotent.status).toBe(200);
    expect(idempotent.body.data.results[0]).toMatchObject({ status: 'updated', validTo: closedAt });

    const current = await post(capability('/query'), {
      actor: agent,
      query: '7332',
      domains: ['agent:opencode'],
    }, { token });
    expect(current.body.data.records.some((record) => record.id === fact.id)).toBe(false);
    const history = await post(capability('/query'), {
      actor: agent,
      query: '7332',
      domains: ['agent:opencode'],
      includeHistory: true,
    }, { token });
    expect(history.body.data.records.some((record) => record.id === fact.id)).toBe(true);

    const managed = await service.listRecords({ includeHistory: true, namespace: 'agent:opencode' });
    expect(managed.nodes.some((entry) => entry.id === fact.id)).toBe(true);
    const currentOnly = await service.listRecords({ includeHistory: false, namespace: 'agent:opencode' });
    expect(currentOnly.nodes.some((entry) => entry.id === fact.id)).toBe(false);

    const reopen = await post(capability('/update'), {
      actor: agent,
      items: [{ id: fact.id, patch: { validTo: Date.now() + 60_000 } }],
    }, { token });
    expect(reopen.status).toBe(409);
    expect(reopen.body.error.code).toBe('temporal_conflict');
  });
});

describe('POST /delete 与 /archive', () => {
  it('删除写墓碑；默认查询不再返回', async () => {
    const marker = unique('delete-me');
    const created = await writeOne({
      domain: 'default',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime' },
    });
    const id = created.body.data.results[0].id;
    const res = await post(capability('/delete'), {
      actor: { type: 'user' },
      ids: [id],
      reason: 'test',
    }, { token });
    expect(res.status).toBe(200);
    expect(res.body.data.deleted).toEqual([id]);
    expect(res.body.data.partial).toBe(false);
    expect((await app.graph.getNode(id)).deletedAt).toBeGreaterThan(0);
    const query = await post(capability('/query'), { actor: agent, query: marker }, { token });
    expect(query.body.data.records).toEqual([]);
  });

  it('归档/解除归档；归档默认不召回，includeArchived 可查', async () => {
    const marker = unique('archive-me');
    const created = await writeOne({
      domain: 'default',
      kind: 'observation',
      content: { content: marker },
      provenance: { source: 'runtime' },
    });
    const id = created.body.data.results[0].id;
    const archived = await post(capability('/archive'), {
      actor: { type: 'user' },
      ids: [id],
      archived: true,
    }, { token });
    expect(archived.status).toBe(200);
    expect(archived.body.data.archived).toEqual([id]);
    expect((await app.graph.getNode(id)).metadata.archivedAt).toBeGreaterThan(0);
    const hidden = await post(capability('/query'), { actor: agent, query: marker }, { token });
    expect(hidden.body.data.records).toEqual([]);
    const visible = await post(capability('/query'), {
      actor: agent,
      query: marker,
      includeArchived: true,
    }, { token });
    expect(visible.body.data.records.map((record) => record.id)).toContain(id);

    const unarchived = await post(capability('/archive'), {
      actor: { type: 'user' },
      ids: [id],
      archived: false,
    }, { token });
    expect(unarchived.body.data.unarchived).toEqual([id]);
    expect((await app.graph.getNode(id)).metadata.archivedAt).toBeUndefined();
  });

  it('内部对象不能经普通 delete/archive；Agent 治理权限受限', async () => {
    const internal = await app.graph.createNode('compact', { summary: 'internal-delete-test' }, undefined, { namespace: 'notes' });
    await app.graph.updateNode(internal.id, {
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    });
    const deleted = await post(capability('/delete'), {
      actor: { type: 'user' },
      ids: [internal.id],
    }, { token });
    expect(deleted.body.data.internal).toEqual([internal.id]);
    expect((await app.graph.getNode(internal.id)).deletedAt).toBeUndefined();
    const archived = await post(capability('/archive'), {
      actor: { type: 'user' },
      ids: [internal.id],
    }, { token });
    expect(archived.body.data.internal).toEqual([internal.id]);

    const own = await writeOne({
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('own-govern') },
      provenance: { source: 'runtime' },
    });
    const other = await post(capability('/write'), {
      actor: { type: 'agent', agentId: 'hermes' },
      items: [{
        domain: 'agent:hermes',
        kind: 'observation',
        content: { content: unique('other-govern') },
        provenance: { source: 'runtime' },
      }],
    }, { token });
    const result = await post(capability('/delete'), {
      actor: agent,
      ids: [own.body.data.results[0].id, other.body.data.results[0].id],
    }, { token });
    expect(result.status).toBe(200);
    expect(result.body.data.deleted).toEqual([own.body.data.results[0].id]);
    expect(result.body.data.forbidden).toEqual([other.body.data.results[0].id]);
    expect(result.body.data.partial).toBe(true);
  });
});

describe('POST /internal-object', () => {
  it('compact：同域 source、幂等、stale 计算、无内部边、受控删除', async () => {
    const first = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: 'project', predicate: 'dep', object: unique('compact-dep') },
      provenance: { source: 'runtime' },
    });
    const second = await writeOne({
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('compact-note') },
      provenance: { source: 'runtime' },
    });
    const sourceA = first.body.data.results[0].id;
    const sourceB = second.body.data.results[0].id;
    const body = {
      actor: agent,
      kind: 'compact',
      op: 'upsert',
      domain: 'agent:opencode',
      summary: 'weekly compaction',
      sourceIds: [sourceA, sourceB],
      strategy: 'summary',
      tokenCount: 12,
    };
    const res = await post(capability('/internal-object'), body, { token });
    expect(res.status).toBe(200);
    const object = res.body.data.object;
    expect(object).toMatchObject({
      type: 'compact',
      kind: 'compact',
      domain: 'agent:opencode',
      ownerType: 'agent',
      internal: true,
      stale: false,
      tokenCount: 12,
    });
    expect(object.sourceIds).toEqual([sourceA, sourceB]);
    expect(object.sourceHashes).toHaveLength(2);
    expect(object.sourceHashes.every((hash) => hash.startsWith('sha256:'))).toBe(true);
    expect(res.text).not.toContain(token);

    const node = await app.graph.getNode(object.id);
    expect(node.metadata.internal).toBe(true);
    expect(node.metadata.internalObject).toMatchObject({ schema: 1, kind: 'compact' });
    expect(node.metadata.runtime).toBeUndefined();
    expect((node.tags ?? []).some((tag) => tag.startsWith('mebular:runtime:'))).toBe(false);
    expect(await app.graph.listEdges({ source: object.id })).toEqual([]);
    expect(await app.graph.listEdges({ target: object.id })).toEqual([]);

    const again = await post(capability('/internal-object'), body, { token });
    expect(again.status).toBe(200);
    expect(again.body.data.object.id).toBe(object.id);

    const got = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'get',
      id: object.id,
    }, { token });
    expect(got.status).toBe(200);
    expect(got.body.data.object.id).toBe(object.id);

    const list = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'list',
      domains: ['agent:opencode'],
    }, { token });
    expect(list.body.data.objects.map((entry) => entry.id)).toContain(object.id);

    // 源记录更新后 stale=true。
    const updated = await post(capability('/update'), {
      actor: agent,
      items: [{ id: sourceA, patch: { content: { object: unique('compact-dep-v2') } } }],
    }, { token });
    expect(updated.status).toBe(200);
    const stale = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'get',
      id: object.id,
    }, { token });
    expect(stale.body.data.object.stale).toBe(true);

    const cross = await post(capability('/write'), {
      actor: { type: 'user' },
      items: [{
        domain: 'default',
        kind: 'observation',
        content: { content: unique('cross-domain-source') },
      }],
    }, { token });
    const crossRes = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'upsert',
      domain: 'agent:opencode',
      summary: 'cross',
      sourceIds: [cross.body.data.results[0].id],
    }, { token });
    expect(crossRes.status).toBe(400);
    expect(crossRes.body.error.code).toBe('domain_mismatch');

    const missing = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'upsert',
      domain: 'agent:opencode',
      summary: 'missing',
      sourceIds: ['01JDOESNOTEXIST0000000000000'],
    }, { token });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');

    const denied = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'delete',
      id: object.id,
    }, { token });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('forbidden_scope');

    const deleted = await post(capability('/internal-object'), {
      actor: { type: 'user' },
      kind: 'compact',
      op: 'delete',
      id: object.id,
    }, { token });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toBe(true);
    expect((await app.graph.getNode(object.id)).deletedAt).toBeGreaterThan(0);
  });

  it('compact：deferredSummary 恢复真实摘要/sourceHashes 一次写入，占位标题被拒绝', async () => {
    const subject = unique('deferred-subject');
    const observation = unique('deferred-observation');
    const sourceA = await writeOne({
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject, predicate: 'supports', object: unique('deferred-object') },
      provenance: { source: 'runtime' },
    });
    const sourceB = await writeOne({
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: observation },
      provenance: { source: 'runtime' },
    });
    const sourceIds = [sourceA.body.data.results[0].id, sourceB.body.data.results[0].id];

    const placeholder = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'upsert',
      domain: 'agent:opencode',
      summary: 'Compact · 2 records',
      sourceIds,
      strategy: 'summary',
    }, { token });
    expect(placeholder.status).toBe(422);
    expect(placeholder.body.error.code).toBe('compact_summary_placeholder');

    const deferred = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'upsert',
      domain: 'agent:opencode',
      sourceIds,
      strategy: 'summary',
      deferredSummary: true,
    }, { token });
    expect(deferred.status).toBe(200);
    const object = deferred.body.data.object;
    expect(object.summary).toContain(subject);
    expect(object.summary).toContain(observation);
    expect(object.summary).not.toBe('Compact · 2 records');
    expect(object.sourceHashes).toHaveLength(2);
    expect(object.sourceHashes.every((hash) => hash.startsWith('sha256:'))).toBe(true);

    const again = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'upsert',
      domain: 'agent:opencode',
      sourceIds,
      strategy: 'summary',
      deferredSummary: true,
    }, { token });
    expect(again.status).toBe(200);
    expect(again.body.data.object.id).toBe(object.id);
    const compacts = await app.graph.listNodes({ type: 'compact' });
    expect(compacts.filter((node) => node.id === object.id)).toHaveLength(1);
  });

  it('compact：deferredSummary 对 200 个 CJK 来源按 UTF-8 字节截断，不超过 64 KiB', async () => {
    const sourceIds = [];
    for (let batch = 0; batch < 2; batch += 1) {
      const items = Array.from({ length: 100 }, (_, index) => ({
        clientItemId: unique(`cjk-${batch}-${index}`),
        domain: 'agent:opencode',
        kind: 'observation',
        content: { content: `中文来源-${batch}-${index}-${'稳定性'.repeat(300)}` },
        provenance: { source: 'runtime', extractor: 'heuristic' },
      }));
      const written = await post(capability('/write'), writeBody(items), { token });
      expect(written.status).toBe(200);
      sourceIds.push(...written.body.data.results.map((result) => result.id));
    }
    expect(sourceIds).toHaveLength(200);

    const deferred = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'compact',
      op: 'upsert',
      domain: 'agent:opencode',
      sourceIds,
      strategy: 'summary',
      deferredSummary: true,
    }, { token });
    expect(deferred.status).toBe(200);
    const object = deferred.body.data.object;
    expect(object.sourceIds).toHaveLength(200);
    expect(object.sourceHashes).toHaveLength(200);
    expect(Buffer.byteLength(object.summary, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(object.summary).toContain('中文来源');
    expect(object.summary).toContain('…');
    expect(object.summary).not.toBe(`Compact · 200 records · episode:200`);
  });

  it('self_record：始终 agent 域、revision 冲突、其他 Agent 拒绝、无 sync 字段', async () => {
    const first = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'self_record',
      op: 'upsert',
      agentId: 'opencode',
      expectedRevision: 0,
      record: {
        displayName: 'OpenCode',
        goals: ['ship'],
        traits: ['careful'],
        preferences: { tone: 'direct' },
        capabilities: ['code'],
        boundaries: ['no secrets'],
      },
    }, { token });
    expect(first.status).toBe(200);
    const object = first.body.data.object;
    expect(object).toMatchObject({
      type: 'self_record',
      kind: 'self_record',
      domain: 'agent:opencode',
      ownerType: 'agent',
      ownerId: 'opencode',
      internal: true,
      agentId: 'opencode',
      revision: 1,
      content: { displayName: 'OpenCode' },
    });
    expect('sync' in object).toBe(false);

    const second = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'self_record',
      op: 'upsert',
      agentId: 'opencode',
      expectedRevision: 1,
      record: { displayName: 'OpenCode v2' },
    }, { token });
    expect(second.status).toBe(200);
    expect(second.body.data.object.revision).toBe(2);

    const conflict = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'self_record',
      op: 'upsert',
      agentId: 'opencode',
      expectedRevision: 1,
      record: { displayName: 'stale' },
    }, { token });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('revision_mismatch');
    expect(conflict.body.error.details.currentRevision).toBe(2);

    const got = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'self_record',
      op: 'get',
      agentId: 'opencode',
    }, { token });
    expect(got.status).toBe(200);
    expect(got.body.data.object.revision).toBe(2);

    const otherAgent = await post(capability('/internal-object'), {
      actor: { type: 'agent', agentId: 'hermes' },
      kind: 'self_record',
      op: 'upsert',
      agentId: 'opencode',
      record: { displayName: 'hijack' },
    }, { token });
    expect(otherAgent.status).toBe(403);
    expect(otherAgent.body.error.code).toBe('forbidden_scope');

    const wrongDomain = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'self_record',
      op: 'upsert',
      agentId: 'opencode',
      domain: 'default',
      record: { displayName: 'wrong-domain' },
    }, { token });
    expect(wrongDomain.status).toBe(400);
    expect(wrongDomain.body.error.code).toBe('domain_mismatch');

    const legacy = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'self_record',
      op: 'upsert',
      agentId: 'opencode',
      sync: 'local',
      record: { displayName: 'legacy' },
    }, { token });
    expect(legacy.status).toBe(400);
    expect(legacy.body.error.code).toBe('legacy_sync_unsupported');
  });

  it('context_checkpoint：task/default 域、revision、租约、跨 Agent 拒绝、删除', async () => {
    const first = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'task:th_ckpt',
      expectedRevision: 0,
      state: {
        schema: 2,
        contentMode: 'structured',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
        goal: 'test checkpoint',
        nextSteps: [{ id: 'n1', text: 'verify' }],
        references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
      },
      summary: 'step 1',
      leaseMs: 60_000,
    }, { token });
    expect(first.status).toBe(200);
    const object = first.body.data.object;
    expect(object).toMatchObject({
      type: 'context_checkpoint',
      kind: 'context_checkpoint',
      domain: 'task:th_ckpt',
      ownerType: 'other',
      ownerId: 'task:th_ckpt',
      internal: true,
      agentId: 'opencode',
      threadId: 'th_ckpt',
      revision: 1,
      state: {
        schema: 2,
        contentMode: 'structured',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
        goal: 'test checkpoint',
      },
      summary: 'step 1',
      contentMode: 'structured',
      structured: true,
      expiresAt: 0,
    });
    expect(object.lease.hostId).toMatch(/^h_[0-9a-f]{16}$/);
    expect('sync' in object).toBe(false);

    const second = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'task:th_ckpt',
      expectedRevision: 1,
      state: {
        schema: 2,
        contentMode: 'structured',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
        goal: 'test checkpoint 2',
        nextSteps: [{ id: 'n1', text: 'verify more' }],
      },
    }, { token });
    expect(second.status).toBe(200);
    expect(second.body.data.object.revision).toBe(2);

    const got = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'opencode',
      threadId: 'th_ckpt',
    }, { token });
    expect(got.status).toBe(200);
    expect(got.body.data.object.revision).toBe(2);

    const wrongDomain = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'user',
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
        summary: null,
      },
    }, { token });
    expect(wrongDomain.status).toBe(400);
    expect(wrongDomain.body.error.code).toBe('domain_mismatch');

    const wrongThread = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'task:th_other',
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_other', threadId: 'th_ckpt', fleetTaskId: null },
      },
    }, { token });
    expect(wrongThread.status).toBe(400);
    expect(wrongThread.body.error.code).toBe('domain_mismatch');

    const otherAgent = await post(capability('/internal-object'), {
      actor: { type: 'agent', agentId: 'hermes' },
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'task:th_ckpt',
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
      },
    }, { token });
    expect(otherAgent.status).toBe(403);

    const forced = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'task:th_ckpt',
      force: true,
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
      },
    }, { token });
    expect(forced.status).toBe(403);
    expect(forced.body.error.code).toBe('forbidden_scope');

    // 其他 host 持租约 → 409；user 可 force 抢占。
    const hostLease = await app.graph.createNode('context_checkpoint', {
      agentId: 'opencode',
      threadId: 'th_ckpt',
      revision: 5,
      state: { plan: ['leased'] },
      summary: null,
      recordIds: [],
      lease: { hostId: 'h_other', until: Date.now() + 60_000 },
      expiresAt: 0,
    }, undefined, { namespace: 'task:th_ckpt' });
    await app.graph.updateNode(hostLease.id, {
      metadata: {
        internal: true,
        internalObject: { schema: 1, kind: 'context_checkpoint', agentId: 'opencode', threadId: 'th_ckpt', revision: 5 },
      },
    });
    const leaseHeld = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'task:th_ckpt',
      expectedRevision: 5,
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
      },
    }, { token });
    expect(leaseHeld.status).toBe(409);
    expect(leaseHeld.body.error.code).toBe('checkpoint_lease_held');

    const forcedByUser = await post(capability('/internal-object'), {
      actor: { type: 'user' },
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt',
      domain: 'task:th_ckpt',
      expectedRevision: 5,
      force: true,
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_ckpt', threadId: 'th_ckpt', fleetTaskId: null },
        summary: 'forced',
      },
    }, { token });
    expect(forcedByUser.status).toBe(200);
    expect(forcedByUser.body.data.object.revision).toBe(6);

    const denied = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'delete',
      agentId: 'opencode',
      threadId: 'th_ckpt',
    }, { token });
    expect(denied.status).toBe(403);

    const deleted = await post(capability('/internal-object'), {
      actor: { type: 'user' },
      kind: 'context_checkpoint',
      op: 'delete',
      agentId: 'opencode',
      threadId: 'th_ckpt',
    }, { token });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toBe(true);
    expect(deleted.body.data.count).toBeGreaterThanOrEqual(3);
    const afterDelete = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'opencode',
      threadId: 'th_ckpt',
    }, { token });
    expect(afterDelete.body.data.object).toBeNull();
  });

  it('context_checkpoint schema 2：结构化字段、task 共享 revision、跨 Agent 读、summary_only 降级', async () => {
    const refRecord = await writeOne({
      domain: 'task:fleet_ckpt_2',
      kind: 'fact',
      content: { subject: unique('ckpt-ref'), predicate: 'supports', object: 'checkpoint references' },
      provenance: { source: 'runtime', threadId: 'fleet_ckpt_2' },
    });
    const refRecordId = refRecord.body.data.results[0].id;
    const refDetail = await post(capability('/detail'), {
      actor: agent,
      op: 'write',
      items: [{
        clientItemId: unique('ckpt_detail'),
        domain: 'task:fleet_ckpt_2',
        detailKind: 'raw_chunk',
        threadId: 'fleet_ckpt_2',
        recordIds: [refRecordId],
        role: 'user',
        text: 'checkpoint evidence detail',
        retentionClass: 'conversation',
        expiresAt: 0,
        provenance: { source: 'runtime', extractor: 'heuristic', threadId: 'fleet_ckpt_2' },
      }],
    }, { token });
    expect(refDetail.status).toBe(200);
    const refDetailId = refDetail.body.data.results[0].id;
    const taskState = (revisionText) => ({
      schema: 2,
      contentMode: 'structured',
      task: { key: 'task:fleet_ckpt_2', threadId: 'th_ckpt_2', fleetTaskId: 'fleet_ckpt_2' },
      goal: revisionText,
      constraints: [{ id: 'c1', text: '不新增公共工具', source: 'user' }],
      decisions: [{ id: 'd1', text: '复用图存储', reason: '不建第二套存储', at: 0, recordIds: [] }],
      progress: {
        done: [{ id: 'p1', text: '契约冻结', recordIds: [] }],
        doing: [{ id: 'p2', text: 'sidecar 写入' }],
        blocked: [{ id: 'p3', text: '等待资产', reason: '发布未闭环' }],
      },
      nextSteps: [{ id: 'n1', text: 'DSH 真实旅程', owner: 'dsh' }],
      files: [{ path: 'packages/mcp/src/memory-capability.mjs', role: 'write', status: 'in_progress' }],
      openQuestions: [{ id: 'q1', text: '详情跨域复制？', blocking: true }],
      references: { recordIds: [refRecordId], detailIds: [refDetailId], messageIds: ['m1'], fleetTaskId: 'fleet_ckpt_2', urls: [] },
    });
    const first = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_ckpt_2',
      domain: 'task:fleet_ckpt_2',
      expectedRevision: 0,
      state: taskState('跨设备任务'),
      summary: null,
      recordIds: [refRecordId],
      detailIds: [refDetailId],
    }, { token });
    expect(first.status).toBe(200);
    expect(first.body.data.object).toMatchObject({
      domain: 'task:fleet_ckpt_2',
      threadId: 'th_ckpt_2',
      revision: 1,
      schema: 2,
      contentMode: 'structured',
      structured: true,
      detailIds: [refDetailId],
    });
    expect(first.body.data.object.recordIds).toEqual([refRecordId]);
    expect(first.body.data.object.updatedBy.agentId).toBe('opencode');

    const hermesRead = await post(capability('/internal-object'), {
      actor: { type: 'agent', agentId: 'hermes' },
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'hermes',
      threadId: 'th_ckpt_2',
      domain: 'task:fleet_ckpt_2',
    }, { token });
    expect(hermesRead.status).toBe(200);
    expect(hermesRead.body.data.object).toMatchObject({ revision: 1, agentId: 'opencode' });

    const hermesWrite = await post(capability('/internal-object'), {
      actor: { type: 'agent', agentId: 'hermes' },
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'hermes',
      threadId: 'th_ckpt_2',
      domain: 'task:fleet_ckpt_2',
      expectedRevision: 1,
      state: taskState('Hermes 接续'),
    }, { token });
    expect(hermesWrite.status).toBe(200);
    expect(hermesWrite.body.data.object.revision).toBe(2);
    expect(hermesWrite.body.data.object.updatedBy.agentId).toBe('hermes');

    const summaryOnly = await post(capability('/internal-object'), {
      actor: { type: 'agent', agentId: 'opencode' },
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_summary_only',
      domain: 'task:th_summary_only',
      expectedRevision: 0,
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_summary_only', threadId: 'th_summary_only', fleetTaskId: null },
        goal: null,
        constraints: [],
        decisions: [],
        progress: { done: [], doing: [], blocked: [] },
        nextSteps: [],
        files: [],
        openQuestions: [],
        references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
      },
      summary: null,
    }, { token });
    expect(summaryOnly.status).toBe(200);
    expect(summaryOnly.body.data.object).toMatchObject({ contentMode: 'summary_only', structured: false, degraded: true });
    expect(summaryOnly.body.degraded).toBe(true);
    expect(summaryOnly.body.warnings).toContain('checkpoint_summary_only');
    expect(summaryOnly.body.warnings).toContain('summary_unavailable');

    const invalidSummaryOnly = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_bad_summary',
      domain: 'task:th_bad_summary',
      state: {
        schema: 2,
        contentMode: 'summary_only',
        task: { key: 'task:th_bad_summary', threadId: 'th_bad_summary', fleetTaskId: null },
        goal: '伪装结构化',
      },
      summary: 'only summary',
    }, { token });
    expect(invalidSummaryOnly.status).toBe(422);
    expect(invalidSummaryOnly.body.error.code).toBe('validation_failed');

    const oversizedGoal = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_big_goal',
      domain: 'task:th_big_goal',
      state: {
        schema: 2,
        contentMode: 'structured',
        task: { key: 'task:th_big_goal', threadId: 'th_big_goal', fleetTaskId: null },
        goal: 'x'.repeat(2049),
        nextSteps: [{ id: 'n1', text: 'next' }],
      },
    }, { token });
    expect(oversizedGoal.status).toBe(413);
    expect(oversizedGoal.body.error.code).toBe('payload_too_large');

    // Legacy schema 1 is readable but never promoted to structured.
    const legacyNode = await app.graph.createNode('context_checkpoint', {
      agentId: 'opencode',
      threadId: 'th_legacy_ckpt',
      revision: 1,
      state: { plan: ['old'] },
      summary: 'legacy summary',
      recordIds: [],
      lease: null,
      expiresAt: 0,
    }, undefined, { namespace: 'task:th_legacy_ckpt' });
    await app.graph.updateNode(legacyNode.id, {
      metadata: {
        internal: true,
        internalObject: { schema: 1, kind: 'context_checkpoint', agentId: 'opencode', threadId: 'th_legacy_ckpt', revision: 1 },
      },
    });
    const legacyRead = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'opencode',
      threadId: 'th_legacy_ckpt',
    }, { token });
    expect(legacyRead.status).toBe(200);
    expect(legacyRead.body.data.object).toMatchObject({
      schema: 1,
      contentMode: null,
      structured: false,
      legacy: true,
      summary: 'legacy summary',
    });
    expect(legacyRead.body.degraded).toBe(true);
  });

  it('context_checkpoint：引用必须存在、类型正确、存活、同域；拒绝悬空/跨域/墓碑', async () => {
    const refA = await writeOne({
      domain: 'task:th_refs',
      kind: 'fact',
      content: { subject: unique('ref-a'), predicate: 'is', object: 'live' },
      provenance: { source: 'runtime', threadId: 'th_refs' },
    });
    const recordA = refA.body.data.results[0].id;
    const detailA = await post(capability('/detail'), {
      actor: agent,
      op: 'write',
      items: [{
        clientItemId: unique('ref-detail'),
        domain: 'task:th_refs',
        detailKind: 'raw_chunk',
        threadId: 'th_refs',
        recordIds: [recordA],
        role: 'user',
        text: 'reference evidence',
        retentionClass: 'conversation',
        expiresAt: 0,
        provenance: { source: 'runtime', extractor: 'heuristic', threadId: 'th_refs' },
      }],
    }, { token });
    expect(detailA.status).toBe(200);
    const detailId = detailA.body.data.results[0].id;
    const refB = await writeOne({
      domain: 'default',
      kind: 'observation',
      content: { content: unique('ref-b') },
      provenance: { source: 'runtime' },
    });
    const recordB = refB.body.data.results[0].id;
    const agentRef = await writeOne({
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique('ref-agent') },
      provenance: { source: 'runtime' },
    });
    const recordAgent = agentRef.body.data.results[0].id;
    const stateFor = (recordIds, detailIds, extra = {}) => ({
      schema: 2,
      contentMode: 'structured',
      task: { key: 'task:th_refs', threadId: 'th_refs', fleetTaskId: null },
      goal: 'refs',
      constraints: [],
      decisions: [],
      progress: { done: [], doing: [], blocked: [] },
      nextSteps: [{ id: 'n1', text: 'next' }],
      files: [],
      openQuestions: [],
      references: { recordIds, detailIds, messageIds: [], fleetTaskId: null, urls: [] },
      ...extra,
    });
    const upsert = (recordIds, detailIds, extra = {}) => post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_refs',
      domain: 'task:th_refs',
      state: stateFor(recordIds, detailIds),
      recordIds,
      detailIds,
      ...extra,
    }, { token });

    const valid = await upsert([recordA], [detailId]);
    expect(valid.status).toBe(200);
    expect(valid.body.data.object.recordIds).toEqual([recordA]);
    expect(valid.body.data.object.detailIds).toEqual([detailId]);

    const missing = await upsert(['01JDOESNOTEXIST0000000000000'], []);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');

    const missingStateRef = await upsert([recordA], [], {
      state: stateFor([recordA], ['01JDOESNOTEXISTDETAIL000000']),
      recordIds: [],
      detailIds: [],
    });
    expect(missingStateRef.status).toBe(404);
    expect(missingStateRef.body.error.code).toBe('not_found');

    const wrongType = await upsert([detailId], []);
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error.code).toBe('invalid_reference_type');

    const crossDomain = await upsert([recordA, recordB], []);
    expect(crossDomain.status).toBe(400);
    expect(crossDomain.body.error.code).toBe('domain_mismatch');

    const agentRefOnly = await upsert([recordAgent], []);
    expect(agentRefOnly.status).toBe(400);
    expect(agentRefOnly.body.error.code).toBe('domain_mismatch');

    const defaultRefOnly = await upsert([recordB], []);
    expect(defaultRefOnly.status).toBe(400);
    expect(defaultRefOnly.body.error.code).toBe('domain_mismatch');

    const deleted = await post(capability('/delete'), {
      actor: { type: 'user' },
      ids: [recordA],
      reason: 'test tombstone reference',
    }, { token });
    expect(deleted.status).toBe(200);
    const tombstoned = await upsert([recordA], []);
    expect(tombstoned.status).toBe(404);
    expect(tombstoned.body.error.code).toBe('not_found');
  });

  it('context_checkpoint：显式 expiresAt 读取过滤、expiresAt=0 不过期、周期墓碑不删记录/详情', async () => {
    const makeRefs = async (threadId) => {
      const record = await writeOne({
        domain: `task:${threadId}`,
        kind: 'observation',
        content: { content: unique(`expiry-record-${threadId}`) },
        provenance: { source: 'runtime', threadId },
      });
      const recordId = record.body.data.results[0].id;
      const detail = await post(capability('/detail'), {
        actor: agent,
        op: 'write',
        items: [{
          clientItemId: unique(`expiry-detail-${threadId}`),
          domain: `task:${threadId}`,
          detailKind: 'raw_chunk',
          threadId,
          recordIds: [recordId],
          role: 'user',
          text: 'expiry evidence',
          retentionClass: 'conversation',
          expiresAt: 0,
          provenance: { source: 'runtime', extractor: 'heuristic', threadId },
        }],
      }, { token });
      return { recordId, detailId: detail.body.data.results[0].id };
    };
    const expiredRefs = await makeRefs('th_expired');
    const permanentRefs = await makeRefs('th_permanent');
    const state = (threadId, { recordId, detailId }) => ({
      schema: 2,
      contentMode: 'structured',
      task: { key: `task:${threadId}`, threadId, fleetTaskId: null },
      goal: 'expiry',
      constraints: [],
      decisions: [],
      progress: { done: [], doing: [], blocked: [] },
      nextSteps: [{ id: 'n1', text: 'next' }],
      files: [],
      openQuestions: [],
      references: { recordIds: [recordId], detailIds: [detailId], messageIds: [], fleetTaskId: null, urls: [] },
    });
    const expiredAt = Date.now() - 1000;
    const expired = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_expired',
      domain: 'task:th_expired',
      state: state('th_expired', expiredRefs),
      recordIds: [expiredRefs.recordId],
      detailIds: [expiredRefs.detailId],
      expiresAt: expiredAt,
    }, { token });
    expect(expired.status).toBe(200);
    const expiredId = expired.body.data.object.id;
    const expiredRead = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'opencode',
      threadId: 'th_expired',
      domain: 'task:th_expired',
    }, { token });
    expect(expiredRead.status).toBe(200);
    expect(expiredRead.body.data.object).toBeNull();

    const permanent = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_permanent',
      domain: 'task:th_permanent',
      state: state('th_permanent', permanentRefs),
      recordIds: [permanentRefs.recordId],
      detailIds: [permanentRefs.detailId],
      expiresAt: 0,
    }, { token });
    expect(permanent.status).toBe(200);
    const permanentId = permanent.body.data.object.id;
    const permanentRead = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'opencode',
      threadId: 'th_permanent',
      domain: 'task:th_permanent',
    }, { token });
    expect(permanentRead.body.data.object).toMatchObject({ id: permanentId, expiresAt: 0 });

    const maintenance = createMemoryCapabilityHandler({
      home,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ cloudId: 'cl_test', userId: 'user' }),
    });
    const result = await maintenance.runCheckpointMaintenance();
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect((await app.graph.getNode(expiredId)).deletedAt).toBeGreaterThan(0);
    expect((await app.graph.getNode(permanentId)).deletedAt).toBeUndefined();
    for (const refs of [expiredRefs, permanentRefs]) {
      expect((await app.graph.getNode(refs.recordId)).deletedAt).toBeUndefined();
      expect((await app.graph.getNode(refs.detailId)).deletedAt).toBeUndefined();
    }
    expect((await app.graph.getNode(expiredRefs.recordId)).type).not.toBe('context_checkpoint');
  });

  it('context_checkpoint：过期 R2 + 永久 R1，GET 不复活 R1；维护后 upsert 不复用 R2', async () => {
    const threadId = 'th_revision_highwater';
    const domain = `task:${threadId}`;
    const state = (goal) => ({
      schema: 2,
      contentMode: 'structured',
      task: { key: domain, threadId, fleetTaskId: null },
      goal,
      constraints: [],
      decisions: [],
      progress: { done: [], doing: [], blocked: [] },
      nextSteps: [{ id: 'n1', text: 'next' }],
      files: [],
      openQuestions: [],
      references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
    });
    const upsert = (goal, extra = {}) => post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId,
      domain,
      state: state(goal),
      ...extra,
    }, { token });

    const r1 = await upsert('R1 permanent', { expectedRevision: 0, expiresAt: 0 });
    expect(r1.status).toBe(200);
    expect(r1.body.data.object.revision).toBe(1);
    const r1Id = r1.body.data.object.id;
    const r2 = await upsert('R2 expired', { expectedRevision: 1, expiresAt: Date.now() - 1000 });
    expect(r2.status).toBe(200);
    expect(r2.body.data.object.revision).toBe(2);
    const r2Id = r2.body.data.object.id;

    const get = () => post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'opencode',
      threadId,
      domain,
    }, { token });
    const beforeMaintenance = await get();
    expect(beforeMaintenance.status).toBe(200);
    expect(beforeMaintenance.body.data.object).toBeNull();
    expect(beforeMaintenance.body.data.highWater).toBe(2);

    const maintenance = createMemoryCapabilityHandler({
      home,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ cloudId: 'cl_test', userId: 'user' }),
    });
    const removed = await maintenance.runCheckpointMaintenance();
    expect(removed.removed).toBeGreaterThanOrEqual(1);
    expect((await app.graph.getNode(r2Id)).deletedAt).toBeGreaterThan(0);
    expect((await app.graph.getNode(r1Id)).deletedAt).toBeUndefined();

    const afterMaintenance = await get();
    expect(afterMaintenance.body.data.object).toBeNull();
    expect(afterMaintenance.body.data.highWater).toBe(2);

    const staleExpected = await upsert('must conflict', { expectedRevision: 1 });
    expect(staleExpected.status).toBe(409);
    expect(staleExpected.body.error.code).toBe('revision_mismatch');
    expect(staleExpected.body.error.details.currentRevision).toBe(2);

    const r3 = await upsert('R3 after tombstone', { expectedRevision: 2, expiresAt: 0 });
    expect(r3.status).toBe(200);
    expect(r3.body.data.object.revision).toBe(3);
    const current = await get();
    expect(current.body.data.object).toMatchObject({ revision: 3, summary: null });
  });

  it('context_checkpoint：显式删除/全部过期后 expectedRevision=0 可重建，但 revision 不复用', async () => {
    const assertRecreate = async (threadId, { expireFirst = false } = {}) => {
      const domain = `task:${threadId}`;
      const state = {
        schema: 2,
        contentMode: 'structured',
        task: { key: domain, threadId, fleetTaskId: null },
        goal: 'recreate',
        constraints: [],
        decisions: [],
        progress: { done: [], doing: [], blocked: [] },
        nextSteps: [{ id: 'n1', text: 'next' }],
        files: [],
        openQuestions: [],
        references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
      };
      const first = await post(capability('/internal-object'), {
        actor: agent,
        kind: 'context_checkpoint',
        op: 'upsert',
        agentId: 'opencode',
        threadId,
        domain,
        state,
        expectedRevision: 0,
        expiresAt: expireFirst ? Date.now() - 1000 : 0,
      }, { token });
      expect(first.status).toBe(200);
      expect(first.body.data.object.revision).toBe(1);

      if (expireFirst) {
        const maintenance = createMemoryCapabilityHandler({
          home,
          getConfig: () => ({ memoryRuntime: { enabled: true } }),
          getApp: () => app,
          getService: () => service,
          getIdentity: () => ({ cloudId: 'cl_test', userId: 'user' }),
        });
        await maintenance.runCheckpointMaintenance();
      } else {
        const deleted = await post(capability('/internal-object'), {
          actor: { type: 'user' },
          kind: 'context_checkpoint',
          op: 'delete',
          agentId: 'opencode',
          threadId,
          domain,
        }, { token });
        expect(deleted.status).toBe(200);
        expect(deleted.body.data.deleted).toBe(true);
      }

      const empty = await post(capability('/internal-object'), {
        actor: agent,
        kind: 'context_checkpoint',
        op: 'get',
        agentId: 'opencode',
        threadId,
        domain,
      }, { token });
      expect(empty.status).toBe(200);
      expect(empty.body.data.object).toBeNull();
      expect(empty.body.data.highWater).toBe(1);

      const recreated = await post(capability('/internal-object'), {
        actor: agent,
        kind: 'context_checkpoint',
        op: 'upsert',
        agentId: 'opencode',
        threadId,
        domain,
        state,
        expectedRevision: 0,
        expiresAt: 0,
      }, { token });
      expect(recreated.status).toBe(200);
      expect(recreated.body.data.object.revision).toBe(2);
      expect(recreated.body.data.object.state.goal).toBe('recreate');
    };

    await assertRecreate('th_recreate_delete');
    await assertRecreate('th_recreate_expired', { expireFirst: true });
  });

  it('context_checkpoint default：按 (agentId, threadId) revision 隔离，其他 Agent 不可读', async () => {
    const defaultState = (goal) => ({
      schema: 2,
      contentMode: 'structured',
      task: { key: 'default', threadId: 'th_default_ckpt', fleetTaskId: null },
      goal,
      nextSteps: [{ id: 'n1', text: 'default next' }],
      references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
    });
    const first = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_default_ckpt',
      domain: 'default',
      expectedRevision: 0,
      state: defaultState('default one'),
    }, { token });
    expect(first.status).toBe(200);
    const second = await post(capability('/internal-object'), {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: 'th_default_ckpt',
      domain: 'default',
      expectedRevision: 1,
      state: defaultState('default two'),
    }, { token });
    expect(second.status).toBe(200);
    expect(second.body.data.object.revision).toBe(2);

    const hermesRead = await post(capability('/internal-object'), {
      actor: { type: 'agent', agentId: 'hermes' },
      kind: 'context_checkpoint',
      op: 'get',
      agentId: 'opencode',
      threadId: 'th_default_ckpt',
      domain: 'default',
    }, { token });
    expect(hermesRead.status).toBe(403);
    expect(hermesRead.body.error.code).toBe('forbidden_scope');
  });
});

describe('GET/POST /sync', () => {
  it('GET 返回真实同步状态；网络未启用不伪造 running', async () => {
    const res = await request(capability('/sync'), { token });
    expect(res.status).toBe(200);
    expect(res.body.data.subscriptions).toEqual({ mode: 'all', namespaces: [] });
    expect(res.body.data.peers).toEqual([]);
    expect(res.body.data.running).toBe(false);
    expect(res.body.data.degraded).toBe(true);
    expect(res.body.warnings[0].code).toBe('sync_unavailable');
    expect(res.text).not.toContain(token);
  });

  it('POST 只做安全单次同步；网络未启用 → 503 sync_unavailable', async () => {
    const res = await post(capability('/sync'), {
      action: 'now',
      peerId: 'device-b',
      address: 'https://example.invalid',
      waitMs: 1000,
    }, { token });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('sync_unavailable');
    expect(res.body.error.retryable).toBe(true);

    const invalid = await post(capability('/sync'), { action: 'full' }, { token });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('invalid_request');
  });

  it('现有 API 足够时，POST 映射单次同步结果', async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), 'memory-capability-sync-'));
    const savedToken = process.env.MEBULAR_CAPABILITY_TOKEN;
    const savedRoot = process.env.MEBULAR_CLOUD_ROOT;
    delete process.env.MEBULAR_CAPABILITY_TOKEN;
    process.env.MEBULAR_CLOUD_ROOT = join(fakeHome, 'cloud');
    const fakeApp = {
      deviceId: 'device-sync',
      isInitialized: () => true,
      storage: { listNodes: async () => [] },
      graph: { getNode: async () => null },
      sync: {
        getSyncStatus: async () => ({ isSyncing: false, pendingCount: 4, lastSyncAt: 123 }),
      },
    };
    const calls = [];
    const fakeService = {
      status: async () => ({ running: true, pendingEventCount: 4, deviceId: 'device-sync' }),
      syncStatus: async () => ({
        running: true,
        pendingEventCount: 4,
        lastSyncAt: 123,
        isSyncing: false,
        peerId: null,
      }),
      sync: async (peerId, address) => {
        calls.push({ peerId, address });
        return {
          peerDeviceId: peerId,
          receivedEvents: 3,
          sentEvents: 1,
          durationMs: 120,
          duplicates: 0,
          conflicts: [],
        };
      },
    };
    let fakeServer;
    try {
      fakeServer = await startHttpServer({
        home: fakeHome,
        app: fakeApp,
        service: fakeService,
        config: {
          memoryRuntime: { enabled: true },
          sync: { namespaces: ['default'] },
          mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
        },
        buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
        host: '127.0.0.1',
        port: 0,
        auth: 'none',
        manageMemoryRuntime: false,
      });
      const fakeBase = `http://127.0.0.1:${fakeServer.port}`;
      const fakeToken = (await readCapabilityToken({ home: fakeHome, env: {} }))?.token;
      const getRes = await new Promise((resolve, reject) => {
        const req = http.request(`${fakeBase}${capability('/sync')}`, {
          headers: { authorization: `Bearer ${fakeToken}` },
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))));
        });
        req.on('error', reject);
        req.end();
      });
      expect(getRes.data.running).toBe(true);
      expect(getRes.data.lastSyncAt).toBe(123);
      expect(getRes.data.degraded).toBe(false);

      const postRes = await new Promise((resolve, reject) => {
        const payload = JSON.stringify({
          action: 'now',
          peerId: 'device-b',
          address: 'https://device-b.invalid',
          waitMs: 1000,
        });
        const req = http.request(`${fakeBase}${capability('/sync')}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${fakeToken}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({
            status: res.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString('utf-8')),
          }));
        });
        req.on('error', reject);
        req.write(payload);
        req.end();
      });
      expect(postRes.status).toBe(200);
      expect(postRes.body.data).toMatchObject({
        synced: true,
        peerId: 'device-b',
        applied: 3,
        pushed: 1,
        tookMs: 120,
        replayed: false,
      });
      expect(calls).toEqual([{ peerId: 'device-b', address: 'https://device-b.invalid' }]);
    } finally {
      await fakeServer?.close().catch(() => undefined);
      if (savedToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
      else process.env.MEBULAR_CAPABILITY_TOKEN = savedToken;
      if (savedRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
      else process.env.MEBULAR_CLOUD_ROOT = savedRoot;
      await rm(fakeHome, { recursive: true, force: true });
    }
  }, 15000);
});

describe('公共工具面与轻量模式边界', () => {
  it('29 个公共工具不变，capability 不计入工具面', () => {
    expect(TOOL_NAMES).toHaveLength(29);
    expect(TOOL_NAMES).not.toContain('memory_capability');
    expect(TOOL_NAMES).not.toContain('memory_runtime_write');
  });
});

describe('close 与已认证在途写', () => {
  it('close 撤销后，已进入 handler 的写请求不得再提交图或返回成功', async () => {
    const marker = unique('close-inflight');
    const storage = app.storage;
    const originalListNodes = storage.listNodes.bind(storage);
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    let entered = false;
    storage.listNodes = async (...args) => {
      if (!entered) {
        entered = true;
        await gate;
      }
      return originalListNodes(...args);
    };
    try {
      const pending = post(capability('/write'), writeBody([{
        clientItemId: unique('cand_close'),
        domain: 'agent:opencode',
        kind: 'fact',
        content: { subject: 'close', predicate: 'marker', object: marker, confidence: 0.9 },
      }]), { token });
      const deadline = Date.now() + 5000;
      while (!entered && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(entered).toBe(true);
      const closing = server.close();
      expect(server.getState().closing).toBe(true);
      const drainDeadline = Date.now() + 5000;
      while (!server.getState().capabilityDraining && Date.now() < drainDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(server.getState().capabilityDraining).toBe(true);
      release();
      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body?.error?.code).toBe('mode_mismatch');
      await closing;
      expect(await readCapabilityToken({ home, env: {} })).toBeNull();
      const nodes = await originalListNodes();
      expect(JSON.stringify(nodes)).not.toContain(marker);
    } finally {
      storage.listNodes = originalListNodes;
    }
  }, 15000);
});

describe('close 等待真实 writeRecords 完成', () => {
  it('已进入 service.writeRecords 的写必须完成后再 revoke，close 不得提前返回', async () => {
    const second = await startHttpServer({
      home,
      app,
      service,
      config: {
        deviceId: 'device-w2b',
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
    const secondBase = `http://127.0.0.1:${second.port}`;
    const savedBase = base;
    base = secondBase;
    const secondToken = (await readCapabilityToken({ home, env: {} }))?.token;
    const marker = unique('write-records-close');
    const originalWriteRecords = service.writeRecords.bind(service);
    let entered = false;
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    service.writeRecords = async (...args) => {
      if (!entered) {
        entered = true;
        await gate;
      }
      return originalWriteRecords(...args);
    };
    try {
      const pending = post('/internal/memory/v1/write', writeBody([{
        clientItemId: unique('cand_write_close'),
        domain: 'agent:opencode',
        kind: 'fact',
        content: { subject: 'close', predicate: 'writeRecords', object: marker, confidence: 0.9 },
      }]), { token: secondToken });
      const deadline = Date.now() + 5000;
      while (!entered && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(entered).toBe(true);
      const closing = second.close();
      let settled = false;
      void closing.then(() => { settled = true; });
      const drainDeadline = Date.now() + 5000;
      while (!second.getState().capabilityDraining && Date.now() < drainDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(second.getState().capabilityDraining).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      expect(second.getState().closing).toBe(true);
      release();
      const response = await pending;
      expect(response.status).toBe(200);
      await closing;
      expect(second.getState().capabilityDrain).toMatchObject({ clean: true });
      const nodes = await app.storage.listNodes();
      expect(JSON.stringify(nodes)).toContain(marker);
    } finally {
      base = savedBase;
      service.writeRecords = originalWriteRecords;
      await second.close().catch(() => undefined);
    }
  }, 20000);
});

describe('drain 覆盖 update/retire/delete/archive 写路径', () => {
  for (const route of ['update', 'retire', 'delete', 'archive']) {
    it(`${route} 在 drain 后不得提交`, async () => {
      const instance = await startHttpServer({
        home,
        app,
        service,
        config: {
          deviceId: 'device-w2b',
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
      const instanceBase = `http://127.0.0.1:${instance.port}`;
      const savedBase = base;
      base = instanceBase;
      const instanceToken = (await readCapabilityToken({ home, env: {} }))?.token;
      const id = unique(`record_${route}`);
      const written = await post('/internal/memory/v1/write', writeBody([{
        clientItemId: unique(`cand_${route}`),
        domain: 'agent:opencode',
        kind: 'fact',
        content: { subject: route, predicate: 'marker', object: id, confidence: 0.9 },
      }]), { token: instanceToken });
      expect(written.status).toBe(200);
      const recordId = written.body.data.results[0].id;
      const originalGetNode = app.graph.getNode.bind(app.graph);
      let entered = false;
      let release = () => {};
      const gate = new Promise((resolve) => { release = resolve; });
      app.graph.getNode = async (...args) => {
        if (!entered) {
          entered = true;
          await gate;
        }
        return originalGetNode(...args);
      };
      try {
        const body = route === 'update'
          ? { actor: agent, items: [{ id: recordId, patch: { tags: ['changed'] } }] }
          : route === 'retire'
            ? { actor: agent, ids: [recordId], reason: 'drain' }
            : { actor: agent, ids: [recordId], ...(route === 'archive' ? { archived: true } : {}) };
        const pending = post(`/internal/memory/v1/${route}`, body, { token: instanceToken });
        const deadline = Date.now() + 5000;
        while (!entered && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(entered).toBe(true);
        const closing = instance.close();
        const drainDeadline = Date.now() + 5000;
        while (!instance.getState().capabilityDraining && Date.now() < drainDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(instance.getState().capabilityDraining).toBe(true);
        release();
        const response = await pending;
        expect(response.status).toBe(409);
        expect(response.body?.error?.code).toBe('mode_mismatch');
        await closing;
      } finally {
        base = savedBase;
        app.graph.getNode = originalGetNode;
        await instance.close().catch(() => undefined);
      }
    }, 15000);
  }
});

describe('close 等待同键 join 的在途请求', () => {
  it('A 被 gate、B 同 key join、close 同时发生：等待两者并 clean', async () => {
    const instanceHome = await mkdtemp(join(tmpdir(), 'memory-capability-join-close-'));
    const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
    process.env.MEBULAR_CLOUD_ROOT = join(instanceHome, 'cloud');
    let instance = null;
    const marker = unique('join-close-marker');
    const key = unique('join-close-key');
    const body = writeBody([{
      clientItemId: unique('cand_join_close'),
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: 'close', predicate: 'join', object: marker, confidence: 0.9 },
    }]);
    const originalWriteRecords = service.writeRecords.bind(service);
    let entered = false;
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    service.writeRecords = async (...args) => {
      calls += 1;
      if (!entered) {
        entered = true;
        await gate;
      }
      return originalWriteRecords(...args);
    };
    const savedBase = base;
    const coordinator = app.storage.getCoordinator();
    const originalCoordinatorLock = coordinator.withWriteLock.bind(coordinator);
    let lockCalls = 0;
    let lockSpy = null;
    try {
      instance = await startHttpServer({
        home: instanceHome,
        app,
        service,
        config: {
          deviceId: 'device-w2b',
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
      const instanceBase = `http://127.0.0.1:${instance.port}`;
      const instanceToken = (await readCapabilityToken({ home: instanceHome, env: {} }))?.token;
      base = instanceBase;
      lockSpy = jest.spyOn(coordinator, 'withWriteLock').mockImplementation((fn, opts) => {
        lockCalls += 1;
        return originalCoordinatorLock(fn, opts);
      });
      const secondBodyRead = new Promise((resolve) => {
        const onRequest = (req) => {
          if (!String(req.url ?? '').includes('/internal/memory/v1/write')) return;
          instance.server.off('request', onRequest);
          if (req.readableEnded) resolve();
          else req.once('end', resolve);
        };
        instance.server.on('request', onRequest);
      });

      const firstPending = post('/internal/memory/v1/write', body, {
        token: instanceToken,
        headers: { 'idempotency-key': key },
      });
      const deadline = Date.now() + 5000;
      while (!entered && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(entered).toBe(true);

      const secondPending = post('/internal/memory/v1/write', body, {
        token: instanceToken,
        headers: { 'idempotency-key': key },
      });
      // 等 B 的请求体读完并让 handler 进入 withIdempotency/join；A 仍在 gate 内。
      await secondBodyRead;
      // 固定时序：等 B 已经进入 capability handler 并挂在 LCK-4 join（第二次 withWriteLock 调用），再开始 close。
      const lockWaitDeadline = Date.now() + 5000;
      while (lockCalls < 2 && Date.now() < lockWaitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(lockCalls).toBeGreaterThanOrEqual(2);
      lockSpy.mockRestore();
      lockSpy = null;
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toBe(1);

      const closing = instance.close();
      expect(instance.getState().closing).toBe(true);
      const drainDeadline = Date.now() + 5000;
      while (!instance.getState().capabilityDraining && Date.now() < drainDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(instance.getState().capabilityDraining).toBe(true);
      let settled = false;
      void closing.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);

      release();
      const [first, second] = await Promise.all([firstPending, secondPending]);
      expect(first.status).toBe(200);
      // AB：B 在 LCK-4 外等待；A 提交并释放后 B 按已持久 L1/L2 receipt 重放 200（零新写）。
      expect(second.status).toBe(200);
      expect(second.body.data.created).toBe(1);
      expect(second.body.data.results[0].id).toBe(first.body.data.results[0].id);
      expect(second.body.data.replayed).toBe(true);
      expect(first.body.data.created).toBe(1);
      expect(calls).toBe(1);

      await closing;
      expect(instance.getState().capabilityDrain).toMatchObject({ clean: true, active: 0 });
      expect(await readCapabilityToken({ home: instanceHome, env: {} })).toBeNull();
      const records = (await app.storage.listNodes({ namespace: 'agent:opencode' }))
        .filter((node) => node.content?.object === marker);
      expect(records).toHaveLength(1);
    } finally {
      release();
      if (lockSpy) lockSpy.mockRestore();
      base = savedBase;
      service.writeRecords = originalWriteRecords;
      await instance?.close().catch(() => undefined);
      await rm(instanceHome, { recursive: true, force: true });
      if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
      else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
    }
  }, 20000);
});

describe('close drain 超时', () => {
  it('超时明确 incomplete 且不撤销 token，不声明 clean', async () => {
    const instance = await startHttpServer({
      home,
      app,
      service,
      config: {
        deviceId: 'device-w2b',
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
    const instanceBase = `http://127.0.0.1:${instance.port}`;
    const instanceToken = (await readCapabilityToken({ home, env: {} }))?.token;
    const originalWriteRecords = service.writeRecords.bind(service);
    let entered = false;
    let writeFinished = false;
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    service.writeRecords = async (...args) => {
      if (!entered) {
        entered = true;
        await gate;
      }
      try {
        return await originalWriteRecords(...args);
      } finally {
        writeFinished = true;
      }
    };
    const savedBase = base;
    base = instanceBase;
    try {
      const pending = post('/internal/memory/v1/write', writeBody([{
        clientItemId: unique('cand_timeout'),
        domain: 'agent:opencode',
        kind: 'fact',
        content: { subject: 'timeout', predicate: 'marker', object: unique('timeout'), confidence: 0.9 },
      }]), { token: instanceToken }).catch(() => null);
      const deadline = Date.now() + 5000;
      while (!entered && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(entered).toBe(true);
      await instance.close();
      expect(instance.getState().capabilityDrain).toMatchObject({ clean: false });
      expect(await readCapabilityToken({ home, env: {} })).not.toBeNull();
      release();
      const finishDeadline = Date.now() + 10000;
      while (!writeFinished && Date.now() < finishDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await pending;
    } finally {
      base = savedBase;
      service.writeRecords = originalWriteRecords;
      const finishDeadline = Date.now() + 10000;
      while (!writeFinished && Date.now() < finishDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await instance.close().catch(() => undefined);
    }
  }, 20000);
});
