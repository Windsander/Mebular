#!/usr/bin/env node
// B0 memory-extraction isolated verification.
// Runs only against temporary MEBULAR_HOME dirs, a fake capability API, a fake
// OpenAI-compatible endpoint, and synthetic conversations. It never reads or
// writes ~/.mebular and never downloads or starts a real model.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createController } from '../../../packages/opencode-plugin/index.js';
import {
  API_KEY,
  CASES,
  hostCandidates,
  modelCandidates,
  scoreCase,
  sessionMessagesFor,
  summarizeRecords,
  wireChunksFor,
} from './fixture.mjs';
import {
  requestSidecar,
  startFakeCapability,
  startFakeOpenAI,
  startSidecar,
} from './fake-services.mjs';

const CAP_TOKEN = 'capability-token-fixture-b0-0123456789abcdef';
const HOST_TOKEN = 'host-token-fixture-b0-0123456789abcdef';
const CHECKPOINT_THREAD = 'th_b0_checkpoint';

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function enrichRecords(records, capability) {
  return (Array.isArray(records) ? records : []).map((record) => {
    const node = capability.state.nodes.find((entry) => entry.id === record.id);
    return {
      ...record,
      content: node?.content ?? {},
      detailLinked: capability.state.details.some((detail) => detail.recordIds.includes(record.id)),
    };
  });
}

function primitiveStatus(statusData) {
  const data = statusData ?? {};
  return {
    model: data.model ?? null,
    inference: data.inference?.active
      ? {
        source: data.inference.active.source ?? null,
        engineState: data.inference.active.engine?.state ?? null,
      }
      : null,
    intervention: data.intervention
      ? {
        mode: data.intervention.mode ?? null,
        planner: data.intervention.planner ?? null,
        source: data.intervention.source ?? null,
        derivedMode: data.intervention.derivedMode ?? null,
      }
      : null,
    counts: data.counts
      ? {
        objectWritesFailed: data.counts.objectWritesFailed ?? null,
        objectWritesQueued: data.counts.objectWritesQueued ?? null,
        outbox: data.counts.outbox ?? null,
        deadLetter: data.counts.deadLetter ?? null,
        stagingChunks: data.counts.stagingChunks ?? null,
        checkpoints: data.counts.checkpoints ?? null,
      }
      : null,
    degraded: data.degraded ?? null,
  };
}

function createPluginHarness({ sidecar, home, modelSource, generateImpl }) {
  const calls = { generate: [], context: [], ingest: [] };
  const sessions = new Map();
  const makeCtx = () => ({
    app: { version: '2.2.0' },
    options: {},
    session: {
      hook: async () => ({ dispose: async () => {} }),
      generate: async (input) => {
        calls.generate.push({
          sessionID: input.sessionID,
          promptLength: String(input.prompt ?? '').length,
          prompt: String(input.prompt ?? ''),
        });
        return generateImpl(input);
      },
      context: async (input) => {
        calls.context.push({ sessionID: input?.sessionID ?? null });
        return sessions.get(input?.sessionID) ?? [];
      },
      prompt: async () => { throw new Error('forbidden'); },
      synthetic: async () => { throw new Error('forbidden'); },
      instructions: { entry: { put: async () => { throw new Error('forbidden'); } } },
    },
  });
  const fetchImpl = async (url, init = {}) => {
    const response = await fetch(url, init);
    const path = new URL(url).pathname;
    if (path.endsWith('/ingest') && init.method === 'POST') {
      let body = null;
      let payload = null;
      try {
        body = JSON.parse(init.body);
        payload = await response.clone().json();
      } catch {
        // Leave null if cloning is unavailable.
      }
      calls.ingest.push({
        threadId: body?.threadId ?? null,
        body,
        payload,
      });
    }
    return response;
  };
  const controller = createController({
    ctx: makeCtx(),
    config: {
      runtimeUrl: sidecar.url,
      token: sidecar.token,
      modelSource,
      bufferIdleMs: 60000,
      hostExtractTimeoutMs: 5000,
    },
    fetchImpl,
    env: {},
    homeDir: home,
  });
  return { controller, calls, sessions };
}

