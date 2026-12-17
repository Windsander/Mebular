// C2.1 reconcileHold 结算维护原语、proof 校验与 proof-consumption 审计。
//
// 唯一允许处理 pending/dead+reconcileHold 及 intent-bound replaced/dead 的路径。
// 普通 C1.1 API（acquireReplayLease/completeReplay/markCommitted...）仍因
// hasExecutionFence 拒绝 reconcileHold/reintentIntent。本模块不写记忆图。

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { canonicalJson, fsyncParentDirectory, sha256Hex } from '../safe-lock.js';
import { isOutboxItem } from './codec.js';
import type { OutboxHost } from './host.js';
import {
  buildNewItemFromIntent,
  definitionDigestOf,
  deleteReintentRawIntent,
  expectedReintentIntent,
  installReintentFinalHold,
  isReconcileHold,
  isReintentIntent,
  isReintentIntentRef,
  itemMatchesIntendedNew,
  itemMatchesOldSnapshot,
  oldSnapshotHashOf,
  outboxBodyDigest,
  planReintentIntent,
  protectionUntilOf,
  readProtectedRecord,
  readReintentDone,
  readReintentIntent,
  reintentDonePath,
  reintentIntentPath,
  reintentOpDataForIntent,
  writeProtectedRecord,
  writeReintentDone,
  archiveReintentTerminalSummary,
  type ReintentDoneSummary,
  type ReintentIntent,
  type ReintentProtectedRecord,
  type ReintentSettlementHoldFinal,
  type ReintentWriteOptions,
} from './reintent.js';
import {
  LocalLayerError,
  type OutboxItem,
  type OutboxReconcileHold,
} from './types.js';

export const PROOF_VERSION = 1 as const;
export const PROOF_TTL_MS = 10_000;

export interface ReconcileBoundWorker {
  ownerToken: string;
  epoch: number;
  sessionId: string;
  pid: number;
  startTime: number;
  workerTokenHash: string;
}

export interface ReconcileProof {
  v: 1;
  holdToken: string;
  scopeHash: string;
  oldRequestId: string;
  oldLineageRootId?: string;
  reintentKey?: string;
  workerEpoch: number;
  workerPid: number;
  workerStartTime: number;
  workerSession: string;
  workerTokenHash: string;
  attempt: number;
  outcome: 'committed' | 'not_committed';
  evidenceHash: string;
  leaseUntil: number;
  expiresAt: number;
  nonce: string;
  issuedAt: number;
  proofMac: string;
}

export type ReconcileProofBody = Omit<ReconcileProof, 'proofMac'>;

export interface MaintenanceFenceLike {
  readonly ownerToken: string;
  readonly epoch: number;
  assert(): Promise<void>;
}

export interface ProofConsumptionAudit {
  v: 1;
  kind: 'proof_consumption';
  scopeHash: string;
  oldScopeHash?: string;
  oldRequestId?: string;
  holdToken: string;
  attempt: number;
  nonce: string;
  nonceDigest: string;
  outcome: 'committed' | 'not_committed';
  evidenceHash: string;
  proofMac: string;
  issuedAt: number;
  expiresAt: number;
  location: { area: 'active' | 'dead' | 'replaced'; itemId: string };
  itemId: string;
  auditDigest: string;
  consumedAt: number;
}

export interface SettleAudit {
  v: 1;
  kind: 'settle_audit';
  location: { area: 'active' | 'dead' | 'replaced'; itemId: string };
  itemId: string;
  scopeHash: string;
  oldRequestId?: string;
  holdToken: string;
  attempt: number;
  outcome: 'committed' | 'not_committed';
  evidenceHash: string;
  proofNonce: string;
  proofAttempt: number;
  auditDigest: string;
  outcomeKind: string;
  at: number;
}

export interface DeadSettlementDone {
  version: 1;
  kind: 'dead_settlement_done';
  itemId: string;
  outcome: 'committed';
  holdToken: string;
  attempt: number;
  evidenceHash: string;
  auditDigest: string;
  at: number;
}

export type ReintentLocationArea = 'active' | 'dead' | 'replaced';

export interface SettleReconcileHoldInput {
  scopeHash: string;
  holdToken: string;
  baseRevision?: number;
  attempt: number;
  definitionDigest: string;
  latchSnapshot: string;
  oldState: 'active' | 'pending' | 'dead' | 'replaced';
  location: { area: ReintentLocationArea; itemId: string };
  outcome: 'committed' | 'not_committed';
  evidenceIds: string[];
  evidenceHashes: string[];
  evidenceHash: string;
  decision?: 'restore_active' | 'to_reintent_prepare' | 'restore_dead';
  proof: ReconcileProof;
}

export interface SettleReconcileHoldOptions {
  /** worker 内存 per-worker 32B proofKey；不落盘。 */
  proofKey: Uint8Array | string;
  now?: number;
  fault?: (phase: string) => void | Promise<void>;
  /** 测试/daemon 可注入 barrier 行校验回调（authorization/state 有效）。 */
  verifyBarrier?: (input: {
    scopeHash: string;
    holdToken: string;
    attempt: number;
    outcome: 'committed' | 'not_committed';
    evidenceHash: string;
    proof: ReconcileProof;
  }) => Promise<boolean>;
}

export type SettleReconcileHoldResult =
  | {
    status: 'settled';
    outcome: 'committed' | 'not_committed';
    location: { area: ReintentLocationArea; itemId: string };
    itemId: string;
    auditDigest: string;
    auditPath: string;
    duplicate?: boolean;
    decision?: string;
    intentKey?: string;
  }
  | { status: 'conflict'; reason: string; code?: string }
  | { status: 'duplicate'; outcome: 'committed' | 'not_committed'; auditDigest: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function proofKeyBytes(key: Uint8Array | string): Buffer {
  return typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key);
}

export function proofMacOf(proof: ReconcileProofBody, proofKey: Uint8Array | string): string {
  const body = canonicalJson(proof);
  return createHmac('sha256', proofKeyBytes(proofKey)).update(body, 'utf8').digest('hex');
}

export function signReconcileProof(proof: ReconcileProofBody, proofKey: Uint8Array | string): ReconcileProof {
  return { ...proof, proofMac: proofMacOf(proof, proofKey) };
}

