// LCK-* safe-lock：完整不可变 record 文件 + symlink/link 原子无覆盖发布。
//
// 禁止在固定路径先写空文件/空目录再补 owner；固定路径 F 一旦出现就必须
// 解析为完整 record。回收 stale/corrupt holder 使用稳定 winner chain
// （首个 no-clobber winner-<h(S)> 赢家；dead/released head 经 after-<hash> 后继）。
// symlink 与 hardlink 均不可用时 fail-closed（SAFE_LOCK_UNSUPPORTED），绝不回退
// mkdir+owner / 普通 rename / wx 半写。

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
import { basename, dirname, join, relative, resolve } from 'node:path';

export const SAFE_LOCK_RECORD_MAX_BYTES = 4096;
export const PROCESS_START_TOLERANCE_MS = 5_000;
export const CURRENT_PROCESS_START_TIME = Math.floor(Date.now() - process.uptime() * 1000);

export function getProcessStartTime(): number {
  // process.uptime 随时间单调推进；Date.now()-uptime 在进程生命周期内近似常量。
  return Math.floor(Date.now() - process.uptime() * 1000);
}

export function safeLockPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function safeLockProcessStartTimeOf(pid: number): number | null {
  if (pid === process.pid) return getProcessStartTime();
  if (process.platform === 'win32') return null;
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1_000,
    }).trim();
    if (output.length === 0) return null;
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 存活 pid 且 startTime 匹配（容差 5s）。探测不到 startTime 时只在 pid 存活时保守判活。 */
export function safeLockIdentityLive(
  pid: number,
  processStartTime: number,
  options: { pidAlive?: (pid: number) => boolean; startTimeOf?: (pid: number) => number | null } = {},
): boolean {
  const pidAlive = options.pidAlive ?? safeLockPidAlive;
  if (!pidAlive(pid)) return false;
  const actual = (options.startTimeOf ?? safeLockProcessStartTimeOf)(pid);
  if (actual === null) return true;
  return Math.abs(actual - processStartTime) <= PROCESS_START_TOLERANCE_MS;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item === undefined ? null : item)).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface SafeLockRecord {
  version: 1;
  ownerToken: string;
  pid: number;
  processStartTime: number;
  acquiredAt: number;
  leaseUntil: number;
  kind: string;
  /** legacy 兼容别名字段：owner=ownerToken */
  owner: string;
  heartbeatAt?: number;
  legacy?: boolean;
  legacyFormat?: 'plain-json' | 'mkdir-owner-json';
  [key: string]: unknown;
}

export interface SafeLockWinnerRecord {
  version: 1;
  kind: 'winner';
  ownerToken: string;
  winnerToken: string;
  claimToken: string;
  pid: number;
  processStartTime: number;
  observedGuard: {
    digest: string;
    raw: string | null;
    legacy: boolean;
    format: string;
  };
  predecessorWinner: string | null;
  createdAt: number;
  acquiredAt: number;
  leaseUntil: number;
  owner: string;
}

export interface SafeLockClaimRecord {
  version: 1;
  kind: 'claim';
  ownerToken: string;
  claimToken: string;
  pid: number;
  processStartTime: number;
  acquiredAt: number;
  leaseUntil: number;
  owner: string;
}

export interface SafeLockReleaseRecord {
  version: 1;
  kind: 'winner-release';
  ownerToken: string;
  winnerToken: string;
  pid: number;
  processStartTime: number;
  releasedAt: number;
  owner: string;
}

export type SafeLockFormat =
  | 'symlink'
  | 'hardlink'
  | 'file'
  | 'dir'
  | 'broken-symlink'
  | 'legacy-dir';

export interface ObservedSafeLock {
  state: 'absent' | 'live' | 'stale' | 'corrupt';
  format: SafeLockFormat | null;
  record: SafeLockRecord | null;
  raw: string | null;
  digest: string;
  legacy: boolean;
  legacyFormat: 'plain-json' | 'mkdir-owner-json' | null;
  linkTarget?: string | null;
}

export class SafeLockError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SafeLockError';
    this.code = code;
  }
}

export class SafeLockUnsupportedError extends SafeLockError {
  constructor(message = '文件系统不支持 symlink/link 原子无覆盖发布，拒绝不安全锁') {
    super('SAFE_LOCK_UNSUPPORTED', message);
    this.name = 'SafeLockUnsupportedError';
  }
}

export class SafeLockTimeoutError extends SafeLockError {
  constructor(message = 'safe-lock 获取超时') {
    super('SAFE_LOCK_TIMEOUT', message);
    this.name = 'SafeLockTimeoutError';
  }
}

export class SafeLockBusyError extends SafeLockError {
  constructor(message = 'safe-lock 正被存活进程持有') {
    super('SAFE_LOCK_BUSY', message);
    this.name = 'SafeLockBusyError';
  }
}

