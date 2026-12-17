// C2.1 P1-2/P1-3：真实 SIGKILL 崩溃边界（proof-consumption 迁移/spill、fold/refresh journal/ledger）。
import { describe, it, expect, afterEach } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCapabilityBarrier, barrierPaths } from '../../packages/mcp/src/reconcile-barrier.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { scanAllProofNonceBindings } from '../../packages/mcp/src/reconcile-proof-protocol.mjs';

const BARRIER_URL = new URL('../../packages/mcp/src/reconcile-barrier.mjs', import.meta.url).href;
const cleanups = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c21-proof-crash-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

function sha256(value) { return sha256Hex(String(value)); }
function proofRecord({ scopeHash, holdToken, oldRequestId, attempt = 1, nonce, consumedAt, itemId = 'ob_crash', long = 0 }) {
  const nonceDigest = sha256(nonce);
  const padded = long > 0 && itemId.length < long ? itemId + 'x'.repeat(long - itemId.length) : itemId;
  const location = { area: 'active', itemId: padded };
  const base = {
    v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash, oldRequestId,
    holdToken, attempt, nonce, nonceDigest, outcome: 'not_committed',
    evidenceHash: 'd'.repeat(64), proofMac: 'c'.repeat(64),
    issuedAt: consumedAt - 1000, expiresAt: consumedAt, location, itemId: padded, consumedAt,
  };
  const auditDigest = sha256(canonicalJson(base));
  const record = { ...base, auditDigest };
  const keyHash = sha256(canonicalJson({ v: 1, scopeHash, holdToken, attempt, nonce }));
  return { record, fileName: `${keyHash}.json`, keyHash };
}

async function writeProofFile(dataDir, tier, input) {
  const info = proofRecord(input);
  const dir = join(dataDir, 'reconcile', 'proof-consumption', tier);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeJsonDurable(join(dir, info.fileName), info.record);
  const text = JSON.stringify(info.record);
  return { ...info, fileHash: sha256Hex(Buffer.from(text, 'utf8')), fileSize: Buffer.byteLength(text, 'utf8'), path: join(dir, info.fileName) };
}

async function rawJournalRows(dataDir) {
  const db = new DatabaseSync(barrierPaths(dataDir).dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT id, target_namespace, state, prepared_files_json FROM active_migration_journal ORDER BY id').all();
  } finally {
    db.close();
  }
}

async function rawFoldJournalRows(dataDir) {
  const db = new DatabaseSync(barrierPaths(dataDir).dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT fold_id, mode, state FROM fold_journal ORDER BY fold_id').all();
  } finally {
    db.close();
  }
}

function expectCrashTerminated(result) {
  // 超时由测试 timer 强制 SIGKILL 也会满足 signal=SIGKILL/非零 code，必须用崩溃点 sentinel 与 timedOut 排除。
  expect(result.timedOut).toBe(false);
  expect(result.reached).toBe(true);
  if (process.platform === 'win32') {
    // Windows 上 process.kill(pid, 'SIGKILL') 由 TerminateProcess 模拟：要求确实到达崩溃点且
    // 以 SIGKILL 或非零/空 code 终止（不把普通成功退出当成预期崩溃）。
    expect(result.signal === 'SIGKILL' || result.code !== 0).toBe(true);
    return;
  }
  expect(result.signal).toBe('SIGKILL');
  expect(result.code).toBeNull();
}

