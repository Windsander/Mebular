// W1-D 单 domain `/context` acceptance（test-only）。
//
// 真实链路：Mebular + MemoryService + capability HTTP（startHttpServer）
// + SettlementRuntime / SidecarServer 的 `/context` HTTP 路由。
// 不使用 fake capability、benchmark gold/expected IDs 或预置结果。
//
// 本文件只验证单 domain 读路径的 acceptance 事实，不是四臂 benchmark：
//
// scope: internal-single-domain
// official: false
// evidence: single-domain-acceptance
// quality: not evaluated
// officialBenchmark: false
// arms: single-domain-auto (baseline config)
// diagnostic: auto tool-call counter + scripted memory_query (not the explicit arm)
// blocked arm: explicit (requires real host/model session)
// gate: none (candidate gate removed in W1-B2 removal; W1-D uses baseline config)
//
// 不修改产品代码/默认配置/官方 eval/fixture/lock；只新增本 test 文件与测试说明。
// 本测试不宣称 quality/official/四臂结论；scripted explicit 只作诊断，真实 explicit 仍 blocked。

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { buildServer as buildMcpServer } from '../../packages/mcp/src/server.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { ALL_TOOL_SPECS, MEMORY_TOOL_NAMES, TOOL_SPECS } from '../../packages/mcp/src/tools.mjs';
import { CapabilityClient } from '../../packages/memory-runtime/src/sidecar/capability-client.js';
import {
  defaultSidecarConfig,
  normalizeSidecarConfig,
} from '../../packages/memory-runtime/src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../packages/memory-runtime/src/sidecar/domains.js';
import { SidecarLocalLayer } from '../../packages/memory-runtime/src/sidecar/local-layer.js';
import { SettlementRuntime } from '../../packages/memory-runtime/src/sidecar/settlement.js';
import { SidecarServer } from '../../packages/memory-runtime/src/sidecar/server.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';

const REPORT_PATH = fileURLToPath(new URL(
  '../../docs/quality/0.4.0-intervention/w1d-single-domain-acceptance-report.md',
  import.meta.url,
));
const REPORT_LABELS = [
  'scope: internal-single-domain',
  'official: false',
  'evidence: single-domain-acceptance',
  'quality: not evaluated',
  'officialBenchmark: false',
  'arms: single-domain-auto (baseline config)',
  'diagnostic: auto tool-call counter + scripted memory_query (not the explicit arm)',
  'blocked arm: explicit (requires real host/model session)',
  'gate: none (candidate gate removed in W1-B2 removal; W1-D uses baseline config)',
];

const HOST_TOKEN = 'host-token-w1d';

const THREAD_A = 'w1d-thread-alpha';
const DOMAIN_A = `task:${THREAD_A}`;
const THREAD_B = 'w1d-thread-beta';
const DOMAIN_B = `task:${THREAD_B}`;

const QUERY = 'W1DAlpha aurora release build verbatim';
const SILENT_QUERY = 'W1DQuiescent xylophonist frobnicate';
const ARCHIVE_QUERY = 'W1DArchive zephyrus deadend';
const RETIRE_QUERY = 'W1DRetire yarrow deadend';
const DELETE_QUERY = 'W1DDelete xenon deadend';

const MAIN_MARKER = 'W1DALPHAMARK';
const SUPPORT_MARKER = 'W1DSUPPORTMARK';
const FOREIGN_MARKER = 'W1DBETASECRET';
const MAIN_DETAIL_MARKER = 'W1DALPHADETAILSECRET';
const FOREIGN_DETAIL_MARKER = 'W1DBETADETAILSECRET';

const PRODUCT_TOOL_NAMES = ALL_TOOL_SPECS.map((spec) => spec.name);
const PRODUCT_MEMORY_TOOL_NAMES = TOOL_SPECS
  .map((spec) => spec.name)
  .filter((name) => MEMORY_TOOL_NAMES.includes(name));

const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

let home;
let app;
let service;
let server;
let base;
let token;
let client;
let local;
let runtime;
let sidecar;
let sidecarConfig;
let sidecarHttpCounts;
let mainSeed;
let supportSeed;
let foreignSeed;
let archiveSeed;
let retireSeed;
let deleteSeed;
let turnSeq = 0;
let evidence;

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function nextTurnId(label) {
  turnSeq += 1;
  return `w1d-${label}-${turnSeq}`;
}

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${HOST_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
}

function recallStats() {
  return runtime.recall.stats();
}

function statsDelta(before, after) {
  const delta = {};
  for (const key of ['recalls', 'contexts', 'feedback', 'silent', 'traceWrites']) {
    delta[key] = after[key] - before[key];
  }
  return delta;
}