export interface SafeLockFaultHooks {
  symlink?: (target: string, path: string) => Promise<void> | void;
  link?: (existing: string, path: string) => Promise<void> | void;
  rename?: (from: string, to: string) => Promise<void> | void;
}

let publishFaultHooks: SafeLockFaultHooks | null = null;
let publishModeOverride: 'auto' | 'symlink' | 'link' = 'auto';

/** 仅测试使用：注入 symlink/link 失败或切换发布原语（模拟 ENOTSUP/EPERM）。 */
export function setSafeLockTestHooks(hooks: {
  symlink?: ((target: string, path: string) => Promise<void> | void) | null;
  link?: ((existing: string, path: string) => Promise<void> | void) | null;
  rename?: ((from: string, to: string) => Promise<void> | void) | null;
  mode?: 'auto' | 'symlink' | 'link';
} | null): void {
  publishFaultHooks = hooks
    ? {
        ...(hooks.symlink ? { symlink: hooks.symlink } : {}),
        ...(hooks.link ? { link: hooks.link } : {}),
        ...(hooks.rename ? { rename: hooks.rename } : {}),
      }
    : null;
  publishModeOverride = hooks?.mode ?? 'auto';
}

function unsupportedPublishError(code: string | undefined): boolean {
  return code === 'EPERM'
    || code === 'ENOTSUP'
    || code === 'EOPNOTSUPP'
    || code === 'ENOSYS'
    || code === 'EACCES'
    || code === 'EXDEV'
    || code === 'EINVAL'
    || code === 'EROFS';
}

function publishMode(): 'auto' | 'symlink' | 'link' {
  if (publishModeOverride !== 'auto') return publishModeOverride;
  if (process.env.MEBULAR_SAFE_LOCK_MODE === 'link') return 'link';
  if (process.env.MEBULAR_SAFE_LOCK_MODE === 'symlink') return 'symlink';
  return 'auto';
}

async function fsyncDir(path: string): Promise<void> {
  try {
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // 某些平台/文件系统不支持目录 fsync；不影响原子发布正确性。
  }
}

async function writeRecordFile(
  recordsDir: string,
  record: Record<string, unknown>,
  fileName?: string,
): Promise<string> {
  await mkdir(recordsDir, { recursive: true, mode: 0o700 });
  await chmod(recordsDir, 0o700).catch(() => undefined);
  const targetName = fileName ?? `${String(record.ownerToken)}-${String(record.pid)}-${String(record.processStartTime)}-${randomUUID()}.json`;
  const fullPath = join(recordsDir, targetName);
  const tmp = join(recordsDir, `.tmp-${process.pid}-${randomUUID()}`);
  const content = JSON.stringify(record);
  if (Buffer.byteLength(content, 'utf8') > SAFE_LOCK_RECORD_MAX_BYTES) {
    throw new SafeLockError('SAFE_LOCK_RECORD_TOO_LARGE', 'safe-lock record 超过 4KiB');
  }
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600).catch(() => undefined);
    // 私有记录文件使用唯一路径 rename；固定路径绝不使用 rename。
    await rename(tmp, fullPath);
    await chmod(fullPath, 0o600).catch(() => undefined);
    await fsyncDir(recordsDir);
    return fullPath;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** 原子无覆盖发布固定路径：symlink 优先，失败/不支持时 link；均不可用 fail-closed。 */
export async function publishSafeLockNoClobber(fixedPath: string, recordPath: string): Promise<void> {
  const parent = dirname(fixedPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const relTarget = relative(parent, recordPath) || basename(recordPath);
  const mode = publishMode();
  let symlinkError: NodeJS.ErrnoException | null = null;

  if (mode !== 'link') {
    try {
      if (publishFaultHooks?.symlink) await publishFaultHooks.symlink(relTarget, fixedPath);
      else await symlink(relTarget, fixedPath);
      await fsyncDir(parent);
      return;
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      symlinkError = err;
      if (err?.code === 'EEXIST' || err?.code === 'ENOTEMPTY') throw err;
      if (!unsupportedPublishError(err?.code)) throw err;
      if (mode === 'symlink') throw new SafeLockUnsupportedError();
    }
  }

  try {
    if (publishFaultHooks?.link) await publishFaultHooks.link(recordPath, fixedPath);
    else await link(recordPath, fixedPath);
    await fsyncDir(parent);
    return;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === 'EEXIST' || err?.code === 'ENOTEMPTY') throw err;
    throw new SafeLockUnsupportedError(
      `symlink 与 link 均不可用（symlink=${symlinkError?.code ?? 'disabled'}, link=${err?.code ?? 'unknown'}）`,
    );
  }
}

function validNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validBaseFields(value: Record<string, unknown>): boolean {
  return typeof value.pid === 'number'
    && Number.isInteger(value.pid)
    && value.pid > 0
    && validNumber(value.processStartTime)
    && validNumber(value.acquiredAt)
    && validNumber(value.leaseUntil);
}

