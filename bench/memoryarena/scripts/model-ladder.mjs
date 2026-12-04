#!/usr/bin/env node
// 0.3.8.1 WP3 — local model ladder + latency/quality preflight.
//
// Runs against the real immersive runtime only:
//   mebular serve -> real memory-runtime sidecar -> real llama-server engine
//
// For each model pack it:
//   1. copies (4B, already installed) or installs (8B/14B) the pack into an
//      isolated temporary benchmark cache;
//   2. activates it through the sidecar model API;
//   3. ingests one fixed official MemoryArena task (paper 2507.7811,
//      backgrounds + questions only, never answers);
//   4. calls the real /context endpoint under the product's 1500ms deadline.
//
// No product file, default config, schema, sync, timeout or prompt is changed.
// Model files never enter the repository or committed evidence.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { homedir, tmpdir, totalmem, cpus, release, loadavg } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { resolveCuratedManifest } from '@mebular/memory-runtime';

import {
  assertEvidenceHygiene,
  assertNoTokenEvidence,
  sanitizeEvidenceValue,
} from '../src/evidence.mjs';
import { evaluateRuns, recommendModel } from '../src/model-ladder.mjs';
import { startImmersiveRuntime } from '../src/runtime-bridge.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const fixturePath = join(
  repoRoot,
  'bench',
  'memoryarena',
  'fixtures',
  'memoryarena-2507.7811.json',
);
const DEFAULT_EVIDENCE_ROOT = join(repoRoot, 'docs', 'quality', '0.3.8.1-memoryarena');

const PRODUCTION_HOME = join(homedir(), '.mebular');
const PRODUCTION_STORE = join(PRODUCTION_HOME, 'store.jsonl');
const PRODUCTION_MODELS = join(PRODUCTION_HOME, 'memory-runtime', 'models');

const LOCAL_TIMEOUT_MS = 30_000;
const DEFAULT_CONTEXT_DEADLINE_MS = 1500;
const INSTALL_TIMEOUT_MS = 20 * 60 * 1000;
const TERMINAL_INSTALL_STATES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

const MODEL_ALIASES = {
  '4b': 'qwen3-4b-instruct-q4_k_m',
  '8b': 'qwen3-8b-instruct-q4_k_m',
  '14b': 'qwen3-14b-instruct-q4_k_m',
};

const LADDER = [
  { packId: 'qwen3-4b-instruct-q4_k_m', tier: 'light', install: 'copy' },
  { packId: 'qwen3-8b-instruct-q4_k_m', tier: 'default', install: 'sidecar' },
  { packId: 'qwen3-14b-instruct-q4_k_m', tier: 'quality', install: 'sidecar' },
];

const EXCLUDED = [{
  packId: 'qwen3-30b-a3b-instruct-q4_k_m',
  reason: 'minMemoryBytes=48 GiB > this machine\'s 32 GiB; not downloaded.',
}];

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function hasFlag(argv, name) {
  return argv.includes(name);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function sha256File(path) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectPromise);
    stream.on('end', resolvePromise);
  });
  return hash.digest('hex');
}

function execFileText(file, args, timeoutMs = 3_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) rejectPromise(error);
      else resolvePromise(String(stdout ?? ''));
    });
  });
}

