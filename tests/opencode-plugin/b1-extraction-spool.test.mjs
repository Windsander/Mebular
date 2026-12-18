import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix as pathPosix, win32 as pathWin32 } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  B1_SPOOL_CANDIDATES_AREA_MAX_BYTES,
  B1_SPOOL_CANDIDATES_COMPRESSED_MAX_BYTES,
  B1_SPOOL_CANDIDATES_UNCOMPRESSED_MAX_BYTES,
  B1_SPOOL_DATA_MAX_BYTES,
  B1_SPOOL_DATA_MAX_ENTRIES,
  B1_SPOOL_ENTRY_MAX_BYTES,
  B1_SPOOL_FALLBACK_OMISSION_REASONS,
  B1_SPOOL_METADATA_ENTRY_MAX_BYTES,
  B1_SPOOL_METADATA_RESERVE_BYTES,
  B1_SPOOL_METADATA_RESERVE_ENTRIES,
  B1_SPOOL_STATES,
  B1_SPOOL_TRANSITIONS,
  B1_SPOOL_TTL_MS,
  ExtractionSpool,
  applyCapabilityLoss,
  applySpoolTransition,
  canTransitionSpoolState,
  canonicalJsonStrict,
  computeBatchIdentity,
  createFallbackMetadataInput,
  decodeBase64Strict,
  decodeCandidatesFromEntry,
  encodeCandidates,
  gzipDeterministic,
  normalizeSpoolState,
  prepareBatchChunks,
  resumeFromAwaiting,
  spoolTemporaryFilePath,
} from '../../packages/opencode-plugin/extraction-spool.js';
import {
  hostExtractionErrorToInvalid,
  parseHostExtractionOutput,
} from '../../packages/opencode-plugin/host-extract-parser.js';

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'mebular-b1-spool-'));
  tempDirs.push(dir);
  return dir;
}

function sha256(value) {
  return createHash('sha256').update(Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')).digest('hex');
}

const NOW = 1_700_000_000_000;

function safeEntryExists(spool, batchId) {
  try {
    return spool.getEntry(batchId) !== null;
  } catch {
    return false;
  }
}

function baseEntry(overrides = {}) {
  const batchId = overrides.batchId ?? `b_${'1'.repeat(40)}`;
  return {
    schema: 1,
    batchId,
    requestIdH: `opc_${'a'.repeat(64)}_h`,
    requestIdFb: `opc_${'a'.repeat(64)}_fb`,
    sessionKey: 'ses_test',
    agentId: 'opencode',
    threadId: 'ses_test',
    promptVersion: 'b1-prompt-v1',
    schemaVersion: 'b1',
    inputPolicyVersion: 'b1-input-v1',
    redactionPolicyVersion: 'b1-rules-1',
    createdAt: NOW,
    expiresAt: NOW + B1_SPOOL_TTL_MS,
    cycleStartedAt: NOW,
    cycleDeadlineAt: NOW + 35_000,
    cycleAttempts: 0,
    totalCycles: 0,
    state: 'buffered',
    attempts: 0,
    nextAttemptAt: null,
    fallbackReason: null,
    chunks: [],
    candidatesEncoding: null,
    candidatesJson: null,
    candidatesBase64: null,
    candidatesHash: null,
    decision: null,
    ...overrides,
  };
}

describe('spool 19-state schema and transitions', () => {
  it('has exactly the authoritative 19 states and transition table', () => {
    expect(B1_SPOOL_STATES).toEqual([
      'buffered', 'generating', 'generated', 'candidates_stored', 'ingesting_host',
      'sent', 'unknown', 'queued', 'host_terminal', 'ingesting_fallback',
      'prewrite_rejected', 'terminal_failed', 'reconcile_wait', 'pending_extraction',
      'awaiting_b1_sidecar', 'fallback_metadata', 'retry_wait', 'ack', 'dead_letter',
    ]);
    expect(B1_SPOOL_STATES).toHaveLength(19);
    expect(Object.keys(B1_SPOOL_TRANSITIONS).sort()).toEqual([...B1_SPOOL_STATES].sort());
    expect(B1_SPOOL_TRANSITIONS.ack).toEqual([]);
    expect(B1_SPOOL_TRANSITIONS.dead_letter).toEqual([]);
    expect(B1_SPOOL_FALLBACK_OMISSION_REASONS).toEqual(['chunks_oversize', 'capacity', 'entry_oversize']);
    expect(B1_SPOOL_TRANSITIONS.fallback_metadata).toEqual(expect.arrayContaining([
      'reconcile_wait', 'ingesting_fallback', 'ack', 'dead_letter', 'awaiting_b1_sidecar',
    ]));
    expect(normalizeSpoolState('deferred')).toBe('retry_wait');
    expect(normalizeSpoolState('host_ingesting')).toBe('ingesting_host');
    expect(normalizeSpoolState('fallback_ingesting')).toBe('ingesting_fallback');
    expect(normalizeSpoolState('failed_permanent')).toBe('terminal_failed');
    expect(normalizeSpoolState('not_a_state')).toBeNull();
    expect(canTransitionSpoolState('buffered', 'generating')).toBe(true);
    expect(canTransitionSpoolState('buffered', 'ingesting_host')).toBe(false);
    expect(canTransitionSpoolState('host_terminal', 'ack')).toBe(true);
    expect(canTransitionSpoolState('ack', 'buffered')).toBe(false);
    expect(applySpoolTransition({ schema: 1, state: 'buffered' }, 'ack').ok).toBe(false);
    expect(applySpoolTransition({ schema: 1, state: 'buffered' }, 'generating').ok).toBe(true);
    expect(applySpoolTransition({ schema: 1, state: 'buffered' }, 'host_terminal').ok).toBe(false);
  });

  it('maps all pre-send states to awaiting on capability loss and refuses post-send states', () => {
    const preSend = [
      baseEntry({ state: 'buffered', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] }),
      baseEntry({ state: 'generating', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] }),
      baseEntry({ state: 'generated', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] }),
      baseEntry({
        state: 'candidates_stored',
        candidatesEncoding: 'json',
        candidatesJson: '[]',
        candidatesBase64: null,
        candidatesHash: sha256('[]'),
      }),
      baseEntry({ state: 'prewrite_rejected', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] }),
      baseEntry({ state: 'retry_wait', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] }),
      baseEntry({ ...createFallbackMetadataInput({
        batchId: `b_${'2'.repeat(40)}`,
        requestIdH: 'opc_x_h',
        requestIdFb: 'opc_x_fb',
        omissionReason: 'chunks_oversize',
        now: NOW,
      }), fallbackReason: 'chunks_oversize' }),
      baseEntry({ state: 'ingesting_fallback', fbSent: false }),
      baseEntry({ state: 'reconcile_wait', hostSent: false, sentAt: null, fbSent: false, chunks: [{ sourceChunkId: 'c_1', text: 'x' }] }),
    ];
    for (const entry of preSend) {
      const result = applyCapabilityLoss(entry, { now: NOW + 100, hasBuffer: true });
      expect(result.ok).toBe(true);
      expect(result.to).toBe('awaiting_b1_sidecar');
      expect(result.entry.batchId).toBe(entry.batchId);
      expect(result.entry.requestIdH).toBe(entry.requestIdH);
      expect(result.entry.requestIdFb).toBe(entry.requestIdFb);
      expect(result.entry.createdAt).toBe(entry.createdAt);
      expect(result.entry.expiresAt).toBe(entry.expiresAt);
      expect(result.entry.cycleStartedAt).toBe(entry.cycleStartedAt);
      expect(result.entry.cycleDeadlineAt).toBe(entry.cycleDeadlineAt);
      expect(typeof result.entry.awaitingSince).toBe('number');
      if (entry.state === 'generating') {
        expect(result.logicalCancel).toBe(true);
        expect(result.lateGuard).toBe(true);
        expect(result.entry.logicalCancelRequested).toBe(true);
        expect(result.entry.lateGuardRequired).toBe(true);
      }
      if (entry.candidatesEncoding) {
        expect(result.entry.candidatesEncoding).toBe(entry.candidatesEncoding);
        expect(result.entry.candidatesJson).toBe(entry.candidatesJson);
        expect(result.entry.candidatesHash).toBe(entry.candidatesHash);
      }
    }
    // fallback_metadata without retained buffer is not allowed to await.
    const noBuffer = applyCapabilityLoss(baseEntry({
      ...createFallbackMetadataInput({
        batchId: `b_${'3'.repeat(40)}`,
        requestIdH: 'opc_y_h',
        requestIdFb: 'opc_y_fb',
        omissionReason: 'capacity',
        now: NOW,
      }),
      fallbackReason: 'capacity',
    }), { now: NOW, hasBuffer: false });
    expect(noBuffer.ok).toBe(false);
    expect(noBuffer.reason).toBe('fallback_buffer_not_retained');

    // Sent/timeout/unknown _fb never returns to awaiting.
    for (const entry of [
      baseEntry({ state: 'ingesting_fallback', fbSent: true }),
      baseEntry({ state: 'ingesting_fallback', fbTimedOut: true }),
      baseEntry({ state: 'ingesting_fallback', fbUnknown: true }),
      baseEntry({ state: 'reconcile_wait', sent: true }),
      baseEntry({ state: 'reconcile_wait', fbSent: true }),
      baseEntry({ state: 'reconcile_wait', fbTimedOut: true }),
      baseEntry({ state: 'reconcile_wait', fbUnknown: true }),
      baseEntry({ state: 'ingesting_host', sentAt: NOW }),
      baseEntry({ state: 'sent' }),
      baseEntry({ state: 'unknown' }),
      baseEntry({ state: 'queued' }),
      baseEntry({ state: 'host_terminal' }),
      baseEntry({ state: 'terminal_failed' }),
      baseEntry({ state: 'pending_extraction' }),
    ]) {
      const result = applyCapabilityLoss(entry, { now: NOW + 1, hasBuffer: true });
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/post_send|fallback_already|not_pre_send|capability_loss/);
    }
  });

  it('resumes awaiting batches from persistent payload without resetting clocks', () => {
    const awaitingCandidate = {
      ...baseEntry({
        state: 'awaiting_b1_sidecar',
        awaitingSince: NOW + 5,
        candidatesEncoding: 'json',
        candidatesJson: '[]',
        candidatesBase64: null,
        candidatesHash: sha256('[]'),
      }),
    };
    const resumedCandidate = resumeFromAwaiting(awaitingCandidate, { now: NOW + 1000 });
    expect(resumedCandidate.ok).toBe(true);
    expect(resumedCandidate.entry.state).toBe('candidates_stored');
    expect(resumedCandidate.entry.createdAt).toBe(awaitingCandidate.createdAt);
    expect(resumedCandidate.entry.cycleStartedAt).toBe(awaitingCandidate.cycleStartedAt);
    expect(resumedCandidate.entry.candidatesHash).toBe(awaitingCandidate.candidatesHash);

    const awaitingChunks = baseEntry({
      state: 'awaiting_b1_sidecar',
      awaitingSince: NOW + 5,
      chunks: [{ sourceChunkId: 'c_1', text: 'x' }],
    });
    expect(resumeFromAwaiting(awaitingChunks, { now: NOW + 1000 }).entry.state).toBe('buffered');
    expect(resumeFromAwaiting({ ...awaitingChunks, deferred: true }, { now: NOW + 1000 }).entry.state).toBe('retry_wait');
    expect(resumeFromAwaiting(baseEntry({ state: 'awaiting_b1_sidecar' }), { now: NOW }).ok).toBe(false);
  });

  it('capability flapping cycles preserve clocks/TTL/batchId/candidates and late-guard flag', () => {
    let entry = baseEntry({
      state: 'candidates_stored',
      candidatesEncoding: 'json',
      candidatesJson: '[]',
      candidatesBase64: null,
      candidatesHash: sha256('[]'),
    });
    const original = {
      batchId: entry.batchId,
      requestIdH: entry.requestIdH,
      requestIdFb: entry.requestIdFb,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      cycleStartedAt: entry.cycleStartedAt,
      cycleDeadlineAt: entry.cycleDeadlineAt,
      candidatesJson: entry.candidatesJson,
      candidatesHash: entry.candidatesHash,
    };
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const lost = applyCapabilityLoss(entry, { now: NOW + 1000 + cycle, hasBuffer: true });
      expect(lost.ok).toBe(true);
      expect(lost.entry.state).toBe('awaiting_b1_sidecar');
      expect(lost.entry.awaitingSince).toBe(NOW + 1000);
      const resumed = resumeFromAwaiting(lost.entry, { now: NOW + 2000 + cycle, target: 'candidates_stored' });
      expect(resumed.ok).toBe(true);
      entry = resumed.entry;
      expect(entry.candidatesJson).toBe(original.candidatesJson);
      expect(entry.candidatesHash).toBe(original.candidatesHash);
    }
    for (const key of ['batchId', 'requestIdH', 'requestIdFb', 'createdAt', 'expiresAt', 'cycleStartedAt', 'cycleDeadlineAt']) {
      expect(entry[key]).toBe(original[key]);
    }
  });
});