export function normalizeSafeLockRecord(value: unknown): {
  record: SafeLockRecord | null;
  legacy: boolean;
  legacyFormat: 'plain-json' | 'mkdir-owner-json' | null;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { record: null, legacy: false, legacyFormat: null };
  }
  const raw = value as Record<string, unknown>;
  if (!validBaseFields(raw)) return { record: null, legacy: false, legacyFormat: null };

  if ((raw.version === 1 || raw.version === undefined)
    && typeof raw.ownerToken === 'string' && raw.ownerToken.trim().length > 0) {
    const ownerToken = raw.ownerToken.trim();
    const record: SafeLockRecord = {
      ...raw,
      version: 1,
      ownerToken,
      owner: typeof raw.owner === 'string' && raw.owner.length > 0 ? raw.owner : ownerToken,
      pid: raw.pid as number,
      processStartTime: raw.processStartTime as number,
      acquiredAt: raw.acquiredAt as number,
      leaseUntil: raw.leaseUntil as number,
      kind: typeof raw.kind === 'string' && raw.kind.length > 0 ? raw.kind : 'guard',
      ...(validNumber(raw.heartbeatAt) ? { heartbeatAt: raw.heartbeatAt } : {}),
    };
    return { record, legacy: raw.legacy === true, legacyFormat: (raw.legacyFormat as 'plain-json' | 'mkdir-owner-json' | undefined) ?? null };
  }

  // legacy plain JSON reclaim guard: {owner,pid,processStartTime,acquiredAt,leaseUntil,heartbeatAt}
  if ((raw.version === 1 || raw.version === undefined)
    && typeof raw.owner === 'string' && raw.owner.trim().length > 0 && validNumber(raw.heartbeatAt)) {
    const ownerToken = raw.owner.trim();
    const record: SafeLockRecord = {
      ...raw,
      version: 1,
      ownerToken,
      owner: ownerToken,
      pid: raw.pid as number,
      processStartTime: raw.processStartTime as number,
      acquiredAt: raw.acquiredAt as number,
      leaseUntil: raw.leaseUntil as number,
      heartbeatAt: raw.heartbeatAt as number,
      kind: typeof raw.kind === 'string' && raw.kind.length > 0 ? raw.kind : 'reclaim',
      legacy: true,
      legacyFormat: 'plain-json',
    };
    return { record, legacy: true, legacyFormat: 'plain-json' };
  }
  return { record: null, legacy: false, legacyFormat: null };
}

function observedDigest(
  record: SafeLockRecord | null,
  raw: string | null,
  legacy: boolean,
  legacyFormat: string | null,
  format: SafeLockFormat | null,
): string {
  if (record) {
    return sha256Hex(canonicalJson({
      kind: legacy ? 'legacy-record' : 'record',
      legacyFormat,
      record,
    }));
  }
  return sha256Hex(canonicalJson({
    kind: 'corrupt',
    format,
    raw: raw === null ? null : Buffer.from(raw, 'utf8').toString('base64'),
  }));
}

async function readJsonTextLimited(path: string): Promise<{ ok: true; text: string } | { ok: false; code?: string }> {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return { ok: false, code: 'ENOTFILE' };
    if (st.size > SAFE_LOCK_RECORD_MAX_BYTES) return { ok: false, code: 'ETOOLARGE' };
    const text = await readFile(path, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > SAFE_LOCK_RECORD_MAX_BYTES) return { ok: false, code: 'ETOOLARGE' };
    return { ok: true, text };
  } catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException)?.code };
  }
}

