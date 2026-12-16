// C2.1 独立 durable capability-side barrier（<dataDir>/reconcile/capability-barriers.sqlite）。
//
// 仅保存 IDs/hashes/enums/outcome；不含任何记忆内容/正文/摘要；不同步；不在 L2 cache 内。
// 屏障有效性 = state ∈ {active,in_progress,supersedes} && revoked_at == null，永不因
// LCK-3 tick lease/expires_at 自动解除；只有显式授权 release 证据解除。
// 缺失/损坏/不一致进入 barrierCorrupt fail-closed，等待 rebuildBarrier 专用修复。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, readdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  acquireSafeLock,
  canonicalJson,
  ensurePrivateDir,
  fsyncDir,
  readJsonSafe,
  sha256Hex,
  writeJsonDurable,
  writePrivateTextDurable,
} from './reconcile-safe-lock.mjs';
import { pidAlive, processStartTimeOf, identityLive } from './reconcile-safe-lock.mjs';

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
    target_namespace TEXT NOT NULL CHECK(target_namespace IN ('history','spill')),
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

/** 只读 durable roots probe：用于 fresh bootstrap 与 corrupt 判定。 */
export async function probeDurableReferences(dataDir, options = {}) {
  const refs = [];
  const checkDir = async (dir, label, suffix = '.json') => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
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
  // live writers 探测：sidecar start.lock / outbox mutation lock / maintenance lock / guard.
  const lockPaths = [
    join(dataDir, 'start.lock'),
    join(dataDir, 'outbox', 'rotation.lock'),
    join(dataDir, 'outbox', 'rotation.reclaim'),
    join(dataDir, 'reconcile', 'maintenance.lock'),
  ].filter((lockPath) => !(options.ignoreMaintenanceLock && lockPath.endsWith('maintenance.lock')));
  for (const lockPath of lockPaths) {
    const raw = await readJsonSafe(lockPath, null);
    if (raw && typeof raw.pid === 'number') {
      if (identityLive(raw.pid, typeof raw.processStartTime === 'number' ? raw.processStartTime : raw.pid, {
        pidAlive,
        startTimeOf: typeof raw.processStartTime === 'number' ? processStartTimeOf : () => null,
      })) {
        refs.push(`live-lock:${lockPath}`);
      }
    } else if (await fileExists(lockPath)) {
      // 损坏/未知锁：保守按存在处理。
      refs.push(`lock:${lockPath}`);
    }
  }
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
  const { dataDir, now = () => Date.now(), DatabaseSync: DbClass } = options;
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir required');
  const paths = barrierPaths(dataDir);
  await ensurePrivateDir(dataDir).catch(() => undefined);
  await ensurePrivateDir(paths.reconcileDir).catch(() => undefined);
  const runtime = new CapabilityBarrierRuntime({
    dataDir,
    paths,
    now,
    DbClass,
  });
  await runtime.open();
  return runtime;
}

export class CapabilityBarrierRuntime {
  constructor({ dataDir, paths, now, DbClass }) {
    this.dataDir = dataDir;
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

  async open() {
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
    } catch (error) {
      const code = error?.code === 'barrier_corrupt'
        ? error.code
        : error?.code === 'barrier_repair_in_progress'
          ? error.code
          : 'barrier_corrupt';
      this.corruptReason = error?.message ?? String(error);
      this.markCorrupt(code === 'barrier_repair_in_progress' ? error.message : this.corruptReason);
    }
    await chmodDbFiles(this.paths).catch(() => undefined);
    return this;
  }

