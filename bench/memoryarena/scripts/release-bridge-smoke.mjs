#!/usr/bin/env node
// Released-package runtime bridge smoke.
//
// Installs an exact published @mebular/* release into a temporary npm prefix,
// starts the installed `mebular serve` CLI (with MEBULAR_MEMORY_RUNTIME_BIN
// pointing at the installed sidecar), and exercises the official MemoryArena
// three-endpoint adapter:
//
//   GET  /health
//   POST /memory/initialize
//   POST /memory/add
//   POST /memory/wrap_user_prompt
//
// This is internal evidence only: scope=internal, official=false. It is not a
// benchmark run and never produces a score. No source checkout is used, no
// product file is modified, and no production ~/.mebular home is touched.

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
import {
  DEFAULT_RELEASE_VERSION,
  releaseEvidence,
  resolveReleaseTarget,
  validateReleaseVersion,
} from '../src/release-target.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const argv = process.argv.slice(2);
const version = validateReleaseVersion(
  argValue(argv, '--release-version')
    ?? process.env.MEMORYARENA_RELEASE_VERSION
    ?? DEFAULT_RELEASE_VERSION,
);
const releaseCache = argValue(argv, '--release-cache')
  ?? process.env.MEMORYARENA_RELEASE_CACHE
  ?? null;
