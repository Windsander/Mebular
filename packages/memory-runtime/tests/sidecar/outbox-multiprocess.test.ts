// C1.1 residual P2：用真实子进程验证 reader/lock 的 PID+processStartTime、start.lock
// 与 rotation barrier；不是在同进程里伪造 pid/startTime。

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BoundedOutbox } from '../../src/sidecar/local-layer.js';

const homes: string[] = [];
const children: ChildProcess[] = [];
const CHILD_READY_TIMEOUT_MS = 20_000;
const CHILD_START_ATTEMPTS = 3;
const CHILD_TEST_TIMEOUT_MS = 40_000;

afterEach(async () => {
  for (const child of children.splice(0)) await killChild(child);
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function setup(): Promise<{ home: string; outbox: BoundedOutbox }> {
  const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-multiprocess-'));
  homes.push(home);
  const outbox = new BoundedOutbox({
    root: join(home, 'outbox'),
    deadRoot: join(home, 'outbox', 'dead'),
  });
  await outbox.init();
  return { home, outbox };
}

function childScript(body: string): string {
  return `
import fs from 'node:fs';
import path from 'node:path';
const home = ${JSON.stringify('__HOME__')};
const startedAt = Math.floor(Date.now() - process.uptime() * 1000);
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
};
${body}
process.stdout.write('READY\\n');
setInterval(() => {}, 1000);
`;
}

function waitChildReady(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`子进程未在时限内 ready：${stderr || stdout}`));
    }, CHILD_READY_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      if (!stdout.includes('READY')) return;
      clearTimeout(timer);
      resolve();
    });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      if (stdout.includes('READY')) return;
      clearTimeout(timer);
      reject(new Error(`子进程提前退出 code=${code}：${stderr}`));
    });
  });
}

async function spawnScript(script: string): Promise<ChildProcess> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= CHILD_START_ATTEMPTS; attempt += 1) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    try {
      await waitChildReady(child);
      return child;
    } catch (error) {
      lastError = error;
      await killChild(child);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('子进程启动失败');
}

async function startChild(home: string, body: string): Promise<ChildProcess> {
  return spawnScript(childScript(body).replace('"__HOME__"', JSON.stringify(home)));
}

async function waitForJsonFile<T>(path: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return JSON.parse(await readFile(path, 'utf-8')) as T;
    } catch {
      if (Date.now() >= deadline) throw new Error(`等待 JSON 超时：${path}`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
  }
}

async function waitForPath(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await stat(path);
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`等待文件超时：${path}`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
  }
}

function distLocalLayerUrl(): string {
  return pathToFileURL(resolve(process.cwd(), 'packages/memory-runtime/dist/sidecar/local-layer.js')).href;
}

async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 5_000);
    timer.unref?.();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', done);
    if (child.exitCode !== null || child.signalCode !== null) done();
  });
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function readerBody(instanceId: string, { startTime = 'startedAt' } = {}): string {
  return `
const reader = {
  version: 'C1',
  instanceId: ${JSON.stringify(instanceId)},
  pid: process.pid,
  processStartTime: ${startTime},
  startedAt,
  heartbeatAt: startedAt,
  leaseUntil: Date.now() + 60_000,
  readOnly: false,
};
write(path.join(home, 'outbox', 'readers', ${JSON.stringify(`${instanceId}.json`)}), reader);
`;
}

function startLockBody(): string {
  return `
write(path.join(home, 'start.lock'), {
  pid: process.pid,
  port: 0,
  startedAt,
  updatedAt: startedAt,
  cloudId: null,
  profileId: null,
  command: 'serve',
});
`;
}

function rotationLockBody({ startTime = 'startedAt' } = {}): string {
  return `
write(path.join(home, 'outbox', 'rotation.lock'), {
  version: 1,
  owner: 'child-rotation',
  pid: process.pid,
  processStartTime: ${startTime},
  acquiredAt: startedAt,
  leaseUntil: Date.now() + 60_000,
  heartbeatAt: startedAt,
  kind: 'mutation',
});
`;
}

