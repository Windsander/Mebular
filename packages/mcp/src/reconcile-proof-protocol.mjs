// C2.1 §2.5/§5.6 proof-consumption / spill / folded ledger+buckets / cleanup plans /
// canonical rebuild roots 的纯协议助手（canonical JSON、domain checksum、schema 校验）。

import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { canonicalJson, sha256Hex } from './reconcile-safe-lock.mjs';

export class ProofProtocolError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'ProofProtocolError';
    this.code = code;
  }
}

async function readdirDurableOrAbsent(dir, options = { withFileTypes: true }) {
  try {
    return await readdir(dir, options);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function statDurableOrAbsent(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function collectDurableFilesRecursive(dir, suffix = '.json') {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...await collectDurableFilesRecursive(path, suffix));
      continue;
    }
    if (!entry.isFile()) continue;
    if (suffix && !entry.name.endsWith(suffix)) continue;
    if (entry.name.includes('.tmp-')) continue;
    out.push({ path, name: entry.name });
  }
  return out;
}

export async function scanAllProofNonceBindings(dataDir) {
  const map = new Map();
  const addBinding = (binding, sourceKey) => {
    if (!HEX64.test(String(binding.nonceDigest ?? '')) || !HEX64.test(String(binding.scopeHash ?? ''))
      || typeof binding.holdToken !== 'string' || !isInt(binding.attempt)) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'all-layer nonce binding 非法');
    }
    const existing = map.get(binding.nonceDigest);
    if (existing) {
      if (existing.scopeHash !== binding.scopeHash
        || existing.holdToken !== binding.holdToken
        || existing.attempt !== binding.attempt
        || (binding.outcome !== undefined && existing.outcome !== undefined && existing.outcome !== binding.outcome)
        || (binding.evidenceHash !== undefined && existing.evidenceHash !== undefined && existing.evidenceHash !== binding.evidenceHash)) {
        throw new ProofProtocolError('proof_consumption_corrupt', '跨层 nonceDigest 绑定冲突');
      }
      if (existing.sources.includes(sourceKey)) {
        throw new ProofProtocolError('proof_consumption_corrupt', '同层 nonceDigest 重复');
      }
      existing.sources.push(sourceKey);
      return;
    }
    map.set(binding.nonceDigest, { ...binding, sources: [sourceKey] });
  };
  // hot active/history
  const hot = await scanProofConsumptionFiles(dataDir);
  for (const f of hot) {
    addBinding({
      nonceDigest: f.record.nonceDigest,
      scopeHash: f.record.scopeHash,
      holdToken: f.record.holdToken,
      attempt: f.record.attempt,
      outcome: f.record.outcome,
      evidenceHash: f.record.evidenceHash,
    }, `hot:${f.tier}:${f.fileName}`);
  }
  // quarantine proof files
  const quarantine = await scanQuarantineProofFiles(dataDir);
  for (const qf of quarantine) {
    addBinding({
      nonceDigest: qf.record.nonceDigest,
      scopeHash: qf.record.scopeHash,
      holdToken: qf.record.holdToken,
      attempt: qf.record.attempt,
      outcome: qf.record.outcome,
      evidenceHash: qf.record.evidenceHash,
    }, `quarantine:${qf.cleanupId}:${qf.fileName}`);
  }
  const reconcileRoot = join(dataDir, 'reconcile');
  const compactedDir = join(reconcileRoot, 'proof-compacted');
  // compacted chunks（仅顶层 *.json）
  const compactedEntries = await readdirDurableOrAbsent(compactedDir, { withFileTypes: true });
  for (const entry of compactedEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const bytes = await readFile(join(compactedDir, entry.name));
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch {
      throw new ProofProtocolError('proof_compaction_invalid', `compacted chunk 损坏 ${entry.name}`);
    }
    validateCompactedChunk(parsed, entry.name);
    for (const e of parsed.entries) {
      addBinding({
        nonceDigest: e.nonceDigest,
        scopeHash: parsed.scopeHash,
        holdToken: parsed.holdToken,
        attempt: e.attempt,
        outcome: e.outcome,
        evidenceHash: e.evidenceHash,
      }, `compacted:${entry.name}`);
    }
  }
  // spill live + .prepared + .aborted（全部 spill entries 参与跨层 nonce unique）
  const spillRoot = join(compactedDir, 'spill');
  const spillFiles = [
    ...(await collectDurableFilesRecursive(spillRoot, '.json')).map((file) => ({ ...file, source: 'live' })),
    ...(await collectDurableFilesRecursive(join(spillRoot, '.prepared'), '.json')).map((file) => ({ ...file, source: '.prepared' })),
    ...(await collectDurableFilesRecursive(join(spillRoot, '.aborted'), '.json')).map((file) => ({ ...file, source: '.aborted' })),
  ];
  for (const file of spillFiles) {
    const bytes = await readFile(file.path);
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch {
      throw new ProofProtocolError('proof_consumption_corrupt', `spill 文件损坏 ${file.name}`);
    }
    validateSpillRecord(parsed);
    for (const e of parsed.entries) {
      addBinding({
        nonceDigest: e.nonceDigest,
        scopeHash: e.scopeHash,
        holdToken: e.holdToken,
        attempt: e.attempt,
        outcome: e.outcome,
        evidenceHash: e.evidenceHash,
      }, `spill:${file.source}:${file.name}`);
    }
  }
  // folded canonical/staging 结构校验（读错误/损坏 fail-closed）+ ledger/root 与实际 buckets 对账
  // + folded nonceDigests 加入全层唯一性集合（source spill 移入 .aborted 后仍拒绝旧 nonce 重用）。
  const foldedDir = join(compactedDir, 'folded');
  let foldedLedger = null;
  const ledgerStat = await statDurableOrAbsent(join(foldedDir, 'ledger.json'));
  if (ledgerStat && ledgerStat.isFile()) {
    const raw = await readFile(join(foldedDir, 'ledger.json'), 'utf8');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new ProofProtocolError('proof_consumption_corrupt', 'folded ledger 损坏'); }
    validateFoldedLedger(parsed);
    foldedLedger = parsed;
  }
  const canonicalBuckets = [];
  const foldedSeenNonce = new Set();
  const addFoldedNonce = (nonceDigest, sourceLabel) => {
    if (foldedSeenNonce.has(nonceDigest)) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'folded 层 nonceDigest 重复');
    }
    foldedSeenNonce.add(nonceDigest);
    const existing = map.get(nonceDigest);
    if (existing) {
      if (existing.foldedOnly) {
        throw new ProofProtocolError('proof_consumption_corrupt', 'folded 层 nonceDigest 重复');
      }
      if (existing.sources.some((src) => src.startsWith('folded:'))) {
        throw new ProofProtocolError('proof_consumption_corrupt', 'folded 层 nonceDigest 重复');
      }
      // 仅允许同源 spill .aborted/.prepared 残留与新 folded 摘要并存；hot/quarantine/compacted/live spill 冲突拒绝。
      const onlyAuxSpill = existing.sources.every((src) => src.startsWith('spill:.aborted:'));
      if (!onlyAuxSpill) {
        throw new ProofProtocolError('proof_consumption_corrupt', 'folded 层 nonceDigest 与 live 层冲突');
      }
      existing.sources.push(sourceLabel);
      return;
    }
    map.set(nonceDigest, {
      nonceDigest,
      foldedOnly: true,
      sources: [sourceLabel],
    });
  };
  for (const spec of [join(foldedDir, 'buckets'), join(foldedDir, '.staging')]) {
    const files = await collectDurableFilesRecursive(spec, '.json');
    const isCanonical = spec.endsWith('buckets');
    for (const file of files) {
      const m = /^bucket-(\d{3})\.json$/.exec(file.name);
      if (!m) continue;
      const bytes = await readFile(file.path);
      let parsed;
      try { parsed = JSON.parse(bytes.toString('utf8')); } catch {
        throw new ProofProtocolError('proof_consumption_corrupt', `folded bucket 损坏 ${file.name}`);
      }
      validateFoldedBucket(parsed, Number(m[1]));
      if (!isCanonical) continue;
      canonicalBuckets.push(parsed);
    }
  }
  // 分段 folded nonce 段（有界 16KiB/段，替代 bucket 内无限累积 nonceDigests）。
  const segmentsByBucket = new Map();
  const nonceSegmentFiles = await collectDurableFilesRecursive(join(foldedDir, 'nonces'), '.json');
  for (const file of nonceSegmentFiles) {
    const bytes = await readFile(file.path);
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch {
      throw new ProofProtocolError('proof_consumption_corrupt', `folded nonce segment 损坏 ${file.name}`);
    }
    const m = /^bucket-(\d{3})-\d{8}-\d{4}\.json$/.exec(file.name);
    validateFoldedNonceSegment(parsed, file.name, m ? Number(m[1]) : null);
    const list = segmentsByBucket.get(parsed.bucketId) ?? [];
    list.push(parsed);
    segmentsByBucket.set(parsed.bucketId, list);
  }
  const bucketById = new Map(canonicalBuckets.map((b) => [b.bucketId, b]));
  for (const [bucketId] of segmentsByBucket) {
    if (!bucketById.has(bucketId)) {
      throw new ProofProtocolError('proof_consumption_corrupt', `folded nonce segment 缺少 bucket ${bucketId}`);
    }
  }
  for (const bucket of canonicalBuckets) {
    const sourceBucket = `folded:bucket-${String(bucket.bucketId).padStart(3, '0')}.json`;
    if (Array.isArray(bucket.nonceDigests)) {
      for (const nonceDigest of bucket.nonceDigests) addFoldedNonce(nonceDigest, sourceBucket);
    }
    const hasSegmentMeta = bucket.nonceSegmentCount !== undefined || bucket.nonceDigestsDigest !== undefined;
    const segments = (segmentsByBucket.get(bucket.bucketId) ?? []).slice()
      .sort((a, b) => a.foldSeq - b.foldSeq || a.partIndex - b.partIndex);
    if (hasSegmentMeta) {
      const count = Number(bucket.nonceSegmentCount ?? 0);
      if (!Number.isInteger(count) || count < 0 || segments.length !== count) {
        throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket nonce segment 数量不一致');
      }
      let previousDigest = FOLD_NONCE_CHAIN_GENESIS;
      const byFold = new Map();
      for (const seg of segments) {
        const foldList = byFold.get(seg.foldSeq) ?? [];
        foldList.push(seg);
        byFold.set(seg.foldSeq, foldList);
      }
      for (const foldList of byFold.values()) {
        const partCount = foldList[0].partCount;
        if (foldList.length !== partCount) {
          throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment fold partCount 不一致');
        }
        for (let i = 0; i < partCount; i += 1) {
          const seg = foldList.find((s) => s.partIndex === i);
          if (!seg || seg.partCount !== partCount) {
            throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment part 缺失/重复');
          }
        }
      }
      for (const seg of segments) {
        if (seg.previousDigest !== previousDigest) {
          throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment chain 断裂');
        }
        previousDigest = seg.digest;
        for (const nonceDigest of seg.nonces) addFoldedNonce(nonceDigest, sourceBucket);
      }
      if (count === 0) {
        if (bucket.nonceDigestsDigest !== FOLD_NONCE_CHAIN_GENESIS) {
          throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket empty nonce chain digest 非法');
        }
      } else if (previousDigest !== bucket.nonceDigestsDigest) {
        throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket nonce chain digest 不一致');
      }
    } else if (segments.length > 0) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket 缺少 nonce segment 元数据');
    }
  }
  if (foldedLedger) {
    if (canonicalBuckets.length > FOLD_BUCKET_COUNT) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'folded buckets 超过 256');
    }
    const seenIds = new Set();
    for (const bucket of canonicalBuckets) {
      if (seenIds.has(bucket.bucketId)) {
        throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucketId 重复');
      }
      seenIds.add(bucket.bucketId);
    }
    const actualMerkle = foldLedgerBucketMerkleRoot(canonicalBuckets);
    if (foldedLedger.bucketRootsMerkleRoot !== actualMerkle) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'folded ledger bucketRootsMerkleRoot 与实际 buckets 不一致');
    }
  }
  return map;
}

