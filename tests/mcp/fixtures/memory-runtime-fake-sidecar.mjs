#!/usr/bin/env node
// 测试用 fake Memory Runtime sidecar。
//
// 行为由 FAKE_SIDECAR_MODE 控制：
//   ready（默认）——监听临时端口、写 discovery、SIGTERM 清理后退出；
//   crash         ——写 discovery 后很快退出，用于崩溃退避/重启上限；
//   hang          ——不写 discovery、不监听，用于启动超时；
//   slow          ——延迟 FAKE_SIDECAR_DELAY_MS 后写 discovery。
//
// 只用于测试 MCP supervisor 的进程/HTTP/discovery 生命周期，不实现任何记忆业务。

import { createServer } from 'node:http';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const home = env.MEBULAR_HOME;
const dataDir = env.MEBULAR_MEMORY_RUNTIME_HOME ?? join(home, 'memory-runtime');
const discoveryPath = join(home, 'memory-runtime.json');
const tokenPath = join(dataDir, 'host-token');
const lockPath = join(dataDir, 'start.lock');
const hostToken = env.MEBULAR_MEMORY_RUNTIME_TOKEN ?? env.FAKE_SIDECAR_HOST_TOKEN ?? 'fake-host-token-0123456789abcdef';
const mode = env.FAKE_SIDECAR_MODE ?? 'ready';
const parentFlag = process.argv.indexOf('--parent-pid');
const parentPid = parentFlag >= 0 ? Number(process.argv[parentFlag + 1]) : null;
const profileId = env.FAKE_SIDECAR_PROFILE_ID ?? 'default';
const cloudId = env.FAKE_SIDECAR_CLOUD_ID ?? null;
const startedAt = Date.now();
let sidecarMode = 'immersive';

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
writeFileSync(tokenPath, JSON.stringify({
  version: 1,
  token: hostToken,
  issuedAt: startedAt,
  expiresAt: 0,
}), { mode: 0o600 });
writeFileSync(lockPath, JSON.stringify({
  pid: process.pid,
  port: null,
  startedAt,
  updatedAt: startedAt,
  cloudId,
  profileId,
  command: 'serve',
}), { mode: 0o600 });

function readJsonEnv(name, fallback) {
  const path = env[name];
  if (typeof path !== 'string' || path.length === 0) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}

function recordAuth(req) {
  const out = env.FAKE_SIDECAR_AUTH_OUT;
  if (typeof out !== 'string' || out.length === 0) return;
  try {
    appendFileSync(out, `${JSON.stringify({
      path: req.url,
      authorization: req.headers.authorization ?? null,
      requestId: req.headers['x-request-id'] ?? null,
    })}\n`);
  } catch {
    // 测试临时目录可能已清理；记录失败不影响 sidecar 响应。
  }
}

function authorized(req) {
  const header = req.headers.authorization;
  return header === `Bearer ${hostToken}`;
}

function sendUnauthorized(res) {
  res.statusCode = 401;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: false, error: { code: 'host_token_invalid', message: 'host token 缺失或无效' } }));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function recordAdmin(req, body) {
  const out = env.FAKE_SIDECAR_ADMIN_OUT;
  if (typeof out !== 'string' || out.length === 0) return;
  try {
    appendFileSync(out, `${JSON.stringify({ method: req.method, path: req.url, body: body ?? null })}\n`);
  } catch {
    // 测试临时目录可能已清理；记录失败不影响 sidecar 响应。
  }
}