async function enqueueParent(outbox: BoundedOutbox): Promise<void> {
  await outbox.enqueue({
    id: 'ob_parent',
    requestId: 'req_parent',
    endpoint: '/internal-object',
    body: { kind: 'context_checkpoint', expectedRevision: 1 },
    createdAt: Date.now() - 1_000,
    expiresAt: Date.now() + 60_000,
  });
}

function rotationInput(childId: string) {
  return {
    parentId: 'ob_parent',
    childId,
    requestId: `req_${childId}`,
    endpoint: '/internal-object',
    body: { kind: 'context_checkpoint', expectedRevision: 2 },
    createdAt: Date.now(),
    maxLeaseWaitMs: 0,
  };
}

// processStartTime 的跨进程探测依赖 POSIX `ps`；Windows 上实现会保守地按活 PID 处理。
// PID 复用用例在 POSIX 断言回收、在 Windows 显式断言保守保留，不静默跳过平台边界。

describe('C1.1 多进程 reader/lock', () => {
  it('单进程模拟：lease 过期但 PID+startTime 匹配仍视为 live；死 PID 自动清理', async () => {
    const { home, outbox } = await setup();
    const now = Date.now();
    const processStartTime = Math.floor(Date.now() - process.uptime() * 1000);
    const readerRoot = join(home, 'outbox', 'readers');
    const livePath = join(readerRoot, 'reader_live.json');
    const deadPath = join(readerRoot, 'reader_dead.json');
    await writeFile(livePath, JSON.stringify({
      version: 'C1',
      instanceId: 'reader_live',
      pid: process.pid,
      processStartTime,
      startedAt: now - 120_000,
      heartbeatAt: now - 120_000,
      leaseUntil: now - 60_000,
      readOnly: false,
    }), { mode: 0o600 });
    await writeFile(deadPath, JSON.stringify({
      version: 'C1',
      instanceId: 'reader_dead',
      pid: 2_147_483_647,
      processStartTime: now,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    }), { mode: 0o600 });

    const readers = await outbox.listReaders(now);
    expect(readers.map((reader) => reader.instanceId)).toEqual(['reader_live']);
    await expect(stat(deadPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实子进程 C1 reader + start.lock：PID/startTime 识别，barrier 拒绝；退出后清理并允许 arm/rotation', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    const child = await startChild(home, `${readerBody('reader_child')}\n${startLockBody()}`);

    const readers = await outbox.listReaders();
    expect(readers).toHaveLength(1);
    expect(readers[0]).toMatchObject({
      version: 'C1',
      instanceId: 'reader_child',
      pid: child.pid,
    });
    await expect(outbox.armRotation({ readersStopped: true }))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });
    await expect(outbox.rotateLineage(rotationInput('ob_child')))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });

    await killChild(child);
    expect(await outbox.listReaders()).toHaveLength(0);
    // start.lock 仍存在，但 PID 已死：不阻塞 arm。
    await outbox.armRotation({ readersStopped: true });
    const rotated = await outbox.rotateLineage(rotationInput('ob_child'));
    expect(rotated.child).toMatchObject({ id: 'ob_child', state: 'active' });
    expect((await outbox.list()).map((item) => item.id)).toEqual(['ob_child']);
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实子进程 PID 复用/processStartTime 边界：POSIX 不匹配回收，Windows 探测失败保守视为 live', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    const child = await startChild(home, [
      readerBody('reader_reused_pid', { startTime: '1' }),
      rotationLockBody({ startTime: '1' }),
    ].join('\n'));

    if (process.platform === 'win32') {
      // Windows 无 POSIX ps：processStartTime 探测为 null，保守把活 PID 视为同一实例，
      // 绝不因未知 startTime 误回收正在运行的 reader/lock。
      expect(process.pid).not.toBe(child.pid);
      expect((await outbox.listReaders()).map((reader) => reader.instanceId))
        .toEqual(['reader_reused_pid']);
      await expect(outbox.armRotation({ readersStopped: true }))
        .rejects.toMatchObject({ code: 'rotation_readers_running' });
      await expect(outbox.rotateLineage(rotationInput('ob_child')))
        .rejects.toMatchObject({ code: 'rotation_lock_held' });
      expect(await outbox.list()).toHaveLength(1);
    } else {
      // POSIX：子进程仍存活，但 heartbeat/lock 的 startTime 与 ps 不符：视为旧 PID 复用并清理。
      expect(await outbox.listReaders()).toHaveLength(0);
      await outbox.armRotation({ readersStopped: true });
      // rotation.lock 同样是 PID 复用留下的旧锁：不得永久阻塞 rotation。
      const rotated = await outbox.rotateLineage(rotationInput('ob_child'));
      expect(rotated.child.id).toBe('ob_child');
    }
    await killChild(child);
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实子进程 rotation.lock：活 PID 阻止 rotation；退出后 stale lock 可回收', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    const child = await startChild(home, rotationLockBody());
    await outbox.armRotation({ readersStopped: true });

    await expect(outbox.rotateLineage(rotationInput('ob_child')))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect(await outbox.list()).toHaveLength(1);

    await killChild(child);
    const rotated = await outbox.rotateLineage(rotationInput('ob_child'));
    expect(rotated.child.id).toBe('ob_child');
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实子进程 start.lock：活 PID 拒绝 arm；退出后死锁不阻塞', async () => {
    const { home, outbox } = await setup();
    const child = await startChild(home, startLockBody());
    await expect(outbox.armRotation({ readersStopped: true }))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });

    await killChild(child);
    await expect(outbox.armRotation({ readersStopped: true })).resolves
      .toMatchObject({ readersStopped: true });
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实子进程 A 暂停在 replay lease check/write 之间：B rotation 被 lineage lock 阻止，不双 leaf/不丢 pending', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    const paused = join(home, 'lease-paused');
    const gate = join(home, 'lease-gate');
    const result = join(home, 'lease-result.json');
    const script = `
import fs from 'node:fs';
import path from 'node:path';
const home = ${JSON.stringify(home)};
const paused = ${JSON.stringify(paused)};
const gate = ${JSON.stringify(gate)};
const result = ${JSON.stringify(result)};
process.stdout.write('READY\\n');
const { BoundedOutbox } = await import(${JSON.stringify(distLocalLayerUrl())});
const outbox = new BoundedOutbox({
  root: path.join(home, 'outbox'),
  deadRoot: path.join(home, 'outbox', 'dead'),
  now: () => Date.now(),
  replayLeaseFault: async (phase) => {
    if (phase !== 'after-lineage-lock') return;
    fs.writeFileSync(paused, '1');
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!fs.existsSync(gate)) return;
        clearInterval(timer);
        resolve();
      }, 10);
    });
  },
});
await outbox.init();
const lease = await outbox.acquireReplayLease('ob_parent', { now: Date.now(), leaseMs: 60_000 });
fs.writeFileSync(result, JSON.stringify({
  state: lease.state,
  owner: lease.state === 'acquired' ? lease.item.replayLeaseOwner : null,
}));
setInterval(() => {}, 1000);
`;
    const child = await spawnScript(script);
    await waitForPath(paused);
    await outbox.armRotation({ readersStopped: true, now: Date.now() });
    await expect(outbox.rotateLineage(rotationInput('ob_child')))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect(await outbox.list()).toHaveLength(1);
    expect((await outbox.get('ob_parent'))?.replayLeaseOwner).toBeUndefined();

    await writeFile(gate, 'go', { mode: 0o600 });
    const lease = await waitForJsonFile<{ state: string; owner: string | null }>(result);
    expect(lease).toMatchObject({ state: 'acquired' });
    expect(lease.owner).toEqual(expect.any(String));
    await killChild(child);

    await expect(outbox.rotateLineage(rotationInput('ob_child')))
      .rejects.toMatchObject({ code: 'rotation_parent_leased' });
    expect(await outbox.get('ob_parent')).toMatchObject({ replayLeaseOwner: lease.owner });
    expect(await outbox.list()).toHaveLength(1);
    expect(await outbox.get('ob_child')).toBeNull();
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实双进程同时回收 stale rotation.lock：guard fencing 只产生一个 owner/leaf', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    await outbox.armRotation({ readersStopped: true, now: Date.now() });
    const staleNow = Date.now() - 60_000;
    await writeFile(join(home, 'outbox', 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'stale-owner',
      pid: 2_147_483_647,
      processStartTime: staleNow,
      acquiredAt: staleNow,
      leaseUntil: staleNow + 1_000,
      heartbeatAt: staleNow,
      kind: 'mutation',
    }), { mode: 0o600 });

    const gate = join(home, 'race-gate');
    const writeScript = (childId: string, label: string) => {
      const paused = join(home, `paused-${label}`);
      const result = join(home, `result-${label}.json`);
      return `
import fs from 'node:fs';
import path from 'node:path';
const home = ${JSON.stringify(home)};
const paused = ${JSON.stringify(paused)};
const gate = ${JSON.stringify(gate)};
const result = ${JSON.stringify(result)};
process.stdout.write('READY\\n');
const { BoundedOutbox } = await import(${JSON.stringify(distLocalLayerUrl())});
const outbox = new BoundedOutbox({
  root: path.join(home, 'outbox'),
  deadRoot: path.join(home, 'outbox', 'dead'),
  now: () => Date.now(),
  rotationLockFault: async (phase) => {
    if (phase !== 'stale-observed') return;
    fs.writeFileSync(paused, '1');
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!fs.existsSync(gate)) return;
        clearInterval(timer);
        resolve();
      }, 10);
    });
  },
});
await outbox.init();
try {
  const rotated = await outbox.rotateLineage({
    parentId: 'ob_parent',
    childId: ${JSON.stringify(childId)},
    requestId: ${JSON.stringify(`req_${childId}`)},
    endpoint: '/internal-object',
    body: { kind: 'context_checkpoint', expectedRevision: 2 },
    createdAt: Date.now(),
    maxLeaseWaitMs: 0,
  });
  fs.writeFileSync(result, JSON.stringify({ ok: true, childId: rotated.child.id }));
} catch (error) {
  fs.writeFileSync(result, JSON.stringify({ ok: false, code: error?.code ?? String(error) }));
}
setInterval(() => {}, 1000);
`;
    };
    // 双方使用同一幂等 child 定义：时序上可能一方 owner 成功、另一方幂等成功或
    // rotation_lock_held；不得出现不同 child/双 active leaf。
    const childA = await spawnScript(writeScript('ob_race_child', 'a'));
    const childB = await spawnScript(writeScript('ob_race_child', 'b'));
    await Promise.all([
      waitForPath(join(home, 'paused-a')),
      waitForPath(join(home, 'paused-b')),
    ]);
    await writeFile(gate, 'go', { mode: 0o600 });
    const results = await Promise.all([
      waitForJsonFile<{ ok: boolean; childId?: string; code?: string }>(join(home, 'result-a.json')),
      waitForJsonFile<{ ok: boolean; childId?: string; code?: string }>(join(home, 'result-b.json')),
    ]);
    const winners = results.filter((entry) => entry.ok);
    expect(winners.length).toBeGreaterThanOrEqual(1);
    expect(new Set(winners.map((entry) => entry.childId))).toEqual(new Set(['ob_race_child']));
    for (const failed of results.filter((entry) => !entry.ok)) {
      expect(['rotation_lock_held', 'rotation_conflict', 'rotation_parent_missing'])
        .toContain(failed.code);
    }
    const active = await outbox.list();
    expect(active.map((item) => item.id)).toEqual(['ob_race_child']);
    expect(await outbox.get('ob_parent')).toBeNull();
    expect(await outbox.getDead('ob_parent')).toBeNull();
    const replaced = JSON.parse(await readFile(join(home, 'outbox', 'replaced', 'ob_parent.json'), 'utf-8'));
    expect(replaced).toMatchObject({ state: 'replaced', replacedBy: 'ob_race_child' });
    await killChild(childA);
    await killChild(childB);
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实双进程同 childId 不同定义 rotation：仅一个 winner，另一个 rotation_conflict/held，无双 leaf', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    await outbox.armRotation({ readersStopped: true, now: Date.now() });
    const staleNow = Date.now() - 60_000;
    await writeFile(join(home, 'outbox', 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'stale-owner',
      pid: 2_147_483_647,
      processStartTime: staleNow,
      acquiredAt: staleNow,
      leaseUntil: staleNow + 1_000,
      heartbeatAt: staleNow,
      kind: 'mutation',
    }), { mode: 0o600 });
    const gate = join(home, 'dup-gate');
    const writeScript = (label: string, requestId: string, revision: number) => {
      const paused = join(home, `paused-${label}`);
      const result = join(home, `result-${label}.json`);
      return `
import fs from 'node:fs';
import path from 'node:path';
const home = ${JSON.stringify(home)};
const paused = ${JSON.stringify(paused)};
const gate = ${JSON.stringify(gate)};
const result = ${JSON.stringify(result)};
process.stdout.write('READY\\n');
const { BoundedOutbox } = await import(${JSON.stringify(distLocalLayerUrl())});
const outbox = new BoundedOutbox({
  root: path.join(home, 'outbox'),
  deadRoot: path.join(home, 'outbox', 'dead'),
  now: () => Date.now(),
  rotationLockFault: async (phase) => {
    if (phase !== 'stale-observed') return;
    fs.writeFileSync(paused, '1');
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!fs.existsSync(gate)) return;
        clearInterval(timer);
        resolve();
      }, 10);
    });
  },
});
await outbox.init();
try {
  const rotated = await outbox.rotateLineage({
    parentId: 'ob_parent',
    childId: 'ob_dup_child',
    requestId: ${JSON.stringify(requestId)},
    endpoint: '/internal-object',
    body: { kind: 'context_checkpoint', expectedRevision: ${revision} },
    createdAt: Date.now(),
    maxLeaseWaitMs: 0,
  });
  fs.writeFileSync(result, JSON.stringify({ ok: true, requestId: rotated.child.requestId }));
} catch (error) {
  fs.writeFileSync(result, JSON.stringify({ ok: false, code: error?.code ?? String(error) }));
}
setInterval(() => {}, 1000);
`;
    };
    const childA = await spawnScript(writeScript('a', 'req_dup_a', 2));
    const childB = await spawnScript(writeScript('b', 'req_dup_b', 3));
    await Promise.all([
      waitForPath(join(home, 'paused-a')),
      waitForPath(join(home, 'paused-b')),
    ]);
    await writeFile(gate, 'go', { mode: 0o600 });
    const results = await Promise.all([
      waitForJsonFile<{ ok: boolean; requestId?: string; code?: string }>(join(home, 'result-a.json')),
      waitForJsonFile<{ ok: boolean; requestId?: string; code?: string }>(join(home, 'result-b.json')),
    ]);
    const winners = results.filter((entry) => entry.ok);
    expect(winners).toHaveLength(1);
    expect(['req_dup_a', 'req_dup_b']).toContain(winners[0]!.requestId);
    for (const failed of results.filter((entry) => !entry.ok)) {
      expect(['rotation_lock_held', 'rotation_conflict', 'rotation_parent_missing']).toContain(failed.code);
    }
    const active = await outbox.list();
    expect(active.map((item) => item.id)).toEqual(['ob_dup_child']);
    expect(active[0]!.requestId).toBe(winners[0]!.requestId);
    expect(await outbox.getDead('ob_parent')).toBeNull();
    await killChild(childA);
    await killChild(childB);
  }, CHILD_TEST_TIMEOUT_MS);

  it('真实子进程持 lineage lock 期间：所有 active 写入口返回 skipped/blocked，不重建父项', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    await outbox.armRotation({ readersStopped: true, now: Date.now() });
    const paused = join(home, 'rotate-paused');
    const gate = join(home, 'rotate-gate');
    const result = join(home, 'rotate-result.json');
    const script = `
import fs from 'node:fs';
import path from 'node:path';
const home = ${JSON.stringify(home)};
const paused = ${JSON.stringify(paused)};
const gate = ${JSON.stringify(gate)};
const result = ${JSON.stringify(result)};
process.stdout.write('READY\\n');
const { BoundedOutbox } = await import(${JSON.stringify(distLocalLayerUrl())});
const outbox = new BoundedOutbox({
  root: path.join(home, 'outbox'),
  deadRoot: path.join(home, 'outbox', 'dead'),
  now: () => Date.now(),
  rotationFault: async (phase) => {
    if (phase !== 'before-intent') return;
    fs.writeFileSync(paused, '1');
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!fs.existsSync(gate)) return;
        clearInterval(timer);
        resolve();
      }, 10);
    });
  },
});
await outbox.init();
try {
  const rotated = await outbox.rotateLineage({
    parentId: 'ob_parent',
    childId: 'ob_child',
    requestId: 'req_ob_child',
    endpoint: '/internal-object',
    body: { kind: 'context_checkpoint', expectedRevision: 2 },
    createdAt: Date.now(),
    maxLeaseWaitMs: 0,
  });
  fs.writeFileSync(result, JSON.stringify({ ok: true, childId: rotated.child.id }));
} catch (error) {
  fs.writeFileSync(result, JSON.stringify({ ok: false, code: error?.code ?? String(error) }));
}
setInterval(() => {}, 1000);
`;
    const child = await spawnScript(script);
    await waitForPath(paused);
    const now = Date.now();

    expect(await outbox.acquireReplayLease('ob_parent', { now })).toMatchObject({ state: 'blocked' });
    expect(await outbox.renewReplayLease('ob_parent', { owner: 'old', now })).toBe(false);
    expect(await outbox.recordAttempt('ob_parent', { error: 'x' })).toBeNull();
    expect(await outbox.markCommitted('ob_parent', { records: [{ id: 'rec_locked' }] })).toBe(false);
    expect(await outbox.linkExtraction('ob_parent', 'ext_locked')).toBe(false);
    expect(await outbox.deadLetter('ob_parent', 'x')).toBe(false);
    expect(await outbox.markNeedsFinalize('ob_parent', true, { outcome: 'dead' })).toBeNull();
    expect(await outbox.clearFinalizeMarker('ob_parent')).toBe(false);
    expect(await outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_replace_locked',
      requestId: 'req_replace_locked',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 3 },
    }, {
      error: 'validation_failed',
      failure: {
        code: 'validation_failed',
        message: 'permanent',
        at: now,
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      },
    })).toMatchObject({ outcome: 'skipped', child: null });
    expect(await outbox.completeReplay('ob_parent', {
      outcome: 'retry',
      owner: 'old',
      now,
    })).toBe('skipped');
    const parentWhileLocked = await outbox.get('ob_parent');
    expect(parentWhileLocked).toMatchObject({ attempts: 0, lastError: null });
    expect(parentWhileLocked?.replayLeaseOwner).toBeUndefined();
    expect(await outbox.get('ob_replace_locked')).toBeNull();

    await writeFile(gate, 'go', { mode: 0o600 });
    const rotated = await waitForJsonFile<{ ok: boolean; childId?: string }>(result);
    expect(rotated).toMatchObject({ ok: true, childId: 'ob_child' });
    expect(await outbox.get('ob_parent')).toBeNull();
    expect(await outbox.getDead('ob_parent')).toBeNull();
    expect((await outbox.list()).map((item) => item.id)).toEqual(['ob_child']);
    await killChild(child);
  }, CHILD_TEST_TIMEOUT_MS);
});
