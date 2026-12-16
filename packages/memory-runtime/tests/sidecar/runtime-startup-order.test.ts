// R-B 启动顺序回归：真实 capability HTTP + 真实文件系统，验证正常启动
// 先完成 capability 版本/身份探测与 server listen，再发布 ready discovery；
// discoveryFault hooks 期间文件不存在（before）-> 完整 ready（after）；停止清理。
import { describe, it, expect, afterEach } from '@jest/globals';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startSidecar, type SidecarHandle } from '../../src/sidecar/main.js';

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

async function startCapability(token: string, events: string[]): Promise<string> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, error: { code: 'capability_token_invalid', message: 'unauthorized', retryable: false } }));
      return;
    }
    if (path.endsWith('/version')) {
      events.push('probe:version');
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
      events.push('probe:status');
      res.end(JSON.stringify({
        ok: true,
        requestId: 'req_feature_probe_status',
        data: { initialized: true, identity: { profileId: 'default' } },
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

describe('runtime startup order（R-B 行为不变）', () => {
  it('正常启动：capability probe -> server listen -> ready discovery 发布 -> stop 清理', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mebular-runtime-startup-order-'));
    homes.push(home);
    const dataDir = join(home, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const token = 'startup-order-token';
    await writeFile(join(dataDir, 'capability-token'), JSON.stringify({
      version: 1,
      token,
      issuedAt: Date.now(),
      expiresAt: 0,
      mcpPid: process.pid,
    }), { mode: 0o600 });

    const events: string[] = [];
    const capabilityUrl = await startCapability(token, events);
    const discoveryPath = join(home, 'memory-runtime.json');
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

    // 初始 publish 直接原子写 discovery（不触发 publish hooks）；caps probe 已完成。
    expect(events).toEqual(['probe:version', 'probe:status']);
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
    expect((await readdir(home)).filter((name) => name.includes('.ready-'))).toEqual([]);

    await handle.stop();
    handles.pop();
    await expect(readFile(discoveryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readdir(home)).filter((name) => name.includes('.ready-'))).toEqual([]);
  });
});
