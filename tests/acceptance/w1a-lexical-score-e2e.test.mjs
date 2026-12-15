// W1-A 真实链路契约：Mebular + MemoryService + startHttpServer + CapabilityClient
// + 真实 RecallService。验证 core lexical relevance → capability score/why/provenance
// → sidecar 事实字段（lexicalRelevance/retrievalSources），并保持默认 final 计算不变。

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
import { RecallService } from '../../packages/memory-runtime/src/sidecar/recall.js';
import { withLegacyPermit } from '../helpers/legacy-write-compat.js';

const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

let home;
let app;
let service;
let server;
let base;
let token;
let local;
let client;
let recall;
let seedFact;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'w1a-lexical-score-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  delete process.env.MEBULAR_CAPABILITY_TOKEN;

  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-w1a',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);

  [seedFact] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: 'user',
    content: {
      subject: 'w1a',
      predicate: 'probe',
      object: 'short lexical stub',
      confidence: 0.9,
    },
  }], { permit }));

  server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-w1a',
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
  config.model.sourcePresent = false;
  recall = new RecallService({
    config,
    local,
    client,
    identity: {
      cloudId: 'cl_w1a',
      profileId: 'default',
      hostId: 'h_w1a',
      deviceId: 'device-w1a',
    },
    policy: defaultSidecarPolicy(),
    checkpointSource: null,
    selfSource: null,
  });
});

afterAll(async () => {
  await server?.close().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  if (home) await rm(home, { recursive: true, force: true });
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
});

describe('W1-A real core → capability → sidecar', () => {
  it('lexical score/why/provenance 通过真实 HTTP 到达 sidecar 事实字段', async () => {
    const query = 'w1a probe lexical score pipeline';
    const capability = await client.query({
      actor: { type: 'agent', agentId: 'opencode' },
      domains: ['user'],
      query,
      types: ['fact'],
      limit: 10,
      offset: 0,
    });
    const record = capability.data.records.find((entry) => entry.id === seedFact.id);
    expect(record).toBeDefined();
    expect(record.score).toBe(1);
    expect(record.why).toBe('keyword');
    expect(record.retrievalProvenance).toMatchObject({
      sources: ['lexical'],
      relevanceKind: 'lexical',
    });
    expect(record.retrievalProvenance.reasons.join(' ')).toContain('score=');
    // raw BM25F 可以 > 1，public score 只做窗口内相对归一化：top=1 不是绝对置信度。
    const raw = Number(
      /lexical:score=([0-9.]+)/.exec(record.retrievalProvenance.reasons.join(' '))?.[1],
    );
    expect(Number.isFinite(raw)).toBe(true);
    expect(raw).toBeGreaterThan(1);
    expect(record.score).toBeLessThan(raw);

    const response = await recall.handleRecall({
      agentId: 'opencode',
      threadId: 'th_w1a',
      query,
      turnKind: 'human',
    });
    expect(response.degraded).toBe(false);
    const fragment = response.data.fragments.find((entry) => entry.sourceIds.includes(seedFact.id));
    expect(fragment).toBeDefined();
    expect(fragment.score.lexicalRelevance).toBe(record.score);
    expect(fragment.score.retrievalSources).toEqual(['lexical']);
    expect(fragment.score.relevanceKind).toBe('lexical');
    // 默认 relevance 仍按既有 channel prior/keyword 计算：query/search source
    // prior 0.72 × 0.9 = 0.648；新 lexicalRelevance（1）没有被塞进默认公式。
    expect(fragment.score.relevance).toBe(0.648);
    expect(fragment.score.final).toBeGreaterThan(0.35);
  });
});