export function sha256Canonical(value) {
  return sha256Hex(canonicalJson(value));
}

export function rawSha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function canonicalByteLength(record) {
  const copy = { ...record, byteLength: 0 };
  delete copy.checksum;
  return Buffer.byteLength(canonicalJson(copy), 'utf8');
}

export function domainSeal(record, domain) {
  const zero = { ...record, byteLength: 0 };
  delete zero.checksum;
  const body = canonicalJson(zero);
  const byteLength = Buffer.byteLength(body, 'utf8');
  const checksum = sha256Hex(domain ? `${domain}\n${body}` : body);
  const out = { ...record, byteLength, checksum };
  return out;
}

export function verifySealed(record, domain) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (typeof record.byteLength !== 'number' || typeof record.checksum !== 'string') return false;
  const expectedLen = canonicalByteLength(record);
  if (record.byteLength !== expectedLen) return false;
  const zero = { ...record, byteLength: 0 };
  delete zero.checksum;
  const body = canonicalJson(zero);
  const expectedChecksum = sha256Hex(domain ? `${domain}\n${body}` : body);
  return record.checksum === expectedChecksum;
}

const HEX64 = /^[0-9a-f]{64}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);

// ---------------------------------------------------------------------------
// proof-consumption immutable files
// ---------------------------------------------------------------------------

export function proofConsumptionKeyHash(record) {
  return sha256Canonical({
    v: 1,
    scopeHash: record.scopeHash,
    holdToken: record.holdToken,
    attempt: record.attempt,
    nonce: record.nonce,
  });
}

export function validateProofConsumptionRecord(record, fileName = null) {
  if (!isObj(record)) throw new ProofProtocolError('proof_consumption_corrupt', 'proof-consumption 文件不是对象');
  if (record.v !== 1 || record.kind !== 'proof_consumption') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'proof-consumption v/kind 非法');
  }
  if (typeof record.nonce !== 'string' || record.nonce.length < 16) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'proof-consumption nonce 非法');
  }
  if (record.nonceDigest !== sha256Hex(record.nonce)) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'nonceDigest 与 nonce 不一致');
  }
  for (const field of ['scopeHash', 'evidenceHash', 'proofMac', 'auditDigest']) {
    if (typeof record[field] !== 'string' || !HEX64.test(record[field])) {
      throw new ProofProtocolError('proof_consumption_corrupt', `${field} 非法`);
    }
  }
  if (typeof record.holdToken !== 'string' || !record.holdToken) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'holdToken 非法');
  }
  if (!isInt(record.attempt) || record.attempt < 0) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'attempt 非法');
  }
  if (record.outcome !== 'committed' && record.outcome !== 'not_committed') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'outcome 非法');
  }
  if (!isNum(record.issuedAt) || !isNum(record.expiresAt) || !isNum(record.consumedAt)) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'timestamps 非法');
  }
  if (!isObj(record.location) || !['active', 'dead', 'replaced'].includes(record.location.area)
    || typeof record.location.itemId !== 'string') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'location 非法');
  }
  if (typeof record.itemId !== 'string') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'itemId 非法');
  }
  // auditDigest = sha256(canonical(record without auditDigest))
  const copy = { ...record };
  delete copy.auditDigest;
  if (sha256Canonical(copy) !== record.auditDigest) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'auditDigest 不一致');
  }
  const keyHash = proofConsumptionKeyHash(record);
  if (fileName && fileName !== `${keyHash}.json`) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'proof-consumption 文件名 key 不一致');
  }
  return { keyHash };
}

export async function scanProofConsumptionFiles(dataDir) {
  const paths = proofConsumptionPaths(dataDir);
  const entries = [];
  const seenNonce = new Map();
  for (const tier of ['active', 'history']) {
    const dir = tier === 'active' ? paths.activeDir : paths.historyDir;
    const list = await readdirDurableOrAbsent(dir, { withFileTypes: true });
    for (const entry of list) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const filePath = join(dir, entry.name);
      const bytes = await readFile(filePath);
      let record;
      try { record = JSON.parse(bytes.toString('utf8')); } catch {
        throw new ProofProtocolError('proof_consumption_corrupt', `proof-consumption 文件损坏 ${entry.name}`);
      }
      const { keyHash } = validateProofConsumptionRecord(record, entry.name);
      const prev = seenNonce.get(record.nonceDigest);
      if (prev) {
        throw new ProofProtocolError('proof_consumption_corrupt', `nonceDigest 全局冲突 ${record.nonceDigest}`);
      }
      const binding = {
        scopeHash: record.scopeHash,
        holdToken: record.holdToken,
        attempt: record.attempt,
        keyHash,
      };
      seenNonce.set(record.nonceDigest, binding);
      entries.push({
        tier,
        fileName: entry.name,
        filePath,
        fileHash: rawSha256(bytes),
        fileSize: bytes.length,
        keyHash,
        record,
      });
    }
  }
  return entries;
}

export async function scanQuarantineProofFiles(dataDir) {
  const paths = proofConsumptionPaths(dataDir);
  const entries = [];
  const cleanupDirs = await readdirDurableOrAbsent(paths.quarantineDir, { withFileTypes: true });
  for (const dirEntry of cleanupDirs) {
    if (!dirEntry.isDirectory()) continue;
    const cleanupId = dirEntry.name;
    const dir = join(paths.quarantineDir, cleanupId);
    const files = await readdirDurableOrAbsent(dir, { withFileTypes: true });
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const bytes = await readFile(join(dir, entry.name));
      let record;
      try { record = JSON.parse(bytes.toString('utf8')); } catch {
        throw new ProofProtocolError('proof_consumption_corrupt', `quarantine proof 文件损坏 ${cleanupId}/${entry.name}`);
      }
      validateProofConsumptionRecord(record, entry.name);
      entries.push({
        cleanupId,
        fileName: entry.name,
        fileNameHash: sha256Hex(entry.name),
        fileHash: rawSha256(bytes),
        fileSize: bytes.length,
        record,
      });
    }
  }
  entries.sort((a, b) => a.cleanupId.localeCompare(b.cleanupId) || a.fileName.localeCompare(b.fileName));
  return entries;
}

export function proofConsumptionPaths(dataDir) {
  const root = join(dataDir, 'reconcile', 'proof-consumption');
  return {
    root,
    activeDir: join(root, 'active'),
    historyDir: join(root, 'history'),
    quarantineDir: join(root, '.quarantine'),
  };
}

// ---------------------------------------------------------------------------
// proof-compacted chunks / spill segments / folded ledger + buckets
// ---------------------------------------------------------------------------

export const PROOF_COMPACTED_CHUNK_MAX_BYTES = 4096;
export const PROOF_COMPACTED_CHUNK_MAX_ENTRIES = 8;
export const PROOF_SPILL_MAX_BYTES = 256 * 1024;
export const PROOF_SPILL_MAX_ENTRIES = 256;
export const PROOF_SPILL_LIMIT_SEGMENTS = 1024;
export const PROOF_SPILL_LIMIT_BYTES = 256 * 1024 * 1024;
export const FOLD_BUCKET_COUNT = 256;
export const FOLD_BUCKET_MAX_BYTES = 16 * 1024;
export const FOLD_LEDGER_MAX_BYTES = 512 * 1024;
export const FOLD_RING_LIMIT = 1024;
export const FOLD_NONCE_SEGMENT_MAX_BYTES = 16 * 1024;
export const FOLD_NONCE_SEGMENT_MAX_ENTRIES = 200;
export const FOLD_NONCE_CHAIN_GENESIS = '0'.repeat(64);

export function spillEntriesDigest(entries) {
  return sha256Canonical(entries);
}

export function sealSpillRecord(segment) {
  return domainSeal(segment, null);
}

export function validateSpillRecord(record, fileName) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'proof_digest_spill') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'spill schema 非法');
  }
  if (!isInt(record.segmentSeq) || record.segmentSeq < 1) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'spill segmentSeq 非法');
  }
  if (fileName && fileName !== `${String(record.segmentSeq).padStart(8, '0')}.json`) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'spill 文件名 seq 不一致');
  }
  if (!Array.isArray(record.entries) || record.entries.length > PROOF_SPILL_MAX_ENTRIES) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'spill entries 非法');
  }
  for (const entry of record.entries) {
    if (!isObj(entry) || !HEX64.test(String(entry.nonceDigest ?? '')) || !HEX64.test(String(entry.scopeHash ?? ''))
      || typeof entry.holdToken !== 'string' || !isInt(entry.attempt) || !isNum(entry.consumedAt)) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'spill entry 非法');
    }
  }
  if (!verifySealed(record, null)) throw new ProofProtocolError('proof_consumption_corrupt', 'spill checksum 非法');
  if (record.byteLength > PROOF_SPILL_MAX_BYTES) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'spill 超过 256KiB');
  }
  if (record.foldedWatermark !== null && record.foldedWatermark !== undefined) {
    if (!isObj(record.foldedWatermark)) throw new ProofProtocolError('proof_consumption_corrupt', 'spill foldedWatermark 非法');
  }
  return record;
}

export function sealCompactedChunk(chunk) {
  return domainSeal(chunk, null);
}

export function validateCompactedChunk(record, fileName = null, expectedHostHash = null) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'proof_compacted') {
    throw new ProofProtocolError('proof_compaction_invalid', 'compacted schema 非法');
  }
  if (record.tier !== 'history') throw new ProofProtocolError('proof_compaction_invalid', 'compacted tier 必须 history');
  if (!Array.isArray(record.entries) || record.entries.length < 1 || record.entries.length > PROOF_COMPACTED_CHUNK_MAX_ENTRIES) {
    throw new ProofProtocolError('proof_compaction_invalid', 'compacted entries 非法');
  }
  for (const entry of record.entries) {
    if (!isObj(entry) || !HEX64.test(String(entry.nonceDigest ?? '')) || !isInt(entry.attempt)) {
      throw new ProofProtocolError('proof_compaction_invalid', 'compacted entry 非法');
    }
  }
  if (!verifySealed(record, null)) throw new ProofProtocolError('proof_compaction_invalid', 'compacted checksum 非法');
  if (record.byteLength > PROOF_COMPACTED_CHUNK_MAX_BYTES) {
    throw new ProofProtocolError('proof_compaction_invalid', 'compacted chunk 超过 4KiB');
  }
  if (!HEX64.test(String(record.hostHash ?? '')) || !HEX64.test(String(record.scopeHash ?? ''))
    || typeof record.holdToken !== 'string') {
    throw new ProofProtocolError('proof_compaction_invalid', 'compacted host/scope 非法');
  }
  if (record.hostHash !== sha256Canonical({ v: 1, scopeHash: record.scopeHash, holdToken: record.holdToken })) {
    throw new ProofProtocolError('proof_compaction_invalid', 'compacted hostHash 不一致');
  }
  if (expectedHostHash && record.hostHash !== expectedHostHash) {
    throw new ProofProtocolError('proof_compaction_invalid', 'compacted hostHash 不匹配');
  }
  if (!isInt(record.chunkSeq) || record.chunkSeq < 1 || !isInt(record.chunkCount) || record.chunkCount < 1) {
    throw new ProofProtocolError('proof_compaction_invalid', 'compacted chunkSeq 非法');
  }
  if (fileName) {
    if (fileName !== `${record.hostHash}-${String(record.chunkSeq).padStart(8, '0')}.json`) {
      throw new ProofProtocolError('proof_compaction_invalid', 'compacted 文件名不匹配');
    }
  }
  return record;
}