const GIB = 1024 ** 3;
const MODEL_PACKS = [
  { packId: 'qwen3-8b-instruct-q4_k_m', modelId: 'qwen3-8b-instruct', tier: 'default', displayName: 'Qwen3 8B', sizeBytes: 5_027_783_488, minMemoryBytes: 16 * GIB, minDiskBytes: 7 * GIB },
  { packId: 'qwen3-4b-instruct-q4_k_m', modelId: 'qwen3-4b-instruct', tier: 'light', displayName: 'Qwen3 4B', sizeBytes: 2_497_280_256, minMemoryBytes: 8 * GIB, minDiskBytes: 4 * GIB },
  { packId: 'qwen3-14b-instruct-q4_k_m', modelId: 'qwen3-14b-instruct', tier: 'quality', displayName: 'Qwen3 14B', sizeBytes: 9_001_752_960, minMemoryBytes: 24 * GIB, minDiskBytes: 12 * GIB },
  { packId: 'qwen3-30b-a3b-instruct-q4_k_m', modelId: 'qwen3-30b-a3b-instruct', tier: 'high', displayName: 'Qwen3 30B-A3B', sizeBytes: 18_556_685_824, minMemoryBytes: 48 * GIB, minDiskBytes: 24 * GIB },
];
const ACTIVE_PACK = 'qwen3-4b-instruct-q4_k_m';
let inferenceSource = env.FAKE_SIDECAR_MODEL_SOURCE ?? 'heuristic';
let engineState = 'stopped';
let currentInstall = null;
let currentInstallStartedAt = 0;
const installedPacks = new Set([ACTIVE_PACK]);
let activePackId = ACTIVE_PACK;
const installAutocompleteMs = Math.max(0, Number(env.FAKE_SIDECAR_INSTALL_AUTOCOMPLETE_MS ?? 0));
const installFailPacks = new Set(String(env.FAKE_SIDECAR_INSTALL_FAIL_PACKS ?? '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean));

function packInstalled(packId) {
  return installedPacks.has(packId);
}

function progressInstall() {
  if (!currentInstall) return currentInstall;
  if (!['downloading', 'verifying', 'installing'].includes(currentInstall.state)) return currentInstall;
  const elapsed = Math.max(0, Date.now() - currentInstallStartedAt);
  const failAfter = installAutocompleteMs > 0 ? Math.min(900, installAutocompleteMs) : 900;
  if (installFailPacks.has(currentInstall.packId) && elapsed >= failAfter) {
    currentInstall = {
      ...currentInstall,
      state: 'failed',
      phase: 'engine',
      progress: 0.6,
      downloadedBytes: currentInstall.totalBytes,
      updatedAt: Date.now(),
      error: { code: 'engine_install_failed', message: '推理引擎准备失败', retryable: true },
    };
    return currentInstall;
  }
  if (installAutocompleteMs > 0 && elapsed >= installAutocompleteMs) {
    installedPacks.add(currentInstall.packId);
    currentInstall = {
      ...currentInstall,
      state: 'completed',
      phase: 'engine',
      progress: 1,
      downloadedBytes: currentInstall.totalBytes,
      updatedAt: Date.now(),
      completedAt: Date.now(),
      warnings: ['model_installed', 'engine_ready'],
    };
    return currentInstall;
  }
  if (installAutocompleteMs > 0) {
    const ratio = Math.min(0.98, elapsed / installAutocompleteMs);
    const progress = Math.max(currentInstall.progress, ratio);
    const phase = ratio < 0.85 ? 'model' : 'engine';
    const state = ratio < 0.55 ? 'downloading' : ratio < 0.85 ? 'verifying' : 'installing';
    currentInstall = {
      ...currentInstall,
      state,
      phase,
      progress,
      downloadedBytes: Math.round(currentInstall.totalBytes * progress),
      speedBytesPerSecond: Math.max(1, Math.round(currentInstall.totalBytes / (installAutocompleteMs / 1000))),
      etaMs: Math.max(0, installAutocompleteMs - elapsed),
      updatedAt: Date.now(),
    };
  }
  return currentInstall;
}

function engineView() {
  return {
    state: engineState,
    apiToken: 'UNLISTED_API_TOKEN',
    health: engineState === 'running' ? 'ok' : 'unknown',
    packId: engineState === 'running' ? activePackId : null,
    modelId: engineState === 'running'
      ? MODEL_PACKS.find((pack) => pack.packId === activePackId)?.modelId ?? null
      : null,
    crashCount: 0,
    restartCount: 0,
    lastError: null,
    installed: true,
    release: 'b12017',
    platform: 'darwin',
    arch: 'arm64',
    binaryReady: true,
    reason: null,
  };
}

function activeView() {
  return {
    source: inferenceSource,
    apiToken: 'UNLISTED_API_TOKEN',
    clientSecret: 'UNLISTED_CLIENT_SECRET',
    keyRef: 'TEST_MODEL_KEY',
    baseUrl: 'https://secret.example.invalid/v1',
    modelPath: '/private/models/secret.gguf',
    packId: inferenceSource === 'local' ? activePackId : null,
    modelId: inferenceSource === 'local'
      ? MODEL_PACKS.find((pack) => pack.packId === activePackId)?.modelId ?? null
      : null,
    engine: engineView(),
  };
}

function installJob(state = 'downloading', packId = ACTIVE_PACK) {
  const pack = MODEL_PACKS.find((entry) => entry.packId === packId);
  return {
    schema: 1,
    apiKey: 'TEST_MODEL_KEY',
    clientSecret: 'UNLISTED_CLIENT_SECRET',
    installPath: '/private/models/install',
    jobId: 'job_fake_0001',
    packId,
    modelId: pack?.modelId ?? 'qwen3-4b-instruct',
    state,
    phase: 'model',
    progress: state === 'completed' ? 1 : 0.25,
    totalBytes: pack?.sizeBytes ?? 100,
    downloadedBytes: Math.round((pack?.sizeBytes ?? 100) * (state === 'completed' ? 1 : 0.25)),
    speedBytesPerSecond: 10_485_760,
    etaMs: 7500,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: state === 'completed' ? Date.now() : null,
    error: null,
    warnings: [],
  };
}

function catalogView() {
  progressInstall();
  return {
    hardware: {
      platform: 'darwin',
      arch: 'arm64',
      osVersion: 'test',
      cpuModel: 'Apple M3',
      cpuCores: 8,
      totalMemoryBytes: 16 * 1024 ** 3,
      freeMemoryBytes: 8 * 1024 ** 3,
      diskAvailableBytes: 100 * 1024 ** 3,
      diskTotalBytes: 500 * 1024 ** 3,
      gpu: { vendor: 'apple', name: 'Apple M3', vramBytes: null, unifiedMemory: true },
      detectedAt: 0,
      warnings: [],
    },
    recommended: {
      kind: 'local',
      rawContent: 'RAW_MODEL_SECRET',
      packId: 'qwen3-8b-instruct-q4_k_m',
      modelId: 'qwen3-8b-instruct',
      tier: 'default',
      reason: 'default',
      warnings: [],
      alternatives: [ACTIVE_PACK],
    },
    packs: MODEL_PACKS.map((pack) => ({
      ...pack,
      apiKey: 'TEST_MODEL_KEY',
      endpoint: 'https://secret.example.invalid/v1',
      binaryPath: '/private/engine/llama-server',
      description: '',
      quantization: 'Q4_K_M',
      contextLength: 32768,
      estimatedDownloadBytes: pack.sizeBytes,
      requirements: {
        platforms: ['darwin', 'linux', 'win32'],
        architectures: null,
        minMemoryBytes: pack.minMemoryBytes,
        recommendedMemoryBytes: pack.minMemoryBytes * 1.5,
        minDiskBytes: pack.minDiskBytes,
        gpu: 'optional',
      },
      state: packInstalled(pack.packId) ? 'installed' : 'not_installed',
      installed: packInstalled(pack.packId),
      installedBytes: packInstalled(pack.packId) ? pack.sizeBytes : 0,
      expectedBytes: pack.sizeBytes,
      verifiedAt: null,
      manifest: { available: true, error: null },
      supported: pack.packId === 'qwen3-14b-instruct-q4_k_m' ? null : true,
      active: inferenceSource === 'local' && pack.packId === activePackId,
      install: currentInstall,
      warnings: [],
    })),
    active: activeView(),
    providers: [
      { id: 'heuristic', kind: 'builtin', configured: true, available: true, active: inferenceSource === 'heuristic', reason: null, clientSecret: 'UNLISTED_CLIENT_SECRET' },
      { id: 'host', kind: 'host', configured: true, available: true, active: inferenceSource === 'host', reason: null },
      { id: 'local', kind: 'local-engine', configured: true, available: true, active: inferenceSource === 'local', reason: null },
      { id: 'api', kind: 'remote', configured: false, available: false, active: inferenceSource === 'api', reason: 'api_not_configured' },
    ],
    install: currentInstall,
    engine: {
      state: 'installed',
      installed: true,
      release: 'b12017',
      platform: 'darwin',
      arch: 'arm64',
      asset: 'llama-b12017-bin-macos-arm64.tar.gz',
      binaryReady: true,
      reason: null,
      progress: 1,
      installedAt: 0,
      verifiedAt: 0,
      supported: true,
    },
    warnings: [],
  };
}

function statusView() {
  progressInstall();
  return {
    debug: {
      installPath: '/private/models/install',
      enginePath: '/private/engine/llama-server',
      api_key: 'TEST_MODEL_KEY',
    },
    active: activeView(),
    engine: engineView(),
    install: currentInstall,
    recommended: catalogView().recommended,
    installedPackIds: [...installedPacks],
    warnings: [],
  };
}

function sendEnvelope(res, status, data, warnings = []) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, data, warnings, degraded: false }));
}