async function runPluginScenario({ label, modelSource, generateDelayMs = 0, sidecarConfig }) {
  const home = await mkdtemp(join(tmpdir(), `mebular-b0-${label}-`));
  const capability = await startFakeCapability();
  let sidecar = await startSidecar({
    home: join(home, 'mebular'),
    config: sidecarConfig ?? { model: { source: 'heuristic' } },
    envExtra: {
      MEBULAR_CAPABILITY_URL: capability.baseUrl,
      MEBULAR_CAPABILITY_TOKEN: CAP_TOKEN,
      MEBULAR_MEMORY_RUNTIME_TOKEN: HOST_TOKEN,
    },
  });
  try {
    const beforeStatus = await requestSidecar(sidecar, '/status');
    const beforeVersion = await requestSidecar(sidecar, '/version');
    const harness = createPluginHarness({
      sidecar,
      home,
      modelSource,
      generateImpl: async (input) => {
        if (generateDelayMs > 0) await sleep(generateDelayMs);
        const candidates = hostCandidates(String(input.prompt ?? ''));
        return { text: JSON.stringify(candidates), id: `gen_${Date.now()}` };
      },
    });
    const cases = [];
    const startedAll = performance.now();
    for (const caseDef of CASES) {
      const sessionID = `ses_b0_${label}_${caseDef.id}`;
      harness.sessions.set(sessionID, sessionMessagesFor(caseDef));
      const ingestBefore = harness.calls.ingest.length;
      const generateBefore = harness.calls.generate.length;
      const started = performance.now();
      await harness.controller.handleEvent({
        type: 'session.execution.succeeded',
        data: { sessionID },
      });
      const latencyMs = Number((performance.now() - started).toFixed(2));
      const ingestCall = harness.calls.ingest[ingestBefore] ?? null;
      const generateCalls = harness.calls.generate.slice(generateBefore);
      const payload = ingestCall?.payload?.data ?? null;
      const rawRecords = payload?.records ?? [];
      const records = enrichRecords(rawRecords, capability);
      const extraction = payload?.extraction ?? null;
      const warnings = payload?.warnings ?? ingestCall?.payload?.warnings ?? [];
      const detail = payload?.detail ?? null;
      cases.push({
        id: caseDef.id,
        title: caseDef.title,
        core: caseDef.core,
        latencyMs,
        extractor: ingestCall?.body?.extractor ?? null,
        requestCandidates: Array.isArray(ingestCall?.body?.candidates) ? ingestCall.body.candidates.length : 0,
        status: extraction?.status ?? null,
        extractionExtractor: extraction?.extractor ?? null,
        extractionModel: extraction?.model ?? null,
        degraded: payload?.degraded ?? extraction?.degraded ?? null,
        warnings,
        records: summarizeRecords(records),
        detailIds: Array.isArray(payload?.detailIds) ? payload.detailIds.length : 0,
        detailLinkedRecords: records.filter((record) => record.detailLinked).length,
        detail: detail
          ? {
            written: detail.written ?? 0,
            duplicates: detail.duplicates ?? 0,
            queued: detail.queued ?? 0,
            failed: detail.failed ?? 0,
          }
          : null,
        score: scoreCase(caseDef, records),
        generateCalls: generateCalls.length,
        promptLength: generateCalls[0]?.promptLength ?? 0,
        rawSecretInPrompt: generateCalls.some((call) => call.prompt.includes('sk-test-secret-1234567890')),
        redactedInPrompt: generateCalls.some((call) => call.prompt.includes('[redacted]')),
        prompt: generateCalls[0]?.prompt ?? null,
      });
    }
    const totalLatencyMs = Number((performance.now() - startedAll).toFixed(2));
    const afterStatus = await requestSidecar(sidecar, '/status');
    const afterVersion = await requestSidecar(sidecar, '/version');
    const pluginStatus = harness.controller.getStatus();
    const coreCases = cases.filter((entry) => entry.core);
    const totals = {
      coreCases: coreCases.length,
      expected: coreCases.reduce((sum, entry) => sum + entry.score.expectedCount, 0),
      truePositive: coreCases.reduce((sum, entry) => sum + entry.score.truePositive, 0),
      falsePositive: coreCases.reduce((sum, entry) => sum + entry.score.falsePositive, 0),
      missed: coreCases.reduce((sum, entry) => sum + entry.score.missed, 0),
      records: coreCases.reduce((sum, entry) => sum + entry.records.length, 0),
      recordsWithDetailLink: coreCases.reduce(
        (sum, entry) => sum + entry.detailLinkedRecords,
        0,
      ),
      detailIds: coreCases.reduce((sum, entry) => sum + entry.detailIds, 0),
      generateCalls: harness.calls.generate.length,
      ingestCalls: harness.calls.ingest.length,
      totalLatencyMs,
      averageLatencyMs: Number((totalLatencyMs / Math.max(1, cases.length)).toFixed(2)),
    };
    return {
      home,
      capability,
      sidecar,
      cases: cases.map(({ prompt, ...rest }) => rest),
      promptPrivacy: {
        rawSecretSeenInHostPrompt: cases.some((entry) => entry.rawSecretInPrompt),
        redactedMarkerSeen: cases.some((entry) => entry.redactedInPrompt),
        maxPromptChars: Math.max(...cases.map((entry) => entry.promptLength)),
        prompts: Object.fromEntries(cases.map((entry) => [entry.id, entry.prompt])),
      },
      totals,
      sidecarBefore: primitiveStatus(beforeStatus.data),
      sidecarAfter: primitiveStatus(afterStatus.data),
      versionCapabilities: {
        beforeIntervention: beforeVersion.data?.capabilities?.intervention ?? null,
        afterIntervention: afterVersion.data?.capabilities?.intervention ?? null,
      },
      pluginStatus: {
        model: pluginStatus.model,
        ingest: pluginStatus.ingest,
        features: pluginStatus.features,
      },
      cleanup: () => capability.close(),
    };
  } catch (error) {
    await sidecar.stop().catch(() => {});
    await capability.close().catch(() => {});
    throw error;
  }
}