export function foldBucketId(scopeHash, holdToken) {
  const digest = sha256Hex(`proof-fold-bucket-v1\n${canonicalJson({ scopeHash, holdToken })}`);
  return parseInt(digest.slice(0, 8), 16) % FOLD_BUCKET_COUNT;
}

export function foldBucketFrontierHash(frontier) {
  return sha256Hex(`proof-folded-bucket-frontier-v1\n${canonicalJson(frontier)}`);
}

export function foldBucketRootHash(bucket) {
  const body = {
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
  // P1-1：旧格式 bucket（legacy nonceDigests 数组）rootHash 按旧算法（不含任何 nonce 摘要字段）验证，
  // 确保 66339a6f 合法旧桶在迁移前可通过 root/ledger 校验；新格式仅绑定显式 segment 元数据。
  if (bucket.nonceDigestsDigest !== undefined) {
    body.nonceDigestsDigest = bucket.nonceDigestsDigest;
  }
  if (bucket.nonceSegmentCount !== undefined) {
    body.nonceSegmentCount = bucket.nonceSegmentCount;
  }
  return sha256Hex(`proof-folded-bucket-root-v1\n${canonicalJson(body)}`);
}

export function sealFoldedBucket(bucket) {
  return domainSeal(bucket, 'mebular-proof-folded-bucket-v1');
}

export function foldedNonceSegmentDigest({ bucketId, foldSeq, partIndex, partCount, previousDigest, nonces }) {
  return sha256Canonical({
    v: 1,
    kind: 'proof_folded_nonce_chain',
    bucketId,
    foldSeq,
    partIndex,
    partCount,
    previousDigest,
    nonces,
  });
}

export function sealFoldedNonceSegment(record) {
  return domainSeal(record, 'mebular-proof-folded-nonce-segment-v1');
}

export function validateFoldedNonceSegment(record, fileName = null, expectedBucketId = null) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'proof_folded_nonce_segment') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment schema 非法');
  }
  if (!isInt(record.bucketId) || record.bucketId < 0 || record.bucketId >= FOLD_BUCKET_COUNT) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment bucketId 非法');
  }
  if (expectedBucketId !== null && record.bucketId !== expectedBucketId) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment bucketId 不匹配');
  }
  if (!isInt(record.foldSeq) || record.foldSeq < 1
    || !isInt(record.partIndex) || record.partIndex < 0
    || !isInt(record.partCount) || record.partCount < 1 || record.partIndex >= record.partCount) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment seq/part 非法');
  }
  if (!HEX64.test(String(record.previousDigest ?? '')) || !HEX64.test(String(record.digest ?? ''))) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment digest 非法');
  }
  if (!Array.isArray(record.nonces) || record.nonces.length > FOLD_NONCE_SEGMENT_MAX_ENTRIES
    || !record.nonces.every((d, i) => HEX64.test(String(d ?? ''))
      && (i === 0 || record.nonces[i - 1] < d))) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment nonces 非法');
  }
  if (!verifySealed(record, 'mebular-proof-folded-nonce-segment-v1')) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment checksum 非法');
  }
  if (record.byteLength > FOLD_NONCE_SEGMENT_MAX_BYTES) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment 超过 16KiB');
  }
  const expectedDigest = foldedNonceSegmentDigest({
    bucketId: record.bucketId,
    foldSeq: record.foldSeq,
    partIndex: record.partIndex,
    partCount: record.partCount,
    previousDigest: record.previousDigest,
    nonces: record.nonces,
  });
  if (record.digest !== expectedDigest) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment digest 不一致');
  }
  if (fileName) {
    const m = /^bucket-(\d{3})-(\d{8})-(\d{4})\.json$/.exec(fileName);
    if (!m || Number(m[1]) !== record.bucketId || Number(m[2]) !== record.foldSeq || Number(m[3]) !== record.partIndex) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'folded nonce segment 文件名不匹配');
    }
  }
  return record;
}

export function validateFoldedBucket(record, expectedBucketId = null) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'proof_folded_bucket') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket schema 非法');
  }
  if (!isInt(record.bucketId) || record.bucketId < 0 || record.bucketId >= FOLD_BUCKET_COUNT) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'bucketId 非法');
  }
  if (expectedBucketId !== null && record.bucketId !== expectedBucketId) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'bucketId 文件名不匹配');
  }
  if (!Array.isArray(record.epochs) || record.epochs.length > 36
    || !Array.isArray(record.frontier) || record.frontier.length > 40
    || !record.frontier.every((h) => HEX64.test(String(h)))) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket epochs/frontier 非法');
  }
  if (!verifySealed(record, 'mebular-proof-folded-bucket-v1')) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket checksum 非法');
  }
  if (record.nonceDigests !== undefined) {
    if (!Array.isArray(record.nonceDigests) || record.nonceDigests.length > 8192
      || !record.nonceDigests.every((d, i) => HEX64.test(String(d ?? ''))
        && (i === 0 || record.nonceDigests[i - 1] < d))) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket nonceDigests 非法');
    }
  }
  if (record.nonceSegmentCount !== undefined) {
    if (!isInt(record.nonceSegmentCount) || record.nonceSegmentCount < 0 || record.nonceSegmentCount > 100000
      || !HEX64.test(String(record.nonceDigestsDigest ?? ''))) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket nonce segment 元数据非法');
    }
  }
  if (record.byteLength > FOLD_BUCKET_MAX_BYTES) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket 超过 16KiB');
  }
  if (foldBucketRootHash(record) !== record.rootHash) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded bucket rootHash 不一致');
  }
  return record;
}

export function foldCommitRingHash(ring) {
  return sha256Hex(`proof-fold-commit-ring-v1\n${canonicalJson(ring)}`);
}

export function foldLedgerRootHash(ledger) {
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

export function foldLedgerBucketMerkleRoot(buckets) {
  const roots = [...buckets]
    .sort((a, b) => a.bucketId - b.bucketId)
    .map((b) => ({ bucketId: b.bucketId, rootHash: b.rootHash }));
  return sha256Hex(`proof-folded-bucket-merkle-v1\n${canonicalJson(roots)}`);
}

export function foldIdOf({ barrierDbId, sourceSegments, targetFoldSeq, foldedEntriesDigest, replacementPlan }) {
  return sha256Hex(`proof-fold-v1\n${canonicalJson({
    barrierDbId,
    sourceSegments,
    targetFoldSeq,
    foldedEntriesDigest,
    replacementPlan,
  })}`);
}

export function refreshIdOf({ barrierDbId, refreshSeq, sourceSegments, replacementPlan, targetRootHash }) {
  return sha256Hex(`proof-refresh-v1\n${canonicalJson({
    barrierDbId,
    refreshSeq,
    sourceSegments,
    replacementPlan,
    targetRootHash,
  })}`);
}

export function sealFoldedLedger(ledger) {
  const ringHash = foldCommitRingHash(ledger.foldCommitRing ?? []);
  const withRing = { ...ledger, foldCommitRingHash: ringHash };
  return domainSeal(withRing, 'mebular-proof-folded-ledger-v1');
}

export function validateFoldedLedger(record) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'proof_folded_ledger') {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded ledger schema 非法');
  }
  if (!/^bdi_[0-9a-f]{64}$/.test(String(record.barrierDbId ?? '')) || !isInt(record.ledgerSeq) || !isInt(record.foldSeq)
    || !isInt(record.refreshSeq) || !isInt(record.epochSeq)) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded ledger 基础字段非法');
  }
  if (!Array.isArray(record.foldCommitRing) || record.foldCommitRing.length > FOLD_RING_LIMIT) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'foldCommitRing 超过上限');
  }
  if (!verifySealed(record, 'mebular-proof-folded-ledger-v1')) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded ledger checksum 非法');
  }
  if (record.byteLength > FOLD_LEDGER_MAX_BYTES) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded ledger 超过 512KiB');
  }
  if (record.foldCommitRingHash !== foldCommitRingHash(record.foldCommitRing)) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'foldCommitRingHash 不一致');
  }
  if (foldLedgerRootHash(record) !== record.rootHash) {
    throw new ProofProtocolError('proof_consumption_corrupt', 'folded ledger rootHash 不一致');
  }
  if (record.lastFoldCommit) {
    const c = record.lastFoldCommit;
    if (!isObj(c) || c.mode !== 'fold' || !Array.isArray(c.sourceSegments) || c.sourceSegments.length > 16
      || !Array.isArray(c.replacementSegments) || c.replacementSegments.length > 16) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'lastFoldCommit 非法');
    }
    const recomputed = foldIdOf({
      barrierDbId: record.barrierDbId,
      sourceSegments: c.sourceSegments,
      targetFoldSeq: c.foldSeq,
      foldedEntriesDigest: c.foldedEntriesDigest,
      replacementPlan: c.replacementSegments.map((s) => ({
        segmentSeq: s.segmentSeq,
        entryCount: s.entryCount,
        entriesDigest: s.entriesDigest,
      })),
    });
    if (recomputed !== c.foldId) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'lastFoldCommit foldId 重算不一致');
    }
  }
  if (record.lastRefreshCommit) {
    const c = record.lastRefreshCommit;
    if (!isObj(c) || !Array.isArray(c.sourceSegments) || c.sourceSegments.length > 16
      || !Array.isArray(c.replacementSegments) || c.replacementSegments.length > 16) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'lastRefreshCommit 非法');
    }
    const recomputed = refreshIdOf({
      barrierDbId: record.barrierDbId,
      refreshSeq: c.refreshSeq,
      sourceSegments: c.sourceSegments,
      replacementPlan: c.replacementSegments.map((s) => ({
        segmentSeq: s.segmentSeq,
        entryCount: s.entryCount,
        entriesDigest: s.entriesDigest,
      })),
      targetRootHash: c.targetRootHash,
    });
    if (recomputed !== c.refreshId) {
      throw new ProofProtocolError('proof_consumption_corrupt', 'lastRefreshCommit refreshId 重算不一致');
    }
  }
  return record;
}

// ---------------------------------------------------------------------------
// cleanup plan snapshots / manifests
// ---------------------------------------------------------------------------

export function cleanupManifestHash(manifest) {
  const copy = { ...manifest };
  delete copy.manifestHash;
  return sha256Hex(`mebular-cleanup-manifest-v1\n${canonicalJson(copy)}`);
}

export function sealCleanupManifest(manifest) {
  const body = { ...manifest };
  delete body.manifestHash;
  const manifestHash = cleanupManifestHash(body);
  return { ...body, manifestHash };
}

