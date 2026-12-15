// W1-B 真实链路契约：真实 Mebular + MemoryService + capability HTTP
// + 真实 SettlementRuntime/SidecarServer 的 `/context` HTTP 路由（不是直接调 RecallService）。
// 验证：query 与 search 同 ID 时 provenance/reasons 合并事实保留，
// 且默认 relevance/final 仍按既有公式（lexicalRelevance 不进入默认分）。

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { CapabilityClient } from '../../packages/memory-runtime/src/sidecar/capability-client.js';
import { defaultSidecarConfig } from '../../packages/memory-runtime/src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../packages/memory-runtime/src/sidecar/domains.js';
import { SidecarLocalLayer } from '../../packages/memory-runtime/src/sidecar/local-layer.js';
import { SettlementRuntime } from '../../packages/memory-runtime/src/sidecar/settlement.js';
import { SidecarServer } from '../../packages/memory-runtime/src/sidecar/server.js';
import { withLegacyPermit } from '../helpers/legacy-write-compat.js';

const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

const HOST_TOKEN = 'host-token-w1b';
const QUERY = 'w1bprobe zephyr release notes version history';

let home;
let app;
let service;
let server;
let base;
let token;
let local;
let client;
let runtime;
let sidecar;
let seedFact;
let neighborFact;

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${HOST_TOKEN}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'w1b-provenance-merge-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  delete process.env.MEBULAR_CAPABILITY_TOKEN;

  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-w1b',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);

  const [hub] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'entity',
    namespace: 'user',
    content: {
      entityType: 'concept',
      name: 'w1bmergehub',
      properties: { aliases: ['w1bmergehub'] },
    },
  }], { permit }));
  [seedFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: 'user',
    content: {
      subject: 'w1bmergehub',
      predicate: 'status',
      object: 'w1bprobe zephyr release ready',
      confidence: 0.9,
    },
    relatedTo: [hub.id],
  }], { permit }));
  [neighborFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: 'user',
    content: {
      subject: 'w1bmergehub',
      predicate: 'spoke',
      object: 'w1b graph neighbor only',
      confidence: 0.9,
    },
    relatedTo: [hub.id],
  }], { permit }));

  server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-w1b',
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
  });
  base = `http://127.0.0.1:${server.port}`;
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  expect(typeof token).toBe('string');

  local = new SidecarLocalLayer({ root: join(home, 'memory-runtime') });
  await local.init();
  client = new CapabilityClient({
    baseUrl: base,
    token,
    retries: 0,
    retryDelayMs: 0,
  });
  const config = defaultSidecarConfig();
  config.http.port = 0;
  // off/baseline：不启用介入 planner；仍走正常候选选择与注入。
  config.model.sourcePresent = false;
  const identity = {
    cloudId: 'cl_w1b',
    profileId: 'default',
    hostId: 'h_w1b',
    deviceId: 'device-w1b',
  };
  runtime = new SettlementRuntime({
    config,
    local,
    client,
    identity,
    policy: defaultSidecarPolicy(),
    autoStartReplayer: false,
  });
  await runtime.init();
  sidecar = new SidecarServer({
    config,
    hostToken: HOST_TOKEN,
    identity,
    ingest: runtime,
    namespaces: runtime,
    recall: runtime,
    objects: runtime,
  });
  await sidecar.listen();
});

afterAll(async () => {
  await sidecar?.close().catch(() => undefined);
  await runtime?.stop().catch(() => undefined);
  await server?.close().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  if (home) await rm(home, { recursive: true, force: true });
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
});