describe('crash-safe spool storage, metadata reserve and dead-letter audit', () => {
  it('writes 0700 dir / 0600 files atomically, transitions and acks by unlink', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const entry = baseEntry({ chunks: [{ sourceChunkId: 'c_1', text: 'hello' }] });
    const written = spool.writeEntry(entry);
    expect(written.ok).toBe(true);
    const dir = join(home, 'opencode-plugin-spool');
    const file = join(dir, `${entry.batchId}.json`);
    if (process.platform === 'win32') {
      // POSIX mode bits are not meaningful on Windows; verify path objects exist.
      expect(statSync(dir).isDirectory()).toBe(true);
      expect(statSync(file).isFile()).toBe(true);
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toHaveLength(0);
    const moved = spool.transition(entry.batchId, 'generating');
    expect(moved.ok).toBe(true);
    expect(spool.getEntry(entry.batchId).state).toBe('generating');
    const terminal = baseEntry({ batchId: `b_${'2'.repeat(40)}`, state: 'host_terminal' });
    expect(spool.writeEntry(terminal).ok).toBe(true);
    const acked = spool.transition(terminal.batchId, 'ack');
    expect(acked.ok).toBe(true);
    expect(spool.getEntry(terminal.batchId)).toBeNull();
    expect(spool.stats.spoolAcked).toBe(1);
  });

  it('enforces normal data quota (2MiB-16KiB/252), metadata reserve (16KiB/4), total 2MiB/256', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    // Each normal entry with one ~190KiB chunk fits the 192KiB chunks cap.
    const bigText = 'a'.repeat(190 * 1024);
    let writtenNormal = 0;
    for (let index = 0; index < 20; index += 1) {
      const entry = baseEntry({
        batchId: `b_${index.toString(16).padStart(40, '0')}`,
        chunks: [{ sourceChunkId: `c_${index}`, messageId: 'u1', role: 'user', chunkIndex: 0, contentHash: sha256(bigText), text: bigText }],
      });
      const result = spool.writeEntry(entry);
      if (!result.ok) {
        expect(result.reason).toBe('capacity');
        expect(result.omissionReason).toBe('capacity');
        expect(result.fallbackMetadataNeeded).toBe(true);
        break;
      }
      writtenNormal += 1;
    }
    expect(writtenNormal).toBeGreaterThanOrEqual(10);
    expect(writtenNormal).toBeLessThanOrEqual(B1_SPOOL_DATA_MAX_ENTRIES);
    let dataBytes = 0;
    for (const entry of spool.listEntries()) dataBytes += Buffer.byteLength(JSON.stringify(entry), 'utf8');
    expect(dataBytes).toBeLessThanOrEqual(B1_SPOOL_DATA_MAX_BYTES);
    expect(dataBytes + 190 * 1024).toBeGreaterThan(B1_SPOOL_DATA_MAX_BYTES);

    // Metadata-only fallback entries live in the reserve while data quota is full.
    for (let index = 0; index < B1_SPOOL_METADATA_RESERVE_ENTRIES; index += 1) {
      const metadata = createFallbackMetadataInput({
        batchId: `b_f${index.toString(16).padStart(39, '0')}`,
        requestIdH: `opc_meta_h_${index}`,
        requestIdFb: `opc_meta_fb_${index}`,
        omissionReason: 'capacity',
        now: NOW + index,
      });
      const result = spool.writeFallbackMetadata(metadata);
      expect(result.ok).toBe(true);
      expect(result.entryBytes).toBeLessThanOrEqual(B1_SPOOL_METADATA_ENTRY_MAX_BYTES);
    }
    // 5th metadata entry -> reserve full dead-letter (no entry written, telemetry/audit recorded).
    const fifth = createFallbackMetadataInput({
      batchId: `b_${'f'.repeat(40)}`,
      requestIdH: 'opc_meta_h_5',
      requestIdFb: 'opc_meta_fb_5',
      omissionReason: 'chunks_oversize',
      now: NOW + 100,
    });
    const fifthResult = spool.writeFallbackMetadata(fifth);
    expect(fifthResult.ok).toBe(false);
    expect(fifthResult.deadLettered).toBe(true);
    expect(fifthResult.telemetry).toBe('spool_metadata_reserve_full');
    expect(spool.stats.spoolMetadataReserveFull).toBe(1);
    expect(spool.stats.spoolDeadLetter).toBe(1);
    expect(spool.getEntry(fifth.batchId)).toBeNull();
    const snapshot = spool.snapshot();
    expect(snapshot.entries).toBeLessThanOrEqual(256);
    expect(snapshot.totalBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(snapshot.metadataEntries).toBe(4);
    expect(snapshot.metadataBytes).toBeLessThanOrEqual(B1_SPOOL_METADATA_RESERVE_BYTES);
    const audit = spool.getDeadLetterAudit();
    expect(audit.at(-1)).toMatchObject({
      batchId: fifth.batchId,
      reason: 'metadata_reserve_full',
      state: 'fallback_metadata',
    });
    // metadata reserve rejects entries containing chunks/candidates.
    const invalidMetadata = spool.writeFallbackMetadata({
      ...createFallbackMetadataInput({
        batchId: `b_${'e'.repeat(40)}`, requestIdH: 'h', requestIdFb: 'fb', now: NOW,
      }),
      chunks: [{ text: 'not allowed' }],
    });
    expect(invalidMetadata.ok).toBe(false);
    expect(invalidMetadata.reason).toBe('metadata_contains_chunks');
  });

  it('dead-letter audit is bounded and contains no chunks/quote/secret content', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW + 5000 });
    const secretText = 'super-secret-raw-content-123';
    const entry = baseEntry({
      batchId: `b_${'9'.repeat(40)}`,
      chunks: [{ sourceChunkId: 'c_1', role: 'user', messageId: 'u1', chunkIndex: 0, contentHash: sha256(secretText), text: secretText }],
    });
    spool.writeEntry(entry);
    const dead = spool.deadLetterEntry(spool.getEntry(entry.batchId), { now: NOW + 5000, reason: 'expired' });
    expect(dead.deadLettered).toBe(true);
    expect(spool.stats.spoolExpired).toBe(1);
    expect(spool.getEntry(entry.batchId)).toBeNull();
    const auditText = readFileSync(join(home, 'opencode-plugin-spool', '_dead-letter-audit.json'), 'utf8');
    expect(auditText).not.toContain(secretText);
    expect(auditText).not.toContain('text');
    expect(auditText.length).toBeLessThanOrEqual(8 * 1024 + 64);
  });

  it('recovers crash points: corrupt/schema/state quarantine, aliases, temp cleanup, generating pre-send, TTL/cycles', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const dir = join(home, 'opencode-plugin-spool');
    spool.ensureDir();
    // Stale temp file.
    writeFileSync(join(dir, '.stale.json.tmp-dead'), '{}');
    // Corrupt JSON.
    writeFileSync(join(dir, `b_${'a'.repeat(40)}.json`), '{bad json');
    // Unknown schema.
    writeFileSync(join(dir, `b_${'b'.repeat(40)}.json`), JSON.stringify(baseEntry({ batchId: `b_${'b'.repeat(40)}`, schema: 2 })));
    // Unknown state.
    writeFileSync(join(dir, `b_${'c'.repeat(40)}.json`), JSON.stringify(baseEntry({ batchId: `b_${'c'.repeat(40)}`, state: 'weird_state' })));
    // Deferred alias.
    const deferredEntry = baseEntry({ batchId: `b_${'d'.repeat(40)}`, state: 'deferred', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    writeFileSync(join(dir, `${deferredEntry.batchId}.json`), JSON.stringify(deferredEntry));
    // Old entry missing schema but known fields -> migrate.
    const oldEntry = baseEntry({ batchId: `b_${'e'.repeat(40)}`, chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    delete oldEntry.schema;
    writeFileSync(join(dir, `${oldEntry.batchId}.json`), JSON.stringify(oldEntry));
    // Generating crash -> retry_wait, no replay/send.
    const generatingEntry = baseEntry({ batchId: `b_${'f'.repeat(40)}`, state: 'generating', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    writeFileSync(join(dir, `${generatingEntry.batchId}.json`), JSON.stringify(generatingEntry));
    // Expired entry -> dead_letter.
    const expiredEntry = baseEntry({ batchId: `b_${'1'.repeat(40)}`, createdAt: NOW - B1_SPOOL_TTL_MS - 10, expiresAt: NOW - 10 });
    writeFileSync(join(dir, `${expiredEntry.batchId}.json`), JSON.stringify(expiredEntry));
    // Cycle exhausted metadata.
    const cycleEntry = createFallbackMetadataInput({
      batchId: `b_${'2'.repeat(40)}`, requestIdH: 'h', requestIdFb: 'fb', omissionReason: 'capacity', now: NOW,
      cycleAttempts: 4, totalCycles: 4,
    });
    writeFileSync(join(dir, `${cycleEntry.batchId}.json`), JSON.stringify(cycleEntry));

    const summary = spool.recover({ now: NOW + 100 });
    expect(summary.quarantined).toBeGreaterThanOrEqual(1);
    expect(summary.deadLettered).toBeGreaterThanOrEqual(5);
    expect(spool.getEntry(deferredEntry.batchId).state).toBe('retry_wait');
    expect(spool.getEntry(oldEntry.batchId).schema).toBe(1);
    expect(spool.getEntry(generatingEntry.batchId).state).toBe('retry_wait');
    expect(spool.getEntry(expiredEntry.batchId)).toBeNull();
    expect(spool.getEntry(cycleEntry.batchId)).toBeNull();
    expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toHaveLength(0);
    const reasons = spool.getDeadLetterAudit().map((item) => item.reason);
    expect(reasons).toEqual(expect.arrayContaining([
      'corrupt_json', 'unknown_schema', 'unknown_state', 'expired', 'cycle_exhausted',
    ]));
  });
});

describe('PR-1 fallback_metadata/_fb fail-closed recovery boundary', () => {
  it('retains fallback_metadata unknown within TTL (no ack/retry/send/dead-letter), dead-letters only past TTL', () => {
    const home = tempHome();
    let clock = NOW;
    const spool = new ExtractionSpool({ home, now: () => clock });
    const metadata = createFallbackMetadataInput({
      batchId: `b_${'3'.repeat(40)}`,
      requestIdH: 'opc_h',
      requestIdFb: 'opc_fb',
      omissionReason: 'chunks_oversize',
      now: NOW,
    });
    expect(spool.writeFallbackMetadata(metadata).ok).toBe(true);
    const dir = join(home, 'opencode-plugin-spool');
    const file = join(dir, `${metadata.batchId}.json`);
    const before = readFileSync(file, 'utf8');
    const summary = spool.recover({ now: NOW + 5000 });
    expect(summary.failClosedUnknown).toBe(1);
    expect(summary.actions).toContainEqual({
      batchId: metadata.batchId,
      state: 'fallback_metadata',
      action: 'retain_unknown_fail_closed',
      reason: 'pr1_no_wal_fail_closed',
    });
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(summary.acked).toBe(0);
    expect(summary.deadLettered).toBe(0);
    // No audit entry for retained unknown.
    expect(spool.getDeadLetterAudit()).toHaveLength(0);

    // Past TTL: ordinary dead-letter audit cleanup, still no send/retry.
    const expiredSummary = spool.recover({ now: NOW + B1_SPOOL_TTL_MS + 1 });
    expect(expiredSummary.expired).toBe(1);
    expect(expiredSummary.deadLettered).toBe(1);
    expect(spool.getEntry(metadata.batchId)).toBeNull();
    expect(spool.getDeadLetterAudit().at(-1)).toMatchObject({
      batchId: metadata.batchId,
      reason: 'expired',
    });
  });

  it('retains _fb ingesting_fallback/unknown fail-closed unknown within TTL/cycle, dead-letters on boundary', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const dir = join(home, 'opencode-plugin-spool');
    spool.ensureDir();
    const fbEntry = baseEntry({
      batchId: `b_${'4'.repeat(40)}`,
      state: 'ingesting_fallback',
      fbSent: true,
      chunks: [{ sourceChunkId: 'c_1', text: 'x' }],
    });
    const unknownEntry = baseEntry({
      batchId: `b_${'5'.repeat(40)}`,
      state: 'unknown',
      chunks: [{ sourceChunkId: 'c_1', text: 'x' }],
    });
    writeFileSync(join(dir, `${fbEntry.batchId}.json`), JSON.stringify(fbEntry));
    writeFileSync(join(dir, `${unknownEntry.batchId}.json`), JSON.stringify(unknownEntry));
    const summary = spool.recover({ now: NOW + 1000 });
    expect(summary.failClosedUnknown).toBe(2);
    expect(spool.getEntry(fbEntry.batchId).state).toBe('ingesting_fallback');
    expect(spool.getEntry(unknownEntry.batchId).state).toBe('unknown');
    expect(spool.getDeadLetterAudit()).toHaveLength(0);
    // Sent _fb does not move to awaiting.
    const sentFb = applyCapabilityLoss(fbEntry, { now: NOW + 1000 });
    expect(sentFb.ok).toBe(false);

    // Cycle boundary dead-letters with audit.
    const overCycle = baseEntry({
      batchId: `b_${'6'.repeat(40)}`,
      state: 'ingesting_fallback',
      cycleAttempts: 4,
      chunks: [{ sourceChunkId: 'c_1', text: 'x' }],
    });
    writeFileSync(join(dir, `${overCycle.batchId}.json`), JSON.stringify(overCycle));
    const second = spool.recover({ now: NOW + 1000 });
    expect(second.deadLettered).toBe(1);
    expect(spool.getEntry(overCycle.batchId)).toBeNull();
    expect(spool.getDeadLetterAudit().at(-1).reason).toBe('cycle_exhausted');
  });

  it('migrates missing metadata clocks at recovery and dead-letters when already expired', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const dir = join(home, 'opencode-plugin-spool');
    spool.ensureDir();
    const old = {
      schema: 1,
      batchId: `b_${'7'.repeat(40)}`,
      requestIdH: 'opc_old_h',
      requestIdFb: 'opc_old_fb',
      state: 'fallback_metadata',
      omissionReason: 'capacity',
      attempts: 0,
      createdAt: NOW,
      expiresAt: NOW + B1_SPOOL_TTL_MS,
      fallbackReason: 'capacity',
    };
    writeFileSync(join(dir, `${old.batchId}.json`), JSON.stringify(old));
    const summary = spool.recover({ now: NOW + 1000 });
    expect(summary.migrated).toBeGreaterThanOrEqual(1);
    expect(summary.failClosedUnknown).toBe(1);
    const migrated = spool.getEntry(old.batchId);
    expect(migrated.cycleStartedAt).toBe(NOW + 1000);
    expect(migrated.cycleDeadlineAt).toBe(Math.min(old.expiresAt, NOW + 1000 + 35_000));
    expect(migrated.cycleAttempts).toBe(0);
    expect(migrated.totalCycles).toBe(0);

    const expiredOld = { ...old, batchId: `b_${'8'.repeat(40)}`, expiresAt: NOW + 500 };
    writeFileSync(join(dir, `${expiredOld.batchId}.json`), JSON.stringify(expiredOld));
    const second = spool.recover({ now: NOW + 1000 });
    expect(second.deadLettered).toBeGreaterThanOrEqual(1);
    expect(spool.getEntry(expiredOld.batchId)).toBeNull();
  });
});

describe('storeCandidates state machine, post-send FS and metadata preservation', () => {
  it('only allows generated->candidates_stored and rejects post-send FS rewrites', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const gen = baseEntry({ batchId: `b_${'0'.repeat(40)}`, state: 'generated', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    expect(spool.writeEntry(gen).ok).toBe(true);
    const ok = spool.storeCandidates(spool.getEntry(gen.batchId), [{ kind: 'fact', data: { object: 'x' } }]);
    expect(ok.ok).toBe(true);
    expect(spool.getEntry(gen.batchId).state).toBe('candidates_stored');

    const postStates = ['ingesting_host', 'sent', 'unknown', 'queued', 'host_terminal', 'terminal_failed', 'pendprewrite_rejected', 'reconcile_wait', 'pending_extraction', 'ingesting_fallback'];
    const states = ['ingesting_host', 'sent', 'unknown', 'queued', 'host_terminal', 'terminal_failed', 'prewrite_rejected', 'reconcile_wait', 'pending_extraction', 'ingesting_fallback'];
    for (let index = 0; index < states.length; index += 1) {
      const state = states[index];
      const batchId = `b_${(index + 16).toString(16).padStart(40, '0')}`;
      const entry = baseEntry({
        batchId,
        state,
        sent: state === 'sent',
        fbSent: state === 'ingesting_fallback',
        chunks: [{ sourceChunkId: 'c_1', text: 'keep me' }],
        ...(state === 'pending_extraction' ? { pendingExtractionId: 'ex_1' } : {}),
      });
      const written = spool.writeEntry(entry);
      expect({ state, ok: written.ok }).toEqual({ state, ok: true });
      const before = readFileSync(join(home, 'opencode-plugin-spool', `${batchId}.json`), 'utf8');
      const rejected = spool.storeCandidates(spool.getEntry(batchId), [{ kind: 'fact', data: { object: 'x' } }]);
      expect({ state, ok: rejected.ok }).toEqual({ state, ok: false });
      expect(rejected.reason).toMatch(/post_send_or_invalid_transition/);
      expect(spool.getEntry(batchId).state).toBe(state);
      const after = readFileSync(join(home, 'opencode-plugin-spool', `${batchId}.json`), 'utf8');
      expect(after).toBe(before);
      // Stale in-memory object claiming generated cannot bypass persisted state.
      const stale = spool.storeCandidates({ ...entry, state: 'generated' }, [{ kind: 'fact', data: { object: 'x' } }]);
      expect(stale.ok).toBe(false);
      expect(spool.getEntry(batchId).state).toBe(state);
    }
    expect(postStates.length).toBeGreaterThan(0);
  });

  it('requires a persisted generated entry and never resurrects missing/acked/dead-letter stale objects', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const batchId = `b_${'a'.repeat(40)}`;
    const stale = baseEntry({ batchId, state: 'generated', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    const missing = spool.storeCandidates(stale, [{ kind: 'fact', data: { object: 'x' } }]);
    expect(missing).toMatchObject({ ok: false, reason: 'persisted_entry_missing', persisted: false });
    expect(spool.getEntry(batchId)).toBeNull();
    expect(existsSync(join(home, 'opencode-plugin-spool', `${batchId}.json`))).toBe(false);

    // Initial creation persists generated first, then transition succeeds.
    expect(spool.writeEntry(stale).ok).toBe(true);
    expect(spool.storeCandidates(stale, [{ kind: 'fact', data: { object: 'x' } }]).ok).toBe(true);
    // Simulate dead_letter removal; reusing the same stale generated object must not recreate.
    const current = spool.getEntry(batchId);
    spool.deadLetterEntry(current, { now: NOW + 10, reason: 'dead_letter', state: current.state });
    expect(spool.getEntry(batchId)).toBeNull();
    const resurrect = spool.storeCandidates(stale, [{ kind: 'fact', data: { object: 'x' } }]);
    expect(resurrect).toMatchObject({ ok: false, reason: 'persisted_entry_missing', persisted: false });
    expect(spool.getEntry(batchId)).toBeNull();
    expect(existsSync(join(home, 'opencode-plugin-spool', `${batchId}.json`))).toBe(false);

    // Ack path: terminal entry ack unlinks; stale generated object cannot resurrect.
    const ackId = `b_${'b'.repeat(40)}`;
    expect(spool.writeEntry(baseEntry({ batchId: ackId, state: 'host_terminal' })).ok).toBe(true);
    expect(spool.transition(ackId, 'ack').ok).toBe(true);
    expect(spool.getEntry(ackId)).toBeNull();
    const staleAck = baseEntry({ batchId: ackId, state: 'generated' });
    expect(spool.storeCandidates(staleAck, [{ kind: 'fact', data: { object: 'x' } }])).toMatchObject({
      ok: false,
      reason: 'persisted_entry_missing',
    });
    expect(spool.getEntry(ackId)).toBeNull();
  });

  it('returns explicit commit_unknown after rename when parent fsync fails and blocks retry/fallback until reconcile', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const batchId = `b_${'c'.repeat(40)}`;
    const entry = baseEntry({
      batchId,
      state: 'generated',
      chunks: [{ sourceChunkId: 'c_1', text: 'old' }],
    });
    expect(spool.writeEntry(entry).ok).toBe(true);
    const file = join(home, 'opencode-plugin-spool', `${batchId}.json`);
    const oldBytes = readFileSync(file, 'utf8');
    const originalFsync = spool.fsyncDir.bind(spool);
    spool.fsyncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    const result = spool.storeCandidates(entry, [{ kind: 'fact', data: { object: 'new' } }]);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('commit_unknown');
    expect(result.commitUnknown).toBe(true);
    expect(result.durable).toBe(false);
    expect(result.fileMayContainNewState).toBe(true);
    expect(spool.durability.degraded).toBe(true);
    expect(spool.durability.commitUnknown).toBe(true);
    expect(spool.commitUnknownFiles.size).toBe(1);
    expect(spool.stats.spoolCommitUnknown).toBeGreaterThanOrEqual(1);
    const changedBytes = readFileSync(file, 'utf8');
    expect(changedBytes).not.toBe(oldBytes);
    expect(JSON.parse(changedBytes).state).toBe('candidates_stored');
    // Retry/write/fallback-blocked until actual file readback reconciliation.
    const retry = spool.writeEntry({ ...JSON.parse(changedBytes), candidatesEncoding: null });
    expect(retry).toMatchObject({ ok: false, reason: 'commit_unknown_reconcile_required', commitUnknown: true });
    const metadataRetry = spool.writeFallbackMetadata(createFallbackMetadataInput({
      batchId, requestIdH: entry.requestIdH, requestIdFb: entry.requestIdFb, omissionReason: 'capacity', now: NOW + 1,
    }));
    expect(metadataRetry).toMatchObject({ ok: false, reason: 'commit_unknown_reconcile_required', commitUnknown: true });
    spool.fsyncDir = originalFsync;
    const reconciled = spool.reconcileCommitUnknown(batchId);
    expect(reconciled).toMatchObject({ ok: true, commitResolved: true, resolution: 'file_readback', state: 'candidates_stored' });
    expect(spool.commitUnknownFiles.size).toBe(0);
    expect(spool.durability.commitUnknown).toBe(false);
    expect(spool.transition(batchId, 'ingesting_host').ok).toBe(true);
  });

  it('writeEntry/writeFallbackMetadata new-file after-rename fsync failure is commit_unknown, not ordinary write failure', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const batchId = `b_${'d'.repeat(40)}`;
    spool.fsyncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    const write = spool.writeEntry(baseEntry({ batchId, state: 'buffered' }));
    expect(write.ok).toBe(false);
    expect(write.reason).toBe('commit_unknown');
    expect(write.commitUnknown).toBe(true);
    expect(write.durabilityDegraded).toBe(true);
    expect(existsSync(join(home, 'opencode-plugin-spool', `${batchId}.json`))).toBe(true);

    const home2 = tempHome();
    const spool2 = new ExtractionSpool({ home: home2, now: () => NOW });
    spool2.fsyncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    const metadata = createFallbackMetadataInput({
      batchId: `b_${'e'.repeat(40)}`, requestIdH: 'h', requestIdFb: 'fb', omissionReason: 'capacity', now: NOW,
    });
    const mw = spool2.writeFallbackMetadata(metadata);
    expect(mw.ok).toBe(false);
    expect(mw.reason).toBe('commit_unknown');
    expect(mw.commitUnknown).toBe(true);
    expect(mw.deadLettered).toBe(false);
    expect(spool2.stats.spoolDeadLetter).toBe(0);
    expect(existsSync(join(home2, 'opencode-plugin-spool', `${metadata.batchId}.json`))).toBe(true);
    expect(spool2.reconcileCommitUnknown(metadata.batchId)).toMatchObject({
      ok: true, resolution: 'file_readback', state: 'fallback_metadata',
    });
  });

  it('metadata reserve/write failure is audit-only and preserves pre-existing live entries', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const dir = join(home, 'opencode-plugin-spool');
    const liveStates = ['unknown', 'sent', 'awaiting_b1_sidecar'];
    const liveEntries = liveStates.map((state, index) => baseEntry({
      batchId: `b_${(100 + index).toString(16).padStart(40, '0')}`,
      state,
      ...(state === 'awaiting_b1_sidecar' ? { awaitingSince: NOW } : {}),
      chunks: [{ sourceChunkId: `c_${index}`, text: `live-${state}` }],
    }));
    for (const entry of liveEntries) {
      expect(spool.writeEntry(entry).ok).toBe(true);
    }
    const beforeBytes = new Map(liveEntries.map((entry) => [
      entry.batchId,
      readFileSync(join(dir, `${entry.batchId}.json`), 'utf8'),
    ]));
    for (let index = 0; index < B1_SPOOL_METADATA_RESERVE_ENTRIES; index += 1) {
      const metadata = createFallbackMetadataInput({
        batchId: `b_m${index.toString(16).padStart(39, '0')}`,
        requestIdH: `opc_m_h_${index}`,
        requestIdFb: `opc_m_fb_${index}`,
        omissionReason: 'capacity',
        now: NOW + index,
      });
      expect(spool.writeFallbackMetadata(metadata).ok).toBe(true);
    }
    // Reserve full: targeting an existing live batch must fail audit-only and preserve old file.
    for (const live of liveEntries) {
      const before = beforeBytes.get(live.batchId);
      const attempt = spool.writeFallbackMetadata(createFallbackMetadataInput({
        batchId: live.batchId,
        requestIdH: live.requestIdH,
        requestIdFb: live.requestIdFb,
        omissionReason: 'chunks_oversize',
        now: NOW + 50,
      }));
      expect(attempt.ok).toBe(false);
      expect(attempt.reason).toBe('metadata_reserve_full');
      expect(attempt.deadLettered).toBe(true);
      expect(spool.getEntry(live.batchId)).toEqual(live);
      expect(readFileSync(join(dir, `${live.batchId}.json`), 'utf8')).toBe(before);
    }
    // Non-full conflict: old live entry preserved, no dead-letter deletion.
    const home2 = tempHome();
    const spool2 = new ExtractionSpool({ home: home2, now: () => NOW });
    const live = baseEntry({ batchId: `b_${'7'.repeat(40)}`, state: 'unknown', chunks: [{ sourceChunkId: 'c_1', text: 'keep' }] });
    expect(spool2.writeEntry(live).ok).toBe(true);
    const liveBefore = readFileSync(join(home2, 'opencode-plugin-spool', `${live.batchId}.json`), 'utf8');
    const conflict = spool2.writeFallbackMetadata(createFallbackMetadataInput({
      batchId: live.batchId, requestIdH: live.requestIdH, requestIdFb: live.requestIdFb, omissionReason: 'capacity', now: NOW,
    }));
    expect(conflict.ok).toBe(false);
    expect(conflict.reason).toBe('existing_entry_conflict');
    expect(spool2.getEntry(live.batchId)).toEqual(live);
    expect(readFileSync(join(home2, 'opencode-plugin-spool', `${live.batchId}.json`), 'utf8')).toBe(liveBefore);

    // Fault injection: atomicWrite failure on replacing metadata preserves old bytes.
    const home3 = tempHome();
    const spool3 = new ExtractionSpool({ home: home3, now: () => NOW });
    const m = createFallbackMetadataInput({
      batchId: `b_${'8'.repeat(40)}`, requestIdH: 'h', requestIdFb: 'fb', omissionReason: 'capacity', now: NOW,
    });
    expect(spool3.writeFallbackMetadata(m).ok).toBe(true);
    const mFile = join(home3, 'opencode-plugin-spool', `${m.batchId}.json`);
    const mBefore = readFileSync(mFile, 'utf8');
    spool3.atomicWrite = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    const failed = spool3.writeFallbackMetadata({ ...m, omissionReason: 'entry_oversize' });
    expect(failed).toMatchObject({ ok: false, reason: 'metadata_write_failed', deadLettered: true });
    expect(readFileSync(mFile, 'utf8')).toBe(mBefore);
    expect(spool3.stats.spoolMetadataWriteFailed).toBeGreaterThanOrEqual(1);
  });

  it('rejects direct writes of terminal ack/dead_letter and metadata extra fields', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    expect(spool.writeEntry(baseEntry({ state: 'ack' }))).toMatchObject({ ok: false, reason: 'terminal_state_not_writable' });
    expect(spool.writeEntry(baseEntry({ state: 'dead_letter' }))).toMatchObject({ ok: false, reason: 'terminal_state_not_writable' });
    const metadata = createFallbackMetadataInput({
      batchId: `b_${'9'.repeat(40)}`, requestIdH: 'h', requestIdFb: 'fb', omissionReason: 'capacity', now: NOW,
    });
    expect(spool.writeFallbackMetadata({ ...metadata, unexpectedField: true })).toMatchObject({ ok: false, reason: 'metadata_extra_fields' });
    expect(spool.getEntry(metadata.batchId)).toBeNull();
  });

  it('recover validates awaiting candidates round-trip and unlinks files even on batch/path mismatch', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const dir = join(home, 'opencode-plugin-spool');
    spool.ensureDir();
    const awaitingBad = {
      ...baseEntry({ batchId: `b_${'a'.repeat(40)}`, state: 'awaiting_b1_sidecar', awaitingSince: NOW }),
      candidatesEncoding: 'json',
      candidatesJson: '{"kind":"fact"}',
      candidatesBase64: null,
      candidatesHash: '0'.repeat(64),
    };
    writeFileSync(join(dir, `${awaitingBad.batchId}.json`), JSON.stringify(awaitingBad));
    const mismatch = baseEntry({ batchId: `b_${'b'.repeat(40)}`, state: 'terminal_failed', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    writeFileSync(join(dir, `b_${'c'.repeat(40)}.json`), JSON.stringify(mismatch));
    const summary = spool.recover({ now: NOW + 1 });
    expect(summary.deadLettered).toBeGreaterThanOrEqual(2);
    expect(spool.getEntry(awaitingBad.batchId)).toBeNull();
    expect(existsSync(join(dir, `b_${'c'.repeat(40)}.json`))).toBe(false);
    expect(summary.actions.some((action) => action.reason && action.reason.includes('candidates_'))).toBe(true);
  });

  it('enforceCapacity during recover filters summary.retained and counts for total/data quota dead-letters', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const dir = join(home, 'opencode-plugin-spool');
    spool.ensureDir();
    for (let index = 0; index < 260; index += 1) {
      const batchId = `b_${index.toString(16).padStart(40, '0')}`;
      const entry = baseEntry({ batchId, state: 'buffered', createdAt: NOW - 1000 + index, expiresAt: NOW - 1000 + index + B1_SPOOL_TTL_MS });
      writeFileSync(join(dir, `${batchId}.json`), JSON.stringify(entry));
    }
    const summary = spool.recover({ now: NOW });
    expect(summary.retained.length).toBeLessThanOrEqual(B1_SPOOL_DATA_MAX_ENTRIES);
    expect(summary.retained).toHaveLength(B1_SPOOL_DATA_MAX_ENTRIES);
    expect(summary.deadLettered).toBe(260 - B1_SPOOL_DATA_MAX_ENTRIES);
    expect(spool.listEntries()).toHaveLength(B1_SPOOL_DATA_MAX_ENTRIES);
    expect(summary.retained.every((item) => safeEntryExists(spool, item.batchId))).toBe(true);
  });

  it('treats after-rename chmod failure as commit_unknown and blocks ack/dead_letter transitions until reconcile', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const batchId = `b_${'f'.repeat(40)}`;
    const originalChmodFile = spool.chmodFile.bind(spool);
    spool.chmodFile = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
    const write = spool.writeEntry(baseEntry({ batchId, state: 'buffered' }));
    expect(write.ok).toBe(false);
    expect(write.reason).toBe('commit_unknown');
    expect(write.commitUnknown).toBe(true);
    expect(write.durabilityDegraded).toBe(true);
    expect(write.writeErrorCode).toBe('EPERM');
    expect(spool.durability.degraded).toBe(true);
    expect(spool.durability.lastErrorCode).toBe('EPERM');
    expect(spool.durability.commitUnknown).toBe(true);
    const file = join(home, 'opencode-plugin-spool', `${batchId}.json`);
    expect(existsSync(file)).toBe(true);
    const blockedDead = spool.transition(batchId, 'dead_letter');
    expect(blockedDead).toMatchObject({
      ok: false,
      reason: 'commit_unknown_reconcile_required',
      commitUnknown: true,
    });
    expect(existsSync(file)).toBe(true);
    expect(spool.getDeadLetterAudit()).toHaveLength(0);
    spool.chmodFile = originalChmodFile;
    const reconciled = spool.reconcileCommitUnknown(batchId);
    expect(reconciled).toMatchObject({ ok: true, resolution: 'file_readback', state: 'buffered' });
    expect(spool.transition(batchId, 'dead_letter').ok).toBe(true);
    expect(existsSync(file)).toBe(false);

    // ack transition is also blocked before unlink while commitUnknown marker exists.
    const home2 = tempHome();
    const spool2 = new ExtractionSpool({ home: home2, now: () => NOW });
    const ackId = `b_${'9'.repeat(40)}`;
    const terminal = baseEntry({ batchId: ackId, state: 'host_terminal' });
    expect(spool2.writeEntry(terminal).ok).toBe(true);
    const originalFsync = spool2.fsyncDir.bind(spool2);
    spool2.fsyncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    const failedRewrite = spool2.writeEntry({ ...terminal, updatedAt: NOW + 1 });
    expect(failedRewrite).toMatchObject({ ok: false, reason: 'commit_unknown', commitUnknown: true });
    const ackFile = join(home2, 'opencode-plugin-spool', `${ackId}.json`);
    expect(existsSync(ackFile)).toBe(true);
    const blockedAck = spool2.transition(ackId, 'ack');
    expect(blockedAck).toMatchObject({
      ok: false,
      reason: 'commit_unknown_reconcile_required',
      commitUnknown: true,
    });
    expect(existsSync(ackFile)).toBe(true);
    expect(spool2.stats.spoolAcked).toBe(0);
    spool2.fsyncDir = originalFsync;
    expect(spool2.reconcileCommitUnknown(ackId)).toMatchObject({ ok: true, state: 'host_terminal' });
    expect(spool2.transition(ackId, 'ack').ok).toBe(true);
    expect(existsSync(ackFile)).toBe(false);
  });

  it('win32 platform skips directory fsync explicitly while writes succeed and fault injection still works', () => {
    const home = tempHome();
    let directoryFsCalls = 0;
    const spool = new ExtractionSpool({
      home,
      now: () => NOW,
      platform: 'win32',
      directoryFs: {
        open: () => { directoryFsCalls += 1; return 77; },
        fsync: () => { directoryFsCalls += 1; },
        close: () => { directoryFsCalls += 1; },
      },
    });
    expect(spool.durability).toMatchObject({
      degraded: false,
      commitUnknown: false,
      directorySyncSupported: false,
      directorySyncUnsupported: true,
      directorySyncMode: 'unsupported_win32',
      directorySyncSkipped: 0,
    });
    const batchId = `b_${'e'.repeat(40)}`;
    const entry = baseEntry({ batchId, state: 'buffered', chunks: [{ sourceChunkId: 'c_1', text: 'win' }] });
    const write = spool.writeEntry(entry);
    expect(write.ok).toBe(true);
    expect(spool.getEntry(batchId)).toMatchObject({ batchId, state: 'buffered' });
    expect(spool.durability.degraded).toBe(false);
    expect(spool.durability.errors).toBe(0);
    expect(spool.durability.directorySyncSupported).toBe(false);
    expect(spool.durability.directorySyncUnsupported).toBe(true);
    expect(spool.durability.directorySyncMode).toBe('unsupported_win32');
    expect(spool.durability.directorySyncSkipped).toBeGreaterThanOrEqual(1);
    expect(directoryFsCalls).toBe(0);
    // Directory fsync unsupported is explicit, not a degraded I/O failure.
    expect(existsSync(join(home, 'opencode-plugin-spool', `${batchId}.json`))).toBe(true);

    // Replacing fsyncDir with a real I/O failure still yields commit_unknown
    // (the win32 skip must not neutralize fault-injection regressions).
    const originalFsync = spool.fsyncDir.bind(spool);
    spool.fsyncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    const failing = spool.writeEntry({ ...entry, updatedAt: NOW + 1 });
    expect(failing.ok).toBe(false);
    expect(failing.reason).toBe('commit_unknown');
    expect(failing.reason).not.toBe('write_failed');
    expect(failing.commitUnknown).toBe(true);
    expect(failing.durable).toBe(false);
    expect(failing.durabilityDegraded).toBe(true);
    expect(failing.fileMayContainNewState).toBe(true);
    expect(spool.durability.degraded).toBe(true);
    expect(spool.durability.commitUnknown).toBe(true);
    const file = join(home, 'opencode-plugin-spool', `${batchId}.json`);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).updatedAt).toBe(NOW + 1);
    expect(spool.commitUnknownFiles.has(file)).toBe(true);
    expect(spool.transition(batchId, 'dead_letter')).toMatchObject({
      ok: false,
      reason: 'commit_unknown_reconcile_required',
      commitUnknown: true,
    });
    spool.fsyncDir = originalFsync;
    expect(spool.reconcileCommitUnknown(batchId)).toMatchObject({ ok: true, state: 'buffered' });
    expect(spool.commitUnknownFiles.size).toBe(0);
  });

  it('builds atomicWrite temp paths with basename on both POSIX and Windows separators', () => {
    const batchId = `b_${'f'.repeat(40)}`;
    const targetName = `${batchId}.json`;
    const posixDir = '/tmp/mebular-home/opencode-plugin-spool';
    const posixTarget = pathPosix.join(posixDir, targetName);
    const posixTmp = spoolTemporaryFilePath(posixDir, posixTarget, {
      path: pathPosix,
      nonce: '1234-abcd',
    });
    expect(pathPosix.dirname(posixTmp)).toBe(posixDir);
    expect(pathPosix.basename(posixTmp)).toBe(`.${targetName}.tmp-1234-abcd`);
    expect(pathPosix.relative(posixDir, posixTmp)).toBe(`.${targetName}.tmp-1234-abcd`);

    const winDir = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\mebular-home\\opencode-plugin-spool';
    const winTarget = pathWin32.join(winDir, targetName);
    const winTmp = spoolTemporaryFilePath(winDir, winTarget, {
      path: pathWin32,
      nonce: '1234-abcd',
    });
    expect(pathWin32.dirname(winTmp)).toBe(winDir);
    expect(pathWin32.basename(winTmp)).toBe(`.${targetName}.tmp-1234-abcd`);
    const relative = pathWin32.relative(winDir, winTmp);
    expect(relative).toBe(`.${targetName}.tmp-1234-abcd`);
    expect(relative).not.toContain(':');
    expect(relative).not.toContain('\\');
    expect(relative).not.toContain('/');
    expect(pathWin32.isAbsolute(relative)).toBe(false);

    // Also accept forward-slash Windows target paths without leaking directories.
    const mixedTarget = `C:/Users/RUNNER~1/AppData/Local/Temp/mebular-home/opencode-plugin-spool/${targetName}`;
    const mixedTmp = spoolTemporaryFilePath(winDir, mixedTarget, {
      path: pathWin32,
      nonce: '1234-abcd',
    });
    expect(pathWin32.dirname(mixedTmp)).toBe(winDir);
    expect(pathWin32.basename(mixedTmp)).toBe(`.${targetName}.tmp-1234-abcd`);
  });

  it('POSIX directory open/fsync/close errno errors are fail-closed commit_unknown, never unsupported', () => {
    const codes = ['EPERM', 'EACCES', 'EINVAL', 'EBADF', 'EIO', 'ENOSPC'];
    const phases = ['open', 'fsync', 'close'];
    for (let caseIndex = 0; caseIndex < codes.length * phases.length; caseIndex += 1) {
      const code = codes[caseIndex % codes.length];
      const phase = phases[Math.floor(caseIndex / codes.length)];
      const home = tempHome();
      let opened = 0;
      let closed = 0;
      const failure = () => Object.assign(new Error(code), { code });
      const spool = new ExtractionSpool({
        home,
        now: () => NOW,
        platform: 'darwin',
        directoryFs: {
          open: () => {
            opened += 1;
            if (phase === 'open') throw failure();
            return 101;
          },
          fsync: () => {
            if (phase === 'fsync') throw failure();
          },
          close: () => {
            closed += 1;
            if (phase === 'close') throw failure();
          },
        },
      });
      const batchId = `b_${(caseIndex + 1).toString(16).padStart(40, '0')}`;
      const write = spool.writeEntry(baseEntry({
        batchId,
        state: 'buffered',
        chunks: [{ sourceChunkId: 'c_secret', text: 'secret-path-content' }],
      }));
      expect({ code, phase, ok: write.ok }).toEqual({ code, phase, ok: false });
      expect(write.reason).toBe('commit_unknown');
      expect(write.commitUnknown).toBe(true);
      expect(write.durable).toBe(false);
      expect(write.durabilityDegraded).toBe(true);
      expect(write.writeErrorCode).toBe(code);
      expect(spool.durability.degraded).toBe(true);
      expect(spool.durability.errors).toBeGreaterThanOrEqual(1);
      expect(spool.durability.lastErrorCode).toBe(code);
      expect(spool.durability.commitUnknown).toBe(true);
      expect(spool.durability.directorySyncSupported).toBe(true);
      expect(spool.durability.directorySyncUnsupported).toBe(false);
      expect(spool.durability.directorySyncMode).toBe('fsync_dir');
      expect(spool.durability.directorySyncSkipped).toBe(0);
      expect(spool.commitUnknownFiles.size).toBe(1);
      // Durability metadata is sanitized (stable errno code only, no path/content).
      const durabilityText = JSON.stringify(spool.durability);
      expect(durabilityText).not.toContain(home);
      expect(durabilityText).not.toContain('secret-path-content');
      expect(durabilityText).not.toContain('c_secret');
      expect(opened).toBe(1);
      expect(closed).toBe(phase === 'open' ? 0 : 1);
      const file = join(home, 'opencode-plugin-spool', `${batchId}.json`);
      expect(existsSync(file)).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8')).state).toBe('buffered');
      const blocked = spool.transition(batchId, 'dead_letter');
      expect(blocked).toMatchObject({
        ok: false,
        reason: 'commit_unknown_reconcile_required',
        commitUnknown: true,
      });
      expect(existsSync(file)).toBe(true);
      expect(spool.getDeadLetterAudit()).toHaveLength(0);
      expect(spool.reconcileCommitUnknown(batchId)).toMatchObject({
        ok: true,
        commitResolved: true,
        resolution: 'file_readback',
        state: 'buffered',
      });
      expect(spool.commitUnknownFiles.size).toBe(0);
      expect(spool.durability.commitUnknown).toBe(false);
      expect(spool.durability.degraded).toBe(true);
    }
  });

  it('reports durability degradation explicitly on fsync/unlink failure', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const entry = baseEntry({ batchId: `b_${'d'.repeat(40)}`, state: 'buffered' });
    spool.fsyncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    const written = spool.writeEntry(entry);
    expect(written.ok).toBe(false);
    expect(written.reason).toBe('commit_unknown');
    expect(written.commitUnknown).toBe(true);
    expect(spool.durability.degraded).toBe(true);
    expect(spool.durability.errors).toBeGreaterThanOrEqual(1);
    expect(spool.durability.lastErrorCode).toBe('EIO');
    const file = join(home, 'opencode-plugin-spool', `${entry.batchId}.json`);
    expect(() => spool.unlinkEntryFile(file)).toThrow();
  });
});

