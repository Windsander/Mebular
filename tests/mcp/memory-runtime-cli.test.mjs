// W3b：`mebular memory-runtime status|start|stop|restart` CLI。
//
// 覆盖：稳定 JSON、与 `mebular runtime` 分离、真实 fake sidecar 的 start/status/restart/stop、
// 错误码（not_installed=3、capability token 缺失=5、用法=2）、不泄漏 token、status 零副作用。

import { describe, it, expect, afterEach } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryRuntimeSupervisor, pidAlive } from '../../packages/mcp/src/memory-runtime-supervisor.mjs';
import { appendMemoryRuntimeLog } from '../../packages/mcp/src/memory-runtime-diagnostics.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = join(ROOT, 'packages', 'mcp', 'bin', 'mebular.mjs');
const FAKE = join(ROOT, 'tests', 'mcp', 'fixtures', 'memory-runtime-fake-sidecar.mjs');

const dirs = [];
const pids = [];

async function tempDir(prefix = 'memory-runtime-cli-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const pid of pids.splice(0)) {
    if (!pidAlive(pid)) continue;
    try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    const deadline = Date.now() + 1500;
    while (pidAlive(pid) && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  while (dirs.length > 0) await rm(dirs.pop(), { recursive: true, force: true });
});

async function writeConfig(home, memoryRuntime) {
  await writeFile(join(home, 'config.json'), JSON.stringify({ memoryRuntime }, null, 2), 'utf-8');
}

async function writeCapabilityToken(home, token = 'capability-cli-secret') {
  const dir = join(home, 'memory-runtime');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(dir, 'capability-token'),
    JSON.stringify({ version: 1, token, issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid }),
    { mode: 0o600 },
  );
  return token;
}

function envFor(home, extra = {}) {
  const env = {
    ...process.env,
    PATH: '',
    MEBULAR_HOME: home,
    ...extra,
  };
  delete env.MEBULAR_CAPABILITY_TOKEN;
  delete env.MEBULAR_MEMORY_RUNTIME_DISABLE;
  return env;
}

function runCli(env, ...args) {
  return spawnSync(process.execPath, [CLI, 'memory-runtime', ...args, '--json'], {
    env,
    encoding: 'utf-8',
    timeout: 20_000,
  });
}

function parse(result) {
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout);
}

async function waitForCliReady(env, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = runCli(env, 'status');
    expect(result.status).toBe(0);
    const json = parse(result);
    if (json.state === 'ready') return json;
    if (Date.now() >= deadline) return json;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
}

