// #416：installed / registered / running / serviceState 跨表面传播测试。
import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServiceView } from '../../packages/mcp/src/admin.mjs';
import { runtimeServiceStatus } from '../../packages/mcp/src/runtime-service.mjs';
import { resolveRuntime, runtimeStatus } from '../../packages/mcp/src/runtime-supervisor.mjs';
import { homeKey, writeRegistry } from '../../packages/mcp/src/profiles.mjs';

const tempDirs = [];
async function tempDir(prefix = 'win-svc-view-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

async function makeServiceView({ installed, registered, running, registration = null, error }) {
  const instanceHome = await tempDir('win-svc-inst-');
  const serviceHome = await tempDir('win-svc-home-');
  const saved = process.env.MEBULAR_SERVICE_UNIT_HOME;
  process.env.MEBULAR_SERVICE_UNIT_HOME = serviceHome;
  try {
    return await buildServiceView({
      home: instanceHome,
      platform: 'win32',
      cache: { load: (_key, loader) => loader() },
      statusLoader: async () => ({
        ok: true,
        installed,
        registered,
        running,
        registration,
        label: 'com.mebular.mebular-serve.test',
        autostart: true,
        ...(error ? { error } : {}),
      }),
      registeredKindsLoader: () => [],
    });
  } finally {
    if (saved === undefined) delete process.env.MEBULAR_SERVICE_UNIT_HOME;
    else process.env.MEBULAR_SERVICE_UNIT_HOME = saved;
  }
}

describe('serviceState 与 status 传播（#416）', () => {
  it('buildServiceView 透传 installed/registration 并区分四种 serviceState', async () => {
    const reg = { mechanism: 'scheduled-task', verified: false, error: 'not found' };
    const installedNotRegistered = await makeServiceView({
      installed: true,
      registered: false,
      running: false,
      registration: reg,
    });
    expect(installedNotRegistered).toMatchObject({
      installed: true,
      registered: false,
      running: false,
      serviceState: 'installed_not_registered',
      registration: reg,
    });

    const registeredNotRunning = await makeServiceView({
      installed: true,
      registered: true,
      running: false,
      registration: { mechanism: 'scheduled-task', verified: true },
    });
    expect(registeredNotRunning.serviceState).toBe('registered_not_running');

    const running = await makeServiceView({
      installed: true,
      registered: true,
      running: true,
      registration: { mechanism: 'scheduled-task', verified: true },
    });
    expect(running.serviceState).toBe('running');

    const notInstalled = await makeServiceView({ installed: false, registered: false, running: false });
    expect(notInstalled.serviceState).toBe('not_installed');
  });

  it('runtimeServiceStatus 透传 installed/registration（serviceLib 注入）', async () => {
    const root = await tempDir('win-svc-root-');
    const home = await tempDir('win-svc-inst-');
    const serviceHome = await tempDir('win-svc-home-');
    const cliPath = join(root, 'mebular.mjs');
    await writeFile(cliPath, '// fake cli\n', 'utf-8');
    const registration = { mechanism: 'scheduled-task', verified: true };
    const serviceLib = {
      serviceStatus: () => ({
        ok: true,
        installed: true,
        registered: true,
        running: false,
        registration,
        label: 'com.mebular.mebular-serve.test',
        autostart: true,
        foreign: false,
        unitPath: join(serviceHome, 'unit.xml'),
        args: [cliPath, 'serve'],
        execPath: process.execPath,
      }),
    };
    const status = await runtimeServiceStatus({
      root,
      home,
      serviceHome,
      env: {},
      platform: 'win32',
      serviceLib,
      fallbackProvider: {
        path: cliPath,
        kind: 'cli',
        owner: 'cli',
        version: '0.3.9',
        execPath: process.execPath,
      },
    });
    expect(status).toMatchObject({
      ok: true,
      installed: true,
      registered: true,
      running: false,
      registration,
    });
  });

  it('runtimeStatus 对 installed-but-not-registered 给出 serviceState 与 reason，daemon 仍为 unreachable', async () => {
    const userHome = await tempDir('win-svc-user-');
    const root = join(userHome, '.mebular');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'config.json'), JSON.stringify({
      deviceId: 'device-test',
      mcp: { http: { host: '127.0.0.1', port: 17331, auth: 'none' } },
    }, null, 2), 'utf-8');
    await writeRegistry(root, {
      v: 1,
      current: 'default',
      profiles: [{
        id: 'default',
        name: '忆云 1',
        home: '.',
        kind: 'root',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
        masterFingerprint: null,
        deviceId: 'device-test',
      }],
    });
    const registration = { mechanism: 'scheduled-task', verified: false, error: 'not found' };
    const service = {
      async status() {
        return {
          ok: true,
          installed: true,
          registered: false,
          running: false,
          registration,
          label: 'com.mebular.mebular-serve.test',
          autostart: true,
          foreign: false,
          unitPath: '/unit',
        };
      },
      async restart() { return { ok: true }; },
    };
    const result = await runtimeStatus({
      env: { PATH: '', MEBULAR_CLOUD_ROOT: root },
      userHome,
      probeHealthFn: async () => ({ ok: false, reason: 'unreachable' }),
      probePortFn: async () => false,
      service,
      includeSelf: true,
      includeStandardApp: false,
    });
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('down');
    expect(result.reason).toBe('service_not_registered');
    expect(result.daemon).toMatchObject({ status: 'down', reason: 'unreachable' });
    expect(result.serviceState).toBe('installed_not_registered');
    expect(result.service).toMatchObject({
      installed: true,
      registered: false,
      registration,
    });
    expect(result.message).toMatch(/重新安装|修复/);
    expect(homeKey(root)).toBeTruthy();

    // 旧失败残留文件不再被当成已托管 service：auto 模式可回到 child 计划。
    const resolved = await resolveRuntime({
      env: { PATH: '', MEBULAR_CLOUD_ROOT: root },
      userHome,
      probeHealthFn: async () => ({ ok: false, reason: 'unreachable' }),
      probePortFn: async () => false,
      service,
      includeSelf: true,
      includeStandardApp: false,
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.mode).toBe('child');
    expect(resolved.serviceState).toBe('installed_not_registered');
  });
});