describe('candidates codec and caps', () => {
  it('matches independent fixed gzip bytes vector with OS=255 and zero mtime/XFL', () => {
    const input = '[{"data":{"object":"VS Code"},"kind":"fact"}]';
    const expected = Buffer.from(
      'H4sIAAAAAAAA/4uuVkpJLElUsqpWyk/KSk0uUbJSCgtWcM5PSVWq1VHKzsxLUbJSSktMLlGqjQUAyBdUhi0AAAA=',
      'base64',
    );
    const actual = gzipDeterministic(input);
    expect(actual.equals(expected)).toBe(true);
    expect([...actual.subarray(0, 10)]).toEqual([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0xff]);
  });

  it('stores small candidates as canonical candidatesJson with hash and round-trip', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const entry = baseEntry({ state: 'generated', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    expect(spool.writeEntry(entry).ok).toBe(true);
    const candidates = [{ kind: 'fact', data: { object: 'VS Code', subject: 'user', predicate: 'editor' } }];
    const stored = spool.storeCandidates(entry, candidates);
    expect(stored.ok).toBe(true);
    expect(stored.encoding).toBe('json');
    const persisted = spool.getEntry(entry.batchId);
    expect(persisted.state).toBe('candidates_stored');
    expect(persisted.candidatesEncoding).toBe('json');
    expect(typeof persisted.candidatesJson).toBe('string');
    expect(persisted.candidatesBase64).toBeNull();
    expect(persisted.candidatesHash).toBe(sha256(persisted.candidatesJson));
    expect(canonicalJsonStrict(JSON.parse(persisted.candidatesJson))).toBe(persisted.candidatesJson);
    const decoded = decodeCandidatesFromEntry(persisted);
    expect(decoded.ok).toBe(true);
    expect(decoded.candidates).toEqual(candidates);
    expect(decoded.areaBytes).toBe(Buffer.byteLength(JSON.stringify(persisted.candidatesJson), 'utf8'));
    expect(decoded.entryBytes).toBeLessThanOrEqual(B1_SPOOL_ENTRY_MAX_BYTES);
  });

  it('uses gzip+base64-v1 fixed parameters when JSON escapes exceed 128KiB or raw >128KiB', () => {
    const escaped = [{ kind: 'fact', data: { q: '"'.repeat(40_000) } }];
    const canonicalRaw = canonicalJsonStrict(escaped);
    expect(Buffer.byteLength(canonicalRaw, 'utf8')).toBeLessThanOrEqual(128 * 1024);
    expect(Buffer.byteLength(JSON.stringify(canonicalRaw), 'utf8')).toBeGreaterThan(B1_SPOOL_CANDIDATES_AREA_MAX_BYTES);
    const encoded = encodeCandidates(escaped);
    expect(encoded.ok).toBe(true);
    expect(encoded.encoding).toBe('gzip+base64-v1');
    expect(encoded.candidatesJson).toBeNull();
    expect(encoded.areaBytes).toBeLessThanOrEqual(B1_SPOOL_CANDIDATES_AREA_MAX_BYTES);
    const compressed = decodeBase64Strict(encoded.candidatesBase64);
    expect(compressed).not.toBeNull();
    expect(encoded.candidatesBase64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/u);
    // RFC1952 header: magic, CM deflate, FLG=0, MTIME=0, XFL=0, OS=255.
    expect([...compressed.subarray(0, 10)]).toEqual([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0xff]);
    expect(gzipDeterministic(Buffer.from(canonicalRaw, 'utf8')).equals(compressed)).toBe(true);
    const entry = {
      ...baseEntry({ state: 'candidates_stored' }),
      candidatesEncoding: encoded.encoding,
      candidatesJson: null,
      candidatesBase64: encoded.candidatesBase64,
      candidatesHash: encoded.candidatesHash,
    };
    const decoded = decodeCandidatesFromEntry(entry);
    expect(decoded.ok).toBe(true);
    expect(decoded.encoding).toBe('gzip+base64-v1');
    expect(decoded.candidates).toEqual(escaped);
  });

  it('accepts exactly 512KiB canonical raw and rejects 512KiB+1 before any storage/send', () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => NOW });
    const probe = canonicalJsonStrict([{ kind: 'fact', data: { q: '' } }]);
    const fixed = Buffer.byteLength(probe, 'utf8');
    const fillExactly = 512 * 1024 - fixed;
    const exact = [{ kind: 'fact', data: { q: 'a'.repeat(fillExactly) } }];
    const canonicalExact = canonicalJsonStrict(exact);
    expect(Buffer.byteLength(canonicalExact, 'utf8')).toBe(B1_SPOOL_CANDIDATES_UNCOMPRESSED_MAX_BYTES);
    const encodedExact = encodeCandidates(exact);
    expect(encodedExact.ok).toBe(true);
    expect(encodedExact.encoding).toBe('gzip+base64-v1');
    expect(encodedExact.rawBytes).toBe(512 * 1024);
    const entry = baseEntry({ state: 'generated', chunks: [{ sourceChunkId: 'c_1', text: 'x' }] });
    expect(spool.writeEntry(entry).ok).toBe(true);
    const stored = spool.storeCandidates(entry, exact);
    expect(stored.ok).toBe(true);
    const decoded = decodeCandidatesFromEntry(spool.getEntry(entry.batchId));
    expect(decoded.ok).toBe(true);
    expect(decoded.rawBytes).toBe(512 * 1024);

    const plusOne = [{ kind: 'fact', data: { q: 'a'.repeat(fillExactly + 1) } }];
    expect(Buffer.byteLength(canonicalJsonStrict(plusOne), 'utf8')).toBe(512 * 1024 + 1);
    const rejected = encodeCandidates(plusOne);
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBe('candidates_uncompressed_oversize');
    expect(rejected.fallbackHeuristic).toBe(true);
    expect(rejected.metric).toBe('spool_candidates_uncompressed_oversize_fallback_heuristic');
    // Highly compressible oversize is still rejected (no high-compression bypass).
    const highlyCompressible = [{ kind: 'fact', data: { q: 'a'.repeat(600_000) } }];
    expect(encodeCandidates(highlyCompressible).ok).toBe(false);
    const entry2 = baseEntry({ batchId: `b_${'0'.repeat(40)}`, state: 'generated', chunks: [{ sourceChunkId: 'c_2', text: 'y' }] });
    expect(spool.writeEntry(entry2).ok).toBe(true);
    const fallback = spool.storeCandidates(entry2, highlyCompressible);
    expect(fallback).toMatchObject({
      ok: false,
      fallbackHeuristic: true,
      sameBatchId: entry2.batchId,
      sameRequestIdFb: entry2.requestIdFb,
    });
    expect(spool.stats.spoolCandidatesOversizeFallbackHeuristic).toBeGreaterThanOrEqual(1);
    // Entry remains untouched (no candidates stored, no send).
    expect(spool.getEntry(entry2.batchId).state).toBe('generated');
    expect(spool.getEntry(entry2.batchId).candidatesJson).toBeNull();
  });

  it('rejects tampered JSON/gzip/hash/round-trip, decompression bombs and entry oversize', () => {
    const candidates = [{ kind: 'fact', data: { q: 'hello' } }];
    const encoded = encodeCandidates(candidates);
    const base = {
      ...baseEntry({ state: 'candidates_stored' }),
      candidatesEncoding: encoded.encoding,
      candidatesJson: encoded.candidatesJson,
      candidatesBase64: encoded.candidatesBase64,
      candidatesHash: encoded.candidatesHash,
    };
    expect(decodeCandidatesFromEntry(base).ok).toBe(true);
    // Hash mismatch.
    expect(decodeCandidatesFromEntry({ ...base, candidatesHash: '0'.repeat(64) }).ok).toBe(false);
    // Non-canonical JSON with matching hash -> round-trip failure.
    const nonCanonical = '{"kind":"fact","data":{"q":"hello"}}';
    expect(decodeCandidatesFromEntry({
      ...base,
      candidatesJson: nonCanonical,
      candidatesHash: sha256(nonCanonical),
    })).toMatchObject({ ok: false, reason: 'candidates_roundtrip_invalid' });
    // Missing candidatesJson in json encoding (old/broken entry).
    expect(decodeCandidatesFromEntry({ ...base, candidatesJson: null })).toMatchObject({ ok: false, reason: 'candidates_json_invalid' });
    // Gzip branch tampering.
    const big = [{ kind: 'fact', data: { q: 'x'.repeat(140_000) } }];
    const gz = encodeCandidates(big);
    expect(gz.encoding).toBe('gzip+base64-v1');
    const gzEntry = {
      ...baseEntry({ state: 'candidates_stored' }),
      candidatesEncoding: gz.encoding,
      candidatesJson: null,
      candidatesBase64: gz.candidatesBase64,
      candidatesHash: gz.candidatesHash,
    };
    expect(decodeCandidatesFromEntry(gzEntry).ok).toBe(true);
    expect(decodeCandidatesFromEntry({ ...gzEntry, candidatesHash: '1'.repeat(64) }).ok).toBe(false);
    expect(decodeCandidatesFromEntry({ ...gzEntry, candidatesBase64: `${gz.candidatesBase64.slice(0, -1)}!` }).ok).toBe(false);
    // Non-schema:1 and unknown state are not decodable.
    expect(decodeCandidatesFromEntry({ ...base, schema: 2 })).toMatchObject({ ok: false, reason: 'invalid_schema' });
    // Decompression output cap (512KiB+1).
    const bombJson = Buffer.concat([
      Buffer.from('[{"kind":"fact","data":{"q":"'),
      Buffer.alloc(512 * 1024, 0x61),
      Buffer.from('"}}]'),
    ]);
    expect(bombJson.length).toBeGreaterThan(512 * 1024);
    const bombGzip = gzipDeterministic(bombJson);
    expect(bombGzip.length).toBeLessThan(B1_SPOOL_CANDIDATES_COMPRESSED_MAX_BYTES);
    const bombB64 = bombGzip.toString('base64');
    const bombEntry = {
      ...baseEntry({ state: 'candidates_stored' }),
      candidatesEncoding: 'gzip+base64-v1',
      candidatesJson: null,
      candidatesBase64: bombB64,
      candidatesHash: sha256(bombJson),
    };
    const bombResult = decodeCandidatesFromEntry(bombEntry);
    expect(bombResult.ok).toBe(false);
    // Entry JSON >384KiB.
    expect(decodeCandidatesFromEntry({ ...base, extraPadding: 'p'.repeat(390 * 1024) })).toMatchObject({ ok: false, reason: 'entry_oversize' });
    // Candidates area serialized >128KiB.
    const hugeArea = decodeCandidatesFromEntry({
      ...base,
      candidatesJson: `"${'"'.repeat(130 * 1024)}"`,
      candidatesHash: '0'.repeat(64),
    });
    expect(hugeArea.ok).toBe(false);
    expect([B1_SPOOL_CANDIDATES_AREA_MAX_BYTES, B1_SPOOL_CANDIDATES_UNCOMPRESSED_MAX_BYTES]).toEqual([128 * 1024, 512 * 1024]);
  });
});

