#!/usr/bin/env node
// MemoryArena immersive runtime bridge smoke.
//
// Proves the three official MemoryArena endpoints can be served by the real
// immersive runtime (not the MCP episode baseline):
//
//   POST /memory/initialize       -> temp agent/thread/domain + /health
//   POST /memory/add              -> POST /memory-runtime/v1/ingest
//   POST /memory/wrap_user_prompt -> POST /memory-runtime/v1/context, blocks
//                                    wrapped as <memory_context>
//
// The adapter starts the real `mebular serve` daemon on a temporary
// MEBULAR_HOME; the daemon's own supervisor starts the real
// `mebular-memory-runtime` sidecar. No product file is modified, no model is
// downloaded, no network/sync is enabled, and the production Mebular home is
// never used.
//
// Evidence (sanitized) is written under
// docs/quality/0.3.8.1-memoryarena/runtime-bridge/ by default.

import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertEvidenceHygiene,
  assertNoTokenEvidence,
  evidencePathLabel,
  sanitizeEvidenceText,
  sanitizeEvidenceValue,
} from '../src/evidence.mjs';
import { createMemoryArenaRuntimeAdapter } from '../src/runtime-server.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const evidenceDir = resolve(
  process.cwd(),
  argValue(process.argv.slice(2), '--evidence-dir')
    ?? process.env.MEMORYARENA_EVIDENCE_DIR
    ?? join(repoRoot, 'docs', 'quality', '0.3.8.1-memoryarena', 'runtime-bridge'),
);

