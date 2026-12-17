// Incremental outbox metadata index for enqueue conflict/capacity checks.
//
// The index is an in-memory cache of parsed item metadata (id/createdAt/lineage edges/
// executable flag/itemBytes) keyed by directory stat signatures. It is rebuildable from
// disk at any time and is only a performance cache: every conflict/capacity decision is
// derived from the same fields as the legacy full-directory scan.
//
// Validation protocol (enqueue):
// - The mutation lock file lives in the active root and itself changes root mtime/size,
//   so lock churn must not be mistaken for item changes and must not be used to blindly
//   rebase cached signatures.
// - acquireRotationLock callbacks capture the active root signature immediately before
//   publishing the lock and immediately after publishing it. Under the lock,
//   ensureOutboxIndexLocked re-stats the active root: any change after lock publication
//   (or any change since the cached lock-free baseline before publication) forces a
//   stable rescan. Dead/replaced/pending are revalidated by their own signatures without
//   lock-file churn.
// - After a successful own enqueue write, only the newly written item is applied
//   incrementally; the active signature is refreshed once from the verified post-release
//   directory state. Conflict/duplicate/error/branch paths invalidate the cache instead
//   of rebasing a signature they did not verify, so a later call always rescans.
// - Protocol writes are atomic temp+rename/create/unlink and update directory mtime;
//   out-of-protocol in-place truncation/rewrite of an existing .json file is not a
//   supported mutation protocol and is not guaranteed to be noticed by the signature
//   fast path (targeted per-id reads in enqueue still see the target path directly).
// - Durable lock holders register active-writer markers under locks/.active-writers;
//   the tracked mutation holder snapshots that directory signature and finalize
//   refuses to rebase while any other marker exists or its directory changed. Token
//   completion bumps on durable release preserve overlap history even when markers
//   are removed. Raw-FS writes that bypass protocol locks/tokens inside the tiny
//   validation micro-window are outside the supported protocol and documented as a
//   residual constraint rather than claimed detected.

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJsonFile } from '../atomic-json.js';
import { mapWithConcurrency } from './async-utils.js';
import { isOutboxItem, isReplacementIntent, itemBytes } from './codec.js';
import { type OutboxHost } from './host.js';
import { type OutboxItem, type OutboxStats } from './types.js';

export type OutboxIndexDirKey = 'active' | 'dead' | 'replaced' | 'pending';

const DIR_KEYS: readonly OutboxIndexDirKey[] = ['active', 'dead', 'replaced', 'pending'];
const INDEX_SCAN_CONCURRENCY = 64;

interface IndexedEntry {
  file: string;
  item: OutboxItem;
  bytes: number;
  executable: boolean;
}

interface DirectoryCache {
  root: string;
  signature: string;
  loaded: boolean;
  entries: Map<string, IndexedEntry>;
}

interface DerivedIndex {
  lineageRefCounts: Map<string, number>;
  pendingById: Map<string, number>;
  pendingChildById: Map<string, IndexedEntry[]>;
  activeItems: number;
  activeBytes: number;
  activeOldestAt: number | null;
}

interface LockValidation {
  preSignature: string;
  preToken: string;
  postSignature: string | null;
}

interface OutboxIndex {
  host: OutboxHost;
  dirs: Record<OutboxIndexDirKey, DirectoryCache>;
  derived: DerivedIndex;
  lockValidation: LockValidation | null;
  stateToken: string | null;
}

const indexes = new WeakMap<OutboxHost, OutboxIndex>();
const stateVersionTokens = new WeakMap<OutboxHost, string>();
const STATE_VERSION_FILE = '.state-version';
const ACTIVE_WRITERS_DIR = '.active-writers';

interface ActiveWriterContext {
  markerId: string;
  signature: string;
}

const activeWriterContexts = new WeakMap<OutboxHost, ActiveWriterContext>();

