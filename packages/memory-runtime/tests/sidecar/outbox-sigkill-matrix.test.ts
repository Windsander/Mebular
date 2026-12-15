// Cleanup MR：real SIGKILL internal subprocess matrix。
//
// 子进程通过内部测试 entry/env（tests/sidecar/fixtures/outbox-internal-entry.mjs）
// 直接调用 BoundedOutbox 内部模块；不调用公开 `mebular memory-runtime outbox` CLI。
// 每个阶段在 durable 写边界真实 SIGKILL，再由新进程语义的 fresh BoundedOutbox 恢复，
// 断言 active root 至多一个可执行 leaf 且无 pending/双态遗留。

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BoundedOutbox } from '../../src/sidecar/local-layer.js';

const ROOT = resolve(process.cwd());
const TEST_SOURCE = join(ROOT, 'packages', 'memory-runtime', 'tests', 'sidecar', 'outbox-sigkill-matrix.test.ts');
const ENTRY = join(ROOT, 'packages', 'memory-runtime', 'tests', 'sidecar', 'fixtures', 'outbox-internal-entry.mjs');
const MODULE_URL = pathToFileURL(resolve(ROOT, 'packages/memory-runtime/dist/sidecar/local-layer.js')).href;

const homes: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function setup(): Promise<{ home: string; outbox: BoundedOutbox }> {
  const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-sigkill-'));
  homes.push(home);
  const outbox = new BoundedOutbox({
    root: join(home, 'outbox'),
    deadRoot: join(home, 'outbox', 'dead'),
    now: () => Date.now(),
  });
  await outbox.init();
  return { home, outbox };
}

async function waitForPath(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await stat(path);
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`等待子进程阶段文件超时：${path}`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
  }
}

async function spawnInternalEntry(env: Record<string, string>): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      MEBULAR_TEST_OUTBOX_MODULE_URL: MODULE_URL,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