export function verifyReconcileProofMac(proof: ReconcileProof, proofKey: Uint8Array | string): boolean {
  if (!isObject(proof) || proof.v !== PROOF_VERSION) return false;
  if (typeof proof.proofMac !== 'string' || !/^[0-9a-f]{64}$/.test(proof.proofMac)) return false;
  const { proofMac, ...rest } = proof;
  const expected = proofMacOf(rest as ReconcileProofBody, proofKey);
  const left = Buffer.from(proofMac, 'hex');
  const right = Buffer.from(expected, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyReconcileProofShape(proof: unknown): proof is ReconcileProof {
  if (!isObject(proof)) return false;
  return proof.v === 1
    && typeof proof.holdToken === 'string' && proof.holdToken.length > 0
    && typeof proof.scopeHash === 'string' && /^[0-9a-f]{64}$/.test(proof.scopeHash)
    && typeof proof.oldRequestId === 'string'
    && (proof.oldLineageRootId === undefined || typeof proof.oldLineageRootId === 'string')
    && (proof.reintentKey === undefined || typeof proof.reintentKey === 'string')
    && typeof proof.workerEpoch === 'number'
    && typeof proof.workerPid === 'number'
    && typeof proof.workerStartTime === 'number'
    && typeof proof.workerSession === 'string'
    && typeof proof.workerTokenHash === 'string'
    && typeof proof.attempt === 'number'
    && (proof.outcome === 'committed' || proof.outcome === 'not_committed')
    && typeof proof.evidenceHash === 'string' && /^[0-9a-f]{64}$/.test(proof.evidenceHash)
    && typeof proof.leaseUntil === 'number'
    && typeof proof.expiresAt === 'number'
    && typeof proof.nonce === 'string' && proof.nonce.length >= 16
    && typeof proof.issuedAt === 'number'
    && typeof proof.proofMac === 'string';
}

export function reconcileStateRoot(host: Pick<OutboxHost, 'root'>): string {
  return join(dirname(host.root), 'reconcile');
}

export function proofConsumptionDir(host: Pick<OutboxHost, 'root'>): string {
  return join(reconcileStateRoot(host), 'proof-consumption');
}

export function proofConsumptionFilePath(
  host: Pick<OutboxHost, 'root'>,
  input: { scopeHash: string; holdToken: string; attempt: number; nonce: string },
): string {
  const hash = sha256Canonical({
    v: 1,
    scopeHash: input.scopeHash,
    holdToken: input.holdToken,
    attempt: input.attempt,
    nonce: input.nonce,
  });
  return join(proofConsumptionDir(host), 'active', `${hash}.json`);
}

export function settleAuditPath(
  host: Pick<OutboxHost, 'root'>,
  location: { area: string; itemId: string },
): string {
  const hash = createHash('sha256').update(`${location.area}:${location.itemId}`, 'utf8').digest('hex');
  return join(reconcileStateRoot(host), 'done', `settled-${hash}.json`);
}

export function deadSettlementDonePath(host: Pick<OutboxHost, 'root'>, itemId: string): string {
  const hash = createHash('sha256').update(itemId, 'utf8').digest('hex');
  return join(reconcileStateRoot(host), 'done', `dead-${hash}.json`);
}

function isProofConsumptionAudit(value: unknown): value is ProofConsumptionAudit {
  if (!isObject(value)) return false;
  return value.v === 1 && value.kind === 'proof_consumption'
    && typeof value.scopeHash === 'string'
    && typeof value.holdToken === 'string'
    && typeof value.attempt === 'number'
    && typeof value.nonce === 'string'
    && typeof value.outcome === 'string'
    && typeof value.evidenceHash === 'string'
    && typeof value.auditDigest === 'string'
    && isObject(value.location);
}

function consumptionBindingMatches(
  audit: ProofConsumptionAudit,
  input: SettleReconcileHoldInput,
): boolean {
  return audit.scopeHash === input.scopeHash
    && audit.holdToken === input.holdToken
    && audit.attempt === input.attempt
    && audit.outcome === input.outcome
    && audit.evidenceHash === input.evidenceHash
    && audit.nonce === input.proof.nonce
    && audit.proofMac === input.proof.proofMac
    && audit.location.area === input.location.area
    && audit.location.itemId === input.location.itemId;
}

function settleAuditMatchesInput(audit: SettleAudit, input: SettleReconcileHoldInput): boolean {
  return audit.kind === 'settle_audit'
    && audit.location?.area === input.location.area
    && audit.location?.itemId === input.location.itemId
    && audit.itemId === input.location.itemId
    && audit.scopeHash === input.scopeHash
    && audit.holdToken === input.holdToken
    && audit.attempt === input.attempt
    && audit.outcome === input.outcome
    && audit.evidenceHash === input.evidenceHash;
}

function consumptionMatchesSettleAudit(
  audit: ProofConsumptionAudit,
  input: SettleReconcileHoldInput,
  settleAudit: SettleAudit,
): boolean {
  return isProofConsumptionAudit(audit)
    && audit.scopeHash === input.scopeHash
    && audit.holdToken === input.holdToken
    && audit.attempt === input.attempt
    && audit.outcome === input.outcome
    && audit.evidenceHash === input.evidenceHash
    && audit.nonce === settleAudit.proofNonce
    && audit.nonceDigest === sha256Hex(settleAudit.proofNonce)
    && audit.auditDigest === settleAudit.auditDigest
    && audit.location.area === input.location.area
    && audit.location.itemId === input.location.itemId;
}

async function readStrictEvidenceJson(path: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new LocalLayerError('proof_consumption_corrupt', 'proof-consumption 历史证据读取失败');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new LocalLayerError('proof_consumption_corrupt', 'proof-consumption 历史证据损坏');
  }
  if (!isObject(parsed)) throw new LocalLayerError('proof_consumption_corrupt', 'proof-consumption 历史证据非对象');
  return parsed;
}

function verifyEvidenceSeal(record: Record<string, unknown>, domain: string | null): void {
  const zero: Record<string, unknown> = { ...record, byteLength: 0 };
  delete zero.checksum;
  const body = canonicalJson(zero);
  const expectedLength = Buffer.byteLength(body, 'utf8');
  const expectedChecksum = sha256Hex(domain ? `${domain}\n${body}` : body);
  if (record.byteLength !== expectedLength || record.checksum !== expectedChecksum) {
    throw new LocalLayerError('proof_consumption_corrupt', 'proof-consumption 历史证据 checksum 非法');
  }
}

function foldedBucketMerkleRoot(buckets: Array<Record<string, unknown>>): string {
  const roots = [...buckets]
    .sort((a, b) => Number(a.bucketId) - Number(b.bucketId))
    .map((b) => ({ bucketId: b.bucketId, rootHash: b.rootHash }));
  return sha256Hex(`proof-folded-bucket-merkle-v1\n${canonicalJson(roots)}`);
}

const FOLD_NONCE_CHAIN_GENESIS = '0'.repeat(64);
const FOLD_NONCE_SEGMENT_MAX_BYTES = 16 * 1024;

function foldBucketRootHashOf(bucket: Record<string, unknown>): string {
  const body: Record<string, unknown> = {
    bucketId: bucket.bucketId,
    epochSeq: bucket.epochSeq,
    epochs: bucket.epochs,
    frontier: bucket.frontier,
    prunedThroughEpochDigest: bucket.prunedThroughEpochDigest,
    lastFoldId: bucket.lastFoldId,
    foldSeq: bucket.foldSeq,
    watermark: bucket.watermark,
    entryCount: bucket.entryCount,
    foldedNonceCount: bucket.foldedNonceCount,
    oldestAttempt: bucket.oldestAttempt,
    newestAttempt: bucket.newestAttempt,
  };
  if (bucket.nonceDigests !== undefined) {
    body.nonceDigestsDigest = sha256Hex(canonicalJson(bucket.nonceDigests));
  } else if (bucket.nonceDigestsDigest !== undefined) {
    body.nonceDigestsDigest = bucket.nonceDigestsDigest;
  }
  if (bucket.nonceSegmentCount !== undefined) body.nonceSegmentCount = bucket.nonceSegmentCount;
  return sha256Hex(`proof-folded-bucket-root-v1\n${canonicalJson(body)}`);
}

function foldLedgerRootHashOf(ledger: Record<string, unknown>): string {
  return sha256Hex(`proof-folded-root-v1\n${canonicalJson({
    barrierDbId: ledger.barrierDbId,
    epochSeq: ledger.epochSeq,
    bucketRootsMerkleRoot: ledger.bucketRootsMerkleRoot,
    foldSeq: ledger.foldSeq,
    watermark: ledger.watermark,
    entryCount: ledger.entryCount,
    foldedNonceCount: ledger.foldedNonceCount,
    prunedThroughEpochDigest: ledger.prunedThroughEpochDigest,
    prunedFoldChainDigest: ledger.prunedFoldChainDigest,
  })}`);
}

function foldedNonceSegmentDigestOf(seg: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({
    v: 1,
    kind: 'proof_folded_nonce_chain',
    bucketId: seg.bucketId,
    foldSeq: seg.foldSeq,
    partIndex: seg.partIndex,
    partCount: seg.partCount,
    previousDigest: seg.previousDigest,
    nonces: seg.nonces,
  }));
}

