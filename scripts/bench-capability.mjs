#!/usr/bin/env node
// C2 capability 性能基准编排入口（MEBULAR_BENCH=1）。
//
// 用法示例：
//   MEBULAR_BENCH=1 node scripts/bench-capability.mjs \
//     --profile fast --candidate HEAD --baseline ebd72b0a --gate --gate-mode fast
//   MEBULAR_BENCH=1 node scripts/bench-capability.mjs \
//     --profile full --candidate HEAD --baseline ebd72b0a --gate --gate-mode strict \
//     --output /tmp/capability-bench.json
// fast 默认 hard-gate scope = enqueue（10k items, no_sidecar+sidecar_idle, ≥200 samples,
// interleaved rounds≥2）为 Chief 批准的 fast-tier 范围修订；其他 workload 由 nightly full
// strict 覆盖，显式选入时仍须满足各自严格 10k/样本口径。hard-gate contract 任何偏离
// （rounds 不足、chainLength!=5、未授权 override）自动 diagnosticOnly/complete=false 且不能 PASS。
//   node scripts/bench-capability.mjs --self-test
//
// 方法（§6.1）：
// - baseline/candidate 各自独立构建（git worktree + 本地 node_modules 链接 + npm run build）；
// - 每个构建先 warmup（丢弃），随后 interleaved 轮次 A/B → B/A 交替，每次只跑一个 worker 进程；
// - 每轮每 workload 用 performance.now() 采样；最终取各轮 p95/p99 的中位数并保留全部样本；
// - 结果 JSON 默认写入临时目录（0600，不提交 docs/quality）/ 显式 --output 路径。

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import assert from 'node:assert/strict';
import os from 'node:os';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ALL_WORKLOADS,
  BENCH_SCHEMA,
  BUDGETS_SOURCE,
  FIRST_ROUND_CALIBRATION_ID,
  aggregateWorkloadRounds,
  budgetForWorkload,
  buildArtifactNotes,
  buildInterleavePlan,
  evaluateGate,
  legacyFixtureItemSpec,
  median,
  parseCliArgs,
  parseNonNegativeInt,
  parsePositiveInt,
  percentile,
  requiredAggregateKeys,
  validateHardGateContract,
  resolveBenchConfig,
  summarizeSamples,
} from './lib/capability-bench.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const WORKER_SCRIPT = join(HERE, 'bench-capability-worker.mjs');
const activeChildren = new Set();
let cancelledSignal = null;

function killChildTree(child, signal) {
  if (!child?.pid) return;
  // POSIX: worker/build spawn detached => 负 PID 杀整个进程组（含孙进程 sidecar/tsc）。
  // Windows 平台限制：无 detached 进程组信号语义，这里只能 child.kill 直接子进程，
  // 不宣称 Windows 能清理孙进程树（artifact environment.processTreeKill 如实记录）。
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}
const REQUIRED_BUILD_FILES = [
  'dist/index.js',
  'packages/mcp/src/serve.mjs',
  'packages/mcp/src/server.mjs',
  'packages/memory-runtime/dist/sidecar/index.js',
];

const BOOLEAN_OPTIONS = [
  'help',
  'self-test',
  'gate',
  'keep-worktrees',
  'single',
  'no-warmup',
  'no-sidecar-idle',
  'skip-resolve-probe',
];

const VALUE_OPTIONS = [
  'profile',
  'candidate',
  'baseline',
  'rounds',
  'pause-ms',
  'seed',
  'storage',
  'workloads',
  'output',
  'work-root',
  'node-modules',
  'worker-timeout-ms',
  'build-timeout-ms',
  'gate-mode',
  'calibration',
  'normalize-sizes',
  'normalize-dirs',
  'normalize-chain-length',
  'enqueue-items',
  'enqueue-samples',
  'enqueue-warmup',
  'replay-items',
  'replay-settle-limit',
  'replay-warmup',
  'ingest-batch-facts',
  'ingest-batch-size',
  'ingest-batch-sample-limit',
  'ingest-single-corpus',
  'ingest-single-samples',
  'ingest-warmup',
  'ingest-unique-batches',
  'fast-replay-settle-limit',
];

const USAGE = `用法:
  MEBULAR_BENCH=1 node scripts/bench-capability.mjs [options]

必填模式:
  --candidate <git-ref|build-dir>   候选构建（默认 HEAD）
  --baseline <git-ref|build-dir>    基线构建；省略则单构建模式（仅绝对门禁）
  --profile <smoke|fast|full>       档位（默认 full；fast 默认 hard-gate scope=enqueue 10k×200 samples，已由 Chief 批准；full=nightly 全 workload 10k/100k strict）
  --gate                            运行 §6.1 预算门禁（不通过/incomplete 退出码 1）；scopeComplete 仅代表声明 scope，fullTableComplete 仅 full strict 全表且 resolve 等全部实现时为 true；任何 hard-gate contract 偏离（rounds 不足/chainLength!=5/未授权 override）变为 diagnosticOnly/complete=false 且不能 PASS；单构建仅 diagnosticOnly
  --gate-mode <fast|strict>         fast 绝对预算×2 防抖；strict 严格表（默认按 profile）
  --calibration <id>                显式启用 Chief 批准的首轮机制校准（仅 id=${FIRST_ROUND_CALIBRATION_ID}；仅严格 scope 匹配的 calibrated scoped no-regression gate；默认不启用，原 §6.1 预算不变）
  --output <path>                   私有 JSON artifact 输出路径（默认临时目录，0600）
  --workloads <csv>                 normalize,enqueue,replay,ingest,resolve 子集
  --rounds <n>                      覆盖轮数
  --pause-ms <n>                    轮/进程间固定停顿（仅 bench 脚本）
  --seed <n>                        夹具随机种子
  --storage <sqlite|json>           capability 存储适配器（默认 sqlite）
  --work-root <dir>                 worktree 临时根目录（默认 os.tmpdir()）
  --node-modules <dir>              共享依赖目录（默认当前仓库 node_modules）
  --keep-worktrees                  排障保留临时 worktree
  --single                          单构建模式（等价省略 --baseline）
  --no-warmup                       跳过编排层 warmup 轮（worker 内仍保留极小 warmup）
  --self-test                       运行 harness 自检（含真实 BoundedOutbox 小夹具）
  --help                            显示帮助

本地采样/数据量覆盖（默认按 §6.1 档位；覆盖项会写入 artifact effectiveConfig）:
  --normalize-sizes <csv> --normalize-dirs <n> --normalize-chain-length <n>
  --enqueue-items <n> --enqueue-samples <n> --enqueue-warmup <n> --no-sidecar-idle
  --replay-items <n> --replay-settle-limit <n> --replay-warmup <n>
  --ingest-batch-facts <n> --ingest-batch-size <n> --ingest-batch-sample-limit <n>
  --ingest-single-corpus <csv> --ingest-single-samples <n> --ingest-warmup <n>
  --ingest-unique-batches <n> --fast-replay-settle-limit <n>
  --skip-resolve-probe

隐私/产物:
  * 结果 JSON 不包含 capability/host token；不写入 docs/quality；默认 0600 私有临时文件。
`;

function log(message) {
  process.stdout.write(`${message}\n`);
}

function sanitizeText(text, replacements = []) {
  let output = String(text ?? '');
  for (const [from, to] of replacements) {
    if (typeof from === 'string' && from.length > 0) output = output.split(from).join(to);
  }
  return output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
}

function runGit(args, { cwd = REPO_ROOT, allowFailure = false } = {}) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (allowFailure) return null;
    const stderr = error.stderr ? String(error.stderr).trim() : '';
    throw new Error(`git ${args.join(' ')} failed: ${stderr || error.message}`);
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function existsSync(path) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