export function validateCleanupManifest(record, fileBytesHash = null) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'cleanup_plan_manifest') {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup manifest schema 非法');
  }
  if (typeof record.cleanupId !== 'string' || !/^cln_[0-9a-f]{16,64}$/.test(record.cleanupId)
    || (record.planKind !== 'cleanup' && record.planKind !== 'compaction')
    || !/^bdi_[0-9a-f]{64}$/.test(String(record.barrierDbId ?? ''))
    || !isInt(record.barrierGeneration) || !isInt(record.repairGeneration)
    || !HEX64.test(String(record.manifestHash ?? ''))) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup manifest 字段非法');
  }
  if (!Array.isArray(record.candidates) || record.candidates.length > 64) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup manifest candidates 非法');
  }
  for (const c of record.candidates) {
    if (!isObj(c) || typeof c.fileName !== 'string' || !c.fileName.endsWith('.json')
      || c.fileName.includes('/') || c.fileName.includes('\\') || c.fileName.includes('..')
      || !HEX64.test(String(c.pathHash ?? '')) || !HEX64.test(String(c.fileHash ?? ''))
      || !isInt(c.fileSize) || c.fileSize < 0
      || !HEX64.test(String(c.scopeHash ?? '')) || typeof c.holdToken !== 'string'
      || !isInt(c.attempt) || !HEX64.test(String(c.nonceDigest ?? ''))
      || c.kind !== 'proof_consumption_history' || !HEX64.test(String(c.keyHash ?? ''))) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup manifest candidate 非法');
    }
  }
  if (cleanupManifestHash(record) !== record.manifestHash) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup manifestHash 不一致');
  }
  if (Buffer.byteLength(canonicalJson(record), 'utf8') > 64 * 1024) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup manifest 超过 64KiB');
  }
  if (fileBytesHash && fileBytesHash !== rawSha256(Buffer.from(canonicalJson(record), 'utf8'))) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup manifestFileHash 不一致');
  }
  return record;
}

export function cleanupAuditHash(snapshot) {
  const copy = { ...snapshot };
  delete copy.auditHash;
  return sha256Hex(`mebular-cleanup-snapshot-v1\n${canonicalJson(copy)}`);
}

export function sealCleanupSnapshot(snapshot) {
  const body = { ...snapshot };
  delete body.auditHash;
  const auditHash = cleanupAuditHash(body);
  return { ...body, auditHash };
}

export function validateCleanupSnapshot(record) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'cleanup_plan_snapshot') {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot schema 非法');
  }
  if (!['planned', 'compacting', 'finalized', 'aborted', 'expired'].includes(record.state)) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot state 非法');
  }
  if (typeof record.cleanupId !== 'string' || !/^cln_[0-9a-f]{16,64}$/.test(record.cleanupId)
    || !(record.planKind === 'cleanup' || record.planKind === 'compaction')
    || !/^bdi_[0-9a-f]{64}$/.test(String(record.barrierDbId ?? ''))
    || !HEX64.test(String(record.manifestHash ?? '')) || !isInt(record.seq) || record.seq < 1
    || !isInt(record.barrierGeneration) || !isInt(record.repairGeneration)
    || !isNum(record.plannedAt) || (record.leaseUntil !== null && record.leaseUntil !== undefined && !isNum(record.leaseUntil))) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot 字段非法');
  }
  if (cleanupAuditHash(record) !== record.auditHash) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot auditHash 不一致');
  }
  if (Buffer.byteLength(canonicalJson(record), 'utf8') > 64 * 1024) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot 过大');
  }
  return record;
}

// released compacted / rollup
export function sealBarrierReleasedCompacted(chunk) {
  return domainSeal(chunk, 'mebular-barrier-released-compacted-v1');
}

export function validateBarrierReleasedCompacted(record, fileName = null) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'barrier_released_compacted') {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released compacted schema 非法');
  }
  if (!verifySealed(record, 'mebular-barrier-released-compacted-v1')) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released compacted checksum 非法');
  }
  if (record.byteLength > 64 * 1024) throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released compacted 超过 64KiB');
  if (fileName && fileName !== `${String(record.chunkSeq).padStart(8, '0')}.json`) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released compacted 文件名不匹配');
  }
  return record;
}

export function barrierReleasedRollupRootHash(rollup) {
  return sha256Hex(`barrier-released-rollup-root-v1\n${canonicalJson({
    barrierDbId: rollup.barrierDbId,
    epochSeq: rollup.epochSeq,
    epochs: rollup.epochs,
    prunedThroughEpochDigest: rollup.prunedThroughEpochDigest,
    lastRolledChunkSeq: rollup.lastRolledChunkSeq,
  })}`);
}

export function sealBarrierReleasedRollup(rollup) {
  return domainSeal(rollup, 'mebular-barrier-released-rollup-v1');
}

export function validateBarrierReleasedRollup(record) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'barrier_released_rollup') {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released rollup schema 非法');
  }
  if (!verifySealed(record, 'mebular-barrier-released-rollup-v1')) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released rollup checksum 非法');
  }
  if (record.byteLength > 64 * 1024) throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released rollup 超过 64KiB');
  if (barrierReleasedRollupRootHash(record) !== record.rootHash) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'released rollup rootHash 不一致');
  }
  return record;
}

// ---------------------------------------------------------------------------
// canonical rebuild roots / stable snapshot
// ---------------------------------------------------------------------------

export function canonicalRootSpecs(dataDir) {
  const outboxRoot = join(dataDir, 'outbox');
  const reconcileRoot = join(dataDir, 'reconcile');
  return [
    { id: 'outbox:active', dir: outboxRoot, suffix: '.json', filesOnly: true },
    { id: 'outbox:dead', dir: join(outboxRoot, 'dead'), suffix: '.json' },
    { id: 'outbox:replaced', dir: join(outboxRoot, 'replaced'), suffix: '.json' },
    { id: 'outbox:intent', dir: join(outboxRoot, 'reintent'), suffix: '.json' },
    { id: 'outbox:terminal', dir: join(outboxRoot, 'reintent-terminal'), suffix: '.json' },
    { id: 'outbox:done', dir: join(outboxRoot, 'reconcile', 'done'), suffix: '.json' },
    { id: 'outbox:protected', dir: join(outboxRoot, 'reconcile', 'protected'), suffix: '.json' },
    { id: 'reconcile:done', dir: join(reconcileRoot, 'done'), suffix: '.json' },
    { id: 'reconcile:protected', dir: join(reconcileRoot, 'protected'), suffix: '.json' },
    { id: 'proof-consumption:active', dir: join(reconcileRoot, 'proof-consumption', 'active'), suffix: '.json' },
    { id: 'proof-consumption:history', dir: join(reconcileRoot, 'proof-consumption', 'history'), suffix: '.json' },
    { id: 'proof-compacted:chunk', dir: join(reconcileRoot, 'proof-compacted'), suffix: '.json', filesOnly: true },
    { id: 'proof-compacted:spill', dir: join(reconcileRoot, 'proof-compacted', 'spill'), suffix: '.json', filesOnly: true },
    { id: 'proof-compacted:folded-buckets', dir: join(reconcileRoot, 'proof-compacted', 'folded', 'buckets'), suffix: '.json' },
    { id: 'proof-compacted:folded-nonces', dir: join(reconcileRoot, 'proof-compacted', 'folded', 'nonces'), suffix: '.json', filesOnly: true },
    { id: 'proof-compacted:folded-ledger', file: join(reconcileRoot, 'proof-compacted', 'folded', 'ledger.json') },
    { id: 'barrier-released:active', dir: join(reconcileRoot, 'barrier-released', 'active'), suffix: '.json' },
    { id: 'barrier-released:history', dir: join(reconcileRoot, 'barrier-released', 'history'), suffix: '.json' },
    { id: 'barrier-released:compacted', dir: join(reconcileRoot, 'barrier-released', '.compacted'), suffix: '.json' },
    { id: 'barrier-released:rollup', file: join(reconcileRoot, 'barrier-released', 'rollup.json') },
    { id: 'cleanup-plans', dir: join(reconcileRoot, 'cleanup-plans'), suffix: '.json', filesOnly: true },
  ];
}

export function auxRootSpecs(dataDir) {
  const reconcileRoot = join(dataDir, 'reconcile');
  return [
    { id: 'proof-consumption:quarantine', dir: join(reconcileRoot, 'proof-consumption', '.quarantine') },
    { id: 'proof-compacted:spill-aborted', dir: join(reconcileRoot, 'proof-compacted', 'spill', '.aborted') },
    { id: 'proof-compacted:spill-prepared', dir: join(reconcileRoot, 'proof-compacted', 'spill', '.prepared') },
    { id: 'proof-compacted:folded-staging', dir: join(reconcileRoot, 'proof-compacted', 'folded', '.staging') },
    { id: 'cleanup-plans:orphan', dir: join(reconcileRoot, 'cleanup-plans', '.orphan') },
  ];
}

async function collectDirFiles(dir, options = {}) {
  const out = [];
  const entries = await readdirDurableOrAbsent(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (options.filesOnly) continue;
      out.push(...await collectDirFiles(path, options));
      continue;
    }
    if (!entry.isFile()) continue;
    if (options.suffix && !entry.name.endsWith(options.suffix)) continue;
    if (entry.name.includes('.tmp-')) continue;
    const st = await stat(path);
    out.push({ path, name: entry.name, size: st.size });
  }
  return out;
}

export async function* iterateCanonicalFiles(dataDir, options = {}) {
  const includeBytes = options.includeBytes === true;
  const specs = canonicalRootSpecs(dataDir);
  for (const spec of specs) {
    const rawFiles = [];
    if (spec.file) {
      const st = await statDurableOrAbsent(spec.file);
      if (st && st.isFile()) rawFiles.push({ path: spec.file, name: basename(spec.file), size: st.size });
    } else {
      rawFiles.push(...await collectDirFiles(spec.dir, { suffix: spec.suffix, filesOnly: spec.filesOnly }));
      rawFiles.sort((a, b) => a.name.localeCompare(b.name));
    }
    for (const file of rawFiles) {
      const bytes = await readFile(file.path);
      const meta = {
        rootId: spec.id,
        path: file.path,
        name: file.name,
        nameHash: sha256Hex(file.name),
        fileHash: rawSha256(bytes),
        fileSize: bytes.length,
      };
      if (includeBytes) meta.bytes = bytes;
      yield meta;
    }
  }
}

export async function listCanonicalFiles(dataDir) {
  const out = [];
  for await (const file of iterateCanonicalFiles(dataDir, { includeBytes: true })) out.push(file);
  return out;
}

