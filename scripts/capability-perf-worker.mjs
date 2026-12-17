#!/usr/bin/env node
// C2 capability performance worker：在单个构建上跑一轮真实 workload。
//
// - 由 scripts/capability-perf.mjs 以独立进程启动（单进程顺序执行）；buildDir 由 request 指定，
//   动态 import 该构建的 dist 与真实 serve.mjs / sidecar 模块，确保 baseline/candidate 不串包。
// - 真实 HTTP capability、真实 sidecar 进程、真实 FS/SQLite；关键路径不 mock。
// - 只把结果写入 request.resultPath（orchestrator 放在私有临时目录），不写 docs/。

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import {
  buildActiveOutboxItem,
  buildReplayOutboxItem,
  legacyFixtureItemSpec,
  summarizeSamples,
} from './lib/capability-perf.mjs';

const SENSITIVE_ENV_KEYS = [
  'MEBULAR_CAPABILITY_TOKEN',
  'MEBULAR_CLOUD_ROOT',
  'MEBULAR_MEMORY_RUNTIME_BIN',
  'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL',
  'MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1',
  'MEBULAR_OAUTH_ADMIN_SECRET',
  'MEBULAR_OAUTH_REGISTER_SECRET',
  'MEBULAR_OAUTH_CLIENTS_FILE',
  'MEBULAR_OAUTH_CONSENT_FILE',
  'MEBULAR_OAUTH_REVOKED_FILE',
];

function sanitizeProcessEnv() {
  for (const key of SENSITIVE_ENV_KEYS) delete process.env[key];
}

function sanitizeError(error, replacements = []) {
  let text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  for (const [from, to] of replacements) {
    if (typeof from === 'string' && from.length > 0) text = text.split(from).join(to);
  }
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  return text.slice(0, 600);
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Keep event loop alive while awaiting a server/capability close that may internally wait on an unref'd timer. */
async function closeWithTimeout(promise, timeoutMs) {
  let timer = null;
  let timedOut = false;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { timedOut };
}

let progressStartedAt = performance.now();
let workerDeadlineAt = null;
let terminatingSignal = null;
let cancelActiveRequest = null;
const activeCleanups = new Set();

function registerActiveCleanup(cleanup) {
  activeCleanups.add(cleanup);
  return () => activeCleanups.delete(cleanup);
}

async function runAllActiveCleanups() {
  for (const cleanup of [...activeCleanups].reverse()) {
    try {
      await cleanup();
    } catch {
      // best effort cleanup
    }
  }
  activeCleanups.clear();
}

function progress(event, fields = {}) {
  const elapsed = ((performance.now() - progressStartedAt) / 1000).toFixed(1);
  const parts = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
  process.stderr.write(`[worker] +${elapsed}s ${event}${parts.length > 0 ? ` ${parts.join(' ')}` : ''}\n`);
}

function assertAlive(stage) {
  if (terminatingSignal) throw new Error(`worker cancelled by ${terminatingSignal} at ${stage}`);
  if (workerDeadlineAt !== null && Date.now() > workerDeadlineAt) {
    throw new Error(`worker_timeout:${stage}`);
  }
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function loadBuild(buildDir) {
  const imp = (relativePath) => import(pathToFileURL(join(buildDir, relativePath)).href);
  const [core, serveModule, serverModule, tokenModule, sidecarModule] = await Promise.all([
    imp('dist/index.js'),
    imp('packages/mcp/src/serve.mjs'),
    imp('packages/mcp/src/server.mjs'),
    imp('packages/mcp/src/memory-runtime-token.mjs'),
    imp('packages/memory-runtime/dist/sidecar/index.js'),
  ]);
  const required = {
    Mebular: core.Mebular,
    IdentityManager: core.IdentityManager,
    MemoryService: core.MemoryService,
    startHttpServer: serveModule.startHttpServer,
    buildServer: serverModule.buildServer,
    readCapabilityToken: tokenModule.readCapabilityToken,
    BoundedOutbox: sidecarModule.BoundedOutbox,
    CapabilityClient: sidecarModule.CapabilityClient,
    OutboxReplayer: sidecarModule.OutboxReplayer,
  };
  for (const [name, value] of Object.entries(required)) {
    if (value === undefined) throw new Error(`build ${buildDir} missing export ${name}`);
  }
  return { buildDir, ...required };
}

function startRssTracker() {
  const startBytes = process.memoryUsage.rss();
  let peakBytes = startBytes;
  const timer = setInterval(() => {
    const current = process.memoryUsage.rss();
    if (current > peakBytes) peakBytes = current;
  }, 50);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
      const endBytes = process.memoryUsage.rss();
      if (endBytes > peakBytes) peakBytes = endBytes;
      return {
        startBytes,
        endBytes,
        peakBytes,
        deltaBytes: Math.max(0, peakBytes - startBytes),
      };
    },
  };
}

function mergeRss(current, next) {
  if (!current) return next;
  return {
    startBytes: Math.min(current.startBytes, next.startBytes),
    endBytes: next.endBytes,
    peakBytes: Math.max(current.peakBytes, next.peakBytes),
    deltaBytes: Math.max(current.deltaBytes, next.deltaBytes),
  };
}

function emptyLock() {
  return { waitMs: 0, conflicts: 0, blocked: 0, calls: {} };
}

/** 包装 BoundedOutbox 实例方法以记录锁等待/冲突；真实方法原样执行，不改变语义。 */
function instrumentOutboxLocks(outbox, methods) {
  const metrics = {
    waitMs: 0,
    conflicts: 0,
    blocked: 0,
    calls: {},
  };
  for (const { name, kind } of methods) {
    const original = outbox[name];
    if (typeof original !== 'function') continue;
    const bound = original.bind(outbox);
    outbox[name] = async (...args) => {
      const started = performance.now();
      metrics.calls[name] = (metrics.calls[name] ?? 0) + 1;
      try {
        const result = await bound(...args);
        if (kind === 'lease' && result && typeof result === 'object' && result.state !== 'acquired') {
          if (result.state === 'blocked') metrics.blocked += 1;
          else metrics.conflicts += 1;
        }
        if (kind === 'complete' && result === 'skipped') metrics.blocked += 1;
        if (kind === 'renew' && result === false) metrics.blocked += 1;
        return result;
      } catch (error) {
        if (error && (error.code === 'rotation_lock_held' || error.code === 'outbox_conflict')) {
          metrics.conflicts += 1;
        }
        throw error;
      } finally {
        metrics.waitMs += performance.now() - started;
      }
    };
  }
  return metrics;
}

async function seedActiveOutbox({ outboxDir, count, seed, now }) {
  await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
  await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
  let batch = [];
  for (let index = 0; index < count; index += 1) {
    const id = `ob_seed_${index}`;
    const item = buildActiveOutboxItem({
      id,
      requestId: `req_${id}`,
      body: { kind: 'context_checkpoint', expectedRevision: 1, seed },
      createdAt: now - 600_000 + index,
      expiresAt: now + 86_400_000,
    });
    batch.push(writeFile(join(outboxDir, `${id}.json`), JSON.stringify(item), { mode: 0o600 }));
    if (batch.length >= 500) {
      await Promise.all(batch);
      batch = [];
    }
  }
  if (batch.length > 0) await Promise.all(batch);
}

async function seedLegacyOutbox({ outboxDir, size, seed, now, chainLength = 5 }) {
  await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
  await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
  const dirs = {
    active: outboxDir,
    dead: join(outboxDir, 'dead'),
    replaced: join(outboxDir, 'replaced'),
  };
  let batch = [];
  for (let index = 0; index < size; index += 1) {
    const { dir, item } = legacyFixtureItemSpec(size, index, seed, now, chainLength);
    batch.push(writeFile(join(dirs[dir], `${item.id}.json`), JSON.stringify(item), { mode: 0o600 }));
    if (batch.length >= 500) {
      await Promise.all(batch);
      batch = [];
    }
  }
  if (batch.length > 0) await Promise.all(batch);
}

