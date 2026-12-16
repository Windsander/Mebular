#!/usr/bin/env node
// C2 capability benchmark worker：在单个构建上跑一轮真实 workload。
//
// - 由 scripts/bench-capability.mjs 以独立进程启动（单进程顺序执行）；buildDir 由 request 指定，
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
} from './lib/capability-bench.mjs';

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

async function seedLegacyOutbox({ outboxDir, size, seed, now }) {
  await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
  await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
  const dirs = {
    active: outboxDir,
    dead: join(outboxDir, 'dead'),
    replaced: join(outboxDir, 'replaced'),
  };
  let batch = [];
  for (let index = 0; index < size; index += 1) {
    const { dir, item } = legacyFixtureItemSpec(size, index, seed, now);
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
  deviceId = 'device-bench',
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
  const close = async () => {
    await server.close().catch(() => undefined);
    if (discovery?.pid) await stopProcess(discovery.pid);
    await app.shutdown().catch(() => undefined);
  };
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
    const errors = [];
    const meta = {
      dataset: 'legacy-5-chain-mixed-replacement-rotation',
      size,
      dirsPerRun: config.normalize.dirsPerRun,
      seed,
      api: 'BoundedOutbox.normalizeLineages (real FS)',
      reports: [],
      warmupItems: 5,
    };
    try {
      // tiny warmup fixture（真实调用 normalizeLineages，结果丢弃）
      const warmupDir = join(rootDir, `normalize-warmup-${size}`);
      const warmupOutbox = join(warmupDir, 'outbox');
      await seedLegacyOutbox({ outboxDir: warmupOutbox, size: 5, seed, now });
      const warmupBox = new build.BoundedOutbox({
        root: warmupOutbox,
        deadRoot: join(warmupOutbox, 'dead'),
        maxItems: 16,
        maxBytes: 64 * 1024 * 1024,
      });
      await warmupBox.normalizeLineages({ now: now + 1 });
      await rm(warmupDir, { recursive: true, force: true });

      for (let dirIndex = 0; dirIndex < config.normalize.dirsPerRun; dirIndex += 1) {
        const dir = join(rootDir, `normalize-${size}-${dirIndex}`);
        const outboxDir = join(dir, 'outbox');
        await seedLegacyOutbox({ outboxDir, size, seed, now });
        const outbox = new build.BoundedOutbox({
          root: outboxDir,
          deadRoot: join(outboxDir, 'dead'),
          maxItems: size + 64,
          maxBytes: 512 * 1024 * 1024,
        });
        const tracker = startRssTracker();
        const started = performance.now();
        let report;
        let elapsed = 0;
        let rssNow;
        try {
          report = await outbox.normalizeLineages({ now: now + 1000 });
        } finally {
          elapsed = performance.now() - started;
          rssNow = tracker.stop();
        }
        samples.push(elapsed);
        rss = mergeRss(rss, rssNow);
        meta.reports.push({
          normalized: report?.normalized ?? null,
          blocked: report?.blocked ?? null,
          errors: Array.isArray(report?.errors) ? report.errors.slice(0, 3) : [],
        });
        if (!report || report.blocked !== 0 || (report.errors?.length ?? 0) > 0 || report.normalized !== size) {
          throw new Error(`normalize validation failed: normalized=${report?.normalized} blocked=${report?.blocked} expected=${size}`);
        }
        await rm(dir, { recursive: true, force: true });
      }
      meta.validation = 'normalized===size && blocked===0 && errors.length===0';
    } catch (error) {
      status = 'error';
      errors.push(sanitizeError(error, mask));
    }
    results[key] = {
      status,
      samples,
      stats: summarizeSamples(samples),
      meta,
      lock: emptyLock(),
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
  const child = spawn(process.execPath, [bin, 'serve', '--home', home, '--port', '0', '--skip-handshake'], {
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
  try {
    const discovery = await waitForSidecarReady(home, { label: 'idle sidecar' });
    return { child, discovery, stdout: () => stdout, stderr: () => stderr };
  } catch (error) {
    if (!exited) await stopProcess(child.pid);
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
    // tiny warmup on a small separate dir (real lock/fsync path, discarded)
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

    const home = join(rootDir, `enqueue-${suffix}`);
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await seedActiveOutbox({ outboxDir, count: existingItems, seed, now });

    if (sidecarIdle) {
      idle = await spawnIdleSidecar({ buildDir, home });
      await delay(150);
    }
    const outbox = new build.BoundedOutbox({
      root: outboxDir,
      deadRoot: join(outboxDir, 'dead'),
      maxItems: existingItems + samples + 128,
      maxBytes: 256 * 1024 * 1024,
    });
    const lockMetrics = instrumentOutboxLocks(outbox, [
      { name: 'acquireRotationLock', kind: 'lock' },
      { name: 'withLineageLock', kind: 'lock' },
      { name: 'releaseRotationLock', kind: 'lock' },
    ]);
    const tracker = startRssTracker();
    const measured = [];
    const startedAll = performance.now();
    try {
      for (let index = 0; index < samples; index += 1) {
        const id = `ob_bench_${index}`;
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
  } catch (error) {
    status = 'error';
    errors.push(sanitizeError(error, mask));
  } finally {
    if (idle) await stopProcess(idle.discovery.pid);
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

function instrumentReplayOutbox(outbox) {
  const metrics = {
    waitMs: 0,
    conflicts: 0,
    blocked: 0,
    calls: {},
  };
  const leaseStarts = new Map();
  const settleSamples = [];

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
      } finally {
        metrics.waitMs += performance.now() - started;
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
      settleSamples.push(performance.now() - leaseStarts.get(id));
      leaseStarts.delete(id);
    } else if (result === 'skipped') {
      metrics.blocked += 1;
    }
  });

  return { metrics, settleSamples };
}

async function drainReplayOutbox({ build, outboxDir, client, items, maxPerRun, now }) {
  const outbox = new build.BoundedOutbox({
    root: outboxDir,
    deadRoot: join(outboxDir, 'dead'),
    maxItems: items + 128,
    maxBytes: 256 * 1024 * 1024,
  });
  const instrumented = instrumentReplayOutbox(outbox);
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
    capability = await createCapabilityServer({
      build,
      home,
      storageAdapter,
      deviceId: 'device-bench-replay',
      manageMemoryRuntime: false,
    });
    const token = await capability.capabilityToken();
    const client = new build.CapabilityClient({
      baseUrl: capability.capabilityUrl,
      token,
      retries: 0,
      timeoutMs: 30_000,
      retryDelayMs: 0,
    });
    if (config.replay.warmupItems > 0) {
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
      if (warmResult.thrown || (warmResult.summary?.settled ?? 0) !== config.replay.warmupItems) {
        throw new Error(`replay warmup failed: ${sanitizeError(warmResult.thrown ?? new Error('warmup did not settle'))}`);
      }
      await rm(warmDir, { recursive: true, force: true });
    }
    const outboxDir = join(rootDir, 'replay-outbox');
    await seedReplayOutbox({ outboxDir, items, now });
    const drained = await drainReplayOutbox({
      build,
      outboxDir,
      client,
      items,
      maxPerRun: settleLimit > 0 ? settleLimit : items,
      now,
    });
    samples = drained.settleSamples;
    rss = drained.rss;
    lock = drained.lock;
    meta.wallMs = Math.round(drained.wallMs * 1000) / 1000;
    meta.settled = drained.summary?.settled ?? 0;
    meta.remaining = drained.summary?.remaining ?? items;
    meta.retried = drained.summary?.retried ?? 0;
    meta.dead = drained.summary?.dead ?? 0;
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
    if (!meta.drainComplete) {
      status = 'incomplete';
      if (meta.errors.length > 0) {
        errors.push(`replay incomplete: settled=${meta.settled} remaining=${meta.remaining} retried=${meta.retried} dead=${meta.dead}`);
      }
    }
  } catch (error) {
    status = 'error';
    errors.push(sanitizeError(error, mask));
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

function factRequest({ requestId, baseIndex, count, seed }) {
  const chunks = [];
  const candidates = [];
  for (let offset = 0; offset < count; offset += 1) {
    const index = baseIndex + offset;
    const text = `bench ingest fact ${index} seed ${seed}`;
    chunks.push({
      role: 'user',
      text,
      messageId: `m_bench_${index}`,
      chunkIndex: offset,
    });
    candidates.push({
      kind: 'fact',
      domain: 'agent:bench',
      content: {
        subject: `bench-entity-${index}`,
        predicate: 'value',
        object: `bench-object-${index}`,
      },
    });
  }
  return {
    requestId,
    agentId: 'bench',
    agentName: 'Bench',
    threadId: 'th_bench',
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
    signal: AbortSignal.timeout(120_000),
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
}

async function seedIngestCorpus({ sidecarUrl, hostToken, facts, batchSize, seed, indexBase }) {
  const started = performance.now();
  let requests = 0;
  let nextIndex = indexBase;
  const totalBatches = facts / batchSize;
  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex += 1) {
    const request = factRequest({
      requestId: `req_seed_${seed}_${indexBase}_${batchIndex}`,
      baseIndex: nextIndex,
      count: batchSize,
      seed,
    });
    const response = await postIngest(sidecarUrl, hostToken, request);
    validateIngestResponse(request, response, batchSize);
    nextIndex += batchSize;
    requests += 1;
  }
  return { requests, ms: performance.now() - started, nextIndex };
}

async function runIngestSubcase({
  build,
  rootDir,
  storageAdapter,
  seed,
  label,
  facts,
  batchSize,
  warmupSamples,
  sampleLimit,
  corpusFacts = 0,
  sampleCount = 0,
  mode,
}) {
  const mask = [[rootDir, '<tmp>']];
  const errors = [];
  const samples = [];
  let rss = null;
  const meta = {
    mode,
    facts,
    batchSize,
    sampleLimit,
    warmupSamples,
    corpusFacts,
    seed,
    storageAdapter,
    sidecar: 'real sidecar process spawned via startHttpServer/memoryRuntime supervisor',
    capability: 'real Mebular + MemoryService + startHttpServer',
    extractor: 'host',
    model: 'heuristic/off (no model/embedding workload)',
  };
  let status = 'ok';
  let capability = null;
  const home = join(rootDir, `ingest-${label}`);
  try {
    capability = await createCapabilityServer({
      build,
      home,
      storageAdapter,
      deviceId: `device-bench-${label}`,
      manageMemoryRuntime: true,
    });
    const sidecarUrl = capability.discovery.url;
    const hostToken = await readTokenFile(capability.discovery.tokenFile);
    let indexBase = 1;
    if (mode === 'single') {
      if (corpusFacts > 0) {
        const seeded = await seedIngestCorpus({
          sidecarUrl,
          hostToken,
          facts: corpusFacts,
          batchSize,
          seed,
          indexBase,
        });
        meta.seed = { requests: seeded.requests, wallMs: Math.round(seeded.ms * 1000) / 1000, facts: corpusFacts };
        indexBase = seeded.nextIndex;
      }
      for (let index = 0; index < warmupSamples; index += 1) {
        const request = factRequest({
          requestId: `req_warm_single_${seed}_${index}`,
          baseIndex: indexBase,
          count: 1,
          seed,
        });
        const response = await postIngest(sidecarUrl, hostToken, request);
        validateIngestResponse(request, response, 1);
        indexBase += 1;
      }
      const tracker = startRssTracker();
      const startedAll = performance.now();
      try {
        for (let index = 0; index < sampleCount; index += 1) {
          const request = factRequest({
            requestId: `req_bench_single_${seed}_${index}`,
            baseIndex: indexBase,
            count: 1,
            seed,
          });
          const response = await postIngest(sidecarUrl, hostToken, request);
          validateIngestResponse(request, response, 1);
          samples.push(response.elapsedMs);
          indexBase += 1;
        }
      } finally {
        rss = tracker.stop();
        meta.wallMs = Math.round((performance.now() - startedAll) * 1000) / 1000;
      }
      meta.requests = sampleCount;
      meta.factsIngested = sampleCount;
    } else {
      const totalBatches = facts / batchSize;
      const measuredBatches = sampleLimit > 0 ? Math.min(sampleLimit, totalBatches) : totalBatches;
      for (let index = 0; index < warmupSamples; index += 1) {
        const request = factRequest({
          requestId: `req_warm_batch_${seed}_${index}`,
          baseIndex: indexBase,
          count: batchSize,
          seed,
        });
        const response = await postIngest(sidecarUrl, hostToken, request);
        validateIngestResponse(request, response, batchSize);
        indexBase += batchSize;
      }
      const tracker = startRssTracker();
      const startedAll = performance.now();
      try {
        for (let batchIndex = 0; batchIndex < measuredBatches; batchIndex += 1) {
          const request = factRequest({
            requestId: `req_bench_batch_${seed}_${batchIndex}`,
            baseIndex: indexBase,
            count: batchSize,
            seed,
          });
          const response = await postIngest(sidecarUrl, hostToken, request);
          validateIngestResponse(request, response, batchSize);
          samples.push(response.elapsedMs);
          indexBase += batchSize;
        }
      } finally {
        rss = tracker.stop();
        meta.wallMs = Math.round((performance.now() - startedAll) * 1000) / 1000;
      }
      meta.requests = measuredBatches;
      meta.factsIngested = measuredBatches * batchSize;
    }
    meta.opsPerSec = meta.wallMs > 0 ? Math.round((samples.length * 1000 / meta.wallMs) * 1000) / 1000 : 0;
  } catch (error) {
    status = 'error';
    errors.push(sanitizeError(error, mask));
  } finally {
    if (capability) await capability.close();
  }
  return {
    status,
    samples,
    stats: summarizeSamples(samples, { wallMs: meta.wallMs ?? null }),
    meta,
    lock: emptyLock(),
    rss: rss ?? { startBytes: 0, endBytes: 0, peakBytes: 0, deltaBytes: 0 },
    errors,
  };
}

export async function runIngestWorkload({ build, config, rootDir, seed, now, storageAdapter }) {
  const results = {};
  const { batch, singleCorpora, warmupSamples } = config.ingest;
  const batchResult = await runIngestSubcase({
    build,
    rootDir,
    storageAdapter,
    seed,
    now,
    label: 'batch',
    facts: batch.facts,
    batchSize: batch.batchSize,
    warmupSamples: Math.min(2, warmupSamples),
    sampleLimit: batch.sampleLimit,
    mode: 'batch',
  });
  const batchKey = `ingest.batch${batch.batchSize}.${batch.facts}`;
  results[batchKey] = {
    ...batchResult,
    meta: {
      ...batchResult.meta,
      requestFacts: batch.batchSize,
      totalFacts: batch.facts,
      budgetNote: '§6.1 budget table only specifies ingest single-item; batch50 recorded for visibility',
    },
  };
  for (const corpus of singleCorpora) {
    const key = `ingest.single.${corpus.facts}`;
    const result = await runIngestSubcase({
      build,
      rootDir,
      storageAdapter,
      seed,
      now,
      label: `single-${corpus.facts}`,
      facts: 1,
      batchSize: batch.batchSize,
      warmupSamples,
      sampleLimit: 0,
      corpusFacts: corpus.facts,
      sampleCount: corpus.samples,
      mode: 'single',
    });
    result.meta.requestFacts = 1;
    results[key] = result;
  }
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
    capability = await createCapabilityServer({
      build,
      home,
      storageAdapter,
      deviceId: 'device-bench-resolve',
      manageMemoryRuntime: false,
    });
    const token = await capability.capabilityToken();
    const response = await postJson(`${capability.capabilityUrl}/facts/resolve`, {
      token,
      body: {
        actor: { type: 'user' },
        keys: [{ subject: 'bench-probe', predicate: 'value' }],
        limit: 1,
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
  } catch (error) {
    status = 'error';
    errors.push(sanitizeError(error, mask));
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
  const build = await loadBuild(buildDir);
  const rootDir = await mkdtemp(join(tmpdir(), 'mebular-capability-bench-'));
  const now = Date.now();
  const seed = config.seed ?? 20261215;
  const storageAdapter = config.storageAdapter ?? 'sqlite';
  const workloads = {};
  const workerRssTracker = startRssTracker();
  const workerStarted = performance.now();
  try {
    const selected = config.workloads ?? [];
    if (selected.includes('normalize')) {
      Object.assign(workloads, await runNormalizeWorkload({ build, config, rootDir, seed, now }));
    }
    if (selected.includes('enqueue')) {
      Object.assign(workloads, await runEnqueueWorkload({ build, buildDir, config, rootDir, seed, now }));
    }
    if (selected.includes('replay')) {
      Object.assign(workloads, await runReplayWorkload({ build, config, rootDir, seed, now, storageAdapter }));
    }
    if (selected.includes('ingest')) {
      Object.assign(workloads, await runIngestWorkload({ build, config, rootDir, seed, now, storageAdapter }));
    }
    if (selected.includes('resolve')) {
      Object.assign(workloads, await runResolveWorkload({ build, config, rootDir, storageAdapter }));
    }
  } finally {
    const workerRss = workerRssTracker.stop();
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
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

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--request') {
    process.stderr.write('usage: bench-capability-worker.mjs --request <request.json>\n');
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
    process.stderr.write(`[bench-worker] fatal: ${sanitizeError(error)}\n`);
    process.exitCode = 1;
  }
}


