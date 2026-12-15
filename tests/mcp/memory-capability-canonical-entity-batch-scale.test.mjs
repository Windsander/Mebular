// P1a-3c-1 性能证据（test-only）：10k 同域 entity，100 条/批 capability write。
//
// 只验证 gate=1 的批量 canonical resolver；不改生产默认值/gate/public/wire/benchmark。
// 真实链路：Mebular + MemoryService + startHttpServer + CapabilityClient HTTP。
// fixture seeding 走 MemoryService.writeRecords，不计入测量；所有测量写入走真实
// capability `/write` 批量 items。若客户端 5s 超时，等待服务端真实完成并记录，不隐藏。
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { cpus, totalmem, freemem } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { CapabilityClient } from '../../packages/memory-runtime/src/sidecar/capability-client.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

const CANONICAL_FLAG = 'MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION';
const CLIENT_TIMEOUT_MS = 5000;
const SEED_ENTITIES = 10_000;
const BATCH_SIZE = 100;
const ROUNDS = 20;
const SETTLE_DEADLINE_MS = 120_000;
const agent = { type: 'agent', agentId: 'opencode' };
const savedCanonicalFlag = process.env[CANONICAL_FLAG];
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

let home;
let app;
let service;
let server;
let base;
let token;
let client;
let sequence = 0;

function unique(label) {
  sequence += 1;
  return `${label}-${sequence}-${Date.now().toString(36)}`;
}

function uniqueDomain(label) {
  return `p1a3c1-scale-${label}-${unique('domain')}`.toLowerCase();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function entityItem({
  name,
  domain,
  description,
  aliases,
  clientItemId = unique('p1a3c1-scale-client'),
}) {
  return {
    clientItemId,
    domain,
    kind: 'entity',
    content: {
      entityType: 'organization',
      name,
      ...(description !== undefined ? { description } : {}),
      ...(aliases !== undefined ? { properties: { aliases } } : {}),
    },
    provenance: { source: 'runtime', extractor: 'host' },
  };
}

async function entitiesIn(domain) {
  return (await app.storage.listNodes({ namespace: domain }))
    .filter((node) => node.type === 'entity' && !node.deletedAt);
}

/** fixture seeding：只建真实 entity 节点/事件，不经过测量中的 capability 写入路径。 */
async function seedEntities(domain, targetCount) {
  const startedAt = performance.now();
  // AB durable batch 上限：500 ops；每条 entity record = event + projection 2 ops。
  for (let from = 0; from < targetCount; from += 200) {
    const chunk = Math.min(200, targetCount - from);
    const records = Array.from({ length: chunk }, (_, offset) => {
      const index = from + offset;
      return {
        kind: 'entity',
        content: {
          entityType: 'organization',
          name: `Seed Entity ${index}`,
          description: `seed ${index}`,
          properties: { aliases: [`seed-alias-${index}`] },
        },
        namespace: domain,
        metadata: {
          kind: 'entity',
          seeded: true,
          clientItemId: `seed-client-${index}`,
          contentHash: `seedhash-${String(index).padStart(8, '0')}${'f'.repeat(40)}`,
        },
      };
    });
    await withLegacyPermit(service, (permit) => service.writeRecords(records, { permit }));
  }
  const entities = await entitiesIn(domain);
  if (entities.length !== targetCount) {
    throw new Error(`[p1a-3c-1 scale] seed expected ${targetCount}, got ${entities.length}`);
  }
  return { seedMs: performance.now() - startedAt, entities: entities.length };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)];
}

function summarize(values) {
  if (values.length === 0) {
    return { n: 0, min: null, p50: null, p95: null, max: null, mean: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    n: sorted.length,
    min: round1(sorted[0]),
    p50: round1(percentile(sorted, 50)),
    p95: round1(percentile(sorted, 95)),
    max: round1(sorted[sorted.length - 1]),
    mean: round1(sum / sorted.length),
  };
}

function round1(value) {
  return value === null ? null : Math.round(value * 10) / 10;
}

function logProbe(kind, payload) {
  console.log(`[p1a-3c-1-scale] ${JSON.stringify({ kind, at: new Date().toISOString(), ...payload })}`);
}

function environmentInfo() {
  const cpuList = cpus();
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpuList[0]?.model ?? 'unknown',
    cpuCount: cpuList.length,
    totalMemGiB: round1(totalmem() / (1024 ** 3)),
    freeMemGiB: round1(freemem() / (1024 ** 3)),
    pid: process.pid,
    jestWorkerId: process.env.JEST_WORKER_ID ?? null,
    singleProcess: true,
    clientTimeoutMs: CLIENT_TIMEOUT_MS,
    canonicalGate: process.env[CANONICAL_FLAG] ?? null,
  };
}

async function waitForEntities(domain, predicate, expected, deadlineMs) {
  const startedAt = performance.now();
  let matched = 0;
  let polls = 0;
  while (performance.now() - startedAt < deadlineMs) {
    const entities = await entitiesIn(domain);
    polls += 1;
    matched = entities.filter(predicate).length;
    if (matched >= expected) {
      return { matched, settleMs: performance.now() - startedAt, timedOut: false, polls };
    }
    await sleep(100);
  }
  return { matched, settleMs: performance.now() - startedAt, timedOut: true, polls };
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'memory-capability-canonical-batch-scale-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  delete process.env.MEBULAR_CAPABILITY_TOKEN;
  process.env[CANONICAL_FLAG] = '1';

  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-p1a-3c-1-scale',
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
      deviceId: 'device-p1a-3c-1-scale',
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
  client = new CapabilityClient({
    baseUrl: `${base}/internal/memory/v1`,
    token,
    retries: 0,
    retryDelayMs: 0,
  });
  expect(client.timeoutMs).toBe(CLIENT_TIMEOUT_MS);
  logProbe('environment', environmentInfo());
}, 60_000);

