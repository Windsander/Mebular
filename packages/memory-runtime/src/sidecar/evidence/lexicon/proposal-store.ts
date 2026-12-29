// Unified Lexicon U3 persistent proposal store (control-plane local file only).
// Never writes memory entities, graph, outbox or event streams.
// Persists hash/ref/count-only sanitized proposals (no source sentences, no raw surface atoms).
// Uses U2 streaming gunzipBounded (16 KiB chunks, 1 MiB segment limit; reads never use full-buffer sync gunzip).

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { canonicalJsonStrict } from './lexicon-view.js';
import { gunzipBounded } from './lru-and-budget.js';
import {
  resolveHardenedProposalLimits,
  validateProposalGate,
  sanitizeProposalForPersistence,
  type HardenedProposalLimits,
  type ProposalGateOptions,
  type ProposalGateResult,
} from './proposal-gate.js';

export const PROPOSAL_STORE_FILE_PREFIX = 'proposals-';
export const PROPOSAL_STORE_FILE_SUFFIX = '.json.gz';
export const PROPOSAL_STORE_DAY_MS = 86_400_000;

export interface ProposalStoreLimits {
  readonly maxDiskBytesCompressed: number;
  readonly maxUncompressedSegmentBytes: number;
  readonly maxItems: number;
  readonly maxPerDedupKeyItems: number;
  readonly maxAdmissionsPerDay: number;
  readonly defaultTtlMs: number;
  readonly maxTtlMs: number;
  readonly maxEvidenceRefsPerProposal: number;
  readonly maxLiveUncompressedBytes: number;
  readonly gunzipChunkHighWaterMarkBytes: number;
  readonly maxProposalSurfaceCodePoints: number;
  readonly requireCanonicalRedactionUnchanged: boolean;
  readonly allowMultiWordLearnedSurfaces: boolean;
  readonly requireMachineIntegrityCredentialOnNonBuiltin: boolean;
}

export class ProposalStoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ProposalStoreError';
    this.code = code;
  }
}

export interface StoredProposalRecord {
  readonly proposalId: string;
  readonly dedupKey: string;
  readonly fingerprint: string;
  readonly status: string;
  readonly failureReason: string | null;
  readonly targetTier: string | null;
  readonly op: string | null;
  readonly target: unknown;
  readonly proposal: Readonly<Record<string, unknown>> | null;
  readonly surfaceHashes: readonly string[];
  readonly featureHash: string;
  readonly evidenceHashes: readonly string[];
  readonly ttl: { readonly createdAtEpochMs: number; readonly expiresAtEpochMs: number };
  readonly storedAtEpochMs: number;
  readonly admissionDayIndex: number;
  readonly cooldownUntilEpochMs: number | null;
  readonly quarantineUntilEpochMs: number | null;
  readonly checksum: string;
}

export interface ProposalStoreOptions {
  readonly dir: string;
  readonly limits?: Partial<ProposalStoreLimits>;
  readonly now?: () => number;
  readonly policy?: unknown;
}

export interface ProposalAdmitOptions {
  readonly nowEpochMs?: number;
  readonly status?: string;
  readonly failureReason?: string | null;
  readonly dedupKey?: string;
  readonly fingerprint?: string;
  readonly skipGate?: boolean;
  readonly gateResult?: ProposalGateResult;
  readonly gateOptions?: Omit<ProposalGateOptions, 'nowEpochMs'>;
  readonly basePacks?: readonly import('./lexicon-view.js').LexiconPack[];
  readonly candidatePacks?: readonly import('./lexicon-view.js').LexiconPack[];
  readonly policy?: unknown;
  readonly budgetPolicy?: unknown;
  readonly cooldownUntilEpochMs?: number | null;
  readonly quarantineUntilEpochMs?: number | null;
}

