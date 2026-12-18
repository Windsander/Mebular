// C2.3 admin config HTTP: internal reconcilePlanner fields strict write validation,
// lifecycle isolation, live config update + >750 warning.

import { describe, it, expect, afterEach } from '@jest/globals';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/memory-runtime-fake-sidecar.mjs', import.meta.url));
const dirs = [];
const servers = [];
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

afterEach(async () => {
  while (servers.length > 0) await servers.pop().close().catch(() => undefined);
  while (dirs.length > 0) await rm(dirs.pop(), { recursive: true, force: true });
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c23-config-http-'));
  dirs.push(dir);
  return dir;
}

const fakeApp = {
  deviceId: 'device-fake',
  isInitialized: () => true,
  storage: { listNodes: async () => [] },
  graph: { getNode: async () => null },
  getNamespaceDirectory: async () => [],
  getBlockedDevices: async () => [],
  getDeviceNames: async () => ({}),
  getConvergenceStatus: () => null,
};
const fakeService = {
  status: async () => ({
    running: false, pendingEventCount: 0, deviceId: 'device-fake',
    peerId: null, listenAddrs: [], relays: [],
  }),
};

async function start({ enabled, onReconcileSupervisor = null }) {
  const home = await tempDir();
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  delete process.env.MEBULAR_CAPABILITY_TOKEN;
  const initialConfig = {
    memoryRuntime: { enabled, command: FAKE, startTimeoutMs: 3000 },
    mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
  };
  await writeFile(join(home, 'config.json'), JSON.stringify(initialConfig, null, 2), 'utf-8');
  const server = await startHttpServer({
    home,
    app: fakeApp,
    service: fakeService,
    config: initialConfig,
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    writesEnabled: true,
    manageMemoryRuntime: true,
    ...(onReconcileSupervisor ? { onReconcileSupervisor } : {}),
  });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  return { home, server, base };
}

async function authHeaders(base) {
  const consoleResponse = await fetch(`${base}/console/`);
  const csrf = consoleResponse.headers.get('x-mebular-csrf');
  const cookie = consoleResponse.headers.get('set-cookie')?.split(';')[0];
  return { 'content-type': 'application/json', 'x-mebular-csrf': csrf, cookie };
}

async function patchConfig(base, patch) {
  const response = await fetch(`${base}/admin/api/config`, {
    method: 'POST',
    headers: await authHeaders(base),
    body: JSON.stringify({ patch }),
  });
  return { status: response.status, body: await response.json() };
}

async function overview(base) {
  const response = await fetch(`${base}/admin/api/overview`);
  expect(response.status).toBe(200);
  return response.json();
}

async function waitFor(check, { timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

describe('C2.3 reconcilePlanner config HTTP write contract', () => {
  it('enabled=false: write internal fields updates file+live config without sidecar lifecycle; >750 warning', async () => {
    const { home, base } = await start({ enabled: false });
    expect(existsSync(join(home, 'memory-runtime'))).toBe(false);
    const ok = await patchConfig(base, {
      'memoryRuntime.reconcilePlanner.timeoutMs': 1200,
      'memoryRuntime.reconcilePlanner.maxInputSides': 8,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.applied).toEqual(expect.arrayContaining([
      'memoryRuntime.reconcilePlanner.timeoutMs', 'memoryRuntime.reconcilePlanner.maxInputSides',
    ]));
    expect(ok.body.warnings).toContain('reconcile_planner_timeout_above_tick_cap');
    expect(ok.body.config.memoryRuntime.reconcilePlanner).toEqual({ timeoutMs: 1200, maxInputSides: 8 });
    const saved = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
    expect(saved.memoryRuntime.reconcilePlanner).toEqual({ timeoutMs: 1200, maxInputSides: 8 });
    // Writing these fields must NOT trigger sidecar lifecycle (disabled stays disabled, zero dirs).
    expect(existsSync(join(home, 'memory-runtime'))).toBe(false);
    const after = await patchConfig(base, { 'memoryRuntime.reconcilePlanner.maxInputSides': 16 });
    expect(after.status).toBe(200);
    expect(after.body.warnings).toBeUndefined();
    expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8')).memoryRuntime.reconcilePlanner)
      .toEqual({ timeoutMs: 1200, maxInputSides: 16 });
  }, 20000);

  it('enabled=true: write internal fields keeps sidecar pid/discovery unchanged and updates live config snapshot', async () => {
    let reconcileSupervisor = null;
    const { home, base } = await start({
      enabled: true,
      onReconcileSupervisor: (supervisor) => { reconcileSupervisor = supervisor; },
    });
    const ready = await waitFor(async () => {
      const body = await overview(base);
      return body.memoryRuntime?.state === 'ready' ? body.memoryRuntime : null;
    }, { timeoutMs: 15000 });
    expect(reconcileSupervisor).toBeTruthy();
    const runtimeSupervisor = reconcileSupervisor.sidecarSupervisor;
    const pidBefore = ready.pid;
    let startCalls = 0;
    let stopCalls = 0;
    const originalStart = runtimeSupervisor.start.bind(runtimeSupervisor);
    const originalStop = runtimeSupervisor.stop.bind(runtimeSupervisor);
    runtimeSupervisor.start = async (...args) => { startCalls += 1; return originalStart(...args); };
    runtimeSupervisor.stop = async (...args) => { stopCalls += 1; return originalStop(...args); };

    const ok = await patchConfig(base, {
      'memoryRuntime.reconcilePlanner.timeoutMs': 650,
      'memoryRuntime.reconcilePlanner.maxInputSides': 8,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.warnings).toBeUndefined();
    expect(reconcileSupervisor.getConfig().memoryRuntime.reconcilePlanner)
      .toEqual({ timeoutMs: 650, maxInputSides: 8 });
    expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))
      .memoryRuntime.reconcilePlanner).toEqual({ timeoutMs: 650, maxInputSides: 8 });
    expect(existsSync(join(home, 'memory-runtime.json'))).toBe(true);
    const afterReady = await overview(base);
    expect(afterReady.memoryRuntime.pid).toBe(pidBefore);
    expect(afterReady.memoryRuntime.state).toBe('ready');
    expect(startCalls).toBe(0);
    expect(stopCalls).toBe(0);
  }, 30000);

  it('strict rejection: legacy enabled/mode + unknown + out-of-range/type errors 400 and file/live unchanged', async () => {
    const { home, base } = await start({ enabled: false });
    const initial = await patchConfig(base, {
      'memoryRuntime.reconcilePlanner.timeoutMs': 750,
      'memoryRuntime.reconcilePlanner.maxInputSides': 16,
    });
    expect(initial.status).toBe(200);
    const rawBefore = await readFile(join(home, 'config.json'), 'utf8');
    const badPatches = [
      [{ 'memoryRuntime.reconcilePlanner.enabled': true }, /reconcile_planner_gate_ignored/],
      [{ 'memoryRuntime.reconcilePlanner.mode': 'model' }, /reconcile_planner_gate_ignored/],
      [{ 'memoryRuntime.reconcilePlanner.unknown': 1 }, /unknown_config_path/],
      [{ 'memoryRuntime.reconcilePlanner.timeoutMs': 49 }, /超出范围/],
      [{ 'memoryRuntime.reconcilePlanner.timeoutMs': 2001 }, /超出范围/],
      [{ 'memoryRuntime.reconcilePlanner.timeoutMs': 500.5 }, /整数/],
      [{ 'memoryRuntime.reconcilePlanner.timeoutMs': '750' }, /整数/],
      [{ 'memoryRuntime.reconcilePlanner.maxInputSides': 1 }, /超出范围/],
      [{ 'memoryRuntime.reconcilePlanner.maxInputSides': 17 }, /超出范围/],
      [{ 'memoryRuntime.reconcilePlanner.maxInputSides': 2.5 }, /整数/],
    ];
    for (const [patch, pattern] of badPatches) {
      const response = await patchConfig(base, patch);
      expect(response.status).toBe(400);
      expect(response.body.error).toBe('bad_request');
      const serialized = JSON.stringify(response.body);
      expect(serialized).toMatch(pattern);
      expect(await readFile(join(home, 'config.json'), 'utf8')).toBe(rawBefore);
    }
    // boundaries accepted, still no clamp
    const bounds = await patchConfig(base, {
      'memoryRuntime.reconcilePlanner.timeoutMs': 50,
      'memoryRuntime.reconcilePlanner.maxInputSides': 2,
    });
    expect(bounds.status).toBe(200);
    const upper = await patchConfig(base, {
      'memoryRuntime.reconcilePlanner.timeoutMs': 2000,
      'memoryRuntime.reconcilePlanner.maxInputSides': 16,
    });
    expect(upper.status).toBe(200);
    expect(upper.body.warnings).toContain('reconcile_planner_timeout_above_tick_cap');
    expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))
      .memoryRuntime.reconcilePlanner).toEqual({ timeoutMs: 2000, maxInputSides: 16 });
  }, 30000);
});
