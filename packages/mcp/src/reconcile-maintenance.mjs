// C2.1 maintenance coordinator lease（LCK-3）、maintenance.guard（safe-lock）、
// epoch fencing、heartbeat CAS、gate 动态有效性校验与 worker 身份 hash。

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SafeLockBusyError,
  SafeLockError,
  acquireSafeLock,
  canonicalJson,
  ensurePrivateDir,
  fsyncDir,
  getProcessStartTime,
  identityLive,
  pidAlive,
  processStartTimeOf,
  readJsonSafe,
  sha256Hex,
  writeJsonDurable,
} from './reconcile-safe-lock.mjs';

export const MAINTENANCE_LEASE_MS = 90_000;
export const MAINTENANCE_HEARTBEAT_MS = 15_000;
export const MAINTENANCE_TICK_TIMEOUT_MS = 300_000;
export const MAINTENANCE_SAFETY_MARGIN_MS = 5_000;
export const MAINTENANCE_GATE_GRACE_MS = 15_000;

export class MaintenanceFenceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MaintenanceFenceError';
    this.code = code;
  }
}

export function maintenancePaths(dataDir) {
  const reconcileDir = join(dataDir, 'reconcile');
  return {
    reconcileDir,
    lockPath: join(reconcileDir, 'maintenance.lock'),
    epochPath: join(reconcileDir, 'maintenance.epoch'),
    guardPath: join(reconcileDir, 'maintenance.guard'),
    gatePath: join(reconcileDir, 'maintenance.gate'),
  };
}

export async function readMaintenanceLock(dataDir) {
  return readJsonSafe(maintenancePaths(dataDir).lockPath, null);
}

export async function readMaintenanceEpoch(dataDir) {
  const raw = await readJsonSafe(maintenancePaths(dataDir).epochPath, null);
  if (raw && typeof raw.epoch === 'number' && Number.isFinite(raw.epoch) && raw.epoch >= 0) {
    return Math.floor(raw.epoch);
  }
  return 0;
}

export function isMaintenanceLockShape(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  return record.version === 1
    && typeof record.ownerToken === 'string' && record.ownerToken.length > 0
    && typeof record.epoch === 'number' && Number.isInteger(record.epoch) && record.epoch >= 1
    && typeof record.sessionId === 'string'
    && typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0
    && typeof record.processStartTime === 'number'
    && typeof record.workerTokenHash === 'string'
    && typeof record.workerEntry === 'string'
    && typeof record.commandHash === 'string'
    && typeof record.argsFingerprint === 'string'
    && typeof record.homeHash === 'string'
    && typeof record.dataDirHash === 'string'
    && typeof record.acquiredAt === 'number'
    && typeof record.heartbeatAt === 'number'
    && typeof record.leaseUntil === 'number'
    && typeof record.fenced === 'boolean'
    && (record.fencedAt === undefined || typeof record.fencedAt === 'number')
    && (record.revokedAt === undefined || record.revokedAt === null || typeof record.revokedAt === 'number');
}

export function maintenanceLockFresh(record, now, options = {}) {
  if (!isMaintenanceLockShape(record)) return false;
  if (record.fenced === true || (record.revokedAt !== null && record.revokedAt !== undefined)) return false;
  if (!(now < record.leaseUntil)) return false;
  const alive = options.identityCheck
    ? options.identityCheck(record, now)
    : identityLive(record.pid, record.processStartTime, {
      ...(options.pidAlive ? { pidAlive: options.pidAlive } : {}),
      ...(options.startTimeOf ? { startTimeOf: options.startTimeOf } : {}),
    });
  return alive;
}

export function sessionValid(session, lockRecord, now) {
  if (!session || !lockRecord || !isMaintenanceLockShape(lockRecord)) return false;
  if (session.fenced || session.lost) return false;
  if (lockRecord.ownerToken !== session.ownerToken) return false;
  if (lockRecord.epoch !== session.epoch) return false;
  if (!(now < lockRecord.leaseUntil)) return false;
  if (lockRecord.fenced === true || (lockRecord.revokedAt !== null && lockRecord.revokedAt !== undefined)) return false;
  return true;
}

/**
 * 获取 LCK-3 maintenance lease。存活 holder（lease 新鲜且身份活）不抢占，返回 acquired:false。
 * stale 时可立即接管：epoch=max(persistedEpoch, old.epoch)+1，原子发布新 lock + epoch 文件。
 */
