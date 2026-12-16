// R-B 启动顺序/准入门禁回归：
// - 正常启动先完成 capability 版本/身份 + /status.idempotency.ready 探测，再发布 ready discovery；
// - /status.idempotency.ready !== true（false/缺失）或 /status 不可用：mcp+dormant+degraded，
//   不 stage ready / 不 activate / 不注册 reader / 不 replay / 不接收入站；
// - 恢复 ready 后 heartbeat 进入 staged ready（ready discovery + reader + replay）。
import { describe, it, expect, afterEach } from '@jest/globals';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startSidecar, type SidecarHandle } from '../../src/sidecar/main.js';
import { buildDiscovery } from '../../src/sidecar/discovery.js';

const homes: string[] = [];
const handles: SidecarHandle[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop().catch(() => undefined);
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  for (const home of homes.splice(0)) {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
});

type CapabilityStatusMode = 'ready' | 'not-ready' | 'missing' | 'unavailable';

interface CapabilityState {
  mode: CapabilityStatusMode;
  events: string[];
  writeRequests: number;
}

async function startCapability(token: string, state: CapabilityState): Promise<string> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, error: { code: 'capability_token_invalid', message: 'unauthorized', retryable: false } }));
      return;
    }
    if (path.endsWith('/version')) {
      state.events.push('probe:version');
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_feature_probe_version',
        data: {
          capabilityApiVersion: 1,
          schemaVersion: 1,
          mcpVersion: '0.3.1',
          coreVersion: '0.3.1',
          features: {},
          limits: {},
        },
        warnings: [],
        degraded: false,
      }));
      return;
    }
    if (path.endsWith('/status')) {
      state.events.push('probe:status');
      if (state.mode === 'unavailable') {
        res.statusCode = 503;
        res.end(JSON.stringify({
          ok: false,
          error: {
            code: 'idempotency_authority_unavailable',
            message: 'idempotency authority unavailable',
            retryable: false,
          },
        }));
        return;
      }
      const idempotency = state.mode === 'ready'
        ? { ready: true }
        : state.mode === 'not-ready' ? { ready: false } : undefined;
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_feature_probe_status',
        data: {
          initialized: true,
          identity: { profileId: 'default' },
          ...(idempotency ? { idempotency } : {}),
        },
        warnings: [],
        degraded: false,
      }));
      return;
    }
    if (path.endsWith('/write')) {
      state.writeRequests += 1;
      state.events.push('replay:write');
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_feature_replay_write',
        data: { created: 1, results: [] },
        warnings: [],
        degraded: false,
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'no', retryable: false } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/internal/memory/v1`;
}

async function waitFor(check: () => Promise<unknown>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function prepareHome(token: string, withOutboxItem = false): Promise<{
  home: string;
  dataDir: string;
  discoveryPath: string;
  outboxItemPath: string | null;
}> {
  const home = await mkdtemp(join(tmpdir(), 'mebular-runtime-startup-order-'));
  homes.push(home);
  const dataDir = join(home, 'memory-runtime');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, 'capability-token'), JSON.stringify({
    version: 1,
    token,
    issuedAt: Date.now(),
    expiresAt: 0,
    mcpPid: process.pid,
  }), { mode: 0o600 });
  let outboxItemPath: string | null = null;
  if (withOutboxItem) {
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    outboxItemPath = join(outboxDir, 'ob_ready_gate.json');
    await writeFile(outboxItemPath, JSON.stringify({
      version: 1,
      id: 'ob_ready_gate',
      requestId: 'req_ready_gate',
      endpoint: '/write',
      method: 'POST',
      body: { items: [] },
      createdAt: now,
      expiresAt: now + 600_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_ready_gate',
      generation: 0,
      splitDepth: 0,
      parentId: null,
    }), { mode: 0o600 });
  }
  return { home, dataDir, discoveryPath: join(home, 'memory-runtime.json'), outboxItemPath };
}

function readyTempFiles(names: string[]): string[] {
  return names.filter((name) => name.includes('.ready-'));
}

describe('runtime startup order（R-B 行为不变 + readiness gate）', () => {
  it('正常启动：capability probe（含 idempotency.ready）-> server listen -> ready discovery 发布 -> stop 清理', async () => {
    const token = 'startup-order-token';
    const { home, discoveryPath } = await prepareHome(token);
    const state: CapabilityState = { mode: 'ready', events: [], writeRequests: 0 };
    const capabilityUrl = await startCapability(token, state);
    let sawStagedTemp = false;
    let discoveryExistedDuringStage = false;
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 5_000,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capabilityUrl,
        MEBULAR_CAPABILITY_TOKEN: token,
      },
      discoveryFault: async (phase) => {
        state.events.push(`discovery:${phase}`);
        if (phase === 'publish-after-write') {
          // staged ready：真实 discovery 在 commit 前仍不存在，ready 仅写入 .ready-*.tmp。
          discoveryExistedDuringStage = await readFile(discoveryPath, 'utf8').then(() => true, () => false);
          const entries = await readdir(home);
          sawStagedTemp = entries.some((name) => name.includes('.ready-') && name.endsWith('.tmp'));
        }
      },
    });
    handles.push(handle);

    // 正常启动统一走 §1.5 阶段 C staged ready：probe -> stage(temp+hooks) -> activate -> commit。
    expect(state.events).toEqual([
      'probe:version',
      'probe:status',
      'discovery:publish-before-write',
      'discovery:publish-after-write',
    ]);
    expect(discoveryExistedDuringStage).toBe(false);
    expect(sawStagedTemp).toBe(true);
    expect(handle.discovery.state).toBe('ready');
    expect(handle.discovery.mode).toBe('immersive');
    expect(handle.discovery.port).toBe(handle.server.listenedPort);
    const published = JSON.parse(await readFile(discoveryPath, 'utf8'));
    expect(published).toMatchObject({
      pid: process.pid,
      port: handle.server.listenedPort,
      state: 'ready',
      mode: 'immersive',
      degraded: false,
    });
    expect(readyTempFiles(await readdir(home))).toEqual([]);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);

    await handle.stop();
    handles.pop();
    await expect(readFile(discoveryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(readyTempFiles(await readdir(home))).toEqual([]);
  });

  it('正常启动 staged ready 失败：保持 mcp+dormant+degraded、无 reader/replay，恢复后 staged ready 成功', async () => {
    const token = 'startup-stage-failure-token';
    const { home, dataDir, discoveryPath, outboxItemPath } = await prepareHome(token, true);
    const state: CapabilityState = { mode: 'ready', events: [], writeRequests: 0 };
    const capabilityUrl = await startCapability(token, state);
    let failPublish = true;
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 500,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capabilityUrl,
        MEBULAR_CAPABILITY_TOKEN: token,
      },
      discoveryFault: async (phase) => {
        if (phase === 'publish-before-write') state.events.push('discovery:publish-before-write');
        if (phase === 'publish-after-write') state.events.push('discovery:publish-after-write');
        if (phase === 'publish-after-write' && failPublish) {
          throw new Error('injected staged ready publish failure');
        }
      },
    });
    handles.push(handle);
    expect(handle.discovery.mode).toBe('mcp');
    expect(handle.discovery.state).toBe('degraded');
    expect(handle.server.mode).toBe('mcp');
    expect(handle.server.state).toBe('degraded');
    expect(await readdir(join(dataDir, 'outbox', 'readers')).catch(() => [])).toEqual([]);
    expect(state.writeRequests).toBe(0);
    expect(readyTempFiles(await readdir(home))).toEqual([]);
    await expect(stat(outboxItemPath!)).resolves.toBeTruthy();
    const blocked = JSON.parse(await readFile(discoveryPath, 'utf8'));
    expect(blocked).toMatchObject({ mode: 'mcp', state: 'degraded', degraded: true });
    await waitFor(async () => {
      const response = await fetch(`${handle.url}/status`, {
        headers: { authorization: 'Bearer host-token' },
      }).catch(() => null);
      if (!response?.ok) return false;
      const body = await response.json() as any;
      return body.data?.mode === 'mcp' && body.data?.degraded === true;
    }, 3000);
    const rejected = await fetch(`${handle.url}/ingest`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req_stage_fail', agentId: 'opencode', chunks: [] }),
    });
    expect(rejected.status).toBe(409);

    failPublish = false;
    await waitFor(async () => {
      try {
        const discovery = JSON.parse(await readFile(discoveryPath, 'utf8'));
        return discovery.mode === 'immersive'
          && discovery.state === 'ready'
          && handle.server.mode === 'immersive';
      } catch {
        return false;
      }
    }, 10_000);
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    expect(state.events.filter((event) => event === 'discovery:publish-after-write').length).toBeGreaterThanOrEqual(2);
    expect(readyTempFiles(await readdir(home))).toEqual([]);
    const summary = await handle.settlement.replayer.replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0 });
    expect(state.writeRequests).toBe(1);
    await expect(stat(outboxItemPath!)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25_000);

  it('outbox pending 导致 degraded=true 时 admission 仍 ready：/health.ready=true 且 discovery/status degraded=true', async () => {
    const token = 'pending-outbox-token';
    const { home, dataDir, discoveryPath } = await prepareHome(token);
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (let index = 0; index < 10; index += 1) {
      const id = `ob_pending_${index}`;
      await writeFile(join(outboxDir, `${id}.json`), JSON.stringify({
        version: 1,
        id,
        requestId: `req_pending_${index}`,
        endpoint: '/write',
        method: 'POST',
        body: { items: [] },
        createdAt: now,
        expiresAt: now + 600_000,
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        state: 'active',
        lineageRootId: id,
        generation: 0,
        splitDepth: 0,
        parentId: null,
      }), { mode: 0o600 });
    }
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 5_000,
      skipHandshake: true,
      hostToken: 'host-token',
      env: { MEBULAR_HOME: home },
    });
    handles.push(handle);

    expect(handle.server.mode).toBe('immersive');
    expect(handle.server.state).toBe('ready');
    expect(handle.server.currentDegraded()).toBe(true);
    expect(handle.discovery).toMatchObject({
      mode: 'immersive',
      state: 'ready',
      degraded: true,
    });
    const published = JSON.parse(await readFile(discoveryPath, 'utf8'));
    expect(published).toMatchObject({ mode: 'immersive', state: 'ready', degraded: true });

    const healthResponse = await fetch(`${handle.url}/health`);
    expect(healthResponse.status).toBe(200);
    const health = await healthResponse.json() as any;
    expect(health).toMatchObject({
      ok: true,
      state: 'ready',
      mode: 'immersive',
      ready: true,
      degraded: true,
    });

    const statusResponse = await fetch(`${handle.url}/status`, {
      headers: { authorization: 'Bearer host-token' },
    });
    expect(statusResponse.status).toBe(200);
    const status = await statusResponse.json() as any;
    expect(status.data).toMatchObject({ mode: 'immersive', state: 'ready', degraded: true });
    expect(status.degraded).toBe(true);
    expect(await handle.local.outbox.stats()).toMatchObject({ items: 10 });
  });

  it('启动清理 dead-pid 遗留 discovery：unclean exit 后仍可完成 staged ready', async () => {
    const token = 'stale-discovery-token';
    const { home, dataDir, discoveryPath } = await prepareHome(token);
    const deadPid = 2_147_483_647;
    const stale = buildDiscovery({
      pid: deadPid,
      host: '127.0.0.1',
      port: 9,
      tokenFile: join(dataDir, 'host-token'),
      startedAt: 1,
      updatedAt: Date.now() - 60_000,
    });
    await writeFile(discoveryPath, JSON.stringify(stale), { mode: 0o600 });
    const state: CapabilityState = { mode: 'ready', events: [], writeRequests: 0 };
    const capabilityUrl = await startCapability(token, state);
    const handle = await startSidecar({
      home,
      port: 0,
      heartbeatMs: 5_000,
      hostToken: 'host-token',
      env: {
        MEBULAR_HOME: home,
        MEBULAR_CAPABILITY_URL: capabilityUrl,
        MEBULAR_CAPABILITY_TOKEN: token,
      },
    });
    handles.push(handle);
    expect(handle.discovery.pid).toBe(process.pid);
    expect(handle.discovery).toMatchObject({ mode: 'immersive', state: 'ready' });
    const published = JSON.parse(await readFile(discoveryPath, 'utf8'));
    expect(published.pid).toBe(process.pid);
    expect(published.mode).toBe('immersive');
    await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
    expect(readyTempFiles(await readdir(home))).toEqual([]);
  });

  it.each([
    ['ready:false', 'not-ready', 'capability_not_ready'],
    ['idempotency missing', 'missing', 'capability_not_ready'],
    ['status unavailable', 'unavailable', 'idempotency_authority_unavailable'],
  ] as const)(
    '/status 未就绪（%s）：保持 mcp+dormant+degraded、无 staged ready/reader/replay/ingest，恢复后进入 staged ready',
    async (_label, initialMode, expectedWarning) => {
      const token = `readiness-${initialMode}-token`;
      const { home, dataDir, discoveryPath, outboxItemPath } = await prepareHome(token, true);
      const state: CapabilityState = { mode: initialMode, events: [], writeRequests: 0 };
      const capabilityUrl = await startCapability(token, state);
      const handle = await startSidecar({
        home,
        port: 0,
        heartbeatMs: 50,
        hostToken: 'host-token',
        env: {
          MEBULAR_HOME: home,
          MEBULAR_CAPABILITY_URL: capabilityUrl,
          MEBULAR_CAPABILITY_TOKEN: token,
        },
      });
      handles.push(handle);

      // 初始 discovery 必须是 mcp/degraded，不得发布 ready 或遗留 staged temp。
      expect(handle.discovery.mode).toBe('mcp');
      expect(handle.discovery.state).toBe('degraded');
      expect(handle.discovery.degraded).toBe(true);
      const initialDiscovery = JSON.parse(await readFile(discoveryPath, 'utf8'));
      expect(initialDiscovery).toMatchObject({ mode: 'mcp', state: 'degraded', degraded: true });
      expect(readyTempFiles(await readdir(home))).toEqual([]);
      expect(await readdir(join(dataDir, 'outbox', 'readers')).catch(() => [])).toEqual([]);
      expect(state.events.some((event) => event === 'replay:write')).toBe(false);
      expect(state.writeRequests).toBe(0);
      expect(await readFile(outboxItemPath!, 'utf8')).toContain('ob_ready_gate');

      // 经过至少一个 heartbeat 仍保持准入阻断 + 稳定 warning。
      await waitFor(async () => {
        const response = await fetch(`${handle.url}/status`, {
          headers: { authorization: 'Bearer host-token' },
        }).catch(() => null);
        if (!response?.ok) return false;
        const body = await response.json() as any;
        return body.data?.mode === 'mcp'
          && body.data?.degraded === true
          && body.data?.capability?.reachable === false
          && body.data?.warnings?.includes(expectedWarning);
      }, 5000);
      expect(handle.server.mode).toBe('mcp');
      expect(handle.server.state).toBe('degraded');
      expect(await readdir(join(dataDir, 'outbox', 'readers')).catch(() => [])).toEqual([]);
      expect(state.writeRequests).toBe(0);
      const rejected = await fetch(`${handle.url}/ingest`, {
        method: 'POST',
        headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: 'req_gate', agentId: 'opencode', chunks: [] }),
      });
      expect(rejected.status).toBe(409);
      expect((await rejected.json() as any).error.code).toBe('mode_mismatch');

      // AB 恢复（idempotency.ready=true）：heartbeat 重试进入 staged ready。
      state.mode = 'ready';
      await waitFor(async () => {
        try {
          const discovery = JSON.parse(await readFile(discoveryPath, 'utf8'));
          return discovery.mode === 'immersive'
            && discovery.state === 'ready'
            && handle.server.mode === 'immersive';
        } catch {
          return false;
        }
      }, 10_000);
      await waitFor(async () => (await handle.local.outbox.listReaders(Date.now())).length > 0, 3000);
      expect(readyTempFiles(await readdir(home))).toEqual([]);
      const status = await fetch(`${handle.url}/status`, {
        headers: { authorization: 'Bearer host-token' },
      });
      const statusBody = await status.json() as any;
      expect(statusBody.data.capability).toMatchObject({ reachable: true, error: null });
      expect(statusBody.data.warnings).not.toContain(expectedWarning);

      // ready 后才允许 replay：手动触发一次 replay 收口预置 active 项。
      const summary = await handle.settlement.replayer.replayOnce();
      expect(summary).toMatchObject({ settled: 1, dead: 0 });
      expect(state.writeRequests).toBe(1);
      expect(state.events).toContain('replay:write');
      await expect(stat(outboxItemPath!)).rejects.toMatchObject({ code: 'ENOENT' });
    },
    25_000,
  );
});
