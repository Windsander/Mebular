// C1.1 residual P2：用真实子进程验证 reader/lock 的 PID+processStartTime、start.lock
// 与 rotation barrier；不是在同进程里伪造 pid/startTime。

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

async function startChild(home: string, body: string): Promise<ChildProcess> {
  const script = childScript(body).replace('"__HOME__"', JSON.stringify(home));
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

// processStartTime 的跨进程探测依赖 POSIX `ps`；Windows 上实现会保守地按活 PID 处理，
// 因此只有真实子进程 startTime 复用用例在 Windows skip，其余保留单进程模拟。
const itPosix = process.platform === 'win32' ? it.skip : it;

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

  itPosix('真实子进程 PID 复用：reader/rotation.lock 的 processStartTime 不匹配按 stale 回收', async () => {
    const { home, outbox } = await setup();
    await enqueueParent(outbox);
    const child = await startChild(home, [
      readerBody('reader_reused_pid', { startTime: '1' }),
      rotationLockBody({ startTime: '1' }),
    ].join('\n'));

    // 子进程仍存活，但 heartbeat 的 startTime 与 ps 不符：视为旧 PID 复用并清理。
    expect(await outbox.listReaders()).toHaveLength(0);
    await outbox.armRotation({ readersStopped: true });
    // rotation.lock 同样是 PID 复用留下的旧锁：不得永久阻塞 rotation。
    const rotated = await outbox.rotateLineage(rotationInput('ob_child'));
    expect(rotated.child.id).toBe('ob_child');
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
});