export interface ProposalLoadStats {
  readonly loaded: boolean;
  readonly count: number;
  readonly expiredDiscarded: number;
  readonly segmentCount: number;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function resolveLimits(options: ProposalStoreOptions): ProposalStoreLimits {
  const resolved = resolveHardenedProposalLimits({ policy: options.policy, limits: options.limits });
  if (!resolved.ok) {
    throw new ProposalStoreError('BUDGET_POLICY_INVALID', resolved.errors.join(';'));
  }
  return resolved.limits as HardenedProposalLimits;
}

function segmentFileName(index: number): string {
  return `${PROPOSAL_STORE_FILE_PREFIX}${String(index).padStart(6, '0')}${PROPOSAL_STORE_FILE_SUFFIX}`;
}

function listSegmentFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith(PROPOSAL_STORE_FILE_PREFIX) && name.endsWith(PROPOSAL_STORE_FILE_SUFFIX) && !name.includes('.tmp-'))
    .sort();
}

function recordContentForChecksum(record: Omit<StoredProposalRecord, 'checksum'>): Record<string, unknown> {
  return record as unknown as Record<string, unknown>;
}

function computeRecordChecksum(record: Omit<StoredProposalRecord, 'checksum'>): string {
  return sha256Hex(`evidence-proposal-store-record-v1\n${canonicalJsonStrict(recordContentForChecksum(record))}`);
}

export class ProposalStore {
  readonly dir: string;
  readonly limits: ProposalStoreLimits;
  private readonly nowFn: (() => number) | null;
  private records: StoredProposalRecord[] = [];
  private admissionsByDay: Record<string, number> = {};
  private loaded = false;
  private lastCompressedBytes = 0;
  private lastUncompressedBytes = 0;
  private tmpSeq = 0;

  constructor(options: ProposalStoreOptions) {
    if (!isObj(options) || typeof options.dir !== 'string' || options.dir.length === 0) {
      throw new ProposalStoreError('PROPOSAL_STORE_DIR_REQUIRED', 'dir is required');
    }
    this.dir = options.dir;
    this.limits = resolveLimits(options);
    this.nowFn = typeof options.now === 'function' ? options.now : null;
  }

  private now(override?: number): number {
    if (typeof override === 'number' && Number.isFinite(override)) return override;
    if (this.nowFn) {
      const v = this.nowFn();
      return Number.isFinite(v) ? v : 0;
    }
    return 0;
  }

  private normalizeLoadedRecord(raw: unknown): StoredProposalRecord {
    if (!isObj(raw)) throw new ProposalStoreError('PROPOSAL_STORE_CORRUPT', 'record is not object');
    const checksum = raw.checksum;
    if (typeof checksum !== 'string' || !/^[0-9a-f]{64}$/.test(checksum)) {
      throw new ProposalStoreError('PROPOSAL_STORE_CORRUPT', 'record checksum invalid');
    }
    const withoutChecksum: Record<string, unknown> = { ...raw };
    delete withoutChecksum.checksum;
    const expectedChecksum = sha256Hex(`evidence-proposal-store-record-v1\n${canonicalJsonStrict(withoutChecksum)}`);
    if (expectedChecksum !== checksum) {
      throw new ProposalStoreError('PROPOSAL_STORE_CORRUPT', 'record checksum mismatch');
    }
    const ttlRaw = raw.ttl;
    if (!isObj(ttlRaw) || typeof ttlRaw.createdAtEpochMs !== 'number' || typeof ttlRaw.expiresAtEpochMs !== 'number') {
      throw new ProposalStoreError('PROPOSAL_STORE_CORRUPT', 'record ttl invalid');
    }
    return raw as unknown as StoredProposalRecord;
  }