function sendError(res, status, code, message) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: false, error: { code, message, retryable: false } }));
}

const defaultTrace = {
  id: 'tr_fake_0001',
  recallId: 'rr_fake_0001',
  schema: 2,
  at: Date.now() - 60_000,
  agentId: 'opencode',
  threadId: 'th_fake',
  queryHash: 'fake-hash',
  queryPreview: 'fake query preview',
  rawContent: 'RAW_TRACE_SECRET',
  apiToken: 'UNLISTED_API_TOKEN',
  domains: ['notes'],
  silenceReason: null,
  degraded: false,
  feedback: null,
  decision: {
    action: 'speak',
    depth: 'detail',
    confidence: 0.88,
    reason: 'high_relevance',
    policyVersion: 'v0-rules',
    enforced: true,
  },
  applied: { action: 'speak', depth: 'detail', fragments: 1 },
  outcome: { kind: 'accepted', at: Date.now() - 30_000, source: 'host', confidence: 0.8 },
  outcomeHistory: [
    { kind: 'ignored', at: Date.now() - 45_000, source: 'heuristic' },
    { kind: 'accepted', at: Date.now() - 30_000, source: 'host', confidence: 0.8 },
  ],
  counts: { candidates: 1, expansions: 1, injected: 1, tokens: 12 },
  timing: { totalMs: 9 },
  model: {
    query: 'fake-query-model',
    embedding: 'fake-embedding-model',
    extractor: 'fake-extractor-model',
    tookMs: 3,
    rawContent: 'RAW_TRACE_SECRET',
  },
};

