// C2.1 safe-lock（LCK-3 maintenance.guard / barrier-migrate.guard）。
//
// 与 memory-runtime/src/sidecar/safe-lock.ts 同协议：
// 完整不可变 record 文件（<F>.records/<token>-<pid>-<start>-<uuid>.json）
// + symlink/link 原子无覆盖发布固定路径 F；存活 holder 永不因 lease 过期被抢占；
// stale/corrupt 经稳定 winner chain 回收（首个 no-clobber winner 为唯一赢家）；
// symlink/link 均不可用 fail-closed SAFE_LOCK_UNSUPPORTED，绝不回退 mkdir+owner/wx/普通 rename。

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

export const SAFE_LOCK_RECORD_MAX_BYTES = 4096;
export const PROCESS_START_TOLERANCE_MS = 5000;

export function getProcessStartTime() {
  return Math.floor(Date.now() - process.uptime() * 1000);
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function processStartTimeOf(pid) {
  if (pid === process.pid) return getProcessStartTime();
  if (process.platform === 'win32') return null;
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1000,
    }).trim();
    if (!output) return null;
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function identityLive(pid, processStartTime, options = {}) {
  const alive = options.pidAlive ?? pidAlive;
  if (!alive(pid)) return false;
  const actual = (options.startTimeOf ?? processStartTimeOf)(pid);
  if (actual === null) return true;
  return Math.abs(actual - processStartTime) <= PROCESS_START_TOLERANCE_MS;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry === undefined ? null : entry)).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export class SafeLockError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SafeLockError';
    this.code = code;
  }
}

export class SafeLockUnsupportedError extends SafeLockError {
  constructor(message = 'symlink/link 原子无覆盖发布不可用') {
    super('SAFE_LOCK_UNSUPPORTED', message);
    this.name = 'SafeLockUnsupportedError';
  }
}

export class SafeLockBusyError extends SafeLockError {
  constructor(message = 'safe-lock 正被存活进程持有') {
    super('SAFE_LOCK_BUSY', message);
    this.name = 'SafeLockBusyError';
  }
}

export async function ensurePrivateDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700).catch(() => undefined);
}