  async load(): Promise<ProposalLoadStats> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.dir, 0o700); } catch { /* best effort */ }
    const files = listSegmentFiles(this.dir);
    const nowEpochMs = this.now();
    let compressedTotal = 0;
    let uncompressedTotal = 0;
    let expiredDiscarded = 0;
    const loadedRecords: StoredProposalRecord[] = [];
    const admissions: Record<string, number> = {};
    for (const name of files) {
      const abs = join(this.dir, name);
      const compressedBuf = readFileSync(abs);
      compressedTotal += compressedBuf.byteLength;
      if (compressedTotal > this.limits.maxDiskBytesCompressed) {
        throw new ProposalStoreError('PROPOSAL_STORE_DISK_LIMIT_EXCEEDED', `compressed bytes ${compressedTotal} > ${this.limits.maxDiskBytesCompressed}`);
      }
      const remainingLive = this.limits.maxLiveUncompressedBytes - uncompressedTotal;
      if (remainingLive <= 0) {
        throw new ProposalStoreError('PROPOSAL_STORE_LIVE_UNCOMPRESSED_LIMIT_EXCEEDED', 'live uncompressed budget exhausted');
      }
      const maxSegment = Math.min(this.limits.maxUncompressedSegmentBytes, remainingLive);
      // Streaming bounded gunzip: enforces 1 MiB segment limit and 16 KiB chunks; reads never use full-buffer sync gunzip.
      const decompressed = await gunzipBounded(compressedBuf, {
        maxUncompressedBytes: maxSegment,
        chunkHighWaterMarkBytes: this.limits.gunzipChunkHighWaterMarkBytes,
      });
      uncompressedTotal += decompressed.byteLength;
      if (uncompressedTotal > this.limits.maxLiveUncompressedBytes) {
        throw new ProposalStoreError('PROPOSAL_STORE_LIVE_UNCOMPRESSED_LIMIT_EXCEEDED', `live uncompressed bytes ${uncompressedTotal} > ${this.limits.maxLiveUncompressedBytes}`);
      }
      let parsed: unknown;
      try { parsed = JSON.parse(decompressed.toString('utf8')) as unknown; } catch (error) {
        throw new ProposalStoreError('PROPOSAL_STORE_CORRUPT', `segment JSON parse failed: ${String((error as Error)?.message ?? error)}`);
      }
      if (!Array.isArray(parsed)) throw new ProposalStoreError('PROPOSAL_STORE_CORRUPT', 'segment root is not array');
      for (const rawRecord of parsed) {
        const record = this.normalizeLoadedRecord(rawRecord);
        if (record.ttl.expiresAtEpochMs <= nowEpochMs) {
          expiredDiscarded += 1;
          continue;
        }
        loadedRecords.push(record);
      }
    }
    for (const record of loadedRecords) {
      if (typeof record.admissionDayIndex === 'number' && Number.isFinite(record.admissionDayIndex)) {
        const key = String(Math.floor(record.admissionDayIndex));
        admissions[key] = (admissions[key] ?? 0) + 1;
      }
    }
    if (loadedRecords.length > this.limits.maxItems) {
      throw new ProposalStoreError('PROPOSAL_STORE_MAX_ITEMS_EXCEEDED_ON_LOAD', `loaded ${loadedRecords.length} > ${this.limits.maxItems}`);
    }
    const dedupCounts = new Map<string, number>();
    for (const record of loadedRecords) {
      const c = (dedupCounts.get(record.dedupKey) ?? 0) + 1;
      if (c > this.limits.maxPerDedupKeyItems) {
        throw new ProposalStoreError('PROPOSAL_STORE_DEDUP_LIMIT_EXCEEDED_ON_LOAD', `dedup ${record.dedupKey}`);
      }
      dedupCounts.set(record.dedupKey, c);
    }
    this.records = loadedRecords;
    this.admissionsByDay = admissions;
    this.loaded = true;
    this.lastCompressedBytes = compressedTotal;
    this.lastUncompressedBytes = uncompressedTotal;
    if (expiredDiscarded > 0) {
      try { this.saveRecords(this.records); } catch { /* GC memory state remains applied; disk failure surfaces on next write */ }
    }
    return {
      loaded: true,
      count: this.records.length,
      expiredDiscarded,
      segmentCount: files.length,
      compressedBytes: compressedTotal,
      uncompressedBytes: uncompressedTotal,
    };
  }

  private materializeSegments(records: readonly StoredProposalRecord[]): {
    segments: Buffer[];
    uncompressedBytes: number;
    compressedBytes: number;
  } {
    const segmentBufs: Buffer[] = [];
    let current: StoredProposalRecord[] = [];
    const flush = (): void => {
      if (current.length === 0) return;
      const json = Buffer.from(JSON.stringify(current), 'utf8');
      if (json.byteLength > this.limits.maxUncompressedSegmentBytes) {
        throw new ProposalStoreError('PROPOSAL_STORE_SEGMENT_LIMIT_EXCEEDED', `segment ${json.byteLength} > ${this.limits.maxUncompressedSegmentBytes}`);
      }
      segmentBufs.push(json);
      current = [];
    };
    for (const record of records) {
      const singleBuf = Buffer.from(JSON.stringify([record]), 'utf8');
      if (singleBuf.byteLength > this.limits.maxUncompressedSegmentBytes) {
        throw new ProposalStoreError('PROPOSAL_RECORD_EXCEEDS_SEGMENT_LIMIT', `record ${record.proposalId} exceeds segment limit`);
      }
      const candidate = [...current, record];
      const candidateBuf = Buffer.from(JSON.stringify(candidate), 'utf8');
      if (candidateBuf.byteLength > this.limits.maxUncompressedSegmentBytes) {
        flush();
        current = [record];
      } else {
        current = candidate;
      }
    }
    flush();
    const segments = segmentBufs.map((b) => gzipSync(b));
    let uncompressedTotal = 0;
    for (const b of segmentBufs) uncompressedTotal += b.byteLength;
    if (uncompressedTotal > this.limits.maxLiveUncompressedBytes) {
      throw new ProposalStoreError('PROPOSAL_STORE_LIVE_UNCOMPRESSED_LIMIT_EXCEEDED', `uncompressed ${uncompressedTotal} > ${this.limits.maxLiveUncompressedBytes}`);
    }
    let compressedTotal = 0;
    for (const s of segments) compressedTotal += s.byteLength;
    if (compressedTotal > this.limits.maxDiskBytesCompressed) {
      throw new ProposalStoreError('PROPOSAL_STORE_DISK_LIMIT_EXCEEDED', `compressed ${compressedTotal} > ${this.limits.maxDiskBytesCompressed}`);
    }
    return { segments, uncompressedBytes: uncompressedTotal, compressedBytes: compressedTotal };
  }

  private saveRecords(records: readonly StoredProposalRecord[]): { compressedBytes: number; uncompressedBytes: number; segmentCount: number } {
    const { segments, uncompressedBytes, compressedBytes } = this.materializeSegments(records);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.dir, 0o700); } catch { /* best effort */ }
    const existing = listSegmentFiles(this.dir);
    const newNames = new Set(segments.map((_, i) => segmentFileName(i)));
    const tempPaths: Array<{ tmp: string; final: string }> = [];
    try {
      for (let i = 0; i < segments.length; i += 1) {
        const finalPath = join(this.dir, segmentFileName(i));
        const tmpPath = `${finalPath}.tmp-${process.pid}-${this.tmpSeq++}`;
        writeFileSync(tmpPath, segments[i]!, { mode: 0o600 });
        try { chmodSync(tmpPath, 0o600); } catch { /* best effort */ }
        tempPaths.push({ tmp: tmpPath, final: finalPath });
      }
      for (const { tmp, final } of tempPaths) {
        renameSync(tmp, final);
        try { chmodSync(final, 0o600); } catch { /* best effort */ }
      }
      for (const oldName of existing) {
        if (!newNames.has(oldName)) {
          try { rmSync(join(this.dir, oldName), { force: true }); } catch { /* best effort */ }
        }
      }
    } catch (error) {
      for (const { tmp } of tempPaths) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
      throw error;
    }
    this.lastCompressedBytes = compressedBytes;
    this.lastUncompressedBytes = uncompressedBytes;
    return { compressedBytes, uncompressedBytes, segmentCount: segments.length };
  }

  getRecords(): readonly StoredProposalRecord[] {
    return this.records.map((r) => JSON.parse(JSON.stringify(r)) as StoredProposalRecord);
  }

  getRecord(proposalId: string): StoredProposalRecord | null {
    const found = this.records.find((r) => r.proposalId === proposalId);
    return found ? JSON.parse(JSON.stringify(found)) as StoredProposalRecord : null;
  }

  getStats(): {
    loaded: boolean;
    count: number;
    itemLimit: number;
    compressedBytes: number;
    uncompressedBytes: number;
    maxDiskBytesCompressed: number;
    maxUncompressedSegmentBytes: number;
    maxLiveUncompressedBytes: number;
    admissionsByDay: Readonly<Record<string, number>>;
  } {
    return {
      loaded: this.loaded,
      count: this.records.length,
      itemLimit: this.limits.maxItems,
      compressedBytes: this.lastCompressedBytes,
      uncompressedBytes: this.lastUncompressedBytes,
      maxDiskBytesCompressed: this.limits.maxDiskBytesCompressed,
      maxUncompressedSegmentBytes: this.limits.maxUncompressedSegmentBytes,
      maxLiveUncompressedBytes: this.limits.maxLiveUncompressedBytes,
      admissionsByDay: { ...this.admissionsByDay },
    };
  }

  gc(nowEpochMs?: number): { removed: number; remaining: number } {
    const now = this.now(nowEpochMs);
    const before = this.records.length;
    this.records = this.records.filter((r) => r.ttl.expiresAtEpochMs > now);
    const removed = before - this.records.length;
    if (removed > 0) {
      try { this.saveRecords(this.records); } catch { /* memory GC still performed; disk write failure surfaced on next admit */ }
    }
    return { removed, remaining: this.records.length };
  }

  private safeFailureReason(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    // Never persist caller-supplied free text: store a fixed reason code plus a short digest only.
    return `PROPOSAL_GATE_REJECTED:${sha256Hex(raw).slice(0, 16)}`;
  }

  private safeRecordString(raw: unknown, fallback: string): string {
    if (typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw)) return raw;
    if (typeof raw === 'string' && /^[A-Za-z0-9._:/-]{1,200}$/.test(raw)) return raw;
    return fallback;
  }

  private buildRecord(proposal: unknown, gate: ProposalGateResult | null, options: ProposalAdmitOptions, nowEpochMs: number): StoredProposalRecord {
    const proposalObj = isObj(proposal) ? proposal : null;
    const sanitized = sanitizeProposalForPersistence(proposal);
    const rawProposalId = proposalObj && typeof proposalObj.proposalId === 'string' && /^[0-9a-f]{64}$/.test(proposalObj.proposalId)
      ? proposalObj.proposalId : null;
    let proposalId = rawProposalId;
    if (!proposalId) {
      try { proposalId = sha256Hex(canonicalJsonStrict(sanitized ?? { rawHash: sha256Hex(String(proposal)) })); }
      catch { proposalId = sha256Hex(String(proposal)); }
    }
    const requestedStatus = typeof options.status === 'string' ? options.status : null;
    const safeStatuses = new Set(['admitted', 'rejected', 'cooldown', 'quarantined']);
    const status = requestedStatus !== null && safeStatuses.has(requestedStatus) && requestedStatus !== 'admitted'
      ? requestedStatus
      : (requestedStatus === null || requestedStatus === 'admitted' ? (gate && gate.ok ? 'admitted' : 'rejected') : 'rejected');
    const rawFailure = options.failureReason ?? (gate && !gate.ok ? (gate.firstFailure ?? 'PROPOSAL_GATE_REJECTED') : null);
    const failureReason = status === 'admitted' ? null : this.safeFailureReason(rawFailure);
    const surfaces: string[] = [];
    if (proposalObj && isObj(proposalObj.delta)) {
      if (Array.isArray(proposalObj.delta.surfaces)) {
        for (const s of proposalObj.delta.surfaces) if (typeof s === 'string') surfaces.push(s);
      }
      if (isObj(proposalObj.delta.newEntry) && Array.isArray(proposalObj.delta.newEntry.surfaces)) {
        for (const s of proposalObj.delta.newEntry.surfaces) if (typeof s === 'string') surfaces.push(s);
      }
    }
    const surfaceHashes = [...new Set(surfaces.map((s) => sha256Hex(s)))].sort();
    const featureHashes: string[] = [];
    if (proposalObj && isObj(proposalObj.evidence) && Array.isArray(proposalObj.evidence.featureHashes)) {
      for (const h of proposalObj.evidence.featureHashes) if (typeof h === 'string') featureHashes.push(h);
    }
    const fallbackFingerprint = sha256Hex(canonicalJsonStrict({
      proposalId,
      target: sanitized?.target ?? null,
      op: typeof sanitized?.op === 'string' ? sanitized.op : null,
      surfaceHashes,
    }));
    const fingerprint = typeof options.fingerprint === 'string' && /^[A-Za-z0-9._:/-]{1,200}$/.test(options.fingerprint)
      ? options.fingerprint : fallbackFingerprint;
    const dedupKey = typeof options.dedupKey === 'string' && /^[A-Za-z0-9._:/-]{1,200}$/.test(options.dedupKey)
      ? options.dedupKey : fingerprint;
    const safeFeatureHashes = featureHashes.filter((h) => /^[0-9a-f]{64}$/.test(h));
    const featureHash = sha256Hex(`evidence-proposal-feature-v1\n${canonicalJsonStrict({ proposalId, surfaceHashes, featureHashes: safeFeatureHashes })}`);
    // TTL normalization: valid proposal TTL kept; rejected/invalid proposals use bounded default TTL.
    let createdAtEpochMs = nowEpochMs;
    let expiresAtEpochMs = nowEpochMs + this.limits.defaultTtlMs;
    if (proposalObj && isObj(proposalObj.ttl)
      && typeof proposalObj.ttl.createdAtEpochMs === 'number' && Number.isSafeInteger(proposalObj.ttl.createdAtEpochMs)
      && proposalObj.ttl.createdAtEpochMs >= 0
      && typeof proposalObj.ttl.expiresAtEpochMs === 'number' && Number.isSafeInteger(proposalObj.ttl.expiresAtEpochMs)) {
      const created = proposalObj.ttl.createdAtEpochMs;
      const expires = proposalObj.ttl.expiresAtEpochMs;
      if (expires > created && expires - created <= this.limits.maxTtlMs && (status !== 'admitted' || expires > nowEpochMs)) {
        if (status === 'admitted' || expires > nowEpochMs) {
          createdAtEpochMs = created;
          expiresAtEpochMs = expires;
        }
      }
    }
    if (expiresAtEpochMs <= createdAtEpochMs) expiresAtEpochMs = createdAtEpochMs + this.limits.defaultTtlMs;
    if (expiresAtEpochMs - createdAtEpochMs > this.limits.maxTtlMs) expiresAtEpochMs = createdAtEpochMs + this.limits.maxTtlMs;
    const rawBase: Omit<StoredProposalRecord, 'checksum'> = {
      proposalId,
      dedupKey,
      fingerprint,
      status,
      failureReason: this.safeFailureReason(failureReason),
      targetTier: typeof sanitized?.targetTier === 'string' ? sanitized.targetTier : null,
      op: typeof sanitized?.op === 'string' ? sanitized.op : null,
      target: sanitized?.target ?? null,
      proposal: sanitized,
      surfaceHashes,
      featureHash,
      evidenceHashes: safeFeatureHashes,
      ttl: { createdAtEpochMs, expiresAtEpochMs },
      storedAtEpochMs: nowEpochMs,
      admissionDayIndex: Math.floor(nowEpochMs / PROPOSAL_STORE_DAY_MS),
      cooldownUntilEpochMs: typeof options.cooldownUntilEpochMs === 'number' && Number.isFinite(options.cooldownUntilEpochMs)
        ? options.cooldownUntilEpochMs : null,
      quarantineUntilEpochMs: typeof options.quarantineUntilEpochMs === 'number' && Number.isFinite(options.quarantineUntilEpochMs)
        ? options.quarantineUntilEpochMs : null,
    };
    // JSON normalization strips undefined properties so canonical checksum matches persisted bytes.
    const base = JSON.parse(JSON.stringify(rawBase)) as Omit<StoredProposalRecord, 'checksum'>;
    const checksum = computeRecordChecksum(base);
    return { ...base, checksum };
  }

  admitProposal(proposal: unknown, options: ProposalAdmitOptions = {}): {
    ok: boolean;
    stored: boolean;
    reason: string | null;
    record: StoredProposalRecord | null;
    gate: ProposalGateResult | null;
    stats: ReturnType<ProposalStore['getStats']>;
  } {
    const nowEpochMs = this.now(options.nowEpochMs);
    // Store never trusts caller gateResult/skipGate: always re-run the fixed-order gate itself.
    const gateOptions: ProposalGateOptions = {
      ...(options.gateOptions ?? {}),
      nowEpochMs,
      ...(options.basePacks !== undefined ? { basePacks: options.basePacks } : {}),
      ...(options.candidatePacks !== undefined ? { candidatePacks: options.candidatePacks } : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.budgetPolicy !== undefined ? { budgetPolicy: options.budgetPolicy } : {}),
    };
    const gate = validateProposalGate(proposal, gateOptions);
    const requestedStatus = typeof options.status === 'string' ? options.status : null;
    const terminalStatuses = new Set(['rejected', 'cooldown', 'quarantined']);
    let status: string;
    if (options.skipGate === true) {
      // skipGate is retained only for explicit terminal bookkeeping; it can never mint an admitted record.
      status = requestedStatus !== null && terminalStatuses.has(requestedStatus) ? requestedStatus : 'rejected';
    } else {
      status = requestedStatus !== null && terminalStatuses.has(requestedStatus)
        ? requestedStatus
        : (gate.ok ? 'admitted' : 'rejected');
    }
    // GC expired records before quota check.
    const beforeGc = this.records.length;
    this.records = this.records.filter((r) => r.ttl.expiresAtEpochMs > nowEpochMs);
    void beforeGc;

    if (status === 'admitted' && !gate.ok) {
      return { ok: false, stored: false, reason: gate.firstFailure ?? 'PROPOSAL_GATE_REJECTED', record: null, gate, stats: this.getStats() };
    }
    if (status === 'admitted' && isObj(proposal) && isObj(proposal.ttl)) {
      const created = proposal.ttl.createdAtEpochMs;
      const expires = proposal.ttl.expiresAtEpochMs;
      if (typeof created !== 'number' || typeof expires !== 'number' || !Number.isSafeInteger(created) || !Number.isSafeInteger(expires)) {
        return { ok: false, stored: false, reason: 'TTL_INVALID', record: null, gate, stats: this.getStats() };
      }
      if (expires <= created) return { ok: false, stored: false, reason: 'TTL_EXPIRES_NOT_AFTER_CREATED', record: null, gate, stats: this.getStats() };
      if (expires - created > this.limits.maxTtlMs) return { ok: false, stored: false, reason: 'TTL_EXCEEDS_MAX_TTL', record: null, gate, stats: this.getStats() };
      if (expires <= nowEpochMs) return { ok: false, stored: false, reason: 'TTL_EXPIRED', record: null, gate, stats: this.getStats() };
    }
    // Day admission quota applies equally to failed/cooldown/quarantined proposals.
    const dayKey = String(Math.floor(nowEpochMs / PROPOSAL_STORE_DAY_MS));
    const dayCount = this.admissionsByDay[dayKey] ?? 0;
    if (dayCount >= this.limits.maxAdmissionsPerDay) {
      return { ok: false, stored: false, reason: 'MAX_ADMISSIONS_PER_DAY_EXCEEDED', record: null, gate, stats: this.getStats() };
    }
    if (this.records.length >= this.limits.maxItems) {
      return { ok: false, stored: false, reason: 'PROPOSAL_STORE_MAX_ITEMS_EXCEEDED', record: null, gate, stats: this.getStats() };
    }
    const record = this.buildRecord(proposal, gate, { ...options, status }, nowEpochMs);
    const dedupCount = this.records.filter((r) => r.dedupKey === record.dedupKey).length;
    if (dedupCount >= this.limits.maxPerDedupKeyItems) {
      return { ok: false, stored: false, reason: 'PROPOSAL_DEDUP_KEY_LIMIT_EXCEEDED', record: null, gate, stats: this.getStats() };
    }
    const nextRecords = [...this.records, record];
    try {
      this.saveRecords(nextRecords);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      return {
        ok: false, stored: false, reason: String(code ?? (error as Error)?.message ?? error), record: null, gate,
        stats: this.getStats(),
      };
    }
    this.records = nextRecords;
    this.admissionsByDay[dayKey] = dayCount + 1;
    this.loaded = true;
    return {
      ok: gate.ok && status === 'admitted',
      stored: true,
      reason: gate.ok && status === 'admitted' ? null
        : (status === 'admitted' ? (gate.firstFailure ?? 'PROPOSAL_GATE_REJECTED') : (record.failureReason ?? status)),
      record: JSON.parse(JSON.stringify(record)) as StoredProposalRecord,
      gate,
      stats: this.getStats(),
    };
  }

  admit(proposal: unknown, options: ProposalAdmitOptions = {}): ReturnType<ProposalStore['admitProposal']> {
    return this.admitProposal(proposal, options);
  }

  put(proposal: unknown, options: ProposalAdmitOptions = {}): ReturnType<ProposalStore['admitProposal']> {
    return this.admitProposal(proposal, options);
  }

  get(proposalId: string): StoredProposalRecord | null {
    return this.getRecord(proposalId);
  }

  list(): readonly StoredProposalRecord[] {
    return this.getRecords();
  }

  flush(): { compressedBytes: number; uncompressedBytes: number; segmentCount: number } {
    return this.saveRecords(this.records);
  }

  async loadFromDisk(): Promise<ProposalLoadStats> {
    return this.load();
  }

  recordRejected(proposal: unknown, reason: string, options: ProposalAdmitOptions = {}): ReturnType<ProposalStore['admitProposal']> {
    return this.admitProposal(proposal, {
      ...options,
      skipGate: options.skipGate ?? true,
      status: 'rejected',
      failureReason: reason,
    });
  }

  recordCooldown(proposal: unknown, fingerprint: string, nowEpochMs: number, options: ProposalAdmitOptions = {}): ReturnType<ProposalStore['admitProposal']> {
    return this.admitProposal(proposal, {
      ...options,
      nowEpochMs,
      fingerprint,
      skipGate: options.skipGate ?? true,
      status: 'cooldown',
      cooldownUntilEpochMs: nowEpochMs + 86_400_000,
    });
  }

  recordQuarantined(proposal: unknown, fingerprint: string, nowEpochMs: number, options: ProposalAdmitOptions = {}): ReturnType<ProposalStore['admitProposal']> {
    return this.admitProposal(proposal, {
      ...options,
      nowEpochMs,
      fingerprint,
      skipGate: options.skipGate ?? true,
      status: 'quarantined',
      quarantineUntilEpochMs: nowEpochMs + 604_800_000,
    });
  }
}

export function createProposalStore(options: ProposalStoreOptions): ProposalStore {
  return new ProposalStore(options);
}

export async function openProposalStore(options: ProposalStoreOptions): Promise<{ store: ProposalStore; stats: ProposalLoadStats }> {
  const store = new ProposalStore(options);
  const stats = await store.load();
  return { store, stats };
}
