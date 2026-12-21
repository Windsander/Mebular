// sidecar 进程集成：serve 启动、写 discovery、health/status、优雅停止；
// capability 握手（fake MCP）与版本不兼容退出码。

import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  getSidecarStatus,
  getSidecarVersion,
  isSidecarProcessAlive,
  startSidecar,
  type SidecarHandle,
  type StartSidecarOptions,
} from '../../src/sidecar/main.js';
import { SIDECAR_RUNTIME_VERSION } from '../../src/sidecar/config.js';
import { bearer } from './helpers.js';

const homes: string[] = [];
const handles: SidecarHandle[] = [];
const fakeServers: Server[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop().catch(() => undefined);
  for (const child of children.splice(0)) {
    if (!isSidecarProcessAlive(child.pid ?? -1)) continue;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
  for (const server of fakeServers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  for (const home of homes.splice(0)) {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

async function temp() {
  const home = await mkdtemp(join(tmpdir(), 'mebular-memory-runtime-main-'));
  homes.push(home);
  return home;
}

async function waitFor(check: () => Promise<unknown>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// 心跳/恢复 probe 会周期性请求 /version 与 /status；验证 replayOnce/暂停窗口零 replay 副作用时
// 只看非 probe（write/detail 等实际重放）请求，避免与合法后台探活竞态。
function replayRequests(capability: { state: { requests: Array<{ path: string }> } }) {
  return capability.state.requests.filter((request) =>
    !request.path.endsWith('/version') && !request.path.endsWith('/status'));
}

// 显式 barrier：discovery rename 先于 commit 返回完成，仅等待文件出现会与 lifecycleMode/
// server.setMode 之间产生窗口；测试必须等到服务端 mode 与 replayer 都真正激活后再触发手动 replay。
async function waitForActiveImmersive(handle: SidecarHandle, timeoutMs = 10_000): Promise<void> {
  await waitFor(async () => {
    try {
      const discovery = JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8'));
      return discovery.mode === 'immersive'
        && handle.server.mode === 'immersive'
        && !handle.settlement.replayer.draining
        && handle.settlement.replayer.startable;
    } catch {
      return false;
    }
  }, timeoutMs);
}

// Windows can honestly publish mcp/degraded when it cannot confirm a clean
// drain; that is still dormant (no admission, no replay). POSIX must be clean.
function isDormantDiscovery(discovery: { mode?: string; state?: string } | null | undefined): boolean {
  return discovery?.mode === 'mcp'
    && (discovery.state === 'stopped'
      || (process.platform === 'win32' && discovery.state === 'degraded'));
}

async function fakeCapability(version: Record<string, unknown>, identity: Record<string, unknown> = {}): Promise<string> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('content-type', 'application/json');
    if (path.endsWith('/version')) {
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_fake',
        capabilityVersion: 1,
        data: version,
        warnings: [],
        degraded: false,
      }));
      return;
    }
    if (path.endsWith('/status')) {
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_fake',
        capabilityVersion: 1,
        data: { initialized: true, identity, idempotency: { ready: true } },
        warnings: [],
        degraded: false,
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'no', retryable: false } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  fakeServers.push(server);
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/internal/memory/v1`;
}

const VERSION_OK = {
  capabilityApiVersion: 1,
  schemaVersion: 1,
  mcpVersion: '0.3.1',
  coreVersion: '0.3.1',
  features: {},
  limits: {},
};

async function controlledCapability(token: string) {
  const state = {
    enabled: true,
    token,
    writeGate: null as Promise<void> | null,
    writeStarted: 0,
    writeSuccessEvenWhenDisabled: false,
    writeResults: null as Array<Record<string, unknown>> | null,
    detailGate: null as Promise<void> | null,
    detailStarted: 0,
    requests: [] as Array<{ path: string; authorization: string | null; idempotencyKey: string | null }>,
  };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
    state.requests.push({
      path,
      authorization,
      idempotencyKey: typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key']
        : null,
    });
    res.setHeader('content-type', 'application/json');
    const fail = (status: number, code: string) => {
      res.statusCode = status;
      res.end(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }));
    };
    if (!state.enabled) {
      fail(404, 'capability_disabled');
      return;
    }
    if (authorization !== `Bearer ${state.token}`) {
      fail(401, 'capability_token_invalid');
      return;
    }
    if (path.endsWith('/version')) {
      res.end(JSON.stringify({ ok: true, requestId: 'req_fake', data: VERSION_OK, warnings: [], degraded: false }));
      return;
    }
    if (path.endsWith('/status')) {
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_fake',
        data: { initialized: true, identity: { profileId: 'default' }, idempotency: { ready: true } },
        warnings: [],
        degraded: false,
      }));
      return;
    }
    if (path.endsWith('/detail') && state.detailGate) {
      state.detailStarted += 1;
      await state.detailGate;
      if (!state.enabled) {
        fail(404, 'capability_disabled');
        return;
      }
    }
    if (state.writeGate) {
      state.writeStarted += 1;
      await state.writeGate;
      if (!state.enabled && !state.writeSuccessEvenWhenDisabled) {
        fail(404, 'capability_disabled');
        return;
      }
    }
    if (path.endsWith('/write') && state.writeResults) {
      // WP1 按 clientItemId 对账；fixture 必须回显请求里的稳定键。
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      let requestItems: Array<Record<string, unknown>> = [];
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        requestItems = Array.isArray(body.items) ? body.items : [];
      } catch {
        requestItems = [];
      }
      const results: Array<Record<string, unknown>> = state.writeResults.map((result, index) => {
        const requestClientItemId = requestItems[index]?.clientItemId;
        return {
          ...result,
          ...(typeof result.clientItemId === 'string'
            ? {}
            : typeof requestClientItemId === 'string' ? { clientItemId: requestClientItemId } : {}),
        };
      });
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_fake',
        data: {
          results,
          created: results.filter((result) => result.status === 'created').length,
          duplicates: results.filter((result) => result.status === 'duplicate').length,
          failed: results.filter((result) => result.status === 'failed').length,
          partial: results.some((result) => result.status === 'failed'),
        },
        warnings: [],
        degraded: false,
      }));
      return;
    }
    res.end(JSON.stringify({ ok: true, requestId: 'req_fake', data: { created: 1 }, warnings: [], degraded: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  fakeServers.push(server);
  const address = server.address() as AddressInfo;
  return { state, url: `http://127.0.0.1:${address.port}/internal/memory/v1` };
}

async function startRealSidecarProcess(home: string, capabilityUrl: string, token: string) {
  const dataDir = join(home, 'memory-runtime');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, 'capability-token'), JSON.stringify({
    version: 1, token, issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
  }), { mode: 0o600 });
  const moduleUrl = pathToFileURL(join(process.cwd(), 'packages/memory-runtime/dist/sidecar/main.js')).href;
  const script = `
    import { startSidecar } from ${JSON.stringify(moduleUrl)};
    let handle = null;
    let stopRequested = false;
    const shutdown = () => {
      stopRequested = true;
      if (handle) void handle.stop();
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    handle = await startSidecar({ heartbeatMs: 50, env: process.env });
    if (stopRequested) void handle.stop();
    await handle.wait();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MEBULAR_HOME: home,
      MEBULAR_MEMORY_RUNTIME_HOME: dataDir,
      MEBULAR_CAPABILITY_URL: capabilityUrl,
      MEBULAR_CAPABILITY_TOKEN: token,
    },
    stdio: 'ignore',
  });
  children.push(child);
  await waitFor(async () => {
    try {
      return JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).pid === child.pid;
    } catch {
      return false;
    }
  });
  return {
    child,
    discovery: JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')) as any,
  };
}

function recoveryActiveItem(
  id: string,
  now: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1,
    id,
    requestId: `req_${id}`,
    endpoint: '/write',
    method: 'POST',
    body: { items: [] },
    createdAt: now - 1_000,
    expiresAt: now + 600_000,
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
    state: 'active',
    lineageRootId: id,
    generation: 0,
    splitDepth: 0,
    parentId: null,
    ...overrides,
  };
}

async function startRecoveryBlockedSidecar({
  home,
  capability,
  token,
  activeItems = [],
  deadItems = [],
  heartbeatMs = 100,
  discoveryFault,
}: {
  home: string;
  capability: Awaited<ReturnType<typeof controlledCapability>>;
  token: string;
  activeItems?: Array<Record<string, unknown>>;
  deadItems?: Array<Record<string, unknown>>;
  heartbeatMs?: number;
  discoveryFault?: StartSidecarOptions['discoveryFault'];
}): Promise<{ handle: SidecarHandle; dataDir: string; outboxDir: string; now: number }> {
  const dataDir = join(home, 'memory-runtime');
  const outboxDir = join(dataDir, 'outbox');
  await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
  await mkdir(join(outboxDir, 'reconcile'), { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, 'capability-token'), JSON.stringify({
    version: 1,
    token,
    issuedAt: Date.now(),
    expiresAt: 0,
    mcpPid: process.pid,
  }), { mode: 0o600 });
  const now = Date.now();
  for (const item of activeItems) {
    await writeFile(join(outboxDir, `${String(item.id)}.json`), JSON.stringify(item), { mode: 0o600 });
  }
  for (const item of deadItems) {
    await writeFile(join(outboxDir, 'dead', `${String(item.id)}.json`), JSON.stringify(item), { mode: 0o600 });
  }
  await writeFile(join(outboxDir, 'rotation.armed'), JSON.stringify({
    version: 1,
    id: 'arm_recovery_test',
    generation: 0,
    armedAt: now,
    expiresAt: now + 600_000,
    readersStopped: true,
  }), { mode: 0o600 });
  await writeFile(join(outboxDir, 'rotation.lock'), JSON.stringify({
    version: 1,
    owner: 'cli-rot',
    pid: process.pid,
    processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    acquiredAt: now,
    leaseUntil: now + 30_000,
    heartbeatAt: now,
    kind: 'mutation',
  }), { mode: 0o600 });
  const handle = await startSidecar({
    home,
    port: 0,
    heartbeatMs,
    hostToken: 'host-token',
    ...(discoveryFault ? { discoveryFault } : {}),
    env: {
      MEBULAR_HOME: home,
      MEBULAR_CAPABILITY_URL: capability.url,
      MEBULAR_CAPABILITY_TOKEN: token,
    },
  });
  handles.push(handle);
  return { handle, dataDir, outboxDir, now };
}

async function releaseRecoveryRotationLock(outboxDir: string): Promise<void> {
  await rm(join(outboxDir, 'rotation.armed'), { force: true });
  await rm(join(outboxDir, 'rotation.lock'), { force: true });
}

function gateOutboxUnregister(handle: SidecarHandle): { release: () => void; calls: () => number } {
  const original = handle.local.outbox.unregisterReader.bind(handle.local.outbox);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  handle.local.outbox.unregisterReader = async (instanceId: string) => {
    calls += 1;
    await gate;
    return original(instanceId);
  };
  return { release: () => release(), calls: () => calls };
}

describe('memory-runtime sidecar process', () => {
  it('serve（跳过握手）写 discovery、提供 health/status、停止后清理 token 与 discovery', async () => {
    const home = await temp();
    const handle = await startSidecar({
      home,
      port: 0,
      skipHandshake: true,
      hostToken: 'host-token',
      env: { MEBULAR_HOME: home },
    });
    handles.push(handle);

    expect(handle.paths.dataDir).toBe(join(home, 'memory-runtime'));
    expect(handle.discovery.pid).toBe(process.pid);
    expect(handle.discovery.port).toBe(handle.server.listenedPort);
    expect(handle.discovery.state).toBe('ready');
    expect(handle.discovery.mode).toBe('immersive');
    expect(handle.discovery.degraded).toBe(false);
    expect(handle.discovery.capabilities.ingest).toBe(true);
    const lock = JSON.parse(await readFile(join(home, 'memory-runtime', 'start.lock'), 'utf8'));
    // 同一实例的 lock 与 discovery 必须共享 startedAt，强杀后才能确认清理归属。
    expect(lock.startedAt).toBe(handle.discovery.startedAt);
    if (process.platform !== 'win32') {
      expect((await stat(join(home, 'memory-runtime.json'))).mode & 0o777).toBe(0o600);
      expect((await stat(join(home, 'memory-runtime', 'host-token'))).mode & 0o777).toBe(0o600);
    }

    const health = await fetch(handle.healthUrl);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, state: 'ready', ready: true });

    const noAuth = await fetch(`${handle.url}/status`);
    expect(noAuth.status).toBe(401);

    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect(status.status).toBe(200);
    const body = await status.json() as any;
    expect(body.data.mode).toBe('immersive');
    expect(body.data.counts).toMatchObject({ stagingChunks: 0, traces: 0, outbox: 0 });
    expect(body.data.details).toMatchObject({
      available: true,
      staging: { hours: 24 },
      cache: { days: 30 },
    });
    expect(body.data.identity.hostId).toMatch(/^h_/);

    const version = await fetch(`${handle.url}/version`, { headers: bearer('host-token') });
    expect(version.status).toBe(200);
    expect((await version.json() as any).data.mode).toBe('immersive');

    await handle.stop();
    await handle.stop();
    handles.splice(handles.indexOf(handle), 1);

    await expect(stat(join(home, 'memory-runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(home, 'memory-runtime', 'host-token'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await getSidecarStatus({ home, env: { MEBULAR_HOME: home } })).toMatchObject({
      discovered: false,
      state: 'stopped',
    });
  });

  it('serve 握手成功时从 capability status 读取 cloudId/profileId', async () => {
    const home = await temp();
    const capabilityUrl = await fakeCapability(VERSION_OK, { cloudId: 'cl_fake', profileId: 'default', hostId: 'h_fake' });

    const handle = await startSidecar({
      home,
      port: 0,
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capabilityUrl,
        MEBULAR_CAPABILITY_TOKEN: 'cap-token',
      },
    });
    handles.push(handle);

    expect(handle.capability.reachable).toBe(true);
    expect(handle.capability.version).toBe(1);
    expect(handle.discovery.cloudId).toBe('cl_fake');
    expect(handle.discovery.profileId).toBe('default');
    expect(handle.discovery.degraded).toBe(false);

    const status = await fetch(`${handle.url}/status`, { headers: bearer(handle.server.hostToken) });
    const body = await status.json() as any;
    expect(body.data.capability).toMatchObject({ reachable: true, version: 1 });
    expect(body.data.identity).toMatchObject({ cloudId: 'cl_fake', profileId: 'default', hostId: 'h_fake' });

    await handle.stop();
    handles.splice(handles.indexOf(handle), 1);
  });

  it('版本不兼容退出码 2，且不留下 discovery/host token', async () => {
    const home = await temp();
    const capabilityUrl = await fakeCapability({ ...VERSION_OK, mcpVersion: '0.5.0' });

    await expect(startSidecar({
      home,
      port: 0,
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capabilityUrl,
        MEBULAR_CAPABILITY_TOKEN: 'cap-token',
      },
    })).rejects.toMatchObject({ code: 'version_incompatible', exitCode: 2 });

    await expect(stat(join(home, 'memory-runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(home, 'memory-runtime', 'host-token'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('未提供 capability token 时退出码 5', async () => {
    const home = await temp();
    await expect(startSidecar({ home, port: 0, env: { MEBULAR_HOME: home } }))
      .rejects.toMatchObject({ code: 'capability_token_missing', exitCode: 5 });
  });

  it('撤销后 dormant 且零新增副作用；轮换文件恢复，queued 始终不 flush', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const capabilityTokenPath = join(dataDir, 'capability-token');
    const writeCapability = async (token: string) => writeFile(capabilityTokenPath, JSON.stringify({
      version: 1, token, issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await writeCapability('token-a');
    const capability = await controlledCapability('token-a');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'token-a',
      },
    });
    handles.push(handle);
    await handle.local.outbox.enqueue({
      id: 'ob_disabled',
      requestId: 'req_disabled',
      endpoint: '/write',
      body: { value: 'pending' },
      createdAt: Date.now(),
    });
    const before = await handle.local.outbox.stats();
    const stopSpy = jest.spyOn(handle.settlement.replayer, 'stop');
    const extractSpy = jest.spyOn(handle.model, 'extractCandidates');

    capability.state.enabled = false;
    await waitFor(async () => JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).mode === 'mcp');
    const dormantStatus = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await dormantStatus.json() as any).data).toMatchObject({
      mode: 'mcp', capability: { reachable: false, error: 'capability_disabled' },
    });
    const dormantVersion = await fetch(`${handle.url}/version`, { headers: bearer('host-token') });
    expect((await dormantVersion.json() as any).data).toMatchObject({
      mode: 'mcp', capabilities: { ingest: false, checkpoint: false, self: false },
    });
    const rejectedPaths: Array<[string, string]> = [
      ['POST', 'ingest'],
      ['POST', 'recall'],
      ['POST', 'context'],
      ['POST', 'compact'],
      ['PUT', 'checkpoints/thread'],
      ['PUT', 'self/agent'],
    ];
    for (const [method, path] of rejectedPaths) {
      const response = await fetch(`${handle.url}/${path}`, {
        method,
        headers: { ...bearer('host-token'), 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(409);
      expect((await response.json() as any).error.code).toBe('mode_mismatch');
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await handle.local.outbox.stats()).toEqual(before);
    expect(extractSpy).not.toHaveBeenCalled();
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);

    capability.state.token = 'token-b';
    capability.state.enabled = true;
    await writeCapability('token-b');
    await waitForActiveImmersive(handle);
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await status.json() as any).data.capability).toMatchObject({ reachable: true, error: null });
    expect(capability.state.requests.some((request) => request.path.endsWith('/version')
      && request.authorization === 'Bearer token-b')).toBe(true);

    await handle.stop();
    handles.splice(handles.indexOf(handle), 1);
    expect(stopSpy).toHaveBeenCalled();
    for (const call of stopSpy.mock.calls) expect(call[0]).toEqual({ flushMs: 0 });
    expect(await handle.local.outbox.stats()).toEqual(before);
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
  }, 15000);

  it('默认 5000ms heartbeat：撤销后旧 URL/token 零副作用，重启用才恢复准入', async () => {
    const home = await temp();
    const transitionTimeoutMs = process.platform === 'win32' ? 30_000 : 15_000;
    const capability = await controlledCapability('heartbeat-token');
    const handle = await startSidecar({
      home,
      port: 0,
      // 不缩短 heartbeat：真实默认值必须能在 supervisor 的有界等待内进入 dormant。
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'heartbeat-token',
      },
    });
    handles.push(handle);
    await handle.local.outbox.enqueue({
      id: 'ob_heartbeat',
      requestId: 'req_heartbeat',
      endpoint: '/write',
      body: { value: 'pending' },
      createdAt: Date.now(),
    });
    const before = await handle.local.outbox.stats();
    const extractSpy = jest.spyOn(handle.model, 'extractCandidates');
    // 停掉定时重放，确保本用例只观察“禁用后”的 replay 副作用。
    await handle.settlement.replayer.stop({ flushMs: 0 });
    await handle.settlement.replayer.waitForDrain();

    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp';
    }, transitionTimeoutMs);
    const dormantDiscovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
    expect(dormantDiscovery.mode).toBe('mcp');
    // A clean drain can be unconfirmed on a slow runner too; mcp/degraded is
    // still dormant and the supervisor reports disable_incomplete truthfully.
    expect(['stopped', 'degraded']).toContain(dormantDiscovery.state);
    const requestsBefore = replayRequests(capability).length;
    expect(extractSpy).not.toHaveBeenCalled();
    expect(await handle.local.outbox.stats()).toEqual(before);
    // dormant 下即使直接触发 replay，也不得产生新的 capability 写或删除 pending。
    await handle.settlement.replayer.replayOnce();
    expect(await handle.local.outbox.stats()).toEqual(before);
    expect(replayRequests(capability).slice(requestsBefore)
      .some((request) => request.path.endsWith('/write'))).toBe(false);

    for (const [method, path] of [
      ['POST', 'ingest'],
      ['POST', 'recall'],
      ['POST', 'context'],
    ] as Array<[string, string]>) {
      const response = await fetch(`${handle.url}/${path}`, {
        method,
        headers: { ...bearer('host-token'), 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(409);
      expect((await response.json() as any).error.code).toBe('mode_mismatch');
    }

    capability.state.token = 'heartbeat-token-b';
    await writeFile(join(home, 'memory-runtime', 'capability-token'), JSON.stringify({
      version: 1, token: 'heartbeat-token-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    capability.state.enabled = true;
    await waitForActiveImmersive(handle, transitionTimeoutMs);
    const resumed = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await resumed.json() as any).data.capability).toMatchObject({ reachable: true, error: null });
  }, 60_000);

  it('capability 401 刷新只重读文件：文件被撤销后不复用 stale env，也不复活 token 文件', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'token-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('token-a');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'token-a',
      },
    });
    handles.push(handle);
    await rm(tokenPath, { force: true });
    capability.state.token = 'token-b';
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
      return (await status.json() as any).data.capability.error === 'capability_token_invalid';
    }, 15_000);
    await expect(stat(tokenPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('能力仍有效时同一 token 不自动恢复；新 capability 代际才允许 resume', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-token-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('resume-token-a');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'resume-token-a',
      },
    });
    handles.push(handle);
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
        return isDormantDiscovery(discovery);
      } catch {
        return false;
      }
    }, 15000);
    // 同一 token 仍然有效：旧实现会在下一个 heartbeat 自动恢复 immersive。
    capability.state.enabled = true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const dormant = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await dormant.json() as any).data.mode).toBe('mcp');
    const stillDormant = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
    expect(stillDormant.mode).toBe('mcp');

    capability.state.token = 'resume-token-b';
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-token-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await waitForActiveImmersive(handle, 15000);
    const resumed = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await resumed.json() as any).data.capability.reachable).toBe(true);
  }, 30000);

  it('多 chunk staging 在逐块写入边界响应 drain，不得继续增长或发布 clean stopped', async () => {
    const home = await temp();
    const capability = await controlledCapability('staging-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'staging-token',
      },
    });
    handles.push(handle);
    const originalPut = handle.local.store.putStagingChunk.bind(handle.local.store);
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    let secondStarted = false;
    handle.local.store.putStagingChunk = async (...args: Parameters<typeof originalPut>) => {
      calls += 1;
      if (calls === 2) {
        secondStarted = true;
        await gate;
      }
      return originalPut(...args);
    };
    const pending = fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        extractor: 'host',
        chunks: [
          { role: 'user', text: '第一个 chunk' },
          { role: 'assistant', text: '第二个 chunk' },
        ],
      }),
    });
    await waitFor(async () => secondStarted);
    // local.stats() 会等 outbox 锁；此时 staging 写入正持有该锁，直接读 store。
    const before = (await handle.local.store.stats()).stagingChunks;
    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp';
    });
    release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect((await response.json() as any).error.code).toBe('mode_mismatch');
    const after = (await handle.local.store.stats()).stagingChunks;
    expect(after).toBe(before);
  }, 15000);

  it('record 成功后 detail 阶段遇到 drain：返回 409 mode_mismatch，不得伪装 200 partial', async () => {
    const home = await temp();
    const capability = await controlledCapability('detail-drain-token');
    capability.state.writeResults = [{
      status: 'created',
      id: 'mem_detail_1',
      kind: 'observation',
      domain: 'agent:opencode',
    }];
    let release = () => {};
    capability.state.detailGate = new Promise<void>((resolve) => { release = resolve; });
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'detail-drain-token',
      },
    });
    handles.push(handle);
    const pending = fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        chunks: [{ role: 'user', text: '项目使用 pnpm workspace' }],
        candidates: [{ kind: 'observation', content: { content: '项目使用 pnpm workspace' } }],
      }),
    });
    await waitFor(async () => capability.state.detailStarted === 1);
    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp';
    });
    release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect((await response.json() as any).error.code).toBe('mode_mismatch');
  }, 15000);

  it('drain 回滚不删除 duplicate 已有的 staging', async () => {
    const home = await temp();
    const capability = await controlledCapability('staging-duplicate-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'staging-duplicate-token',
      },
    });
    handles.push(handle);
    const ingest = (messageId: string) => fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        extractor: 'host',
        chunks: [{ role: 'user', text: '重复内容', messageId, chunkIndex: 0 }],
      }),
    });
    expect((await ingest('msg-1')).status).toBe(202);
    await waitFor(async () => (await handle.local.stats()).stagingChunks === 1);
    const originalPut = handle.local.store.putStagingChunk.bind(handle.local.store);
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    handle.local.store.putStagingChunk = async (...args: Parameters<typeof originalPut>) => {
      entered = true;
      await gate;
      return originalPut(...args);
    };
    const pending = ingest('msg-2');
    await waitFor(async () => entered);
    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp';
    });
    release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect((await handle.local.stats()).stagingChunks).toBe(1);
  }, 15000);

  it('in-flight replay 撤销后不重写 retry 元数据，clean 前原始 outbox 字节不变', async () => {
    const home = await temp();
    const capability = await controlledCapability('replay-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'replay-token',
      },
    });
    handles.push(handle);
    await handle.local.outbox.enqueue({
      id: 'ob_in_flight', requestId: 'req_in_flight', endpoint: '/write', body: { value: 'pending' },
    });
    const itemPath = join(handle.paths.dataDir, 'outbox', 'ob_in_flight.json');
    let release = () => {};
    capability.state.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const replay = handle.settlement.replayer.replayOnce();
    await waitFor(async () => capability.state.writeStarted === 1, 15000);
    // lease 在发送前已取得；drain 后的 completeReplay 不得再改这份字节。
    const before = await readFile(itemPath, 'utf8');
    capability.state.enabled = false;
    release();
    await replay;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return isDormantDiscovery(discovery);
    }, 15000);
    expect(await readFile(itemPath, 'utf8')).toBe(before);
    expect(await handle.local.outbox.get('ob_in_flight')).toMatchObject({ attempts: 0, lastAttemptAt: null });
    expect(await handle.local.outbox.deadCount()).toBe(0);
  }, 30000);

  it('in-flight replay 晚到成功后不删除 pending、不当作新提交，且不得发布 clean stopped', async () => {
    const home = await temp();
    const capability = await controlledCapability('replay-late-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'replay-late-token',
      },
    });
    handles.push(handle);
    await handle.local.outbox.enqueue({
      id: 'ob_late_success', requestId: 'req_late_success', endpoint: '/write', body: { value: 'pending' },
    });
    const itemPath = join(handle.paths.dataDir, 'outbox', 'ob_late_success.json');
    const settled = jest.spyOn(handle.settlement.ingest, 'applyReplayedOutbox');
    let release = () => {};
    capability.state.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const replay = handle.settlement.replayer.replayOnce();
    await waitFor(async () => capability.state.writeStarted === 1);
    // 发送前取得的 lease 是 drain 前状态；晚到成功不得再改写文件。
    const before = await readFile(itemPath, 'utf8');
    capability.state.writeSuccessEvenWhenDisabled = true;
    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp';
    });
    release();
    await replay;
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
      return (await status.json() as any).data.state === 'degraded';
    });
    expect(settled).not.toHaveBeenCalled();
    expect(await readFile(itemPath, 'utf8')).toBe(before);
    expect(await handle.local.outbox.get('ob_late_success')).toMatchObject({ attempts: 0, lastAttemptAt: null });
    expect(await handle.local.outbox.deadCount()).toBe(0);
    const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
    expect(discovery).toMatchObject({ mode: 'mcp', state: 'degraded' });
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await status.json() as any).data.warnings).toContain('dormant_incomplete');
  }, 15000);

  it('late generation ambiguity 暴露到 status/discovery，并在后续 resume 后保持 degraded', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'late-gen-token-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('late-gen-token-a');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'late-gen-token-a',
      },
    });
    handles.push(handle);
    await handle.local.outbox.enqueue({
      id: 'ob_late_generation_a',
      requestId: 'req_late_generation_a',
      endpoint: '/write',
      body: { value: 'pending' },
    });
    let release = () => {};
    capability.state.writeGate = new Promise<void>((resolve) => { release = resolve; });
    capability.state.writeSuccessEvenWhenDisabled = true;
    const replay = handle.settlement.replayer.replayOnce();
    await waitFor(async () => capability.state.writeStarted === 1);
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        return JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).mode === 'mcp';
      } catch {
        return false;
      }
    }, 15000);
    release();
    await replay;
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
      const data = (await status.json() as any).data;
      return data.warnings?.includes('replay_late_generation_ambiguous') === true;
    }, 15000);
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await status.json() as any).data).toMatchObject({ degraded: true });
    const dormantDiscovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
    expect(dormantDiscovery).toMatchObject({ mode: 'mcp', degraded: true });

    // 新 capability 代际 resume 后，旧 generation 歧义不得被 lifecycle.resume 静默清除。
    capability.state.token = 'late-gen-token-b';
    capability.state.enabled = true;
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'late-gen-token-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await waitForActiveImmersive(handle, 15000);
    const resumed = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    const resumedData = (await resumed.json() as any).data;
    expect(resumedData.warnings).toContain('replay_late_generation_ambiguous');
    expect(resumedData.degraded).toBe(true);
    await waitFor(async () => {
      try {
        return JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).degraded === true;
      } catch {
        return false;
      }
    }, 15000);
  }, 30000);

  it('resume 进行中并发 disable：先标记 drain/epoch，resume 不得切 immersive 或启动 replayer', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-race-token-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('resume-race-token-a');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'resume-race-token-a',
      },
    });
    handles.push(handle);
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        return isDormantDiscovery(JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')));
      } catch {
        return false;
      }
    }, 15000);

    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gateUsed = false;
    const originalReconcile = handle.settlement.ingest.reconcileReplayFinalizations.bind(handle.settlement.ingest);
    handle.settlement.ingest.reconcileReplayFinalizations = async (...args: Parameters<typeof originalReconcile>) => {
      if (!gateUsed) {
        gateUsed = true;
        enteredResolve();
        await gate;
      }
      return originalReconcile(...args);
    };
    const setModeSpy = jest.spyOn(handle.server, 'setMode');
    const startSpy = jest.spyOn(handle.settlement.replayer, 'start');

    capability.state.token = 'resume-race-token-b';
    capability.state.enabled = true;
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-race-token-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await entered;
    expect(gateUsed).toBe(true);

    // resume 已进入 lifecycle.resume 但被 gate 挂起：并发 disable 必须立即 epoch+drain。
    capability.state.enabled = false;
    await expect(handle.client!.get('/version')).rejects.toMatchObject({ code: 'capability_disabled' });
    release();
    await waitFor(async () => {
      try {
        return isDormantDiscovery(JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')));
      } catch {
        return false;
      }
    }, 15000);
    expect(setModeSpy.mock.calls.some((call) => call[0] === 'immersive')).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
  }, 30000);

  it('stop 后晚到 publishDiscovery ready 被 epoch gate 回滚，不重建 discovery', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'publish-race-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('publish-race-a');
    let gateArmed = false;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'publish-race-a',
      },
      discoveryFault: async (phase) => {
        if (phase === 'publish-after-write' && gateArmed) {
          gateArmed = false;
          enteredResolve();
          await gate;
        }
      },
    });
    handles.push(handle);
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        return isDormantDiscovery(JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')));
      } catch {
        return false;
      }
    }, 15000);

    capability.state.token = 'publish-race-b';
    capability.state.enabled = true;
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'publish-race-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    gateArmed = true;
    await entered;
    const stopping = handle.stop();
    // stop 不等待卡住的 publish；500ms heartbeat settle 后清理 discovery 并完成。
    await stopping;
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect(stat(join(home, 'memory-runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30000);

  it('in-flight ingest 写入在休眠后成功：返回 409、不写详情/outbox，且不发布 clean stopped', async () => {
    const home = await temp();
    const capability = await controlledCapability('ingest-late-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'ingest-late-token',
      },
    });
    handles.push(handle);
    const before = await handle.local.outbox.stats();
    let release = () => {};
    capability.state.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        chunks: [{ role: 'user', text: '记住：项目使用 pnpm workspace' }],
        candidates: [{ kind: 'observation', content: { content: '项目使用 pnpm workspace' } }],
      }),
    });
    await waitFor(async () => capability.state.writeStarted === 1);
    capability.state.writeSuccessEvenWhenDisabled = true;
    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp';
    });
    release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect((await response.json() as any).error.code).toBe('mode_mismatch');
    expect(await handle.local.outbox.stats()).toEqual(before);
    expect(capability.state.requests.some((request) => request.path.endsWith('/detail'))).toBe(false);
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
      return (await status.json() as any).data.state === 'degraded';
    });
    const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
    expect(discovery).toMatchObject({ mode: 'mcp', state: 'degraded' });
  }, 15000);

  it('in-flight ingest 遇到 capability_disabled：不新建 outbox、不 queued，收尾后可为 clean stopped', async () => {
    const home = await temp();
    const capability = await controlledCapability('ingest-disabled-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'ingest-disabled-token',
      },
    });
    handles.push(handle);
    const before = await handle.local.outbox.stats();
    let release = () => {};
    capability.state.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        chunks: [{ role: 'user', text: '记住：不要入队' }],
        candidates: [{ kind: 'observation', content: { content: '不要入队' } }],
      }),
    });
    await waitFor(async () => capability.state.writeStarted === 1, 15000);
    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp';
    }, 15000);
    release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await handle.local.outbox.stats()).toEqual(before);
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return isDormantDiscovery(discovery);
    }, 15000);
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    const body = await status.json() as any;
    if (process.platform !== 'win32') {
      expect(body.data.warnings).not.toContain('dormant_incomplete');
    }
  }, 30000);

  it('host 请求未结束时仅为 draining，完成后才发布 clean dormant', async () => {
    const home = await temp();
    const capability = await controlledCapability('drain-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'drain-token',
      },
    });
    handles.push(handle);
    let finish = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const ingest = jest.spyOn(handle.settlement, 'handleIngest').mockImplementation(async () => {
      await gate;
      return { status: 200, data: { accepted: true }, warnings: [], degraded: false } as any;
    });
    const pending = fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    await waitFor(async () => ingest.mock.calls.length === 1);
    capability.state.enabled = false;
    await waitFor(async () => {
      const response = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
      const body = await response.json() as any;
      return body.data.mode === 'mcp' && body.data.state === 'degraded';
    });
    const discoveryDuringDrain = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
    expect(discoveryDuringDrain.state).not.toBe('stopped');
    finish();
    expect((await pending).status).toBe(200);
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return isDormantDiscovery(discovery);
    });
  }, 12000);

  it('模型停止失败时保持 mcp+degraded/dormant_incomplete，不伪装 clean', async () => {
    const home = await temp();
    const capability = await controlledCapability('model-stop-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'model-stop-token',
      },
    });
    handles.push(handle);
    const inference = await handle.inferenceService.status();
    jest.spyOn(handle.inferenceService, 'status').mockResolvedValue({
      ...inference,
      install: null,
      engine: { ...inference.engine, state: 'running', packId: 'qwen3-4b-instruct-q4_k_m' },
    });
    jest.spyOn(handle.inferenceService, 'stopEngine').mockRejectedValue(new Error('injected engine stop failure'));
    capability.state.enabled = false;
    await waitFor(async () => {
      const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
      return discovery.mode === 'mcp' && discovery.state === 'degraded';
    });
    const response = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    const body = await response.json() as any;
    expect(body.data.warnings).toContain('dormant_incomplete');
    const discovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8'));
    expect(discovery).toMatchObject({ mode: 'mcp', state: 'degraded' });
  }, 12000);

  it('replayer/model dispose 故障仍有界关闭 HTTP 并清理 discovery/token/lock', async () => {
    const home = await temp();
    const handle = await startSidecar({
      home,
      port: 0,
      skipHandshake: true,
      hostToken: 'host-token',
      env: { MEBULAR_HOME: home },
    });
    handles.push(handle);
    const stopSpy = jest.spyOn(handle.settlement.replayer, 'stop').mockImplementation(async () => {
      throw new Error('injected replayer stop failure');
    });
    jest.spyOn(handle.inferenceService, 'dispose').mockImplementation(async () => {
      throw new Error('injected inference dispose failure');
    });
    jest.spyOn(handle.model, 'dispose').mockImplementation(() => {
      throw new Error('injected synchronous model dispose failure');
    });

    await handle.stop();
    handles.splice(handles.indexOf(handle), 1);
    expect(stopSpy).toHaveBeenCalledWith({ flushMs: 0 });
    await expect(fetch(handle.healthUrl)).rejects.toThrow();
    await expect(stat(join(home, 'memory-runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(handle.paths.hostTokenPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(handle.paths.startLockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('模型 degraded 与恢复由持续心跳刷新，不保留启动快照', async () => {
    const home = await temp();
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      skipHandshake: true,
      hostToken: 'host-token',
      env: { MEBULAR_HOME: home },
    });
    handles.push(handle);
    const healthy = { ...await handle.model.status(), degraded: false, reason: null, warnings: [] };
    let current: Awaited<ReturnType<typeof handle.model.status>> = {
      ...healthy,
      degraded: true,
      reason: 'model_test_failure',
      warnings: ['model_test_failure'],
    };
    jest.spyOn(handle.model, 'status').mockImplementation(async () => current);
    jest.spyOn(handle.model, 'currentStatus').mockImplementation(() => current);
    await waitFor(async () => JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).degraded === true)
      .catch(async () => {
        throw new Error(`model did not degrade: ${await readFile(join(home, 'memory-runtime.json'), 'utf8')}`);
      });
    current = { ...healthy, degraded: false, reason: null, warnings: [] };
    await waitFor(async () => JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).degraded === false)
      .catch(async () => {
        throw new Error(`model did not recover: ${await readFile(join(home, 'memory-runtime.json'), 'utf8')}`);
      });
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    expect((await status.json() as any).data.model).toMatchObject({ degraded: false, reason: null });
  }, 12000);

  it('真实外部 sidecar 进程：撤销保留 PID，轮换恢复与操作者重启生成新身份', async () => {
    const home = await temp();
    const capability = await controlledCapability('process-token-a');
    const first = await startRealSidecarProcess(home, capability.url, 'process-token-a');
    expect(isSidecarProcessAlive(first.child.pid!)).toBe(true);

    capability.state.enabled = false;
    await waitFor(async () => JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).mode === 'mcp');
    expect(isSidecarProcessAlive(first.child.pid!)).toBe(true);
    const tokenA = JSON.parse(await readFile(first.discovery.tokenFile, 'utf8')).token;
    const rejected = await fetch(`${first.discovery.url}/ingest`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);

    capability.state.enabled = true;
    capability.state.token = 'process-token-b';
    await writeFile(join(home, 'memory-runtime', 'capability-token'), JSON.stringify({
      version: 1, token: 'process-token-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await waitFor(async () => JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).mode === 'immersive');
    expect(capability.state.requests.some((request) => request.path.endsWith('/version')
      && request.authorization === 'Bearer process-token-b')).toBe(true);

    const exited = new Promise<void>((resolve) => first.child.once('exit', () => resolve()));
    first.child.kill('SIGTERM');
    await exited;
    const second = await startRealSidecarProcess(home, capability.url, 'process-token-b');
    expect(second.child.pid).not.toBe(first.child.pid);
    expect(second.discovery.startedAt).not.toBe(first.discovery.startedAt);
    const tokenB = JSON.parse(await readFile(second.discovery.tokenFile, 'utf8')).token;
    expect(tokenB).not.toBe(tokenA);
    const status = await fetch(`${second.discovery.url}/status`, {
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(status.status).toBe(200);
    expect((await status.json() as any).data.capability.reachable).toBe(true);
  }, 20000);

  it('真实 sidecar 停止/重启后 stable outbox key 恢复，同一 requestId 只重放一次', async () => {
    const home = await temp();
    const capability = await controlledCapability('stable-key-token');
    const first = await startRealSidecarProcess(home, capability.url, 'stable-key-token');
    const outboxPath = join(home, 'memory-runtime', 'outbox', 'ob_stable_key.json');
    const stableItem = {
      version: 1,
      id: 'ob_stable_key',
      requestId: 'req_stable_key',
      endpoint: '/write',
      method: 'POST',
      body: { items: [] },
      createdAt: Date.now(),
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
    };
    await writeFile(outboxPath, JSON.stringify(stableItem), { mode: 0o600 });
    expect(JSON.parse(await readFile(outboxPath, 'utf8')).requestId).toBe('req_stable_key');

    const exited = new Promise<void>((resolve) => first.child.once('exit', () => resolve()));
    first.child.kill('SIGTERM');
    await exited;
    expect(JSON.parse(await readFile(outboxPath, 'utf8')).requestId).toBe('req_stable_key');

    const second = await startRealSidecarProcess(home, capability.url, 'stable-key-token');
    expect(second.child.pid).not.toBe(first.child.pid);
    const replays = () => capability.state.requests.filter((request) =>
      request.path.endsWith('/write') && request.idempotencyKey === 'req_stable_key');
    await waitFor(async () => {
      try {
        await stat(outboxPath);
        return false;
      } catch {
        return replays().length === 1;
      }
    }, 15000);
    expect(replays()).toHaveLength(1);
  }, 25000);

  it('version 命令返回 sidecar/API/capability 版本', () => {
    expect(getSidecarVersion()).toMatchObject({
      ok: true,
      runtimeVersion: SIDECAR_RUNTIME_VERSION,
      apiVersion: 1,
      capabilityApiVersion: 1,
      minMcpVersion: '0.3.0',
      maxMcpVersion: '0.3.x',
      mode: 'immersive',
      capabilities: { details: true },
      details: { stagingHours: 24, cacheDays: 30 },
    });
  });

  it('operator stop 在 replayer draining/unregister 永久 gate 下有界返回并清理 HTTP/discovery/token', async () => {
    const home = await temp();
    const capability = await controlledCapability('stop-gate-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'stop-gate-token',
      },
    });
    handles.push(handle);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 15000);
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const originalUnregister = handle.local.outbox.unregisterReader.bind(handle.local.outbox);
    handle.local.outbox.unregisterReader = async (instanceId: string) => {
      enteredResolve();
      await gate;
      return originalUnregister(instanceId);
    };
    const firstStop = handle.settlement.replayer.stop({ flushMs: 0 });
    await firstStop;
    await entered;
    expect(handle.settlement.replayer.draining).toBe(true);
    const started = Date.now();
    await handle.stop();
    expect(Date.now() - started).toBeLessThan(4_500);
    await expect(stat(handle.paths.discoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(handle.paths.hostTokenPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fetch(`${handle.url}/health`)).rejects.toThrow();
    release();
  }, 20000);

  it('resume 期间 ready publish 前 replayer 已 start；publish-after-write throw 不残留 ready', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'ready-order-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('ready-order-a');
    let startSpy: ReturnType<typeof jest.spyOn> | null = null;
    let observedReadyAfterStart: boolean | null = null;
    let throwOnReady = false;
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'ready-order-a',
      },
      discoveryFault: async (phase) => {
        if (phase !== 'publish-after-write') return;
        if (startSpy) observedReadyAfterStart = startSpy.mock.calls.length > 0;
        if (throwOnReady) {
          throwOnReady = false;
          throw new Error('injected ready publish fault');
        }
      },
    });
    handles.push(handle);
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        return isDormantDiscovery(JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')));
      } catch {
        return false;
      }
    }, 15000);
    startSpy = jest.spyOn(handle.settlement.replayer, 'start');
    capability.state.token = 'ready-order-b';
    capability.state.enabled = true;
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'ready-order-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await waitForActiveImmersive(handle, 15000);
    expect(observedReadyAfterStart).toBe(true);

    // 再次 dormant 后 resume publish-after-write 抛错：ready 不残留且 startDormant 收口。
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        return JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf8')).mode === 'mcp';
      } catch {
        return false;
      }
    }, 15000);
    throwOnReady = true;
    capability.state.token = 'ready-order-c';
    capability.state.enabled = true;
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'ready-order-c', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    // 注入 publish-after-write throw：ready 不得残留，startDormant 收口。
    await waitFor(async () => throwOnReady === false, 15000);
    await waitFor(async () => {
      const discovery = await readFile(join(home, 'memory-runtime.json'), 'utf8').catch(() => null);
      return discovery === null;
    }, 15000);
    expect(await readFile(join(home, 'memory-runtime.json'), 'utf8').catch(() => null)).toBeNull();
    await handle.stop();
    await expect(stat(join(home, 'memory-runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30000);

  it('discovery touch-after-write fault throw：finally rollback 删除 owned discovery，stop 后不残留', async () => {
    const home = await temp();
    const capability = await controlledCapability('touch-fault-token');
    let throwOnce = true;
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 50,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'touch-fault-token',
      },
      discoveryFault: async (phase) => {
        if (phase === 'touch-after-write' && throwOnce) {
          throwOnce = false;
          throw new Error('injected touch-after-write fault');
        }
      },
    });
    handles.push(handle);
    await waitFor(async () => {
      try {
        await stat(join(home, 'memory-runtime.json'));
        return false;
      } catch {
        return true;
      }
    }, 15000);
    await handle.stop();
    await expect(stat(join(home, 'memory-runtime.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20000);

  it('arm+mutation lock 启动 recoveryBlocked：移除 arm+lock 后 heartbeat retry 前 replay 0 lease/0 POST/0 写入，恢复后 ready', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, 'capability-token'), JSON.stringify({
      version: 1, token: 'ro-start-token', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const now = Date.now();
    const activeItem = {
      version: 1,
      id: 'ob_gate_dup',
      requestId: 'req_gate_dup',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_gate_dup',
      generation: 0,
      splitDepth: 0,
      parentId: null,
    };
    await writeFile(join(outboxDir, 'ob_gate_dup.json'), JSON.stringify(activeItem), { mode: 0o600 });
    await writeFile(join(outboxDir, 'dead', 'ob_gate_dup.json'), JSON.stringify({
      ...activeItem,
      state: 'dead',
      attempts: 1,
      error: 'validation_failed',
      deadAt: now - 500,
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'rotation.armed'), JSON.stringify({
      version: 1,
      id: 'arm_ro_start',
      generation: 0,
      armedAt: now,
      expiresAt: now + 600_000,
      readersStopped: true,
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'cli-rot',
      pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      acquiredAt: now,
      leaseUntil: now + 30_000,
      heartbeatAt: now,
      kind: 'mutation',
    }), { mode: 0o600 });
    const capability = await controlledCapability('ro-start-token');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 3_000,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'ro-start-token',
      },
    });
    handles.push(handle);
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 60_000;
    expect(handle.local.recoveryBlocked).toBe(true);
    expect(handle.local.outbox.recoveryBlocked).toBe(true);
    const blockedStatus = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    const blockedData = (await blockedStatus.json() as any).data;
    expect(blockedData).toMatchObject({ mode: 'mcp', degraded: true });
    expect(blockedData.warnings).toContain('outbox_recovery_blocked');
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);

    // 模拟 CLI rotation 成功：先 rm arm 再释放 mutation lock；heartbeat retry 尚未发生。
    await rm(join(outboxDir, 'rotation.armed'), { force: true });
    await rm(join(outboxDir, 'rotation.lock'), { force: true });
    const activePath = join(outboxDir, 'ob_gate_dup.json');
    const before = await readFile(activePath, 'utf8');
    const requestsBefore = replayRequests(capability).length;
    const tick = await handle.settlement.replayer.replayOnce();
    expect(tick).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(await readFile(activePath, 'utf8')).toBe(before);
    expect(JSON.parse(before).meta?.lineageNormalizationError).toBeUndefined();
    expect(await handle.local.outbox.acquireReplayLease('ob_gate_dup', { now: Date.now() }))
      .toMatchObject({ state: 'blocked' });
    await expect(handle.local.outbox.enqueue({
      id: 'ob_gate_new',
      requestId: 'req_gate_new',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).rejects.toMatchObject({ code: expect.stringMatching(/recovery_blocked|mode_mismatch/) });

    // heartbeat retry 成功：不启动 replayer 直到 recovery 完成；ready publish 最后；blocked duplicate 有 marker。
    await waitFor(async () => handle.local.recoveryBlocked === false, 10_000);
    await waitForActiveImmersive(handle, 10_000);
    const afterActive = JSON.parse(await readFile(activePath, 'utf8'));
    expect(afterActive.meta?.lineageNormalizationError).toEqual(expect.any(String));
    expect(afterActive.replayLeaseOwner).toBeUndefined();
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
    const data = (await status.json() as any).data;
    expect(data.warnings).not.toContain('outbox_recovery_blocked');
    const requestsAfterRecovery = replayRequests(capability).length;
    await handle.settlement.replayer.replayOnce();
    expect(replayRequests(capability).length).toBe(requestsAfterRecovery);
  }, 25000);

  it('recoveryBlocked status warning 细分：maintenance_active/reconcile_hold/terminal_archive_full/reintent_pending 不再只报 generic', async () => {
    for (const reason of ['maintenance_active', 'reconcile_hold', 'terminal_archive_full', 'reintent_pending']) {
      const home = await temp();
      const token = `warn-${reason}`;
      const capability = await controlledCapability(token);
      const dataDir = join(home, 'memory-runtime');
      const outboxDir = join(dataDir, 'outbox');
      await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
      await mkdir(join(outboxDir, 'reconcile'), { recursive: true, mode: 0o700 });
      await mkdir(join(dataDir, 'reconcile'), { recursive: true, mode: 0o700 });
      await writeFile(join(dataDir, 'capability-token'), JSON.stringify({
        version: 1, token, issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
      }), { mode: 0o600 });
      const now = Date.now();
      if (reason === 'maintenance_active') {
        await writeFile(join(dataDir, 'reconcile', 'maintenance.lock'), JSON.stringify({
          version: 1, ownerToken: 'maint_warn', epoch: 1, sessionId: 'ses_warn', pid: process.pid,
          leaseUntil: now + 60_000, heartbeatAt: now, acquiredAt: now, fenced: false,
        }), { mode: 0o600 });
      } else if (reason === 'reconcile_hold') {
        await writeFile(join(outboxDir, 'ob_hold_warn.json'), JSON.stringify({
          version: 1, id: 'ob_hold_warn', requestId: 'req_hold_warn', endpoint: '/write', method: 'POST',
          body: { items: [] }, createdAt: now - 1000, expiresAt: now + 600_000, attempts: 0,
          lastAttemptAt: null, lastError: null, state: 'pending', lineageRootId: 'ob_hold_warn',
          generation: 0, splitDepth: 0, parentId: null, reconcileHold: { version: 1 },
        }), { mode: 0o600 });
      } else {
        const intent = {
          version: 1,
          kind: 'reintent',
          oldLineageRootId: reason === 'terminal_archive_full' ? 'ob_term_warn' : 'ob_pending_warn',
          reintentKey: reason === 'terminal_archive_full' ? 'b'.repeat(64) : 'c'.repeat(64),
          status: reason === 'terminal_archive_full' ? 'conflict_terminal' : 'old-retired',
          createdAt: now - 1000,
          updatedAt: now,
          attempts: 0,
          reason: 'state_unknown',
          old: { leafId: reason === 'terminal_archive_full' ? 'ob_term_warn' : 'ob_pending_warn' },
          new: { id: reason === 'terminal_archive_full' ? 'ob_term_warn_new' : 'ob_pending_warn_new' },
          supersedes: {},
        };
        await mkdir(join(outboxDir, 'reintent'), { recursive: true, mode: 0o700 });
        const hash = createHash('sha256').update(intent.oldLineageRootId, 'utf8').digest('hex');
        await writeFile(join(outboxDir, 'reintent', `${hash}.json`), JSON.stringify(intent), { mode: 0o600 });
        if (reason === 'terminal_archive_full') {
          await writeFile(join(outboxDir, 'reconcile', 'terminal-archive-full.json'), JSON.stringify({
            version: 1, kind: 'terminal_archive_full', files: 1000, bytes: 4 * 1024 * 1024, at: now,
          }), { mode: 0o600 });
        }
      }
      const handle = await startSidecar({
        home,
        port: 0,
        heartbeatMs: 5_000,
        hostToken: 'host-token',
        env: {
          MEBULAR_HOME: home,
          MEBULAR_CAPABILITY_URL: capability.url,
          MEBULAR_CAPABILITY_TOKEN: token,
        },
      });
      handles.push(handle);
      expect(handle.local.recoveryBlocked).toBe(true);
      const response = await fetch(`${handle.url}/status`, { headers: bearer('host-token') });
      const data = (await response.json() as any).data;
      expect(data).toMatchObject({ mode: 'mcp', degraded: true });
      const expectedWarning = reason === 'reintent_pending' ? 'outbox_reintent_pending' : reason;
      expect(data.warnings).toContain(expectedWarning);
      expect(data.warnings).not.toContain('outbox_recovery_blocked');
      await handle.stop();
    }
  }, 30000);

  it('recoveryBlocked 恢复 publish-after-write 抛错：停 replayer/回滚 mcp+degraded，后续成功 publish 才 ready/replay', async () => {
    const home = await temp();
    const token = 'recovery-publish-throw-token';
    const capability = await controlledCapability(token);
    let failPublish = true;
    const now = Date.now();
    const activeId = 'ob_recovery_publish_throw';
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 1_000,
      discoveryFault: async (phase) => {
        if (phase === 'publish-after-write' && failPublish) {
          throw new Error('injected recovery publish fault');
        }
      },
    });
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 60_000;
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    const discoveryPath = join(home, 'memory-runtime.json');
    expect(handle.local.recoveryBlocked).toBe(true);
    await releaseRecoveryRotationLock(outboxDir);

    await waitFor(async () => {
      try {
        await stat(discoveryPath);
        return false;
      } catch {
        return true;
      }
    }, 10000);
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
        .then((response) => response.json())
        .catch(() => null) as any;
      const readers = await handle.local.outbox.listReaders(Date.now());
      return status?.data?.mode === 'mcp'
        && status?.data?.degraded === true
        && handle.server.mode === 'mcp'
        && readers.length === 0;
    }, 5000);
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);
    const requestsBefore = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);
    expect(await handle.local.outbox.acquireReplayLease(activeId, { now: Date.now() }))
      .toMatchObject({ state: 'blocked' });

    failPublish = false;
    await waitForActiveImmersive(handle, 10000);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    const requestsBeforeReplay = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 1, dead: 0 });
    expect(replayRequests(capability).slice(requestsBeforeReplay).some((request) => request.path.endsWith('/write')))
      .toBe(true);
    await expect(stat(activePath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25000);

  it('recoveryBlocked 恢复 publishDiscovery 返回 false（post-write 撤销）：停 replayer/回滚，恢复 owned discovery 后才 ready/replay', async () => {
    const home = await temp();
    const token = 'recovery-publish-false-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = 'ob_recovery_publish_false';
    let handleRef: SidecarHandle | null = null;
    let removeOnce = true;
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 1_000,
      discoveryFault: async (phase) => {
        if (phase === 'publish-after-write' && removeOnce && handleRef) {
          removeOnce = false;
          await rm(handleRef.paths.discoveryPath, { force: true });
        }
      },
    });
    handleRef = handle;
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 60_000;
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    const discoveryPath = handle.paths.discoveryPath;
    const ownDiscovery = JSON.stringify(handle.discovery);
    await releaseRecoveryRotationLock(outboxDir);

    await waitFor(async () => {
      try {
        await stat(discoveryPath);
        return false;
      } catch {
        return true;
      }
    }, 10000);
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
        .then((response) => response.json())
        .catch(() => null) as any;
      const readers = await handle.local.outbox.listReaders(Date.now());
      return status?.data?.mode === 'mcp'
        && handle.server.mode === 'mcp'
        && readers.length === 0;
    }, 5000);
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);
    const requestsBefore = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);
    expect(await handle.local.outbox.acquireReplayLease(activeId, { now: Date.now() }))
      .toMatchObject({ state: 'blocked' });

    // 恢复本实例自己的 mcp/degraded discovery（条件满足），下一次 publish 才能 ready。
    await writeFile(discoveryPath, ownDiscovery, { mode: 0o600 });
    await waitForActiveImmersive(handle, 10000);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    const requestsBeforeReplay = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 1, dead: 0 });
    expect(replayRequests(capability).slice(requestsBeforeReplay).some((request) => request.path.endsWith('/write')))
      .toBe(true);
    await expect(stat(activePath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25000);

  it.each(['delete', 'replace'] as const)('recoveryBlocked 窗口 discovery %s：保持 mcp+degraded 不重建 ready，恢复 owned 后才 ready/replay', async (mode) => {
    const home = await temp();
    const token = `recovery-discovery-${mode}-token`;
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = `ob_recovery_discovery_${mode}`;
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
    });
    const startSpy = jest.spyOn(handle.settlement.replayer, 'start');
    const discoveryPath = handle.paths.discoveryPath;
    const ownDiscovery = JSON.parse(await readFile(discoveryPath, 'utf8'));
    if (mode === 'delete') {
      await rm(discoveryPath, { force: true });
    } else {
      await writeFile(discoveryPath, JSON.stringify({
        ...ownDiscovery,
        pid: ownDiscovery.pid + 1,
        startedAt: ownDiscovery.startedAt + 1,
      }), { mode: 0o600 });
    }
    const foreignBefore = mode === 'replace' ? await readFile(discoveryPath, 'utf8') : null;
    await releaseRecoveryRotationLock(outboxDir);
    const expectedWarning = mode === 'delete' ? 'discovery_missing' : 'discovery_mismatch';
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
        .then((response) => response.json())
        .catch(() => null) as any;
      return status?.data?.mode === 'mcp'
        && status?.data?.degraded === true
        && status?.data?.warnings?.includes(expectedWarning);
    }, 5000);
    if (mode === 'delete') {
      await expect(stat(discoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(await readFile(discoveryPath, 'utf8')).toBe(foreignBefore);
    }
    expect(startSpy).not.toHaveBeenCalled();
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const requestsBefore = replayRequests(capability).length;
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 60_000;
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);
    expect(await handle.local.outbox.acquireReplayLease(activeId, { now: Date.now() }))
      .toMatchObject({ state: 'blocked' });
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);

    // 条件满足（恢复本实例 owned discovery）后才允许 ready/replay。
    await writeFile(discoveryPath, JSON.stringify(ownDiscovery), { mode: 0o600 });
    await waitForActiveImmersive(handle, 10000);
    expect(startSpy).toHaveBeenCalled();
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    const requestsBeforeReplay = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 1, dead: 0 });
    expect(replayRequests(capability).slice(requestsBeforeReplay).some((request) => request.path.endsWith('/write')))
      .toBe(true);
    await expect(stat(activePath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25000);

  it.each(['disabled', 'token'] as const)('recoveryBlocked 窗口 capability %s：不进入 immersive/不启动 replayer/无 POST，恢复可达后才 ready/replay', async (mode) => {
    const home = await temp();
    const token = `recovery-capability-${mode}-token`;
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = `ob_recovery_capability_${mode}`;
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
    });
    const startSpy = jest.spyOn(handle.settlement.replayer, 'start');
    if (mode === 'disabled') {
      capability.state.enabled = false;
    } else {
      capability.state.token = 'wrong-recovery-token';
    }
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 60_000;
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    await releaseRecoveryRotationLock(outboxDir);
    const expectedWarning = mode === 'disabled' ? 'capability_disabled' : 'capability_token_invalid';
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
        .then((response) => response.json())
        .catch(() => null) as any;
      return status?.data?.mode === 'mcp'
        && status?.data?.capability?.reachable === false
        && status?.data?.warnings?.includes(expectedWarning);
    }, 5000);
    const discovery = JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8'));
    expect(discovery.mode).toBe('mcp');
    expect(discovery.mode).not.toBe('immersive');
    expect(startSpy).not.toHaveBeenCalled();
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const requestsBefore = replayRequests(capability).length;
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);
    expect(await handle.local.outbox.acquireReplayLease(activeId, { now: Date.now() }))
      .toMatchObject({ state: 'blocked' });
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);

    if (mode === 'disabled') {
      capability.state.enabled = true;
    } else {
      capability.state.token = token;
    }
    await waitForActiveImmersive(handle, 10000);
    expect(startSpy).toHaveBeenCalled();
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    const requestsBeforeReplay = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 1, dead: 0 });
    expect(replayRequests(capability).slice(requestsBeforeReplay).some((request) => request.path.endsWith('/write')))
      .toBe(true);
    await expect(stat(activePath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25000);

  it('recoveryBlocked 恢复后补齐 finalize 收口：lifecycle.resume 后、ready publish 前 reconcile，marker/meta 清除', async () => {
    const home = await temp();
    const token = 'recovery-finalize-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const deadId = 'ob_recovery_finalize_dead';
    let reconcileCalled = false;
    let reconcileCount = 0;
    let readySawReconcile: boolean | null = null;
    const deadItem = recoveryActiveItem(deadId, now, {
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
      meta: { needsFinalize: true, finalizeOutcome: 'dead' },
    });
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      deadItems: [deadItem],
      heartbeatMs: 100,
      discoveryFault: async (phase) => {
        if (phase === 'publish-after-write') readySawReconcile = reconcileCalled;
      },
    });
    const originalReconcile = handle.settlement.ingest.reconcileReplayFinalizations
      .bind(handle.settlement.ingest);
    handle.settlement.ingest.reconcileReplayFinalizations = async (...args) => {
      const result = await originalReconcile(...args);
      reconcileCalled = true;
      reconcileCount += 1;
      return result;
    };
    expect(await handle.local.outbox.listNeedsFinalize()).toHaveLength(0);
    await releaseRecoveryRotationLock(outboxDir);
    await waitForActiveImmersive(handle, 10000);
    expect(reconcileCount).toBeGreaterThan(0);
    expect(readySawReconcile).toBe(true);
    expect(await handle.local.outbox.listNeedsFinalize()).toHaveLength(0);
    const deadAfter = JSON.parse(await readFile(join(outboxDir, 'dead', `${deadId}.json`), 'utf8'));
    expect(deadAfter.error).toBe('validation_failed');
    expect(deadAfter.meta?.needsFinalize).toBeUndefined();
  }, 20000);

  it('recoveryBlocked prepared 失败清理跳过 unregisterReader：unregister gate 下不 draining/不阻塞，恢复 ready/replay', async () => {
    const home = await temp();
    const token = 'recovery-prepared-stop-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = 'ob_recovery_prepared_stop';
    let failOnce = true;
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
      discoveryFault: async (phase) => {
        if (phase === 'publish-after-write' && failOnce) {
          failOnce = false;
          throw new Error('injected first recovery publish failure');
        }
      },
    });
    const drainGate = gateOutboxUnregister(handle);
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 60_000;
    const activePath = join(outboxDir, `${activeId}.json`);
    await releaseRecoveryRotationLock(outboxDir);
    await waitForActiveImmersive(handle, 10000);
    // prepared 失败从未注册 reader，stop 直接 stopped，不触发 unregister gate/draining。
    expect(drainGate.calls()).toBe(0);
    expect(handle.settlement.replayer.draining).toBe(false);
    expect(handle.server.mode).toBe('immersive');
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    const requestsBefore = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 1, dead: 0 });
    expect(replayRequests(capability).slice(requestsBefore).some((request) => request.path.endsWith('/write')))
      .toBe(true);
    await expect(stat(activePath)).rejects.toMatchObject({ code: 'ENOENT' });
    drainGate.release();
  }, 20000);
  it('普通 resume drain-timeout：unregister gate 下不打开 immersive/不 start，有界保持 mcp+degraded，释放后恢复', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-drain-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('resume-drain-a');
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 100,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'resume-drain-a',
      },
    });
    handles.push(handle);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 15000);
    const drainGate = gateOutboxUnregister(handle);
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        return isDormantDiscovery(JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8')));
      } catch {
        return false;
      }
    }, 15000);
    expect(handle.settlement.replayer.draining).toBe(true);
    const startSpy = jest.spyOn(handle.settlement.replayer, 'start');
    const setModeSpy = jest.spyOn(handle.server, 'setMode');
    capability.state.token = 'resume-drain-b';
    capability.state.enabled = true;
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-drain-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
        .then((response) => response.json())
        .catch(() => null) as any;
      return status?.data?.mode === 'mcp'
        && status?.data?.degraded === true
        && status?.data?.warnings?.includes('replay_drain_timeout');
    }, 6000);
    const probesBefore = capability.state.requests
      .filter((request) => request.path.endsWith('/version')
        && request.authorization === 'Bearer resume-drain-b').length;
    await waitFor(async () => capability.state.requests
      .filter((request) => request.path.endsWith('/version')
        && request.authorization === 'Bearer resume-drain-b').length >= probesBefore + 2, 9000);
    expect(setModeSpy.mock.calls.some((call) => call[0] === 'immersive')).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(handle.server.mode).toBe('mcp');
    expect(handle.settlement.replayer.draining).toBe(true);
    const discovery = JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8'));
    expect(discovery.mode).toBe('mcp');
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);

    drainGate.release();
    await waitForActiveImmersive(handle, 10000);
    expect(handle.server.mode).toBe('immersive');
    expect(setModeSpy.mock.calls.some((call) => call[0] === 'immersive')).toBe(true);
    expect(startSpy).toHaveBeenCalled();
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
  }, 30000);

  it('P2 recoveryDiscoveryRolledBack restore post-write 被外部删除后清除标志：不误 create 重建，恢复 own 后才 ready', async () => {
    const home = await temp();
    const token = 'recovery-rollback-flag-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = 'ob_recovery_rollback_flag';
    let handleRef: SidecarHandle | null = null;
    let publishPhase = 0;
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
      discoveryFault: async (phase) => {
        if (phase !== 'publish-after-write') return;
        publishPhase += 1;
        if (publishPhase === 1) throw new Error('first recovery ready publish failure');
        if (publishPhase === 2 && handleRef) {
          // 模拟 restore mcp baseline 写出后被外部删除：rollbackOwnDiscovery 找不到 own，
          // seq 不增，restore 失败后必须清除 recoveryDiscoveryRolledBack。
          await rm(handleRef.paths.discoveryPath, { force: true });
        }
      },
    });
    handleRef = handle;
    const startSpy = jest.spyOn(handle.settlement.replayer, 'start');
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 60_000;
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    const discoveryPath = handle.paths.discoveryPath;
    await releaseRecoveryRotationLock(outboxDir);
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
        .then((response) => response.json())
        .catch(() => null) as any;
      return status?.data?.mode === 'mcp'
        && status?.data?.warnings?.includes('discovery_missing');
    }, 10000);
    // 再等待若干 heartbeat：标志已清，缺失不得触发 create:true 重建。
    const phaseAtRevocation = publishPhase;
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(publishPhase).toBe(phaseAtRevocation);
    await expect(stat(discoveryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(handle.server.mode).toBe('mcp');
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);
    const requestsBefore = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);

    // 条件满足：恢复 own discovery 后才允许 ready/replay。
    await writeFile(discoveryPath, JSON.stringify(handle.discovery), { mode: 0o600 });
    await waitForActiveImmersive(handle, 10000);
    expect(startSpy.mock.calls.length).toBeGreaterThan(1);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    const requestsBeforeReplay = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 1, dead: 0 });
    expect(replayRequests(capability).slice(requestsBeforeReplay).some((request) => request.path.endsWith('/write')))
      .toBe(true);
    await expect(stat(activePath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25000);

  it('recoveryBlocked 慢 reconcile gate 超过 replay interval：0 timer/reader/POST，保持 mcp+degraded/409，释放后 ready 激活并 replay', async () => {
    const home = await temp();
    const token = 'recovery-slow-reconcile-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = 'ob_recovery_slow_reconcile';
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
    });
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 150;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => { releaseReconcile = resolve; });
    const originalReconcile = handle.settlement.ingest.reconcileReplayFinalizations
      .bind(handle.settlement.ingest);
    handle.settlement.ingest.reconcileReplayFinalizations = async (...args) => {
      enteredResolve();
      await reconcileGate;
      return originalReconcile(...args);
    };
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    await releaseRecoveryRotationLock(outboxDir);
    await entered;
    // gate 挂起 > 4 个 replay interval：旧实现 5s/短 interval tick 会注册 reader 并 POST。
    await new Promise((resolve) => setTimeout(resolve, 650));
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
      .then((response) => response.json()) as any;
    expect(status.data).toMatchObject({ mode: 'mcp', degraded: true });
    expect(handle.server.mode).toBe('mcp');
    const discovery = JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8'));
    expect(discovery.mode).toBe('mcp');
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const requestsBefore = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);

    releaseReconcile();
    await waitForActiveImmersive(handle, 10000);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    await waitFor(async () => capability.state.requests
      .filter((request) => request.path.endsWith('/write')).length >= 1, 3000);
    await waitFor(async () => {
      try {
        await stat(activePath);
        return false;
      } catch {
        return true;
      }
    }, 3000);
  }, 25000);

  it('recoveryBlocked held publish-after-write gate 超过 replay interval：/ingest 409、非 ready、无 staging/outbox/readers/POST，释放后 ready/replay', async () => {
    const home = await temp();
    const token = 'recovery-slow-publish-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = 'ob_recovery_slow_publish';
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
    let holdOnce = true;
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
      discoveryFault: async (phase) => {
        if (phase !== 'publish-after-write') return;
        if (holdOnce) {
          holdOnce = false;
          enteredResolve();
          await publishGate;
        }
      },
    });
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 150;
    const drainGate = gateOutboxUnregister(handle);
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    await releaseRecoveryRotationLock(outboxDir);
    await entered;
    // 慢 publish 挂起 > 4 个 replay interval：ready 不可见、admission 关闭、0 readers/timers/POST。
    await new Promise((resolve) => setTimeout(resolve, 650));
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
      .then((response) => response.json()) as any;
    expect(status.data).toMatchObject({ mode: 'mcp', degraded: true });
    expect(handle.server.mode).toBe('mcp');
    const discovery = JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8'));
    expect(discovery.mode).toBe('mcp');
    const stagingBefore = (await handle.local.store.stats()).stagingChunks;
    const outboxBefore = await handle.local.outbox.stats();
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        chunks: [{ role: 'user', text: 'held publish must not stage' }],
        candidates: [{ kind: 'observation', content: { content: 'held publish must not stage' } }],
      }),
    });
    expect(rejected.status).toBe(409);
    expect((await handle.local.store.stats()).stagingChunks).toBe(stagingBefore);
    expect(await handle.local.outbox.stats()).toEqual(outboxBefore);
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const requestsDuringHold = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsDuringHold);
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);
    expect(drainGate.calls()).toBe(0);

    releasePublish();
    await waitForActiveImmersive(handle, 10000);
    expect(handle.server.mode).toBe('immersive');
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    await waitFor(async () => capability.state.requests
      .filter((request) => request.path.endsWith('/write')).length >= 1, 3000);
    await waitFor(async () => {
      try {
        await stat(activePath);
        return false;
      } catch {
        return true;
      }
    }, 3000);
    expect(drainGate.calls()).toBe(0);
    drainGate.release();
  }, 25000);
  it('recovery held registerReader/activate：/ingest 409、status/discovery 非 ready、无 staging/outbox/readers/POST，释放后 ready/replay', async () => {
    const home = await temp();
    const token = 'recovery-held-register-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = 'ob_recovery_held_register';
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
    });
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 150;
    const originalRegister = handle.local.outbox.registerReader.bind(handle.local.outbox);
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => { releaseRegister = resolve; });
    let holdOnce = true;
    handle.local.outbox.registerReader = async (instanceId, options) => {
      if (holdOnce) {
        holdOnce = false;
        enteredResolve();
        await registerGate;
      }
      return originalRegister(instanceId, options);
    };
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    await releaseRecoveryRotationLock(outboxDir);
    await entered;
    // activation 挂起 > 4 个 replay interval：admission/status 仍 mcp，无 timers/reader/POST。
    await new Promise((resolve) => setTimeout(resolve, 650));
    const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
      .then((response) => response.json()) as any;
    expect(status.data).toMatchObject({ mode: 'mcp', degraded: true });
    expect(handle.server.mode).toBe('mcp');
    const discovery = JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8'));
    expect(discovery.mode).toBe('mcp');
    const stagingBefore = (await handle.local.store.stats()).stagingChunks;
    const outboxBefore = await handle.local.outbox.stats();
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        chunks: [{ role: 'user', text: 'held activate must not stage' }],
        candidates: [{ kind: 'observation', content: { content: 'held activate must not stage' } }],
      }),
    });
    expect(rejected.status).toBe(409);
    expect((await handle.local.store.stats()).stagingChunks).toBe(stagingBefore);
    expect(await handle.local.outbox.stats()).toEqual(outboxBefore);
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const requestsDuringHold = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsDuringHold);
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);

    releaseRegister();
    await waitForActiveImmersive(handle, 10000);
    expect(handle.server.mode).toBe('immersive');
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    await waitFor(async () => capability.state.requests
      .filter((request) => request.path.endsWith('/write')).length >= 1, 3000);
    await waitFor(async () => {
      try {
        await stat(activePath);
        return false;
      } catch {
        return true;
      }
    }, 3000);
  }, 25000);

  it('recovery ready publish 后 activate 注册 reader 失败：回滚 ready/admission/timers，下一轮恢复 ready 并 replay', async () => {
    const home = await temp();
    const token = 'recovery-activate-fail-token';
    const capability = await controlledCapability(token);
    const now = Date.now();
    const activeId = 'ob_recovery_activate_fail';
    const { handle, outboxDir } = await startRecoveryBlockedSidecar({
      home,
      capability,
      token,
      activeItems: [recoveryActiveItem(activeId, now)],
      heartbeatMs: 100,
    });
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 150;
    const registerSpy = jest.spyOn(handle.local.outbox, 'registerReader')
      .mockRejectedValueOnce(new Error('EIO'));
    const activePath = join(outboxDir, `${activeId}.json`);
    const activeBefore = await readFile(activePath, 'utf8');
    await releaseRecoveryRotationLock(outboxDir);
    await waitFor(async () => registerSpy.mock.calls.length >= 1, 5000);
    await waitFor(async () => {
      try {
        await stat(handle.paths.discoveryPath);
        return false;
      } catch {
        return true;
      }
    }, 5000);
    await waitFor(async () => {
      const status = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
        .then((response) => response.json())
        .catch(() => null) as any;
      return status?.data?.mode === 'mcp'
        && status?.data?.degraded === true
        && handle.server.mode === 'mcp';
    }, 5000);
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const requestsBefore = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsBefore);
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);

    await waitForActiveImmersive(handle, 10000);
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    await waitFor(async () => capability.state.requests
      .filter((request) => request.path.endsWith('/write')).length >= 1, 3000);
    await waitFor(async () => {
      try {
        await stat(activePath);
        return false;
      } catch {
        return true;
      }
    }, 3000);
  }, 25000);

  it('普通 resume 慢 publish-after-write gate 超过 replay interval：prepared 无 timer/reader/POST，释放后 ready 激活并 replay', async () => {
    const home = await temp();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = join(dataDir, 'capability-token');
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-slow-a', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    const capability = await controlledCapability('resume-slow-a');
    let gateArmed = false;
    let enteredResolve!: () => void;
    let entered: Promise<void> | null = null;
    let releasePublish!: () => void;
    let publishGate: Promise<void> | null = null;
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 100,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capability.url,
        MEBULAR_CAPABILITY_TOKEN: 'resume-slow-a',
      },
      discoveryFault: async (phase) => {
        if (phase !== 'publish-after-write' || !gateArmed) return;
        gateArmed = false;
        enteredResolve();
        await publishGate;
      },
    });
    handles.push(handle);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 15000);
    capability.state.enabled = false;
    await waitFor(async () => {
      try {
        return isDormantDiscovery(JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8')));
      } catch {
        return false;
      }
    }, 15000);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length === 0, 5000);
    const activeId = 'ob_resume_slow_publish';
    const activePath = join(dataDir, 'outbox', `${activeId}.json`);
    const activeItem = recoveryActiveItem(activeId, Date.now());
    const activeBefore = JSON.stringify(activeItem);
    await writeFile(activePath, activeBefore, { mode: 0o600 });
    (handle.settlement.replayer as unknown as { intervalMs: number }).intervalMs = 150;
    entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
    gateArmed = true;
    capability.state.token = 'resume-slow-b';
    capability.state.enabled = true;
    await writeFile(tokenPath, JSON.stringify({
      version: 1, token: 'resume-slow-b', issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
    }), { mode: 0o600 });
    await entered;
    await new Promise((resolve) => setTimeout(resolve, 650));
    const statusDuringHold = await fetch(`${handle.url}/status`, { headers: bearer('host-token') })
      .then((response) => response.json()) as any;
    expect(statusDuringHold.data).toMatchObject({ mode: 'mcp', degraded: true });
    expect(handle.server.mode).toBe('mcp');
    const discoveryDuringHold = JSON.parse(await readFile(handle.paths.discoveryPath, 'utf8'));
    expect(discoveryDuringHold.mode).toBe('mcp');
    const stagingBefore = (await handle.local.store.stats()).stagingChunks;
    const outboxBefore = await handle.local.outbox.stats();
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { ...bearer('host-token'), 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId: 'opencode',
        chunks: [{ role: 'user', text: 'held resume must not stage' }],
        candidates: [{ kind: 'observation', content: { content: 'held resume must not stage' } }],
      }),
    });
    expect(rejected.status).toBe(409);
    expect((await handle.local.store.stats()).stagingChunks).toBe(stagingBefore);
    expect(await handle.local.outbox.stats()).toEqual(outboxBefore);
    expect(await handle.local.outbox.listReaders(Date.now())).toHaveLength(0);
    const requestsDuringHold = replayRequests(capability).length;
    expect(await handle.settlement.replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(replayRequests(capability).length).toBe(requestsDuringHold);
    expect(capability.state.requests.some((request) => request.path.endsWith('/write'))).toBe(false);
    expect(await readFile(activePath, 'utf8')).toBe(activeBefore);

    releasePublish();
    await waitForActiveImmersive(handle, 10000);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    await waitFor(async () => capability.state.requests
      .filter((request) => request.path.endsWith('/write')).length >= 1, 3000);
    await waitFor(async () => {
      try {
        await stat(activePath);
        return false;
      } catch {
        return true;
      }
    }, 3000);
  }, 25000);

  it('P2 staged ready discovery .ready-*.tmp：启动清死 PID/旧 PID 复用、stop 清本实例，保留其他活实例', async () => {
    const home = await temp();
    const deadPid = 987_654_321;
    const startedAt = Date.now();
    const otherStartedAt = startedAt + 10_000;
    const currentPst = Math.floor(Date.now() - process.uptime() * 1000);
    const uuidA = '11111111-2222-4333-8444-555555555555';
    const uuidB = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const uuidC = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const deadTemp = join(home, `memory-runtime.json.ready-${deadPid}-${startedAt}-dead.tmp`);
    const deadNewTemp = join(home, `memory-runtime.json.ready-${deadPid}-${startedAt}-${startedAt}-${uuidA}.tmp`);
    const otherTemp = join(home, `memory-runtime.json.ready-${process.pid}-${otherStartedAt}-other.tmp`);
    const reusedPidTemp = join(home, `memory-runtime.json.ready-${process.pid}-${currentPst - 60_000}-${otherStartedAt}-${uuidB}.tmp`);
    const otherLiveInstanceTemp = join(home, `memory-runtime.json.ready-${process.pid}-${currentPst}-${otherStartedAt}-${uuidC}.tmp`);
    const ownNewTemp = join(home, `memory-runtime.json.ready-${process.pid}-${currentPst}-${startedAt}-${uuidA}.tmp`);
    await mkdir(home, { recursive: true, mode: 0o700 });
    for (const path of [
      deadTemp,
      deadNewTemp,
      otherTemp,
      reusedPidTemp,
      otherLiveInstanceTemp,
      ownNewTemp,
    ]) {
      await writeFile(path, '{}', { mode: 0o600 });
    }
    const handle = await startSidecar({
      home,
      port: 0,
      startedAt,
      skipHandshake: true,
      hostToken: 'host-token',
      env: { MEBULAR_HOME: home },
    });
    handles.push(handle);
    await expect(stat(deadTemp)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(deadNewTemp)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(reusedPidTemp)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(ownNewTemp)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(otherTemp, 'utf8')).toBe('{}');
    expect(await readFile(otherLiveInstanceTemp, 'utf8')).toBe('{}');
    // 同 PID 但 tempStartedAt != 当前启动时间且无法证明 PID 复用的旧格式临时文件保守保留。
    const ownTemp = join(home, `memory-runtime.json.ready-${process.pid}-${startedAt}-own.tmp`);
    const ownNewTempAfterStart = join(home, `memory-runtime.json.ready-${process.pid}-${currentPst}-${startedAt}-${uuidB}.tmp`);
    await writeFile(ownTemp, '{}', { mode: 0o600 });
    await writeFile(ownNewTempAfterStart, '{}', { mode: 0o600 });
    await handle.stop();
    handles.splice(handles.indexOf(handle), 1);
    await expect(stat(ownTemp)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(ownNewTempAfterStart)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(otherTemp, 'utf8')).toBe('{}');
    expect(await readFile(otherLiveInstanceTemp, 'utf8')).toBe('{}');
    await rm(otherTemp, { force: true });
    await rm(otherLiveInstanceTemp, { force: true });
  }, 15000);
 });