async function seedReplayOutbox({ outboxDir, items, now }) {
  await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
  await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
  let batch = [];
  for (let index = 0; index < items; index += 1) {
    const id = `ob_replay_${index}`;
    const item = buildReplayOutboxItem({
      id,
      index,
      createdAt: now - 600_000 + index,
      expiresAt: now + 86_400_000,
    });
    batch.push(writeFile(join(outboxDir, `${id}.json`), JSON.stringify(item), { mode: 0o600 }));
    if (batch.length >= 500) {
      await Promise.all(batch);
      batch = [];
    }
  }
  if (batch.length > 0) await Promise.all(batch);
}

async function readDiscovery(home) {
  try {
    const raw = await readFile(join(home, 'memory-runtime.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForSidecarReady(home, { timeoutMs = 60_000, label = 'sidecar' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    const discovery = await readDiscovery(home);
    if (discovery && discovery.state === 'ready' && discovery.mode === 'immersive' && discovery.url) {
      try {
        const response = await fetch(`${discovery.url}/health`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(1000),
        });
        const body = await response.json().catch(() => null);
        if (response.ok && body?.ready === true) return discovery;
        last = { state: discovery.state, health: response.status };
      } catch (error) {
        last = { state: discovery.state, error: sanitizeError(error) };
      }
    } else if (discovery) {
      last = { state: discovery.state, mode: discovery.mode, degraded: discovery.degraded };
    }
    if (Date.now() >= deadline) {
      throw new Error(`${label} ready timeout (${timeoutMs}ms): ${JSON.stringify(last)}`);
    }
    await delay(100);
  }
}

async function readTokenFile(tokenFile) {
  const raw = (await readFile(tokenFile, 'utf8')).trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === 'string') return parsed.token.trim();
  } catch {
    // bare token file
  }
  return raw;
}

async function stopProcess(pid, { graceMs = 3000 } = {}) {
  if (!pidAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return;
    await delay(100);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline && pidAlive(pid)) await delay(50);
}

async function createCapabilityServer({
  build,
  home,
  storageAdapter,
  deviceId = 'device-perf',
  manageMemoryRuntime = false,
}) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(join(home, 'memory-runtime'), { recursive: true, mode: 0o700 });
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  const master = await new build.IdentityManager().generateUserMasterKey();
  const storagePath = join(home, storageAdapter === 'sqlite' ? 'store.sqlite' : 'store.jsonl');
  const app = new build.Mebular({
    storagePath,
    ...(storageAdapter === 'sqlite' ? { storageAdapter: 'sqlite' } : {}),
    deviceId,
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    network: { enabled: false },
    sync: { autoSync: false, syncStatePath: join(home, 'sync-state.json') },
  });
  await app.initialize();
  const service = new build.MemoryService(app);
  const server = await build.startHttpServer({
    home,
    app,
    service,
    buildServer: build.buildServer,
    config: {
      deviceId,
      memoryRuntime: { enabled: true, startTimeoutMs: 45_000 },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    manageMemoryRuntime,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const capabilityUrl = `${baseUrl}/internal/memory/v1`;
  let discovery = null;
  if (manageMemoryRuntime) {
    discovery = await waitForSidecarReady(home, { label: 'ingest sidecar' });
  }
  let closed = false;
  let unregisterCleanup = null;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (unregisterCleanup) unregisterCleanup();
    // startHttpServer capability drain uses an unref'd timeout; keep the event loop alive
    // long enough for close/drain on platforms where no socket handle keeps it alive (Windows).
    const serverClose = await closeWithTimeout(server.close().catch(() => undefined), 15000);
    if (serverClose.timedOut) {
      progress('capability.close.timeout', { phase: 'server', timeoutMs: 15000 });
    }
    if (discovery?.pid) await stopProcess(discovery.pid, { graceMs: 4000 });
    const appClose = await closeWithTimeout(app.shutdown().catch(() => undefined), 10000);
    if (appClose.timedOut) {
      progress('capability.close.timeout', { phase: 'app', timeoutMs: 10000 });
    }
  };
  unregisterCleanup = registerActiveCleanup(close);
  return {
    home,
    app,
    service,
    server,
    baseUrl,
    capabilityUrl,
    discovery,
    async capabilityToken() {
      const record = await build.readCapabilityToken({ home, env: {} });
      if (!record?.token) throw new Error('capability token missing');
      return record.token;
    },
    close,
  };
}

async function postJson(url, { token, body, headers = {}, timeoutMs = 120_000 }) {
  const started = performance.now();
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { response, payload, elapsedMs: performance.now() - started };
}

// ---------------------------------------------------------------------------
// normalize

export async function runNormalizeWorkload({ build, config, rootDir, seed, now }) {
  const results = {};
  const mask = [[rootDir, '<tmp>']];
  for (const size of config.normalize.sizes) {
    const key = `normalize.${size}`;
    const samples = [];
    let rss = null;
    let status = 'ok';
    let lock = emptyLock();
    const errors = [];
    const chainLength = config.normalize.chainLength ?? 5;
    const meta = {
      dataset: `legacy-${chainLength}-chain-mixed-replacement-rotation`,
      size,
      chainLength,
      dirsPerRun: config.normalize.dirsPerRun,
      seed,
      api: 'BoundedOutbox.normalizeLineages (real FS)',
      reports: [],
      warmupItems: 5,
    };
    try {
      progress('normalize.warmup.start', { size: 5 });
      const warmupDir = join(rootDir, `normalize-warmup-${size}`);
      const warmupOutbox = join(warmupDir, 'outbox');
      await seedLegacyOutbox({ outboxDir: warmupOutbox, size: 5, seed, now, chainLength: 5 });
      const warmupBox = new build.BoundedOutbox({
        root: warmupOutbox,
        deadRoot: join(warmupOutbox, 'dead'),
        maxItems: 16,
        maxBytes: 64 * 1024 * 1024,
      });
      await warmupBox.normalizeLineages({ now: now + 1 });
      await rm(warmupDir, { recursive: true, force: true });
      progress('normalize.warmup.done', { size: 5 });

      const lockTotals = emptyLock();
      for (let dirIndex = 0; dirIndex < config.normalize.dirsPerRun; dirIndex += 1) {
        assertAlive(`normalize:${size}`);
        const dir = join(rootDir, `normalize-${size}-${dirIndex}`);
        const outboxDir = join(dir, 'outbox');
        // RSS 峰值在 fixture seed 之前开始采样，覆盖 seed + normalize 整个 dataset 生命周期。
        const tracker = startRssTracker();
        progress('normalize.fixture.start', { size, chainLength, dirIndex });
        const fixtureStarted = performance.now();
        await seedLegacyOutbox({ outboxDir, size, seed, now, chainLength });
        progress('normalize.fixture.done', {
          size,
          chainLength,
          dirIndex,
          ms: Math.round((performance.now() - fixtureStarted) * 10) / 10,
        });
        const outbox = new build.BoundedOutbox({
          root: outboxDir,
          deadRoot: join(outboxDir, 'dead'),
          maxItems: size + 64,
          maxBytes: 512 * 1024 * 1024,
        });
        const dirLock = instrumentOutboxLocks(outbox, [
          { name: 'acquireRotationLock', kind: 'lock' },
        ]);
        const started = performance.now();
        progress('normalize.run.start', { size, chainLength, dirIndex, items: size });
        let report;
        let elapsed = 0;
        let rssNow;
        try {
          report = await outbox.normalizeLineages({ now: now + 1000 });
        } finally {
          elapsed = performance.now() - started;
          rssNow = tracker.stop();
        }
        progress('normalize.run.done', {
          size,
          dirIndex,
          ms: Math.round(elapsed * 10) / 10,
          normalized: report?.normalized,
          blocked: report?.blocked,
          lockWaitMs: Math.round(dirLock.waitMs * 10) / 10,
        });
        samples.push(elapsed);
        rss = mergeRss(rss, rssNow);
        meta.reports.push({
          normalized: report?.normalized ?? null,
          blocked: report?.blocked ?? null,
          errors: Array.isArray(report?.errors) ? report.errors.slice(0, 3) : [],
        });
        lockTotals.waitMs += dirLock.waitMs;
        lockTotals.conflicts += dirLock.conflicts;
        lockTotals.blocked += dirLock.blocked;
        for (const [name, count] of Object.entries(dirLock.calls)) {
          lockTotals.calls[name] = (lockTotals.calls[name] ?? 0) + count;
        }
        if (!report || report.blocked !== 0 || (report.errors?.length ?? 0) > 0 || report.normalized !== size) {
          throw new Error(`normalize validation failed: normalized=${report?.normalized} blocked=${report?.blocked} expected=${size}`);
        }
        await rm(dir, { recursive: true, force: true });
      }
      lock = {
        waitMs: Math.round(lockTotals.waitMs * 1000) / 1000,
        conflicts: lockTotals.conflicts,
        blocked: lockTotals.blocked,
        calls: lockTotals.calls,
      };
      meta.lockCalls = lockTotals.calls;
      meta.lockWaitMs = lock.waitMs;
      meta.lockConflicts = lockTotals.conflicts;
      meta.validation = 'normalized===size && blocked===0 && errors.length===0';
    } catch (error) {
      if (terminatingSignal) throw error;
      status = 'error';
      errors.push(sanitizeError(error, mask));
    }
    results[key] = {
      status,
      samples,
      stats: summarizeSamples(samples),
      meta,
      lock,
      rss: rss ?? { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 },
      errors,
    };
  }
  return results;
}

// ---------------------------------------------------------------------------
// enqueue

async function spawnIdleSidecar({ buildDir, home }) {
  const bin = join(buildDir, 'packages/memory-runtime/bin/mebular-memory-runtime.mjs');
  const child = spawn(process.execPath, [
    bin,
    'serve',
    '--home',
    home,
    '--port',
    '0',
    '--skip-handshake',
    '--parent-pid',
    String(process.pid),
  ], {
    cwd: buildDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk).slice(0, 4000); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk).slice(0, 4000); });
  let exited = false;
  child.once('exit', () => { exited = true; });
  let unregisterCleanup = null;
  const stop = async () => {
    if (unregisterCleanup) unregisterCleanup();
    if (!exited) await stopProcess(child.pid, { graceMs: 2000 });
  };
  try {
    const discovery = await waitForSidecarReady(home, { label: 'idle sidecar' });
    unregisterCleanup = registerActiveCleanup(stop);
    return { child, discovery, stop, stdout: () => stdout, stderr: () => stderr };
  } catch (error) {
    if (!exited) await stopProcess(child.pid, { graceMs: 2000 });
    throw new Error(`${sanitizeError(error)}; sidecar stderr=${stderr.slice(-500)}`);
  }
}

