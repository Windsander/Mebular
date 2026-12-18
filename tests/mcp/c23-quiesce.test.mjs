// C2.3 quiesce runner + lockOwnership filtering + classifier live-lease defer.

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm, mkdir, writeFile, readFile, stat } from 'node:fs/promises';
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
    const filtered = await resolveQuiesceHostLockPaths({
      home, dataDir, session,
      callIpc: async () => ({ v: 1, ownedByParent: [true, false, true] }),
      dataDirReaderLocks: [
        join(dataDir, 'old-reader-1.lock'),
        join(dataDir, 'start.lock'),
        join(dataDir, 'reconcile', 'maintenance.lock'),
      ],
    });
    expect(filtered).toContain(candidates[1]);
    expect(filtered).not.toContain(candidates[0]);
    expect(filtered).not.toContain(candidates[2]);
    expect(filtered).toContain(join(dataDir, 'old-reader-1.lock'));
    expect(filtered.some((path) => path.endsWith('start.lock') && !path.endsWith(candidates[0]))).toBe(false);
    expect(filtered.some((path) => path.includes('reconcile/maintenance.lock'))).toBe(false);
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
        expect(payload.paths).toEqual(quiesceParentLockCandidates({ home, dataDir }));
        lockOwnershipCalls += 1;
        return { v: 1, ownedByParent: payload.paths.map(() => false) };
      },
      timeoutMs: 2000,
      pollIntervalMs: 20,
      rotationFault: (phase) => { phases.push(phase); },
    });
    expect(lockOwnershipCalls).toBe(1);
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