async function runCrash(dataDir, op, phase, args = {}) {
  const sentinel = join(dataDir, `.crash-reached-${process.pid}-${Date.now()}`);
  const script = `
    const { openCapabilityBarrier } = await import(${JSON.stringify(BARRIER_URL)});
    const dataDir = process.env.C21_CRASH_DATA_DIR;
    const phase = process.env.C21_CRASH_PHASE;
    const op = process.env.C21_CRASH_OP;
    const barrier = await openCapabilityBarrier({ allowUnfenced: true,
      dataDir,
      now: () => Date.now(),
      fault: async (name) => {
        if (name === phase) {
          const { writeFileSync } = await import('node:fs');
          writeFileSync(process.env.C21_CRASH_SENTINEL, '1');
          process.kill(process.pid, 'SIGKILL');
        }
      },
    });
    if (op === 'reconcile') await barrier.reconcileProofConsumption({ now: Date.now() });
    else if (op === 'fold') await barrier.foldProofSpill({ mode: 'fold', now: Date.now() });
    else if (op === 'refresh') await barrier.foldProofSpill({ mode: 'refresh', now: Date.now() });
    await barrier.close();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      C21_CRASH_DATA_DIR: dataDir,
      C21_CRASH_OP: op,
      C21_CRASH_PHASE: phase,
      C21_CRASH_ARGS: JSON.stringify(args),
      C21_CRASH_SENTINEL: sentinel,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  let timedOut = false;
  const result = await new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 15000);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolvePromise({ code, signal, stderr, timedOut }); });
  });
  const reached = await readFile(sentinel, 'utf8').then((text) => text === '1', () => false);
  await rm(sentinel, { force: true }).catch(() => undefined);
  expect(result.stderr).not.toMatch(/Error|SyntaxError/);
  return { ...result, reached };
}

async function spillEntries(count, prefix) {
  return Array.from({ length: count }, (_, i) => ({
    nonceDigest: sha256(`${prefix}-nonce-${i}`),
    attempt: 1,
    outcome: 'not_committed',
    evidenceHash: 'd'.repeat(64),
    auditDigest: sha256(`${prefix}-audit-${i}`),
    consumedAt: Date.now() - 1000 + i,
    scopeHash: sha256(`${prefix}-scope-${i % 2}`),
    holdToken: `hold_${prefix}_${i % 2}`,
  }));
}

describe('C2.1 P1-2 reconcileProofConsumption active_migration_journal SIGKILL 边界', () => {
  it('after-proof-targets-written/prepared → 恢复删除 target 保留 active；after-proof-db-commit/committed → 前滚删 source', async () => {
    for (const [phase, expectedState] of [
      ['after-proof-targets-written', 'prepared'],
      ['after-proof-db-commit', 'committed'],
      ['after-proof-source-removed', 'committed'],
    ]) {
      const dataDir = await tempDir();
      const boot = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
      await boot.close();
      const file = await writeProofFile(dataDir, 'active', {
        scopeHash: 'a'.repeat(64), holdToken: `hold_${phase}`, oldRequestId: `key_${phase}`,
        nonce: randomBytes(16).toString('hex'), consumedAt: Date.now(),
      });
      const crash = await runCrash(dataDir, 'reconcile', phase);
      expectCrashTerminated(crash);
      const rows = await rawJournalRows(dataDir);
      expect(rows).toHaveLength(1);
      expect(rows[0].state).toBe(expectedState);
      expect(rows[0].target_namespace).toBe('history');
      expect(rows[0].prepared_files_json).not.toContain(dataDir);
      const histPath = join(dataDir, 'reconcile', 'proof-consumption', 'history', file.fileName);
      expect((await readFile(histPath)).length).toBe(file.fileSize);
      if (phase === 'after-proof-targets-written') {
        await expect(stat(file.path)).resolves.toBeTruthy();
      } else if (phase === 'after-proof-db-commit') {
        await expect(stat(file.path)).resolves.toBeTruthy(); // crash before source rm
      } else {
        await expect(stat(file.path)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
      expect(reopened.isHealthy()).toBe(true);
      const status = await reopened.status();
      expect(status.db.proofConsumption.historyRows).toBe(1);
      expect(status.db.proofConsumption.activeCurrentRows).toBe(0);
      expect(status.db.proofNonceDigest.rows).toBe(1);
      expect(status.activeMigrationJournal.rows).toBe(0);
      await expect(stat(histPath)).resolves.toBeTruthy();
      await expect(stat(file.path)).rejects.toMatchObject({ code: 'ENOENT' });
      await reopened.close();
    }
  }, 45000);

  it('spill 溢出 SIGKILL：journal prepared 记录 spill target hash；恢复清理未提交 spill 段且 active 保留，重试后唯一 spill 段', async () => {
    const dataDir = await tempDir();
    const boot = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    await boot.close();
    const now = Date.now();
    // 填满 history 4MiB 配额（70 个 ~70KiB 真实 proof 文件），使 active 文件只能 spill。
    for (let i = 0; i < 70; i += 1) {
      await writeProofFile(dataDir, 'history', {
        scopeHash: sha256(`hist-scope-${i}`), holdToken: `hold_hist_${i}`, oldRequestId: `key_hist_${i}`,
        nonce: randomBytes(16).toString('hex'), consumedAt: now - 60_000, itemId: `ob_hist_${i}`, long: 34000,
      });
    }
    const activeFile = await writeProofFile(dataDir, 'active', {
      scopeHash: 'f'.repeat(64), holdToken: 'hold_spill', oldRequestId: 'key_spill',
      nonce: randomBytes(16).toString('hex'), consumedAt: now,
    });
    const crash = await runCrash(dataDir, 'reconcile', 'after-proof-targets-written');
    expectCrashTerminated(crash);
    const rows = await rawJournalRows(dataDir);
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('prepared');
    expect(rows[0].target_namespace).toBe('spill');
    expect(rows[0].prepared_files_json).not.toContain(dataDir);
    const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
    expect((await readdir(spillDir)).filter((n) => /^\d{8}\.json$/.test(n))).toHaveLength(1);
    await expect(stat(activeFile.path)).resolves.toBeTruthy();
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(reopened.isHealthy()).toBe(true);
    const status = await reopened.status();
    expect(status.activeMigrationJournal.rows).toBe(0);
    expect(status.db.proofConsumption.historyRows).toBe(70);
    expect(status.db.proofConsumption.activeCurrentRows).toBe(0);
    expect(status.spill.segments).toBe(1);
    expect((await reopened.listSpillSegments())).toHaveLength(1);
    await expect(stat(activeFile.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await reopened.close();
  }, 60000);
});

describe('C2.1 P1-3 fold/refresh SIGKILL journal 恢复（staging/prepared → ledger 提交 → tail publish）', () => {
  async function setupSpill(dataDir) {
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    const entries = await spillEntries(3, 'fold');
    await barrier.appendSpillEntries(entries, { now: Date.now() });
    await barrier.close();
    return entries;
  }

  it('fold after-fold-staging-written 回滚 staging，canonical buckets/ledger 不变；重跑 fold 成功', async () => {
    const dataDir = await tempDir();
    await setupSpill(dataDir);
    const crash = await runCrash(dataDir, 'fold', 'after-fold-staging-written');
    expectCrashTerminated(crash);
    expect(await rawFoldJournalRows(dataDir)).toMatchObject([{ mode: 'fold', state: 'prepared' }]);
    const stagedLedger = JSON.parse(await readFile(join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'ledger.json'), 'utf8').catch(() => 'null'));
    expect(stagedLedger?.lastFoldCommit ?? null).toBeNull();
    expect(stagedLedger?.entryCount ?? 0).toBe(0);
    const bucketsDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'buckets');
    expect(await readdir(bucketsDir).catch(() => [])).toHaveLength(0);
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(reopened.isHealthy()).toBe(true);
    expect(await rawFoldJournalRows(dataDir)).toHaveLength(0);
    expect(await reopened.listSpillSegments()).toHaveLength(1);
    const folded = await reopened.foldProofSpill({ mode: 'fold', now: Date.now() });
    expect(folded.folded).toBe(3);
    expect((await reopened.readFoldedLedger()).ledger.entryCount).toBe(3);
    await reopened.close();
  }, 30000);

  it.each(['after-fold-ledger-write', 'after-fold-journal-committed'])('fold %s 恢复按 ledger commit marker 完成 tail publish 且源 spill 归 aborted', async (phase) => {
    const dataDir = await tempDir();
    await setupSpill(dataDir);
    const crash = await runCrash(dataDir, 'fold', phase);
    expectCrashTerminated(crash);
    const beforeRows = await rawFoldJournalRows(dataDir);
    expect(beforeRows).toHaveLength(1);
    expect(beforeRows[0].mode).toBe('fold');
    // 崩溃时 canonical buckets 尚未发布，ledger 已提交。
    const bucketsDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'buckets');
    expect(await readdir(bucketsDir).catch(() => [])).toHaveLength(0);
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(reopened.isHealthy()).toBe(true);
    const found = await reopened.readFoldedLedger();
    expect(found.ledger.lastFoldCommit).toMatchObject({ mode: 'fold', targetEntryCount: 3 });
    const buckets = await readdir(bucketsDir);
    expect(buckets.length).toBeGreaterThanOrEqual(1);
    expect(await reopened.listSpillSegments()).toHaveLength(0);
    const aborted = await readdir(join(dataDir, 'reconcile', 'proof-compacted', 'spill', '.aborted'));
    expect(aborted).toHaveLength(1);
    expect(await rawFoldJournalRows(dataDir)).toHaveLength(0);
    await reopened.close();
  }, 30000);

  async function setupRefresh(dataDir) {
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    const first = await spillEntries(3, 'refresh');
    await barrier.appendSpillEntries(first, { now: Date.now() });
    const folded = await barrier.foldProofSpill({ mode: 'fold', now: Date.now() });
    const found = await barrier.readFoldedLedger();
    const ringEntry = found.ledger.foldCommitRing[found.ledger.foldCommitRing.length - 1];
    const second = await spillEntries(2, 'refresh2');
    const refs = await barrier.appendSpillEntries(second, {
      now: Date.now(),
      foldedWatermark: {
        foldId: ringEntry.foldId, rootHash: ringEntry.rootHash, foldSeq: ringEntry.foldSeq,
        watermark: ringEntry.watermark, entryCount: ringEntry.entryCount,
      },
    });
    const beforeLedger = JSON.stringify(found.ledger);
    await barrier.close();
    return { folded, ringEntry, second, refs, beforeLedger };
  }

  it('refresh after-fold-refresh-prepared 回滚 prepared replacement，source spill/ledger 不变；重跑 refresh 成功', async () => {
    const dataDir = await tempDir();
    const setup = await setupRefresh(dataDir);
    const crash = await runCrash(dataDir, 'refresh', 'after-fold-refresh-prepared');
    expectCrashTerminated(crash);
    expect(await rawFoldJournalRows(dataDir)).toMatchObject([{ mode: 'refresh', state: 'prepared' }]);
    const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
    const liveBefore = (await readdir(spillDir)).filter((n) => /^\d{8}\.json$/.test(n));
    expect(liveBefore).toHaveLength(1);
    const preparedDir = join(spillDir, '.prepared', (await rawFoldJournalRows(dataDir))[0].fold_id);
    expect((await readdir(preparedDir)).length).toBeGreaterThanOrEqual(1);
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(reopened.isHealthy()).toBe(true);
    expect(await rawFoldJournalRows(dataDir)).toHaveLength(0);
    expect((await readdir(preparedDir).catch(() => [])).length).toBe(0);
    const found = JSON.parse(await readFile(join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'ledger.json'), 'utf8'));
    expect(found.lastRefreshCommit).toBeNull();
    const liveAfter = (await readdir(spillDir)).filter((n) => /^\d{8}\.json$/.test(n));
    expect(liveAfter).toEqual(liveBefore);
    const refreshed = await reopened.foldProofSpill({ mode: 'refresh', now: Date.now() });
    expect(refreshed.refresh).toBe(true);
    const ledger = (await reopened.readFoldedLedger()).ledger;
    expect(ledger.lastRefreshCommit.refreshId).toBe(refreshed.refreshId);
    const liveFinal = await reopened.listSpillSegments();
    expect(liveFinal).toHaveLength(1);
    expect(liveFinal[0].sealed.foldedWatermark).toBeNull();
    expect(liveFinal[0].entries.map((e) => e.nonceDigest).sort()).toEqual(setup.second.map((e) => e.nonceDigest).sort());
    await reopened.close();
  }, 30000);

  it('refresh after-fold-ledger-write 恢复完成 replacement spill 发布 + source 移 aborted，无 duplicate/残留 prepared', async () => {
    const dataDir = await tempDir();
    const setup = await setupRefresh(dataDir);
    const crash = await runCrash(dataDir, 'refresh', 'after-fold-ledger-write');
    expectCrashTerminated(crash);
    const rows = await rawFoldJournalRows(dataDir);
    expect(rows).toHaveLength(1);
    expect(rows[0].mode).toBe('refresh');
    const journalFoldId = rows[0].fold_id;
    const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
    // 崩溃时 replacement 仍在 .prepared，source 仍在 live。
    const liveBefore = (await readdir(spillDir)).filter((n) => /^\d{8}\.json$/.test(n));
    expect(liveBefore).toHaveLength(1);
    const preparedDir = join(spillDir, '.prepared', rows[0].fold_id);
    expect((await readdir(preparedDir)).length).toBeGreaterThanOrEqual(1);
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(reopened.isHealthy()).toBe(true);
    const ledger = (await reopened.readFoldedLedger()).ledger;
    expect(ledger.lastRefreshCommit).toMatchObject({ refreshId: journalFoldId });
    const liveFinal = await reopened.listSpillSegments();
    expect(liveFinal).toHaveLength(1);
    expect(liveFinal[0].sealed.foldedWatermark).toBeNull();
    expect(liveFinal[0].entries.map((e) => e.nonceDigest).sort()).toEqual(setup.second.map((e) => e.nonceDigest).sort());
    expect((await readdir(join(spillDir, '.aborted'))).some((n) => n.startsWith('00000001.'))).toBe(true);
    await expect(stat(preparedDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await rawFoldJournalRows(dataDir)).toHaveLength(0);
    await reopened.close();
  }, 30000);
  it.each([
    'after-fold-prepared-promoted',
    'after-fold-prepared-cleaned',
    'after-fold-source-moved',
    'after-fold-staging-cleaned',
  ])('refresh finalize 中途崩溃 %s -> 重开幂等完成，无 ghost ledger/缺 replacement/残留 prepared', async (phase) => {
    const dataDir = await tempDir();
    const setup = await setupRefresh(dataDir);
    const crash = await runCrash(dataDir, 'refresh', phase);
    expectCrashTerminated(crash);
    const rows = await rawFoldJournalRows(dataDir);
    expect(rows).toHaveLength(1);
    expect(rows[0].mode).toBe('refresh');
    const journalFoldId = rows[0].fold_id;
    const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
    const preparedDir = join(spillDir, '.prepared', journalFoldId);
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    cleanups.push(() => reopened.close());
    expect(reopened.isHealthy()).toBe(true);
    const found = await reopened.readFoldedLedger();
    expect(found.ledger.lastRefreshCommit).toMatchObject({ refreshId: journalFoldId });
    expect(found.ledger.lastRefreshCommit.replacementSegments.length).toBeGreaterThanOrEqual(1);
    expect(await rawFoldJournalRows(dataDir)).toHaveLength(0);
    await expect(stat(preparedDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const live = await reopened.listSpillSegments();
    expect(live).toHaveLength(1);
    expect(live[0].entries.map((e) => e.nonceDigest).sort())
      .toEqual(setup.second.map((e) => e.nonceDigest).sort());
    for (const ref of found.ledger.lastRefreshCommit.replacementSegments) {
      await expect(stat(join(spillDir, `${String(ref.segmentSeq).padStart(8, '0')}.json`))).resolves.toBeTruthy();
    }
    const aborted = (await readdir(join(spillDir, '.aborted'))).filter((name) => /^\d{8}\.\w+\.json$/.test(name));
    expect(aborted.length).toBeGreaterThanOrEqual(1);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
    await reopened.close();
  }, 30000);

  it('P1：committed fold tail fail-closed（staging bucket 损坏）保留 fold_journal/source，不删 journal/不发布', async () => {
    const dataDir = await tempDir();
    const setup = await setupSpill(dataDir);
    void setup;
    const crash = await runCrash(dataDir, 'fold', 'after-fold-ledger-write');
    expectCrashTerminated(crash);
    const rowsBefore = await rawFoldJournalRows(dataDir);
    expect(rowsBefore).toHaveLength(1);
    const foldId = rowsBefore[0].fold_id;
    const stagingDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', '.staging', foldId);
    const filesBefore = await readdir(stagingDir);
    expect(filesBefore.length).toBeGreaterThanOrEqual(1);
    // 注入损坏 bucket：committed tail 必须 fail-closed，保留 journal 与 live source
    await writeFile(join(stagingDir, 'corrupt-bucket.json'), '{bad-json', { mode: 0o600 });
    const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
    const liveBefore = (await readdir(spillDir)).filter((n) => /^\d{8}\.json$/.test(n));
    expect(liveBefore.length).toBeGreaterThanOrEqual(1);
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(reopened.isHealthy()).toBe(false);
    await reopened.close();
    expect(await rawFoldJournalRows(dataDir)).toHaveLength(1);
    const liveAfter = (await readdir(spillDir)).filter((n) => /^\d{8}\.json$/.test(n));
    expect(liveAfter).toEqual(liveBefore);
    const aborted = await readdir(join(spillDir, '.aborted')).catch(() => []);
    expect(aborted.filter((n) => n.endsWith(`.${foldId}.json`))).toHaveLength(0);
  }, 30000);
});
