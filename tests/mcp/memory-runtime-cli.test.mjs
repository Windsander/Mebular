// W3b：`mebular memory-runtime status|start|stop|restart` CLI。
//
// 覆盖：稳定 JSON、与 `mebular runtime` 分离、真实 fake sidecar 的 start/status/restart/stop、
// 错误码（not_installed=3、capability token 缺失=5、用法=2）、不泄漏 token、status 零副作用。

import { describe, it, expect, afterEach } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

async function snapshotTree(root) {
  const out = [];
  const walk = async (dir, prefix = '') => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push({ path: rel, type: 'dir' });
        await walk(full, rel);
      } else if (entry.isFile()) {
        out.push({ path: rel, type: 'file', content: await readFile(full, 'utf-8') });
      } else {
        out.push({ path: rel, type: 'other' });
      }
    }
  };
  await walk(root);
  return out;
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

    // Windows CI 上一次健康探测可能瞬时超时（degraded），但 sidecar 仍健康；与上面一致
    // 轮询到稳定 ready 再断言 status 契约。
    let status;
    let statusJson;
    const statusDeadline = Date.now() + 10_000;
    for (;;) {
      status = runCli(env, 'status');
      expect(status.status).toBe(0);
      statusJson = parse(status);
      if (statusJson.state === 'ready' || Date.now() >= statusDeadline) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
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

  it('memory-runtime outbox 命名空间已移除：任意子命令返回 usage/非 0 且不写盘', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await writeFile(join(outboxDir, 'dead', 'ob_dead.json'), JSON.stringify({
      version: 1,
      id: 'ob_dead',
      requestId: 'req_dead',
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
    const before = await snapshotTree(home);
    const commands = [
      ['outbox'],
      ['outbox', 'list'],
      ['outbox', 'show', 'ob_dead'],
      ['outbox', 'rotation', 'status'],
      ['outbox', 'rotation', 'arm', '--readers-stopped'],
      ['outbox', 'rotate', 'ob_dead', '--expected-revision', '2'],
      ['outbox', 'rebuild', 'ob_dead'],
      ['outbox', 'rebuild', 'ob_dead', '--expected-revision', '3'],
      ['outbox', 'requeue', 'ob_dead'],
      ['outbox', 'purge', 'ob_dead'],
      ['outbox', 'reset-lineage', 'ob_dead', '--yes'],
      ['outbox', 'resolve', 'ob_dead', '--not-committed', '--yes'],
    ];
    for (const args of commands) {
      const result = runCli(envFor(home), ...args);
      expect(result.status).toBe(2);
      const json = parse(result);
      expect(json).toMatchObject({
        ok: false,
        kind: 'memory-runtime',
        action: 'outbox',
        error: { code: 'usage' },
      });
      expect(json.error.message).toContain('status|start|stop|restart|logs|doctor');
      expect(json.error.message).not.toMatch(/outbox|rebuild|purge|requeue|rotate|resolve|reset-lineage/i);
    }
    expect(await snapshotTree(home)).toEqual(before);

    // 空 home 上调用也不创建 memory-runtime 目录。
    const emptyHome = await tempDir();
    const emptyBefore = await snapshotTree(emptyHome);
    const rejected = runCli(envFor(emptyHome), 'outbox', 'list');
    expect(rejected.status).toBe(2);
    expect(parse(rejected)).toMatchObject({ ok: false, error: { code: 'usage' } });
    expect(existsSync(join(emptyHome, 'memory-runtime'))).toBe(false);
    expect(await snapshotTree(emptyHome)).toEqual(emptyBefore);
  });

  it('status/doctor 只读摘要：计数/终态冲突/自动维护 warnings 且不写盘、不提示 outbox 命令', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const dataDir = join(home, 'memory-runtime');
    const outboxDir = join(dataDir, 'outbox');
    const now = Date.now();
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'replaced'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'revive-intents'), { recursive: true, mode: 0o700 });
    await mkdir(join(outboxDir, 'reconcile'), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'reconcile', 'jobs'), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'reconcile', 'conflicts'), { recursive: true, mode: 0o700 });
    const active = {
      version: 1,
      id: 'ob_summary_active',
      requestId: 'req_summary_active',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 2_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_summary_active',
      generation: 0,
      splitDepth: 0,
      parentId: null,
    };
    await writeFile(join(outboxDir, 'ob_summary_active.json'), JSON.stringify(active), { mode: 0o600 });
    await writeFile(join(outboxDir, 'dead', 'ob_summary_dead.json'), JSON.stringify({
      ...active,
      id: 'ob_summary_dead',
      requestId: 'req_summary_dead',
      lineageRootId: 'ob_summary_dead',
      state: 'dead',
      attempts: 2,
      lastError: 'revision_mismatch',
      error: 'revision_mismatch',
      deadAt: now - 1_000,
      lastFailure: {
        code: 'revision_mismatch',
        at: now - 1_000,
        disposition: 'conflict',
        stage: 'replay',
        details: { currentRevision: 8, expectedRevision: 7, hostId: 'h_other' },
      },
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'replaced', 'ob_summary_old.json'), JSON.stringify({
      ...active,
      id: 'ob_summary_old',
      requestId: 'req_summary_old',
      lineageRootId: 'ob_summary_active',
      parentId: 'ob_summary_old',
      generation: 1,
      state: 'replaced',
      replacedBy: 'ob_summary_active',
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'revive-intents', 'ob_summary_dead.json'), JSON.stringify({
      version: 1, id: 'ob_summary_dead',
    }), { mode: 0o600 });
    await writeFile(join(outboxDir, 'reconcile', 'ob_summary_dead.json'), JSON.stringify({
      version: 1, id: 'ob_summary_dead', outcome: 'dead', attempts: 1, at: now,
      item: active,
    }), { mode: 0o600 });
    await writeFile(join(dataDir, 'reconcile', 'jobs', 'job_pending.json'), JSON.stringify({
      status: 'pending', jobId: 'job_pending',
    }), { mode: 0o600 });
    await writeFile(join(dataDir, 'reconcile', 'conflicts', 'conflict_terminal.json'), JSON.stringify({
      status: 'terminal',
      id: 'job_conflict',
      terminalConflict: { code: 'reconcile_conflict_ambiguous', at: now - 100 },
    }), { mode: 0o600 });

    const before = await snapshotTree(home);
    const status = runCli(envFor(home), 'status');
    expect(status.status).toBe(0);
    const statusJson = parse(status);
    expect(statusJson).toMatchObject({
      ok: true,
      action: 'status',
      degraded: true,
      outbox: {
        active: 1,
        dead: 1,
        replaced: 1,
        pending: 0,
        revivalPending: 1,
      },
      reconcile: {
        replayMarkers: 1,
        jobs: { pending: 1 },
        conflicts: { terminal: 1 },
      },
    });
    expect(statusJson.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('dead 操作'),
      expect.stringContaining('自动维护'),
    ]));
    expect(status.stdout).not.toMatch(/outbox (?:list|show|rebuild|rotate|purge|requeue|reset-lineage|resolve|rotation)|--readers-stopped|--expected-revision/i);

    const doctor = runCli(envFor(home), 'doctor');
    expect(doctor.status).toBe(0);
    const doctorJson = parse(doctor);
    expect(doctorJson).toMatchObject({
      ok: true,
      action: 'doctor',
      degraded: true,
      counts: { outbox: 1, dead: 1, replaced: 1, pending: 0, revivalPending: 1 },
      outbox: {
        active: 1,
        dead: 1,
        replaced: 1,
        lastConflict: { code: 'revision_mismatch', expectedRevision: 7, currentRevision: 8 },
      },
      reconcile: {
        replayMarkers: 1,
        jobs: { pending: 1 },
        conflicts: { terminal: 1 },
      },
    });
    expect(doctorJson.reconcile.terminalConflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'job_conflict' }),
    ]));
    expect(doctorJson.next).toEqual(expect.arrayContaining([
      expect.stringContaining('dead 操作'),
      expect.stringContaining('终态冲突'),
    ]));
    expect(doctor.stdout).not.toContain(home);
    expect(doctor.stdout).not.toMatch(/outbox (?:list|show|rebuild|rotate|purge|requeue|reset-lineage|resolve|rotation)|--readers-stopped|--expected-revision/i);
    expect(await snapshotTree(home)).toEqual(before);
  });

  it('reconcile conflict marker 状态分类：reconcile_pending/pending/open/空→pending，terminal/conflict_terminal→terminal，未知→other', async () => {
    const home = await tempDir();
    await writeConfig(home, { enabled: false });
    const conflictsDir = join(home, 'memory-runtime', 'reconcile', 'conflicts');
    await mkdir(conflictsDir, { recursive: true, mode: 0o700 });
    const writeMarker = async (name, value) => {
      await writeFile(join(conflictsDir, name), JSON.stringify(value), { mode: 0o600 });
    };
    await writeMarker('pending-state.json', { state: 'reconcile_pending', id: 'c_pending_state' });
    await writeMarker('pending-status.json', { status: 'reconcile_pending', id: 'c_pending_status' });
    await writeMarker('pending-plain.json', { state: 'pending', id: 'c_pending_plain' });
    await writeMarker('open.json', { state: 'open', id: 'c_open' });
    await writeMarker('empty.json', { id: 'c_empty' });
    await writeMarker('unknown.json', { state: 'mystery_state', id: 'c_unknown' });

    const before = await snapshotTree(home);
    const statusPending = parse(runCli(envFor(home), 'status'));
    expect(statusPending).toMatchObject({
      ok: true,
      degraded: false,
      reconcile: {
        conflicts: { pending: 5, terminal: 0, other: 1 },
        terminalConflicts: [],
      },
    });
    expect(statusPending.warnings).toEqual([]);
    const doctorPending = parse(runCli(envFor(home), 'doctor'));
    expect(doctorPending).toMatchObject({
      ok: true,
      degraded: false,
      reconcile: {
        conflicts: { pending: 5, terminal: 0, other: 1 },
        terminalConflicts: [],
      },
    });
    expect(doctorPending.warnings).toEqual([]);
    expect(doctorPending.next.some((entry) => entry.includes('终态冲突'))).toBe(false);
    expect(await snapshotTree(home)).toEqual(before);

    await writeMarker('terminal-status.json', {
      status: 'terminal',
      id: 'c_terminal_status',
      terminalConflict: { code: 'reconcile_conflict_ambiguous', at: 123 },
    });
    await writeMarker('terminal-conflict.json', { state: 'conflict_terminal', id: 'c_terminal_conflict' });
    const beforeTerminal = await snapshotTree(home);
    const doctorTerminal = parse(runCli(envFor(home), 'doctor'));
    expect(doctorTerminal).toMatchObject({
      ok: true,
      degraded: true,
      reconcile: { conflicts: { pending: 5, terminal: 2, other: 1 } },
    });
    expect(doctorTerminal.reconcile.terminalConflicts.map((entry) => entry.id).sort())
      .toEqual(['c_terminal_conflict', 'c_terminal_status']);
    expect(doctorTerminal.warnings).toContain('存在 2 个终态冲突：自动维护不再重试，需通过正常写操作消解');
    expect(await snapshotTree(home)).toEqual(beforeTerminal);
  });

  it('内部 BoundedOutbox 协议仍可用：enqueue → arm → rotateLineage 不依赖公开 outbox CLI', async () => {
    const home = await tempDir();
    const { BoundedOutbox } = await import('../../packages/memory-runtime/dist/sidecar/local-layer.js');
    const outbox = new BoundedOutbox({
      root: join(home, 'memory-runtime', 'outbox'),
      deadRoot: join(home, 'memory-runtime', 'outbox', 'dead'),
      now: () => Date.now(),
    });
    await outbox.init();
    const now = Date.now();
    await outbox.enqueue({
      id: 'ob_internal_parent',
      requestId: 'req_internal_parent',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
    });
    await outbox.armRotation({ readersStopped: true, now });
    const rotated = await outbox.rotateLineage({
      parentId: 'ob_internal_parent',
      childId: 'ob_internal_child',
      requestId: 'req_internal_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt: now,
      maxLeaseWaitMs: 0,
    });
    expect(rotated.child).toMatchObject({ id: 'ob_internal_child', state: 'active', generation: 1 });
    expect(await outbox.list()).toHaveLength(1);
    expect(await outbox.get('ob_internal_parent')).toBeNull();
    expect(existsSync(join(home, 'memory-runtime', 'outbox', 'replaced', 'ob_internal_parent.json'))).toBe(true);
  });
});