const checks = [];
function check(name, ok, detail = undefined) {
  checks.push({ name, ok: ok === true, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail === undefined ? '' : `（${typeof detail === 'string' ? detail : JSON.stringify(detail)}）`}`);
  return ok;
}

async function request(baseUrl, path, { method = 'POST', body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { status: response.status, body: payload };
}

async function statSnapshot(path) {
  try {
    const info = await stat(path);
    return { exists: true, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, size: null, mtimeMs: null };
    return { exists: null, error: error?.code ?? 'stat_failed' };
  }
}

async function productionHomeSnapshot() {
  const home = join(homedir(), '.mebular');
  return {
    directory: await statSnapshot(home),
    store: await statSnapshot(join(home, 'store.jsonl')),
  };
}

function sameSnapshot(left, right) {
  return left.exists === right.exists
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs;
}

/**
 * Compare the production store only. The production home directory mtime can
 * move because an unrelated Mebular daemon on the machine writes its own
 * heartbeat; the store file is the authoritative memory payload.
 */
function sameStoreSnapshot(left, right) {
  return left.exists === right.exists
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs;
}

async function listModelFiles(home) {
  const modelsDir = join(home, 'memory-runtime', 'models');
  if (!existsSync(modelsDir)) return { directory: false, files: [] };
  const entries = await readdir(modelsDir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    if (entry.isFile()) files.push(entry.name);
  }
  return { directory: true, files };
}

function findVectorPayload(store) {
  return {
    hasEmbeddingKey: /"(?:embedding|embeddings|vectorIndex|vector_index)"\s*:/.test(store),
    hasVectorArray: /"vector"\s*:\s*\[/.test(store),
  };
}

/**
 * The artifact recorder writes raw adapter responses. Rewrite them through the
 * same evidence sanitizer before anything is committed, so `/health` token file
 * locations and any future credential fields cannot leak.
 */
async function sanitizeArtifactFiles(dir, { repoRoot }) {
  const requestsPath = join(dir, 'requests.jsonl');
  if (existsSync(requestsPath)) {
    const lines = (await readFile(requestsPath, 'utf8'))
      .split('\n')
      .filter((line) => line.trim().length > 0);
    const sanitized = lines.map((line) => JSON.stringify(
      sanitizeEvidenceValue(JSON.parse(line), { repoRoot }),
    ));
    await writeFile(requestsPath, `${sanitized.join('\n')}\n`, 'utf8');
  }
  const startupPath = join(dir, 'runtime-startup.json');
  if (existsSync(startupPath)) {
    const startup = JSON.parse(await readFile(startupPath, 'utf8'));
    await writeFile(
      startupPath,
      `${JSON.stringify(sanitizeEvidenceValue(startup, { repoRoot }), null, 2)}\n`,
      'utf8',
    );
  }
}

function ingestCallFor(runtime, threadId) {
  return runtime.transcript.find((entry) => entry.path === '/ingest'
    && entry.request?.threadId === threadId);
}

function contextCallCount(runtime) {
  return runtime.transcript.filter((entry) => entry.path === '/context').length;
}

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  const artifactDir = join(evidenceDir, 'adapter-artifacts');
  await rm(artifactDir, { recursive: true, force: true });
  const startedAt = new Date().toISOString();
  const runId = `bridge-${Date.now().toString(36)}`;
  const root = await mkdtemp(join(tmpdir(), 'mebular-memoryarena-bridge-smoke-'));
  const productionBefore = await productionHomeSnapshot();

  console.log('MemoryArena immersive runtime bridge smoke');
  console.log('=========================================');
  console.log(`evidence: ${evidenceDir}`);

  let adapter;
  let runtime;
  let failure = null;
  try {
    adapter = await createMemoryArenaRuntimeAdapter({
      config: {
        runId,
        runDir: root,
        artifactDir,
        host: '127.0.0.1',
        port: 0,
        maxBodyBytes: 8 * 1024 * 1024,
        maxPromptChars: 16_000,
        supportedSystems: new Set(['mebular']),
        logRequests: true,
        runtimeTimeoutMs: 30_000,
      },
      env: process.env,
    });
    runtime = adapter.runtime;
    const baseUrl = adapter.url;
    const home = runtime.home;

    check('runtime adapter emitted an HTTP URL',
      typeof baseUrl === 'string' && baseUrl.startsWith('http://'), baseUrl);

    const health = await request(baseUrl, '/health', { method: 'GET' });
    check('GET /health 200 ready', health.status === 200
      && health.body?.ok === true
      && health.body?.runtime?.health?.ready === true, {
      status: health.status,
      ok: health.body?.ok,
      health: health.body?.runtime?.health,
    });
    check('health reports a real `mebular serve` daemon',
      typeof health.body?.runtime?.serve?.url === 'string'
      && health.body.runtime.serve.port > 0, health.body?.runtime?.serve);
    check('health reports the real immersive sidecar ready',
      health.body?.runtime?.sidecar?.state === 'ready'
      && health.body.runtime.sidecar.mode === 'immersive', health.body?.runtime?.sidecar);
    check('sidecar advertises ingest/context capabilities',
      health.body?.runtime?.sidecar?.capabilities?.ingest === true
      && health.body.runtime.sidecar.capabilities.context === true,
      health.body?.runtime?.sidecar?.capabilities);

    const version = await request(baseUrl, '/version', { method: 'GET' });
    check('GET /version declares immersive transport',
      version.status === 200 && version.body?.transport === 'immersive-runtime', version.body);

    const tempConfig = JSON.parse(await readFile(runtime.configPath, 'utf8'));
    check('temp home disables network, sync and semantic indexing',
      tempConfig.network?.enabled === false
      && tempConfig.sync?.autoSync === false
      && tempConfig.sync?.pushOnWrite === false
      && tempConfig.semantic?.enabled === false
      && tempConfig.memoryRuntime?.enabled === true, tempConfig);

    const initA = await request(baseUrl, '/memory/initialize', {
      body: { user_id: 'user-a', memory_system_name: 'mebular' },
    });
    check('initialize user A', initA.status === 200
      && initA.body?.status === 'ok'
      && typeof initA.body?.thread_id === 'string', initA.body);

    const initB = await request(baseUrl, '/memory/initialize', {
      body: { user_id: 'user-b', memory_system_name: 'mebular' },
    });
    check('initialize user B', initB.status === 200
      && initB.body?.status === 'ok'
      && typeof initB.body?.thread_id === 'string', initB.body);
    check('per-user threads are isolated',
      initA.body?.thread_id !== initB.body?.thread_id
      && initA.body?.domain !== initB.body?.domain, {
      userA: { threadId: initA.body?.thread_id, domain: initA.body?.domain },
      userB: { threadId: initB.body?.thread_id, domain: initB.body?.domain },
    });

    const addA = await request(baseUrl, '/memory/add', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', chunk: 'My project is Orion' },
    });
    const recordIdsA = Array.isArray(addA.body?.response?.record_ids) ? addA.body.response.record_ids : [];
    const detailIdsA = Array.isArray(addA.body?.response?.detail_ids) ? addA.body.response.detail_ids : [];
    const ingestA = ingestCallFor(runtime, initA.body?.thread_id);
    const recordA = ingestA?.response?.data?.records?.[0] ?? null;
    check('add user A through /ingest', addA.status === 200
      && addA.body?.response?.stored === 1 && recordIdsA.length === 1, addA.body?.response);
    check('heuristic ingest produced a detail record', detailIdsA.length === 1, detailIdsA);
    check('ingest extraction used heuristic',
      addA.body?.response?.extraction?.extractor === 'heuristic', addA.body?.response?.extraction);
    check('user A writes into its own task thread/domain',
      ingestA?.request?.domain === `task:${initA.body?.thread_id}`
      && recordA?.domain === ingestA?.request?.domain, {
      threadId: initA.body?.thread_id,
      domain: ingestA?.request?.domain,
      recordDomain: recordA?.domain,
    });

    const addB = await request(baseUrl, '/memory/add', {
      body: { user_id: 'user-b', memory_system_name: 'mebular', chunk: 'My project is Vega' },
    });
    const recordIdsB = Array.isArray(addB.body?.response?.record_ids) ? addB.body.response.record_ids : [];
    const detailIdsB = Array.isArray(addB.body?.response?.detail_ids) ? addB.body.response.detail_ids : [];
    check('add user B through /ingest', addB.status === 200
      && addB.body?.response?.stored === 1 && recordIdsB.length === 1, addB.body?.response);
    check('user B ingest produced its own detail record', detailIdsB.length === 1, detailIdsB);
    check('user A and user B record ids are distinct',
      recordIdsA[0] !== recordIdsB[0] && detailIdsA[0] !== detailIdsB[0], {
      userA: { recordId: recordIdsA[0] ?? null, detailId: detailIdsA[0] ?? null },
      userB: { recordId: recordIdsB[0] ?? null, detailId: detailIdsB[0] ?? null },
    });

    const wrapA = await request(baseUrl, '/memory/wrap_user_prompt', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', question: 'What is my project?' },
    });
    const promptA = wrapA.body?.prompt ?? '';
    check('wrap user A returns <memory_context>', wrapA.status === 200
      && promptA.startsWith('<memory_context>')
      && promptA.includes('</memory_context>')
      && promptA.endsWith('User: What is my project?'), promptA.slice(0, 240));
    check('wrapped prompt recalls Orion via real /context', promptA.includes('Orion'), promptA.slice(0, 400));
    check('wrapped prompt does not leak user B memory', !promptA.includes('Vega'));
    check('wrap A used one real /context call',
      wrapA.body?.context?.blocks > 0 && contextCallCount(runtime) === 1, wrapA.body?.context);

    const wrapB = await request(baseUrl, '/memory/wrap_user_prompt', {
      body: { user_id: 'user-b', memory_system_name: 'mebular', question: 'What is my project?' },
    });
    const promptB = wrapB.body?.prompt ?? '';
    check('wrap user B recalls Vega via real /context', wrapB.status === 200
      && promptB.includes('Vega'), promptB.slice(0, 400));
    check('wrapped prompt B does not leak user A memory', !promptB.includes('Orion'));
    check('wrap B used a second real /context call', contextCallCount(runtime) === 2);

    const status = await runtime.status();
    check('sidecar counts two ingests and two contexts',
      status.data?.counts?.ingested === 2
      && status.data?.counts?.settled === 2
      && status.data?.counts?.contexts === 2, status.data?.counts);

    // Storage scan: the real graph/event log must not contain vector payloads.
    const storePath = join(home, 'store.jsonl');
    const store = existsSync(storePath) ? await readFile(storePath, 'utf8') : '';
    const vector = findVectorPayload(store);
    check('runtime store exists', store.length > 0, { bytes: store.length });
    check('event log contains no vector/embedding payload',
      !vector.hasEmbeddingKey && !vector.hasVectorArray, vector);

    const models = await listModelFiles(home);
    check('no local model was downloaded', models.files.length === 0, models);

    const requestsPath = join(artifactDir, 'requests.jsonl');
    const requestLines = existsSync(requestsPath)
      ? (await readFile(requestsPath, 'utf8')).split('\n').filter((line) => line.trim().length > 0)
      : [];
    const requestEntries = requestLines.map((line) => JSON.parse(line));
    const addEntries = requestEntries.filter((entry) => entry.path === '/memory/add');
    const wrapEntries = requestEntries.filter((entry) => entry.path === '/memory/wrap_user_prompt');
    check('adapter recorded every HTTP request', requestEntries.length === 8, {
      count: requestEntries.length,
      paths: requestEntries.map((entry) => entry.path),
    });
    check('adapter evidence records both real /ingest calls',
      addEntries.length === 2
      && addEntries.every((entry) => entry.bridge_calls?.some((call) => call.path === '/ingest')),
      addEntries.map((entry) => entry.bridge_calls));
    check('adapter evidence records both real /context calls',
      wrapEntries.length === 2
      && wrapEntries.every((entry) => entry.bridge_calls?.some((call) => call.path === '/context')),
      wrapEntries.map((entry) => entry.bridge_calls));

    const productionAfter = await productionHomeSnapshot();
    check('production Mebular store was not written',
      sameStoreSnapshot(productionBefore.store, productionAfter.store), {
      before: productionBefore.store,
      after: productionAfter.store,
      directoryMtimeDrifted: !sameSnapshot(productionBefore.directory, productionAfter.directory),
    });
    check('child HOME and MEBULAR_HOME are pinned to the temp root',
      runtime.home.startsWith(root) && runtime.home.includes('mebular-home'), {
      runtimeHome: '<temp-home>',
      runtimeRoot: '<temp-root>',
    });

    const summary = {
      schema: 1,
      kind: 'runtime-bridge',
      status: checks.every((entry) => entry.ok) ? 'passed' : 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      runId,
      official: false,
      scope: 'bridge-spike',
      purpose: 'Prove the MemoryArena three endpoints can be served by the real immersive runtime (ingest/context), not the MCP episode baseline.',
      runtime: {
        transport: 'MemoryArena adapter -> mebular serve (HTTP MCP daemon) -> real supervisor -> mebular-memory-runtime sidecar',
        adapter: { url: baseUrl, pid: process.pid },
        serve: runtime.serve,
        sidecar: runtime.sidecar,
        health: {
          ok: health.body?.ok ?? null,
          ready: health.body?.runtime?.health?.ready ?? null,
          mode: health.body?.runtime?.health?.mode ?? null,
        },
        status: {
          capabilityReachable: health.body?.runtime?.status?.capability?.reachable ?? null,
          degraded: health.body?.runtime?.status?.degraded ?? null,
          countsBefore: health.body?.runtime?.status?.counts ?? null,
          countsAfter: status.data?.counts ?? null,
        },
      },
      isolation: {
        tempRoot: '<temp-root>',
        runtimeHome: '<temp-home>',
        productionHome: '<production-home>',
        childHomePinnedToTemp: true,
        productionStoreUntouched: sameStoreSnapshot(productionBefore.store, productionAfter.store),
        productionDirectoryMtimeDrifted: !sameSnapshot(productionBefore.directory, productionAfter.directory),
        perUserThreads: true,
        userA: { threadId: initA.body?.thread_id, domain: initA.body?.domain },
        userB: { threadId: initB.body?.thread_id, domain: initB.body?.domain },
      },
      initialization: {
        userA: initA.body,
        userB: initB.body,
      },
      ingestion: {
        userA: {
          status: addA.status,
          response: addA.body?.response,
          recordDomain: recordA?.domain ?? null,
        },
        userB: {
          status: addB.status,
          response: addB.body?.response,
          recordDomain: ingestCallFor(runtime, initB.body?.thread_id)?.response?.data?.records?.[0]?.domain ?? null,
        },
      },
      wrappedPrompt: {
        userA: {
          status: wrapA.status,
          blocks: wrapA.body?.context?.blocks ?? 0,
          includesRecalledMemory: promptA.includes('Orion'),
          includesQuestion: promptA.endsWith('User: What is my project?'),
          preview: promptA.slice(0, 600),
        },
        userB: {
          status: wrapB.status,
          blocks: wrapB.body?.context?.blocks ?? 0,
          includesRecalledMemory: promptB.includes('Vega'),
          preview: promptB.slice(0, 600),
        },
      },
      isolationEnv: {
        networkEnabled: false,
        syncAutoSync: false,
        pushOnWrite: false,
        semanticEnabled: false,
        extractor: 'heuristic',
      },
      store: {
        bytes: store.length,
        ...vector,
      },
      models,
      checks,
      artifacts: {
        summary: evidencePathLabel(join(evidenceDir, 'summary.json'), repoRoot),
        transcript: evidencePathLabel(join(evidenceDir, 'transcript.jsonl'), repoRoot),
        requests: evidencePathLabel(requestsPath, repoRoot),
        runtimeStartup: evidencePathLabel(join(artifactDir, 'runtime-startup.json'), repoRoot),
      },
      limits: [
        'Bridge spike only; no full benchmark and no official score.',
        'Uses the benchmark-only formatContextBlocks adapter; product prompt code is not imported or changed.',
        'Extractor is heuristic; no local/API model is downloaded or called.',
        'One heuristic ingest per user; isolation is by per-user task thread/domain and run-scoped temp home.',
      ],
    };

    await mkdir(evidenceDir, { recursive: true });
    await writeFile(
      join(evidenceDir, 'summary.json'),
      `${JSON.stringify(sanitizeEvidenceValue(summary, { repoRoot }), null, 2)}\n`,
      'utf8',
    );
    const transcript = runtime.transcript.map((entry) => sanitizeEvidenceValue(entry, { repoRoot }));
    await writeFile(
      join(evidenceDir, 'transcript.jsonl'),
      `${transcript.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
    if (runtime.stderr.length > 0) {
      await writeFile(
        join(evidenceDir, 'serve-stderr.log'),
        sanitizeEvidenceText(runtime.stderr.join('\n'), { repoRoot }),
        'utf8',
      );
    }
    await sanitizeArtifactFiles(artifactDir, { repoRoot });

    const hygiene = await assertEvidenceHygiene(evidenceDir);
    console.log(`  ✓ evidence hygiene（${hygiene.files} files, no absolute local paths）`);
    const tokenHygiene = await assertNoTokenEvidence(evidenceDir);
    console.log(`  ✓ evidence token hygiene（${tokenHygiene.files} files, no credentials）`);

    const passed = checks.filter((entry) => entry.ok).length;
    console.log(`\n${summary.status === 'passed' ? 'PASS' : 'FAIL'}: ${passed}/${checks.length} checks`);
    return summary.status === 'passed' ? 0 : 1;
  } catch (error) {
    failure = error;
    console.error(`\nFAIL: ${String(error?.message ?? error)}`);
    return 1;
  } finally {
    const productionAfter = await productionHomeSnapshot().catch(() => null);
    if (adapter) await adapter.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    if (failure) {
      const failed = sanitizeEvidenceValue({
        schema: 1,
        kind: 'runtime-bridge',
        status: 'failed',
        startedAt,
        finishedAt: new Date().toISOString(),
        runId,
        official: false,
        error: String(failure?.message ?? failure),
        checks,
        productionStoreUntouched: productionAfter
          ? sameStoreSnapshot(productionBefore.store, productionAfter.store)
          : null,
      }, { repoRoot });
      await mkdir(evidenceDir, { recursive: true }).catch(() => undefined);
      await writeFile(
        join(evidenceDir, 'summary.json'),
        `${JSON.stringify(failed, null, 2)}\n`,
        'utf8',
      ).catch(() => undefined);
    }
  }
}

const code = await main();
process.exit(code);