/** 真实 sidecar HTTP 请求计数：证明每个 auto turn 的实际 `/context` 次数。 */
function instrumentSidecarRequests(target) {
  const counts = { total: 0, byPath: {} };
  target.server?.prependListener('request', (request) => {
    const path = String(request.url ?? '').split('?')[0];
    counts.total += 1;
    counts.byPath[path] = (counts.byPath[path] ?? 0) + 1;
  });
  return counts;
}

function requestSnapshot(counts) {
  return { total: counts.total, byPath: { ...counts.byPath } };
}

function requestDelta(before, after) {
  const paths = new Set([...Object.keys(before.byPath), ...Object.keys(after.byPath)]);
  const byPath = {};
  for (const path of paths) {
    const delta = (after.byPath[path] ?? 0) - (before.byPath[path] ?? 0);
    if (delta !== 0) byPath[path] = delta;
  }
  return { total: after.total - before.total, byPath };
}

function contextRequestDelta(delta) {
  return delta.byPath['/memory-runtime/v1/context'] ?? 0;
}

function selectedEvidence(body) {
  return (body.fragments ?? []).map((fragment) => ({
    fragmentId: fragment.id,
    sourceIds: fragment.sourceIds,
    kind: fragment.kind,
    domain: fragment.owner?.domain,
    confidence: fragment.confidence,
    relevance: fragment.score?.relevance,
    final: fragment.score?.final,
    citations: (fragment.citations ?? []).map((citation) => citation.id),
    detailText: fragment.detail?.text ?? null,
  }));
}

function sourceIdSet(run) {
  return run.body.fragments
    .flatMap((fragment) => fragment.sourceIds)
    .sort();
}

function scoreBySource(run) {
  return run.body.fragments
    .map((fragment) => ({
      sourceId: fragment.sourceIds[0],
      relevance: fragment.score?.relevance,
      final: fragment.score?.final,
    }))
    .sort((left, right) => left.sourceId.localeCompare(right.sourceId));
}

/**
 * 确定性 canonical evidence：只包含稳定的 source/score/block content/citation/injected 事实，
 * 不包含随机 fragment id，也不按随机 fragment id 排序。
 */
function canonicalRun(run) {
  const selected = (run.body.fragments ?? []).map((fragment) => ({
    sourceIds: [...fragment.sourceIds].sort(),
    kind: fragment.kind,
    domain: fragment.owner?.domain,
    confidence: fragment.confidence,
    relevance: fragment.score?.relevance,
    final: fragment.score?.final,
    citations: (fragment.citations ?? []).map((citation) => citation.id).sort(),
    detailText: fragment.detail?.text ?? null,
  })).sort((left, right) => left.sourceIds.join('|').localeCompare(right.sourceIds.join('|')));
  const blocks = (run.body.blocks ?? []).map((block) => ({
    kind: block.kind,
    content: block.content,
    domain: block.domain,
    citations: (block.citations ?? []).map((citation) => citation.id).sort(),
  })).sort((left, right) => `${left.domain}\u0000${left.content}`
    .localeCompare(`${right.domain}\u0000${right.content}`));
  const injected = (run.trace?.injected ?? []).map((entry) => ({
    sourceId: entry.sourceId,
    citations: [...entry.citations].sort(),
  })).sort((left, right) => String(left.sourceId).localeCompare(String(right.sourceId)));
  return {
    selected,
    blocks,
    citations: (run.body.citations ?? []).map((citation) => citation.id).sort(),
    injected,
  };
}

function canonicalHash(run) {
  return sha256(JSON.stringify(canonicalRun(run)));
}

function blockContentHash(block) {
  return sha256(block.content);
}

async function runContext(label, {
  query,
  threadId = THREAD_A,
  domains = [DOMAIN_A],
  turnId = nextTurnId(label),
}) {
  const requestsBefore = requestSnapshot(sidecarHttpCounts);
  const statsBefore = recallStats();
  const response = await postJson(`${sidecar.url}/context`, {
    agentId: 'opencode',
    threadId,
    turnId,
    turnKind: 'human',
    domains,
    query,
  });
  const statsAfter = recallStats();
  const requestsAfter = requestSnapshot(sidecarHttpCounts);
  if (response.status !== 200 || response.body?.ok !== true) {
    throw new Error(`context_request_failed:${response.status}:${JSON.stringify(response.body)}`);
  }
  const body = response.body.data;
  const trace = body.traceId ? await local.store.getTrace(body.traceId) : null;
  const run = {
    label,
    turnId,
    query,
    threadId,
    domains,
    status: response.status,
    body,
    trace,
    statsBefore,
    statsAfter,
    statsDelta: statsDelta(statsBefore, statsAfter),
    sidecarRequests: requestsAfter,
    sidecarRequestDelta: requestDelta(requestsBefore, requestsAfter),
  };
  evidence.runs[label] = summarizeRun(run);
  return run;
}