export async function acquireMaintenanceLease(input) {
  const {
    dataDir,
    sessionId,
    workerTokenHash,
    workerEntry,
    commandHash,
    argsFingerprint,
    homeHash,
    dataDirHash,
    now = () => Date.now(),
    leaseMs = MAINTENANCE_LEASE_MS,
    guardTimeoutMs = 300,
    identityCheck,
    phase = 'tick',
    jobId = null,
  } = input;
  const paths = maintenancePaths(dataDir);
  await ensurePrivateDir(paths.reconcileDir);
  let guard;
  try {
    guard = await acquireSafeLock(paths.guardPath, {
      ownerToken: `mguard_${randomUUID()}`,
      kind: 'maintenance-guard',
      now: now(),
      leaseMs: 30_000,
      timeoutMs: guardTimeoutMs,
      pollMs: 10,
    });
  } catch (error) {
    if (error instanceof SafeLockBusyError) {
      return { acquired: false, reason: 'maintenance_guard_busy' };
    }
    throw error;
  }
  try {
    const at = now();
    const existing = await readJsonSafe(paths.lockPath, null);
    if (existing && maintenanceLockFresh(existing, at, { ...(identityCheck ? { identityCheck } : {}) })) {
      return { acquired: false, reason: 'lease_active', holder: existing };
    }
    const persistedEpoch = await readMaintenanceEpoch(dataDir);
    const oldEpoch = existing && typeof existing.epoch === 'number' && Number.isFinite(existing.epoch)
      ? existing.epoch : 0;
    const epoch = Math.max(persistedEpoch, oldEpoch) + 1;
    const ownerToken = `maint_${randomUUID()}`;
    const record = {
      version: 1,
      ownerToken,
      epoch,
      sessionId,
      pid: process.pid,
      processStartTime: getProcessStartTime(),
      workerTokenHash,
      workerEntry,
      commandHash,
      argsFingerprint,
      homeHash,
      dataDirHash,
      acquiredAt: at,
      heartbeatAt: at,
      leaseUntil: at + leaseMs,
      phase,
      ...(jobId ? { jobId } : {}),
      fenced: false,
    };
    await writeJsonDurable(paths.lockPath, record);
    await writeJsonDurable(paths.epochPath, { version: 1, epoch, updatedAt: at });
    const session = makeMaintenanceSession({
      dataDir,
      record,
      now,
      leaseMs,
      identityCheck,
    });
    return { acquired: true, session };
  } finally {
    await guard.release().catch(() => false);
  }
}