const defaultTraceDetail = {
  ...defaultTrace,
  hits: [{ id: 'memory-fake-1', type: 'fact', score: 0.91, rank: 1 }],
  cue: { topics: ['fake topic'], entities: [{ name: 'Mebular', type: 'product' }] },
  candidates: [{
    id: 'memory-fake-1',
    rawContent: 'RAW_TRACE_SECRET',
    type: 'fact',
    domain: 'agent:opencode',
    owner: { role: 'agent', ownerId: 'opencode', domain: 'agent:opencode', agentName: 'OpenCode' },
    provenance: { source: 'runtime', extractor: 'heuristic', hostId: 'h_fake' },
    confidence: 0.91,
    score: 0.91,
    rank: 1,
  }],
  expansions: [{ sourceId: 'memory-fake-1', reason: 'exact_value', status: 'ok' }],
  injected: [{
    fragmentId: 'mf_fake_1',
    sourceId: 'memory-fake-1',
    layer: 'detail',
    tokens: 12,
    citations: ['memory-fake-1'],
    confidence: 0.91,
    owner: { role: 'agent', ownerId: 'opencode', domain: 'agent:opencode', agentName: 'OpenCode' },
    provenance: { source: 'runtime', extractor: 'heuristic', hostId: 'h_fake' },
  }],
};