describe('batch chunk selection/identity and parser split', () => {
  it('selects user+assistant only, newest N, trims oldest chunks to 192KiB and keeps trimmed fingerprints', () => {
    const chunks = [];
    for (let index = 0; index < 16; index += 1) {
      chunks.push({
        messageId: `m${index}`,
        role: index === 5 ? 'tool' : index % 2 === 0 ? 'user' : 'assistant',
        text: `message ${index}`,
        at: 1000 + index,
      });
    }
    const selected = prepareBatchChunks({ agentId: 'agent', threadId: 'thread', chunks, maxCaptureMessages: 3 });
    expect(selected.ok).toBe(true);
    // Fixed internal 12 window: user-configurable maxCaptureMessages is ignored.
    expect(selected.chunks).toHaveLength(12);
    expect(selected.deferredChunks).toHaveLength(3);
    expect(selected.trimmedChunks).toHaveLength(3);
    expect(selected.metric).toBe('batch_chunks_trimmed_to_cap');
    expect(selected.chunks.some((chunk) => chunk.role === 'tool')).toBe(false);
    expect(selected.chunks.map((chunk) => chunk.messageId)).toEqual([
      'm3', 'm4', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12', 'm13', 'm14', 'm15',
    ]);
    expect(selected.chunks[0].messageId).toBe('m3');
    expect(selected.chunks.at(-1).messageId).toBe('m15');
    // Stable sourceChunkId formula.
    const first = selected.chunks[0];
    const expected = `c_${sha256(`agent\u0000thread\u0000m3\u0000assistant\u00000\u0000${sha256(first.text)}`).slice(0, 40)}`;
    expect(first.sourceChunkId).toBe(expected);
    expect(first.contentHash).toBe(sha256(first.text));

    // Trim oldest until serialized chunks <= 192KiB.
    const bigChunks = [];
    for (let index = 0; index < 5; index += 1) {
      bigChunks.push({
        messageId: `b${index}`,
        role: 'user',
        text: String.fromCharCode(97 + index).repeat(100 * 1024),
        at: 1000 + index,
      });
    }
    const trimmed = prepareBatchChunks({ agentId: 'agent', threadId: 'thread', chunks: bigChunks });
    expect(trimmed.ok).toBe(true);
    expect(trimmed.chunksTrimmedToCap).toBe(true);
    expect(trimmed.trimmedChunks.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(trimmed.chunks), 'utf8')).toBeLessThanOrEqual(192 * 1024);
    expect(trimmed.metric).toBe('batch_chunks_trimmed_to_cap');
    expect(trimmed.deferredChunks.length).toBe(trimmed.trimmedChunks.length);
    expect(trimmed.deferredChunks.length).toBeGreaterThan(0);
    expect(trimmed.deferredChunks[0].text.length).toBeGreaterThan(0);

    // Single oversized chunk -> chunks_oversize fallback metadata signal.
    const oversized = prepareBatchChunks({
      agentId: 'agent',
      threadId: 'thread',
      chunks: [{ messageId: 'u1', role: 'user', text: 'z'.repeat(200 * 1024), at: 1 }],
    });
    expect(oversized.ok).toBe(false);
    expect(oversized.omissionReason).toBe('chunks_oversize');
    expect(B1_SPOOL_DATA_MAX_ENTRIES).toBe(252);
  });

  it('computes batchKey without extractor/mode/at but with contract host_b1', () => {
    const chunks = prepareBatchChunks({
      agentId: 'agent',
      threadId: 'thread',
      chunks: [
        { messageId: 'u1', role: 'user', text: 'I prefer VS Code', at: 100 },
        { messageId: 'a1', role: 'assistant', text: 'Noted', at: 200 },
      ],
    }).chunks;
    const a = computeBatchIdentity({ agentId: 'agent', threadId: 'thread', chunks });
    const b = computeBatchIdentity({
      agentId: 'agent',
      threadId: 'thread',
      chunks: chunks.map((chunk) => ({ ...chunk, at: 999999 })),
    });
    expect(a.batchKey).toBe(b.batchKey);
    expect(a.batchId).toBe(b.batchId);
    expect(a.requestIdH).toBe(`opc_${a.batchKey}_h`);
    expect(a.requestIdFb).toBe(`opc_${a.batchKey}_fb`);
    expect(a.requestIdH).not.toBe(a.requestIdFb);
    expect(a.batchId).toBe(`b_${a.batchKey.slice(0, 40)}`);
    const changedChunks = prepareBatchChunks({
      agentId: 'agent',
      threadId: 'thread',
      chunks: [
        { messageId: 'u1', role: 'user', text: 'I prefer VS Code!', at: 100 },
        { messageId: 'a1', role: 'assistant', text: 'Noted', at: 200 },
      ],
    }).chunks;
    const c = computeBatchIdentity({ agentId: 'agent', threadId: 'thread', chunks: changedChunks });
    expect(c.batchId).not.toBe(a.batchId);
  });

  it('splits empty_valid vs invalid output classes', () => {
    expect(parseHostExtractionOutput('[]')).toEqual({ kind: 'empty_valid', candidates: [] });
    expect(parseHostExtractionOutput('{"candidates":[]}')).toEqual({ kind: 'empty_valid', candidates: [] });
    expect(parseHostExtractionOutput('```json\n[]\n```')).toEqual({ kind: 'empty_valid', candidates: [] });
    expect(parseHostExtractionOutput('')).toMatchObject({ kind: 'invalid', reason: 'empty_output' });
    expect(parseHostExtractionOutput('   ')).toMatchObject({ kind: 'invalid', reason: 'empty_output' });
    expect(parseHostExtractionOutput('not json')).toMatchObject({ kind: 'invalid', reason: 'invalid_json' });
    expect(parseHostExtractionOutput('{"foo":1}')).toMatchObject({ kind: 'invalid', reason: 'invalid_schema' });
    expect(parseHostExtractionOutput('[{"kind":"nope","data":{}}]')).toMatchObject({ kind: 'invalid', reason: 'all_candidates_invalid' });
    const valid = parseHostExtractionOutput('[{"kind":"preference","data":{"entity":"user","preferenceType":"editor","value":"VS Code"}}]');
    expect(valid.kind).toBe('candidates_valid');
    expect(valid.candidates).toHaveLength(1);
    expect(hostExtractionErrorToInvalid({ code: 'timeout' })).toEqual({ kind: 'invalid', reason: 'timeout' });
    expect(hostExtractionErrorToInvalid(new Error('x'))).toEqual({ kind: 'invalid', reason: 'generate_error' });
  });
});
