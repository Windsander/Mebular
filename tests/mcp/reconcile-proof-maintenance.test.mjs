import { describe, it, expect, afterEach } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import {
  openCapabilityBarrier,
  barrierPaths,
  barrierReleaseIdHash,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { validateCompactedChunk } from '../../packages/mcp/src/reconcile-proof-protocol.mjs';

const cleanups = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c21-proof-maint-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});
async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await predicate();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  }
}

async function writeHistoryProofFile(dataDir, input) {
  const nonce = input.nonce ?? randomBytes(16).toString('hex');
  const nonceDigest = sha256Hex(nonce);
  const location = { area: 'active', itemId: input.itemId ?? 'ob_hist' };
  const base = {
    v: 1,
    kind: 'proof_consumption',
    scopeHash: input.scopeHash,
    oldScopeHash: input.scopeHash,
    oldRequestId: input.oldRequestId,
    holdToken: input.holdToken,
    attempt: 1,
    nonce,
    nonceDigest,
    outcome: 'not_committed',
    evidenceHash: 'd'.repeat(64),
    proofMac: 'c'.repeat(64),
    issuedAt: input.consumedAt - 1000,
    expiresAt: input.consumedAt,
    location,
    itemId: input.itemId ?? 'ob_hist',
    consumedAt: input.consumedAt,
  };
  const auditDigest = sha256Hex(canonicalJson(base));
  const record = { ...base, auditDigest };
  const keyHash = sha256Hex(canonicalJson({
    v: 1, scopeHash: record.scopeHash, holdToken: record.holdToken, attempt: record.attempt, nonce: record.nonce,
  }));
  const fileName = `${keyHash}.json`;
  const dir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeJsonDurable(join(dir, fileName), record);
  return { record, fileName, keyHash };
}

async function writeReleaseAudit(dataDir, barrier, scopeHash, holdToken, oldRequestId, releasedAt) {
  const idHash = barrierReleaseIdHash({
    barrierDbId: barrier.barrierDbId,
    scopeHash,
    oldRequestId,
    holdToken,
    attempt: 1,
  });
  const audit = {
    version: 1,
    kind: 'barrier_release',
    releaseIdHash: idHash,
    barrierDbId: barrier.barrierDbId,
    scopeHash,
    oldRequestId,
    holdToken,
    attempt: 1,
    outcome: 'not_committed',
    phase: 'reintent-prepare',
    evidenceHash: 'd'.repeat(64),
    releaseReason: 'restore_active_retry',
    releaseEvidenceHash: sha256Hex(canonicalJson({})),
    releasedAt,
    barrierGeneration: 1,
  };
  const dir = barrierPaths(dataDir).releasedHistoryDir;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeJsonDurable(join(dir, `${idHash}.json`), audit);
}