async function sigkillAndWait(child: ChildProcess, context: string): Promise<void> {
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`${context} 子进程提前退出 code=${child.exitCode} signal=${child.signalCode}: ${stderr}`);
  }
  const exited = new Promise<void>((resolveExit) => {
    child.once('exit', () => resolveExit());
  });
  child.kill('SIGKILL');
  await Promise.race([
    exited,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${context} SIGKILL 后未退出`)), 5_000);
      timer.unref?.();
    }),
  ]);
  expect(child.signalCode ?? 'SIGKILL').toBe('SIGKILL');
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, 'utf-8'));
}

describe('real SIGKILL internal subprocess matrix（internal entry/env，无公开 CLI mutation）', () => {
  it('源码审计：本矩阵 child 只通过内部 entry/env 调用 dist/local-layer，不 spawn 公开 bin', async () => {
    const source = await readFile(TEST_SOURCE, 'utf-8');
    expect(source).not.toMatch(/packages[\\/]+mcp[\\/]+bin[\\/]+mebular\.mjs/);
    expect(source).not.toMatch(/memory-runtime['"],\s*['"]outbox/);
    const entrySource = await readFile(ENTRY, 'utf-8');
    expect(entrySource).toContain("'../../../dist/sidecar/local-layer.js'");
    expect(entrySource).not.toContain('mebular.mjs');
  });

  const rotationPhases = [
    'before-intent',
    'intent-prepared',
    'intent-accepted',
    'parent-renamed',
    'replaced-written',
    'child-written',
    'intent-cleared',
  ] as const;

  it.each(rotationPhases)('rotation SIGKILL @%s → fresh recover 收口为单一 executable leaf', async (phase) => {
    const { home, outbox } = await setup();
    const now = Date.now();
    await outbox.enqueue({
      id: 'ob_sig_parent',
      requestId: 'req_sig_parent',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
    });
    await outbox.armRotation({ readersStopped: true, now });

    const pauseFile = join(home, `pause-rotation-${phase}`);
    const child = await spawnInternalEntry({
      MEBULAR_TEST_OUTBOX_HOME: home,
      MEBULAR_TEST_OUTBOX_OP: 'rotate',
      MEBULAR_TEST_OUTBOX_ARGS: JSON.stringify({
        input: {
          parentId: 'ob_sig_parent',
          childId: 'ob_sig_child',
          requestId: 'req_sig_child',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 2 },
          createdAt: now,
        },
      }),
      MEBULAR_TEST_OUTBOX_PAUSE_PHASE: phase,
      MEBULAR_TEST_OUTBOX_PAUSE_FILE: pauseFile,
    });
    await waitForPath(pauseFile);
    expect(await readJson(pauseFile)).toMatchObject({ op: 'rotate', phase, pid: child.pid });
    await sigkillAndWait(child, `rotation@${phase}`);

    const restarted = new BoundedOutbox({
      root: join(home, 'outbox'),
      deadRoot: join(home, 'outbox', 'dead'),
      now: () => Date.now(),
    });
    await restarted.init();
    await restarted.recoverRotations();
    const executable = (await restarted.list()).map((entry) => entry.id).sort();
    if (phase === 'before-intent' || phase === 'intent-prepared') {
      expect(executable).toEqual(['ob_sig_parent']);
      expect(await restarted.get('ob_sig_parent')).toMatchObject({ state: 'active' });
      expect(await restarted.get('ob_sig_child')).toBeNull();
      expect((await readJson(join(home, 'outbox', 'ob_sig_parent.json'))).rotationIntent).toBeUndefined();
    } else {
      expect(executable).toEqual(['ob_sig_child']);
      expect(await restarted.get('ob_sig_child')).toMatchObject({ state: 'active', generation: 1 });
      expect(await restarted.get('ob_sig_parent')).toBeNull();
      expect(await restarted.getDead('ob_sig_parent')).toBeNull();
      expect(await readJson(join(home, 'outbox', 'replaced', 'ob_sig_parent.json')))
        .toMatchObject({ state: 'replaced', replacedBy: 'ob_sig_child' });
    }
    expect(await restarted.listDead()).toHaveLength(0);
    expect(await readdir(join(home, 'outbox', 'pending-replacements')).catch(() => []))
      .toHaveLength(0);
    await expect(stat(join(home, 'outbox', 'rotation.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25_000);

  const replacementPhases = [
    'before-intent',
    'intent-prepared',
    'parent-retired',
    'child-written',
    'parent-dead',
    'pending-cleared',
  ] as const;

  it.each(replacementPhases)('replacement SIGKILL @%s → fresh recover 收口为单一 executable leaf', async (phase) => {
    const { home, outbox } = await setup();
    const now = Date.now();
    await outbox.enqueue({
      id: 'ob_sig_replace_parent',
      requestId: 'req_sig_replace_parent',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
    });
    const pauseFile = join(home, `pause-replace-${phase}`);
    const child = await spawnInternalEntry({
      MEBULAR_TEST_OUTBOX_HOME: home,
      MEBULAR_TEST_OUTBOX_OP: 'replace',
      MEBULAR_TEST_OUTBOX_ARGS: JSON.stringify({
        id: 'ob_sig_replace_parent',
        input: {
          id: 'ob_sig_replace_child',
          requestId: 'req_sig_replace_child',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 2 },
          createdAt: now,
        },
        error: 'validation_failed',
        failure: {
          code: 'validation_failed',
          message: 'permanent',
          at: now,
          retryable: false,
          disposition: 'permanent',
          stage: 'settle',
        },
      }),
      MEBULAR_TEST_OUTBOX_PAUSE_PHASE: phase,
      MEBULAR_TEST_OUTBOX_PAUSE_FILE: pauseFile,
    });
    await waitForPath(pauseFile);
    expect(await readJson(pauseFile)).toMatchObject({ op: 'replace', phase, pid: child.pid });
    await sigkillAndWait(child, `replacement@${phase}`);

    const restarted = new BoundedOutbox({
      root: join(home, 'outbox'),
      deadRoot: join(home, 'outbox', 'dead'),
      now: () => Date.now(),
    });
    await restarted.init();
    await restarted.recoverRotations();
    const executable = (await restarted.list()).map((entry) => entry.id).sort();
    if (phase === 'before-intent') {
      expect(executable).toEqual(['ob_sig_replace_parent']);
      expect(await restarted.get('ob_sig_replace_parent')).toMatchObject({ state: 'active' });
      expect(await restarted.get('ob_sig_replace_child')).toBeNull();
    } else {
      expect(executable).toEqual(['ob_sig_replace_child']);
      expect(await restarted.get('ob_sig_replace_child')).toMatchObject({
        state: 'active',
        splitDepth: 1,
        meta: { replacementOf: 'ob_sig_replace_parent' },
      });
      expect(await restarted.get('ob_sig_replace_parent')).toBeNull();
      expect(await readJson(join(home, 'outbox', 'dead', 'ob_sig_replace_parent.json')))
        .toMatchObject({ state: 'dead', error: 'validation_failed' });
    }
    expect(await readdir(join(home, 'outbox', 'pending-replacements')).catch(() => []))
      .toHaveLength(0);
    await expect(stat(join(home, 'outbox', 'rotation.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 25_000);
});
