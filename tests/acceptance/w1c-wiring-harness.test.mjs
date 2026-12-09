// W1-C 内部 acceptance / wiring harness（test-only）。
//
// 真实链路：Mebular + MemoryService + capability HTTP（startHttpServer）
// + SettlementRuntime / SidecarServer 的 `/context` HTTP 路由。
// 不使用 fake capability、benchmark gold/expected IDs 或预置结果。
//
// 本 harness 只证明“接线/行为一致性”，不评价答案质量，也不是官方 benchmark：
//
// scope: internal
// official: false
// evidence: wiring-conformance
// quality: not evaluated
// officialBenchmark: false
// test-host negative-control: none-suppressed (wiring only; not product none)
// executable arms: baseline-auto, candidate-auto
// diagnostic: explicit-scripted (scripted driver; includes real zero-call turn)
// blocked arm: explicit (requires real host/model session)
//
// none-suppressed 是 test-only host/adapter 的 negative-control，不代表真实产品 host 的 none 路径。
// explicit-scripted 是脚本驱动真实 capability `/query` + `/search` 的诊断，并在同一 host 内执行
// 真实 zero-call turn；不是 Agent 自主调用，不提供质量收益证据；真实 `explicit` 仍 blocked。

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
import { buildContextBlock } from '../../packages/opencode-plugin/index.js';
import { CapabilityClient } from '../../packages/memory-runtime/src/sidecar/capability-client.js';
import {
  defaultSidecarConfig,
  normalizeSidecarConfig,
} from '../../packages/memory-runtime/src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../packages/memory-runtime/src/sidecar/domains.js';
import { SidecarLocalLayer } from '../../packages/memory-runtime/src/sidecar/local-layer.js';
import { SettlementRuntime } from '../../packages/memory-runtime/src/sidecar/settlement.js';
import { SidecarServer } from '../../packages/memory-runtime/src/sidecar/server.js';

const REPORT_PATH = fileURLToPath(new URL(
  '../../docs/quality/0.4.0-intervention/w1c-internal-wiring-report.md',
  import.meta.url,
));
const REPORT_LABELS = [
  'scope: internal',
  'official: false',
  'evidence: wiring-conformance',
  'quality: not evaluated',
  'officialBenchmark: false',
  'test-host negative-control: none-suppressed (wiring only; not product none)',
  'executable arms: baseline-auto, candidate-auto',
  'diagnostic: explicit-scripted (scripted driver; includes real zero-call turn)',
  'blocked arm: explicit (requires real host/model session)',
];

// 从真实产品工具注册表派生：不手写 memory 工具清单，也不手写空数组。
const PRODUCT_TOOL_NAMES = ALL_TOOL_SPECS.map((spec) => spec.name);
const PRODUCT_MEMORY_TOOL_NAMES = TOOL_SPECS
  .map((spec) => spec.name)
  .filter((name) => MEMORY_TOOL_NAMES.includes(name));

const HOST_TOKEN = 'host-token-w1c';
const QUERY = 'W1CWireHub aurora release build ready notes';
const EXPLICIT_QUERY = 'W1CWireHub aurora release';
const ACTOR = { type: 'agent', agentId: 'opencode' };
const DOMAINS = ['user'];
const NO_MEMORY_SLOT = 'None';

const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

let home;
let app;
let service;
let server;
let base;
let token;
let client;
let baseline;
let candidate;
let hub;
let seedFact;
let weakFact;
let neighborFact;
let corpusBefore;
let corpusAfter;
let baselineHttpCounts;
let noneEvidence;
let baselineEvidence;
let candidateEvidence;
let explicitEvidence;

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