function activeWritersDir(host: OutboxHost): string {
  return join(host.locksRoot, ACTIVE_WRITERS_DIR);
}

function markerPidState(pid: unknown): 'alive' | 'dead' | 'unknown' {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return 'unknown';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

async function activityDirectorySignature(dir: string): Promise<string> {
  const info = await stat(dir, { bigint: true });
  return `${info.ino}:${info.mtimeNs}:${info.size}`;
}

/**
 * Register a durable lock holder marker before any business mutation. The marker
 * directory's signature is captured after own marker creation for the tracked
 * mutation holder; finalize refuses to rebase if any other marker existed or was
 * created/removed during the hold, even if another holder started before our token
 * overwrite and completed before finalize.
 */
export async function beginOutboxDurableActivity(
  host: OutboxHost,
  owner: string,
  trackForIndex: boolean,
): Promise<string> {
  const markerId = `${process.pid}-${randomUUID()}`;
  const dir = activeWritersDir(host);
  const tmp = join(dir, `.tmp-${markerId}`);
  const target = join(dir, `${markerId}.json`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(tmp, JSON.stringify({ pid: process.pid, owner, startedAt: Date.now() }), { mode: 0o600 });
    await rename(tmp, target);
    if (trackForIndex) {
      const signature = await activityDirectorySignature(dir);
      activeWriterContexts.set(host, { markerId, signature });
    }
    return markerId;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    await rm(target, { force: true }).catch(() => undefined);
    if (trackForIndex) activeWriterContexts.delete(host);
    throw error;
  }
}

export async function endOutboxDurableActivity(
  host: OutboxHost,
  markerId: string,
  trackForIndex: boolean,
): Promise<void> {
  try {
    await rm(join(activeWritersDir(host), `${markerId}.json`), { force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    process.stderr.write(`[outbox] warning: active writer marker cleanup failed (code=${code})\n`);
  }
  if (trackForIndex) {
    const context = activeWriterContexts.get(host);
    if (context?.markerId === markerId) activeWriterContexts.delete(host);
  }
}

async function hasOtherOutboxActiveWriters(host: OutboxHost, ownMarkerId: string): Promise<boolean> {
  const dir = activeWritersDir(host);
  // Control-plane read errors must fail closed (throw -> checkActivity false), not look empty.
  const entries = await readdir(dir, { withFileTypes: true });
  let foundOther = false;
  let ownMarkerVerified = false;
  for (const entry of entries) {
    if (entry.name.startsWith('.tmp-')) continue;
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      // Unknown non-file/unexpected entry: retain and force invalidation.
      foundOther = true;
      continue;
    }
    const markerId = entry.name.slice(0, -'.json'.length);
    const path = join(dir, entry.name);
    if (markerId === ownMarkerId) {
      try {
        const raw = await readFile(path, 'utf-8');
        const record = JSON.parse(raw) as unknown;
        if (
          record
          && typeof record === 'object'
          && !Array.isArray(record)
          && typeof (record as { pid?: unknown }).pid === 'number'
        ) {
          ownMarkerVerified = true;
        }
      } catch {
        // Own marker unreadable/corrupt: cannot verify marker set; fail closed and retain file.
        return true;
      }
      continue;
    }
    foundOther = true;
    let parsed: { pid?: unknown } | null = null;
    try {
      const raw = await readFile(path, 'utf-8');
      const record = JSON.parse(raw) as unknown;
      if (record && typeof record === 'object' && !Array.isArray(record)) {
        parsed = record as { pid?: unknown };
      }
    } catch {
      parsed = null;
    }
    if (!parsed) {
      // Unreadable/corrupt/unknown marker must be retained and conservatively block rebase.
      continue;
    }
    if (markerPidState(parsed.pid) === 'dead') {
      // Only a successfully parsed marker with definitively dead PID may be cleaned;
      // cleanup failure still returns true (other writer existed -> fail closed).
      await rm(path, { force: true }).catch(() => undefined);
      continue;
    }
    // Live or unknown identity: retain.
  }
  return foundOther || !ownMarkerVerified;
}

async function stateVersionPath(host: OutboxHost): Promise<string> {
  return join(host.locksRoot, STATE_VERSION_FILE);
}

async function readOutboxStateVersion(host: OutboxHost): Promise<string | null> {
  try {
    const text = (await readFile(await stateVersionPath(host), 'utf-8')).trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

/** Sync token read for normalize's in-lock fence fast path (one small file per lineage job). */
export function readOutboxStateVersionSync(host: OutboxHost): string | null {
  try {
    const text = readFileSync(join(host.locksRoot, STATE_VERSION_FILE), 'utf8').trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

export interface OutboxStateVersionReader {
  read(): string | null;
  close(): void;
}

/** Open one read-only fd for repeated in-lock token checks without per-job path open/close. */
export function openOutboxStateVersionReader(host: OutboxHost): OutboxStateVersionReader | null {
  const tokenPath = join(host.locksRoot, STATE_VERSION_FILE);
  let fd: number | null = null;
  let identity: { dev: bigint; ino: bigint } | null = null;
  const openFresh = (): boolean => {
    try {
      const latest = statSync(tokenPath, { throwIfNoEntry: false, bigint: true });
      if (!latest) return false;
      if (fd !== null) {
        try { closeSync(fd); } catch { /* best effort */ }
        fd = null;
      }
      const nextFd = openSync(tokenPath, 'r');
      const stat = fstatSync(nextFd, { bigint: true });
      if (stat.dev !== latest.dev || stat.ino !== latest.ino) {
        try { closeSync(nextFd); } catch { /* best effort */ }
        return false;
      }
      fd = nextFd;
      identity = { dev: stat.dev, ino: stat.ino };
      return true;
    } catch {
      return false;
    }
  };
  if (!openFresh()) return null;
  const buffer = Buffer.alloc(512);
  let closed = false;
  return {
    read(): string | null {
      if (closed) return null;
      try {
        // Reject a token path replaced by atomic rename (stale fd would hide a bump).
        const latest = statSync(tokenPath, { throwIfNoEntry: false, bigint: true });
        if (!latest) return null;
        if (fd === null || !identity || latest.dev !== identity.dev || latest.ino !== identity.ino) {
          if (!openFresh()) return null;
        }
        const bytes = readSync(fd!, buffer, 0, buffer.length, 0);
        if (bytes <= 0) return null;
        const text = buffer.toString('utf8', 0, bytes).trim();
        return text.length > 0 ? text : null;
      } catch {
        return null;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (fd !== null) {
        try { closeSync(fd); } catch { /* best effort */ }
        fd = null;
      }
    },
  };
}

/**
 * Bump a cross-process cache-coherence token whenever a protocol lock holder
 * (mutation or lineage) is published, before it mutates outbox state. Stored under
 * locks/ so it never perturbs active root directory signatures; best-effort/no fsync
 * because it only guards in-memory cache optimization, not durable business state.
 */
export async function bumpOutboxStateVersion(host: OutboxHost): Promise<void> {
  const token = `${process.pid}-${randomUUID()}`;
  const path = await stateVersionPath(host);
  try {
    try {
      await writeFile(path, token, { mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      await mkdir(host.locksRoot, { recursive: true, mode: 0o700 });
      await writeFile(path, token, { mode: 0o600 });
    }
    stateVersionTokens.set(host, token);
  } catch (error) {
    // Fail closed: caller must abort lock acquisition / business mutation.
    stateVersionTokens.delete(host);
    indexes.delete(host);
    throw error;
  }
}

/** Directory entry-table signature. chmod/read do not change mtime/size, so lock chmod noise is ignored. */
async function directorySignature(root: string): Promise<string> {
  try {
    const info = await stat(root, { bigint: true });
    return `${info.ino}:${info.mtimeNs}:${info.size}`;
  } catch {
    return 'missing';
  }
}

async function readDirectoryEntries(
  host: OutboxHost,
  root: string,
): Promise<Map<string, IndexedEntry>> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name);
  const indexed = await mapWithConcurrency(files, INDEX_SCAN_CONCURRENCY, async (file) => {
    const item = await readJsonFile<OutboxItem>(join(root, file));
    if (!isOutboxItem(item)) return null;
    let bytes: number;
    try {
      bytes = itemBytes(item);
    } catch {
      // itemBytes only fails on un-serializable values; JSON.parse input is always serializable.
      bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    }
    const entry: IndexedEntry = {
      file,
      item,
      bytes,
      executable: !host.isNonExecutableItem(item),
    };
    return entry;
  });
  const map = new Map<string, IndexedEntry>();
  for (const entry of indexed) {
    if (entry) map.set(entry.file, entry);
  }
  return map;
}

async function scanDirectoryStable(
  host: OutboxHost,
  root: string,
): Promise<{ signature: string; entries: Map<string, IndexedEntry> }> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await directorySignature(root);
    const entries = await readDirectoryEntries(host, root);
    const after = await directorySignature(root);
    if (before === after) return { signature: after, entries };
  }
  const entries = await readDirectoryEntries(host, root);
  return { signature: await directorySignature(root), entries };
}

function lineageRefs(item: OutboxItem): string[] {
  const refs = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0 && value !== item.id) refs.add(value);
  };
  add(item.parentId);
  add(item.meta?.replacementOf);
  add(item.replacedBy);
  add(item.lineageRootId);
  return [...refs];
}

function pendingChild(item: OutboxItem): OutboxItem | null {
  const intent = item.replacementIntent;
  if (!isReplacementIntent(intent) || !isOutboxItem(intent.child)) return null;
  return intent.child;
}

function createDerived(): DerivedIndex {
  return {
    lineageRefCounts: new Map(),
    pendingById: new Map(),
    pendingChildById: new Map(),
    activeItems: 0,
    activeBytes: 0,
    activeOldestAt: null,
  };
}

function addEntryToDerived(derived: DerivedIndex, key: OutboxIndexDirKey, entry: IndexedEntry): void {
  for (const ref of lineageRefs(entry.item)) {
    derived.lineageRefCounts.set(ref, (derived.lineageRefCounts.get(ref) ?? 0) + 1);
  }
  if (key === 'active' && entry.executable) {
    derived.activeItems += 1;
    derived.activeBytes += entry.bytes;
    if (derived.activeOldestAt === null || entry.item.createdAt < derived.activeOldestAt) {
      derived.activeOldestAt = entry.item.createdAt;
    }
  }
  if (key === 'pending') {
    derived.pendingById.set(entry.item.id, (derived.pendingById.get(entry.item.id) ?? 0) + 1);
    const child = pendingChild(entry.item);
    if (child) {
      const list = derived.pendingChildById.get(child.id) ?? [];
      list.push(entry);
      derived.pendingChildById.set(child.id, list);
    }
  }
}

function rebuildDerived(index: OutboxIndex): void {
  const derived = createDerived();
  for (const key of DIR_KEYS) {
    for (const entry of index.dirs[key].entries.values()) {
      addEntryToDerived(derived, key, entry);
    }
  }
  index.derived = derived;
}

function createEmptyDir(root: string): DirectoryCache {
  return { root, signature: 'uninitialized', loaded: false, entries: new Map() };
}

function createEmptyIndex(host: OutboxHost): OutboxIndex {
  return {
    host,
    dirs: {
      active: createEmptyDir(host.root),
      dead: createEmptyDir(host.deadRoot),
      replaced: createEmptyDir(host.replacedRoot),
      pending: createEmptyDir(host.replacementPendingRoot),
    },
    derived: createDerived(),
    lockValidation: null,
    stateToken: null,
  };
}

/** Called inside acquireRotationLock immediately before publishing the mutation lock. */
export async function observeOutboxIndexPreLock(host: OutboxHost): Promise<void> {
  const index = indexes.get(host);
  if (!index || !index.dirs.active.loaded) return;
  const preSignature = await directorySignature(host.root);
  const preToken = await readOutboxStateVersion(host);
  if (
    preSignature !== index.dirs.active.signature
    || index.stateToken === null
    || preToken !== index.stateToken
  ) {
    // A lock-free baseline or state-version mismatch means external protocol item
    // changes happened before the lock; force an under-lock disk rescan.
    indexes.delete(host);
    return;
  }
  index.lockValidation = { preSignature, preToken, postSignature: null };
}

/**
 * Called at the real createExclusiveJsonFile start (after any test/process hook that
 * runs inside host.createExclusiveJsonFile but before the lock link mutation). Checks
 * that active root signature + cross-process token still match the pre-lock snapshot.
 */
export async function observeOutboxIndexPrePublish(host: OutboxHost): Promise<void> {
  const index = indexes.get(host);
  if (!index?.lockValidation) return;
  const signature = await directorySignature(host.root);
  const token = await readOutboxStateVersion(host);
  if (signature !== index.lockValidation.preSignature || token !== index.lockValidation.preToken) {
    indexes.delete(host);
  }
}

/**
 * Called inside acquireRotationLock after publishing the lock but BEFORE bumping our
 * own state-version token. Any protocol lock-holder activity between pre-validation
 * and publish (including inside createExclusiveJsonFile) changed the token and forces
 * a full under-lock rescan; read token after directory stat so a concurrent writer
 * that landed its item in postSignature is also reflected in token mismatch.
 */
export async function observeOutboxIndexPostLock(host: OutboxHost): Promise<void> {
  const index = indexes.get(host);
  if (!index?.lockValidation) return;
  const postSignature = await directorySignature(host.root);
  const currentToken = await readOutboxStateVersion(host);
  if (currentToken !== index.lockValidation.preToken) {
    indexes.delete(host);
    return;
  }
  index.lockValidation.postSignature = postSignature;
}

/**
 * Validate the index while holding the mutation lock. Never trusts a pre-lock snapshot:
 * active root is checked against the post-publish lock signature (any subsequent change
 * forces a stable rescan), and dead/replaced/pending are revalidated by signatures.
 * Active entries scanned/revalidated under a held lock receive no reusable signature
 * until finalized after our verified own write, or the cache is invalidated on early exit.
 */
export async function ensureOutboxIndexLocked(host: OutboxHost): Promise<OutboxIndex> {
  let index = indexes.get(host);
  if (!index) {
    index = createEmptyIndex(host);
    indexes.set(host, index);
  }
  const lockValidation = index.lockValidation;
  let changed = false;
  const active = index.dirs.active;
  let rescanActive = false;
  if (!active.loaded) {
    rescanActive = true;
  } else if (
    lockValidation
    && lockValidation.postSignature !== null
    && active.signature === lockValidation.preSignature
    && index.stateToken === lockValidation.preToken
  ) {
    const current = await directorySignature(active.root);
    if (current !== lockValidation.postSignature) rescanActive = true;
  } else {
    // No verified pre/post-lock snapshot for this cache: force a real disk scan.
    rescanActive = true;
  }
  if (rescanActive) {
    const scanned = await scanDirectoryStable(host, active.root);
    active.entries = scanned.entries;
    active.loaded = true;
    active.signature = '';
    index.stateToken = null;
    changed = true;
  }
  const otherKeys = ['dead', 'replaced', 'pending'] as const;
  const signatures = await Promise.all(
    otherKeys.map((key) => directorySignature(index!.dirs[key].root)),
  );
  for (let position = 0; position < otherKeys.length; position += 1) {
    const key = otherKeys[position]!;
    const dir = index.dirs[key];
    if (dir.loaded && dir.signature === signatures[position]) continue;
    const scanned = await scanDirectoryStable(host, dir.root);
    dir.entries = scanned.entries;
    dir.signature = scanned.signature;
    dir.loaded = true;
    changed = true;
  }
  if (changed) rebuildDerived(index);
  index.lockValidation = null;
  return index;
}

export function invalidateOutboxIndex(host: OutboxHost): void {
  indexes.delete(host);
}

/**
 * Finalize an incremental own-write update after the mutation lock was removed:
 * cache entries already include the durable item; this signature refresh is only called
 * on the verified successful-write path and captures the post-release directory state.
 */
export async function finalizeOutboxIndexAfterOwnWrite(host: OutboxHost): Promise<void> {
  const index = indexes.get(host);
  if (!index || !index.dirs.active.loaded) {
    indexes.delete(host);
    return;
  }
  const expectedToken = stateVersionTokens.get(host);
  const context = activeWriterContexts.get(host);
  if (!expectedToken || !context) {
    indexes.delete(host);
    return;
  }
  const activityDir = activeWritersDir(host);
  const checkActivity = async (): Promise<boolean> => {
    try {
      if (await activityDirectorySignature(activityDir) !== context.signature) return false;
      return !await hasOtherOutboxActiveWriters(host, context.markerId);
    } catch {
      // Missing/unverifiable directory or control-plane read error: never treat as no writers.
      return false;
    }
  };
  if (!await checkActivity()) {
    indexes.delete(host);
    return;
  }
  if (await readOutboxStateVersion(host) !== expectedToken) {
    // Another protocol lock holder ran after our own write: never fold its changes away.
    indexes.delete(host);
    return;
  }
  const signature = await directorySignature(host.root);
  if (signature === 'missing') {
    indexes.delete(host);
    return;
  }
  if (await readOutboxStateVersion(host) !== expectedToken) {
    indexes.delete(host);
    return;
  }
  if (!await checkActivity()) {
    indexes.delete(host);
    return;
  }
  index.dirs.active.signature = signature;
  index.stateToken = expectedToken;
  index.lockValidation = null;
}

/** Incrementally record a durably written active item after enqueue's atomic rename. */
export function rememberActiveItem(host: OutboxHost, file: string, item: OutboxItem): void {
  const index = indexes.get(host);
  if (!index || !index.dirs.active.loaded) return;
  try {
    const bytes = itemBytes(item);
    const entry: IndexedEntry = {
      file,
      item,
      bytes,
      executable: !host.isNonExecutableItem(item),
    };
    const previous = index.dirs.active.entries.get(file);
    if (previous) {
      // Overwriting an active entry is not the enqueue fast path; rescan on next call to keep min/bytes exact.
      invalidateOutboxIndex(host);
      return;
    }
    index.dirs.active.entries.set(file, entry);
    addEntryToDerived(index.derived, 'active', entry);
  } catch {
    invalidateOutboxIndex(host);
  }
}

export function indexHasLineageReference(index: OutboxIndex, id: string): boolean {
  return (index.derived.lineageRefCounts.get(id) ?? 0) > 0;
}

export function indexPendingHit(index: OutboxIndex, id: string): boolean {
  return index.derived.pendingById.has(id) || index.derived.pendingChildById.has(id);
}

export function indexPendingChildParent(index: OutboxIndex, id: string): OutboxItem | null {
  const matches = index.derived.pendingChildById.get(id);
  if (!matches || matches.length === 0) return null;
  return [...matches]
    .sort((left, right) => left.item.createdAt - right.item.createdAt || left.item.id.localeCompare(right.item.id))[0]!
    .item;
}

export function indexStats(index: OutboxIndex): OutboxStats {
  return {
    items: index.derived.activeItems,
    bytes: index.derived.activeBytes,
    oldestAt: index.derived.activeOldestAt,
  };
}
