// C2.1 独立 durable capability-side barrier（<dataDir>/reconcile/capability-barriers.sqlite）。
//
// 仅保存 IDs/hashes/enums/outcome；不含任何记忆内容/正文/摘要；不同步；不在 L2 cache 内。
// 屏障有效性 = state ∈ {active,in_progress,supersedes} && revoked_at == null，永不因
// LCK-3 tick lease/expires_at 自动解除；只有显式授权 release 证据解除。
// 缺失/损坏/不一致进入 barrierCorrupt fail-closed，等待 rebuildBarrier 专用修复。

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, copyFile, lstat, open, readFile, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SafeLockBusyError,
  acquireSafeLock,
  canonicalJson,
  ensurePrivateDir,
  fsyncDir,
  readJsonSafe,
  sha256Hex,
  writeJsonDurable,
  writePrivateTextDurable,
} from './reconcile-safe-lock.mjs';
import { pidAlive, processStartTimeOf } from './reconcile-safe-lock.mjs';
import {
  FOLD_RING_LIMIT,
  FOLD_NONCE_CHAIN_GENESIS,
  FOLD_NONCE_SEGMENT_MAX_ENTRIES,
  foldedNonceSegmentDigest,
  PROOF_SPILL_LIMIT_BYTES,
  RELEASED_COMPACTED_CHUNK_MAX_BYTES,
  REBUILD_SCAN_GENESIS,
  RELEASED_COMPACTED_CHUNK_MAX_ENTRIES,
  RELEASED_COMPACTED_MAX_BYTES,
  RELEASED_COMPACTED_MAX_FILES,
  releasedAuditEntryOf,
  sealReleasedCompactedChunk,
  sealReleasedRollup,
  validateReleaseAudit,
  validateReintentTerminalSummary,
  validateReleasedCompactedChunk,
  validateReleasedRollup,
  releasedRollupGenesis,
  PROOF_SPILL_LIMIT_SEGMENTS,
  PROOF_SPILL_MAX_BYTES,
  PROOF_SPILL_MAX_ENTRIES,
  ProofProtocolError,
  cleanupManifestHash,
  collectCanonicalRoots,
  iterateCanonicalFiles,
  foldBucketId,
  foldBucketRootHash,
  foldIdOf,
  foldLedgerBucketMerkleRoot,
  foldLedgerRootHash,
  pageDigestOf,
  rawSha256,
  refreshIdOf,
  scanAllProofNonceBindings,
  scanProofConsumptionFiles,
  scanQuarantineProofFiles,
  sealCleanupManifest,
  sealCleanupSnapshot,
  sealFoldedBucket,
  sealFoldedLedger,
  sealFoldedNonceSegment,
  sealSpillRecord,
  sha256Canonical,
  spillEntriesDigest,
  validateCleanupManifest,
  validateCleanupSnapshot,
  validateCompactedChunk,
  validateEvidenceItem,
  validateFoldedBucket,
  validateFoldedLedger,
  validateFoldedNonceSegment,
  validateScanProofAgainstRoots,
  validateSpillRecord,
} from './reconcile-proof-protocol.mjs';


const barrierFenceStorage = new AsyncLocalStorage();
const barrierMutationGuardStorage = new AsyncLocalStorage();

export async function withBarrierFence(assertFence, fn) {
  return barrierFenceStorage.run(assertFence, fn);
}

export const BARRIER_DB_FILE = 'capability-barriers.sqlite';
export const BARRIER_MARKER_FILE = 'capability-barriers.initialized.json';
export const BARRIER_GENERATION_FILE = 'capability-barriers.generation.json';
export const BARRIER_MIGRATE_GUARD_FILE = 'barrier-migrate.guard';
export const BARRIER_SCHEMA_VERSION = 1;
export const BARRIER_LOGICAL_LIMIT_BYTES = 24 * 1024 * 1024;
export const BARRIER_WAL_HARD_BYTES = 8 * 1024 * 1024;
export const BARRIER_WAL_CHECKPOINT_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const BARRIER_PHYSICAL_HARD_BYTES = 32 * 1024 * 1024;
export const BARRIER_ACTIVE_HOLD_LIMIT = 2000;
export const BARRIER_PROOF_ACTIVE_LIMIT = 4000;
export const BARRIER_PROOF_HISTORY_LIMIT = 2000;
export const BARRIER_PROOF_NONCE_LIMIT = 6000;
export const BARRIER_RELEASE_ACTIVE_FILES = 2000;
export const BARRIER_RELEASE_ACTIVE_BYTES = 4 * 1024 * 1024;
export const BARRIER_RELEASE_HISTORY_FILES = 8000;
export const BARRIER_RELEASE_HISTORY_BYTES = 16 * 1024 * 1024;
export const BARRIER_CLEANUP_PLAN_LIMIT = 4000;
export const BARRIER_BUDGET_ALLOCATION = {
  settlementHolds: { limitRows: 2200, bytes: 4718592 },
  proofConsumption: { limitRows: 6000, bytes: 6291456 },
  proofNonceDigest: { limitRows: 6000, bytes: 1572864 },
  cleanupPlans: { limitRows: 4000, bytes: 3145728 },
  activeMigrationJournal: { limitRows: 2000, bytes: 4194304 },
  foldJournal: { limitRows: 4, bytes: 262144 },
  sqliteMetaIndexPageOverhead: 3670016,
  safetyMargin: 1310720,
  total: 25165824,
};
export const PROOF_TTL_MS_MAX = 10_000;
export const RELEASE_REASONS = new Set([
  'settled_committed',
  's2_supersedes',
  'terminal',
  'restore_active_retry',
  'restore_dead',
]);

export class BarrierError extends Error {
  constructor(code, message, retryable = false) {
    super(message ?? code);
    this.name = 'BarrierError';
    this.code = code;
    this.retryable = retryable;
  }
}

async function readDirStrictOrAbsent(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new BarrierError('proof_consumption_corrupt', `目录读取失败 ${dir}`, true);
  }
}

export function barrierPaths(dataDir) {
  const reconcileDir = join(dataDir, 'reconcile');
  return {
    reconcileDir,
    dbPath: join(reconcileDir, BARRIER_DB_FILE),
    walPath: join(reconcileDir, `${BARRIER_DB_FILE}-wal`),
    shmPath: join(reconcileDir, `${BARRIER_DB_FILE}-shm`),
    markerPath: join(reconcileDir, BARRIER_MARKER_FILE),
    generationPath: join(reconcileDir, BARRIER_GENERATION_FILE),
    migrateGuardPath: join(reconcileDir, BARRIER_MIGRATE_GUARD_FILE),
    releasedActiveDir: join(reconcileDir, 'barrier-released', 'active'),
    releasedHistoryDir: join(reconcileDir, 'barrier-released', 'history'),
    releasedCompactedDir: join(reconcileDir, 'barrier-released', '.compacted'),
    releasedRollupPath: join(reconcileDir, 'barrier-released', 'rollup.json'),
    proofActiveDir: join(reconcileDir, 'proof-consumption', 'active'),
    proofHistoryDir: join(reconcileDir, 'proof-consumption', 'history'),
    proofCompactedDir: join(reconcileDir, 'proof-compacted'),
    proofSpillDir: join(reconcileDir, 'proof-compacted', 'spill'),
    proofFoldedDir: join(reconcileDir, 'proof-compacted', 'folded'),
    proofFoldedNoncesDir: join(reconcileDir, 'proof-compacted', 'folded', 'nonces'),
    cleanupPlansDir: join(reconcileDir, 'cleanup-plans'),
    rebuildScanDir: join(reconcileDir, 'rebuild-scan'),
    doneDir: join(reconcileDir, 'done'),
    conflictsDir: join(reconcileDir, 'conflicts'),
    jobsDir: join(reconcileDir, 'jobs'),
    protectedDir: join(reconcileDir, 'protected'),
    proofConsumptionRoot: join(reconcileDir, 'proof-consumption'),
  };
}

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settlement_holds (
    scope_hash TEXT NOT NULL,
    old_request_id TEXT NOT NULL,
    hold_token TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','in_progress','supersedes','released')),
    outcome TEXT CHECK(outcome IS NULL OR outcome IN ('pending','committed','not_committed')),
    evidence_ids_json TEXT NOT NULL DEFAULT '[]',
    evidence_hashes_json TEXT NOT NULL DEFAULT '[]',
    evidence_hash TEXT NOT NULL DEFAULT '',
    phase TEXT NOT NULL,
    reintent_key TEXT,
    old_lineage_root_id TEXT,
    owner_token TEXT NOT NULL,
    worker_epoch INTEGER NOT NULL,
    worker_pid INTEGER NOT NULL,
    worker_start_time REAL NOT NULL,
    worker_token_hash TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    latest_attempt INTEGER NOT NULL DEFAULT 0,
    last_proof_nonce_digest TEXT,
    last_proof_at INTEGER,
    latest_consumed_attempt INTEGER,
    latest_consumed_nonce_digest TEXT,
    latest_consumed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    orphan_since INTEGER,
    revoked_at INTEGER,
    released_at INTEGER,
    release_reason TEXT,
    release_evidence_json TEXT,
    reintent_op_id TEXT,
    release_eligible INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope_hash, hold_token, attempt)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_settlement_holds_scope ON settlement_holds(scope_hash, state, revoked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_settlement_holds_oldreq ON settlement_holds(old_request_id, state, revoked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_settlement_holds_phase ON settlement_holds(phase)`,
  `CREATE TABLE IF NOT EXISTS proof_consumption_active (
    scope_hash TEXT NOT NULL,
    hold_token TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    nonce_digest TEXT NOT NULL,
    outcome TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    proof_mac TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER NOT NULL,
    cleanup_state TEXT NOT NULL DEFAULT 'normal',
    cleanup_id TEXT,
    cleanup_manifest_hash TEXT,
    audit_digest TEXT NOT NULL,
    location_area TEXT NOT NULL,
    location_item_id TEXT NOT NULL,
    PRIMARY KEY (scope_hash, hold_token, attempt, nonce_digest),
    UNIQUE (nonce_digest)
  )`,
  `CREATE TABLE IF NOT EXISTS proof_consumption_history (
    scope_hash TEXT NOT NULL,
    hold_token TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    nonce_digest TEXT NOT NULL,
    outcome TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    proof_mac TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER NOT NULL,
    cleanup_state TEXT NOT NULL DEFAULT 'normal',
    cleanup_id TEXT,
    cleanup_manifest_hash TEXT,
    audit_digest TEXT NOT NULL,
    location_area TEXT NOT NULL,
    location_item_id TEXT NOT NULL,
    PRIMARY KEY (scope_hash, hold_token, attempt, nonce_digest),
    UNIQUE (nonce_digest)
  )`,
  `CREATE TABLE IF NOT EXISTS proof_nonce_digest (
    nonce_digest TEXT PRIMARY KEY,
    namespace TEXT NOT NULL CHECK(namespace IN ('active','history')),
    scope_hash TEXT NOT NULL,
    hold_token TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cleanup_plans (
    cleanup_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    barrier_db_id TEXT NOT NULL,
    barrier_generation INTEGER NOT NULL,
    repair_generation INTEGER NOT NULL,
    manifest_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('planned','compacting','finalized','aborted','expired')),
    lease_until INTEGER,
    planned_at INTEGER NOT NULL,
    finalized_at INTEGER,
    finalized_generation INTEGER,
    result_hash TEXT,
    abort_reason TEXT,
    audit_seq INTEGER NOT NULL,
    audit_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS active_migration_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hold_token TEXT NOT NULL,
    scope_hash TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    barrier_generation INTEGER NOT NULL,
    target_namespace TEXT NOT NULL CHECK(target_namespace IN ('active','history','spill')),
    prepared_files_json TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK(state IN ('prepared','committed')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fold_journal (
    fold_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK(mode IN ('fold','refresh')),
    state TEXT NOT NULL CHECK(state IN ('prepared','committed')),
    source_segments_json TEXT NOT NULL,
    replacement_segments_json TEXT NOT NULL,
    source_set_digest TEXT NOT NULL,
    replacement_set_digest TEXT NOT NULL,
    folded_checksum TEXT NOT NULL,
    fold_seq INTEGER NOT NULL,
    refresh_seq INTEGER NOT NULL,
    barrier_generation INTEGER NOT NULL,
    root_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

const REQUIRED_COLUMNS = {
  schema_meta: ['key', 'value'],
  settlement_holds: [
    'scope_hash', 'old_request_id', 'hold_token', 'state', 'outcome',
    'evidence_ids_json', 'evidence_hashes_json', 'evidence_hash', 'phase',
    'reintent_key', 'old_lineage_root_id', 'owner_token', 'worker_epoch',
    'worker_pid', 'worker_start_time', 'worker_token_hash', 'worker_session',
    'attempt', 'latest_attempt', 'last_proof_nonce_digest', 'last_proof_at',
    'latest_consumed_attempt', 'latest_consumed_nonce_digest', 'latest_consumed_at',
    'created_at', 'updated_at', 'expires_at', 'orphan_since', 'revoked_at',
    'released_at', 'release_reason', 'release_evidence_json', 'reintent_op_id', 'release_eligible',
  ],
  proof_consumption_active: [
    'scope_hash', 'hold_token', 'attempt', 'nonce_digest', 'outcome', 'evidence_hash',
    'proof_mac', 'issued_at', 'expires_at', 'consumed_at', 'cleanup_state', 'cleanup_id',
    'cleanup_manifest_hash', 'audit_digest', 'location_area', 'location_item_id',
  ],
  proof_consumption_history: [
    'scope_hash', 'hold_token', 'attempt', 'nonce_digest', 'outcome', 'evidence_hash',
    'proof_mac', 'issued_at', 'expires_at', 'consumed_at', 'cleanup_state', 'cleanup_id',
    'cleanup_manifest_hash', 'audit_digest', 'location_area', 'location_item_id',
  ],
  proof_nonce_digest: ['nonce_digest', 'namespace', 'scope_hash', 'hold_token', 'attempt', 'created_at'],
  cleanup_plans: [
    'cleanup_id', 'kind', 'barrier_db_id', 'barrier_generation', 'repair_generation',
    'manifest_hash', 'state', 'lease_until', 'planned_at', 'finalized_at',
    'finalized_generation', 'result_hash', 'abort_reason', 'audit_seq', 'audit_hash', 'updated_at',
  ],
  active_migration_journal: [
    'id', 'hold_token', 'scope_hash', 'attempt', 'barrier_generation',
    'target_namespace', 'prepared_files_json', 'state', 'created_at', 'updated_at',
  ],
  fold_journal: [
    'fold_id', 'mode', 'state', 'source_segments_json', 'replacement_segments_json',
    'source_set_digest', 'replacement_set_digest', 'folded_checksum', 'fold_seq',
    'refresh_seq', 'barrier_generation', 'root_hash', 'created_at', 'updated_at',
  ],
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonArray(text, fallback = []) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function barrierDbIdOf(_now = Date.now()) {
  return `bdi_${randomBytes(32).toString('hex')}`;
}

function leaseCheckExpiry(now) {
  return now + 60_000;
}

export function barrierReleaseIdHash(entry) {
  return sha256Hex(canonicalJson({
    barrierDbId: entry.barrierDbId,
    scopeHash: entry.scopeHash,
    oldRequestId: entry.oldRequestId,
    holdToken: entry.holdToken,
    attempt: entry.attempt,
  }));
}

export function signBarrierProof(proof, proofKey) {
  const { proofMac, ...body } = proof;
  void proofMac;
  return createHmac('sha256', Buffer.from(proofKey)).update(canonicalJson(body), 'utf8').digest('hex');
}

export function verifyBarrierProofMac(proof, proofKey) {
  if (!isObject(proof) || typeof proof.proofMac !== 'string') return false;
  const expected = signBarrierProof(proof, proofKey);
  const left = Buffer.from(proof.proofMac, 'hex');
  const right = Buffer.from(expected, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

async function fileExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

async function dirSummary(dir, suffix = '.json') {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (!entry.isFile() || (suffix && !entry.name.endsWith(suffix))) continue;
    if (entry.name.startsWith('.tmp-') || entry.name.includes('.tmp-')) continue;
    files += 1;
    try {
      bytes += (await stat(join(dir, entry.name))).size;
    } catch {
      // ignore vanished
    }
  }
  return { files, bytes };
}
async function dirSummaryRecursive(dir, suffix = '.json') {
  let files = 0;
  let bytes = 0;
  const walk = async (current) => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (suffix && !entry.name.endsWith(suffix)) continue;
      if (entry.name.startsWith('.tmp-') || entry.name.includes('.tmp-')) continue;
      files += 1;
      try { bytes += (await stat(path)).size; } catch { /* ignore */ }
    }
  };
  await walk(dir);
  return { files, bytes };
}


/** 只读 durable roots probe：用于 fresh bootstrap 与 corrupt 判定。 */
export async function probeDurableReferences(dataDir, options = {}) {
  const refs = [];
  const checkDir = async (dir, label, suffix = '.json') => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && suffix !== '') continue;
      if (entry.isDirectory()) {
        await checkDir(join(dir, entry.name), `${label}/${entry.name}`, suffix);
        continue;
      }
      if (!entry.isFile()) continue;
      if (suffix && !entry.name.endsWith(suffix)) continue;
      if (entry.name.includes('.tmp-')) continue;
      refs.push(`${label}/${entry.name}`);
    }
  };
  const outboxRoot = join(dataDir, 'outbox');
  await checkDir(outboxRoot, 'outbox');
  await checkDir(join(dataDir, 'reconcile', 'proof-consumption'), 'proof-consumption');
  await checkDir(join(dataDir, 'reconcile', 'proof-compacted'), 'proof-compacted');
  // aux roots: .quarantine/.aborted/.prepared/.staging 残留非空即 durable。
  for (const aux of [
    join(dataDir, 'reconcile', 'proof-consumption', '.quarantine'),
    join(dataDir, 'reconcile', 'proof-compacted', 'spill', '.aborted'),
    join(dataDir, 'reconcile', 'proof-compacted', 'spill', '.prepared'),
    join(dataDir, 'reconcile', 'proof-compacted', 'folded', '.staging'),
  ]) {
    await checkDir(aux, 'aux');
  }
  await checkDir(join(dataDir, 'reconcile', 'cleanup-plans'), 'cleanup-plans');
  await checkDir(join(dataDir, 'reconcile', 'barrier-released'), 'barrier-released');
  await checkDir(join(dataDir, 'reconcile', 'protected'), 'protected');
  await checkDir(join(dataDir, 'reconcile', 'done'), 'done');
  // 注意：sidecar start.lock / outbox rotation.lock / maintenance.lock 是运行期锁，不是 durable
  // 记忆证据；正常启动顺序允许外部 attached sidecar 先于 fresh barrier 存在，不得因此把 barrier
  // 判成 corrupt 并触发 maintenance 误停 attached sidecar。真正 durable 证据由上方目录检查覆盖。
  void options;
  return { refs, count: refs.length };
}


function applySqlitePragmas(db) {
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=FULL');
  db.exec('PRAGMA foreign_keys=ON');
}

function createSchema(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('PRAGMA user_version=1');
    for (const sql of SCHEMA_SQL) db.exec(sql);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function migrateActiveMigrationJournalSchema(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='active_migration_journal'").get();
  if (!row?.sql) return false;
  if (/target_namespace\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*target_namespace\s+IN\s*\(\s*'active'/.test(row.sql)) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('ALTER TABLE active_migration_journal RENAME TO active_migration_journal_legacy');
    db.exec(`CREATE TABLE active_migration_journal (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hold_token TEXT NOT NULL,
      scope_hash TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      barrier_generation INTEGER NOT NULL,
      target_namespace TEXT NOT NULL CHECK(target_namespace IN ('active','history','spill')),
      prepared_files_json TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL CHECK(state IN ('prepared','committed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    db.exec(`INSERT INTO active_migration_journal(
      id, hold_token, scope_hash, attempt, barrier_generation, target_namespace,
      prepared_files_json, state, created_at, updated_at
    ) SELECT id, hold_token, scope_hash, attempt, barrier_generation, target_namespace,
      prepared_files_json, state, created_at, updated_at FROM active_migration_journal_legacy`);
    db.exec('DROP TABLE active_migration_journal_legacy');
    db.exec('COMMIT');
    return true;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw new BarrierError('barrier_corrupt', `active_migration_journal schema 升级失败: ${error?.message ?? error}`);
  }
}

function schemaMeta(db, key) {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key);
  return row?.value ?? null;
}

function setSchemaMeta(db, key, value) {
  db.prepare('INSERT INTO schema_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
}

function validateSchema(db) {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (!integrity.length || integrity[0]?.integrity_check !== 'ok') {
    throw new BarrierError('barrier_corrupt', 'SQLite integrity_check 失败');
  }
  const version = db.prepare('PRAGMA user_version').get();
  if (Number(version?.user_version ?? 0) !== BARRIER_SCHEMA_VERSION) {
    throw new BarrierError('barrier_corrupt', 'barrier schema user_version 不一致');
  }
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.length) throw new BarrierError('barrier_corrupt', `缺少 barrier 表 ${table}`);
    const names = new Set(cols.map((col) => col.name));
    for (const column of required) {
      if (!names.has(column)) {
        throw new BarrierError('barrier_corrupt', `barrier 表 ${table} 缺少列 ${column}`);
      }
    }
  }
  // 禁止旧单表/裸 nonce 列残留。
  const legacy = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='proof_consumption'").get();
  if (legacy) throw new BarrierError('barrier_corrupt', '存在旧版 proof_consumption 单表');
  const holdCols = db.prepare('PRAGMA table_info(settlement_holds)').all().map((col) => col.name);
  if (holdCols.includes('last_proof_nonce') || holdCols.includes('consumed_proof_nonce')) {
    throw new BarrierError('barrier_corrupt', 'barrier settlement_holds 含 raw nonce 列');
  }
  const dbId = schemaMeta(db, 'barrier_db_id');
  if (!dbId || !/^bdi_[0-9a-f]{64}$/.test(dbId)) {
    throw new BarrierError('barrier_corrupt', 'barrier_db_id 非法');
  }
  if (Number(schemaMeta(db, 'schema_version')) !== BARRIER_SCHEMA_VERSION) {
    throw new BarrierError('barrier_corrupt', 'schema_version 不一致');
  }
  const generation = Number(schemaMeta(db, 'barrier_generation'));
  const repair = Number(schemaMeta(db, 'repair_generation'));
  if (!Number.isInteger(generation) || generation < 0 || !Number.isInteger(repair) || repair < 0) {
    throw new BarrierError('barrier_corrupt', 'generation 字段损坏');
  }
  return { barrierDbId: dbId, barrierGeneration: generation, repairGeneration: repair };
}

async function chmodDbFiles(paths) {
  for (const path of [paths.dbPath, paths.walPath, paths.shmPath]) {
    await chmod(path, 0o600).catch(() => undefined);
  }
}

export async function openCapabilityBarrier(options = {}) {
  const { dataDir, now = () => Date.now(), DatabaseSync: DbClass, fault = null } = options;
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir required');
  const paths = barrierPaths(dataDir);
  await ensurePrivateDir(dataDir).catch(() => undefined);
  await ensurePrivateDir(paths.reconcileDir).catch(() => undefined);
  const runtime = new CapabilityBarrierRuntime({
    dataDir,
    paths,
    now,
    DbClass,
    fault,
    requireFence: !(options.allowUnfenced === true || options.requireFence === false),
  });
  await runtime.open();
  return runtime;
}

export class CapabilityBarrierRuntime {
  constructor({ dataDir, paths, now, DbClass, fault = null, requireFence = false }) {
    this.dataDir = dataDir;
    this.fault = typeof fault === 'function' ? fault : null;
    this.requireFence = requireFence === true;
    this.starting = false;
    this.paths = paths;
    this.now = now;
    this.DbClass = DbClass ?? DatabaseSync;
    this.db = null;
    this.state = 'corrupt';
    this.repairPending = false;
    this.corruptReason = null;
    this.barrierDbId = null;
    this.barrierGeneration = 0;
    this.repairGeneration = 0;
    this.memoryHolds = new Map();
    this.memoryOnly = false;
    this.warnings = new Set();
    this.checkpointState = 'ok';
  }

  isHealthy() {
    return this.state === 'ok' && this.db !== null;
  }

  ensureHealthy() {
    if (!this.isHealthy()) {
      throw new BarrierError('barrier_corrupt', this.corruptReason ?? 'barrier 不可用');
    }
  }

  async #fault(phase) {
    if (typeof this.fault === 'function') await this.fault(phase);
  }

  markCorrupt(reason) {
    this.state = 'corrupt';
    this.repairPending = true;
    this.corruptReason = String(reason ?? 'barrier_corrupt');
    this.warnings.add('barrier_corrupt');
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
    const mirror = {
      state: 'corrupt',
      repairPending: true,
      barrierDbId: this.barrierDbId,
      barrierGeneration: this.barrierGeneration,
      repairGeneration: this.repairGeneration,
    };
    return mirror;
  }

  #markRecoveryPending(reason) {
    // P1-1：strict open 只读发现 pending journal / 可 reconcile 的 DB-file 差异时，保持 DB
    // 打开但报告不健康，等待当前 worker 在 fenced 上下文执行 recoverPendingState；
    // 不在这里做无 context 文件恢复，也不把它误判为需销毁旧 DB 的不可恢复 corrupt。
    this.state = 'recovery_pending';
    this.repairPending = true;
    this.corruptReason = String(reason ?? 'barrier_recovery_pending');
    this.warnings.add('barrier_recovery_pending');
  }

  async open() {
    this.starting = true;
    let bootstrapped = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const markerRaw = await readJsonSafe(this.paths.markerPath, null);
        const dbExists = await fileExists(this.paths.dbPath);
        if (!markerRaw) {
          if (dbExists) {
            await this.handleMarkerMissingWithDb();
          } else {
            await this.freshBootstrap();
          }
        } else {
          await this.validateExisting(markerRaw);
        }
        bootstrapped = true;
        break;
      } catch (error) {
        // P2：并发首开 guard 忙不是 barrier 损坏；短暂重试，不 markCorrupt/不覆盖 durable 文件。
        if (error instanceof SafeLockBusyError || error?.code === 'SAFE_LOCK_BUSY' || error?.code === 'maintenance_guard_busy') {
          if (attempt < 3) {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 60 * (attempt + 1)));
            continue;
          }
          this.corruptReason = null;
          throw new BarrierError('barrier_busy', 'barrier open guard busy，请重试', true);
        }
        const code = error?.code === 'barrier_corrupt'
          ? error.code
          : error?.code === 'barrier_repair_in_progress'
            ? error.code
            : 'barrier_corrupt';
        this.corruptReason = error?.message ?? String(error);
        this.markCorrupt(code === 'barrier_repair_in_progress' ? error.message : this.corruptReason);
        break;
      }
    }
    if (!bootstrapped && this.state !== 'corrupt') {
      this.corruptReason = this.corruptReason ?? 'barrier_bootstrap_failed';
      this.markCorrupt(this.corruptReason);
    }
    await chmodDbFiles(this.paths).catch(() => undefined);
    if (this.isHealthy()) {
      try {
        if (!this.requireFence) {
          await this.#recoverActiveMigrationJournal();
          if (typeof this.recoverFoldJournal === 'function') await this.recoverFoldJournal();
          await scanAllProofNonceBindings(this.dataDir);
          await this.reconcileProofConsumption({ now: this.now() });
        } else {
          // P1-1：strict requireFence open 不做无 context 破坏性恢复/迁移；
          // 先只读检测 pending journal（含 malformed 校验）与 DB/file 不一致：
          // - pending journal / 可 reconcile 的 DB-file 差异 -> recovery_pending，等待 worker fenced 恢复；
          // - 其它结构性损坏（含表行存在但文件缺失）-> 只读 scan/校验抛出并 markCorrupt。
          const pending = await this.#inspectPendingJournals();
          if (pending.pending) {
            this.#markRecoveryPending(pending.reason);
          } else {
            await scanAllProofNonceBindings(this.dataDir);
            const consistency = await this.#verifyProofConsumptionConsistencyReadOnly();
            if (consistency.needsReconcile) {
              this.#markRecoveryPending('proof_consumption_db_file_mismatch');
            }
          }
        }
      } catch (error) {
        this.corruptReason = error?.message ?? 'proof_consumption_corrupt';
        if (typeof error?.code === 'string') this.warnings.add(error.code);
        this.markCorrupt(this.corruptReason);
      }
    }
    this.starting = false;
    return this;
  }

  async #inspectPendingJournals() {
    if (!this.db) return { pending: false, activeMigrationRows: 0, foldRows: 0, reason: null };
    const activeRows = this.db.prepare('SELECT * FROM active_migration_journal').all();
    for (const row of activeRows) {
      let entries;
      try {
        entries = JSON.parse(row.prepared_files_json ?? '[]');
      } catch {
        throw new BarrierError('proof_consumption_corrupt', 'active_migration_journal entries 损坏', false);
      }
      this.#validateMigrationJournalEntries(entries);
    }
    const foldRows = this.db.prepare('SELECT * FROM fold_journal').all();
    let ledgerLoaded = false;
    let foldLedger = null;
    const loadFoldLedger = async () => {
      if (!ledgerLoaded) {
        const found = await this.readFoldedLedger();
        foldLedger = found?.ledger ?? null;
        ledgerLoaded = true;
      }
      return foldLedger;
    };
    for (const row of foldRows) {
      const { sourceRefs, replacementRefs } = this.#validateFoldJournalRow(row);
      if (row.mode === 'refresh') {
        // P2-1：strict open 即重算 refreshId 并与 ledger 对齐；随机/篡改 refresh fold_id 直接 corrupt。
        const ledger = await loadFoldLedger();
        if (!ledger) {
          throw new BarrierError('proof_consumption_corrupt', 'fold_journal refresh 缺少 folded ledger', false);
        }
        const committed = ledger.lastRefreshCommit?.refreshId === row.fold_id;
        if (committed) {
          this.#validateFoldCommitAlignment(row, ledger, ledger.lastRefreshCommit, sourceRefs, replacementRefs);
        } else {
          if (row.state === 'committed') {
            throw new BarrierError('proof_consumption_corrupt', 'fold_journal committed refresh 缺少匹配 ledger commit', false);
          }
          const recomputed = refreshIdOf({
            barrierDbId: this.barrierDbId,
            refreshSeq: row.refresh_seq,
            sourceSegments: sourceRefs,
            replacementPlan: replacementRefs.map((ref) => ({
              segmentSeq: ref.segmentSeq,
              entryCount: ref.entryCount,
              entriesDigest: ref.entriesDigest,
            })),
            targetRootHash: ledger.rootHash,
          });
          if (recomputed !== row.fold_id) {
            throw new BarrierError('proof_consumption_corrupt', 'fold_journal refresh_id 重算不一致', false);
          }
        }
      }
    }
    if (activeRows.length > 0) {
      return {
        pending: true,
        activeMigrationRows: activeRows.length,
        foldRows: foldRows.length,
        reason: 'pending_active_migration_journal',
      };
    }
    if (foldRows.length > 0) {
      return {
        pending: true,
        activeMigrationRows: 0,
        foldRows: foldRows.length,
        reason: 'pending_fold_journal',
      };
    }
    return { pending: false, activeMigrationRows: 0, foldRows: 0, reason: null };
  }

  /**
   * P1 安全校验：fold_journal 行只允许确定性 64-hex fold_id 与严格 spill ref schema，
   * 防止 malformed journal 进入恢复后被用于路径穿越（join(..., row.fold_id) + rm recursive）。
   */
  #isValidFoldSpillRef(ref, { replacement = false } = {}) {
    if (!isObject(ref)) return false;
    const allowed = replacement
      ? new Set(['segmentSeq', 'segmentFileNameHash', 'segmentFileHash', 'byteLength', 'entryCount', 'entriesDigest'])
      : new Set(['segmentSeq', 'segmentFileNameHash', 'segmentFileHash', 'byteLength']);
    for (const key of Object.keys(ref)) {
      if (!allowed.has(key)) return false;
    }
    const hex64 = (value) => /^[0-9a-f]{64}$/.test(String(value ?? ''));
    if (!Number.isInteger(ref.segmentSeq) || ref.segmentSeq < 1 || ref.segmentSeq > 99_999_999) return false;
    if (!hex64(ref.segmentFileNameHash) || !hex64(ref.segmentFileHash)) return false;
    if (ref.segmentFileNameHash !== sha256Hex(`${String(ref.segmentSeq).padStart(8, '0')}.json`)) return false;
    if (!Number.isInteger(ref.byteLength) || ref.byteLength < 1 || ref.byteLength > PROOF_SPILL_MAX_BYTES) return false;
    if (replacement) {
      if (!Number.isInteger(ref.entryCount) || ref.entryCount < 1 || ref.entryCount > PROOF_SPILL_MAX_ENTRIES) return false;
      if (!hex64(ref.entriesDigest)) return false;
    }
    return true;
  }

  #parseFoldSegmentRefs(text, { replacement = false, allowEmpty = false } = {}) {
    let refs;
    try { refs = JSON.parse(text ?? '[]'); } catch {
      throw new BarrierError(
        'proof_consumption_corrupt',
        `fold_journal ${replacement ? 'replacement' : 'source'} refs 损坏`,
        false,
      );
    }
    if (!Array.isArray(refs)
      || refs.length > 16
      || (!allowEmpty && refs.length === 0)
      || refs.some((ref) => !this.#isValidFoldSpillRef(ref, { replacement }))) {
      throw new BarrierError(
        'proof_consumption_corrupt',
        `fold_journal ${replacement ? 'replacement' : 'source'} refs 非法`,
        false,
      );
    }
    const seen = new Set();
    for (const ref of refs) {
      if (seen.has(ref.segmentSeq)) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal refs segmentSeq 重复', false);
      }
      seen.add(ref.segmentSeq);
    }
    return refs;
  }

  #validateFoldJournalRow(row) {
    const hex64 = (value) => /^[0-9a-f]{64}$/.test(String(value ?? ''));
    if (!isObject(row) || !hex64(row.fold_id)) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal fold_id 非法', false);
    }
    if (row.mode !== 'fold' && row.mode !== 'refresh') {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal mode 非法', false);
    }
    if (row.state !== 'prepared' && row.state !== 'committed') {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal state 非法', false);
    }
    const sourceRefs = this.#parseFoldSegmentRefs(row.source_segments_json, {
      replacement: false,
      allowEmpty: false,
    });
    const replacementRefs = this.#parseFoldSegmentRefs(row.replacement_segments_json, {
      replacement: true,
      allowEmpty: row.mode === 'fold',
    });
    if (row.mode === 'fold') {
      if (replacementRefs.length !== 0) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal fold mode replacement 必须为空', false);
      }
      if (!Number.isInteger(row.fold_seq) || row.fold_seq < 1
        || !Number.isInteger(row.refresh_seq) || row.refresh_seq < 0) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal fold/refresh seq 非法', false);
      }
    } else {
      if (replacementRefs.length === 0) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal refresh replacement 缺失', false);
      }
      if (!Number.isInteger(row.fold_seq) || row.fold_seq < 0
        || !Number.isInteger(row.refresh_seq) || row.refresh_seq < 1) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal fold/refresh seq 非法', false);
      }
    }
    // source 与 replacement 不得共享 segmentSeq
    const sourceSeqs = new Set(sourceRefs.map((ref) => ref.segmentSeq));
    if (replacementRefs.some((ref) => sourceSeqs.has(ref.segmentSeq))) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal refs segmentSeq 重叠', false);
    }
    if (!hex64(row.root_hash) || !hex64(row.folded_checksum)
      || !hex64(row.source_set_digest) || !hex64(row.replacement_set_digest)) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal digest/root_hash 非法', false);
    }
    if (!Number.isInteger(row.barrier_generation) || row.barrier_generation < 1) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal barrier_generation 非法', false);
    }
    if (!Number.isFinite(row.created_at) || row.created_at < 0
      || !Number.isFinite(row.updated_at) || row.updated_at < 0) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal timestamps 非法', false);
    }
    if (sha256Canonical(sourceRefs) !== row.source_set_digest
      || sha256Canonical(replacementRefs) !== row.replacement_set_digest) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal set digest 不一致', false);
    }
    if (row.mode === 'fold') {
      const recomputed = foldIdOf({
        barrierDbId: this.barrierDbId,
        sourceSegments: sourceRefs,
        targetFoldSeq: row.fold_seq,
        foldedEntriesDigest: row.folded_checksum,
        replacementPlan: [],
      });
      if (recomputed !== row.fold_id) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal fold_id 重算不一致', false);
      }
    }
    return { sourceRefs, replacementRefs };
  }

  #validateFoldCommitAlignment(row, ledger, commit, sourceRefs, replacementRefs) {
    if (!isObject(commit) || !Array.isArray(commit.sourceSegments) || !Array.isArray(commit.replacementSegments)) {
      throw new BarrierError('proof_consumption_corrupt', 'folded ledger commit 非法', false);
    }
    if (commit.sourceSegments.length === 0 || commit.sourceSegments.length > 16
      || commit.sourceSegments.some((ref) => !this.#isValidFoldSpillRef(ref, { replacement: false }))) {
      throw new BarrierError('proof_consumption_corrupt', 'folded ledger commit sourceSegments 非法', false);
    }
    const replacementOk = commit.replacementSegments.length <= 16
      && commit.replacementSegments.every((ref) => this.#isValidFoldSpillRef(ref, { replacement: true }));
    if (!replacementOk) {
      throw new BarrierError('proof_consumption_corrupt', 'folded ledger commit replacementSegments 非法', false);
    }
    if (canonicalJson(commit.sourceSegments) !== canonicalJson(sourceRefs)
      || canonicalJson(commit.replacementSegments) !== canonicalJson(replacementRefs)) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal 与 ledger commit segments 不一致', false);
    }
    if (commit.sourceSetDigest !== row.source_set_digest
      || commit.replacementSetDigest !== row.replacement_set_digest) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal 与 ledger commit set digest 不一致', false);
    }
    if (row.root_hash !== ledger.rootHash) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal root_hash 与 ledger 不一致', false);
    }
    if (row.mode === 'fold') {
      if (commit.foldId !== row.fold_id || commit.foldSeq !== row.fold_seq
        || commit.foldedEntriesDigest !== row.folded_checksum) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal 与 ledger lastFoldCommit 不一致', false);
      }
    } else if (commit.refreshId !== row.fold_id || commit.refreshSeq !== row.refresh_seq) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal 与 ledger lastRefreshCommit 不一致', false);
    }
  }

  async #scanQuarantineByCleanupNonce() {
    let qFiles;
    try {
      qFiles = await scanQuarantineProofFiles(this.dataDir);
    } catch (error) {
      throw new BarrierError(
        error?.code ?? 'proof_consumption_corrupt',
        error?.message ?? 'quarantine proof 扫描失败',
        false,
      );
    }
    const map = new Map();
    for (const qf of qFiles) {
      map.set(`${qf.cleanupId}\u0000${qf.record.nonceDigest}`, qf);
    }
    return map;
  }

  async #readValidatedCleanupManifest(planRow, cache = null) {
    const cleanupId = String(planRow?.cleanup_id ?? '');
    if (!/^cln_[0-9a-f]{16,64}$/.test(cleanupId)) {
      throw new BarrierError('proof_consumption_corrupt', 'proof cleanup plan id 非法', false);
    }
    let manifest = cache?.get(cleanupId);
    if (!manifest) {
      try {
        manifest = (await this.#readCleanupManifest(cleanupId)).manifest;
      } catch (error) {
        throw new BarrierError(
          'proof_consumption_corrupt',
          error?.message ?? 'cleanup manifest 读取失败',
          false,
        );
      }
      cache?.set(cleanupId, manifest);
    }
    if (manifest.cleanupId !== cleanupId
      || manifest.planKind !== planRow.kind
      || manifest.manifestHash !== planRow.manifest_hash
      || manifest.barrierDbId !== this.barrierDbId
      || planRow.barrier_db_id !== this.barrierDbId
      || manifest.barrierGeneration !== planRow.barrier_generation
      || manifest.repairGeneration !== planRow.repair_generation) {
      throw new BarrierError('proof_consumption_corrupt', 'proof cleanup manifest 与 plan/row 不一致', false);
    }
    return manifest;
  }

  #quarantineBindingMatchesRow(row, cleanupId, manifest, qf) {
    if (!isObject(qf) || qf.cleanupId !== cleanupId) return false;
    const candidate = manifest.candidates.find((c) => c.nonceDigest === row.nonce_digest
      && c.scopeHash === row.scope_hash && c.holdToken === row.hold_token && c.attempt === row.attempt);
    if (!candidate) return false;
    const rel = this.#relativeProofPath('history', candidate.fileName);
    if (candidate.pathHash !== sha256Hex(rel)) return false;
    if (candidate.originalPathHash !== undefined && candidate.originalPathHash !== candidate.pathHash) return false;
    if (candidate.fileName !== qf.fileName || candidate.fileHash !== qf.fileHash
      || candidate.fileSize !== qf.fileSize) return false;
    return this.#proofRowMatches(row, this.#rowForFile(qf));
  }

  async #collectAuthorizedMissingCleanupRows(rows, presentNonceSet) {
    const authorized = new Set();
    const cleanupPlans = new Map(
      this.db.prepare('SELECT * FROM cleanup_plans').all().map((r) => [r.cleanup_id, r]),
    );
    if (cleanupPlans.size === 0) return authorized;
    const manifestCache = new Map();
    let quarantineByCleanupNonce = null;
    for (const row of rows) {
      if (presentNonceSet.has(row.nonce_digest)) continue;
      const planRow = row.cleanup_id ? cleanupPlans.get(row.cleanup_id) : null;
      const planState = planRow?.state ?? null;
      const stateAuthorized = (row.cleanup_state === 'planned' && planState === 'planned')
        || (row.cleanup_state === 'compacting' && planState === 'compacting');
      if (!stateAuthorized) continue;
      if (!planRow || typeof row.cleanup_manifest_hash !== 'string'
        || planRow.manifest_hash !== row.cleanup_manifest_hash) {
        throw new BarrierError('proof_consumption_corrupt', 'proof cleanup plan/manifest hash 不一致', false);
      }
      const manifest = await this.#readValidatedCleanupManifest(planRow, manifestCache);
      if (!quarantineByCleanupNonce) quarantineByCleanupNonce = await this.#scanQuarantineByCleanupNonce();
      const qf = quarantineByCleanupNonce.get(`${row.cleanup_id}\u0000${row.nonce_digest}`);
      if (!this.#quarantineBindingMatchesRow(row, row.cleanup_id, manifest, qf)) {
        throw new BarrierError('proof_consumption_corrupt', 'proof cleanup quarantine 文件/manifest 不一致', false);
      }
      authorized.add(row.nonce_digest);
    }
    return authorized;
  }

  async #cleanupCompactionChunks(cleanupId, manifest) {
    const targets = Array.isArray(manifest?.chunkTargets) ? manifest.chunkTargets : [];
    let removed = 0;
    for (const target of targets) {
      if (!isObject(target)
        || !/^[0-9a-f]{64}$/.test(String(target.hostHash ?? ''))
        || !Number.isInteger(target.chunkSeq) || target.chunkSeq < 1) {
        throw new BarrierError('proof_consumption_corrupt', 'compaction manifest chunkTarget 非法', false);
      }
      const fileName = `${target.hostHash}-${String(target.chunkSeq).padStart(8, '0')}.json`;
      const chunkPath = join(this.paths.proofCompactedDir, fileName);
      const raw = await readJsonSafe(chunkPath, null);
      if (!raw) continue;
      if (raw.cleanupId !== cleanupId || raw.cleanupManifestHash !== manifest.manifestHash) continue;
      try {
        validateCompactedChunk(raw, fileName);
      } catch (error) {
        throw new BarrierError('proof_consumption_corrupt', error?.message ?? 'aborted compaction chunk 非法', false);
      }
      await this.#assertFence();
      await rm(chunkPath, { force: true }).catch((error) => {
        if (error?.code !== 'ENOENT') {
          throw new BarrierError('proof_consumption_corrupt', 'aborted compaction chunk 清理失败', true);
        }
      });
      removed += 1;
    }
    if (removed > 0) await fsyncDir(this.paths.proofCompactedDir).catch(() => undefined);
    return removed;
  }

  async #restoreAbortedCleanupQuarantine() {
    if (!this.db) return 0;
    const plans = this.db.prepare(
      "SELECT * FROM cleanup_plans WHERE state IN ('aborted','expired')",
    ).all();
    if (plans.length === 0) return 0;
    const planById = new Map(plans.map((plan) => [plan.cleanup_id, plan]));
    const quarantineRoot = join(this.paths.proofConsumptionRoot, '.quarantine');
    let qRootEntries = [];
    try {
      qRootEntries = await readdir(quarantineRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new BarrierError('proof_consumption_corrupt', 'quarantine 根目录读取失败', false);
      }
    }
    // P2：仅处理 quarantine 目录实际存在的 aborted/expired plan，避免每次 reconcile 对历史 4000 行做 O(N) manifest/chunk I/O。
    const pendingQuarantineIds = qRootEntries
      .filter((entry) => entry.isDirectory() && planById.has(entry.name))
      .map((entry) => entry.name);
    if (pendingQuarantineIds.length === 0) return 0;
    const manifestCache = new Map();
    let restored = 0;
    for (const cleanupId of pendingQuarantineIds) {
      const plan = planById.get(cleanupId);
      if (!plan) continue;
      const manifest = await this.#readValidatedCleanupManifest(plan, manifestCache);
      if (plan.kind === 'compaction') await this.#cleanupCompactionChunks(cleanupId, manifest);
      const qDir = this.#cleanupPlanPaths(cleanupId).quarantineDir;
      for (const c of manifest.candidates) {
        const rel = this.#relativeProofPath('history', c.fileName);
        if (c.pathHash !== sha256Hex(rel)
          || (c.originalPathHash !== undefined && c.originalPathHash !== c.pathHash)) {
          throw new BarrierError('proof_consumption_corrupt', 'aborted cleanup candidate pathHash 非法', false);
        }
        const orig = this.#resolveReconcileRelative(rel);
        const qPath = join(qDir, c.fileName);
        let qBytes;
        try {
          qBytes = await readFile(qPath);
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          throw new BarrierError('proof_consumption_corrupt', 'aborted quarantine 文件读取失败', false);
        }
        if (rawSha256(qBytes) !== c.fileHash || qBytes.length !== c.fileSize) {
          throw new BarrierError('proof_consumption_corrupt', 'aborted quarantine 文件 hash/size 不一致', false);
        }
        let existing = null;
        try {
          existing = await readFile(orig);
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            throw new BarrierError('proof_consumption_corrupt', 'aborted cleanup 源文件读取失败', false);
          }
        }
        if (existing) {
          if (rawSha256(existing) !== c.fileHash) {
            throw new BarrierError('proof_consumption_corrupt', 'aborted cleanup 源文件 hash 冲突', false);
          }
        } else {
          await ensurePrivateDir(this.paths.proofHistoryDir);
          await this.#assertFence();
          await writePrivateTextDurable(orig, qBytes.toString('utf8'));
          await chmod(orig, 0o600).catch(() => undefined);
          await fsyncDir(this.paths.proofHistoryDir).catch(() => undefined);
          restored += 1;
        }
        await this.#assertFence();
        await rm(qPath, { force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') {
            throw new BarrierError('proof_consumption_corrupt', 'aborted quarantine 清理失败', true);
          }
        });
      }
      const remainingEntries = await readdir(qDir, { withFileTypes: true }).catch((error) => {
        if (error?.code === 'ENOENT') return [];
        throw new BarrierError('proof_consumption_corrupt', 'aborted quarantine 目录读取失败', false);
      });
      const candidateNames = new Set(manifest.candidates.map((c) => c.fileName));
      let remainingFiles = 0;
      for (const entry of remainingEntries) {
        const isTempOrFragment = entry.isFile()
          && (entry.name.startsWith('.') || entry.name.includes('.tmp-') || !entry.name.endsWith('.json'));
        if (isTempOrFragment) {
          await this.#assertFence();
          await rm(join(qDir, entry.name), { force: true }).catch((error) => {
            if (error?.code !== 'ENOENT') {
              throw new BarrierError('proof_consumption_corrupt', 'aborted quarantine 残片清理失败', true);
            }
          });
          continue;
        }
        if (!entry.isFile() || !candidateNames.has(entry.name)) {
          throw new BarrierError('proof_consumption_corrupt', `aborted quarantine 未知条目 ${entry.name}`, false);
        }
        remainingFiles += 1;
      }
      if (remainingFiles === 0) {
        await this.#assertFence();
        await rm(qDir, { recursive: true, force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') {
            throw new BarrierError('proof_consumption_corrupt', 'aborted quarantine 目录清理失败', true);
          }
        });
      }
    }
    if (restored > 0) await fsyncDir(quarantineRoot).catch(() => undefined);
    return restored;
  }

  async #restoreQuarantineProofForRebuild(item, plan) {
    if (typeof item.fileName !== 'string' || !/^[0-9a-f]{64}\.json$/.test(item.fileName)
      || item.fileNameHash !== sha256Hex(item.fileName)
      || !/^cln_[0-9a-f]{16,64}$/.test(String(item.cleanupId ?? ''))) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 文件名非法');
    }
    let manifest;
    try {
      manifest = (await this.#readCleanupManifest(item.cleanupId)).manifest;
    } catch (error) {
      throw new BarrierError('barrier_repair_evidence_invalid', error?.message ?? 'cleanup manifest 读取失败');
    }
    if (manifest.cleanupId !== item.cleanupId || manifest.planKind !== plan.planKind
      || manifest.manifestHash !== plan.manifestHash || manifest.barrierDbId !== plan.barrierDbId) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'aborted cleanup manifest 与 plan 不一致');
    }
    const rel = this.#relativeProofPath('history', item.fileName);
    const candidate = manifest.candidates.find((c) => c.nonceDigest === item.nonceDigest
      && c.fileName === item.fileName
      && c.fileHash === item.fileHash && c.fileSize === item.fileSize
      && c.scopeHash === item.scopeHash && c.holdToken === item.holdToken && c.attempt === item.attempt);
    if (!candidate || candidate.pathHash !== sha256Hex(rel)
      || (candidate.originalPathHash !== undefined && candidate.originalPathHash !== candidate.pathHash)) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 与 manifest candidate 不一致');
    }
    const qDir = join(this.paths.proofConsumptionRoot, '.quarantine', item.cleanupId);
    const qPath = join(qDir, item.fileName);
    const orig = join(this.paths.proofHistoryDir, item.fileName);
    let qBytes = null;
    try {
      qBytes = await readFile(qPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 读取失败');
      }
    }
    let existing = null;
    try {
      existing = await readFile(orig);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new BarrierError('barrier_repair_evidence_invalid', 'history proof 读取失败');
      }
    }
    if (qBytes) {
      if (rawSha256(qBytes) !== item.fileHash || qBytes.length !== item.fileSize) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof hash/size 不一致');
      }
      if (existing) {
        if (rawSha256(existing) !== item.fileHash) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'history proof hash 冲突');
        }
      } else {
        await ensurePrivateDir(this.paths.proofHistoryDir);
        await this.#assertFence();
        await writePrivateTextDurable(orig, qBytes.toString('utf8'));
        await chmod(orig, 0o600).catch(() => undefined);
        await fsyncDir(this.paths.proofHistoryDir).catch(() => undefined);
      }
      await this.#assertFence();
      await rm(qPath, { force: true }).catch((error) => {
        if (error?.code !== 'ENOENT') {
          throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 清理失败');
        }
      });
    } else if (!existing || rawSha256(existing) !== item.fileHash) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 缺失且 history 不一致');
    }
    const remaining = await readdir(qDir).catch((error) => {
      if (error?.code === 'ENOENT') return [];
      throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine 目录读取失败');
    });
    if (remaining.length === 0) {
      await this.#assertFence();
      await rm(qDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * P1-1：strict open 只读核对 proof_consumption hot 表与 hot 文件一致性。
   * - 表行与同层文件字段不一致 / 表行层级不一致 / 表行缺文件（非 cleanup 授权缺失）-> 结构性 corrupt；
   * - 文件缺表行 / 缺 nonce 行 -> 可由 fenced reconcileProofConsumption 幂等补写，返回 needsReconcile。
   * - cleanup planned/compacting 缺热文件必须绑定有效 manifest+quarantine 文件；
   * - aborted/expired 残留 quarantine 且热文件缺失属于可恢复 pending（等待 fenced 恢复）。
   */
  async #verifyProofConsumptionConsistencyReadOnly() {
    const rawFiles = await this.#scanProofFiles();
    const activeRows = new Map(
      this.db.prepare('SELECT * FROM proof_consumption_active').all().map((r) => [r.nonce_digest, r]),
    );
    const historyRows = new Map(
      this.db.prepare('SELECT * FROM proof_consumption_history').all().map((r) => [r.nonce_digest, r]),
    );
    const nonceRows = new Map(
      this.db.prepare('SELECT * FROM proof_nonce_digest').all().map((r) => [r.nonce_digest, r]),
    );
    const cleanupPlans = new Map(
      this.db.prepare('SELECT * FROM cleanup_plans').all().map((r) => [r.cleanup_id, r]),
    );
    const cleanupPlanStates = new Map(
      [...cleanupPlans.values()].map((r) => [r.cleanup_id, r.state]),
    );
    const manifestCache = new Map();
    const getPlanManifest = (planRow) => this.#readValidatedCleanupManifest(planRow, manifestCache);
    let quarantineByCleanupNonce = null;
    const getQuarantineByCleanupNonce = async () => {
      if (!quarantineByCleanupNonce) {
        quarantineByCleanupNonce = await this.#scanQuarantineByCleanupNonce();
      }
      return quarantineByCleanupNonce;
    };
    let quarantineDirIds = null;
    const getQuarantineDirIds = async () => {
      if (!quarantineDirIds) {
        let entries = [];
        try {
          entries = await readdir(join(this.paths.proofConsumptionRoot, '.quarantine'), { withFileTypes: true });
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            throw new BarrierError('proof_consumption_corrupt', 'quarantine 根目录读取失败', false);
          }
        }
        quarantineDirIds = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
      }
      return quarantineDirIds;
    };
    let abortedCandidatesByNonce = null;
    const getAbortedCandidates = async () => {
      if (abortedCandidatesByNonce) return abortedCandidatesByNonce;
      const presentDirs = await getQuarantineDirIds();
      const map = new Map();
      for (const planRow of cleanupPlans.values()) {
        if (planRow.state !== 'aborted' && planRow.state !== 'expired') continue;
        if (!presentDirs.has(planRow.cleanup_id)) continue;
        const manifest = await getPlanManifest(planRow);
        for (const candidate of manifest.candidates) {
          const rel = this.#relativeProofPath('history', candidate.fileName);
          if (candidate.pathHash !== sha256Hex(rel)
            || (candidate.originalPathHash !== undefined && candidate.originalPathHash !== candidate.pathHash)) {
            throw new BarrierError('proof_consumption_corrupt', 'proof cleanup candidate pathHash 非法', false);
          }
          const list = map.get(candidate.nonceDigest) ?? [];
          list.push({ cleanupId: planRow.cleanup_id, manifest, candidate });
          map.set(candidate.nonceDigest, list);
        }
      }
      abortedCandidatesByNonce = map;
      return map;
    };
    const fileNonceSet = new Set();
    let needsReconcile = false;
    for (const f of rawFiles) {
      const rec = f.record;
      fileNonceSet.add(rec.nonceDigest);
      const targetMap = f.tier === 'active' ? activeRows : historyRows;
      const otherMap = f.tier === 'active' ? historyRows : activeRows;
      const expected = this.#rowForFile(f);
      const existing = targetMap.get(rec.nonceDigest);
      if (existing) {
        if (!this.#proofRowMatches(existing, expected)) {
          throw new BarrierError('proof_consumption_corrupt', 'proof-consumption 表行与文件不一致');
        }
      } else if (otherMap.has(rec.nonceDigest)) {
        throw new BarrierError('proof_consumption_corrupt', 'proof-consumption 表行层级与文件不一致');
      } else {
        needsReconcile = true;
      }
      const nonceRow = nonceRows.get(rec.nonceDigest);
      if (nonceRow) {
        if (nonceRow.namespace !== f.tier || nonceRow.scope_hash !== rec.scopeHash
          || nonceRow.hold_token !== rec.holdToken || nonceRow.attempt !== rec.attempt) {
          throw new BarrierError('proof_consumption_corrupt', 'proof_nonce_digest 与文件不一致');
        }
      } else {
        needsReconcile = true;
      }
    }
    const authorizedMissing = new Set();
    for (const row of [...activeRows.values(), ...historyRows.values()]) {
      if (fileNonceSet.has(row.nonce_digest)) continue;
      const planRow = row.cleanup_id ? cleanupPlans.get(row.cleanup_id) : null;
      const planState = row.cleanup_id ? cleanupPlanStates.get(row.cleanup_id) : null;
      const stateAuthorized = (row.cleanup_state === 'planned' && planState === 'planned')
        || (row.cleanup_state === 'compacting' && planState === 'compacting');
      if (stateAuthorized) {
        if (!planRow || typeof row.cleanup_manifest_hash !== 'string'
          || planRow.manifest_hash !== row.cleanup_manifest_hash) {
          throw new BarrierError('proof_consumption_corrupt', 'proof cleanup plan/manifest hash 不一致', false);
        }
        const manifest = await getPlanManifest(planRow);
        const qMap = await getQuarantineByCleanupNonce();
        const qf = qMap.get(`${row.cleanup_id}\u0000${row.nonce_digest}`);
        if (!this.#quarantineBindingMatchesRow(row, row.cleanup_id, manifest, qf)) {
          throw new BarrierError('proof_consumption_corrupt', 'proof cleanup quarantine 文件/manifest 不一致', false);
        }
        authorizedMissing.add(row.nonce_digest);
        continue;
      }
      if (row.cleanup_state === 'normal' && (row.cleanup_id === null || row.cleanup_id === undefined)) {
        const candidates = (await getAbortedCandidates()).get(row.nonce_digest) ?? [];
        if (candidates.length > 0) {
          const qMap = await getQuarantineByCleanupNonce();
          let pendingRestore = false;
          for (const entry of candidates) {
            if (entry.candidate.scopeHash !== row.scope_hash
              || entry.candidate.holdToken !== row.hold_token
              || entry.candidate.attempt !== row.attempt) continue;
            const qf = qMap.get(`${entry.cleanupId}\u0000${row.nonce_digest}`);
            if (!this.#quarantineBindingMatchesRow(row, entry.cleanupId, entry.manifest, qf)) continue;
            pendingRestore = true;
            break;
          }
          if (pendingRestore) {
            authorizedMissing.add(row.nonce_digest);
            needsReconcile = true;
          }
        }
      }
    }
    for (const [nonceDigest] of activeRows) {
      if (!fileNonceSet.has(nonceDigest) && !authorizedMissing.has(nonceDigest)) {
        throw new BarrierError('proof_consumption_corrupt', 'proof_consumption_active 行缺少对应文件');
      }
    }
    for (const [nonceDigest] of historyRows) {
      if (!fileNonceSet.has(nonceDigest) && !authorizedMissing.has(nonceDigest)) {
        throw new BarrierError('proof_consumption_corrupt', 'proof_consumption_history 行缺少对应文件');
      }
    }
    for (const [nonceDigest] of nonceRows) {
      if (!fileNonceSet.has(nonceDigest) && !authorizedMissing.has(nonceDigest)) {
        throw new BarrierError('proof_consumption_corrupt', 'proof_nonce_digest 行缺少对应热文件');
      }
    }
    // P2-4/P2-2：aborted/expired plan 校验每个 manifest candidate 必须存在 quarantine 或 hot 文件；
    // 缺 row/nonce 但 qfile 存在仍是可恢复 pending；qfile+hot+row/nonce 全缺失则 corrupt。
    const abortedPlanIds = new Set(
      [...cleanupPlans.values()]
        .filter((plan) => plan.state === 'aborted' || plan.state === 'expired')
        .map((plan) => plan.cleanup_id),
    );
    if (abortedPlanIds.size > 0) {
      const presentDirs = await getQuarantineDirIds();
      const presentAborted = [...presentDirs].filter((cleanupId) => abortedPlanIds.has(cleanupId));
      if (presentAborted.length > 0) {
        await getAbortedCandidates();
        const qMap = await getQuarantineByCleanupNonce();
        const hotFileByNonce = new Map(rawFiles.map((f) => [f.record.nonceDigest, f]));
        let pendingAborted = false;
        for (const planRow of cleanupPlans.values()) {
          if ((planRow.state !== 'aborted' && planRow.state !== 'expired')
            || !presentDirs.has(planRow.cleanup_id)) continue;
          const manifest = await getPlanManifest(planRow);
          const qDir = this.#cleanupPlanPaths(planRow.cleanup_id).quarantineDir;
          const expectedNames = new Set(manifest.candidates.map((c) => c.fileName));
          for (const c of manifest.candidates) {
            const qf = qMap.get(`${planRow.cleanup_id}\u0000${c.nonceDigest}`);
            const hot = hotFileByNonce.get(c.nonceDigest);
            const row = activeRows.get(c.nonceDigest) ?? historyRows.get(c.nonceDigest) ?? null;
            if (qf) {
              if (qf.cleanupId !== planRow.cleanup_id || qf.fileName !== c.fileName
                || qf.fileHash !== c.fileHash || qf.fileSize !== c.fileSize
                || qf.record.scopeHash !== c.scopeHash || qf.record.holdToken !== c.holdToken
                || qf.record.attempt !== c.attempt || qf.record.nonceDigest !== c.nonceDigest) {
                throw new BarrierError('proof_consumption_corrupt', 'aborted cleanup quarantine 与 manifest 不一致', false);
              }
              if (row && !this.#proofRowMatches(row, this.#rowForFile(qf))) {
                throw new BarrierError('proof_consumption_corrupt', 'aborted cleanup quarantine 与表行不一致', false);
              }
              pendingAborted = true;
            } else if (hot) {
              if (hot.fileName !== c.fileName || hot.fileHash !== c.fileHash || hot.fileSize !== c.fileSize
                || hot.record.scopeHash !== c.scopeHash || hot.record.holdToken !== c.holdToken
                || hot.record.attempt !== c.attempt) {
                throw new BarrierError('proof_consumption_corrupt', 'aborted cleanup hot 文件与 manifest 不一致', false);
              }
              if (!row || !nonceRows.has(c.nonceDigest)) pendingAborted = true;
            } else {
              throw new BarrierError('proof_consumption_corrupt', 'aborted cleanup candidate 文件缺失', false);
            }
          }
          const qEntries = await readdir(qDir, { withFileTypes: true }).catch((error) => {
            if (error?.code === 'ENOENT') return [];
            throw new BarrierError('proof_consumption_corrupt', 'aborted quarantine 目录读取失败', false);
          });
          for (const entry of qEntries) {
            if (entry.isFile() && (entry.name.startsWith('.') || entry.name.includes('.tmp-')
              || !entry.name.endsWith('.json'))) continue; // 残片由 fenced restore 清理
            if (!entry.isFile() || !expectedNames.has(entry.name)) {
              throw new BarrierError('proof_consumption_corrupt', `aborted quarantine 未知条目 ${entry.name}`, false);
            }
          }
          pendingAborted = true;
        }
        if (pendingAborted) needsReconcile = true;
      }
    }
    if (activeRows.size > BARRIER_PROOF_ACTIVE_LIMIT || historyRows.size > BARRIER_PROOF_HISTORY_LIMIT
      || nonceRows.size > BARRIER_PROOF_NONCE_LIMIT) {
      throw new BarrierError('proof_consumption_capacity_exceeded', 'proof-consumption 热表超过容量上限', true);
    }
    return { needsReconcile };
  }

  async recoverPendingState(options = {}) {
    await this.#assertFence();
    if (!this.db) {
      throw new BarrierError('barrier_corrupt', 'barrier DB 不可用，需 rebuildBarrier', false);
    }
    if (this.isHealthy()) {
      return { ok: true, recovered: false, healthy: true, alreadyHealthy: true };
    }
    if (this.state !== 'recovery_pending') {
      throw new BarrierError('barrier_corrupt', this.corruptReason ?? 'barrier 不可恢复', false);
    }
    const now = options.now ?? this.now();
    return await this.#withMutationGuard(async () => {
      await this.#assertFence();
      try {
        await this.#recoverActiveMigrationJournal();
        await this.recoverFoldJournal();
        // journals/files 已恢复后进入正常 reconcile：补写缺失行、迁移 tier、清理过期计划并做全层扫描。
        this.state = 'ok';
        this.repairPending = false;
        this.corruptReason = null;
        await this.reconcileProofConsumption({ now });
        this.warnings.delete('barrier_corrupt');
        this.warnings.delete('barrier_recovery_pending');
        return { ok: true, recovered: true, healthy: true, alreadyHealthy: false };
      } catch (error) {
        let failure = error;
        // P2：配额满导致 reconcile 溢出时，先 fold/refresh 现有 spill 释放配额再重试，避免 recover 永久饥饿。
        if (failure instanceof BarrierError && failure.retryable
          && failure.code === 'proof_compaction_history_overflow') {
          try {
            try {
              await this.foldProofSpill({ mode: 'fold', now });
            } catch (foldError) {
              if (foldError instanceof BarrierError
                && foldError.code === 'proof_compaction_history_overflow') {
                await this.foldProofSpill({ mode: 'refresh', now });
                await this.foldProofSpill({ mode: 'fold', now });
              } else {
                throw foldError;
              }
            }
            await this.reconcileProofConsumption({ now });
            this.warnings.delete('barrier_corrupt');
            this.warnings.delete('barrier_recovery_pending');
            this.warnings.delete('proof_compaction_history_overflow');
            return { ok: true, recovered: true, healthy: true, alreadyHealthy: false };
          } catch (retryError) {
            failure = retryError;
          }
        }
        if (failure instanceof BarrierError && failure.retryable) {
          this.state = 'recovery_pending';
          this.repairPending = true;
          this.corruptReason = failure.message;
          if (typeof failure.code === 'string') this.warnings.add(failure.code);
          throw failure;
        }
        // P2：非 retryable 恢复失败已 markCorrupt（db 关闭），统一以 barrier_corrupt 抛给 worker，
        // 让 coordinator.repairBarrierOnce 回退证据扫描+rebuild，而不是卡在原始 proof 错误码。
        const originalCode = typeof failure?.code === 'string' ? failure.code : 'barrier_corrupt';
        this.markCorrupt(failure?.message ?? 'barrier_recovery_failed');
        this.warnings.add(originalCode);
        throw new BarrierError(
          'barrier_corrupt',
          `barrier recovery failed: ${failure?.message ?? originalCode}`,
          false,
        );
      }
    }, {
      ownerToken: `barrier_recover_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard',
      timeoutMs: 3000,
      pollMs: 10,
    });
  }

  async freshBootstrap() {
    return await this.#withMutationGuard(async () => {
      const markerAgain = await readJsonSafe(this.paths.markerPath, null);
      const dbAgain = await fileExists(this.paths.dbPath);
      if (markerAgain || dbAgain) {
        // 并发首开：另一个进程已完成，重读校验。
        if (markerAgain) {
          await this.validateExisting(markerAgain);
          return;
        }
        await this.handleMarkerMissingWithDb();
        return;
      }
      const durable = await probeDurableReferences(this.dataDir);
      if (durable.count > 0) {
        throw new BarrierError('barrier_corrupt', `fresh barrier 检测到 durable 引用（${durable.refs.slice(0, 3).join(',')}）`);
      }
      await ensurePrivateDir(this.paths.reconcileDir);
      const db = new this.DbClass(this.paths.dbPath);
      applySqlitePragmas(db);
      createSchema(db);
      const dbId = barrierDbIdOf(this.now());
      db.exec('BEGIN IMMEDIATE');
      try {
        setSchemaMeta(db, 'barrier_db_id', dbId);
        setSchemaMeta(db, 'schema_version', String(BARRIER_SCHEMA_VERSION));
        setSchemaMeta(db, 'barrier_generation', '0');
        setSchemaMeta(db, 'repair_generation', '0');
        setSchemaMeta(db, 'created_at', String(this.now()));
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        db.close();
        throw error;
      }
      await chmodDbFiles(this.paths).catch(() => undefined);
      const marker = {
        version: 1,
        kind: 'barrier_initialized',
        barrierDbId: dbId,
        createdAt: this.now(),
      };
      await writeJsonDurable(this.paths.markerPath, marker);
      await chmod(this.paths.markerPath, 0o600).catch(() => undefined);
      this.db = db;
      this.barrierDbId = dbId;
      this.barrierGeneration = 0;
      this.repairGeneration = 0;
      this.state = 'ok';
      this.repairPending = false;
      this.corruptReason = null;
      await this.syncGenerationMirror();
    }, {
      ownerToken: `barrier_boot_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard', timeoutMs: 3000, pollMs: 10,
    });
  }

  async handleMarkerMissingWithDb() {
    // 崩溃在 DB 已建→marker 前：仅空初始 schema + 0 rows + 无 durable 引用允许补写 marker。
    return await this.#withMutationGuard(async () => {
      const marker = await readJsonSafe(this.paths.markerPath, null);
      if (marker) {
        await this.validateExisting(marker);
        return;
      }
      const durable = await probeDurableReferences(this.dataDir);
      if (durable.count > 0) {
        throw new BarrierError('barrier_corrupt', 'marker 缺失但存在 durable 引用');
      }
      let db;
      try {
        db = new this.DbClass(this.paths.dbPath);
        applySqlitePragmas(db);
        migrateActiveMigrationJournalSchema(db);
        const meta = validateSchema(db);
        const holdCount = Number(db.prepare('SELECT COUNT(*) AS n FROM settlement_holds').get()?.n ?? 0);
        const proofActive = Number(db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_active').get()?.n ?? 0);
        const proofHistory = Number(db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_history').get()?.n ?? 0);
        if (holdCount !== 0 || proofActive !== 0 || proofHistory !== 0) {
          db.close();
          throw new BarrierError('barrier_corrupt', 'marker 缺失但 DB 非空');
        }
        const markerRecord = {
          version: 1,
          kind: 'barrier_initialized',
          barrierDbId: meta.barrierDbId,
          createdAt: this.now(),
        };
        await writeJsonDurable(this.paths.markerPath, markerRecord);
        await chmod(this.paths.markerPath, 0o600).catch(() => undefined);
        this.db = db;
        this.barrierDbId = meta.barrierDbId;
        this.barrierGeneration = meta.barrierGeneration;
        this.repairGeneration = meta.repairGeneration;
        this.state = 'ok';
        this.repairPending = false;
        this.corruptReason = null;
        await chmodDbFiles(this.paths).catch(() => undefined);
        await this.syncGenerationMirror();
      } catch (error) {
        try { db?.close(); } catch { /* ignore */ }
        throw error instanceof BarrierError
          ? error
          : new BarrierError('barrier_corrupt', error?.message ?? 'marker 补写失败');
      }
    }, {
      ownerToken: `barrier_marker_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard', timeoutMs: 3000, pollMs: 10,
    });
  }

  async validateExisting(markerRaw) {
    const markerValid = isObject(markerRaw)
      && markerRaw.version === 1
      && markerRaw.kind === 'barrier_initialized'
      && typeof markerRaw.barrierDbId === 'string'
      && /^bdi_[0-9a-f]{64}$/.test(markerRaw.barrierDbId)
      && typeof markerRaw.createdAt === 'number';
    if (!markerValid) {
      throw new BarrierError('barrier_corrupt', 'initialized marker 损坏');
    }
    return await this.#withMutationGuard(async () => {
      if (!(await fileExists(this.paths.dbPath))) {
        throw new BarrierError('barrier_corrupt', 'marker 存在但 barrier DB 缺失');
      }
      let db;
      try {
        db = new this.DbClass(this.paths.dbPath);
        applySqlitePragmas(db);
        migrateActiveMigrationJournalSchema(db);
        const meta = validateSchema(db);
        if (meta.barrierDbId !== markerRaw.barrierDbId) {
          db.close();
          throw new BarrierError('barrier_corrupt', 'marker 与 DB barrier_db_id 不一致');
        }
        this.db = db;
        this.barrierDbId = meta.barrierDbId;
        this.barrierGeneration = meta.barrierGeneration;
        this.repairGeneration = meta.repairGeneration;
        this.state = 'ok';
        this.repairPending = false;
        this.corruptReason = null;
        await chmodDbFiles(this.paths).catch(() => undefined);
        await this.syncGenerationMirror();
      } catch (error) {
        try { db?.close(); } catch { /* ignore */ }
        throw error instanceof BarrierError
          ? error
          : new BarrierError('barrier_corrupt', error?.message ?? 'barrier DB 校验失败');
      }
    }, {
      ownerToken: `barrier_validate_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard', timeoutMs: 3000, pollMs: 10,
    });
  }

  async writeGenerationMirror(_generation, _repairGeneration) {
    // P1：镜像写入必须与迁移/重建共享串行域，且始终以磁盘 DB 当前 generation 为权威，
    // 旧 runtime 不得用陈旧内存值覆盖新 mirror。
    await this.#withMutationGuard(async () => {
      await this.#assertFence();
      const current = await this.#readDbGenerationAuthoritative();
      this.barrierDbId = current.barrierDbId;
      this.barrierGeneration = current.barrierGeneration;
      this.repairGeneration = current.repairGeneration;
      await this.#writeMirrorSnapshot(current);
    });
  }

  async syncGenerationMirror() {
    if (!this.isHealthy()) return;
    await this.#withMutationGuard(async () => {
      await this.#assertFence();
      const current = await this.#readDbGenerationAuthoritative();
      this.barrierDbId = current.barrierDbId;
      this.barrierGeneration = current.barrierGeneration;
      this.repairGeneration = current.repairGeneration;
      await this.#writeMirrorSnapshot(current);
    });
  }

  async readGenerationMirror() {
    const raw = await readJsonSafe(this.paths.generationPath, null);
    if (!isObject(raw)) return { barrierDbId: null, barrierGeneration: -1, repairGeneration: -1, missing: true };
    return {
      barrierDbId: raw.barrierDbId ?? null,
      barrierGeneration: typeof raw.barrierGeneration === 'number' ? raw.barrierGeneration : -1,
      repairGeneration: typeof raw.repairGeneration === 'number' ? raw.repairGeneration : -1,
      missing: false,
    };
  }

  async dbSizes() {
    let logicalBytes = 0;
    let pageCount = 0;
    let pageSize = 0;
    if (this.db) {
      try {
        pageCount = Number(this.db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
        pageSize = Number(this.db.prepare('PRAGMA page_size').get()?.page_size ?? 0);
        logicalBytes = pageCount * pageSize;
      } catch {
        logicalBytes = 0;
      }
    } else {
      try {
        logicalBytes = (await stat(this.paths.dbPath)).size;
      } catch {
        logicalBytes = 0;
      }
    }
    let walBytes = 0;
    try { walBytes = (await stat(this.paths.walPath)).size; } catch { walBytes = 0; }
    let physicalBytes = 0;
    try { physicalBytes = (await stat(this.paths.dbPath)).size; } catch { physicalBytes = 0; }
    physicalBytes += walBytes;
    return { logicalBytes, walBytes, physicalBytes, pageCount, pageSize };
  }

  async maybeCheckpoint(beforeWrite = true) {
    if (!this.isHealthy()) return;
    const sizes = await this.dbSizes();
    const threshold = Math.min(
      BARRIER_WAL_CHECKPOINT_THRESHOLD_BYTES,
      Math.max(1, Math.floor(sizes.logicalBytes * 0.5)),
    );
    if (sizes.walBytes >= threshold || sizes.logicalBytes > BARRIER_LOGICAL_LIMIT_BYTES) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        await chmodDbFiles(this.paths).catch(() => undefined);
        this.checkpointState = 'ok';
        const after = await this.dbSizes();
        if (after.logicalBytes > BARRIER_LOGICAL_LIMIT_BYTES
          || after.logicalBytes + after.walBytes > BARRIER_PHYSICAL_HARD_BYTES) {
          this.warnings.add('barrier_db_full');
          throw new BarrierError('barrier_db_full', 'barrier DB 超过容量硬保护');
        }
      } catch (error) {
        if (error instanceof BarrierError) throw error;
        this.checkpointState = 'failed';
        this.warnings.add('barrier_db_checkpoint_failed');
        if (beforeWrite) {
          const after = await this.dbSizes().catch(() => sizes);
          if (after.logicalBytes + after.walBytes > BARRIER_PHYSICAL_HARD_BYTES) {
            throw new BarrierError('barrier_db_full', 'WAL checkpoint 失败且物理容量超限');
          }
        }
      }
    }
    if (sizes.logicalBytes > BARRIER_LOGICAL_LIMIT_BYTES
      || sizes.logicalBytes >= BARRIER_LOGICAL_LIMIT_BYTES * 0.8) {
      this.warnings.add(sizes.logicalBytes > BARRIER_LOGICAL_LIMIT_BYTES ? 'barrier_db_full' : 'barrier_db_near_limit');
    }
  }

  async #assertFence() {
    const assertFence = barrierFenceStorage.getStore();
    if (typeof assertFence === 'function') {
      await assertFence();
      return;
    }
    if (this.requireFence && !this.starting) {
      throw new BarrierError('maintenance_fence_failed', '破坏性操作缺少 current-worker fence context', true);
    }
  }

  async #withMutationGuard(fn, options = {}) {
    if (barrierMutationGuardStorage.getStore() === this.dataDir) return fn();
    let guard;
    try {
      guard = await acquireSafeLock(this.paths.migrateGuardPath, {
        ownerToken: options.ownerToken ?? `barrier_mut_${randomBytes(8).toString('hex')}`,
        kind: options.kind ?? 'barrier-migrate-guard',
        now: this.now(),
        timeoutMs: options.timeoutMs ?? 2_000,
        pollMs: options.pollMs ?? 10,
      });
    } catch (error) {
      if (error instanceof SafeLockBusyError || error?.code === 'SAFE_LOCK_BUSY') {
        throw new BarrierError('maintenance_guard_busy', 'barrier mutation/migration guard busy', true);
      }
      throw error;
    }
    try {
      return await barrierMutationGuardStorage.run(this.dataDir, fn);
    } finally {
      await guard.release().catch(() => false);
    }
  }

  async #writeMirrorSnapshot({ barrierDbId, barrierGeneration, repairGeneration }) {
    await this.#assertFence();
    const existing = await readJsonSafe(this.paths.generationPath, null);
    if (existing
      && existing.barrierDbId === barrierDbId
      && existing.barrierGeneration === barrierGeneration
      && existing.repairGeneration === repairGeneration) {
      return;
    }
    const mirror = {
      version: 1,
      barrierDbId,
      barrierGeneration,
      repairGeneration,
      updatedAt: this.now(),
    };
    const path = this.paths.generationPath;
    await ensurePrivateDir(dirname(path));
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
    try {
      await this.#assertFence();
      const handle = await open(tmp, 'w', 0o600);
      try {
        await handle.writeFile(JSON.stringify(mirror), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(tmp, 0o600).catch(() => undefined);
      await this.#assertFence();
      await rename(tmp, path);
      await chmod(path, 0o600).catch(() => undefined);
      await fsyncDir(dirname(path));
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async #readDbGenerationAuthoritative() {
    let db;
    try {
      db = new this.DbClass(this.paths.dbPath, { readOnly: true });
      const barrierDbId = schemaMeta(db, 'barrier_db_id');
      const barrierGeneration = Number(schemaMeta(db, 'barrier_generation'));
      const repairGeneration = Number(schemaMeta(db, 'repair_generation'));
      if (typeof barrierDbId !== 'string' || !/^bdi_[0-9a-f]{64}$/.test(barrierDbId)
        || !Number.isInteger(barrierGeneration) || barrierGeneration < 0
        || !Number.isInteger(repairGeneration) || repairGeneration < 0) {
        throw new BarrierError('barrier_corrupt', 'barrier generation 字段损坏', false);
      }
      return { barrierDbId, barrierGeneration, repairGeneration };
    } catch (error) {
      if (error instanceof BarrierError) throw error;
      throw new BarrierError('barrier_corrupt', 'barrier generation 权威读取失败', false);
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  async commitMutation(fn) {
    this.ensureHealthy();
    return await this.#withMutationGuard(async () => {
      await this.maybeCheckpoint();
      const db = this.db;
      let generationIncrement = 0;
      const bump = () => { generationIncrement += 1; };
      let committed = false;
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(db, bump);
        // 以 DB 内当前 generation 为 CAS 基准，避免旧 runtime 用陈旧内存 generation 回退提交。
        const storedGeneration = Number(schemaMeta(db, 'barrier_generation'));
        const previousGeneration = Number.isInteger(storedGeneration)
          ? storedGeneration : this.barrierGeneration;
        const nextGeneration = previousGeneration + generationIncrement;
        if (generationIncrement > 0) {
          setSchemaMeta(db, 'barrier_generation', String(nextGeneration));
          // P2：migration journal committed 行 barrier_generation 对齐本次提交后的真实 generation。
          db.prepare(
            `UPDATE active_migration_journal
             SET barrier_generation = ?
             WHERE state = 'committed' AND barrier_generation > ? AND barrier_generation <= ?`,
          ).run(nextGeneration, previousGeneration, nextGeneration);
        }
        setSchemaMeta(db, 'updated_at', String(this.now()));
        await this.#assertFence();
        db.exec('COMMIT');
        committed = true;
        this.barrierGeneration = nextGeneration;
        // C1：post-COMMIT 派生文件写入前逐操作复核 fence（fence 丢失不写陈旧镜像，DB 仍为权威）。
        await this.#assertFence();
        await this.#writeMirrorSnapshot({
          barrierDbId: this.barrierDbId,
          barrierGeneration: this.barrierGeneration,
          repairGeneration: this.repairGeneration,
        });
        await chmodDbFiles(this.paths).catch(() => undefined);
        return result;
      } catch (error) {
        if (!committed) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        } else if (error && typeof error === 'object') {
          try { error.barrierCommitted = true; } catch { /* ignore */ }
        }
        throw error;
      }
    });
  }

  rowToHold(row) {
    if (!row) return null;
    return {
      scopeHash: row.scope_hash,
      oldRequestId: row.old_request_id,
      holdToken: row.hold_token,
      state: row.state,
      outcome: row.outcome,
      evidenceIds: parseJsonArray(row.evidence_ids_json, []),
      evidenceHashes: parseJsonArray(row.evidence_hashes_json, []),
      evidenceHash: row.evidence_hash,
      phase: row.phase,
      reintentKey: row.reintent_key ?? null,
      oldLineageRootId: row.old_lineage_root_id ?? null,
      ownerToken: row.owner_token,
      workerEpoch: row.worker_epoch,
      workerPid: row.worker_pid,
      workerStartTime: row.worker_start_time,
      workerTokenHash: row.worker_token_hash,
      workerSession: row.worker_session,
      attempt: row.attempt,
      latestAttempt: row.latest_attempt,
      lastProofNonceDigest: row.last_proof_nonce_digest ?? null,
      lastProofAt: row.last_proof_at ?? null,
      latestConsumedAttempt: row.latest_consumed_attempt ?? null,
      latestConsumedNonceDigest: row.latest_consumed_nonce_digest ?? null,
      latestConsumedAt: row.latest_consumed_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      orphanSince: row.orphan_since ?? null,
      revokedAt: row.revoked_at ?? null,
      releasedAt: row.released_at ?? null,
      releaseReason: row.release_reason ?? null,
      releaseEvidence: row.release_evidence_json ? parseJsonArray(row.release_evidence_json, null) ?? safeJson(row.release_evidence_json) : null,
      reintentOpId: row.reintent_op_id ?? null,
      releaseEligible: row.release_eligible === 1,
      raw: row,
    };
  }

  async findActiveHold({ scopeHash, oldRequestId }) {
    if (!this.isHealthy()) throw new BarrierError('barrier_corrupt', this.corruptReason ?? 'barrier_corrupt');
    if (this.memoryHolds.size > 0) {
      for (const hold of this.memoryHolds.values()) {
        if (hold.state === 'active' || hold.state === 'in_progress' || hold.state === 'supersedes') {
          if ((scopeHash && hold.scopeHash === scopeHash) || (oldRequestId && hold.oldRequestId === oldRequestId)) {
            return hold;
          }
        }
      }
    }
    if (scopeHash) {
      const row = this.db.prepare(
        `SELECT * FROM settlement_holds
         WHERE scope_hash = ? AND state IN ('active','in_progress','supersedes') AND revoked_at IS NULL
         ORDER BY updated_at DESC LIMIT 1`,
      ).get(scopeHash);
      if (row) return this.rowToHold(row);
    }
    if (oldRequestId) {
      const row = this.db.prepare(
        `SELECT * FROM settlement_holds
         WHERE old_request_id = ? AND state IN ('active','in_progress','supersedes') AND revoked_at IS NULL
         ORDER BY updated_at DESC LIMIT 1`,
      ).get(oldRequestId);
      if (row) return this.rowToHold(row);
    }
    return null;
  }

  async getHoldByToken({ scopeHash, holdToken, attempt }) {
    this.ensureHealthy();
    const row = attempt !== undefined
      ? this.db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
        .get(scopeHash, holdToken, attempt)
      : this.db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? ORDER BY attempt DESC LIMIT 1')
        .get(scopeHash, holdToken);
    return this.rowToHold(row);
  }

  async installHold(input) {
    const now = input.now ?? this.now();
    if (!this.isHealthy()) throw new BarrierError('barrier_corrupt', this.corruptReason ?? 'barrier_corrupt');
    await this.#assertFence();
    try {
      const result = await this.commitMutation((db, bump) => {
        const activeCount = Number(db.prepare(
          `SELECT COUNT(*) AS n FROM settlement_holds
           WHERE state IN ('active','in_progress','supersedes') AND revoked_at IS NULL`,
        ).get()?.n ?? 0);
        const existing = db.prepare(
          `SELECT * FROM settlement_holds
           WHERE scope_hash = ? AND state IN ('active','in_progress','supersedes') AND revoked_at IS NULL
           ORDER BY updated_at DESC LIMIT 1`,
        ).get(input.scopeHash);
        const nextOutcome = input.outcome ?? 'pending';
        const nextEvidenceIds = JSON.stringify(input.evidenceIds ?? []);
        const nextEvidenceHashes = JSON.stringify(input.evidenceHashes ?? []);
        const nextEvidenceHash = input.evidenceHash ?? '';
        const nextPhase = input.phase ?? 'reconciling';
        if (existing && existing.hold_token === input.holdToken && existing.attempt === input.attempt) {
          const changed = existing.old_request_id !== input.oldRequestId
            || existing.state !== (input.state ?? 'active')
            || existing.outcome !== nextOutcome
            || existing.evidence_ids_json !== nextEvidenceIds
            || existing.evidence_hashes_json !== nextEvidenceHashes
            || existing.evidence_hash !== nextEvidenceHash
            || existing.phase !== nextPhase
            || (existing.reintent_key ?? null) !== (input.reintentKey ?? null)
            || (existing.old_lineage_root_id ?? null) !== (input.oldLineageRootId ?? null)
            || existing.owner_token !== input.ownerToken
            || existing.worker_epoch !== input.workerEpoch
            || existing.worker_pid !== input.workerPid
            || Math.abs(existing.worker_start_time - input.workerStartTime) > 5000
            || existing.worker_token_hash !== input.workerTokenHash
            || existing.worker_session !== input.workerSession;
          if (changed) {
            db.prepare(
              `UPDATE settlement_holds
               SET old_request_id = ?, state = ?, outcome = ?, evidence_ids_json = ?, evidence_hashes_json = ?,
                   evidence_hash = ?, phase = ?, reintent_key = ?, old_lineage_root_id = ?,
                   owner_token = ?, worker_epoch = ?, worker_pid = ?, worker_start_time = ?,
                   worker_token_hash = ?, worker_session = ?, updated_at = ?, expires_at = MAX(expires_at, ?),
                   orphan_since = ?
               WHERE scope_hash = ? AND hold_token = ? AND attempt = ?`,
            ).run(
              input.oldRequestId, input.state ?? 'active', nextOutcome, nextEvidenceIds, nextEvidenceHashes,
              nextEvidenceHash, nextPhase, input.reintentKey ?? null, input.oldLineageRootId ?? null,
              input.ownerToken, input.workerEpoch, input.workerPid, input.workerStartTime,
              input.workerTokenHash, input.workerSession, now, input.expiresAt ?? now + 300_000,
              input.orphanSince ?? now, input.scopeHash, input.holdToken, input.attempt,
            );
            bump();
          }
          const row = db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
            .get(input.scopeHash, input.holdToken, input.attempt);
          return { duplicate: !changed, row: this.rowToHold(row) };
        }
        if (existing && input.allowReplace !== true) {
          throw new BarrierError('stale_settlement_hold', '同 scope 已存在 active barrier', false);
        }
        if (activeCount + (existing ? 0 : 1) > BARRIER_ACTIVE_HOLD_LIMIT) {
          throw new BarrierError('idempotency_authority_unavailable', 'active barrier 行达上限', true);
        }
        let preservedCreatedAt = now;
        if (existing) {
          preservedCreatedAt = existing.hold_token === input.holdToken ? existing.created_at : now;
          db.prepare('DELETE FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
            .run(existing.scope_hash, existing.hold_token, existing.attempt);
        }
        db.prepare(
          `INSERT INTO settlement_holds(
            scope_hash, old_request_id, hold_token, state, outcome,
            evidence_ids_json, evidence_hashes_json, evidence_hash, phase,
            reintent_key, old_lineage_root_id,
            owner_token, worker_epoch, worker_pid, worker_start_time, worker_token_hash, worker_session,
            attempt, latest_attempt, created_at, updated_at, expires_at, orphan_since
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          input.scopeHash,
          input.oldRequestId,
          input.holdToken,
          input.state ?? 'active',
          nextOutcome,
          nextEvidenceIds,
          nextEvidenceHashes,
          nextEvidenceHash,
          nextPhase,
          input.reintentKey ?? null,
          input.oldLineageRootId ?? null,
          input.ownerToken,
          input.workerEpoch,
          input.workerPid,
          input.workerStartTime,
          input.workerTokenHash,
          input.workerSession,
          input.attempt,
          input.attempt,
          preservedCreatedAt,
          now,
          input.expiresAt ?? now + 300_000,
          input.orphanSince ?? now,
        );
        bump();
        const row = db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
          .get(input.scopeHash, input.holdToken, input.attempt);
        return { duplicate: false, row: this.rowToHold(row) };
      });
      return result;
    } catch (error) {
      if (error instanceof BarrierError && error.code === 'stale_settlement_hold') throw error;
      // 持久化失败：先装 memory-only fail-closed barrier，再 503 retryable。
      if (!(error instanceof BarrierError && error.code === 'barrier_corrupt')) {
        const hold = {
          scopeHash: input.scopeHash,
          oldRequestId: input.oldRequestId,
          holdToken: input.holdToken,
          state: 'active',
          outcome: input.outcome ?? 'pending',
          evidenceIds: input.evidenceIds ?? [],
          evidenceHashes: input.evidenceHashes ?? [],
          evidenceHash: input.evidenceHash ?? '',
          phase: input.phase ?? 'reconciling',
          reintentKey: input.reintentKey ?? null,
          oldLineageRootId: input.oldLineageRootId ?? null,
          ownerToken: input.ownerToken,
          workerEpoch: input.workerEpoch,
          workerPid: input.workerPid,
          workerStartTime: input.workerStartTime,
          workerTokenHash: input.workerTokenHash,
          workerSession: input.workerSession,
          attempt: input.attempt,
          memoryOnly: true,
        };
        this.memoryOnly = true;
        this.memoryHolds.set(`${input.scopeHash}:${input.holdToken}:${input.attempt}`, hold);
        throw new BarrierError('idempotency_authority_unavailable', 'barrier 持久化失败，已安装 memory-only fail-closed barrier', true);
      }
      throw error;
    }
  }

  signProof(proofKey, fields) {
    const body = {
      v: 1,
      holdToken: fields.holdToken,
      scopeHash: fields.scopeHash,
      oldRequestId: fields.oldRequestId,
      ...(fields.oldLineageRootId ? { oldLineageRootId: fields.oldLineageRootId } : {}),
      ...(fields.reintentKey ? { reintentKey: fields.reintentKey } : {}),
      workerEpoch: fields.workerEpoch,
      workerPid: fields.workerPid,
      workerStartTime: fields.workerStartTime,
      workerSession: fields.workerSession,
      workerTokenHash: fields.workerTokenHash,
      attempt: fields.attempt,
      outcome: fields.outcome,
      evidenceHash: fields.evidenceHash,
      leaseUntil: fields.leaseUntil,
      expiresAt: fields.expiresAt,
      nonce: fields.nonce,
      issuedAt: fields.issuedAt,
    };
    return { ...body, proofMac: signBarrierProof(body, proofKey) };
  }

  async confirmRenew(input) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    const hold = await this.getHoldByToken({
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
    });
    if (!hold || hold.state === 'released' || hold.revokedAt !== null) {
      return { ok: true, result: { valid: false, reason: 'stale_settlement_hold' } };
    }
    if (hold.oldRequestId !== input.oldRequestId
      || hold.ownerToken !== input.ownerToken
      || hold.workerEpoch !== input.epoch
      || hold.workerPid !== input.workerPid
      || hold.workerStartTime !== input.workerStartTime
      || hold.workerSession !== input.workerSession
      || hold.workerTokenHash !== input.workerTokenHash
      || hold.workerTokenHash !== input.currentWorkerTokenHash) {
      return { ok: true, result: { valid: false, reason: 'stale_settlement_hold' } };
    }
    const lock = input.lockRecord;
    if (!lock || lock.ownerToken !== hold.ownerToken || lock.epoch !== hold.workerEpoch
      || lock.sessionId !== hold.workerSession || lock.pid !== hold.workerPid
      || Math.abs(lock.processStartTime - hold.workerStartTime) > 5000
      || lock.workerTokenHash !== hold.workerTokenHash
      || lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)
      || !(now < lock.leaseUntil)) {
      return { ok: true, result: { valid: false, reason: 'maintenance_fence_failed' } };
    }
    if (input.phase && hold.phase !== input.phase) {
      return { ok: true, result: { valid: false, reason: 'stale_settlement_hold' } };
    }
    if (hold.outcome === 'pending' || hold.outcome === null) {
      return { ok: true, result: { valid: false, reason: 'evidence_pending' } };
    }
    await this.reconcileProofConsumption({ now });
    const nonce = input.nonce ?? randomBytes(16).toString('hex');
    const issuedAt = now;
    const expiresAt = Math.min(issuedAt + PROOF_TTL_MS_MAX, lock.leaseUntil);
    const nonceDigest = sha256Hex(nonce);
    await this.commitMutation((db, bump) => {
      const row = db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
        .get(input.scopeHash, input.holdToken, hold.attempt);
      if (!row || row.state === 'released' || row.revoked_at !== null) {
        throw new BarrierError('stale_settlement_hold', 'barrier 行已变化');
      }
      db.prepare(
        `UPDATE settlement_holds
         SET latest_attempt = ?, last_proof_nonce_digest = ?, last_proof_at = ?, updated_at = ?,
             expires_at = MAX(expires_at, ?), orphan_since = COALESCE(?, orphan_since)
         WHERE scope_hash = ? AND hold_token = ? AND attempt = ?`,
      ).run(
        hold.attempt,
        nonceDigest,
        issuedAt,
        now,
        now + 60_000,
        now,
        input.scopeHash,
        input.holdToken,
        hold.attempt,
      );
      bump();
    });
    const expiresAtProof = Math.min(expiresAt, lock.leaseUntil);
    const proof = this.signProof(input.proofKey, {
      holdToken: hold.holdToken,
      scopeHash: hold.scopeHash,
      oldRequestId: hold.oldRequestId,
      oldLineageRootId: hold.oldLineageRootId ?? undefined,
      reintentKey: hold.reintentKey ?? undefined,
      workerEpoch: hold.workerEpoch,
      workerPid: hold.workerPid,
      workerStartTime: hold.workerStartTime,
      workerSession: hold.workerSession,
      workerTokenHash: hold.workerTokenHash,
      attempt: hold.attempt,
      outcome: hold.outcome,
      evidenceHash: hold.evidenceHash,
      leaseUntil: lock.leaseUntil,
      expiresAt: expiresAtProof,
      nonce,
      issuedAt,
    });
    return {
      ok: true,
      result: {
        valid: true,
        proof,
        outcome: hold.outcome,
        evidenceIds: hold.evidenceIds,
        evidenceHashes: hold.evidenceHashes,
        evidenceHash: hold.evidenceHash,
        workerEpoch: hold.workerEpoch,
        leaseUntil: lock.leaseUntil,
        expiresAt: expiresAtProof,
        attempt: hold.attempt,
      },
    };
  }

  async adopt(input) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    let hold = await this.getHoldByToken({
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
    });
    if (!hold || hold.state === 'released' || hold.revokedAt !== null) {
      // 崩溃恢复：此前 adopt 已递增 attempt 但调用方仍持旧 attempt/审计快照时，允许按同 holdToken
      // 解析到最新 active 行并继续重绑。
      const latest = await this.getHoldByToken({
        scopeHash: input.scopeHash,
        holdToken: input.holdToken,
      });
      if (latest && latest.state !== 'released' && latest.revokedAt === null) {
        hold = latest;
      } else {
        throw new BarrierError('barrier_corrupt', 'adopt 目标 barrier 行缺失');
      }
    }
    const oldAlive = hold.ownerToken === input.ownerToken
      && hold.workerEpoch === input.epoch
      && hold.workerSession === input.workerSession
      && hold.workerTokenHash === input.workerTokenHash;
    if (!oldAlive) {
      const oldPidDead = !pidAlive(hold.workerPid)
        || (() => {
          const start = processStartTimeOf(hold.workerPid);
          return start !== null && Math.abs(start - hold.workerStartTime) > 5000;
        })();
      const supersededEpoch = input.epoch > hold.workerEpoch;
      const graceExpired = typeof hold.orphanSince === 'number' && hold.orphanSince + (input.graceMs ?? 30_000) <= now;
      if (!oldPidDead && !supersededEpoch && !graceExpired) {
        throw new BarrierError('stale_generation', '旧 authorization 仍有效，拒绝并发 adopt');
      }
    }
    const lock = input.lockRecord;
    if (!lock || lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)
      || !(now < lock.leaseUntil)
      || lock.ownerToken !== input.ownerToken || lock.epoch !== input.epoch
      || lock.sessionId !== input.workerSession || lock.pid !== input.workerPid
      || Math.abs(lock.processStartTime - input.workerStartTime) > 5000
      || lock.workerTokenHash !== input.workerTokenHash
      || input.workerTokenHash !== input.currentWorkerTokenHash) {
      throw new BarrierError('maintenance_fence_failed', 'adopt fence/session 无效');
    }
    if (hold.outcome === 'pending') return { ok: true, result: { valid: false, reason: 'evidence_pending' } };
    await this.reconcileProofConsumption({ now });
    const attempt = oldAlive ? hold.attempt : hold.attempt + 1;
    const nonce = input.nonce ?? randomBytes(16).toString('hex');
    const issuedAt = now;
    const expiresAt = Math.min(issuedAt + PROOF_TTL_MS_MAX, lock.leaseUntil);
    await this.commitMutation((db, bump) => {
      const row = db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
        .get(input.scopeHash, input.holdToken, hold.attempt);
      if (!row) throw new BarrierError('stale_settlement_hold', 'adopt 行缺失');
      if (oldAlive) {
        db.prepare(
          `UPDATE settlement_holds
           SET owner_token=?, worker_epoch=?, worker_pid=?, worker_start_time=?, worker_token_hash=?,
               worker_session=?, latest_attempt=?, last_proof_nonce_digest=?, last_proof_at=?,
               orphan_since=?, updated_at=?, expires_at=MAX(expires_at, ?)
           WHERE scope_hash=? AND hold_token=? AND attempt=?`,
        ).run(
          input.ownerToken, input.epoch, input.workerPid, input.workerStartTime,
          input.workerTokenHash, input.workerSession, attempt, sha256Hex(nonce), issuedAt,
          now, now, now + 60_000, input.scopeHash, input.holdToken, hold.attempt,
        );
      } else {
        db.prepare('DELETE FROM settlement_holds WHERE scope_hash=? AND hold_token=? AND attempt=?')
          .run(input.scopeHash, input.holdToken, hold.attempt);
        db.prepare(
          `INSERT INTO settlement_holds(
            scope_hash, old_request_id, hold_token, state, outcome,
            evidence_ids_json, evidence_hashes_json, evidence_hash, phase,
            reintent_key, old_lineage_root_id,
            owner_token, worker_epoch, worker_pid, worker_start_time, worker_token_hash, worker_session,
            attempt, latest_attempt, last_proof_nonce_digest, last_proof_at,
            created_at, updated_at, expires_at, orphan_since, reintent_op_id, release_eligible
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          row.scope_hash, row.old_request_id, row.hold_token, row.state, row.outcome,
          row.evidence_ids_json, row.evidence_hashes_json, row.evidence_hash, row.phase,
          row.reintent_key, row.old_lineage_root_id,
          input.ownerToken, input.epoch, input.workerPid, input.workerStartTime,
          input.workerTokenHash, input.workerSession, attempt, attempt, sha256Hex(nonce), issuedAt,
          row.created_at, now, Math.max(row.expires_at, now + 60_000), now,
          row.reintent_op_id ?? null, row.release_eligible ?? 0,
        );
      }
      bump();
    });
    const refreshed = await this.getHoldByToken({ scopeHash: input.scopeHash, holdToken: input.holdToken, attempt });
    const proof = this.signProof(input.proofKey, {
      holdToken: refreshed.holdToken,
      scopeHash: refreshed.scopeHash,
      oldRequestId: refreshed.oldRequestId,
      oldLineageRootId: refreshed.oldLineageRootId ?? undefined,
      reintentKey: refreshed.reintentKey ?? undefined,
      workerEpoch: refreshed.workerEpoch,
      workerPid: refreshed.workerPid,
      workerStartTime: refreshed.workerStartTime,
      workerSession: refreshed.workerSession,
      workerTokenHash: refreshed.workerTokenHash,
      attempt: refreshed.attempt,
      outcome: refreshed.outcome,
      evidenceHash: refreshed.evidenceHash,
      leaseUntil: lock.leaseUntil,
      expiresAt,
      nonce,
      issuedAt,
    });
    return {
      ok: true,
      result: {
        valid: true,
        proof,
        attempt: refreshed.attempt,
        workerEpoch: refreshed.workerEpoch,
        holdToken: refreshed.holdToken,
        outcome: refreshed.outcome,
        evidenceIds: refreshed.evidenceIds,
        evidenceHashes: refreshed.evidenceHashes,
        evidenceHash: refreshed.evidenceHash,
        leaseUntil: lock.leaseUntil,
        expiresAt,
      },
    };
  }

  async updateHoldPhase(input) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    await this.commitMutation((db, bump) => {
      const row = db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
        .get(input.scopeHash, input.holdToken, input.attempt);
      if (!row) throw new BarrierError('stale_settlement_hold', 'barrier 行缺失');
      if (row.state === 'released' || row.revoked_at !== null) {
        throw new BarrierError('stale_settlement_hold', 'barrier 行已释放');
      }
      db.prepare(
        `UPDATE settlement_holds
         SET outcome = COALESCE(?, outcome), evidence_hash = COALESCE(?, evidence_hash),
             evidence_ids_json = COALESCE(?, evidence_ids_json),
             evidence_hashes_json = COALESCE(?, evidence_hashes_json),
             phase = COALESCE(?, phase), reintent_key = COALESCE(?, reintent_key),
             old_lineage_root_id = COALESCE(?, old_lineage_root_id),
             reintent_op_id = COALESCE(?, reintent_op_id),
             release_eligible = CASE WHEN ? IS NOT NULL THEN ? ELSE release_eligible END,
             updated_at = ?
         WHERE scope_hash = ? AND hold_token = ? AND attempt = ?`,
      ).run(
        input.outcome ?? null,
        input.evidenceHash ?? null,
        input.evidenceIds !== undefined ? JSON.stringify(input.evidenceIds) : null,
        input.evidenceHashes !== undefined ? JSON.stringify(input.evidenceHashes) : null,
        input.phase ?? null,
        input.reintentKey ?? null,
        input.oldLineageRootId ?? null,
        input.reintentOpId ?? null,
        input.reintentOpId ?? null,
        input.releaseEligible === undefined ? 1 : input.releaseEligible ? 1 : 0,
        now,
        input.scopeHash,
        input.holdToken,
        input.attempt,
      );
      bump();
    });
    return this.getHoldByToken({ scopeHash: input.scopeHash, holdToken: input.holdToken, attempt: input.attempt });
  }

  async recordProofConsumption(audit, now = this.now()) {
    this.ensureHealthy();
    await this.#assertFence();
    const nonceDigest = audit.nonceDigest ?? sha256Hex(audit.nonce);
    let allLayer;
    try { allLayer = await scanAllProofNonceBindings(this.dataDir); } catch (error) {
      if (error instanceof ProofProtocolError) throw new BarrierError(error.code, error.message, false);
      throw error;
    }
    const layerEntry = allLayer.get(nonceDigest);
    if (layerEntry && (layerEntry.scopeHash !== audit.scopeHash
      || layerEntry.holdToken !== audit.holdToken || layerEntry.attempt !== audit.attempt)) {
      throw new BarrierError('proof_consumption_corrupt', 'nonceDigest 跨层绑定冲突');
    }
    const existing = this.db.prepare('SELECT * FROM proof_nonce_digest WHERE nonce_digest = ?').get(nonceDigest);
    if (existing) {
      const active = this.db.prepare('SELECT * FROM proof_consumption_active WHERE nonce_digest = ?').get(nonceDigest);
      const history = this.db.prepare('SELECT * FROM proof_consumption_history WHERE nonce_digest = ?').get(nonceDigest);
      const row = active || history;
      const sameBinding = row
        && row.scope_hash === audit.scopeHash
        && row.hold_token === audit.holdToken
        && row.attempt === audit.attempt;
      if (!sameBinding) throw new BarrierError('proof_consumption_corrupt', 'nonceDigest 全局冲突');
      const sameRecord = row.outcome === audit.outcome
        && row.evidence_hash === audit.evidenceHash
        && row.proof_mac === audit.proofMac
        && row.audit_digest === audit.auditDigest
        && row.location_area === (audit.location?.area ?? 'active')
        && row.location_item_id === (audit.location?.itemId ?? audit.itemId ?? '');
      if (!sameRecord) throw new BarrierError('proof_consumption_corrupt', 'proof-consumption duplicate 字段不一致');
      return { duplicate: true };
    }
    if (layerEntry) {
      throw new BarrierError('proof_consumption_corrupt', 'nonceDigest 已存在于历史/压缩/折叠层，拒绝重用', false);
    }
    // 动态 tier：匹配当前 hold 的 issued/latest_consumed 指针为 active，其余 history。
    const holdRow = this.db.prepare(
      `SELECT * FROM settlement_holds
       WHERE scope_hash = ? AND hold_token = ? AND attempt = ?
       ORDER BY attempt DESC LIMIT 1`,
    ).get(audit.scopeHash, audit.holdToken, audit.attempt);
    const barrierActive = holdRow
      && ['active', 'in_progress', 'supersedes'].includes(holdRow.state)
      && holdRow.revoked_at === null;
    const matchesConsumed = barrierActive
      && holdRow.latest_consumed_nonce_digest === nonceDigest;
    const matchesIssued = barrierActive
      && holdRow.last_proof_nonce_digest === nonceDigest;
    const tier = matchesConsumed || matchesIssued ? 'active' : 'history';
    await this.commitMutation((db, bump) => {
      const activeCount = Number(db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_active').get()?.n ?? 0);
      const historyCount = Number(db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_history').get()?.n ?? 0);
      if (tier === 'active' && activeCount >= BARRIER_PROOF_ACTIVE_LIMIT) {
        throw new BarrierError('proof_consumption_capacity_exceeded', 'active proof consumption 达上限', true);
      }
      if (tier === 'history' && historyCount >= BARRIER_PROOF_HISTORY_LIMIT) {
        throw new BarrierError('proof_consumption_capacity_exceeded', 'history proof consumption 达上限', true);
      }
      if (activeCount + historyCount + 1 > BARRIER_PROOF_NONCE_LIMIT) {
        throw new BarrierError('proof_consumption_capacity_exceeded', 'proof nonce digest 热表达上限', true);
      }
      const table = tier === 'active' ? 'proof_consumption_active' : 'proof_consumption_history';
      db.prepare(
        `INSERT INTO ${table}(
          scope_hash, hold_token, attempt, nonce_digest, outcome, evidence_hash,
          proof_mac, issued_at, expires_at, consumed_at, audit_digest, location_area, location_item_id
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        audit.scopeHash, audit.holdToken, audit.attempt, nonceDigest, audit.outcome,
        audit.evidenceHash, audit.proofMac, audit.issuedAt, audit.expiresAt,
        audit.consumedAt ?? now, audit.auditDigest, audit.location?.area ?? 'active', audit.location?.itemId ?? audit.itemId ?? '',
      );
      db.prepare(
        'INSERT INTO proof_nonce_digest(nonce_digest, namespace, scope_hash, hold_token, attempt, created_at) VALUES (?,?,?,?,?,?)',
      ).run(nonceDigest, tier, audit.scopeHash, audit.holdToken, audit.attempt, now);
      if (holdRow && matchesConsumed) {
        db.prepare(
          'UPDATE settlement_holds SET latest_consumed_attempt=?, latest_consumed_nonce_digest=?, latest_consumed_at=?, updated_at=? WHERE scope_hash=? AND hold_token=? AND attempt=?',
        ).run(audit.attempt, nonceDigest, now, now, audit.scopeHash, audit.holdToken, audit.attempt);
      } else if (holdRow && matchesIssued) {
        db.prepare(
          'UPDATE settlement_holds SET latest_consumed_attempt=?, latest_consumed_nonce_digest=?, latest_consumed_at=?, updated_at=? WHERE scope_hash=? AND hold_token=? AND attempt=?',
        ).run(audit.attempt, nonceDigest, now, now, audit.scopeHash, audit.holdToken, audit.attempt);
      }
      bump();
      return { duplicate: false };
    });
    return { duplicate: false };
  }

  async #scanProofFiles() {
    try {
      return await scanProofConsumptionFiles(this.dataDir);
    } catch (error) {
      if (error instanceof ProofProtocolError) {
        throw new BarrierError(error.code, error.message, false);
      }
      throw error;
    }
  }

  #reconcileRelPath(path) {
    return relative(this.paths.reconcileDir, path).split(sep).join('/');
  }

  #reconcilePathHash(path) {
    return sha256Hex(this.#reconcileRelPath(path));
  }

  #migrationJournalEntry({ sourcePath, targetPath, record, targetNamespace, segmentSeq }) {
    const entry = {
      sourceActivePathHash: this.#reconcilePathHash(sourcePath),
      sourceFileHash: record.fileHash,
      scopeHash: record.scopeHash,
      holdToken: record.holdToken,
      attempt: record.attempt,
      nonceDigest: record.nonceDigest,
      targetNamespace,
    };
    if (targetPath) {
      entry.targetPathHash = this.#reconcilePathHash(targetPath);
      entry.targetFileHash = record.targetFileHash ?? record.fileHash;
    }
    if (segmentSeq !== undefined) entry.segmentSeq = segmentSeq;
    return entry;
  }

  #validateMigrationJournalEntries(entries) {
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > 4) {
      throw new BarrierError('proof_consumption_corrupt', 'active_migration_journal entries 数量非法');
    }
    const allowedKeys = new Set([
      'sourceActivePathHash', 'sourceFileHash', 'scopeHash', 'holdToken', 'attempt',
      'nonceDigest', 'targetNamespace', 'targetPathHash', 'targetFileHash', 'segmentSeq',
    ]);
    for (const e of entries) {
      if (!isObject(e)) {
        throw new BarrierError('proof_consumption_corrupt', 'active_migration_journal entry 非法');
      }
      // P1-A：严格白名单键，拒绝 legacy fromPath/toPath 等任意路径字段。
      if (Object.keys(e).some((key) => !allowedKeys.has(key))) {
        throw new BarrierError('proof_consumption_corrupt', 'active_migration_journal entry 含非法键');
      }
      if (!/^[0-9a-f]{64}$/.test(String(e.sourceActivePathHash ?? ''))
        || !/^[0-9a-f]{64}$/.test(String(e.sourceFileHash ?? ''))
        || !/^[0-9a-f]{64}$/.test(String(e.scopeHash ?? ''))
        || typeof e.holdToken !== 'string' || !Number.isInteger(e.attempt)
        || !/^[0-9a-f]{64}$/.test(String(e.nonceDigest ?? ''))
        || (e.targetNamespace !== 'active' && e.targetNamespace !== 'history' && e.targetNamespace !== 'spill')
        || (e.targetPathHash !== undefined && !/^[0-9a-f]{64}$/.test(String(e.targetPathHash)))
        || (e.targetFileHash !== undefined && !/^[0-9a-f]{64}$/.test(String(e.targetFileHash)))
        || (e.segmentSeq !== undefined
          && (!Number.isInteger(e.segmentSeq) || e.segmentSeq < 1 || e.segmentSeq > 99_999_999))) {
        throw new BarrierError('proof_consumption_corrupt', 'active_migration_journal entry 非法');
      }
    }
    const text = JSON.stringify(entries);
    if (Buffer.byteLength(text, 'utf8') > 2048) {
      throw new BarrierError('proof_consumption_corrupt', 'active_migration_journal row 超过 2KiB');
    }
  }

  async #insertMigrationJournalRows(plans, now) {
    const ids = [];
    await this.commitMutation((db) => {
      for (const plan of plans) {
        this.#validateMigrationJournalEntries(plan.entries);
        const result = db.prepare(
          `INSERT INTO active_migration_journal(
            hold_token, scope_hash, attempt, barrier_generation, target_namespace,
            prepared_files_json, state, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?)`,
        ).run(
          plan.holdToken, plan.scopeHash, plan.attempt, this.barrierGeneration + 1,
          plan.targetNamespace, JSON.stringify(plan.entries), 'prepared', now, now,
        );
        ids.push(Number(result.lastInsertRowid));
      }
    });
    return ids;
  }

  async #deleteMigrationJournalRows(ids) {
    if (!ids.length) return;
    await this.commitMutation((db) => {
      for (const id of ids) db.prepare('DELETE FROM active_migration_journal WHERE id = ?').run(id);
    });
  }

  async #cleanupPathsStrict(paths) {
    for (const path of paths) {
      await this.#assertFence();
      try {
        await rm(path, { force: true });
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw new BarrierError('proof_consumption_corrupt', 'migration target cleanup 失败', true);
        }
      }
    }
  }

  /**
   * P1-2：统一 strict rollback。只清理本次未提交迁移写入的 target 副本并删除对应 prepared/committed journal 行。
   * fence 失效时仍须回收自己刚写的未提交副本（否则 active/history 同 nonceDigest 会永久 corrupt）；
   * 若任一 target 删除失败则保留 journal 供恢复，绝不删除唯一恢复记录。
   */
  async #rollbackMigrationArtifacts(paths = [], journalIds = []) {
    let allRemoved = true;
    for (const path of [...paths].reverse()) {
      try {
        await rm(path, { force: true });
      } catch {
        allRemoved = false;
      }
    }
    if (!allRemoved || !journalIds.length || !this.db) return allRemoved;
    try {
      for (const id of journalIds) {
        this.db.prepare('DELETE FROM active_migration_journal WHERE id = ?').run(id);
      }
      return true;
    } catch {
      return false;
    }
  }

  async #findJournalFilePath(pathHash) {
    if (!pathHash) return null;
    const dirs = [
      this.paths.proofActiveDir,
      this.paths.proofHistoryDir,
      this.paths.proofSpillDir,
      join(this.paths.proofSpillDir, '.prepared'),
    ];
    for (const dir of dirs) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw new BarrierError('proof_consumption_corrupt', 'migration journal 文件查找 readdir 失败', true);
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const path = join(dir, entry.name);
        if (this.#reconcilePathHash(path) === pathHash) return path;
      }
    }
    return null;
  }

  async #recoverActiveMigrationJournal() {
    if (!this.db) return;
    const rows = this.db.prepare('SELECT * FROM active_migration_journal').all();
    if (!rows.length) return;
    // 所有文件操作前先完整解析/校验全部 journal 行，malformed 行 fail-closed 且零删除/写入。
    const validatedRows = rows.map((row) => {
      let entries;
      try {
        entries = JSON.parse(row.prepared_files_json ?? '[]');
      } catch {
        throw new BarrierError('proof_consumption_corrupt', 'active_migration_journal entries 损坏', false);
      }
      this.#validateMigrationJournalEntries(entries);
      return { row, entries };
    });
    for (const { row, entries } of validatedRows) {
      await this.#assertFence();
      for (const e of entries) {
        // 仅通过 canonical 目录内 pathHash 查找恢复路径；不再使用任何 legacy 绝对路径字段。
        if (row.state === 'prepared') {
          const targetPath = await this.#findJournalFilePath(e.targetPathHash);
          const sourcePath = await this.#findJournalFilePath(e.sourceActivePathHash);
          if (targetPath) {
            let targetBytes = null;
            try {
              targetBytes = await readFile(targetPath);
            } catch (error) {
              if (error?.code !== 'ENOENT') {
                throw new BarrierError('proof_consumption_corrupt', 'migration prepared target 读取失败', true);
              }
            }
            if (targetBytes && e.sourceFileHash && rawSha256(targetBytes) === e.sourceFileHash && sourcePath) {
              const sourceExists = await fileExists(sourcePath);
              if (!sourceExists) {
                await this.#assertFence();
                await writePrivateTextDurable(sourcePath, targetBytes.toString('utf8')).catch(() => {
                  throw new BarrierError('proof_consumption_corrupt', 'migration source 恢复失败', true);
                });
              }
            }
            if (targetPath !== sourcePath) {
              try {
                await this.#assertFence();
                await rm(targetPath, { force: true });
              } catch (error) {
                if (error?.code !== 'ENOENT') {
                  throw new BarrierError('proof_consumption_corrupt', 'migration prepared target 清理失败', true);
                }
              }
            }
          }
        } else if (row.state === 'committed') {
          const sourcePath = await this.#findJournalFilePath(e.sourceActivePathHash);
          if (sourcePath) {
            try {
              await this.#assertFence();
              await rm(sourcePath, { force: true });
            } catch (error) {
              if (error?.code !== 'ENOENT') {
                throw new BarrierError('proof_consumption_corrupt', 'migration committed source 清理失败', true);
              }
            }
          }
        }
      }
      this.db.prepare('DELETE FROM active_migration_journal WHERE id = ?').run(row.id);
    }
  }

  async #nextSpillSegmentSeq() {
    const dirs = [this.paths.proofSpillDir, join(this.paths.proofSpillDir, '.aborted'), join(this.paths.proofSpillDir, '.prepared')];
    let max = 0;
    for (const dir of dirs) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = /^(\d{8})(?:\.|$)/.exec(entry.name);
        if (match) max = Math.max(max, Number(match[1]));
      }
    }
    const foundLedger = await this.readFoldedLedger();
    const ledger = foundLedger?.ledger ?? null;
    if (ledger) {
      for (const ref of [...(ledger.lastFoldCommit?.sourceSegments ?? []), ...(ledger.lastFoldCommit?.replacementSegments ?? []),
        ...(ledger.lastRefreshCommit?.sourceSegments ?? []), ...(ledger.lastRefreshCommit?.replacementSegments ?? [])]) {
        if (typeof ref.segmentSeq === 'number') max = Math.max(max, ref.segmentSeq);
      }
      for (const ring of ledger.foldCommitRing ?? []) {
        if (typeof ring.foldSeq === 'number') void ring.foldSeq;
      }
    }
    return max + 1;
  }

  async #spillQuota() {
    const entries = await readdir(this.paths.proofSpillDir, { withFileTypes: true }).catch(() => []);
    let files = 0;
    let bytes = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      files += 1;
      try { bytes += (await stat(join(this.paths.proofSpillDir, entry.name))).size; } catch { /* ignore */ }
    }
    return { files, bytes };
  }

  async #planSpillSegments(entries, startSeq, foldedWatermark = null) {
    if (!Array.isArray(entries)) throw new BarrierError('validation_error', 'spill entries 必须是数组');
    const chunks = [];
    let current = [];
    let currentBytes = 0;
    for (const entry of entries) {
      const normalized = {
        nonceDigest: entry.nonceDigest,
        attempt: entry.attempt,
        outcome: entry.outcome,
        evidenceHash: entry.evidenceHash,
        auditDigest: entry.auditDigest,
        consumedAt: entry.consumedAt,
        scopeHash: entry.scopeHash,
        holdToken: entry.holdToken,
      };
      if (!/^[0-9a-f]{64}$/.test(normalized.nonceDigest) || !/^[0-9a-f]{64}$/.test(normalized.scopeHash)
        || !/^[0-9a-f]{64}$/.test(normalized.evidenceHash) || !/^[0-9a-f]{64}$/.test(normalized.auditDigest)
        || typeof normalized.holdToken !== 'string' || !Number.isInteger(normalized.attempt)
        || !Number.isFinite(normalized.consumedAt)) {
        throw new BarrierError('validation_error', 'spill entry 字段非法');
      }
      const size = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
      if (current.length >= PROOF_SPILL_MAX_ENTRIES || currentBytes + size > PROOF_SPILL_MAX_BYTES - 4096) {
        if (current.length === 0) throw new BarrierError('proof_compaction_invalid', 'spill entry 超过段大小上限');
        chunks.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(normalized);
      currentBytes += size;
    }
    if (current.length) chunks.push(current);
    const planned = [];
    const refs = [];
    let seq = startSeq;
    for (const chunk of chunks) {
      const fileName = `${String(seq).padStart(8, '0')}.json`;
      const sealed = sealSpillRecord({
        version: 1,
        kind: 'proof_digest_spill',
        segmentSeq: seq,
        barrierDbId: this.barrierDbId,
        entries: chunk,
        foldedWatermark,
      });
      if (sealed.byteLength > PROOF_SPILL_MAX_BYTES) {
        throw new BarrierError('proof_compaction_invalid', 'spill 段超过 256KiB');
      }
      const path = join(this.paths.proofSpillDir, fileName);
      const rawBytes = Buffer.from(JSON.stringify(sealed), 'utf8');
      const fileHash = rawSha256(rawBytes);
      const ref = {
        segmentSeq: seq,
        segmentFileNameHash: sha256Hex(fileName),
        segmentFileHash: fileHash,
        byteLength: sealed.byteLength,
        entryCount: chunk.length,
        entriesDigest: spillEntriesDigest(chunk),
        fileName,
      };
      planned.push({
        seq, fileName, sealed, entries: chunk, path, fileHash,
        byteLength: sealed.byteLength, physicalBytes: rawBytes.length, ref,
      });
      refs.push(ref);
      seq += 1;
    }
    return { planned, refs };
  }

  async appendSpillEntries(entries, options = {}) {
    this.ensureHealthy();
    await this.#assertFence();
    if (!Array.isArray(entries)) throw new BarrierError('validation_error', 'spill entries 必须是数组');
    if (entries.length === 0) return [];
    const quota = await this.#spillQuota();
    if (quota.files + 1 > PROOF_SPILL_LIMIT_SEGMENTS || quota.bytes > PROOF_SPILL_LIMIT_BYTES) {
      throw new BarrierError('proof_compaction_history_overflow', 'spill 配额已满', true);
    }
    const { planned, refs } = await this.#planSpillSegments(entries, await this.#nextSpillSegmentSeq(), options.foldedWatermark ?? null);
    const plannedBytes = planned.reduce((sum, item) => sum + (item.physicalBytes ?? item.sealed.byteLength), 0);
    if (quota.files + planned.length > PROOF_SPILL_LIMIT_SEGMENTS
      || quota.bytes + plannedBytes > PROOF_SPILL_LIMIT_BYTES) {
      throw new BarrierError('proof_compaction_history_overflow', 'spill 配额已满', true);
    }
    await ensurePrivateDir(this.paths.proofSpillDir);
    for (const p of planned) {
      await this.#assertFence();
      await writeJsonDurable(p.path, p.sealed);
      await chmod(p.path, 0o600).catch(() => undefined);
    }
    return refs;
  }

  async readFoldedLedger() {
    const ledgerPath = join(this.paths.proofFoldedDir, 'ledger.json');
    try {
      const raw = await readFile(ledgerPath, 'utf8');
      const parsed = JSON.parse(raw);
      validateFoldedLedger(parsed);
      return { ledger: parsed, rawHash: rawSha256(Buffer.from(raw, 'utf8')), path: ledgerPath };
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      if (error instanceof ProofProtocolError) throw new BarrierError(error.code, error.message, false);
      throw new BarrierError('proof_consumption_corrupt', 'folded ledger 读取失败', false);
    }
  }

  async #writeFoldedLedger(ledger) {
    const ledgerPath = join(this.paths.proofFoldedDir, 'ledger.json');
    await ensurePrivateDir(this.paths.proofFoldedDir);
    const sealed = sealFoldedLedger(ledger);
    validateFoldedLedger(sealed);
    await this.#assertFence();
    await writeJsonDurable(ledgerPath, sealed);
    await chmod(ledgerPath, 0o600).catch(() => undefined);
    return sealed;
  }

  async #readFoldedBuckets() {
    const dir = join(this.paths.proofFoldedDir, 'buckets');
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const buckets = new Map();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const match = /^bucket-(\d{3})\.json$/.exec(entry.name);
      if (!match) continue;
      const bucketId = Number(match[1]);
      const raw = await readFile(join(dir, entry.name), 'utf8');
      const parsed = JSON.parse(raw);
      validateFoldedBucket(parsed, bucketId);
      buckets.set(bucketId, { bucket: parsed, rawHash: rawSha256(Buffer.from(raw, 'utf8')) });
    }
    return buckets;
  }

  async #scanProofFilesWithMoves(files) {
    // files: array from scan after FS moves; verify row/table consistency inside tx.
    return files;
  }

  #rowForFile(file, cleanupState = 'normal') {
    const r = file.record;
    return {
      scope_hash: r.scopeHash,
      hold_token: r.holdToken,
      attempt: r.attempt,
      nonce_digest: r.nonceDigest,
      outcome: r.outcome,
      evidence_hash: r.evidenceHash,
      proof_mac: r.proofMac,
      issued_at: r.issuedAt,
      expires_at: r.expiresAt,
      consumed_at: r.consumedAt,
      cleanup_state: cleanupState,
      audit_digest: r.auditDigest,
      location_area: r.location.area,
      location_item_id: r.location.itemId,
    };
  }

  #insertProofRow(db, table, row) {
    db.prepare(
      `INSERT INTO ${table}(
        scope_hash, hold_token, attempt, nonce_digest, outcome, evidence_hash,
        proof_mac, issued_at, expires_at, consumed_at, cleanup_state, cleanup_id, cleanup_manifest_hash,
        audit_digest, location_area, location_item_id
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.scope_hash, row.hold_token, row.attempt, row.nonce_digest, row.outcome,
      row.evidence_hash, row.proof_mac, row.issued_at, row.expires_at, row.consumed_at,
      row.cleanup_state ?? 'normal', row.cleanup_id ?? null, row.cleanup_manifest_hash ?? null,
      row.audit_digest, row.location_area, row.location_item_id,
    );
  }

  #proofRowMatches(row, expected) {
    for (const field of ['scope_hash', 'hold_token', 'attempt', 'nonce_digest', 'outcome',
      'evidence_hash', 'proof_mac', 'issued_at', 'expires_at', 'consumed_at', 'audit_digest',
      'location_area', 'location_item_id']) {
      if (row[field] !== expected[field]) return false;
    }
    return true;
  }

  async reconcileProofConsumption(options = {}) {
    this.ensureHealthy();
    await this.#assertFence();
    // P2：多步迁移文件写入/DB commit 统一进入 barrier mutation guard 串行域（重入安全）。
    return await this.#withMutationGuard(
      () => this.#reconcileProofConsumptionImpl(options),
      {
        ownerToken: `barrier_reconcile_${randomBytes(8).toString('hex')}`,
        kind: 'barrier-migrate-guard',
        timeoutMs: 3000,
        pollMs: 10,
      },
    );
  }

  async #reconcileProofConsumptionImpl(options = {}) {
    const now = options.now ?? this.now();
    // P1-2：同实例 release/confirm 失败后若有遗留 prepared/committed migration journal，先严格自愈再扫描，
    // 避免 active/history 同 nonceDigest 让当前实例永久证明消费损坏。
    await this.#recoverActiveMigrationJournal();
    await this.recoverFoldJournal();
    // P2：abort/expire 提交后 coordinator 恢复前崩溃：quarantine 中的源文件由 barrier 在 fenced 恢复内还原。
    await this.#restoreAbortedCleanupQuarantine();
    await this.#expireStaleCleanupPlans(now);
    try { await scanAllProofNonceBindings(this.dataDir); } catch (error) {
      if (error instanceof ProofProtocolError) throw new BarrierError(error.code, error.message, false);
      throw error;
    }
    const rawFiles = await this.#scanProofFiles();
    const activeFiles = rawFiles.filter((f) => f.tier === 'active');
    const historyFiles = rawFiles.filter((f) => f.tier === 'history');
    let activeBytes = activeFiles.reduce((s, f) => s + f.fileSize, 0);
    let historyBytes = historyFiles.reduce((s, f) => s + f.fileSize, 0);
    const holdsRows = this.db.prepare('SELECT * FROM settlement_holds').all();
    const holdMap = new Map();
    for (const row of holdsRows) {
      const key = `${row.scope_hash}\u0000${row.hold_token}`;
      const prev = holdMap.get(key);
      if (!prev || row.attempt > prev.attempt) holdMap.set(key, row);
    }
    const consumedMap = new Map();
    for (const f of rawFiles) {
      const key = `${f.record.scopeHash}\u0000${f.record.holdToken}`;
      const prev = consumedMap.get(key);
      if (!prev || f.record.consumedAt > prev.consumedAt
        || (f.record.consumedAt === prev.consumedAt && f.record.attempt > prev.attempt)) {
        consumedMap.set(key, {
          attempt: f.record.attempt,
          nonceDigest: f.record.nonceDigest,
          consumedAt: f.record.consumedAt,
        });
      }
    }
    const plannedMoves = [];
    const plannedSpills = [];
    const remainingActive = { files: activeFiles.length, bytes: activeBytes };
    const remainingHistory = { files: historyFiles.length, bytes: historyBytes };
    for (const f of rawFiles) {
      const key = `${f.record.scopeHash}\u0000${f.record.holdToken}`;
      const hold = holdMap.get(key);
      const activePred = hold && ['active', 'in_progress', 'supersedes'].includes(hold.state) && hold.revoked_at === null;
      const derived = consumedMap.get(key);
      const matchesConsumed = activePred && derived && derived.attempt === f.record.attempt
        && derived.nonceDigest === f.record.nonceDigest;
      const matchesIssued = activePred && hold.latest_attempt === f.record.attempt
        && hold.last_proof_nonce_digest === f.record.nonceDigest;
      const expectedTier = activePred && (matchesConsumed || matchesIssued) ? 'active' : 'history';
      if (f.tier === expectedTier) continue;
      if (expectedTier === 'history') {
        if (remainingHistory.files + 1 <= 2000 && remainingHistory.bytes + f.fileSize <= 4 * 1024 * 1024) {
          plannedMoves.push({ file: f, from: f.tier, to: 'history' });
          remainingActive.files -= 1;
          remainingActive.bytes -= f.fileSize;
          remainingHistory.files += 1;
          remainingHistory.bytes += f.fileSize;
        } else {
          plannedSpills.push(f);
          remainingActive.files -= 1;
          remainingActive.bytes -= f.fileSize;
        }
      } else {
        if (remainingActive.files + 1 <= 4000 && remainingActive.bytes + f.fileSize <= 4 * 1024 * 1024) {
          plannedMoves.push({ file: f, from: f.tier, to: 'active' });
          remainingHistory.files -= 1;
          remainingHistory.bytes -= f.fileSize;
          remainingActive.files += 1;
          remainingActive.bytes += f.fileSize;
        }
      }
    }
    // P1-2：文件迁移/溢出全部先写 active_migration_journal(prepared)，再写目标副本；
    // DB 事务提交(表移动 + journal committed)后才删除 active 源文件，崩溃可确定性前滚/回滚。
    let nextSpillSeq = await this.#nextSpillSegmentSeq();
    const spillPlans = [];
    for (const f of plannedSpills) {
      const entries = [{
        nonceDigest: f.record.nonceDigest,
        attempt: f.record.attempt,
        outcome: f.record.outcome,
        evidenceHash: f.record.evidenceHash,
        auditDigest: f.record.auditDigest,
        consumedAt: f.record.consumedAt,
        scopeHash: f.record.scopeHash,
        holdToken: f.record.holdToken,
      }];
      const { planned, refs } = await this.#planSpillSegments(entries, nextSpillSeq, null);
      nextSpillSeq += planned.length;
      spillPlans.push({ source: f, sourcePath: join(this.paths.proofActiveDir, f.fileName), planned, refs });
    }
    const moveOps = plannedMoves.map((move) => ({
      move,
      source: join(move.from === 'active' ? this.paths.proofActiveDir : this.paths.proofHistoryDir, move.file.fileName),
      target: join(move.to === 'active' ? this.paths.proofActiveDir : this.paths.proofHistoryDir, move.file.fileName),
    }));
    const journalPlans = [];
    for (const op of moveOps) {
      const rec = op.move.file.record;
      const targetNamespace = op.move.to === 'active' ? 'active' : 'history';
      journalPlans.push({
        holdToken: rec.holdToken,
        scopeHash: rec.scopeHash,
        attempt: rec.attempt,
        targetNamespace,
        entries: [this.#migrationJournalEntry({
          sourcePath: op.source,
          targetPath: op.target,
          record: {
            scopeHash: rec.scopeHash,
            holdToken: rec.holdToken,
            attempt: rec.attempt,
            nonceDigest: rec.nonceDigest,
            fileHash: op.move.file.fileHash,
            targetFileHash: op.move.file.fileHash,
          },
          targetNamespace,
        })],
      });
    }
    for (const plan of spillPlans) {
      const rec = plan.source.record;
      journalPlans.push({
        holdToken: rec.holdToken,
        scopeHash: rec.scopeHash,
        attempt: rec.attempt,
        targetNamespace: 'spill',
        entries: plan.planned.map((p) => this.#migrationJournalEntry({
          sourcePath: plan.sourcePath,
          targetPath: p.path,
          record: {
            scopeHash: rec.scopeHash,
            holdToken: rec.holdToken,
            attempt: rec.attempt,
            nonceDigest: rec.nonceDigest,
            fileHash: plan.source.fileHash,
            targetFileHash: p.fileHash,
          },
          targetNamespace: 'spill',
          segmentSeq: p.seq,
        })),
      });
    }
    if (spillPlans.length > 0) {
      const quota = await this.#spillQuota();
      const plannedSegments = spillPlans.reduce((sum, plan) => sum + plan.planned.length, 0);
      const plannedBytes = spillPlans.reduce((sum, plan) => sum
        + plan.planned.reduce((inner, item) => inner + (item.physicalBytes ?? item.sealed.byteLength), 0), 0);
      if (quota.files + plannedSegments > PROOF_SPILL_LIMIT_SEGMENTS
        || quota.bytes + plannedBytes > PROOF_SPILL_LIMIT_BYTES) {
        throw new BarrierError('proof_compaction_history_overflow', 'spill 配额已满（迁移计划包含 incoming bytes）', true);
      }
    }
    const rawNonceSet = new Set(rawFiles.map((f) => f.record.nonceDigest));
    const preAuthorizedMissing = await this.#collectAuthorizedMissingCleanupRows([
      ...this.db.prepare('SELECT * FROM proof_consumption_active').all(),
      ...this.db.prepare('SELECT * FROM proof_consumption_history').all(),
    ], rawNonceSet);
    let journalIds = [];
    const writtenTargets = [];
    let committed = false;
    try {
      if (journalPlans.length > 0) {
        journalIds = await this.#insertMigrationJournalRows(journalPlans, now);
      }
      for (const op of moveOps) {
        const bytes = await readFile(op.source);
        if (rawSha256(bytes) !== op.move.file.fileHash || bytes.length !== op.move.file.fileSize) {
          throw new BarrierError('proof_consumption_corrupt', 'proof 迁移源文件 hash/size 不一致');
        }
        await ensurePrivateDir(op.move.to === 'active' ? this.paths.proofActiveDir : this.paths.proofHistoryDir);
        await this.#assertFence();
        await writePrivateTextDurable(op.target, bytes.toString('utf8'));
        await chmod(op.target, 0o600).catch(() => undefined);
        writtenTargets.push(op.target);
      }
      for (const plan of spillPlans) {
        await ensurePrivateDir(this.paths.proofSpillDir);
        for (const p of plan.planned) {
          await this.#assertFence();
          await writeJsonDurable(p.path, p.sealed);
          await chmod(p.path, 0o600).catch(() => undefined);
          writtenTargets.push(p.path);
        }
      }
      await this.#fault('after-proof-targets-written');
      const movedFromKeys = new Set(plannedMoves.map((move) => move.file.keyHash));
      const spilledKeys2 = new Set(plannedSpills.map((file) => file.keyHash));
      const filesAfter = [];
      for (const f of rawFiles) {
        if (movedFromKeys.has(f.keyHash) || spilledKeys2.has(f.keyHash)) continue;
        filesAfter.push(f);
      }
      for (const move of plannedMoves) {
        filesAfter.push({
          ...move.file,
          tier: move.to,
          filePath: join(move.to === 'active' ? this.paths.proofActiveDir : this.paths.proofHistoryDir, move.file.fileName),
        });
      }
      await this.commitMutation((db, bump) => {
        // Apply moves/spills to tables first.
        for (const move of plannedMoves) {
          const f = move.file;
          const row = db.prepare('SELECT * FROM proof_consumption_active WHERE nonce_digest = ?').get(f.record.nonceDigest);
          const hrow = db.prepare('SELECT * FROM proof_consumption_history WHERE nonce_digest = ?').get(f.record.nonceDigest);
          const sourceRow = move.from === 'active' ? row : hrow;
          const targetTable = move.to === 'active' ? 'proof_consumption_active' : 'proof_consumption_history';
          const targetExists = move.to === 'active' ? row : hrow;
          if (targetExists) {
            throw new BarrierError('proof_consumption_corrupt', 'proof-consumption 目标层级行冲突');
          }
          if (sourceRow) {
            const sourceTable = move.from === 'active' ? 'proof_consumption_active' : 'proof_consumption_history';
            db.prepare(`DELETE FROM ${sourceTable} WHERE nonce_digest = ?`).run(f.record.nonceDigest);
            this.#insertProofRow(db, targetTable, {
              ...sourceRow,
              cleanup_state: sourceRow.cleanup_state ?? 'normal',
            });
            const nonceRow = db.prepare('SELECT * FROM proof_nonce_digest WHERE nonce_digest = ?').get(f.record.nonceDigest);
            if (!nonceRow) throw new BarrierError('proof_consumption_corrupt', 'proof-consumption nonce index 缺失');
            db.prepare('UPDATE proof_nonce_digest SET namespace = ? WHERE nonce_digest = ?')
              .run(move.to, f.record.nonceDigest);
            bump();
          }
        }
        for (const f of plannedSpills) {
          db.prepare('DELETE FROM proof_consumption_active WHERE nonce_digest = ?').run(f.record.nonceDigest);
          db.prepare('DELETE FROM proof_nonce_digest WHERE nonce_digest = ?').run(f.record.nonceDigest);
          bump();
        }
        // Validate tables against filesAfter; insert missing hot rows / nonce rows.
        const activeRows = new Map(db.prepare('SELECT * FROM proof_consumption_active').all().map((r) => [r.nonce_digest, r]));
        const historyRows = new Map(db.prepare('SELECT * FROM proof_consumption_history').all().map((r) => [r.nonce_digest, r]));
        const nonceRows = new Map(db.prepare('SELECT * FROM proof_nonce_digest').all().map((r) => [r.nonce_digest, r]));
        const fileNonceSet = new Set();
        for (const f of filesAfter) {
          const rec = f.record;
          fileNonceSet.add(rec.nonceDigest);
          const tableName = f.tier === 'active' ? 'proof_consumption_active' : 'proof_consumption_history';
          const targetMap = f.tier === 'active' ? activeRows : historyRows;
          const otherMap = f.tier === 'active' ? historyRows : activeRows;
          const expected = this.#rowForFile(f);
          const existing = targetMap.get(rec.nonceDigest);
          if (existing) {
            if (!this.#proofRowMatches(existing, expected)) {
              throw new BarrierError('proof_consumption_corrupt', 'proof-consumption 表行与文件不一致');
            }
          } else {
            if (otherMap.has(rec.nonceDigest)) {
              throw new BarrierError('proof_consumption_corrupt', 'proof-consumption 表行层级与文件不一致');
            }
            this.#insertProofRow(db, tableName, expected);
            targetMap.set(rec.nonceDigest, expected);
            bump();
          }
          const nonceRow = nonceRows.get(rec.nonceDigest);
          if (nonceRow) {
            if (nonceRow.namespace !== f.tier || nonceRow.scope_hash !== rec.scopeHash
              || nonceRow.hold_token !== rec.holdToken || nonceRow.attempt !== rec.attempt) {
              throw new BarrierError('proof_consumption_corrupt', 'proof_nonce_digest 与文件不一致');
            }
          } else {
            db.prepare('INSERT INTO proof_nonce_digest(nonce_digest, namespace, scope_hash, hold_token, attempt, created_at) VALUES (?,?,?,?,?,?)')
              .run(rec.nonceDigest, f.tier, rec.scopeHash, rec.holdToken, rec.attempt, now);
            nonceRows.set(rec.nonceDigest, {
              nonce_digest: rec.nonceDigest, namespace: f.tier, scope_hash: rec.scopeHash,
              hold_token: rec.holdToken, attempt: rec.attempt,
            });
            bump();
          }
        }
        const authorizedMissing = preAuthorizedMissing;
        for (const [nonceDigest] of activeRows) {
          if (!fileNonceSet.has(nonceDigest) && !authorizedMissing.has(nonceDigest)) {
            throw new BarrierError('proof_consumption_corrupt', 'proof_consumption_active 行缺少对应文件');
          }
        }
        for (const [nonceDigest] of historyRows) {
          if (!fileNonceSet.has(nonceDigest) && !authorizedMissing.has(nonceDigest)) {
            throw new BarrierError('proof_consumption_corrupt', 'proof_consumption_history 行缺少对应文件');
          }
        }
        for (const [nonceDigest] of nonceRows) {
          if (!fileNonceSet.has(nonceDigest) && !authorizedMissing.has(nonceDigest)) {
            throw new BarrierError('proof_consumption_corrupt', 'proof_nonce_digest 行缺少对应热文件');
          }
        }
        if (activeRows.size > BARRIER_PROOF_ACTIVE_LIMIT || historyRows.size > BARRIER_PROOF_HISTORY_LIMIT
          || nonceRows.size > BARRIER_PROOF_NONCE_LIMIT) {
          throw new BarrierError('proof_consumption_capacity_exceeded', 'proof-consumption 热表超过容量上限', true);
        }
        // Update latest_consumed pointers from durable files.
        for (const [key, derived] of consumedMap) {
          const [scopeHash, holdToken] = key.split('\u0000');
          const hold = holdMap.get(key);
          if (!hold) continue;
          if (hold.latest_consumed_attempt !== derived.attempt
            || hold.latest_consumed_nonce_digest !== derived.nonceDigest
            || hold.latest_consumed_at !== derived.consumedAt) {
            db.prepare(
              `UPDATE settlement_holds
               SET latest_consumed_attempt = ?, latest_consumed_nonce_digest = ?, latest_consumed_at = ?, updated_at = ?
               WHERE scope_hash = ? AND hold_token = ? AND attempt = ?`,
            ).run(derived.attempt, derived.nonceDigest, derived.consumedAt, now, scopeHash, holdToken, hold.attempt);
            bump();
          }
        }
        for (const id of journalIds) {
          db.prepare("UPDATE active_migration_journal SET state = 'committed', updated_at = ? WHERE id = ?").run(now, id);
        }
        if (journalIds.length > 0) bump();
      });
      committed = true;
      await this.#fault('after-proof-db-commit');
      for (const op of moveOps) {
        await this.#assertFence();
        await rm(op.source, { force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') throw new BarrierError('proof_consumption_corrupt', 'proof 迁移源清理失败', true);
        });
        await fsyncDir(op.move.from === 'active' ? this.paths.proofActiveDir : this.paths.proofHistoryDir);
      }
      for (const plan of spillPlans) {
        await this.#assertFence();
        await rm(plan.sourcePath, { force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') throw new BarrierError('proof_consumption_corrupt', 'proof 迁移源清理失败', true);
        });
        await fsyncDir(this.paths.proofActiveDir);
      }
      await this.#fault('after-proof-source-removed');
      await this.#deleteMigrationJournalRows(journalIds);
      return { ok: true, files: filesAfter, moved: plannedMoves.length, spilled: plannedSpills.length };
    } catch (error) {
      if (!committed) {
        await this.#rollbackMigrationArtifacts([...writtenTargets], journalIds);
      }
      if (error instanceof BarrierError) throw error;
      if (error instanceof ProofProtocolError) throw new BarrierError(error.code, error.message, false);
      throw error;
    }
  }

  async #prepareReleaseProofMigration(hold, now) {
    const files = await this.#scanProofFiles();
    const activeHoldFiles = files.filter((f) => f.tier === 'active'
      && f.record.scopeHash === hold.scopeHash && f.record.holdToken === hold.holdToken);
    if (activeHoldFiles.length === 0) return { action: 'none', files: [] };
    const historyFiles = files.filter((f) => f.tier === 'history');
    const historyBytes = historyFiles.reduce((s, f) => s + f.fileSize, 0);
    const activeBytes = activeHoldFiles.reduce((s, f) => s + f.fileSize, 0);
    const historyRowCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_history').get()?.n ?? 0);
    const targetHistory = historyFiles.length + activeHoldFiles.length <= 2000
      && historyBytes + activeBytes <= 4 * 1024 * 1024
      && historyRowCount + activeHoldFiles.length <= BARRIER_PROOF_HISTORY_LIMIT;
    if (targetHistory) {
      const journalFiles = activeHoldFiles.map((f) => ({
        keyHash: f.keyHash,
        fileName: f.fileName,
        fromPath: join(this.paths.proofActiveDir, f.fileName),
        toPath: join(this.paths.proofHistoryDir, f.fileName),
        fileHash: f.fileHash,
        fileSize: f.fileSize,
        nonceDigest: f.record.nonceDigest,
      }));
      const plans = activeHoldFiles.map((f) => ({
        holdToken: hold.holdToken,
        scopeHash: hold.scopeHash,
        attempt: hold.attempt,
        targetNamespace: 'history',
        entries: [this.#migrationJournalEntry({
          sourcePath: join(this.paths.proofActiveDir, f.fileName),
          targetPath: join(this.paths.proofHistoryDir, f.fileName),
          record: {
            scopeHash: hold.scopeHash,
            holdToken: hold.holdToken,
            attempt: hold.attempt,
            nonceDigest: f.record.nonceDigest,
            fileHash: f.fileHash,
            targetFileHash: f.fileHash,
          },
          targetNamespace: 'history',
        })],
      }));
      const journalIds = await this.#insertMigrationJournalRows(plans, now);
      const copies = [];
      try {
        await ensurePrivateDir(this.paths.proofHistoryDir);
        for (const jf of journalFiles) {
          const bytes = await readFile(jf.fromPath);
          if (rawSha256(bytes) !== jf.fileHash) {
            throw new BarrierError('proof_consumption_corrupt', 'release 迁移期间文件 hash 变化');
          }
          await this.#assertFence();
          await writePrivateTextDurable(jf.toPath, bytes.toString('utf8'));
          await chmod(jf.toPath, 0o600).catch(() => undefined);
          copies.push(jf);
        }
      } catch (error) {
        await this.#rollbackMigrationArtifacts(copies.map((copy) => copy.toPath), journalIds);
        throw error;
      }
      return { action: 'history', files: activeHoldFiles, journalIds, journalFiles };
    }
    // spill target：逐 active 文件预生成 spill 段，journal prepared 先记录源+目标 hash，再写目标段。
    let nextSeq = await this.#nextSpillSegmentSeq();
    const plannedSources = [];
    const plans = [];
    for (const f of activeHoldFiles) {
      const entries = [{
        nonceDigest: f.record.nonceDigest,
        attempt: f.record.attempt,
        outcome: f.record.outcome,
        evidenceHash: f.record.evidenceHash,
        auditDigest: f.record.auditDigest,
        consumedAt: f.record.consumedAt,
        scopeHash: f.record.scopeHash,
        holdToken: f.record.holdToken,
      }];
      const { planned, refs } = await this.#planSpillSegments(entries, nextSeq, null);
      nextSeq += planned.length;
      const sourcePath = join(this.paths.proofActiveDir, f.fileName);
      plans.push({
        holdToken: hold.holdToken,
        scopeHash: hold.scopeHash,
        attempt: hold.attempt,
        targetNamespace: 'spill',
        entries: planned.map((p) => this.#migrationJournalEntry({
          sourcePath,
          targetPath: p.path,
          record: {
            scopeHash: hold.scopeHash,
            holdToken: hold.holdToken,
            attempt: hold.attempt,
            nonceDigest: f.record.nonceDigest,
            fileHash: f.fileHash,
            targetFileHash: p.fileHash,
          },
          targetNamespace: 'spill',
          segmentSeq: p.seq,
        })),
      });
      plannedSources.push({
        keyHash: f.keyHash,
        fileName: f.fileName,
        fromPath: sourcePath,
        fileHash: f.fileHash,
        fileSize: f.fileSize,
        nonceDigest: f.record.nonceDigest,
        planned,
        refs,
      });
    }
    const quota = await this.#spillQuota();
    const plannedSegments = plannedSources.reduce((sum, source) => sum + source.planned.length, 0);
    const plannedBytes = plannedSources.reduce((sum, source) => sum
      + source.planned.reduce((inner, item) => inner + (item.physicalBytes ?? item.sealed.byteLength), 0), 0);
    if (quota.files + plannedSegments > PROOF_SPILL_LIMIT_SEGMENTS
      || quota.bytes + plannedBytes > PROOF_SPILL_LIMIT_BYTES) {
      throw new BarrierError('proof_compaction_history_overflow', 'release spill 配额已满（含 incoming bytes）', true);
    }
    const journalIds = await this.#insertMigrationJournalRows(plans, now);
    const spillRefs = [];
    const spillTargets = [];
    try {
      await ensurePrivateDir(this.paths.proofSpillDir);
      for (const source of plannedSources) {
        for (const p of source.planned) {
          await this.#assertFence();
          await writeJsonDurable(p.path, p.sealed);
          await chmod(p.path, 0o600).catch(() => undefined);
          spillTargets.push(p.path);
          spillRefs.push(p.ref);
        }
      }
      await this.#fault('after-release-targets-written');
    } catch (error) {
      await this.#rollbackMigrationArtifacts(spillTargets, journalIds);
      throw error;
    }
    return { action: 'spill', files: activeHoldFiles, journalIds, journalFiles: plannedSources, spillRefs, spillTargets };
  }

  async #ledgerForUpdate(now) {
    const found = await this.readFoldedLedger();
    if (found) return found;
    const day = Math.floor(now / 86400000);
    const initial = {
      version: 1,
      kind: 'proof_folded_ledger',
      barrierDbId: this.barrierDbId,
      ledgerSeq: 1,
      foldSeq: 0,
      refreshSeq: 0,
      epochSeq: day,
      rootHash: '',
      previousLedgerDigest: '0'.repeat(64),
      previousRoot: '0'.repeat(64),
      bucketRootsMerkleRoot: foldLedgerBucketMerkleRoot([]),
      prunedThroughEpochSeq: 0,
      prunedThroughEpochDigest: '0'.repeat(64),
      prunedThroughFoldSeq: 0,
      prunedFoldChainDigest: '0'.repeat(64),
      watermark: 0,
      entryCount: 0,
      foldedNonceCount: 0,
      foldCommitRing: [],
      lastFoldCommit: null,
      lastRefreshCommit: null,
      updatedAt: now,
    };
    initial.rootHash = foldLedgerRootHash(initial);
    const sealed = sealFoldedLedger(initial);
    validateFoldedLedger(sealed);
    const ledgerPath = join(this.paths.proofFoldedDir, 'ledger.json');
    await ensurePrivateDir(this.paths.proofFoldedDir);
    await this.#assertFence();
    await writeJsonDurable(ledgerPath, sealed);
    await chmod(ledgerPath, 0o600).catch(() => undefined);
    const raw = Buffer.from(JSON.stringify(sealed), 'utf8');
    return { ledger: sealed, rawHash: rawSha256(raw), path: ledgerPath };
  }

  async listSpillSegments() {
    const dir = this.paths.proofSpillDir;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const segments = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^\d{8}\.json$/.test(entry.name)) continue;
      const filePath = join(dir, entry.name);
      const bytes = await readFile(filePath);
      let parsed;
      try { parsed = JSON.parse(bytes.toString('utf8')); } catch {
        throw new BarrierError('proof_consumption_corrupt', `spill 文件损坏 ${entry.name}`);
      }
      try { validateSpillRecord(parsed, entry.name); } catch (error) {
        if (error instanceof ProofProtocolError) throw new BarrierError(error.code, error.message, false);
        throw error;
      }
      segments.push({
        seq: parsed.segmentSeq,
        fileName: entry.name,
        filePath,
        fileHash: rawSha256(bytes),
        fileSize: bytes.length,
        sealed: parsed,
        entries: parsed.entries,
        foldedWatermark: parsed.foldedWatermark ?? null,
      });
    }
    segments.sort((a, b) => a.seq - b.seq);
    return segments;
  }

  async #spillSegmentRef(segment) {
    return {
      segmentSeq: segment.seq,
      segmentFileNameHash: sha256Hex(segment.fileName),
      segmentFileHash: segment.fileHash,
      byteLength: segment.sealed.byteLength,
    };
  }

  async #cleanupAbortedSpill(now) {
    const dir = join(this.paths.proofSpillDir, '.aborted');
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    // Enforce 256 files/64MiB; remove committed-old >24h first, new committed spill to unlink if full.
    let files = [];
    let totalBytes = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(dir, entry.name);
      const st = await stat(path).catch(() => null);
      if (!st) continue;
      files.push({ path, name: entry.name, size: st.size, mtimeMs: st.mtimeMs });
      totalBytes += st.size;
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      const tooMany = files.length > 256 || totalBytes > 64 * 1024 * 1024;
      const old = now - file.mtimeMs >= 24 * 60 * 60 * 1000;
      if (old && (tooMany || now - file.mtimeMs >= 37 * 24 * 60 * 60 * 1000)) {
        await this.#assertFence();
        await rm(file.path, { force: true }).catch(() => undefined);
        totalBytes -= file.size;
        files = files.filter((f) => f.path !== file.path);
      }
    }
  }

  async #moveSpillSourcesToAborted(sourceRefs, operationId, committedAt, now) {
    if (!/^[0-9a-f]{64}$/.test(String(operationId ?? ''))
      || !Array.isArray(sourceRefs) || sourceRefs.length === 0
      || sourceRefs.some((ref) => !this.#isValidFoldSpillRef(ref, { replacement: false }))) {
      throw new BarrierError('proof_consumption_corrupt', 'fold abort operationId/sourceRefs 非法', false);
    }
    const abortedDir = join(this.paths.proofSpillDir, '.aborted');
    await ensurePrivateDir(abortedDir);
    let files = [];
    let totalBytes = 0;
    const entries = await readdir(abortedDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(abortedDir, entry.name);
      const st = await stat(path).catch(() => null);
      if (!st) continue;
      files.push({ path, name: entry.name, size: st.size, mtimeMs: st.mtimeMs });
      totalBytes += st.size;
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    // Clean >24h committed aborted first so current move fits.
    for (const file of [...files]) {
      if (now - file.mtimeMs >= 24 * 60 * 60 * 1000) {
        await this.#assertFence();
        await rm(file.path, { force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') throw new BarrierError('proof_consumption_corrupt', 'aborted spill 清理失败', true);
        });
        totalBytes -= file.size;
        files = files.filter((f) => f.path !== file.path);
      }
    }
    for (const ref of sourceRefs) {
      const seq = ref.segmentSeq;
      const src = join(this.paths.proofSpillDir, `${String(seq).padStart(8, '0')}.json`);
      const srcStat = await stat(src).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw new BarrierError('proof_consumption_corrupt', 'live spill stat 失败', true);
      });
      if (!srcStat) continue;
      const size = srcStat.size;
      const tooMany = files.length >= 256 || totalBytes + size > 64 * 1024 * 1024;
      if (tooMany) {
        await this.#assertFence();
        await rm(src, { force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') throw new BarrierError('proof_consumption_corrupt', 'aborted 超限源段删除失败', true);
        });
        continue;
      }
      const destName = `${String(seq).padStart(8, '0')}.${operationId}.json`;
      const dest = join(abortedDir, destName);
      await this.#assertFence();
      try {
        await rename(src, dest);
      } catch {
        await this.#assertFence();
        await copyFile(src, dest).catch(() => {
          throw new BarrierError('proof_consumption_corrupt', 'spill 源段迁移失败', true);
        });
        await this.#assertFence();
        await rm(src, { force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') throw new BarrierError('proof_consumption_corrupt', 'spill 源段删除失败', true);
        });
      }
      await this.#assertFence();
      await utimes(dest, new Date(committedAt), new Date(committedAt)).catch(() => null);
      await chmod(dest, 0o600).catch(() => undefined);
      files.push({ path: dest, name: destName, size, mtimeMs: committedAt });
      totalBytes += size;
      await this.#fault('after-fold-source-moved');
    }
    await fsyncDir(abortedDir);
    await fsyncDir(this.paths.proofSpillDir);
  }

  async #writeStagingBuckets(foldId, updates, nonceSegments = new Map()) {
    const stagingDir = join(this.paths.proofFoldedDir, '.staging', foldId);
    await ensurePrivateDir(stagingDir);
    for (const [bucketId, sealed] of updates) {
      await this.#assertFence();
      const path = join(stagingDir, `bucket-${String(bucketId).padStart(3, '0')}.json`);
      await writeJsonDurable(path, sealed);
      await chmod(path, 0o600).catch(() => undefined);
    }
    if (nonceSegments.size > 0) {
      const nonceDir = join(stagingDir, 'nonces');
      await ensurePrivateDir(nonceDir);
      for (const [fileName, sealed] of nonceSegments) {
        await this.#assertFence();
        const path = join(nonceDir, fileName);
        await writeJsonDurable(path, sealed);
        await chmod(path, 0o600).catch(() => undefined);
      }
    }
    return stagingDir;
  }

  async #finalizeFoldTail(journalRow, ledger, validated = null) {
    const operationId = journalRow.fold_id;
    if (!/^[0-9a-f]{64}$/.test(String(operationId ?? ''))) {
      throw new BarrierError('proof_consumption_corrupt', 'fold finalize operationId 非法', false);
    }
    const mode = journalRow.mode;
    if (mode !== 'fold' && mode !== 'refresh') {
      throw new BarrierError('proof_consumption_corrupt', 'fold finalize mode 非法', false);
    }
    const sourceRefs = validated?.sourceSegments
      ?? this.#parseFoldSegmentRefs(journalRow.source_segments_json, { replacement: false, allowEmpty: false });
    if (!Array.isArray(sourceRefs) || sourceRefs.length === 0
      || sourceRefs.some((ref) => !this.#isValidFoldSpillRef(ref, { replacement: false }))) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal source refs 非法', false);
    }
    let replacementRefs;
    if (validated && Array.isArray(validated.replacementSegments)) {
      replacementRefs = validated.replacementSegments;
    } else if (typeof journalRow.replacement_segments_json === 'string') {
      replacementRefs = this.#parseFoldSegmentRefs(journalRow.replacement_segments_json, {
        replacement: true,
        allowEmpty: mode === 'fold',
      });
    } else if (mode === 'refresh') {
      replacementRefs = ledger?.lastRefreshCommit?.replacementSegments ?? null;
    } else {
      replacementRefs = [];
    }
    if (!Array.isArray(replacementRefs)
      || replacementRefs.length > 16
      || replacementRefs.some((ref) => !this.#isValidFoldSpillRef(ref, { replacement: true }))
      || (mode === 'fold' && replacementRefs.length !== 0)
      || (mode === 'refresh' && replacementRefs.length === 0)) {
      throw new BarrierError('proof_consumption_corrupt', 'fold_journal replacement refs 非法', false);
    }
    const expectedFoldedChecksum = validated?.foldedChecksum ?? journalRow.folded_checksum ?? null;
    const isAtomicTempName = (name) => name.startsWith('.') || name.includes('.tmp-');
    const stagingDir = join(this.paths.proofFoldedDir, '.staging', operationId);
    const canonicalBucketsDir = join(this.paths.proofFoldedDir, 'buckets');
    const preparedDir = join(this.paths.proofSpillDir, '.prepared', operationId);

    // P1：committed refresh 的 replacement 段必须精确绑定 replacementRefs；
    // 每个 ref 接受 .prepared 未晋升文件或已晋升 live spill 文件（两者并存必须一致），
    // 缺文件/多文件/错文件全部在写入/迁移任何文件前 fail-closed；已晋升场景保证 finalize 幂等恢复。
    const expectedReplacement = new Map();
    for (const ref of replacementRefs) {
      const fileName = `${String(ref.segmentSeq).padStart(8, '0')}.json`;
      if (sha256Hex(fileName) !== ref.segmentFileNameHash || expectedReplacement.has(fileName)) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal replacement 文件名 hash 非法', false);
      }
      expectedReplacement.set(fileName, ref);
    }
    const validateReplacementBytes = (bytes, fileName, ref, sourceLabel) => {
      if (rawSha256(bytes) !== ref.segmentFileHash) {
        throw new BarrierError('proof_consumption_corrupt', `${sourceLabel} 文件 hash 不一致 ${fileName}`, false);
      }
      let record;
      try { record = JSON.parse(bytes.toString('utf8')); } catch {
        throw new BarrierError('proof_consumption_corrupt', `${sourceLabel} 损坏 ${fileName}`, false);
      }
      try {
        validateSpillRecord(record, fileName);
      } catch (error) {
        throw new BarrierError('proof_consumption_corrupt', error?.message ?? `${sourceLabel} 非法 ${fileName}`, false);
      }
      if (record.segmentSeq !== ref.segmentSeq
        || record.byteLength !== ref.byteLength
        || !Array.isArray(record.entries)
        || record.entries.length !== ref.entryCount
        || spillEntriesDigest(record.entries) !== ref.entriesDigest) {
        throw new BarrierError('proof_consumption_corrupt', `${sourceLabel} 与 replacement refs 不一致 ${fileName}`, false);
      }
      return record;
    };
    const preparedEntries = await readDirStrictOrAbsent(preparedDir);
    const preparedByFile = new Map();
    for (const entry of preparedEntries) {
      if (isAtomicTempName(entry.name)) continue;
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        throw new BarrierError('proof_consumption_corrupt', `spill prepared 文件非法 ${entry.name}`, false);
      }
      const ref = expectedReplacement.get(entry.name);
      if (!ref || preparedByFile.has(entry.name)) {
        throw new BarrierError('proof_consumption_corrupt', `spill prepared 文件多余/不匹配 ${entry.name}`, false);
      }
      let bytes;
      try {
        bytes = await readFile(join(preparedDir, entry.name));
      } catch (error) {
        throw new BarrierError(
          'proof_consumption_corrupt',
          `spill prepared 读取失败 ${entry.name}`,
          error?.code === 'ENOENT',
        );
      }
      const record = validateReplacementBytes(bytes, entry.name, ref, 'spill prepared');
      preparedByFile.set(entry.name, { bytes, ref, record });
    }
    const validatedReplacement = new Map();
    for (const [fileName, ref] of expectedReplacement) {
      let liveBytes = null;
      let liveExists = false;
      try {
        liveBytes = await readFile(join(this.paths.proofSpillDir, fileName));
        liveExists = true;
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw new BarrierError('proof_consumption_corrupt', `live spill 读取失败 ${fileName}`, true);
        }
      }
      const liveRecord = liveExists
        ? validateReplacementBytes(liveBytes, fileName, ref, 'live spill')
        : null;
      const prepared = preparedByFile.get(fileName);
      if (liveExists && prepared && rawSha256(liveBytes) !== rawSha256(prepared.bytes)) {
        throw new BarrierError('proof_consumption_corrupt', `spill prepared 与 live spill 不一致 ${fileName}`, false);
      }
      if (!liveExists && !prepared) {
        throw new BarrierError('proof_consumption_corrupt', `replacement segment 缺失 ${fileName}`, false);
      }
      validatedReplacement.set(fileName, {
        ref,
        record: prepared?.record ?? liveRecord,
        hasLive: liveExists,
        hasPrepared: Boolean(prepared),
      });
    }
    if (mode === 'refresh' && expectedFoldedChecksum !== null) {
      const allEntries = [...validatedReplacement.entries()]
        .map(([fileName, entry]) => ({ ref: expectedReplacement.get(fileName), record: entry.record }))
        .sort((a, b) => a.ref.segmentSeq - b.ref.segmentSeq)
        .flatMap((item) => item.record.entries);
      if (spillEntriesDigest(allEntries) !== expectedFoldedChecksum) {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal refresh folded_checksum 与 prepared/live 不一致', false);
      }
    }

    // 以上校验全部通过后才开始任何文件写入/迁移。
    await ensurePrivateDir(canonicalBucketsDir);
    // P1：committed tail fail-closed：readdir/read/parse/validate/fsync/rm 任一失败保留 fold_journal 供恢复。
    const stagingEntries = await readDirStrictOrAbsent(stagingDir);
    for (const entry of stagingEntries) {
      // P2：忽略/清理 canonical atomic write 崩溃残留的 .tmp 文件（不作为 bucket 校验，也不升级为 corrupt）。
      if (isAtomicTempName(entry.name)) continue;
      if (entry.isDirectory() && entry.name === 'nonces') continue;
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        throw new BarrierError('proof_consumption_corrupt', `folded staging 文件非法 ${entry.name}`, false);
      }
      const bytes = await readFile(join(stagingDir, entry.name)).catch(() => {
        throw new BarrierError('proof_consumption_corrupt', `folded staging 读取失败 ${entry.name}`, true);
      });
      let record;
      try { record = JSON.parse(bytes.toString('utf8')); } catch {
        throw new BarrierError('proof_consumption_corrupt', `folded staging bucket 损坏 ${entry.name}`, false);
      }
      try { validateFoldedBucket(record); } catch (error) {
        throw new BarrierError('proof_consumption_corrupt', error?.message ?? `folded staging bucket 非法 ${entry.name}`, false);
      }
      await this.#assertFence();
      const dest = join(canonicalBucketsDir, entry.name);
      await writePrivateTextDurable(dest, bytes.toString('utf8'));
      await chmod(dest, 0o600).catch(() => undefined);
    }
    await fsyncDir(canonicalBucketsDir);
    const stagingNoncesDir = join(stagingDir, 'nonces');
    const nonceEntries = await readDirStrictOrAbsent(stagingNoncesDir);
    if (nonceEntries.length > 0) {
      const canonicalNoncesDir = join(this.paths.proofFoldedDir, 'nonces');
      await ensurePrivateDir(canonicalNoncesDir);
      for (const entry of nonceEntries) {
        if (isAtomicTempName(entry.name)) continue;
        if (!entry.isFile() || !entry.name.endsWith('.json')) {
          throw new BarrierError('proof_consumption_corrupt', `folded nonce staging 文件非法 ${entry.name}`, false);
        }
        const bytes = await readFile(join(stagingNoncesDir, entry.name)).catch(() => {
          throw new BarrierError('proof_consumption_corrupt', `folded nonce staging 读取失败 ${entry.name}`, true);
        });
        let record;
        try { record = JSON.parse(bytes.toString('utf8')); } catch {
          throw new BarrierError('proof_consumption_corrupt', `folded nonce staging 损坏 ${entry.name}`, false);
        }
        try { validateFoldedNonceSegment(record, entry.name); } catch (error) {
          throw new BarrierError('proof_consumption_corrupt', error?.message ?? `folded nonce staging 非法 ${entry.name}`, false);
        }
        await this.#assertFence();
        const dest = join(canonicalNoncesDir, entry.name);
        await writePrivateTextDurable(dest, bytes.toString('utf8'));
        await chmod(dest, 0o600).catch(() => undefined);
      }
      await fsyncDir(canonicalNoncesDir);
    }
    for (const [fileName, entry] of validatedReplacement) {
      const prepared = preparedByFile.get(fileName);
      const dest = join(this.paths.proofSpillDir, fileName);
      if (prepared && !entry.hasLive) {
        await this.#assertFence();
        await writePrivateTextDurable(dest, prepared.bytes.toString('utf8'));
        await chmod(dest, 0o600).catch(() => undefined);
        await fsyncDir(this.paths.proofSpillDir);
      }
      if (prepared) {
        await this.#assertFence();
        await rm(join(preparedDir, fileName)).catch((error) => {
          if (error?.code !== 'ENOENT') {
            throw new BarrierError('proof_consumption_corrupt', `spill prepared 清理失败 ${fileName}`, true);
          }
        });
        await this.#fault('after-fold-prepared-promoted');
      }
      if (!(await fileExists(dest))) {
        throw new BarrierError('proof_consumption_corrupt', `replacement live spill 缺失 ${fileName}`, false);
      }
    }
    await this.#assertFence();
    await rm(preparedDir, { recursive: true, force: true }).catch((error) => {
      if (error?.code !== 'ENOENT') {
        throw new BarrierError('proof_consumption_corrupt', 'spill prepared 目录清理失败', true);
      }
    });
    await this.#fault('after-fold-prepared-cleaned');
    const committedAt = mode === 'refresh'
      ? (ledger?.lastRefreshCommit?.committedAt ?? this.now())
      : (ledger?.lastFoldCommit?.committedAt ?? this.now());
    await this.#moveSpillSourcesToAborted(sourceRefs, operationId, committedAt, this.now());
    // 仅在所有文件操作验证成功后删除 journal；任何早退/异常都由 recoverFoldJournal 重试。
    await this.#assertFence();
    await rm(stagingDir, { recursive: true, force: true }).catch((error) => {
      if (error?.code !== 'ENOENT') {
        throw new BarrierError('proof_consumption_corrupt', 'folded staging 清理失败', true);
      }
    });
    await fsyncDir(this.paths.proofFoldedDir);
    await this.#fault('after-fold-staging-cleaned');
    await this.db.prepare('DELETE FROM fold_journal WHERE fold_id = ?').run(operationId);
  }

  async recoverFoldJournal() {
    if (!this.db) return;
    await this.#assertFence();
    const rows = this.db.prepare('SELECT * FROM fold_journal ORDER BY created_at ASC').all();
    if (!rows.length) return;
    // 所有文件路径/删除动作前先严格校验全部 fold_id 与 refs schema，malformed 行 fail-closed 不触碰任何文件。
    const validatedRows = rows.map((row) => ({ row, validated: this.#validateFoldJournalRow(row) }));
    for (const { row, validated } of validatedRows) {
      const { sourceRefs, replacementRefs } = validated;
      // 仅 ENOENT 返回 null；ledger 读取/校验异常必须 fail-closed 保留 pending 证据，不当作未提交删除。
      const found = await this.readFoldedLedger();
      const ledger = found?.ledger ?? null;
      const ledgerCommitted = row.mode === 'fold'
        ? ledger?.lastFoldCommit?.foldId === row.fold_id
        : ledger?.lastRefreshCommit?.refreshId === row.fold_id;
      if (row.mode === 'refresh' && !ledgerCommitted) {
        if (!ledger) {
          throw new BarrierError('proof_consumption_corrupt', 'fold_journal refresh 缺少 folded ledger', false);
        }
        const recomputed = refreshIdOf({
          barrierDbId: this.barrierDbId,
          refreshSeq: row.refresh_seq,
          sourceSegments: sourceRefs,
          replacementPlan: replacementRefs.map((ref) => ({
            segmentSeq: ref.segmentSeq,
            entryCount: ref.entryCount,
            entriesDigest: ref.entriesDigest,
          })),
          targetRootHash: ledger.rootHash,
        });
        if (recomputed !== row.fold_id) {
          throw new BarrierError('proof_consumption_corrupt', 'fold_journal refresh_id 重算不一致', false);
        }
      }
      if (ledgerCommitted) {
        const commit = row.mode === 'fold' ? ledger.lastFoldCommit : ledger.lastRefreshCommit;
        this.#validateFoldCommitAlignment(row, ledger, commit, sourceRefs, replacementRefs);
        // committed 恢复以 ledger commit 的 source/replacement segments 为权威（已与 journal 逐项对齐）。
        await this.#finalizeFoldTail(row, ledger, {
          sourceSegments: commit.sourceSegments,
          replacementSegments: commit.replacementSegments,
          foldedChecksum: row.folded_checksum,
        });
      } else if (row.state === 'committed') {
        throw new BarrierError('proof_consumption_corrupt', 'fold_journal committed 行缺少匹配 ledger commit', false);
      } else {
        const stagingDir = join(this.paths.proofFoldedDir, '.staging', row.fold_id);
        const preparedDir = join(this.paths.proofSpillDir, '.prepared', row.fold_id);
        await this.#assertFence();
        await rm(stagingDir, { recursive: true, force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') throw new BarrierError('proof_consumption_corrupt', 'folded staging 回滚清理失败', true);
        });
        await this.#assertFence();
        await rm(preparedDir, { recursive: true, force: true }).catch((error) => {
          if (error?.code !== 'ENOENT') throw new BarrierError('proof_consumption_corrupt', 'spill prepared 回滚清理失败', true);
        });
        await this.db.prepare('DELETE FROM fold_journal WHERE fold_id = ?').run(row.fold_id);
      }
    }
  }

  async foldProofSpill(options = {}) {
    this.ensureHealthy();
    await this.#assertFence();
    // P2：fold ledger/staging/prepared 文件写入与 DB commit 共享同一 mutation guard 串行域。
    return await this.#withMutationGuard(
      () => this.#foldProofSpillImpl(options),
      {
        ownerToken: `barrier_fold_${randomBytes(8).toString('hex')}`,
        kind: 'barrier-migrate-guard',
        timeoutMs: 3000,
        pollMs: 10,
      },
    );
  }

  async #foldProofSpillImpl(options = {}) {
    const mode = options.mode === 'refresh' ? 'refresh' : 'fold';
    const now = options.now ?? this.now();
    if (this.db.prepare('SELECT COUNT(*) AS n FROM fold_journal').get()?.n > 0) {
      await this.recoverFoldJournal();
    }
    const { ledger, rawHash } = await this.#ledgerForUpdate(now);
    const segments = await this.listSpillSegments();
    // Validate live spill foldedWatermark references against ledger ring / last commits.
    for (const seg of segments) {
      if (!seg.foldedWatermark) continue;
      const wm = seg.foldedWatermark;
      const ringMatch = (ledger.foldCommitRing ?? []).some((r) =>
        r.foldId === wm.foldId && r.rootHash === wm.rootHash && r.foldSeq === wm.foldSeq
        && r.watermark === wm.watermark && r.entryCount === wm.entryCount);
      const replacementMatch = [...(ledger.lastFoldCommit?.replacementSegments ?? []), ...(ledger.lastRefreshCommit?.replacementSegments ?? [])]
        .some((r) => r.segmentSeq === seg.seq);
      if (!ringMatch && !replacementMatch) {
        throw new BarrierError('proof_consumption_corrupt', 'live spill foldedWatermark 未匹配 ledger ring', false);
      }
    }
    const excludedSources = new Set();
    for (const ref of [...(ledger.lastFoldCommit?.sourceSegments ?? []), ...(ledger.lastRefreshCommit?.sourceSegments ?? [])]) {
      excludedSources.add(ref.segmentSeq);
    }
    const live = segments.filter((s) => !excludedSources.has(s.seq));
    if (live.length === 0) return { folded: 0, refresh: false, spilled: 0 };
    const maxSeq = Math.max(0, ...segments.map((s) => s.seq),
      ...(ledger.lastFoldCommit?.sourceSegments ?? []).map((r) => r.segmentSeq),
      ...(ledger.lastRefreshCommit?.sourceSegments ?? []).map((r) => r.segmentSeq));
    if (mode === 'refresh') {
      const ringIds = new Set((ledger.foldCommitRing ?? []).map((r) => r.foldId));
      const candidates = live.filter((s) => s.foldedWatermark && ringIds.has(s.foldedWatermark.foldId));
      const source = [];
      let totalEntries = 0;
      for (const seg of candidates) {
        if (source.length >= 16 || totalEntries + seg.entries.length > 4096) break;
        source.push(seg);
        totalEntries += seg.entries.length;
      }
      if (source.length === 0) return { folded: 0, refresh: true, spilled: 0 };
      const sourceRefs = [];
      for (const seg of source) sourceRefs.push(await this.#spillSegmentRef(seg));
      const allEntries = source.flatMap((s) => s.entries);
      const chunks = [];
      let cur = [];
      let curBytes = 0;
      for (const entry of allEntries) {
        const size = Buffer.byteLength(JSON.stringify(entry), 'utf8');
        if (cur.length >= PROOF_SPILL_MAX_ENTRIES || curBytes + size > PROOF_SPILL_MAX_BYTES - 4096) {
          chunks.push(cur);
          cur = [];
          curBytes = 0;
        }
        cur.push(entry);
        curBytes += size;
      }
      if (cur.length) chunks.push(cur);
      const planned = chunks.map((entries, idx) => {
        const seq = maxSeq + 1 + idx;
        const fileName = `${String(seq).padStart(8, '0')}.json`;
        const sealed = sealSpillRecord({
          version: 1,
          kind: 'proof_digest_spill',
          segmentSeq: seq,
          barrierDbId: this.barrierDbId,
          entries,
          foldedWatermark: null,
        });
        const raw = Buffer.from(JSON.stringify(sealed), 'utf8');
        return {
          seq, fileName, sealed, entries,
          physicalBytes: raw.length,
          ref: {
            segmentSeq: seq,
            segmentFileNameHash: sha256Hex(fileName),
            segmentFileHash: rawSha256(raw),
            byteLength: sealed.byteLength,
            entryCount: entries.length,
            entriesDigest: spillEntriesDigest(entries),
          },
        };
      });
      const replacementRefs = planned.map((p) => p.ref);
      const replacementPlan = replacementRefs.map((r) => ({
        segmentSeq: r.segmentSeq, entryCount: r.entryCount, entriesDigest: r.entriesDigest,
      }));
      const refreshSeq = ledger.refreshSeq + 1;
      const targetRootHash = ledger.rootHash;
      const refreshId = refreshIdOf({
        barrierDbId: ledger.barrierDbId,
        refreshSeq,
        sourceSegments: sourceRefs,
        replacementPlan,
        targetRootHash,
      });
      const sourceSetDigest = sha256Canonical(sourceRefs);
      const replacementSetDigest = sha256Canonical(replacementRefs);
      const day = Math.floor(now / 86400000);
      // Prune ring entries no longer referenced by remaining live segments (excluding source).
      const sourceSeqs = new Set(source.map((s) => s.seq));
      const liveRefs = new Set();
      for (const seg of segments) {
        if (sourceSeqs.has(seg.seq)) continue;
        if (seg.foldedWatermark?.foldId) liveRefs.add(seg.foldedWatermark.foldId);
      }
      let prunedThroughFoldSeq = ledger.prunedThroughFoldSeq;
      let prunedFoldChainDigest = ledger.prunedFoldChainDigest;
      const ring = [];
      for (const entry of ledger.foldCommitRing ?? []) {
        if (!liveRefs.has(entry.foldId) && entry.foldId !== ledger.lastFoldCommit?.foldId) {
          prunedFoldChainDigest = sha256Hex(
            `proof-fold-pruned-chain-v1\n${prunedFoldChainDigest}${entry.foldId}${entry.rootHash}${entry.watermark}${entry.entryCount}${entry.epochSeq}`,
          );
          prunedThroughFoldSeq = Math.max(prunedThroughFoldSeq, entry.foldSeq);
        } else {
          ring.push(entry);
        }
      }
      const lastRefreshCommit = {
        refreshId,
        refreshSeq,
        epochSeq: day,
        committedAt: now,
        sourceSegments: sourceRefs,
        replacementSegments: replacementRefs,
        sourceSetDigest,
        replacementSetDigest,
        targetRootHash,
      };
      const nextBase = {
        ...ledger,
        ledgerSeq: ledger.ledgerSeq + 1,
        refreshSeq,
        epochSeq: day,
        previousLedgerDigest: rawHash,
        previousRoot: ledger.rootHash,
        prunedThroughFoldSeq,
        prunedFoldChainDigest,
        foldCommitRing: ring,
        lastRefreshCommit,
        updatedAt: now,
      };
      nextBase.rootHash = foldLedgerRootHash({ ...nextBase, foldCommitRing: ring });
      const sealedLedger = sealFoldedLedger(nextBase);
      validateFoldedLedger(sealedLedger);
      const refreshQuota = await this.#spillQuota();
      const sourceBytes = source.reduce((sum, seg) => sum + Number(seg.fileSize ?? seg.sealed?.byteLength ?? 0), 0);
      const replacementBytes = planned.reduce((sum, entry) => sum + (entry.physicalBytes ?? entry.sealed.byteLength), 0);
      if (refreshQuota.files - source.length + planned.length > PROOF_SPILL_LIMIT_SEGMENTS
        || refreshQuota.bytes - sourceBytes + replacementBytes > PROOF_SPILL_LIMIT_BYTES) {
        throw new BarrierError('proof_compaction_history_overflow', 'refresh replacement spill 配额超限', true);
      }
      await this.commitMutation((db, bump) => {
        const count = Number(db.prepare('SELECT COUNT(*) AS n FROM fold_journal').get()?.n ?? 0);
        if (count >= 4) throw new BarrierError('proof_consumption_corrupt', 'fold_journal 超过 4 行');
        db.prepare(
          `INSERT INTO fold_journal(
            fold_id, mode, state, source_segments_json, replacement_segments_json,
            source_set_digest, replacement_set_digest, folded_checksum, fold_seq, refresh_seq,
            barrier_generation, root_hash, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(refreshId, 'refresh', 'prepared', JSON.stringify(sourceRefs), JSON.stringify(replacementRefs),
          sourceSetDigest, replacementSetDigest, spillEntriesDigest(allEntries), ledger.foldSeq, refreshSeq,
          this.barrierGeneration + 1, sealedLedger.rootHash, now, now);
        void bump;
      });
      const preparedDir = join(this.paths.proofSpillDir, '.prepared', refreshId);
      await ensurePrivateDir(preparedDir);
      for (const chunk of planned) {
        await this.#assertFence();
        await writeJsonDurable(join(preparedDir, chunk.fileName), chunk.sealed);
        await chmod(join(preparedDir, chunk.fileName), 0o600).catch(() => undefined);
      }
      await this.#fault('after-fold-refresh-prepared');
      const ledgerPath = join(this.paths.proofFoldedDir, 'ledger.json');
      await ensurePrivateDir(this.paths.proofFoldedDir);
      await this.#assertFence();
      await writeJsonDurable(ledgerPath, sealedLedger);
      await chmod(ledgerPath, 0o600).catch(() => undefined);
      await this.#fault('after-fold-ledger-write');
      await this.commitMutation((db, bump) => {
        db.prepare("UPDATE fold_journal SET state = 'committed', updated_at = ? WHERE fold_id = ?").run(now, refreshId);
        bump();
      });
      await this.#fault('after-fold-journal-committed');
      await this.#finalizeFoldTail({
        fold_id: refreshId,
        mode: 'refresh',
        source_segments_json: JSON.stringify(sourceRefs),
        created_at: now,
      }, sealedLedger, {
        sourceSegments: sourceRefs,
        replacementSegments: replacementRefs,
        foldedChecksum: spillEntriesDigest(allEntries),
      });
      return {
        folded: 0, refresh: true, refreshId, refreshSeq,
        replacedSegments: replacementRefs, sourceSegments: sourceRefs,
        rootHash: sealedLedger.rootHash,
      };
    }
    // fold mode
    const source = [];
    let totalEntries = 0;
    for (const seg of live) {
      if (source.length >= 16 || totalEntries + seg.entries.length > 4096) break;
      source.push(seg);
      totalEntries += seg.entries.length;
    }
    if (source.length === 0) return { folded: 0, refresh: false, spilled: 0 };
    const entries = source.flatMap((s) => s.entries);
    const seen = new Set();
    for (const entry of entries) {
      if (seen.has(entry.nonceDigest)) {
        throw new BarrierError('proof_consumption_corrupt', 'fold 源段出现重复 nonceDigest');
      }
      seen.add(entry.nonceDigest);
    }
    const sourceRefs = [];
    for (const seg of source) sourceRefs.push(await this.#spillSegmentRef(seg));
    const foldedEntriesDigest = spillEntriesDigest(entries);
    const targetFoldSeq = ledger.foldSeq + 1;
    const foldId = foldIdOf({
      barrierDbId: ledger.barrierDbId,
      sourceSegments: sourceRefs,
      targetFoldSeq,
      foldedEntriesDigest,
      replacementPlan: [],
    });
    const day = Math.floor(now / 86400000);
    const buckets = await this.#readFoldedBuckets();
    const updates = new Map();
    const nonceSegments = new Map();
    const byBucket = new Map();
    for (const entry of entries) {
      const bucketId = foldBucketId(entry.scopeHash, entry.holdToken);
      const group = byBucket.get(bucketId) ?? [];
      group.push(entry);
      byBucket.set(bucketId, group);
    }
    for (const [bucketId, group] of byBucket) {
      const existingEntry = buckets.get(bucketId);
      const existing = existingEntry?.bucket ?? {
        version: 1,
        kind: 'proof_folded_bucket',
        bucketId,
        epochSeq: day,
        foldSeq: 0,
        lastFoldId: '0'.repeat(64),
        rootHash: '0'.repeat(64),
        previousBucketDigest: '0'.repeat(64),
        previousRoot: '0'.repeat(64),
        watermark: 0,
        entryCount: 0,
        foldedNonceCount: 0,
        oldestAttempt: 0,
        newestAttempt: 0,
        prunedThroughEpochSeq: 0,
        prunedThroughEpochDigest: '0'.repeat(64),
        epochs: [],
        frontier: [],
      };
      const entryDigests = group.map((e) => sha256Canonical({
        nonceDigest: e.nonceDigest, attempt: e.attempt, outcome: e.outcome,
        evidenceHash: e.evidenceHash, auditDigest: e.auditDigest, consumedAt: e.consumedAt,
      }));
      const epochs = [...(existing.epochs ?? [])];
      const currentEpoch = epochs.find((ep) => ep.epochSeq === day);
      if (currentEpoch) {
        currentEpoch.eventCount += group.length;
        currentEpoch.epochRoot = sha256Canonical({ v: 1, epochSeq: day, previousRoot: currentEpoch.epochRoot, entryDigests });
      } else {
        epochs.push({
          epochSeq: day,
          epochRoot: sha256Canonical({ v: 1, epochSeq: day, entryDigests }),
          eventCount: group.length,
        });
      }
      const trimmedEpochs = epochs.slice(-36);
      const frontier = [...(existing.frontier ?? []), ...entryDigests].slice(-40);
      const attempts = group.map((e) => e.attempt);
      const minAttempt = Math.min(...attempts);
      const maxAttempt = Math.max(...attempts);
      const oldestAttempt = existing.entryCount > 0 ? Math.min(existing.oldestAttempt, minAttempt) : minAttempt;
      const newestAttempt = existing.entryCount > 0 ? Math.max(existing.newestAttempt, maxAttempt) : maxAttempt;
      // P1(C5)：folded nonce 分段链（每段 ≤16KiB/≤200 entries），不再在 bucket 内永久累积完整列表。
      // legacy bucket（含 nonceDigests 数组）在本次 fold 迁移为首批 segment，之后只追加新段。
      const legacyNonces = Array.isArray(existing.nonceDigests) ? [...new Set(existing.nonceDigests)].sort() : [];
      const newNonces = [...new Set(group.map((e) => e.nonceDigest))].sort();
      let previousDigest = legacyNonces.length === 0 && typeof existing.nonceDigestsDigest === 'string'
        ? existing.nonceDigestsDigest : FOLD_NONCE_CHAIN_GENESIS;
      let existingSegmentCount = legacyNonces.length === 0 && Number.isInteger(existing.nonceSegmentCount)
        ? existing.nonceSegmentCount : 0;
      const noncesToAdd = legacyNonces.length > 0
        ? [...new Set([...legacyNonces, ...newNonces])].sort()
        : newNonces;
      const batches = [];
      for (let i = 0; i < noncesToAdd.length; i += FOLD_NONCE_SEGMENT_MAX_ENTRIES) {
        batches.push(noncesToAdd.slice(i, i + FOLD_NONCE_SEGMENT_MAX_ENTRIES));
      }
      if (batches.length === 0) batches.push([]);
      const partCount = batches.length;
      for (let partIndex = 0; partIndex < partCount; partIndex += 1) {
        const segPrevious = previousDigest;
        const names = batches[partIndex];
        const digest = foldedNonceSegmentDigest({
          bucketId, foldSeq: targetFoldSeq, partIndex, partCount,
          previousDigest: segPrevious, nonces: names,
        });
        const fileName = `bucket-${String(bucketId).padStart(3, '0')}-${String(targetFoldSeq).padStart(8, '0')}-${String(partIndex).padStart(4, '0')}.json`;
        const sealedSegment = sealFoldedNonceSegment({
          version: 1,
          kind: 'proof_folded_nonce_segment',
          bucketId,
          foldSeq: targetFoldSeq,
          partIndex,
          partCount,
          previousDigest: segPrevious,
          digest,
          nonces: names,
        });
        validateFoldedNonceSegment(sealedSegment, fileName, bucketId);
        nonceSegments.set(fileName, sealedSegment);
        previousDigest = digest;
      }
      const nonceSegmentCount = existingSegmentCount + partCount;
      const nonceDigestsDigest = previousDigest;
      const bucket = {
        version: 1,
        kind: 'proof_folded_bucket',
        bucketId,
        epochSeq: day,
        foldSeq: targetFoldSeq,
        lastFoldId: foldId,
        rootHash: '',
        previousBucketDigest: existingEntry?.rawHash ?? '0'.repeat(64),
        previousRoot: existing.rootHash ?? '0'.repeat(64),
        watermark: Math.max(existing.watermark ?? 0, ...group.map((e) => e.consumedAt)),
        entryCount: (existing.entryCount ?? 0) + group.length,
        foldedNonceCount: (existing.foldedNonceCount ?? 0) + new Set(group.map((e) => e.nonceDigest)).size,
        oldestAttempt,
        newestAttempt,
        prunedThroughEpochSeq: existing.prunedThroughEpochSeq ?? 0,
        prunedThroughEpochDigest: existing.prunedThroughEpochDigest ?? '0'.repeat(64),
        epochs: trimmedEpochs,
        frontier,
        nonceSegmentCount,
        nonceDigestsDigest,
        updatedAt: now,
      };
      bucket.rootHash = foldBucketRootHash(bucket);
      const sealedBucket = sealFoldedBucket(bucket);
      validateFoldedBucket(sealedBucket, bucketId);
      updates.set(bucketId, sealedBucket);
    }
    const allBuckets = new Map();
    for (const [id, entry] of buckets) allBuckets.set(id, entry.bucket);
    for (const [id, bucket] of updates) allBuckets.set(id, bucket);
    const bucketRootsMerkleRoot = foldLedgerBucketMerkleRoot(allBuckets.values());
    const watermark = Math.max(ledger.watermark, ...entries.map((e) => e.consumedAt));
    const entryCount = ledger.entryCount + entries.length;
    const foldedNonceCount = ledger.foldedNonceCount + new Set(entries.map((e) => e.nonceDigest)).size;
    // Prune ring entries not referenced by remaining live spill segments.
    const sourceSeqs = new Set(source.map((s) => s.seq));
    const liveRefs = new Set();
    for (const seg of segments) {
      if (sourceSeqs.has(seg.seq)) continue;
      if (seg.foldedWatermark?.foldId) liveRefs.add(seg.foldedWatermark.foldId);
    }
    let prunedThroughFoldSeq = ledger.prunedThroughFoldSeq;
    let prunedFoldChainDigest = ledger.prunedFoldChainDigest;
    const ring = [];
    for (const entry of ledger.foldCommitRing ?? []) {
      if (!liveRefs.has(entry.foldId) && entry.foldId !== ledger.lastFoldCommit?.foldId) {
        prunedFoldChainDigest = sha256Hex(
          `proof-fold-pruned-chain-v1\n${prunedFoldChainDigest}${entry.foldId}${entry.rootHash}${entry.watermark}${entry.entryCount}${entry.epochSeq}`,
        );
        prunedThroughFoldSeq = Math.max(prunedThroughFoldSeq, entry.foldSeq);
      } else {
        ring.push(entry);
      }
    }
    const nextBase = {
      ...ledger,
      ledgerSeq: ledger.ledgerSeq + 1,
      foldSeq: targetFoldSeq,
      epochSeq: day,
      previousLedgerDigest: rawHash,
      previousRoot: ledger.rootHash,
      bucketRootsMerkleRoot,
      prunedThroughFoldSeq,
      prunedFoldChainDigest,
      watermark,
      entryCount,
      foldedNonceCount,
      foldCommitRing: ring,
      updatedAt: now,
    };
    const targetRootHash = foldLedgerRootHash({ ...nextBase, foldCommitRing: ring });
    ring.push({
      foldId,
      foldSeq: targetFoldSeq,
      epochSeq: day,
      rootHash: targetRootHash,
      watermark,
      entryCount,
      committedAt: now,
    });
    while (ring.length > FOLD_RING_LIMIT) {
      const oldest = ring[0];
      if (liveRefs.has(oldest.foldId)) {
        throw new BarrierError('proof_compaction_history_overflow', 'foldCommitRing 满且全部被 live spill 引用，需要 refresh', true);
      }
      prunedFoldChainDigest = sha256Hex(
        `proof-fold-pruned-chain-v1\n${prunedFoldChainDigest}${oldest.foldId}${oldest.rootHash}${oldest.watermark}${oldest.entryCount}${oldest.epochSeq}`,
      );
      prunedThroughFoldSeq = Math.max(prunedThroughFoldSeq, oldest.foldSeq);
      ring.shift();
    }
    nextBase.prunedThroughFoldSeq = prunedThroughFoldSeq;
    nextBase.prunedFoldChainDigest = prunedFoldChainDigest;
    nextBase.foldCommitRing = ring;
    nextBase.rootHash = foldLedgerRootHash(nextBase);
    ring[ring.length - 1].rootHash = nextBase.rootHash;
    const lastFoldCommit = {
      foldId,
      foldSeq: targetFoldSeq,
      epochSeq: day,
      committedAt: now,
      mode: 'fold',
      sourceSegments: sourceRefs,
      replacementSegments: [],
      foldedEntriesDigest,
      sourceSetDigest: sha256Canonical(sourceRefs),
      replacementSetDigest: sha256Canonical([]),
      bucketUpdatesMerkleRoot: bucketRootsMerkleRoot,
      targetRootHash: nextBase.rootHash,
      targetWatermark: watermark,
      targetEntryCount: entryCount,
    };
    nextBase.lastFoldCommit = lastFoldCommit;
    const sealedLedger = sealFoldedLedger(nextBase);
    validateFoldedLedger(sealedLedger);
    await this.commitMutation((db, bump) => {
      const count = Number(db.prepare('SELECT COUNT(*) AS n FROM fold_journal').get()?.n ?? 0);
      if (count >= 4) throw new BarrierError('proof_consumption_corrupt', 'fold_journal 超过 4 行');
      db.prepare(
        `INSERT INTO fold_journal(
          fold_id, mode, state, source_segments_json, replacement_segments_json,
          source_set_digest, replacement_set_digest, folded_checksum, fold_seq, refresh_seq,
          barrier_generation, root_hash, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(foldId, 'fold', 'prepared', JSON.stringify(sourceRefs), '[]',
        lastFoldCommit.sourceSetDigest, lastFoldCommit.replacementSetDigest, foldedEntriesDigest,
        targetFoldSeq, ledger.refreshSeq, this.barrierGeneration + 1, sealedLedger.rootHash, now, now);
      void bump;
    });
    const stagingDir = await this.#writeStagingBuckets(foldId, updates, nonceSegments);
    await this.#fault('after-fold-staging-written');
    const ledgerPath = join(this.paths.proofFoldedDir, 'ledger.json');
    await ensurePrivateDir(this.paths.proofFoldedDir);
    await this.#assertFence();
    await writeJsonDurable(ledgerPath, sealedLedger);
    await chmod(ledgerPath, 0o600).catch(() => undefined);
    await this.#fault('after-fold-ledger-write');
    await this.commitMutation((db, bump) => {
      db.prepare("UPDATE fold_journal SET state = 'committed', updated_at = ? WHERE fold_id = ?").run(now, foldId);
      bump();
    });
    await this.#fault('after-fold-journal-committed');
    await this.#finalizeFoldTail({
      fold_id: foldId,
      mode: 'fold',
      source_segments_json: JSON.stringify(sourceRefs),
      created_at: now,
    }, sealedLedger, {
      sourceSegments: sourceRefs,
      replacementSegments: [],
      foldedChecksum: foldedEntriesDigest,
    });
    void stagingDir;
    return {
      folded: entries.length,
      foldId,
      foldSeq: targetFoldSeq,
      sourceSegments: sourceRefs,
      bucketUpdates: updates.size,
      rootHash: sealedLedger.rootHash,
    };
  }

  #hmacManifest(proofKey, fields) {
    return createHmac('sha256', Buffer.from(proofKey)).update(canonicalJson(fields), 'utf8').digest('hex');
  }

  #cleanupPlanPaths(cleanupId) {
    return {
      dir: this.paths.cleanupPlansDir,
      manifestPath: join(this.paths.cleanupPlansDir, `${cleanupId}.manifest.json`),
      snapshotPath: (seq, state) => join(this.paths.cleanupPlansDir, `${cleanupId}.${seq}.${state}.json`),
      quarantineDir: join(this.paths.proofConsumptionRoot, '.quarantine', cleanupId),
    };
  }

  async #cleanupDirQuota() {
    const entries = await readdir(this.paths.cleanupPlansDir, { withFileTypes: true }).catch(() => []);
    let files = 0;
    let bytes = 0;
    const ids = new Set();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      files += 1;
      try { bytes += (await stat(join(this.paths.cleanupPlansDir, entry.name))).size; } catch { /* ignore */ }
      const m = /^(cln_[0-9a-f]+)\./.exec(entry.name);
      if (m) ids.add(m[1]);
    }
    return { files, bytes, ids };
  }

  async #writeCleanupArtifacts(cleanupId, planKind, manifestBody, snapshotBody) {
    await ensurePrivateDir(this.paths.cleanupPlansDir);
    const quota = await this.#cleanupDirQuota();
    if (quota.files + 2 > 20000 || quota.bytes > 128 * 1024 * 1024 || (!quota.ids.has(cleanupId) && quota.ids.size >= 4000)) {
      throw new BarrierError('cleanup_plan_capacity_exceeded', 'cleanup-plans 配额已满', true);
    }
    const manifest = sealCleanupManifest(manifestBody);
    validateCleanupManifest(manifest);
    const paths = this.#cleanupPlanPaths(cleanupId);
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    if (manifestBytes.length > 64 * 1024) throw new BarrierError('cleanup_plan_capacity_exceeded', 'manifest 超过 64KiB');
    const manifestText = canonicalJson(manifest);
    const snapshot = sealCleanupSnapshot({ ...snapshotBody, manifestHash: manifest.manifestHash });
    validateCleanupSnapshot(snapshot);
    const snapshotText = canonicalJson(snapshot);
    const snapshotBytes = Buffer.from(snapshotText, 'utf8');
    if (snapshotBytes.length > 1024) throw new BarrierError('cleanup_plan_capacity_exceeded', 'cleanup snapshot 超过 1KiB');
    const snapPath = paths.snapshotPath(snapshot.seq, snapshot.state);
    try {
      await this.#assertFence();
      await writePrivateTextDurable(paths.manifestPath, manifestText);
      await chmod(paths.manifestPath, 0o600).catch(() => undefined);
      await this.#assertFence();
      await writePrivateTextDurable(snapPath, snapshotText);
      await chmod(snapPath, 0o600).catch(() => undefined);
    } catch (error) {
      await rm(paths.manifestPath, { force: true }).catch(() => undefined);
      await rm(snapPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { manifest, manifestFileHash: rawSha256(manifestBytes), snapshot };
  }

  async #readCleanupManifest(cleanupId) {
    const paths = this.#cleanupPlanPaths(cleanupId);
    let raw;
    try { raw = await readFile(paths.manifestPath, 'utf8'); } catch {
      throw new BarrierError('proof_cleanup_manifest_invalid', 'cleanup manifest 缺失', false);
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      throw new BarrierError('proof_cleanup_manifest_invalid', 'cleanup manifest 损坏', false);
    }
    if (raw !== canonicalJson(parsed)) {
      throw new BarrierError('proof_cleanup_manifest_invalid', 'cleanup manifest 非 canonical/hash 篡改', false);
    }
    try { validateCleanupManifest(parsed); } catch (error) {
      throw new BarrierError('proof_cleanup_manifest_invalid', error.message, false);
    }
    return { manifest: parsed, fileHash: rawSha256(Buffer.from(raw, 'utf8')) };
  }

  #relativeProofPath(tier, fileName) {
    return `proof-consumption/${tier}/${fileName}`;
  }

  #resolveReconcileRelative(rel) {
    const normalized = String(rel);
    if (normalized.includes('..') || normalized.startsWith('/') || normalized.includes('\\')) {
      throw new BarrierError('proof_cleanup_manifest_invalid', '非法相对路径', false);
    }
    return join(this.paths.reconcileDir, normalized);
  }

  #manifestMacFields(cleanupId, planKind, manifestHash, barrierGeneration, repairGeneration, leaseUntil) {
    return {
      v: 1,
      cleanupId,
      planKind,
      barrierDbId: this.barrierDbId,
      barrierGeneration,
      repairGeneration,
      manifestHash,
      leaseUntil,
    };
  }

  async #expireStaleCleanupPlans(now) {
    if (!this.db) return 0;
    const rows = this.db.prepare(
      "SELECT * FROM cleanup_plans WHERE state IN ('planned','compacting') AND lease_until IS NOT NULL AND lease_until < ?",
    ).all(now);
    let expired = 0;
    for (const plan of rows) {
      let manifest = null;
      try { manifest = (await this.#readCleanupManifest(plan.cleanup_id)).manifest; } catch { manifest = null; }
      if (!manifest) continue;
      const paths = this.#cleanupPlanPaths(plan.cleanup_id);
      for (const c of manifest.candidates ?? []) {
        const rel = this.#relativeProofPath('history', c.fileName);
        if (sha256Hex(rel) !== c.pathHash) continue;
        const orig = this.#resolveReconcileRelative(rel);
        const qPath = join(paths.quarantineDir, c.fileName);
        const qBytes = await readFile(qPath).catch(() => null);
        if (!qBytes) continue;
        if (rawSha256(qBytes) !== c.fileHash || qBytes.length !== c.fileSize) continue;
        const existing = await readFile(orig).catch(() => null);
        if (!existing) {
          await ensurePrivateDir(this.paths.proofHistoryDir);
          await this.#assertFence();
          await writePrivateTextDurable(orig, qBytes.toString('utf8'));
          await chmod(orig, 0o600).catch(() => undefined);
        } else if (rawSha256(existing) !== c.fileHash) {
          continue;
        }
        await this.#assertFence();
        await rm(qPath, { force: true }).catch(() => undefined);
      }
      if (plan.kind === 'compaction') {
        await this.#cleanupCompactionChunks(plan.cleanup_id, manifest);
      }
      const remaining = await readdir(paths.quarantineDir).catch(() => []);
      if (remaining.length === 0) {
        await this.#assertFence();
        await rm(paths.quarantineDir, { recursive: true, force: true }).catch(() => undefined);
      }
      const nextGeneration = this.barrierGeneration + 1;
      const nextSeq = (plan.audit_seq ?? 1) + 1;
      const snapshot = sealCleanupSnapshot({
        version: 1,
        kind: 'cleanup_plan_snapshot',
        cleanupId: plan.cleanup_id,
        seq: nextSeq,
        planKind: plan.kind,
        barrierDbId: this.barrierDbId,
        manifestHash: manifest.manifestHash,
        state: 'expired',
        barrierGeneration: nextGeneration,
        repairGeneration: this.repairGeneration,
        plannedAt: plan.planned_at,
        leaseUntil: plan.lease_until,
        abortReason: 'lease_expired',
        candidatesHash: sha256Canonical(manifest.candidates),
        fileCount: manifest.candidates.length,
      });
      validateCleanupSnapshot(snapshot);
      const snapPath = paths.snapshotPath(nextSeq, 'expired');
      await this.#assertFence();
      await writePrivateTextDurable(snapPath, canonicalJson(snapshot));
      await chmod(snapPath, 0o600).catch(() => undefined);
      try {
        await this.commitMutation((db, bump) => {
          for (const table of ['proof_consumption_active', 'proof_consumption_history']) {
            db.prepare(
              `UPDATE ${table}
               SET cleanup_state = 'normal', cleanup_id = NULL, cleanup_manifest_hash = NULL
               WHERE cleanup_id = ?`,
            ).run(plan.cleanup_id);
          }
          db.prepare(
            `UPDATE cleanup_plans
             SET state = 'expired', abort_reason = ?, audit_seq = ?, audit_hash = ?, updated_at = ?
             WHERE cleanup_id = ?`,
          ).run('lease_expired', nextSeq, snapshot.auditHash, now, plan.cleanup_id);
          bump();
        });
      } catch (error) {
        const freshPlan = this.db?.prepare('SELECT state FROM cleanup_plans WHERE cleanup_id = ?').get(plan.cleanup_id);
        if (freshPlan?.state !== 'expired') await rm(snapPath, { force: true }).catch(() => undefined);
        throw error;
      }
      expired += 1;
    }
    return expired;
  }

  async planProofCleanup(input = {}) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    const proofKey = input.proofKey;
    if (!proofKey) throw new BarrierError('validation_error', 'proofKey required');
    await this.reconcileProofConsumption({ now });
    const releaseAudits = await listReleaseAudits(this.dataDir);
    const releasedByScopeHold = new Map();
    for (const audit of releaseAudits) {
      const key = `${audit.scopeHash}\u0000${audit.holdToken}`;
      const prev = releasedByScopeHold.get(key);
      const at = typeof audit.releasedAt === 'number' ? audit.releasedAt : 0;
      if (!prev || at < prev) releasedByScopeHold.set(key, at);
    }
    const activeHolds = this.db.prepare(
      "SELECT scope_hash, old_request_id FROM settlement_holds WHERE state IN ('active','in_progress','supersedes') AND revoked_at IS NULL",
    ).all();
    const activeScopes = new Set(activeHolds.map((r) => r.scope_hash));
    const activeOldReq = new Set(activeHolds.map((r) => r.old_request_id));
    const files = await this.#scanProofFiles();
    const candidates = [];
    for (const f of files) {
      if (f.tier !== 'history') continue;
      const r = f.record;
      if (activeScopes.has(r.scopeHash) || activeOldReq.has(r.oldRequestId ?? '')) continue;
      if (r.consumedAt + 10_000 > now) continue;
      const key = `${r.scopeHash}\u0000${r.holdToken}`;
      const releasedAt = releasedByScopeHold.get(key);
      if (releasedAt === undefined || releasedAt + 37 * 24 * 60 * 60 * 1000 > now) continue;
      const rel = this.#relativeProofPath('history', f.fileName);
      candidates.push({
        fileName: f.fileName,
        pathHash: sha256Hex(rel),
        originalPathHash: sha256Hex(rel),
        scopeHash: r.scopeHash,
        holdToken: r.holdToken,
        attempt: r.attempt,
        nonceDigest: r.nonceDigest,
        fileHash: f.fileHash,
        fileSize: f.fileSize,
        kind: 'proof_consumption_history',
        _keyHash: f.keyHash,
        _rel: rel,
      });
    }
    candidates.sort((a, b) => a.fileSize - b.fileSize || a.fileName.localeCompare(b.fileName));
    const selected = candidates.slice(0, 64).map(({ _keyHash, _rel, ...rest }) => ({ ...rest, keyHash: _keyHash }));
    if (selected.length === 0) return { ok: true, plan: null, candidates: 0 };
    const cleanupId = `cln_${randomBytes(16).toString('hex')}`;
    const barrierGeneration = this.barrierGeneration + 1;
    const repairGeneration = this.repairGeneration;
    const leaseUntil = now + 60_000;
    const manifestBody = {
      version: 1,
      kind: 'cleanup_plan_manifest',
      cleanupId,
      planKind: 'cleanup',
      barrierDbId: this.barrierDbId,
      barrierGeneration,
      repairGeneration,
      candidates: selected,
    };
    const manifestHash = cleanupManifestHash(manifestBody);
    const snapshotBody = {
      version: 1,
      kind: 'cleanup_plan_snapshot',
      cleanupId,
      seq: 1,
      planKind: 'cleanup',
      barrierDbId: this.barrierDbId,
      manifestHash,
      state: 'planned',
      barrierGeneration,
      repairGeneration,
      plannedAt: now,
      leaseUntil,
      candidatesHash: sha256Canonical(selected),
      fileCount: selected.length,
    };
    const { manifest, snapshot } = await this.#writeCleanupArtifacts(cleanupId, 'cleanup', manifestBody, snapshotBody);
    const manifestMac = this.#hmacManifest(proofKey, this.#manifestMacFields(
      cleanupId, 'cleanup', manifest.manifestHash, barrierGeneration, repairGeneration, leaseUntil,
    ));
    try {
      await this.commitMutation((db, bump) => {
        const rows = Number(db.prepare('SELECT COUNT(*) AS n FROM cleanup_plans').get()?.n ?? 0);
        if (rows >= 4000) throw new BarrierError('cleanup_plan_capacity_exceeded', 'cleanup_plans 超过 4000 行', true);
        db.prepare(
          `INSERT INTO cleanup_plans(
            cleanup_id, kind, barrier_db_id, barrier_generation, repair_generation,
            manifest_hash, state, lease_until, planned_at, audit_seq, audit_hash, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(cleanupId, 'cleanup', this.barrierDbId, barrierGeneration, repairGeneration,
          manifest.manifestHash, 'planned', leaseUntil, now, 1, snapshot.auditHash, now);
        for (const c of selected) {
          db.prepare(
            `UPDATE proof_consumption_history
             SET cleanup_state = 'planned', cleanup_id = ?, cleanup_manifest_hash = ?
             WHERE nonce_digest = ? AND scope_hash = ? AND hold_token = ? AND attempt = ?`,
          ).run(cleanupId, manifest.manifestHash, c.nonceDigest, c.scopeHash, c.holdToken, c.attempt);
        }
        bump();
      });
    } catch (error) {
      const paths = this.#cleanupPlanPaths(cleanupId);
      await rm(paths.manifestPath, { force: true }).catch(() => undefined);
      await rm(paths.snapshotPath(1, 'planned'), { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      ok: true,
      plan: {
        cleanupId,
        planKind: 'cleanup',
        manifest,
        manifestMac,
        manifestFileHash: rawSha256(Buffer.from(canonicalJson(manifest), 'utf8')),
        barrierDbId: this.barrierDbId,
        barrierGeneration,
        repairGeneration,
        leaseUntil,
      },
      candidates: selected.length,
    };
  }

  async #validatePlanMac(plan, manifest, manifestMac, proofKey) {
    if (!proofKey) throw new BarrierError('proof_cleanup_manifest_invalid', 'proofKey missing', false);
    const expected = this.#hmacManifest(proofKey, this.#manifestMacFields(
      plan.cleanup_id, plan.kind, manifest.manifestHash,
      plan.barrier_generation, plan.repair_generation, plan.lease_until,
    ));
    if (expected !== manifestMac) throw new BarrierError('proof_cleanup_manifest_invalid', 'manifestMac 不匹配', false);
    if (manifest.cleanupId !== plan.cleanup_id || manifest.planKind !== plan.kind
      || manifest.barrierDbId !== this.barrierDbId
      || manifest.barrierGeneration !== plan.barrier_generation
      || manifest.repairGeneration !== plan.repair_generation) {
      throw new BarrierError('proof_cleanup_manifest_invalid', 'manifest 与 DB plan 不一致', false);
    }
  }

  async finalizeProofCleanup(input) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    const { cleanupId, manifestMac, proofKey } = input;
    const plan = this.db.prepare('SELECT * FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
    if (!plan) {
      // maybe finalized snapshot exists after cleanup? return alreadyFinalized if snapshot finalized valid.
      const snapPath = this.#cleanupPlanPaths(cleanupId).snapshotPath(2, 'finalized');
      const raw = await readJsonSafe(snapPath, null);
      if (raw && raw.cleanupId === cleanupId && raw.state === 'finalized') {
        return { finalized: true, alreadyFinalized: true, cleanupId, barrierGeneration: this.barrierGeneration };
      }
      throw new BarrierError('proof_cleanup_generation_changed', 'cleanup plan 不存在/已清理', false);
    }
    const { manifest } = await this.#readCleanupManifest(cleanupId);
    await this.#validatePlanMac(plan, manifest, manifestMac, proofKey);
    if (plan.state === 'finalized') {
      return { finalized: true, alreadyFinalized: true, cleanupId, barrierGeneration: this.barrierGeneration };
    }
    if (plan.state !== 'planned') throw new BarrierError('proof_cleanup_generation_changed', 'cleanup plan 状态非 planned', false);
    if (plan.lease_until !== null && plan.lease_until < now) {
      throw new BarrierError('proof_cleanup_plan_expired', 'cleanup plan lease 已过期', false);
    }
    if (plan.barrier_generation !== this.barrierGeneration) {
      throw new BarrierError('proof_cleanup_generation_changed', 'barrier generation 已变化', false);
    }
    const qDir = this.#cleanupPlanPaths(cleanupId).quarantineDir;
    for (const c of manifest.candidates) {
      const rel = this.#relativeProofPath('history', c.fileName);
      if (c.pathHash !== sha256Hex(rel)) throw new BarrierError('proof_repair_evidence_invalid', 'candidate pathHash 非法', false);
      const orig = this.#resolveReconcileRelative(rel);
      if (await stat(orig).then(() => true, () => false)) {
        throw new BarrierError('proof_cleanup_plan_expired', 'quarantine finalize 前源文件仍在 root', false);
      }
      const qPath = join(qDir, c.fileName);
      const bytes = await readFile(qPath).catch(() => null);
      if (!bytes) throw new BarrierError('proof_repair_evidence_invalid', 'quarantine 文件缺失', false);
      if (rawSha256(bytes) !== c.fileHash || bytes.length !== c.fileSize) {
        throw new BarrierError('proof_repair_evidence_invalid', 'quarantine 文件 hash/size 不匹配', false);
      }
      const activeHold = this.db.prepare(
        "SELECT 1 AS x FROM settlement_holds WHERE scope_hash = ? AND old_request_id IS NOT NULL AND state IN ('active','in_progress','supersedes') AND revoked_at IS NULL",
      ).get(c.scopeHash);
      if (activeHold) throw new BarrierError('proof_repair_evidence_invalid', 'active hold 引用 cleanup candidate', false);
    }
    const nextGeneration = this.barrierGeneration + 1;
    const nextSeq = (plan.audit_seq ?? 1) + 1;
    const resultHash = sha256Canonical({
      v: 1, kind: 'cleanup_result', cleanupId, candidates: manifest.candidates.map((c) => c.fileHash),
    });
    const snapshotBody = {
      version: 1,
      kind: 'cleanup_plan_snapshot',
      cleanupId,
      seq: nextSeq,
      planKind: 'cleanup',
      barrierDbId: this.barrierDbId,
      manifestHash: manifest.manifestHash,
      state: 'finalized',
      barrierGeneration: nextGeneration,
      repairGeneration: this.repairGeneration,
      plannedAt: plan.planned_at,
      leaseUntil: plan.lease_until,
      finalizedAt: now,
      finalizedGeneration: nextGeneration,
      resultHash,
      candidatesHash: sha256Canonical(manifest.candidates),
      fileCount: manifest.candidates.length,
    };
    const snap = sealCleanupSnapshot(snapshotBody);
    const snapPath = this.#cleanupPlanPaths(cleanupId).snapshotPath(nextSeq, 'finalized');
    await this.#assertFence();
    await writeJsonDurable(snapPath, snap);
    await chmod(snapPath, 0o600).catch(() => undefined);
    try {
      await this.commitMutation((db, bump) => {
        const fresh = db.prepare('SELECT * FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
        if (!fresh || fresh.barrier_generation !== this.barrierGeneration) {
          throw new BarrierError('proof_cleanup_generation_changed', 'finalize generation 变化', false);
        }
        for (const c of manifest.candidates) {
          db.prepare(
            `DELETE FROM proof_consumption_history
             WHERE nonce_digest = ? AND scope_hash = ? AND hold_token = ? AND attempt = ? AND cleanup_id = ?`,
          ).run(c.nonceDigest, c.scopeHash, c.holdToken, c.attempt, cleanupId);
          db.prepare('DELETE FROM proof_nonce_digest WHERE nonce_digest = ? AND namespace = ?')
            .run(c.nonceDigest, 'history');
        }
        db.prepare(
          `UPDATE cleanup_plans
           SET state = 'finalized', finalized_at = ?, finalized_generation = ?, result_hash = ?,
               audit_seq = ?, audit_hash = ?, updated_at = ?
           WHERE cleanup_id = ?`,
        ).run(now, nextGeneration, resultHash, nextSeq, snap.auditHash, now, cleanupId);
        bump();
      });
    } catch (error) {
      const freshPlan = this.db?.prepare('SELECT state FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
      if (freshPlan?.state !== 'finalized') await rm(snapPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { finalized: true, alreadyFinalized: false, cleanupId, barrierGeneration: nextGeneration, resultHash };
  }

  async abortProofCleanup(input) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    const { cleanupId, proofKey } = input;
    const plan = this.db.prepare('SELECT * FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
    if (!plan) throw new BarrierError('proof_cleanup_generation_changed', 'cleanup plan 不存在', false);
    if (plan.state === 'finalized') {
      return { ok: true, state: 'finalized', alreadyFinalized: true, barrierGeneration: this.barrierGeneration };
    }
    if (plan.state === 'aborted' || plan.state === 'expired') {
      // 幂等重试必须返回可恢复 manifest（abort commit 后响应丢失 -> coordinator 可恢复 quarantine 文件）。
      const { manifest } = await this.#readCleanupManifest(cleanupId);
      if (plan.kind === 'compaction') await this.#cleanupCompactionChunks(cleanupId, manifest);
      const files = manifest.candidates.map((c) => {
        const rel = this.#relativeProofPath('history', c.fileName);
        const qrel = `proof-consumption/.quarantine/${cleanupId}/${c.fileName}`;
        return {
          cleanupId,
          fileName: c.fileName,
          originalPathHash: sha256Hex(rel),
          quarantinePathHash: sha256Hex(qrel),
          fileHash: c.fileHash,
          fileSize: c.fileSize,
        };
      });
      const issuedAt = now;
      const expiresAt = Math.min(issuedAt + 60_000, leaseCheckExpiry(now));
      const base = {
        v: 1,
        recoveryId: `rec_${randomBytes(12).toString('hex')}`,
        cleanupId,
        kind: plan.kind,
        barrierDbId: this.barrierDbId,
        barrierGeneration: this.barrierGeneration,
        repairGeneration: this.repairGeneration,
        issuedAt,
        expiresAt,
        files,
      };
      const manifestMac = this.#hmacManifest(proofKey, base);
      return {
        ok: true,
        state: plan.state,
        alreadyAborted: true,
        recoveryManifest: { ...base, manifestMac },
        barrierGeneration: this.barrierGeneration,
      };
    }
    const { manifest } = await this.#readCleanupManifest(cleanupId);
    if (plan.kind === 'compaction') await this.#cleanupCompactionChunks(cleanupId, manifest);
    const expired = plan.lease_until !== null && plan.lease_until < now;
    const newState = expired ? 'expired' : 'aborted';
    const reason = expired ? 'lease_expired' : (input.reason ?? 'aborted');
    const nextGeneration = this.barrierGeneration + 1;
    const nextSeq = (plan.audit_seq ?? 1) + 1;
    const snapshotBody = {
      version: 1,
      kind: 'cleanup_plan_snapshot',
      cleanupId,
      seq: nextSeq,
      planKind: plan.kind,
      barrierDbId: this.barrierDbId,
      manifestHash: manifest.manifestHash,
      state: newState,
      barrierGeneration: nextGeneration,
      repairGeneration: this.repairGeneration,
      plannedAt: plan.planned_at,
      leaseUntil: plan.lease_until,
      abortReason: reason,
      candidatesHash: sha256Canonical(manifest.candidates),
      fileCount: manifest.candidates.length,
    };
    const snap = sealCleanupSnapshot(snapshotBody);
    const snapPath = this.#cleanupPlanPaths(cleanupId).snapshotPath(nextSeq, newState);
    await this.#assertFence();
    await writeJsonDurable(snapPath, snap);
    await chmod(snapPath, 0o600).catch(() => undefined);
    try {
      await this.commitMutation((db, bump) => {
        for (const table of ['proof_consumption_active', 'proof_consumption_history']) {
          db.prepare(
            `UPDATE ${table}
             SET cleanup_state = 'normal', cleanup_id = NULL, cleanup_manifest_hash = NULL
             WHERE cleanup_id = ?`,
          ).run(cleanupId);
        }
        db.prepare(
          `UPDATE cleanup_plans
           SET state = ?, abort_reason = ?, audit_seq = ?, audit_hash = ?, updated_at = ?
           WHERE cleanup_id = ?`,
        ).run(newState, reason, nextSeq, snap.auditHash, now, cleanupId);
        bump();
      });
    } catch (error) {
      const freshPlan = this.db?.prepare('SELECT state FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
      if (freshPlan?.state !== newState) await rm(snapPath, { force: true }).catch(() => undefined);
      throw error;
    }
    const files = manifest.candidates.map((c) => {
      const rel = this.#relativeProofPath('history', c.fileName);
      const qrel = `proof-consumption/.quarantine/${cleanupId}/${c.fileName}`;
      return {
        cleanupId,
        fileName: c.fileName,
        originalPathHash: sha256Hex(rel),
        quarantinePathHash: sha256Hex(qrel),
        fileHash: c.fileHash,
        fileSize: c.fileSize,
      };
    });
    const issuedAt = now;
    const expiresAt = Math.min(issuedAt + 60_000, leaseCheckExpiry(now));
    const base = {
      v: 1,
      recoveryId: `rec_${randomBytes(12).toString('hex')}`,
      cleanupId,
      kind: plan.kind,
      barrierDbId: this.barrierDbId,
      barrierGeneration: nextGeneration,
      repairGeneration: this.repairGeneration,
      issuedAt,
      expiresAt,
      files,
    };
    const manifestMac = this.#hmacManifest(proofKey, base);
    return { ok: true, state: newState, recoveryManifest: { ...base, manifestMac }, barrierGeneration: nextGeneration };
  }

  async planProofCompaction(input = {}) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    const proofKey = input.proofKey;
    if (!proofKey) throw new BarrierError('validation_error', 'proofKey required');
    await this.reconcileProofConsumption({ now });
    const files = await this.#scanProofFiles();
    const activeHolds = this.db.prepare(
      "SELECT scope_hash, old_request_id FROM settlement_holds WHERE state IN ('active','in_progress','supersedes') AND revoked_at IS NULL",
    ).all();
    const activeScopes = new Set(activeHolds.map((r) => r.scope_hash));
    const activeOldReq = new Set(activeHolds.map((r) => r.old_request_id));
    const eligible = files.filter((f) => f.tier === 'history'
      && f.record.consumedAt + 10_000 <= now
      && !activeScopes.has(f.record.scopeHash)
      && !activeOldReq.has(f.record.oldRequestId ?? ''));
    // group by hostHash = sha256(canonical({v:1,scopeHash,holdToken}))
    const byHost = new Map();
    for (const f of eligible) {
      const hostHash = sha256Canonical({ v: 1, scopeHash: f.record.scopeHash, holdToken: f.record.holdToken });
      const entry = byHost.get(hostHash) ?? { hostHash, scopeHash: f.record.scopeHash, holdToken: f.record.holdToken, files: [] };
      entry.files.push(f);
      byHost.set(hostHash, entry);
    }
    if (byHost.size === 0) return { ok: true, plan: null, candidates: 0 };
    // build existing chunk max seq per host
    const chunkDir = this.paths.proofCompactedDir;
    const existingChunks = await readdir(chunkDir, { withFileTypes: true }).catch(() => []);
    const maxSeqByHost = new Map();
    for (const entry of existingChunks) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const m = /^([0-9a-f]{64})-(\d{8})\.json$/.exec(entry.name);
      if (!m) continue;
      const hostHash = m[1];
      const seq = Number(m[2]);
      maxSeqByHost.set(hostHash, Math.max(maxSeqByHost.get(hostHash) ?? 0, seq));
    }
    const selected = [];
    const chunkTargets = [];
    for (const hostEntry of [...byHost.values()].sort((a, b) => a.hostHash.localeCompare(b.hostHash))) {
      const sorted = hostEntry.files.sort((a, b) => a.record.consumedAt - b.record.consumedAt || a.fileName.localeCompare(b.fileName));
      let chunkSeq = (maxSeqByHost.get(hostEntry.hostHash) ?? 0) + 1;
      const take = sorted.slice(0, 64 - selected.length);
      for (let index = 0; index < take.length; index += 8) {
        const group = take.slice(index, index + 8);
        if (group.length === 0) break;
        const sourceKeyHashes = [];
        for (const f of group) {
          const rel = this.#relativeProofPath('history', f.fileName);
          selected.push({
            fileName: f.fileName,
            pathHash: sha256Hex(rel),
            originalPathHash: sha256Hex(rel),
            scopeHash: f.record.scopeHash,
            holdToken: f.record.holdToken,
            attempt: f.record.attempt,
            nonceDigest: f.record.nonceDigest,
            fileHash: f.fileHash,
            fileSize: f.fileSize,
            kind: 'proof_consumption_history',
            keyHash: f.keyHash,
          });
          sourceKeyHashes.push(f.keyHash);
        }
        chunkTargets.push({
          hostHash: hostEntry.hostHash,
          scopeHash: hostEntry.scopeHash,
          holdToken: hostEntry.holdToken,
          chunkSeq,
          sourceKeyHashes,
        });
        chunkSeq += 1;
      }
      if (selected.length >= 64) break;
    }
    if (selected.length === 0) return { ok: true, plan: null, candidates: 0 };
    const cleanupId = `cln_${randomBytes(16).toString('hex')}`;
    const barrierGeneration = this.barrierGeneration + 1;
    const repairGeneration = this.repairGeneration;
    const leaseUntil = now + 60_000;
    const manifestBody = {
      version: 1,
      kind: 'cleanup_plan_manifest',
      cleanupId,
      planKind: 'compaction',
      barrierDbId: this.barrierDbId,
      barrierGeneration,
      repairGeneration,
      candidates: selected,
      chunkTargets,
    };
    const manifestHash = cleanupManifestHash(manifestBody);
    const snapshotBody = {
      version: 1,
      kind: 'cleanup_plan_snapshot',
      cleanupId,
      seq: 1,
      planKind: 'compaction',
      barrierDbId: this.barrierDbId,
      manifestHash,
      state: 'compacting',
      barrierGeneration,
      repairGeneration,
      plannedAt: now,
      leaseUntil,
      candidatesHash: sha256Canonical(selected),
      fileCount: selected.length,
    };
    const { manifest, snapshot } = await this.#writeCleanupArtifacts(cleanupId, 'compaction', manifestBody, snapshotBody);
    const manifestMac = this.#hmacManifest(proofKey, this.#manifestMacFields(
      cleanupId, 'compaction', manifest.manifestHash, barrierGeneration, repairGeneration, leaseUntil,
    ));
    try {
      await this.commitMutation((db, bump) => {
        db.prepare(
          `INSERT INTO cleanup_plans(
            cleanup_id, kind, barrier_db_id, barrier_generation, repair_generation,
            manifest_hash, state, lease_until, planned_at, audit_seq, audit_hash, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(cleanupId, 'compaction', this.barrierDbId, barrierGeneration, repairGeneration,
          manifest.manifestHash, 'compacting', leaseUntil, now, 1, snapshot.auditHash, now);
        for (const c of selected) {
          db.prepare(
            `UPDATE proof_consumption_history
             SET cleanup_state = 'compacting', cleanup_id = ?, cleanup_manifest_hash = ?
             WHERE nonce_digest = ? AND scope_hash = ? AND hold_token = ? AND attempt = ?`,
          ).run(cleanupId, manifest.manifestHash, c.nonceDigest, c.scopeHash, c.holdToken, c.attempt);
        }
        bump();
      });
    } catch (error) {
      const paths = this.#cleanupPlanPaths(cleanupId);
      await rm(paths.manifestPath, { force: true }).catch(() => undefined);
      await rm(paths.snapshotPath(1, 'compacting'), { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      ok: true,
      plan: {
        cleanupId,
        planKind: 'compaction',
        manifest,
        manifestMac,
        manifestFileHash: rawSha256(Buffer.from(canonicalJson(manifest), 'utf8')),
        barrierDbId: this.barrierDbId,
        barrierGeneration,
        repairGeneration,
        leaseUntil,
        chunkTargets,
      },
      candidates: selected.length,
    };
  }

  async finalizeProofCompaction(input) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = input.now ?? this.now();
    const { cleanupId, manifestMac, proofKey } = input;
    const plan = this.db.prepare('SELECT * FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
    if (!plan) throw new BarrierError('proof_cleanup_generation_changed', 'compaction plan 不存在', false);
    const { manifest } = await this.#readCleanupManifest(cleanupId);
    await this.#validatePlanMac(plan, manifest, manifestMac, proofKey);
    if (plan.state === 'finalized') {
      return { finalized: true, alreadyFinalized: true, cleanupId, barrierGeneration: this.barrierGeneration };
    }
    if (plan.state !== 'compacting') throw new BarrierError('proof_cleanup_generation_changed', 'compaction plan 状态非 compacting', false);
    if (plan.barrier_generation !== this.barrierGeneration) {
      throw new BarrierError('proof_cleanup_generation_changed', 'compaction generation 已变化', false);
    }
    if (plan.lease_until !== null && plan.lease_until < now) {
      throw new BarrierError('proof_cleanup_plan_expired', 'compaction lease 过期', false);
    }
    const qDir = this.#cleanupPlanPaths(cleanupId).quarantineDir;
    const chunkTargets = manifest.chunkTargets ?? [];
    const chunkFiles = [];
    const nonceDigests = new Set();
    for (const target of chunkTargets) {
      const chunkPath = join(this.paths.proofCompactedDir, `${target.hostHash}-${String(target.chunkSeq).padStart(8, '0')}.json`);
      let raw;
      try { raw = await readFile(chunkPath, 'utf8'); } catch {
        throw new BarrierError('proof_compaction_invalid', 'compacted chunk 缺失', false);
      }
      const record = JSON.parse(raw);
      try {
        validateCompactedChunk(record, basename(chunkPath));
      } catch (error) {
        throw new BarrierError('proof_compaction_invalid', error.message, false);
      }
      const candidateByKey = new Map(manifest.candidates.map((c) => [c.keyHash, c]));
      const expectedEntries = [];
      for (const keyHash of target.sourceKeyHashes) {
        const c = candidateByKey.get(keyHash);
        if (!c) throw new BarrierError('proof_compaction_invalid', 'chunk source key 不在 manifest', false);
        const qPath = join(qDir, c.fileName);
        const bytes = await readFile(qPath).catch(() => null);
        if (!bytes) throw new BarrierError('proof_compaction_invalid', 'compaction source 不在 quarantine', false);
        if (rawSha256(bytes) !== c.fileHash || bytes.length !== c.fileSize) {
          throw new BarrierError('proof_compaction_invalid', 'compaction source hash 不匹配', false);
        }
        const rec = JSON.parse(bytes.toString('utf8'));
        expectedEntries.push({
          nonceDigest: rec.nonceDigest,
          attempt: rec.attempt,
          outcome: rec.outcome,
          evidenceHash: rec.evidenceHash,
          auditDigest: rec.auditDigest,
          consumedAt: rec.consumedAt,
        });
        if (nonceDigests.has(rec.nonceDigest)) {
          throw new BarrierError('proof_consumption_corrupt', 'compaction 跨文件重复 nonceDigest', false);
        }
        nonceDigests.add(rec.nonceDigest);
      }
      if (sha256Canonical(record.entries) !== sha256Canonical(expectedEntries)) {
        throw new BarrierError('proof_compaction_invalid', 'compacted chunk entries 与源文件不一致', false);
      }
      chunkFiles.push({ chunkPath, record });
    }
    const nextGeneration = this.barrierGeneration + 1;
    const nextSeq = (plan.audit_seq ?? 1) + 1;
    const resultHash = sha256Canonical({
      v: 1, kind: 'compaction_result', cleanupId,
      chunks: chunkFiles.map((c) => sha256Canonical(c.record)),
    });
    const snapshotBody = {
      version: 1,
      kind: 'cleanup_plan_snapshot',
      cleanupId,
      seq: nextSeq,
      planKind: 'compaction',
      barrierDbId: this.barrierDbId,
      manifestHash: manifest.manifestHash,
      state: 'finalized',
      barrierGeneration: nextGeneration,
      repairGeneration: this.repairGeneration,
      plannedAt: plan.planned_at,
      leaseUntil: plan.lease_until,
      finalizedAt: now,
      finalizedGeneration: nextGeneration,
      resultHash,
      candidatesHash: sha256Canonical(manifest.candidates),
      fileCount: manifest.candidates.length,
    };
    const snap = sealCleanupSnapshot(snapshotBody);
    const snapPath = this.#cleanupPlanPaths(cleanupId).snapshotPath(nextSeq, 'finalized');
    await this.#assertFence();
    await writeJsonDurable(snapPath, snap);
    await chmod(snapPath, 0o600).catch(() => undefined);
    try {
      await this.commitMutation((db, bump) => {
        const fresh = db.prepare('SELECT * FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
        if (!fresh || fresh.barrier_generation !== this.barrierGeneration) {
          throw new BarrierError('proof_cleanup_generation_changed', 'finalize generation 变化', false);
        }
        for (const c of manifest.candidates) {
          db.prepare(
            `DELETE FROM proof_consumption_history
             WHERE nonce_digest = ? AND scope_hash = ? AND hold_token = ? AND attempt = ? AND cleanup_id = ?`,
          ).run(c.nonceDigest, c.scopeHash, c.holdToken, c.attempt, cleanupId);
          db.prepare('DELETE FROM proof_nonce_digest WHERE nonce_digest = ? AND namespace = ?')
            .run(c.nonceDigest, 'history');
        }
        db.prepare(
          `UPDATE cleanup_plans
           SET state = 'finalized', finalized_at = ?, finalized_generation = ?, result_hash = ?,
               audit_seq = ?, audit_hash = ?, updated_at = ?
           WHERE cleanup_id = ?`,
        ).run(now, nextGeneration, resultHash, nextSeq, snap.auditHash, now, cleanupId);
        bump();
      });
    } catch (error) {
      const freshPlan = this.db?.prepare('SELECT state FROM cleanup_plans WHERE cleanup_id = ?').get(cleanupId);
      if (freshPlan?.state !== 'finalized') await rm(snapPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { finalized: true, alreadyFinalized: false, cleanupId, barrierGeneration: nextGeneration, resultHash };
  }


  /** 维护入口：释放审计 active→history 迁移、history→.compacted 压缩与 rollup（§2.5）。 */
  async compactReleasedAudits(options = {}) {
    this.ensureHealthy();
    await this.#assertFence();
    const now = options.now ?? this.now();
    if (options.force) return this.#compactReleasedHistoryBatch(now);
    if (options.rollup) return this.#rollupOldestReleasedChunk(now);
    await this.#reclaimReleasedAuditCapacity(now);
    return true;
  }

  async #readReleaseAuditDir(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') entries = [];
      else throw new BarrierError('barrier_corrupt', 'release audit 目录读取失败', false);
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      const raw = await readJsonSafe(path, null);
      if (!raw) throw new BarrierError('barrier_corrupt', 'release audit 不可读');
      try { validateReleaseAudit(raw); } catch (error) {
        if (error instanceof BarrierError) throw error;
        throw new BarrierError(error?.code ?? 'barrier_corrupt', error?.message ?? 'release audit 损坏');
      }
      out.push({ fileName: entry.name, path, audit: raw });
    }
    out.sort((a, b) => (a.audit.releasedAt - b.audit.releasedAt)
      || a.audit.releaseIdHash.localeCompare(b.audit.releaseIdHash));
    return out;
  }

  async #readReleasedCompactedChunks() {
    const dir = this.paths.releasedCompactedDir;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') entries = [];
      else throw new BarrierError('barrier_corrupt', 'released compacted 目录读取失败', false);
    }
    const chunks = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      const raw = await readJsonSafe(path, null);
      if (!raw) throw new BarrierError('barrier_corrupt', `released compacted chunk 不可读 ${entry.name}`);
      try { validateReleasedCompactedChunk(raw, entry.name); } catch (error) {
        throw error instanceof BarrierError ? error : new BarrierError(error?.code ?? 'barrier_corrupt', error?.message ?? 'released compacted 损坏');
      }
      chunks.push({ fileName: entry.name, path, chunk: raw });
    }
    chunks.sort((a, b) => a.chunk.chunkSeq - b.chunk.chunkSeq);
    return chunks;
  }

  async #readReleasedRollup() {
    const path = this.paths.releasedRollupPath;
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { rollup: null, rawDigest: '0'.repeat(64), path };
      throw new BarrierError('barrier_corrupt', 'released rollup 读取失败', false);
    }
    let raw;
    try {
      raw = JSON.parse(text);
      validateReleasedRollup(raw);
    } catch (error) {
      if (error instanceof BarrierError) throw error;
      throw new BarrierError('barrier_corrupt', error?.message ?? 'released rollup 损坏', false);
    }
    return { rollup: raw, rawDigest: rawSha256(Buffer.from(text, 'utf8')), path };
  }

  async #compactReleasedHistoryBatch(_now) {
    await ensurePrivateDir(this.paths.releasedHistoryDir);
    await ensurePrivateDir(this.paths.releasedCompactedDir);
    const chunks = await this.#readReleasedCompactedChunks();
    const { rollup } = await this.#readReleasedRollup();
    const chunkBytes = chunks.reduce((sum, c) => sum + Buffer.byteLength(JSON.stringify(c.chunk), 'utf8'), 0);
    if (chunks.length >= RELEASED_COMPACTED_MAX_FILES || chunkBytes >= RELEASED_COMPACTED_MAX_BYTES) return false;
    const compactedIds = new Set();
    for (const c of chunks) for (const e of c.chunk.entries) compactedIds.add(e.releaseIdHash);
    const history = await this.#readReleaseAuditDir(this.paths.releasedHistoryDir);
    // Crash recovery: chunk 已持久化但源 history 尚未删除 -> 清理重复 history。
    for (const item of history) {
      if (compactedIds.has(item.audit.releaseIdHash)) {
        await this.#assertFence();
        await rm(item.path, { force: true }).catch(() => undefined);
      }
    }
    const remaining = history.filter((item) => !compactedIds.has(item.audit.releaseIdHash));
    if (remaining.length === 0) return false;
    let nextSeq = Math.max(0, rollup?.lastRolledChunkSeq ?? 0, ...chunks.map((c) => c.chunk.chunkSeq)) + 1;
    let selected = [];
    for (const item of remaining) {
      if (selected.length >= RELEASED_COMPACTED_CHUNK_MAX_ENTRIES) break;
      const candidate = [
        ...selected.map((s) => releasedAuditEntryOf(s.audit)),
        releasedAuditEntryOf(item.audit),
      ];
      const sealedCandidate = sealReleasedCompactedChunk({
        version: 1,
        kind: 'barrier_released_compacted',
        chunkSeq: nextSeq,
        chunkCount: candidate.length,
        entries: candidate,
      });
      if (sealedCandidate.byteLength > RELEASED_COMPACTED_CHUNK_MAX_BYTES) {
        if (selected.length === 0) throw new BarrierError('barrier_corrupt', 'release audit 超过 compacted entry 上限');
        break;
      }
      selected.push(item);
    }
    if (selected.length === 0) return false;
    const entries = selected.map((s) => releasedAuditEntryOf(s.audit));
    const sealed = sealReleasedCompactedChunk({
      version: 1,
      kind: 'barrier_released_compacted',
      chunkSeq: nextSeq,
      chunkCount: entries.length,
      entries,
    });
    validateReleasedCompactedChunk(sealed, `${String(nextSeq).padStart(8, '0')}.json`);
    const path = join(this.paths.releasedCompactedDir, `${String(nextSeq).padStart(8, '0')}.json`);
    const incomingBytes = Buffer.byteLength(JSON.stringify(sealed), 'utf8');
    if (chunks.length + 1 > RELEASED_COMPACTED_MAX_FILES
      || chunkBytes + incomingBytes > RELEASED_COMPACTED_MAX_BYTES) {
      return false;
    }
    await this.#assertFence();
    await writeJsonDurable(path, sealed);
    await chmod(path, 0o600).catch(() => undefined);
    await fsyncDir(this.paths.releasedCompactedDir);
    for (const item of selected) {
      await this.#assertFence();
      await rm(item.path, { force: true }).catch(() => undefined);
    }
    await fsyncDir(this.paths.releasedHistoryDir);
    return true;
  }

  async #rollupOldestReleasedChunk(now) {
    await ensurePrivateDir(this.paths.releasedCompactedDir);
    const { rollup: existing, rawDigest, path: rollupPath } = await this.#readReleasedRollup();
    const chunks = await this.#readReleasedCompactedChunks();
    const lastRolled = existing?.lastRolledChunkSeq ?? 0;
    // crash 恢复：rollup 已覆盖的旧 chunk 幂等清理。
    const remaining = [];
    for (const c of chunks) {
      if (c.chunk.chunkSeq <= lastRolled) {
        await this.#assertFence();
        await rm(c.path, { force: true }).catch(() => undefined);
      } else {
        remaining.push(c);
      }
    }
    if (remaining.length === 0) return false;
    const chunk = remaining[0];
    const cache = {};
    for (const entry of chunk.chunk.entries) {
      if (!(await this.#hasIndependentReleaseEvidence(entry, cache))) {
        this.warnings.add('released_terminal_evidence_missing');
        return false;
      }
    }
    const base = existing ?? releasedRollupGenesis(this.barrierDbId, now);
    const day = Math.floor(now / 86400000);
    const prevEpochRoot = base.rootHash ?? '0'.repeat(64);
    const entries = chunk.chunk.entries;
    const entryReasons = entries.map((e) => e.releaseReason).sort();
    const releaseReasonDigest = sha256Hex(`barrier-released-reasons-v1\n${canonicalJson({
      previous: base.releaseReasonDigest ?? '0'.repeat(64),
      reasons: entryReasons,
    })}`);
    const epochs = [...(base.epochs ?? [])].map((e) => ({ ...e }));
    const chunkEpochRoot = sha256Hex(`barrier-released-epoch-root-v1\n${canonicalJson({
      epochSeq: day,
      previousRoot: epochs.find((e) => e.epochSeq === day)?.epochRoot ?? '0'.repeat(64),
      entries: entries.map((e) => releasedAuditEntryOf(e)),
    })}`);
    const oldest = Math.min(...entries.map((e) => e.releasedAt));
    const newest = Math.max(...entries.map((e) => e.releasedAt));
    const existingEpoch = epochs.find((e) => e.epochSeq === day);
    if (existingEpoch) {
      existingEpoch.entryCount += entries.length;
      existingEpoch.rolledChunkCount += 1;
      existingEpoch.oldestReleasedAt = Math.min(existingEpoch.oldestReleasedAt ?? oldest, oldest);
      existingEpoch.newestReleasedAt = Math.max(existingEpoch.newestReleasedAt ?? newest, newest);
      existingEpoch.lastChunkSeq = chunk.chunk.chunkSeq;
      existingEpoch.epochRoot = chunkEpochRoot;
    } else {
      epochs.push({
        epochSeq: day,
        epochRoot: chunkEpochRoot,
        entryCount: entries.length,
        rolledChunkCount: 1,
        oldestReleasedAt: oldest,
        newestReleasedAt: newest,
        lastChunkSeq: chunk.chunk.chunkSeq,
      });
    }
    epochs.sort((a, b) => a.epochSeq - b.epochSeq);
    let prunedThroughEpochSeq = base.prunedThroughEpochSeq ?? 0;
    let prunedThroughEpochDigest = base.prunedThroughEpochDigest ?? '0'.repeat(64);
    const keep = epochs.filter((e) => e.epochSeq >= day - 36);
    for (const old of epochs.filter((e) => e.epochSeq < day - 36)) {
      prunedThroughEpochDigest = sha256Hex(`barrier-released-epoch-prune-v1\n${canonicalJson({
        previous: prunedThroughEpochDigest,
        epochSeq: old.epochSeq,
        epochRoot: old.epochRoot,
        entryCount: old.entryCount,
      })}`);
      prunedThroughEpochSeq = Math.max(prunedThroughEpochSeq, old.epochSeq);
    }
    const entryCount = keep.reduce((sum, e) => sum + e.entryCount, 0);
    const rolledChunkCount = keep.reduce((sum, e) => sum + e.rolledChunkCount, 0);
    const allOldest = Math.min(...keep.map((e) => e.oldestReleasedAt).filter((v) => typeof v === 'number'));
    const allNewest = Math.max(...keep.map((e) => e.newestReleasedAt).filter((v) => typeof v === 'number'));
    const record = {
      version: 1,
      kind: 'barrier_released_rollup',
      barrierDbId: this.barrierDbId,
      rollupSeq: (base.rollupSeq ?? 0) + 1,
      epochSeq: day,
      previousRollupDigest: rawDigest,
      previousEpochRoot: prevEpochRoot,
      auditDigest: base.auditDigest ?? '0'.repeat(64),
      entryCount,
      rolledChunkCount,
      oldestReleasedAt: Number.isFinite(allOldest) ? allOldest : null,
      newestReleasedAt: Number.isFinite(allNewest) ? allNewest : null,
      releaseReasonDigest,
      lastRolledChunkSeq: chunk.chunk.chunkSeq,
      prunedThroughEpochSeq,
      prunedThroughEpochDigest,
      epochs: keep,
      updatedAt: now,
    };
    const sealed = sealReleasedRollup(record);
    validateReleasedRollup(sealed);
    await this.#assertFence();
    await writeJsonDurable(rollupPath, sealed);
    await chmod(rollupPath, 0o600).catch(() => undefined);
    await fsyncDir(join(this.paths.reconcileDir, 'barrier-released'));
    await this.#assertFence();
    await rm(chunk.path, { force: true }).catch(() => undefined);
    await fsyncDir(this.paths.releasedCompactedDir);
    return true;
  }

  async #reclaimReleasedAuditCapacity(now) {
    await ensurePrivateDir(this.paths.releasedActiveDir);
    await ensurePrivateDir(this.paths.releasedHistoryDir);
    const maxHistoryFiles = BARRIER_RELEASE_HISTORY_FILES;
    const maxHistoryBytes = BARRIER_RELEASE_HISTORY_BYTES;
    const moveActiveToHistory = async (needSlots = 0) => {
      const active = await this.#readReleaseAuditDir(this.paths.releasedActiveDir);
      let histStat = await dirSummary(this.paths.releasedHistoryDir);
      for (const item of active) {
        if (needSlots > 0 && histStat.files < needSlots) break;
        if (histStat.files + 1 > maxHistoryFiles || histStat.bytes + 1024 > maxHistoryBytes) break;
        const dest = join(this.paths.releasedHistoryDir, item.fileName);
        await this.#assertFence();
        await rename(item.path, dest);
        await chmod(dest, 0o600).catch(() => undefined);
        histStat = { files: histStat.files + 1, bytes: histStat.bytes + 1024 };
        needSlots = Math.max(0, needSlots - 1);
      }
      await fsyncDir(this.paths.releasedHistoryDir).catch(() => undefined);
      await fsyncDir(this.paths.releasedActiveDir).catch(() => undefined);
    };
    const activeStat = await dirSummary(this.paths.releasedActiveDir);
    const activeFull = activeStat.files + 1 > BARRIER_RELEASE_ACTIVE_FILES
      || activeStat.bytes + 1024 > BARRIER_RELEASE_ACTIVE_BYTES;
    if (!activeFull) return;
    // active 满：先把 active 审计迁入 history；history 满则压缩旧 history 到 .compacted。
    let histStat = await dirSummary(this.paths.releasedHistoryDir);
    const historyNeedsSpace = histStat.files + 1 > maxHistoryFiles || histStat.bytes + 1024 > maxHistoryBytes;
    if (historyNeedsSpace) {
      for (let i = 0; i < 64; i += 1) {
        const compacted = await this.#compactReleasedHistoryBatch(now);
        if (!compacted) {
          const rolled = await this.#rollupOldestReleasedChunk(now).catch(() => false);
          if (!rolled) break;
          continue;
        }
        histStat = await dirSummary(this.paths.releasedHistoryDir);
        if (histStat.files + 1 <= maxHistoryFiles && histStat.bytes + 1024 <= maxHistoryBytes) break;
      }
    }
    await moveActiveToHistory(1);
    // 仍需释放 active 槽：持续迁移（含压缩 history）。
    for (let i = 0; i < 64; i += 1) {
      const after = await dirSummary(this.paths.releasedActiveDir);
      if (after.files + 1 <= BARRIER_RELEASE_ACTIVE_FILES && after.bytes + 1024 <= BARRIER_RELEASE_ACTIVE_BYTES) return;
      histStat = await dirSummary(this.paths.releasedHistoryDir);
      if (histStat.files + 1 > maxHistoryFiles || histStat.bytes + 1024 > maxHistoryBytes) {
        const compacted = await this.#compactReleasedHistoryBatch(now);
        if (!compacted) {
          const rolled = await this.#rollupOldestReleasedChunk(now).catch(() => false);
          if (!rolled) break;
        }
      }
      const before = (await dirSummary(this.paths.releasedActiveDir)).files;
      await moveActiveToHistory(1);
      const nowFiles = (await dirSummary(this.paths.releasedActiveDir)).files;
      if (nowFiles >= before) break;
    }
  }

  async #readStrictEvidenceJson(path) {
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new BarrierError('barrier_corrupt', 'release 证据读取失败', false);
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not object');
      }
      return parsed;
    } catch {
      throw new BarrierError('barrier_corrupt', 'release 证据 JSON 损坏', false);
    }
  }

  async #readJsonDirStrict(dir, filterName = () => true) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw new BarrierError('barrier_corrupt', 'release 证据目录读取失败', false);
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
      if (!filterName(entry.name)) continue;
      const raw = await this.#readStrictEvidenceJson(join(dir, entry.name));
      if (raw) out.push({ name: entry.name, raw });
    }
    return out;
  }

  async #readReleaseEvidenceCaches() {
    const doneDir = join(this.dataDir, 'reconcile', 'done');
    const settled = [];
    for (const { raw } of await this.#readJsonDirStrict(doneDir, (n) => n.startsWith('settled-'))) {
      if (raw.kind !== 'settle_audit') continue;
      settled.push(raw);
    }
    const deadDone = [];
    for (const { raw } of await this.#readJsonDirStrict(doneDir, (n) => n.startsWith('dead-'))) {
      if (raw.kind === 'dead_settlement_done') deadDone.push(raw);
    }
    const terminal = [];
    const termDir = join(this.dataDir, 'outbox', 'reintent-terminal');
    for (const { raw } of await this.#readJsonDirStrict(termDir)) {
      try { validateReintentTerminalSummary(raw); } catch { continue; }
      terminal.push(raw);
    }
    const conflicts = [];
    for (const { raw } of await this.#readJsonDirStrict(join(this.paths.reconcileDir, 'conflicts'))) {
      if (raw.state === 'conflict_terminal') conflicts.push(raw);
    }
    const outboxRequests = new Set();
    const outboxStates = new Map();
    for (const dir of [join(this.dataDir, 'outbox'), join(this.dataDir, 'outbox', 'dead')]) {
      for (const { raw } of await this.#readJsonDirStrict(dir)) {
        if (typeof raw.requestId === 'string') {
          outboxRequests.add(raw.requestId);
          if (!outboxStates.has(raw.requestId)) outboxStates.set(raw.requestId, []);
          outboxStates.get(raw.requestId).push(raw);
        }
      }
    }
    const intents = [];
    for (const { raw } of await this.#readJsonDirStrict(join(this.dataDir, 'outbox', 'reintent'))) {
      if (raw.version === 1 && raw.kind === 'reintent') intents.push(raw);
    }
    const reintentDone = [];
    for (const { raw } of await this.#readJsonDirStrict(join(this.dataDir, 'outbox', 'reconcile', 'done'), (n) => n.startsWith('reintent-'))) {
      if (raw.version === 1 && raw.kind === 'reintent_done') reintentDone.push(raw);
    }
    return { settled, deadDone, terminal, conflicts, outboxRequests, outboxStates, intents, reintentDone };
  }

  #releaseEvidenceMatchesSettle(entry, hold, releaseReason, evidence, caches) {
    const expectedOutcome = releaseReason === 'settled_committed' ? 'committed' : 'not_committed';
    const auditDigest = evidence?.auditDigest;
    if (typeof auditDigest !== 'string' || !/^[0-9a-f]{64}$/.test(auditDigest)) return false;
    return caches.settled.some((a) => a.kind === 'settle_audit'
      && a.outcome === expectedOutcome
      && a.scopeHash === hold.scopeHash
      && a.oldRequestId === hold.oldRequestId
      && a.holdToken === hold.holdToken
      && a.attempt === hold.attempt
      && a.evidenceHash === hold.evidenceHash
      && a.auditDigest === auditDigest);
  }

  async #verifyReleaseAuthorization(hold, releaseReason, evidence) {
    const caches = await this.#readReleaseEvidenceCaches();
    if (releaseReason === 'settled_committed') {
      if (hold.outcome !== 'committed' && hold.phase !== 'reintent-authority-committed') {
        throw new BarrierError('hold_release_not_authorized', 'settled_committed hold 未提交');
      }
      if (!this.#releaseEvidenceMatchesSettle(hold, hold, releaseReason, evidence, caches)) {
        throw new BarrierError('hold_release_not_authorized', 'settled_committed 缺少匹配 durable settle audit');
      }
      return;
    }
    if (releaseReason === 'restore_active_retry' || releaseReason === 'restore_dead') {
      if (hold.outcome === 'committed') {
        throw new BarrierError('hold_release_not_authorized', 'committed hold 不允许 restore release');
      }
      if (hold.outcome === 'pending') {
        // pending restore：验证 outbox 权威当前状态仍处于可执行/待恢复语义（无 ambiguous possibleCommit/hold）。
        const candidates = caches.outboxStates.get(hold.oldRequestId) ?? [];
        const matching = candidates.some((item) => item.meta?.capabilityScope?.scopeHash === hold.scopeHash);
        if (!matching) {
          throw new BarrierError('hold_release_not_authorized', 'pending restore 缺少匹配 outbox 状态证据');
        }
        const valid = candidates.some((item) => {
          if (item.meta?.capabilityScope?.scopeHash !== hold.scopeHash) return false;
          if (item.reconcileHold?.version === 1 || item.reintentIntent !== undefined) return false;
          if (item.ambiguousUnresolved?.possibleCommit === true || item.lastFailure?.possibleCommit === true) return false;
          if (releaseReason === 'restore_dead') return item.state === 'dead';
          return item.state === undefined || item.state === 'active' || item.state === 'pending';
        });
        if (!valid) throw new BarrierError('hold_release_not_authorized', 'pending restore outbox 状态不允许恢复');
        return;
      }
      if (hold.outcome !== 'not_committed') {
        throw new BarrierError('hold_release_not_authorized', `${releaseReason} 证据不足`);
      }
      if (!this.#releaseEvidenceMatchesSettle(hold, hold, releaseReason, evidence, caches)) {
        throw new BarrierError('hold_release_not_authorized', `${releaseReason} 缺少匹配 durable settle audit`);
      }
      return;
    }
    if (releaseReason === 's2_supersedes') {
      const opId = evidence?.reintentOpId;
      if (typeof opId !== 'string' || !opId || hold.phase !== 'reintent-ab-committed'
        || (hold.reintentOpId && hold.reintentOpId !== opId)) {
        throw new BarrierError('hold_release_not_authorized', 's2_supersedes 映射未持久化或 opId 不匹配');
      }
      const intentMatch = caches.intents.some((intent) => (
        intent.oldLineageRootId === hold.oldLineageRootId
        && intent.reintentKey === hold.reintentKey
        && intent.settlementHold && intent.settlementHold.phase !== 'installing'
        && intent.settlementHold.scopeHash === hold.scopeHash
        && intent.settlementHold.holdToken === hold.holdToken
        && intent.settlementHold.attempt === hold.attempt
        && intent.ab && intent.ab.opId === opId
        && ['ab-committed', 'old-retired', 'new-active', 'authority_committed'].includes(intent.status)
      ));
      const doneMatch = caches.reintentDone.some((done) => done.opId === opId
        && (done.outcome === 'completed' || done.outcome === 'authority_committed'));
      if (!intentMatch && !doneMatch) {
        throw new BarrierError('hold_release_not_authorized', 's2_supersedes 缺少 durable op record/done 证据');
      }
      return;
    }
    if (releaseReason === 'terminal') {
      const digest = evidence?.terminalDigest;
      if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
        throw new BarrierError('hold_release_not_authorized', 'terminal 证据 digest 缺失/非法');
      }
      const summary = caches.terminal.find((s) => sha256Hex(canonicalJson(s)) === digest);
      if (!summary
        || (hold.reintentKey && summary.reintentKey !== hold.reintentKey)
        || (hold.oldLineageRootId && summary.oldLineageRootId !== hold.oldLineageRootId)) {
        throw new BarrierError('hold_release_not_authorized', 'terminal 缺少匹配 durable summary');
      }
      const markerMatch = caches.conflicts.some((marker) => (
        marker.state === 'conflict_terminal'
        && (marker.keyHash === hold.scopeHash
          || (hold.oldLineageRootId && marker.keyHash === sha256Hex(hold.oldLineageRootId)))
      ));
      if (!markerMatch) {
        throw new BarrierError('hold_release_not_authorized', 'terminal 缺少 conflict marker 证据');
      }
      return;
    }
    throw new BarrierError('hold_release_not_authorized', '未知 releaseReason');
  }

  async #isReleaseAuditIdempotent(input, auditHash, releaseReason) {
    const matchesFields = (raw) => Boolean(raw)
      && raw.releaseIdHash === auditHash
      && raw.barrierDbId === this.barrierDbId
      && raw.scopeHash === input.scopeHash
      && raw.oldRequestId === input.oldRequestId
      && raw.holdToken === input.holdToken
      && raw.attempt === input.attempt
      && raw.releaseReason === releaseReason;
    for (const dir of [this.paths.releasedActiveDir, this.paths.releasedHistoryDir]) {
      const raw = await readJsonSafe(join(dir, `${auditHash}.json`), null);
      if (raw?.kind === 'barrier_release' && matchesFields(raw)) return true;
    }
    const chunks = await this.#readReleasedCompactedChunks();
    for (const chunk of chunks) {
      if (chunk.chunk.entries.some((entry) => matchesFields(entry))) return true;
    }
    const { rollup } = await this.#readReleasedRollup();
    if (rollup && rollup.barrierDbId === this.barrierDbId) {
      const caches = await this.#readReleaseEvidenceCaches();
      const reason = releaseReason;
      if (reason === 'settled_committed' || reason === 'restore_active_retry' || reason === 'restore_dead') {
        const expectedOutcome = reason === 'settled_committed' ? 'committed' : 'not_committed';
        const evidence = isObject(input.evidence) ? input.evidence : {};
        if (typeof evidence.auditDigest === 'string' && caches.settled.some((a) => a.kind === 'settle_audit'
          && a.outcome === expectedOutcome && a.scopeHash === input.scopeHash
          && a.oldRequestId === input.oldRequestId
          && a.holdToken === input.holdToken && a.attempt === input.attempt
          && a.auditDigest === evidence.auditDigest
          && (typeof evidence.evidenceHash !== 'string' || a.evidenceHash === evidence.evidenceHash))) return true;
        if (reason !== 'settled_committed' && evidence.auditDigest === undefined) {
          const candidates = caches.outboxStates.get(input.oldRequestId) ?? [];
          if (candidates.some((item) => item.meta?.capabilityScope?.scopeHash === input.scopeHash
            && item.reconcileHold?.version !== 1)) return true;
        }
      } else if (reason === 's2_supersedes') {
        const opId = input.evidence?.reintentOpId;
        if (typeof opId === 'string' && opId) {
          const intentMatch = caches.intents.some((intent) => intent.ab?.opId === opId
            && (intent.old?.oldScopeHash === input.scopeHash || intent.settlementHold?.scopeHash === input.scopeHash)
            && intent.settlementHold?.holdToken === input.holdToken
            && intent.settlementHold?.attempt === input.attempt);
          const doneMatch = caches.reintentDone.some((done) => done.opId === opId
            && (done.outcome === 'completed' || done.outcome === 'authority_committed'));
          if (intentMatch || (doneMatch && !caches.intents.some((intent) => intent.ab?.opId === opId))) return true;
        }
      } else if (reason === 'terminal') {
        const digest = input.evidence?.terminalDigest;
        if (typeof digest === 'string' && caches.terminal.some((s) => sha256Hex(canonicalJson(s)) === digest
          && caches.conflicts.some((marker) => marker.state === 'conflict_terminal'
            && (marker.keyHash === input.scopeHash
              || (typeof s.oldLineageRootId === 'string' && marker.keyHash === sha256Hex(s.oldLineageRootId)))))) return true;
      }
    }
    return false;
  }

  async #hasIndependentReleaseEvidence(entry, cache) {
    if (!cache.loaded) {
      cache.loaded = true;
      const caches = await this.#readReleaseEvidenceCaches();
      cache.settled = caches.settled;
      cache.deadDone = caches.deadDone;
      cache.terminal = caches.terminal;
      cache.conflicts = caches.conflicts;
      cache.outboxRequests = caches.outboxRequests;
      cache.outboxStates = caches.outboxStates;
      cache.intents = caches.intents;
      cache.reintentDone = caches.reintentDone;
    }
    const expectedOutcome = entry.releaseReason === 'settled_committed' ? 'committed' : 'not_committed';
    const matchSettle = cache.settled.some((a) => a.kind === 'settle_audit'
      && a.outcome === expectedOutcome
      && a.scopeHash === entry.scopeHash
      && a.holdToken === entry.holdToken
      && a.attempt === entry.attempt);
    if (entry.releaseReason === 'settled_committed' || entry.releaseReason === 'restore_active_retry'
      || entry.releaseReason === 'restore_dead') {
      if (matchSettle) return true;
      if (entry.releaseReason === 'restore_dead' && cache.deadDone.some((d) => d.holdToken === entry.holdToken
        && d.attempt === entry.attempt && d.outcome === 'committed')) return true;
      const candidates = cache.outboxStates.get(entry.oldRequestId) ?? [];
      if (entry.releaseReason !== 'settled_committed' && candidates.some((item) =>
        item.meta?.capabilityScope?.scopeHash === entry.scopeHash && item.reconcileHold?.version !== 1)) return true;
      return false;
    }
    if (entry.releaseReason === 'terminal') {
      const summaryDigest = sha256Hex(canonicalJson({ terminalDigest: '' }));
      void summaryDigest;
      // releaseEvidenceHash = sha256(canonical({terminalDigest: sha256(canonical(summary))}))
      return cache.terminal.some((summary) => {
        const digest = sha256Hex(canonicalJson(summary));
        const evidenceHash = sha256Hex(canonicalJson({ terminalDigest: digest }));
        if (entry.releaseEvidenceHash && entry.releaseEvidenceHash !== evidenceHash) return false;
        return (entry.oldRequestId === undefined || summary.oldLeafId !== undefined)
          && cache.conflicts.some((marker) => marker.state === 'conflict_terminal'
            && (marker.keyHash === entry.scopeHash
              || (typeof summary.oldLineageRootId === 'string' && marker.keyHash === sha256Hex(summary.oldLineageRootId))));
      });
    }
    if (entry.releaseReason === 's2_supersedes') {
      const doneMatch = cache.reintentDone.some((done) => {
        if (!done.opId || (done.outcome !== 'completed' && done.outcome !== 'authority_committed')) return false;
        const evidenceHash = sha256Hex(canonicalJson({ reintentOpId: done.opId }));
        return entry.releaseEvidenceHash === evidenceHash;
      });
      if (doneMatch) return true;
      return cache.intents.some((intent) => {
        const opId = intent.ab?.opId;
        if (!opId) return false;
        const evidenceHash = sha256Hex(canonicalJson({ reintentOpId: opId }));
        return entry.releaseEvidenceHash === evidenceHash
          && (intent.old?.oldScopeHash === entry.scopeHash
            || intent.settlementHold?.scopeHash === entry.scopeHash)
          && intent.settlementHold?.holdToken === entry.holdToken
          && intent.settlementHold?.attempt === entry.attempt;
      });
    }
    return false;
  }

  async release(input) {
    this.ensureHealthy();
    await this.#assertFence();
    // P2：release prepare/finish 多步文件操作与 DB commit 共享同一 mutation guard 串行域。
    return await this.#withMutationGuard(
      () => this.#releaseImpl(input),
      {
        ownerToken: `barrier_release_${randomBytes(8).toString('hex')}`,
        kind: 'barrier-migrate-guard',
        timeoutMs: 3000,
        pollMs: 10,
      },
    );
  }

  async #releaseImpl(input) {
    const now = input.now ?? this.now();
    const releaseReason = input.releaseReason;
    if (!RELEASE_REASONS.has(releaseReason)) {
      throw new BarrierError('validation_error', 'releaseReason 非法');
    }
    const hold = await this.getHoldByToken({
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
    });
    if (!hold) {
      // 同 token 已释放幂等：检查 release audit。
      const auditHash = barrierReleaseIdHash({
        barrierDbId: this.barrierDbId,
        scopeHash: input.scopeHash,
        oldRequestId: input.oldRequestId,
        holdToken: input.holdToken,
        attempt: input.attempt,
      });
      if (await this.#isReleaseAuditIdempotent(input, auditHash, releaseReason)) {
        return { released: true, state: 'released', releaseReason };
      }
      throw new BarrierError('stale_settlement_hold', 'release 目标 barrier 行缺失');
    }
    if (hold.state === 'released' || hold.revokedAt !== null) {
      if (hold.releaseReason === releaseReason) {
        return { released: true, state: 'released', releaseReason };
      }
      throw new BarrierError('stale_settlement_hold', 'barrier 行已以其它理由释放');
    }
    if (hold.oldRequestId !== input.oldRequestId
      || hold.ownerToken !== input.ownerToken
      || hold.workerEpoch !== input.workerEpoch
      || hold.workerPid !== input.workerPid
      || Math.abs(hold.workerStartTime - input.workerStartTime) > 5000
      || hold.workerSession !== input.workerSession
      || hold.workerTokenHash !== input.workerTokenHash) {
      throw new BarrierError('stale_settlement_hold', 'release authorization 不匹配');
    }
    const lock = input.lockRecord;
    if (!lock || lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)
      || !(now < lock.leaseUntil)
      || lock.ownerToken !== hold.ownerToken || lock.epoch !== hold.workerEpoch
      || lock.sessionId !== hold.workerSession || lock.pid !== hold.workerPid
      || Math.abs(lock.processStartTime - hold.workerStartTime) > 5000
      || lock.workerTokenHash !== hold.workerTokenHash) {
      throw new BarrierError('stale_settlement_hold', 'release fence/session 无效');
    }
    const evidence = isObject(input.evidence) ? input.evidence : {};
    // 授权理由校验：每种 releaseReason 都必须有 durable authoritative evidence。
    await this.#verifyReleaseAuthorization(hold, releaseReason, evidence);
    await this.reconcileProofConsumption({ now });
    // P1-2/P1-3：容量回收/fence/audit 预检全部放到 proof migration prepared 之前；
    // prepare 之后直到 COMMIT 的任何失败都走统一 strict rollback（清 targets + 删 prepared journal + 删本次 audit）。
    await this.#assertFence();
    await this.#reclaimReleasedAuditCapacity(now);
    await this.#assertFence();
    await ensurePrivateDir(this.paths.releasedActiveDir);
    const activeStat = await dirSummary(this.paths.releasedActiveDir);
    if (activeStat.files + 1 > BARRIER_RELEASE_ACTIVE_FILES
      || activeStat.bytes + 1024 > BARRIER_RELEASE_ACTIVE_BYTES) {
      throw new BarrierError('idempotency_authority_unavailable', 'barrier-released active 保留槽已满', true);
    }
    const releaseEvidenceHash = sha256Hex(canonicalJson(evidence));
    const auditHash = barrierReleaseIdHash({
      barrierDbId: this.barrierDbId,
      scopeHash: hold.scopeHash,
      oldRequestId: hold.oldRequestId,
      holdToken: hold.holdToken,
      attempt: hold.attempt,
    });
    const audit = {
      version: 1,
      kind: 'barrier_release',
      releaseIdHash: auditHash,
      barrierDbId: this.barrierDbId,
      scopeHash: hold.scopeHash,
      oldRequestId: hold.oldRequestId,
      holdToken: hold.holdToken,
      attempt: hold.attempt,
      outcome: hold.outcome,
      phase: hold.phase,
      evidenceHash: hold.evidenceHash,
      releaseReason,
      releaseEvidenceHash,
      releasedAt: now,
      barrierGeneration: this.barrierGeneration + 1,
    };
    const auditPath = join(this.paths.releasedActiveDir, `${auditHash}.json`);
    const migration = await this.#prepareReleaseProofMigration(hold, now);
    const migrationTargetPaths = migration.action === 'history'
      ? (migration.journalFiles ?? []).map((jf) => jf.toPath)
      : migration.action === 'spill' ? (migration.spillTargets ?? []) : [];
    const finishCommittedRelease = async () => {
      // P2：已提交后收口（清理迁移源 + 删除 committed journal + audit active→history）可恢复且幂等。
      if (migration.action !== 'none') {
        for (const f of migration.files) {
          try {
            await this.#assertFence();
            await rm(join(this.paths.proofActiveDir, f.fileName), { force: true }).catch((cleanupError) => {
              if (cleanupError?.code !== 'ENOENT') throw cleanupError;
            });
          } catch {
            this.warnings.add('released_audit_mirror_pending');
            return; // 保留 committed journal 供下次 reconcile/open 恢复
          }
        }
        await fsyncDir(this.paths.proofActiveDir).catch(() => undefined);
        try {
          await this.#deleteMigrationJournalRows(migration.journalIds ?? []);
        } catch {
          this.warnings.add('released_audit_mirror_pending');
        }
      }
      try {
        const histDir = this.paths.releasedHistoryDir;
        await ensurePrivateDir(histDir);
        const histStat = await dirSummary(histDir);
        if (histStat.files + 1 <= BARRIER_RELEASE_HISTORY_FILES
          && histStat.bytes + 1024 <= BARRIER_RELEASE_HISTORY_BYTES) {
          const dest = join(histDir, `${auditHash}.json`);
          await this.#assertFence();
          await rename(auditPath, dest);
          await fsyncDir(histDir);
          await fsyncDir(this.paths.releasedActiveDir);
          await chmod(dest, 0o600).catch(() => undefined);
        }
      } catch {
        // keep active audit
      }
    };
    let auditWritten = false;
    try {
      await this.#assertFence();
      await writeJsonDurable(auditPath, audit);
      auditWritten = true;
      await chmod(auditPath, 0o600).catch(() => undefined);
      await this.commitMutation((db, bump) => {
        if (migration.action === 'history') {
          for (const f of migration.files) {
            const rec = f.record;
            const activeRow = db.prepare('SELECT * FROM proof_consumption_active WHERE nonce_digest = ?').get(rec.nonceDigest);
            const historyRow = db.prepare('SELECT * FROM proof_consumption_history WHERE nonce_digest = ?').get(rec.nonceDigest);
            if (activeRow) {
              if (historyRow) throw new BarrierError('proof_consumption_corrupt', 'history 行已存在');
              db.prepare('DELETE FROM proof_consumption_active WHERE nonce_digest = ?').run(rec.nonceDigest);
              this.#insertProofRow(db, 'proof_consumption_history', activeRow);
            } else if (!historyRow) {
              this.#insertProofRow(db, 'proof_consumption_history', this.#rowForFile(f));
            }
            const nonceRow = db.prepare('SELECT * FROM proof_nonce_digest WHERE nonce_digest = ?').get(rec.nonceDigest);
            if (nonceRow) {
              db.prepare('UPDATE proof_nonce_digest SET namespace = ? WHERE nonce_digest = ?')
                .run('history', rec.nonceDigest);
            } else {
              db.prepare('INSERT INTO proof_nonce_digest(nonce_digest, namespace, scope_hash, hold_token, attempt, created_at) VALUES (?,?,?,?,?,?)')
                .run(rec.nonceDigest, 'history', rec.scopeHash, rec.holdToken, rec.attempt, now);
            }
            bump();
          }
        } else if (migration.action === 'spill') {
          for (const f of migration.files) {
            const rec = f.record;
            db.prepare('DELETE FROM proof_consumption_active WHERE nonce_digest = ?').run(rec.nonceDigest);
            db.prepare('DELETE FROM proof_nonce_digest WHERE nonce_digest = ?').run(rec.nonceDigest);
            bump();
          }
        }
        for (const id of migration.journalIds ?? []) {
          db.prepare('UPDATE active_migration_journal SET state = ?, updated_at = ? WHERE id = ?')
            .run('committed', now, id);
        }
        if ((migration.journalIds ?? []).length > 0) bump();
        db.prepare('DELETE FROM settlement_holds WHERE scope_hash=? AND hold_token=? AND attempt=?')
          .run(hold.scopeHash, hold.holdToken, hold.attempt);
        bump();
      });
    } catch (error) {
      // P2：明确区分 committed 收口 vs pre-commit rollback；不得把 DB 瞬态查询错误当仍持有而删除已提交证据。
      if (error?.barrierCommitted === true) {
        await finishCommittedRelease();
        return { released: true, state: 'released', releaseReason };
      }
      let stillHeld;
      try {
        stillHeld = await this.getHoldByToken({
          scopeHash: hold.scopeHash, holdToken: hold.holdToken, attempt: hold.attempt,
        });
      } catch {
        stillHeld = undefined;
      }
      if (stillHeld === null) {
        await finishCommittedRelease();
        return { released: true, state: 'released', releaseReason };
      }
      if (stillHeld === undefined) {
        // 提交结果未知：保留 targets/journal/audit 供恢复，绝不误删。
        this.warnings.add('released_audit_pending');
        throw error;
      }
      // P1-2：prepare 后任何 pre-commit/COMMIT 失败统一严格回滚：targets + prepared journal + 本次 audit。
      await this.#rollbackMigrationArtifacts(migrationTargetPaths, migration.journalIds ?? []);
      if (auditWritten || await fileExists(auditPath)) {
        await rm(auditPath, { force: true }).catch(() => undefined);
        await fsyncDir(this.paths.releasedActiveDir).catch(() => undefined);
      }
      this.warnings.add('released_audit_pending');
      throw error;
    }
    await finishCommittedRelease();
    return { released: true, state: 'released', releaseReason };
  }

  async rebuildBarrier(input) {
    await this.#assertFence();
    if (this.state === 'recovery_pending') {
      const recovered = await this.recoverPendingState({ now: input.now ?? this.now() });
      if (recovered?.healthy) {
        return {
          ok: true,
          result: {
            rebuilt: false,
            recovered: true,
            alreadyHealthy: true,
            acceptedPage: true,
            barrierDbId: this.barrierDbId,
            barrierGeneration: this.barrierGeneration,
            repairGeneration: this.repairGeneration,
            scanId: input.scanId ?? null,
            pageIndex: input.pageIndex ?? 0,
          },
        };
      }
    }
    const now = input.now ?? this.now();
    const scanProof = input.scanProof;
    const inlineItems = Array.isArray(input.items) ? input.items : null;
    const stagedPages = isObject(input.stagedPages) ? input.stagedPages : null;
    if (!scanProof || (!inlineItems && !stagedPages)) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'rebuild 缺少 scanProof/items');
    }
    const finalItems = inlineItems ?? [];
    const stagedScanId = stagedPages ? stagedPages.scanId : null;
    if (stagedPages) {
      if (typeof stagedScanId !== 'string' || !/^scan_[0-9a-f]{16,64}$/.test(stagedScanId)
        || !Number.isInteger(stagedPages.pageCount) || stagedPages.pageCount < 1
        || (input.scanId !== undefined && input.scanId !== stagedScanId)) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'stagedPages 参数非法');
      }
    }
    // C7：逐页流式读取/验证，不在内存中拼接全量 items，也不 includeFiles 全量读取文件字节。
    const iterateRebuildItems = async function* iterItems() {
      if (!stagedPages) {
        for (const item of inlineItems ?? []) yield item;
        return;
      }
      const dir = join(this.paths.rebuildScanDir, stagedScanId);
      const pageCount = stagedPages.pageCount;
      let prev = null;
      for (let index = 0; index < pageCount; index += 1) {
        const pagePath = join(dir, `page-${String(index).padStart(6, '0')}.json`);
        let text;
        try {
          text = await readFile(pagePath, 'utf8');
        } catch {
          throw new BarrierError('barrier_repair_evidence_invalid', 'rebuild staging page 缺失', false);
        }
        let page;
        try { page = JSON.parse(text); } catch {
          throw new BarrierError('barrier_repair_evidence_invalid', 'rebuild staging page 损坏', false);
        }
        if (!isObject(page) || page.scanId !== stagedScanId || page.pageIndex !== index
          || page.pageCount !== pageCount || !Array.isArray(page.items) || page.items.length > 100
          || Buffer.byteLength(JSON.stringify(page), 'utf8') > 64 * 1024
          || typeof page.prevPageDigest !== 'string' || typeof page.pageDigest !== 'string') {
          throw new BarrierError('barrier_repair_evidence_invalid', 'rebuild staging page 非法/超限', false);
        }
        if (index === 0) {
          if (page.prevPageDigest !== REBUILD_SCAN_GENESIS && page.prevPageDigest !== sha256Hex('genesis')) {
            throw new BarrierError('barrier_repair_evidence_invalid', '首页 prevPageDigest 非法', false);
          }
        } else if (page.prevPageDigest !== prev) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'rebuild 页链断裂', false);
        }
        const expected = pageDigestOf({
          scanId: stagedScanId, pageIndex: index, pageCount, prevPageDigest: page.prevPageDigest, items: page.items,
        });
        if (expected !== page.pageDigest) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'rebuild staging pageDigest 不一致', false);
        }
        prev = page.pageDigest;
        for (const item of page.items) yield item;
      }
      if (input.pageDigest && prev !== input.pageDigest) {
        throw new BarrierError('barrier_repair_evidence_invalid', '末页 pageDigest 与 staging 不一致', false);
      }
    }.bind(this);
    // 证据合法性（只允许 IDs/hashes/enums；禁止包含记忆内容字段）。
    let itemCount = 0;
    for await (const item of iterateRebuildItems()) {
      try { validateEvidenceItem(item); } catch (error) {
        throw new BarrierError('barrier_repair_evidence_invalid', error?.message ?? '证据项非法');
      }
      itemCount += 1;
    }
    if (typeof scanProof.noDurableReferences === 'boolean' && scanProof.noDurableReferences === false
      && itemCount === 0) {
      throw new BarrierError('barrier_repair_evidence_invalid', '声明非空但证据为空');
    }
    if (scanProof.noDurableReferences === true) {
      if (itemCount > 0) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'noDurableReferences=true 但证据非空');
      }
      const durable = await probeDurableReferences(this.dataDir, { ignoreMaintenanceLock: true });
      // 仅允许 barrier 自身隔离文件/旧 DB；仍有 durable 引用时拒绝空重建。
      const relevant = durable.refs.filter((ref) => !ref.startsWith('aux/'));
      if (relevant.length > 0 && input.allowNonEmptyEvidence !== true) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'noDurableReferences 与 durable 引用不一致');
      }
    } else if (itemCount === 0) {
      throw new BarrierError('barrier_repair_evidence_invalid', '非空声明/空证据不允许空库重建');
    }
    if (input.pageDigest && input.scanId !== undefined && !stagedPages) {
      const expectedPage = pageDigestOf({
        scanId: input.scanId,
        pageIndex: input.pageIndex ?? 0,
        pageCount: input.pageCount ?? 1,
        prevPageDigest: input.prevPageDigest ?? sha256Hex('genesis'),
        items: finalItems,
      });
      if (expectedPage !== input.pageDigest) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'pageDigest 不一致');
      }
    }
    let actualRoots;
    try {
      await this.#assertFence();
      actualRoots = await collectCanonicalRoots(this.dataDir);
      await this.#assertFence();
      validateScanProofAgainstRoots(scanProof, actualRoots);
    } catch (error) {
      throw new BarrierError('barrier_repair_evidence_invalid', error?.message ?? 'scanProof 与 durable roots 不一致');
    }
    if (!isObject(scanProof.auxRoots)) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'scanProof auxRoots 缺失');
    }
    for (const [auxId, actualAux] of Object.entries(actualRoots.auxRoots)) {
      const claimed = scanProof.auxRoots[auxId];
      if (!claimed || claimed.count !== actualAux.count || claimed.rootDigest !== actualAux.rootDigest) {
        throw new BarrierError('barrier_repair_evidence_invalid', `auxRoot 不一致 ${auxId}`);
      }
    }
    const isQuarantineProof = (item) => item?.kind === 'proof_consumption' && item.source === 'quarantine';
    const locatorKeyOf = (item) => {
      if (typeof item.rootId !== 'string' || typeof item.fileNameHash !== 'string' || !/^[0-9a-f]{64}$/.test(item.fileNameHash)
        || typeof item.fileHash !== 'string' || !/^[0-9a-f]{64}$/.test(item.fileHash)
        || !Number.isInteger(item.fileSize) || item.fileSize < 0) {
        throw new BarrierError('barrier_repair_evidence_invalid', '证据项缺少 canonical 文件定位字段');
      }
      return `${item.rootId}\u0000${item.fileNameHash}\u0000${item.fileHash}\u0000${item.fileSize}`;
    };
    const SPLIT_KINDS = new Set(['proof_digest_spill', 'barrier_released_compacted']);
    const hotPcItems = [];
    const quarantinePcItems = [];
    const cleanupManifestItems = new Map();
    const cleanupPlanList = [];
    const releasedHoldKeys = new Set();
    const itemIter = iterateRebuildItems()[Symbol.asyncIterator]();
    let nextItem = await itemIter.next();
    const addReleasedKeys = (item) => {
      if (item.kind === 'terminal_evidence'
        && (item.source === 'barrier-released:active' || item.source === 'barrier-released:history')
        && typeof item.scopeHash === 'string' && typeof item.holdToken === 'string'
        && Number.isInteger(item.attempt)) {
        releasedHoldKeys.add(`${item.scopeHash}\u0000${item.holdToken}\u0000${item.attempt}`);
      }
      if (item.kind === 'barrier_released_compacted' && Array.isArray(item.entries)) {
        for (const entry of item.entries) {
          if (typeof entry?.scopeHash === 'string' && typeof entry.holdToken === 'string'
            && Number.isInteger(entry.attempt)) {
            releasedHoldKeys.add(`${entry.scopeHash}\u0000${entry.holdToken}\u0000${entry.attempt}`);
          }
        }
      }
    };
    const validateCleanupItemAgainstFile = async (item, filePath) => {
      let parsed;
      try {
        const bytes = await readFile(filePath);
        parsed = JSON.parse(bytes.toString('utf8'));
        if (item.kind === 'cleanup_plan') validateCleanupSnapshot(parsed);
        else validateCleanupManifest(parsed);
      } catch (error) {
        throw new BarrierError('barrier_repair_evidence_invalid', error?.message ?? 'cleanup 证据文件损坏');
      }
      if (item.kind === 'cleanup_plan') {
        if (item.cleanupId !== parsed.cleanupId || item.seq !== parsed.seq
          || item.planKind !== parsed.planKind || item.barrierDbId !== parsed.barrierDbId
          || item.manifestHash !== parsed.manifestHash || item.planState !== parsed.state
          || item.barrierGeneration !== parsed.barrierGeneration
          || item.repairGeneration !== parsed.repairGeneration
          || item.plannedAt !== parsed.plannedAt || (item.leaseUntil ?? null) !== (parsed.leaseUntil ?? null)
          || (item.finalizedAt ?? null) !== (parsed.finalizedAt ?? null)
          || (item.finalizedGeneration ?? null) !== (parsed.finalizedGeneration ?? null)
          || (item.resultHash ?? null) !== (parsed.resultHash ?? null)
          || (item.abortReason ?? null) !== (parsed.abortReason ?? null)
          || item.auditHash !== parsed.auditHash
          || (item.candidatesHash ?? null) !== (parsed.candidatesHash ?? null)
          || (item.fileCount ?? null) !== (parsed.fileCount ?? null)) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'cleanup_plan 证据与文件不一致');
        }
      } else if (item.cleanupId !== parsed.cleanupId || item.planKind !== parsed.planKind
        || item.manifestHash !== parsed.manifestHash || item.barrierDbId !== parsed.barrierDbId
        || item.barrierGeneration !== parsed.barrierGeneration
        || item.repairGeneration !== parsed.repairGeneration
        || item.candidatesHash !== sha256Canonical(parsed.candidates)
        || item.fileCount !== parsed.candidates.length) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'cleanup_manifest 证据与文件不一致');
      }
    };
    const consumeFileGroup = async (file) => {
      const key = `${file.rootId}\u0000${file.nameHash}\u0000${file.fileHash}\u0000${file.fileSize}`;
      if (nextItem.done) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'canonical durable 文件缺少对应证据项');
      }
      const first = nextItem.value;
      if (isQuarantineProof(first) || locatorKeyOf(first) !== key) {
        throw new BarrierError('barrier_repair_evidence_invalid', '证据项与 canonical 文件不一致/重复/篡改');
      }
      const group = [first];
      nextItem = await itemIter.next();
      while (!nextItem.done && !isQuarantineProof(nextItem.value) && locatorKeyOf(nextItem.value) === key) {
        group.push(nextItem.value);
        nextItem = await itemIter.next();
      }
      const hasParts = group.some((item) => item.partCount !== undefined || item.partIndex !== undefined);
      if (hasParts) {
        const head = group[0];
        if (!Number.isInteger(head.partCount) || head.partCount < 1 || group.length !== head.partCount
          || !SPLIT_KINDS.has(head.kind)
          || !Number.isInteger(head.entriesTotal) || head.entriesTotal < 0
          || !/^[0-9a-f]{64}$/.test(String(head.entriesDigest ?? ''))) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'split 证据项 part 字段/数量非法');
        }
        const partBaseSigOf = (item) => (item.kind === 'proof_digest_spill'
          ? canonicalJson({
            kind: item.kind, segmentSeq: item.segmentSeq, barrierDbId: item.barrierDbId,
            foldedWatermark: item.foldedWatermark ?? null, checksum: item.checksum, byteLength: item.byteLength,
          })
          : canonicalJson({
            kind: item.kind, chunkSeq: item.chunkSeq, chunkCount: item.chunkCount,
            checksum: item.checksum, byteLength: item.byteLength,
          }));
        const baseSig = partBaseSigOf(head);
        const byIndex = new Map();
        for (const part of group) {
          if (part.kind !== head.kind || part.partCount !== head.partCount
            || part.entriesTotal !== head.entriesTotal || part.entriesDigest !== head.entriesDigest
            || partBaseSigOf(part) !== baseSig
            || !Number.isInteger(part.partIndex) || part.partIndex < 0 || part.partIndex >= head.partCount
            || !Array.isArray(part.entries) || byIndex.has(part.partIndex)) {
            throw new BarrierError('barrier_repair_evidence_invalid', 'split 证据项 part 元数据不一致');
          }
          byIndex.set(part.partIndex, part);
        }
        let totalEntries = 0;
        const allEntries = [];
        for (let index = 0; index < head.partCount; index += 1) {
          const part = byIndex.get(index);
          if (!part) throw new BarrierError('barrier_repair_evidence_invalid', 'split 证据项缺页');
          totalEntries += part.entries.length;
          allEntries.push(...part.entries);
        }
        if (totalEntries !== head.entriesTotal || spillEntriesDigest(allEntries) !== head.entriesDigest) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'split 证据项 entries 数量/摘要不一致');
        }
      } else if (group.length !== 1) {
        throw new BarrierError('barrier_repair_evidence_invalid', '非 split 证据项重复');
      }
      for (const item of group) {
        if (item.kind === 'proof_consumption') {
          if (isQuarantineProof(item)) quarantinePcItems.push(item);
          else hotPcItems.push(item);
        } else if (item.kind === 'cleanup_manifest') {
          cleanupManifestItems.set(item.cleanupId, item);
        } else if (item.kind === 'cleanup_plan') {
          cleanupPlanList.push(item);
        }
        addReleasedKeys(item);
      }
      const cleanupItem = group.find((item) => item.kind === 'cleanup_plan' || item.kind === 'cleanup_manifest');
      if (cleanupItem) await validateCleanupItemAgainstFile(cleanupItem, file.path);
    };
    let canonicalFileCount = 0;
    for await (const file of iterateCanonicalFiles(this.dataDir, { includeBytes: false })) {
      canonicalFileCount += 1;
      await consumeFileGroup(file);
    }
    while (!nextItem.done) {
      const item = nextItem.value;
      if (!isQuarantineProof(item)) {
        throw new BarrierError('barrier_repair_evidence_invalid', '证据项与 canonical durable 文件数量不一致');
      }
      quarantinePcItems.push(item);
      nextItem = await itemIter.next();
    }
    if (canonicalFileCount !== actualRoots.fileCount) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'canonical durable 文件数量不一致');
    }
    const cleanupPlanItems = new Map();
    for (const item of cleanupPlanList) {
      const manifestItem = cleanupManifestItems.get(item.cleanupId);
      if (!['planned', 'compacting', 'finalized', 'aborted', 'expired'].includes(item.planState)) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'cleanup_plan 状态非法');
      }
      if (!manifestItem || manifestItem.manifestHash !== item.manifestHash
        || manifestItem.barrierDbId !== item.barrierDbId
        || manifestItem.repairGeneration !== item.repairGeneration
        || manifestItem.planKind !== item.planKind) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'cleanup_plan 缺少一致 manifest 证据');
      }
      const generationConsistent = item.planState === 'planned' || item.planState === 'compacting'
        ? manifestItem.barrierGeneration === item.barrierGeneration
        : Number.isInteger(item.barrierGeneration) && item.barrierGeneration >= manifestItem.barrierGeneration;
      if (!generationConsistent) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'cleanup_plan 与 manifest barrierGeneration 不一致');
      }
      cleanupPlanItems.set(item.cleanupId, item);
    }
    let proofFiles;
    try { proofFiles = await this.#scanProofFiles(); } catch (error) {
      throw new BarrierError('barrier_repair_evidence_invalid', error?.message ?? 'proof-consumption 文件不可验证');
    }
    let quarantineFiles;
    try { quarantineFiles = await scanQuarantineProofFiles(this.dataDir); } catch (error) {
      throw new BarrierError('barrier_repair_evidence_invalid', error?.message ?? 'quarantine proof 文件不可验证');
    }
    if (proofFiles.length !== hotPcItems.length) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'proof_consumption 证据与 durable 文件数量不一致');
    }
    if (quarantineFiles.length !== quarantinePcItems.length) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 证据与 durable 文件数量不一致');
    }
    const hotPcByNonce = new Map();
    const quarantinePcByNonce = new Map();
    const allNonceDigests = new Set();
    const duplicateQuarantineNonces = new Set();
    const validatePcItem = (item) => {
      if (typeof item.nonce !== 'string' || typeof item.nonceDigest !== 'string'
        || item.nonceDigest !== sha256Hex(item.nonce)
        || !/^[0-9a-f]{64}$/.test(String(item.scopeHash ?? ''))
        || typeof item.holdToken !== 'string' || !Number.isInteger(item.attempt)
        || !/^[0-9a-f]{64}$/.test(String(item.auditDigest ?? ''))
        || !/^[0-9a-f]{64}$/.test(String(item.evidenceHash ?? ''))
        || !/^[0-9a-f]{64}$/.test(String(item.proofMac ?? ''))
        || !isObject(item.location) || typeof item.location.itemId !== 'string'
        || typeof item.fileHash !== 'string' || !/^[0-9a-f]{64}$/.test(item.fileHash)) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'proof_consumption 证据字段缺失/非法');
      }
    };
    for (const item of hotPcItems) {
      validatePcItem(item);
      if (allNonceDigests.has(item.nonceDigest)) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'proof_consumption 重复 nonceDigest');
      }
      allNonceDigests.add(item.nonceDigest);
      hotPcByNonce.set(item.nonceDigest, item);
    }
    for (const item of quarantinePcItems) {
      validatePcItem(item);
      if (typeof item.cleanupId !== 'string' || typeof item.fileNameHash !== 'string') {
        throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 证据缺少 cleanupId/fileNameHash');
      }
      const hot = hotPcByNonce.get(item.nonceDigest);
      if (hot) {
        const same = hot.nonceDigest === item.nonceDigest
          && hot.nonce === item.nonce
          && hot.scopeHash === item.scopeHash
          && hot.holdToken === item.holdToken
          && hot.attempt === item.attempt
          && hot.outcome === item.outcome
          && hot.evidenceHash === item.evidenceHash
          && hot.auditDigest === item.auditDigest
          && hot.proofMac === item.proofMac
          && hot.fileHash === item.fileHash
          && hot.fileSize === item.fileSize
          && hot.fileNameHash === item.fileNameHash
          && hot.location?.area === item.location?.area
          && hot.location?.itemId === item.location?.itemId;
        if (!same) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'proof_consumption 重复 nonceDigest（内容不一致）');
        }
        duplicateQuarantineNonces.add(item.nonceDigest);
      } else if (allNonceDigests.has(item.nonceDigest)) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'proof_consumption 重复 nonceDigest');
      } else {
        allNonceDigests.add(item.nonceDigest);
      }
      quarantinePcByNonce.set(item.nonceDigest, item);
    }
    for (const f of proofFiles) {
      const item = hotPcByNonce.get(f.record.nonceDigest);
      if (!item || item.fileHash !== f.fileHash || item.scopeHash !== f.record.scopeHash
        || item.holdToken !== f.record.holdToken || item.attempt !== f.record.attempt
        || item.outcome !== f.record.outcome || item.evidenceHash !== f.record.evidenceHash
        || item.auditDigest !== f.record.auditDigest || item.tier !== f.tier
        || item.location?.area !== f.record.location.area
        || item.location?.itemId !== f.record.location.itemId) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'proof_consumption 证据与文件不一致');
      }
    }
    for (const qf of quarantineFiles) {
      const item = quarantinePcByNonce.get(qf.record.nonceDigest);
      if (!item || item.cleanupId !== qf.cleanupId || item.fileHash !== qf.fileHash
        || item.fileSize !== qf.fileSize || item.tier !== 'history'
        || item.scopeHash !== qf.record.scopeHash || item.holdToken !== qf.record.holdToken
        || item.attempt !== qf.record.attempt || item.outcome !== qf.record.outcome
        || item.evidenceHash !== qf.record.evidenceHash || item.auditDigest !== qf.record.auditDigest
        || item.location?.area !== qf.record.location.area
        || item.location?.itemId !== qf.record.location.itemId) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 证据与文件不一致');
      }
    }
    await this.#assertFence();
    return await this.#withMutationGuard(async () => {
      const markerRaw = await readJsonSafe(this.paths.markerPath, null);
      const markerValid = isObject(markerRaw)
        && markerRaw.version === 1 && markerRaw.kind === 'barrier_initialized'
        && typeof markerRaw.barrierDbId === 'string' && /^bdi_[0-9a-f]{64}$/.test(markerRaw.barrierDbId);
      let oldGeneration = 0;
      let oldRepair = 0;
      let oldDbId = null;
      let oldDbReadable = false;
      try {
        if (await fileExists(this.paths.dbPath)) {
          const oldDb = new this.DbClass(this.paths.dbPath, { readOnly: true });
          try {
            oldGeneration = Number(schemaMeta(oldDb, 'barrier_generation') ?? 0) || 0;
            oldRepair = Number(schemaMeta(oldDb, 'repair_generation') ?? 0) || 0;
            const candidateDbId = schemaMeta(oldDb, 'barrier_db_id');
            if (typeof candidateDbId === 'string' && /^bdi_[0-9a-f]{64}$/.test(candidateDbId)) {
              oldDbId = candidateDbId;
            }
            oldDbReadable = true;
          } catch {
            oldDbReadable = false;
          } finally {
            oldDb.close();
          }
        }
      } catch {
        oldDbReadable = false;
      }
      const evidenceDbIds = new Set();
      for (const item of cleanupPlanList) {
        if (typeof item.barrierDbId === 'string' && /^bdi_[0-9a-f]{64}$/.test(item.barrierDbId)) {
          evidenceDbIds.add(item.barrierDbId);
        }
      }
      for (const item of cleanupManifestItems.values()) {
        if (typeof item.barrierDbId === 'string' && /^bdi_[0-9a-f]{64}$/.test(item.barrierDbId)) {
          evidenceDbIds.add(item.barrierDbId);
        }
      }
      if (evidenceDbIds.size > 1) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'cleanup_plan barrierDbId 不一致');
      }
      const evidenceDbId = evidenceDbIds.size === 1 ? [...evidenceDbIds][0] : null;
      // P2：marker 无效/缺失时保留旧 DB 或 durable cleanup manifest 的 barrierDbId，避免新 id 与既有 manifest/plan 绑定失配。
      const newDbId = markerValid
        ? markerRaw.barrierDbId
        : (evidenceDbId ?? oldDbId ?? barrierDbIdOf(now));
      if (markerValid && evidenceDbId && markerRaw.barrierDbId !== evidenceDbId) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'marker barrierDbId 与 cleanup manifest 不一致');
      }
      for (const item of cleanupPlanItems.values()) {
        if ((item.planState !== 'aborted' && item.planState !== 'expired')
          || item.planKind !== 'compaction') continue;
        let manifest;
        try {
          manifest = (await this.#readCleanupManifest(item.cleanupId)).manifest;
        } catch (error) {
          throw new BarrierError('barrier_repair_evidence_invalid', error?.message ?? 'compaction manifest 读取失败');
        }
        if (manifest.cleanupId !== item.cleanupId || manifest.planKind !== item.planKind
          || manifest.manifestHash !== item.manifestHash) {
          throw new BarrierError('barrier_repair_evidence_invalid', 'compaction manifest 与 plan 证据不一致');
        }
        await this.#cleanupCompactionChunks(item.cleanupId, manifest);
      }
      await this.#fault('after-rebuild-chunks-cleaned');
      await this.#assertFence();
      if (this.db) {
        try { this.db.close(); } catch { /* ignore */ }
        this.db = null;
      }
      const ts = now;
      await this.#assertFence();
      if (await fileExists(this.paths.dbPath)) {
        await this.#assertFence();
        await rename(this.paths.dbPath, `${this.paths.dbPath}.corrupt-${ts}`).catch(() => undefined);
      }
      for (const suffix of ['-wal', '-shm']) {
        const path = `${this.paths.dbPath}${suffix}`;
        if (await fileExists(path)) {
          await this.#assertFence();
          await rename(path, `${path}.corrupt-${ts}`).catch(() => undefined);
        }
      }
      await this.#assertFence();
      const db = new this.DbClass(this.paths.dbPath);
      applySqlitePragmas(db);
      createSchema(db);
      const barrierGeneration = Math.max(oldDbReadable ? oldGeneration : 0, Number(scanProof.barrierGeneration) || 0) + 1;
      const repairGeneration = Math.max(oldRepair, Number(scanProof.repairGeneration) || 0) + 1;
      await this.#assertFence();
      db.exec('BEGIN IMMEDIATE');
      let rebuildCommitted = false;
      try {
        setSchemaMeta(db, 'barrier_db_id', newDbId);
        setSchemaMeta(db, 'schema_version', String(BARRIER_SCHEMA_VERSION));
        setSchemaMeta(db, 'barrier_generation', String(barrierGeneration));
        setSchemaMeta(db, 'repair_generation', String(repairGeneration));
        setSchemaMeta(db, 'created_at', String(now));
        let restoredHolds = 0;
        let restoredProofConsumption = 0;
        let restoredReleasedAudits = 0;
        let restoredCleanupPlans = 0;
        for await (const item of iterateRebuildItems()) {
          if (item.kind === 'reconcile_hold' || item.kind === 'intent_bound') {
            const bound = item.boundWorker ?? {};
            const scopeHash = item.scopeHash ?? item.oldScopeHash;
            if (releasedHoldKeys.has(`${scopeHash}\u0000${item.holdToken}\u0000${item.attempt}`)) {
              continue;
            }
            if (!/^[0-9a-f]{64}$/.test(String(scopeHash ?? ''))
              || typeof item.oldRequestId !== 'string' || typeof item.holdToken !== 'string'
              || !Number.isInteger(item.attempt) || !isObject(item.boundWorker)) {
              throw new BarrierError('barrier_repair_evidence_invalid', 'hold 证据字段缺失/非法');
            }
            db.prepare(
              `INSERT INTO settlement_holds(
                scope_hash, old_request_id, hold_token, state, outcome,
                evidence_ids_json, evidence_hashes_json, evidence_hash, phase,
                reintent_key, old_lineage_root_id,
                owner_token, worker_epoch, worker_pid, worker_start_time, worker_token_hash, worker_session,
                attempt, latest_attempt, latest_consumed_attempt, latest_consumed_nonce_digest, latest_consumed_at,
                created_at, updated_at, expires_at, orphan_since
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ).run(
              scopeHash,
              item.oldRequestId,
              item.holdToken,
              'active',
              item.outcome ?? 'pending',
              JSON.stringify(item.evidenceIds ?? []),
              JSON.stringify(item.evidenceHashes ?? []),
              item.evidenceHash ?? sha256Hex(canonicalJson({ scopeHash: item.scopeHash ?? item.oldScopeHash, oldRequestId: item.oldRequestId, holdToken: item.holdToken })),
              item.phase ?? 'reconciling',
              item.reintentKey ?? null,
              item.oldLineageRootId ?? null,
              typeof bound.ownerToken === 'string' ? bound.ownerToken : 'orphan',
              typeof bound.epoch === 'number' ? bound.epoch : 0,
              typeof bound.pid === 'number' ? bound.pid : 0,
              typeof bound.startTime === 'number' ? bound.startTime : 0,
              typeof bound.workerTokenHash === 'string' ? bound.workerTokenHash : '',
              typeof bound.sessionId === 'string' ? bound.sessionId : 'orphan',
              typeof item.attempt === 'number' ? item.attempt : 1,
              typeof item.latestAttempt === 'number' ? item.latestAttempt : (typeof item.attempt === 'number' ? item.attempt : 1),
              item.latestConsumedAttempt ?? null,
              item.latestConsumedNonceDigest ?? null,
              item.latestConsumedAt ?? null,
              item.createdAt ?? now,
              item.updatedAt ?? now,
              item.holdExpiresAt ?? now + 300_000,
              item.orphanSince ?? now,
            );
            restoredHolds += 1;
          } else if (item.kind === 'proof_consumption') {
            if (typeof item.nonce !== 'string' || typeof item.nonceDigest !== 'string'
              || item.nonceDigest !== sha256Hex(item.nonce)) {
              throw new BarrierError('barrier_repair_evidence_invalid', 'proof_consumption 证据非法');
            }
            let tier = item.tier === 'history' ? 'history' : 'active';
            let cleanupState = 'normal';
            let cleanupId = null;
            let cleanupManifestHash = null;
            if (isQuarantineProof(item)) {
              const plan = cleanupPlanItems.get(item.cleanupId);
              if (!plan) throw new BarrierError('barrier_repair_evidence_invalid', 'quarantine proof 缺少 cleanup_plan 证据');
              if (plan.planState === 'finalized') {
                // finalized 的 quarantine 残留属于审计期许可，不重建表行/nonce。
                continue;
              }
              if (plan.planState === 'aborted' || plan.planState === 'expired') {
                // P2：abort/expire 后 coordinator restore 前崩溃 -> rebuild 必须还原 quarantine 源文件并恢复为正常 history 行。
                await this.#restoreQuarantineProofForRebuild(item, plan);
                if (duplicateQuarantineNonces.has(item.nonceDigest)) continue;
                tier = 'history';
                cleanupState = 'normal';
                cleanupId = null;
                cleanupManifestHash = null;
              } else {
                if (duplicateQuarantineNonces.has(item.nonceDigest)) {
                  continue;
                }
                tier = 'history';
                cleanupState = plan.planState;
                cleanupId = item.cleanupId;
                cleanupManifestHash = plan.manifestHash;
              }
            }
            const table = tier === 'history' ? 'proof_consumption_history' : 'proof_consumption_active';
            db.prepare(
              `INSERT INTO ${table}(
                scope_hash, hold_token, attempt, nonce_digest, outcome, evidence_hash,
                proof_mac, issued_at, expires_at, consumed_at, cleanup_state, cleanup_id, cleanup_manifest_hash,
                audit_digest, location_area, location_item_id
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ).run(
              item.scopeHash, item.holdToken, item.attempt, item.nonceDigest, item.outcome,
              item.evidenceHash, item.proofMac, item.issuedAt, item.expiresAt, item.consumedAt,
              cleanupState, cleanupId, cleanupManifestHash,
              item.auditDigest ?? sha256Hex(canonicalJson(item)), item.location?.area ?? 'active',
              item.itemId ?? item.location?.itemId ?? '',
            );
            db.prepare(
              'INSERT INTO proof_nonce_digest(nonce_digest, namespace, scope_hash, hold_token, attempt, created_at) VALUES (?,?,?,?,?,?)',
            ).run(item.nonceDigest, tier, item.scopeHash, item.holdToken, item.attempt, now);
            restoredProofConsumption += 1;
          } else if (item.kind === 'cleanup_plan') {
            db.prepare(
              `INSERT INTO cleanup_plans(
                cleanup_id, kind, barrier_db_id, barrier_generation, repair_generation,
                manifest_hash, state, lease_until, planned_at, finalized_at, finalized_generation,
                result_hash, abort_reason, audit_seq, audit_hash, updated_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ).run(
              item.cleanupId, item.planKind, item.barrierDbId,
              Number(cleanupManifestItems.get(item.cleanupId)?.barrierGeneration) || 0,
              Number(cleanupManifestItems.get(item.cleanupId)?.repairGeneration) || 0,
              item.manifestHash, item.planState,
              item.leaseUntil ?? null, Number(item.plannedAt) || now,
              item.finalizedAt ?? null, item.finalizedGeneration ?? null,
              item.resultHash ?? null, item.abortReason ?? null,
              Number(item.seq) || 1, item.auditHash, item.updatedAt ?? now,
            );
            restoredCleanupPlans += 1;
          } else if (item.kind === 'terminal_evidence' && item.releaseReason) {
            restoredReleasedAudits += 1;
          }
        }
        // Recompute latest consumed pointers from restored proof_consumption rows.
        const consumed = db.prepare(
          `SELECT scope_hash, hold_token, attempt, nonce_digest, consumed_at
           FROM (
             SELECT scope_hash, hold_token, attempt, nonce_digest, consumed_at,
                    ROW_NUMBER() OVER (PARTITION BY scope_hash, hold_token ORDER BY consumed_at DESC, attempt DESC) AS rn
             FROM (
               SELECT scope_hash, hold_token, attempt, nonce_digest, consumed_at FROM proof_consumption_active
               UNION ALL
               SELECT scope_hash, hold_token, attempt, nonce_digest, consumed_at FROM proof_consumption_history
             )
           ) WHERE rn = 1`,
        ).all();
        for (const c of consumed) {
          db.prepare(
            `UPDATE settlement_holds
             SET latest_consumed_attempt = ?, latest_consumed_nonce_digest = ?, latest_consumed_at = ?
             WHERE scope_hash = ? AND hold_token = ? AND attempt = ?`,
          ).run(c.attempt, c.nonce_digest, c.consumed_at, c.scope_hash, c.hold_token, c.attempt);
        }
        await this.#assertFence();
        db.exec('COMMIT');
        rebuildCommitted = true;
        this.db = db;
        this.barrierDbId = newDbId;
        this.barrierGeneration = barrierGeneration;
        this.repairGeneration = repairGeneration;
        this.state = 'ok';
        this.repairPending = false;
        this.corruptReason = null;
        this.warnings.delete('barrier_corrupt');
        this.memoryHolds.clear();
        this.memoryOnly = false;
        if (!markerValid) {
          const marker = { version: 1, kind: 'barrier_initialized', barrierDbId: newDbId, createdAt: now };
          await this.#assertFence();
          await writeJsonDurable(this.paths.markerPath, marker);
          await chmod(this.paths.markerPath, 0o600).catch(() => undefined);
        }
        await this.#assertFence();
        await this.writeGenerationMirror(barrierGeneration, repairGeneration);
        await this.#assertFence();
        await chmodDbFiles(this.paths).catch(() => undefined);
        return {
          ok: true,
          result: {
            rebuilt: true,
            restoredHolds,
            restoredProofConsumption,
            restoredCleanupPlans,
            releasedAudits: restoredReleasedAudits,
            barrierDbId: newDbId,
            repairGeneration,
            barrierGeneration,
            scanId: input.scanId ?? null,
            pageIndex: input.pageIndex ?? 0,
            acceptedPage: true,
          },
        };
      } catch (error) {
        if (!rebuildCommitted) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          try { db.close(); } catch { /* ignore */ }
          this.db = null;
          this.markCorrupt(error?.message ?? 'rebuild_failed');
        }
        throw error instanceof BarrierError
          ? error
          : new BarrierError('barrier_corrupt', error?.message ?? 'rebuild 失败');
      }
    }, {
      ownerToken: `barrier_rebuild_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard', timeoutMs: 3000, pollMs: 10,
    });
  }

  async repairFromEvidence(input) {
    return this.rebuildBarrier(input);
  }

  async status() {
    const sizes = await this.dbSizes();
    const warnings = [...this.warnings];
    const state = this.isHealthy() ? 'ok' : (this.state === 'recovery_pending' ? 'recovery_pending' : 'corrupt');
    if (state === 'corrupt' && !warnings.includes('barrier_corrupt')) warnings.push('barrier_corrupt');
    if (state === 'recovery_pending' && !warnings.includes('barrier_recovery_pending')) warnings.push('barrier_recovery_pending');
    if (sizes.logicalBytes >= BARRIER_LOGICAL_LIMIT_BYTES * 0.8 && sizes.logicalBytes <= BARRIER_LOGICAL_LIMIT_BYTES) {
      warnings.push('barrier_db_near_limit');
    }
    const result = {
      state,
      repairPending: state !== 'ok' ? true : this.repairPending,
      barrierDbId: this.barrierDbId,
      schemaVersion: BARRIER_SCHEMA_VERSION,
      barrierGeneration: this.barrierGeneration,
      repairGeneration: this.repairGeneration,
      db: {
        logicalBytes: sizes.logicalBytes,
        walBytes: sizes.walBytes,
        physicalBytes: sizes.physicalBytes,
        limitLogicalBytes: BARRIER_LOGICAL_LIMIT_BYTES,
        walCheckpointThresholdBytes: BARRIER_WAL_CHECKPOINT_THRESHOLD_BYTES,
        walHardBytes: BARRIER_WAL_HARD_BYTES,
        checkpointState: this.checkpointState,
        pageCount: sizes.pageCount,
        rowCount: 0,
        settlementHolds: { active: 0, inProgress: 0, supersedes: 0, total: 0, limitActive: BARRIER_ACTIVE_HOLD_LIMIT, releasedRows: 0, pendingAuditRows: 0 },
        proofConsumption: {
          activeCurrentRows: 0, activeCurrentReserve: 2000,
          activeInflightRows: 0, activeInflightReserve: 2000,
          activeTableLimit: BARRIER_PROOF_ACTIVE_LIMIT,
          historyRows: 0, historyLimit: BARRIER_PROOF_HISTORY_LIMIT,
          totalTableLimit: BARRIER_PROOF_NONCE_LIMIT,
        },
        proofNonceDigest: { rows: 0, activeRows: 0, historyRows: 0, limit: BARRIER_PROOF_NONCE_LIMIT, bytesBudget: 1572864 },
        cleanupPlans: {
          rows: 0, limitRows: BARRIER_CLEANUP_PLAN_LIMIT, rowBytesLimit: 768,
          planned: 0, compacting: 0, aborted: 0, expired: 0, finalized24h: 0,
          files: 0, bytes: 0, snapshotFiles: 0, manifestFiles: 0,
          priorityReserveFiles: 512, priorityReserveBytes: 8388608,
          limitFiles: 20000, limitBytes: 134217728,
          orphanFiles: 0, orphanBytes: 0, orphanLimitFiles: 2000, orphanLimitBytes: 8388608,
        },
      },
      budgetAllocation: BARRIER_BUDGET_ALLOCATION,
      activeMigrationJournal: { rows: 0, prepared: 0, committed: 0, limitRows: 2000, rowBytesLimit: 2048, targets: { history: 0, spill: 0 }, stagingPreparedFiles: 0 },
      foldJournal: { rows: 0, prepared: 0, committed: 0, limitRows: 4, rowBytesLimit: 16384, modes: { fold: 0, refresh: 0 } },
      hotFiles: {
        activeCurrent: 0, activeInflight: 0, activeReserveFiles: 2000, inflightReserveFiles: 2000,
        activeFiles: 0, activeLimitFiles: 4000, activeBytes: 0, activeLimitBytes: 4194304,
        historyFiles: 0, historyLimitFiles: 2000, historyBytes: 0, historyLimitBytes: 4194304,
        total: 0, totalLimitFiles: 6000, totalLimitBytes: 8388608,
      },
      spill: {
        segments: 0, bytes: 0, limitSegments: 1024, limitBytes: 268435456,
        segmentLimitBytes: 262144, pendingCleanupSources: 0, diskBytes: 0,
        prepared: { operationId: null, files: 0, bytes: 0, limitFiles: 16, limitBytes: 4194304 },
        aborted: { files: 0, bytes: 0, limitFiles: 256, limitBytes: 67108864 },
      },
      folded: {
        files: 0, bytes: 0, limitFiles: 257, limitBytes: 5242880,
        bucketsUsed: 0, bucketsLimit: 256, bucketBytesLimit: 16384,
        ledgerFile: null, ledgerBytes: 0, ledgerBytesLimit: 524288,
        ledgerSeq: 0, foldSeq: 0, refreshSeq: 0, epochSeq: 0,
        foldCommitRingEntries: 0, foldCommitRingLimit: 1024, foldCommitRingHash: null,
        lastRefreshSeq: null, prunedThroughFoldSeq: 0, prunedFoldChainDigest: null,
        earliestEpoch: null, latestEpoch: null, prunedThroughEpochSeq: null, latestWatermarks: {},
        staging: { files: 0, bytes: 0, limitFiles: 256, limitBytes: 4194304 },
        totalLimitFiles: 513, totalLimitBytes: 9437184,
      },
      quarantine: { files: 0, bytes: 0, limitFiles: 4000, limitBytes: 8388608, orphans: 0 },
      compacted: { files: 0, bytes: 0, limitFiles: 4000, limitBytes: 16777216, entries: 0 },
      releasedAudit: {
        files: 0, bytes: 0, activeReserveFiles: 2000, activeReserveBytes: 4194304,
        historyLimitFiles: 8000, historyLimitBytes: 16777216,
        totalLimitFiles: 10000, totalLimitBytes: 20971520, pendingRows: 0,
        compacted: { files: 0, bytes: 0, limitFiles: 256, limitBytes: 16777216, chunks: 0, terminalEvidenceMissingChunks: 0 },
        rollup: {
          file: null, bytes: 0, rollupSeq: 0, epochSeq: 0, entryCount: 0, rolledChunkCount: 0,
          lastRolledChunkSeq: 0, limitBytes: 65536, earliestEpoch: null, latestEpoch: null,
          prunedThroughEpochSeq: null,
        },
      },
      rebuildScan: { activeScanId: null, pages: 0, bytes: 0, limitBytes: 4194304 },
      counts: {},
      limits: {
        settlementHolds: BARRIER_ACTIVE_HOLD_LIMIT,
        proofConsumptionActive: BARRIER_PROOF_ACTIVE_LIMIT,
        proofConsumptionHistory: BARRIER_PROOF_HISTORY_LIMIT,
        proofNonceDigest: BARRIER_PROOF_NONCE_LIMIT,
        logicalBytes: BARRIER_LOGICAL_LIMIT_BYTES,
        physicalBytes: BARRIER_PHYSICAL_HARD_BYTES,
      },
      warnings,
    };
    if (this.isHealthy() && this.db) {
      try {
        const one = (sql) => Number(this.db.prepare(sql).get()?.n ?? 0);
        const active = one("SELECT COUNT(*) AS n FROM settlement_holds WHERE state='active' AND revoked_at IS NULL");
        const inProgress = one("SELECT COUNT(*) AS n FROM settlement_holds WHERE state='in_progress' AND revoked_at IS NULL");
        const supersedes = one("SELECT COUNT(*) AS n FROM settlement_holds WHERE state='supersedes' AND revoked_at IS NULL");
        const total = one('SELECT COUNT(*) AS n FROM settlement_holds');
        const proofActive = one('SELECT COUNT(*) AS n FROM proof_consumption_active');
        const proofHistory = one('SELECT COUNT(*) AS n FROM proof_consumption_history');
        const nonceRows = one('SELECT COUNT(*) AS n FROM proof_nonce_digest');
        const cleanupRows = one('SELECT COUNT(*) AS n FROM cleanup_plans');
        const amjRows = one('SELECT COUNT(*) AS n FROM active_migration_journal');
        const foldRows = one('SELECT COUNT(*) AS n FROM fold_journal');
        result.db.rowCount = active + inProgress + supersedes + proofActive + proofHistory + cleanupRows + amjRows + foldRows;
        result.db.settlementHolds = {
          active, inProgress, supersedes, total,
          limitActive: BARRIER_ACTIVE_HOLD_LIMIT, releasedRows: 0, pendingAuditRows: 0,
        };
        result.db.proofConsumption = {
          ...result.db.proofConsumption,
          activeCurrentRows: proofActive,
          historyRows: proofHistory,
        };
        result.db.proofNonceDigest = {
          ...result.db.proofNonceDigest,
          rows: nonceRows,
          activeRows: one("SELECT COUNT(*) AS n FROM proof_nonce_digest WHERE namespace='active'"),
          historyRows: one("SELECT COUNT(*) AS n FROM proof_nonce_digest WHERE namespace='history'"),
        };
        result.db.cleanupPlans.rows = cleanupRows;
        result.activeMigrationJournal.rows = amjRows;
        result.foldJournal.rows = foldRows;
        const liveHoldPredicate = "state IN ('active','in_progress','supersedes') AND revoked_at IS NULL";
        const activeProofRows = one('SELECT COUNT(*) AS n FROM proof_consumption_active');
        const currentProofRows = one(`SELECT COUNT(*) AS n FROM proof_consumption_active p WHERE EXISTS (
          SELECT 1 FROM settlement_holds h
          WHERE h.scope_hash = p.scope_hash AND h.hold_token = p.hold_token AND h.attempt = p.attempt
            AND h.${liveHoldPredicate}
            AND h.latest_consumed_attempt = p.attempt AND h.latest_consumed_nonce_digest = p.nonce_digest
        )`);
        result.db.proofConsumption = {
          ...result.db.proofConsumption,
          activeCurrentRows: currentProofRows,
          activeInflightRows: Math.max(0, activeProofRows - currentProofRows),
          historyRows: proofHistory,
        };
        result.db.proofNonceDigest = {
          ...result.db.proofNonceDigest,
          rows: nonceRows,
          activeRows: one("SELECT COUNT(*) AS n FROM proof_nonce_digest WHERE namespace='active'"),
          historyRows: one("SELECT COUNT(*) AS n FROM proof_nonce_digest WHERE namespace='history'"),
        };
        // cleanup plans breakdown + files/bytes
        const cleanupStates = Object.fromEntries(
          this.db.prepare('SELECT state, COUNT(*) AS n FROM cleanup_plans GROUP BY state').all().map((r) => [r.state, Number(r.n)]),
        );
        const cleanupDir = join(this.paths.reconcileDir, 'cleanup-plans');
        const cleanupDirStat = await dirSummaryRecursive(cleanupDir);
        const cleanupEntries = await readdir(cleanupDir, { withFileTypes: true }).catch(() => []);
        let snapshotFiles = 0;
        let manifestFiles = 0;
        for (const entry of cleanupEntries) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          if (entry.name.endsWith('.manifest.json')) manifestFiles += 1;
          else snapshotFiles += 1;
        }
        const orphanStat = await dirSummaryRecursive(join(cleanupDir, '.orphan'));
        result.db.cleanupPlans = {
          ...result.db.cleanupPlans,
          planned: cleanupStates.planned ?? 0,
          compacting: cleanupStates.compacting ?? 0,
          aborted: cleanupStates.aborted ?? 0,
          expired: cleanupStates.expired ?? 0,
          finalized24h: one(`SELECT COUNT(*) AS n FROM cleanup_plans WHERE state='finalized' AND finalized_at >= ${Number(this.now()) - 86_400_000}`),
          files: cleanupDirStat.files,
          bytes: cleanupDirStat.bytes,
          snapshotFiles,
          manifestFiles,
          orphanFiles: orphanStat.files,
          orphanBytes: orphanStat.bytes,
        };
        // active_migration_journal / fold_journal breakdown
        const amjPrepared = one("SELECT COUNT(*) AS n FROM active_migration_journal WHERE state='prepared'");
        const amjCommitted = one("SELECT COUNT(*) AS n FROM active_migration_journal WHERE state='committed'");
        const preparedSpillStat = await dirSummaryRecursive(join(this.paths.proofSpillDir, '.prepared'));
        result.activeMigrationJournal = {
          ...result.activeMigrationJournal,
          prepared: amjPrepared,
          committed: amjCommitted,
          targets: {
            history: one("SELECT COUNT(*) AS n FROM active_migration_journal WHERE target_namespace='history'"),
            spill: one("SELECT COUNT(*) AS n FROM active_migration_journal WHERE target_namespace='spill'"),
          },
          stagingPreparedFiles: preparedSpillStat.files,
        };
        result.foldJournal = {
          ...result.foldJournal,
          prepared: one("SELECT COUNT(*) AS n FROM fold_journal WHERE state='prepared'"),
          committed: one("SELECT COUNT(*) AS n FROM fold_journal WHERE state='committed'"),
          modes: {
            fold: one("SELECT COUNT(*) AS n FROM fold_journal WHERE mode='fold'"),
            refresh: one("SELECT COUNT(*) AS n FROM fold_journal WHERE mode='refresh'"),
          },
        };
        // hot proof files
        const activeFiles = await dirSummary(this.paths.proofActiveDir);
        const historyFiles = await dirSummary(this.paths.proofHistoryDir);
        result.hotFiles = {
          ...result.hotFiles,
          activeCurrent: currentProofRows,
          activeInflight: Math.max(0, activeProofRows - currentProofRows),
          activeFiles: activeFiles.files,
          activeBytes: activeFiles.bytes,
          historyFiles: historyFiles.files,
          historyBytes: historyFiles.bytes,
          total: activeFiles.files + historyFiles.files,
        };
        // spill / aborted / prepared
        const spillStat = await dirSummary(this.paths.proofSpillDir);
        const abortedStat = await dirSummaryRecursive(join(this.paths.proofSpillDir, '.aborted'));
        result.spill = {
          ...result.spill,
          segments: spillStat.files,
          bytes: spillStat.bytes,
          diskBytes: spillStat.bytes + preparedSpillStat.bytes + abortedStat.bytes,
          prepared: { ...result.spill.prepared, files: preparedSpillStat.files, bytes: preparedSpillStat.bytes },
          aborted: { ...result.spill.aborted, files: abortedStat.files, bytes: abortedStat.bytes },
        };
        // folded canonical/staging
        const foldedFound = await this.readFoldedLedger().catch(() => null);
        const ladder = foldedFound?.ledger ?? null;
        const bucketsStat = await dirSummary(join(this.paths.proofFoldedDir, 'buckets'));
        const noncesStat = await dirSummary(join(this.paths.proofFoldedDir, 'nonces')).catch(() => ({ files: 0, bytes: 0 }));
        const ledgerStat = await stat(join(this.paths.proofFoldedDir, 'ledger.json')).catch(() => null);
        const stagingStat = await dirSummaryRecursive(join(this.paths.proofFoldedDir, '.staging'));
        const foldedCanonicalFiles = bucketsStat.files + (ledgerStat?.isFile() ? 1 : 0);
        const foldedCanonicalBytes = bucketsStat.bytes + (ledgerStat?.isFile() ? ledgerStat.size : 0);
        result.folded = {
          ...result.folded,
          files: foldedCanonicalFiles,
          bytes: foldedCanonicalBytes,
          bucketsUsed: bucketsStat.files,
          nonceSegments: noncesStat.files,
          nonceSegmentBytes: noncesStat.bytes,
          ledgerFile: ledgerStat?.isFile() ? 'ledger.json' : null,
          ledgerBytes: ledgerStat?.isFile() ? ledgerStat.size : 0,
          ledgerSeq: ladder?.ledgerSeq ?? 0,
          foldSeq: ladder?.foldSeq ?? 0,
          refreshSeq: ladder?.refreshSeq ?? 0,
          epochSeq: ladder?.epochSeq ?? 0,
          foldCommitRingEntries: ladder?.foldCommitRing?.length ?? 0,
          foldCommitRingHash: ladder?.foldCommitRingHash ?? null,
          lastRefreshSeq: ladder?.lastRefreshCommit?.refreshSeq ?? null,
          prunedThroughFoldSeq: ladder?.prunedThroughFoldSeq ?? 0,
          prunedFoldChainDigest: ladder?.prunedFoldChainDigest ?? null,
          earliestEpoch: ladder?.foldCommitRing?.length ? Math.min(...ladder.foldCommitRing.map((r) => r.epochSeq)) : null,
          latestEpoch: ladder?.foldCommitRing?.length ? Math.max(...ladder.foldCommitRing.map((r) => r.epochSeq)) : null,
          prunedThroughEpochSeq: ladder?.prunedThroughEpochSeq ?? null,
          staging: { ...result.folded.staging, files: stagingStat.files, bytes: stagingStat.bytes },
        };
        // quarantine / compacted
        const quarantineStat = await dirSummaryRecursive(join(this.paths.reconcileDir, 'proof-consumption', '.quarantine'));
        result.quarantine = { ...result.quarantine, files: quarantineStat.files, bytes: quarantineStat.bytes };
        const compactedStat = await dirSummary(this.paths.proofCompactedDir);
        const compactedEntries = await readdir(this.paths.proofCompactedDir, { withFileTypes: true }).catch(() => []);
        let compactedEntryCount = 0;
        for (const entry of compactedEntries) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          try {
            const parsed = JSON.parse(await readFile(join(this.paths.proofCompactedDir, entry.name), 'utf8'));
            if (Array.isArray(parsed.entries)) compactedEntryCount += parsed.entries.length;
          } catch { /* ignore */ }
        }
        result.compacted = {
          ...result.compacted,
          files: compactedStat.files,
          bytes: compactedStat.bytes,
          entries: compactedEntryCount,
        };
        // released audit active/history/compacted/rollup
        const releasedActive = await dirSummary(this.paths.releasedActiveDir);
        const releasedHistory = await dirSummary(this.paths.releasedHistoryDir);
        const releasedCompacted = await dirSummary(join(this.paths.reconcileDir, 'barrier-released', '.compacted'));
        const rollupPath = join(this.paths.reconcileDir, 'barrier-released', 'rollup.json');
        const rollupRaw = await readJsonSafe(rollupPath, null);
        const rollupStat = await stat(rollupPath).catch(() => null);
        result.releasedAudit = {
          ...result.releasedAudit,
          files: releasedActive.files + releasedHistory.files,
          bytes: releasedActive.bytes + releasedHistory.bytes,
          compacted: {
            ...result.releasedAudit.compacted,
            files: releasedCompacted.files,
            bytes: releasedCompacted.bytes,
          },
          rollup: {
            ...result.releasedAudit.rollup,
            file: rollupStat?.isFile() ? rollupPath : null,
            bytes: rollupStat?.isFile() ? rollupStat.size : 0,
            rollupSeq: rollupRaw?.rollupSeq ?? 0,
            epochSeq: rollupRaw?.epochSeq ?? 0,
            entryCount: rollupRaw?.entryCount ?? 0,
            rolledChunkCount: rollupRaw?.rolledChunkCount ?? 0,
            lastRolledChunkSeq: rollupRaw?.lastRolledChunkSeq ?? 0,
            earliestEpoch: rollupRaw?.earliestEpoch ?? null,
            latestEpoch: rollupRaw?.latestEpoch ?? null,
            prunedThroughEpochSeq: rollupRaw?.prunedThroughEpochSeq ?? null,
          },
        };
        const rebuildStat = await dirSummaryRecursive(join(this.paths.reconcileDir, 'rebuild-scan'));
        result.rebuildScan = { ...result.rebuildScan, pages: rebuildStat.files, bytes: rebuildStat.bytes };
        if (result.db.proofConsumption.activeCurrentRows >= 1600
          || result.db.proofConsumption.activeInflightRows >= 1600
          || result.db.proofConsumption.historyRows >= 1600) {
          result.warnings.push('proof_consumption_near_full');
        }
        if (result.db.proofConsumption.historyRows >= BARRIER_PROOF_HISTORY_LIMIT) {
          result.warnings.push('proof_consumption_history_full');
        }
        if (result.compacted.files >= 3200) result.warnings.push('proof_compacted_near_full');
        if (result.compacted.files >= 4000) result.warnings.push('proof_compacted_full');
      } catch {
        // status 只读 best-effort；不抛错。
      }
    }
    return result;
  }

  async close() {
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
  }
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/** 供 worker/daemon 校验 barrier 行 authorization。 */
export function holdAuthorizationMatches(hold, auth) {
  if (!hold || !auth) return false;
  return hold.ownerToken === auth.ownerToken
    && hold.workerEpoch === auth.epoch
    && hold.workerPid === auth.workerPid
    && Math.abs(hold.workerStartTime - auth.workerStartTime) <= 5000
    && hold.workerTokenHash === auth.workerTokenHash
    && hold.workerSession === auth.workerSession
    && hold.workerTokenHash === auth.currentWorkerTokenHash;
}

/** 测试/诊断用：读取 release audit 目录。 */
export async function listReleaseAudits(dataDir) {
  const paths = barrierPaths(dataDir);
  const out = [];
  for (const dir of [paths.releasedActiveDir, paths.releasedHistoryDir]) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const raw = await readJsonSafe(join(dir, entry.name), null);
      if (raw) out.push(raw);
    }
  }
  const compactedEntries = await readdir(paths.releasedCompactedDir, { withFileTypes: true }).catch(() => []);
  for (const entry of compactedEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const raw = await readJsonSafe(join(paths.releasedCompactedDir, entry.name), null);
    if (!raw) continue;
    try {
      validateReleasedCompactedChunk(raw, entry.name);
      for (const chunkEntry of raw.entries) out.push(chunkEntry);
    } catch { /* corrupt chunk fail-closed elsewhere */ }
  }
  return out;
}

export { writePrivateTextDurable };