async function linkSharedNodeModules(worktreeDir, sourceNodeModules) {
  const source = await realpath(sourceNodeModules);
  const targetRoot = join(worktreeDir, 'node_modules');
  await mkdir(targetRoot, { recursive: true, mode: 0o700 });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '@mebular') continue;
    await symlink(join(source, entry.name), join(targetRoot, entry.name));
  }
  const scopeDir = join(targetRoot, '@mebular');
  await mkdir(scopeDir, { recursive: true, mode: 0o700 });
  const rootPackage = JSON.parse(await readFile(join(worktreeDir, 'package.json'), 'utf8'));
  if (typeof rootPackage.name === 'string' && rootPackage.name.startsWith('@mebular/')) {
    const shortName = rootPackage.name.slice('@mebular/'.length);
    await symlink('../..', join(scopeDir, shortName));
  }
  const packagesDir = join(worktreeDir, 'packages');
  if (await exists(packagesDir)) {
    for (const entry of await readdir(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = join(packagesDir, entry.name, 'package.json');
      if (!await exists(pkgPath)) continue;
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
        if (typeof pkg.name === 'string' && pkg.name.startsWith('@mebular/')) {
          const shortName = pkg.name.slice('@mebular/'.length);
          const linkPath = join(scopeDir, shortName);
          if (!existsSync(linkPath)) {
            await symlink(join('..', '..', 'packages', entry.name), linkPath);
          }
        }
      } catch {
        // ignore malformed package.json in fixture
      }
    }
  }
}

function verifyBuildFiles(buildDir) {
  const missing = REQUIRED_BUILD_FILES.filter((rel) => !existsSync(join(buildDir, rel)));
  if (missing.length > 0) {
    throw new Error(`build at ${buildDir} missing ${missing.join(', ')}; run npm run build first`);
  }
}