afterAll(async () => {
  await server?.close().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  if (savedCanonicalFlag === undefined) delete process.env[CANONICAL_FLAG];
  else process.env[CANONICAL_FLAG] = savedCanonicalFlag;
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
  if (home) await rm(home, { recursive: true, force: true });
}, 60_000);

describe('P1a-3c-1 batch canonical scale: 10k domain / 100 items', () => {
  it(`10k 预置 entity 后 ${ROUNDS} 轮 × ${BATCH_SIZE} 条 batch：p95 < 2.5s、max < 5s、0 dead/duplicate`, async () => {
    const domain = uniqueDomain('10k');
    const seed = await seedEntities(domain, SEED_ENTITIES);
    logProbe('seed', {
      domain,
      entities: seed.entities,
      seedMs: round1(seed.seedMs),
    });

    // 只读预热：让文件页/内存映射热起来；不计入测量。
    for (let index = 0; index < 3; index += 1) {
      const warmup = service.createCanonicalEntityWriteIndex(domain);
      await warmup.load();
      expect((await warmup.resolve([`warmup-${index}`])).status).toBe('none');
    }

    const rounds = [];
    const durations = [];
    let duplicateTotal = 0;
    let failedTotal = 0;
    let createdTotal = 0;
    let deadTotal = 0;

    for (let round = 1; round <= ROUNDS; round += 1) {
      const names = Array.from(
        { length: BATCH_SIZE },
        (_, index) => `Scale 10k R${round} Entity ${index}`,
      );
      const items = names.map((name, index) => entityItem({
        domain,
        name,
        description: `scale 10k round ${round} entity ${index}`,
        aliases: [`scale-10k-r${round}-alias-${index}`],
      }));
      const beforeEntities = (await entitiesIn(domain)).length;
      const startedAt = performance.now();
      let response;
      let error;
      try {
        response = await client.write({ actor: agent, items });
      } catch (caught) {
        error = caught;
      }
      const clientMs = performance.now() - startedAt;
      const createdNames = new Set(names);
      const eventual = await waitForEntities(
        domain,
        (node) => createdNames.has(node.content?.name),
        BATCH_SIZE,
        SETTLE_DEADLINE_MS,
      );
      const afterEntities = (await entitiesIn(domain)).length;
      const records = response?.data?.results ?? [];
      const createdByResult = records.filter((entry) => entry?.status === 'created').length;
      const duplicatesByResult = records.filter((entry) => entry?.status === 'duplicate').length;
      const failedByResult = records.filter((entry) => entry?.status === 'failed').length;
      const measuredMs = error ? clientMs + eventual.settleMs : clientMs;
      durations.push(measuredMs);
      createdTotal += createdByResult;
      duplicateTotal += duplicatesByResult;
      failedTotal += failedByResult;
      const dead = eventual.timedOut || eventual.matched < BATCH_SIZE || failedByResult > 0;
      if (dead) deadTotal += 1;
      const roundResult = {
        round,
        clientMs: round1(clientMs),
        measuredMs: round1(measuredMs),
        timedOut: Boolean(error),
        ...(error ? { errorCode: error?.code ?? 'unknown', retryable: error?.retryable === true } : {}),
        created: createdByResult,
        duplicates: duplicatesByResult,
        failed: failedByResult,
        createdDelta: afterEntities - beforeEntities,
        beforeEntities,
        afterEntities,
        eventual: {
          matched: eventual.matched,
          settleMs: round1(eventual.settleMs),
          timedOut: eventual.timedOut,
        },
        within5s: !error && clientMs < CLIENT_TIMEOUT_MS,
      };
      rounds.push(roundResult);
      logProbe('batch-round', roundResult);

      if (error) {
        // 客户端超时不隐藏：服务端真实 completion 必须由 eventual 证明。
        expect(eventual.timedOut).toBe(false);
        expect(eventual.matched).toBe(BATCH_SIZE);
      } else {
        expect(response?.data).toMatchObject({
          created: BATCH_SIZE,
          duplicates: 0,
          failed: 0,
          partial: false,
        });
        expect(createdByResult).toBe(BATCH_SIZE);
        expect(duplicatesByResult).toBe(0);
        expect(failedByResult).toBe(0);
        expect(afterEntities - beforeEntities).toBe(BATCH_SIZE);
        expect(roundResult.within5s).toBe(true);
      }
    }

    const summary = {
      scale: SEED_ENTITIES,
      domain,
      rounds: ROUNDS,
      batchSize: BATCH_SIZE,
      request: summarize(durations),
      createdTotal,
      duplicateTotal,
      failedTotal,
      deadTotal,
      finalEntities: (await entitiesIn(domain)).length,
      expectedEntities: SEED_ENTITIES + ROUNDS * BATCH_SIZE,
    };
    logProbe('summary', summary);

    expect(summary.finalEntities).toBe(summary.expectedEntities);
    expect(createdTotal).toBe(ROUNDS * BATCH_SIZE);
    // 真实结果：0 duplicate、0 failed、0 dead；若出现必须失败而不是隐藏。
    expect(duplicateTotal).toBe(0);
    expect(failedTotal).toBe(0);
    expect(deadTotal).toBe(0);
    // 验收阈值：p95 < 2500ms，max < 5000ms（20 轮，p95 不是仅取 max）。
    expect(summary.request.p95).toBeLessThan(2500);
    expect(summary.request.max).toBeLessThan(5000);
  }, 300_000);
});