describe('W1-B real core → capability HTTP → sidecar /context HTTP', () => {
  it('query+search 同 ID 的 provenance/reasons 经真实 HTTP 合并，默认 relevance/final 不变', async () => {
    const actor = { type: 'agent', agentId: 'opencode' };
    const domains = ['user'];

    // 1) 真实 capability：/query 给出 lexical direct；同域 graph 扩展给出 neighbor。
    const queried = await client.query({
      actor,
      domains,
      query: QUERY,
      types: ['fact'],
      limit: 10,
      offset: 0,
    });
    const querySeed = queried.data.records.find((record) => record.id === seedFact.id);
    const queryNeighbor = queried.data.records.find((record) => record.id === neighborFact.id);
    expect(querySeed).toBeDefined();
    expect(querySeed.score).toBe(1);
    expect(querySeed.retrievalProvenance).toMatchObject({
      sources: ['lexical'],
      relevanceKind: 'lexical',
    });
    expect(querySeed.retrievalProvenance.reasons.join(' ')).toContain('lexical:score=');
    expect(queryNeighbor).toBeDefined();
    expect(queryNeighbor.score).toBeUndefined();
    expect(queryNeighbor.retrievalProvenance).toMatchObject({
      sources: ['graph'],
      expanded: true,
    });
    expect(queryNeighbor.retrievalProvenance.relevanceKind).toBeUndefined();

    // 2) 真实 capability：/search 对同一 ID 给出另一条 lexical 事实 reason。
    const searched = await client.search({
      actor,
      domains,
      query: QUERY,
      types: ['fact'],
      limit: 10,
      includeRelations: false,
      includeArchived: false,
    });
    const searchSeed = searched.data.records.find((record) => record.id === seedFact.id);
    const searchNeighbor = searched.data.records.find((record) => record.id === neighborFact.id);
    expect(searchSeed).toBeDefined();
    expect(searchSeed.retrievalProvenance.sources).toEqual(['lexical']);
    expect(searchSeed.retrievalProvenance.reasons.join(' ')).toContain('lexical:search hit score=');
    expect(searchNeighbor).toBeDefined();
    expect(searchNeighbor.retrievalProvenance.sources).toEqual(['graph']);
    expect(searchNeighbor.score).toBeUndefined();

    // 3) 真实 sidecar HTTP `/context`（SettlementRuntime + SidecarServer 路由）。
    const context = await postJson(`${sidecar.url}/context`, {
      agentId: 'opencode',
      threadId: 'th_w1b',
      turnId: 'turn_w1b',
      turnKind: 'human',
      query: QUERY,
    });
    expect(context.status).toBe(200);
    expect(context.body.ok).toBe(true);
    expect(context.body.data.degraded).toBe(false);

    const fragments = context.body.data.fragments;
    const mergedSeed = fragments.find((fragment) => fragment.sourceIds.includes(seedFact.id));
    const mergedNeighbor = fragments.find((fragment) => fragment.sourceIds.includes(neighborFact.id));
    expect(mergedSeed).toBeDefined();
    expect(mergedNeighbor).toBeDefined();

    // 3a) 同 ID 的两路 lexical reasons 都保留；channel 事实逐路可核。
    expect(mergedSeed.score.retrievalSources).toEqual(['lexical']);
    expect(mergedSeed.score.retrievalReasons.join(' ')).toContain('lexical:score=');
    expect(mergedSeed.score.retrievalReasons.join(' ')).toContain('lexical:search hit score=');
    expect(mergedSeed.score.retrievalChannels).toHaveLength(2);
    expect(mergedSeed.score.retrievalChannels.map((channel) => channel.channel)).toEqual(
      expect.arrayContaining(['query', 'search']),
    );
    const searchChannel = mergedSeed.score.retrievalChannels.find(
      (channel) => channel.channel === 'search',
    );
    expect(searchChannel).toMatchObject({
      sources: ['lexical'],
      relevanceKind: 'lexical',
    });
    expect(searchChannel.relevance).toBe(searchSeed.score);
    expect(mergedSeed.score.retrievalChannels.find(
      (channel) => channel.channel === 'query',
    ).relevance).toBe(querySeed.score);

    // 3b) W1-A 事实 + W1-B 合并不改变默认公式：relevance 仍是 channel prior
    // 0.72 × 0.9 = 0.648；lexicalRelevance=1 只作事实，未被塞进默认分。
    expect(mergedSeed.score.relevanceKind).toBe('lexical');
    expect(mergedSeed.score.lexicalRelevance).toBe(querySeed.score);
    expect(mergedSeed.score.relevance).toBe(0.648);
    expect(mergedSeed.score.final).toBeGreaterThan(0.35);

    // 3c) graph-only 同 ID 合并：来源/expanded 保留，仍然没有 relevance/lexicalRelevance。
    expect(mergedNeighbor.score.retrievalSources).toEqual(['graph']);
    expect(mergedNeighbor.score.retrievalExpanded).toBe(true);
    expect(mergedNeighbor.score.retrievalChannels).toHaveLength(2);
    expect(mergedNeighbor.score.relevance).toBe(0.648);
    expect(mergedNeighbor.score.relevanceKind).toBeUndefined();
    expect(mergedNeighbor.score.lexicalRelevance).toBeUndefined();

    // 3d) 注入顺序/集合与 block 内容仍是 baseline（合并只新增事实字段）。
    const injectedIds = context.body.data.blocks
      .flatMap((block) => block.fragments)
      .filter((id) => typeof id === 'string');
    expect(injectedIds).toEqual(expect.arrayContaining([
      mergedSeed.id,
      mergedNeighbor.id,
    ]));
    expect(context.body.data.applied.fragments).toBeGreaterThanOrEqual(2);

    // 3e) 重复请求的默认分稳定（同一输入不因合并事实抖动）。
    const again = await postJson(`${sidecar.url}/context`, {
      agentId: 'opencode',
      threadId: 'th_w1b',
      turnId: 'turn_w1b_2',
      turnKind: 'human',
      query: QUERY,
    });
    expect(again.status).toBe(200);
    const againSeed = again.body.data.fragments.find(
      (fragment) => fragment.sourceIds.includes(seedFact.id),
    );
    expect(againSeed.score.relevance).toBe(mergedSeed.score.relevance);
    expect(againSeed.score.final).toBe(mergedSeed.score.final);
  });
});