const record = {
  argv: process.argv.slice(2),
  pid: process.pid,
  env: {
    MEBULAR_HOME: home,
    MEBULAR_MEMORY_RUNTIME_HOME: dataDir,
    MEBULAR_CAPABILITY_TOKEN: env.MEBULAR_CAPABILITY_TOKEN ?? null,
    MEBULAR_MEMORY_RUNTIME_TOKEN: env.MEBULAR_MEMORY_RUNTIME_TOKEN ?? null,
    MEBULAR_MEMORY_RUNTIME_ADMIN_TOKEN: env.MEBULAR_MEMORY_RUNTIME_ADMIN_TOKEN ?? null,
    MEBULAR_MCP_URL: env.MEBULAR_MCP_URL ?? null,
  },
};
if (typeof env.FAKE_SIDECAR_ENV_OUT === 'string' && env.FAKE_SIDECAR_ENV_OUT.length > 0) {
  writeFileSync(env.FAKE_SIDECAR_ENV_OUT, JSON.stringify(record), { mode: 0o600 });
}
if (typeof env.FAKE_SIDECAR_SPAWNS_OUT === 'string' && env.FAKE_SIDECAR_SPAWNS_OUT.length > 0) {
  appendFileSync(env.FAKE_SIDECAR_SPAWNS_OUT, `${process.pid}\n`);
}