export async function readSafeLock(
  fixedPath: string,
  options: {
    pidAlive?: (pid: number) => boolean;
    startTimeOf?: (pid: number) => number | null;
  } = {},
): Promise<ObservedSafeLock> {
  let lst;
  try {
    lst = await lstat(fixedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        state: 'absent',
        format: null,
        record: null,
        raw: null,
        digest: observedDigest(null, null, false, null, null),
        legacy: false,
        legacyFormat: null,
      };
    }
    throw error;
  }

  let format: SafeLockFormat;
  let raw: string | null = null;
  let record: SafeLockRecord | null = null;
  let legacy = false;
  let legacyFormat: 'plain-json' | 'mkdir-owner-json' | null = null;
  let linkTarget: string | null = null;
  let parseFailed = false;

  if (lst.isSymbolicLink()) {
    let target: string;
    try {
      target = await readlink(fixedPath);
      linkTarget = target;
    } catch {
      target = '';
    }
    const resolved = target ? resolve(dirname(fixedPath), target) : '';
    const data = target ? await readJsonTextLimited(resolved) : { ok: false as const, code: 'BROKEN' };
    if (!data.ok) {
      format = 'broken-symlink';
      parseFailed = true;
    } else {
      raw = data.text;
      format = 'symlink';
    }
  } else if (lst.isFile()) {
    const data = await readJsonTextLimited(fixedPath);
    if (!data.ok) {
      format = 'file';
      parseFailed = true;
    } else {
      raw = data.text;
      format = 'hardlink';
    }
  } else if (lst.isDirectory()) {
    // legacy mkdir owner.json；空目录/损坏为 corrupt 边界。
    const ownerPath = join(fixedPath, 'owner.json');
    const data = await readJsonTextLimited(ownerPath);
    if (!data.ok) {
      format = 'dir';
      parseFailed = true;
    } else {
      raw = data.text;
      const normalized = normalizeSafeLockRecord(safeJsonParse(data.text));
      if (normalized.record) {
        record = {
          ...normalized.record,
          legacy: true,
          legacyFormat: 'mkdir-owner-json',
          kind: normalized.record.kind ?? 'reclaim',
        };
        legacy = true;
        legacyFormat = 'mkdir-owner-json';
        format = 'legacy-dir';
      } else {
        format = 'dir';
        parseFailed = true;
      }
    }
  } else {
    format = 'file';
    parseFailed = true;
  }

  if (!parseFailed && raw !== null) {
    const parsed = safeJsonParse(raw);
    const normalized = normalizeSafeLockRecord(parsed);
    if (!normalized.record) {
      parseFailed = true;
    } else {
      record = normalized.record;
      legacy = normalized.legacy;
      legacyFormat = normalized.legacyFormat;
    }
  }

  if (parseFailed || !record) {
    const digest = observedDigest(null, raw, false, null, format);
    return {
      state: 'corrupt',
      format,
      record: null,
      raw,
      digest,
      legacy: false,
      legacyFormat: null,
      linkTarget: linkTarget ?? undefined,
    };
  }

  const live = safeLockIdentityLive(record.pid, record.processStartTime, options);
  return {
    state: live ? 'live' : 'stale',
    format,
    record,
    raw,
    digest: observedDigest(record, raw, legacy, legacyFormat, format),
    legacy,
    legacyFormat,
    linkTarget: linkTarget ?? undefined,
  };
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function buildSafeLockRecord(input: {
  ownerToken?: string;
  kind: string;
  now?: number;
  pid?: number;
  processStartTime?: number;
  leaseMs?: number;
  extra?: Record<string, unknown>;
}): SafeLockRecord {
  const now = input.now ?? Date.now();
  const pid = input.pid ?? process.pid;
  const processStartTime = input.processStartTime ?? getProcessStartTime();
  const ownerToken = input.ownerToken ?? `sl_${randomUUID()}`;
  const lease = input.leaseMs ?? 30_000;
  return {
    ...(input.extra ?? {}),
    version: 1,
    ownerToken,
    owner: ownerToken,
    pid,
    processStartTime,
    acquiredAt: now,
    leaseUntil: now + lease,
    heartbeatAt: now,
    kind: input.kind,
  };
}

async function makeWinnerMarker(
  claimsDir: string,
  recordsDir: string,
  name: string,
  record: SafeLockWinnerRecord,
): Promise<boolean> {
  const recordPath = await writeRecordFile(recordsDir, record as unknown as Record<string, unknown>);
  const target = join(claimsDir, name);
  try {
    await publishSafeLockNoClobber(target, recordPath);
    return true;
  } catch (error) {
    await rm(recordPath, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return false;
    throw error;
  }
}

async function readMarkerText(path: string): Promise<{ ok: true; text: string } | { ok: false; code?: string }> {
  let target = path;
  try {
    const lst = await lstat(path);
    if (lst.isSymbolicLink()) {
      target = resolve(dirname(path), await readlink(path));
    } else if (!lst.isFile()) {
      return { ok: false, code: 'ENOTFILE' };
    }
  } catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException)?.code };
  }
  return readJsonTextLimited(target);
}

async function readMarkerRecord(path: string, kind: 'winner' | 'claim' | 'release'): Promise<Record<string, unknown> | null> {
  const data = await readMarkerText(path);
  if (!data.ok) return null;
  const parsed = safeJsonParse(data.text) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
  if (kind === 'winner' && parsed.kind === 'winner' && typeof parsed.winnerToken === 'string' && typeof parsed.pid === 'number') return parsed;
  if (kind === 'claim' && parsed.kind === 'claim' && typeof parsed.claimToken === 'string' && typeof parsed.pid === 'number') return parsed;
  if (kind === 'release' && parsed.kind === 'winner-release' && typeof parsed.winnerToken === 'string') return parsed;
  return null;
}