async function runBuild(worktreeDir, timeoutMs) {
  const started = performance.now();
  await new Promise((resolvePromise, reject) => {
    const child = spawn('npm', ['run', 'build'], {
      cwd: worktreeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
      detached: process.platform !== 'win32',
    });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let escalation = null;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        killChildTree(child, 'SIGTERM');
        escalation = setTimeout(() => {
          killChildTree(child, 'SIGKILL');
        }, 3000);
        escalation.unref?.();
      }, timeoutMs)
      : null;
    timer?.unref?.();
    child.stdout.on('data', (chunk) => {
      stdout = `${stdout}${String(chunk)}`.slice(-20_000);
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-20_000);
    });
    child.once('error', (error) => {
      activeChildren.delete(child);
      if (timer) clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      reject(error);
    });
    child.once('close', (code, signal) => {
      activeChildren.delete(child);
      if (timer) clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      if (cancelledSignal) {
        reject(new Error(`build cancelled by ${cancelledSignal}`));
        return;
      }
      if (timedOut) {
        reject(new Error(`build timed out after ${timeoutMs}ms (signal ${signal ?? 'none'}): ${stderr.slice(-1000)}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`build failed (exit ${code}): ${sanitizeText(`${stdout}\n${stderr}`).slice(-3000)}`));
        return;
      }
      resolvePromise();
    });
  });
  return Math.round((performance.now() - started) * 10) / 10;
}

function buildTargetFromDir(input, label) {
  const dir = resolve(input);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
  verifyBuildFiles(dir);
  const commit = runGit(['rev-parse', 'HEAD'], { cwd: dir, allowFailure: true });
  return {
    label,
    input,
    source: 'existing-dir',
    commit: commit && /^[0-9a-f]{40}$/.test(commit) ? commit : null,
    buildDir: dir,
    buildMs: null,
    cleanup: async () => undefined,
  };
}

async function materializeTarget({
  input,
  label,
  workRoot,
  sourceNodeModules,
  keepWorktrees,
  buildTimeoutMs,
}) {
  if (input === undefined || input === null || input === '') throw new Error(`${label} target is empty`);
  const direct = buildTargetFromDir(input, label);
  if (direct) return direct;
  const commit = runGit(['rev-parse', '--verify', `${input}^{commit}`]);
  const shortSha = commit.slice(0, 8);
  await mkdir(workRoot, { recursive: true, mode: 0o700 });
  const worktreeDir = join(workRoot, `${label}-${shortSha}-${process.pid}-${randomUUID().slice(0, 6)}`);
  runGit(['worktree', 'add', '--detach', worktreeDir, commit], { cwd: REPO_ROOT });
  try {
    await linkSharedNodeModules(worktreeDir, sourceNodeModules);
    const buildMs = await runBuild(worktreeDir, buildTimeoutMs);
    verifyBuildFiles(worktreeDir);
    return {
      label,
      input: String(input),
      source: 'git-worktree',
      commit,
      shortSha,
      buildDir: worktreeDir,
      buildMs,
      async cleanup() {
        if (keepWorktrees) return;
        try {
          runGit(['worktree', 'remove', '--force', worktreeDir], { cwd: REPO_ROOT });
        } catch {
          await rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined);
          runGit(['worktree', 'prune'], { cwd: REPO_ROOT, allowFailure: true });
        }
      },
    };
  } catch (error) {
    try {
      runGit(['worktree', 'remove', '--force', worktreeDir], { cwd: REPO_ROOT });
    } catch {
      await rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined);
      runGit(['worktree', 'prune'], { cwd: REPO_ROOT, allowFailure: true });
    }
    throw error;
  }
}

function cleanWorkerEnv() {
  const env = { ...process.env };
  for (const key of [
    'MEBULAR_CAPABILITY_TOKEN',
    'MEBULAR_CLOUD_ROOT',
    'MEBULAR_MEMORY_RUNTIME_BIN',
    'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL',
    'MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1',
    'MEBULAR_OAUTH_ADMIN_SECRET',
    'MEBULAR_OAUTH_REGISTER_SECRET',
  ]) {
    delete env[key];
  }
  env.NODE_OPTIONS = '--max-old-space-size=4096';
  env.MEBULAR_BENCH = '1';
  return env;
}

async function runWorker({
  buildTarget,
  config,
  runDir,
  label,
  timeoutMs = 0,
}) {
  if (cancelledSignal) throw new Error(`bench cancelled by ${cancelledSignal} before worker ${label}`);
  const resultPath = join(runDir, `worker-${label}-${randomUUID().slice(0, 8)}.json`);
  const requestPath = join(runDir, `request-${label}-${randomUUID().slice(0, 8)}.json`);
  const workerTempRoot = join(runDir, `tmp-${label}-${randomUUID().slice(0, 6)}`);
  await mkdir(workerTempRoot, { recursive: true, mode: 0o700 });
  const startedAtMs = Date.now();
  const request = {
    buildDir: buildTarget.buildDir,
    buildMeta: {
      commit: buildTarget.commit,
      label: buildTarget.label,
    },
    config: {
      profile: config.profile,
      seed: config.seed,
      storageAdapter: config.storageAdapter,
      workloads: config.workloads,
      normalize: config.normalize,
      enqueue: config.enqueue,
      replay: config.replay,
      ingest: config.ingest,
      resolve: config.resolve,
    },
    tempRoot: workerTempRoot,
    timeoutMs,
    deadlineAt: timeoutMs > 0 ? startedAtMs + timeoutMs : null,
    resultPath,
  };
  await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
  const started = performance.now();
  const outcome = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [WORKER_SCRIPT, '--request', requestPath], {
      cwd: REPO_ROOT,
      env: cleanWorkerEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let stderrLineBuffer = '';
    let timedOut = false;
    let escalation = null;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        process.stderr.write(`[bench:${label}] worker timeout ${timeoutMs}ms reached; killing process group (SIGTERM then SIGKILL)\n`);
        killChildTree(child, 'SIGTERM');
        escalation = setTimeout(() => {
          killChildTree(child, 'SIGKILL');
        }, 5000);
        escalation.unref?.();
      }, timeoutMs)
      : null;
    timer?.unref?.();
    child.stdout.on('data', (chunk) => {
      stdout = `${stdout}${String(chunk)}`.slice(-20_000);
    });
    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderr = `${stderr}${text}`.slice(-30_000);
      stderrLineBuffer += text;
      let newline = stderrLineBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stderrLineBuffer.slice(0, newline);
        stderrLineBuffer = stderrLineBuffer.slice(newline + 1);
        if (line.startsWith('[worker]')) process.stderr.write(`[bench:${label}] ${line}\n`);
        newline = stderrLineBuffer.indexOf('\n');
      }
    });
    child.once('error', (error) => {
      activeChildren.delete(child);
      if (timer) clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      reject(error);
    });
    child.once('close', (code, signal) => {
      activeChildren.delete(child);
      if (timer) clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      if (stderrLineBuffer.startsWith('[worker]')) {
        process.stderr.write(`[bench:${label}] ${stderrLineBuffer}\n`);
      }
      resolvePromise({ code, signal, stdout, stderr, timedOut });
    });
  });
  const elapsedWallMs = Math.round((performance.now() - started) * 1000) / 1000;
  if (cancelledSignal) {
    throw new Error(`bench cancelled by ${cancelledSignal} during worker ${label}`);
  }
  if (outcome.timedOut) {
    throw new Error(`worker ${label} timed out after ${timeoutMs}ms: ${sanitizeText(outcome.stderr).slice(-1200)}`);
  }
  if (outcome.code !== 0) {
    throw new Error(`worker ${label} failed (exit ${outcome.code ?? 'null'} signal ${outcome.signal ?? 'none'}): ${sanitizeText(outcome.stderr).slice(-2000)}`);
  }
  let result;
  try {
    result = JSON.parse(await readFile(resultPath, 'utf8'));
  } catch (error) {
    throw new Error(`worker ${label} produced no valid result: ${error.message}; stderr=${sanitizeText(outcome.stderr).slice(-1000)}`);
  }
  return {
    result,
    elapsedWallMs,
    stdoutTail: outcome.stdout.slice(-1000),
    stderrTail: outcome.stderr.slice(-1000),
  };
}

async function measureFsyncLatencyMs() {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-bench-fsync-'));
  const file = join(dir, 'probe');
  const samples = [];
  try {
    const handle = await open(file, 'w', 0o600);
    try {
      for (let index = 0; index < 5; index += 1) {
        await handle.write(Buffer.alloc(4096, index));
        const started = performance.now();
        await handle.sync();
        samples.push(performance.now() - started);
      }
    } finally {
      await handle.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return Math.round(median(samples) * 1000) / 1000;
}

async function collectEnvironmentInfo() {
  const cpus = os.cpus();
  let fsInfo = null;
  try {
    const fs = await import('node:fs');
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(tmpdir());
      fsInfo = {
        tmpType: stats.type,
        blockSize: stats.bsize,
        totalBytes: Number(stats.blocks) * Number(stats.bsize),
        freeBytes: Number(stats.bavail) * Number(stats.bsize),
      };
    }
  } catch {
    fsInfo = null;
  }
  return {
    nodeVersion: process.version,
    nodeOptions: '--max-old-space-size=4096',
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model?.trim() ?? 'unknown',
    cpuCount: cpus.length,
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    uptimeSec: Math.round(os.uptime()),
    loadavgAtStart: os.loadavg(),
    tmpDirFs: fsInfo,
    fsyncLatencyMsMedian: await measureFsyncLatencyMs(),
  };
}

function roleBuildMeta(target) {
  return {
    input: target.input,
    commit: target.commit,
    shortCommit: target.commit ? target.commit.slice(0, 8) : null,
    source: target.source,
    buildMs: target.buildMs,
  };
}

function summarizeAggregate(aggregate) {
  const output = {};
  for (const key of Object.keys(aggregate ?? {}).sort()) {
    const entry = aggregate[key];
    output[key] = {
      status: entry.status,
      sampleCount: entry.sampleCount,
      medianP50: entry.medianP50,
      medianP95: entry.medianP95,
      medianP99: entry.medianP99,
      pooledStats: entry.pooledStats,
      rssPeakDeltaBytes: entry.rssPeakDeltaBytes,
      lock: entry.lock,
      errors: entry.errors,
      lastMeta: entry.lastMeta,
    };
  }
  return output;
}

function defaultOutputPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(tmpdir(), 'mebular-capability-bench', `capability-bench-${stamp}-${process.pid}.json`);
}

function assertOutputAllowed(outputPath, { profileName, singleBuild, gateMode, gateRequested } = {}) {
  const resolved = resolve(outputPath);
  const rel = relative(REPO_ROOT, resolved);
  if (!rel.startsWith('..') && !rel.startsWith('/') && (rel.startsWith('docs/quality') || rel === 'docs')) {
    throw new Error('refusing to write benchmark artifact under docs/quality (private artifact required)');
  }
  const base = resolved.split(/[\\/]/).pop() ?? '';
  const claimsStrict = /(?:^|[-_.])strict(?:[-_.]|$)/i.test(base);
  // -strict 文件名仅允许真正的 full strict interleaved gated run；纯测量 run（无 --gate）、
  // fast/single-build/scoped diagnostic 均不得使用误导性 -strict 命名。
  const validStrictClaim = gateRequested === true && singleBuild !== true && profileName === 'full' && gateMode === 'strict';
  if (claimsStrict && !validStrictClaim) {
    throw new Error('refusing misleading "-strict" artifact filename unless full strict interleaved gated run (need --gate --gate-mode strict --baseline); use explicit diagnostic/scope name');
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// self-test（纯函数 + 真实 BoundedOutbox 小夹具；无 sleep 断言）

async function selfTest() {
  const passed = [];
  const check = (name, fn) => {
    fn();
    passed.push(name);
  };
  await (async () => {
    check('percentile/summarize', () => {
      assert.equal(percentile([4, 1, 3, 2, 5], 0.5), 3);
      assert.equal(percentile([4, 1, 3, 2, 5], 0.95), 5);
      assert.equal(percentile([4, 1, 3, 2, 5], 0.99), 5);
      const stats = summarizeSamples([1, 2, 3, 4, 5]);
      assert.deepEqual(stats, {
        count: 5, min: 1, mean: 3, p50: 3, p95: 5, p99: 5, max: 5, totalMs: 15,
      });
      assert.equal(median([1, 5, 3]), 3);
      assert.equal(median([1, 2, 3, 4]), 2.5);
      assert.equal(percentile([], 0.5), 0);
    });

    const plan = buildInterleavePlan(4, { baseline: 'a', candidate: 'b' });
    check('interleave A/B B/A', () => {
      assert.deepEqual(plan.map((entry) => entry.order), [
        ['baseline', 'candidate'],
        ['candidate', 'baseline'],
        ['baseline', 'candidate'],
        ['candidate', 'baseline'],
      ]);
      assert.deepEqual(buildInterleavePlan(2), [
        { round: 0, order: ['candidate'] },
        { round: 1, order: ['candidate'] },
      ]);
    });

    check('legacy fixture deterministic + chain', () => {
      const now = 1_700_000_000_000;
      const first = legacyFixtureItemSpec(10, 0, 7, now);
      const second = legacyFixtureItemSpec(10, 0, 7, now);
      assert.deepEqual(first, second);
      assert.equal(first.item.id, 'ob_leg_0_0');
      assert.equal(first.dir, 'dead');
      assert.equal(first.item.splitDepth, undefined);
      const child = legacyFixtureItemSpec(10, 1, 7, now);
      assert.equal(child.dir, 'replaced');
      assert.equal(child.item.meta.replacementOf, 'ob_leg_0_0');
      assert.equal(child.item.replacedBy, 'ob_leg_0_2');
      const leaf = legacyFixtureItemSpec(10, 4, 7, now);
      assert.equal(leaf.dir, 'active');
      assert.equal(leaf.item.state, 'active');
      assert.equal(leaf.item.parentId, 'ob_leg_0_3');
      assert.throws(() => legacyFixtureItemSpec(11, 0, 7, now));
      const differentSeed = legacyFixtureItemSpec(10, 0, 8, now);
      assert.notEqual(differentSeed.item.body.seed, first.item.body.seed);
      const longChain = Array.from({ length: 20 }, (_, index) => legacyFixtureItemSpec(20, index, 7, now, 20));
      const rotations = longChain.filter(({ item }, index) => index > 0 && item.meta?.replacementOf === undefined).length;
      assert.equal(rotations, 4);
      assert.equal(longChain[19].dir, 'active');
      assert.throws(() => legacyFixtureItemSpec(21, 0, 7, now, 20));
    });

    check('profiles and budgets', () => {
      const fast = resolveBenchConfig({ profileName: 'fast' });
      assert.equal(fast.rounds, 2);
      assert.deepEqual(fast.workloads, ['enqueue']);
      assert.deepEqual(fast.normalize.sizes, [10000]);
      assert.equal(fast.normalize.chainLength, 5);
      assert.equal(fast.replay.settleLimit, 200);
      assert.ok(fast.workerTimeoutMs > 0);
      assert.equal(fast.enqueue.samples, 200);
      assert.deepEqual(fast.ingest.singleCorpora, [{ facts: 10000, samples: 200 }]);
      const full = resolveBenchConfig({ profileName: 'full' });
      assert.equal(full.rounds, 7);
      assert.deepEqual(full.normalize.sizes, [10000, 100000]);
      assert.equal(full.enqueue.samples, 1000);
      assert.deepEqual(full.replay.items, 10000);
      assert.equal(full.replay.settleLimit, 0);
      assert.equal(full.normalize.chainLength, 5);
      assert.deepEqual(full.ingest.singleCorpora.map((entry) => entry.facts), [10000, 100000]);
      assert.equal(budgetForWorkload('normalize.10000').minSamples, 7);
      assert.equal(budgetForWorkload('normalize.100000').minSamples, 7);
      assert.equal(budgetForWorkload('resolve.rebuild.100000').minSamples, 7);
      assert.equal(budgetForWorkload('normalize.10000').p95Ms, 1500);
      assert.equal(budgetForWorkload('normalize.100000').p99Ms, 30000);
      assert.equal(budgetForWorkload('enqueue.no_sidecar.10000').p95Ms, 25);
      assert.equal(budgetForWorkload('replay.settle.10000').p95Ms, 80);
      assert.equal(budgetForWorkload('ingest.single.10000').p95Ms, 1000);
      assert.equal(budgetForWorkload('ingest.single.100000').p95Ms, 1000);
      assert.equal(budgetForWorkload('ingest.batch50.10000'), null);
      assert.equal(budgetForWorkload('enqueue.no_sidecar.50'), null);
      assert.equal(budgetForWorkload('resolve.batch64.10000').p95Ms, 60);
      assert.equal(budgetForWorkload('resolve.batch64.100000').p95Ms, 150);
      assert.equal(budgetForWorkload('resolve.rebuild.100000').p95Ms, 3000);
    });

    check('explicit first-round calibration scope/original-vs-effective', () => {
      const cfg = resolveBenchConfig({
        profileName: 'fast',
        workloads: 'normalize,enqueue',
        overrides: { 'normalize-dirs': '4' },
      });
      const row = (p95, p99, count) => ({
        status: 'ok',
        sampleCount: count,
        medianP50: p95 * 0.5,
        medianP95: p95,
        medianP99: p99,
        rssPeakDeltaBytes: 0,
        lock: {},
      });
      const candidate = {
        'enqueue.no_sidecar.10000': row(2000, 2100, 400),
        'enqueue.sidecar_idle.10000': row(2200, 2300, 400),
        'normalize.10000': row(15000, 15500, 8),
      };
      const baseline = JSON.parse(JSON.stringify(candidate));
      const context = {
        candidateAggregate: candidate,
        baselineAggregate: baseline,
        gateMode: 'fast',
        requiredKeys: requiredAggregateKeys({ profile: 'fast', workloads: cfg.workloads }),
        profile: 'fast',
        contractViolations: [],
        config: cfg,
        baselineCommit: 'ebd72b0a0b5b0e2de14913c828d42878eaf9330e',
        environment: { platform: 'linux', arch: 'x64' },
      };
      const original = evaluateGate(context);
      assert.equal(original.verdict, 'fail');
      assert.equal(original.budgetCalibration.requested, false);
      assert.equal(original.budgetCalibration.applied, false);
      const calibrated = evaluateGate({ ...context, calibrationId: FIRST_ROUND_CALIBRATION_ID });
      assert.equal(calibrated.verdict, 'pass');
      assert.equal(calibrated.scope.scopeKind, 'calibrated_scoped_no_regression_fast_subset');
      assert.equal(calibrated.budgetCalibration.applied, true);
      assert.equal(calibrated.originalBudgetsPassed, false);
      assert.equal(calibrated.originalAbsoluteBudgetsPassed, false);
      assert.equal(calibrated.originalBudgetGatePassed, false);
      assert.equal(calibrated.originalGate.verdict, 'fail');
      assert.equal(calibrated.fullTableComplete, false);
      assert.equal(calibrated.claims.calibratedScopedNoRegressionPass, true);
      assert.equal(calibrated.claims.originalBudgetsPassed, false);
      assert.equal(calibrated.claims.originalBudgetGatePassed, false);
      assert.ok(calibrated.claims.statement.includes('original §6.1 budget gate NOT passed'));
      const enqueueRow = calibrated.results.find((entry) => entry.workloadKey === 'enqueue.no_sidecar.10000');
      assert.equal(enqueueRow.originalBudgetP95Ms, 25);
      assert.equal(enqueueRow.calibratedBudgetP95Ms, 2800);
      assert.equal(enqueueRow.effectiveBudgetP95Ms, 5600);
      const normalizeRow = calibrated.results.find((entry) => entry.workloadKey === 'normalize.10000');
      assert.equal(normalizeRow.originalBudgetP95Ms, 1500);
      assert.equal(normalizeRow.calibratedBudgetP95Ms, 20000);
      assert.equal(normalizeRow.effectiveBudgetP95Ms, 40000);
      const wrongPlatform = evaluateGate({
        ...context,
        calibrationId: FIRST_ROUND_CALIBRATION_ID,
        environment: { platform: 'darwin', arch: 'x64' },
      });
      assert.equal(wrongPlatform.verdict, 'fail');
      assert.ok(wrongPlatform.failures.some((entry) => entry.workloadKey === 'budgetCalibration'));
      const wrongBaseline = evaluateGate({
        ...context,
        calibrationId: FIRST_ROUND_CALIBRATION_ID,
        baselineCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      });
      assert.equal(wrongBaseline.verdict, 'fail');
      const wrongMode = evaluateGate({ ...context, calibrationId: FIRST_ROUND_CALIBRATION_ID, gateMode: 'strict' });
      assert.equal(wrongMode.verdict, 'fail');
      const wrongStorage = evaluateGate({
        ...context,
        calibrationId: FIRST_ROUND_CALIBRATION_ID,
        config: { ...cfg, storageAdapter: 'json' },
      });
      assert.equal(wrongStorage.verdict, 'fail');
      assert.ok(wrongStorage.failures.some((entry) => entry.reasons.includes('calibration_not_applicable:storage_adapter_mismatch:json')));
      const samePrefix = evaluateGate({
        ...context,
        calibrationId: FIRST_ROUND_CALIBRATION_ID,
        baselineCommit: `${'ebd72b0a'}${'f'.repeat(32)}`,
      });
      assert.equal(samePrefix.verdict, 'fail');
      assert.ok(samePrefix.failures.some((entry) => entry.workloadKey === 'budgetCalibration'));
      const shortBaseline = evaluateGate({
        ...context,
        calibrationId: FIRST_ROUND_CALIBRATION_ID,
        baselineCommit: 'ebd72b0a',
      });
      assert.equal(shortBaseline.verdict, 'fail');
      const allPass = evaluateGate({
        ...context,
        calibrationId: FIRST_ROUND_CALIBRATION_ID,
        candidateAggregate: {
          'enqueue.no_sidecar.10000': row(30, 40, 400),
          'enqueue.sidecar_idle.10000': row(30, 40, 400),
          'normalize.10000': row(500, 600, 8),
        },
        baselineAggregate: {
          'enqueue.no_sidecar.10000': row(30, 40, 400),
          'enqueue.sidecar_idle.10000': row(30, 40, 400),
          'normalize.10000': row(500, 600, 8),
        },
      });
      assert.equal(allPass.verdict, 'pass');
      assert.equal(allPass.originalAbsoluteBudgetsPassed, true);
      assert.equal(allPass.originalBudgetGatePassed, true);
      assert.equal(allPass.originalBudgetsPassed, true);
      assert.ok(allPass.claims.statement.includes('original §6.1 budget gate PASS'));
      assert.ok(!allPass.claims.statement.includes('NOT passed'));
    });

    check('gate absolute/relative/samples/fast slack/linearity', () => {
      const mk = (p95, p99, count = 200) => ({
        'enqueue.no_sidecar.10000': {
          status: 'ok',
          sampleCount: count,
          medianP50: p95 * 0.5,
          medianP95: p95,
          medianP99: p99,
          rssPeakDeltaBytes: 0,
        },
      });
      const base = mk(10, 20);
      const pass = evaluateGate({ candidateAggregate: mk(10, 20), baselineAggregate: base });
      assert.equal(pass.verdict, 'pass');
      const absoluteFail = evaluateGate({ candidateAggregate: mk(30, 70), baselineAggregate: base });
      assert.equal(absoluteFail.verdict, 'fail');
      const relativeFail = evaluateGate({ candidateAggregate: mk(12, 24), baselineAggregate: base });
      assert.equal(relativeFail.verdict, 'fail');
      const insufficient = evaluateGate({ candidateAggregate: mk(10, 20, 199), baselineAggregate: base });
      assert.equal(insufficient.verdict, 'fail');
      // fast 绝对宽限 2×：p95=40<=50, p99=100<=120，但相对 p95 4x 超 1.15
      const fastFail = evaluateGate({ candidateAggregate: mk(40, 100), baselineAggregate: base, gateMode: 'fast' });
      assert.equal(fastFail.verdict, 'fail');
      assert.ok(fastFail.failures.some((entry) => entry.reasons.some((r) => r.startsWith('relative_p95_exceeded'))));
      // strict 下 p95=30 >25 绝对直接失败
      const strictFail = evaluateGate({ candidateAggregate: mk(30, 70), baselineAggregate: null, mode: 'single-build' });
      assert.equal(strictFail.verdict, 'fail');
      // 单构建模式：相对未评估，但绝对通过
      const singlePass = evaluateGate({ candidateAggregate: mk(10, 20), baselineAggregate: null, mode: 'single-build' });
      assert.equal(singlePass.verdict, 'diagnostic');
      // normalize 线性比 + heavy ≥7 样本下限
      const normBase = {
        'normalize.10000': { status: 'ok', sampleCount: 7, medianP50: 100, medianP95: 100, medianP99: 105, rssPeakDeltaBytes: 0 },
        'normalize.100000': { status: 'ok', sampleCount: 7, medianP50: 2000, medianP95: 2000, medianP99: 2100, rssPeakDeltaBytes: 0 },
      };
      const linearityFail = evaluateGate({
        candidateAggregate: normBase, baselineAggregate: normBase,
        requiredKeys: ['normalize.10000', 'normalize.100000'], profile: 'full',
      });
      assert.equal(linearityFail.verdict, 'fail');
      assert.ok(linearityFail.failures.some((entry) => entry.budgetKey === 'normalize.linearity'));
      const normTooFew = {
        'normalize.10000': { ...normBase['normalize.10000'], sampleCount: 1 },
      };
      const heavyGate = evaluateGate({
        candidateAggregate: normTooFew, baselineAggregate: null, mode: 'single-build',
        requiredKeys: ['normalize.10000'], profile: 'fast',
      });
      assert.ok(heavyGate.failures.some((entry) => entry.reasons.includes('insufficient_samples:1<7')));
      // resolve placeholder -> incomplete for pre-C2, never PASS
      const resolveGate = evaluateGate({
        candidateAggregate: { 'resolve.probe': { status: 'not_implemented', sampleCount: 0 } },
        requiredKeys: ['resolve.probe'],
        profile: 'full',
      });
      assert.equal(resolveGate.verdict, 'incomplete');
      assert.equal(resolveGate.complete, false);
      assert.equal(resolveGate.results[0].verdict, 'not_applicable_for_pre_c2');
      // missing required subcase fails
      const missingSubcase = evaluateGate({
        candidateAggregate: mk(10, 20),
        baselineAggregate: mk(10, 20),
        requiredKeys: ['enqueue.no_sidecar.10000', 'enqueue.sidecar_idle.10000'],
        profile: 'fast',
      });
      assert.equal(missingSubcase.verdict, 'fail');
      assert.ok(missingSubcase.failures.some((entry) => entry.reasons.includes('missing_required_workload:enqueue.sidecar_idle.10000')));
      // fast 模式样本下限同样是 200
      const fastInsufficient = evaluateGate({
        candidateAggregate: mk(10, 20, 20),
        baselineAggregate: mk(10, 20, 20),
        gateMode: 'fast',
        requiredKeys: ['enqueue.no_sidecar.10000'],
      });
      assert.equal(fastInsufficient.verdict, 'fail');
      assert.ok(fastInsufficient.failures[0].reasons.includes('insufficient_samples:20<200'));
    });

    check('aggregate median of round p95', () => {
      const entries = [1, 2, 3].map((round) => ({
        status: 'ok',
        samples: [round, round + 1, round + 2],
        stats: summarizeSamples([round, round + 1, round + 2]),
        meta: { round },
        rss: { peakBytes: round * 100, deltaBytes: round * 10 },
        lock: { waitMs: round, conflicts: 0, blocked: 0 },
        errors: [],
      }));
      const aggregate = aggregateWorkloadRounds(entries);
      assert.equal(aggregate.rounds, 3);
      assert.equal(aggregate.status, 'ok');
      assert.equal(aggregate.sampleCount, 9);
      assert.equal(aggregate.medianP95, median(entries.map((entry) => entry.stats.p95)));
      assert.equal(aggregate.medianP99, median(entries.map((entry) => entry.stats.p99)));
    });
  })();

  // 真实小夹具自检（不使用 mock）：真实 FS + BoundedOutbox.normalizeLineages/enqueue。
  const buildPath = join(REPO_ROOT, 'packages/memory-runtime/dist/sidecar/local-layer.js');
  if (!existsSync(buildPath)) {
    throw new Error('self-test needs built dist; run npm run build first');
  }
  const { BoundedOutbox } = await import(pathToFileURL(buildPath).href);
  const tempRoot = await mkdtemp(join(tmpdir(), 'mebular-bench-selftest-'));
  try {
    const now = Date.now();
    const outboxDir = join(tempRoot, 'normalize', 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true });
    const dirs = { active: outboxDir, dead: join(outboxDir, 'dead'), replaced: join(outboxDir, 'replaced') };
    for (let index = 0; index < 10; index += 1) {
      const spec = legacyFixtureItemSpec(10, index, 3, now);
      await writeFile(join(dirs[spec.dir], `${spec.item.id}.json`), JSON.stringify(spec.item), { mode: 0o600 });
    }
    const outbox = new BoundedOutbox({
      root: outboxDir,
      deadRoot: join(outboxDir, 'dead'),
      maxItems: 64,
      maxBytes: 64 * 1024 * 1024,
    });
    const report = await outbox.normalizeLineages({ now: now + 100 });
    assert.deepEqual({ normalized: report.normalized, blocked: report.blocked, errors: report.errors }, {
      normalized: 10, blocked: 0, errors: [],
    });
    const leaf = await outbox.get('ob_leg_1_4');
    assert.equal(leaf?.splitDepth, 2);
    assert.equal(leaf?.generation, 2);
    const enqDir = join(tempRoot, 'enqueue', 'outbox');
    await mkdir(join(enqDir, 'dead'), { recursive: true });
    const enqBox = new BoundedOutbox({
      root: enqDir,
      deadRoot: join(enqDir, 'dead'),
      maxItems: 64,
      maxBytes: 64 * 1024 * 1024,
    });
    const enqueued = await enqBox.enqueue({
      id: 'ob_selftest',
      requestId: 'req_selftest',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now,
      expiresAt: now + 60_000,
    });
    assert.equal(enqueued.item.id, 'ob_selftest');
    assert.equal(enqueued.duplicate, false);
    passed.push('real BoundedOutbox normalize(10)+enqueue');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }

  for (const name of passed) log(`[self-test] PASS ${name}`);
  log(`[self-test] ${passed.length} checks passed`);
}

// ---------------------------------------------------------------------------

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    log(USAGE);
    return;
  }
  const opts = parseCliArgs(rawArgs, { booleans: BOOLEAN_OPTIONS });
  for (const key of Object.keys(opts)) {
    if (!BOOLEAN_OPTIONS.includes(key) && !VALUE_OPTIONS.includes(key)) {
      throw new Error(`unknown option --${key}`);
    }
  }
  if (opts['self-test']) {
    await selfTest();
    return;
  }
  if (process.env.MEBULAR_BENCH !== '1') {
    throw new Error('MEBULAR_BENCH=1 is required (manual/nightly entry); use --self-test for harness self-check');
  }

  const profileName = opts.profile ?? 'full';
  const config = resolveBenchConfig({
    profileName,
    workloads: opts.workloads,
    overrides: { ...opts, seed: opts.seed ?? 20261215 },
  });
  if (opts['no-warmup']) config.orchestratorWarmup = false;
  const singleBuild = Boolean(opts.single) || !opts.baseline;
  const candidateInput = opts.candidate ?? 'HEAD';
  const baselineInput = singleBuild ? null : opts.baseline;
  const gateRequested = opts.gate === true;
  const gateMode = opts['gate-mode'] ?? (profileName === 'fast' ? 'fast' : 'strict');
  const calibrationId = opts.calibration ?? null;
  if (!['fast', 'strict'].includes(gateMode)) throw new Error('--gate-mode must be fast or strict');
  if (profileName === 'full' && gateMode === 'fast') {
    throw new Error('full nightly gate cannot use --gate-mode fast (fast slack ×2 is PR-fast only)');
  }
  const contractViolations = gateRequested && !singleBuild
    ? validateHardGateContract({ profile: profileName, config, opts })
    : (gateRequested && singleBuild ? [] : []);
  const workerTimeoutMs = parseNonNegativeInt('worker-timeout-ms', opts['worker-timeout-ms'], config.workerTimeoutMs ?? 0);
  config.workerTimeoutMs = workerTimeoutMs;
  const buildTimeoutMs = parsePositiveInt('build-timeout-ms', opts['build-timeout-ms'], 600_000);
  const keepWorktrees = opts['keep-worktrees'] === true;
  const sourceNodeModules = resolve(opts['node-modules'] ?? join(REPO_ROOT, 'node_modules'));
  if (!existsSync(sourceNodeModules)) {
    throw new Error('node_modules missing; run npm ci before benchmarking (or pass --node-modules)');
  }
  const workRoot = resolve(opts['work-root'] ?? join(tmpdir(), 'mebular-capability-bench-worktrees'));
  const outputPath = assertOutputAllowed(opts.output ? resolve(opts.output) : defaultOutputPath(), {
    profileName,
    singleBuild,
    gateMode,
    gateRequested,
  });
  const runDir = await mkdtemp(join(tmpdir(), 'mebular-capability-bench-run-'));
  const startedAt = new Date().toISOString();
  const envInfo = await collectEnvironmentInfo();
  const cleanupTargets = [];
  const onSignal = (signal) => {
    if (cancelledSignal) return;
    cancelledSignal = signal;
    process.stderr.write(`[bench] received ${signal}; killing active child process groups and cleaning up...\n`);
    for (const child of activeChildren) killChildTree(child, 'SIGTERM');
    const escalation = setTimeout(() => {
      for (const child of activeChildren) killChildTree(child, 'SIGKILL');
    }, 5000);
    escalation.unref?.();
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  const throwIfCancelled = (stage) => {
    if (cancelledSignal) throw new Error(`bench cancelled by ${cancelledSignal} (${stage})`);
  };

  try {
    // 1) 构建 materialize / 复用同一 commit
    const materializedByCommit = new Map();
    const targets = {};
    const ensureTarget = async (role, input) => {
      throwIfCancelled(`before-build:${role}`);
      const direct = buildTargetFromDir(input, role);
      if (direct) return direct;
      const commit = runGit(['rev-parse', '--verify', `${input}^{commit}`]);
      if (materializedByCommit.has(commit)) {
        const existing = materializedByCommit.get(commit);
        return {
          ...existing,
          label: role,
          input: String(input),
          reusedFrom: existing.label,
        };
      }
      const target = await materializeTarget({
        input,
        label: role,
        workRoot,
        sourceNodeModules,
        keepWorktrees,
        buildTimeoutMs,
      });
      cleanupTargets.push(target);
      materializedByCommit.set(commit, target);
      return target;
    };

    log(`[bench] profile=${config.profile} mode=${singleBuild ? 'single-build' : 'interleaved'} rounds=${config.rounds} workloads=${config.workloads.join(',')} workerTimeoutMs=${workerTimeoutMs}`);
    log(`[bench] env node=${envInfo.nodeVersion} platform=${envInfo.platform}/${envInfo.arch} cpu=${envInfo.cpuModel} loadavg=${envInfo.loadavgAtStart.map((v) => v.toFixed(2)).join('/')} fsyncMedian=${envInfo.fsyncLatencyMsMedian}ms`);
    if (baselineInput) {
      targets.baseline = await ensureTarget('baseline', baselineInput);
      log(`[bench] baseline ${baselineInput} -> ${targets.baseline.commit?.slice(0, 8) ?? '(dir)'} build=${targets.baseline.buildMs ?? 0}ms${targets.baseline.reusedFrom ? ` (reused ${targets.baseline.reusedFrom})` : ''}`);
    }
    targets.candidate = await ensureTarget('candidate', candidateInput);
    log(`[bench] candidate ${candidateInput} -> ${targets.candidate.commit?.slice(0, 8) ?? '(dir)'} build=${targets.candidate.buildMs ?? 0}ms${targets.candidate.reusedFrom ? ` (reused ${targets.candidate.reusedFrom})` : ''}`);

    const roles = singleBuild ? ['candidate'] : ['baseline', 'candidate'];

    // 2) warmup（丢弃；orchestrator 级小档位完整路径）
    const warmup = { discarded: true, enabled: Boolean(config.orchestratorWarmup), baseline: null, candidate: null };
    if (config.orchestratorWarmup) {
      const warmupConfig = resolveBenchConfig({
        profileName: 'smoke',
        workloads: config.workloads.join(','),
        overrides: { seed: opts.seed ?? 20261215, storage: config.storageAdapter },
      });
      const warmupTimeoutMs = workerTimeoutMs > 0 ? Math.min(workerTimeoutMs, 300_000) : 300_000;
      for (const role of roles) {
        throwIfCancelled(`before-warmup:${role}`);
        const target = targets[role];
        const loadBefore = os.loadavg();
        const warm = await runWorker({
          buildTarget: target,
          config: warmupConfig,
          runDir,
          label: `warmup-${role}`,
          timeoutMs: warmupTimeoutMs,
        });
        const loadAfter = os.loadavg();
        warmup[role] = {
          wallMs: warm.elapsedWallMs,
          workerWallMs: warm.result.workerWallMs,
          loadavgBefore: loadBefore,
          loadavgAfter: loadAfter,
          workloads: Object.fromEntries(Object.entries(warm.result.workloads).map(([key, value]) => [key, {
            status: value.status,
            sampleCount: value.stats?.count ?? 0,
            errors: value.errors,
          }])),
        };
        log(`[bench] warmup ${role} ${warm.elapsedWallMs}ms loadavg=${loadAfter.map((v) => v.toFixed(2)).join('/')}`);
      }
    } else {
      log('[bench] warmup skipped at orchestrator level (worker built-in small warmups still run)');
    }

    // 3) interleaved rounds
    const plan = buildInterleavePlan(config.rounds, singleBuild ? {} : { baseline: 'baseline', candidate: 'candidate' });
    const rounds = [];
    let pausePending = false;
    for (const roundPlan of plan) {
      for (let orderIndex = 0; orderIndex < roundPlan.order.length; orderIndex += 1) {
        throwIfCancelled(`before-round-${roundPlan.round}:${orderIndex}`);
        const role = roundPlan.order[orderIndex];
        const target = targets[role];
        if (pausePending && config.pauseMs > 0) {
          await new Promise((resolvePromise) => {
            setTimeout(resolvePromise, config.pauseMs);
          });
        }
        pausePending = true;
        const loadBefore = os.loadavg();
        const worker = await runWorker({
          buildTarget: target,
          config,
          runDir,
          label: `r${roundPlan.round}-${role}`,
          timeoutMs: workerTimeoutMs,
        });
        const loadAfter = os.loadavg();
        const workloads = worker.result.workloads ?? {};
        rounds.push({
          round: roundPlan.round,
          role,
          orderIndex,
          commit: target.commit,
          workerWallMs: worker.result.workerWallMs,
          elapsedWallMs: worker.elapsedWallMs,
          loadavgBefore: loadBefore,
          loadavgAfter: loadAfter,
          workerRss: worker.result.workerRss,
          workloads,
        });
        const keys = Object.keys(workloads).sort();
        const brief = keys.map((key) => {
          const entry = workloads[key];
          return `${key}:${entry.status}/n=${entry.stats?.count ?? 0}/p95=${entry.stats?.p95 ?? '-'}ms`;
        }).join(' ');
        log(`[bench] round=${roundPlan.round} order=${orderIndex} role=${role} ${worker.elapsedWallMs}ms loadavg=${loadAfter.map((v) => v.toFixed(2)).join('/')} | ${brief}`);
      }
    }

    // 4) 聚合
    const aggregate = { baseline: null, candidate: {} };
    const collectRole = (role) => {
      const keys = new Set();
      for (const roundEntry of rounds) {
        if (roundEntry.role !== role) continue;
        for (const key of Object.keys(roundEntry.workloads ?? {})) keys.add(key);
      }
      const out = {};
      for (const key of [...keys].sort()) {
        const entries = rounds
          .filter((roundEntry) => roundEntry.role === role)
          .map((roundEntry) => roundEntry.workloads?.[key])
          .filter(Boolean);
        out[key] = aggregateWorkloadRounds(entries);
      }
      return out;
    };
    if (!singleBuild) aggregate.baseline = collectRole('baseline');
    aggregate.candidate = collectRole('candidate');

    // 5) 门禁
    const gate = gateRequested
      ? evaluateGate({
        candidateAggregate: aggregate.candidate,
        baselineAggregate: singleBuild ? null : aggregate.baseline,
        gateMode,
        mode: singleBuild ? 'single-build' : 'interleaved',
        requiredKeys: requiredAggregateKeys({ profile: profileName, workloads: config.workloads }),
        profile: profileName,
        contractViolations,
        fullTableExpected: profileName === 'full'
          && ALL_WORKLOADS.every((workload) => config.workloads.includes(workload)),
        calibrationId,
        config,
        baselineCommit: targets.baseline?.commit ?? null,
        environment: { platform: envInfo.platform, arch: envInfo.arch },
      })
      : null;

    const finishedAt = new Date().toISOString();
    const artifact = {
      schema: BENCH_SCHEMA,
      generatedAt: finishedAt,
      startedAt,
      harness: {
        script: 'scripts/bench-capability.mjs',
        worker: 'scripts/bench-capability-worker.mjs',
        budgetsSource: BUDGETS_SOURCE,
        schemaVersion: BENCH_SCHEMA,
      },
      mode: singleBuild ? 'single-build' : 'interleaved',
      profile: config.profile,
      invocation: process.argv.slice(2),
      scope: {
        workloads: config.workloads,
        profile: config.profile,
        gateRequested,
        gateMode: gateRequested ? gateMode : null,
        calibrationRequestedId: gateRequested ? calibrationId : null,
        calibrationApplied: gate?.budgetCalibration?.applied ?? false,
        hardGate: gateRequested && !singleBuild,
        singleBuildDiagnostic: singleBuild,
        fastTierRevision: config.profile === 'fast'
          ? {
            approvedByChief: true,
            defaultFastHardGateWorkloads: ['enqueue'],
            statement: 'fast default hard-gate scope = enqueue (10k items, no_sidecar+sidecar_idle, >=200 samples, interleaved rounds>=2); nightly full strict covers normalize/rebuild/replay/ingest/resolve; explicit other workloads keep strict sample/10k rules.',
          }
          : null,
        hardGateContract: {
          valid: gateRequested && !singleBuild && contractViolations.length === 0,
          violations: contractViolations,
          rules: {
            fastMinRounds: 2,
            fullMinRounds: 7,
            chainLength: 5,
            pauseMs: profileName === 'fast' ? 250 : 1000,
            seed: 20261215,
            replayWarmupItemsMin: 5,
            ingestWarmupSamplesMin: 5,
          },
        },
      },
      config,
      commits: {
        baseline: targets.baseline ? roleBuildMeta(targets.baseline) : null,
        candidate: roleBuildMeta(targets.candidate),
      },
      environment: {
        ...envInfo,
        loadavgAtEnd: os.loadavg(),
        workerNodeOptions: '--max-old-space-size=4096',
        modelEmbedding: 'disabled/heuristic (no model or embedding in sidecar config)',
        tempHomePolicy: 'worker mkdtemp under run-scoped tempRoot; runDir cleaned on completion/timeout/SIGINT/SIGTERM',
        timeouts: {
          workerTimeoutMs,
          buildTimeoutMs,
          fastReplaySampledSettleLimit: config.profile === 'fast' ? config.replay.settleLimit : undefined,
        },
        processTreeKill: process.platform === 'win32'
          ? 'windows_direct_child_only_not_process_tree'
          : 'posix_detached_process_group_sigterm_sigkill',
      },
      warmup,
      interleave: plan,
      rounds,
      aggregate: {
        baseline: aggregate.baseline ? summarizeAggregate(aggregate.baseline) : null,
        candidate: summarizeAggregate(aggregate.candidate),
        rawSamplesNote: 'all raw samples are preserved in rounds[].workloads[key].samples',
      },
      gate,
      privacy: {
        outputPrivateArtifact: true,
        containsTokens: false,
        docsQualityTouched: false,
      },
      notes: [
        ...buildArtifactNotes({
          config,
          singleBuild,
          gate,
          invocation: process.argv.slice(2),
          candidateAggregate: aggregate.candidate,
        }),
        'Gate sample policy: micro workloads require >=200 samples; heavy normalize/rebuild require >=7 independent samples (reported sampleCount, not claimed as 200).',
        'orchestrator enforces workerTimeoutMs (process-group SIGTERM→SIGKILL + temp/worktree cleanup) and cleans up worktrees/temp on SIGINT/SIGTERM.',
      ],
    };

    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
    await writeFile(outputPath, JSON.stringify(artifact), { mode: 0o600 });

    log('');
    log('[bench] aggregate summary (median of per-round p95/p99):');
    const allKeys = new Set([
      ...Object.keys(aggregate.candidate ?? {}),
      ...Object.keys(aggregate.baseline ?? {}),
    ]);
    for (const key of [...allKeys].sort()) {
      const cand = aggregate.candidate?.[key];
      const base = aggregate.baseline?.[key] ?? null;
      const fmt = (entry) => entry
        ? `${entry.status} p50=${entry.medianP50 ?? '-'} p95=${entry.medianP95 ?? '-'} p99=${entry.medianP99 ?? '-'} n=${entry.sampleCount}`
        : 'n/a';
      log(`  ${key}: candidate[${fmt(cand)}]${base ? ` baseline[${fmt(base)}]` : ''}`);
      if (cand?.lastMeta?.drainWallMs) log(`    replay drainWallMs=${cand.lastMeta.drainWallMs} settled=${cand.lastMeta.settled}/${cand.lastMeta.items}`);
      if (cand?.lastMeta?.wallMs && key.startsWith('ingest')) log(`    ingest wallMs=${cand.lastMeta.wallMs} ops/s=${cand.lastMeta.opsPerSec}`);
      if (cand?.lastMeta?.outboxStatsAfter) log(`    outbox items=${cand.lastMeta.outboxStatsAfter.items}`);
    }
    if (gate) {
      log('');
      log(`[bench] gate mode=${gate.gateMode} slack=${gate.absoluteSlackFactor} verdict=${gate.verdict.toUpperCase()} scopeComplete=${gate.scopeComplete} fullTableComplete=${gate.fullTableComplete} diagnosticOnly=${gate.diagnosticOnly} scope=${gate.scope.workloads.join(',')}`);
      if (gate.budgetCalibration?.requested) {
        const bc = gate.budgetCalibration;
        log(`[bench] budgetCalibration id=${bc.requestedId} applied=${bc.applied} approvedBy=${bc.approvedBy} approvedAt=${bc.approvedAt} originalBudgetsPassed=${gate.originalBudgetsPassed} originalBudgetGatePassed=${gate.originalBudgetGatePassed} originalAbsoluteBudgetsPassed=${gate.originalAbsoluteBudgetsPassed} reasons=${bc.reasons.join(',') || '-'}`);
        log(`[bench] claims calibratedScopedNoRegressionPass=${gate.claims.calibratedScopedNoRegressionPass} originalBudgetsPassed=${gate.claims.originalBudgetsPassed} originalBudgetGatePassed=${gate.claims.originalBudgetGatePassed} originalAbsoluteBudgetsPassed=${gate.claims.originalAbsoluteBudgetsPassed} fullTableComplete=${gate.claims.fullTableComplete}`);
      }
      for (const result of gate.results) {
        const calibratedDetail = result.calibrationApplied
          ? ` calibrated95=${result.calibratedBudgetP95Ms} calibrated99=${result.calibratedBudgetP99Ms} effective95=${result.effectiveBudgetP95Ms} effective99=${result.effectiveBudgetP99Ms} original95=${result.originalBudgetP95Ms} original99=${result.originalBudgetP99Ms}`
          : '';
        const detail = ['not_applicable', 'not_applicable_for_pre_c2', 'incomplete_pending_c2_2_integration', 'informational'].includes(result.verdict)
          ? (result.reason ?? '')
          : (result.reasons?.length
            ? `reasons=${result.reasons.join(';')}${result.sampleCount !== undefined ? ` n=${result.sampleCount} min=${result.minSamples}` : ''}${calibratedDetail}`
            : `p95=${result.candidateP95Ms}ms p99=${result.candidateP99Ms}ms base95=${result.baselineP95Ms ?? '-'} rel=${result.relativeP95 ?? '-'} n=${result.sampleCount ?? '-'}${calibratedDetail}`);
        log(`  ${result.workloadKey}: ${result.verdict} ${detail}`);
      }
      if (gate.failures.length > 0) {
        log(`[bench] failures: ${gate.failures.length}`);
      }
      if (gate.incompleteReasons?.length > 0) {
        log(`[bench] incompleteReasons: ${gate.incompleteReasons.join(', ')}`);
      }
    }
    const erroredWorkloads = [];
    for (const [role, aggregateSet] of [['candidate', aggregate.candidate], ['baseline', aggregate.baseline]]) {
      for (const [key, entry] of Object.entries(aggregateSet ?? {})) {
        if (entry?.status === 'error') erroredWorkloads.push(`${role}:${key}`);
      }
    }
    if (erroredWorkloads.length > 0) {
      log(`[bench] workload errors: ${erroredWorkloads.join(', ')}`);
      process.exitCode = 1;
    }
    log('');
    log(`[bench] artifact=${outputPath}`);
    if (gate && (gate.verdict === 'fail' || gate.verdict === 'incomplete')) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    for (const target of cleanupTargets.reverse()) {
      await target.cleanup().catch(() => undefined);
    }
    await rm(runDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    if (cancelledSignal) {
      process.stderr.write(`[bench] cancelled by ${cancelledSignal}; cleanup complete\n`);
      process.exitCode = cancelledSignal === 'SIGINT' ? 130 : 143;
    }
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`[bench] fatal: ${sanitizeText(error?.message ?? error)}\n`);
  if (cancelledSignal) process.exitCode = cancelledSignal === 'SIGINT' ? 130 : 143;
  else process.exitCode = 1;
}