function summarizeRun(run) {
  return {
    label: run.label,
    turnId: run.turnId,
    query: run.query,
    threadId: run.threadId,
    domains: run.domains,
    status: run.status,
    silenceReason: run.body.silenceReason,
    degraded: run.body.degraded,
    warnings: run.body.warnings,
    traceId: run.body.traceId,
    tracePersisted: run.body.tracePersisted,
    traceSilenceReason: run.trace?.silenceReason ?? null,
    traceDegraded: run.trace?.degraded ?? null,
    traceCandidates: (run.trace?.candidates ?? []).map((candidate) => ({
      id: candidate.id,
      domain: candidate.domain,
      score: candidate.score,
      filteredReason: candidate.filteredReason ?? null,
    })),
    traceInjected: (run.trace?.injected ?? []).map((entry) => ({
      sourceId: entry.sourceId,
      citations: entry.citations,
    })),
    selected: selectedEvidence(run.body),
    blockCount: run.body.blocks?.length ?? 0,
    blockContentHashes: (run.body.blocks ?? []).map((block) => blockContentHash(block)),
    citations: (run.body.citations ?? []).map((citation) => citation.id),
    statsDelta: run.statsDelta,
    sidecarRequestDelta: run.sidecarRequestDelta,
    sidecarContextRequests: contextRequestDelta(run.sidecarRequestDelta),
    canonicalHash: canonicalHash(run),
    responseBytes: bytesOf(run.body),
  };
}

/**
 * test-only tool dispatcher：与 `registerTools` 使用同一份真实 `TOOL_SPECS`
 * handler；`calls` 是实际调用时追加的审计数组，不是测试里手写的常量。
 */
class ToolCallDispatcher {
  constructor({ service: memoryService, exposedTools }) {
    this.service = memoryService;
    this.exposedTools = exposedTools;
    this.calls = [];
  }

  async call(tool, args) {
    const at = Date.now();
    if (!this.exposedTools.has(tool)) {
      this.calls.push({ tool, args, at, status: 'not_exposed' });
      throw new Error(`tool_not_exposed:${tool}`);
    }
    const spec = TOOL_SPECS.find((entry) => entry.name === tool);
    if (!spec) {
      this.calls.push({ tool, args, at, status: 'unknown_tool' });
      throw new Error(`unknown_tool:${tool}`);
    }
    const result = await spec.handler(this.service, args);
    this.calls.push({
      tool,
      args,
      at,
      status: result?.isError === true ? 'error' : 'ok',
      structuredContent: result?.structuredContent,
    });
    return result;
  }
}

/**
 * test-only host adapter：模拟普通 auto turn 只请求 `/context`，并保留
 * 是否调用 memory tool 的真实审计记录。它不是产品 OpenCode plugin，
 * 也不声称真实 host/model 自主行为。
 */
class TestAutoHost {
  constructor({ name }) {
    this.name = name;
    this.kind = 'test-host-adapter';
    this.exposedTools = new Set(PRODUCT_TOOL_NAMES);
    this.availableMemoryTools = PRODUCT_MEMORY_TOOL_NAMES.filter(
      (toolName) => this.exposedTools.has(toolName),
    );
    this.dispatcher = new ToolCallDispatcher({ service, exposedTools: this.exposedTools });
    this.httpRequests = [];
    this.contextRequests = [];
    this.capabilityCalls = [];
  }

  async autoTurn({ query, threadId, turnId, driver }) {
    this.httpRequests.push({ method: 'POST', path: '/context', at: Date.now() });
    const response = await postJson(`${sidecar.url}/context`, {
      agentId: 'opencode',
      threadId,
      turnId,
      turnKind: 'human',
      domains: [DOMAIN_A],
      query,
    });
    this.contextRequests.push({
      threadId,
      turnId,
      status: response.status,
      ok: response.body?.ok === true,
      at: Date.now(),
    });
    if (response.status !== 200 || response.body?.ok !== true) {
      throw new Error(`context_request_failed:${response.status}`);
    }
    const driverDecision = typeof driver === 'function' ? await driver(this) : null;
    return { context: response.body.data, driverDecision };
  }

  recordCapabilityCall(call) {
    this.capabilityCalls.push(call);
    return call;
  }
}

