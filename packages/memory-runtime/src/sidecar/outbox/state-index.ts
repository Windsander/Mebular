// Incremental outbox metadata index for enqueue conflict/capacity checks.
//
// The index is an in-memory cache of parsed item metadata (id/createdAt/lineage edges/
// executable flag/itemBytes) keyed by directory stat signatures. It is rebuildable from
// disk at any time and is only a performance cache: every conflict/capacity decision is
// derived from the same fields as the legacy full-directory scan. External process
// writes change the directory entry table (atomic temp+rename / create / unlink), which
// updates mtime/size; the next ensure re-scans any changed state directory before use.
// Own enqueue writes are applied incrementally after the durable rename and the active
// directory signature is refreshed after the mutation lock is released.

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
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

interface OutboxIndex {
  host: OutboxHost;
  dirs: Record<OutboxIndexDirKey, DirectoryCache>;
  derived: DerivedIndex;
}

const indexes = new WeakMap<OutboxHost, OutboxIndex>();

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

/** Ensure the in-memory metadata index is valid for all state directories. */
export async function ensureOutboxIndex(host: OutboxHost): Promise<OutboxIndex> {
  let index = indexes.get(host);
  if (!index) {
    index = {
      host,
      dirs: {
        active: createEmptyDir(host.root),
        dead: createEmptyDir(host.deadRoot),
        replaced: createEmptyDir(host.replacedRoot),
        pending: createEmptyDir(host.replacementPendingRoot),
      },
      derived: createDerived(),
    };
    indexes.set(host, index);
  }
  const signatures = await Promise.all(
    DIR_KEYS.map((key) => directorySignature(index!.dirs[key].root)),
  );
  const changed = DIR_KEYS.filter((key, position) => (
    !index!.dirs[key].loaded || index!.dirs[key].signature !== signatures[position]
  ));
  if (changed.length === 0) return index;
  for (const key of changed) {
    const root = index.dirs[key].root;
    const scanned = await scanDirectoryStable(host, root);
    index.dirs[key].entries = scanned.entries;
    index.dirs[key].signature = scanned.signature;
    index.dirs[key].loaded = true;
  }
  rebuildDerived(index);
  return index;
}

export function invalidateOutboxIndex(host: OutboxHost): void {
  indexes.delete(host);
}

/**
 * Rebase one directory's cached signature after this process's own known mutation
 * (e.g. releasing rotation.lock in the active root changes mtime). Other directories
 * are intentionally not rebased so external changes there are never folded away.
 */
export async function refreshOutboxIndexDirectorySignature(
  host: OutboxHost,
  key: OutboxIndexDirKey,
): Promise<void> {
  const index = indexes.get(host);
  if (!index || !index.dirs[key].loaded) return;
  index.dirs[key].signature = await directorySignature(index.dirs[key].root);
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