  async freshBootstrap() {
    const guard = await acquireSafeLock(this.paths.migrateGuardPath, {
      ownerToken: `barrier_boot_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard',
      now: this.now(),
      timeoutMs: 3000,
      pollMs: 10,
    });
    try {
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
    } finally {
      await guard.release().catch(() => false);
    }
  }

  async handleMarkerMissingWithDb() {
    // 崩溃在 DB 已建→marker 前：仅空初始 schema + 0 rows + 无 durable 引用允许补写 marker。
    const guard = await acquireSafeLock(this.paths.migrateGuardPath, {
      ownerToken: `barrier_marker_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard',
      now: this.now(),
      timeoutMs: 3000,
      pollMs: 10,
    });
    try {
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
    } finally {
      await guard.release().catch(() => false);
    }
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
    const guard = await acquireSafeLock(this.paths.migrateGuardPath, {
      ownerToken: `barrier_validate_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard',
      now: this.now(),
      timeoutMs: 3000,
      pollMs: 10,
    });
    try {
      if (!(await fileExists(this.paths.dbPath))) {
        throw new BarrierError('barrier_corrupt', 'marker 存在但 barrier DB 缺失');
      }
      let db;
      try {
        db = new this.DbClass(this.paths.dbPath);
        applySqlitePragmas(db);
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
    } finally {
      await guard.release().catch(() => false);
    }
  }

  async writeGenerationMirror(generation, repairGeneration) {
    const mirror = {
      version: 1,
      barrierDbId: this.barrierDbId,
      barrierGeneration: generation,
      repairGeneration,
      updatedAt: this.now(),
    };
    await writeJsonDurable(this.paths.generationPath, mirror);
    await chmod(this.paths.generationPath, 0o600).catch(() => undefined);
  }

  async syncGenerationMirror() {
    if (!this.isHealthy()) return;
    const existing = await readJsonSafe(this.paths.generationPath, null);
    if (existing
      && existing.barrierDbId === this.barrierDbId
      && existing.barrierGeneration === this.barrierGeneration
      && existing.repairGeneration === this.repairGeneration) {
      return;
    }
    // DB 是权威；镜像缺失/落后只重建/收敛镜像，不设 barrierCorrupt。
    await this.writeGenerationMirror(this.barrierGeneration, this.repairGeneration);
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

  async commitMutation(fn) {
    this.ensureHealthy();
    await this.maybeCheckpoint();
    const db = this.db;
    let generationIncrement = 0;
    const bump = () => { generationIncrement += 1; };
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn(db, bump);
      if (generationIncrement > 0) {
        this.barrierGeneration += generationIncrement;
        setSchemaMeta(db, 'barrier_generation', String(this.barrierGeneration));
      }
      setSchemaMeta(db, 'updated_at', String(this.now()));
      db.exec('COMMIT');
      await this.syncGenerationMirror();
      await chmodDbFiles(this.paths).catch(() => undefined);
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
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
        if (existing && existing.hold_token === input.holdToken && existing.attempt === input.attempt) {
          return { duplicate: true, row: this.rowToHold(existing) };
        }
        if (existing && input.allowReplace !== true) {
          throw new BarrierError('stale_settlement_hold', '同 scope 已存在 active barrier', false);
        }
        if (activeCount + (existing ? 0 : 1) > BARRIER_ACTIVE_HOLD_LIMIT) {
          throw new BarrierError('idempotency_authority_unavailable', 'active barrier 行达上限', true);
        }
        if (existing) {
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
          input.outcome ?? 'pending',
          JSON.stringify(input.evidenceIds ?? []),
          JSON.stringify(input.evidenceHashes ?? []),
          input.evidenceHash ?? '',
          input.phase ?? 'reconciling',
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
          now,
          now,
          input.expiresAt ?? now + 300_000,
          input.orphanSince ?? now,
        );
        bump();
        return { duplicate: false };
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
    const now = input.now ?? this.now();
    const hold = await this.getHoldByToken({
      scopeHash: input.scopeHash,
      holdToken: input.holdToken,
      attempt: input.attempt,
    });
    if (!hold) throw new BarrierError('barrier_corrupt', 'adopt 目标 barrier 行缺失');
    if (hold.state === 'released' || hold.revokedAt !== null) {
      throw new BarrierError('stale_settlement_hold', 'barrier 行已释放');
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
    const attempt = oldAlive ? hold.attempt : hold.attempt + 1;
    const nonce = input.nonce ?? randomBytes(16).toString('hex');
    const issuedAt = now;
    const expiresAt = Math.min(issuedAt + PROOF_TTL_MS_MAX, lock.leaseUntil);
    await this.commitMutation((db, bump) => {
      const row = db.prepare('SELECT * FROM settlement_holds WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
        .get(input.scopeHash, input.holdToken, input.attempt);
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
          now, now, now + 60_000, input.scopeHash, input.holdToken, input.attempt,
        );
      } else {
        db.prepare('DELETE FROM settlement_holds WHERE scope_hash=? AND hold_token=? AND attempt=?')
          .run(input.scopeHash, input.holdToken, input.attempt);
        db.prepare(
          `INSERT INTO settlement_holds(
            scope_hash, old_request_id, hold_token, state, outcome,
            evidence_ids_json, evidence_hashes_json, evidence_hash, phase,
            reintent_key, old_lineage_root_id,
            owner_token, worker_epoch, worker_pid, worker_start_time, worker_token_hash, worker_session,
            attempt, latest_attempt, last_proof_nonce_digest, last_proof_at,
            created_at, updated_at, expires_at, orphan_since
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          row.scope_hash, row.old_request_id, row.hold_token, row.state, row.outcome,
          row.evidence_ids_json, row.evidence_hashes_json, row.evidence_hash, row.phase,
          row.reintent_key, row.old_lineage_root_id,
          input.ownerToken, input.epoch, input.workerPid, input.workerStartTime,
          input.workerTokenHash, input.workerSession, attempt, attempt, sha256Hex(nonce), issuedAt,
          row.created_at, now, Math.max(row.expires_at, now + 60_000), now,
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
             phase = COALESCE(?, phase), reintent_key = COALESCE(?, reintent_key),
             old_lineage_root_id = COALESCE(?, old_lineage_root_id),
             reintent_op_id = COALESCE(?, reintent_op_id),
             release_eligible = CASE WHEN ? IS NOT NULL THEN ? ELSE release_eligible END,
             updated_at = ?
         WHERE scope_hash = ? AND hold_token = ? AND attempt = ?`,
      ).run(
        input.outcome ?? null,
        input.evidenceHash ?? null,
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
    const nonceDigest = audit.nonceDigest ?? sha256Hex(audit.nonce);
    const existing = this.db.prepare('SELECT * FROM proof_nonce_digest WHERE nonce_digest = ?').get(nonceDigest);
    if (existing) {
      const active = this.db.prepare('SELECT * FROM proof_consumption_active WHERE nonce_digest = ?').get(nonceDigest);
      const history = this.db.prepare('SELECT * FROM proof_consumption_history WHERE nonce_digest = ?').get(nonceDigest);
      const same = (active || history)
        && (active?.scope_hash ?? history?.scope_hash) === audit.scopeHash
        && (active?.hold_token ?? history?.hold_token) === audit.holdToken
        && (active?.attempt ?? history?.attempt) === audit.attempt;
      if (!same) throw new BarrierError('proof_consumption_corrupt', 'nonceDigest 全局冲突');
      return { duplicate: true };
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

  async release(input) {
    this.ensureHealthy();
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
      for (const dir of [this.paths.releasedActiveDir, this.paths.releasedHistoryDir]) {
        const raw = await readJsonSafe(join(dir, `${auditHash}.json`), null);
        if (raw && raw.holdToken === input.holdToken && raw.releaseReason === releaseReason) {
          return { released: true, state: 'released', releaseReason };
        }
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
    // 授权理由校验。
    if (releaseReason === 'settled_committed') {
      const ok = hold.outcome === 'committed'
        || hold.phase === 'reintent-authority-committed'
        || (typeof evidence.auditDigest === 'string' && hold.outcome === 'committed');
      if (!ok) throw new BarrierError('hold_release_not_authorized', 'settled_committed 证据不足');
    } else if (releaseReason === 's2_supersedes') {
      const opId = evidence.reintentOpId;
      if (typeof opId !== 'string' || !opId || hold.phase !== 'reintent-ab-committed'
        || (hold.reintentOpId && hold.reintentOpId !== opId)) {
        throw new BarrierError('hold_release_not_authorized', 's2_supersedes 映射未持久化或 opId 不匹配');
      }
    } else if (releaseReason === 'terminal') {
      if (typeof evidence.terminalDigest !== 'string' || !evidence.terminalDigest
        || (hold.phase !== 'terminal' && hold.phase !== 'reintent-authority-committed' && hold.phase !== 'reconciling')) {
        // 允许 evidence 标记 raw 已删但要求 terminal summary digest。
        if (typeof evidence.terminalDigest !== 'string' || !evidence.terminalDigest) {
          throw new BarrierError('hold_release_not_authorized', 'terminal 证据缺失');
        }
      }
    } else if (releaseReason === 'restore_active_retry' || releaseReason === 'restore_dead') {
      if (hold.outcome === 'committed') {
        throw new BarrierError('hold_release_not_authorized', 'committed hold 不允许 restore release');
      }
      if (releaseReason === 'restore_active_retry' && hold.outcome !== 'not_committed' && hold.outcome !== 'pending') {
        throw new BarrierError('hold_release_not_authorized', 'restore_active_retry 证据不足');
      }
      if (releaseReason === 'restore_dead' && hold.outcome !== 'not_committed' && hold.outcome !== 'pending') {
        throw new BarrierError('hold_release_not_authorized', 'restore_dead 证据不足');
      }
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
    await ensurePrivateDir(this.paths.releasedActiveDir);
    const activeStat = await dirSummary(this.paths.releasedActiveDir);
    if (activeStat.files + 1 > BARRIER_RELEASE_ACTIVE_FILES
      || activeStat.bytes + 1024 > BARRIER_RELEASE_ACTIVE_BYTES) {
      throw new BarrierError('idempotency_authority_unavailable', 'barrier-released active 保留槽已满', true);
    }
    const auditPath = join(this.paths.releasedActiveDir, `${auditHash}.json`);
    await writeJsonDurable(auditPath, audit);
    await chmod(auditPath, 0o600).catch(() => undefined);
    try {
      await this.commitMutation((db, bump) => {
        db.prepare('DELETE FROM settlement_holds WHERE scope_hash=? AND hold_token=? AND attempt=?')
          .run(hold.scopeHash, hold.holdToken, hold.attempt);
        bump();
      });
    } catch (error) {
      // DB 删除失败：audit 已持久化，保留 audit 供重试；行仍 active（不计审计失败）。
      this.warnings.add('released_audit_pending');
      throw error;
    }
    // active -> history 迁移（history 有空间时）；失败保留 active 不阻塞。
    try {
      const histDir = this.paths.releasedHistoryDir;
      await ensurePrivateDir(histDir);
      const histStat = await dirSummary(histDir);
      if (histStat.files + 1 <= BARRIER_RELEASE_HISTORY_FILES
        && histStat.bytes + 1024 <= BARRIER_RELEASE_HISTORY_BYTES) {
        const dest = join(histDir, `${auditHash}.json`);
        await rename(auditPath, dest);
        await fsyncDir(histDir);
        await fsyncDir(this.paths.releasedActiveDir);
        await chmod(dest, 0o600).catch(() => undefined);
      }
    } catch {
      // keep active audit
    }
    return { released: true, state: 'released', releaseReason };
  }

  async rebuildBarrier(input) {
    const now = input.now ?? this.now();
    const scanProof = input.scanProof;
    const items = Array.isArray(input.items) ? input.items : null;
    if (!scanProof || !items) {
      throw new BarrierError('barrier_repair_evidence_invalid', 'rebuild 缺少 scanProof/items');
    }
    // 证据合法性（只允许 IDs/hashes/enums；禁止包含记忆内容字段）。
    const forbiddenKeys = new Set(['content', 'body', 'text', 'summary', 'state', 'prose', 'object', 'value', 'oldSnapshot', 'newBody']);
    for (const item of items) {
      if (!isObject(item) || typeof item.kind !== 'string') {
        throw new BarrierError('barrier_repair_evidence_invalid', '证据项 shape 非法');
      }
      for (const key of Object.keys(item)) {
        if (forbiddenKeys.has(key)) {
          throw new BarrierError('barrier_repair_evidence_invalid', `证据项包含禁止字段 ${key}`);
        }
      }
    }
    if (typeof scanProof.noDurableReferences === 'boolean' && scanProof.noDurableReferences === false
      && items.length === 0) {
      throw new BarrierError('barrier_repair_evidence_invalid', '声明非空但证据为空');
    }
    if (scanProof.noDurableReferences === true) {
      if (items.length > 0) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'noDurableReferences=true 但证据非空');
      }
      const durable = await probeDurableReferences(this.dataDir, { ignoreMaintenanceLock: true });
      // 仅允许 barrier 自身隔离文件/旧 DB；仍有 durable 引用时拒绝空重建。
      const relevant = durable.refs.filter((ref) => !ref.startsWith('aux/'));
      if (relevant.length > 0 && input.allowNonEmptyEvidence !== true) {
        throw new BarrierError('barrier_repair_evidence_invalid', 'noDurableReferences 与 durable 引用不一致');
      }
    } else {
      if (items.length === 0) {
        throw new BarrierError('barrier_repair_evidence_invalid', '非空声明/空证据不允许空库重建');
      }
    }
    const guard = await acquireSafeLock(this.paths.migrateGuardPath, {
      ownerToken: `barrier_rebuild_${randomBytes(8).toString('hex')}`,
      kind: 'barrier-migrate-guard',
      now,
      timeoutMs: 3000,
      pollMs: 10,
    });
    try {
      const markerRaw = await readJsonSafe(this.paths.markerPath, null);
      const markerValid = isObject(markerRaw)
        && markerRaw.version === 1 && markerRaw.kind === 'barrier_initialized'
        && typeof markerRaw.barrierDbId === 'string' && /^bdi_[0-9a-f]{64}$/.test(markerRaw.barrierDbId);
      let oldGeneration = 0;
      let oldRepair = 0;
      let oldDbReadable = false;
      try {
        if (await fileExists(this.paths.dbPath)) {
          const oldDb = new this.DbClass(this.paths.dbPath, { readOnly: true });
          try {
            oldGeneration = Number(schemaMeta(oldDb, 'barrier_generation') ?? 0) || 0;
            oldRepair = Number(schemaMeta(oldDb, 'repair_generation') ?? 0) || 0;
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
      if (this.db) {
        try { this.db.close(); } catch { /* ignore */ }
        this.db = null;
      }
      const ts = now;
      if (await fileExists(this.paths.dbPath)) {
        await rename(this.paths.dbPath, `${this.paths.dbPath}.corrupt-${ts}`).catch(() => undefined);
      }
      for (const suffix of ['-wal', '-shm']) {
        const path = `${this.paths.dbPath}${suffix}`;
        if (await fileExists(path)) {
          await rename(path, `${path}.corrupt-${ts}`).catch(() => undefined);
        }
      }
      const newDbId = markerValid ? markerRaw.barrierDbId : barrierDbIdOf(now);
      const db = new this.DbClass(this.paths.dbPath);
      applySqlitePragmas(db);
      createSchema(db);
      const barrierGeneration = Math.max(oldDbReadable ? oldGeneration : 0, Number(scanProof.barrierGeneration) || 0) + 1;
      const repairGeneration = Math.max(oldRepair, Number(scanProof.repairGeneration) || 0) + 1;
      db.exec('BEGIN IMMEDIATE');
      try {
        setSchemaMeta(db, 'barrier_db_id', newDbId);
        setSchemaMeta(db, 'schema_version', String(BARRIER_SCHEMA_VERSION));
        setSchemaMeta(db, 'barrier_generation', String(barrierGeneration));
        setSchemaMeta(db, 'repair_generation', String(repairGeneration));
        setSchemaMeta(db, 'created_at', String(now));
        let restoredHolds = 0;
        let restoredProofConsumption = 0;
        let restoredReleasedAudits = 0;
        for (const item of items) {
          if (item.kind === 'reconcile_hold' || item.kind === 'intent_bound') {
            const bound = item.boundWorker ?? {};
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
              item.scopeHash ?? item.oldScopeHash,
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
            const tier = item.tier === 'history' ? 'history' : 'active';
            const table = tier === 'history' ? 'proof_consumption_history' : 'proof_consumption_active';
            db.prepare(
              `INSERT INTO ${table}(
                scope_hash, hold_token, attempt, nonce_digest, outcome, evidence_hash,
                proof_mac, issued_at, expires_at, consumed_at, audit_digest, location_area, location_item_id
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ).run(
              item.scopeHash, item.holdToken, item.attempt, item.nonceDigest, item.outcome,
              item.evidenceHash, item.proofMac, item.issuedAt, item.expiresAt, item.consumedAt,
              item.auditDigest ?? sha256Hex(canonicalJson(item)), item.location?.area ?? 'active',
              item.itemId ?? item.location?.itemId ?? '',
            );
            db.prepare(
              'INSERT INTO proof_nonce_digest(nonce_digest, namespace, scope_hash, hold_token, attempt, created_at) VALUES (?,?,?,?,?,?)',
            ).run(item.nonceDigest, tier, item.scopeHash, item.holdToken, item.attempt, now);
            restoredProofConsumption += 1;
          } else if (item.kind === 'terminal_evidence' && item.releaseReason) {
            restoredReleasedAudits += 1;
          }
        }
        db.exec('COMMIT');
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
          await writeJsonDurable(this.paths.markerPath, marker);
          await chmod(this.paths.markerPath, 0o600).catch(() => undefined);
        }
        await this.writeGenerationMirror(barrierGeneration, repairGeneration);
        await chmodDbFiles(this.paths).catch(() => undefined);
        return {
          ok: true,
          result: {
            rebuilt: true,
            restoredHolds,
            restoredProofConsumption,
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
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        try { db.close(); } catch { /* ignore */ }
        this.db = null;
        this.markCorrupt(error?.message ?? 'rebuild_failed');
        throw error instanceof BarrierError
          ? error
          : new BarrierError('barrier_corrupt', error?.message ?? 'rebuild 失败');
      }
    } finally {
      await guard.release().catch(() => false);
    }
  }