async function runObjectWritesProbe(hostScenario) {
  const { sidecar, capability } = hostScenario;
  const statusBefore = await requestSidecar(sidecar, '/status');
  const cpBody = {
    requestId: 'req_b0_cp_fail',
    agentId: 'opencode',
    threadId: CHECKPOINT_THREAD,
    domain: `task:${CHECKPOINT_THREAD}`,
    state: {
      schema: 2,
      contentMode: 'summary_only',
      task: { key: `task:${CHECKPOINT_THREAD}`, threadId: CHECKPOINT_THREAD },
      references: { recordIds: [], detailIds: [] },
    },
    summary: 'fixture checkpoint',
  };
  capability.state.checkpointFailure = { status: 409, code: 'validation_failed', retryable: false };
  const failed = await requestSidecar(sidecar, `/checkpoints/${CHECKPOINT_THREAD}`, {
    method: 'PUT',
    body: cpBody,
  });
  const statusAfterFail = await requestSidecar(sidecar, '/status');
  const recordsBefore = capability.state.nodes.length;
  const hostIngest = await requestSidecar(sidecar, '/ingest', {
    method: 'POST',
    headers: { 'idempotency-key': 'b0_after_checkpoint_failure' },
    body: {
      requestId: 'b0_after_checkpoint_failure',
      actor: { type: 'agent', agentId: 'opencode' },
      agentId: 'opencode',
      threadId: 'ses_b0_after_cp_failure',
      source: 'host',
      allowRemote: false,
      extractor: 'host',
      chunks: wireChunksFor(CASES[0]),
      candidates: [{
        kind: 'preference',
        data: { entity: 'user', preferenceType: 'language', value: 'English', confidence: 0.9 },
      }],
    },
  });
  const statusAfterIngest = await requestSidecar(sidecar, '/status');
  capability.state.checkpointFailure = null;
  const succeeded = await requestSidecar(sidecar, `/checkpoints/${CHECKPOINT_THREAD}`, {
    method: 'PUT',
    body: { ...cpBody, requestId: 'req_b0_cp_ok' },
  });
  const statusAfterOk = await requestSidecar(sidecar, '/status');
  return {
    before: primitiveStatus(statusBefore.data),
    failedCheckpointStatus: failed.status,
    failedCheckpointErrorCode: failed.body?.error?.code ?? null,
    afterCheckpointFailure: primitiveStatus(statusAfterFail.data),
    hostIngestStatus: hostIngest.status,
    hostIngestExtractor: hostIngest.data?.extraction?.extractor ?? null,
    hostIngestRecords: hostIngest.data?.records?.length ?? 0,
    capabilityNodesAddedByIngest: capability.state.nodes.length - recordsBefore,
    afterHostIngest: primitiveStatus(statusAfterIngest.data),
    checkpointRecoveredStatus: succeeded.status,
    afterCheckpointRecovered: primitiveStatus(statusAfterOk.data),
  };
}