async function scanProofConsumptionNonce(
  host: Pick<OutboxHost, 'root'>,
  proof: ReconcileProof,
  expectedPath: string,
): Promise<{ conflict: boolean }> {
  const root = reconcileStateRoot(host);
  const nonceDigest = sha256Hex(proof.nonce);
  const collectFiles = async (dir: string): Promise<string[]> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw error;
    }
    const out: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await collectFiles(path));
      else if (entry.isFile() && entry.name.endsWith('.json')) out.push(path);
    }
    return out;
  };
  const hotProofDirs = [join(root, 'proof-consumption', 'active'), join(root, 'proof-consumption', 'history')];
  for (const dir of hotProofDirs) {
    for (const path of await collectFiles(dir)) {
      if (path === expectedPath) continue;
      const raw = await readStrictEvidenceJson(path);
      if (!raw) throw new LocalLayerError('proof_consumption_corrupt', 'proof-consumption 热文件缺失');
      if (raw.kind !== 'proof_consumption') {
        throw new LocalLayerError('proof_consumption_corrupt', 'proof-consumption 热文件 schema 非法');
      }
      if (raw.nonceDigest === nonceDigest) {
        const status = (raw.status ?? raw.outcome) as unknown;
        void status;
        return { conflict: true };
      }
    }
  }
  // quarantine proof files（失败/压缩/清理计划中的历史层副本）：读取/损坏 fail-closed。
  for (const path of await collectFiles(join(root, 'proof-consumption', '.quarantine'))) {
    const raw = await readStrictEvidenceJson(path);
    if (!raw || raw.kind !== 'proof_consumption') {
      throw new LocalLayerError('proof_consumption_corrupt', 'quarantine proof 文件损坏');
    }
    if (raw.nonceDigest === nonceDigest) return { conflict: true };
  }
  const compactedRoot = join(root, 'proof-compacted');
  // compacted chunks（仅顶层 *.json）
  let compactedEntries: Array<{ name: string; isFile: () => boolean; isDirectory: () => boolean }> = [];
  try {
    compactedEntries = await readdir(compactedRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  for (const entry of compactedEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const raw = await readStrictEvidenceJson(join(compactedRoot, entry.name));
    if (!raw || raw.kind !== 'proof_compacted' || !Array.isArray(raw.entries)) {
      throw new LocalLayerError('proof_consumption_corrupt', `compacted chunk 损坏 ${entry.name}`);
    }
    verifyEvidenceSeal(raw, null);
    if (raw.entries.some((item) => isObject(item) && item.nonceDigest === nonceDigest)) return { conflict: true };
  }
  // spill live / .prepared / .aborted 的 entries 同属非热层历史 nonce 集合；读取/损坏 fail-closed。
  const spillRoot = join(compactedRoot, 'spill');
  for (const dir of [spillRoot, join(spillRoot, '.prepared'), join(spillRoot, '.aborted')]) {
    for (const path of await collectFiles(dir)) {
      const raw = await readStrictEvidenceJson(path);
      if (!raw || raw.kind !== 'proof_digest_spill' || !Array.isArray(raw.entries)) {
        throw new LocalLayerError('proof_consumption_corrupt', 'spill 文件损坏');
      }
      verifyEvidenceSeal(raw, null);
      if (raw.entries.some((item) => isObject(item) && item.nonceDigest === nonceDigest)) return { conflict: true };
    }
  }
  // folded ledger/buckets/分段 nonce 段结构完整性、root/merkle/chain 与唯一性校验（fail-closed）。
  const foldedDir = join(compactedRoot, 'folded');
  const ledger = await readStrictEvidenceJson(join(foldedDir, 'ledger.json'));
  const canonicalBuckets: Array<Record<string, unknown>> = [];
  const canonicalBucketById = new Map<number, Record<string, unknown>>();
  const checkBucketNonceList = (bucket: Record<string, unknown>, label: string): boolean => {
    const list = bucket.nonceDigests;
    if (list === undefined) return false;
    if (!Array.isArray(list) || !list.every((d) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d))) {
      throw new LocalLayerError('proof_consumption_corrupt', `${label} nonceDigests 非法`);
    }
    return list.includes(nonceDigest);
  };
  for (const dir of [join(foldedDir, 'buckets'), join(foldedDir, '.staging')]) {
    let entries: Array<{ name: string; isFile: () => boolean }> = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^bucket-\d{3}\.json$/.test(entry.name)) continue;
      const bucket = await readStrictEvidenceJson(join(dir, entry.name));
      if (!bucket || bucket.kind !== 'proof_folded_bucket') {
        throw new LocalLayerError('proof_consumption_corrupt', `folded bucket 损坏 ${entry.name}`);
      }
      verifyEvidenceSeal(bucket, 'mebular-proof-folded-bucket-v1');
      if (bucket.rootHash !== foldBucketRootHashOf(bucket)) {
        throw new LocalLayerError('proof_consumption_corrupt', `folded bucket rootHash 不一致 ${entry.name}`);
      }
      if (checkBucketNonceList(bucket, `folded bucket ${entry.name}`)) return { conflict: true };
      if (dir.endsWith('buckets')) {
        const bucketId = Number(entry.name.slice(7, 10));
        if (bucket.bucketId !== bucketId) {
          throw new LocalLayerError('proof_consumption_corrupt', `folded bucket bucketId 不匹配 ${entry.name}`);
        }
        canonicalBuckets.push(bucket);
        canonicalBucketById.set(bucketId, bucket);
      }
    }
  }
  // 分段 folded nonce 段：读取/校验/链验证 + 与 bucket 的 count/digest 对账。
  const segmentsByBucket = new Map<number, Array<Record<string, unknown>>>();
  for (const path of await collectFiles(join(foldedDir, 'nonces'))) {
    const name = basename(path);
    const m = /^bucket-(\d{3})-(\d{8})-(\d{4})\.json$/.exec(name);
    if (!m) throw new LocalLayerError('proof_consumption_corrupt', `folded nonce segment 文件名非法 ${name}`);
    const seg = await readStrictEvidenceJson(path);
    if (!seg || seg.kind !== 'proof_folded_nonce_segment') {
      throw new LocalLayerError('proof_consumption_corrupt', `folded nonce segment 损坏 ${name}`);
    }
    verifyEvidenceSeal(seg, 'mebular-proof-folded-nonce-segment-v1');
    const nonceList = Array.isArray(seg.nonces) ? seg.nonces : [];
    if (seg.bucketId !== Number(m[1]) || seg.foldSeq !== Number(m[2]) || seg.partIndex !== Number(m[3])
      || typeof seg.foldSeq !== 'number' || !Number.isInteger(seg.foldSeq) || seg.foldSeq < 1
      || typeof seg.partIndex !== 'number' || !Number.isInteger(seg.partIndex)
      || typeof seg.partCount !== 'number' || !Number.isInteger(seg.partCount) || seg.partIndex >= seg.partCount
      || typeof seg.previousDigest !== 'string' || !/^[0-9a-f]{64}$/.test(seg.previousDigest)
      || typeof seg.digest !== 'string' || !/^[0-9a-f]{64}$/.test(seg.digest)
      || typeof seg.byteLength !== 'number' || seg.byteLength > FOLD_NONCE_SEGMENT_MAX_BYTES
      || !Array.isArray(seg.nonces) || nonceList.length > 200
      || !nonceList.every((d, i) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d)
        && (i === 0 || String(nonceList[i - 1]) < d))) {
      throw new LocalLayerError('proof_consumption_corrupt', `folded nonce segment 字段非法 ${name}`);
    }
    if (seg.digest !== foldedNonceSegmentDigestOf(seg)) {
      throw new LocalLayerError('proof_consumption_corrupt', `folded nonce segment digest 不一致 ${name}`);
    }
    const bucketId = Number(seg.bucketId);
    const list = segmentsByBucket.get(bucketId) ?? [];
    list.push(seg);
    segmentsByBucket.set(bucketId, list);
  }
  for (const bucketId of segmentsByBucket.keys()) {
    if (!canonicalBucketById.has(bucketId)) {
      throw new LocalLayerError('proof_consumption_corrupt', `folded nonce segment 缺少 bucket ${bucketId}`);
    }
  }
  for (const bucket of canonicalBuckets) {
    const bucketId = Number(bucket.bucketId);
    const segments = (segmentsByBucket.get(bucketId) ?? []).slice()
      .sort((a, b) => Number(a.foldSeq) - Number(b.foldSeq) || Number(a.partIndex) - Number(b.partIndex));
    const hasSegmentMeta = bucket.nonceSegmentCount !== undefined || bucket.nonceDigestsDigest !== undefined;
    if (hasSegmentMeta) {
      const count = Number(bucket.nonceSegmentCount ?? 0);
      if (!Number.isInteger(count) || count < 0 || segments.length !== count) {
        throw new LocalLayerError('proof_consumption_corrupt', 'folded bucket nonce segment 数量不一致');
      }
      const byFold = new Map<number, Array<Record<string, unknown>>>();
      for (const seg of segments) {
        const seq = Number(seg.foldSeq);
        const list = byFold.get(seq) ?? [];
        list.push(seg);
        byFold.set(seq, list);
      }
      for (const list of byFold.values()) {
        const first = list[0];
        if (!first) continue;
        const partCount = Number(first.partCount);
        if (list.length !== partCount) {
          throw new LocalLayerError('proof_consumption_corrupt', 'folded nonce segment fold partCount 不一致');
        }
        for (let i = 0; i < partCount; i += 1) {
          const seg = list.find((s) => s.partIndex === i);
          if (!seg || seg.partCount !== partCount) {
            throw new LocalLayerError('proof_consumption_corrupt', 'folded nonce segment part 缺失/重复');
          }
        }
      }
      let previousDigest = FOLD_NONCE_CHAIN_GENESIS;
      for (const seg of segments) {
        if (seg.previousDigest !== previousDigest) {
          throw new LocalLayerError('proof_consumption_corrupt', 'folded nonce segment chain 断裂');
        }
        previousDigest = String(seg.digest);
        for (const d of seg.nonces as string[]) {
          if (d === nonceDigest) return { conflict: true };
        }
      }
      if (count === 0) {
        if (bucket.nonceDigestsDigest !== FOLD_NONCE_CHAIN_GENESIS) {
          throw new LocalLayerError('proof_consumption_corrupt', 'folded bucket empty nonce chain digest 非法');
        }
      } else if (previousDigest !== bucket.nonceDigestsDigest) {
        throw new LocalLayerError('proof_consumption_corrupt', 'folded bucket nonce chain digest 不一致');
      }
    } else if (segments.length > 0) {
      throw new LocalLayerError('proof_consumption_corrupt', 'folded bucket 缺少 nonce segment 元数据');
    }
  }
  if (ledger) {
    if (ledger.kind !== 'proof_folded_ledger') {
      throw new LocalLayerError('proof_consumption_corrupt', 'folded ledger schema 非法');
    }
    verifyEvidenceSeal(ledger, 'mebular-proof-folded-ledger-v1');
    if (ledger.rootHash !== foldLedgerRootHashOf(ledger)) {
      throw new LocalLayerError('proof_consumption_corrupt', 'folded ledger rootHash 不一致');
    }
    if (ledger.bucketRootsMerkleRoot !== foldedBucketMerkleRoot(canonicalBuckets)) {
      throw new LocalLayerError('proof_consumption_corrupt', 'folded ledger bucketRootsMerkleRoot 不一致');
    }
  } else if (canonicalBuckets.length > 0) {
    throw new LocalLayerError('proof_consumption_corrupt', 'folded buckets 缺少 ledger');
  }
  return { conflict: false };
}