async function runEnqueueVariant({
  build,
  buildDir,
  rootDir,
  existingItems,
  samples,
  warmupSamples,
  seed,
  now,
  sidecarIdle,
}) {
  const suffix = sidecarIdle ? 'sidecar_idle' : 'no_sidecar';
  const key = `enqueue.${suffix}.${existingItems}`;
  const errors = [];
  const mask = [[rootDir, '<tmp>']];
  const meta = {
    existingItems,
    samples,
    warmupSamples,
    seed,
    sidecar: sidecarIdle ? 'real sidecar process idle (--skip-handshake, no capability client)' : 'none',
    api: 'BoundedOutbox.enqueue (real FS, LCK-5/LCK-6)',
    locks: sidecarIdle ? 'with idle sidecar process' : 'no sidecar competition',
  };
  let status = 'ok';
  let trackedSamples = [];
  let rss = null;
  let lock = emptyLock();
  let idle = null;
  try {
    progress('enqueue.variant.start', { key, existingItems, samples, sidecarIdle });
    // tiny warmup on a small separate dir (real lock/fsync path, discarded)
    progress('enqueue.warmup.start', { key });
    const warmDir = join(rootDir, `enqueue-warmup-${suffix}`);
    const warmOutbox = join(warmDir, 'outbox');
    await seedActiveOutbox({ outboxDir: warmOutbox, count: 10, seed, now });
    const warmBox = new build.BoundedOutbox({
      root: warmOutbox,
      deadRoot: join(warmOutbox, 'dead'),
      maxItems: 64,
      maxBytes: 64 * 1024 * 1024,
    });
    for (let index = 0; index < Math.max(1, warmupSamples); index += 1) {
      assertAlive(`enqueue-warmup:${key}`);
      await warmBox.enqueue({
        id: `ob_warm_${index}`,
        requestId: `req_warm_${index}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
        createdAt: now + index,
        expiresAt: now + 86_400_000,
      });
    }
    await rm(warmDir, { recursive: true, force: true });
    progress('enqueue.warmup.done', { key });

    const home = join(rootDir, `enqueue-${suffix}`);
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    progress('enqueue.fixture.start', { key, existingItems });
    const fixtureStarted = performance.now();
    await seedActiveOutbox({ outboxDir, count: existingItems, seed, now });
    progress('enqueue.fixture.done', {
      key,
      existingItems,
      ms: Math.round((performance.now() - fixtureStarted) * 10) / 10,
    });

    if (sidecarIdle) {
      progress('enqueue.sidecar.start', { key });
      idle = await spawnIdleSidecar({ buildDir, home });
      await delay(150);
      progress('enqueue.sidecar.ready', { key, pid: idle.discovery.pid });
      if (process.env.MEBULAR_PERF_TEST_HANG === 'after-idle-sidecar-ready') {
        // 测试专用确定性注入（非公开 CLI/break-glass）：用于验证 SIGTERM 清理真实 idle sidecar。
        progress('worker.test_hang', { phase: 'after-idle-sidecar-ready' });
        await new Promise(() => {});
      }
    }
    const outbox = new build.BoundedOutbox({
      root: outboxDir,
      deadRoot: join(outboxDir, 'dead'),
      maxItems: existingItems + samples + 128,
      maxBytes: 256 * 1024 * 1024,
    });
    const lockMetrics = instrumentOutboxLocks(outbox, [
      { name: 'acquireRotationLock', kind: 'lock' },
    ]);
    const tracker = startRssTracker();
    const measured = [];
    const startedAll = performance.now();
    const progressEvery = Math.max(1, Math.floor(samples / 10));
    progress('enqueue.measure.start', { key, samples, existingItems });
    try {
      for (let index = 0; index < samples; index += 1) {
        assertAlive(`enqueue:${key}`);
        const id = `ob_perf_${index}`;
        const started = performance.now();
        const result = await outbox.enqueue({
          id,
          requestId: `req_${id}`,
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 2, index, seed },
          createdAt: now + 1_000_000 + index,
          expiresAt: now + 86_400_000 + index,
        });
        const elapsed = performance.now() - started;
        if (!result || result.item?.id !== id) throw new Error(`enqueue returned unexpected item for ${id}`);
        measured.push(elapsed);
        if ((index + 1) % progressEvery === 0 || index + 1 === samples) {
          progress('enqueue.measure.progress', {
            key,
            done: index + 1,
            total: samples,
            lastMs: Math.round(elapsed * 10) / 10,
            totalMs: Math.round((performance.now() - startedAll) * 10) / 10,
          });
        }
      }
    } finally {
      const rssNow = tracker.stop();
      rss = rssNow;
      const wall = performance.now() - startedAll;
      trackedSamples = measured;
      lock = {
        waitMs: Math.round(lockMetrics.waitMs * 1000) / 1000,
        conflicts: lockMetrics.conflicts,
        blocked: lockMetrics.blocked,
        calls: lockMetrics.calls,
      };
      meta.wallMs = Math.round(wall * 1000) / 1000;
      meta.opsPerSec = wall > 0 ? Math.round((measured.length * 1000 / wall) * 1000) / 1000 : 0;
      if (idle) meta.sidecarProcessAliveAtEnd = pidAlive(idle.discovery.pid);
    }
    const stats = await outbox.stats();
    meta.outboxStatsAfter = { items: stats.items, bytes: stats.bytes };
    if (stats.items < existingItems) throw new Error('outbox item count below seeded existingItems');
    progress('enqueue.variant.done', {
      key,
      n: trackedSamples.length,
      wallMs: meta.wallMs,
      lockWaitMs: lock.waitMs,
      conflicts: lock.conflicts,
    });
  } catch (error) {
    if (terminatingSignal) throw error;
    status = 'error';
    errors.push(sanitizeError(error, mask));
    progress('enqueue.variant.error', { key, error: errors[errors.length - 1] });
  } finally {
    if (idle) {
      progress('enqueue.sidecar.stop', { key, pid: idle.discovery.pid });
      await idle.stop();
    }
  }
  return {
    key,
    result: {
      status,
      samples: trackedSamples,
      stats: summarizeSamples(trackedSamples),
      meta: { ...meta, ...(meta.wallMs ? { opsPerSec: meta.opsPerSec } : {}) },
      lock,
      rss: rss ?? { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 },
      errors,
    },
  };
}

export async function runEnqueueWorkload({ build, buildDir, config, rootDir, seed, now }) {
  const results = {};
  const base = {
    build,
    buildDir,
    rootDir,
    existingItems: config.enqueue.existingItems,
    samples: config.enqueue.samples,
    warmupSamples: config.enqueue.warmupSamples,
    seed,
    now,
  };
  const first = await runEnqueueVariant({ ...base, sidecarIdle: false });
  results[first.key] = first.result;
  if (config.enqueue.includeSidecarIdle) {
    const second = await runEnqueueVariant({ ...base, sidecarIdle: true });
    results[second.key] = second.result;
  }
  return results;
}

// ---------------------------------------------------------------------------
// replay

function instrumentReplayOutbox(outbox, { onProgress = null } = {}) {
  const metrics = {
    waitMs: 0,
    conflicts: 0,
    blocked: 0,
    calls: {},
  };
  const leaseStarts = new Map();
  const settleSamples = [];
  const startedAt = performance.now();

  // 纯锁等待：只统计底层 acquireRotationLock 的调用耗时；不把 completeReplay/renew 的
  // 文件 I/O、HTTP 结算或 onSettled 处理时间混入 lock wait。
  const rawAcquireLock = outbox.acquireRotationLock;
  if (typeof rawAcquireLock === 'function') {
    const boundAcquireLock = rawAcquireLock.bind(outbox);
    outbox.acquireRotationLock = async (...args) => {
      const started = performance.now();
      metrics.calls.acquireRotationLock = (metrics.calls.acquireRotationLock ?? 0) + 1;
      try {
        return await boundAcquireLock(...args);
      } finally {
        metrics.waitMs += performance.now() - started;
      }
    };
  }

  const wrap = (name, handler) => {
    const original = outbox[name];
    if (typeof original !== 'function') return;
    const bound = original.bind(outbox);
    outbox[name] = async (...args) => {
      const started = performance.now();
      metrics.calls[name] = (metrics.calls[name] ?? 0) + 1;
      try {
        const result = await bound(...args);
        await handler({ args, result, started });
        return result;
      } catch (error) {
        if (error && (error.code === 'rotation_lock_held' || error.code === 'outbox_conflict')) {
          metrics.conflicts += 1;
        }
        throw error;
      }
    };
  };

  wrap('acquireReplayLease', ({ args, result, started }) => {
    const id = args[0];
    if (result?.state === 'acquired') leaseStarts.set(id, started);
    else if (result?.state === 'blocked') {
      metrics.blocked += 1;
      metrics.conflicts += 1;
    } else if (result?.state === 'leased' || result?.state === 'expired') {
      metrics.conflicts += 1;
    }
  });
  wrap('renewReplayLease', ({ result }) => {
    if (result === false) metrics.blocked += 1;
  });
  wrap('completeReplay', ({ args, result }) => {
    const id = args[0];
    const options = args[1] ?? {};
    if (options.outcome === 'settled' && result === 'settled' && leaseStarts.has(id)) {
      // lease 开始到 completeReplay 结束即单 item settle 端到端耗时
      const duration = performance.now() - leaseStarts.get(id);
      settleSamples.push(duration);
      leaseStarts.delete(id);
      if (onProgress) onProgress(settleSamples.length, duration, performance.now() - startedAt);
    } else if (result === 'skipped') {
      metrics.blocked += 1;
    }
  });

  return { metrics, settleSamples };
}

async function drainReplayOutbox({ build, outboxDir, client, items, maxPerRun, now, onProgress = null }) {
  const outbox = new build.BoundedOutbox({
    root: outboxDir,
    deadRoot: join(outboxDir, 'dead'),
    maxItems: items + 128,
    maxBytes: 256 * 1024 * 1024,
  });
  const instrumented = instrumentReplayOutbox(outbox, { onProgress });
  const replayer = new build.OutboxReplayer({
    outbox,
    client,
    intervalMs: 1_000_000,
    maxPerRun,
    now: () => now,
    onSettled: () => undefined,
  });
  replayer.start({ registerReader: true });
  const tracker = startRssTracker();
  const started = performance.now();
  let summary = null;
  let thrown = null;
  try {
    summary = await replayer.replayOnce();
  } catch (error) {
    thrown = error;
  }
  const wallMs = performance.now() - started;
  const rss = tracker.stop();
  await replayer.stop({ flushMs: 0 }).catch(() => undefined);
  return {
    wallMs,
    rss,
    summary,
    thrown,
    settleSamples: instrumented.settleSamples,
    lock: {
      waitMs: Math.round(instrumented.metrics.waitMs * 1000) / 1000,
      conflicts: instrumented.metrics.conflicts,
      blocked: instrumented.metrics.blocked,
      calls: instrumented.metrics.calls,
    },
  };
}

export async function runReplayWorkload({ build, config, rootDir, seed, now, storageAdapter }) {
  const items = config.replay.items;
  const settleLimit = config.replay.settleLimit;
  const key = `replay.settle.${items}`;
  const errors = [];
  const mask = [[rootDir, '<tmp>']];
  const meta = {
    items,
    settleLimit,
    seed,
    storageAdapter,
    warmupItems: config.replay.warmupItems,
    api: 'OutboxReplayer.replayOnce + BoundedOutbox + CapabilityClient real HTTP /write',
    capability: 'real Mebular + MemoryService + startHttpServer (HTTP /internal/memory/v1/write)',
    maxPerRun: settleLimit > 0 ? settleLimit : items,
    settlementHandler: 'queue-only /write items (no local staging)',
  };
  let status = 'ok';
  let samples = [];
  let rss = null;
  let lock = emptyLock();
  const home = join(rootDir, 'replay-capability');
  let capability = null;
  try {
    progress('replay.capability.start', { storageAdapter });
    capability = await createCapabilityServer({
      build,
      home,
      storageAdapter,
      deviceId: 'device-perf-replay',
      manageMemoryRuntime: false,
    });
    progress('replay.capability.ready', {});
    const token = await capability.capabilityToken();
    const client = new build.CapabilityClient({
      baseUrl: capability.capabilityUrl,
      token,
      retries: 0,
      timeoutMs: 30_000,
      retryDelayMs: 0,
    });
    if (config.replay.warmupItems > 0) {
      progress('replay.warmup.start', { items: config.replay.warmupItems });
      const warmDir = join(rootDir, 'replay-warmup');
      const warmOutbox = join(warmDir, 'outbox');
      await seedReplayOutbox({ outboxDir: warmOutbox, items: config.replay.warmupItems, now });
      const warmResult = await drainReplayOutbox({
        build,
        outboxDir: warmOutbox,
        client,
        items: config.replay.warmupItems,
        maxPerRun: config.replay.warmupItems,
        now,
      });
      meta.warmupWallMs = Math.round(warmResult.wallMs * 1000) / 1000;
      progress('replay.warmup.done', { items: config.replay.warmupItems, ms: meta.warmupWallMs });
      if (warmResult.thrown || (warmResult.summary?.settled ?? 0) !== config.replay.warmupItems) {
        throw new Error(`replay warmup failed: ${sanitizeError(warmResult.thrown ?? new Error('warmup did not settle'))}`);
      }
      await rm(warmDir, { recursive: true, force: true });
    }
    const outboxDir = join(rootDir, 'replay-outbox');
    progress('replay.fixture.start', { items });
    const seedStarted = performance.now();
    await seedReplayOutbox({ outboxDir, items, now });
    progress('replay.fixture.done', { items, ms: Math.round((performance.now() - seedStarted) * 10) / 10 });
    const expectedSamples = settleLimit > 0 ? Math.min(settleLimit, items) : items;
    const progressEvery = Math.max(1, Math.floor(expectedSamples / 10));
    progress('replay.measure.start', { queueItems: items, sampled: expectedSamples });
    const startedAt = performance.now();
    const drained = await drainReplayOutbox({
      build,
      outboxDir,
      client,
      items,
      maxPerRun: expectedSamples,
      now,
      onProgress: (done, duration, elapsed) => {
        if (done % progressEvery === 0 || done === expectedSamples || elapsed - (meta._lastProgressElapsed ?? 0) >= 60_000) {
          meta._lastProgressElapsed = elapsed;
          progress('replay.measure.progress', {
            sampled: done,
            total: expectedSamples,
            lastMs: Math.round(duration * 10) / 10,
            elapsedMs: Math.round(elapsed),
          });
        }
      },
    });
    delete meta._lastProgressElapsed;
    samples = drained.settleSamples;
    rss = drained.rss;
    lock = drained.lock;
    meta.wallMs = Math.round(drained.wallMs * 1000) / 1000;
    meta.measuredMs = Math.round((performance.now() - startedAt) * 1000) / 1000;
    meta.settled = drained.summary?.settled ?? 0;
    meta.remaining = drained.summary?.remaining ?? items;
    meta.retried = drained.summary?.retried ?? 0;
    meta.dead = drained.summary?.dead ?? 0;
    meta.expectedSamples = expectedSamples;
    meta.partialSampling = settleLimit > 0 && meta.remaining > 0;
    meta.drainComplete = meta.settled === items && meta.remaining === 0 && meta.retried === 0 && meta.dead === 0;
    meta.opsPerSec = drained.wallMs > 0
      ? Math.round(((drained.summary?.settled ?? 0) * 1000 / drained.wallMs) * 1000) / 1000
      : 0;
    meta.errors = (drained.summary?.errors ?? []).slice(0, 3).map((entry) => ({
      code: entry.code,
      stage: entry.stage,
      disposition: entry.disposition,
      status: entry.status,
    }));
    if (drained.thrown) throw drained.thrown;
    if (samples.length === 0) throw new Error('replay produced no settle samples');
    if (meta.settled !== expectedSamples || meta.retried !== 0 || meta.dead !== 0 || meta.errors.length > 0) {
      status = 'incomplete';
      errors.push(`replay did not settle expected samples: settled=${meta.settled}/${expectedSamples} remaining=${meta.remaining} retried=${meta.retried} dead=${meta.dead}`);
    }
    progress('replay.measure.done', {
      settled: meta.settled,
      expected: expectedSamples,
      remaining: meta.remaining,
      partial: meta.partialSampling,
      ms: meta.wallMs,
      lockWaitMs: lock.waitMs,
    });
  } catch (error) {
    if (terminatingSignal) throw error;
    status = 'error';
    errors.push(sanitizeError(error, mask));
    progress('replay.error', { error: errors[errors.length - 1] });
  } finally {
    if (capability) await capability.close();
  }
  return {
    [key]: {
      status,
      samples,
      stats: summarizeSamples(samples, { wallMs: meta.wallMs ?? null }),
      meta,
      lock,
      rss: rss ?? { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 },
      errors,
    },
  };
}

// ---------------------------------------------------------------------------
// ingest

function factRequest({ requestId, baseIndex, count, seed, grouped = false, groupLabel = '', includeChunks = true }) {
  const candidates = [];
  for (let offset = 0; offset < count; offset += 1) {
    const index = baseIndex + offset;
    candidates.push({
      kind: 'fact',
      domain: 'agent:perf',
      content: {
        // Batch 请求刻意让同批 50 条事实共享 subject/predicate、object 各异：
        // sidecar resolveSupersedes 对多 object 同组跳过 capability /query，避免
        // 每批 50 次全量查询导致 O(N²)（这是真实语义，不是 mock）。单条请求使用唯一 key。
        subject: grouped ? `perf-group-${groupLabel}` : `perf-entity-${index}`,
        predicate: 'value',
        object: `perf-object-${index}`,
      },
    });
  }
  const chunks = includeChunks
    ? [{
      role: 'user',
      text: `perf ingest ${grouped ? `batch ${groupLabel}` : `single ${baseIndex}`} count ${count} seed ${seed}`,
      messageId: `m_${requestId}`,
      chunkIndex: 0,
    }]
    : [];
  return {
    requestId,
    agentId: 'perf',
    agentName: 'Perf',
    threadId: 'th_perf',
    extractor: 'host',
    chunks,
    candidates,
  };
}

async function postIngest(sidecarUrl, hostToken, request) {
  const started = performance.now();
  const response = await fetch(`${sidecarUrl}/ingest`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${hostToken}`,
      'idempotency-key': request.requestId,
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(60_000),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload, elapsedMs: performance.now() - started };
}

function validateIngestResponse(request, response, expectedRecords) {
  if (response.status !== 200 && response.status !== 202) {
    throw new Error(`ingest HTTP ${response.status} code=${response.payload?.error?.code ?? 'unknown'}`);
  }
  if (response.payload?.ok !== true) {
    throw new Error(`ingest envelope not ok: ${response.payload?.error?.code ?? 'unknown'}`);
  }
  const records = response.payload?.data?.records;
  const count = Array.isArray(records) ? records.length : -1;
  if (count !== expectedRecords) {
    throw new Error(`ingest records=${count} expected=${expectedRecords} warnings=${JSON.stringify((response.payload?.warnings ?? []).slice(0, 3))}`);
  }
  if (response.payload?.data?.queued === true) {
    throw new Error('ingest unexpectedly queued to outbox instead of settling via real capability HTTP');
  }
}


async function runUniqueKeyDiagnostic({
  build,
  rootDir,
  storageAdapter,
  seed,
  batchSize,
  batches,
  warmupSamples,
}) {
  const facts = batches * batchSize;
  const key = `ingest.batch${batchSize}.${facts}.unique_diagnostic`;
  const meta = {
    keyMode: 'unique_diagnostic',
    subjectGrouping: 'unique subject/predicate per candidate (exposes O(N^2) sidecar supersede lookup path)',
    informationalOnly: true,
    budgetNote: 'diagnostic only; not mapped to §6.1 budget rows (batch50 budget row does not exist)',
    seed,
    storageAdapter,
    batchSize,
    batches,
    facts,
    warmupSamples: Math.min(1, warmupSamples),
    sidecar: 'real sidecar process spawned via startHttpServer/memoryRuntime supervisor',
    capability: 'real Mebular + MemoryService + startHttpServer',
    extractor: 'host',
    chunksPerRequest: 1,
  };
  const mask = [[rootDir, '<tmp>']];
  const samples = [];
  const errors = [];
  let status = 'ok';
  let rss = null;
  const zeroRss = { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 };
  let capability = null;
  try {
    progress('ingest.unique_diagnostic.start', { batches, batchSize, facts });
    capability = await createCapabilityServer({
      build,
      home: join(rootDir, 'ingest-unique-diagnostic'),
      storageAdapter,
      deviceId: 'device-perf-ingest-unique',
      manageMemoryRuntime: true,
    });
    const sidecarUrl = capability.discovery.url;
    const hostToken = await readTokenFile(capability.discovery.tokenFile);
    let indexBase = 1;
    const warmupBatches = Math.min(1, warmupSamples);
    for (let index = 0; index < warmupBatches; index += 1) {
      assertAlive('ingest.unique_diagnostic.warmup');
      const request = factRequest({
        requestId: `req_warm_unique_${seed}_${index}`,
        baseIndex: indexBase,
        count: batchSize,
        seed,
        grouped: false,
        includeChunks: true,
      });
      const response = await postIngest(sidecarUrl, hostToken, request);
      validateIngestResponse(request, response, batchSize);
      indexBase += batchSize;
    }
    meta.warmupBatches = warmupBatches;
    const tracker = startRssTracker();
    const startedAll = performance.now();
    const progressEvery = Math.max(1, Math.floor(batches / 10));
    progress('ingest.unique_diagnostic.measure.start', { batches, batchSize, facts });
    try {
      for (let batchIndex = 0; batchIndex < batches; batchIndex += 1) {
        assertAlive('ingest.unique_diagnostic');
        const request = factRequest({
          requestId: `req_perf_unique_${seed}_${batchIndex}`,
          baseIndex: indexBase,
          count: batchSize,
          seed,
          grouped: false,
          includeChunks: true,
        });
        const response = await postIngest(sidecarUrl, hostToken, request);
        validateIngestResponse(request, response, batchSize);
        samples.push(response.elapsedMs);
        indexBase += batchSize;
        if ((batchIndex + 1) % progressEvery === 0 || batchIndex + 1 === batches) {
          progress('ingest.unique_diagnostic.measure.progress', {
            done: batchIndex + 1,
            total: batches,
            lastMs: Math.round(response.elapsedMs * 10) / 10,
            totalMs: Math.round((performance.now() - startedAll) * 10) / 10,
          });
        }
      }
    } finally {
      rss = tracker.stop();
      meta.wallMs = Math.round((performance.now() - startedAll) * 1000) / 1000;
    }
    meta.requests = batches;
    meta.factsIngested = facts;
    meta.opsPerSec = meta.wallMs > 0 ? Math.round((samples.length * 1000 / meta.wallMs) * 1000) / 1000 : 0;
    progress('ingest.unique_diagnostic.done', {
      batches,
      facts,
      wallMs: meta.wallMs,
      opsPerSec: meta.opsPerSec,
    });
  } catch (error) {
    if (terminatingSignal) throw error;
    status = 'error';
    errors.push(sanitizeError(error, mask));
    progress('ingest.unique_diagnostic.error', { error: errors[errors.length - 1] });
  } finally {
    if (capability) await capability.close();
  }
  return {
    key,
    result: {
      status,
      samples,
      stats: summarizeSamples(samples, { wallMs: meta.wallMs ?? null }),
      meta,
      lock: emptyLock(),
      rss: rss ?? zeroRss,
      errors,
    },
  };
}

export async function runIngestWorkload({ build, config, rootDir, seed, storageAdapter }) {
  const { batch, singleCorpora, warmupSamples } = config.ingest;
  const results = {};
  const mask = [[rootDir, '<tmp>']];
  const batchKey = `ingest.batch${batch.batchSize}.${batch.facts}`;
  const uniqueCfg = config.ingest.uniqueDiagnostic ?? { enabled: false, batches: 0 };
  const uniqueDiagKey = uniqueCfg.enabled && uniqueCfg.batches > 0
    ? `ingest.batch${batch.batchSize}.${uniqueCfg.batches * batch.batchSize}.unique_diagnostic`
    : null;
  const expectedKeys = [batchKey, ...singleCorpora.map((corpus) => `ingest.single.${corpus.facts}`), ...(uniqueDiagKey ? [uniqueDiagKey] : [])];
  const common = {
    seed,
    storageAdapter,
    sidecar: 'real sidecar process spawned via startHttpServer/memoryRuntime supervisor',
    capability: 'real Mebular + MemoryService + startHttpServer (SQLite/JSON per config)',
    extractor: 'host',
    model: 'heuristic/off (no model/embedding workload)',
    fixtureNote: 'main batch candidates share subject/predicate with distinct objects (avoids O(n) supersede queries); single requests and separate unique_diagnostic batch use unique subject/predicate keys (exposes slow path and both are recorded)',
  };
  const home = join(rootDir, 'ingest');
  let capability = null;
  let sidecarUrl = null;
  let hostToken = null;
  let storeFacts = 0;
  let indexBase = 1;
  const zeroRss = { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 };
  const makeError = (meta, error) => ({
    status: 'error',
    samples: [],
    stats: summarizeSamples([]),
    meta,
    lock: emptyLock(),
    rss: zeroRss,
    errors: [sanitizeError(error, mask)],
  });
  try {
    progress('ingest.capability.start', { storageAdapter });
    capability = await createCapabilityServer({
      build,
      home,
      storageAdapter,
      deviceId: 'device-perf-ingest',
      manageMemoryRuntime: true,
    });
    sidecarUrl = capability.discovery.url;
    hostToken = await readTokenFile(capability.discovery.tokenFile);
    progress('ingest.capability.ready', {});
    if (process.env.MEBULAR_PERF_TEST_HANG === 'after-capability-ready') {
      // 测试专用确定性注入（非公开 CLI/break-glass）：验证 worker 超时杀进程组与真实 sidecar 清理。
      progress('worker.test_hang', { phase: 'after-capability-ready' });
      await new Promise(() => {});
    }

    // 1) batch50 工作负载：真实 sidecar /ingest -> capability /write
    {
      const meta = {
        ...common,
        mode: 'batch',
        facts: batch.facts,
        batchSize: batch.batchSize,
        requestFacts: batch.batchSize,
        totalFacts: batch.facts,
        sampleLimit: batch.sampleLimit,
        warmupSamples: Math.min(2, warmupSamples),
        chunksPerRequest: 1,
        budgetNote: '§6.1 budget table only specifies ingest single-item; batch50 recorded for visibility',
      };
      const samples = [];
      let rss = null;
      let status = 'ok';
      const errors = [];
      try {
        const warmupBatches = Math.min(2, warmupSamples);
        progress('ingest.batch.warmup.start', { batches: warmupBatches });
        for (let index = 0; index < warmupBatches; index += 1) {
          assertAlive('ingest.batch.warmup');
          const request = factRequest({
            requestId: `req_warm_batch_${seed}_${index}`,
            baseIndex: indexBase,
            count: batch.batchSize,
            seed,
            grouped: true,
            groupLabel: `warm-${index}`,
            includeChunks: true,
          });
          const response = await postIngest(sidecarUrl, hostToken, request);
          validateIngestResponse(request, response, batch.batchSize);
          storeFacts += batch.batchSize;
          indexBase += batch.batchSize;
        }
        progress('ingest.batch.warmup.done', { batches: warmupBatches });
        const totalBatches = batch.facts / batch.batchSize;
        const measuredBatches = batch.sampleLimit > 0 ? Math.min(batch.sampleLimit, totalBatches) : totalBatches;
        const tracker = startRssTracker();
        const startedAll = performance.now();
        const progressEvery = Math.max(1, Math.floor(measuredBatches / 10));
        progress('ingest.batch.measure.start', {
          requests: measuredBatches,
          facts: measuredBatches * batch.batchSize,
          totalBatches,
        });
        try {
          for (let batchIndex = 0; batchIndex < measuredBatches; batchIndex += 1) {
            assertAlive('ingest.batch');
            const request = factRequest({
              requestId: `req_perf_batch_${seed}_${batchIndex}`,
              baseIndex: indexBase,
              count: batch.batchSize,
              seed,
              grouped: true,
              groupLabel: `batch-${batchIndex}`,
              includeChunks: true,
            });
            const response = await postIngest(sidecarUrl, hostToken, request);
            validateIngestResponse(request, response, batch.batchSize);
            samples.push(response.elapsedMs);
            storeFacts += batch.batchSize;
            indexBase += batch.batchSize;
            if ((batchIndex + 1) % progressEvery === 0 || batchIndex + 1 === measuredBatches) {
              progress('ingest.batch.measure.progress', {
                done: batchIndex + 1,
                total: measuredBatches,
                lastMs: Math.round(response.elapsedMs * 10) / 10,
                totalMs: Math.round((performance.now() - startedAll) * 10) / 10,
                facts: storeFacts,
              });
            }
          }
        } finally {
          rss = tracker.stop();
          meta.wallMs = Math.round((performance.now() - startedAll) * 1000) / 1000;
        }
        meta.requests = measuredBatches;
        meta.factsIngested = measuredBatches * batch.batchSize;
        meta.responsesWithGroupedWarning = measuredBatches;
        meta.completedMeasuredSet = measuredBatches === totalBatches;
        meta.opsPerSec = meta.wallMs > 0 ? Math.round((samples.length * 1000 / meta.wallMs) * 1000) / 1000 : 0;
        progress('ingest.batch.measure.done', {
          requests: measuredBatches,
          facts: meta.factsIngested,
          ms: meta.wallMs,
          opsPerSec: meta.opsPerSec,
        });
      } catch (error) {
        if (terminatingSignal) throw error;
        status = 'error';
        errors.push(sanitizeError(error, mask));
        progress('ingest.batch.error', { error: errors[errors.length - 1] });
      }
      results[batchKey] = {
        status,
        samples,
        stats: summarizeSamples(samples, { wallMs: meta.wallMs ?? null }),
        meta,
        lock: emptyLock(),
        rss: rss ?? zeroRss,
        errors,
      };
    }

    // 2) 单条 ingest（10k/100k corpus）：10k corpus 复用 batch 已写入的真实数据，避免重复 seeding
    for (const corpus of singleCorpora) {
      const key = `ingest.single.${corpus.facts}`;
      const meta = {
        ...common,
        mode: 'single',
        facts: 1,
        requestFacts: 1,
        corpusFacts: corpus.facts,
        sampleCount: corpus.samples,
        warmupSamples,
        chunksPerRequest: 1,
      };
      const samples = [];
      let rss = null;
      let tracker = null;
      let status = 'ok';
      const errors = [];
      try {
        // RSS 100k tracker 在 corpus seed 之前开始，覆盖 seeding + warmup + measured samples。
        tracker = startRssTracker();
        const corpusBefore = storeFacts;
        let seedRequests = 0;
        if (storeFacts < corpus.facts) {
          const initialMissing = corpus.facts - storeFacts;
          const estimatedRequests = Math.ceil(initialMissing / batch.batchSize);
          const seedStarted = performance.now();
          const progressEvery = Math.max(1, Math.floor(estimatedRequests / 10));
          progress('ingest.single.seed.start', {
            corpus: corpus.facts,
            have: storeFacts,
            missing: initialMissing,
            batchSize: batch.batchSize,
          });
          while (storeFacts < corpus.facts) {
            assertAlive('ingest.single.seed');
            const count = Math.min(batch.batchSize, corpus.facts - storeFacts);
            const request = factRequest({
              requestId: `req_seed_single_${seed}_${corpus.facts}_${seedRequests}`,
              baseIndex: indexBase,
              count,
              seed,
              grouped: true,
              groupLabel: `seed-${corpus.facts}-${seedRequests}`,
              includeChunks: false,
            });
            const response = await postIngest(sidecarUrl, hostToken, request);
            validateIngestResponse(request, response, count);
            storeFacts += count;
            indexBase += count;
            seedRequests += 1;
            if (seedRequests % progressEvery === 0) {
              progress('ingest.single.seed.progress', {
                corpus: corpus.facts,
                requests: seedRequests,
                estimatedRequests,
                facts: storeFacts,
                elapsedMs: Math.round(performance.now() - seedStarted),
              });
            }
          }
          meta.seedRequests = seedRequests;
          meta.seedMs = Math.round((performance.now() - seedStarted) * 1000) / 1000;
          progress('ingest.single.seed.done', { corpus: corpus.facts, requests: seedRequests, ms: meta.seedMs, facts: storeFacts });
        } else {
          meta.seedRequests = 0;
          meta.seedMs = 0;
          meta.seedReusedFromBatch = corpusBefore;
          progress('ingest.single.seed.reused', { corpus: corpus.facts, facts: storeFacts });
        }
        const beforeWarmup = storeFacts;
        progress('ingest.single.warmup.start', { samples: warmupSamples, corpusFacts: storeFacts });
        for (let index = 0; index < warmupSamples; index += 1) {
          assertAlive('ingest.single.warmup');
          const request = factRequest({
            requestId: `req_warm_single_${seed}_${corpus.facts}_${index}`,
            baseIndex: indexBase,
            count: 1,
            seed,
            grouped: false,
            includeChunks: true,
          });
          const response = await postIngest(sidecarUrl, hostToken, request);
          validateIngestResponse(request, response, 1);
          storeFacts += 1;
          indexBase += 1;
        }
        progress('ingest.single.warmup.done', { samples: warmupSamples });
        meta.storeFactsBeforeSamples = storeFacts;
        const startedAll = performance.now();
        const progressEvery = Math.max(1, Math.floor(corpus.samples / 10));
        progress('ingest.single.measure.start', { samples: corpus.samples, corpusFacts: storeFacts });
        try {
          for (let index = 0; index < corpus.samples; index += 1) {
            assertAlive('ingest.single');
            const request = factRequest({
              requestId: `req_perf_single_${seed}_${corpus.facts}_${index}`,
              baseIndex: indexBase,
              count: 1,
              seed,
              grouped: false,
              includeChunks: true,
            });
            const response = await postIngest(sidecarUrl, hostToken, request);
            validateIngestResponse(request, response, 1);
            samples.push(response.elapsedMs);
            storeFacts += 1;
            indexBase += 1;
            if ((index + 1) % progressEvery === 0 || index + 1 === corpus.samples) {
              progress('ingest.single.measure.progress', {
                done: index + 1,
                total: corpus.samples,
                lastMs: Math.round(response.elapsedMs * 10) / 10,
                totalMs: Math.round((performance.now() - startedAll) * 10) / 10,
              });
            }
          }
        } finally {
          rss = tracker.stop();
          tracker = null;
          meta.wallMs = Math.round((performance.now() - startedAll) * 1000) / 1000;
        }
        meta.requests = corpus.samples;
        meta.factsIngested = corpus.samples;
        meta.corpusFactsBeforeSamples = meta.storeFactsBeforeSamples;
        meta.warmupFacts = storeFacts - beforeWarmup - corpus.samples;
        meta.opsPerSec = meta.wallMs > 0 ? Math.round((samples.length * 1000 / meta.wallMs) * 1000) / 1000 : 0;
        progress('ingest.single.measure.done', {
          corpus: corpus.facts,
          samples: samples.length,
          wallMs: meta.wallMs,
          opsPerSec: meta.opsPerSec,
          storeFacts,
        });
      } catch (error) {
        if (terminatingSignal) throw error;
        status = 'error';
        errors.push(sanitizeError(error, mask));
        if (tracker) rss = tracker.stop();
        progress('ingest.single.error', { corpus: corpus.facts, error: errors[errors.length - 1] });
      }
      results[key] = {
        status,
        samples,
        stats: summarizeSamples(samples, { wallMs: meta.wallMs ?? null }),
        meta,
        lock: emptyLock(),
        rss: rss ?? zeroRss,
        errors,
      };
    }

    // 3) unique-key 诊断（真实 sidecar/capability HTTP）：保留被暴露的 O(N^2) 慢路径记录，不映射预算行。
    if (uniqueDiagKey) {
      if (capability) {
        await capability.close();
        capability = null;
      }
      const diagnostic = await runUniqueKeyDiagnostic({
        build,
        rootDir,
        storageAdapter,
        seed,
        batchSize: batch.batchSize,
        batches: uniqueCfg.batches,
        warmupSamples,
      });
      results[diagnostic.key] = diagnostic.result;
    }
  } catch (error) {
    if (terminatingSignal) throw error;
    const message = sanitizeError(error, mask);
    progress('ingest.error', { error: message });
    for (const key of expectedKeys) {
      if (!results[key]) {
        results[key] = makeError({ ...common, key, error: message }, error);
      }
    }
  } finally {
    if (capability) await capability.close();
  }
  for (const key of expectedKeys) {
    if (!results[key]) {
      results[key] = makeError({ ...common, key, error: 'missing result' }, new Error('ingest result missing'));
    }
  }
  progress('ingest.done', { keys: Object.keys(results) });
  return results;
}

// ---------------------------------------------------------------------------
// targeted resolve placeholder

export async function runResolveWorkload({ build, config, rootDir, storageAdapter }) {
  const key = 'resolve.probe';
  if (!config.resolve.probe) {
    return {
      [key]: {
        status: 'not_implemented',
        samples: [],
        stats: summarizeSamples([]),
        meta: {
          interface: {
            endpoint: '/internal/memory/v1/facts/resolve',
            method: 'POST',
            requiredBatches: [1, 16, 64],
            requiredDatasets: [10000, 100000],
            budgetRows: ['resolve.batch64.10000', 'resolve.batch64.100000', 'resolve.rebuild.100000'],
          },
          reason: 'probe disabled by config',
        },
        lock: emptyLock(),
        rss: { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 },
        errors: [],
      },
    };
  }
  const home = join(rootDir, 'resolve-probe');
  let capability = null;
  let status = 'not_implemented';
  let evidence = null;
  const errors = [];
  const mask = [[rootDir, '<tmp>']];
  try {
    progress('resolve.probe.start', {});
    capability = await createCapabilityServer({
      build,
      home,
      storageAdapter,
      deviceId: 'device-perf-resolve',
      manageMemoryRuntime: false,
    });
    const token = await capability.capabilityToken();
    const response = await postJson(`${capability.capabilityUrl}/facts/resolve`, {
      token,
      body: {
        v: 1,
        actor: { type: 'user' },
        keys: [{ key: 'perf-probe', subject: 'perf-probe', predicate: 'value' }],
        maxRecords: 1,
      },
      timeoutMs: 15_000,
    });
    const httpStatus = response.response.status;
    const code = response.payload?.error?.code ?? null;
    evidence = { httpStatus, code };
    if (httpStatus === 404 || httpStatus === 501 || code === 'not_found' || code === 'not_implemented') {
      status = 'not_implemented';
    } else if (httpStatus === 200 && response.payload?.ok === true) {
      status = 'pending_c2_2_integration';
      errors.push('endpoint responded 200; real 10k/100k resolve workload still needs C2.2 harness wiring');
    } else {
      status = 'error';
      errors.push(`unexpected /facts/resolve probe: HTTP ${httpStatus} code=${code ?? 'none'}`);
    }
    progress('resolve.probe.done', { status, evidence });
  } catch (error) {
    if (terminatingSignal) throw error;
    status = 'error';
    errors.push(sanitizeError(error, mask));
    progress('resolve.probe.error', { error: errors[errors.length - 1] });
  } finally {
    if (capability) await capability.close();
  }
  return {
    [key]: {
      status,
      samples: [],
      stats: summarizeSamples([]),
      meta: {
        interface: {
          endpoint: '/internal/memory/v1/facts/resolve',
          method: 'POST',
          requiredBatches: [1, 16, 64],
          requiredDatasets: [10000, 100000],
          budgetRows: ['resolve.batch64.10000', 'resolve.batch64.100000', 'resolve.rebuild.100000'],
        },
        reason: status === 'not_implemented'
          ? 'endpoint not available in this build; recorded explicitly, no fabricated numbers'
          : status === 'pending_c2_2_integration'
            ? 'endpoint available; real workload wiring deferred to C2.2'
            : 'probe failed',
        evidence,
      },
      lock: emptyLock(),
      rss: { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 },
      errors,
    },
  };
}

// ---------------------------------------------------------------------------

export async function runWorkerRequest(request) {
  sanitizeProcessEnv();
  const { buildDir, config, resultPath } = request;
  if (!buildDir || !config || !resultPath) throw new Error('worker request requires buildDir, config, resultPath');
  progressStartedAt = performance.now();
  workerDeadlineAt = typeof request.deadlineAt === 'number' ? request.deadlineAt : null;
  progress('worker.start', {
    commit: request.buildMeta?.commit?.slice(0, 8) ?? null,
    workloads: config.workloads,
    timeoutMs: request.timeoutMs ?? null,
    tempRoot: request.tempRoot ? 'run-scoped' : 'os.tmpdir',
  });
  const build = await loadBuild(buildDir);
  const tempParent = typeof request.tempRoot === 'string' && request.tempRoot.length > 0
    ? request.tempRoot
    : tmpdir();
  await mkdir(tempParent, { recursive: true, mode: 0o700 }).catch(() => undefined);
  const rootDir = await mkdtemp(join(tempParent, 'mebular-perf-'));
  const now = Date.now();
  const seed = config.seed ?? 20261215;
  const storageAdapter = config.storageAdapter ?? 'sqlite';
  const workloads = {};
  const workerRssTracker = startRssTracker();
  const workerStarted = performance.now();
  progress('worker.temp.ready', {});
  let rejectCancel = null;
  const cancelPromise = new Promise((_, reject) => {
    rejectCancel = reject;
  });
  cancelPromise.catch(() => undefined);
  cancelActiveRequest = (signal) => {
    rejectCancel?.(new Error(`worker cancelled by ${signal}`));
  };
  if (terminatingSignal) cancelActiveRequest(terminatingSignal);
  const runOrCancel = async (operation) => {
    if (terminatingSignal) throw new Error(`worker cancelled by ${terminatingSignal}`);
    const pending = operation();
    pending.catch(() => undefined);
    return Promise.race([pending, cancelPromise]);
  };
  try {
    const selected = config.workloads ?? [];
    for (const workload of selected) {
      assertAlive(`before:${workload}`);
      progress(`${workload}.workload.start`, {});
      const started = performance.now();
      try {
        if (workload === 'normalize') {
          Object.assign(workloads, await runOrCancel(() => runNormalizeWorkload({ build, config, rootDir, seed, now })));
        } else if (workload === 'enqueue') {
          Object.assign(workloads, await runOrCancel(() => runEnqueueWorkload({ build, buildDir, config, rootDir, seed, now })));
        } else if (workload === 'replay') {
          Object.assign(workloads, await runOrCancel(() => runReplayWorkload({ build, config, rootDir, seed, now, storageAdapter })));
        } else if (workload === 'ingest') {
          Object.assign(workloads, await runOrCancel(() => runIngestWorkload({ build, config, rootDir, seed, storageAdapter })));
        } else if (workload === 'resolve') {
          Object.assign(workloads, await runOrCancel(() => runResolveWorkload({ build, config, rootDir, storageAdapter })));
        }
      } finally {
        progress(`${workload}.workload.done`, {
          ms: Math.round((performance.now() - started) * 10) / 10,
        });
      }
    }
    progress('worker.done', {
      workloads: Object.keys(workloads),
    });
  } finally {
    cancelActiveRequest = null;
    await runAllActiveCleanups();
    const workerRss = workerRssTracker.stop();
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
    if (!terminatingSignal) {
      const result = {
        schemaVersion: 1,
        workerWallMs: Math.round((performance.now() - workerStarted) * 1000) / 1000,
        build: request.buildMeta ?? { buildDir },
        workloads,
        workerRss,
        node: process.version,
      };
      await mkdir(dirname(resultPath), { recursive: true, mode: 0o700 }).catch(() => undefined);
      await writeFile(resultPath, JSON.stringify(result), { mode: 0o600 });
    }
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    if (terminatingSignal) return;
    terminatingSignal = signal;
    progress('worker.signal', { signal });
    cancelActiveRequest?.(signal);
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--request') {
    process.stderr.write('usage: capability-perf-worker.mjs --request <request.json>\n');
    process.exitCode = 2;
    return;
  }
  const requestPath = args[1];
  const request = JSON.parse(await readFile(requestPath, 'utf8'));
  if (!await pathExists(request.buildDir)) {
    throw new Error(`buildDir does not exist: ${request.buildDir}`);
  }
  await runWorkerRequest(request);
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  try {
    await main();
  } catch (error) {
    if (terminatingSignal) {
      progress('worker.terminated', { signal: terminatingSignal });
      process.exitCode = terminatingSignal === 'SIGINT' ? 130 : 143;
    } else {
      process.stderr.write(`[perf-worker] fatal: ${sanitizeError(error)}\n`);
      process.exitCode = 1;
    }
  }
}
