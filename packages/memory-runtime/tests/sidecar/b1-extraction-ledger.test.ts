// B1 PR-3b extraction batch ledger: canonical JSONL chain, write-ahead intents,
// first-terminal-wins, prewrite_rejected, pending retention/TTL, rotation,
// torn-tail quarantine and corrupt/unreadable fail-closed behavior.

import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  EXTRACTION_BATCH_LEDGER_FILE,
  EXTRACTION_BATCH_LEDGER_ROTATE_BYTES,
  EXTRACTION_BATCH_LEDGER_TTL_MS,
  ExtractionBatchLedger,
  ExtractionBatchLedgerError,
} from '../../src/sidecar/extraction-batch-ledger.js';

const dirs: string[] = [];
let now = 1_700_000_000_000;
const HASH = 'a'.repeat(64);

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'b1-batch-ledger-'));
  dirs.push(dir);
  return dir;
}

function newLedger(dir: string, options: { rotateBytes?: number } = {}): ExtractionBatchLedger {
  return new ExtractionBatchLedger({
    dataDir: dir,
    now: () => now,
    ttlMs: EXTRACTION_BATCH_LEDGER_TTL_MS,
    ...(options.rotateBytes !== undefined ? { rotateBytes: options.rotateBytes } : {}),
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    try { chmodSync(join(dir, EXTRACTION_BATCH_LEDGER_FILE), 0o600); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ExtractionBatchLedger WAL', () => {
  it('persists received/staging/ingesting/pending/terminal with canonical chain and 0600/0700 modes', async () => {
    if (process.platform !== 'win32') now = 1_700_000_000_000;
    const dir = tempDir();
    const ledger = newLedger(dir);
    const init = await ledger.init();
    expect(init.ok).toBe(true);
    expect(init.state).toBe('healthy');
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    const batchId = 'b_chain_0001';
    const requestId = 'opc_chain_h';
    expect((await ledger.recordReceived({
      batchId, requestId, mode: 'host', immutableBodyHash: HASH, sourceChunkIds: ['c_' + 'b'.repeat(40)],
    })).appended).toBe(true);
    expect(ledger.getSummary(batchId)?.state).toBe('unknown');
    expect(ledger.getSummary(batchId)?.hasReceived).toBe(true);
    await ledger.recordStaging({ batchId, requestId, mode: 'host', stagingRef: 'stg_1' });
    const ingesting = await ledger.recordIngesting({
      batchId, requestId, mode: 'host', bodyHash: HASH, stagingRef: 'stg_1', outboxRef: null,
    });
    expect(ingesting.appended).toBe(true);
    const terminal = await ledger.recordTerminal({
      batchId, requestId, mode: 'host', outcome: 'completed', recordsCount: 1, detailCount: 1,
    });
    expect(terminal.appended).toBe(true);
    const summary = ledger.getSummary(batchId);
    expect(summary).toMatchObject({
      batchId,
      state: 'terminal',
      terminal: true,
      terminalOutcome: 'completed',
      terminalRequestId: requestId,
    });
    expect(summary?.outcomes.h?.state).toBe('terminal');
    expect(summary?.expiresAt).toBe(now + EXTRACTION_BATCH_LEDGER_TTL_MS);

    const file = join(dir, EXTRACTION_BATCH_LEDGER_FILE);
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toHaveLength(4);
    expect(lines.map((line) => line.seq)).toEqual([1, 2, 3, 4]);
    expect(lines.map((line) => line.event)).toEqual(['received', 'staging', 'ingesting', 'terminal']);
    expect(lines[0].prevHash).toBe('0'.repeat(64));
    for (let index = 1; index < lines.length; index += 1) {
      expect(lines[index].prevHash).toBe(lines[index - 1].checksum);
    }
    expect(JSON.stringify(lines)).not.toContain('chunk text');
  });

  it('first terminal wins and failed normalizes to terminal_failed; prewrite_rejected only first without side effects', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    const batchId = 'b_first_0001';
    const host = 'opc_first_h';
    await ledger.recordReceived({ batchId, requestId: host, mode: 'host', immutableBodyHash: HASH });
    const pre = await ledger.recordPrewriteRejected({ batchId, requestId: host, mode: 'host', reason: 'validation_failed' });
    expect(pre.recorded).toBe(true);
    expect(ledger.getSummary(batchId)?.terminal).toBe(false);
    expect(ledger.getSummary(batchId)?.outcomes.h).toMatchObject({
      state: 'prewrite_rejected',
      outcome: 'prewrite_rejected',
      fallbackEligible: true,
    });
    const secondPre = await ledger.recordPrewriteRejected({ batchId, requestId: host, mode: 'host', reason: 'validation_failed' });
    expect(secondPre.recorded).toBe(false);
    // Prewrite rejected is not terminal; the fallback request can still end the batch.
    await ledger.recordReceived({ batchId, requestId: 'opc_first_fb', mode: 'fallback', immutableBodyHash: HASH });
    const terminal = await ledger.recordTerminal({ batchId, requestId: 'opc_first_fb', mode: 'fallback', outcome: 'failed' });
    expect(terminal.appended).toBe(true);
    expect(ledger.getSummary(batchId)).toMatchObject({ terminalOutcome: 'terminal_failed', terminalRequestId: 'opc_first_fb' });
    const later = await ledger.recordTerminal({ batchId, requestId: host, mode: 'host', outcome: 'completed' });
    expect(later.appended).toBe(false);
    expect(later.firstWins).toBe(true);
    expect(ledger.getSummary(batchId)?.terminalOutcome).toBe('terminal_failed');

    // prewrite_rejected after staging must be refused (only terminal_failed can follow).
    const batch2 = 'b_prewrite_after_stage';
    await ledger.recordReceived({ batchId: batch2, requestId: 'opc_two_h', mode: 'host', immutableBodyHash: HASH });
    await ledger.recordStaging({ batchId: batch2, requestId: 'opc_two_h', mode: 'host', stagingRef: 'stg_2' });
    const refused = await ledger.recordPrewriteRejected({ batchId: batch2, requestId: 'opc_two_h', mode: 'host' });
    expect(refused.recorded).toBe(false);
    expect(ledger.getSummary(batch2)?.outcomes.h?.state).toBe('staging');
  });

  it('keeps pending unexpired past 72h and compacts terminal batches only after ttl/margin', async () => {
    const dir = tempDir();
    now = 1_700_000_000_000;
    const ledger = newLedger(dir);
    await ledger.init();
    await ledger.recordReceived({ batchId: 'b_pending', requestId: 'opc_pend_h', mode: 'host', immutableBodyHash: HASH });
    await ledger.recordStaging({ batchId: 'b_pending', requestId: 'opc_pend_h', mode: 'host', stagingRef: 'stg_p' });
    const pendingAt = now;
    await ledger.recordPending({ batchId: 'b_pending', requestId: 'opc_pend_h', mode: 'host', pendingExtractionId: 'ext_pending_1' });
    expect(ledger.getSummary('b_pending')?.state).toBe('pending');
    expect(ledger.getSummary('b_pending')?.pendingExtractionId).toBe('ext_pending_1');

    now = pendingAt + 100 * 60 * 60 * 1000;
    const compactedPending = await ledger.compact(now);
    expect(compactedPending.removed).toBe(0);
    expect(ledger.getSummary('b_pending')).toMatchObject({
      state: 'pending', pendingExtractionId: 'ext_pending_1', expiresAt: null,
    });
    const reloaded = newLedger(dir);
    expect((await reloaded.init()).ok).toBe(true);
    expect(reloaded.getSummary('b_pending')?.pendingExtractionId).toBe('ext_pending_1');

    now = 1_700_000_000_000;
    await ledger.recordReceived({ batchId: 'b_term', requestId: 'opc_term_h', mode: 'host', immutableBodyHash: HASH });
    await ledger.recordTerminal({ batchId: 'b_term', requestId: 'opc_term_h', mode: 'host', outcome: 'completed' });
    const terminalAt = now;
    await ledger.compact(terminalAt + EXTRACTION_BATCH_LEDGER_TTL_MS - 1);
    expect(ledger.getSummary('b_term')?.terminal).toBe(true);
    await ledger.compact(terminalAt + EXTRACTION_BATCH_LEDGER_TTL_MS);
    expect(ledger.getSummary('b_term')).toBeNull();
    expect(ledger.getSummary('b_pending')?.state).toBe('pending');
  });

  it('extends terminal retention to terminal+24h when terminal occurs late', async () => {
    const dir = tempDir();
    now = 1_700_000_000_000;
    const ledger = newLedger(dir);
    await ledger.init();
    await ledger.recordReceived({ batchId: 'b_late', requestId: 'opc_late_h', mode: 'host', immutableBodyHash: HASH });
    const createdAt = now;
    now = createdAt + 71 * 60 * 60 * 1000;
    await ledger.recordTerminal({ batchId: 'b_late', requestId: 'opc_late_h', mode: 'host', outcome: 'completed' });
    const terminalAt = now;
    expect(ledger.getSummary('b_late')?.expiresAt).toBe(terminalAt + 24 * 60 * 60 * 1000);
    await ledger.compact(createdAt + EXTRACTION_BATCH_LEDGER_TTL_MS + 1);
    expect(ledger.getSummary('b_late')?.terminal).toBe(true);
    await ledger.compact(terminalAt + 24 * 60 * 60 * 1000);
    expect(ledger.getSummary('b_late')).toBeNull();
  });

  it('rotates large files, rechains retained records and clears old snapshots', async () => {
    const dir = tempDir();
    now = 1_700_000_000_000;
    const ledger = newLedger(dir, { rotateBytes: 1500 });
    await ledger.init();
    for (let index = 0; index < 8; index += 1) {
      const batchId = `b_rot_${index}`;
      const requestId = `opc_rot_${index}_h`;
      await ledger.recordReceived({ batchId, requestId, mode: 'host', immutableBodyHash: HASH });
      await ledger.recordIngesting({ batchId, requestId, mode: 'host', bodyHash: HASH });
      await ledger.recordTerminal({ batchId, requestId, mode: 'host', outcome: 'completed' });
    }
    await ledger.recordReceived({ batchId: 'b_rot_pending', requestId: 'opc_rot_pend_h', mode: 'host', immutableBodyHash: HASH });
    expect(ledger.status().fileBytes).toBeLessThan(EXTRACTION_BATCH_LEDGER_ROTATE_BYTES);
    const file = join(dir, EXTRACTION_BATCH_LEDGER_FILE);
    const files = readdirSync(dir);
    expect(files.filter((name) => name.includes('.tmp-') || name.includes('.bak-'))).toHaveLength(0);
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0].prevHash).toBe('0'.repeat(64));
    expect(lines[lines.length - 1].checksum).toMatch(/^[0-9a-f]{64}$/);
    const restarted = newLedger(dir);
    expect((await restarted.init()).ok).toBe(true);
    expect(restarted.getSummary('b_rot_pending')?.hasReceived).toBe(true);
    expect(restarted.getSummary('b_rot_0')?.terminal).toBe(true);
  });

  it('truncates and quarantines a torn tail while middle corruption and unreadable files fail closed', async () => {
    const dir = tempDir();
    now = 1_700_000_000_000;
    const ledger = newLedger(dir);
    await ledger.init();
    await ledger.recordReceived({ batchId: 'b_torn', requestId: 'opc_torn_h', mode: 'host', immutableBodyHash: HASH });
    const file = join(dir, EXTRACTION_BATCH_LEDGER_FILE);
    writeFileSync(file, '{"recordType":"batch","ledgerVersion":1,"seq":2,"prevHash":"abc', { flag: 'a' });
    const reopened = newLedger(dir);
    const init = await reopened.init();
    expect(init.ok).toBe(true);
    expect(init.quarantinedTorn).not.toBeNull();
    expect(init.quarantinedTorn?.bytes).toBeGreaterThan(0);
    expect(init.records).toBe(1);
    expect(reopened.getSummary('b_torn')?.hasReceived).toBe(true);
    const quarantined = readdirSync(dir).filter((name) => name.includes('.torn-'));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);

    // Middle corruption (checksum broken on a non-final line) -> unavailable.
    const corruptDir = tempDir();
    const good = newLedger(corruptDir);
    await good.init();
    await good.recordReceived({ batchId: 'b_c1', requestId: 'opc_c1_h', mode: 'host', immutableBodyHash: HASH });
    await good.recordStaging({ batchId: 'b_c1', requestId: 'opc_c1_h', mode: 'host', stagingRef: 'stg_c1' });
    const corruptFile = join(corruptDir, EXTRACTION_BATCH_LEDGER_FILE);
    const corruptLines = readFileSync(corruptFile, 'utf8').trim().split('\n');
    const first = JSON.parse(corruptLines[0]!);
    first.event = 'tampered';
    corruptLines[0] = JSON.stringify(first);
    writeFileSync(corruptFile, `${corruptLines.join('\n')}\n`);
    const broken = newLedger(corruptDir);
    const brokenInit = await broken.init();
    expect(brokenInit.ok).toBe(false);
    expect(brokenInit.state).toBe('unavailable');
    expect(broken.available).toBe(false);
    await expect(broken.recordReceived({
      batchId: 'b_new', requestId: 'opc_new_h', mode: 'host', immutableBodyHash: HASH,
    })).rejects.toBeInstanceOf(ExtractionBatchLedgerError);

    if (process.platform !== 'win32') {
      const unreadableDir = tempDir();
      const seeded = newLedger(unreadableDir);
      await seeded.init();
      await seeded.recordReceived({ batchId: 'b_u', requestId: 'opc_u_h', mode: 'host', immutableBodyHash: HASH });
      chmodSync(join(unreadableDir, EXTRACTION_BATCH_LEDGER_FILE), 0o000);
      const unreadable = newLedger(unreadableDir);
      const result = await unreadable.init();
      expect(result.ok).toBe(false);
      expect(result.state).toBe('unavailable');
      chmodSync(join(unreadableDir, EXTRACTION_BATCH_LEDGER_FILE), 0o600);
    }
  });

  it('rejects late received/staging/pending/aborted writes after either mode terminal wins', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    const batchId = 'b_late_terminal';
    await ledger.recordReceived({ batchId, requestId: 'opc_late_fb', mode: 'fallback', immutableBodyHash: HASH });
    await ledger.recordTerminal({ batchId, requestId: 'opc_late_fb', mode: 'fallback', outcome: 'completed' });
    const file = join(dir, EXTRACTION_BATCH_LEDGER_FILE);
    const linesBefore = readFileSync(file, 'utf8').trim().split('\n').length;
    const lateReceived = await ledger.recordReceived({
      batchId, requestId: 'opc_late_h', mode: 'host', immutableBodyHash: HASH,
    });
    expect(lateReceived.appended).toBe(false);
    expect(lateReceived.duplicate).toBe(true);
    expect(lateReceived.firstWins).toBe(true);
    const lateStaging = await ledger.recordStaging({
      batchId, requestId: 'opc_late_h', mode: 'host', stagingRef: 'stg_late',
    });
    expect(lateStaging.appended).toBe(false);
    expect(lateStaging.duplicate).toBe(true);
    const lateIngesting = await ledger.recordIngesting({
      batchId, requestId: 'opc_late_h', mode: 'host', bodyHash: HASH,
    });
    expect(lateIngesting.appended).toBe(false);
    const latePending = await ledger.recordPending({
      batchId, requestId: 'opc_late_h', mode: 'host', pendingExtractionId: 'ext_late',
    });
    expect(latePending.appended).toBe(false);
    const lateAborted = await ledger.recordAborted({
      batchId, requestId: 'opc_late_h', mode: 'host', reason: 'late',
    });
    expect(lateAborted.appended).toBe(false);
    const lateTerminal = await ledger.recordTerminal({
      batchId, requestId: 'opc_late_h', mode: 'host', outcome: 'terminal_failed',
    });
    expect(lateTerminal.appended).toBe(false);
    expect(lateTerminal.firstWins).toBe(true);
    expect(readFileSync(file, 'utf8').trim().split('\n').length).toBe(linesBefore);
    const summary = ledger.getSummary(batchId);
    expect(summary).toMatchObject({ terminalOutcome: 'completed', terminalRequestId: 'opc_late_fb' });
    expect(summary?.outcomes.h).toBeUndefined();

    // Host terminal first then late fallback request is also ignored.
    const batchId2 = 'b_late_host_first';
    await ledger.recordReceived({ batchId: batchId2, requestId: 'opc_h_1', mode: 'host', immutableBodyHash: HASH });
    await ledger.recordTerminal({ batchId: batchId2, requestId: 'opc_h_1', mode: 'host', outcome: 'completed' });
    const lateFb = await ledger.recordReceived({
      batchId: batchId2, requestId: 'opc_h_1_fb', mode: 'fallback', immutableBodyHash: HASH,
    });
    expect(lateFb.appended).toBe(false);
    expect(lateFb.firstWins).toBe(true);
    const lateFbStage = await ledger.recordStaging({
      batchId: batchId2, requestId: 'opc_h_1_fb', mode: 'fallback', stagingRef: 'stg_late_fb',
    });
    expect(lateFbStage.appended).toBe(false);
    expect(ledger.getSummary(batchId2)?.outcomes.fb).toBeUndefined();
  });
});
