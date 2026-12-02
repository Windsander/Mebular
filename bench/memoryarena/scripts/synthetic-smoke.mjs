#!/usr/bin/env node
// Synthetic MemoryArena adapter smoke.
//
// Starts the adapter as a child process, which in turn starts the real
// `mebular mcp` runtime child. Exercises initialize/add/wrap_user_prompt plus
// deterministic error mapping and namespace isolation. Raw HTTP/MCP evidence is
// written under docs/quality/0.3.8-memoryarena/synthetic-smoke/ by default.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertEvidenceHygiene,
  evidencePathLabel,
  sanitizeEvidenceText,
  sanitizeEvidenceValue,
} from '../src/evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const adapterRoot = resolve(here, '..');
const repoRoot = resolve(adapterRoot, '..', '..');
const entry = join(adapterRoot, 'bin', 'mebular-memoryarena-adapter.mjs');

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const evidenceDir = resolve(
  process.cwd(),
  argValue(process.argv.slice(2), '--evidence-dir')
    ?? process.env.MEMORYARENA_EVIDENCE_DIR
    ?? join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena', 'synthetic-smoke'),
);

const checks = [];
function check(name, ok, detail = undefined) {
  checks.push({ name, ok: ok === true, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail === undefined ? '' : `（${typeof detail === 'string' ? detail : JSON.stringify(detail)}）`}`);
  return ok;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForReady(child, timeoutMs = 30_000) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error('adapter readiness timeout')), timeoutMs);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const marker = 'MEMORYARENA_ADAPTER_READY ';
      if (!line.startsWith(marker)) return;
      clearTimeout(timer);
      try {
        resolvePromise(JSON.parse(line.slice(marker.length)));
      } catch (error) {
        reject(error);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`adapter exited before ready (code=${code})`));
    });
  });
}

async function waitForExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolvePromise({ code: null, signal: 'SIGKILL' });
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
  });
}

async function request(baseUrl, path, { method = 'POST', body, raw } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined || raw !== undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: raw ?? JSON.stringify(body) }),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { status: response.status, body: payload };
}

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  const artifactDir = join(evidenceDir, 'adapter-artifacts');
  await rm(artifactDir, { recursive: true, force: true });
  const runRoot = await mkdtemp(join(tmpdir(), 'mebular-memoryarena-smoke-'));
  const runId = `synthetic-${Date.now().toString(36)}`;
  const startedAt = new Date().toISOString();

  console.log('MemoryArena adapter synthetic smoke');
  console.log('==================================');
  console.log(`evidence: ${evidenceDir}`);

  const child = spawn(process.execPath, [
    entry,
    '--port', '0',
    '--run-id', runId,
    '--run-root', runRoot,
    '--artifact-dir', artifactDir,
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      MEMORYARENA_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderr += text;
    process.stderr.write(text);
  });

  let ready;
  try {
    ready = await waitForReady(child);
  } catch (error) {
    await writeFile(join(evidenceDir, 'adapter-stderr.log'), sanitizeEvidenceText(stderr, { repoRoot }), 'utf8');
    throw error;
  }

  const baseUrl = ready.url;
  const adapterPid = ready.pid;
  const runtimeStatus = {};

  try {
    check('adapter emitted readiness', typeof baseUrl === 'string' && baseUrl.startsWith('http://'));
    check('adapter run id matches CLI', ready.runId === runId, ready.runId);

    const health = await request(baseUrl, '/health', { method: 'GET' });
    check('GET /health 200', health.status === 200, health.status);
    check('health status ok', health.body?.status === 'ok', health.body?.status);
    check('real runtime child is alive', health.body?.runtime?.alive === true
      && health.body?.runtime?.pid !== adapterPid, health.body?.runtime?.pid);
    check('runtime reports network disabled', health.body?.runtime?.status?.running === false,
      health.body?.runtime?.status);
    check('runtime reports semantic index disabled', health.body?.runtime?.status?.semantic === false,
      health.body?.runtime?.status);
    check('run storage isolated', health.body?.isolation?.run_storage === true);
    check('namespace prefix is run-scoped',
      health.body?.isolation?.namespace_prefix === `memoryarena:${runId}:`,
      health.body?.isolation?.namespace_prefix);

    const initA = await request(baseUrl, '/memory/initialize', {
      body: { user_id: 'user-a', memory_system_name: 'mebular' },
    });
    check('initialize user A', initA.status === 200 && initA.body?.status === 'ok', initA.body);

    const addA1 = await request(baseUrl, '/memory/add', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', chunk: 'Bob lives in Boston and his favorite color is teal.' },
    });
    check('add user A chunk 1', addA1.status === 200
      && Array.isArray(addA1.body?.response?.record_ids)
      && addA1.body.response.record_ids.length === 1, addA1.body);

    const addA2 = await request(baseUrl, '/memory/add', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', chunk: 'Alice lives in Santa Clara and prefers the metric system.' },
    });
    check('add user A chunk 2', addA2.status === 200
      && Array.isArray(addA2.body?.response?.record_ids)
      && addA2.body.response.record_ids.length === 1, addA2.body);

    const wrapA = await request(baseUrl, '/memory/wrap_user_prompt', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', question: 'Where does Bob live?' },
    });
    const promptA = wrapA.body?.prompt ?? '';
    check('wrap user A returns 200', wrapA.status === 200, wrapA.status);
    check('wrapped prompt has memory context tags',
      promptA.includes('<memory_context>') && promptA.includes('</memory_context>'), promptA.slice(0, 240));
    check('wrapped prompt recalls Boston', promptA.includes('Boston'), promptA.slice(0, 240));
    check('wrapped prompt keeps user question', promptA.includes('User: Where does Bob live?'), promptA.slice(-160));

    const initB = await request(baseUrl, '/memory/initialize', {
      body: { user_id: 'user-b', memory_system_name: 'mebular' },
    });
    check('initialize user B', initB.status === 200, initB.body);
    const addB = await request(baseUrl, '/memory/add', {
      body: { user_id: 'user-b', memory_system_name: 'mebular', chunk: 'secret-marker-user-b belongs only to user B.' },
    });
    check('add user B secret marker', addB.status === 200, addB.body);

    const crossWrap = await request(baseUrl, '/memory/wrap_user_prompt', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', question: 'secret-marker-user-b' },
    });
    const crossContext = String(crossWrap.body?.prompt ?? '').split('</memory_context>')[0];
    check('namespace isolation: user A cannot see user B',
      crossWrap.status === 200 && !crossContext.includes('secret-marker-user-b'),
      crossContext.slice(0, 200));
    const ownWrap = await request(baseUrl, '/memory/wrap_user_prompt', {
      body: { user_id: 'user-b', memory_system_name: 'mebular', question: 'secret-marker-user-b' },
    });
    check('namespace isolation: user B sees own marker',
      ownWrap.status === 200 && String(ownWrap.body?.prompt ?? '').includes('secret-marker-user-b'),
      String(ownWrap.body?.prompt ?? '').slice(0, 200));

    const missingUser = await request(baseUrl, '/memory/add', {
      body: { user_id: 'never-initialized', memory_system_name: 'mebular', chunk: 'x' },
    });
    check('deterministic 404 for uninitialized user',
      missingUser.status === 404 && missingUser.body?.code === 'user_not_initialized', missingUser.body);

    const unsupported = await request(baseUrl, '/memory/initialize', {
      body: { user_id: 'user-c', memory_system_name: 'not-a-system' },
    });
    check('deterministic 400 for unsupported system',
      unsupported.status === 400 && unsupported.body?.code === 'unsupported_memory_system', unsupported.body);

    const mismatch = await request(baseUrl, '/memory/add', {
      body: { user_id: 'user-a', memory_system_name: 'other-mebular', chunk: 'x' },
    });
    check('deterministic 400 for system mismatch',
      mismatch.status === 400 && mismatch.body?.code === 'memory_system_mismatch', mismatch.body);

    const malformed = await request(baseUrl, '/memory/add', {
      raw: '{not-json',
      body: undefined,
      headers: { 'content-type': 'application/json' },
    });
    check('deterministic 400 for malformed JSON',
      malformed.status === 400 && malformed.body?.code === 'invalid_request', malformed.body);

    const notFound = await request(baseUrl, '/memory/nope', { method: 'GET' });
    check('deterministic 404 for unknown route',
      notFound.status === 404 && notFound.body?.code === 'not_found', notFound.body);

    const methodNotAllowed = await request(baseUrl, '/memory/add', { method: 'GET' });
    check('deterministic 405 for wrong method',
      methodNotAllowed.status === 405 && methodNotAllowed.body?.code === 'method_not_allowed', methodNotAllowed.body);

    // Raw evidence: every HTTP request is recorded, and write/wrap records
    // include real MCP tool calls.
    const requestsPath = join(artifactDir, 'requests.jsonl');
    const lines = (await readFile(requestsPath, 'utf8')).split('\n').filter((line) => line.trim().length > 0);
    const records = lines.map((line) => JSON.parse(line));
    check('raw request/response artifact exists', records.length >= 12, records.length);
    check('artifact records runtime tool calls',
      records.some((entry) => Array.isArray(entry.runtime_calls)
        && entry.runtime_calls.some((call) => call.tool === 'memory_write' && call.ok === true)),
      records.map((entry) => entry.path));
    check('artifact records initialize runtime check',
      records.some((entry) => entry.path === '/memory/initialize'
        && entry.runtime_calls?.some((call) => call.tool === 'memory_status' && call.ok === true)));

    // Storage scan: real graph/event log must not contain vector payloads.
    const storePath = join(ready.runDir, 'runtime-home', 'store.jsonl');
    const store = existsSync(storePath) ? await readFile(storePath, 'utf8') : '';
    const hasEmbeddingKey = /"(?:embedding|embeddings|vectorIndex|vector_index)"\s*:/.test(store);
    const hasVectorArray = /"vector"\s*:\s*\[/.test(store);
    check('runtime store exists', store.length > 0, storePath);
    check('event log contains no vector payload', !hasEmbeddingKey && !hasVectorArray, {
      hasEmbeddingKey,
      hasVectorArray,
      bytes: store.length,
    });
    const statusAfter = await request(baseUrl, '/health', { method: 'GET' });
    Object.assign(runtimeStatus, statusAfter.body?.runtime ?? {});
    check('post-run runtime still reports semantic=false',
      statusAfter.body?.runtime?.status?.semantic === false, statusAfter.body?.runtime?.status);

    const summary = {
      status: checks.every((entry) => entry.ok) ? 'passed' : 'failed',
      kind: 'synthetic',
      startedAt,
      finishedAt: new Date().toISOString(),
      runId,
      adapterPid,
      adapterUrl: baseUrl,
      runtime: runtimeStatus,
      checks,
      artifacts: {
        requests: evidencePathLabel(requestsPath, repoRoot),
        runtimeStartup: evidencePathLabel(join(artifactDir, 'runtime-startup.json'), repoRoot),
        adapterStderr: evidencePathLabel(join(evidenceDir, 'adapter-stderr.log'), repoRoot),
      },
      isolation: {
        runRoot: '<ephemeral-run-root>',
        runtimeHomeKept: false,
        note: 'Runtime home is deleted on adapter shutdown; synthetic store was scanned before shutdown.',
      },
    };
    const hydratedSummary = sanitizeEvidenceValue(summary, { repoRoot });
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(join(evidenceDir, 'summary.json'), `${JSON.stringify(hydratedSummary, null, 2)}\n`, 'utf8');
    await writeFile(join(evidenceDir, 'adapter-stderr.log'), sanitizeEvidenceText(stderr, { repoRoot }), 'utf8');
    const hygiene = await assertEvidenceHygiene(evidenceDir);
    console.log(`  ✓ evidence hygiene（${hygiene.files} files, no absolute local paths）`);

    console.log(`\n${summary.status === 'passed' ? 'PASS' : 'FAIL'}: ${checks.filter((entry) => entry.ok).length}/${checks.length} checks`);
    return checks.every((entry) => entry.ok) ? 0 : 1;
  } finally {
    child.kill('SIGTERM');
    await waitForExit(child);
    await sleep(150);
    await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

const code = await main().catch(async (error) => {
  console.error(`\nFAIL: ${String(error?.message ?? error)}`);
  await mkdir(evidenceDir, { recursive: true }).catch(() => undefined);
  const failed = sanitizeEvidenceValue({
    status: 'failed',
    kind: 'synthetic',
    error: String(error?.message ?? error),
    checks,
  }, { repoRoot });
  await writeFile(join(evidenceDir, 'summary.json'), `${JSON.stringify(failed, null, 2)}\n`, 'utf8').catch(() => undefined);
  return 1;
});
process.exit(code);