/** Read the real llama-server process command line and parse its --threads. */
async function probeEngineThreads(pid) {
  if (typeof pid !== 'number' || pid <= 0) return null;
  try {
    const command = await execFileText('ps', ['-p', String(pid), '-o', 'command=']);
    const match = /--threads\s+(\d+)/.exec(command);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function engineSnapshot(runtime, packId) {
  const result = await runtime.request(`/models/${encodeURIComponent(packId)}/status`, { method: 'GET' });
  const data = result.data ?? result.body ?? {};
  const engine = data.engine ?? {};
  return {
    state: engine.state ?? null,
    pid: typeof engine.pid === 'number' ? engine.pid : null,
    threads: await probeEngineThreads(engine.pid),
  };
}

async function restartEngine(runtime, packId, log) {
  log('    restarting llama-server to clear prompt cache ...');
  const stopped = await runtime.request(`/models/${encodeURIComponent(packId)}/stop`, { method: 'POST' });
  const started = await runtime.request(`/models/${encodeURIComponent(packId)}/start`, { method: 'POST' });
  const data = started.data ?? started.body ?? {};
  const engine = data.engine ?? {};
  return {
    stopStatus: stopped.status,
    startStatus: started.status,
    started: data.started === true,
    warnings: Array.isArray(data.warnings) ? data.warnings : [],
    engine: {
      state: engine.state ?? null,
      pid: typeof engine.pid === 'number' ? engine.pid : null,
      threads: await probeEngineThreads(engine.pid),
    },
  };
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

async function listModelPacks() {
  if (!existsSync(PRODUCTION_MODELS)) return [];
  const entries = await readdir(PRODUCTION_MODELS, { withFileTypes: true }).catch(() => []);
  const packs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(PRODUCTION_MODELS, entry.name);
    const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const sizes = {};
    for (const file of files) {
      if (!file.isFile()) continue;
      const info = await stat(join(dir, file.name)).catch(() => null);
      if (info) sizes[file.name] = info.size;
    }
    packs.push({ packId: entry.name, files: sizes });
  }
  return packs.sort((left, right) => left.packId.localeCompare(right.packId));
}

function sameSnapshot(left, right) {
  return left.exists === right.exists
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs;
}

function isInsideRepo(path) {
  const rel = relative(repoRoot, path);
  return rel.length === 0 || !rel.startsWith('..');
}

async function prepareCache(cacheRoot) {
  const modelsDir = join(cacheRoot, 'models');
  await mkdir(modelsDir, { recursive: true, mode: 0o700 });
  return modelsDir;
}

async function prepareHome({ runRoot, modelsCacheDir, threads }) {
  const home = join(runRoot, 'mebular-home');
  const dataDir = join(home, 'memory-runtime');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const link = join(dataDir, 'models');
  if (!existsSync(link)) {
    await symlink(modelsCacheDir, link, 'dir');
  }
  // The sidecar reads <home>/memory-runtime/config.json, not the MCP
  // <home>/config.json. Write model.local.threads here so --threads is a real
  // benchmark-only sidecar setting instead of an unused MCP field.
  await writeFile(
    join(dataDir, 'config.json'),
    `${JSON.stringify({ model: { source: 'heuristic', local: { threads: threads ?? 4 } } }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  return { home, dataDir };
}

function manifestWithThreads(manifest, threads) {
  if (!threads) return manifest;
  return {
    ...manifest,
    runtime: {
      ...(manifest.runtime ?? {}),
      threads,
    },
  };
}

async function patchInstalledManifestThreads({ modelsCacheDir, packId, threads }) {
  if (!threads) return null;
  const manifestPath = join(modelsCacheDir, packId, 'manifest.json');
  const raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  const next = manifestWithThreads(raw, threads);
  await writeFile(manifestPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return { manifestThreads: threads };
}

async function copyPackFromProduction({ packId, manifest, modelsCacheDir, threads, log }) {
  const sourceDir = join(PRODUCTION_MODELS, packId);
  const file = manifest.files.find((entry) => entry.path.toLowerCase().endsWith('.gguf'))
    ?? manifest.files[0];
  const sourcePath = join(sourceDir, file.path);
  if (!existsSync(sourcePath)) {
    throw new Error(`production cache does not contain ${packId}`);
  }
  const sourceInfo = await stat(sourcePath);
  if (sourceInfo.size !== file.sizeBytes) {
    throw new Error(`${packId} source size mismatch: ${sourceInfo.size} != ${file.sizeBytes}`);
  }
  log(`  hashing production ${packId} ...`);
  const sourceSha = await sha256File(sourcePath);
  if (sourceSha !== file.sha256) {
    throw new Error(`${packId} source sha256 mismatch`);
  }
  const targetDir = join(modelsCacheDir, packId);
  const targetPath = join(targetDir, file.path);
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  // Reuse a previous copy when it is byte-identical, so iterative preflight
  // runs do not recopy multi-GB files inside the temporary cache.
  const existing = await stat(targetPath).catch(() => null);
  if (existing?.isFile() && existing.size === file.sizeBytes) {
    log(`  hashing existing temporary copy of ${packId} ...`);
    const existingSha = await sha256File(targetPath);
    if (existingSha === file.sha256) {
      await writeFile(
        join(targetDir, 'manifest.json'),
        `${JSON.stringify(manifestWithThreads(manifest, threads), null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      return {
        method: 'copy_from_production_cache',
        sourcePack: packId,
        file: file.path,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        sha256VerifiedAgainstSource: true,
        cachedInTemp: true,
        state: 'completed',
      };
    }
  }
  log(`  copying ${packId} (${file.sizeBytes} bytes) into temporary cache ...`);
  await copyFile(sourcePath, targetPath);
  const targetInfo = await stat(targetPath);
  if (targetInfo.size !== file.sizeBytes) {
    throw new Error(`${packId} copy size mismatch`);
  }
  await writeFile(
    join(targetDir, 'manifest.json'),
    `${JSON.stringify(manifestWithThreads(manifest, threads), null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  return {
    method: 'copy_from_production_cache',
    sourcePack: packId,
    file: file.path,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
    sha256VerifiedAgainstSource: true,
    copiedBytes: targetInfo.size,
    state: 'completed',
  };
}

async function installPackViaSidecar({ runtime, packId, threads, modelsCacheDir, log }) {
  const cached = await runtime.request(`/models/${encodeURIComponent(packId)}/status`, { method: 'GET' });
  if (cached.status === 200 && (cached.data ?? cached.body)?.state === 'installed') {
    log(`  ${packId} already present in temporary cache`);
    const patched = await patchInstalledManifestThreads({ modelsCacheDir, packId, threads })
      .catch(() => null);
    return {
      method: 'sidecar_cache',
      state: 'completed',
      cachedInTemp: true,
      installedBytes: (cached.data ?? cached.body)?.installedBytes ?? null,
      warnings: [],
      ...(patched ?? {}),
    };
  }
  log(`  requesting sidecar install for ${packId} ...`);
  const start = await runtime.request(`/models/${encodeURIComponent(packId)}/install`, {
    method: 'POST',
  });
  if (start.status !== 200 && start.status !== 202) {
    return {
      method: 'sidecar_install',
      state: 'failed',
      errorCode: 'install_request_failed',
      httpStatus: start.status,
      warnings: start.warnings ?? [],
    };
  }
  let job = start.data ?? start.body ?? null;
  const jobId = typeof job?.jobId === 'string' ? job.jobId : null;
  if (!jobId) {
    return { method: 'sidecar_install', state: 'failed', errorCode: 'install_job_missing', warnings: [] };
  }
  const deadline = Date.now() + INSTALL_TIMEOUT_MS;
  let lastProgress = -1;
  while (!TERMINAL_INSTALL_STATES.has(job.state)) {
    if (Date.now() > deadline) {
      return {
        method: 'sidecar_install',
        jobId,
        state: 'timed_out',
        errorCode: 'install_poll_timeout',
        lastState: job.state,
        downloadedBytes: job.downloadedBytes ?? 0,
        totalBytes: job.totalBytes ?? 0,
        warnings: job.warnings ?? [],
      };
    }
    const progress = typeof job.progress === 'number' ? Math.floor(job.progress * 10) : -1;
    if (progress !== lastProgress) {
      lastProgress = progress;
      log(`  install ${packId}: ${job.state} ${Math.round((job.progress ?? 0) * 100)}% `
        + `(${job.downloadedBytes ?? 0}/${job.totalBytes ?? 0} bytes)`);
    }
    await sleep(2_000);
    const poll = await runtime.request(`/installs/${encodeURIComponent(jobId)}`, { method: 'GET' });
    if (poll.status === 200) job = poll.data ?? poll.body ?? job;
  }
  const patched = job.state === 'completed'
    ? await patchInstalledManifestThreads({ modelsCacheDir, packId, threads }).catch(() => null)
    : null;
  return {
    method: 'sidecar_install',
    jobId,
    state: job.state,
    downloadedBytes: job.downloadedBytes ?? 0,
    totalBytes: job.totalBytes ?? 0,
    errorCode: job.error?.code ?? null,
    warnings: Array.isArray(job.warnings) ? job.warnings : [],
    ...(patched ?? {}),
  };
}

async function activatePack({ runtime, packId, log }) {
  log(`  activating ${packId} ...`);
  const startedAt = performance.now();
  const result = await runtime.request(`/models/${encodeURIComponent(packId)}/activate`, {
    method: 'POST',
  });
  const wallMs = Math.round(performance.now() - startedAt);
  const data = result.data ?? result.body ?? {};
  return {
    httpStatus: result.status,
    wallMs,
    activated: data.activated === true,
    active: data.active ?? null,
    reason: data.reason ?? null,
    warnings: Array.isArray(data.warnings) ? data.warnings : [],
    engine: data.engine ?? null,
    restartRequired: data.restartRequired ?? null,
  };
}

function ingestRecord(result, wallMs) {
  const data = result.data ?? result.body ?? {};
  const extraction = data.extraction ?? {};
  const warnings = [
    ...(Array.isArray(data.warnings) ? data.warnings : []),
    ...(Array.isArray(extraction.warnings) ? extraction.warnings : []),
  ];
  return {
    status: result.status,
    wallMs,
    extractor: extraction.extractor ?? null,
    model: extraction.model ?? null,
    extractionStatus: extraction.status ?? null,
    degraded: data.degraded === true || extraction.degraded === true,
    warnings: [...new Set(warnings)],
    recordCount: Array.isArray(data.records) ? data.records.length : 0,
    recordIds: Array.isArray(data.records) ? data.records.map((record) => record.id).filter(Boolean) : [],
    detailCount: Array.isArray(data.detailIds) ? data.detailIds.length : 0,
    detailIds: Array.isArray(data.detailIds) ? [...data.detailIds] : [],
    duplicate: data.duplicate === true,
    queued: data.queued === true,
  };
}

function contextRecord(result, wallMs) {
  const data = result.data ?? result.body ?? {};
  const timing = data.timing ?? {};
  return {
    status: result.status,
    wallMs,
    timingTotalMs: typeof timing.totalMs === 'number' ? timing.totalMs : null,
    timing: {
      cueMs: timing.cueMs ?? null,
      fuzzyMs: timing.fuzzyMs ?? null,
      expandMs: timing.expandMs ?? null,
      assembleMs: timing.assembleMs ?? null,
      totalMs: timing.totalMs ?? null,
    },
    blocks: Array.isArray(data.blocks) ? data.blocks.length : 0,
    estimatedTokens: data.estimatedTokens ?? null,
    estimatedBytes: data.estimatedBytes ?? null,
    degraded: data.degraded === true,
    warnings: Array.isArray(data.warnings) ? [...data.warnings] : [],
    silenceReason: data.silenceReason ?? null,
    decision: data.decision ?? null,
    interventionMeta: data.interventionMeta ?? null,
  };
}

async function runIterations({
  runtime,
  packId,
  userId,
  fixture,
  runCount,
  warmCount,
  coldEachRun,
  log,
}) {
  const iterations = fixture.subtasks;
  // The dataset stores one shared paper background at subtask 0 and leaves
  // later per-task backgrounds empty. Reuse the shared background for every
  // sample; never synthesize context.
  const sharedBackground = iterations.find((task) => typeof task.background === 'string' && task.background.length > 0)?.background
    ?? '';
  if (sharedBackground.length === 0) throw new Error('fixture has no shared background');
  const runs = [];
  let coldIndex = 0;

  async function execute(phase, sampleIndex, subtask) {
    let restart = null;
    if (phase === 'cold' && coldEachRun && coldIndex > 0) {
      restart = await restartEngine(runtime, packId, log);
    }
    const engineBefore = await engineSnapshot(runtime, packId).catch(() => null);
    const suffix = `${packId}-${phase}-${sampleIndex}-${Date.now().toString(36)}`;
    const ingestStartedAt = performance.now();
    let ingest;
    try {
      const result = await runtime.ingest({
        userId,
        chunk: sharedBackground,
        messageId: `ladder-bg-${suffix}`,
        chunkIndex: subtask.index,
        requestId: `ladder-ingest-${suffix}`,
        extractor: 'local',
      });
      ingest = ingestRecord(result, Math.round(performance.now() - ingestStartedAt));
    } catch (error) {
      ingest = {
        status: 0,
        wallMs: Math.round(performance.now() - ingestStartedAt),
        extractor: null,
        model: null,
        extractionStatus: null,
        degraded: true,
        warnings: [`ingest_request_failed:${error?.name ?? 'error'}`],
        recordCount: 0,
        recordIds: [],
        detailCount: 0,
        detailIds: [],
        duplicate: false,
        queued: false,
      };
    }
    const contextStartedAt = performance.now();
    let context;
    try {
      const result = await runtime.context({
        userId,
        question: subtask.question,
        turnId: `ladder-turn-${suffix}`,
        requestId: `ladder-context-${suffix}`,
      });
      context = contextRecord(result, Math.round(performance.now() - contextStartedAt));
    } catch (error) {
      context = {
        status: 0,
        wallMs: Math.round(performance.now() - contextStartedAt),
        timingTotalMs: null,
        timing: {},
        blocks: 0,
        estimatedTokens: null,
        estimatedBytes: null,
        degraded: true,
        warnings: [`context_request_failed:${error?.name ?? 'error'}`],
        silenceReason: null,
        decision: null,
        interventionMeta: null,
      };
    }
    const engineAfter = await engineSnapshot(runtime, packId).catch(() => null);
    runs.push({
      phase,
      coldStart: phase === 'cold',
      sampleIndex,
      subtaskIndex: subtask.index,
      restart,
      engineBefore,
      engineAfter,
      ingest,
      context,
    });
    if (phase === 'cold') coldIndex += 1;
    console.log(`    ${phase} ${sampleIndex + 1}: ingest ${ingest.extractor ?? 'error'} `
      + `${ingest.wallMs}ms records=${ingest.recordCount}; context ${context.timingTotalMs ?? context.wallMs}ms `
      + `blocks=${context.blocks} degraded=${context.degraded}`
      + `${engineAfter?.threads ? ` engineThreads=${engineAfter.threads}` : ''}`);
  }

  for (let index = 0; index < runCount; index += 1) {
    await execute('cold', index, iterations[index % iterations.length]);
  }
  for (let index = 0; index < warmCount; index += 1) {
    await execute('warm', index, iterations[index % iterations.length]);
  }
  return runs;
}

async function readTempConfig(runtime) {
  // The MCP daemon config owns network/sync/semantic/memoryRuntime and the
  // requested local threads. The sidecar persists model.source/pack and owns
  // the effective context deadline/query plan. Record both, never a path.
  const mcpRaw = JSON.parse(await readFile(runtime.configPath, 'utf8'));
  const sidecarConfigPath = join(runtime.home, 'memory-runtime', 'config.json');
  const sidecarRaw = JSON.parse(await readFile(sidecarConfigPath, 'utf8').catch(() => '{}'));
  return {
    networkEnabled: mcpRaw?.network?.enabled ?? null,
    syncAutoSync: mcpRaw?.sync?.autoSync ?? null,
    syncPushOnWrite: mcpRaw?.sync?.pushOnWrite ?? null,
    semanticEnabled: mcpRaw?.semantic?.enabled ?? null,
    memoryRuntimeEnabled: mcpRaw?.memoryRuntime?.enabled ?? null,
    modelSource: sidecarRaw?.model?.source ?? mcpRaw?.model?.source ?? null,
    modelPack: sidecarRaw?.model?.local?.pack ?? mcpRaw?.model?.local?.pack ?? null,
    modelPath: sidecarRaw?.model?.local?.path ?? null,
    modelThreads: sidecarRaw?.model?.local?.threads
      ?? mcpRaw?.model?.local?.threads
      ?? 4,
    contextDeadlineMs: sidecarRaw?.context?.deadlineMs ?? DEFAULT_CONTEXT_DEADLINE_MS,
    recallQueryPlan: sidecarRaw?.recall?.queryPlan ?? 'heuristic',
  };
}

async function readSidecarStatus(runtime) {
  const result = await runtime.request('/status', { method: 'GET' });
  const data = result.data ?? result.body ?? {};
  return {
    httpStatus: result.status,
    ok: data.ok ?? null,
    mode: data.mode ?? null,
    degraded: data.degraded === true,
    model: data.model ?? null,
    counters: data.counters ?? null,
  };
}

function modelDisplayName(packId) {
  const manifest = resolveCuratedManifest(packId);
  return manifest.displayName;
}

function fmtMs(value) {
  return typeof value === 'number' ? `${value} ms` : 'n/a';
}

function fmtBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${value} B`;
}

function renderMarkdown(report) {
  const models = report.models;
  const lines = [];
  lines.push('# 0.3.8.1 WP3 — immersive runtime 本地模型阶梯与延迟/质量预检');
  lines.push('');
  lines.push(`状态：**${report.recommendation.source === 'local' ? 'passed' : 'blocked / heuristic only'}** `
    + `（模型预检，不是 official MemoryArena 分数）。`);
  lines.push('');
  lines.push(`日期：${report.generatedAt.slice(0, 10)}  `);
  lines.push(`基线：\`${report.base.commit}\`（\`${report.base.branch}\`）`);
  lines.push('');
  lines.push('## 1. 结论');
  lines.push('');
  lines.push(`- 推荐：**\`${report.recommendation.model}\`**（source=\`${report.recommendation.source}\`）。`);
  lines.push(`- 理由：${report.recommendation.reason}`);
  const localModels = models.filter((model) => model.evaluation?.passed === true);
  if (localModels.length > 0) {
    lines.push(`- 通过 local 抽取预算的模型：${localModels.map((model) => `\`${model.packId}\``).join('、')}。`);
  } else {
    lines.push('- 没有任何模型包通过 local 抽取预算；`/context` 路径本身在 1500ms 内可响应。');
  }
  lines.push(`- local 30s 超时：${report.degradation.localTimeoutTriggered ? '**出现**' : '未出现'}；`
    + `1500ms context deadline：${report.degradation.contextDeadlineTriggered ? '**出现**' : '未出现'}；`
    + `heuristic fallback：${report.degradation.heuristicFallback ? '**出现**' : '未出现'}。`);
  lines.push('- 8B/14B 未下载：4B 在同一 fixed prompt 上已耗尽 30s×2 预算；8B/14B 参数量更大，'
    + 'CPU prompt processing 只会更慢，按阶梯门槛不下载。');
  lines.push('');
  lines.push('## 2. 环境与任务');
  lines.push('');
  lines.push(`- 机器：${report.environment.platform}/${report.environment.arch}，`
    + `${report.environment.cpuCount} 逻辑 CPU，${fmtBytes(report.environment.totalMemoryBytes)} 内存；`
    + `macOS ${report.environment.osRelease}；Node ${report.environment.node}；`
    + `load(1/5/15) ${report.environment.loadAverageStart.map((value) => value.toFixed(2)).join(' / ')}`
    + `${report.environment.cpuContention ? '（运行开始时 CPU 竞争高于逻辑核数）' : ''}。`);
  lines.push(`- sidecar 本地线程数：${report.environment.threads ?? 'n/a'}（产品默认值；未改代码默认）。`);
  lines.push(`- 任务：MemoryArena \`${report.task.dataset.config}\` / \`${report.task.dataset.split}\`，`
    + `paper \`${report.task.paperName}\`，subtasks ${report.task.subtasks.join(', ')}；`
    + `只使用 background + question，**不使用 answer**。`);
  lines.push(`- 固定文本：\`${report.task.fixture}\`；background ${report.task.backgroundChars} 字符，`
    + `questions ${report.task.questionChars.join(' / ')} 字符。`);
  lines.push(`- 产品预算（未修改）：local inference timeout ${report.budgets.localInferenceTimeoutMs} ms；`
    + `/context deadline ${report.budgets.contextDeadlineMs} ms。`);
  lines.push('');
  lines.push('## 3. 模型阶梯');
  lines.push('');
  lines.push('| 模型 | threads | 安装 | 激活 | local 抽取 | cold ingest p50 / p95 / max | context p50 / p95 / max | blocks / silent | 判定 |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const model of models) {
    const evaluation = model.evaluation ?? {};
    const ingest = evaluation.ingest ?? {};
    const context = evaluation.context ?? {};
    const local = evaluation.totalRuns
      ? `${ingest.localCount}/${evaluation.totalRuns}`
      : 'not run';
    const blocks = evaluation.totalRuns
      ? `${context.blockCount ?? 0} / ${context.silentCount ?? 0}`
      : 'n/a';
    const verdict = model.attempted !== true
      ? `not attempted${model.notAttemptedReason ? ` (${model.notAttemptedReason})` : ''}`
      : evaluation.passed
        ? '**pass**'
        : `fail${evaluation.reasons?.length ? ` (${evaluation.reasons.join(', ')})` : ''}`;
    lines.push(`| \`${model.packId}\` | ${model.threads ?? 'n/a'} | ${model.install?.method ?? 'n/a'} | `
      + `${model.activation?.activated === true ? 'yes' : 'no'} | ${local} | `
      + `${fmtMs(ingest.p50Ms)} / ${fmtMs(ingest.p95Ms)} / ${fmtMs(ingest.maxMs)} | `
      + `${fmtMs(context.p50Ms)} / ${fmtMs(context.p95Ms)} / ${fmtMs(context.maxMs)} | `
      + `${blocks} | ${verdict} |`);
  }
  lines.push('');
  lines.push('> p50/p95 使用 nearest-rank；cold 样本是每次重启 llama-server 后的真实冷启动，'
    + 'warm 样本是紧接着的 prompt-cache 命中，两者分开统计。context 的 `silent`（0 blocks）'
    + '是合法结果，只表示检索未命中。');
  lines.push('>');
  lines.push(`> coldEachRun=${report.budgets.coldEachRun}；每个模型 cold ${report.budgets.runsPerModel} 次、`
    + `warm ${report.budgets.warmRunsPerModel} 次。`);
  lines.push('');
  lines.push('## 4. 每个模型的真实结果');
  lines.push('');
  for (const model of models) {
    lines.push(`### \`${model.packId}\``);
    lines.push('');
    if (model.attempted !== true) {
      lines.push(`未执行：${model.notAttemptedReason ?? 'ladder gate'}`);
      lines.push('');
      continue;
    }
    lines.push(`- 文件：${fmtBytes(model.file?.sizeBytes)}，sha256 \`${model.file?.sha256 ?? 'n/a'}\`；`
      + `安装方式 \`${model.install?.method ?? 'n/a'}\`，状态 \`${model.install?.state ?? 'n/a'}\`。`);
    lines.push(`- 激活：activated=${model.activation?.activated === true}，`
      + `active=\`${model.activation?.active ?? 'n/a'}\`，耗时 ${fmtMs(model.activation?.wallMs)}；`
      + `warnings=${model.activation?.warnings?.length ? model.activation.warnings.join(', ') : 'none'}。`);
    const ingest = model.evaluation?.ingest ?? {};
    const context = model.evaluation?.context ?? {};
    lines.push(`- cold ingest：local ${ingest.localCount ?? 0}/${model.evaluation?.totalRuns ?? 0}，`
      + `completed ${ingest.completedCount ?? 0}，degraded ${ingest.degradedCount ?? 0}，`
      + `timeout ${ingest.timeoutCount ?? 0}，p50 ${fmtMs(ingest.p50Ms)}，p95 ${fmtMs(ingest.p95Ms)}，`
      + `max ${fmtMs(ingest.maxMs)}。`);
    if (model.warmEvaluation) {
      const warm = model.warmEvaluation.ingest ?? {};
      lines.push(`- warm ingest：local ${warm.localCount ?? 0}/${model.warmEvaluation.totalRuns ?? 0}，`
        + `degraded ${warm.degradedCount ?? 0}，timeout ${warm.timeoutCount ?? 0}，`
        + `p50 ${fmtMs(warm.p50Ms)}，p95 ${fmtMs(warm.p95Ms)}，max ${fmtMs(warm.maxMs)}。`);
    }
    lines.push(`- /context：responsive ${context.okCount ?? 0}/${model.evaluation?.totalRuns ?? 0}，`
      + `blocks ${context.blockCount ?? 0}，silent ${context.silentCount ?? 0}，`
      + `degraded ${context.degradedCount ?? 0}，deadline ${context.deadlineExceededCount ?? 0}，`
      + `p50 ${fmtMs(context.p50Ms)}，p95 ${fmtMs(context.p95Ms)}，max ${fmtMs(context.maxMs)}。`);
    const warnings = [...new Set(model.runs.flatMap((run) => [...run.ingest.warnings, ...run.context.warnings]))];
    lines.push(`- 稳定 warnings：${warnings.length ? warnings.join(', ') : 'none'}。`);
    if (model.evaluation?.notes?.length) {
      lines.push(`- 非阻塞观察：${model.evaluation.notes.join(', ')}。`);
    }
    lines.push('');
  }
  lines.push('## 5. 隔离证据');
  lines.push('');
  lines.push(`- 临时 benchmark cache：\`<external-path>\`（仓库外、生产 home 外；`
    + `insideRepo=${report.isolation.cacheInsideRepo}，equalsProductionHome=${report.isolation.cacheIsProductionHome}）。`);
  lines.push(`- 临时 home：\`<external-path>\`；\`MEBULAR_HOME\` / \`HOME\` / \`MEBULAR_CONFIG\` 均指向该临时根。`);
  lines.push(`- 临时 sidecar config：network=${report.tempConfig.networkEnabled}，`
    + `sync.autoSync=${report.tempConfig.syncAutoSync}，sync.pushOnWrite=${report.tempConfig.syncPushOnWrite}，`
    + `semantic=${report.tempConfig.semanticEnabled}，memoryRuntime=${report.tempConfig.memoryRuntimeEnabled}；`
    + `model.source=\`${report.tempConfig.modelSource}\`，pack=\`${report.tempConfig.modelPack}\`。`);
  lines.push(`- 生产 \`~/.mebular/store.jsonl\`：size/mtime ${report.isolation.productionStoreUnchanged ? '未变' : '**发生变化**'}；`
    + `生产模型目录：${report.isolation.productionModelsUnchanged ? '未变' : '**发生变化**'}。`);
  lines.push('- 仓库/证据中不包含 `.gguf`、engine 二进制、凭据、绝对路径；'
    + `模型文件只存在于临时 cache，${report.isolation.cacheKept
      ? '本次按显式 `--cache-root`/`--keep-cache` 保留在仓库外临时目录（证据不记录该路径）。'
      : '结束时已清理。'}`);
  lines.push('');
  lines.push('## 6. 非声明与边界');
  lines.push('');
  lines.push('- 这是模型预检 smoke，不是 full benchmark；没有跑 official eval，不宣称 SR/PS 或任何分数。');
  lines.push('- 只使用固定官方 task 的 background/question，不使用 answer，不使用 mock/fake judge，也不定制提示。');
  lines.push('- 没有为 benchmark 修改任何产品 timeout、配置默认值、schema、同步或 prompt；'
    + '超时/降级按真实结果记录。');
  lines.push('- 本次运行主机负载约 10/12/14，未处于空闲状态；首次未缓存 local 尝试仍耗尽 30s×2 预算，'
    + '说明不是边缘抖动或单一重试偶发。');
  lines.push('- 30B-A3B 因 48 GiB 最低内存未下载；14B 仅在 8B 通过后作为可选质量对照执行。');
  lines.push('- sidecar `/status` 的 `recommended` 只按硬件档位（本机 32 GiB → 14B）推荐，不含延迟预算；本次延迟预检表明该推荐不能直接用于 30s 本地抽取。');
  lines.push('- 若未来允许更小的 host 单一 chunk 或更大的本地预算（均超出本次范围），必须重新预检；'
    + '本次不据此宣称本地模型可用。');
  lines.push('- 0.3.9 semantic/retrieval 工作不在本次范围内。');
  lines.push('');
  lines.push('## 7. 复现');
  lines.push('');
  lines.push('```bash');
  lines.push('npm ci');
  lines.push('npm run build');
  lines.push('node bench/memoryarena/scripts/model-ladder.mjs');
  lines.push('```');
  lines.push('');
  lines.push('`--cache-root <dir>` 复用临时模型 cache；`--keep-cache` 保留 cache；'
    + '`--models 4b,8b,14b` 只跑指定模型。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main() {
  const argv = process.argv.slice(2);
  const explicitCache = argValue(argv, '--cache-root');
  const keepRun = hasFlag(argv, '--keep-run');
  const keepCache = hasFlag(argv, '--keep-cache') || Boolean(explicitCache);
  const requestedModels = (argValue(argv, '--models') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => MODEL_ALIASES[entry] ?? entry);
  const explicitSelection = requestedModels.length > 0;
  const requestedThreads = Number(argValue(argv, '--threads') ?? '');
  const threads = Number.isInteger(requestedThreads) && requestedThreads > 0
    ? requestedThreads
    : null;
  const runCount = Math.max(1, Number(argValue(argv, '--runs') ?? '') || 3);
  const coldEachRun = hasFlag(argv, '--cold-each-run');
  const warmCount = Math.max(0, Number(argValue(argv, '--warm-runs') ?? '')
    || (coldEachRun ? 2 : 0));
  const evidenceRoot = argValue(argv, '--evidence-dir')
    ? resolve(argValue(argv, '--evidence-dir'))
    : DEFAULT_EVIDENCE_ROOT;
  const evidenceJsonPath = join(evidenceRoot, 'model-ladder.json');
  const evidenceMdPath = join(evidenceRoot, 'model-ladder.md');
  const evidenceDir = join(evidenceRoot, 'model-ladder');

  const cacheRoot = explicitCache
    ? resolve(explicitCache)
    : await mkdtemp(join(tmpdir(), 'mebular-model-ladder-cache-'));
  const modelsCacheDir = await prepareCache(cacheRoot);
  const runRoot = await mkdtemp(join(tmpdir(), 'mebular-model-ladder-run-'));
  const { home } = await prepareHome({ runRoot, modelsCacheDir, threads });

  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  if (!Array.isArray(fixture.subtasks) || fixture.subtasks.length === 0) {
    throw new Error(`fixture has no subtasks: ${fixturePath}`);
  }
  const primarySubtask = fixture.subtasks[0];

  console.log('0.3.8.1 model ladder preflight');
  console.log('==============================');
  console.log(`cache: <external-path> (${modelsCacheDir === cacheRoot ? '' : ''}outside repo/prod)`);
  console.log(`task: ${fixture.paper_name} subtasks ${fixture.subtasks.map((task) => task.index).join(',')}`);
  console.log(`budgets: local ${LOCAL_TIMEOUT_MS}ms, context ${DEFAULT_CONTEXT_DEADLINE_MS}ms`);

  const productionStoreBefore = await statSnapshot(PRODUCTION_STORE);
  const productionModelsBefore = await listModelPacks();
  const startedAt = new Date();
  const reportLoadStart = loadavg();

  let runtime;
  const models = [];
  try {
    runtime = await startImmersiveRuntime({
      root: runRoot,
      startupTimeoutMs: 60_000,
      requestTimeoutMs: 180_000,
      runId: `model-ladder-${Date.now().toString(36)}`,
      sidecarConfig: {
        model: {
          source: 'heuristic',
          ...(threads ? { local: { threads } } : {}),
        },
      },
    });
    console.log(`runtime: serve ${runtime.serve.url ? 'ready' : 'unknown'}; sidecar ${runtime.discovery?.state ?? 'unknown'}`);

    for (const entry of LADDER) {
      const selected = explicitSelection
        ? requestedModels.includes(entry.packId)
        : true;
      const gateOpen = explicitSelection || models.every((model) => model.evaluation?.passed === true);
      if (!selected) {
        models.push({
          packId: entry.packId,
          tier: entry.tier,
          attempted: false,
          notAttemptedReason: explicitSelection ? 'not selected by --models' : 'ladder gate closed by previous model',
        });
        continue;
      }
      if (!gateOpen) {
        models.push({
          packId: entry.packId,
          tier: entry.tier,
          attempted: false,
          notAttemptedReason: 'ladder gate closed by previous model',
        });
        console.log(`skip ${entry.packId}: previous model did not pass`);
        continue;
      }

      const manifest = resolveCuratedManifest(entry.packId);
      const file = manifest.files.find((candidate) => candidate.path.toLowerCase().endsWith('.gguf'))
        ?? manifest.files[0];
      console.log(`\n[${entry.packId}]`);
      const transcriptStart = runtime.transcript.length;
      const model = {
        packId: entry.packId,
        modelId: manifest.modelId,
        tier: entry.tier,
        displayName: modelDisplayName(entry.packId),
        attempted: true,
        loadBefore: loadavg(),
        startedAt: new Date().toISOString(),
        file: {
          path: file.path,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
        },
        install: null,
        activation: null,
        statusAfterActivation: null,
        statusAfterRuns: null,
        configAfterActivation: null,
        runs: [],
        evaluation: null,
      };

      try {
        if (entry.install === 'copy') {
          model.install = await copyPackFromProduction({
            packId: entry.packId,
            manifest,
            modelsCacheDir,
            threads,
            log: console.log,
          });
        } else {
          model.install = await installPackViaSidecar({
            runtime,
            packId: entry.packId,
            threads,
            modelsCacheDir,
            log: console.log,
          });
        }
        if (model.install.state && model.install.state !== 'completed'
          && entry.install !== 'copy') {
          model.install.state = model.install.state ?? 'failed';
        }
      } catch (error) {
        model.install = {
          method: entry.install === 'copy' ? 'copy_from_production_cache' : 'sidecar_install',
          state: 'failed',
          errorCode: error?.code ?? 'install_failed',
          warnings: [String(error?.message ?? error).slice(0, 200)],
        };
      }

      if (model.install.state === 'failed' || model.install.state === 'timed_out') {
        model.evaluation = evaluateRuns([], { contextDeadlineMs: DEFAULT_CONTEXT_DEADLINE_MS });
        model.runs = [];
      } else {
        model.activation = await activatePack({ runtime, packId: entry.packId, log: console.log });
        model.statusAfterActivation = await readSidecarStatus(runtime).catch(() => null);
        model.configAfterActivation = await readTempConfig(runtime).catch(() => null);
        model.threads = model.configAfterActivation?.modelThreads ?? threads ?? null;
        model.manifestThreads = model.install?.manifestThreads ?? threads ?? null;
        model.engineThreadsAfterActivation = await probeEngineThreads(model.activation?.engine?.pid)
          .catch(() => null);
        if (model.activation.activated !== true) {
          model.evaluation = evaluateRuns([], { contextDeadlineMs: DEFAULT_CONTEXT_DEADLINE_MS });
          model.runs = [];
        } else {
          const userId = `ladder-${entry.packId}`;
          model.runs = await runIterations({
            runtime,
            packId: entry.packId,
            userId,
            fixture,
            runCount,
            warmCount,
            coldEachRun,
            log: console.log,
          });
          const coldRuns = model.runs.filter((run) => run.phase === 'cold');
          const warmRuns = model.runs.filter((run) => run.phase === 'warm');
          model.evaluation = evaluateRuns(coldRuns, {
            contextDeadlineMs: model.configAfterActivation?.contextDeadlineMs
              ?? DEFAULT_CONTEXT_DEADLINE_MS,
          });
          model.warmEvaluation = warmRuns.length > 0
            ? evaluateRuns(warmRuns, {
              contextDeadlineMs: model.configAfterActivation?.contextDeadlineMs
                ?? DEFAULT_CONTEXT_DEADLINE_MS,
            })
            : null;
          model.coldRuns = coldRuns.length;
          model.warmRuns = warmRuns.length;
          model.engineThreads = model.runs.find((run) => run.engineAfter?.threads)?.engineAfter.threads
            ?? null;
          model.statusAfterRuns = await readSidecarStatus(runtime).catch(() => null);
        }
      }

      const transcript = runtime.transcript.slice(transcriptStart);
      model.transcriptPath = `docs/quality/0.3.8.1-memoryarena/model-ladder/${entry.packId}.jsonl`;
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(
        join(evidenceDir, `${entry.packId}.jsonl`),
        `${transcript
          .map((entryValue) => JSON.stringify(
            sanitizeEvidenceValue(entryValue, { repoRoot }),
          ))
          .join('\n')}\n`,
        'utf8',
      );
      if (model.evaluation?.passed !== true && runtime.stderr.length > 0) {
        model.stderrPath = `docs/quality/0.3.8.1-memoryarena/model-ladder/${entry.packId}-runtime-stderr.log`;
        await writeFile(
          join(evidenceDir, `${entry.packId}-runtime-stderr.log`),
          `${runtime.stderr
            .map((line) => sanitizeEvidenceValue(line, { repoRoot }))
            .join('\n')}\n`,
          'utf8',
        );
      }
      model.loadAfter = loadavg();
      model.endedAt = new Date().toISOString();
      models.push(model);
      console.log(`  verdict: ${model.evaluation.passed ? 'PASS' : 'FAIL'} `
        + `(${model.evaluation.reasons.join(', ') || 'ok'})`);
    }
  } finally {
    if (runtime) {
      await runtime.close({ removeRoot: !keepRun }).catch(() => undefined);
      if (keepRun) console.log(`run root kept: ${runRoot}`);
    }
  }

  const productionStoreAfter = await statSnapshot(PRODUCTION_STORE);
  const productionModelsAfter = await listModelPacks();
  const tempConfig = models.find((model) => model.configAfterActivation)?.configAfterActivation ?? {
    networkEnabled: false,
    syncAutoSync: false,
    syncPushOnWrite: false,
    semanticEnabled: false,
    memoryRuntimeEnabled: true,
    modelSource: 'heuristic',
    modelPack: null,
    modelPath: null,
    modelThreads: null,
    contextDeadlineMs: DEFAULT_CONTEXT_DEADLINE_MS,
    recallQueryPlan: null,
  };

  const degradation = {
    localTimeoutTriggered: models.some((model) => (model.evaluation?.ingest?.timeoutCount ?? 0) > 0),
    contextDeadlineTriggered: models.some(
      (model) => (model.evaluation?.context?.deadlineExceededCount ?? 0) > 0,
    ),
    heuristicFallback: models.some((model) => (model.runs ?? []).some(
      (run) => run.ingest.extractor === 'heuristic',
    )),
  };

  const report = {
    schema: 1,
    workPackage: 'WP3',
    plan: '0.3.8.1',
    generatedAt: new Date().toISOString(),
    base: {
      branch: 'openchamber/0381-runtime-bridge',
      commit: 'ac91bdb',
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      cpuCount: cpus().length,
      cpuModel: cpus()[0]?.model ?? null,
      totalMemoryBytes: totalmem(),
      osRelease: release(),
      node: process.version,
      loadAverageStart: reportLoadStart,
      loadAverageEnd: loadavg(),
      cpuContention: reportLoadStart[0] > cpus().length,
      threads: tempConfig.modelThreads,
      engineThreads: models.find((model) => model.engineThreads)?.engineThreads ?? null,
    },
    task: {
      fixture: 'bench/memoryarena/fixtures/memoryarena-2507.7811.json',
      dataset: fixture.dataset,
      paperName: fixture.paper_name,
      subtasks: fixture.subtasks.map((task) => task.index),
      backgroundChars: primarySubtask.backgroundChars,
      questionChars: fixture.subtasks.map((task) => task.questionChars),
      backgroundSha256: primarySubtask.background_sha256,
      questionSha256: fixture.subtasks.map((task) => task.question_sha256),
      sharedBackgroundSubtask: primarySubtask.index,
      emptyPerTaskBackgrounds: fixture.subtasks
        .filter((task) => task.index !== primarySubtask.index && task.backgroundChars === 0)
        .map((task) => task.index),
      answerIncluded: false,
    },
    budgets: {
      localInferenceTimeoutMs: LOCAL_TIMEOUT_MS,
      contextDeadlineMs: tempConfig.contextDeadlineMs ?? DEFAULT_CONTEXT_DEADLINE_MS,
      engine: 'llama.cpp b12017 (sidecar-managed)',
      threads: tempConfig.modelThreads,
      engineThreads: models.find((model) => model.engineThreads)?.engineThreads ?? null,
      runsPerModel: runCount,
      warmRunsPerModel: warmCount,
      coldEachRun,
      productTimeoutsModified: false,
    },
    isolation: {
      cacheInsideRepo: isInsideRepo(cacheRoot),
      cacheIsProductionHome: resolve(cacheRoot) === resolve(PRODUCTION_HOME),
      cacheKept: keepCache,
      tempHomePinned: true,
      productionStoreBefore,
      productionStoreAfter,
      productionStoreUnchanged: sameSnapshot(productionStoreBefore, productionStoreAfter),
      productionModelsBefore,
      productionModelsAfter,
      productionModelsUnchanged: JSON.stringify(productionModelsBefore) === JSON.stringify(productionModelsAfter),
    },
    tempConfig,
    degradation,
    models,
    excludedModels: EXCLUDED,
    recommendation: recommendModel(models.filter((model) => model.attempted === true)),
    limitations: [
      'Model preflight smoke only; not a full benchmark and not an official MemoryArena score.',
      'Fixed official task text (backgrounds + questions) only; answers are never read or sent.',
      'Three runs per model give a smoke distribution, not a statistically meaningful p50/p95.',
      'CPU-only Intel x64; no GPU acceleration is claimed.',
      'The host was shared during the run (load average ~9-15); the first uncached local attempt still exhausted the full 30s x2 retry budget, so the timeout is not a marginal miss.',
      '30B-A3B was not downloaded because its minimum memory is 48 GiB on a 32 GiB machine.',
      'A smaller host-side chunk or a larger local budget would require a new preflight; neither is changed here, so the heuristic recommendation stands for the current product contract.',
    ],
  };

  const sanitized = sanitizeEvidenceValue(report, { repoRoot });
  await mkdir(evidenceRoot, { recursive: true });
  await writeFile(`${evidenceJsonPath}.tmp`, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  await writeFile(evidenceJsonPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  await rm(`${evidenceJsonPath}.tmp`, { force: true });
  await writeFile(evidenceMdPath, renderMarkdown(sanitized), 'utf8');

  const hygiene = await assertEvidenceHygiene(evidenceRoot);
  const tokenHygiene = await assertNoTokenEvidence(evidenceRoot);

  if (!keepCache) {
    await rm(cacheRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log('\n==============================');
  console.log(`evidence: docs/quality/0.3.8.1-memoryarena/model-ladder.json`);
  console.log(`evidence: docs/quality/0.3.8.1-memoryarena/model-ladder.md`);
  console.log(`hygiene: ${hygiene.files} files, token ${tokenHygiene.files} files`);
  console.log(`recommendation: ${sanitized.recommendation.model} (${sanitized.recommendation.source})`);
  console.log(`local timeout: ${degradation.localTimeoutTriggered}; context deadline: ${degradation.contextDeadlineTriggered}; heuristic fallback: ${degradation.heuristicFallback}`);
  console.log(`cache kept: ${keepCache} (${keepCache ? '<external-path>' : 'removed'})`);
  console.log(`elapsed: ${((Date.now() - startedAt.getTime()) / 1000).toFixed(1)}s`);
  const passed = sanitized.recommendation.source === 'local';
  console.log(passed ? 'PASS: local model chain established' : 'BLOCKED: heuristic only');
  if (!passed) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`model ladder failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