beforeAll(async () => {
  evidence = {
    labels: [...REPORT_LABELS],
    config: null,
    fixture: null,
    runs: {},
    autoExplicit: null,
    scriptedDiagnostic: null,
    defaults: null,
  };
  home = await mkdtemp(join(tmpdir(), 'w1d-single-domain-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  delete process.env.MEBULAR_CAPABILITY_TOKEN;

  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-w1d',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);

  // -------------------------------------------------------------------------
  // frozen fixture：单 domain 主 seed + 同任务 support seed + 另一任务 foreign seed
  // + archive/retire/delete 生命周期 seed。所有 seed 都是真实 core 记录。
  // -------------------------------------------------------------------------
  [mainSeed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: DOMAIN_A,
    content: {
      subject: 'W1DAlpha',
      predicate: 'release',
      object: `${MAIN_MARKER} w1d alpha aurora release build ready`,
      confidence: 0.92,
    },
  }], { permit }));
  [supportSeed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: DOMAIN_A,
    content: {
      subject: 'W1DAlpha',
      predicate: 'checklist',
      object: `${SUPPORT_MARKER} w1d alpha aurora release build checklist`,
      confidence: 0.66,
    },
  }], { permit }));
  [foreignSeed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: DOMAIN_B,
    content: {
      subject: 'W1DAlpha',
      predicate: 'release',
      object: `${FOREIGN_MARKER} w1d beta aurora release build secret`,
      confidence: 0.93,
    },
  }], { permit }));
  [archiveSeed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: DOMAIN_A,
    content: {
      subject: 'W1DArchive',
      predicate: 'status',
      object: 'w1d archive zephyrus deadend should disappear after archive',
      confidence: 0.9,
    },
  }], { permit }));
  [retireSeed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: DOMAIN_A,
    content: {
      subject: 'W1DRetire',
      predicate: 'status',
      object: 'w1d retire yarrow deadend should disappear after retire',
      confidence: 0.9,
    },
  }], { permit }));
  [deleteSeed] = await withLegacyPermit(service, (permit) => service.writeRecords([{
    kind: 'fact',
    namespace: DOMAIN_A,
    content: {
      subject: 'W1DDelete',
      predicate: 'status',
      object: 'w1d delete xenon deadend should disappear after delete',
      confidence: 0.9,
    },
  }], { permit }));

  // 真实 detail：main 在 task A，foreign 在 task B；用于验证 detail 不跨域泄漏。
  const mainDetail = await withLegacyPermit(service, (permit) => service.writeDetails([{
    domain: DOMAIN_A,
    detailKind: 'raw_chunk',
    role: 'user',
    text: `${MAIN_DETAIL_MARKER} w1d alpha verbatim detail body`,
    recordIds: [mainSeed.id],
    provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
  }], { permit }));
  const foreignDetail = await withLegacyPermit(service, (permit) => service.writeDetails([{
    domain: DOMAIN_B,
    detailKind: 'raw_chunk',
    role: 'user',
    text: `${FOREIGN_DETAIL_MARKER} w1d beta verbatim detail body`,
    recordIds: [foreignSeed.id],
    provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
  }], { permit }));
  evidence.fixture = {
    domainA: DOMAIN_A,
    domainB: DOMAIN_B,
    mainSeedId: mainSeed.id,
    supportSeedId: supportSeed.id,
    foreignSeedId: foreignSeed.id,
    archiveSeedId: archiveSeed.id,
    retireSeedId: retireSeed.id,
    deleteSeedId: deleteSeed.id,
    mainDetailId: mainDetail.results?.[0]?.id ?? null,
    foreignDetailId: foreignDetail.results?.[0]?.id ?? null,
  };

  server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-w1d',
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    // 真实 MCP server 工厂；本 harness 不建立 MCP session，capability HTTP 走真实 service。
    buildServer: buildMcpServer,
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    // 本 acceptance 自行创建真实 SidecarServer；避免 MCP 另起 sidecar supervisor 争用资源。
    manageMemoryRuntime: false,
  });
  base = `http://127.0.0.1:${server.port}`;
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  expect(typeof token).toBe('string');

  client = new CapabilityClient({
    baseUrl: base,
    token,
    retries: 0,
    retryDelayMs: 0,
  });

  // W1-D 固定 baseline：只改端口；不启用 planner/model。
  sidecarConfig = defaultSidecarConfig();
  sidecarConfig.http.port = 0;
  sidecarConfig.model.sourcePresent = false;
  evidence.config = {
    requested: {
      schema: 1,
      http: { host: '127.0.0.1', port: 0 },
    },
    effective: {
      schema: sidecarConfig.schema,
      trace: sidecarConfig.trace,
      model: {
        source: sidecarConfig.model.source,
        sourcePresent: sidecarConfig.model.sourcePresent,
      },
      recall: { ...sidecarConfig.recall },
      context: { ...sidecarConfig.context },
      intervention: {
        mode: sidecarConfig.intervention.mode,
        adaptiveStage: sidecarConfig.intervention.adaptive.stage,
      },
    },
  };

  local = new SidecarLocalLayer({ root: join(home, 'memory-runtime-w1d') });
  await local.init();
  const identity = {
    cloudId: 'cl_w1d',
    profileId: 'default',
    hostId: 'h_w1d',
    deviceId: 'device-w1d',
  };
  runtime = new SettlementRuntime({
    config: sidecarConfig,
    local,
    client,
    identity,
    policy: defaultSidecarPolicy(),
    autoStartReplayer: false,
  });
  await runtime.init();
  sidecar = new SidecarServer({
    config: sidecarConfig,
    hostToken: HOST_TOKEN,
    identity,
    ingest: runtime,
    namespaces: runtime,
    recall: runtime,
    objects: runtime,
  });
  await sidecar.listen();
  sidecarHttpCounts = instrumentSidecarRequests(sidecar);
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