function leafForInput(host: OutboxHost, input: SettleReconcileHoldInput): Promise<OutboxItem | null> {
  if (input.location.area === 'active') return readJsonFile<OutboxItem>(host.pathFor(input.location.itemId));
  if (input.location.area === 'dead') return readJsonFile<OutboxItem>(host.deadPathFor(input.location.itemId));
  return readJsonFile<OutboxItem>(host.replacedPathFor(input.location.itemId));
}

function leafPathFor(host: OutboxHost, input: SettleReconcileHoldInput): string {
  if (input.location.area === 'active') return host.pathFor(input.location.itemId);
  if (input.location.area === 'dead') return host.deadPathFor(input.location.itemId);
  return host.replacedPathFor(input.location.itemId);
}

export function buildReconcileHold(input: {
  scopeHash: string;
  oldRequestId: string;
  requestId?: string;
  oldState: OutboxReconcileHold['oldState'];
  baseRevision?: number;
  definitionDigest: string;
  latchSnapshot: string;
  attempt: number;
  originalAttempt?: number;
  boundWorker: ReconcileBoundWorker;
  now: number;
  holdExpiresAt?: number;
  holdToken?: string;
}): OutboxReconcileHold {
  return {
    version: 1,
    holdToken: input.holdToken ?? `hold_${createHash('sha256').update(`${input.scopeHash}:${input.boundWorker.ownerToken}:${input.attempt}:${input.now}`).digest('hex').slice(0, 32)}`,
    scopeHash: input.scopeHash,
    oldRequestId: input.oldRequestId,
    requestId: input.requestId ?? input.oldRequestId,
    oldState: input.oldState,
    ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
    definitionDigest: input.definitionDigest,
    latchSnapshot: input.latchSnapshot,
    attempt: input.attempt,
    ...(input.originalAttempt !== undefined ? { originalAttempt: input.originalAttempt } : {}),
    boundWorker: { ...input.boundWorker },
    holdExpiresAt: input.holdExpiresAt ?? input.now + 5 * 60 * 1000,
    heartbeatAt: input.now,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export async function applyReconcileHold(
  host: OutboxHost,
  item: OutboxItem,
  area: ReintentLocationArea,
  hold: OutboxReconcileHold,
  options?: ReintentWriteOptions,
): Promise<OutboxItem> {
  if (options?.fence) await options.fence.assert();
  const path = area === 'active'
    ? host.pathFor(item.id)
    : area === 'dead'
      ? host.deadPathFor(item.id)
      : host.replacedPathFor(item.id);
  if (area === 'replaced') {
    throw new LocalLayerError('outbox_conflict', 'replaced 走 intent-bound 模式，不写 reconcileHold');
  }
  const next: OutboxItem = area === 'dead'
    ? { ...item, state: 'dead', reconcileHold: hold }
    : { ...item, state: 'pending', reconcileHold: hold };
  await writeJsonAtomic(path, next);
  await fsyncParentDirectory(path);
  await options?.fault?.('after-reconcile-hold');
  return next;
}

export async function clearReconcileHold(
  host: OutboxHost,
  item: OutboxItem,
  area: ReintentLocationArea,
  options?: ReintentWriteOptions,
): Promise<void> {
  if (options?.fence) await options.fence.assert();
  const path = area === 'active'
    ? host.pathFor(item.id)
    : area === 'dead'
      ? host.deadPathFor(item.id)
      : host.replacedPathFor(item.id);
  const next = { ...item };
  delete next.reconcileHold;
  await writeJsonAtomic(path, next);
  await fsyncParentDirectory(path);
}

async function finalizeCommittedIntentCleanup(
  host: OutboxHost,
  input: SettleReconcileHoldInput,
  proof: ReconcileProof,
  auditDigest: string,
  intentInfo: { intent: ReintentIntent; path: string },
  leafInput: OutboxItem | null,
  fence: MaintenanceFenceLike,
  now: number,
  options?: SettleReconcileHoldOptions,
): Promise<ReintentDoneSummary> {
  void proof;
  const intent = intentInfo.intent;
  const hold = intent.settlementHold;
  if (!hold || hold.phase === 'installing'
    || hold.scopeHash !== input.scopeHash
    || hold.holdToken !== input.holdToken
    || hold.attempt !== input.attempt
    || hold.evidenceHash !== input.evidenceHash
    || intent.old?.leafId !== input.location.itemId) {
    throw new LocalLayerError('outbox_conflict', 'intent-bound committed cleanup 绑定不一致');
  }
  const area = input.location.area;
  let leaf = leafInput;
  if (area === 'dead' || area === 'replaced') {
    const path = area === 'dead' ? host.deadPathFor(input.location.itemId) : host.replacedPathFor(input.location.itemId);
    if (!leaf) leaf = await readJsonFile<OutboxItem>(path);
    if (leaf) {
      const currentMeta = leaf.meta ?? {};
      const existingSettled = isObject(currentMeta.reintentCommittedSettled)
        ? currentMeta.reintentCommittedSettled as { auditDigest?: string }
        : null;
      if (!existingSettled || existingSettled.auditDigest !== auditDigest) {
        const next: OutboxItem = {
          ...leaf,
          state: area === 'dead' ? 'dead' : 'replaced',
          meta: {
            ...currentMeta,
            reintentCommittedSettled: {
              kind: 'reintent',
              at: now,
              holdToken: input.holdToken,
              attempt: input.attempt,
              evidenceHash: input.evidenceHash,
              reintentKey: intent.reintentKey,
              oldLineageRootId: intent.oldLineageRootId,
              auditDigest,
            },
          },
        };
        delete next.reconcileHold;
        await fence.assert();
        await writeJsonAtomic(path, next);
        await fsyncParentDirectory(path);
        await options?.fault?.('after-intent-committed-leaf');
        leaf = next;
      }
    }
  }
  const donePath = reintentDonePath(host, intent.reintentKey);
  const existingDoneRaw = await readJsonFile<unknown>(donePath);
  let done: ReintentDoneSummary;
  if (existingDoneRaw !== null) {
    if (!isObject(existingDoneRaw)
      || existingDoneRaw.version !== 1 || existingDoneRaw.kind !== 'reintent_done'
      || existingDoneRaw.reintentKey !== intent.reintentKey
      || existingDoneRaw.outcome !== 'authority_committed'
      || existingDoneRaw.settledCommitted !== true
      || existingDoneRaw.auditDigest !== auditDigest) {
      throw new LocalLayerError('outbox_conflict', 'authority_committed done 审计不一致');
    }
    done = existingDoneRaw as unknown as ReintentDoneSummary;
  } else {
    const snapshotDeadAt = typeof intent.old.oldSnapshot?.deadAt === 'number'
      ? intent.old.oldSnapshot.deadAt : null;
    if (area === 'dead') {
      const dead = leaf ?? await readJsonFile<OutboxItem & { deadAt?: number }>(host.deadPathFor(input.location.itemId));
      const deadAt = typeof dead?.deadAt === 'number' ? dead.deadAt : (snapshotDeadAt ?? now);
      done = {
        version: 1,
        kind: 'reintent_done',
        reintentKey: intent.reintentKey,
        outcome: 'authority_committed',
        status: 'authority_committed',
        oldLineageRootId: intent.oldLineageRootId,
        oldLeafId: intent.old.leafId,
        oldLeafStateBefore: 'dead',
        newId: intent.new.id,
        ...(intent.ab?.opId ? { opId: intent.ab.opId } : {}),
        settledCommitted: true,
        auditDigest,
        evidenceHash: input.evidenceHash,
        terminalAt: now,
        protectionUntil: protectionUntilOf(deadAt, now),
        createdAt: now,
        updatedAt: now,
      };
    } else if (area === 'replaced') {
      done = {
        version: 1,
        kind: 'reintent_done',
        reintentKey: intent.reintentKey,
        outcome: 'authority_committed',
        status: 'authority_committed',
        oldLineageRootId: intent.oldLineageRootId,
        oldLeafId: intent.old.leafId,
        oldLeafStateBefore: 'active',
        newId: intent.new.id,
        ...(intent.ab?.opId ? { opId: intent.ab.opId } : {}),
        settledCommitted: true,
        auditDigest,
        evidenceHash: input.evidenceHash,
        terminalAt: now,
        createdAt: now,
        updatedAt: now,
      };
    } else {
      done = {
        version: 1,
        kind: 'reintent_done',
        reintentKey: intent.reintentKey,
        outcome: 'authority_committed',
        status: 'authority_committed',
        oldLineageRootId: intent.oldLineageRootId,
        oldLeafId: intent.old.leafId,
        oldLeafStateBefore: intent.old.leafStateBefore,
        newId: intent.new.id,
        ...(intent.ab?.opId ? { opId: intent.ab.opId } : {}),
        settledCommitted: true,
        auditDigest,
        evidenceHash: input.evidenceHash,
        terminalAt: now,
        protectionUntil: protectionUntilOf(snapshotDeadAt ?? now, now),
        createdAt: now,
        updatedAt: now,
      };
    }
    await fence.assert();
    await writeReintentDone(host, done, { fence, now });
  }
  if (area === 'dead') {
    const dead = leaf ?? await readJsonFile<OutboxItem & { deadAt?: number }>(host.deadPathFor(input.location.itemId));
    const deadAt = typeof dead?.deadAt === 'number' ? dead.deadAt
      : (typeof intent.old.oldSnapshot?.deadAt === 'number' ? intent.old.oldSnapshot.deadAt : now);
    const protectionUntil = Math.max(
      done.protectionUntil ?? 0,
      protectionUntilOf(deadAt, now),
    );
    const protectedExisting = await readProtectedRecord(host.reconcileRoot, input.location.itemId);
    if (!protectedExisting
      || protectedExisting.protectionUntil !== Math.max(protectedExisting.protectionUntil, protectionUntil)
      || protectedExisting.terminalAt < now
      || protectedExisting.deadAt !== deadAt) {
      await fence.assert();
      await writeProtectedRecord(host, {
        version: 1,
        oldId: input.location.itemId,
        lineageRootId: intent.oldLineageRootId,
        reintentKey: intent.reintentKey,
        deadAt,
        terminalAt: Math.max(protectedExisting?.terminalAt ?? 0, now),
        protectionUntil: Math.max(protectedExisting?.protectionUntil ?? 0, protectionUntil),
      }, { fence, now });
    }
  }
  await fence.assert();
  await deleteReintentRawIntent(host, intent, { fence, now, allowOldRetiredCommit: true });
  return done;
}

function isBoundWorkerMatch(worker: ReconcileBoundWorker, proof: ReconcileProof): boolean {
  return worker.epoch === proof.workerEpoch
    && worker.pid === proof.workerPid
    && worker.startTime === proof.workerStartTime
    && worker.sessionId === proof.workerSession
    && worker.workerTokenHash === proof.workerTokenHash;
}

function isProofBindingMatch(
  proof: ReconcileProof,
  input: SettleReconcileHoldInput,
  fence: MaintenanceFenceLike,
): boolean {
  return proof.holdToken === input.holdToken
    && proof.scopeHash === input.scopeHash
    && proof.attempt === input.attempt
    && proof.outcome === input.outcome
    && proof.evidenceHash === input.evidenceHash
    && proof.workerEpoch === fence.epoch
    && proof.oldRequestId.length > 0;
}

function reconstructOldSnapshot(item: OutboxItem, hold: OutboxReconcileHold | undefined): OutboxItem {
  const snapshot = JSON.parse(JSON.stringify(item)) as OutboxItem;
  delete snapshot.reconcileHold;
  delete snapshot.reintentIntent;
  delete snapshot.reintentPrepared;
  if (hold) snapshot.state = hold.oldState === 'dead' ? 'dead' : hold.oldState === 'pending' ? 'pending' : 'active';
  return snapshot;
}

function reconstructOldItemFromHold(item: OutboxItem, hold: OutboxReconcileHold): OutboxItem {
  const snapshot = reconstructOldSnapshot(item, hold);
  // 旧 leaf 原状态为 pending 时保留 pending，否则 active。
  snapshot.state = hold.oldState === 'pending' ? 'pending' : hold.oldState === 'dead' ? 'dead' : 'active';
  return snapshot;
}

async function resolveIntentBoundIntent(
  host: OutboxHost,
  input: SettleReconcileHoldInput,
  proof: ReconcileProof,
): Promise<{ intent: ReintentIntent; path: string } | null> {
  let oldRoot: string | null = proof.oldLineageRootId ?? null;
  if (!oldRoot && input.location.area === 'active') {
    const item = await readJsonFile<OutboxItem>(host.pathFor(input.location.itemId));
    if (item?.reintentIntent?.parentId) oldRoot = item.reintentIntent.parentId;
    if (!oldRoot && item?.lineageRootId) oldRoot = item.lineageRootId;
  }
  if (!oldRoot) {
    for (const candidate of [proof.reintentKey, input.holdToken]) {
      void candidate;
    }
    // 扫描 intent 目录按 reintentKey/oldRequestId 定位。
    const dir = join(host.root, 'reintent');
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const raw = await readJsonFile<unknown>(join(dir, entry.name));
      if (!isReintentIntent(raw)) continue;
      const hold = raw.settlementHold;
      if (hold && hold.phase !== 'installing'
        && hold.holdToken === proof.holdToken
        && hold.scopeHash === proof.scopeHash
        && (proof.reintentKey === undefined || raw.reintentKey === proof.reintentKey)) {
        return { intent: raw, path: join(dir, entry.name) };
      }
      if (proof.reintentKey && raw.reintentKey === proof.reintentKey) {
        return { intent: raw, path: join(dir, entry.name) };
      }
      if (raw.old.leafId === input.location.itemId) return { intent: raw, path: join(dir, entry.name) };
    }
    return null;
  }
  const intent = await readReintentIntent(host.root, oldRoot);
  if (!intent) return null;
  return { intent, path: reintentIntentPath(host.root, oldRoot) };
}

function validateIntentBoundProof(
  intent: ReintentIntent,
  proof: ReconcileProof,
  input: SettleReconcileHoldInput,
  fence: MaintenanceFenceLike,
): boolean {
  if (proof.reintentKey && proof.reintentKey !== intent.reintentKey) return false;
  if (proof.oldLineageRootId && proof.oldLineageRootId !== intent.oldLineageRootId) return false;
  const hold = intent.settlementHold;
  if (!hold || hold.phase === 'installing') return false;
  if (hold.holdToken !== proof.holdToken
    || hold.scopeHash !== proof.scopeHash
    || hold.attempt !== proof.attempt
    || hold.evidenceHash !== proof.evidenceHash) return false;
  if (!isBoundWorkerMatch(hold.boundWorker, proof)) return false;
  if (!isProofBindingMatch(proof, input, fence)) return false;
  if (hold.phase === 'terminal') return false;
  return true;
}

async function writeDeadSettlementAudit(
  host: OutboxHost,
  input: SettleReconcileHoldInput,
  proof: ReconcileProof,
  auditDigest: string,
  at: number,
  options?: { fence?: ReintentWriteOptions['fence'] },
): Promise<void> {
  if (options?.fence) await options.fence.assert();
  const path = host.deadPathFor(input.location.itemId);
  const dead = await readJsonFile<OutboxItem>(path);
  if (!dead) throw new LocalLayerError('outbox_not_found', 'dead 旧项缺失');
  const meta = {
    ...(dead.meta ?? {}),
    deadSettlement: {
      kind: 'ambiguous_committed' as const,
      at,
      holdToken: input.holdToken,
      attempt: input.attempt,
      evidenceHash: input.evidenceHash,
      auditNonce: sha256Hex(proof.nonce),
      auditDigest,
    },
  };
  const next: OutboxItem = { ...dead, state: 'dead', meta };
  delete next.reconcileHold;
  const activeAmbiguity = next.ambiguousUnresolved;
  if (activeAmbiguity?.possibleCommit === true) {
    delete next.ambiguousUnresolved;
    if (next.lastFailure) {
      const lastFailure = { ...next.lastFailure };
      delete lastFailure.possibleCommit;
      next.lastFailure = lastFailure;
    }
  }
  await writeJsonAtomic(path, next);
  await fsyncParentDirectory(path);
  const done: DeadSettlementDone = {
    version: 1,
    kind: 'dead_settlement_done',
    itemId: input.location.itemId,
    outcome: 'committed',
    holdToken: input.holdToken,
    attempt: input.attempt,
    evidenceHash: input.evidenceHash,
    auditDigest,
    at,
  };
  const donePath = deadSettlementDonePath(host, input.location.itemId);
  await writeJsonAtomic(donePath, done);
  await fsyncParentDirectory(donePath);
}

async function writeSettleAudit(
  host: Pick<OutboxHost, 'root'>,
  input: SettleReconcileHoldInput,
  proof: ReconcileProof,
  auditDigest: string,
  outcomeKind: string,
  at: number,
): Promise<{ path: string; audit: SettleAudit }> {
  const path = settleAuditPath(host, input.location);
  const audit: SettleAudit = {
    v: 1,
    kind: 'settle_audit',
    location: { area: input.location.area, itemId: input.location.itemId },
    itemId: input.location.itemId,
    scopeHash: input.scopeHash,
    oldRequestId: input.proof.oldRequestId,
    holdToken: input.holdToken,
    attempt: input.attempt,
    outcome: input.outcome,
    evidenceHash: input.evidenceHash,
    proofNonce: proof.nonce,
    proofAttempt: proof.attempt,
    auditDigest,
    outcomeKind,
    at,
  };
  await writeJsonAtomic(path, audit);
  await fsyncParentDirectory(path);
  return { path, audit };
}

/**
 * 维护专用 settleReconcileHold：强制 MaintenanceFence + 完整 proof + 本地 proofKey 校验。
 * 顺序：proof-consumption 审计 → settle_audit → 原子改/删 leaf/intent。
 */
export async function settleReconcileHold(
  host: OutboxHost,
  fence: MaintenanceFenceLike,
  input: SettleReconcileHoldInput,
  options: SettleReconcileHoldOptions,
): Promise<SettleReconcileHoldResult> {
  const now = options.now ?? Date.now();
  if (!fence || typeof fence.assert !== 'function'
    || typeof fence.ownerToken !== 'string' || typeof fence.epoch !== 'number') {
    throw new LocalLayerError('recovery_blocked', 'maintenance_fence_required');
  }
  try {
    await fence.assert();
  } catch (error) {
    return {
      status: 'conflict',
      reason: error instanceof Error ? error.message : 'maintenance_fence_failed',
      code: 'maintenance_fence_failed',
    };
  }
  const proof = input.proof;
  if (!verifyReconcileProofShape(proof)) {
    return { status: 'conflict', reason: 'proof_invalid', code: 'validation_error' };
  }
  if (!verifyReconcileProofMac(proof, options.proofKey)) {
    return { status: 'conflict', reason: 'proof_mac_invalid', code: 'stale_settlement_hold' };
  }
  if (proof.issuedAt > now || now > proof.expiresAt) {
    return { status: 'conflict', reason: 'proof_expired', code: 'stale_settlement_hold' };
  }
  const maxExpires = Math.min(proof.issuedAt + PROOF_TTL_MS, proof.leaseUntil);
  if (proof.expiresAt > maxExpires) {
    return { status: 'conflict', reason: 'proof_ttl_invalid', code: 'stale_settlement_hold' };
  }
  if (!isProofBindingMatch(proof, input, fence)) {
    return { status: 'conflict', reason: 'proof_binding_mismatch', code: 'stale_settlement_hold' };
  }
  if (options.verifyBarrier) {
    const barrierOk = await options.verifyBarrier({
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
      outcome: input.outcome,
      evidenceHash: input.evidenceHash,
      proof,
    });
    if (!barrierOk) {
      return { status: 'conflict', reason: 'barrier_not_authorized', code: 'stale_settlement_hold' };
    }
  }
  const auditPathInfo = settleAuditPath(host, input.location);
  const existingAuditRaw = await readJsonFile<unknown>(auditPathInfo);
  const existingAudit = isObject(existingAuditRaw) && existingAuditRaw.kind === 'settle_audit'
    ? existingAuditRaw as unknown as SettleAudit
    : null;
  const auditMatches = existingAudit !== null && settleAuditMatchesInput(existingAudit, input);
  let existingAuditConsumption: ProofConsumptionAudit | null = null;
  if (auditMatches && existingAudit) {
    const oldConsumptionPath = proofConsumptionFilePath(host, {
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
      nonce: existingAudit.proofNonce,
    });
    const oldConsumption = await readJsonFile<ProofConsumptionAudit>(oldConsumptionPath);
    if (!isProofConsumptionAudit(oldConsumption)
      || !consumptionMatchesSettleAudit(oldConsumption, input, existingAudit)) {
      return { status: 'conflict', reason: 'settle_audit_consumption_missing', code: 'proof_consumption_corrupt' };
    }
    existingAuditConsumption = oldConsumption;
  } else if (existingAudit && existingAudit.outcome === input.outcome) {
    return { status: 'conflict', reason: 'settle_audit_exists_other_nonce', code: 'stale_settlement_hold' };
  }
  const leaf = await leafForInput(host, input);
  if (!isOutboxItem(leaf)) {
    // crash 后重试时 confirmRenew 会签发新 nonce；以 durable settle_audit + 对应 proof-consumption
    // 作为幂等依据：只要绑定/outcome/evidence 一致且 leaf 已消失（active committed 已删），即 duplicate。
    if (auditMatches && existingAuditConsumption) {
      if (input.outcome === 'committed') {
        const dupIntent = await resolveIntentBoundIntent(host, input, proof);
        if (dupIntent && dupIntent.intent.settlementHold
          && dupIntent.intent.settlementHold.phase !== 'installing'
          && dupIntent.intent.settlementHold.scopeHash === input.scopeHash
          && dupIntent.intent.settlementHold.holdToken === input.holdToken
          && dupIntent.intent.settlementHold.attempt === input.attempt
          && dupIntent.intent.old.leafId === input.location.itemId) {
          await fence.assert();
          await finalizeCommittedIntentCleanup(
            host, input, proof, existingAuditConsumption.auditDigest, dupIntent, null, fence, now, options,
          );
        }
      }
      return {
        status: 'duplicate',
        outcome: input.outcome,
        auditDigest: existingAuditConsumption.auditDigest,
      };
    }
    // 若存在当前 proof nonce 的 proof-consumption 但 leaf 缺失且无匹配审计：conflict，保留审计。
    const consumptionPath = proofConsumptionFilePath(host, {
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
      nonce: proof.nonce,
    });
    const existingConsumption = await readJsonFile<ProofConsumptionAudit>(consumptionPath);
    if (existingConsumption) {
      return { status: 'conflict', reason: 'leaf_missing_after_consumption', code: 'stale_settlement_hold' };
    }
    return { status: 'conflict', reason: 'leaf_not_found', code: 'stale_settlement_hold' };
  }
  if (auditMatches && existingAuditConsumption) {
    // after-settle-audit / after-leaf 故障重试：若 leaf 已反映本次 settle 终态则幂等 duplicate。
    let alreadyApplied = false;
    if (input.outcome === 'committed') {
      const settledMeta = (isObject(leaf.meta?.reintentCommittedSettled) ? leaf.meta.reintentCommittedSettled : null)
        ?? (isObject(leaf.meta?.deadSettlement) ? leaf.meta.deadSettlement : null);
      if (isObject(settledMeta) && settledMeta.auditDigest === existingAuditConsumption.auditDigest) alreadyApplied = true;
    } else {
      const holdStillMatches = isReconcileHold(leaf.reconcileHold)
        && leaf.reconcileHold.holdToken === input.holdToken
        && leaf.reconcileHold.attempt === input.attempt
        && leaf.reconcileHold.scopeHash === input.scopeHash;
      if (!holdStillMatches) {
        if (input.decision === 'to_reintent_prepare') {
          if (isReintentIntentRef(leaf.reintentIntent)) alreadyApplied = true;
        } else if (input.location.area === 'dead' || input.decision === 'restore_dead') {
          if (leaf.state === 'dead') alreadyApplied = true;
        } else if (input.location.area === 'active' && leaf.state === 'active') {
          alreadyApplied = true;
        }
      }
    }
    if (alreadyApplied) {
      if (input.outcome === 'committed') {
        const dupIntent = await resolveIntentBoundIntent(host, input, proof);
        if (dupIntent && dupIntent.intent.settlementHold
          && dupIntent.intent.settlementHold.phase !== 'installing'
          && dupIntent.intent.settlementHold.scopeHash === input.scopeHash
          && dupIntent.intent.settlementHold.holdToken === input.holdToken
          && dupIntent.intent.settlementHold.attempt === input.attempt
          && dupIntent.intent.old.leafId === input.location.itemId) {
          await fence.assert();
          await finalizeCommittedIntentCleanup(
            host, input, proof, existingAuditConsumption.auditDigest, dupIntent, leaf, fence, now, options,
          );
        }
      }
      return {
        status: 'duplicate',
        outcome: input.outcome,
        auditDigest: existingAuditConsumption.auditDigest,
      };
    }
  }

  // 解析模式：reconcileHold 或 intent-bound。
  const hold = isReconcileHold(leaf.reconcileHold) ? leaf.reconcileHold : null;
  const isIntentBoundArea = input.location.area === 'replaced';
  let intentInfo: { intent: ReintentIntent; path: string } | null = null;
  if (hold) {
    if (input.location.area === 'dead' && leaf.state !== 'dead') {
      return { status: 'conflict', reason: 'dead_state_mismatch', code: 'stale_settlement_hold' };
    }
    if (input.location.area === 'active' && leaf.state !== 'pending') {
      return { status: 'conflict', reason: 'leaf_not_pending', code: 'stale_settlement_hold' };
    }
    if (hold.scopeHash !== input.scopeHash
      || hold.holdToken !== input.holdToken
      || hold.attempt !== input.attempt
      || hold.definitionDigest !== input.definitionDigest
      || hold.latchSnapshot !== input.latchSnapshot
      || hold.oldState !== input.oldState
      || (input.baseRevision !== undefined && hold.baseRevision !== input.baseRevision)) {
      return { status: 'conflict', reason: 'hold_fields_mismatch', code: 'stale_settlement_hold' };
    }
    if (!isBoundWorkerMatch(hold.boundWorker, proof)) {
      return { status: 'conflict', reason: 'bound_worker_mismatch', code: 'stale_settlement_hold' };
    }
    // 校验 definitionDigest 与旧 leaf 当前定义一致。
    if (definitionDigestOf(leaf) !== hold.definitionDigest) {
      return { status: 'conflict', reason: 'definition_changed', code: 'stale_settlement_hold' };
    }
  } else if (isIntentBoundArea || input.location.area === 'dead' || input.location.area === 'active') {
    intentInfo = await resolveIntentBoundIntent(host, input, proof);
    if (!intentInfo) {
      return { status: 'conflict', reason: 'reconcile_hold_missing', code: 'stale_settlement_hold' };
    }
    if (!validateIntentBoundProof(intentInfo.intent, proof, input, fence)) {
      return { status: 'conflict', reason: 'intent_binding_mismatch', code: 'stale_settlement_hold' };
    }
    const snapshot = intentInfo.intent.old.oldSnapshot;
    if (!snapshot || !itemMatchesOldSnapshot(leaf, snapshot)) {
      // replaced/dead 带 reintentRetired/reintentIntent 时 oldSnapshotHash 已 strip；仍应匹配。
      if (!snapshot || oldSnapshotHashOf(leaf) !== oldSnapshotHashOf(snapshot)) {
        return { status: 'conflict', reason: 'intent_old_snapshot_mismatch', code: 'stale_settlement_hold' };
      }
    }
    if (input.location.area === 'replaced') {
      if (leaf.state !== 'replaced') {
        return { status: 'conflict', reason: 'replaced_state_mismatch', code: 'stale_settlement_hold' };
      }
      if (leaf.reconcileHold?.version === 1) {
        return { status: 'conflict', reason: 'replaced_must_not_have_hold', code: 'stale_settlement_hold' };
      }
      if (!isObject(leaf.meta?.reintentRetired)
        || (leaf.meta?.reintentRetired as { byLineageRootId?: string }).byLineageRootId !== intentInfo.intent.new.id) {
        return { status: 'conflict', reason: 'replaced_not_retired', code: 'stale_settlement_hold' };
      }
      const expected = expectedReintentIntent(intentInfo.intent);
      if (!isReintentIntentRef(leaf.reintentIntent)
        || canonicalJson(leaf.reintentIntent) !== canonicalJson(expected)) {
        return { status: 'conflict', reason: 'replaced_reintent_intent_mismatch', code: 'stale_settlement_hold' };
      }
    }
    if (input.location.area === 'dead') {
      if (leaf.state !== 'dead') {
        return { status: 'conflict', reason: 'dead_state_mismatch', code: 'stale_settlement_hold' };
      }
      const expected = expectedReintentIntent(intentInfo.intent);
      if (leaf.reintentIntent !== undefined && canonicalJson(leaf.reintentIntent) !== canonicalJson(expected)) {
        return { status: 'conflict', reason: 'dead_reintent_intent_mismatch', code: 'stale_settlement_hold' };
      }
    }
  } else {
    return { status: 'conflict', reason: 'reconcile_mode_unresolved', code: 'stale_settlement_hold' };
  }

  if (input.outcome === 'not_committed' && input.location.area === 'replaced') {
    return { status: 'conflict', reason: 'replaced_not_committed_forbidden', code: 'stale_settlement_hold' };
  }
  if (input.outcome === 'not_committed' && intentInfo && input.decision !== 'to_reintent_prepare') {
    // intent-bound not_committed 只允许转 re-intent / dead restore；active intent-bound 无回滚路径。
    if (input.location.area === 'active') {
      return { status: 'conflict', reason: 'intent_bound_active_requires_committed', code: 'stale_settlement_hold' };
    }
  }

  // Decide outcomeKind for audit.
  const outcomeKind = input.outcome === 'committed'
    ? (intentInfo ? 'authority_committed' : input.location.area === 'dead' ? 'dead_committed' : 'committed')
    : (input.decision === 'to_reintent_prepare' ? 'to_reintent_prepare'
      : input.location.area === 'dead' ? 'restore_dead' : 'restore_active');

  let auditDigest: string;
  const resumeFromExistingAudit = auditMatches && existingAuditConsumption !== null;
  if (resumeFromExistingAudit && existingAuditConsumption) {
    auditDigest = existingAuditConsumption.auditDigest;
    if (existingAudit && existingAudit.outcomeKind !== outcomeKind) {
      return { status: 'conflict', reason: 'settle_audit_outcome_kind_mismatch', code: 'stale_settlement_hold' };
    }
  } else {
    // proof-consumption 审计（先审计后改 leaf；已有同绑定 continue）。
    const consumptionPath = proofConsumptionFilePath(host, {
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
      nonce: proof.nonce,
    });
    const existingConsumption = await readJsonFile<ProofConsumptionAudit>(consumptionPath);
    let nonceScan: { conflict: boolean };
    try {
      nonceScan = await scanProofConsumptionNonce(host, proof, consumptionPath);
    } catch {
      return { status: 'conflict', reason: 'proof_consumption_corrupt', code: 'proof_consumption_corrupt' };
    }
    if (nonceScan.conflict) {
      return { status: 'conflict', reason: 'proof_nonce_reused', code: 'proof_consumption_corrupt' };
    }
    if (existingConsumption) {
      if (!isProofConsumptionAudit(existingConsumption) || !consumptionBindingMatches(existingConsumption, input)) {
        return { status: 'conflict', reason: 'proof_consumption_binding_conflict', code: 'stale_settlement_hold' };
      }
      auditDigest = existingConsumption.auditDigest;
    } else {
      const consumedAt = now;
      const base = {
        v: 1 as const,
        kind: 'proof_consumption' as const,
        scopeHash: input.scopeHash,
        oldScopeHash: input.scopeHash,
        oldRequestId: proof.oldRequestId,
        holdToken: input.holdToken,
        attempt: input.attempt,
        nonce: proof.nonce,
        nonceDigest: sha256Hex(proof.nonce),
        outcome: input.outcome,
        evidenceHash: input.evidenceHash,
        proofMac: proof.proofMac,
        issuedAt: proof.issuedAt,
        expiresAt: proof.expiresAt,
        location: { area: input.location.area, itemId: input.location.itemId },
        itemId: input.location.itemId,
        consumedAt,
      };
      auditDigest = sha256Canonical(base);
      const audit: ProofConsumptionAudit = { ...base, auditDigest };
      await fence.assert();
      await writeJsonAtomic(consumptionPath, audit);
      await fsyncParentDirectory(consumptionPath);
      await options.fault?.('after-proof-consumption');
    }
    await fence.assert();
    await writeSettleAudit(host, input, proof, auditDigest, outcomeKind, now);
    await options.fault?.('after-settle-audit');
  }

  if (input.outcome === 'committed') {
    if (input.location.area === 'active') {
      await fence.assert();
      await rm(leafPathFor(host, input), { force: true });
      await fsyncParentDirectory(leafPathFor(host, input));
      await options.fault?.('after-leaf-settled');
      if (intentInfo) {
        await finalizeCommittedIntentCleanup(host, input, proof, auditDigest, intentInfo, null, fence, now, options);
      }
    } else if (input.location.area === 'dead') {
      await fence.assert();
      if (intentInfo) {
        const path = host.deadPathFor(input.location.itemId);
        const dead = await readJsonFile<OutboxItem>(path);
        if (!dead) return { status: 'conflict', reason: 'dead_missing_during_settle', code: 'stale_settlement_hold' };
        await finalizeCommittedIntentCleanup(host, input, proof, auditDigest, intentInfo, dead, fence, now, options);
      } else {
        await writeDeadSettlementAudit(host, input, proof, auditDigest, now, { fence });
        await options.fault?.('after-dead-settled');
      }
    } else if (input.location.area === 'replaced') {
      await fence.assert();
      if (!intentInfo) return { status: 'conflict', reason: 'replaced_requires_intent', code: 'stale_settlement_hold' };
      const path = host.replacedPathFor(input.location.itemId);
      const replaced = await readJsonFile<OutboxItem>(path);
      if (!replaced) return { status: 'conflict', reason: 'replaced_missing_during_settle', code: 'stale_settlement_hold' };
      await finalizeCommittedIntentCleanup(host, input, proof, auditDigest, intentInfo, replaced, fence, now, options);
    }
    return {
      status: 'settled',
      outcome: 'committed',
      location: input.location,
      itemId: input.location.itemId,
      auditDigest,
      auditPath: auditPathInfo,
      ...(intentInfo ? { intentKey: intentInfo.intent.reintentKey } : {}),
    };
  }

  // not_committed
  if (input.decision === 'to_reintent_prepare') {
    await fence.assert();
    let intent: ReintentIntent;
    if (intentInfo) {
      intent = intentInfo.intent;
      if (intent.status !== 'prepared') {
        return { status: 'conflict', reason: 'intent_not_prepared_for_prepare', code: 'stale_settlement_hold' };
      }
      if (!hold) {
        // intent-bound dead not_committed to_reintent_prepare: 允许保持/更新 prepared。
        const updated = await installReintentFinalHold(host, intent.oldLineageRootId, {
          settlementHold: intent.settlementHold as ReintentSettlementHoldFinal,
          oldScopeHash: intent.old.oldScopeHash ?? input.scopeHash,
          oldRequestId: proof.oldRequestId,
        }, { fence, now }).catch(() => intent);
        intent = updated;
      }
    } else {
      // step3: 同一个 LCK-5/6 临界区先写 prepared intent（含最终 settlementHold），再清除 hold/转换旧 leaf。
      if (input.outcome !== 'not_committed') {
        return { status: 'conflict', reason: 'to_reintent_prepare_requires_not_committed', code: 'validation_error' };
      }
      const oldSnapshot = reconstructOldItemFromHold(leaf, hold!);
      const planned = planReintentIntent({
        oldItem: oldSnapshot,
        oldRoot: leaf.lineageRootId ?? leaf.id,
        reason: 'ambiguous_not_committed',
        now,
        leafStateBefore: input.location.area === 'dead' ? 'dead' : 'active',
        capabilityScope: {
          v: 1,
          scopeHash: input.scopeHash,
          route: 'reconcile',
          requestId: proof.oldRequestId,
          bodyHash: outboxBodyDigest(oldSnapshot.body),
        },
      });
      const holdFinal: ReintentSettlementHoldFinal = {
        holdToken: input.holdToken,
        scopeHash: input.scopeHash,
        oldRequestId: proof.oldRequestId,
        evidenceHash: input.evidenceHash,
        outcome: 'not_committed',
        phase: 'reintent-prepare',
        reintentKey: planned.reintentKey,
        oldLineageRootId: planned.oldLineageRootId,
        oldRoot: planned.oldLineageRootId,
        attempt: input.attempt,
        boundWorker: {
          ownerToken: fence.ownerToken,
          epoch: proof.workerEpoch,
          sessionId: proof.workerSession,
          pid: proof.workerPid,
          startTime: proof.workerStartTime,
          workerTokenHash: proof.workerTokenHash,
        },
        updatedAt: now,
      };
      intent = {
        ...planned,
        s0Stage: 'installed',
        old: {
          ...planned.old,
          oldScopeHash: input.scopeHash,
          oldRequestId: proof.oldRequestId,
        },
        settlementHold: holdFinal,
      };
      const intentPath = reintentIntentPath(host.root, intent.oldLineageRootId);
      const existingRaw = await readJsonFile<unknown>(intentPath);
      if (existingRaw !== null) {
        if (!isReintentIntent(existingRaw) || existingRaw.reintentKey !== intent.reintentKey) {
          return { status: 'conflict', reason: 'reintent_intent_conflict', code: 'outbox_conflict' };
        }
      } else {
        await writeJsonAtomic(intentPath, intent);
        await fsyncParentDirectory(intentPath);
        await options.fault?.('after-reintent-intent-prepare');
      }
      intentInfo = { intent, path: intentPath };
    }
    // 再原子写旧 leaf：清除 reconcileHold；active/pending→pending+reintentIntent；dead 保持 dead+markers。
    const expected = expectedReintentIntent(intentInfo.intent);
    const capabilityScope = intentInfo.intent.old.capabilityScope;
    const path = leafPathFor(host, input);
    if (input.location.area === 'dead') {
      const dead = await readJsonFile<OutboxItem & { deadAt?: number }>(path);
      if (!dead || dead.state !== 'dead') {
        return { status: 'conflict', reason: 'dead_missing_for_prepare', code: 'stale_settlement_hold' };
      }
      const next: OutboxItem = {
        ...dead,
        state: 'dead',
        reintentIntent: expected,
        meta: {
          ...(dead.meta ?? {}),
          ...(capabilityScope ? { capabilityScope } : {}),
        },
        reintentPrepared: {
          reintentKey: intentInfo.intent.reintentKey,
          holdToken: input.holdToken,
          attempt: input.attempt,
          updatedAt: now,
        },
      };
      delete next.reconcileHold;
      await writeJsonAtomic(path, next);
      await fsyncParentDirectory(path);
      const deadAt = typeof dead.deadAt === 'number' ? dead.deadAt : now;
      const existingProt = await readProtectedRecord(host.reconcileRoot, dead.id);
      const record: ReintentProtectedRecord = {
        version: 1,
        oldId: dead.id,
        lineageRootId: intentInfo.intent.oldLineageRootId,
        reintentKey: intentInfo.intent.reintentKey,
        deadAt,
        terminalAt: existingProt?.terminalAt ?? 0,
        protectionUntil: Math.max(existingProt?.protectionUntil ?? 0, deadAt + 30 * 24 * 60 * 60 * 1000),
      };
      await writeProtectedRecord(host, record, { fence, now });
    } else {
      const current = await readJsonFile<OutboxItem>(path);
      if (!current) return { status: 'conflict', reason: 'leaf_missing_for_prepare', code: 'stale_settlement_hold' };
      const next: OutboxItem = {
        ...current,
        state: 'pending',
        reintentIntent: expected,
        meta: {
          ...(current.meta ?? {}),
          ...(capabilityScope ? { capabilityScope } : {}),
        },
      };
      delete next.reconcileHold;
      delete next.reintentPrepared;
      await writeJsonAtomic(path, next);
      await fsyncParentDirectory(path);
    }
    await options.fault?.('after-leaf-converted');
    return {
      status: 'settled',
      outcome: 'not_committed',
      location: input.location,
      itemId: input.location.itemId,
      auditDigest,
      auditPath: auditPathInfo,
      decision: 'to_reintent_prepare',
      intentKey: intentInfo.intent.reintentKey,
    };
  }

  // restore active / dead
  await fence.assert();
  const path = leafPathFor(host, input);
  const current = await readJsonFile<OutboxItem>(path);
  if (!current) return { status: 'conflict', reason: 'leaf_missing_for_restore', code: 'stale_settlement_hold' };
  const next: OutboxItem = { ...current };
  delete next.reconcileHold;
  if (next.ambiguousUnresolved?.possibleCommit === true) {
    delete next.ambiguousUnresolved;
    if (next.lastFailure) {
      const lastFailure = { ...next.lastFailure };
      delete lastFailure.possibleCommit;
      next.lastFailure = lastFailure;
    }
  }
  if (input.decision === 'restore_dead' || input.location.area === 'dead') {
    next.state = 'dead';
  } else {
    if (input.location.area !== 'active' || input.oldState === 'dead') {
      return { status: 'conflict', reason: 'restore_active_location_mismatch', code: 'stale_settlement_hold' };
    }
    next.state = 'active';
    next.meta = {
      ...(next.meta ?? {}),
      ambiguousResolution: 'c2_not_committed',
    };
    delete next.meta.ambiguousResolvedAt;
  }
  await writeJsonAtomic(path, next);
  await fsyncParentDirectory(path);
  await options.fault?.('after-leaf-restored');
  return {
    status: 'settled',
    outcome: 'not_committed',
    location: input.location,
    itemId: input.location.itemId,
    auditDigest,
    auditPath: auditPathInfo,
    decision: next.state === 'dead' ? 'restore_dead' : 'restore_active',
  };
}

/** 断言 maintenance fence（供 worker 本地 wrapper 复用）。 */
export async function assertMaintenanceFence(fence: MaintenanceFenceLike | null | undefined): Promise<void> {
  if (!fence || typeof fence.assert !== 'function'
    || typeof fence.ownerToken !== 'string' || typeof fence.epoch !== 'number') {
    throw new LocalLayerError('recovery_blocked', 'maintenance_fence_required');
  }
  await fence.assert();
}

/** 维护专用 outbox 门面：所有方法要求显式 fence 位置参数（无默认/无可选绕过）。 */
export function createMaintenanceScopedOutbox(host: OutboxHost) {
  return {
    host,
    async applyReconcileHold(
      fence: MaintenanceFenceLike,
      item: OutboxItem,
      area: ReintentLocationArea,
      hold: OutboxReconcileHold,
      options?: Omit<ReintentWriteOptions, 'fence'>,
    ) {
      await assertMaintenanceFence(fence);
      return applyReconcileHold(host, item, area, hold, { ...options, fence });
    },
    async settleReconcileHold(
      fence: MaintenanceFenceLike,
      input: SettleReconcileHoldInput,
      options: SettleReconcileHoldOptions,
    ) {
      await assertMaintenanceFence(fence);
      return settleReconcileHold(host, fence, input, options);
    },
    async archiveTerminalSummary(
      fence: MaintenanceFenceLike,
      intent: ReintentIntent,
      input: { reason: string; opId?: string; terminalAt?: number },
      options?: Omit<ReintentWriteOptions, 'fence'>,
    ) {
      await assertMaintenanceFence(fence);
      return archiveReintentTerminalSummary(host, intent, input, { ...options, fence });
    },
    async deleteRawIntent(
      fence: MaintenanceFenceLike,
      intent: ReintentIntent,
      options?: Omit<ReintentWriteOptions, 'fence'>,
    ) {
      await assertMaintenanceFence(fence);
      return deleteReintentRawIntent(host, intent, { ...options, fence });
    },
  };
}

// 供 coordinator 复用：导出 intent-bound helper 以校验 replaced/dead 并构建 op data。
export { reintentOpDataForIntent, buildNewItemFromIntent, itemMatchesIntendedNew, readReintentDone };
