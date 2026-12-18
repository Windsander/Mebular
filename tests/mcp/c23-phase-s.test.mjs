// C2.3 Phase S contracts: pending-marker repair with canonical dedupe/job recreation,
// bounded pending-marker-repair cap (store_full), and archiveBackpressure active pause +
// resolved_marker partial cleanup.

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReconcileJobStore, jobDedupeKey, jobIdOf, readConflictMarker } from '../../packages/mcp/src/reconcile-jobs.mjs';
import { buildFactConflictMarker } from '../../packages/mcp/src/fact-conflict-contract.mjs';
import { factConflictIdFor, factConflictKeyHash } from '../../packages/mcp/src/fact-resolve.mjs';
import { runFactConflictScanPhase } from '../../packages/mcp/src/reconcile-fact-phase-s.mjs';
import {
  recordPendingMarkerRepair,
  loadConflictScanCursor,
  loadPendingMarkerRepair,
} from '../../packages/mcp/src/reconcile-c23-state.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDir(prefix = 'c23-phase-s-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const KEY = factConflictKeyHash('default', 'team', 'timezone');
const SIDES = ['01ARZ3NDEKTSV4RRFFQ69G5FAV', '01BX5ZZKBKACTAV9WEVGEMMVRZ'];
const CID = factConflictIdFor(KEY, SIDES);
const HEX = 'c'.repeat(64);

const session = {
  ownerToken: 'owner', epoch: 1, sessionId: 'rws_test', pid: process.pid,
  processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
  workerTokenHash: 'd'.repeat(64),
};

function activeItem({ keyHash = KEY, conflictId = CID, evidenceHash = HEX } = {}) {
  return {
    kind: 'active',
    itemCursor: { keyHash, conflictId, scopeHash: keyHash },
    keyHash, conflictId, scopeHash: keyHash, lineageRootId: null,
    evidenceHash, sideCount: 2, truncated: false,
    markerState: 'reconcile_pending', action: 'mark_conflict_terminal',
  };
}

async function setupPendingDone({ dataDir, now, keyHash = KEY, conflictId = CID, evidenceHash = HEX }) {
  const store = new ReconcileJobStore({ dataDir, now: () => now });
  await store.init();
  const dedupe = jobDedupeKey({
    kind: 'fact_conflict', scopeHash: keyHash, lineageRootId: null,
    conflictId, evidenceHash,
  });
  const created = await store.createOrGetJob({
    kind: 'fact_conflict', scopeHash: keyHash, lineageRootId: null,
    conflictId, evidenceHash, reopenCondition: 'evidence_changed',
  });
  expect(created.job.jobId).toBe(jobIdOf(dedupe));
  const lease = await store.leaseJob({
    jobId: created.job.jobId, owner: 'test', ownerToken: session.ownerToken,
    pid: session.pid, processStartTime: session.processStartTime, now,
  });
  const marker = buildFactConflictMarker({
    conflictId, keyHash, jobId: created.job.jobId, sideIds: SIDES,
    state: 'reconcile_pending', reason: 'fact_conflict', createdAt: now, updatedAt: now,
  });
  await store.writeConflict({ ...marker, now });
  await store.finishJob({
    jobId: created.job.jobId, ownerToken: session.ownerToken, fencingToken: lease.fencingToken,
    status: 'done', outcome: 'completed', result: { outcome: 'settled', reason: 'conflict_marker_pending' },
    now,
  });
  return { store, jobId: created.job.jobId, marker };
}

function activeResponse(item, { hasMore = true, streamDone = false } = {}) {
  return {
    v: 1, available: true, stale: false, stream: 'active', epoch: 7,
    items: item ? [item] : [], nextAfter: item?.itemCursor ?? null,
    hasMore: item ? hasMore : false, streamDone: item ? streamDone : true,
    pagePartial: false, warningCodes: [],
  };
}