const evidenceDir = resolve(
  process.cwd(),
  argValue(argv, '--evidence-dir')
    ?? process.env.MEMORYARENA_EVIDENCE_DIR
    ?? join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena', 'release-bridge'),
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

async function writeSummary(summary) {
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(
    join(evidenceDir, 'summary.json'),
    `${JSON.stringify(sanitizeEvidenceValue(summary, { repoRoot }), null, 2)}\n`,
    'utf8',
  );
}

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  const artifactDir = join(evidenceDir, 'adapter-artifacts');
  await rm(artifactDir, { recursive: true, force: true });
  const startedAt = new Date().toISOString();
  const runId = `release-bridge-${Date.now().toString(36)}`;
  const root = await mkdtemp(join(tmpdir(), 'mebular-release-bridge-smoke-'));
  const ownInstall = releaseCache === null || String(releaseCache).trim().length === 0;

  console.log('MemoryArena released-package runtime bridge smoke');
  console.log('=================================================');
  console.log(`release target: @mebular/*@${version}`);
  console.log(`evidence: ${evidenceDir}`);

  let adapter;
  let releaseTarget;
  let failure = null;
  try {
    releaseTarget = await resolveReleaseTarget({
      version,
      cacheRoot: releaseCache || null,
      repoRoot,
    });
    check('installed release version matches the requested target',
      releaseTarget.version === version, {
      requested: version,
      installed: releaseTarget.version,
    });
    check('all installed @mebular packages match the exact target version',
      Object.keys(releaseTarget.packages).length >= 3
      && Object.values(releaseTarget.packages).every((value) => value === version),
      releaseTarget.packages);
    check('release install produced a package lock hash',
      typeof releaseTarget.lockfileHash === 'string'
      && /^[a-f0-9]{64}$/.test(releaseTarget.lockfileHash),
      `${releaseTarget.lockfileHash.slice(0, 12)}…`);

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
        runtimeTimeoutMs: 60_000,
        candidateMode: 'none',
        releaseVersion: version,
        releaseCache: releaseCache || null,
        runtimeEntry: null,
      },
      env: process.env,
      releaseTarget,
    });

    const runtime = adapter.runtime;
    const baseUrl = adapter.url;
    check('bridge runs the CLI from the verified release install directory',
      resolve(runtime.release.installDir) === resolve(releaseTarget.installDir), {
      installDir: '<release-install>',
    });
    check('bridge reports the release version on the started runtime',
      runtime.release.version === version, runtime.release.version);

    const health = await request(baseUrl, '/health', { method: 'GET' });
    check('GET /health 200 ready over the installed runtime',
      health.status === 200
      && health.body?.ok === true
      && health.body?.runtime?.health?.ready === true, {
      status: health.status,
      ok: health.body?.ok,
      sidecarState: health.body?.runtime?.sidecar?.state,
    });
    check('health reports a real installed `mebular serve` daemon',
      typeof health.body?.runtime?.serve?.url === 'string'
      && health.body.runtime.serve.port > 0, health.body?.runtime?.serve);
    check('health reports the real immersive sidecar ready',
      health.body?.runtime?.sidecar?.state === 'ready'
      && health.body.runtime.sidecar.mode === 'immersive'
      && health.body.runtime.sidecar.capabilities?.ingest === true
      && health.body.runtime.sidecar.capabilities?.context === true,
      health.body?.runtime?.sidecar);
    check('health carries the release package versions and lockfile hash',
      health.body?.runtime?.release?.version === version
      && Object.values(health.body.runtime.release.packages ?? {}).every((value) => value === version)
      && health.body.runtime.release.lockfileHash === releaseTarget.lockfileHash,
      {
        version: health.body?.runtime?.release?.version,
        lockfileHash: health.body?.runtime?.release?.lockfileHash?.slice(0, 12) ?? null,
      });

    const init = await request(baseUrl, '/memory/initialize', {
      body: { user_id: 'user-a', memory_system_name: 'mebular' },
    });
    check('POST /memory/initialize succeeded', init.status === 200
      && init.body?.status === 'ok'
      && typeof init.body?.thread_id === 'string', init.body);

    const add = await request(baseUrl, '/memory/add', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', chunk: 'My project is Orion' },
    });
    check('POST /memory/add stored a record through the real runtime',
      add.status === 200
      && add.body?.response?.stored === 1
      && Array.isArray(add.body.response.record_ids)
      && add.body.response.record_ids.length === 1, add.body?.response);

    const wrap = await request(baseUrl, '/memory/wrap_user_prompt', {
      body: { user_id: 'user-a', memory_system_name: 'mebular', question: 'What is my project?' },
    });
    const prompt = String(wrap.body?.prompt ?? '');
    check('POST /memory/wrap_user_prompt returned a memory envelope',
      wrap.status === 200
      && prompt.startsWith('<memory_context>')
      && prompt.includes('</memory_context>')
      && prompt.endsWith('User: What is my project?'), prompt.slice(0, 240));
    check('wrapped prompt recalled the added memory through the real sidecar',
      prompt.includes('Orion'), prompt.slice(0, 400));

    const startupPath = join(artifactDir, 'runtime-startup.json');
    const startup = existsSync(startupPath)
      ? JSON.parse(await readFile(startupPath, 'utf8'))
      : null;
    check('runtime-startup.json records the release version, packages and lockfile hash',
      startup?.release?.version === version
      && Object.values(startup.release.packages ?? {}).every((value) => value === version)
      && startup.release.lockfileHash === releaseTarget.lockfileHash,
      startup?.release
        ? {
          version: startup.release.version,
          lockfileHash: startup.release.lockfileHash?.slice(0, 12) ?? null,
        }
        : null);

    const summary = {
      schema: 1,
      kind: 'release-bridge-smoke',
      status: checks.every((entry) => entry.ok) ? 'passed' : 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      runId,
      scope: 'internal',
      official: false,
      purpose: 'Prove the MemoryArena adapter can start the published release CLI and sidecar and serve the three endpoints.',
      release: releaseEvidence(releaseTarget),
      transport: 'MemoryArena adapter -> installed mebular serve (HTTP MCP daemon) -> installed mebular-memory-runtime sidecar',
      health: {
        status: health.status,
        ok: health.body?.ok ?? null,
        ready: health.body?.runtime?.health?.ready ?? null,
        mode: health.body?.runtime?.health?.mode ?? null,
      },
      initialization: init.body,
      ingestion: { status: add.status, response: add.body?.response ?? null },
      wrappedPrompt: {
        status: wrap.status,
        blocks: wrap.body?.context?.blocks ?? 0,
        includesRecalledMemory: prompt.includes('Orion'),
        includesQuestion: prompt.endsWith('User: What is my project?'),
        preview: prompt.slice(0, 600),
      },
      checks,
      artifacts: {
        summary: evidencePathLabel(join(evidenceDir, 'summary.json'), repoRoot),
        requests: evidencePathLabel(join(artifactDir, 'requests.jsonl'), repoRoot),
        runtimeStartup: evidencePathLabel(startupPath, repoRoot),
      },
      limits: [
        'Internal evidence only (scope=internal, official=false); not an official score.',
        'One heuristic ingest and one context call; no model download, network or sync.',
        'Uses the benchmark-only formatContextBlocks adapter; product prompts are not imported or changed.',
      ],
    };

    if (runtime.stderr.length > 0) {
      await writeFile(
        join(evidenceDir, 'serve-stderr.log'),
        sanitizeEvidenceText(runtime.stderr.join('\n'), { repoRoot }),
        'utf8',
      );
    }
    await sanitizeArtifactFiles(artifactDir, { repoRoot });
    await writeSummary(summary);

    const hygiene = await assertEvidenceHygiene(evidenceDir);
    console.log(`  ✓ evidence hygiene（${hygiene.files} files, no absolute local paths）`);
    const tokenHygiene = await assertNoTokenEvidence(evidenceDir);
    console.log(`  ✓ evidence token hygiene（${tokenHygiene.files} files, no credentials）`);

    console.log(`\n${summary.status === 'passed' ? 'PASS' : 'FAIL'}: ${checks.filter((entry) => entry.ok).length}/${checks.length} checks`);
    return summary.status === 'passed' ? 0 : 1;
  } catch (error) {
    failure = error;
    console.error(`\nFAIL: ${String(error?.message ?? error)}`);
    return 1;
  } finally {
    if (adapter) await adapter.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    if (ownInstall && releaseTarget) {
      await rm(releaseTarget.installDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (failure) {
      await writeSummary({
        schema: 1,
        kind: 'release-bridge-smoke',
        status: 'failed',
        startedAt,
        finishedAt: new Date().toISOString(),
        runId,
        scope: 'internal',
        official: false,
        release: releaseTarget ? releaseEvidence(releaseTarget) : { version },
        error: String(failure?.message ?? failure),
        checks,
      }).catch(() => undefined);
    }
  }
}

const code = await main();
process.exit(code);