function makeMaintenanceSession({ dataDir, record, now, leaseMs, identityCheck }) {
  const paths = maintenancePaths(dataDir);
  let heartbeatInFlight = null;
  const session = {
    ownerToken: record.ownerToken,
    epoch: record.epoch,
    sessionId: record.sessionId,
    pid: record.pid,
    processStartTime: record.processStartTime,
    workerTokenHash: record.workerTokenHash,
    leaseUntil: record.leaseUntil,
    fenced: false,
    lost: false,
    expired: false,
    released: false,
    fenceError: null,
    async readLock() {
      return readJsonSafe(paths.lockPath, null);
    },
    async stillValid(at = now()) {
      const lock = await readJsonSafe(paths.lockPath, null);
      return sessionValid(session, lock, at);
    },
    async assert(options = {}) {
      const at = options.now ?? now();
      if (session.fenced || session.lost || session.expired) {
        throw new MaintenanceFenceError('maintenance_fence_failed', 'maintenance session 已 fenced/lost');
      }
      const lock = await readJsonSafe(paths.lockPath, null);
      if (!sessionValid(session, lock, at)) {
        session.fenced = true;
        session.lost = true;
        throw new MaintenanceFenceError('maintenance_fence_failed', 'maintenance session 无效/已过期/被接管');
      }
      const budget = Math.max(MAINTENANCE_SAFETY_MARGIN_MS, Number(options.commitBudgetMs) || 0);
      if (lock.leaseUntil - at <= budget) {
        const renewed = await session.heartbeat({ now: options.now });
        if (!renewed) {
          throw new MaintenanceFenceError('maintenance_fence_failed', 'maintenance lease 续租失败');
        }
        const after = await readJsonSafe(paths.lockPath, null);
        if (!sessionValid(session, after, at) || after.leaseUntil - at <= budget) {
          session.fenced = true;
          session.lost = true;
          throw new MaintenanceFenceError('maintenance_fence_failed', 'maintenance lease 余量不足');
        }
      }
    },
    async heartbeat(options = {}) {
      if (heartbeatInFlight) return heartbeatInFlight;
      heartbeatInFlight = (async () => {
        const at = options.now ?? now();
        if (session.fenced || session.lost || session.expired) return false;
        let guard;
        try {
          guard = await acquireSafeLock(paths.guardPath, {
            ownerToken: `mguard_hb_${randomUUID()}`,
            kind: 'maintenance-guard',
            now: at,
            leaseMs: 30_000,
            timeoutMs: 200,
            pollMs: 10,
          });
        } catch (error) {
          if (error instanceof SafeLockBusyError) {
            // P1-7：heartbeat 无法取得 guard 等同续租失败，立即 fence/lost，后续 assert/写入零容忍。
            session.fenced = true;
            session.lost = true;
            session.fenceError = { code: 'maintenance_fence_failed', reason: 'heartbeat_guard_busy', at };
            return false;
          }
          throw error;
        }
        try {
          const lock = await readJsonSafe(paths.lockPath, null);
          // 完整 CAS：owner/epoch/now<leaseUntil/!fenced/!revoked/locals。
          if (!sessionValid(session, lock, at)) {
            session.fenced = true;
            session.lost = true;
            return false;
          }
          const next = {
            ...lock,
            heartbeatAt: at,
            leaseUntil: at + leaseMs,
          };
          await writeJsonDurable(paths.lockPath, next);
          record.heartbeatAt = at;
          record.leaseUntil = next.leaseUntil;
          session.leaseUntil = next.leaseUntil;
          return true;
        } finally {
          await guard.release().catch(() => false);
        }
      })();
      try {
        return await heartbeatInFlight;
      } finally {
        heartbeatInFlight = null;
      }
    },
    async fence(reason = 'explicit') {
      session.fenced = true;
      session.lost = true;
      session.fenceError = { code: 'maintenance_fence_failed', reason, at: now() };
      const at = now();
      let guard;
      try {
        guard = await acquireSafeLock(paths.guardPath, {
          ownerToken: `mguard_fence_${randomUUID()}`,
          kind: 'maintenance-guard',
          now: at,
          leaseMs: 30_000,
          timeoutMs: 200,
          pollMs: 10,
        });
      } catch {
        return false;
      }
      try {
        const lock = await readJsonSafe(paths.lockPath, null);
        if (!lock || lock.ownerToken !== session.ownerToken || lock.epoch !== session.epoch) {
          return false;
        }
        const next = {
          ...lock,
          fenced: true,
          fencedAt: at,
          revokedAt: at,
          heartbeatAt: lock.heartbeatAt,
        };
        await writeJsonDurable(paths.lockPath, next);
        return true;
      } finally {
        await guard.release().catch(() => false);
      }
    },
    async release() {
      if (session.released) return true;
      const at = now();
      const pathsNow = maintenancePaths(dataDir);
      let guard;
      try {
        guard = await acquireSafeLock(pathsNow.guardPath, {
          ownerToken: `mguard_rel_${randomUUID()}`,
          kind: 'maintenance-guard',
          now: at,
          leaseMs: 30_000,
          timeoutMs: 200,
          pollMs: 10,
        });
      } catch {
        return false;
      }
      try {
        const lock = await readJsonSafe(pathsNow.lockPath, null);
        if (!lock || lock.ownerToken !== session.ownerToken || lock.epoch !== session.epoch) {
          session.released = true;
          return false;
        }
        await rm(pathsNow.lockPath, { force: true });
        await fsyncDir(pathsNow.reconcileDir);
        // gate 同 owner/epoch 记录同时删除。
        const gate = await readJsonSafe(pathsNow.gatePath, null);
        if (gate && gate.ownerToken === session.ownerToken && gate.epoch === session.epoch) {
          await rm(pathsNow.gatePath, { force: true });
          await fsyncDir(pathsNow.reconcileDir);
        }
        session.released = true;
        return true;
      } finally {
        await guard.release().catch(() => false);
      }
    },
  };
  void identityCheck;
  return session;
}