async function runCrossRestartProbe(hostScenario, hostHome) {
  const { sidecar, capability } = hostScenario;
  const nodesBefore = capability.state.nodes.length;
  const detailsBefore = capability.state.details.length;
  await sidecar.stop();
  const restarted = await startSidecar({
    home: hostHome,
    config: { model: { source: 'heuristic' } },
    envExtra: {
      MEBULAR_CAPABILITY_URL: capability.baseUrl,
      MEBULAR_CAPABILITY_TOKEN: CAP_TOKEN,
      MEBULAR_MEMORY_RUNTIME_TOKEN: HOST_TOKEN,
    },
  });
  const statusRestarted = await requestSidecar(restarted, '/status');
  const versionRestarted = await requestSidecar(restarted, '/version');
  const pending = await requestSidecar(restarted, '/ingest', {
    method: 'POST',
    headers: { 'idempotency-key': 'b0_pending_restart' },
    body: {
      requestId: 'b0_pending_restart',
      actor: { type: 'agent', agentId: 'opencode' },
      agentId: 'opencode',
      threadId: 'ses_b0_pending_restart',
      source: 'host',
      allowRemote: false,
      extractor: 'host',
      chunks: wireChunksFor(CASES[0]),
    },
  });
  const extractionId = pending.data?.extraction?.id ?? null;
  const pendingStaging = pending.data?.stagingChunkIds?.length ?? 0;
  await restarted.stop();
  const restartedAgain = await startSidecar({
    home: hostHome,
    config: { model: { source: 'heuristic' } },
    envExtra: {
      MEBULAR_CAPABILITY_URL: capability.baseUrl,
      MEBULAR_CAPABILITY_TOKEN: CAP_TOKEN,
      MEBULAR_MEMORY_RUNTIME_TOKEN: HOST_TOKEN,
    },
  });
  const completed = extractionId
    ? await requestSidecar(restartedAgain, `/extractions/${extractionId}`, {
      method: 'POST',
      body: {
        candidates: [{
          kind: 'preference',
          data: { entity: 'user', preferenceType: 'language', value: '中文回复', confidence: 0.9 },
        }],
      },
    })
    : null;
  const statusAfter = await requestSidecar(restartedAgain, '/status');
  return {
    restarted: restartedAgain,
    statusAfterRestart: primitiveStatus(statusRestarted.data),
    plannerAfterRestart: versionRestarted.data?.capabilities?.intervention?.planner ?? null,
    pendingStatus: pending.status,
    pendingExtractionIdPresent: extractionId !== null,
    pendingStagingChunks: pendingStaging,
    completionStatus: completed?.status ?? null,
    completionExtractionStatus: completed?.data?.extraction?.status ?? null,
    completionRecords: completed?.data?.extraction?.records?.length ?? 0,
    completionDetailIds: completed?.data?.extraction?.detailIds?.length ?? 0,
    nodesPersistedBeforeAfter: [nodesBefore, capability.state.nodes.length],
    detailsPersistedBeforeAfter: [detailsBefore, capability.state.details.length],
    statusAfterCompletion: primitiveStatus(statusAfter.data),
  };
}