export async function collectCanonicalRoots(dataDir, options = {}) {
  const includeFiles = options.includeFiles === true;
  const includeBytes = includeFiles && options.includeBytes !== false;
  const specs = canonicalRootSpecs(dataDir);
  const states = new Map();
  for (const spec of specs) {
    const hash = createHash('sha256');
    // 流式累积 canonicalJson({ v: 1, root: spec.id, entries })：对象键排序 entries/root/v。
    hash.update('{"entries":[');
    states.set(spec.id, { hash, count: 0, bytes: 0, files: includeFiles ? [] : null });
  }
  for await (const file of iterateCanonicalFiles(dataDir, { includeBytes })) {
    let state = states.get(file.rootId);
    if (!state) {
      const hash = createHash('sha256');
      hash.update('{"entries":[');
      state = { hash, count: 0, bytes: 0, files: includeFiles ? [] : null };
      states.set(file.rootId, state);
    }
    if (state.count > 0) state.hash.update(',');
    state.hash.update(canonicalJson({
      nameHash: file.nameHash,
      fileHash: file.fileHash,
      fileSize: file.fileSize,
    }));
    state.count += 1;
    state.bytes += file.fileSize;
    if (includeFiles) state.files.push(file);
  }
  const rootDigests = {};
  const counts = {};
  const fileList = [];
  let fileCount = 0;
  let totalBytes = 0;
  for (const spec of specs) {
    const state = states.get(spec.id) ?? {
      count: 0, bytes: 0, files: includeFiles ? [] : null,
    };
    let digest;
    if (state.hash) {
      state.hash.update(`],"root":${JSON.stringify(spec.id)},"v":1}`);
      digest = state.hash.digest('hex');
    } else {
      digest = sha256Canonical({ v: 1, root: spec.id, entries: [] });
    }
    rootDigests[spec.id] = digest;
    counts[spec.id] = { files: state.count, bytes: state.bytes };
    fileCount += state.count;
    totalBytes += state.bytes;
    if (includeFiles) {
      for (const f of state.files) fileList.push(f);
    }
  }
  const auxRootDigests = {};
  for (const spec of auxRootSpecs(dataDir)) {
    const auxFiles = await collectDirFiles(spec.dir);
    const entries = [];
    for (const file of auxFiles) {
      const bytes = await readFile(file.path);
      entries.push({ nameHash: sha256Hex(file.name), fileHash: rawSha256(bytes), fileSize: bytes.length });
    }
    entries.sort((a, b) => a.nameHash.localeCompare(b.nameHash));
    auxRootDigests[spec.id] = {
      count: entries.length,
      rootDigest: sha256Canonical({ v: 1, root: spec.id, entries }),
    };
  }
  const rootMerkeDigest = sha256Canonical({ v: 1, kind: 'stable-snapshot-roots', rootDigests });
  const now = Date.now();
  return {
    roots: rootDigests,
    rootDigests,
    counts,
    auxRoots: auxRootDigests,
    stableSnapshot: {
      probeStartedAt: options.startedAt ?? now,
      probeEndedAt: options.endedAt ?? now,
      fileCount,
      totalBytes,
      rootMerkeDigest,
    },
    fileCount,
    totalBytes,
    ...(includeFiles ? { files: fileList } : {}),
  };
}

export function validateScanProofAgainstRoots(scanProof, actualRoots) {
  if (!isObj(scanProof) || !isObj(scanProof.rootDigests) || !isObj(scanProof.counts)) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'scanProof rootDigests/counts 缺失');
  }
  for (const [rootId, digest] of Object.entries(actualRoots.rootDigests)) {
    if (scanProof.rootDigests[rootId] !== digest) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `scanProof rootDigest 不一致 ${rootId}`);
    }
    const expectedCount = actualRoots.counts[rootId];
    const actualCount = scanProof.counts[rootId];
    if (!isObj(actualCount) || actualCount.files !== expectedCount.files || actualCount.bytes !== expectedCount.bytes) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `scanProof count 不一致 ${rootId}`);
    }
  }
  for (const rootId of Object.keys(scanProof.rootDigests)) {
    if (!(rootId in actualRoots.rootDigests)) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `scanProof 未知 root ${rootId}`);
    }
  }
  if (!isObj(scanProof.stableSnapshot)
    || scanProof.stableSnapshot.fileCount !== actualRoots.stableSnapshot.fileCount
    || scanProof.stableSnapshot.totalBytes !== actualRoots.stableSnapshot.totalBytes
    || scanProof.stableSnapshot.rootMerkeDigest !== actualRoots.stableSnapshot.rootMerkeDigest) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'stableSnapshot 与当前 durable roots 不一致');
  }
  if (!isObj(scanProof.auxRoots)) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'scanProof auxRoots 缺失');
  }
  for (const [auxId, actualAux] of Object.entries(actualRoots.auxRoots ?? {})) {
    const claimed = scanProof.auxRoots[auxId];
    if (!isObj(claimed) || claimed.count !== actualAux.count || claimed.rootDigest !== actualAux.rootDigest) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `auxRoot 不一致 ${auxId}`);
    }
  }
  for (const auxId of Object.keys(scanProof.auxRoots)) {
    if (!(auxId in (actualRoots.auxRoots ?? {}))) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `scanProof 未知 auxRoot ${auxId}`);
    }
  }
  return true;
}

export function pageDigestOf({ scanId, pageIndex, pageCount, prevPageDigest, items }) {
  return sha256Canonical({ v: 1, kind: 'rebuild_scan_page', scanId, pageIndex, pageCount, prevPageDigest, items });
}

export function forbiddenEvidenceKeys() {
  return new Set(['content', 'body', 'text', 'summary', 'prose', 'object', 'value', 'oldSnapshot', 'newBody']);
}

export function validateEvidenceItem(item) {
  if (!isObj(item) || typeof item.kind !== 'string') {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', '证据项 shape 非法');
  }
  const forbidden = forbiddenEvidenceKeys();
  const seen = new WeakSet();
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry);
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (forbidden.has(key)) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', `证据项包含禁止字段 ${key}`);
      }
      walk(entry);
    }
  };
  walk(item);
  return item;
}

export function cleanupPlanHelpers() {
  return {
    sealCleanupManifest,
    cleanupManifestHash,
    sealCleanupSnapshot,
    cleanupAuditHash,
    validateCleanupManifest,
    validateCleanupSnapshot,
  };
}

export { HEX64 };

export const REBUILD_SCAN_GENESIS = '0'.repeat(64);

function parseBytes(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { return null; }
}