/** daemon supervisor gate：worker 确认后记录 gate（绑定 worker 身份），每次动态校验。 */
export async function confirmMaintenanceGate(dataDir, session, worker, now = Date.now()) {
  await session.assert({ now });
  const paths = maintenancePaths(dataDir);
  const record = {
    version: 1,
    ownerToken: session.ownerToken,
    epoch: session.epoch,
    sessionId: session.sessionId,
    workerPid: worker.workerPid,
    workerStartTime: worker.workerStartTime,
    workerTokenHash: worker.workerTokenHash,
    confirmedAt: now,
    updatedAt: now,
  };
  await writeJsonDurable(paths.gatePath, record);
  return record;
}

export async function clearMaintenanceGate(dataDir, { ownerToken, epoch } = {}) {
  const paths = maintenancePaths(dataDir);
  const gate = await readJsonSafe(paths.gatePath, null);
  if (!gate) return false;
  if (ownerToken && gate.ownerToken !== ownerToken) return false;
  if (epoch !== undefined && gate.epoch !== epoch) return false;
  await rm(paths.gatePath, { force: true });
  await fsyncDir(paths.reconcileDir);
  return true;
}

/**
 * gateValid 动态校验（不缓存冻结快照）：
 * gate 与当前 lock record ownerToken/epoch 匹配、now<leaseUntil、!fenced、revokedAt==null、
 * worker pid/startTime/workerTokenHash/command 身份存活且匹配。
 */
export function evaluateMaintenanceGate({
  dataDir: _dataDir,
  lock,
  gate,
  now,
  expectedWorker = null,
  pidAliveFn = pidAlive,
  startTimeOfFn = processStartTimeOf,
  identity = null,
}) {
  if (!lock || !gate) return false;
  if (!isMaintenanceLockShape(lock)) return false;
  if (lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)) return false;
  if (!(now < lock.leaseUntil)) return false;
  if (gate.ownerToken !== lock.ownerToken || gate.epoch !== lock.epoch) return false;
  if (gate.workerPid !== lock.pid || gate.workerStartTime !== lock.processStartTime) return false;
  if (gate.workerTokenHash !== lock.workerTokenHash) return false;
  if (expectedWorker) {
    if (gate.workerPid !== expectedWorker.workerPid) return false;
    if (gate.workerStartTime !== expectedWorker.workerStartTime) return false;
    if (gate.workerTokenHash !== expectedWorker.workerTokenHash) return false;
  }
  if (!identityLive(lock.pid, lock.processStartTime, { pidAlive: pidAliveFn, startTimeOf: startTimeOfFn })) {
    return false;
  }
  if (identity) {
    return identity.workerPid === lock.pid
      && identity.workerStartTime === lock.processStartTime
      && identity.workerTokenHash === lock.workerTokenHash
      && identity.commandHash === lock.commandHash
      && identity.argsFingerprint === lock.argsFingerprint
      && identity.homeHash === lock.homeHash
      && identity.dataDirHash === lock.dataDirHash
      && identity.workerEntry === lock.workerEntry;
  }
  return true;
}

// ---------------------------------------------------------------------------
// OS 进程表 provider / worker 身份规范化
// ---------------------------------------------------------------------------

export function normalizeCommandLineToArgv(commandLine) {
  const text = String(commandLine ?? '').trim();
  const argv = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        argv.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) argv.push(current);
  return argv;
}

export function canonicalizeArgv(argv) {
  return argv.map((entry) => String(entry).replace(/\\/g, '/'));
}

export function computeWorkerIdentityHashes({
  execPath,
  argv,
  workerEntry,
  home,
  dataDir,
}) {
  const normalizedArgv = canonicalizeArgv(argv);
  const argv0 = normalizedArgv[0] ?? execPath ?? '';
  const workerFlag = normalizedArgv.find((entry) => entry.includes('reconcile-worker')) ?? workerEntry;
  const commandHash = sha256Hex(canonicalJson({
    execPath: execPath ?? argv0,
    argv0,
    workerEntry,
    workerFlag,
  }));
  const argsFingerprint = sha256Hex(canonicalJson(normalizedArgv));
  const homeHash = sha256Hex(canonicalJson(home));
  const dataDirHash = sha256Hex(canonicalJson(dataDir));
  return { commandHash, argsFingerprint, homeHash, dataDirHash };
}