function writeDiscovery(port) {
  const base = `http://127.0.0.1:${port}/memory-runtime/v1`;
  const discovery = {
    schema: 1,
    kind: 'mebular-memory-runtime',
    pid: process.pid,
    ...(Number.isInteger(parentPid) && parentPid > 0 ? { parentPid } : {}),
    host: '127.0.0.1',
    port,
    url: base,
    healthUrl: `${base}/health`,
    cloudId,
    profileId,
    runtimeVersion: '0.3.0',
    apiVersion: 1,
    capabilityApiVersion: 1,
    minMcpVersion: '0.3.0',
    maxMcpVersion: '0.3.x',
    state: sidecarMode === 'immersive' ? 'ready' : 'stopped',
    mode: sidecarMode,
    degraded: sidecarMode !== 'immersive',
    tokenFile: tokenPath,
    startedAt,
    updatedAt: Date.now(),
    capabilities: {
      ingest: false,
      recall: false,
      context: false,
      checkpoint: false,
      compact: false,
      self: false,
      models: ['heuristic'],
    },
  };
  const tmp = `${discoveryPath}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(discovery), { mode: 0o600 });
  renameSync(tmp, discoveryPath);
  writeFileSync(lockPath, JSON.stringify({
    pid: process.pid,
    port,
    startedAt,
    updatedAt: Date.now(),
    cloudId,
    profileId,
    command: 'serve',
  }), { mode: 0o600 });
}

const heartbeatMs = Math.max(10, Number(env.FAKE_SIDECAR_HEARTBEAT_MS ?? 50));
function enterDormant() {
  sidecarMode = 'mcp';
  if (env.FAKE_SIDECAR_RECOVER_ON_CAPABILITY_FILE !== '1') return;
  try {
    const record = JSON.parse(readFileSync(join(dataDir, 'capability-token'), 'utf-8'));
    if (record?.version === 1 && typeof record?.token === 'string' && record.token.length > 0) {
      sidecarMode = 'immersive';
      writeDiscovery(server.address().port);
    }
  } catch {
    // capability 仍撤销：保持 dormant，不猜端口、不恢复准入。
  }
}
const heartbeat = setInterval(() => {
  if (!server || exiting) return;
  let current;
  try {
    current = JSON.parse(readFileSync(discoveryPath, 'utf-8'));
  } catch (error) {
    // 只有 discovery 真被删除（测试/stop 主动删除）才进入 dormant；
    // Windows 上瞬时 EBUSY/EPERM/半写读取不能把自身永久打成 mcp。
    if (error?.code === 'ENOENT') enterDormant();
    return;
  }
  if (current?.pid !== process.pid || current?.startedAt !== startedAt) {
    sidecarMode = 'mcp';
    return;
  }
  try {
    writeDiscovery(server.address().port);
  } catch {
    // Windows 文件索引/杀软可能让 rename 短暂失败；下一 tick 重试，保持 immersive。
  }
}, heartbeatMs);
heartbeat.unref();

function cleanup() {
  clearInterval(heartbeat);
  if (parentWatch) clearInterval(parentWatch);
  try {
    const current = JSON.parse(readFileSync(discoveryPath, 'utf-8'));
    if (current?.pid === process.pid) rmSync(discoveryPath, { force: true });
  } catch {
    // ignore
  }
  try {
    const current = JSON.parse(readFileSync(lockPath, 'utf-8'));
    if (current?.pid === process.pid && current?.startedAt === startedAt) rmSync(lockPath, { force: true });
  } catch {
    // ignore
  }
}

let server = null;
let exiting = false;
function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  cleanup();
  if (server) {
    server.close(() => process.exit(code));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(code), 200).unref();
  } else {
    process.exit(code);
  }
}

process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));
process.once('exit', cleanup);
const parentWatch = Number.isInteger(parentPid) && parentPid > 0
  ? setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      shutdown(0);
    }
  }, Math.max(20, Number(env.FAKE_SIDECAR_PARENT_CHECK_MS ?? 50)))
  : null;
parentWatch?.unref();

if (mode === 'hang') {
  setInterval(() => undefined, 60_000);
} else if (mode === 'crash') {
  server = createServer((req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      state: 'ready',
      mode: 'immersive',
      ready: true,
      degraded: false,
      pid: process.pid,
      profileId,
      cloudId,
    }));
  });
  server.listen(0, '127.0.0.1', () => {
    writeDiscovery(server.address().port);
    setTimeout(() => shutdown(1), Math.max(1, Number(env.FAKE_SIDECAR_EXIT_AFTER_MS ?? 30)));
  });
} else {
  server = createServer(async (req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    const path = String(req.url ?? '');
    if (path.endsWith('/health')) {
      res.end(JSON.stringify({
        ok: true,
        state: sidecarMode === 'immersive' ? 'ready' : 'stopped',
        mode: sidecarMode,
        ready: sidecarMode === 'immersive',
        degraded: sidecarMode !== 'immersive',
        pid: process.pid,
        profileId,
        cloudId,
      }));
      return;
    }
    if (path.includes('/memory-runtime/v1/')) {
      recordAuth(req);
      if (!authorized(req)) {
        sendUnauthorized(res);
        return;
      }
      const pathname = new URL(path, 'http://127.0.0.1').pathname;
      const relative = pathname.slice(pathname.indexOf('/memory-runtime/v1/') + '/memory-runtime/v1/'.length);
      if (relative === 'status') {
        sendEnvelope(res, 200, {
          mode: sidecarMode,
          state: sidecarMode === 'immersive' ? 'ready' : 'stopped',
          pid: process.pid,
          identity: { cloudId, profileId, hostId: 'h_fake' },
          runtimeVersion: '0.3.0',
          degraded: sidecarMode !== 'immersive',
          capability: {
            reachable: sidecarMode === 'immersive',
            version: 1,
            lastOkAt: sidecarMode === 'immersive' ? Date.now() : null,
            error: sidecarMode === 'immersive' ? null : 'capability_disabled',
          },
          model: {
            configured: inferenceSource,
            active: inferenceSource,
            degraded: false,
            reason: null,
            sources: ['heuristic', 'host'],
          },
        });
        return;
      }
      const diagnosticRead = (req.method === 'GET' || req.method === 'HEAD')
        && (['version', 'status', 'inference', 'models', 'traces'].includes(relative)
          || relative.startsWith('traces/'));
      if (sidecarMode !== 'immersive' && !diagnosticRead) {
        sendError(res, 409, 'mode_mismatch', 'fake sidecar 已休眠');
        return;
      }
      if (relative === 'models') {
        recordAdmin(req);
        sendEnvelope(res, 200, catalogView());
        return;
      }
      if (relative === 'inference') {
        recordAdmin(req);
        sendEnvelope(res, 200, {
          ...statusView(),
          config: { source: inferenceSource },
          providers: catalogView().providers,
        });
        return;
      }
      if (relative === 'inference/settings') {
        const body = await readBody(req);
        recordAdmin(req, body);
        if (body?.source === 'local') {
          sendError(res, 400, 'pack_required', 'local 来源必须通过模型包激活设置');
          return;
        }
        if (!['heuristic', 'host', 'api', 'auto'].includes(body?.source)) {
          sendError(res, 400, 'invalid_request', 'source 必须是 heuristic/host/api/auto');
          return;
        }
        inferenceSource = body.source;
        if (inferenceSource !== 'local') engineState = 'stopped';
        sendEnvelope(res, 200, {
          ...statusView(),
          config: { source: inferenceSource },
          providers: catalogView().providers,
        });
        return;
      }
      if (relative.startsWith('models/')) {
        const parts = relative.split('/');
        const packId = decodeURIComponent(parts[1] ?? '');
        const action = parts[2] ?? 'status';
        if (!MODEL_PACKS.some((pack) => pack.packId === packId)) {
          sendError(res, 404, 'unknown_pack', '未知模型包');
          return;
        }
        if (action === 'status') {
          recordAdmin(req);
          progressInstall();
          const pack = MODEL_PACKS.find((entry) => entry.packId === packId);
          sendEnvelope(res, 200, {
            packId,
            modelId: pack.modelId,
            displayName: pack.displayName,
            state: packInstalled(packId) ? 'installed' : 'not_installed',
            installed: packInstalled(packId),
            installedBytes: packInstalled(packId) ? pack.sizeBytes : 0,
            expectedBytes: pack.sizeBytes,
            verified: null,
            verifiedAt: null,
            manifest: { available: true, error: null },
            supported: true,
            active: inferenceSource === 'local' && packId === activePackId,
            install: currentInstall,
            engine: engineView(),
            warnings: [],
          });
          return;
        }
        const body = await readBody(req);
        recordAdmin(req, body);
        if (action === 'install') {
          currentInstall = installJob('downloading', packId);
          currentInstallStartedAt = Date.now();
          sendEnvelope(res, 202, currentInstall);
          return;
        }
        if (action === 'activate') {
          if (!packInstalled(packId)) {
            sendError(res, 409, 'not_installed', '模型包未安装');
            return;
          }
          inferenceSource = 'local';
          activePackId = packId;
          engineState = 'running';
          sendEnvelope(res, 200, {
            activated: true,
            active: 'local',
            packId,
            modelId: MODEL_PACKS.find((entry) => entry.packId === packId)?.modelId ?? null,
            reason: null,
            warnings: [],
            engine: engineView(),
            restartRequired: false,
          });
          return;
        }
        if (action === 'deactivate') {
          inferenceSource = 'heuristic';
          if (activePackId === packId) activePackId = ACTIVE_PACK;
          engineState = 'stopped';
          sendEnvelope(res, 200, {
            activated: false,
            active: 'heuristic',
            packId,
            modelId: null,
            reason: null,
            warnings: [],
            engine: engineView(),
            restartRequired: false,
          });
          return;
        }
        if (action === 'start') {
          engineState = 'running';
          sendEnvelope(res, 200, {
            packId,
            started: true,
            stopped: false,
            reason: null,
            warnings: [],
            engine: engineView(),
          });
          return;
        }
        if (action === 'stop') {
          engineState = 'stopped';
          sendEnvelope(res, 200, {
            packId,
            started: false,
            stopped: true,
            reason: null,
            warnings: [],
            engine: engineView(),
          });
          return;
        }
        if (action === 'remove') {
          const wasActive = inferenceSource === 'local' && packId === activePackId;
          installedPacks.delete(packId);
          if (wasActive) {
            inferenceSource = 'heuristic';
            activePackId = ACTIVE_PACK;
            engineState = 'stopped';
          }
          sendEnvelope(res, 200, {
            packId,
            removed: true,
            wasActive,
            warnings: [],
          });
          return;
        }
        sendError(res, 404, 'not_found', '未知模型操作');
        return;
      }
      if (relative.startsWith('installs/')) {
        const parts = relative.split('/');
        const jobId = decodeURIComponent(parts[1] ?? '');
        if (parts[2] === 'cancel') {
          recordAdmin(req);
          currentInstall = installJob('cancelled', currentInstall?.packId ?? ACTIVE_PACK);
          sendEnvelope(res, 200, currentInstall);
          return;
        }
        if (currentInstall && currentInstall.jobId === jobId) {
          progressInstall();
          sendEnvelope(res, 200, currentInstall);
          return;
        }
        sendError(res, 404, 'install_not_found', '安装任务不存在');
        return;
      }
      if (relative === 'traces') {
        const traces = readJsonEnv('FAKE_SIDECAR_TRACES_FILE', [defaultTrace]);
        const list = Array.isArray(traces) ? traces : Array.isArray(traces?.traces) ? traces.traces : [];
        res.end(JSON.stringify({ ok: true, data: { traces: list, total: list.length, warnings: [], degraded: false } }));
        return;
      }
      if (relative.startsWith('traces/')) {
        const fixture = readJsonEnv('FAKE_SIDECAR_TRACE_DETAIL_FILE', defaultTraceDetail);
        const requestedId = decodeURIComponent(relative.slice('traces/'.length));
        const detail = fixture && typeof fixture === 'object' && fixture.byId && typeof fixture.byId === 'object'
          ? fixture.byId[requestedId] ?? null
          : fixture;
        if (!detail) {
          sendError(res, 404, 'trace_not_found', '轨迹不存在');
          return;
        }
        // 模拟未来 sidecar 回归：即使响应里误带令牌字段，MCP 代理也必须剥离。
        res.end(JSON.stringify({
          ok: true,
          data: {
            ...detail,
            debug: {
              authorization: req.headers.authorization ?? null,
              tokenFile: tokenPath,
              token: hostToken,
            },
          },
        }));
        return;
      }
      if (relative.startsWith('recall/') && relative.endsWith('/outcome')) {
        const body = await readBody(req);
        const traceId = relative.split('/')[1] ?? '';
        const expectedAdmin = String(env.MEBULAR_MEMORY_RUNTIME_ADMIN_TOKEN ?? '');
        const adminHeader = String(req.headers['x-mebular-admin-token'] ?? '');
        const adminTokenMatches = expectedAdmin.length > 0 && adminHeader === expectedAdmin;
        const out = env.FAKE_SIDECAR_OUTCOME_OUT;
        if (typeof out === 'string' && out.length > 0) {
          // 只记录布尔/枚举，不记录 admin secret / host token / raw 正文。
          appendFileSync(out, `${JSON.stringify({
            traceId,
            body,
            source: body.source ?? null,
            adminTokenPresent: adminHeader.length > 0,
            adminTokenMatches,
            hostApp: String(req.headers['x-mebular-host-app'] ?? ''),
            channel: String(req.headers['x-mebular-outcome-channel'] ?? ''),
          })}\n`);
        }
        if (!adminTokenMatches || body.source !== 'console') {
          sendError(res, 403, 'outcome_source_invalid', 'console outcome 需要独立 admin token');
          return;
        }
        sendEnvelope(res, 200, {
          traceId,
          outcome: { kind: body.kind, source: 'console', at: Date.now() },
          duplicate: false,
          recorded: true,
          withinWindow: true,
          warnings: [],
          degraded: false,
        });
        return;
      }
      if (relative.startsWith('recall/') && relative.endsWith('/feedback')) {
        const body = await readBody(req);
        const traceId = relative.split('/')[1] ?? '';
        const out = env.FAKE_SIDECAR_FEEDBACK_OUT;
        if (typeof out === 'string' && out.length > 0) {
          appendFileSync(out, `${JSON.stringify({ traceId, body })}\n`);
        }
        res.end(JSON.stringify({
          ok: true,
          data: {
            traceId,
            feedback: { useful: body.useful === true, at: Date.now() },
            quarantined: [],
            warnings: [],
            degraded: false,
          },
        }));
        return;
      }
      if (relative === 'intervention/reset') {
        const body = await readBody(req);
        const out = env.FAKE_SIDECAR_INTERVENTION_OUT;
        if (typeof out === 'string' && out.length > 0) {
          appendFileSync(out, `${JSON.stringify({ method: req.method, path: pathname, body })}\n`);
        }
        const failStatus = Number(env.FAKE_SIDECAR_INTERVENTION_STATUS ?? 0);
        if (Number.isInteger(failStatus) && failStatus >= 400) {
          sendError(res, failStatus, 'intervention_reset_unavailable', '介入策略重置不可用');
          return;
        }
        sendEnvelope(res, 200, { reset: true, policyVersion: 'v0-rules', at: Date.now() });
        return;
      }
    }
    res.end(JSON.stringify({ ok: true }));
  });
  const start = () => server.listen(0, '127.0.0.1', () => writeDiscovery(server.address().port));
  if (mode === 'slow') {
    setTimeout(start, Math.max(0, Number(env.FAKE_SIDECAR_DELAY_MS ?? 300)));
  } else {
    start();
  }
}
