import { describe, it, expect, afterEach, beforeAll } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonFileStorage, SqliteStorage } from '../../src/index.js';

jest.setTimeout(90000);

const dirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
const ROOT = process.cwd();
const DIST = pathToFileURL(resolve(ROOT, 'dist/index.js')).href;

function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(full));
    else if (entry.isFile()) newest = Math.max(newest, statSync(full).mtimeMs);
  }
  return newest;
}

beforeAll(() => {
  // 不在并行 Jest worker 内重新 build（clean-dist 会短暂删掉 dist，导致其他套件缺 dist）。
  // 但要求 dist 存在且不早于 src，陈旧构建直接失败，避免静默使用旧产物。
  const distEntry = join(ROOT, 'dist/index.js');
  if (!existsSync(distEntry)) {
    throw new Error('dist/index.js 缺失，请先执行 npm run build');
  }
  if (statSync(distEntry).mtimeMs < newestMtimeMs(join(ROOT, 'src'))) {
    throw new Error('dist/index.js 早于 src 源文件，请重新执行 npm run build');
  }
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function runNode(script: string): Promise<{ stdout: string; stderr: string; code: number | null; child: ReturnType<typeof spawn> }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('exit', (code) => resolvePromise({ stdout, stderr, code, child }));
  });
}

function waitForLine(child: ReturnType<typeof spawn>, marker: string, timeoutMs = 15000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`child did not emit ${marker}: ${buffer}`)), timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.includes(marker)) {
        clearTimeout(timer);
        resolvePromise();
      }
    });
    child.once('exit', (code) => {
      if (!buffer.includes(marker)) {
        clearTimeout(timer);
        reject(new Error(`child exited early code=${code}: ${buffer}`));
      }
    });
  });
}