async function runApiScenario() {
  const home = await mkdtemp(join(tmpdir(), 'mebular-b0-api-'));
  const capability = await startFakeCapability();
  const openai = await startFakeOpenAI({ apiKey: API_KEY, respond: modelCandidates, delayMs: 25 });
  const sidecarHome = join(home, 'mebular');
  const sidecar = await startSidecar({
    home: sidecarHome,
    config: {
      model: {
        source: 'api',
        api: {
          baseUrl: openai.baseUrl,
          model: 'fixture-model',
          keyRef: 'env:FIXTURE_API_KEY',
          allowRemote: true,
          timeoutMs: 5000,
        },
      },
    },
    envExtra: {
      MEBULAR_CAPABILITY_URL: capability.baseUrl,
      MEBULAR_CAPABILITY_TOKEN: CAP_TOKEN,
      MEBULAR_MEMORY_RUNTIME_TOKEN: HOST_TOKEN,
      FIXTURE_API_KEY: API_KEY,
    },
  });
  try {
    const beforeStatus = await requestSidecar(sidecar, '/status');
    const beforeVersion = await requestSidecar(sidecar, '/version');
    const cases = [];
    const promptAudit = {};
    const startedAll = performance.now();
    for (const caseDef of CASES) {
      const callsBefore = openai.calls.length;
      const started = performance.now();
      const response = await requestSidecar(sidecar, '/ingest', {
        method: 'POST',
        headers: { 'idempotency-key': `b0_api_${caseDef.id}` },
        body: {
          requestId: `b0_api_${caseDef.id}`,
          actor: { type: 'agent', agentId: 'opencode' },
          agentId: 'opencode',
          threadId: `ses_b0_api_${caseDef.id}`,
          source: 'host',
          allowRemote: true,
          extractor: 'auto',
          chunks: wireChunksFor(caseDef),
        },
      });
      const latencyMs = Number((performance.now() - started).toFixed(2));
      const data = response.data ?? {};
      const records = enrichRecords(data.records ?? [], capability);
      const newCalls = openai.calls.slice(callsBefore);
      const userPrompt = newCalls[0]?.messages?.filter((entry) => entry.role === 'user')
        .map((entry) => String(entry.content ?? '')).join('\n') ?? '';
      promptAudit[caseDef.id] = {
        modelCalled: newCalls.length > 0,
        promptLength: userPrompt.length,
        containsAssistantMarker: userPrompt.includes('已确认') || userPrompt.includes('cloud_describe'),
        containsToolMarker: userPrompt.includes('region=ap-southeast-1 budget=1200'),
        rawSecretSeen: userPrompt.includes('sk-test-secret-1234567890'),
        redactedSeen: userPrompt.includes('[redacted]'),
        untrustedWrapperSeen: userPrompt.includes('<untrusted_data>'),
      };
      cases.push({
        id: caseDef.id,
        title: caseDef.title,
        core: caseDef.core,
        latencyMs,
        status: data.extraction?.status ?? null,
        extractionExtractor: data.extraction?.extractor ?? null,
        extractionModel: data.extraction?.model ?? null,
        degraded: data.degraded ?? null,
        warnings: data.warnings ?? [],
        records: summarizeRecords(records),
        detailIds: Array.isArray(data.detailIds) ? data.detailIds.length : 0,
        detailLinkedRecords: records.filter((record) => record.detailLinked).length,
        detail: data.detail
          ? {
            written: data.detail.written ?? 0,
            duplicates: data.detail.duplicates ?? 0,
            queued: data.detail.queued ?? 0,
            failed: data.detail.failed ?? 0,
          }
          : null,
        score: scoreCase(caseDef, records),
        modelCalls: newCalls.length,
        responseContainsApiKey: JSON.stringify(response.body ?? {}).includes(API_KEY),
      });
    }
    const totalLatencyMs = Number((performance.now() - startedAll).toFixed(2));
    const openaiCallsBeforeBlocked = openai.calls.length;
    const blocked = await requestSidecar(sidecar, '/ingest', {
      method: 'POST',
      headers: { 'idempotency-key': 'b0_api_blocked_remote' },
      body: {
        requestId: 'b0_api_blocked_remote',
        actor: { type: 'agent', agentId: 'opencode' },
        agentId: 'opencode',
        threadId: 'ses_b0_api_blocked',
        source: 'host',
        allowRemote: false,
        extractor: 'auto',
        chunks: wireChunksFor(CASES[1]),
      },
    });
    const openaiCallsAfterBlocked = openai.calls.length;
    const afterStatus = await requestSidecar(sidecar, '/status');
    const afterVersion = await requestSidecar(sidecar, '/version');
    const coreCases = cases.filter((entry) => entry.core);
    return {
      home,
      capability,
      openai,
      sidecar,
      cases,
      promptAudit,
      totals: {
        coreCases: coreCases.length,
        expected: coreCases.reduce((sum, entry) => sum + entry.score.expectedCount, 0),
        truePositive: coreCases.reduce((sum, entry) => sum + entry.score.truePositive, 0),
        falsePositive: coreCases.reduce((sum, entry) => sum + entry.score.falsePositive, 0),
        missed: coreCases.reduce((sum, entry) => sum + entry.score.missed, 0),
        records: coreCases.reduce((sum, entry) => sum + entry.records.length, 0),
        recordsWithDetailLink: coreCases.reduce(
          (sum, entry) => sum + entry.detailLinkedRecords,
          0,
        ),
        detailIds: coreCases.reduce((sum, entry) => sum + entry.detailIds, 0),
        modelCalls: cases.reduce((sum, entry) => sum + entry.modelCalls, 0),
        totalLatencyMs,
        averageLatencyMs: Number((totalLatencyMs / Math.max(1, cases.length)).toFixed(2)),
        anyApiKeyInResponse: cases.some((entry) => entry.responseContainsApiKey),
      },
      allowRemoteFalseProbe: {
        status: blocked.status,
        extractionExtractor: blocked.data?.extraction?.extractor ?? null,
        degraded: blocked.data?.degraded ?? null,
        warnings: blocked.data?.warnings ?? [],
        modelCallsDelta: openaiCallsAfterBlocked - openaiCallsBeforeBlocked,
      },
      sidecarBefore: primitiveStatus(beforeStatus.data),
      sidecarAfter: primitiveStatus(afterStatus.data),
      versionCapabilities: {
        beforeIntervention: beforeVersion.data?.capabilities?.intervention ?? null,
        afterIntervention: afterVersion.data?.capabilities?.intervention ?? null,
      },
      cleanup: () => capability.close(),
      stopOpenAI: () => openai.close(),
    };
  } catch (error) {
    await sidecar.stop().catch(() => {});
    await capability.close().catch(() => {});
    await openai.close().catch(() => {});
    throw error;
  }
}