export function createProcessIdentityProvider(options = {}) {
  const platform = options.platform ?? process.platform;
  const execFile = options.execFileSync ?? execFileSync;
  function run(args) {
    return execFile('ps', args, {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1500,
      ...(options.execFileSync ? {} : {}),
    });
  }
  const supported = platform === 'darwin' || platform === 'linux' || platform === 'win32'
    || platform === 'freebsd' || platform === 'openbsd';
  function readProcess(pid) {
    if (!supported) {
      const error = new Error(`unsupported platform ${platform}`);
      error.code = 'worker_identity_provider_unavailable';
      throw error;
    }
    if (platform === 'win32') {
      try {
        const out = execFile('powershell.exe', [
          '-NoProfile', '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; if ($p) { "$($p.CreationDate.ToUniversalTime().ToString('o'))|$($p.CommandLine)" }`,
        ], { encoding: 'utf8', timeout: 2000 }).trim();
        if (!out) return null;
        const idx = out.indexOf('|');
        const start = Date.parse(idx >= 0 ? out.slice(0, idx) : out);
        const commandLine = idx >= 0 ? out.slice(idx + 1) : '';
        if (!Number.isFinite(start)) return null;
        const argv = normalizeCommandLineToArgv(commandLine);
        return { pid: Number(pid), processStartTime: start, commandLine, argv };
      } catch {
        return null;
      }
    }
    try {
      const out = run(['-p', String(pid), '-o', 'lstart=,args=']);
      const lines = out.split('\n').filter((line) => line.trim().length > 0);
      const line = lines[0]?.trim();
      if (!line) return null;
      // lstart is 5 tokens: Dow Mon DD HH:MM:SS YYYY
      const tokens = line.split(/\s+/);
      if (tokens.length < 5) return null;
      const startText = tokens.slice(0, 5).join(' ');
      const start = Date.parse(startText);
      const commandLine = line.slice(line.indexOf(tokens[4]) + tokens[4].length).trim();
      const cs = new Date(start).toString() === 'Invalid Date';
      if (cs || !Number.isFinite(start)) return null;
      const argv = normalizeCommandLineToArgv(commandLine);
      return { pid: Number(pid), processStartTime: start, commandLine, argv };
    } catch {
      return null;
    }
  }
  function selfCheck() {
    if (!supported) return { ok: false, code: 'worker_identity_provider_unavailable', platform };
    try {
      const own = readProcess(process.pid);
      if (!own || !Number.isInteger(own.pid)) {
        return { ok: false, code: 'worker_identity_provider_unavailable', platform };
      }
      return { ok: true, platform, selfPid: process.pid };
    } catch (error) {
      return { ok: false, code: 'worker_identity_provider_unavailable', platform, message: error?.message };
    }
  }
  async function readIdentity(pid, retries = 0) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const result = readProcess(pid);
        if (result) return result;
        return null;
      } catch (error) {
        lastError = error;
        if (attempt < retries) {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(200 * (attempt + 1), 600)));
        }
      }
    }
    if (lastError) throw lastError;
    return null;
  }
  return { platform, supported, readProcess, readIdentity, selfCheck };
}

export function processIdentityMatchesRecord({
  processInfo,
  record,
  home,
  dataDir,
  workerEntry,
}) {
  if (!processInfo || !record) return false;
  if (processInfo.pid !== record.pid) return false;
  if (Math.abs(processInfo.processStartTime - record.processStartTime) > 5000) return false;
  if (!Array.isArray(processInfo.argv)) return false;
  const hashes = computeWorkerIdentityHashes({
    execPath: processInfo.argv[0],
    argv: processInfo.argv,
    workerEntry,
    home,
    dataDir,
  });
  return hashes.commandHash === record.commandHash
    && hashes.argsFingerprint === record.argsFingerprint
    && hashes.homeHash === record.homeHash
    && hashes.dataDirHash === record.dataDirHash
    && record.workerEntry === workerEntry;
}

export async function readMaintenanceGate(dataDir) {
  return readJsonSafe(maintenancePaths(dataDir).gatePath, null);
}

export { readFile, SafeLockError, getProcessStartTime, writeJsonDurable };