async function writeReleaseMarker(claimsDir: string, claimsRecordsDir: string, winner: SafeLockWinnerRecord): Promise<void> {
  const release: SafeLockReleaseRecord = {
    version: 1,
    kind: 'winner-release',
    ownerToken: winner.ownerToken,
    winnerToken: winner.winnerToken,
    pid: winner.pid,
    processStartTime: winner.processStartTime,
    releasedAt: Date.now(),
    owner: winner.ownerToken,
  };
  const recordPath = await writeRecordFile(claimsRecordsDir, release as unknown as Record<string, unknown>);
  try {
    await publishSafeLockNoClobber(join(claimsDir, `release-${winner.winnerToken}`), recordPath);
  } catch (error) {
    await rm(recordPath, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
  }
}

async function listWinnerMarkers(claimsDir: string, prefix: string): Promise<Array<{ path: string; record: Record<string, unknown> }>> {
  let names: string[];
  try {
    names = await readdir(claimsDir);
  } catch {
    return [];
  }
  const out: Array<{ path: string; record: Record<string, unknown> }> = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    if (name.includes('-after-')) continue;
    const path = join(claimsDir, name);
    const record = await readMarkerRecord(path, 'winner');
    if (record) out.push({ path, record });
  }
  return out;
}

async function readWinnerChainHead(
  claimsDir: string,
  observedDigest: string,
  options: { pidAlive?: (pid: number) => boolean; startTimeOf?: (pid: number) => number | null },
): Promise<{ head: { name: string; path: string; record: SafeLockWinnerRecord } | null }> {
  let names: string[];
  try {
    names = await readdir(claimsDir);
  } catch {
    return { head: null };
  }
  const basePrefix = `winner-${observedDigest}`;
  const markers: Array<{ name: string; path: string; record: SafeLockWinnerRecord }> = [];
  for (const name of names) {
    if (!(name === basePrefix || name.startsWith(`${basePrefix}-after-`))) continue;
    const path = join(claimsDir, name);
    const parsed = await readMarkerRecord(path, 'winner');
    if (!parsed) continue;
    if (parsed.observedGuard && typeof parsed.observedGuard === 'object') {
      const og = parsed.observedGuard as { digest?: unknown };
      if (og.digest !== observedDigest) continue;
    }
    if (typeof parsed.winnerToken !== 'string' || typeof parsed.pid !== 'number'
      || typeof parsed.processStartTime !== 'number') continue;
    markers.push({ name, path, record: parsed as unknown as SafeLockWinnerRecord });
  }
  if (markers.length === 0) return { head: null };
  const referenced = new Set<unknown>();
  for (const marker of markers) {
    if (marker.record.predecessorWinner) referenced.add(marker.record.predecessorWinner);
  }
  const heads = markers.filter((marker) => !referenced.has(marker.record.winnerToken));
  // 正常情况下恰有一个 head；若损坏/分叉，选择 createdAt 最早者并让其成为唯一仲裁点。
  heads.sort((a, b) => {
    const aAt = typeof a.record.createdAt === 'number' ? a.record.createdAt : 0;
    const bAt = typeof b.record.createdAt === 'number' ? b.record.createdAt : 0;
    if (aAt !== bAt) return aAt - bAt;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return { head: heads[0] ?? null };
}

async function markerReleased(claimsDir: string, winnerToken: string): Promise<boolean> {
  const release = await readMarkerRecord(join(claimsDir, `release-${winnerToken}`), 'release');
  return release !== null;
}

async function restoreAsideNoClobber(
  fixedPath: string,
  aside: string,
  format: SafeLockFormat | null,
  linkTarget: string | null | undefined,
): Promise<boolean> {
  try {
    if (format === 'symlink' || format === 'broken-symlink') {
      const target = linkTarget ?? await readlink(aside);
      try {
        await symlink(target, fixedPath);
        await fsyncDir(dirname(fixedPath));
        await rm(aside, { force: true }).catch(() => undefined);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY') return false;
        throw error;
      }
    }
    if (format === 'dir' || format === 'legacy-dir') {
      try {
        await lstat(fixedPath);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
      }
      await rename(aside, fixedPath);
      await fsyncDir(dirname(fixedPath));
      return true;
    }
    // hardlink / plain file：link 保留内容并 no-clobber。
    try {
      await link(aside, fixedPath);
      await fsyncDir(dirname(fixedPath));
      await rm(aside, { force: true }).catch(() => undefined);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY') return false;
      // 无法 link 时保留 aside，不覆盖目标。
      return false;
    }
  } catch {
    return false;
  }
}

async function maybeGcRecords(fixedPath: string, recordsDir: string): Promise<void> {
  try {
    const names = await readdir(recordsDir);
    if (names.length === 0) return;
    let currentTarget: string | null = null;
    try {
      const lst = await lstat(fixedPath);
      if (lst.isSymbolicLink()) {
        const target = await readlink(fixedPath);
        currentTarget = resolve(dirname(fixedPath), target);
      } else if (lst.isFile()) {
        currentTarget = fixedPath;
      }
    } catch {
      // ignore
    }
    for (const name of names.slice(0, 256)) {
      const full = join(recordsDir, name);
      if (name.startsWith('.tmp-')) {
        const match = /^\.tmp-(\d+)-/.exec(name);
        const pid = match ? Number(match[1]) : NaN;
        if (!Number.isInteger(pid) || !safeLockPidAlive(pid)) {
          await rm(full, { force: true }).catch(() => undefined);
        }
        continue;
      }
      if (!name.endsWith('.json')) continue;
      const data = await readJsonTextLimited(full);
      if (!data.ok) continue;
      const parsed = safeJsonParse(data.text) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object') continue;
      const rec = normalizeSafeLockRecord(parsed).record;
      if (!rec) continue;
      if (currentTarget && resolve(full) === resolve(currentTarget)) continue;
      if (!safeLockIdentityLive(rec.pid, rec.processStartTime)) {
        await rm(full, { force: true }).catch(() => undefined);
      }
    }
  } catch {
    // GC 失败无害
  }
}

export interface SafeLockHandle {
  fixedPath: string;
  recordPath: string;
  record: SafeLockRecord;
  format: 'symlink' | 'hardlink';
  release(): Promise<boolean>;
  assertHeld(): Promise<void>;
}

export interface AcquireSafeLockOptions {
  now?: number;
  pid?: number;
  processStartTime?: number;
  timeoutMs?: number;
  pollMs?: number;
  leaseMs?: number;
  ownerToken?: string;
  kind?: string;
  extra?: Record<string, unknown>;
  pidAlive?: (pid: number) => boolean;
  startTimeOf?: (pid: number) => number | null;
  /** 可选：允许自定义发布流程，用于测试断言原子发布错误映射。 */
  publishRecord?: (fixedPath: string, recordPath: string) => Promise<void>;
}

/**
 * 获取 safe-lock。固定路径 F 出现即为完整 record（symlink/hardlink）。
 * 存活 holder 永不抢占（lease 仅诊断），仅 pid 死/start mismatch 或损坏经
 * 稳定 winner chain 回收。超时抛 SafeLockTimeoutError；原语不可用抛
 * SafeLockUnsupportedError。
 */
export async function acquireSafeLock(
  fixedPath: string,
  input: {
    ownerToken?: string;
    kind?: string;
    now?: number;
    pid?: number;
    processStartTime?: number;
    leaseMs?: number;
    extra?: Record<string, unknown>;
  } = {},
  options: AcquireSafeLockOptions = {},
): Promise<SafeLockHandle> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? 5_000);
  const pollMs = Math.max(1, options.pollMs ?? 10);
  const deadline = (options.now ?? Date.now()) + timeoutMs;
  const pid = options.pid ?? input.pid ?? process.pid;
  const processStartTime = options.processStartTime ?? input.processStartTime ?? getProcessStartTime();
  const identityOptions = {
    ...(options.pidAlive ? { pidAlive: options.pidAlive } : {}),
    ...(options.startTimeOf ? { startTimeOf: options.startTimeOf } : {}),
  };
  const recordsDir = `${fixedPath}.records`;
  const claimsDir = `${fixedPath}.claims`;
  const claimsRecordsDir = join(claimsDir, 'records');
  const ownerToken = options.ownerToken ?? input.ownerToken ?? `sl_${randomUUID()}`;
  const kind = input.kind ?? options.kind ?? 'guard';

  const sleep = async (ms: number): Promise<void> => {
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(resolvePromise, ms);
      timer.unref?.();
    });
  };

  const publishRecord = options.publishRecord ?? publishSafeLockNoClobber;
  const cleanupOwnRecord = async (recordPath: string): Promise<void> => {
    await rm(recordPath, { force: true }).catch(() => undefined);
  };

  let nextDelay = pollMs;
  for (;;) {
    const existing = await readSafeLock(fixedPath, identityOptions);
    if (existing.state === 'absent') {
      const record = buildSafeLockRecord({
        ownerToken,
        kind,
        now: input.now ?? options.now ?? Date.now(),
        pid,
        processStartTime,
        leaseMs: input.leaseMs ?? options.leaseMs,
        extra: input.extra ?? options.extra,
      });
      const recordPath = await writeRecordFile(recordsDir, record as unknown as Record<string, unknown>);
      try {
        await publishRecord(fixedPath, recordPath);
      } catch (error) {
        await cleanupOwnRecord(recordPath);
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY') {
          if (Date.now() >= deadline) throw new SafeLockTimeoutError();
          await sleep(nextDelay + Math.floor(Math.random() * 4));
          continue;
        }
        throw error;
      }
      await maybeGcRecords(fixedPath, recordsDir).catch(() => undefined);
      return makeHandle(fixedPath, recordPath, record, 'symlink');
    }

    if (existing.state === 'live') {
      if (Date.now() >= deadline) {
        throw new SafeLockTimeoutError(
          `safe-lock 正被存活进程持有 pid=${existing.record?.pid} owner=${existing.record?.ownerToken}`,
        );
      }
      await sleep(nextDelay + Math.floor(Math.random() * 4));
      nextDelay = Math.min(pollMs * 2, 200);
      continue;
    }

    // stale / corrupt -> stable winner chain reclaim.
    const observed = existing;
    const claimToken = `claim_${ownerToken}_${randomUUID()}`;
    await mkdir(claimsRecordsDir, { recursive: true, mode: 0o700 });
    await chmod(claimsDir, 0o700).catch(() => undefined);
    const claimRecord: SafeLockClaimRecord = {
      version: 1,
      kind: 'claim',
      ownerToken: claimToken,
      owner: claimToken,
      claimToken,
      pid,
      processStartTime,
      acquiredAt: Date.now(),
      leaseUntil: Date.now() + 30_000,
    };
    const claimRecordPath = await writeRecordFile(
      claimsRecordsDir,
      claimRecord as unknown as Record<string, unknown>,
    );
    let claimPublished = false;
    try {
      await publishSafeLockNoClobber(join(claimsDir, `claim-${claimToken}`), claimRecordPath);
      claimPublished = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
        await cleanupOwnRecord(claimRecordPath);
        throw error;
      }
      await cleanupOwnRecord(claimRecordPath);
    }

    let winner: SafeLockWinnerRecord | null = null;
    let winnerName: string | null = null;
    try {
      // 1) 确保存在唯一 winner head；dead/released head 以 after-<hash> 原子后继。
      let acquiredWinner = false;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const chain = await readWinnerChainHead(claimsDir, observed.digest, identityOptions);
        if (chain.head) {
          const head = chain.head.record;
          const headLive = safeLockIdentityLive(head.pid, head.processStartTime, identityOptions);
          const released = await markerReleased(claimsDir, head.winnerToken);
          if (headLive && !released) {
            // live orphan winner：等待其完成/释放，不抢占。
            break;
          }
          const successorName = `winner-${observed.digest}-after-${sha256Hex(head.winnerToken)}`;
          const successor: SafeLockWinnerRecord = {
            version: 1,
            kind: 'winner',
            ownerToken,
            owner: ownerToken,
            winnerToken: `win_${randomUUID()}`,
            claimToken,
            pid,
            processStartTime,
            observedGuard: {
              digest: observed.digest,
              raw: observed.raw,
              legacy: observed.legacy,
              format: observed.format ?? 'unknown',
            },
            predecessorWinner: head.winnerToken,
            createdAt: Date.now(),
            acquiredAt: Date.now(),
            leaseUntil: Date.now() + 30_000,
          };
          if (await makeWinnerMarker(claimsDir, claimsRecordsDir, successorName, successor)) {
            winner = successor;
            winnerName = successorName;
            acquiredWinner = true;
            break;
          }
          continue;
        }
        const base: SafeLockWinnerRecord = {
          version: 1,
          kind: 'winner',
          ownerToken,
          owner: ownerToken,
          winnerToken: `win_${randomUUID()}`,
          claimToken,
          pid,
          processStartTime,
          observedGuard: {
            digest: observed.digest,
            raw: observed.raw,
            legacy: observed.legacy,
            format: observed.format ?? 'unknown',
          },
          predecessorWinner: null,
          createdAt: Date.now(),
          acquiredAt: Date.now(),
          leaseUntil: Date.now() + 30_000,
        };
        if (await makeWinnerMarker(claimsDir, claimsRecordsDir, `winner-${observed.digest}`, base)) {
          winner = base;
          winnerName = `winner-${observed.digest}`;
          acquiredWinner = true;
          break;
        }
      }

      if (!acquiredWinner || !winner || !winnerName) {
        if (Date.now() >= deadline) throw new SafeLockTimeoutError('safe-lock stale 回收等待 live winner 超时');
        await sleep(nextDelay + Math.floor(Math.random() * 4));
        continue;
      }

      // 2) 仍为 head 且 fixed 路径未变（仍是 S / 不存在）才可隔离。
      const latestObserved = await readSafeLock(fixedPath, identityOptions);
      const chainNow = await readWinnerChainHead(claimsDir, observed.digest, identityOptions);
      const stillHead = chainNow.head?.record.winnerToken === winner.winnerToken
        && !(await markerReleased(claimsDir, winner.winnerToken));
      if (!stillHead || latestObserved.state === 'absent' || latestObserved.digest !== observed.digest
        || latestObserved.state === 'live') {
        await writeReleaseMarker(claimsDir, claimsRecordsDir, winner).catch(() => undefined);
        continue;
      }

      const aside = `${fixedPath}.${existing.state === 'corrupt' ? 'corrupt' : 'stale'}-${winner.winnerToken}-${randomUUID()}`;
      try {
        if (publishFaultHooks?.rename) await publishFaultHooks.rename(fixedPath, aside);
        else await rename(fixedPath, aside);
      } catch {
        await writeReleaseMarker(claimsDir, claimsRecordsDir, winner).catch(() => undefined);
        continue;
      }

      const quarantined = await readSafeLock(aside, identityOptions);
      if (quarantined.digest !== observed.digest) {
        // 误移了新 guard/损坏对象：绝不删除 aside；先 no-clobber 恢复；恢复失败保留 aside 审计。
        await restoreAsideNoClobber(fixedPath, aside, existing.format, existing.linkTarget);
        await writeReleaseMarker(claimsDir, claimsRecordsDir, winner).catch(() => undefined);
        throw new SafeLockError('SAFE_LOCK_QUARANTINE_MISMATCH', 'safe-lock 隔离复核失败，已保留隔离文件');
      }

      // 隔离复核通过：有效 stale 移除 aside；corrupt 保留隔离审计，不覆盖。
      if (existing.state === 'stale') {
        await rm(aside, { recursive: true, force: true }).catch(() => undefined);
      }
      await fsyncDir(dirname(fixedPath));

      // 3) 发布我们的完整新 guard（no-clobber）；若 race 输掉则释放 winner 重试。
      const chainBeforePublish = await readWinnerChainHead(claimsDir, observed.digest, identityOptions);
      if (chainBeforePublish.head?.record.winnerToken !== winner.winnerToken) {
        await writeReleaseMarker(claimsDir, claimsRecordsDir, winner).catch(() => undefined);
        continue;
      }
      const record = buildSafeLockRecord({
        ownerToken,
        kind,
        now: input.now ?? options.now ?? Date.now(),
        pid,
        processStartTime,
        leaseMs: input.leaseMs ?? options.leaseMs,
        extra: input.extra ?? options.extra,
      });
      const recordPath = await writeRecordFile(recordsDir, record as unknown as Record<string, unknown>);
      try {
        await publishRecord(fixedPath, recordPath);
      } catch (error) {
        await cleanupOwnRecord(recordPath);
        await writeReleaseMarker(claimsDir, claimsRecordsDir, winner).catch(() => undefined);
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY') {
          if (Date.now() >= deadline) throw new SafeLockTimeoutError();
          continue;
        }
        throw error;
      }
      await writeReleaseMarker(claimsDir, claimsRecordsDir, winner).catch(() => undefined);
      await maybeGcRecords(fixedPath, recordsDir).catch(() => undefined);
      return makeHandle(fixedPath, recordPath, record, 'symlink');
    } finally {
      if (claimPublished) {
        await rm(join(claimsDir, `claim-${claimToken}`), { force: true }).catch(() => undefined);
      }
      await cleanupOwnRecord(claimRecordPath);
    }
  }
}