export async function fsyncDir(path) {
  let handle;
  try {
    handle = await open(path, 'r');
    await handle.sync().catch(() => undefined);
  } catch {
    // 某些平台不支持目录 fsync；不阻塞。
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function writePrivateTextDurable(path, text) {
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
    await chmod(path, 0o600).catch(() => undefined);
    await fsyncDir(dirname(path));
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJsonDurable(path, value) {
  await writePrivateTextDurable(path, JSON.stringify(value));
}

export async function readJsonSafe(path, fallback = null) {
  try {
    const text = await readFile(path, 'utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    return fallback;
  }
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, Math.max(0, ms)));

function validNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function normalizeRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value;
  if (!validNumber(raw.pid) || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (!validNumber(raw.processStartTime) || !validNumber(raw.acquiredAt) || !validNumber(raw.leaseUntil)) return null;
  const ownerToken = typeof raw.ownerToken === 'string' && raw.ownerToken.trim()
    ? raw.ownerToken.trim()
    : typeof raw.owner === 'string' && raw.owner.trim() ? raw.owner.trim() : null;
  if (!ownerToken) return null;
  return {
    ...raw,
    version: 1,
    ownerToken,
    owner: typeof raw.owner === 'string' && raw.owner.length > 0 ? raw.owner : ownerToken,
    pid: raw.pid,
    processStartTime: raw.processStartTime,
    acquiredAt: raw.acquiredAt,
    leaseUntil: raw.leaseUntil,
    kind: typeof raw.kind === 'string' && raw.kind.length > 0 ? raw.kind : 'guard',
    ...(validNumber(raw.heartbeatAt) ? { heartbeatAt: raw.heartbeatAt } : {}),
  };
}

export async function readSafeLock(fixedPath, identityOptions = {}) {
  let st;
  try {
    st = await lstat(fixedPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: 'absent', format: null, record: null, raw: null, digest: sha256Hex('absent') };
    }
    throw error;
  }
  let format = 'file';
  let raw = null;
  let parsed = null;
  try {
    if (st.isSymbolicLink()) {
      format = 'symlink';
      const target = await readlink(fixedPath);
      try {
        raw = await readFile(resolve(dirname(fixedPath), target), 'utf8');
      } catch {
        format = 'broken-symlink';
        raw = null;
      }
      if (raw !== null) parsed = JSON.parse(raw);
    } else if (st.isDirectory()) {
      format = 'dir';
      const ownerPath = join(fixedPath, 'owner.json');
      try {
        raw = await readFile(ownerPath, 'utf8');
        parsed = JSON.parse(raw);
      } catch {
        raw = null;
        parsed = null;
      }
    } else {
      format = 'file';
      raw = await readFile(fixedPath, 'utf8');
      parsed = JSON.parse(raw);
    }
  } catch {
    parsed = null;
  }
  if (raw !== null && Buffer.byteLength(raw, 'utf8') > SAFE_LOCK_RECORD_MAX_BYTES) {
    raw = null;
    parsed = null;
  }
  const record = normalizeRecord(parsed);
  if (!record) {
    return {
      state: 'corrupt',
      format: format === 'broken-symlink' ? 'broken-symlink' : format,
      record: null,
      raw,
      digest: sha256Hex(canonicalJson({ kind: 'corrupt', format, raw })),
    };
  }
  const live = identityLive(record.pid, record.processStartTime, identityOptions);
  return {
    state: live ? 'live' : 'stale',
    format: format === 'dir' ? 'dir' : format,
    record,
    raw,
    digest: sha256Hex(canonicalJson({ kind: 'record', record })),
  };
}

async function existsNoClobber(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function publishComplete(fixedPath, recordPath, options = {}) {
  const parent = dirname(fixedPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const rel = relative(parent, recordPath) || recordPath;
  let symlinkError = null;
  try {
    if (options.symlink) await options.symlink(rel, fixedPath);
    else await symlink(rel, fixedPath);
    await fsyncDir(parent);
    return 'symlink';
  } catch (error) {
    symlinkError = error;
    if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') throw error;
  }
  try {
    if (options.link) await options.link(recordPath, fixedPath);
    else await link(recordPath, fixedPath);
    await fsyncDir(parent);
    return 'hardlink';
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') throw error;
    throw new SafeLockUnsupportedError(
      `symlink/link 发布不可用（symlink=${symlinkError?.code ?? 'unknown'}, link=${error?.code ?? 'unknown'}）`,
    );
  }
}

async function writeRecordFile(recordsDir, record) {
  await ensurePrivateDir(recordsDir);
  const name = `${record.ownerToken}-${record.pid}-${record.processStartTime}-${randomUUID()}.json`;
  const path = join(recordsDir, name);
  const text = JSON.stringify(record);
  if (Buffer.byteLength(text, 'utf8') > SAFE_LOCK_RECORD_MAX_BYTES) {
    throw new SafeLockError('SAFE_LOCK_RECORD_TOO_LARGE', 'safe-lock record 超过 4KiB');
  }
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
    await fsyncDir(recordsDir);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  return path;
}

async function readWinnerHead(claimsDir) {
  const entries = await readdir(claimsDir, { withFileTypes: true }).catch(() => []);
  const winners = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith('winner-')) continue;
    const record = await readJsonSafe(join(claimsDir, entry.name));
    if (record && typeof record.winnerToken === 'string') {
      winners.push({ name: entry.name, record });
    }
  }
  if (winners.length === 0) return null;
  const predecessorSet = new Set(winners.map((item) => item.record.predecessorWinner).filter(Boolean));
  const heads = winners.filter((item) => !predecessorSet.has(item.record.winnerToken));
  if (heads.length !== 1) return null;
  return heads[0];
}

async function markerReleased(claimsDir, winnerToken) {
  const released = await readJsonSafe(join(claimsDir, `released-${sha256Hex(winnerToken)}`));
  return Boolean(released);
}

async function publishMarkerNoClobber(claimsDir, claimsRecordsDir, name, record) {
  const recordPath = await writeRecordFile(claimsRecordsDir, record);
  try {
    await publishComplete(join(claimsDir, name), recordPath);
    return true;
  } catch (error) {
    await rm(recordPath, { force: true }).catch(() => undefined);
    if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') return false;
    throw error;
  }
}

async function releaseWinner(claimsDir, claimsRecordsDir, winner) {
  const record = {
    version: 1,
    kind: 'winner_release',
    ownerToken: winner.ownerToken,
    winnerToken: winner.winnerToken,
    pid: winner.pid,
    processStartTime: winner.processStartTime,
    releasedAt: Date.now(),
  };
  const name = `released-${sha256Hex(winner.winnerToken)}`;
  try {
    await publishMarkerNoClobber(claimsDir, claimsRecordsDir, name, record);
  } catch {
    // best effort
  }
}

async function restoreAsideNoClobber(fixedPath, aside) {
  try {
    const target = await readlink(aside);
    const relTarget = resolve(dirname(aside), target);
    const rel = relative(dirname(fixedPath), relTarget);
    await symlink(rel, fixedPath);
  } catch (error) {
    if (error?.code === 'EEXIST') return;
    try {
      await link(aside, fixedPath);
    } catch {
      // 保留 aside 不删除
    }
  }
}

export async function acquireSafeLock(fixedPath, input = {}, options = {}) {
  const timeoutMs = Math.max(0, options.timeoutMs ?? input.timeoutMs ?? 5000);
  const pollMs = Math.max(1, options.pollMs ?? 10);
  const nowFn = options.now ?? (() => Date.now());
  const deadline = nowFn() + timeoutMs;
  const pid = options.pid ?? input.pid ?? process.pid;
  const processStartTime = options.processStartTime ?? input.processStartTime ?? getProcessStartTime();
  const ownerToken = options.ownerToken ?? input.ownerToken ?? `sl_${randomUUID()}`;
  const kind = input.kind ?? options.kind ?? 'guard';
  const identityOptions = {
    ...(options.pidAlive ? { pidAlive: options.pidAlive } : {}),
    ...(options.startTimeOf ? { startTimeOf: options.startTimeOf } : {}),
    ...(options.identityLive ? { identityLive: options.identityLive } : {}),
  };
  const liveCheck = options.identityLive
    ? (pidValue, start) => options.identityLive(pidValue, start)
    : (pidValue, start) => identityLive(pidValue, start, identityOptions);
  const publishOptions = {
    ...(options.symlink ? { symlink: options.symlink } : {}),
    ...(options.link ? { link: options.link } : {}),
  };
  const recordsDir = `${fixedPath}.records`;
  const claimsDir = `${fixedPath}.claims`;
  const claimsRecordsDir = join(claimsDir, 'records');
  await ensurePrivateDir(dirname(fixedPath));

  const buildRecord = (at) => {
    const base = {
      version: 1,
      ownerToken,
      owner: ownerToken,
      pid,
      processStartTime,
      acquiredAt: at,
      leaseUntil: at + (input.leaseMs ?? options.leaseMs ?? 5000),
      heartbeatAt: at,
      kind,
      ...(options.extra ?? input.extra ?? {}),
    };
    return base;
  };

  let delay = pollMs;
  for (;;) {
    const observed = await readSafeLock(fixedPath, identityOptions);
    if (observed.state === 'absent') {
      const at = nowFn();
      const record = buildRecord(at);
      const recordPath = await writeRecordFile(recordsDir, record);
      try {
        const format = await publishComplete(fixedPath, recordPath, publishOptions);
        return makeHandle({ fixedPath, recordPath, record, format, nowFn });
      } catch (error) {
        await rm(recordPath, { force: true }).catch(() => undefined);
        if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') {
          if (nowFn() >= deadline) throw new SafeLockBusyError();
          await sleep(delay + Math.floor(Math.random() * 4));
          delay = Math.min(pollMs * 2, 200);
          continue;
        }
        throw error;
      }
    }
    if (observed.state === 'live') {
      if (nowFn() >= deadline) {
        throw new SafeLockBusyError(
          `safe-lock 正被存活进程持有 pid=${observed.record?.pid} owner=${observed.record?.ownerToken}`,
        );
      }
      await sleep(delay + Math.floor(Math.random() * 4));
      delay = Math.min(pollMs * 2, 200);
      continue;
    }
    // stale / corrupt -> stable winner chain.
    await ensurePrivateDir(claimsDir);
    await ensurePrivateDir(claimsRecordsDir);
    const claimToken = `claim_${ownerToken}_${randomUUID()}`;
    const claimRecord = {
      version: 1,
      kind: 'claim',
      ownerToken: claimToken,
      owner: claimToken,
      claimToken,
      pid,
      processStartTime,
      acquiredAt: nowFn(),
      leaseUntil: nowFn() + 30_000,
    };
    const claimPath = join(claimsDir, `claim-${claimToken}`);
    let claimPublished = false;
    const claimRecordPath = await writeRecordFile(claimsRecordsDir, claimRecord);
    try {
      await publishComplete(claimPath, claimRecordPath, publishOptions);
      claimPublished = true;
    } catch {
      await rm(claimRecordPath, { force: true }).catch(() => undefined);
    }
    let winner = null;
    try {
      let acquired = false;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const head = await readWinnerHead(claimsDir);
        if (head) {
          const headLive = liveCheck(head.record.pid, head.record.processStartTime);
          const released = await markerReleased(claimsDir, head.record.winnerToken);
          if (headLive && !released) break;
          const winnerToken = `win_${randomUUID()}`;
          const successor = {
            version: 1,
            kind: 'winner',
            ownerToken,
            owner: ownerToken,
            winnerToken,
            claimToken,
            pid,
            processStartTime,
            observedGuard: { digest: observed.digest, raw: observed.raw, format: observed.format },
            predecessorWinner: head.record.winnerToken,
            createdAt: nowFn(),
            acquiredAt: nowFn(),
            leaseUntil: nowFn() + 30_000,
          };
          const name = `winner-${observed.digest}-after-${sha256Hex(head.record.winnerToken)}`;
          if (await publishMarkerNoClobber(claimsDir, claimsRecordsDir, name, successor)) {
            winner = successor;
            acquired = true;
            break;
          }
          continue;
        }
        const winnerToken = `win_${randomUUID()}`;
        const base = {
          version: 1,
          kind: 'winner',
          ownerToken,
          owner: ownerToken,
          winnerToken,
          claimToken,
          pid,
          processStartTime,
          observedGuard: { digest: observed.digest, raw: observed.raw, format: observed.format },
          predecessorWinner: null,
          createdAt: nowFn(),
          acquiredAt: nowFn(),
          leaseUntil: nowFn() + 30_000,
        };
        if (await publishMarkerNoClobber(claimsDir, claimsRecordsDir, `winner-${observed.digest}`, base)) {
          winner = base;
          acquired = true;
          break;
        }
      }
      if (!acquired || !winner) {
        if (nowFn() >= deadline) throw new SafeLockBusyError('safe-lock stale 回收等待 winner 超时');
        await sleep(delay + Math.floor(Math.random() * 4));
        continue;
      }
      const latest = await readSafeLock(fixedPath, identityOptions);
      const headNow = await readWinnerHead(claimsDir);
      const stillHead = headNow?.record.winnerToken === winner.winnerToken
        && !(await markerReleased(claimsDir, winner.winnerToken));
      if (!stillHead || latest.state === 'absent' || latest.digest !== observed.digest
        || latest.state === 'live') {
        await releaseWinner(claimsDir, claimsRecordsDir, winner);
        continue;
      }
      const aside = `${fixedPath}.${observed.state === 'corrupt' ? 'corrupt' : 'stale'}-${winner.winnerToken}-${randomUUID()}`;
      try {
        await rename(fixedPath, aside);
      } catch {
        await releaseWinner(claimsDir, claimsRecordsDir, winner);
        continue;
      }
      const quarantined = await readSafeLock(aside, identityOptions);
      if (quarantined.digest !== observed.digest) {
        await restoreAsideNoClobber(fixedPath, aside);
        await releaseWinner(claimsDir, claimsRecordsDir, winner);
        throw new SafeLockError('SAFE_LOCK_QUARANTINE_MISMATCH', 'safe-lock 隔离复核失败，已保留 aside');
      }
      if (observed.state === 'stale') {
        await rm(aside, { recursive: true, force: true }).catch(() => undefined);
      }
      await fsyncDir(dirname(fixedPath));
      const record = buildRecord(nowFn());
      const recordPath = await writeRecordFile(recordsDir, record);
      try {
        const format = await publishComplete(fixedPath, recordPath, publishOptions);
        await releaseWinner(claimsDir, claimsRecordsDir, winner);
        return makeHandle({ fixedPath, recordPath, record, format, nowFn });
      } catch (error) {
        await rm(recordPath, { force: true }).catch(() => undefined);
        await releaseWinner(claimsDir, claimsRecordsDir, winner);
        if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') {
          if (nowFn() >= deadline) throw new SafeLockBusyError();
          continue;
        }
        throw error;
      }
    } finally {
      if (claimPublished) {
        await rm(claimPath, { force: true }).catch(() => undefined);
      }
      await rm(claimRecordPath, { force: true }).catch(() => undefined);
    }
  }
}