describe('mebular memory-runtime CLI', () => {
  it('status：无 sidecar 时稳定 JSON，不创建 memory-runtime 目录', async () => {
    const home = await tempDir();
    const result = runCli(envFor(home), 'status');
    expect(result.status).toBe(0);
    const json = parse(result);
    expect(json).toMatchObject({
      ok: true,
      kind: 'memory-runtime',
      action: 'status',
      enabled: false,
      state: 'stopped',
      reason: 'disabled',
    });
    expect(existsSync(join(home, 'memory-runtime'))).toBe(false);
    expect(JSON.stringify(json)).not.toMatch(/token|secret/i);
  });

  it('start → status → restart → stop：真实进程生命周期，JSON 稳定且不泄漏 token', async () => {
    const home = await tempDir();
    const envOut = join(home, 'fake-env.json');
    const spawnsOut = join(home, 'spawns.txt');
    await writeConfig(home, { enabled: true, command: FAKE, startTimeoutMs: 3000 });
    const capabilityToken = await writeCapabilityToken(home);
    const env = envFor(home, {
      FAKE_SIDECAR_ENV_OUT: envOut,
      FAKE_SIDECAR_SPAWNS_OUT: spawnsOut,
    });

    const started = runCli(env, 'start');
    expect(started.status).toBe(0);
    const first = parse(started);
    expect(first).toMatchObject({
      ok: true,
      kind: 'memory-runtime',
      action: 'start',
      enabled: true,
      state: 'ready',
      managed: true,
      attached: false,
    });
    expect(typeof first.pid).toBe('number');
    pids.push(first.pid);
    const fakeEnv = JSON.parse(await readFile(envOut, 'utf-8'));
    expect(fakeEnv.argv[0]).toBe('serve');
    expect(fakeEnv.argv).not.toContain('--parent-pid');
    expect(fakeEnv.env.MEBULAR_CAPABILITY_TOKEN).toBe(capabilityToken);
    expect(fakeEnv.env.MEBULAR_MEMORY_RUNTIME_TOKEN).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(started.stdout).not.toContain(fakeEnv.env.MEBULAR_MEMORY_RUNTIME_TOKEN);
    expect(started.stdout).not.toMatch(/tokenFile|host-token/);

    const again = runCli(env, 'start');
    expect(again.status).toBe(0);
    const secondStart = parse(again);
    expect(secondStart).toMatchObject({
      ok: true,
      action: 'start',
      pid: first.pid,
      managed: false,
      attached: true,
    });
    // Attaching can observe one slow Windows health probe as degraded; wait
    // for the existing sidecar to settle before asserting the status contract.
    expect(['ready', 'degraded']).toContain(secondStart.state);
    expect(await waitForCliReady(env)).toMatchObject({
      state: 'ready',
      pid: first.pid,
      managed: false,
      attached: true,
    });

    const status = runCli(env, 'status');
    expect(status.status).toBe(0);
    const statusJson = parse(status);
    expect(statusJson).toMatchObject({
      ok: true,
      action: 'status',
      state: 'ready',
      pid: first.pid,
      managed: false,
      attached: true,
    });
    expect(status.stdout).not.toContain(fakeEnv.env.MEBULAR_CAPABILITY_TOKEN);

    const restarted = runCli(env, 'restart');
    expect(restarted.status).toBe(0);
    const second = parse(restarted);
    expect(second).toMatchObject({ ok: true, action: 'restart', state: 'ready', managed: true });
    expect(second.pid).not.toBe(first.pid);
    pids.push(second.pid);
    expect(pidAlive(first.pid)).toBe(false);

    const stopped = runCli(env, 'stop');
    expect(stopped.status).toBe(0);
    const stopJson = parse(stopped);
    expect(stopJson).toMatchObject({ ok: true, action: 'stop', state: 'stopped', pid: null });
    expect(pidAlive(second.pid)).toBe(false);
    expect(existsSync(join(home, 'memory-runtime.json'))).toBe(false);
    expect((await readFile(spawnsOut, 'utf-8')).trim().split('\n')).toHaveLength(2);
  });

  it('manual：热禁用/恢复与 MCP dispose 保留 PID，显式 restart/stop 轮换并停止', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: true, command: FAKE, startTimeoutMs: 3000 });
    await writeCapabilityToken(home, 'manual-capability-a');
    const env = envFor(home, { FAKE_SIDECAR_RECOVER_ON_CAPABILITY_FILE: '1' });
    const started = runCli(env, 'start');
    expect(started.status).toBe(0);
    const first = parse(started);
    pids.push(first.pid);
    const firstDiscovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf-8'));
    const firstHostToken = JSON.parse(await readFile(firstDiscovery.tokenFile, 'utf-8')).token;
    const config = { memoryRuntime: { enabled: true, command: FAKE, startTimeoutMs: 3000 } };
    const supervisor = new MemoryRuntimeSupervisor({
      home,
      config,
      env,
      profileId: () => 'default',
    });
    expect(await supervisor.start()).toMatchObject({ state: 'ready', attached: true, managed: false });

    config.memoryRuntime.enabled = false;
    await rm(join(home, 'memory-runtime', 'capability-token'), { force: true });
    expect(await supervisor.stop({ includeAttached: false })).toMatchObject({ state: 'stopped', error: null });
    expect(pidAlive(first.pid)).toBe(true);
    const dormant = await fetch(`${firstDiscovery.url}/status`, {
      headers: { authorization: `Bearer ${firstHostToken}` },
    });
    expect((await dormant.json()).data).toMatchObject({ mode: 'mcp', state: 'stopped' });
    expect(existsSync(join(home, 'memory-runtime.json'))).toBe(false);
    const rejected = await fetch(`${firstDiscovery.url}/ingest`, {
      method: 'POST',
      headers: { authorization: `Bearer ${firstHostToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(409);
    expect((await rejected.json()).error.code).toBe('mode_mismatch');

    await writeCapabilityToken(home, 'manual-capability-b');
    const restartedMcp = new MemoryRuntimeSupervisor({
      home,
      config: { memoryRuntime: { enabled: true, command: FAKE, startTimeoutMs: 3000 } },
      env,
      profileId: () => 'default',
    });
    expect(await restartedMcp.start()).toMatchObject({ state: 'ready', attached: true, pid: first.pid });
    await restartedMcp.dispose();
    expect(pidAlive(first.pid)).toBe(true);

    const restarted = runCli(env, 'restart');
    expect(restarted.status).toBe(0);
    const second = parse(restarted);
    pids.push(second.pid);
    expect(second.pid).not.toBe(first.pid);
    const secondDiscovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf-8'));
    const secondHostToken = JSON.parse(await readFile(secondDiscovery.tokenFile, 'utf-8')).token;
    expect(secondHostToken).not.toBe(firstHostToken);
    expect(pidAlive(first.pid)).toBe(false);
    expect(runCli(env, 'stop').status).toBe(0);
    expect(pidAlive(second.pid)).toBe(false);
  }, 45000);

  it('discovery 刚删除且 sidecar 仍 immersive 时 CLI restart/stop 仍可通过 start.lock 停止', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: true, command: FAKE, startTimeoutMs: 3000 });
    await writeCapabilityToken(home);
    const env = envFor(home, { FAKE_SIDECAR_HEARTBEAT_MS: '5000' });
    const started = runCli(env, 'start');
    expect(started.status).toBe(0);
    const first = parse(started);
    pids.push(first.pid);
    await rm(join(home, 'memory-runtime.json'), { force: true });

    const restarted = runCli(env, 'restart');
    expect(restarted.status).toBe(0);
    const second = parse(restarted);
    pids.push(second.pid);
    expect(second.pid).not.toBe(first.pid);
    expect(pidAlive(first.pid)).toBe(false);
    const secondDiscovery = JSON.parse(await readFile(join(home, 'memory-runtime.json'), 'utf-8'));
    expect(secondDiscovery.pid).toBe(second.pid);

    await rm(join(home, 'memory-runtime.json'), { force: true });
    const stopped = runCli(env, 'stop');
    expect(stopped.status).toBe(0);
    expect(parse(stopped)).toMatchObject({ ok: true, action: 'stop', state: 'stopped' });
    expect(pidAlive(second.pid)).toBe(false);
    expect(existsSync(join(home, 'memory-runtime', 'start.lock'))).toBe(false);
  }, 30000);

  it('start 未安装 sidecar：退出码 3', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: true, command: join(home, 'missing-sidecar.mjs') });
    const result = runCli(envFor(home), 'start');
    expect(result.status).toBe(3);
    const json = parse(result);
    expect(json).toMatchObject({ ok: false, state: 'not_installed', error: { code: 'not_installed' } });
  });

  it('start 缺少 capability token：退出码 5，不 spawn', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: true, command: FAKE, startTimeoutMs: 500 });
    const result = runCli(envFor(home), 'start');
    expect(result.status).toBe(5);
    const json = parse(result);
    expect(json).toMatchObject({ ok: false, state: 'failed', error: { code: 'capability_token_missing' } });
    expect(existsSync(join(home, 'memory-runtime.json'))).toBe(false);
  });

  it('已有存活启动锁但 discovery 未就绪：退出码 7（sidecar_starting）', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: true, command: FAKE, startTimeoutMs: 120 });
    await writeCapabilityToken(home);
    await mkdir(join(home, 'memory-runtime'), { recursive: true, mode: 0o700 });
    await writeFile(join(home, 'memory-runtime', 'start.lock'), JSON.stringify({
      pid: process.pid,
      port: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      cloudId: null,
      profileId: null,
      command: 'serve',
    }), { mode: 0o600 });

    const result = runCli(envFor(home), 'start');
    expect(result.status).toBe(7);
    const json = parse(result);
    expect(json).toMatchObject({ ok: false, state: 'failed', error: { code: 'sidecar_starting' } });
  });

  it('stop 无实例幂等成功；未知动作退出码 2', async () => {
    const home = await tempDir();
    const stop = runCli(envFor(home), 'stop');
    expect(stop.status).toBe(0);
    expect(parse(stop)).toMatchObject({ ok: true, action: 'stop', state: 'stopped' });

    const usage = runCli(envFor(home), 'bogus');
    expect(usage.status).toBe(2);
    expect(parse(usage)).toMatchObject({ ok: false, error: { code: 'usage' } });
  });

  it('logs/doctor 只输出脱敏诊断，不含 token、正文或真实 home', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const secret = 'sk-cli-SECRET_SENTINEL_1234567890';
    const bodySentinel = 'RAW_CLI_BODY_SENTINEL';
    const homeSentinel = '/Users/real-user/very-private';
    await appendMemoryRuntimeLog(dataDir, {
      level: 'error',
      event: 'outbox_replay_error',
      code: 'timeout',
      stage: 'replay',
      possibleCommit: true,
      token: secret,
      authorization: `Bearer ${secret}`,
      body: { text: bodySentinel },
      message: `failed under ${homeSentinel}`,
    });
    await mkdir(join(dataDir, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, 'outbox', 'dead', 'ob_cli_dead.json'), JSON.stringify({
      version: 1,
      id: 'ob_cli_dead',
      requestId: 'req_cli_dead',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 7, token: secret, text: bodySentinel },
      createdAt: Date.now() - 10_000,
      attempts: 2,
      lastAttemptAt: Date.now() - 5_000,
      lastError: 'revision_mismatch',
      error: 'revision_mismatch',
      deadAt: Date.now() - 5_000,
      lastFailure: {
        code: 'revision_mismatch',
        at: Date.now() - 5_000,
        disposition: 'conflict',
        stage: 'replay',
        details: { currentRevision: 8, expectedRevision: 7, hostId: 'h_other' },
      },
    }), { mode: 0o600 });

    const logs = runCli(envFor(home), 'logs', '--limit', '20');
    expect(logs.status).toBe(0);
    const logsJson = parse(logs);
    expect(logsJson).toMatchObject({ ok: true, action: 'logs', count: 1 });
    expect(logs.stdout).not.toContain(secret);
    expect(logs.stdout).not.toContain(bodySentinel);
    expect(logs.stdout).not.toContain('/Users/real-user');
    expect(logsJson.entries[0]).toMatchObject({ event: 'outbox_replay_error', code: 'timeout' });

    const doctor = runCli(envFor(home), 'doctor');
    expect(doctor.status).toBe(0);
    const doctorJson = parse(doctor);
    expect(doctorJson).toMatchObject({
      ok: true,
      action: 'doctor',
      counts: { dead: 1 },
      outbox: {
        dead: 1,
        lastConflict: {
          code: 'revision_mismatch',
          expectedRevision: 7,
          currentRevision: 8,
          hostId: 'h_other',
        },
      },
    });
    expect(doctorJson.logs.files).toBeGreaterThan(0);
    expect(doctorJson.disk.totalBytes).toBeGreaterThan(0);
    expect(doctor.stdout).not.toContain(secret);
    expect(doctor.stdout).not.toContain(bodySentinel);
    expect(doctor.stdout).not.toContain('/Users/real-user');
    expect(doctor.stdout).not.toContain(home);
  });

  it('outbox list/show/rebuild/purge 是显式人工路径且保留原 revision', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    await mkdir(join(dataDir, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, 'outbox', 'dead', 'ob_manual.json'), JSON.stringify({
      version: 1,
      id: 'ob_manual',
      requestId: 'req_manual_stable',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt: Date.now() - 1_000,
      attempts: 1,
      lastAttemptAt: Date.now() - 500,
      lastError: 'revision_mismatch',
      error: 'revision_mismatch',
      deadAt: Date.now() - 500,
    }), { mode: 0o600 });

    const list = runCli(envFor(home), 'outbox', 'list');
    expect(list.status).toBe(0);
    const listJson = parse(list);
    expect(listJson.items).toEqual([
      expect.objectContaining({
        id: 'ob_manual',
        requestId: 'req_manual_stable',
        operation: 'checkpoint',
        revision: 2,
        reason: 'revision_mismatch',
      }),
    ]);
    expect(list.stdout).not.toContain('"body"');

    const show = runCli(envFor(home), 'outbox', 'show', 'ob_manual');
    expect(show.status).toBe(0);
    expect(parse(show)).toMatchObject({ ok: true, item: { id: 'ob_manual', revision: 2 } });

    const rebuilt = runCli(envFor(home), 'outbox', 'rebuild', 'ob_manual');
    expect(rebuilt.status).toBe(0);
    expect(parse(rebuilt)).toMatchObject({
      ok: true,
      item: { id: 'ob_manual', requestId: 'req_manual_stable', revision: 2 },
    });
    const active = JSON.parse(await readFile(join(dataDir, 'outbox', 'ob_manual.json'), 'utf-8'));
    expect(active.body.expectedRevision).toBe(2);
    expect(active.requestId).toBe('req_manual_stable');
    expect(active.meta).toMatchObject({ manualRebuild: true });

    const purged = runCli(envFor(home), 'outbox', 'purge', 'ob_manual');
    expect(purged.status).toBe(0);
    expect(parse(purged)).toMatchObject({ ok: true, removed: 1 });
    expect(existsSync(join(dataDir, 'outbox', 'ob_manual.json'))).toBe(false);
  });

  it('rebuild 清理 finalize/reconcile 并保留更早 expiresAt', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const deadline = Date.now() + 60_000;
    await mkdir(join(dataDir, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'outbox', 'reconcile'), { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, 'outbox', 'dead', 'ob_finalize.json'), JSON.stringify({
      version: 1,
      id: 'ob_finalize',
      requestId: 'req_finalize',
      endpoint: '/detail',
      method: 'POST',
      body: { items: [] },
      createdAt: Date.now() - 1_000,
      expiresAt: deadline,
      attempts: 1,
      lastAttemptAt: Date.now() - 500,
      lastError: 'validation_failed',
      error: 'validation_failed',
      deadAt: Date.now() - 500,
      meta: { kind: 'detail', needsFinalize: true, finalizeOutcome: 'dead', extractionIds: ['ex_1'] },
    }), { mode: 0o600 });
    await writeFile(join(dataDir, 'outbox', 'reconcile', 'ob_finalize.json'), JSON.stringify({
      version: 1,
      id: 'ob_finalize',
      outcome: 'dead',
      attempts: 1,
      at: Date.now() - 500,
      item: { version: 1, id: 'ob_finalize' },
    }), { mode: 0o600 });

    const rebuilt = runCli(envFor(home), 'outbox', 'rebuild', 'ob_finalize');
    expect(rebuilt.status).toBe(0);
    const active = JSON.parse(await readFile(join(dataDir, 'outbox', 'ob_finalize.json'), 'utf-8'));
    expect(active.expiresAt).toBe(deadline);
    expect(active.meta).toMatchObject({ manualRebuild: true });
    expect(active.meta.needsFinalize).toBeUndefined();
    expect(active.meta.finalizeOutcome).toBeUndefined();
    expect(existsSync(join(dataDir, 'outbox', 'reconcile', 'ob_finalize.json'))).toBe(false);
    expect(existsSync(join(dataDir, 'outbox', 'dead', 'ob_finalize.json'))).toBe(false);
  });

  it('rebuild 严格拒绝裸/NaN expected-revision，合法整数才覆盖', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    await mkdir(join(dataDir, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
    const dead = {
      version: 1,
      id: 'ob_strict_revision',
      requestId: 'req_strict_revision',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
      attempts: 1,
      lastAttemptAt: Date.now() - 500,
      lastError: 'revision_mismatch',
      error: 'revision_mismatch',
      deadAt: Date.now() - 500,
    };
    await writeFile(join(dataDir, 'outbox', 'dead', 'ob_strict_revision.json'), JSON.stringify(dead), { mode: 0o600 });

    for (const args of [
      ['outbox', 'rebuild', 'ob_strict_revision', '--expected-revision'],
      ['outbox', 'rebuild', 'ob_strict_revision', '--expected-revision=NaN'],
      ['outbox', 'rebuild', 'ob_strict_revision', '--expected-revision=1.5'],
    ]) {
      const result = runCli(envFor(home), ...args);
      expect(result.status).toBe(2);
      expect(parse(result)).toMatchObject({ ok: false, error: { code: 'usage' } });
      expect(existsSync(join(dataDir, 'outbox', 'ob_strict_revision.json'))).toBe(false);
      const unchanged = JSON.parse(await readFile(join(dataDir, 'outbox', 'dead', 'ob_strict_revision.json'), 'utf-8'));
      expect(unchanged.body.expectedRevision).toBe(2);
    }

    const armed = runCli(envFor(home), 'outbox', 'rotation', 'arm', '--readers-stopped');
    expect(armed.status).toBe(0);
    const valid = runCli(envFor(home), 'outbox', 'rebuild', 'ob_strict_revision', '--expected-revision', '4');
    expect(valid.status).toBe(0);
    const child = parse(valid).item;
    expect(child.id).not.toBe('ob_strict_revision');
    expect(child).toMatchObject({
      lineageRootId: 'ob_strict_revision',
      generation: 1,
      state: 'active',
    });
    expect(child.requestId).not.toBe('req_strict_revision');
    const active = JSON.parse(await readFile(join(dataDir, 'outbox', `${child.id}.json`), 'utf-8'));
    expect(active.body).toMatchObject({ expectedRevision: 4, requestId: child.requestId });
    expect(existsSync(join(dataDir, 'outbox', 'ob_strict_revision.json'))).toBe(false);
    const replaced = JSON.parse(await readFile(join(dataDir, 'outbox', 'replaced', 'ob_strict_revision.json'), 'utf-8'));
    expect(replaced).toMatchObject({ state: 'replaced', replacedBy: child.id });
  });

  it('outbox 拒绝 MCP runtime 安装根、活跃 start.lock 与 in-flight lease', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const forbidden = join(home, 'runtime');
    await mkdir(join(forbidden, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
    await writeFile(join(forbidden, 'outbox', 'dead', 'ob_forbidden.json'), JSON.stringify({
      version: 1, id: 'ob_forbidden', requestId: 'req_forbidden', endpoint: '/write',
      method: 'POST', body: {}, createdAt: Date.now(), attempts: 1, lastAttemptAt: null, lastError: null,
    }), { mode: 0o600 });
    const forbiddenEnv = envFor(home, { MEBULAR_MEMORY_RUNTIME_HOME: forbidden });
    const forbiddenResult = runCli(forbiddenEnv, 'outbox', 'rebuild', 'ob_forbidden');
    expect(forbiddenResult.status).toBe(1);
    expect(parse(forbiddenResult)).toMatchObject({ ok: false, error: { code: 'data_dir_forbidden' } });
    expect(existsSync(join(forbidden, 'outbox', 'ob_forbidden.json'))).toBe(false);

    const dataDir = join(home, 'memory-runtime');
    await mkdir(join(dataDir, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
    const dead = {
      version: 1, id: 'ob_locked', requestId: 'req_locked', endpoint: '/write',
      method: 'POST', body: {}, createdAt: Date.now() - 100, attempts: 1,
      lastAttemptAt: null, lastError: null, error: 'validation_failed', deadAt: Date.now(),
    };
    await writeFile(join(dataDir, 'outbox', 'dead', 'ob_locked.json'), JSON.stringify(dead), { mode: 0o600 });
    await writeFile(join(dataDir, 'start.lock'), JSON.stringify({ pid: process.pid, command: 'serve' }), { mode: 0o600 });
    const locked = runCli(envFor(home), 'outbox', 'rebuild', 'ob_locked');
    expect(locked.status).toBe(1);
    expect(parse(locked)).toMatchObject({ ok: false, error: { code: 'sidecar_running' } });
    expect(existsSync(join(dataDir, 'outbox', 'ob_locked.json'))).toBe(false);

    await rm(join(dataDir, 'start.lock'), { force: true });
    await writeFile(join(dataDir, 'outbox', 'ob_locked.json'), JSON.stringify({
      ...dead,
      replayLeaseUntil: Date.now() + 60_000,
      replayLeaseOwner: 'owner-live',
    }), { mode: 0o600 });
    await rm(join(dataDir, 'outbox', 'dead', 'ob_locked.json'), { force: true });
    const inFlight = runCli(envFor(home), 'outbox', 'purge', 'ob_locked');
    expect(inFlight.status).toBe(1);
    expect(parse(inFlight)).toMatchObject({ ok: false, error: { code: 'outbox_in_flight' } });
    expect(existsSync(join(dataDir, 'outbox', 'ob_locked.json'))).toBe(true);
  });

  it('logs 读取 legacy 原始行时二次脱敏 /opt、/root 与 Windows 路径', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const logsDir = join(home, 'memory-runtime', 'logs');
    await mkdir(logsDir, { recursive: true, mode: 0o700 });
    const secret = 'sk-legacy-CLI_SECRET_1234567890';
    await appendFile(join(logsDir, 'runtime.jsonl'), `${JSON.stringify({
      ts: Date.now(),
      level: 'error',
      event: 'legacy_leak',
      token: secret,
      home: '/opt/legacy/private',
      root: '/root/.mebular',
      win: 'C:\\Users\\legacy\\AppData',
      message: 'RAW_LEGACY_BODY',
    })}\n`);

    const result = runCli(envFor(home), 'logs', '--tail', '20');
    expect(result.status).toBe(0);
    const json = parse(result);
    expect(json).toMatchObject({ ok: true, action: 'logs', count: 1 });
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).not.toContain('/opt/legacy');
    expect(result.stdout).not.toContain('/root/.mebular');
    expect(result.stdout).not.toContain('C:\\\\Users');
    expect(result.stdout).not.toContain('RAW_LEGACY_BODY');
    expect(result.stdout).toContain('[path]');
    expect(result.stdout).toContain('[redacted]');
    expect(json.entries[0]).toMatchObject({ event: 'legacy_leak' });
  });

  it('C1 outbox rotation arm/status、ambiguous 命令拒绝与 generation reset', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'readers'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();

    const baseItem = {
      version: 1,
      id: 'ob_parent_cli',
      requestId: 'req_rotation_cli',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 1,
      lastAttemptAt: now - 500,
      lastError: 'timeout',
      state: 'active',
      lineageRootId: 'ob_parent_cli',
      generation: 0,
      parentId: null,
    };
    await writeFile(join(outboxDir, 'ob_parent_cli.json'), JSON.stringify(baseItem), { mode: 0o600 });

    // 没有 --readers-stopped：usage。
    const noConfirm = runCli(envFor(home), 'outbox', 'rotation', 'arm');
    expect(noConfirm.status).toBe(2);
    expect(parse(noConfirm)).toMatchObject({ ok: false, error: { code: 'usage' } });

    // sidecar start.lock 存活：拒绝 arm。
    await writeFile(join(dataDir, 'start.lock'), JSON.stringify({
      pid: process.pid, port: 0, startedAt: now, updatedAt: now, cloudId: null, profileId: null, command: 'serve',
    }), { mode: 0o600 });
    const locked = runCli(envFor(home), 'outbox', 'rotation', 'arm', '--readers-stopped');
    expect(locked.status).toBe(1);
    expect(parse(locked)).toMatchObject({ ok: false, error: { code: 'rotation_readers_running' } });
    await rm(join(dataDir, 'start.lock'), { force: true });

    // 活跃 reader（即使 lease 过期）：拒绝 arm；删除后才允许。
    await writeFile(join(outboxDir, 'readers', 'reader_test.json'), JSON.stringify({
      // PID 仍活、heartbeat lease 已过期：仍必须视为 live reader，不能当作已停止。
      version: 'C1', instanceId: 'reader_test', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      startedAt: now - 120_000, heartbeatAt: now - 120_000, leaseUntil: now - 60_000, readOnly: false,
    }), { mode: 0o600 });
    const readerUp = runCli(envFor(home), 'outbox', 'rotation', 'arm', '--readers-stopped');
    expect(readerUp.status).toBe(1);
    expect(parse(readerUp)).toMatchObject({ ok: false, error: { code: 'rotation_readers_running' } });
    await rm(join(outboxDir, 'readers', 'reader_test.json'), { force: true });

    const armed = runCli(envFor(home), 'outbox', 'rotation', 'arm', '--readers-stopped');
    expect(armed.status).toBe(0);
    const armedJson = parse(armed);
    expect(armedJson.rotation).toMatchObject({ armed: true });
    expect(armedJson.rotation.arm.expiresAt - armedJson.rotation.arm.armedAt).toBe(600_000);
    const status = runCli(envFor(home), 'outbox', 'rotation', 'status');
    expect(status.status).toBe(0);
    expect(parse(status)).toMatchObject({ ok: true, rotation: { armed: true } });

    // possibleCommit 粘滞：purge/requeue/reset-lineage/body-change rebuild 全部拒绝，pending 不丢。
    await writeFile(join(outboxDir, 'ob_parent_cli.json'), JSON.stringify({
      ...baseItem,
      generation: 6,
      ambiguousUnresolved: { code: 'timeout', at: now - 500, possibleCommit: true },
      lastFailure: { code: 'timeout', at: now - 500, retryable: true, disposition: 'ambiguous', possibleCommit: true },
    }), { mode: 0o600 });
    for (const args of [
      ['outbox', 'purge', 'ob_parent_cli'],
      ['outbox', 'requeue', 'ob_parent_cli'],
      ['outbox', 'reset-lineage', 'ob_parent_cli', '--yes'],
      ['outbox', 'rebuild', 'ob_parent_cli', '--expected-revision', '3'],
    ]) {
      const rejected = runCli(envFor(home), ...args);
      expect(rejected.status).toBe(1);
      expect(parse(rejected)).toMatchObject({ ok: false, error: { code: 'rebuild_blocked_ambiguous' } });
      expect(existsSync(join(outboxDir, 'ob_parent_cli.json'))).toBe(true);
    }
    const listed = runCli(envFor(home), 'outbox', 'list');
    expect(listed.status).toBe(0);
    expect(parse(listed).items.find((item) => item.id === 'ob_parent_cli')).toMatchObject({
      lineageRootId: 'ob_parent_cli',
      generation: 6,
      ambiguousUnresolved: { possibleCommit: true },
    });

    const resolved = runCli(envFor(home), 'outbox', 'resolve', 'ob_parent_cli', '--not-committed', '--yes');
    expect(resolved.status).toBe(0);
    expect(parse(resolved).item.ambiguousUnresolved).toBeUndefined();
    const purged = runCli(envFor(home), 'outbox', 'purge', 'ob_parent_cli');
    expect(purged.status).toBe(0);
    expect(parse(purged)).toMatchObject({ ok: true, removed: 1 });

    // generation dead-letter + reset-lineage：只有 >5 且 ambiguous 为空才允许。
    await writeFile(join(outboxDir, 'dead', 'ob_gen_cli.json'), JSON.stringify({
      ...baseItem,
      id: 'ob_gen_cli',
      state: 'dead',
      generation: 6,
      error: 'rebuild_generation_exhausted',
      deadAt: now - 500,
    }), { mode: 0o600 });
    const reset = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_gen_cli', '--yes');
    expect(reset.status).toBe(0);
    const resetItem = parse(reset).item;
    expect(resetItem).toMatchObject({ id: 'ob_gen_cli', generation: 0, state: 'active' });
    expect(JSON.parse(await readFile(join(outboxDir, 'ob_gen_cli.json'), 'utf-8'))).toMatchObject({
      generation: 0,
      meta: { lineageResetFromGeneration: 6 },
    });

    // generation 5->6 边界：parent 5 不得生成 child 6；dead-letter 记尝试代 6 后 reset 仍可用。
    await writeFile(join(outboxDir, 'ob_gen5_cli.json'), JSON.stringify({
      ...baseItem,
      id: 'ob_gen5_cli',
      generation: 5,
      state: 'active',
      ambiguousUnresolved: undefined,
      lastFailure: undefined,
    }), { mode: 0o600 });
    const boundary = runCli(envFor(home), 'outbox', 'rebuild', 'ob_gen5_cli', '--expected-revision', '3');
    expect(boundary.status).toBe(1);
    expect(parse(boundary)).toMatchObject({ ok: false, error: { code: 'rebuild_generation_exhausted' } });
    expect(existsSync(join(outboxDir, 'ob_gen5_cli.json'))).toBe(false);
    const exhausted = JSON.parse(await readFile(join(outboxDir, 'dead', 'ob_gen5_cli.json'), 'utf-8'));
    expect(exhausted).toMatchObject({ state: 'dead', generation: 6, error: 'rebuild_generation_exhausted' });
    const resetBoundary = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_gen5_cli', '--yes');
    expect(resetBoundary.status).toBe(0);
    expect(parse(resetBoundary).item).toMatchObject({ id: 'ob_gen5_cli', generation: 0, state: 'active' });

    // list/doctor 展示 replaced 与 lineage。
    await writeFile(join(outboxDir, 'replaced', 'ob_old_cli.json'), JSON.stringify({
      ...baseItem,
      id: 'ob_old_cli',
      state: 'replaced',
      generation: 1,
      replacedBy: 'ob_gen_cli',
    }), { mode: 0o600 });
    const listed2 = runCli(envFor(home), 'outbox', 'list');
    expect(parse(listed2).items.find((item) => item.id === 'ob_old_cli')).toMatchObject({
      state: 'replaced',
      replacedBy: 'ob_gen_cli',
      generation: 1,
    });
    const doctor = runCli(envFor(home), 'doctor');
    expect(doctor.status).toBe(0);
    expect(parse(doctor)).toMatchObject({
      counts: { replaced: 1 },
      outbox: { replaced: 1 },
    });
    expect(parse(doctor).outbox.lineages.length).toBeGreaterThan(0);
  });

  it('manual resolve 后 body-change CLI 走 rotation：旧 parent 不可执行，仅 child 可执行', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'readers'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const base = {
      version: 1,
      endpoint: '/internal-object',
      method: 'POST',
      createdAt: now - 5_000,
      expiresAt: now + 60_000,
      attempts: 1,
      lastAttemptAt: now - 500,
    };
    // 旧 replacementOf 链：replaced 祖先 ambiguous，当前 active leaf 没有自己的闩。
    await writeFile(join(outboxDir, 'replaced', 'ob_bodychange_ancestor.json'), JSON.stringify({
      ...base,
      id: 'ob_bodychange_ancestor',
      requestId: 'req_bodychange_ancestor',
      body: { kind: 'context_checkpoint', expectedRevision: 0 },
      state: 'replaced',
      generation: 0,
      ambiguousUnresolved: { code: 'timeout', at: now - 2_000, possibleCommit: true },
      lastFailure: { code: 'timeout', at: now - 2_000, retryable: true, disposition: 'ambiguous', possibleCommit: true },
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'ob_bodychange.json'), JSON.stringify({
      ...base,
      id: 'ob_bodychange',
      requestId: 'req_bodychange_old',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      state: 'active',
      meta: { replacementOf: 'ob_bodychange_ancestor' },
    }), { mode: 0o600 });
    expect(runCli(envFor(home), 'outbox', 'rotation', 'arm', '--readers-stopped').status).toBe(0);

    const blocked = runCli(envFor(home), 'outbox', 'rebuild', 'ob_bodychange', '--expected-revision', '3');
    expect(blocked.status).toBe(1);
    expect(parse(blocked)).toMatchObject({ ok: false, error: { code: 'rebuild_blocked_ambiguous' } });
    expect(existsSync(join(outboxDir, 'ob_bodychange.json'))).toBe(true);
    expect(existsSync(join(outboxDir, 'replaced', 'ob_bodychange.json'))).toBe(false);

    const resolved = runCli(envFor(home), 'outbox', 'resolve', 'ob_bodychange', '--not-committed', '--yes');
    expect(resolved.status).toBe(0);
    expect(parse(resolved).item.resolvedLineageMembers).toBeGreaterThanOrEqual(1);
    const ancestorAfterResolve = JSON.parse(await readFile(join(outboxDir, 'replaced', 'ob_bodychange_ancestor.json'), 'utf-8'));
    expect(ancestorAfterResolve.ambiguousUnresolved).toBeUndefined();

    const rotated = runCli(envFor(home), 'outbox', 'rebuild', 'ob_bodychange', '--expected-revision', '3');
    expect(rotated.status).toBe(0);
    const child = parse(rotated).item;
    expect(child.id).not.toBe('ob_bodychange');
    expect(child.requestId).not.toBe('req_bodychange_old');
    expect(child).toMatchObject({ lineageRootId: 'ob_bodychange_ancestor', generation: 1, state: 'active' });
    const childFile = JSON.parse(await readFile(join(outboxDir, `${child.id}.json`), 'utf-8'));
    expect(childFile.body).toMatchObject({ expectedRevision: 3, requestId: child.requestId });
    expect(existsSync(join(outboxDir, 'ob_bodychange.json'))).toBe(false);
    const replaced = JSON.parse(await readFile(join(outboxDir, 'replaced', 'ob_bodychange.json'), 'utf-8'));
    expect(replaced).toMatchObject({ state: 'replaced', replacedBy: child.id });

    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    const executable = listed.items.filter((item) => item.state === 'active').map((item) => item.id);
    expect(executable).toEqual([child.id]);
    expect(executable).not.toContain('ob_bodychange');
  });

  it('outbox list/show/doctor 同步展示 splitDepth；reset-lineage 仍只看 generation', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const base = {
      version: 1,
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 1,
      lastAttemptAt: now - 500,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_split_cli',
      generation: 0,
      splitDepth: 7,
      parentId: 'ob_split_parent',
    };
    await writeFile(join(outboxDir, 'ob_split_cli.json'), JSON.stringify({
      ...base,
      id: 'ob_split_cli',
      requestId: 'req_split_cli',
    }), { mode: 0o600 });

    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    expect(listed.items.find((item) => item.id === 'ob_split_cli')).toMatchObject({
      lineageRootId: 'ob_split_cli',
      generation: 0,
      splitDepth: 7,
      parentId: 'ob_split_parent',
    });
    const shown = parse(runCli(envFor(home), 'outbox', 'show', 'ob_split_cli'));
    expect(shown.item).toMatchObject({ generation: 0, splitDepth: 7 });

    const doctor = parse(runCli(envFor(home), 'doctor'));
    expect(doctor.outbox.lineages.find((row) => row.lineageRootId === 'ob_split_cli'))
      .toMatchObject({ generation: 0, splitDepth: 7 });

    // splitDepth 不计入 5 代上限：generation<=5 时 reset-lineage 仍拒绝。
    const rejected = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_split_cli', '--yes');
    expect(rejected.status).toBe(1);
    expect(parse(rejected)).toMatchObject({
      ok: false,
      error: { code: 'generation_reset_not_allowed' },
    });
    await writeFile(join(outboxDir, 'dead', 'ob_gen5_split_cli.json'), JSON.stringify({
      ...base,
      id: 'ob_gen5_split_cli',
      requestId: 'req_gen5_split_cli',
      lineageRootId: 'ob_gen5_split_cli',
      generation: 5,
      splitDepth: 11,
      state: 'dead',
      error: 'rebuild_generation_exhausted',
      deadAt: now - 500,
    }), { mode: 0o600 });
    const boundaryRejected = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_gen5_split_cli', '--yes');
    expect(boundaryRejected.status).toBe(1);
    expect(parse(boundaryRejected)).toMatchObject({
      ok: false,
      error: { code: 'generation_reset_not_allowed' },
    });

    // generation>5 的 dead-letter 仍可按原语义 reset；splitDepth 作为正交审计保留。
    await writeFile(join(outboxDir, 'dead', 'ob_gen_reset_cli.json'), JSON.stringify({
      ...base,
      id: 'ob_gen_reset_cli',
      requestId: 'req_gen_reset_cli',
      lineageRootId: 'ob_gen_reset_cli',
      generation: 6,
      splitDepth: 9,
      state: 'dead',
      error: 'rebuild_generation_exhausted',
      deadAt: now - 500,
    }), { mode: 0o600 });
    const reset = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_gen_reset_cli', '--yes');
    expect(reset.status).toBe(0);
    expect(parse(reset).item).toMatchObject({
      id: 'ob_gen_reset_cli',
      generation: 0,
      splitDepth: 9,
      state: 'active',
    });
  });

  it('legacy 58cb9910 6 次自动拆批：doctor/list normalize 为 generation0/splitDepth6，reset-lineage 拒绝', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const rootId = 'ob_legacy_cli_root';
    const base = {
      version: 1,
      endpoint: '/internal-object',
      method: 'POST',
      createdAt: now - 10_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: rootId,
    };
    for (let depth = 0; depth <= 6; depth += 1) {
      const id = depth === 0 ? rootId : `${rootId}_${depth}`;
      const parentId = depth === 0 ? null : depth === 1 ? rootId : `${rootId}_${depth - 1}`;
      const item = {
        ...base,
        id,
        requestId: `req_${id}`,
        body: { kind: 'context_checkpoint', expectedRevision: depth + 1 },
        generation: depth,
        parentId,
        state: depth === 6 ? 'active' : 'dead',
        ...(parentId ? { meta: { replacementOf: parentId } } : {}),
      };
      await writeFile(
        join(depth === 6 ? outboxDir : join(outboxDir, 'dead'), `${id}.json`),
        JSON.stringify(item),
        { mode: 0o600 },
      );
    }

    const leafPath = join(outboxDir, `${rootId}_6.json`);
    const diskBefore = JSON.parse(await readFile(leafPath, 'utf-8'));
    expect(diskBefore.splitDepth).toBeUndefined();

    const doctor = parse(runCli(envFor(home), 'doctor'));
    const lineage = doctor.outbox.lineages.find((row) => row.lineageRootId === rootId);
    expect(lineage).toMatchObject({ generation: 0, splitDepth: 6 });
    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    expect(listed.items.find((item) => item.id === `${rootId}_6`)).toMatchObject({
      generation: 0,
      splitDepth: 6,
    });
    // doctor/list 是只读投影，不得写盘/init 迁移。
    expect(JSON.parse(await readFile(leafPath, 'utf-8')).splitDepth).toBeUndefined();
    expect(existsSync(join(outboxDir, 'pending-replacements'))).toBe(false);
    const rejected = runCli(envFor(home), 'outbox', 'reset-lineage', `${rootId}_6`, '--yes');
    expect(rejected.status).toBe(1);
    expect(parse(rejected)).toMatchObject({
      ok: false,
      error: { code: 'generation_reset_not_allowed' },
    });
  });

  it('无法安全 normalize 的 lineage：doctor 显式 degraded/error，list 不写盘，reset fail closed', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const base = {
      version: 1,
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: 'ob_broken_root',
    };
    await writeFile(join(outboxDir, 'ob_broken_root.json'), JSON.stringify({
      ...base,
      id: 'ob_broken_root',
      requestId: 'req_broken_root',
      state: 'active',
      parentId: null,
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'ob_broken_child.json'), JSON.stringify({
      ...base,
      id: 'ob_broken_child',
      requestId: 'req_broken_child',
      state: 'active',
      parentId: 'ob_broken_root',
    }), { mode: 0o600 });

    const doctor = parse(runCli(envFor(home), 'doctor'));
    expect(doctor.degraded).toBe(true);
    expect(doctor.outbox.normalizationBlocked).toBeGreaterThan(0);
    expect(doctor.outbox.lineages.find((row) => row.lineageRootId === 'ob_broken_root'))
      .toMatchObject({ normalizationError: expect.any(String) });
    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    expect(listed.items.find((item) => item.id === 'ob_broken_child')).toMatchObject({
      lineageNormalizationError: expect.any(String),
    });
    expect(JSON.parse(await readFile(join(outboxDir, 'ob_broken_child.json'), 'utf-8'))
      .meta?.lineageNormalizationError).toBeUndefined();
    const reset = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_broken_child', '--yes');
    expect(reset.status).toBe(1);
    expect(parse(reset)).toMatchObject({
      ok: false,
      error: { code: 'lineage_normalization_blocked' },
    });
  });

  it('1000 active 满载时 dead parent body-change 返回 outbox_full，dead 不变 active/不被 replay', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const deadItem = {
      version: 1,
      id: 'ob_dead_full_parent',
      requestId: 'req_dead_full_parent',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 10_000,
      expiresAt: now + 60_000,
      attempts: 1,
      lastAttemptAt: now - 1_000,
      lastError: 'validation_failed',
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 1_000,
      lineageRootId: 'ob_dead_full_parent',
      generation: 0,
      splitDepth: 0,
      parentId: null,
    };
    await writeFile(join(outboxDir, 'dead', 'ob_dead_full_parent.json'), JSON.stringify(deadItem), { mode: 0o600 });
    await Promise.all(Array.from({ length: 1000 }, (_, index) => writeFile(
      join(outboxDir, `ob_fill_${index}.json`),
      JSON.stringify({
        version: 1,
        id: `ob_fill_${index}`,
        requestId: `req_fill_${index}`,
        endpoint: '/internal-object',
        method: 'POST',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
        createdAt: now - 5_000,
        expiresAt: now + 60_000,
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        state: 'active',
        lineageRootId: `ob_fill_${index}`,
        generation: 0,
        splitDepth: 0,
        parentId: null,
      }),
      { mode: 0o600 },
    )));
    expect(runCli(envFor(home), 'outbox', 'rotation', 'arm', '--readers-stopped').status).toBe(0);

    const failed = runCli(envFor(home), 'outbox', 'rebuild', 'ob_dead_full_parent', '--expected-revision', '2');
    expect(failed.status).toBe(1);
    expect(parse(failed)).toMatchObject({ ok: false, error: { code: 'outbox_full' } });
    expect(existsSync(join(outboxDir, 'ob_dead_full_parent.json'))).toBe(false);
    expect(JSON.parse(await readFile(join(outboxDir, 'dead', 'ob_dead_full_parent.json'), 'utf-8')))
      .toMatchObject({ id: 'ob_dead_full_parent', state: 'dead', error: 'validation_failed' });
    // arm 仍保留 quiet window，但 dead parent 仍不可执行。
    expect(existsSync(join(outboxDir, 'rotation.armed'))).toBe(true);
    const shown = parse(runCli(envFor(home), 'outbox', 'show', 'ob_dead_full_parent'));
    expect(shown.item).toMatchObject({ id: 'ob_dead_full_parent', state: 'dead' });
  }, 30_000);

  it('P1-1 CLI dead parent 已有 active replacement child：rebuild/requeue/rotate/reset 拒绝且不产生双 active leaf', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const parentCreatedAt = now - 5_000;
    const parent = {
      version: 1,
      id: 'ob_parent_cli_leaf',
      requestId: 'req_parent_cli_leaf',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: parentCreatedAt,
      expiresAt: now + 600_000,
      attempts: 1,
      lastAttemptAt: null,
      lastError: 'validation_failed',
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 1_000,
      lineageRootId: 'ob_parent_cli_leaf',
      generation: 6,
      splitDepth: 0,
      parentId: null,
    };
    const child = {
      ...parent,
      id: 'ob_retry_child_cli',
      requestId: 'req_retry_child_cli',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      state: 'active',
      attempts: 0,
      lastError: null,
      createdAt: parentCreatedAt + 1,
      lineageRootId: 'ob_parent_cli_leaf',
      generation: 6,
      splitDepth: 1,
      parentId: 'ob_parent_cli_leaf',
      meta: { replacementOf: 'ob_parent_cli_leaf' },
    };
    delete child.error;
    delete child.deadAt;
    await writeFile(join(outboxDir, 'dead', 'ob_parent_cli_leaf.json'), JSON.stringify(parent), { mode: 0o600 });
    await writeFile(join(outboxDir, 'ob_retry_child_cli.json'), JSON.stringify(child), { mode: 0o600 });
    await writeFile(join(outboxDir, 'rotation.armed'), JSON.stringify({
      version: 1,
      id: 'arm_cli_leaf',
      generation: 0,
      armedAt: now,
      expiresAt: now + 600_000,
      readersStopped: true,
    }), { mode: 0o600 });

    for (const args of [
      ['outbox', 'rebuild', 'ob_parent_cli_leaf'],
      ['outbox', 'rebuild', 'ob_parent_cli_leaf', '--expected-revision', '2'],
      ['outbox', 'requeue', 'ob_parent_cli_leaf'],
      ['outbox', 'rotate', 'ob_parent_cli_leaf', '--expected-revision', '2'],
      ['outbox', 'reset-lineage', 'ob_parent_cli_leaf', '--yes'],
    ]) {
      const rejected = runCli(envFor(home), ...args);
      expect(rejected.status).toBe(1);
      expect(parse(rejected)).toMatchObject({ ok: false, error: { code: 'outbox_conflict' } });
      expect(existsSync(join(outboxDir, 'ob_parent_cli_leaf.json'))).toBe(false);
      expect(existsSync(join(outboxDir, 'dead', 'ob_parent_cli_leaf.json'))).toBe(true);
      expect(existsSync(join(outboxDir, 'replaced', 'ob_parent_cli_leaf.json'))).toBe(false);
    }
    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    const executable = listed.items.filter((item) => item.state === 'active').map((item) => item.id);
    expect(executable).toEqual(['ob_retry_child_cli']);
    expect(listed.items.find((item) => item.id === 'ob_parent_cli_leaf')).toMatchObject({
      state: 'dead',
      reason: 'validation_failed',
    });
  });

  it('CLI 所有 outbox 变更统一走 lineage/mutation lock：lineage lock 持有时 purge/requeue/rebuild/reset/rotate 均拒绝', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'locks', 'lineage'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const item = {
      version: 1,
      id: 'ob_lock_cli',
      requestId: 'req_lock_cli',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_lock_cli',
      generation: 6,
      splitDepth: 0,
      parentId: null,
    };
    await writeFile(join(outboxDir, 'ob_lock_cli.json'), JSON.stringify(item), { mode: 0o600 });
    const lockName = `${createHash('sha256').update('ob_lock_cli', 'utf8').digest('hex')}.json`;
    await writeFile(join(outboxDir, 'locks', 'lineage', lockName), JSON.stringify({
      version: 1,
      owner: 'held-lineage-lock',
      pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      acquiredAt: now,
      leaseUntil: now + 30_000,
      heartbeatAt: now,
      kind: 'lineage',
      lineageRootId: 'ob_lock_cli',
    }), { mode: 0o600 });

    for (const args of [
      ['outbox', 'purge', 'ob_lock_cli'],
      ['outbox', 'requeue', 'ob_lock_cli'],
      ['outbox', 'rebuild', 'ob_lock_cli'],
      ['outbox', 'rebuild', 'ob_lock_cli', '--expected-revision', '2'],
      ['outbox', 'reset-lineage', 'ob_lock_cli', '--yes'],
      ['outbox', 'rotate', 'ob_lock_cli', '--expected-revision', '2'],
    ]) {
      const locked = runCli(envFor(home), ...args);
      expect(locked.status).toBe(1);
      expect(parse(locked)).toMatchObject({ ok: false, error: { code: 'rotation_lock_held' } });
    }
    expect(JSON.parse(await readFile(join(outboxDir, 'ob_lock_cli.json'), 'utf8'))).toMatchObject({
      id: 'ob_lock_cli',
      state: 'active',
      generation: 6,
    });
    expect(existsSync(join(outboxDir, 'dead', 'ob_lock_cli.json'))).toBe(false);
  });

  it('pending-replacements 对 CLI list/doctor 可见；rotation lock 持有阻塞 purge，解锁后 purge/reset 走恢复再收口', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'pending-replacements'), { recursive: true, mode: 0o700 });
    const { outboxBodyHash } = await import('../../packages/memory-runtime/dist/sidecar/outbox-rotation.js');
    const now = Date.now();
    const writePending = async (id, childId) => {
      const child = {
        version: 1,
        id: childId,
        requestId: `req_${childId}`,
        endpoint: '/internal-object',
        method: 'POST',
        body: { kind: 'context_checkpoint', expectedRevision: 2 },
        createdAt: now - 500,
        expiresAt: now + 60_000,
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        lineageRootId: id,
        generation: 6,
        splitDepth: 1,
        parentId: id,
        state: 'active',
        meta: { replacementOf: id },
      };
      const parent = {
        version: 1,
        id,
        requestId: `req_${id}`,
        endpoint: '/internal-object',
        method: 'POST',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
        createdAt: now - 2_000,
        expiresAt: now + 60_000,
        attempts: 1,
        lastAttemptAt: null,
        lastError: 'validation_failed',
        state: 'active',
        lineageRootId: id,
        generation: 6,
        splitDepth: 0,
        parentId: null,
        replacementIntent: {
          version: 1,
          accepted: true,
          reason: 'permanent_mixed',
          createdAt: now - 1_000,
          owner: 'owner',
          parentId: id,
          lineageRootId: id,
          generation: 6,
          child,
          childBodyHash: outboxBodyHash(child.body),
          childRequestId: child.requestId,
          error: 'validation_failed',
          failure: {
            code: 'validation_failed',
            message: 'permanent',
            at: now - 1_000,
            retryable: false,
            disposition: 'permanent',
            stage: 'settle',
          },
        },
      };
      await writeFile(join(outboxDir, 'pending-replacements', `${id}.json`), JSON.stringify(parent), { mode: 0o600 });
      return { parent, child };
    };
    await writePending('ob_pending_purge', 'ob_pending_purge_child');
    await writePending('ob_pending_reset', 'ob_pending_reset_child');

    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    expect(listed.pending).toBe(2);
    expect(listed.items.find((item) => item.id === 'ob_pending_purge')).toMatchObject({
      state: 'pending',
      pendingReplacement: true,
      pendingChildId: 'ob_pending_purge_child',
    });
    const doctor = parse(runCli(envFor(home), 'doctor'));
    expect(doctor.degraded).toBe(true);
    expect(doctor.counts.pending).toBe(2);
    expect(doctor.outbox.pending).toBe(2);
    expect(doctor.outbox.lineages.find((row) => row.lineageRootId === 'ob_pending_purge'))
      .toMatchObject({ pending: 1 });

    await writeFile(join(outboxDir, 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'other-live',
      pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      acquiredAt: now,
      leaseUntil: now + 30_000,
      heartbeatAt: now,
      kind: 'mutation',
    }), { mode: 0o600 });
    const blocked = runCli(envFor(home), 'outbox', 'purge', 'ob_pending_purge');
    expect(blocked.status).toBe(1);
    expect(parse(blocked)).toMatchObject({ ok: false, error: { code: 'rotation_lock_held' } });
    expect(existsSync(join(outboxDir, 'pending-replacements', 'ob_pending_purge.json'))).toBe(true);
    expect(existsSync(join(outboxDir, 'ob_pending_purge_child.json'))).toBe(false);

    await rm(join(outboxDir, 'rotation.lock'), { force: true });
    const purged = runCli(envFor(home), 'outbox', 'purge', 'ob_pending_purge');
    expect(purged.status).toBe(0);
    expect(parse(purged).removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(outboxDir, 'pending-replacements')) === false
      || existsSync(join(outboxDir, 'pending-replacements', 'ob_pending_purge.json')) === false).toBe(true);
    expect(existsSync(join(outboxDir, 'pending-replacements', 'ob_pending_purge.json'))).toBe(false);
    expect(existsSync(join(outboxDir, 'dead', 'ob_pending_purge.json'))).toBe(false);
    expect(existsSync(join(outboxDir, 'ob_pending_purge_child.json'))).toBe(true);

    const resetRejected = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_pending_reset', '--yes');
    expect(resetRejected.status).toBe(1);
    expect(parse(resetRejected)).toMatchObject({ ok: false, error: { code: 'outbox_conflict' } });
    expect(existsSync(join(outboxDir, 'pending-replacements', 'ob_pending_reset.json'))).toBe(false);
    expect(existsSync(join(outboxDir, 'dead', 'ob_pending_reset.json'))).toBe(true);
    expect(existsSync(join(outboxDir, 'ob_pending_reset_child.json'))).toBe(true);
    const after = parse(runCli(envFor(home), 'outbox', 'list'));
    expect(after.pending).toBe(0);
    expect(after.items.filter((item) => item.state === 'active').map((item) => item.id).sort())
      .toEqual(['ob_pending_purge_child', 'ob_pending_reset_child']);
  }, 30_000);

  it('现代 active+dead 同 ID 无条件 fail-closed：doctor durable normalizationBlocked 与 list projection 一致', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const base = {
      version: 1,
      id: 'ob_simple_dup_cli',
      requestId: 'req_simple_dup_cli',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_simple_dup_cli',
      generation: 0,
      splitDepth: 0,
      parentId: null,
    };
    await writeFile(join(outboxDir, 'ob_simple_dup_cli.json'), JSON.stringify(base), { mode: 0o600 });
    await writeFile(join(outboxDir, 'dead', 'ob_simple_dup_cli.json'), JSON.stringify({
      ...base,
      state: 'dead',
      attempts: 1,
      error: 'validation_failed',
      deadAt: now - 500,
    }), { mode: 0o600 });

    const doctor = parse(runCli(envFor(home), 'doctor'));
    expect(doctor.degraded).toBe(true);
    expect(doctor.outbox.normalizationBlocked).toBeGreaterThan(0);
    expect(doctor.outbox.lineages.find((row) => row.lineageRootId === 'ob_simple_dup_cli'))
      .toMatchObject({ normalizationError: expect.any(String) });
    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    expect(listed.items.find((item) => item.id === 'ob_simple_dup_cli'))
      .toMatchObject({ lineageNormalizationError: expect.any(String) });
    // 持久化 normalize 必须同样 blocked（不能 projection 报错而 durableBlocked=0）。
    const reset = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_simple_dup_cli', '--yes');
    expect(reset.status).toBe(1);
    expect(parse(reset)).toMatchObject({
      ok: false,
      error: { code: 'lineage_normalization_blocked' },
    });
  });

  it('简单 dead 同 ID 重入队清除旧 dead 副本后 CLI doctor/list 不产生 normalizationError', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    const { BoundedOutbox } = await import('../../packages/memory-runtime/dist/sidecar/local-layer.js');
    const outbox = new BoundedOutbox({
      root: outboxDir,
      deadRoot: join(outboxDir, 'dead'),
      now: () => Date.now(),
    });
    await outbox.init();
    const input = {
      id: 'ob_reenq_cli',
      requestId: 'req_reenq_cli',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    };
    await outbox.enqueue(input);
    expect(await outbox.deadLetter('ob_reenq_cli', 'validation_failed')).toBe(true);
    await outbox.enqueue(input);
    expect(await outbox.getDead('ob_reenq_cli')).toBeNull();
    const doctor = parse(runCli(envFor(home), 'doctor'));
    expect(doctor.outbox.normalizationBlocked).toBe(0);
    expect(doctor.outbox.lineages.find((row) => row.lineageRootId === 'ob_reenq_cli'))
      .toMatchObject({ normalizationError: null });
    const listed = parse(runCli(envFor(home), 'outbox', 'list'));
    expect(listed.items.find((item) => item.id === 'ob_reenq_cli'))
      .not.toHaveProperty('lineageNormalizationError');
  });

  it('doctor 展示 revivalPending；CLI reset-lineage 对未收口 revive intent fail closed，purge 清理 intent', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'revive-intents'), { recursive: true, mode: 0o700 });
    const now = Date.now();
    await writeFile(join(outboxDir, 'ob_revive_cli.json'), JSON.stringify({
      version: 1,
      id: 'ob_revive_cli',
      requestId: 'req_revive_cli',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_revive_cli',
      generation: 0,
      splitDepth: 0,
      parentId: null,
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'revive-intents', 'ob_revive_cli.json'), JSON.stringify({
      version: 1,
      id: 'ob_revive_cli',
    }), { mode: 0o600 });
    const doctor = parse(runCli(envFor(home), 'doctor'));
    expect(doctor.degraded).toBe(true);
    expect(doctor.outbox.revivalPending).toBe(1);
    expect(doctor.counts.revivalPending).toBe(1);
    const rejected = runCli(envFor(home), 'outbox', 'reset-lineage', 'ob_revive_cli', '--yes');
    expect(rejected.status).toBe(1);
    expect(parse(rejected)).toMatchObject({ ok: false, error: { code: 'rotation_conflict' } });
    expect(existsSync(join(outboxDir, 'revive-intents', 'ob_revive_cli.json'))).toBe(true);
    const purged = runCli(envFor(home), 'outbox', 'purge', 'ob_revive_cli');
    expect(purged.status).toBe(0);
    expect(parse(purged).removed).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(outboxDir, 'revive-intents', 'ob_revive_cli.json'))).toBe(false);
    expect(existsSync(join(outboxDir, 'ob_revive_cli.json'))).toBe(false);
  });
 });
