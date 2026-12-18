// C2.3 quiesce runner + lockOwnership filtering + classifier live-lease defer.

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm, mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { acquireLock } from '../../packages/mcp/src/serve.mjs';
import { tryAcquireRuntimeStartLock } from '../../packages/mcp/src/runtime-supervisor.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { readMaintenanceLock } from '../../packages/mcp/src/reconcile-maintenance.mjs';
import { processStartTimeOf } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runQuiesceJob, resolveQuiesceHostLockPaths, quiesceParentLockCandidates } from '../../packages/mcp/src/reconcile-quiesce-runner.mjs';
import { classifyQuiescePage, rotationRecoveryEvidenceHash } from '../../packages/mcp/src/reconcile-quiesce-classifier.mjs';
import { ReconcileJobStore } from '../../packages/mcp/src/reconcile-jobs.mjs';
import { outboxBodyHash } from '../../packages/memory-runtime/dist/sidecar/outbox-rotation.js';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDir(prefix = 'c23-quiesce-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function tempDirs() {
  const home = await mkdtemp(join(tmpdir(), 'c23-quiesce-real-'));
  const dataDir = join(home, 'memory-runtime');
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return { home, dataDir };
}

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

const session = {
  ownerToken: 'owner', epoch: 1, sessionId: 'rws_test', pid: process.pid,
  processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
  workerTokenHash: 'd'.repeat(64),
};

async function writeAcceptedParent(dataDir, { now = Date.now() } = {}) {
  const outboxRoot = join(dataDir, 'outbox');
  await mkdir(outboxRoot, { recursive: true });
  const childBody = { items: [] };
  const child = {
    version: 1, id: 'ob_child', requestId: 'req_child', endpoint: '/write', method: 'POST',
    body: childBody, createdAt: now, expiresAt: now + 24 * 60 * 60 * 1000,
    attempts: 0, lastAttemptAt: null, lastError: null,
    lineageRootId: 'ob_parent', generation: 1, splitDepth: 0, parentId: 'ob_parent',
    state: 'active',
  };
  const intent = {
    version: 1, accepted: true, reason: 'body_changed', createdAt: now, owner: 'op',
    parentId: 'ob_parent', lineageRootId: 'ob_parent', generation: 1,
    childBodyHash: outboxBodyHash(childBody), childRequestId: 'req_child', child,
  };
  const parent = {
    version: 1, id: 'ob_parent', requestId: 'req_parent', endpoint: '/write', method: 'POST',
    body: childBody, createdAt: now, expiresAt: now + 24 * 60 * 60 * 1000,
    attempts: 0, lastAttemptAt: null, lastError: null,
    lineageRootId: 'ob_parent', generation: 0, splitDepth: 0, parentId: null,
    state: 'active', rotationIntent: intent,
  };
  await writeFile(join(outboxRoot, 'ob_parent.json'), JSON.stringify(parent), { mode: 0o600 });
  return { outboxRoot, intent, parent, child };
}

