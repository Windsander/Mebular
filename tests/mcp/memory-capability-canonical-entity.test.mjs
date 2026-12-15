// P1a-3a/b：capability canonical entity resolver、exact-first 与 per-domain lookup+create queue。
// 使用真实 Mebular + MemoryService；不启动 sidecar、网络同步或模型。
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { TOOL_SPECS } from '../../packages/mcp/src/tools.mjs';
import '../helpers/legacy-write-compat.js';

const CANONICAL_FLAG = 'MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION';
const agent = { type: 'agent', agentId: 'opencode' };
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
let home;
let app;
let service;
let handler;
let token;
let sequence = 0;
let vectorIndexCalls;
let identityCalls = 0;

function unique(label) {
  sequence += 1;
  return `${label}-${sequence}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/**
 * 观察批量 canonical 索引的 resolve：不改变语义，只记录 namespace/keys。
 * intercept 可用于 gate/fail；必须在 finally restore。
 */
function spyCanonicalEntityIndexes(targetService = service, intercept = null) {
  const calls = [];
  const originalCreate = targetService.createCanonicalEntityWriteIndex.bind(targetService);
  const spy = jest.spyOn(targetService, 'createCanonicalEntityWriteIndex').mockImplementation((namespace) => {
    const index = originalCreate(namespace);
    if (!index || typeof index.resolve !== 'function') return index;
    const originalResolve = index.resolve.bind(index);
    index.resolve = async (keys) => {
      calls.push({ namespace, keys: [...keys] });
      if (intercept) return intercept({ namespace, keys, index, originalResolve });
      return originalResolve(keys);
    };
    return index;
  });
  return {
    spy,
    calls,
    callsIn(namespace) {
      return calls.filter((entry) => entry.namespace === namespace);
    },
    restore() {
      spy.mockRestore();
    },
  };
}

/** 等到 capability 已为第 target 次 item 校验读取 identity，确认请求已通过入口校验。 */
async function waitForIdentityCalls(target) {
  const deadline = Date.now() + 2000;
  while (identityCalls < target) {
    if (Date.now() > deadline) throw new Error('timed out waiting for identity call');
    await new Promise((resolve) => setImmediate(resolve));
  }
  // 校验后到 domain 锁排队只剩微任务；让出一轮 macrotask 再断言。
  await new Promise((resolve) => setImmediate(resolve));
}

function entityItem({
  name,
  domain = 'default',
  entityType = 'organization',
  properties,
  description,
  clientItemId = unique('canonical-client'),
}) {
  return {
    clientItemId,
    domain,
    kind: 'entity',
    content: {
      entityType,
      name,
      ...(description !== undefined ? { description } : {}),
      ...(properties !== undefined ? { properties } : {}),
    },
    provenance: { source: 'runtime', extractor: 'host' },
  };
}

async function callWriteResponse(currentHandler, capabilityToken, items, actor = agent, extra = {}) {
  const req = {
    method: 'POST',
    headers: {
      host: '127.0.0.1:7331',
      authorization: `Bearer ${capabilityToken}`,
    },
    socket: { remoteAddress: '127.0.0.1', localPort: 7331 },
  };
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    end(text = '') {
      this.text = String(text);
      try {
        this.body = JSON.parse(this.text);
      } catch {
        this.body = null;
      }
    },
  };
  await currentHandler({
    req,
    res,
    url: new URL('http://127.0.0.1:7331/internal/memory/v1/write'),
    body: Buffer.from(JSON.stringify({ actor, ...extra, items })),
  });
  return { status: res.statusCode, body: res.body };
}

async function callWrite(currentHandler, capabilityToken, items, actor = agent, extra = {}) {
  const response = await callWriteResponse(currentHandler, capabilityToken, items, actor, extra);
  expect(response.status).toBe(200);
  expect(response.body?.ok).toBe(true);
  return response.body.data;
}

function write(items, actor = agent) {
  return callWrite(handler, token, items, actor);
}

async function seedEntity(item) {
  const [stored] = await service.writeRecords([{
    kind: 'entity',
    content: item.content,
    namespace: item.domain,
    metadata: { kind: 'entity', seeded: true },
  }]);
  expect(stored?.node).toBeDefined();
  return stored.node;
}

async function entitiesIn(domain) {
  return (await app.storage.listNodes({ namespace: domain }))
    .filter((node) => node.type === 'entity' && !node.deletedAt);
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'memory-capability-canonical-entity-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-p1a-3a',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  vectorIndexCalls = [];
  const vectorIndex = {
    async index(node) { vectorIndexCalls.push(node.id); },
    async remove() {},
    async query() { return []; },
    get size() { return new Set(vectorIndexCalls).size; },
  };
  service = new MemoryService(app, { vectorIndex });
  handler = createMemoryCapabilityHandler({
    home,
    getConfig: () => ({ memoryRuntime: { enabled: true } }),
    getApp: () => app,
    getService: () => service,
    getIdentity: () => {
      identityCalls += 1;
      return { userId: 'user', deviceId: app.deviceId };
    },
    env: { [CANONICAL_FLAG]: '1' },
  });
  await handler.prepare();
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  expect(typeof token).toBe('string');
});

afterAll(async () => {
  await handler?.dispose();
  await app?.shutdown();
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (home) await rm(home, { recursive: true, force: true });
});

describe('capability canonical entity（gate=1）', () => {
  it('唯一命中重复写入返回同一 ID；零 event/edge/metadata/vector，且不持久绑定新 client/hash', async () => {
    const domain = unique('canonical-noop');
    const firstItem = entityItem({
      domain,
      name: '  ＡＣＭＥ   Corp  ',
      description: 'original description',
      properties: { aliases: ['acme-core'], entityKey: 'acme-hq' },
    });
    const first = await write([firstItem]);
    const survivorId = first.results[0].id;
    const before = structuredClone(await app.graph.getNode(survivorId));
    const eventCount = (await app.eventLog.listEvents()).length;
    const edgeCount = (await app.graph.listEdges()).length;
    const vectorCount = vectorIndexCalls.length;

    const incoming = entityItem({
      domain,
      name: 'Incoming display name',
      description: 'must not overwrite survivor',
      properties: { aliases: ['  ACME  CORP ', 'new-incoming-alias'], entityKey: 'different-hash' },
    });
    const second = await write([incoming]);
    expect(second).toMatchObject({ created: 0, duplicates: 1, failed: 0 });
    expect(second.results[0]).toMatchObject({
      status: 'duplicate', duplicate: true, id: survivorId, clientItemId: incoming.clientItemId,
    });

    // 用全新 handler/home 重放相同 client/hash；新请求会重建 exact 索引，不能复用上一请求 map/账本。
    const replayHome = await mkdtemp(join(tmpdir(), 'memory-capability-canonical-replay-'));
    const replayHandler = createMemoryCapabilityHandler({
      home: replayHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      env: { [CANONICAL_FLAG]: '1' },
    });
    const indexes = spyCanonicalEntityIndexes();
    try {
      await replayHandler.prepare();
      const replayToken = (await readCapabilityToken({ home: replayHome, env: {} }))?.token;
      const replay = await callWrite(replayHandler, replayToken, [incoming]);
      expect(replay.results[0]).toMatchObject({
        status: 'duplicate', duplicate: true, id: survivorId, clientItemId: incoming.clientItemId,
      });
      // 若第二次 NOOP 持久绑定了 incoming client/hash，这次会在 resolver 前被 exact 截获。
      expect(indexes.calls).toHaveLength(1);
    } finally {
      indexes.restore();
      await replayHandler.dispose();
      await rm(replayHome, { recursive: true, force: true });
    }

    expect(await app.graph.getNode(survivorId)).toEqual(before);
    expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
    expect((await app.graph.listEdges())).toHaveLength(edgeCount);
    expect(vectorIndexCalls).toHaveLength(vectorCount);
    expect(await entitiesIn(domain)).toHaveLength(1);
    const survivor = await app.graph.getNode(survivorId);
    expect(survivor.metadata.clientItemId).toBe(firstItem.clientItemId);
    expect(survivor.metadata.contentHash).toBe(before.metadata.contentHash);
    expect(survivor.content.properties.aliases).not.toContain('new-incoming-alias');
  });

  it('exact client/hash 永远优先；archived exact 保持 duplicate，canonical 不展开 archived', async () => {
    const domain = unique('canonical-exact-archived');
    const original = entityItem({ domain, name: 'Archived Exact' });
    const created = await write([original]);
    const id = created.results[0].id;
    const indexes = spyCanonicalEntityIndexes();
    try {
      const exact = await write([original]);
      expect(exact.results[0]).toMatchObject({ status: 'duplicate', id });
      const exactHashNewClient = await write([{ ...original, clientItemId: unique('exact-hash-client') }]);
      expect(exactHashNewClient.results[0]).toMatchObject({ status: 'duplicate', id });
      const exactClientNewHash = await write([{
        ...original,
        content: { ...original.content, description: 'clientItemId still wins before canonical' },
      }]);
      expect(exactClientNewHash.results[0]).toMatchObject({ status: 'duplicate', id });
      expect(indexes.calls).toHaveLength(0);

      await service.archive([id], true);
      const archivedExact = await write([original]);
      expect(archivedExact.results[0]).toMatchObject({ status: 'duplicate', id });
      expect(indexes.calls).toHaveLength(0);
      expect((await app.graph.getNode(id)).metadata.archivedAt).toEqual(expect.any(Number));

      const changedHash = entityItem({
        domain,
        name: '  ＡＲＣＨＩＶＥＤ   EXACT ',
        description: 'new hash; archived entity is not canonical-eligible',
      });
      const canonical = await write([changedHash]);
      expect(canonical.results[0].status).toBe('created');
      expect(canonical.results[0].id).not.toBe(id);
      expect(indexes.calls).toHaveLength(1);
      expect(await entitiesIn(domain)).toHaveLength(2);
    } finally {
      indexes.restore();
    }
  });

  it('name / properties.aliases / alias / entityKey 都使用同一归一化唯一命中', async () => {
    const domain = unique('canonical-key-routes');
    const seed = await write([entityItem({
      domain,
      name: 'Canonical Name',
      properties: { aliases: ['Canonical Alias'], entityKey: 'Canonical Key' },
    })]);
    const id = seed.results[0].id;
    const eventCount = (await app.eventLog.listEvents()).length;
    const inputs = [
      entityItem({ domain, name: '  ＣＡＮＯＮＩＣＡＬ   NAME ', description: 'name route' }),
      entityItem({ domain, name: 'Other A', properties: { aliases: [' canonical   alias '] } }),
      entityItem({ domain, name: 'Other B', properties: { alias: '「 CANONICAL ALIAS 」' } }),
      entityItem({ domain, name: 'Other C', properties: { entityKey: '  ＣＡＮＯＮＩＣＡＬ   KEY  ' } }),
    ];
    for (const input of inputs) {
      const result = await write([input]);
      expect(result.results[0]).toMatchObject({ status: 'duplicate', id });
    }
    expect(await entitiesIn(domain)).toHaveLength(1);
    expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
  });

  it('任一 key 多实体或跨 key 并集多 ID 都 ambiguous；首个失败不阻断批内其他项', async () => {
    const sharedDomain = unique('canonical-ambiguous-key');
    await seedEntity(entityItem({ domain: sharedDomain, name: 'Shared A', properties: { aliases: ['shared-alias'] } }));
    await seedEntity(entityItem({ domain: sharedDomain, name: 'Shared B', properties: { aliases: ['shared-alias'] } }));
    const before = await entitiesIn(sharedDomain);
    const ambiguous = entityItem({
      domain: sharedDomain,
      name: 'Incoming Unique Name',
      properties: { alias: 'SHARED-ALIAS' },
    });
    const normal = entityItem({ domain: sharedDomain, name: 'Independent Create' });
    const result = await write([ambiguous, normal]);
    expect(result).toMatchObject({ created: 1, duplicates: 0, failed: 1, partial: true });
    expect(result.results[0]).toMatchObject({
      status: 'failed', code: 'entity_ambiguous', retryable: false, domain: sharedDomain,
    });
    expect(result.results[0].entityIds).toBeUndefined();
    expect(result.results[1]).toMatchObject({ status: 'created', domain: sharedDomain });
    const after = await entitiesIn(sharedDomain);
    expect(after).toHaveLength(before.length + 1);
    expect(after.some((node) => node.content.name === ambiguous.content.name)).toBe(false);
    expect(after.some((node) => node.content.name === normal.content.name)).toBe(true);

    const unionDomain = unique('canonical-ambiguous-union');
    await seedEntity(entityItem({ domain: unionDomain, name: 'Alpha Entity' }));
    await seedEntity(entityItem({ domain: unionDomain, name: 'Beta Entity' }));
    const union = await write([entityItem({
      domain: unionDomain,
      name: 'Alpha Entity',
      properties: { entityKey: 'Beta Entity' },
      description: 'different hash',
    })]);
    expect(union.results[0]).toMatchObject({ status: 'failed', code: 'entity_ambiguous', retryable: false });
    expect(await entitiesIn(unionDomain)).toHaveLength(2);
  });

  it('唯一命中但 entityType 冲突是 permanent failure，不创建', async () => {
    const domain = unique('canonical-type-conflict');
    await write([entityItem({ domain, name: 'Typed Entity', entityType: 'organization' })]);
    const result = await write([entityItem({
      domain,
      name: '  ＴＹＰＥＤ   ENTITY ',
      entityType: 'tool',
      description: 'new hash',
    })]);
    expect(result).toMatchObject({ created: 0, duplicates: 0, failed: 1, partial: true });
    expect(result.results[0]).toMatchObject({ code: 'entity_type_conflict', retryable: false });
    expect(await entitiesIn(domain)).toHaveLength(1);
  });

  it('canonical NOOP 只写请求内 dedupe 映射，同批后续 item 不绕过也不重复 lookup', async () => {
    const domain = unique('canonical-request-map');
    const seeded = await write([entityItem({
      domain,
      name: 'Request Map Survivor',
      properties: { aliases: ['request-map-alias'] },
    })]);
    const id = seeded.results[0].id;
    const firstIncoming = entityItem({
      domain,
      name: 'Request Map Incoming',
      properties: { aliases: [' REQUEST-MAP-ALIAS '] },
    });
    const secondIncoming = { ...firstIncoming, clientItemId: unique('canonical-second-client') };
    // 第三项只复用第一项的新 clientItemId、改变 hash，用来独立证明 client 映射也只活在请求内。
    const thirdIncoming = {
      ...firstIncoming,
      content: { ...firstIncoming.content, description: 'same request-local client, different hash' },
    };
    const indexes = spyCanonicalEntityIndexes();
    const listNodes = jest.spyOn(app.storage, 'listNodes');
    try {
      const result = await write([firstIncoming, secondIncoming, thirdIncoming]);
      expect(result).toMatchObject({ created: 0, duplicates: 3, failed: 0 });
      expect(result.results.map((entry) => entry.id)).toEqual([id, id, id]);
      expect(indexes.calls).toHaveLength(1);
      // 三项共一次持锁批次；canonical 索引的 {type, namespace} 读取不计入 fresh exact。
      expect(listNodes.mock.calls.filter(([filter]) =>
        filter?.namespace === domain && filter?.type === undefined)).toHaveLength(1);
      expect(await entitiesIn(domain)).toHaveLength(1);
    } finally {
      listNodes.mockRestore();
      indexes.restore();
    }
  });

  it('空 normalized incoming key 集 fail-closed', async () => {
    const domain = unique('canonical-empty-key');
    const result = await write([entityItem({
      domain,
      name: '「」',
      properties: { aliases: ['()', '   '], alias: '<>', entityKey: '《》' },
    })]);
    expect(result.results[0]).toMatchObject({
      status: 'failed', code: 'entity_key_empty', retryable: false,
    });
    expect(await entitiesIn(domain)).toHaveLength(0);
  });

  it('domain/ACL 不跨域合并；deleted/internal 也不是 eligible canonical', async () => {
    const name = unique('Scoped Entity');
    const original = await write([entityItem({ domain: 'default', name })]);
    const otherDomain = await write([entityItem({ domain: 'shared', name })]);
    const foreignAgent = await seedEntity(entityItem({ domain: 'agent:hermes', name }));
    const ownAgent = await write([entityItem({ domain: 'agent:opencode', name })]);
    expect(otherDomain.results[0].status).toBe('created');
    expect(ownAgent.results[0].status).toBe('created');
    expect(ownAgent.results[0].id).not.toBe(foreignAgent.id);
    expect(new Set([
      original.results[0].id,
      otherDomain.results[0].id,
      foreignAgent.id,
      ownAgent.results[0].id,
    ]).size).toBe(4);

    const lifecycleDomain = unique('canonical-eligibility');
    const internal = await seedEntity(entityItem({ domain: lifecycleDomain, name: 'Internal Only' }));
    await app.graph.updateNode(internal.id, {
      metadata: { ...(await app.graph.getNode(internal.id)).metadata, internal: true },
    });
    const deleted = await seedEntity(entityItem({ domain: lifecycleDomain, name: 'Deleted Only' }));
    await service.delete([deleted.id]);
    const internalResult = await write([entityItem({ domain: lifecycleDomain, name: 'Internal Only' })]);
    const deletedResult = await write([entityItem({ domain: lifecycleDomain, name: 'Deleted Only' })]);
    expect(internalResult.results[0].id).not.toBe(internal.id);
    expect(deletedResult.results[0].id).not.toBe(deleted.id);
    expect(internalResult.results[0].status).toBe('created');
    expect(deletedResult.results[0].status).toBe('created');
  });

  it('eligible lookup 读取失败返回 retryable unavailable，且不创建；恢复后可重试', async () => {
    const domain = unique('canonical-unavailable');
    const item = entityItem({ domain, name: 'Lookup Failure' });
    const listNodes = jest.spyOn(app.graph, 'listNodes').mockRejectedValueOnce(new Error('synthetic lookup failure'));
    try {
      const failed = await write([item]);
      expect(failed).toMatchObject({ created: 0, duplicates: 0, failed: 1, partial: true });
      expect(failed.results[0]).toMatchObject({
        status: 'failed', code: 'entity_resolution_unavailable', retryable: true,
      });
      expect(await entitiesIn(domain)).toHaveLength(0);
    } finally {
      listNodes.mockRestore();
    }
    const retry = await write([item]);
    expect(retry.results[0].status).toBe('created');
    expect(await entitiesIn(domain)).toHaveLength(1);
  });

  it('canonical lookup 的 service 获取失败也统一为 retryable unavailable，不创建', async () => {
    const unavailableHome = await mkdtemp(join(tmpdir(), 'memory-capability-resolver-unavailable-'));
    const unavailableHandler = createMemoryCapabilityHandler({
      home: unavailableHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => null,
      env: { [CANONICAL_FLAG]: '1' },
    });
    try {
      await unavailableHandler.prepare();
      const unavailableToken = (await readCapabilityToken({ home: unavailableHome, env: {} }))?.token;
      const domain = unique('canonical-service-unavailable');
      const result = await callWrite(unavailableHandler, unavailableToken, [
        entityItem({ domain, name: 'Missing Resolver Service' }),
      ]);
      expect(result.results[0]).toMatchObject({
        status: 'failed', code: 'entity_resolution_unavailable', retryable: true,
      });
      expect(await entitiesIn(domain)).toHaveLength(0);
    } finally {
      await unavailableHandler.dispose();
      await rm(unavailableHome, { recursive: true, force: true });
    }
  });

  it.each(['resolve', 'reject'])('deferred resolver %s 期间 close：返回 mode_mismatch 且零新增', async (outcome) => {
    const domain = unique(`canonical-lifecycle-${outcome}`);
    const survivor = await seedEntity(entityItem({
      domain,
      name: 'Lifecycle Survivor',
      properties: { aliases: ['lifecycle-alias'] },
    }));
    const eventCount = (await app.eventLog.listEvents()).length;
    const edgeCount = (await app.graph.listEdges()).length;
    const vectorCount = vectorIndexCalls.length;

    let releaseResolver = () => {};
    let markEntered = () => {};
    const gate = new Promise((resolve) => { releaseResolver = resolve; });
    const entered = new Promise((resolve) => { markEntered = resolve; });
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace !== domain) return originalResolve(keys);
      markEntered();
      await gate;
      if (outcome === 'reject') throw new Error('late resolver failure');
      return originalResolve(keys);
    });

    const lifecycleHome = await mkdtemp(join(tmpdir(), `memory-capability-lifecycle-${outcome}-`));
    const lifecycleHandler = createMemoryCapabilityHandler({
      home: lifecycleHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      env: { [CANONICAL_FLAG]: '1' },
    });
    let pending;
    let closing;
    try {
      await lifecycleHandler.prepare();
      const lifecycleToken = (await readCapabilityToken({ home: lifecycleHome, env: {} }))?.token;
      pending = callWriteResponse(lifecycleHandler, lifecycleToken, [entityItem({
        domain,
        name: 'Lifecycle Incoming',
        description: 'different exact hash',
        properties: { alias: ' LIFECYCLE-ALIAS ' },
      })]);
      await entered;
      // close 先推进 draining，再释放 resolver；两条结算路径都必须重新检查 generation。
      closing = lifecycleHandler.close({ timeoutMs: 2000 });
      releaseResolver();
      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        ok: false,
        error: {
          code: 'mode_mismatch',
          retryable: false,
          details: { operation: 'write.entity_resolution.settled' },
        },
      });
      expect(response.body.error.code).not.toBe('entity_resolution_unavailable');
      expect((await closing).clean).toBe(true);
      expect(await entitiesIn(domain)).toEqual([expect.objectContaining({ id: survivor.id })]);
      expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
      expect((await app.graph.listEdges())).toHaveLength(edgeCount);
      expect(vectorIndexCalls).toHaveLength(vectorCount);
    } finally {
      releaseResolver();
      if (pending) await pending.catch(() => undefined);
      if (closing) await closing.catch(() => undefined);
      indexes.restore();
      await lifecycleHandler.dispose();
      await rm(lifecycleHome, { recursive: true, force: true });
    }
  });
});

describe('P1a-3b per-domain canonical queue（gate=1）', () => {
  it('同 domain 并发不同 requestId/contentHash、同 canonical key：1 created + 1 duplicate 同 ID', async () => {
    const domain = unique('canonical-queue-same-domain');
    const firstItem = entityItem({ domain, name: 'Queue Same Entity', description: 'first hash' });
    const secondItem = entityItem({
      domain,
      name: '  ＱＵＥＵＥ   SAME   ENTITY ',
      description: 'second hash',
    });
    const resolverGate = deferred();
    const resolverEntered = deferred();
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace !== domain) return originalResolve(keys);
      resolverEntered.resolve();
      await resolverGate.promise;
      return originalResolve(keys);
    });
    const identityBefore = identityCalls;
    let firstPending;
    let secondPending;
    try {
      firstPending = callWrite(handler, token, [firstItem], agent, { requestId: unique('queue-first-request') });
      await resolverEntered.promise;
      secondPending = callWrite(handler, token, [secondItem], agent, { requestId: unique('queue-second-request') });
      await waitForIdentityCalls(identityBefore + 2);
      // 第二请求已有 stale miss，但在首个 resolver 释放前不得进入 resolver。
      expect(indexes.callsIn(domain)).toHaveLength(1);
      resolverGate.resolve();
      const [first, second] = await Promise.all([firstPending, secondPending]);
      expect(first).toMatchObject({ created: 1, duplicates: 0, failed: 0 });
      expect(second).toMatchObject({ created: 0, duplicates: 1, failed: 0 });
      expect(first.results[0].status).toBe('created');
      expect(second.results[0]).toMatchObject({
        status: 'duplicate', duplicate: true, id: first.results[0].id,
      });
      expect(indexes.callsIn(domain)).toHaveLength(2);
      expect(await entitiesIn(domain)).toHaveLength(1);
    } finally {
      resolverGate.resolve();
      await Promise.allSettled([firstPending, secondPending].filter(Boolean));
      indexes.restore();
    }
  });

  it('第二个请求在锁内重建 fresh exact，复用首个 create，不能复用 stale miss 或再进 resolver', async () => {
    const domain = unique('canonical-queue-fresh-exact');
    const item = entityItem({ domain, name: 'Fresh Exact Entity' });
    const resolverGate = deferred();
    const resolverEntered = deferred();
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace !== domain) return originalResolve(keys);
      resolverEntered.resolve();
      await resolverGate.promise;
      return originalResolve(keys);
    });
    const identityBefore = identityCalls;
    let firstPending;
    let secondPending;
    try {
      firstPending = callWrite(handler, token, [item], agent, { requestId: unique('fresh-first-request') });
      await resolverEntered.promise;
      // 完全相同的 clientItemId/contentHash，但使用另一个 requestId 避开幂等单飞。
      secondPending = callWrite(handler, token, [item], agent, { requestId: unique('fresh-second-request') });
      await waitForIdentityCalls(identityBefore + 2);
      expect(indexes.callsIn(domain)).toHaveLength(1);
      resolverGate.resolve();
      const [first, second] = await Promise.all([firstPending, secondPending]);
      expect(first.results[0].status).toBe('created');
      expect(second.results[0]).toMatchObject({ status: 'duplicate', id: first.results[0].id });
      // 第二请求在锁内 fresh exact 命中首个 create，不能再进 canonical resolver。
      expect(indexes.callsIn(domain)).toHaveLength(1);
      expect(await entitiesIn(domain)).toHaveLength(1);
    } finally {
      resolverGate.resolve();
      await Promise.allSettled([firstPending, secondPending].filter(Boolean));
      indexes.restore();
    }
  });

  it('不同 domain 不互相串行；同 domain 非 entity 也不进入 canonical queue', async () => {
    const domainA = unique('canonical-queue-domain-a');
    const domainB = unique('canonical-queue-domain-b');
    const resolverGate = deferred();
    const resolverEntered = deferred();
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace === domainA) {
        resolverEntered.resolve();
        await resolverGate.promise;
      }
      return originalResolve(keys);
    });
    let firstPending;
    try {
      firstPending = callWrite(handler, token, [entityItem({ domain: domainA, name: 'Blocked A' })], agent, {
        requestId: unique('domain-a-request'),
      });
      await resolverEntered.promise;
      const otherDomain = await callWrite(handler, token, [entityItem({ domain: domainB, name: 'Independent B' })], agent, {
        requestId: unique('domain-b-request'),
      });
      expect(otherDomain).toMatchObject({ created: 1, duplicates: 0, failed: 0 });

      const sameDomainFact = await write([{
        clientItemId: unique('queue-bypass-fact'),
        domain: domainA,
        kind: 'fact',
        content: { subject: 'queue', predicate: 'bypass', object: 'non-entity' },
        provenance: { source: 'runtime', extractor: 'host' },
      }]);
      expect(sameDomainFact).toMatchObject({ created: 1, duplicates: 0, failed: 0 });
      expect(indexes.calls).toHaveLength(2);

      resolverGate.resolve();
      const first = await firstPending;
      expect(first.results[0].status).toBe('created');
      expect(await entitiesIn(domainA)).toHaveLength(1);
      expect(await entitiesIn(domainB)).toHaveLength(1);
    } finally {
      resolverGate.resolve();
      if (firstPending) await firstPending.catch(() => undefined);
      indexes.restore();
    }
  });

  it('多 domain batch 按原 index 顺序获取单锁，响应顺序/计数不变且每次持锁只扫一次 fresh exact', async () => {
    const domainA = unique('canonical-queue-batch-a');
    const domainB = unique('canonical-queue-batch-b');
    const firstA = entityItem({ domain: domainA, name: 'Batch Entity A', description: 'created hash' });
    const itemB = entityItem({ domain: domainB, name: 'Batch Entity B' });
    const duplicateA = entityItem({ domain: domainA, name: 'Batch Entity A', description: 'canonical NOOP hash' });
    const resolutionOrder = [];
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      resolutionOrder.push(namespace);
      return originalResolve(keys);
    });
    const listNodes = jest.spyOn(app.storage, 'listNodes');
    try {
      const result = await write([firstA, itemB, duplicateA]);
      expect(result).toMatchObject({ created: 2, duplicates: 1, failed: 0, partial: false });
      expect(result.results.map((entry) => entry.status)).toEqual(['created', 'created', 'duplicate']);
      expect(result.results.map((entry) => entry.clientItemId)).toEqual([
        firstA.clientItemId,
        itemB.clientItemId,
        duplicateA.clientItemId,
      ]);
      expect(result.results[2].id).toBe(result.results[0].id);
      expect(result.results[1].id).not.toBe(result.results[0].id);
      expect(resolutionOrder).toEqual([domainA, domainB, domainA]);
      // A 的两个非连续批次各一次，B 一次；不是每 item 全图扫描。
      for (const [domain, expected] of [[domainA, 2], [domainB, 1]]) {
        expect(listNodes.mock.calls.filter(([filter]) =>
          filter?.namespace === domain && filter?.type === undefined)).toHaveLength(expected);
      }
      expect(await entitiesIn(domainA)).toHaveLength(1);
      expect(await entitiesIn(domainB)).toHaveLength(1);
    } finally {
      listNodes.mockRestore();
      indexes.restore();
    }
  });

  it('queue 前项 resolver 失败后，后续同 domain writer 继续并创建', async () => {
    const domain = unique('canonical-queue-tail-recovery');
    const firstItem = entityItem({ domain, name: 'Tail Recovery Entity', description: 'fails' });
    const secondItem = entityItem({ domain, name: 'Tail Recovery Entity', description: 'continues' });
    const resolverGate = deferred();
    const resolverEntered = deferred();
    let domainCalls = 0;
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace !== domain) return originalResolve(keys);
      domainCalls += 1;
      if (domainCalls === 1) {
        resolverEntered.resolve();
        await resolverGate.promise;
        throw new Error('synthetic first queue failure');
      }
      return originalResolve(keys);
    });
    const identityBefore = identityCalls;
    let firstPending;
    let secondPending;
    try {
      firstPending = callWrite(handler, token, [firstItem], agent, { requestId: unique('tail-first-request') });
      await resolverEntered.promise;
      secondPending = callWrite(handler, token, [secondItem], agent, { requestId: unique('tail-second-request') });
      await waitForIdentityCalls(identityBefore + 2);
      resolverGate.resolve();
      const [first, second] = await Promise.all([firstPending, secondPending]);
      expect(first).toMatchObject({ created: 0, duplicates: 0, failed: 1, partial: true });
      expect(first.results[0]).toMatchObject({ code: 'entity_resolution_unavailable', retryable: true });
      expect(second).toMatchObject({ created: 1, duplicates: 0, failed: 0 });
      expect(indexes.callsIn(domain)).toHaveLength(2);
      expect(await entitiesIn(domain)).toHaveLength(1);
    } finally {
      resolverGate.resolve();
      await Promise.allSettled([firstPending, secondPending].filter(Boolean));
      indexes.restore();
    }
  });

  it('close/drain 期间等锁 writer 返回 mode_mismatch，resolver 后不再 create，零新增', async () => {
    const domain = unique('canonical-queue-close');
    const firstItem = entityItem({ domain, name: 'Queued Close Entity', description: 'active' });
    const secondItem = entityItem({ domain, name: 'Queued Close Entity', description: 'queued' });
    const eventCount = (await app.eventLog.listEvents()).length;
    const resolverGate = deferred();
    const resolverEntered = deferred();
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace !== domain) return originalResolve(keys);
      resolverEntered.resolve();
      await resolverGate.promise;
      return originalResolve(keys);
    });
    let lifecycleIdentityCalls = 0;
    const lifecycleHome = await mkdtemp(join(tmpdir(), 'memory-capability-queue-close-'));
    const lifecycleHandler = createMemoryCapabilityHandler({
      home: lifecycleHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => {
        lifecycleIdentityCalls += 1;
        return { userId: 'user', deviceId: app.deviceId };
      },
      env: { [CANONICAL_FLAG]: '1' },
    });
    let firstPending;
    let secondPending;
    let closing;
    try {
      await lifecycleHandler.prepare();
      const lifecycleToken = (await readCapabilityToken({ home: lifecycleHome, env: {} }))?.token;
      firstPending = callWriteResponse(lifecycleHandler, lifecycleToken, [firstItem], agent, {
        requestId: unique('close-active-request'),
      });
      await resolverEntered.promise;
      const identityBefore = lifecycleIdentityCalls;
      secondPending = callWriteResponse(lifecycleHandler, lifecycleToken, [secondItem], agent, {
        requestId: unique('close-queued-request'),
      });
      const deadline = Date.now() + 2000;
      while (lifecycleIdentityCalls < identityBefore + 1) {
        if (Date.now() > deadline) throw new Error('timed out waiting for queued request');
        await new Promise((resolve) => setImmediate(resolve));
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(indexes.callsIn(domain)).toHaveLength(1);
      closing = lifecycleHandler.close({ timeoutMs: 2000 });
      resolverGate.resolve();
      const [active, queued] = await Promise.all([firstPending, secondPending]);
      expect(active.status).toBe(409);
      expect(active.body?.error).toMatchObject({
        code: 'mode_mismatch',
        details: { operation: 'write.entity_resolution.settled' },
      });
      expect(queued.status).toBe(409);
      expect(queued.body?.error).toMatchObject({
        code: 'mode_mismatch',
        details: { operation: 'write.entity_resolution.queued' },
      });
      expect((await closing).clean).toBe(true);
      expect(indexes.callsIn(domain)).toHaveLength(1);
      expect(await entitiesIn(domain)).toHaveLength(0);
      expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
    } finally {
      resolverGate.resolve();
      await Promise.allSettled([firstPending, secondPending].filter(Boolean));
      if (closing) await closing.catch(() => undefined);
      indexes.restore();
      await lifecycleHandler.dispose();
      await rm(lifecycleHome, { recursive: true, force: true });
    }
  });

  it('fresh exact 读取失败与 close/drain 重叠：409 mode_mismatch、零新增、close 不 clean', async () => {
    const domain = unique('canonical-queue-exact-read-close');
    const eventCount = (await app.eventLog.listEvents()).length;
    const edgeCount = (await app.graph.listEdges()).length;
    const vectorCount = vectorIndexCalls.length;
    const freshExactEntered = deferred();
    const releaseFreshExact = deferred();
    const originalListNodes = app.storage.listNodes.bind(app.storage);
    let freshExactIntercepted = false;
    const listNodes = jest.spyOn(app.storage, 'listNodes').mockImplementation(async (filter) => {
      if (!freshExactIntercepted && filter?.namespace === domain && filter?.type === undefined) {
        freshExactIntercepted = true;
        // 卡住锁内 fresh exact 读取，让 close/drain 先推进 generation，再让读取失败。
        freshExactEntered.resolve();
        await releaseFreshExact.promise;
        throw new Error('synthetic fresh exact read failure during close');
      }
      return originalListNodes(filter);
    });
    const lifecycleHome = await mkdtemp(join(tmpdir(), 'memory-capability-exact-read-close-'));
    const lifecycleHandler = createMemoryCapabilityHandler({
      home: lifecycleHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: { [CANONICAL_FLAG]: '1' },
    });
    let pending;
    let closing;
    try {
      await lifecycleHandler.prepare();
      const lifecycleToken = (await readCapabilityToken({ home: lifecycleHome, env: {} }))?.token;
      pending = callWriteResponse(lifecycleHandler, lifecycleToken, [entityItem({
        domain,
        name: 'Fresh Exact Read Failure During Close',
      })], agent, { requestId: unique('exact-read-close-request') });
      await freshExactEntered.promise;
      // drain 在读取仍挂起时超时；close 不得报告 clean。
      closing = lifecycleHandler.close({ timeoutMs: 20 });
      const closeResult = await closing;
      expect(closeResult.clean).toBe(false);
      expect(closeResult.active).toBeGreaterThan(0);
      releaseFreshExact.resolve();
      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        ok: false,
        error: {
          code: 'mode_mismatch',
          retryable: false,
          details: { operation: 'write.entity_resolution.exact' },
        },
      });
      expect(response.body.error.code).not.toBe('entity_resolution_unavailable');
      expect(await entitiesIn(domain)).toHaveLength(0);
      expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
      expect((await app.graph.listEdges())).toHaveLength(edgeCount);
      expect(vectorIndexCalls).toHaveLength(vectorCount);
    } finally {
      releaseFreshExact.resolve();
      if (pending) await pending.catch(() => undefined);
      if (closing) await closing.catch(() => undefined);
      listNodes.mockRestore();
      await lifecycleHandler.dispose();
      await rm(lifecycleHome, { recursive: true, force: true });
    }
  });

  it('普通 fresh exact 读取失败：同 domain 每个 entity 都 unavailable 且不创建，后续 domain 继续处理', async () => {
    const failedDomain = unique('canonical-queue-exact-read-failed');
    const healthyDomain = unique('canonical-queue-exact-read-healthy');
    const failedItems = [
      entityItem({ domain: failedDomain, name: 'Fresh Exact Failed A' }),
      entityItem({ domain: failedDomain, name: 'Fresh Exact Failed B' }),
    ];
    const healthyItem = entityItem({ domain: healthyDomain, name: 'Fresh Exact Healthy' });
    const originalListNodes = app.storage.listNodes.bind(app.storage);
    let freshExactFailed = false;
    const listNodes = jest.spyOn(app.storage, 'listNodes').mockImplementation(async (filter) => {
      if (!freshExactFailed && filter?.namespace === failedDomain && filter?.type === undefined) {
        freshExactFailed = true;
        throw new Error('synthetic fresh exact read failure');
      }
      return originalListNodes(filter);
    });
    const indexes = spyCanonicalEntityIndexes();
    try {
      const result = await write([...failedItems, healthyItem], agent);
      expect(result).toMatchObject({ created: 1, duplicates: 0, failed: 2, partial: true });
      expect(result.results.slice(0, 2)).toEqual([
        expect.objectContaining({
          status: 'failed',
          code: 'entity_resolution_unavailable',
          retryable: true,
          domain: failedDomain,
        }),
        expect.objectContaining({
          status: 'failed',
          code: 'entity_resolution_unavailable',
          retryable: true,
          domain: failedDomain,
        }),
      ]);
      expect(result.results[2]).toMatchObject({
        status: 'created',
        domain: healthyDomain,
        id: expect.any(String),
      });
      expect(indexes.callsIn(failedDomain)).toHaveLength(0);
      expect(await entitiesIn(failedDomain)).toHaveLength(0);
      expect(await entitiesIn(healthyDomain)).toHaveLength(1);
    } finally {
      listNodes.mockRestore();
      indexes.restore();
    }
  });
  it('retired survivor 不 NOOP：resolver 晚到的 retired 记录 fail-closed 且零创建', async () => {
    const domain = unique('canonical-retired-survivor');
    const first = await write([entityItem({ domain, name: 'Retired Survivor' })]);
    const entityId = first.results[0].id;
    await service.retireRecords([entityId], { now: Date.now(), reason: 'retired survivor' });
    const retiredNode = await app.graph.getNode(entityId);
    expect(retiredNode?.metadata?.lifecycleState).toBe('retired');

    const indexes = spyCanonicalEntityIndexes(service, () => ({
      status: 'unique',
      entity: retiredNode,
    }));
    try {
      const response = await callWriteResponse(handler, token, [
        entityItem({ domain, name: 'Retired Survivor' }),
      ]);
      expect(response.status).toBe(200);
      expect(response.body.data.results[0]).toMatchObject({
        status: 'failed',
        code: 'entity_resolution_unavailable',
        retryable: true,
      });
      expect(response.body.data).toMatchObject({ created: 0, failed: 1, partial: true });
      expect(await entitiesIn(domain)).toHaveLength(1);
      expect((await app.graph.getNode(entityId))?.metadata?.lifecycleState).toBe('retired');
    } finally {
      indexes.restore();
    }
  });
});

describe('P1a-3a 默认与公共边界', () => {
  it('没有内部 gate 时保留旧行为：不同 contentHash 的同 canonical 实体仍创建第二条', async () => {
    const offHome = await mkdtemp(join(tmpdir(), 'memory-capability-canonical-off-'));
    const offHandler = createMemoryCapabilityHandler({
      home: offHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      env: {},
    });
    const indexes = spyCanonicalEntityIndexes();
    const listNodes = jest.spyOn(app.storage, 'listNodes');
    let domain;
    try {
      await offHandler.prepare();
      const offToken = (await readCapabilityToken({ home: offHome, env: {} }))?.token;
      domain = unique('canonical-default-off');
      const first = await callWrite(offHandler, offToken, [entityItem({ domain, name: 'Default Off' })]);
      const second = await callWrite(offHandler, offToken, [entityItem({
        domain,
        name: '  ＤＥＦＡＵＬＴ   OFF ',
        description: 'legacy new hash creates without canonical gate',
      })]);
      expect(first.results[0].status).toBe('created');
      expect(second.results[0].status).toBe('created');
      expect(second.results[0].id).not.toBe(first.results[0].id);
      expect(indexes.calls).toHaveLength(0);
      // gate-off 只有原有请求初始索引，不得增加 scoped fresh exact 扫描。
      expect(listNodes.mock.calls.some(([filter]) =>
        filter?.namespace === domain && filter?.type === undefined)).toBe(false);
      expect(await entitiesIn(domain)).toHaveLength(2);
    } finally {
      listNodes.mockRestore();
      indexes.restore();
      await offHandler.dispose();
      await rm(offHome, { recursive: true, force: true });
    }
  });

  it('public memory_write 仍只有五类，entity/model-only 扩展没有进入公共 schema', async () => {
    const publicWrite = TOOL_SPECS.find((spec) => spec.name === 'memory_write');
    expect(publicWrite).toBeDefined();
    for (const type of ['fact', 'preference', 'episode', 'skill', 'observation']) {
      expect(publicWrite.inputSchema.safeParse({ items: [{ type, content: 'unchanged' }] }).success).toBe(true);
    }
    expect(publicWrite.inputSchema.safeParse({
      items: [{ type: 'entity', content: 'still rejected' }],
    }).success).toBe(false);
    expect(publicWrite.inputSchema.safeParse({
      items: [{ type: 'model', content: 'still rejected' }],
    }).success).toBe(false);
  });
});