describe('C2.3 Phase S repair / backpressure', () => {
  it('pending marker + terminal done + no open job -> canonical repair job recreated with same jobId under bounded repair cap', async () => {
    const dataDir = await tempDir();
    const now = 200_000;
    const { store, jobId } = await setupPendingDone({ dataDir, now });
    expect((await store.readJob(jobId)).status).toBe('done');
    const summary = await runFactConflictScanPhase({
      store, dataDir, session,
      callIpc: async (method, payload) => {
        expect(method).toBe('capability.conflictScan');
        expect(payload.stream).toBe('active');
        return activeResponse(activeItem());
      },
      now: () => now,
      deadlineAt: now + 5000,
      archiveBackpressure: false,
    });
    expect(summary).toMatchObject({ stream: 'active', items: 1, created: 1, cancelled: 0, warnings: [] });
    const job = await store.readJob(jobId);
    expect(job).toMatchObject({
      kind: 'fact_conflict', conflictId: CID, scopeHash: KEY, evidenceHash: HEX,
      status: 'pending', attempts: 0, lineageRootId: null,
    });
    expect(job.options).toMatchObject({ allowPlanner: true, plannerPolicyVersion: 1 });
    const repair = await loadPendingMarkerRepair(dataDir, now);
    expect(repair.entries).toHaveLength(1);
    expect(repair.entries[0].ts).toHaveLength(1);
    // marker remains pending; Phase J resolver later converges
    expect((await readConflictMarker(dataDir, CID)).state).toBe('reconcile_pending');
    const cursor = await loadConflictScanCursor(dataDir);
    expect(cursor.active.after).toEqual(activeItem().itemCursor);
    expect(cursor.active.epoch).toBe(7);
  });

  it('repair store full (8 unexpired keys) rejects new repair key with warning and does not recreate job', async () => {
    const dataDir = await tempDir();
    const now = 300_000;
    for (let i = 0; i < 8; i += 1) {
      const res = await recordPendingMarkerRepair(dataDir, {
        jobId: `rj_${String(i).padStart(32, 'a')}`,
        conflictId: `cf_${String(i).padStart(32, 'b')}`,
        scopeHash: 'a'.repeat(64),
        evidenceHash: String(i).padStart(64, 'c'),
      }, now);
      expect(res.allowed).toBe(true);
    }
    const { store, jobId } = await setupPendingDone({ dataDir, now });
    const summary = await runFactConflictScanPhase({
      store, dataDir, session,
      callIpc: async () => activeResponse(activeItem()),
      now: () => now,
      deadlineAt: now + 5000,
      archiveBackpressure: false,
    });
    expect(summary.warnings).toContain('pending_marker_repair_store_full');
    expect(summary.created).toBe(0);
    expect(summary.items).toBe(1);
    expect((await store.readJob(jobId)).status).toBe('done');
    expect((await loadPendingMarkerRepair(dataDir, now)).entries).toHaveLength(8);
    const cursor = await loadConflictScanCursor(dataDir);
    expect(cursor.active.after).toEqual(activeItem().itemCursor);
  });

  it('archiveBackpressure pauses active new jobs but still allows resolved_marker partial cleanup', async () => {
    const dataDir = await tempDir();
    const now = 400_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const markerPath = join(dataDir, 'outbox', 'reconcile', 'terminal-archive-full.json');
    await mkdir(join(dataDir, 'outbox', 'reconcile'), { recursive: true });
    await writeFile(markerPath, JSON.stringify({ version: 1, kind: 'terminal_archive_full', files: 1000, bytes: 1, at: now }), { mode: 0o600 });

    // Another pending marker eligible for partial cleanup on resolved stream.
    const otherKey = factConflictKeyHash('default', 'team', 'locale');
    const otherCid = factConflictIdFor(otherKey, SIDES);
    const pending = buildFactConflictMarker({
      conflictId: otherCid, keyHash: otherKey, jobId: null, sideIds: SIDES,
      state: 'reconcile_pending', reason: 'fact_conflict', createdAt: now - 10, updatedAt: now - 10,
    });
    await store.writeConflict({ ...pending, now: now - 10 });

    const seenStreams = [];
    const summary = await runFactConflictScanPhase({
      store, dataDir, session,
      callIpc: async (method, payload) => {
        seenStreams.push(payload.stream);
        expect(payload.stream).toBe('resolved_marker');
        return {
          v: 1, available: true, stale: false, stream: 'resolved_marker', epoch: 7,
          items: [{
            kind: 'resolved_marker',
            itemCursor: { conflictId: otherCid },
            conflictId: otherCid,
          }],
          nextAfter: { conflictId: otherCid }, hasMore: false, streamDone: true,
          pagePartial: false, warningCodes: [],
        };
      },
      now: () => now,
      deadlineAt: now + 5000,
      archiveBackpressure: true,
    });
    expect(seenStreams).toEqual(['resolved_marker']);
    expect(summary).toMatchObject({
      stream: 'resolved_marker', backpressure: true, updatedMarkers: 1, items: 1,
    });
    const updated = await readConflictMarker(dataDir, otherCid);
    expect(updated).toMatchObject({
      state: 'conflict_terminal', reason: 'conflict_resolved', jobId: null,
      conflictId: otherCid, keyHash: otherKey, createdAt: now - 10, updatedAt: now,
    });
    // Active canonical job was not created while backpressure stays true.
    const jobs = await store.listJobs();
    expect(jobs.some((job) => job.kind === 'fact_conflict')).toBe(false);
    // Raw terminal archive marker was read-only for Phase S (untouched).
    expect(JSON.parse(await readFile(markerPath, 'utf8')).kind).toBe('terminal_archive_full');
  });
});