describe('C2.3 quiesce runner + lockOwnership', () => {
  it('resolveQuiesceHostLockPaths: timeout/IPC failure retains all candidates; owned true exact filtered; reader locks filter', async () => {
    const dir = await tempDir();
    const home = join(dir, 'home');
    const dataDir = join(home, 'memory-runtime');
    const candidates = quiesceParentLockCandidates({ home, dataDir });
    expect(candidates).toHaveLength(3);
    const started = Date.now();
    const timedOut = await resolveQuiesceHostLockPaths({
      home, dataDir, session,
      callIpc: async () => new Promise(() => {}),
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(timedOut).toEqual(expect.arrayContaining(candidates));
    let chunkCalls = 0;
    const toWindowsPath = (path) => path.replace(/\//g, '\\');
    const toMixedPath = (path) => {
      const posix = path.replace(/\\/g, '/');
      const index = posix.lastIndexOf('/');
      return `${posix.slice(0, index).replace(/\//g, '\\')}/${posix.slice(index + 1)}`;
    };
    const oldReaderLock = join(dataDir, 'old-reader-1.lock');
    const maintenanceLock = join(dataDir, 'reconcile', 'maintenance.lock');
    const startLock = join(dataDir, 'start.lock');
    const exactHiddenLocks = [
      maintenanceLock, toWindowsPath(maintenanceLock), toMixedPath(maintenanceLock),
      startLock, toWindowsPath(startLock), toMixedPath(startLock),
    ];
    const retainedReaderLocks = [
      oldReaderLock,
      join(dataDir, 'reconcile', 'other.lock'),
      join(dataDir, 'reconcile', 'maintenance.lock.backup'),
      join(dataDir, 'reconcile', 'maintenance.lock', 'child.lock'),
      join(dataDir, 'not-reconcile', 'maintenance.lock'),
      join(dataDir, 'restart.lock'),
      join(dataDir, 'runtime-start.lock'),
      join(dataDir, 'nested', 'start.lock'),
    ];
    const retainedReaderLockVariants = [...new Set(retainedReaderLocks.flatMap(
      (path) => [path, toWindowsPath(path), toMixedPath(path)],
    ))];
    const filtered = await resolveQuiesceHostLockPaths({
      home, dataDir, session,
      callIpc: async (_method, payload) => {
        chunkCalls += 1;
        expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(512);
        return {
          v: 1,
          ownedByParent: payload.paths.map((path) => path === candidates[0] || path === candidates[2]),
        };
      },
      dataDirReaderLocks: [
        ...exactHiddenLocks,
        ...retainedReaderLockVariants,
      ],
    });
    expect(filtered).toContain(candidates[1]);
    expect(filtered).not.toContain(candidates[0]);
    expect(filtered).not.toContain(candidates[2]);
    expect(chunkCalls).toBeGreaterThanOrEqual(1);
    for (const path of exactHiddenLocks) expect(filtered).not.toContain(path);
    for (const path of retainedReaderLockVariants) expect(filtered).toContain(path);
    expect(filtered).toContain(oldReaderLock);
    const ipcFailure = await resolveQuiesceHostLockPaths({
      home, dataDir, session,
      callIpc: async () => { throw new Error('ipc down'); },
    });
    expect(ipcFailure).toEqual(expect.arrayContaining(candidates));
  });

  it('runQuiesceJob real fixture: accepted active parent -> arm/quiesce -> completeRotation with rotationFault phases -> verify -> done', async () => {
    const dir = await tempDir();
    const home = join(dir, 'home');
    const dataDir = join(home, 'memory-runtime');
    const now = Date.now();
    const { outboxRoot } = await writeAcceptedParent(dataDir, { now });
    const phases = [];
    let lockOwnershipCalls = 0;
    const outcome = await runQuiesceJob({
      dataDir, home,
      job: { lineageRootId: 'ob_parent' },
      session,
      callIpc: async (method, payload) => {
        expect(method).toBe('maintenance.lockOwnership');
        expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(512);
        expect(payload.paths.every((path) => quiesceParentLockCandidates({ home, dataDir }).includes(path))).toBe(true);
        lockOwnershipCalls += 1;
        return { v: 1, ownedByParent: payload.paths.map(() => false) };
      },
      timeoutMs: 2000,
      pollIntervalMs: 20,
      rotationFault: (phase) => { phases.push(phase); },
    });
    expect(lockOwnershipCalls).toBeGreaterThanOrEqual(1);
    expect(outcome).toMatchObject({
      status: 'done',
      lineageRootId: 'ob_parent',
      parentId: 'ob_parent',
      childId: 'ob_child',
      requestId: 'req_child',
      generation: 1,
    });
    expect(phases).toEqual(expect.arrayContaining([
      'parent-renamed', 'replaced-written', 'child-written', 'intent-cleared',
    ]));
    const replaced = JSON.parse(await readFile(join(outboxRoot, 'replaced', 'ob_parent.json'), 'utf8'));
    expect(replaced.state).toBe('replaced');
    expect(replaced.replacedBy).toBe('ob_child');
    expect(replaced.rotationIntent).toBeUndefined();
    const child = JSON.parse(await readFile(join(outboxRoot, 'ob_child.json'), 'utf8'));
    expect(child).toMatchObject({
      id: 'ob_child', requestId: 'req_child', parentId: 'ob_parent',
      lineageRootId: 'ob_parent', state: 'active',
    });
    await expect(stat(join(outboxRoot, 'ob_parent.json'))).rejects.toThrow();
  }, 15000);

  it('long temp-home chunked lockOwnership keeps each payload <=512B and excludes all owned parent locks', async () => {
    const base = await tempDir();
    const home = join(base, 'very-long-home-' + 'x'.repeat(70));
    const dataDir = join(home, 'memory-runtime');
    const candidates = quiesceParentLockCandidates({ home, dataDir });
    const calls = [];
    const result = await resolveQuiesceHostLockPaths({
      home, dataDir, session,
      callIpc: async (_method, payload) => {
        calls.push(payload);
        expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(512);
        return { v: 1, ownedByParent: payload.paths.map(() => true) };
      },
    });
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const sent = calls.flatMap((payload) => payload.paths).sort();
    expect(sent).toEqual([...candidates].sort());
    expect(result).toEqual([]);
  });

  it('real daemon/runtime-start/daemon locks owned=true via fenced lockOwnership; mismatched/dead/unknown false', async () => {
    const { home, dataDir } = await tempDirs();
    const supervisor = new ReconcileSupervisor({
      home, dataDir, getApp: () => null, capability: null, sidecarSupervisor: null,
      tickIntervalMs: 60_000, heartbeatTimeoutMs: 5000,
      env: { ...process.env, MEBULAR_RECONCILE_TICK_MS: '60000', MEBULAR_RECONCILE_HEARTBEAT_MS: '120' },
    });
    cleanups.push(() => supervisor.dispose());
    await supervisor.start();
    const lock = await waitFor(async () => {
      const cur = await readMaintenanceLock(dataDir);
      return cur && cur.pid === supervisor.childPid ? cur : null;
    }, 10000);
    const serveLock = await acquireLock(home, join(home, 'store.jsonl'));
    cleanups.push(() => serveLock.release());
    const runtimeStart = await tryAcquireRuntimeStartLock({ root: join(home, 'runtime'), home });
    expect(runtimeStart.acquired).toBe(true);
    cleanups.push(() => runtimeStart.release());
    // daemon.lock may be legacy {pid, startedAt} without processStartTime: parser falls back to startedAt.
    const daemonLockPath = join(dataDir, 'daemon.lock');
    await writeFile(daemonLockPath, JSON.stringify({
      pid: process.pid, startedAt: new Date(processStartTimeOf(process.pid)).toISOString(),
      storagePath: join(home, 'store.jsonl'),
    }), { mode: 0o600 });
    const lockSession = {
      ownerToken: lock.ownerToken, epoch: lock.epoch, sessionId: lock.sessionId,
      pid: lock.pid, processStartTime: lock.processStartTime,
      workerTokenHash: lock.workerTokenHash,
    };
    const callIpc = (method, payload) => supervisor.handleRequest(
      method, payload, supervisor.child, supervisor.workerToken,
    );
    const retained = await resolveQuiesceHostLockPaths({ home, dataDir, session: lockSession, callIpc });
    expect(retained).toEqual([]);
    // Mismatched start time / unknown path remain false (retained blockers).
    await writeFile(daemonLockPath, JSON.stringify({
      pid: process.pid, startedAt: new Date(Date.now() - 3600_000).toISOString(),
    }), { mode: 0o600 });
    const mismatch = await resolveQuiesceHostLockPaths({ home, dataDir, session: lockSession, callIpc });
    expect(mismatch).toContain(daemonLockPath);
    expect(mismatch).not.toContain(join(home, 'lock'));
    const unknownPayload = {
      v: 1, requestId: 'lock_test_unknown', paths: [join(home, 'unknown.lock')],
      ownerToken: lock.ownerToken, epoch: lock.epoch,
      workerSession: lock.sessionId, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
      fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
    };
    const unknown = await callIpc('maintenance.lockOwnership', unknownPayload);
    expect(unknown).toEqual({ v: 1, ownedByParent: [false] });
  }, 25000);

  it('intent-cleared crash (arm residual, parent replacedBy no intent) recovers: verify pair, remove arm, done', async () => {
    const dir = await tempDir();
    const home = join(dir, 'home');
    const dataDir = join(home, 'memory-runtime');
    const now = Date.now();
    const { outboxRoot, intent } = await writeAcceptedParent(dataDir, { now });
    const evidenceHash = rotationRecoveryEvidenceHash(intent, 'ob_parent', 'ob_parent');
    await expect(runQuiesceJob({
      dataDir, home, job: { lineageRootId: 'ob_parent', evidenceHash }, session,
      callIpc: async (_method, payload) => ({ v: 1, ownedByParent: payload.paths.map(() => true) }),
      timeoutMs: 2000, pollIntervalMs: 20,
      rotationFault: (phase) => { if (phase === 'intent-cleared') throw new Error('SIGKILL:intent-cleared'); },
    })).rejects.toThrow('SIGKILL:intent-cleared');
    const replaced = JSON.parse(await readFile(join(outboxRoot, 'replaced', 'ob_parent.json'), 'utf8'));
    expect(replaced.rotationIntent).toBeUndefined();
    expect(replaced.replacedBy).toBe('ob_child');
    const armPath = join(outboxRoot, 'rotation.armed');
    await expect(stat(armPath)).resolves.toBeTruthy();
    const recovered = await runQuiesceJob({
      dataDir, home, job: { lineageRootId: 'ob_parent', evidenceHash }, session,
      callIpc: async (_method, payload) => ({ v: 1, ownedByParent: payload.paths.map(() => true) }),
      timeoutMs: 2000, pollIntervalMs: 20,
    });
    expect(recovered).toMatchObject({ status: 'done', parentId: 'ob_parent', childId: 'ob_child' });
    await expect(stat(armPath)).rejects.toThrow();
    expect(JSON.parse(await readFile(join(outboxRoot, 'ob_child.json'), 'utf8'))).toMatchObject({
      id: 'ob_child', parentId: 'ob_parent', state: 'active',
    });
  }, 15000);

  it('completed-pair recovery arm deletion EACCES/residue returns retry verification, never done; clear then done', async () => {
    const dir = await tempDir();
    const home = join(dir, 'home');
    const dataDir = join(home, 'memory-runtime');
    const now = Date.now();
    const { outboxRoot, intent } = await writeAcceptedParent(dataDir, { now });
    const evidenceHash = rotationRecoveryEvidenceHash(intent, 'ob_parent', 'ob_parent');
    await expect(runQuiesceJob({
      dataDir, home, job: { lineageRootId: 'ob_parent', evidenceHash }, session,
      callIpc: async (_m, payload) => ({ v: 1, ownedByParent: payload.paths.map(() => true) }),
      timeoutMs: 2000, pollIntervalMs: 20,
      rotationFault: (phase) => { if (phase === 'intent-cleared') throw new Error('SIGKILL:intent-cleared'); },
    })).rejects.toThrow('SIGKILL:intent-cleared');
    const armPath = join(outboxRoot, 'rotation.armed');
    await rm(armPath, { force: true });
    await mkdir(join(armPath, 'residual'), { recursive: true });
    await writeFile(join(armPath, 'residual', 'xjunk'), '{corrupt-arm', { mode: 0o600 });
    const blocked = await runQuiesceJob({
      dataDir, home, job: { lineageRootId: 'ob_parent', evidenceHash }, session,
      callIpc: async (_m, payload) => ({ v: 1, ownedByParent: payload.paths.map(() => true) }),
      timeoutMs: 2000, pollIntervalMs: 20,
    });
    expect(blocked).toMatchObject({ status: 'retry', code: 'rotation_verify_failed', retryable: true });
    await expect(stat(armPath)).resolves.toBeTruthy();
    await rm(armPath, { recursive: true, force: true });
    const cleared = await runQuiesceJob({
      dataDir, home, job: { lineageRootId: 'ob_parent', evidenceHash }, session,
      callIpc: async (_m, payload) => ({ v: 1, ownedByParent: payload.paths.map(() => true) }),
      timeoutMs: 2000, pollIntervalMs: 20,
    });
    expect(cleared).toMatchObject({ status: 'done', parentId: 'ob_parent', childId: 'ob_child' });
    await expect(stat(armPath)).rejects.toThrow();
  }, 15000);

  it('completed-pair recovery rejects tampered child requestId/body against job evidenceHash', async () => {
    const dir = await tempDir();
    const home = join(dir, 'home');
    const dataDir = join(home, 'memory-runtime');
    const now = Date.now();
    const { outboxRoot, intent } = await writeAcceptedParent(dataDir, { now });
    const evidenceHash = rotationRecoveryEvidenceHash(intent, 'ob_parent', 'ob_parent');
    await expect(runQuiesceJob({
      dataDir, home, job: { lineageRootId: 'ob_parent', evidenceHash }, session,
      callIpc: async (_m, payload) => ({ v: 1, ownedByParent: payload.paths.map(() => true) }),
      timeoutMs: 2000, pollIntervalMs: 20,
      rotationFault: (phase) => { if (phase === 'intent-cleared') throw new Error('SIGKILL:intent-cleared'); },
    })).rejects.toThrow('SIGKILL:intent-cleared');
    const childPath = join(outboxRoot, 'ob_child.json');
    const child = JSON.parse(await readFile(childPath, 'utf8'));
    child.requestId = 'req_tampered';
    child.body = { items: [{ tampered: true }] };
    await writeFile(childPath, JSON.stringify(child), { mode: 0o600 });
    const tampered = await runQuiesceJob({
      dataDir, home, job: { lineageRootId: 'ob_parent', evidenceHash }, session,
      callIpc: async (_m, payload) => ({ v: 1, ownedByParent: payload.paths.map(() => true) }),
      timeoutMs: 2000, pollIntervalMs: 20,
    });
    expect(tampered).toMatchObject({ status: 'retry', code: 'rotation_verify_failed', retryable: true });
  }, 15000);

  it('classifier existing old legacy job with live lease defers without advancing cursor; no new job/upgrade', async () => {
    const dir = await tempDir();
    const home = join(dir, 'home');
    const dataDir = join(home, 'memory-runtime');
    const now = Date.now();
    const { intent } = await writeAcceptedParent(dataDir, { now });
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const evidenceHash = rotationRecoveryEvidenceHash(intent, 'ob_parent', 'ob_parent');
    const created = await store.createOrGetJob({
      kind: 'legacy_outbox', scopeHash: null, lineageRootId: 'ob_parent',
      conflictId: null, evidenceHash, options: { pageSize: 100 },
    });
    await store.leaseJob({
      jobId: created.job.jobId, owner: 'other', ownerToken: 'o_live',
      pid: process.pid, processStartTime: session.processStartTime, now, leaseMs: 60_000,
    });
    const result = await classifyQuiescePage({
      dataDir, store, cursor: null, pageSize: 50, now: () => now,
      deadlineAt: now + 1000, allowNewJobs: true,
    });
    expect(result).toMatchObject({
      paused: true, processed: 0, created: [], upgraded: [],
      cursor: { area: 'active', afterEntry: null },
    });
    const jobs = await store.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].options.quiesceWindow).toBeUndefined();
  });
});