function makeHandle(
  fixedPath: string,
  recordPath: string,
  record: SafeLockRecord,
  format: 'symlink' | 'hardlink',
): SafeLockHandle {
  return {
    fixedPath,
    recordPath,
    record,
    format,
    async assertHeld(): Promise<void> {
      const current = await readSafeLock(fixedPath);
      if (current.state === 'absent' || !current.record
        || current.record.ownerToken !== record.ownerToken
        || current.record.pid !== record.pid
        || current.record.processStartTime !== record.processStartTime) {
        throw new SafeLockError('SAFE_LOCK_LOST', 'safe-lock 已不再由当前 handle 持有');
      }
    },
    async release(): Promise<boolean> {
      const current = await readSafeLock(fixedPath);
      if (current.state === 'absent' || !current.record) return false;
      if (current.record.ownerToken !== record.ownerToken
        || current.record.pid !== record.pid
        || current.record.processStartTime !== record.processStartTime) {
        return false;
      }
      try {
        if (current.format === 'symlink' || current.format === 'broken-symlink') {
          await unlink(fixedPath);
        } else if (current.format === 'legacy-dir' || current.format === 'dir') {
          const ownerPath = join(fixedPath, 'owner.json');
          await rm(ownerPath, { force: true }).catch(() => undefined);
          await rm(fixedPath, { recursive: true, force: true }).catch(() => undefined);
        } else {
          await unlink(fixedPath);
        }
        await fsyncDir(dirname(fixedPath));
        await cleanupRecordPath(recordPath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
        throw error;
      }
    },
  };
}

async function cleanupRecordPath(recordPath: string): Promise<void> {
  // 仅清理唯一私有记录文件；若仍被 aside/quarantine 引用则保留。
  try {
    const dir = dirname(recordPath);
    const base = basename(recordPath);
    const names = await readdir(dir).catch(() => []);
    const referenced = names.some((name) => name.startsWith('.') && name.includes(base));
    if (!referenced) await rm(recordPath, { force: true }).catch(() => undefined);
  } catch {
    // ignore
  }
}

/** 清理过期/无引用的安全锁私有记录与临时文件（尽力而为）。 */
export async function gcSafeLockRecords(fixedPath: string): Promise<void> {
  await maybeGcRecords(fixedPath, `${fixedPath}.records`);
}