async function corpusSnapshot() {
  const listed = await service.listRecords({
    includeArchived: true,
    includeHistory: true,
    includeDeleted: true,
    limit: 1000,
  });
  const rows = listed.nodes
    .map((node) => ({
      id: node.id,
      type: node.type,
      namespace: node.namespace,
      content: node.content,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return {
    count: rows.length,
    ids: rows.map((row) => row.id),
    hash: createHash('sha256').update(JSON.stringify(rows), 'utf8').digest('hex'),
  };
}

function gateOf(config) {
  return { ...config.recall.candidateQualityGate };
}

function configEvidence(requested, effective) {
  return {
    requested,
    effective: {
      schema: effective.schema,
      trace: effective.trace,
      model: {
        source: effective.model.source,
        sourcePresent: effective.model.sourcePresent,
      },
      recall: {
        candidateQualityGate: gateOf(effective),
      },
      context: { ...effective.context },
      intervention: {
        mode: effective.intervention.mode,
        planner: effective.intervention.planner,
        diagnosticShadow: effective.intervention.diagnosticShadow,
      },
      http: { ...effective.http },
    },
  };
}

async function startArm(config, name) {
  const local = new SidecarLocalLayer({ root: join(home, `memory-runtime-${name}`) });
  await local.init();
  const identity = {
    cloudId: 'cl_w1c',
    profileId: 'default',
    hostId: `h_w1c_${name}`,
    deviceId: 'device-w1c',
  };
  const runtime = new SettlementRuntime({
    config,
    local,
    client,
    identity,
    policy: defaultSidecarPolicy(),
    autoStartReplayer: false,
  });
  await runtime.init();
  const sidecar = new SidecarServer({
    config,
    hostToken: HOST_TOKEN,
    identity,
    ingest: runtime,
    namespaces: runtime,
    recall: runtime,
    objects: runtime,
  });
  await sidecar.listen();
  return { name, config, local, runtime, sidecar, identity };
}

function recallStats(arm) {
  return arm.runtime.recall.stats();
}

/** 真实 sidecar HTTP 请求计数：证明「没有 /context 请求」不是本地常量。 */
function instrumentSidecarRequests(sidecar) {
  const counts = { total: 0, byPath: {} };
  sidecar.server?.prependListener('request', (request) => {
    const path = String(request.url ?? '').split('?')[0];
    counts.total += 1;
    counts.byPath[path] = (counts.byPath[path] ?? 0) + 1;
  });
  return counts;
}

function requestSnapshot(counts) {
  return { total: counts.total, byPath: { ...counts.byPath } };
}

function contextRequestCount(snapshot) {
  return snapshot.byPath['/memory-runtime/v1/context'] ?? 0;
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
 * test-only host/adapter：模拟宿主的三个接线动作并留下可审计记录：
 * - 是否请求自动 `/context`；
 * - 是否暴露 memory tools（由真实 `TOOL_SPECS` / `MEMORY_TOOL_NAMES` 过滤）；
 * - 最终 memory slot（真实 `buildContextBlock` renderer 从 blocks 生成）。
 *
 * 它不是产品 OpenCode plugin，也不声称真实 host/model 自主行为。
 */
class TestHostAdapter {
  constructor({ name, service: memoryService, sidecarUrl, autoRecall, exposeMemoryTools }) {
    this.name = name;
    this.kind = 'test-host-adapter';
    this.service = memoryService;
    this.sidecarUrl = sidecarUrl;
    this.autoRecall = autoRecall;
    this.exposeMemoryTools = exposeMemoryTools;
    this.httpRequests = [];
    this.contextRequests = [];
    this.capabilityCalls = [];
    this.exposedTools = new Set(PRODUCT_TOOL_NAMES.filter((toolName) => (
      exposeMemoryTools || !MEMORY_TOOL_NAMES.includes(toolName)
    )));
    this.availableMemoryTools = PRODUCT_MEMORY_TOOL_NAMES.filter(
      (toolName) => this.exposedTools.has(toolName),
    );
    this.dispatcher = new ToolCallDispatcher({
      service: memoryService,
      exposedTools: this.exposedTools,
    });
  }

  async requestContext({ query, threadId, turnId }) {
    this.httpRequests.push({ method: 'POST', path: '/context', at: Date.now() });
    const response = await postJson(`${this.sidecarUrl}/context`, {
      agentId: 'opencode',
      threadId,
      turnId,
      turnKind: 'human',
      domains: DOMAINS,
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
    return response.body.data;
  }

  async runTurn({ query, threadId, turnId, driver }) {
    const turn = { blocks: [], context: null, driverDecision: null };
    if (this.autoRecall) {
      turn.context = await this.requestContext({ query, threadId, turnId });
      turn.blocks = Array.isArray(turn.context.blocks) ? turn.context.blocks : [];
    }
    turn.driverDecision = typeof driver === 'function' ? await driver(this) : null;
    return turn;
  }

  recordCapabilityCall(call) {
    this.capabilityCalls.push(call);
    return call;
  }

  renderMemorySlot(blocks) {
    const safeBlocks = Array.isArray(blocks) ? blocks : [];
    const rendered = buildContextBlock(safeBlocks, { maxBytes: 8192 });
    const memoryDerivedBytes = safeBlocks.reduce((sum, block) => {
      const content = typeof block?.content === 'string'
        ? block.content
        : typeof block?.gist === 'string' ? block.gist : '';
      return sum + Buffer.byteLength(content, 'utf8');
    }, 0);
    return {
      renderer: 'packages/opencode-plugin/index.js#buildContextBlock',
      rendererBytes: Buffer.byteLength(rendered, 'utf8'),
      finalMemorySlot: rendered.length > 0 ? rendered : NO_MEMORY_SLOT,
      slotBytes: Buffer.byteLength(rendered.length > 0 ? rendered : NO_MEMORY_SLOT, 'utf8'),
      memoryDerivedBytes,
    };
  }
}


function selectedEvidence(contextBody, trace) {
  const fragments = contextBody.fragments ?? [];
  const blocks = contextBody.blocks ?? [];
  return {
    silenceReason: contextBody.silenceReason,
    warnings: contextBody.warnings,
    degraded: contextBody.degraded,
    selected: fragments.map((fragment) => ({
      fragmentId: fragment.id,
      sourceIds: fragment.sourceIds,
      kind: fragment.kind,
      confidence: fragment.confidence,
      score: fragment.score,
      citations: fragment.citations.map((citation) => citation.id),
    })),
    injected: blocks.flatMap((block) => block.fragments),
    citations: (contextBody.citations ?? []).map((citation) => citation.id),
    bytes: contextBody.estimatedBytes,
    tokens: contextBody.estimatedTokens,
    trace: trace
      ? {
        traceId: trace.id,
        candidates: trace.candidates,
        hits: trace.hits,
        injected: trace.injected,
        silenceReason: trace.silenceReason,
        warnings: trace.warnings,
        degraded: trace.degraded,
      }
      : null,
  };
}

function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'w1c-wiring-harness-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  delete process.env.MEBULAR_CAPABILITY_TOKEN;

  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-w1c',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);

  // 共享 frozen corpus：四个 arm 都读同一份真实 core 记录。
  [hub] = await service.writeRecords([{
    kind: 'entity',
    namespace: 'user',
    content: {
      entityType: 'concept',
      name: 'W1CWireHub',
      properties: { aliases: ['w1cwirehub'] },
    },
  }]);
  [seedFact] = await service.writeRecords([{
    kind: 'fact',
    namespace: 'user',
    content: {
      subject: 'W1CWireHub',
      predicate: 'release',
      object: 'w1cwire aurora build ready',
      confidence: 0.9,
    },
    relatedTo: [hub.id],
  }]);
  [weakFact] = await service.writeRecords([{
    kind: 'fact',
    namespace: 'user',
    content: {
      subject: 'W1CWireHub',
      predicate: 'notes',
      object: 'w1cwire spare low signal note',
      confidence: 0.2,
    },
    relatedTo: [hub.id],
  }]);
  [neighborFact] = await service.writeRecords([{
    kind: 'fact',
    namespace: 'user',
    content: {
      subject: 'W1CWireHub',
      predicate: 'spoke',
      object: 'w1c graph neighbor only',
      confidence: 0.9,
    },
    relatedTo: [hub.id],
  }]);
  corpusBefore = await corpusSnapshot();

  server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-w1c',
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    // 真实 MCP server 工厂；本 harness 不建立 MCP session，capability HTTP 走真实 service。
    buildServer: buildMcpServer,
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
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

  // baseline-auto：真实生产默认（gate 默认 off）。
  const baselineRequested = {
    schema: 1,
    http: { host: '127.0.0.1', port: 0 },
    recall: { candidateQualityGate: { enabled: false } },
  };
  const baselineEffective = normalizeSidecarConfig(baselineRequested);
  baseline = await startArm(baselineEffective, 'baseline');
  baseline.evidence = configEvidence(baselineRequested, baselineEffective);
  baselineHttpCounts = instrumentSidecarRequests(baseline.sidecar);

  // candidate-auto：只改候选层 gate，显式开启并使用高阈值做 wiring 观察。
  const candidateRequested = {
    schema: 1,
    http: { host: '127.0.0.1', port: 0 },
    recall: {
      candidateQualityGate: {
        enabled: true,
        minFinal: 0.8,
        minConfidence: 0,
        graphOnlyMinFinal: 0.85,
      },
    },
  };
  const candidateEffective = normalizeSidecarConfig(candidateRequested);
  candidate = await startArm(candidateEffective, 'candidate');
  candidate.evidence = configEvidence(candidateRequested, candidateEffective);

  noneEvidence = null;
  baselineEvidence = null;
  candidateEvidence = null;
  explicitEvidence = null;
});

afterAll(async () => {
  await candidate?.sidecar.close().catch(() => undefined);
  await candidate?.runtime.stop().catch(() => undefined);
  await baseline?.sidecar.close().catch(() => undefined);
  await baseline?.runtime.stop().catch(() => undefined);
  await server?.close().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  if (home) await rm(home, { recursive: true, force: true });
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
});

describe('W1-C internal wiring harness (real core → capability HTTP → sidecar /context)', () => {
  it('none-suppressed（test-host negative-control / wiring）：不请求自动 /context、不暴露/调用 memory tool，最终 slot 由真实 renderer 从空 blocks 生成', async () => {
    const host = new TestHostAdapter({
      name: 'none-suppressed-test-host',
      service,
      sidecarUrl: baseline.sidecar.url,
      autoRecall: false,
      exposeMemoryTools: false,
    });
    const requestsBefore = requestSnapshot(baselineHttpCounts);
    const before = recallStats(baseline);

    const turn = await host.runTurn({
      query: QUERY,
      threadId: 'th_w1c_none',
      turnId: 'turn_w1c_none',
      driver: () => ({ decision: 'no-memory-use' }),
    });
    const after = recallStats(baseline);
    const requestsAfter = requestSnapshot(baselineHttpCounts);
    const rendered = host.renderMemorySlot(turn.blocks);

    noneEvidence = {
      arm: 'none-suppressed',
      evidenceClass: 'test-host negative-control / wiring',
      host: host.name,
      hostKind: 'test-only adapter (not product OpenCode plugin)',
      autoRecall: host.autoRecall,
      memoryToolsExposed: host.availableMemoryTools.length > 0,
      productMemoryTools: PRODUCT_MEMORY_TOOL_NAMES,
      availableMemoryTools: host.availableMemoryTools,
      contextRequests: host.contextRequests,
      contextRequestCount: host.contextRequests.length,
      httpRequests: host.httpRequests,
      httpRequestCount: host.httpRequests.length,
      sidecarRequests: requestsAfter,
      sidecarRequestDelta: requestDelta(requestsBefore, requestsAfter),
      sidecarContextRequests: contextRequestCount(requestsAfter),
      toolCalls: host.dispatcher.calls,
      memoryToolCalls: host.dispatcher.calls.length,
      capabilityCalls: host.capabilityCalls,
      explicitQueryCalls: host.capabilityCalls.filter((call) => call.endpoint === '/query').length,
      blocks: turn.blocks,
      ...rendered,
      sidecarContextsBefore: before.contexts,
      sidecarContextsAfter: after.contexts,
      sidecarRecallsBefore: before.recalls,
      sidecarRecallsAfter: after.recalls,
      corpusHash: corpusBefore.hash,
      corpusCount: corpusBefore.count,
      corpusInjectedInBaseline: null,
    };

    expect(PRODUCT_MEMORY_TOOL_NAMES.length).toBeGreaterThan(0);
    expect(PRODUCT_MEMORY_TOOL_NAMES).toHaveLength(MEMORY_TOOL_NAMES.length);
    expect(host.availableMemoryTools).toEqual([]);
    expect(requestsAfter.total).toBe(requestsBefore.total);
    expect(contextRequestCount(requestsAfter)).toBe(contextRequestCount(requestsBefore));
    expect(after.contexts).toBe(before.contexts);
    expect(after.recalls).toBe(before.recalls);
    expect(host.contextRequests).toHaveLength(0);
    expect(host.httpRequests).toHaveLength(0);
    expect(host.dispatcher.calls).toHaveLength(0);
    expect(host.capabilityCalls).toHaveLength(0);
    expect(turn.blocks).toEqual([]);
    expect(rendered.renderer).toBe('packages/opencode-plugin/index.js#buildContextBlock');
    expect(rendered.rendererBytes).toBe(0);
    expect(rendered.finalMemorySlot).toBe(NO_MEMORY_SLOT);
    expect(rendered.memoryDerivedBytes).toBe(0);
    expect(rendered.slotBytes).toBe(Buffer.byteLength(NO_MEMORY_SLOT, 'utf8'));
    expect(rendered.finalMemorySlot).not.toMatch(/\[F\d+\]/);
    expect(corpusBefore.count).toBeGreaterThanOrEqual(3);
  });

  it('baseline-auto：真实 sidecar /context（gate 默认 off）产生真实 fragments/blocks 与 trace', async () => {
    const requestsBefore = requestSnapshot(baselineHttpCounts);
    const context = await postJson(`${baseline.sidecar.url}/context`, {
      agentId: 'opencode',
      threadId: 'th_w1c_baseline',
      turnId: 'turn_w1c_baseline',
      turnKind: 'human',
      domains: DOMAINS,
      query: QUERY,
    });
    const requestsAfter = requestSnapshot(baselineHttpCounts);

    expect(contextRequestCount(requestsAfter)).toBe(contextRequestCount(requestsBefore) + 1);
    expect(context.status).toBe(200);
    expect(context.body.ok).toBe(true);
    expect(context.body.data.degraded).toBe(false);
    expect(baseline.evidence.effective.recall.candidateQualityGate.enabled).toBe(false);

    const body = context.body.data;
    expect(body.fragments.length).toBeGreaterThan(0);
    expect(body.blocks.length).toBeGreaterThan(0);
    expect(body.applied.action).toBe('speak');
    expect(body.applied.fragments).toBeGreaterThan(0);
    expect(body.warnings).not.toContain('candidate_quality_gate');
    expect(body.tracePersisted).toBe(true);
    expect(typeof body.traceId).toBe('string');

    const trace = await baseline.local.store.getTrace(body.traceId);
    expect(trace).not.toBeNull();
    expect(trace.candidates.length).toBeGreaterThan(0);
    expect(trace.injected.length).toBeGreaterThan(0);

    const evidence = selectedEvidence(body, trace);
    baselineEvidence = {
      arm: 'baseline-auto',
      config: baseline.evidence,
      ...evidence,
    };

    const selectedIds = evidence.selected.flatMap((fragment) => fragment.sourceIds);
    expect(selectedIds).toEqual(expect.arrayContaining([seedFact.id, neighborFact.id]));
    expect(evidence.injected.length).toBeGreaterThan(0);
    expect(evidence.citations.length).toBeGreaterThan(0);
    expect(evidence.trace.injected.length).toBeGreaterThan(0);
    expect(evidence.trace.candidates.every((entry) => entry.filteredReason === undefined)).toBe(true);

    // 证明 none-suppressed 的空 slot 是抑制结果，而不是空 corpus / 坏运行时。
    noneEvidence.corpusInjectedInBaseline = true;
  });

  it('candidate-auto：gate 显式开启后低质量候选被 quality_gate_* 过滤并可解释地沉默', async () => {
    const context = await postJson(`${candidate.sidecar.url}/context`, {
      agentId: 'opencode',
      threadId: 'th_w1c_candidate',
      turnId: 'turn_w1c_candidate',
      turnKind: 'human',
      domains: DOMAINS,
      query: QUERY,
    });

    expect(context.status).toBe(200);
    expect(context.body.ok).toBe(true);
    expect(candidate.evidence.requested.recall.candidateQualityGate.enabled).toBe(true);
    expect(candidate.evidence.effective.recall.candidateQualityGate).toEqual({
      enabled: true,
      minFinal: 0.8,
      minConfidence: 0,
      graphOnlyMinFinal: 0.85,
    });

    const body = context.body.data;
    expect(body.warnings).toContain('candidate_quality_gate');
    expect(body.fragments).toHaveLength(0);
    expect(body.blocks).toHaveLength(0);
    expect(body.applied.action).toBe('silent');
    expect(body.applied.fragments).toBe(0);
    expect(body.silenceReason).toBe('quality_gate');
    expect(body.degraded).toBe(false);
    expect(body.tracePersisted).toBe(true);

    const trace = await candidate.local.store.getTrace(body.traceId);
    expect(trace).not.toBeNull();
    const reasons = [...new Set(trace.candidates
      .map((entry) => entry.filteredReason)
      .filter((reason) => typeof reason === 'string'))].sort();
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.every((reason) => reason.startsWith('quality_gate_'))).toBe(true);
    expect(reasons).toEqual(expect.arrayContaining(['quality_gate_low_final']));
    expect(reasons).toContain('quality_gate_graph_only');
    expect(trace.silenceReason).toBe('quality_gate');
    expect(trace.candidates.length).toBeGreaterThanOrEqual(3);
    expect(trace.candidates.map((entry) => entry.id))
      .toEqual(expect.arrayContaining([seedFact.id, weakFact.id, neighborFact.id]));

    candidateEvidence = {
      arm: 'candidate-auto',
      config: candidate.evidence,
      gate: candidate.evidence.effective.recall.candidateQualityGate,
      filteredReasons: reasons,
      filteredCandidates: trace.candidates
        .filter((entry) => entry.filteredReason)
        .map((entry) => ({
          id: entry.id,
          rank: entry.rank,
          score: entry.score,
          filteredReason: entry.filteredReason,
        })),
      silenceReason: body.silenceReason,
      warnings: body.warnings,
      traceId: body.traceId,
    };

    // gate 是实验配置，不是产品默认；baseline 仍保持 off。
    expect(baseline.evidence.effective.recall.candidateQualityGate.enabled).toBe(false);
  });

  it('explicit-scripted：真实 capability /query + /search；同一 test host 内先执行真实 zero-call turn', async () => {
    const host = new TestHostAdapter({
      name: 'explicit-scripted-test-host',
      service,
      sidecarUrl: baseline.sidecar.url,
      autoRecall: false,
      exposeMemoryTools: true,
    });
    expect(host.availableMemoryTools).toEqual(PRODUCT_MEMORY_TOOL_NAMES);
    expect(host.availableMemoryTools).toEqual(expect.arrayContaining(['memory_query', 'memory_search']));

    // 真实 zero-call turn：同一 host 暴露真实 memory tools，脚本 driver 决定本 turn 不调用。
    // 不是静态对象：calls、/context 请求、sidecar counters 都是执行后读取的实际状态。
    const zeroRequestsBefore = requestSnapshot(baselineHttpCounts);
    const zeroBefore = recallStats(baseline);
    const zeroTurn = await host.runTurn({
      query: EXPLICIT_QUERY,
      threadId: 'th_w1c_explicit_zero',
      turnId: 'turn_w1c_explicit_zero',
      driver: () => ({ decision: 'no-call' }),
    });
    const zeroAfter = recallStats(baseline);
    const zeroRequestsAfter = requestSnapshot(baselineHttpCounts);
    const zeroRendered = host.renderMemorySlot(zeroTurn.blocks);
    const zeroDispatcherCalls = [...host.dispatcher.calls];
    expect(zeroDispatcherCalls).toHaveLength(0);
    expect(zeroTurn.blocks).toEqual([]);
    expect(zeroRendered.finalMemorySlot).toBe(NO_MEMORY_SLOT);
    expect(zeroRendered.memoryDerivedBytes).toBe(0);
    expect(zeroAfter.contexts).toBe(zeroBefore.contexts);
    expect(zeroAfter.recalls).toBe(zeroBefore.recalls);
    expect(contextRequestCount(zeroRequestsAfter)).toBe(contextRequestCount(zeroRequestsBefore));
    expect(zeroRequestsAfter.total).toBe(zeroRequestsBefore.total);

    const zeroCall = {
      turn: 'zero-call',
      driverDecision: zeroTurn.driverDecision,
      availableMemoryTools: host.availableMemoryTools,
      memoryToolsExposed: host.availableMemoryTools.length > 0,
      contextRequests: [...host.contextRequests],
      contextRequestCount: host.contextRequests.length,
      httpRequests: [...host.httpRequests],
      sidecarRequests: zeroRequestsAfter,
      sidecarRequestDelta: requestDelta(zeroRequestsBefore, zeroRequestsAfter),
      sidecarContextRequests: contextRequestCount(zeroRequestsAfter),
      dispatcherCalls: zeroDispatcherCalls,
      dispatcherCallCount: zeroDispatcherCalls.length,
      blocks: zeroTurn.blocks,
      ...zeroRendered,
      sidecarContextsBefore: zeroBefore.contexts,
      sidecarContextsAfter: zeroAfter.contexts,
      sidecarRecallsBefore: zeroBefore.recalls,
      sidecarRecallsAfter: zeroAfter.recalls,
    };

    // 真实 capability 正调用：仍是脚本 driver 主动发起，不是 Agent 自主调用。
    const requestsBefore = requestSnapshot(baselineHttpCounts);
    const before = recallStats(baseline);
    const calls = [];

    const queryArgs = {
      actor: ACTOR,
      domains: DOMAINS,
      query: EXPLICIT_QUERY,
      types: ['fact'],
      limit: 10,
      offset: 0,
    };
    const queried = await client.query(queryArgs);
    calls.push(host.recordCapabilityCall({
      tool: 'memory_query',
      transport: 'capability-http',
      endpoint: '/query',
      args: queryArgs,
      at: Date.now(),
      status: 'ok',
      recordCount: queried.data.records.length,
      ids: queried.data.records.map((record) => record.id),
      bytes: bytesOf(queried.data.records),
      records: queried.data.records.map((record) => ({
        id: record.id,
        kind: record.kind,
        text: record.text,
        score: record.score,
        why: record.why,
        provenance: record.retrievalProvenance,
      })),
    }));

    const searchArgs = {
      actor: ACTOR,
      domains: DOMAINS,
      query: EXPLICIT_QUERY,
      types: ['fact'],
      limit: 10,
      includeRelations: false,
      includeArchived: false,
    };
    const searched = await client.search(searchArgs);
    calls.push(host.recordCapabilityCall({
      tool: 'memory_search',
      transport: 'capability-http',
      endpoint: '/search',
      args: searchArgs,
      at: Date.now(),
      status: 'ok',
      recordCount: searched.data.records.length,
      ids: searched.data.records.map((record) => record.id),
      bytes: bytesOf(searched.data.records),
      records: searched.data.records.map((record) => ({
        id: record.id,
        kind: record.kind,
        text: record.text,
        score: record.score,
        why: record.why,
        provenance: record.retrievalProvenance,
      })),
    }));

    const after = recallStats(baseline);
    const requestsAfter = requestSnapshot(baselineHttpCounts);
    const queryCall = calls.find((call) => call.tool === 'memory_query');
    const searchCall = calls.find((call) => call.tool === 'memory_search');
    expect(queryCall.ids).toContain(seedFact.id);
    expect(searchCall.ids).toContain(seedFact.id);
    expect(queryCall.records.find((record) => record.id === seedFact.id).text)
      .toContain('w1cwire aurora build ready');
    expect(searchCall.records.find((record) => record.id === seedFact.id).text)
      .toContain('w1cwire aurora build ready');
    expect(after.contexts).toBe(before.contexts);
    expect(after.recalls).toBe(before.recalls);
    expect(contextRequestCount(requestsAfter)).toBe(contextRequestCount(requestsBefore));
    expect(host.contextRequests).toHaveLength(0);
    expect(host.httpRequests).toHaveLength(0);

    // 只渲染真实返回的 tool result；自动 memory slot 固定 no-memory 表示。
    const finalMemorySlot = calls
      .flatMap((call) => call.records.map((record) => `[${call.tool}] ${record.id}: ${record.text}`))
      .join('\n');
    expect(finalMemorySlot).toContain(seedFact.id);
    expect(finalMemorySlot).not.toMatch(/\[F\d+\]/);
    const memoryDerivedBytes = calls.reduce((sum, call) => sum + call.bytes, 0);

    // dispatcher 自检：同一 test dispatcher 调真实 `TOOL_SPECS.memory_query` handler 并记录实际 call。
    const dispatcherProbe = await host.dispatcher.call('memory_query', {
      query: EXPLICIT_QUERY,
      types: ['fact'],
      limit: 3,
    });
    expect(dispatcherProbe.structuredContent.memories).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: seedFact.id })]),
    );
    expect(host.dispatcher.calls).toHaveLength(1);
    expect(host.dispatcher.calls[0]).toMatchObject({
      tool: 'memory_query',
      status: 'ok',
    });

    explicitEvidence = {
      arm: 'explicit-scripted',
      driver: 'scripted',
      agentAutonomy: 'scripted',
      qualityEvidence: false,
      automaticContext: host.autoRecall,
      availableMemoryTools: host.availableMemoryTools,
      sidecarContextsBefore: before.contexts,
      sidecarContextsAfter: after.contexts,
      sidecarRecallsBefore: before.recalls,
      sidecarRecallsAfter: after.recalls,
      sidecarRequestDelta: requestDelta(requestsBefore, requestsAfter),
      calls,
      memoryDerivedBytes,
      zeroCall,
      finalMemorySlot,
      dispatcherProbe: {
        tool: 'memory_query',
        status: host.dispatcher.calls[0].status,
        recordCount: dispatcherProbe.structuredContent.memories.length,
        ids: dispatcherProbe.structuredContent.memories.map((memory) => memory.id),
      },
    };

    expect(explicitEvidence.driver).toBe('scripted');
    expect(explicitEvidence.agentAutonomy).toBe('scripted');
    expect(explicitEvidence.qualityEvidence).toBe(false);
    expect(explicitEvidence.automaticContext).toBe(false);
    expect(explicitEvidence.sidecarRequestDelta.total).toBe(0);
    expect(explicitEvidence.zeroCall.sidecarRequestDelta.total).toBe(0);
  });

  it('报告文件存在且关键标签/边界与实际证据一致、默认 gate 仍为 off、frozen corpus 未被 arm 改写', async () => {
    // 必须读真实报告文件；不能只比较测试文件内的常量。
    const report = await readFile(REPORT_PATH, 'utf8');
    expect(report.trim().length).toBeGreaterThan(0);
    for (const label of REPORT_LABELS) {
      expect(report).toContain(label);
    }
    expect(report).toContain('test-host negative-control');
    expect(report).toContain('zero-call');
    expect(report).toContain('buildContextBlock');
    expect(report).toContain('packages/mcp/src/tools.mjs');
    expect(report).toContain('runtime.recall.stats()');

    const defaults = defaultSidecarConfig();
    expect(defaults.recall.candidateQualityGate).toEqual({
      enabled: false,
      minFinal: 0.5,
      minConfidence: 0,
      graphOnlyMinFinal: 0.55,
    });
    expect(normalizeSidecarConfig({ schema: 1 }).recall.candidateQualityGate.enabled).toBe(false);
    expect(baseline.config.recall.candidateQualityGate.enabled).toBe(false);
    expect(candidate.config.recall.candidateQualityGate.enabled).toBe(true);

    corpusAfter = await corpusSnapshot();
    expect(corpusAfter).toEqual(corpusBefore);

    // 供人工报告引用的最小证据快照；不是 benchmark 分数。
    expect(noneEvidence).toMatchObject({
      arm: 'none-suppressed',
      evidenceClass: 'test-host negative-control / wiring',
      memoryToolCalls: 0,
      explicitQueryCalls: 0,
      finalMemorySlot: NO_MEMORY_SLOT,
      memoryDerivedBytes: 0,
    });
    expect(baselineEvidence.arm).toBe('baseline-auto');
    expect(baselineEvidence.injected.length).toBeGreaterThan(0);
    expect(candidateEvidence.arm).toBe('candidate-auto');
    expect(candidateEvidence.silenceReason).toBe('quality_gate');
    expect(explicitEvidence.arm).toBe('explicit-scripted');
    expect(explicitEvidence.zeroCall.dispatcherCallCount).toBe(0);
    expect(explicitEvidence.zeroCall.finalMemorySlot).toBe(NO_MEMORY_SLOT);
    expect(explicitEvidence.zeroCall.memoryToolsExposed).toBe(true);
  });
});