function makeHandle({ fixedPath, recordPath, record, format, nowFn }) {
  return {
    fixedPath,
    recordPath,
    record,
    format,
    async assertHeld() {
      const current = await readSafeLock(fixedPath);
      if (current.state === 'absent' || !current.record
        || current.record.ownerToken !== record.ownerToken
        || current.record.pid !== record.pid
        || current.record.processStartTime !== record.processStartTime) {
        throw new SafeLockError('SAFE_LOCK_LOST', 'safe-lock 已不再由当前 handle 持有');
      }
    },
    async release() {
      const current = await readSafeLock(fixedPath);
      if (current.state === 'absent' || !current.record) {
        await rm(recordPath, { force: true }).catch(() => undefined);
        return false;
      }
      if (current.record.ownerToken !== record.ownerToken
        || current.record.pid !== record.pid
        || current.record.processStartTime !== record.processStartTime) {
        return false;
      }
      try {
        if (current.format === 'dir') {
          await rm(fixedPath, { recursive: true, force: true });
        } else {
          await unlink(fixedPath);
        }
        await rm(recordPath, { force: true }).catch(() => undefined);
        await fsyncDir(dirname(fixedPath));
        void nowFn;
        return true;
      } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
      }
    },
  };
}

export async function withSafeLock(fixedPath, fn, input = {}, options = {}) {
  const handle = await acquireSafeLock(fixedPath, input, options);
  try {
    return await fn(handle);
  } finally {
    await handle.release().catch(() => false);
  }
}

export const __test = { publishComplete, existsNoClobber, writeRecordFile };