  async repairFromEvidence(input) {
    return this.rebuildBarrier(input);
  }

  async status() {
    const sizes = await this.dbSizes();
    const warnings = [...this.warnings];
    const state = this.isHealthy() ? 'ok' : 'corrupt';
    if (state === 'corrupt') warnings.push('barrier_corrupt');
    if (sizes.logicalBytes >= BARRIER_LOGICAL_LIMIT_BYTES * 0.8 && sizes.logicalBytes <= BARRIER_LOGICAL_LIMIT_BYTES) {
      warnings.push('barrier_db_near_limit');
    }
    const result = {
      state,
      repairPending: state === 'corrupt' ? true : this.repairPending,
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
        const activeFiles = await dirSummary(this.paths.proofActiveDir);
        const historyFiles = await dirSummary(this.paths.proofHistoryDir);
        const releasedActive = await dirSummary(this.paths.releasedActiveDir);
        const releasedHistory = await dirSummary(this.paths.releasedHistoryDir);
        result.hotFiles = {
          ...result.hotFiles,
          activeFiles: activeFiles.files,
          activeBytes: activeFiles.bytes,
          historyFiles: historyFiles.files,
          historyBytes: historyFiles.bytes,
          total: activeFiles.files + historyFiles.files,
        };
        result.releasedAudit = {
          ...result.releasedAudit,
          files: releasedActive.files + releasedHistory.files,
          bytes: releasedActive.bytes + releasedHistory.bytes,
        };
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
  return out;
}

export { writePrivateTextDurable };