export function validateCleanupPlansStrict(files, rootId = 'cleanup-plans') {
  if (rootId !== 'cleanup-plans') return null;
  const manifests = new Map();
  const snapshots = new Map();
  for (const file of files) {
    if (!file.name.endsWith('.json')) continue;
    const parsed = parseBytes(file.bytes);
    if (!parsed) throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup-plans 文件损坏 ${file.name}`);
    const manifestMatch = /^([a-z0-9_]+)\.manifest\.json$/.exec(file.name);
    if (manifestMatch) {
      validateCleanupManifest(parsed);
      if (parsed.cleanupId !== manifestMatch[1]) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', 'manifest cleanupId 与文件名不一致');
      }
      manifests.set(parsed.cleanupId, { manifest: parsed, fileHash: rawSha256(file.bytes), fileSize: file.bytes.length });
      continue;
    }
    const snapMatch = /^([a-z0-9_]+)\.(\d+)\.(planned|compacting|finalized|aborted|expired)\.json$/.exec(file.name);
    if (!snapMatch) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup-plans 未识别文件 ${file.name}`);
    }
    validateCleanupSnapshot(parsed);
    if (parsed.cleanupId !== snapMatch[1] || parsed.seq !== Number(snapMatch[2]) || parsed.state !== snapMatch[3]) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot 文件名/字段不一致');
    }
    const list = snapshots.get(parsed.cleanupId) ?? [];
    list.push({ snapshot: parsed, fileHash: rawSha256(file.bytes), fileSize: file.bytes.length });
    snapshots.set(parsed.cleanupId, list);
  }
  const restored = [];
  for (const [cleanupId, list] of snapshots) {
    list.sort((a, b) => a.snapshot.seq - b.snapshot.seq);
    if (list[0].snapshot.seq !== 1) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup snapshot 缺少 seq1 ${cleanupId}`);
    }
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].snapshot.seq !== i + 1) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup snapshot seq 断链 ${cleanupId}`);
      }
    }
    const manifestEntry = manifests.get(cleanupId);
    if (!manifestEntry) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup plan 缺少 manifest ${cleanupId}`);
    }
    const finalSnap = list[list.length - 1].snapshot;
    if (finalSnap.manifestHash !== manifestEntry.manifest.manifestHash) {
      throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot manifestHash 不一致');
    }
    restored.push({ cleanupId, snapshots: list, manifest: manifestEntry });
  }
  return { manifests, snapshots, restored };
}

export async function* iterateRepairEvidenceItems(dataDir, _now = Date.now()) {
  const emit = (item) => {
    validateEvidenceItem(item);
    return item;
  };
  const listSpecFiles = async (id) => {
    const spec = canonicalRootSpecs(dataDir).find((entry) => entry.id === id);
    if (!spec) return [];
    const rawFiles = [];
    if (spec.file) {
      const st = await statDurableOrAbsent(spec.file);
      if (st && st.isFile()) rawFiles.push({ path: spec.file, name: basename(spec.file) });
    } else {
      rawFiles.push(...await collectDirFiles(spec.dir, { suffix: spec.suffix, filesOnly: spec.filesOnly }));
      rawFiles.sort((a, b) => a.name.localeCompare(b.name));
    }
    return rawFiles;
  };
  // P1：cleanup plans / release active+history+compacted 逐文件流式读取校验，不预读整目录 bytes。
  const finalCleanupSnapshots = new Map();
  {
    const cleanupFiles = await listSpecFiles('cleanup-plans');
    const manifests = new Map();
    const snapshots = new Map();
    for (const file of cleanupFiles) {
      if (!file.name.endsWith('.json')) continue;
      const bytes = await readFile(file.path);
      const parsed = parseBytes(bytes);
      if (!parsed) throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup-plans 文件损坏 ${file.name}`);
      const manifestMatch = /^([a-z0-9_]+)\.manifest\.json$/.exec(file.name);
      if (manifestMatch) {
        validateCleanupManifest(parsed);
        if (parsed.cleanupId !== manifestMatch[1]) {
          throw new ProofProtocolError('barrier_repair_evidence_invalid', 'manifest cleanupId 与文件名不一致');
        }
        manifests.set(parsed.cleanupId, { manifestHash: parsed.manifestHash });
        continue;
      }
      const snapMatch = /^([a-z0-9_]+)\.(\d+)\.(planned|compacting|finalized|aborted|expired)\.json$/.exec(file.name);
      if (!snapMatch) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup-plans 未识别文件 ${file.name}`);
      }
      validateCleanupSnapshot(parsed);
      if (parsed.cleanupId !== snapMatch[1] || parsed.seq !== Number(snapMatch[2]) || parsed.state !== snapMatch[3]) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot 文件名/字段不一致');
      }
      const list = snapshots.get(parsed.cleanupId) ?? [];
      list.push({ seq: parsed.seq, state: parsed.state, manifestHash: parsed.manifestHash });
      snapshots.set(parsed.cleanupId, list);
    }
    for (const [cleanupId, list] of snapshots) {
      list.sort((a, b) => a.seq - b.seq);
      if (list[0].seq !== 1) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup snapshot 缺少 seq1 ${cleanupId}`);
      }
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].seq !== i + 1) {
          throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup snapshot seq 断链 ${cleanupId}`);
        }
      }
      const manifestEntry = manifests.get(cleanupId);
      if (!manifestEntry) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', `cleanup plan 缺少 manifest ${cleanupId}`);
      }
      const last = list[list.length - 1];
      if (last.manifestHash !== manifestEntry.manifestHash) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', 'cleanup snapshot manifestHash 不一致');
      }
      finalCleanupSnapshots.set(cleanupId, { seq: last.seq, state: last.state });
    }
  }
  const releasedHoldKeys = new Set();
  for (const id of ['barrier-released:active', 'barrier-released:history', 'barrier-released:compacted']) {
    const files = await listSpecFiles(id);
    for (const file of files) {
      const bytes = await readFile(file.path);
      if (id === 'barrier-released:active' || id === 'barrier-released:history') {
        const parsedRelease = parseBytes(bytes);
        if (parsedRelease?.kind === 'barrier_release'
          && typeof parsedRelease.scopeHash === 'string'
          && typeof parsedRelease.holdToken === 'string'
          && Number.isInteger(parsedRelease.attempt)) {
          releasedHoldKeys.add(`${parsedRelease.scopeHash}\u0000${parsedRelease.holdToken}\u0000${parsedRelease.attempt}`);
        }
        continue;
      }
      if (id === 'barrier-released:compacted') {
        const parsedChunk = parseBytes(bytes);
        if (parsedChunk?.kind === 'barrier_released_compacted' && Array.isArray(parsedChunk.entries)) {
          for (const entry of parsedChunk.entries) {
            if (typeof entry?.scopeHash === 'string' && typeof entry.holdToken === 'string'
              && Number.isInteger(entry.attempt)) {
              releasedHoldKeys.add(`${entry.scopeHash}\u0000${entry.holdToken}\u0000${entry.attempt}`);
            }
          }
        }
      }
    }
  }
  for await (const file of iterateCanonicalFiles(dataDir, { includeBytes: true })) {
    const base = {
      fileNameHash: file.nameHash,
      fileHash: file.fileHash,
      fileSize: file.fileSize,
      rootId: file.rootId,
    };
    const parsed = parseBytes(file.bytes);
    if (file.rootId.startsWith('outbox:') && ['outbox:active', 'outbox:dead', 'outbox:replaced'].includes(file.rootId)) {
      if (parsed?.reconcileHold?.version === 1) {
        const hold = parsed.reconcileHold;
        const bound = hold.boundWorker ?? {};
        yield emit({
          kind: 'reconcile_hold',
          ...base,
          location: { area: file.rootId === 'outbox:dead' ? 'dead' : file.rootId === 'outbox:replaced' ? 'replaced' : 'active', itemId: parsed.id },
          scopeHash: hold.scopeHash,
          oldRequestId: hold.oldRequestId,
          requestId: hold.requestId,
          holdToken: hold.holdToken,
          attempt: hold.attempt,
          oldState: hold.oldState,
          baseRevision: hold.baseRevision ?? null,
          definitionDigest: hold.definitionDigest,
          latchSnapshot: hold.latchSnapshot,
          boundWorker: {
            ownerToken: bound.ownerToken ?? '',
            epoch: Number(bound.epoch) || 0,
            sessionId: bound.sessionId ?? '',
            pid: Number(bound.pid) || 0,
            startTime: Number(bound.startTime) || 0,
            workerTokenHash: bound.workerTokenHash ?? '',
          },
          latestAttempt: hold.attempt,
          phase: 'reconciling',
          outcome: parsed.ambiguousUnresolved?.possibleCommit === true ? 'pending' : 'not_committed',
          evidenceIds: [],
          evidenceHashes: [],
          evidenceHash: sha256Hex(canonicalJson({ v: 1, scopeHash: hold.scopeHash, oldRequestId: hold.oldRequestId, holdToken: hold.holdToken })),
          holdExpiresAt: hold.holdExpiresAt,
          heartbeatAt: hold.heartbeatAt,
          createdAt: hold.createdAt,
          updatedAt: hold.updatedAt,
          orphanSince: hold.updatedAt,
        });
      } else {
        yield emit({
          kind: 'outbox_file',
          ...base,
          itemId: typeof parsed?.id === 'string' ? parsed.id : null,
          itemState: typeof parsed?.state === 'string' ? parsed.state : 'active',
        });
      }
      continue;
    }
    if (file.rootId === 'outbox:intent') {
      const intentHold = parsed?.version === 1 && parsed.kind === 'reintent' ? parsed.settlementHold : null;
      const releasedKey = intentHold && typeof intentHold.scopeHash === 'string'
        && typeof intentHold.holdToken === 'string' && Number.isInteger(intentHold.attempt)
        ? `${intentHold.scopeHash}\u0000${intentHold.holdToken}\u0000${intentHold.attempt}`
        : null;
      // P1-2：不得仅凭 intent.status 抑制 active barrier；conflict_terminal/rolled_back 等可能停在
      // summary/marker/release 之前，必须保留 intent_bound 直到真实 release audit 证据存在。
      if (parsed?.version === 1 && parsed.kind === 'reintent' && intentHold && intentHold.phase !== 'installing'
        && !(releasedKey && releasedHoldKeys.has(releasedKey))) {
        const hold = intentHold;
        const bound = hold.boundWorker ?? {};
        yield emit({
          kind: 'intent_bound',
          ...base,
          location: { area: parsed.old?.leafStateBefore === 'dead' ? 'dead' : 'replaced', itemId: parsed.old?.leafId ?? '' },
          scopeHash: hold.scopeHash,
          oldScopeHash: parsed.old?.oldScopeHash ?? hold.scopeHash,
          oldRequestId: hold.oldRequestId,
          oldLineageRootId: parsed.oldLineageRootId,
          reintentKey: parsed.reintentKey,
          holdToken: hold.holdToken,
          attempt: hold.attempt,
          phase: hold.phase,
          outcome: hold.outcome,
          reintentIntentHash: sha256Hex(canonicalJson(parsed.new ?? {})),
          boundWorker: {
            ownerToken: bound.ownerToken ?? '',
            epoch: Number(bound.epoch) || 0,
            sessionId: bound.sessionId ?? '',
            pid: Number(bound.pid) || 0,
            startTime: Number(bound.startTime) || 0,
            workerTokenHash: bound.workerTokenHash ?? '',
          },
          latestAttempt: hold.attempt,
          evidenceIds: [],
          evidenceHashes: [],
          evidenceHash: hold.evidenceHash,
          createdAt: parsed.createdAt,
          updatedAt: parsed.updatedAt,
          orphanSince: parsed.updatedAt,
        });
      } else {
        yield emit({ kind: 'outbox_file', ...base, itemId: typeof parsed?.oldLineageRootId === 'string' ? parsed.oldLineageRootId : null, itemState: typeof parsed?.status === 'string' ? parsed.status : 'unknown' });
      }
      continue;
    }
    if (file.rootId === 'proof-consumption:active' || file.rootId === 'proof-consumption:history') {
      validateProofConsumptionRecord(parsed, file.name);
      const tier = file.rootId === 'proof-consumption:active' ? 'active' : 'history';
      yield emit({
        kind: 'proof_consumption',
        ...base,
        tier,
        nonce: parsed.nonce,
        nonceDigest: parsed.nonceDigest,
        scopeHash: parsed.scopeHash,
        oldScopeHash: parsed.oldScopeHash ?? null,
        oldRequestId: parsed.oldRequestId ?? null,
        holdToken: parsed.holdToken,
        attempt: parsed.attempt,
        outcome: parsed.outcome,
        evidenceHash: parsed.evidenceHash,
        proofMac: parsed.proofMac,
        issuedAt: parsed.issuedAt,
        expiresAt: parsed.expiresAt,
        consumedAt: parsed.consumedAt,
        auditDigest: parsed.auditDigest,
        location: parsed.location,
        itemId: parsed.itemId,
      });
      continue;
    }
    if (file.rootId === 'proof-compacted:chunk') {
      validateCompactedChunk(parsed, file.name);
      yield emit({
        kind: 'proof_compacted_chunk',
        ...base,
        chunkSeq: parsed.chunkSeq,
        chunkCount: parsed.chunkCount,
        hostHash: parsed.hostHash,
        scopeHash: parsed.scopeHash,
        holdToken: parsed.holdToken,
        tier: 'history',
        entries: parsed.entries,
        checksum: parsed.checksum,
        byteLength: parsed.byteLength,
      });
      continue;
    }
    if (file.rootId === 'proof-compacted:spill') {
      validateSpillRecord(parsed, file.name);
      const common = {
        kind: 'proof_digest_spill',
        ...base,
        segmentSeq: parsed.segmentSeq,
        barrierDbId: parsed.barrierDbId,
        foldedWatermark: parsed.foldedWatermark ?? null,
        checksum: parsed.checksum,
        byteLength: parsed.byteLength,
      };
      const fullItem = { ...common, entries: parsed.entries };
      // 单个合法 256-entry spill item 可达 >100KiB；超过分页预算时按 entries 拆分 part evidence，
      // 保证每项 < 64KiB 且 supervisor/barrier 可重组验证同一 canonical 文件。
      if (Buffer.byteLength(JSON.stringify(fullItem), 'utf8') <= 48 * 1024) {
        yield emit(fullItem);
      } else {
        const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
        const chunks = [];
        let current = [];
        for (const entry of entries) {
          const candidate = [...current, entry];
          const probe = {
            ...common,
            entriesTotal: entries.length,
            entriesDigest: spillEntriesDigest(entries),
            partIndex: 0,
            partCount: 99,
            entries: candidate,
          };
          if (current.length > 0 && Buffer.byteLength(JSON.stringify(probe), 'utf8') > 40 * 1024) {
            chunks.push(current);
            current = [entry];
          } else {
            current = candidate;
          }
        }
        if (current.length > 0 || chunks.length === 0) chunks.push(current);
        const entriesDigest = spillEntriesDigest(entries);
        for (let partIndex = 0; partIndex < chunks.length; partIndex += 1) {
          yield emit({
            ...common,
            entriesTotal: entries.length,
            entriesDigest,
            partIndex,
            partCount: chunks.length,
            entries: chunks[partIndex],
          });
        }
      }
      continue;
    }
    if (file.rootId === 'proof-compacted:folded-ledger') {
      validateFoldedLedger(parsed);
      yield emit({
        kind: 'proof_folded_ledger',
        ...base,
        barrierDbId: parsed.barrierDbId,
        ledgerSeq: parsed.ledgerSeq,
        foldSeq: parsed.foldSeq,
        refreshSeq: parsed.refreshSeq,
        epochSeq: parsed.epochSeq,
        rootHash: parsed.rootHash,
        checksum: parsed.checksum,
        byteLength: parsed.byteLength,
        entryCount: parsed.entryCount,
        foldedNonceCount: parsed.foldedNonceCount,
        foldCommitRingHash: parsed.foldCommitRingHash,
      });
      continue;
    }
    if (file.rootId === 'proof-compacted:folded-buckets') {
      const m = /^bucket-(\d{3})\.json$/.exec(file.name);
      validateFoldedBucket(parsed, m ? Number(m[1]) : null);
      yield emit({
        kind: 'proof_folded_bucket',
        ...base,
        bucketId: parsed.bucketId,
        epochSeq: parsed.epochSeq,
        foldSeq: parsed.foldSeq,
        lastFoldId: parsed.lastFoldId,
        rootHash: parsed.rootHash,
        previousBucketDigest: parsed.previousBucketDigest,
        previousRoot: parsed.previousRoot,
        watermark: parsed.watermark,
        entryCount: parsed.entryCount,
        foldedNonceCount: parsed.foldedNonceCount,
        oldestAttempt: parsed.oldestAttempt,
        newestAttempt: parsed.newestAttempt,
        prunedThroughEpochSeq: parsed.prunedThroughEpochSeq,
        prunedThroughEpochDigest: parsed.prunedThroughEpochDigest,
        epochs: parsed.epochs,
        frontier: parsed.frontier,
        frontierHash: foldBucketFrontierHash(parsed.frontier),
        nonceSegmentCount: parsed.nonceSegmentCount ?? null,
        nonceDigestsDigest: parsed.nonceDigestsDigest ?? null,
        checksum: parsed.checksum,
        byteLength: parsed.byteLength,
        updatedAt: parsed.updatedAt,
      });
      continue;
    }
    if (file.rootId === 'proof-compacted:folded-nonces') {
      const m = /^bucket-(\d{3})-\d{8}-\d{4}\.json$/.exec(file.name);
      validateFoldedNonceSegment(parsed, file.name, m ? Number(m[1]) : null);
      yield emit({
        kind: 'proof_folded_nonce_segment',
        ...base,
        bucketId: parsed.bucketId,
        foldSeq: parsed.foldSeq,
        partIndex: parsed.partIndex,
        partCount: parsed.partCount,
        previousDigest: parsed.previousDigest,
        digest: parsed.digest,
        nonceCount: parsed.nonces.length,
        checksum: parsed.checksum,
        byteLength: parsed.byteLength,
      });
      continue;
    }
    if (file.rootId === 'barrier-released:compacted') {
      validateBarrierReleasedCompacted(parsed, file.name);
      const common = {
        kind: 'barrier_released_compacted',
        ...base,
        chunkSeq: parsed.chunkSeq,
        chunkCount: parsed.chunkCount,
        checksum: parsed.checksum,
        byteLength: parsed.byteLength,
      };
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      const fullItem = { ...common, entries };
      if (Buffer.byteLength(JSON.stringify(fullItem), 'utf8') <= 40 * 1024) {
        yield emit(fullItem);
      } else {
        const chunks = [];
        let current = [];
        for (const entry of entries) {
          const probe = {
            ...common,
            entriesTotal: entries.length,
            entriesDigest: sha256Canonical(entries),
            partIndex: 0,
            partCount: 99,
            entries: [...current, entry],
          };
          if (current.length > 0 && Buffer.byteLength(JSON.stringify(probe), 'utf8') > 36 * 1024) {
            chunks.push(current);
            current = [entry];
          } else {
            current.push(entry);
          }
        }
        if (current.length > 0 || chunks.length === 0) chunks.push(current);
        const entriesDigest = sha256Canonical(entries);
        for (let partIndex = 0; partIndex < chunks.length; partIndex += 1) {
          yield emit({
            ...common,
            entriesTotal: entries.length,
            entriesDigest,
            partIndex,
            partCount: chunks.length,
            entries: chunks[partIndex],
          });
        }
      }
      continue;
    }
    if (file.rootId === 'barrier-released:rollup') {
      validateBarrierReleasedRollup(parsed);
      yield emit({
        kind: 'barrier_released_rollup', ...base,
        barrierDbId: parsed.barrierDbId, rollupSeq: parsed.rollupSeq,
        epochSeq: parsed.epochSeq, rootHash: parsed.rootHash,
        entryCount: parsed.entryCount, lastRolledChunkSeq: parsed.lastRolledChunkSeq,
        checksum: parsed.checksum, byteLength: parsed.byteLength,
      });
      continue;
    }
    if (file.rootId === 'cleanup-plans') {
      const manifestMatch = /^([a-z0-9_]+)\.manifest\.json$/.exec(file.name);
      if (manifestMatch) {
        validateCleanupManifest(parsed);
        yield emit({
          kind: 'cleanup_manifest', ...base,
          cleanupId: parsed.cleanupId, planKind: parsed.planKind,
          manifestHash: parsed.manifestHash, barrierDbId: parsed.barrierDbId,
          barrierGeneration: parsed.barrierGeneration, repairGeneration: parsed.repairGeneration,
          candidatesHash: sha256Canonical(parsed.candidates),
          fileCount: parsed.candidates.length,
        });
        continue;
      }
      const snapMatch = /^([a-z0-9_]+)\.(\d+)\.(planned|compacting|finalized|aborted|expired)\.json$/.exec(file.name);
      if (snapMatch) {
        const finalSnap = finalCleanupSnapshots.get(parsed.cleanupId);
        if (finalSnap && finalSnap.seq === parsed.seq && finalSnap.state === parsed.state) {
          yield emit({
            kind: 'cleanup_plan', ...base,
            cleanupId: parsed.cleanupId, planKind: parsed.planKind,
            barrierDbId: parsed.barrierDbId, manifestHash: parsed.manifestHash,
            planState: parsed.state, barrierGeneration: parsed.barrierGeneration,
            repairGeneration: parsed.repairGeneration, plannedAt: parsed.plannedAt,
            leaseUntil: parsed.leaseUntil ?? null,
            finalizedAt: parsed.finalizedAt ?? null,
            finalizedGeneration: parsed.finalizedGeneration ?? null,
            resultHash: parsed.resultHash ?? null,
            abortReason: parsed.abortReason ?? null,
            seq: parsed.seq, auditHash: parsed.auditHash,
            updatedAt: parsed.finalizedAt ?? parsed.plannedAt,
            candidatesHash: parsed.candidatesHash ?? null,
            fileCount: parsed.fileCount ?? null,
          });
        } else {
          yield emit({ kind: 'cleanup_snapshot', ...base, cleanupId: parsed.cleanupId, seq: parsed.seq, auditHash: parsed.auditHash });
        }
        continue;
      }
    }
    if (file.rootId === 'barrier-released:active' || file.rootId === 'barrier-released:history') {
      const releaseReason = typeof parsed?.releaseReason === 'string' ? parsed.releaseReason : undefined;
      yield emit({
        kind: 'terminal_evidence', ...base,
        source: file.rootId,
        itemId: typeof parsed?.scopeHash === 'string' ? null : null,
        scopeHash: typeof parsed?.scopeHash === 'string' ? parsed.scopeHash : null,
        oldRequestId: typeof parsed?.oldRequestId === 'string' ? parsed.oldRequestId : null,
        holdToken: typeof parsed?.holdToken === 'string' ? parsed.holdToken : null,
        attempt: Number.isInteger(parsed?.attempt) ? parsed.attempt : null,
        outcome: typeof parsed?.outcome === 'string' ? parsed.outcome : null,
        releaseReason,
        releaseIdHash: typeof parsed?.releaseIdHash === 'string' ? parsed.releaseIdHash : null,
        barrierDbId: typeof parsed?.barrierDbId === 'string' ? parsed.barrierDbId : null,
        auditDigest: sha256Hex(canonicalJson(parsed ?? {})),
      });
      continue;
    }
    // terminal/done/protected/other files: minimal terminal evidence (IDs/hashes/enums only).
    yield emit({
      kind: 'terminal_evidence',
      ...base,
      source: file.rootId,
      itemId: typeof parsed?.itemId === 'string' ? parsed.itemId
        : typeof parsed?.oldId === 'string' ? parsed.oldId
          : typeof parsed?.oldLeafId === 'string' ? parsed.oldLeafId : null,
      scopeHash: typeof parsed?.scopeHash === 'string' ? parsed.scopeHash : null,
      oldRequestId: typeof parsed?.oldRequestId === 'string' ? parsed.oldRequestId : null,
      outcome: typeof parsed?.outcome === 'string' ? parsed.outcome : null,
      releaseReason: typeof parsed?.releaseReason === 'string' ? parsed.releaseReason : undefined,
      auditDigest: sha256Hex(canonicalJson(parsed ?? {})),
    });
  }
  // quarantine proof files：aux root（不计入 canonical roots/counts），供 rebuild 恢复 planned/compacting 行。
  const quarantineFiles = await scanQuarantineProofFiles(dataDir);
  for (const qf of quarantineFiles) {
    const rec = qf.record;
    yield emit({
      kind: 'proof_consumption',
      source: 'quarantine',
      cleanupId: qf.cleanupId,
      fileName: qf.fileName,
      fileNameHash: qf.fileNameHash,
      fileHash: qf.fileHash,
      fileSize: qf.fileSize,
      rootId: 'proof-consumption:quarantine',
      tier: 'history',
      nonce: rec.nonce,
      nonceDigest: rec.nonceDigest,
      scopeHash: rec.scopeHash,
      oldScopeHash: rec.oldScopeHash ?? null,
      oldRequestId: rec.oldRequestId ?? null,
      holdToken: rec.holdToken,
      attempt: rec.attempt,
      outcome: rec.outcome,
      evidenceHash: rec.evidenceHash,
      proofMac: rec.proofMac,
      issuedAt: rec.issuedAt,
      expiresAt: rec.expiresAt,
      consumedAt: rec.consumedAt,
      auditDigest: rec.auditDigest,
      location: rec.location,
      itemId: rec.itemId,
    });
  }
}

export async function collectRepairEvidenceItems(dataDir, now = Date.now()) {
  const items = [];
  for await (const item of iterateRepairEvidenceItems(dataDir, now)) items.push(item);
  return items;
}

export async function* streamRepairScan(dataDir, { now = Date.now(), pageSize = 40 } = {}) {
  const limitItems = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 40)));
  const limitBytes = 63 * 1024;
  const before = await collectCanonicalRoots(dataDir);
  let pageCount = 0;
  let currentCount = 0;
  let currentBytes = 0;
  let itemTotal = 0;
  let holdCount = 0;
  let proofCount = 0;
  let compactedCount = 0;
  let cleanupCount = 0;
  for await (const item of iterateRepairEvidenceItems(dataDir, now)) {
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (currentCount > 0 && (currentCount + 1 > limitItems || currentBytes + bytes > limitBytes)) {
      pageCount += 1;
      currentCount = 0;
      currentBytes = 0;
    }
    currentCount += 1;
    currentBytes += bytes;
    itemTotal += 1;
    if (item.kind === 'reconcile_hold' || item.kind === 'intent_bound') holdCount += 1;
    if (item.kind === 'proof_consumption') proofCount += 1;
    if (item.kind === 'proof_compacted_chunk') compactedCount += 1;
    if (item.kind === 'cleanup_plan' || item.kind === 'cleanup_manifest') cleanupCount += 1;
  }
  if (currentCount > 0) pageCount += 1;
  if (itemTotal === 0) pageCount = 1;
  const scanId = `scan_${randomBytes(8).toString('hex')}`;
  let prev = REBUILD_SCAN_GENESIS;
  let pageIndex = 0;
  let items = [];
  let usedBytes = 0;
  for await (const item of iterateRepairEvidenceItems(dataDir, now)) {
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (items.length > 0 && (items.length + 1 > limitItems || usedBytes + bytes > limitBytes)) {
      if (pageIndex >= pageCount - 1) {
        throw new ProofProtocolError('barrier_repair_evidence_invalid', 'rebuild 分页计数不稳定，需重扫');
      }
      const pageDigest = pageDigestOf({ scanId, pageIndex, pageCount, prevPageDigest: prev, items });
      yield {
        scanId,
        pageIndex,
        pageCount,
        prevPageDigest: prev,
        items,
        pageDigest,
        isFinalPage: false,
      };
      prev = pageDigest;
      pageIndex += 1;
      items = [];
      usedBytes = 0;
    }
    items.push(item);
    usedBytes += bytes;
  }
  if (pageIndex !== pageCount - 1) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'rebuild 分页计数不一致，需重扫');
  }
  const after = await collectCanonicalRoots(dataDir, {
    startedAt: before.stableSnapshot.probeStartedAt,
    endedAt: Date.now(),
  });
  if (before.stableSnapshot.rootMerkeDigest !== after.stableSnapshot.rootMerkeDigest
    || before.fileCount !== after.fileCount || before.totalBytes !== after.totalBytes) {
    throw new ProofProtocolError('barrier_repair_evidence_invalid', 'stable snapshot 扫描期间变化，需重扫');
  }
  const scanProof = {
    scanId,
    scannedAt: now,
    roots: after.rootDigests,
    counts: after.counts,
    rootDigests: after.rootDigests,
    auxRoots: after.auxRoots,
    stableSnapshot: after.stableSnapshot,
    durableHoldCount: holdCount,
    proofConsumptionCount: proofCount,
    proofCompactedCount: compactedCount,
    cleanupPlansCount: cleanupCount,
    noDurableReferences: after.fileCount === 0
      && Object.values(after.auxRoots).every((a) => a.count === 0),
  };
  const pageDigest = pageDigestOf({ scanId, pageIndex, pageCount, prevPageDigest: prev, items });
  yield {
    scanId,
    pageIndex,
    pageCount,
    prevPageDigest: prev,
    items,
    pageDigest,
    isFinalPage: true,
    scanProof,
  };
}

export async function collectRepairScan(dataDir, { now = Date.now(), pageSize = 40 } = {}) {
  const pages = [];
  let scanId = null;
  let scanProof = null;
  for await (const page of streamRepairScan(dataDir, { now, pageSize })) {
    scanId = page.scanId;
    if (page.scanProof) scanProof = page.scanProof;
    const { scanProof: _ignored, ...rest } = page;
    void _ignored;
    pages.push(rest);
  }
  return { scanId, items: pages.flatMap((page) => page.items), pages, scanProof };
}

// ---------------------------------------------------------------------------
// barrier-released audit compacted chunks / rollup（§2.5）
// ---------------------------------------------------------------------------

export const RELEASED_COMPACTED_MAX_FILES = 256;
export const RELEASED_COMPACTED_MAX_BYTES = 16 * 1024 * 1024;
export const RELEASED_COMPACTED_CHUNK_MAX_BYTES = 64 * 1024;
export const RELEASED_COMPACTED_CHUNK_MAX_ENTRIES = 64;
export const RELEASED_ROLLUP_MAX_BYTES = 64 * 1024;
const ZERO64 = '0'.repeat(64);

export function releasedAuditEntryOf(audit) {
  return {
    releaseIdHash: audit.releaseIdHash,
    barrierDbId: audit.barrierDbId,
    scopeHash: audit.scopeHash,
    oldRequestId: audit.oldRequestId,
    holdToken: audit.holdToken,
    attempt: audit.attempt,
    outcome: audit.outcome,
    phase: audit.phase,
    evidenceHash: audit.evidenceHash,
    releaseReason: audit.releaseReason,
    releaseEvidenceHash: audit.releaseEvidenceHash,
    releasedAt: audit.releasedAt,
    barrierGeneration: audit.barrierGeneration,
  };
}

export function validateReleaseAudit(record) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'barrier_release') {
    throw new ProofProtocolError('barrier_corrupt', 'release audit schema 非法');
  }
  for (const key of ['releaseIdHash', 'barrierDbId', 'scopeHash', 'evidenceHash', 'releaseEvidenceHash']) {
    if (typeof record[key] !== 'string') throw new ProofProtocolError('barrier_corrupt', `release audit ${key} 缺失`);
  }
  if (typeof record.oldRequestId !== 'string' || typeof record.holdToken !== 'string'
    || !isInt(record.attempt) || !isNum(record.releasedAt)
    || typeof record.outcome !== 'string' || typeof record.phase !== 'string'
    || typeof record.releaseReason !== 'string' || !isInt(record.barrierGeneration)) {
    throw new ProofProtocolError('barrier_corrupt', 'release audit 字段非法');
  }
  return record;
}

export function sealReleasedCompactedChunk(record) {
  return domainSeal(record, 'mebular-barrier-released-compacted-v1');
}

export function validateReleasedCompactedChunk(record, fileName = null) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'barrier_released_compacted') {
    throw new ProofProtocolError('barrier_corrupt', 'released compacted chunk schema 非法');
  }
  if (!isInt(record.chunkSeq) || record.chunkSeq < 1) throw new ProofProtocolError('barrier_corrupt', 'released chunkSeq 非法');
  if (fileName && fileName !== `${String(record.chunkSeq).padStart(8, '0')}.json`) {
    throw new ProofProtocolError('barrier_corrupt', 'released chunk 文件名不匹配');
  }
  if (!Array.isArray(record.entries) || record.entries.length < 1
    || record.entries.length > RELEASED_COMPACTED_CHUNK_MAX_ENTRIES
    || record.chunkCount !== record.entries.length) {
    throw new ProofProtocolError('barrier_corrupt', 'released chunk entries 非法');
  }
  const seen = new Set();
  for (const entry of record.entries) {
    if (!isObj(entry) || !HEX64.test(String(entry.releaseIdHash ?? ''))
      || !/^bdi_[0-9a-f]{64}$/.test(String(entry.barrierDbId ?? '')) || !HEX64.test(String(entry.scopeHash ?? ''))
      || typeof entry.oldRequestId !== 'string' || typeof entry.holdToken !== 'string'
      || !isInt(entry.attempt) || !isNum(entry.releasedAt)
      || !HEX64.test(String(entry.evidenceHash ?? '')) || !HEX64.test(String(entry.releaseEvidenceHash ?? ''))) {
      throw new ProofProtocolError('barrier_corrupt', 'released chunk entry 非法');
    }
    if (seen.has(entry.releaseIdHash)) throw new ProofProtocolError('barrier_corrupt', 'released chunk 重复 entry');
    seen.add(entry.releaseIdHash);
  }
  if (!verifySealed(record, 'mebular-barrier-released-compacted-v1')) {
    throw new ProofProtocolError('barrier_corrupt', 'released chunk checksum 非法');
  }
  if (record.byteLength > RELEASED_COMPACTED_CHUNK_MAX_BYTES) {
    throw new ProofProtocolError('barrier_corrupt', 'released chunk 超过 64KiB');
  }
  return record;
}

export function releasedRollupRootHash(rollup) {
  return sha256Hex(`barrier-released-rollup-root-v1\n${canonicalJson({
    barrierDbId: rollup.barrierDbId,
    epochSeq: rollup.epochSeq,
    epochs: rollup.epochs,
    prunedThroughEpochDigest: rollup.prunedThroughEpochDigest,
    lastRolledChunkSeq: rollup.lastRolledChunkSeq,
  })}`);
}

export function sealReleasedRollup(record) {
  const base = { ...record, rootHash: releasedRollupRootHash(record) };
  return domainSeal(base, 'mebular-barrier-released-rollup-v1');
}

export function validateReleasedRollup(record) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'barrier_released_rollup') {
    throw new ProofProtocolError('barrier_corrupt', 'released rollup schema 非法');
  }
  if (!/^bdi_[0-9a-f]{64}$/.test(String(record.barrierDbId ?? '')) || !isInt(record.rollupSeq) || !isInt(record.epochSeq)
    || !Array.isArray(record.epochs) || record.epochs.length > 37
    || !isInt(record.entryCount) || !isInt(record.rolledChunkCount)
    || !isInt(record.lastRolledChunkSeq)) {
    throw new ProofProtocolError('barrier_corrupt', 'released rollup 字段非法');
  }
  if (!verifySealed(record, 'mebular-barrier-released-rollup-v1')) {
    throw new ProofProtocolError('barrier_corrupt', 'released rollup checksum 非法');
  }
  if (record.byteLength > RELEASED_ROLLUP_MAX_BYTES) {
    throw new ProofProtocolError('barrier_corrupt', 'released rollup 超过 64KiB');
  }
  if (releasedRollupRootHash(record) !== record.rootHash) {
    throw new ProofProtocolError('barrier_corrupt', 'released rollup rootHash 不一致');
  }
  return record;
}

export function releasedRollupGenesis(barrierDbId, now) {
  const epochSeq = Math.floor((now ?? 0) / 86400000);
  return {
    version: 1,
    kind: 'barrier_released_rollup',
    barrierDbId,
    rollupSeq: 0,
    epochSeq,
    rootHash: ZERO64,
    previousRollupDigest: ZERO64,
    previousEpochRoot: ZERO64,
    auditDigest: ZERO64,
    entryCount: 0,
    rolledChunkCount: 0,
    oldestReleasedAt: null,
    newestReleasedAt: null,
    releaseReasonDigest: sha256Canonical([]),
    lastRolledChunkSeq: 0,
    prunedThroughEpochSeq: 0,
    prunedThroughEpochDigest: ZERO64,
    epochs: [],
  };
}

export function validateReintentTerminalSummary(record, expected = {}) {
  if (!isObj(record) || record.version !== 1 || record.kind !== 'reintent_terminal_summary') {
    throw new ProofProtocolError('terminal_summary_invalid', 'reintent terminal summary schema 非法');
  }
  if (!HEX64.test(String(record.reintentKey ?? ''))
    || typeof record.oldLineageRootId !== 'string' || !record.oldLineageRootId
    || typeof record.oldLeafId !== 'string' || !record.oldLeafId
    || !['active', 'dead'].includes(record.oldLeafStateBefore)
    || typeof record.newId !== 'string' || !record.newId
    || record.status !== 'conflict_terminal'
    || typeof record.reason !== 'string'
    || !isNum(record.terminalAt) || !isNum(record.protectionUntil)
    || record.terminalAt < 0 || record.protectionUntil < record.terminalAt
    || !isObj(record.hashes)
    || !HEX64.test(String(record.hashes.oldSnapshotHash ?? ''))
    || !HEX64.test(String(record.hashes.newBodyHash ?? ''))
    || !HEX64.test(String(record.hashes.definitionDigest ?? ''))
    || (record.opId !== undefined && typeof record.opId !== 'string')) {
    throw new ProofProtocolError('terminal_summary_invalid', 'reintent terminal summary 字段非法');
  }
  if (Buffer.byteLength(canonicalJson(record), 'utf8') > 4096) {
    throw new ProofProtocolError('terminal_summary_invalid', 'reintent terminal summary 超过 4KiB');
  }
  if (expected.reintentKey !== undefined && record.reintentKey !== expected.reintentKey) {
    throw new ProofProtocolError('terminal_summary_invalid', 'terminal summary reintentKey 不匹配');
  }
  if (expected.oldLineageRootId !== undefined && record.oldLineageRootId !== expected.oldLineageRootId) {
    throw new ProofProtocolError('terminal_summary_invalid', 'terminal summary oldLineageRootId 不匹配');
  }
  if (expected.oldLeafId !== undefined && record.oldLeafId !== expected.oldLeafId) {
    throw new ProofProtocolError('terminal_summary_invalid', 'terminal summary oldLeafId 不匹配');
  }
  if (expected.oldLeafStateBefore !== undefined && record.oldLeafStateBefore !== expected.oldLeafStateBefore) {
    throw new ProofProtocolError('terminal_summary_invalid', 'terminal summary oldLeafStateBefore 不匹配');
  }
  if (expected.newId !== undefined && record.newId !== expected.newId) {
    throw new ProofProtocolError('terminal_summary_invalid', 'terminal summary newId 不匹配');
  }
  if (expected.hashes && canonicalJson(record.hashes) !== canonicalJson(expected.hashes)) {
    throw new ProofProtocolError('terminal_summary_invalid', 'terminal summary hashes 不匹配');
  }
  return record;
}