async function runLocalUnavailableScenario() {
  const home = await mkdtemp(join(tmpdir(), 'mebular-b0-local-'));
  const capability = await startFakeCapability();
  const sidecarHome = join(home, 'mebular');
  const sidecar = await startSidecar({
    home: sidecarHome,
    config: {
      model: {
        source: 'local',
        local: { pack: 'qwen3-4b-instruct-q4_k_m', threads: 2 },
      },
    },
    envExtra: {
      MEBULAR_CAPABILITY_URL: capability.baseUrl,
      MEBULAR_CAPABILITY_TOKEN: CAP_TOKEN,
      MEBULAR_MEMORY_RUNTIME_TOKEN: HOST_TOKEN,
    },
  });
  try {
    const beforeStatus = await requestSidecar(sidecar, '/status');
    const beforeVersion = await requestSidecar(sidecar, '/version');
    const started = performance.now();
    const response = await requestSidecar(sidecar, '/ingest', {
      method: 'POST',
      headers: { 'idempotency-key': 'b0_local_unavailable' },
      body: {
        requestId: 'b0_local_unavailable',
        actor: { type: 'agent', agentId: 'opencode' },
        agentId: 'opencode',
        threadId: 'ses_b0_local_unavailable',
        source: 'host',
        allowRemote: false,
        extractor: 'auto',
        chunks: wireChunksFor(CASES[1]),
      },
    });
    const latencyMs = Number((performance.now() - started).toFixed(2));
    const modelStatus = await requestSidecar(sidecar, '/models/qwen3-4b-instruct-q4_k_m/status');
    const afterStatus = await requestSidecar(sidecar, '/status');
    const afterVersion = await requestSidecar(sidecar, '/version');
    const modelDirEntries = await readFile(join(sidecarHome, 'memory-runtime', 'config.json'), 'utf8')
      .then(() => 'config-present')
      .catch(() => 'config-missing');
    return {
      home,
      capability,
      sidecar,
      latencyMs,
      status: response.status,
      extractionExtractor: response.data?.extraction?.extractor ?? null,
      extractionStatus: response.data?.extraction?.status ?? null,
      degraded: response.data?.degraded ?? null,
      warnings: response.data?.warnings ?? [],
      records: summarizeRecords(response.data?.records ?? []),
      modelStatus: modelStatus.data
        ? {
          state: modelStatus.data.state ?? null,
          installed: modelStatus.data.installed ?? null,
          supported: modelStatus.data.supported ?? null,
          warnings: modelStatus.data.warnings ?? [],
        }
        : null,
      sidecarBefore: primitiveStatus(beforeStatus.data),
      sidecarAfter: primitiveStatus(afterStatus.data),
      plannerBefore: beforeVersion.data?.capabilities?.intervention?.planner ?? null,
      plannerAfter: afterVersion.data?.capabilities?.intervention?.planner ?? null,
      configPresent: modelDirEntries,
      cleanup: () => capability.close(),
    };
  } catch (error) {
    await sidecar.stop().catch(() => {});
    await capability.close().catch(() => {});
    throw error;
  }
}