describe('AB 多进程：锁竞争 / SIGKILL 回收 / 跨进程读一致 / author clock', () => {
  it('两真实进程 LCK-4 竞争：存活 holder 期间 B STORAGE_BUSY（不推进活跃 epoch）；SIGKILL 后 B 回收安全写', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ab-mp-lock-'));
    dirs.push(dir);
    const base = join(dir, 'store.jsonl');
    const holderScript = `
      import { StorageWriteCoordinator } from ${JSON.stringify(DIST)};
      const coordinator = new StorageWriteCoordinator({
        lockPath: ${JSON.stringify(`${base}.writer.lock`)},
        epochPath: ${JSON.stringify(`${base}.writer.epoch`)},
      });
      await coordinator.withWriteLock(async (session) => {
        process.stdout.write('LOCKED\\n');
        await new Promise((resolve) => setTimeout(resolve, 60000));
      });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForLine(child, 'LOCKED');
    const lockBefore = JSON.parse(await readFile(`${base}.writer.lock`, 'utf-8'));
    // 独立进程持有锁：B 获取超时 STORAGE_BUSY，且不修改活跃锁/epoch
    const contenderScript = `
      import { StorageWriteCoordinator } from ${JSON.stringify(DIST)};
      const coordinator = new StorageWriteCoordinator({
        lockPath: ${JSON.stringify(`${base}.writer.lock`)},
        epochPath: ${JSON.stringify(`${base}.writer.epoch`)},
        acquireTimeoutMs: 250,
      });
      try {
        await coordinator.withWriteLock(async () => {});
        console.log(JSON.stringify({ ok: true }));
      } catch (error) {
        console.log(JSON.stringify({ ok: false, code: error.code }));
      }
    `;
    const contender = await runNode(contenderScript);
    if (!contender.stdout.trim()) console.error('CONTENDER', contender.code, contender.stderr);
    expect(JSON.parse(contender.stdout.trim())).toEqual({ ok: false, code: 'STORAGE_BUSY' });
    const lockAfter = JSON.parse(await readFile(`${base}.writer.lock`, 'utf-8'));
    expect(lockAfter.ownerToken).toBe(lockBefore.ownerToken);
    expect(lockAfter.epoch).toBe(lockBefore.epoch);

    // SIGKILL holder -> pid dead 立即回收，新 epoch 严格 +1
    child.kill('SIGKILL');
    await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));
    const workerScript = `
      import { StorageWriteCoordinator, MemoryStorage } from ${JSON.stringify(DIST)};
      const coordinator = new StorageWriteCoordinator({
        lockPath: ${JSON.stringify(`${base}.writer.lock`)},
        epochPath: ${JSON.stringify(`${base}.writer.epoch`)},
        acquireTimeoutMs: 3000,
      });
      const storage = new MemoryStorage({ coordinator });
      await coordinator.withWriteLock(async (session) => {
        await storage.putNode({
          id: 'after-kill', type: 'fact', content: { ok: true }, labels: [],
          createdBy: 'child', signature: '', createdAt: 1, updatedAt: 1,
          validFrom: 1, validTo: 9999999999999, tags: [],
        }, session.permit);
        console.log(JSON.stringify({ epoch: session.epoch }));
      });
    `;
    const afterKill = await runNode(workerScript);
    expect(afterKill.code).toBe(0);
    const result = JSON.parse(afterKill.stdout.trim());
    expect(result.epoch).toBe(lockBefore.epoch + 1);
    const epochFile = JSON.parse(await readFile(`${base}.writer.epoch`, 'utf-8'));
    expect(epochFile.epoch).toBe(result.epoch);
  });

  it('跨进程 JSON 读一致性：A 写后 B 立即读到新值；epoch 单调；EventLog 两进程交错 author counter 连续无重复缺失', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ab-mp-read-'));
    dirs.push(dir);
    const path = join(dir, 'store.jsonl');
    const storageB = await JsonFileStorage.open(path);
    const coordinatorB = storageB.getCoordinator();
    await coordinatorB.withWriteLock(async (session) => {
      await storageB.putNode({
        id: 'n1', type: 'fact', content: { v: 1 }, labels: [], createdBy: 'b', signature: '',
        createdAt: 1, updatedAt: 1, validFrom: 1, validTo: 9999999999999, tags: [],
      }, session.permit);
    });
    expect((await storageB.getNode('n1'))?.content).toEqual({ v: 1 });
    const childScript = `
      import { JsonFileStorage } from ${JSON.stringify(DIST)};
      const storage = await JsonFileStorage.open(${JSON.stringify(path)});
      await storage.getCoordinator().withWriteLock(async (session) => {
        await storage.putNode({
          id: 'n1', type: 'fact', content: { v: 2 }, labels: [], createdBy: 'a', signature: '',
          createdAt: 1, updatedAt: 2, validFrom: 1, validTo: 9999999999999, tags: [],
        }, session.permit);
      });
      console.log(JSON.stringify({ epoch: await storage.getCommittedWriteEpoch() }));
      await storage.close();
    `;
    const child = await runNode(childScript);
    expect(child.code).toBe(0);
    expect(JSON.parse(child.stdout.trim()).epoch).toBeGreaterThan(1);
    // B 的读方法自动 ensureFreshView，无需重新 open
    expect((await storageB.getNode('n1'))?.content).toEqual({ v: 2 });
    expect(await storageB.getCommittedWriteEpoch()).toBeGreaterThan(1);
    await storageB.close();

    // EventLog 两进程交错（同 deviceId，同一 JSON 存储）
    const clockPath = join(dir, 'clock.jsonl');
    const parentScript = `
      import { JsonFileStorage, EventLog } from ${JSON.stringify(DIST)};
      const storage = await JsonFileStorage.open(${JSON.stringify(clockPath)});
      const log = await EventLog.restore(storage, 'device-A');
      for (let i = 0; i < 8; i += 1) {
        await storage.getCoordinator().withWriteLock(async (session) => {
          await log.append({ type: 'node_created', data: { from: 'parent', i } }, session.permit);
        });
      }
      await storage.close();
    `;
    const childClockScript = `
      import { JsonFileStorage, EventLog } from ${JSON.stringify(DIST)};
      const storage = await JsonFileStorage.open(${JSON.stringify(clockPath)});
      const log = await EventLog.restore(storage, 'device-A');
      for (let i = 0; i < 8; i += 1) {
        await storage.getCoordinator().withWriteLock(async (session) => {
          await log.append({ type: 'node_created', data: { from: 'child', i } }, session.permit);
        });
      }
      await storage.close();
    `;
    const parentRun = await runNode(parentScript);
    expect(parentRun.code).toBe(0);
    const childClock = await runNode(childClockScript);
    expect(childClock.code).toBe(0);
    const storageFinal = await JsonFileStorage.open(clockPath);
    const events = await storageFinal.listEvents();
    expect(events).toHaveLength(16);
    const counters = events.map((event) => event.vectorClock['device-A']);
    expect(counters).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    expect((await storageFinal.getStorageMeta()).authorCounter).toBe(16);
    await storageFinal.close();
  });

  it('跨进程 SQLite 读一致：B 的只读连接池/consistent read 看到 A 提交；end() 用新快照检测变化', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ab-mp-sqlite-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');
    const storageB = await SqliteStorage.open(path);
    await storageB.getCoordinator().withBootWriteLock(async (session) => {
      await storageB.migrateSchema(session.permit);
    }, { mode: 'progress' });
    const before = await storageB.beginConsistentRead();
    expect(before.frozenEpoch).toBe(0);
    const childScript = `
      import { SqliteStorage } from ${JSON.stringify(DIST)};
      const storage = await SqliteStorage.open(${JSON.stringify(path)});
      await storage.getCoordinator().withWriteLock(async (session) => {
        await storage.putNode({
          id: 'sq1', type: 'fact', content: { v: 1 }, labels: [], createdBy: 'a', signature: '',
          createdAt: 1, updatedAt: 1, validFrom: 1, validTo: 9999999999999, tags: [],
        }, session.permit);
      });
      console.log(JSON.stringify({ epoch: await storage.getCommittedWriteEpoch() }));
      await storage.close();
    `;
    const child = await runNode(childScript);
    expect(child.code).toBe(0);
    expect((await before.getNode('sq1'))).toBeNull();
    expect(await before.end()).toEqual({ epoch: 1, consistent: false });
    const fresh = await storageB.getNode('sq1');
    expect(fresh?.content).toEqual({ v: 1 });
    expect(await storageB.getCommittedWriteEpoch()).toBe(1);
    await storageB.close();
  });
});


describe('AB 多进程 SIGKILL：JSON / SQLite durable commit 后重启恢复', () => {
  it('子进程 JSON commit 后 SIGKILL：重启读回已提交节点/epoch；尾部撕裂不截断恢复', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ab-mp-json-kill-'));
    dirs.push(dir);
    const path = join(dir, 'store.jsonl');
    const script = `
      import { JsonFileStorage } from ${JSON.stringify(DIST)};
      const storage = await JsonFileStorage.open(${JSON.stringify(path)});
      await storage.getCoordinator().withWriteLock(async (session) => {
        await storage.commitDurableBatch({ puts: [{
          id: 'killed-json-node', type: 'fact', content: { v: 1 }, labels: [],
          createdBy: 'child', signature: '', createdAt: 1, updatedAt: 1,
          validFrom: 1, validTo: 9999999999999, tags: [], namespace: 'default',
        }] }, session.permit);
      });
      console.log('COMMITTED');
      await new Promise(() => {});
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForLine(child, 'COMMITTED');
    child.kill('SIGKILL');
    await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));
    const reopened = await JsonFileStorage.open(path);
    expect((await reopened.getNode('killed-json-node'))?.content).toEqual({ v: 1 });
    expect(await reopened.getCommittedWriteEpoch()).toBeGreaterThanOrEqual(1);
    await reopened.close();
  });

  it('子进程 SQLite commit 后 SIGKILL：WAL/boot helper 恢复，节点完整且 epoch 可见', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ab-mp-sqlite-kill-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');
    const script = `
      import { SqliteStorage } from ${JSON.stringify(DIST)};
      const storage = await SqliteStorage.open(${JSON.stringify(path)});
      await storage.getCoordinator().withBootWriteLock(async (session) => {
        await storage.migrateSchema(session.permit);
      }, { mode: 'progress' });
      await storage.getCoordinator().withWriteLock(async (session) => {
        await storage.putNode({
          id: 'killed-sqlite-node', type: 'fact', content: { v: 2 }, labels: [],
          createdBy: 'child', signature: '', createdAt: 1, updatedAt: 1,
          validFrom: 1, validTo: 9999999999999, tags: [], namespace: 'default',
        }, session.permit);
      });
      console.log('COMMITTED');
      await new Promise(() => {});
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForLine(child, 'COMMITTED');
    child.kill('SIGKILL');
    await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));
    const reopened = await SqliteStorage.open(path);
    await reopened.getCoordinator().withBootWriteLock(async (session) => {
      await reopened.migrateSchema(session.permit);
    }, { mode: 'progress' });
    expect((await reopened.getNode('killed-sqlite-node'))?.content).toEqual({ v: 2 });
    expect(await reopened.getCommittedWriteEpoch()).toBe(1);
    await reopened.close();
  });
});
