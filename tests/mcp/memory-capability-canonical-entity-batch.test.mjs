// P1a-3c-1：capability `/write` 批量 canonical entity resolver。
//
// 真实 Mebular + MemoryService + capability handler；不启动 sidecar、网络同步或模型。
// 覆盖 batch 快照复用、create 后 add、NOOP 不持久绑定、快照失败统一 unavailable、
// all-exact 零 alias 读取、fallback、gate-off 与 close/drain generation。
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

const CANONICAL_FLAG = 'MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION';
const agent = { type: 'agent', agentId: 'opencode' };
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
let home;
let app;
let service;
let handler;
let token;
let sequence = 0;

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

function entityItem({
  name,
  domain = 'default',
  entityType = 'organization',
  properties,
  description,
  clientItemId = unique('batch-client'),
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

/** 观察批量 canonical 索引 resolve；不改变语义。 */
function spyCanonicalEntityIndexes(targetService, intercept = null) {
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

function write(items) {
  return callWrite(handler, token, items);
}

async function seedEntity(item) {
  const [stored] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'entity',
    content: item.content,
    namespace: item.domain,
    metadata: { kind: 'entity', seeded: true },
  }], { permit }));
  expect(stored?.node).toBeDefined();
  return stored.node;
}

async function entitiesIn(domain) {
  return (await app.storage.listNodes({ namespace: domain }))
    .filter((node) => node.type === 'entity' && !node.deletedAt);
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'memory-capability-canonical-entity-batch-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-p1a-3c-1',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);
  handler = createMemoryCapabilityHandler({
    home,
    getConfig: () => ({ memoryRuntime: { enabled: true } }),
    getApp: () => app,
    getService: () => service,
    getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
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

describe('P1a-3c-1 batch canonical resolver（gate=1）', () => {
  it('batch resolver 保持 none/unique/ambiguous/空 key/normalize/entityType 语义', async () => {
    const domain = unique('batch-resolver');
    const sharedA = await seedEntity(entityItem({
      domain,
      name: 'Shared A',
      properties: { aliases: ['shared-alias'] },
    }));
    const sharedB = await seedEntity(entityItem({
      domain,
      name: 'Shared B',
      properties: { aliases: ['shared-alias'] },
    }));
    await seedEntity(entityItem({ domain, name: 'Alpha Union' }));
    await seedEntity(entityItem({ domain, name: 'Beta Union' }));
    const uniqueEntity = await seedEntity(entityItem({
      domain,
      name: 'Unique Target',
      properties: { aliases: ['unique-alias'] },
    }));
    await seedEntity(entityItem({ domain, name: 'Typed Batch', entityType: 'organization' }));

    const result = await write([
      // 单 key 多命中
      entityItem({ domain, name: 'Incoming Shared', properties: { alias: ' SHARED-ALIAS ' } }),
      // 跨 key 并集多 ID
      entityItem({
        domain,
        name: 'Alpha Union',
        properties: { entityKey: 'Beta Union' },
        description: 'union hash',
      }),
      // 归一化 alias 唯一命中
      entityItem({ domain, name: 'Other Display', properties: { aliases: ['  UNIQUE-ALIAS '] } }),
      // none -> create
      entityItem({ domain, name: 'Brand New Batch Entity' }),
      // entityType 冲突
      entityItem({
        domain,
        name: '  ＴＹＰＥＤ   BATCH ',
        entityType: 'tool',
        description: 'new hash',
      }),
      // 空 normalized key
      entityItem({ domain, name: '「」', properties: { aliases: ['()', '   '] } }),
    ]);

    expect(result).toMatchObject({ created: 1, duplicates: 1, failed: 4, partial: true });
    expect(result.results[0]).toMatchObject({
      status: 'failed', code: 'entity_ambiguous', retryable: false, domain,
    });
    expect(result.results[1]).toMatchObject({ status: 'failed', code: 'entity_ambiguous' });
    expect(result.results[2]).toMatchObject({ status: 'duplicate', id: uniqueEntity.id });
    expect(result.results[3]).toMatchObject({ status: 'created' });
    expect(result.results[4]).toMatchObject({ status: 'failed', code: 'entity_type_conflict', retryable: false });
    expect(result.results[5]).toMatchObject({ status: 'failed', code: 'entity_key_empty', retryable: false });
    // 6 条 seed + 1 条真实 create；ambiguous/空 key/type conflict 均零创建。
    const entities = await entitiesIn(domain);
    expect(entities).toHaveLength(7);
    expect(entities.map((node) => node.id)).toEqual(expect.arrayContaining([sharedA.id, sharedB.id]));
    expect(entities.some((node) => node.content.name === 'Brand New Batch Entity')).toBe(true);
  });

  it('archived exact 仍 duplicate；archived/deleted/internal 不作为批量 canonical eligible', async () => {
    const domain = unique('batch-lifecycle');
    const archivedCreated = await write([entityItem({ domain, name: 'Batch Archived' })]);
    const archivedId = archivedCreated.results[0].id;
    await withLegacyPermit(service, (permit) => service.archive([archivedId], true, { permit }));

    const exact = await write([entityItem({ domain, name: 'Batch Archived' })]);
    expect(exact.results[0]).toMatchObject({ status: 'duplicate', id: archivedId });

    const changedHash = entityItem({
      domain,
      name: '  ＢＡＴＣＨ   ARCHIVED ',
      description: 'new hash',
    });
    const archivedMiss = await write([changedHash]);
    expect(archivedMiss.results[0].status).toBe('created');
    expect(archivedMiss.results[0].id).not.toBe(archivedId);

    const internal = await seedEntity(entityItem({ domain, name: 'Batch Internal' }));
    const internalNode = await app.graph.getNode(internal.id);
    await app.graph.updateNode(internal.id, {
      metadata: { ...internalNode.metadata, internal: true },
    });
    const deleted = await seedEntity(entityItem({ domain, name: 'Batch Deleted' }));
    await withLegacyPermit(service, (permit) => service.delete([deleted.id], { permit }));

    const ineligible = await write([
      entityItem({ domain, name: 'Batch Internal', description: 'new hash' }),
      entityItem({ domain, name: 'Batch Deleted', description: 'new hash' }),
    ]);
    expect(ineligible).toMatchObject({ created: 2, duplicates: 0, failed: 0 });
    const ids = ineligible.results.map((entry) => entry.id);
    expect(ids).not.toContain(internal.id);
    expect(ids).not.toContain(deleted.id);
    // archived 原/新、internal 原/新、deleted 的新建记录共 5 条非墓碑 entity。
    expect(await entitiesIn(domain)).toHaveLength(5);
  });

  it('100 条同域 batch：fresh exact 1 次、canonical index 1 次、无 per-item listByType', async () => {
    const domain = unique('batch-hundred');
    const items = Array.from({ length: 100 }, (_, index) => entityItem({
      domain,
      name: `Batch Hundred Entity ${index}`,
      description: `batch hundred ${index}`,
      properties: { aliases: [`batch-hundred-alias-${index}`] },
    }));
    const originalListNodes = app.storage.listNodes.bind(app.storage);
    const calls = [];
    const spy = jest.spyOn(app.storage, 'listNodes').mockImplementation(async (filter) => {
      calls.push(filter);
      return originalListNodes(filter);
    });
    try {
      const result = await write(items);
      expect(result).toMatchObject({ created: 100, duplicates: 0, failed: 0, partial: false });
      expect(new Set(result.results.map((entry) => entry.id)).size).toBe(100);

      const fullGraph = calls.filter((filter) => filter === undefined);
      const freshDomain = calls.filter((filter) =>
        filter?.namespace === domain && filter?.type === undefined);
      const canonicalDomain = calls.filter((filter) =>
        filter?.namespace === domain && filter?.type === 'entity');
      expect(fullGraph).toHaveLength(0);
      expect(freshDomain).toHaveLength(1);
      expect(canonicalDomain).toHaveLength(1);
      expect(calls.filter((filter) =>
        filter?.namespace === domain
        && filter?.type !== undefined
        && filter?.type !== 'entity')).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
    expect(await entitiesIn(domain)).toHaveLength(100);
  });

  it('all-exact batch：canonical index 0 次，100 duplicate 同 ID', async () => {
    const domain = unique('batch-all-exact');
    const items = Array.from({ length: 100 }, (_, index) => entityItem({
      domain,
      name: `Batch Exact Entity ${index}`,
      description: `batch exact ${index}`,
    }));
    const created = await write(items);
    expect(created).toMatchObject({ created: 100, duplicates: 0, failed: 0 });
    const createdIds = new Set(created.results.map((entry) => entry.id));

    const originalListNodes = app.storage.listNodes.bind(app.storage);
    const calls = [];
    const spy = jest.spyOn(app.storage, 'listNodes').mockImplementation(async (filter) => {
      calls.push(filter);
      return originalListNodes(filter);
    });
    try {
      const duplicate = await write(items);
      expect(duplicate).toMatchObject({ created: 0, duplicates: 100, failed: 0 });
      expect(duplicate.results.every((entry) => entry.duplicate === true)).toBe(true);
      expect(duplicate.results.every((entry) => createdIds.has(entry.id))).toBe(true);
      const freshDomain = calls.filter((filter) =>
        filter?.namespace === domain && filter?.type === undefined);
      const canonicalDomain = calls.filter((filter) =>
        filter?.namespace === domain && filter?.type === 'entity');
      expect(freshDomain).toHaveLength(1);
      // 全 exact 不需要 alias 快照。
      expect(canonicalDomain).toHaveLength(0);
      expect(calls.filter((filter) => filter === undefined)).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
    expect(await entitiesIn(domain)).toHaveLength(100);
  });

  it('同批前 create、后同名/alias：1 created + 2 duplicate 同 ID', async () => {
    const domain = unique('batch-create-then-dup');
    const first = entityItem({
      domain,
      name: 'Batch Same Entity',
      description: 'first hash',
      properties: { aliases: ['batch-same-alias'] },
    });
    const sameName = entityItem({
      domain,
      name: '  ＢＡＴＣＨ   SAME   ENTITY ',
      description: 'same name new hash',
    });
    const sameAlias = entityItem({
      domain,
      name: 'Different Display',
      description: 'alias new hash',
      properties: { alias: ' BATCH-SAME-ALIAS ' },
    });
    const result = await write([first, sameName, sameAlias]);
    expect(result).toMatchObject({ created: 1, duplicates: 2, failed: 0, partial: false });
    const id = result.results[0].id;
    expect(result.results[1]).toMatchObject({ status: 'duplicate', id });
    expect(result.results[2]).toMatchObject({ status: 'duplicate', id });
    expect(await entitiesIn(domain)).toHaveLength(1);
  });

  it('单 item resolver 失败不毒化同 batch 后续 exact/unique/create', async () => {
    const domain = unique('batch-failure-isolation');
    const exactItem = entityItem({ domain, name: 'Failure Isolation Exact' });
    const exact = await write([exactItem]);
    const exactId = exact.results[0].id;
    const uniqueTarget = await seedEntity(entityItem({
      domain,
      name: 'Failure Isolation Alias',
      properties: { aliases: ['failure-isolation-alias'] },
    }));

    let domainCalls = 0;
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace === domain) {
        domainCalls += 1;
        if (domainCalls === 1) throw new Error('synthetic item resolver failure');
      }
      return originalResolve(keys);
    });
    try {
      const result = await write([
        entityItem({
          domain,
          name: 'Failure Isolation New',
          description: 'first resolver fails',
        }),
        exactItem,
        entityItem({
          domain,
          name: 'Other Display',
          description: 'unique alias after failure',
          properties: { aliases: [' FAILURE-ISOLATION-ALIAS '] },
        }),
        entityItem({
          domain,
          name: 'Failure Isolation Created',
          description: 'create after failure',
        }),
      ]);
      expect(result).toMatchObject({ created: 1, duplicates: 2, failed: 1, partial: true });
      expect(result.results[0]).toMatchObject({
        status: 'failed', code: 'entity_resolution_unavailable', retryable: true,
      });
      // exact 不依赖 resolver；unique alias 与后续 create 也不能被前一 item 的失败阻断。
      expect(result.results[1]).toMatchObject({ status: 'duplicate', id: exactId });
      expect(result.results[2]).toMatchObject({ status: 'duplicate', id: uniqueTarget.id });
      expect(result.results[3]).toMatchObject({ status: 'created' });
      expect(domainCalls).toBe(3);
      expect(await entitiesIn(domain)).toHaveLength(3);
    } finally {
      indexes.restore();
    }
  });

  it('batch 快照读取失败保持 exact-first：live/archived exact 仍 duplicate，新 key unavailable，空 key entity_key_empty，零创建且可重试', async () => {
    const domain = unique('batch-snapshot-failure');
    const exactItem = entityItem({ domain, name: 'Snapshot Exact Survivor' });
    const seeded = await write([exactItem]);
    const seededId = seeded.results[0].id;
    const archivedItem = entityItem({ domain, name: 'Snapshot Archived Survivor' });
    const archivedSeeded = await write([archivedItem]);
    const archivedId = archivedSeeded.results[0].id;
    await withLegacyPermit(service, (permit) => service.archive([archivedId], true, { permit }));

    const batch = [
      exactItem,
      archivedItem,
      entityItem({ domain, name: 'Snapshot New Entity' }),
      entityItem({ domain, name: '「」', properties: { aliases: ['()', '  '] } }),
    ];

    const originalListNodes = app.storage.listNodes.bind(app.storage);
    let failedOnce = false;
    const spy = jest.spyOn(app.storage, 'listNodes').mockImplementation(async (filter) => {
      if (!failedOnce && filter?.namespace === domain && filter?.type === 'entity') {
        failedOnce = true;
        throw new Error('synthetic canonical snapshot failure');
      }
      return originalListNodes(filter);
    });
    try {
      const failed = await write(batch);
      expect(failed).toMatchObject({ created: 0, duplicates: 2, failed: 2, partial: true });
      // exact-first：快照失败也不得把已命中的 exact（含 archived）改写成 unavailable。
      expect(failed.results[0]).toMatchObject({ status: 'duplicate', id: seededId });
      expect(failed.results[1]).toMatchObject({ status: 'duplicate', id: archivedId });
      expect(failed.results[2]).toMatchObject({
        status: 'failed', code: 'entity_resolution_unavailable', retryable: true,
      });
      expect(failed.results[3]).toMatchObject({
        status: 'failed', code: 'entity_key_empty', retryable: false,
      });
      expect(await entitiesIn(domain)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }

    const retry = await write(batch);
    expect(retry).toMatchObject({ created: 1, duplicates: 2, failed: 1, partial: true });
    expect(retry.results[0]).toMatchObject({ status: 'duplicate', id: seededId });
    expect(retry.results[1]).toMatchObject({ status: 'duplicate', id: archivedId });
    expect(retry.results[2]).toMatchObject({ status: 'created' });
    expect(retry.results[3]).toMatchObject({ status: 'failed', code: 'entity_key_empty' });
    expect(await entitiesIn(domain)).toHaveLength(3);
  });

  it('方法缺失回退旧 resolver：单 item 与 batch 都保持可用', async () => {
    const fallbackHome = await mkdtemp(join(tmpdir(), 'memory-capability-fallback-resolver-'));
    const fallbackService = {
      writeRecords: service.writeRecords.bind(service),
      resolveCanonicalEntityForWrite: service.resolveCanonicalEntityForWrite.bind(service),
      supersedeRecords: service.supersedeRecords.bind(service),
      stats: service.stats.bind(service),
      status: service.status.bind(service),
    };
    expect(fallbackService.createCanonicalEntityWriteIndex).toBeUndefined();
    const fallbackHandler = createMemoryCapabilityHandler({
      home: fallbackHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => fallbackService,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: { [CANONICAL_FLAG]: '1' },
    });
    const resolver = jest.spyOn(fallbackService, 'resolveCanonicalEntityForWrite');
    const domain = unique('batch-fallback');
    try {
      await fallbackHandler.prepare();
      const fallbackToken = (await readCapabilityToken({ home: fallbackHome, env: {} }))?.token;
      const first = await callWrite(fallbackHandler, fallbackToken, [
        entityItem({ domain, name: 'Fallback Entity' }),
      ]);
      expect(first.results[0].status).toBe('created');
      const second = await callWrite(fallbackHandler, fallbackToken, [
        entityItem({ domain, name: '  ＦＡＬＬＢＡＣＫ   ENTITY ', description: 'new hash' }),
      ]);
      expect(second.results[0]).toMatchObject({ status: 'duplicate', id: first.results[0].id });
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(await entitiesIn(domain)).toHaveLength(1);
    } finally {
      resolver.mockRestore();
      await fallbackHandler.dispose();
      await rm(fallbackHome, { recursive: true, force: true });
    }
  });

  it('多 domain batch 保持原 index 顺序；每个连续 domain batch 各一次 fresh exact/索引', async () => {
    const domainA = unique('batch-multi-a');
    const domainB = unique('batch-multi-b');
    const firstA = entityItem({ domain: domainA, name: 'Multi A', description: 'first' });
    const firstB = entityItem({ domain: domainB, name: 'Multi B' });
    const duplicateA = entityItem({ domain: domainA, name: 'Multi A', description: 'diff hash' });
    const indexes = spyCanonicalEntityIndexes(service);
    const originalListNodes = app.storage.listNodes.bind(app.storage);
    const calls = [];
    const listNodes = jest.spyOn(app.storage, 'listNodes').mockImplementation(async (filter) => {
      calls.push(filter);
      return originalListNodes(filter);
    });
    try {
      const result = await write([firstA, firstB, duplicateA]);
      expect(result).toMatchObject({ created: 2, duplicates: 1, failed: 0, partial: false });
      expect(result.results.map((entry) => entry.status)).toEqual(['created', 'created', 'duplicate']);
      expect(result.results[2].id).toBe(result.results[0].id);
      expect(indexes.calls.map((entry) => entry.namespace)).toEqual([domainA, domainB, domainA]);
      const freshA = calls.filter((filter) =>
        filter?.namespace === domainA && filter?.type === undefined);
      const freshB = calls.filter((filter) =>
        filter?.namespace === domainB && filter?.type === undefined);
      expect(freshA).toHaveLength(2);
      expect(freshB).toHaveLength(1);
      expect(calls.filter((filter) => filter === undefined)).toHaveLength(0);
    } finally {
      listNodes.mockRestore();
      indexes.restore();
    }
  });

  it('gate-off 保持旧行为：全图 exact 1 次、无 fresh domain/alias 索引', async () => {
    const offHome = await mkdtemp(join(tmpdir(), 'memory-capability-batch-off-'));
    const offHandler = createMemoryCapabilityHandler({
      home: offHome,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
    });
    const domain = unique('batch-gate-off');
    const items = Array.from({ length: 100 }, (_, index) => entityItem({
      domain,
      name: `Batch Off Entity ${index}`,
      description: `batch off ${index}`,
    }));
    const originalListNodes = app.storage.listNodes.bind(app.storage);
    const calls = [];
    const listNodes = jest.spyOn(app.storage, 'listNodes').mockImplementation(async (filter) => {
      calls.push(filter);
      return originalListNodes(filter);
    });
    const indexes = spyCanonicalEntityIndexes(service);
    try {
      await offHandler.prepare();
      // Prepare performs the PR-3b DeletionLedger graph rebuild scan; reset for the write-path assertion.
      calls.length = 0;
      const offToken = (await readCapabilityToken({ home: offHome, env: {} }))?.token;
      const result = await callWrite(offHandler, offToken, items);
      expect(result).toMatchObject({ created: 100, duplicates: 0, failed: 0 });
      expect(calls.filter((filter) => filter === undefined)).toHaveLength(1);
      expect(calls.filter((filter) => filter?.namespace === domain)).toHaveLength(0);
      expect(indexes.calls).toHaveLength(0);
      expect(await entitiesIn(domain)).toHaveLength(100);
    } finally {
      indexes.restore();
      listNodes.mockRestore();
      await offHandler.dispose();
      await rm(offHome, { recursive: true, force: true });
    }
  });

  it('close/drain 期间 batch resolver 后不再 create，零新增', async () => {
    const domain = unique('batch-close');
    const items = [
      entityItem({ domain, name: 'Batch Close A' }),
      entityItem({ domain, name: 'Batch Close B' }),
    ];
    const eventCount = (await app.eventLog.listEvents()).length;
    const resolverGate = deferred();
    const resolverEntered = deferred();
    const indexes = spyCanonicalEntityIndexes(service, async ({ namespace, keys, originalResolve }) => {
      if (namespace !== domain) return originalResolve(keys);
      resolverEntered.resolve();
      await resolverGate.promise;
      return originalResolve(keys);
    });
    const lifecycleHome = await mkdtemp(join(tmpdir(), 'memory-capability-batch-close-'));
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
      pending = callWriteResponse(lifecycleHandler, lifecycleToken, items, agent, {
        requestId: unique('batch-close-request'),
      });
      await resolverEntered.promise;
      closing = lifecycleHandler.close({ timeoutMs: 2000 });
      resolverGate.resolve();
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
      expect(indexes.callsIn(domain)).toHaveLength(1);
      expect(await entitiesIn(domain)).toHaveLength(0);
      expect((await app.eventLog.listEvents())).toHaveLength(eventCount);
    } finally {
      resolverGate.resolve();
      if (pending) await pending.catch(() => undefined);
      if (closing) await closing.catch(() => undefined);
      indexes.restore();
      await lifecycleHandler.dispose();
      await rm(lifecycleHome, { recursive: true, force: true });
    }
  });
});