describe('W1-D single-domain /context acceptance (real core → capability HTTP → sidecar /context)', () => {
  it('silent：无命中 query 不注入 memory，有明确 silenceReason，不误标 degraded', async () => {
    const run = await runContext('silent', {
      query: SILENT_QUERY,
      threadId: THREAD_A,
      domains: [DOMAIN_A],
    });

    expect(run.status).toBe(200);
    expect(run.body.degraded).toBe(false);
    expect(run.body.fragments).toEqual([]);
    expect(run.body.blocks).toEqual([]);
    expect(run.body.silenceReason).toBe('no_hits');
    expect(run.body.tracePersisted).toBe(true);
    expect(run.trace).not.toBeNull();
    expect(run.trace.silenceReason).toBe('no_hits');
    expect(run.trace.degraded).toBe(false);
    expect(run.trace.injected).toEqual([]);
    expect(run.trace.candidates).toEqual([]);
    expect(run.statsDelta.contexts).toBe(1);
    expect(run.statsDelta.silent).toBe(1);
    expect(run.statsDelta.traceWrites).toBe(1);
    expect(contextRequestDelta(run.sidecarRequestDelta)).toBe(1);
    expect(JSON.stringify(run.body)).not.toContain(FOREIGN_MARKER);
  });

  it('namespace 隔离：A 只读 task:A，B 的 seed 不出现在 candidates/blocks/trace/detail；跨域请求被拒绝', async () => {
    const a = await runContext('iso-a', {
      query: QUERY,
      threadId: THREAD_A,
      domains: [DOMAIN_A],
    });

    expect(a.status).toBe(200);
    expect(a.body.degraded).toBe(false);
    expect(a.body.fragments.length).toBeGreaterThanOrEqual(2);
    expect(a.body.blocks.length).toBeGreaterThan(0);
    expect(a.body.silenceReason).toBeNull();
    const aSources = sourceIdSet(a);
    expect(aSources).toEqual(expect.arrayContaining([mainSeed.id, supportSeed.id]));
    expect(aSources).not.toContain(foreignSeed.id);

    // 选中的 source 全部属于 task:A；trace domains/namespaces 只有 task:A。
    expect(a.trace).not.toBeNull();
    expect(a.trace.domains).toEqual([DOMAIN_A]);
    expect(a.trace.namespaces).toEqual([DOMAIN_A]);
    expect(a.trace.candidates.length).toBeGreaterThan(0);
    expect(a.trace.candidates.every((candidate) => candidate.domain === DOMAIN_A)).toBe(true);
    expect(a.trace.candidates.every((candidate) => candidate.id !== foreignSeed.id)).toBe(true);
    expect(a.trace.injected.every((entry) => entry.citations.every((citation) => citation !== foreignSeed.id))).toBe(true);
    expect(a.body.blocks.every((block) => block.domain === DOMAIN_A)).toBe(true);

    // 真实 detail：A 的 quote 展开包含 A 的 detail，不包含 B 的 detail。
    expect(JSON.stringify(a.body.blocks)).toContain(MAIN_DETAIL_MARKER);
    expect(JSON.stringify(a.body)).not.toContain(FOREIGN_MARKER);
    expect(JSON.stringify(a.body)).not.toContain(FOREIGN_DETAIL_MARKER);
    expect(JSON.stringify(a.trace)).not.toContain(FOREIGN_MARKER);
    expect(JSON.stringify(a.trace)).not.toContain(FOREIGN_DETAIL_MARKER);

    // 对照：同样的 query 在 task:B 可以真实注入 B seed 与 B detail；
    // 这证明 A 的隔离不是「B seed 不存在/未索引」。
    const b = await runContext('iso-b', {
      query: QUERY,
      threadId: THREAD_B,
      domains: [DOMAIN_B],
    });
    expect(b.body.degraded).toBe(false);
    expect(sourceIdSet(b)).toEqual(expect.arrayContaining([foreignSeed.id]));
    expect(sourceIdSet(b)).not.toContain(mainSeed.id);
    expect(b.trace.domains).toEqual([DOMAIN_B]);
    expect(JSON.stringify(b.body)).toContain(FOREIGN_MARKER);
    expect(JSON.stringify(b.body)).toContain(FOREIGN_DETAIL_MARKER);
    expect(JSON.stringify(b.body)).not.toContain(MAIN_DETAIL_MARKER);

    // 跨域请求：thread A 显式请求 task:B 时，sidecar 本地策略拒绝，不落到 capability。
    const denied = await runContext('iso-denied', {
      query: QUERY,
      threadId: THREAD_A,
      domains: [DOMAIN_B],
    });
    expect(denied.body.fragments).toEqual([]);
    expect(denied.body.blocks).toEqual([]);
    expect(denied.body.silenceReason).toBe('domain_forbidden');
    expect(denied.body.warnings).toContain(`domain_read_forbidden:${DOMAIN_B}`);
    expect(denied.body.degraded).toBe(false);
    expect(denied.trace.domains).toEqual([]);
    expect(JSON.stringify(denied.body)).not.toContain(FOREIGN_MARKER);
    expect(JSON.stringify(denied.body)).not.toContain(FOREIGN_DETAIL_MARKER);
  });

  it('确定性：同 fixture / query / 策略两次选中 source、final/relevance、block 内容 hash 稳定，不依赖随机 fragment.id', async () => {
    const first = await runContext('determinism-1', {
      query: QUERY,
      threadId: THREAD_A,
      domains: [DOMAIN_A],
    });
    const second = await runContext('determinism-2', {
      query: QUERY,
      threadId: THREAD_A,
      domains: [DOMAIN_A],
    });

    for (const run of [first, second]) {
      expect(run.body.degraded).toBe(false);
      expect(run.body.fragments.length).toBeGreaterThanOrEqual(2);
      expect(run.body.silenceReason).toBeNull();
    }

    // 选中 source 集合与顺序稳定（fixture 的分数不依赖随机 fragment.id 决胜）。
    expect(sourceIdSet(first)).toEqual(sourceIdSet(second));
    expect(first.body.fragments.map((fragment) => fragment.sourceIds))
      .toEqual(second.body.fragments.map((fragment) => fragment.sourceIds));
    expect(scoreBySource(first)).toEqual(scoreBySource(second));

    // block 内容逐字稳定；canonical hash 不包含 fragment id。
    expect(first.body.blocks.map((block) => block.content))
      .toEqual(second.body.blocks.map((block) => block.content));
    expect(first.body.blocks.map((block) => blockContentHash(block)))
      .toEqual(second.body.blocks.map((block) => blockContentHash(block)));
    expect(canonicalHash(first)).toBe(canonicalHash(second));
    expect((first.trace.injected ?? []).map((entry) => entry.sourceId))
      .toEqual((second.trace.injected ?? []).map((entry) => entry.sourceId));
    expect(first.body.citations.map((citation) => citation.id))
      .toEqual(second.body.citations.map((citation) => citation.id));

    // fragment id 是运行期随机值：两次不同，但上面的 canonical hash 相同。
    const firstFragmentIds = first.body.fragments.map((fragment) => fragment.id);
    const secondFragmentIds = second.body.fragments.map((fragment) => fragment.id);
    expect(firstFragmentIds).not.toEqual(secondFragmentIds);
    expect(canonicalRun(first).selected.every((entry) => !JSON.stringify(entry).includes('mf_'))).toBe(true);
    expect(canonicalRun(second).selected.every((entry) => !JSON.stringify(entry).includes('mf_'))).toBe(true);
  });

  it('撤销：archive / retire / delete 前可注入，撤销后连续两轮不再注入，无缓存复活', async () => {
    async function expectInjected(label, seed, query) {
      let lastRun = null;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const run = await runContext(`${label}-try-${attempt}`, { query, threadId: THREAD_A, domains: [DOMAIN_A] });
        lastRun = run;
        expect(run.body.degraded).toBe(false);
        if (!sourceIdSet(run).includes(seed.id)) {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
          continue;
        }
        expect(run.body.blocks.length).toBeGreaterThan(0);
        expect(run.trace.injected.some((entry) => entry.sourceId === seed.id)).toBe(true);
        return run;
      }
      expect(sourceIdSet(lastRun)).toContain(seed.id);
      return lastRun;
    }

    async function expectSilentAfterRevocation(label, seed, query, reasons) {
      for (const round of [1, 2]) {
        const run = await runContext(`${label}-after-${round}`, {
          query,
          threadId: THREAD_A,
          domains: [DOMAIN_A],
        });
        expect(run.body.degraded).toBe(false);
        expect(run.body.fragments).toEqual([]);
        expect(run.body.blocks).toEqual([]);
        expect(reasons).toContain(run.body.silenceReason);
        expect(run.trace.injected).toEqual([]);
        expect(JSON.stringify(run.body)).not.toContain(seed.id);
        expect(JSON.stringify(run.body)).not.toContain('deadend should disappear');
        expect((run.trace.candidates ?? []).every((candidate) => candidate.id !== seed.id
          || typeof candidate.filteredReason === 'string')).toBe(true);
      }
    }

    // archive：未撤销前可注入；archive 后连续两轮 no-hits。
    await expectInjected('archive-before', archiveSeed, ARCHIVE_QUERY);
    const archived = await withLegacyPermit(service, (permit) => service.archive([archiveSeed.id], true, { permit }));
    expect(archived.archived).toContain(archiveSeed.id);
    await expectSilentAfterRevocation('archive', archiveSeed, ARCHIVE_QUERY, ['no_hits']);

    // retire：未撤销前可注入；retire 后连续两轮 no-hits。
    await expectInjected('retire-before', retireSeed, RETIRE_QUERY);
    const retired = await withLegacyPermit(service, (permit) => service.retireRecords([retireSeed.id], { ...({ reason: 'w1d-acceptance' }), permit }));
    expect(retired.retired).toContain(retireSeed.id);
    await expectSilentAfterRevocation('retire', retireSeed, RETIRE_QUERY, ['no_hits', 'only_stale']);

    // delete：未撤销前可注入；delete 后连续两轮 no-hits。
    await expectInjected('delete-before', deleteSeed, DELETE_QUERY);
    const deleted = await withLegacyPermit(service, (permit) => service.delete([deleteSeed.id], { permit }));
    expect(deleted.deleted).toContain(deleteSeed.id);
    await expectSilentAfterRevocation('delete', deleteSeed, DELETE_QUERY, ['no_hits']);

    // 撤销是真实 lifecycle 状态：主 seed 仍然可注入，证明不是整个 sidecar 被静音。
    const after = await runContext('revocation-control', {
      query: QUERY,
      threadId: THREAD_A,
      domains: [DOMAIN_A],
    });
    expect(sourceIdSet(after)).toEqual(expect.arrayContaining([mainSeed.id, supportSeed.id]));
    expect(after.body.degraded).toBe(false);
  });

  it('auto 显式调用 = 0：普通 auto 轮只请求真实 /context，不调用 test host 暴露的 memory tool', async () => {
    // 正向控制：test-only dispatcher 调真实 TOOL_SPECS.memory_query handler 会留下真实 call 记录。
    const diagnosticHost = new TestAutoHost({ name: 'w1d-scripted-diagnostic' });
    expect(diagnosticHost.availableMemoryTools).toEqual(PRODUCT_MEMORY_TOOL_NAMES);
    const diagnosticBefore = requestSnapshot(sidecarHttpCounts);
    const queried = await diagnosticHost.dispatcher.call('memory_query', {
      query: QUERY,
      types: ['fact'],
      limit: 10,
      filters: { namespace: [DOMAIN_A] },
    });
    const diagnosticAfter = requestSnapshot(sidecarHttpCounts);
    const diagnosticIds = queried.structuredContent.memories.map((memory) => memory.id);
    expect(diagnosticHost.dispatcher.calls).toHaveLength(1);
    expect(diagnosticHost.dispatcher.calls[0]).toMatchObject({
      tool: 'memory_query',
      status: 'ok',
    });
    expect(diagnosticIds).toEqual(expect.arrayContaining([mainSeed.id]));
    expect(diagnosticIds).not.toContain(foreignSeed.id);
    expect(requestDelta(diagnosticBefore, diagnosticAfter).total).toBe(0);
    evidence.scriptedDiagnostic = {
      driver: 'scripted',
      agentAutonomy: 'scripted',
      qualityEvidence: false,
      isExplicitArm: false,
      tool: 'memory_query',
      dispatcherCallCount: diagnosticHost.dispatcher.calls.length,
      ids: diagnosticIds,
      sidecarRequestDelta: requestDelta(diagnosticBefore, diagnosticAfter),
      note: 'scripted diagnostic only; not a real explicit arm and not counted as Agent autonomy',
    };

    // 普通 auto turn：host 暴露 13 个真实 memory tools，但只请求真实 /context。
    const autoHost = new TestAutoHost({ name: 'w1d-auto-host' });
    expect(autoHost.availableMemoryTools).toEqual(PRODUCT_MEMORY_TOOL_NAMES);
    expect(autoHost.availableMemoryTools.length).toBeGreaterThan(0);
    const requestsBefore = requestSnapshot(sidecarHttpCounts);
    const statsBefore = recallStats();
    const turn = await autoHost.autoTurn({
      query: QUERY,
      threadId: THREAD_A,
      turnId: nextTurnId('auto-explicit'),
      driver: () => ({ decision: 'no-memory-tool-call' }),
    });
    const statsAfter = recallStats();
    const requestsAfter = requestSnapshot(sidecarHttpCounts);
    const delta = requestDelta(requestsBefore, requestsAfter);

    expect(turn.driverDecision).toEqual({ decision: 'no-memory-tool-call' });
    expect(turn.context.fragments.length).toBeGreaterThan(0);
    expect(turn.context.degraded).toBe(false);
    expect(autoHost.contextRequests).toHaveLength(1);
    expect(autoHost.httpRequests).toEqual([
      expect.objectContaining({ method: 'POST', path: '/context' }),
    ]);
    expect(autoHost.dispatcher.calls).toHaveLength(0);
    expect(autoHost.capabilityCalls).toHaveLength(0);
    expect(contextRequestDelta(delta)).toBe(1);
    expect(statsDelta(statsBefore, statsAfter).contexts).toBe(1);
    expect(statsDelta(statsBefore, statsAfter).recalls).toBe(0);

    evidence.autoExplicit = {
      driver: 'test-host-auto',
      agentAutonomy: 'not-real-host',
      qualityEvidence: false,
      hostKind: 'test-only adapter (not product OpenCode plugin)',
      availableMemoryTools: autoHost.availableMemoryTools,
      memoryToolsExposed: autoHost.availableMemoryTools.length > 0,
      contextRequestCount: autoHost.contextRequests.length,
      httpRequests: autoHost.httpRequests,
      dispatcherCallCount: autoHost.dispatcher.calls.length,
      capabilityCallCount: autoHost.capabilityCalls.length,
      sidecarRequestDelta: delta,
      sidecarContextRequests: contextRequestDelta(delta),
      statsDelta: statsDelta(statsBefore, statsAfter),
      injected: turn.context.blocks.flatMap((block) => block.fragments),
      blockCount: turn.context.blocks.length,
      silenceReason: turn.context.silenceReason,
      note: 'ordinary auto turn uses /context only; zero explicit memory tool calls in this test host',
    };

    // auto 轮的 block 只来自 /context，不包含 test host tool 结果。
    expect(JSON.stringify(turn.context.blocks)).toContain(MAIN_MARKER);
  });

  it('默认行为不变：candidate gate 已移除，W1-D 使用 baseline 配置，报告标签与证据一致', async () => {
    const legacyKey = ['candidate', 'Quality', 'Gate'].join('');
    const defaults = defaultSidecarConfig();
    expect(defaults.recall).not.toHaveProperty(legacyKey);
    expect(normalizeSidecarConfig({ schema: 1 }).recall).not.toHaveProperty(legacyKey);
    expect(sidecarConfig.recall).not.toHaveProperty(legacyKey);
    expect(sidecarConfig.intervention.mode).toBe('off');
    expect(sidecarConfig.model.sourcePresent).toBe(false);
    evidence.defaults = {
      recall: { ...defaults.recall },
      interventionMode: sidecarConfig.intervention.mode,
      modelSourcePresent: sidecarConfig.model.sourcePresent,
    };
    console.log('W1D_EVIDENCE', JSON.stringify(evidence, null, 2));

    const report = await readFile(REPORT_PATH, 'utf8');
    expect(report.trim().length).toBeGreaterThan(0);
    for (const label of REPORT_LABELS) {
      expect(report).toContain(label);
    }
    // 报告只能引用本次实际证据字段，不能写官方/质量结论。
    expect(report).toContain('tests/acceptance/w1d-single-domain-acceptance.test.mjs');
    expect(report).toContain('canonicalHash');
    expect(report).toContain('dispatcherCallCount');
    expect(report).not.toMatch(/official benchmark passed|quality score|四臂已完成/i);
  });
});