function stripForReport(scenario) {
  if (!scenario) return null;
  const copy = { ...scenario };
  for (const key of ['home', 'capability', 'sidecar', 'openai', 'cleanup', 'stopOpenAI', 'restarted']) {
    delete copy[key];
  }
  if (copy.promptPrivacy?.prompts) {
    copy.promptPrivacy = {
      ...copy.promptPrivacy,
      promptLengths: Object.fromEntries(
        Object.entries(copy.promptPrivacy.prompts).map(([id, prompt]) => [id, String(prompt ?? '').length]),
      ),
    };
    delete copy.promptPrivacy.prompts;
  }
  if (copy.cases) {
    copy.cases = copy.cases.map(({ prompt, ...rest }) => {
      const c = { ...rest };
      if (c.promptLength > 0) {
        c.sendsAssistantAndToolContext = String(prompt ?? '').includes('Assistant:') && String(prompt ?? '').includes('Tool:');
      }
      return c;
    });
  }
  return copy;
}

async function main() {
  const output = {};
  const cleanup = [];

  const heuristic = await runPluginScenario({
    label: 'heuristic',
    modelSource: 'heuristic',
    sidecarConfig: { model: { source: 'heuristic' } },
  });
  cleanup.push(async () => { await heuristic.sidecar.stop(); await heuristic.cleanup(); });
  output.heuristic = stripForReport(heuristic);
  output.heuristic.promptPrivacy = {
    ...output.heuristic.promptPrivacy,
    generateCalls: heuristic.totals.generateCalls,
  };

  const host = await runPluginScenario({
    label: 'host',
    modelSource: 'host',
    generateDelayMs: 25,
    sidecarConfig: { model: { source: 'heuristic' } },
  });
  cleanup.push(async () => { await host.sidecar.stop(); await host.cleanup(); });
  const hostReport = stripForReport(host);
  // Compute assistant/tool coverage marker from private prompt snapshots.
  hostReport.cases = host.cases.map((entry) => {
    const prompt = host.promptPrivacy.prompts[entry.id] ?? '';
    return {
      ...entry,
      promptSent: prompt.length > 0,
      promptIncludesAssistant: prompt.includes('Assistant:'),
      promptIncludesTool: prompt.includes('Tool:'),
    };
  });
  output.host = hostReport;

  const objectWrites = await runObjectWritesProbe(host);
  output.objectWritesFailedProbe = objectWrites;

  const crossRestart = await runCrossRestartProbe(host, host.sidecar.home);
  output.crossRestart = stripForReport(crossRestart);
  // Keep the restarted sidecar reachable for cleanup.
  cleanup.push(async () => { await crossRestart.restarted.stop(); });

  const api = await runApiScenario();
  cleanup.push(async () => { await api.sidecar.stop(); await api.stopOpenAI(); await api.cleanup(); });
  output.api = stripForReport(api);

  const local = await runLocalUnavailableScenario();
  cleanup.push(async () => { await local.sidecar.stop(); await local.cleanup(); });
  output.localUnavailable = stripForReport(local);

  // Close the remaining heuristic sidecar and temp dirs at the end.
  for (const task of cleanup.reverse()) {
    await task().catch(() => {});
  }
  await rm(heuristic.home, { recursive: true, force: true }).catch(() => {});
  await rm(host.home, { recursive: true, force: true }).catch(() => {});
  await rm(api.home, { recursive: true, force: true }).catch(() => {});
  await rm(local.home, { recursive: true, force: true }).catch(() => {});

  const outIndex = process.argv.indexOf('--out');
  const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;
  if (outPath) {
    await writeFile(outPath, JSON.stringify(output, null, 2));
  }
  console.log(JSON.stringify({
    heuristic: {
      totals: output.heuristic.totals,
      cases: output.heuristic.cases.map(({ id, status, extractionExtractor, records, detailIds, warnings, score }) => ({
        id, status, extractionExtractor, records, detailIds, warnings, score,
      })),
      sidecar: { before: output.heuristic.sidecarBefore, after: output.heuristic.sidecarAfter },
    },
    host: {
      totals: output.host.totals,
      cases: output.host.cases.map(({ id, status, extractionExtractor, extractionModel, records, detailIds, warnings, score, promptIncludesAssistant, promptIncludesTool }) => ({
        id, status, extractionExtractor, extractionModel, records, detailIds, warnings, score, promptIncludesAssistant, promptIncludesTool,
      })),
      promptPrivacy: {
        rawSecretSeenInHostPrompt: output.host.promptPrivacy.rawSecretSeenInHostPrompt,
        redactedMarkerSeen: output.host.promptPrivacy.redactedMarkerSeen,
        maxPromptChars: output.host.promptPrivacy.maxPromptChars,
      },
      sidecar: { before: output.host.sidecarBefore, after: output.host.sidecarAfter },
      plannerBefore: output.host.versionCapabilities.beforeIntervention,
      plannerAfter: output.host.versionCapabilities.afterIntervention,
    },
    api: {
      totals: output.api.totals,
      cases: output.api.cases.map(({ id, status, extractionExtractor, extractionModel, records, detailIds, warnings, score, modelCalls }) => ({
        id, status, extractionExtractor, extractionModel, records, detailIds, warnings, score, modelCalls,
      })),
      promptAudit: output.api.promptAudit,
      allowRemoteFalseProbe: output.api.allowRemoteFalseProbe,
      sidecar: { before: output.api.sidecarBefore, after: output.api.sidecarAfter },
      plannerBefore: output.api.versionCapabilities.beforeIntervention,
      plannerAfter: output.api.versionCapabilities.afterIntervention,
    },
    localUnavailable: {
      latencyMs: output.localUnavailable.latencyMs,
      status: output.localUnavailable.status,
      extractionExtractor: output.localUnavailable.extractionExtractor,
      degraded: output.localUnavailable.degraded,
      warnings: output.localUnavailable.warnings,
      records: output.localUnavailable.records,
      modelStatus: output.localUnavailable.modelStatus,
      sidecar: { before: output.localUnavailable.sidecarBefore, after: output.localUnavailable.sidecarAfter },
      plannerBefore: output.localUnavailable.plannerBefore,
      plannerAfter: output.localUnavailable.plannerAfter,
    },
    objectWritesFailedProbe: output.objectWritesFailedProbe,
    crossRestart: output.crossRestart,
  }, null, 2));
}

main().catch((error) => {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