describe('C2.1 proofConsumption.* IPC + worker 自动 cleanup/compaction（真实进程/FS/SQLite）', () => {
  it('fork worker 自动经私有 IPC planCleanup/finalizeCleanup 与 planCompaction/finalizeCompaction：quarantine/chunk/plan finalized/行清理', async () => {
    const home = await tempDir();
    const dataDir = join(home, 'memory-runtime');
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    const barrierDbId = barrier.barrierDbId;
    const now = Date.now();
    const scopeCleanup = 'a'.repeat(64);
    const scopeCompact = 'b'.repeat(64);
    const cleanupFile = await writeHistoryProofFile(dataDir, {
      scopeHash: scopeCleanup, oldRequestId: 'key-cleanup', holdToken: 'hold_cleanup',
      consumedAt: now - 38 * 24 * 60 * 60 * 1000, itemId: 'ob_cleanup',
    });
    const compactFile = await writeHistoryProofFile(dataDir, {
      scopeHash: scopeCompact, oldRequestId: 'key-compact', holdToken: 'hold_compact',
      consumedAt: now - 60_000, itemId: 'ob_compact',
    });
    await writeReleaseAudit(dataDir, barrier, scopeCleanup, 'hold_cleanup', 'key-cleanup',
      now - 38 * 24 * 60 * 60 * 1000);
    await barrier.close();

    const supervisor = new ReconcileSupervisor({
      home,
      dataDir,
      getApp: () => null,
      capability: null,
      sidecarSupervisor: null,
      tickIntervalMs: 60_000,
      heartbeatTimeoutMs: 5000,
      env: { ...process.env, MEBULAR_RECONCILE_TICK_MS: '60000', MEBULAR_RECONCILE_HEARTBEAT_MS: '120' },
      now: () => Date.now(),
    });
    cleanups.push(() => supervisor.dispose());
    await supervisor.start();
    // initial tick runs cleanup + compaction; wait for two finalized plan snapshots.
    const finalizedFiles = await waitFor(async () => {
      const names = (await readdir(join(dataDir, 'reconcile', 'cleanup-plans')).catch(() => []))
        .filter((n) => n.endsWith('.finalized.json'));
      const kinds = names.map((n) => n).length;
      if (kinds < 2) return false;
      return names;
    }, 20000);
    expect(finalizedFiles.length).toBe(2);
    // source hot files moved by worker to quarantine; not in history
    await expect(stat(join(dataDir, 'reconcile', 'proof-consumption', 'history', cleanupFile.fileName))).rejects.toThrow();
    await expect(stat(join(dataDir, 'reconcile', 'proof-consumption', 'history', compactFile.fileName))).rejects.toThrow();
    const qDirs = await readdir(join(dataDir, 'reconcile', 'proof-consumption', '.quarantine'));
    expect(qDirs.length).toBe(2);
    const qFiles = [];
    for (const d of qDirs) {
      for (const f of await readdir(join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', d))) {
        qFiles.push(`${d}/${f}`);
      }
    }
    expect(qFiles.some((f) => f.endsWith(cleanupFile.fileName))).toBe(true);
    expect(qFiles.some((f) => f.endsWith(compactFile.fileName))).toBe(true);
    // compacted chunk written and valid
    const chunkDir = join(dataDir, 'reconcile', 'proof-compacted');
    const chunks = (await readdir(chunkDir, { withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith('.json'));
    expect(chunks.length).toBe(1);
    const chunkRecord = JSON.parse(await readFile(join(chunkDir, chunks[0].name), 'utf8'));
    expect(validateCompactedChunk(chunkRecord, chunks[0].name)).toMatchObject({ tier: 'history', chunkSeq: 1 });
    expect(chunkRecord.entries[0].nonceDigest).toBe(compactFile.record.nonceDigest);
    // barrier tables cleaned and plans finalized
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(reopened.isHealthy()).toBe(true);
    const status = await reopened.status();
    expect(status.db.proofConsumption.historyRows).toBe(0);
    expect(status.db.proofNonceDigest.rows).toBe(0);
    expect(status.db.cleanupPlans.rows).toBe(2);
    const plans = await reopened.db.prepare('SELECT cleanup_id, kind, state FROM cleanup_plans ORDER BY kind').all();
    expect(plans).toEqual([
      { cleanup_id: expect.stringMatching(/^cln_/), kind: 'cleanup', state: 'finalized' },
      { cleanup_id: expect.stringMatching(/^cln_/), kind: 'compaction', state: 'finalized' },
    ]);
    expect(status.barrierDbId).toBe(barrierDbId);
    // manifests/snapshots canonical & valid on disk
    const manifestNames = (await readdir(join(dataDir, 'reconcile', 'cleanup-plans'))).filter((n) => n.endsWith('.manifest.json'));
    expect(manifestNames.length).toBe(2);
    for (const name of manifestNames) {
      const raw = await readFile(join(dataDir, 'reconcile', 'cleanup-plans', name), 'utf8');
      expect(raw).toBe(canonicalJson(JSON.parse(raw)));
    }
    await reopened.close();
    await supervisor.dispose();
  }, 30000);
});
