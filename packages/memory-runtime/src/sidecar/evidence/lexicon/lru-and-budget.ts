// Unified Lexicon U2 control-plane global resident memory accountant / LRU / GC
// and bounded streaming gunzip helper. Not imported by the parser hot path.

import { createGunzip } from 'node:zlib';

export const LEXICON_ACTIVE_COMPILED_BUDGET_BYTES = 8 * 1024 * 1024;
export const LEXICON_STANDBY_COMPILED_BUDGET_BYTES = 8 * 1024 * 1024;
export const LEXICON_GRAY_COMPILED_BUDGET_BYTES = 12 * 1024 * 1024;
export const LEXICON_STRING_ARENA_BUDGET_BYTES = 4 * 1024 * 1024;
export const LEXICON_TOTAL_BUDGET_BYTES = 32 * 1024 * 1024;
export const LEXICON_LRU_EVICTION_BATCH_BYTES = 1024 * 1024;
export const GUNZIP_CHUNK_HIGH_WATER_MARK_BYTES = 16 * 1024;
export const GUNZIP_MAX_UNCOMPRESSED_SEGMENT_BYTES = 1024 * 1024;
export const MAX_UNCOMPRESSED_SEGMENT_BYTES = GUNZIP_MAX_UNCOMPRESSED_SEGMENT_BYTES;
export const GUNZIP_CHUNK_SIZE = GUNZIP_CHUNK_HIGH_WATER_MARK_BYTES;

export type ByteAccountantLayer = 'activeCompiled' | 'standbyCompiled' | 'grayCompiled' | 'stringArena';

export interface GlobalIndexBudget {
  readonly maxCanonicalActiveCompiledBytes: number;
  readonly maxCanonicalStandbyCompiledBytes: number;
  readonly maxGrayResidentCompiledBytes: number;
  readonly maxStringArenaBytes: number;
  readonly lruEvictionBatchBytes: number;
}

export const GLOBAL_INDEX_BUDGET: GlobalIndexBudget = Object.freeze({
  maxCanonicalActiveCompiledBytes: LEXICON_ACTIVE_COMPILED_BUDGET_BYTES,
  maxCanonicalStandbyCompiledBytes: LEXICON_STANDBY_COMPILED_BUDGET_BYTES,
  maxGrayResidentCompiledBytes: LEXICON_GRAY_COMPILED_BUDGET_BYTES,
  maxStringArenaBytes: LEXICON_STRING_ARENA_BUDGET_BYTES,
  lruEvictionBatchBytes: LEXICON_LRU_EVICTION_BATCH_BYTES,
});

export type ByteAccountantEvictionListener = (record: ByteAccountantEvictionRecord) => void;

export interface ByteAccountantOptions {
  readonly maxCanonicalActiveCompiledBytes?: number;
  readonly maxCanonicalStandbyCompiledBytes?: number;
  readonly maxGrayResidentCompiledBytes?: number;
  readonly maxStringArenaBytes?: number;
  readonly lruEvictionBatchBytes?: number;
  readonly maxTotalBytes?: number;
  readonly onEviction?: ByteAccountantEvictionListener;
}

export interface ByteAccountantUsage {
  readonly activeCompiled: number;
  readonly standbyCompiled: number;
  readonly grayCompiled: number;
  readonly stringArena: number;
  readonly total: number;
}

export interface ByteAccountantEvictionRecord {
  readonly layer: ByteAccountantLayer;
  readonly id: string;
  readonly bytes: number;
  readonly reason: 'lru-capacity' | 'explicit-gc';
}

export interface ByteAccountantGcResult {
  readonly freedBytes: number;
  readonly releasedIds: ReadonlyArray<{ layer: ByteAccountantLayer; id: string; bytes: number }>;
  readonly totalBytes: number;
}

export interface ByteAccountantEntryView {
  readonly layer: ByteAccountantLayer;
  readonly id: string;
  readonly bytes: number;
  readonly markedForGc: boolean;
  readonly lastTouchSeq: number;
}

export class ByteAccountantError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ByteAccountantError';
    this.code = code;
  }
}

interface AccountEntry {
  bytes: number;
  seq: number;
  markedForGc: boolean;
}

const EVICTABLE_LAYERS: readonly ByteAccountantLayer[] = ['grayCompiled', 'standbyCompiled'];

function isEvictableLayer(layer: ByteAccountantLayer): boolean {
  return layer === 'grayCompiled' || layer === 'standbyCompiled';
}

export class ByteAccountant {
  readonly limits: {
    readonly activeCompiled: number;
    readonly standbyCompiled: number;
    readonly grayCompiled: number;
    readonly stringArena: number;
    readonly total: number;
    readonly lruEvictionBatchBytes: number;
  };
  private readonly entries: Record<ByteAccountantLayer, Map<string, AccountEntry>> = {
    activeCompiled: new Map(),
    standbyCompiled: new Map(),
    grayCompiled: new Map(),
    stringArena: new Map(),
  };
  private readonly usageBytes: Record<ByteAccountantLayer, number> = {
    activeCompiled: 0,
    standbyCompiled: 0,
    grayCompiled: 0,
    stringArena: 0,
  };
  private seqCounter = 0;
  private evictionHistory: ByteAccountantEvictionRecord[] = [];
  private readonly evictionListeners: Set<ByteAccountantEvictionListener> = new Set();

  constructor(options: ByteAccountantOptions = {}) {
    const active = options.maxCanonicalActiveCompiledBytes ?? LEXICON_ACTIVE_COMPILED_BUDGET_BYTES;
    const standby = options.maxCanonicalStandbyCompiledBytes ?? LEXICON_STANDBY_COMPILED_BUDGET_BYTES;
    const gray = options.maxGrayResidentCompiledBytes ?? LEXICON_GRAY_COMPILED_BUDGET_BYTES;
    const strings = options.maxStringArenaBytes ?? LEXICON_STRING_ARENA_BUDGET_BYTES;
    const batch = options.lruEvictionBatchBytes ?? LEXICON_LRU_EVICTION_BATCH_BYTES;
    const total = options.maxTotalBytes ?? LEXICON_TOTAL_BUDGET_BYTES;
    for (const [label, value] of [
      ['active', active], ['standby', standby], ['gray', gray], ['stringArena', strings], ['batch', batch], ['total', total],
    ] as Array<[string, number]>) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new ByteAccountantError('BYTE_ACCOUNTANT_INVALID_LIMIT', `${label} limit must be positive safe integer`);
      }
    }
    if (active + standby + gray + strings > total) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_LIMITS_EXCEED_TOTAL', 'sum of layer limits exceeds maxTotalBytes');
    }
    this.limits = Object.freeze({
      activeCompiled: active,
      standbyCompiled: standby,
      grayCompiled: gray,
      stringArena: strings,
      total,
      lruEvictionBatchBytes: batch,
    });
    if (typeof options.onEviction === 'function') this.evictionListeners.add(options.onEviction);
  }

  addEvictionListener(listener: ByteAccountantEvictionListener): () => void {
    this.evictionListeners.add(listener);
    return () => { this.evictionListeners.delete(listener); };
  }

  // Backwards-compatible single-listener setter (replaces all existing listeners).
  setEvictionListener(listener: ByteAccountantEvictionListener | null): void {
    this.evictionListeners.clear();
    if (typeof listener === 'function') this.evictionListeners.add(listener);
  }

  private emitEviction(record: ByteAccountantEvictionRecord): void {
    for (const listener of [...this.evictionListeners]) {
      try { listener(record); } catch { /* eviction listeners must never break accounting */ }
    }
  }

  private layerLimit(layer: ByteAccountantLayer): number {
    switch (layer) {
      case 'activeCompiled': return this.limits.activeCompiled;
      case 'standbyCompiled': return this.limits.standbyCompiled;
      case 'grayCompiled': return this.limits.grayCompiled;
      case 'stringArena': return this.limits.stringArena;
    }
  }

  get totalBytes(): number {
    return this.usageBytes.activeCompiled + this.usageBytes.standbyCompiled
      + this.usageBytes.grayCompiled + this.usageBytes.stringArena;
  }

  get residentBytes(): number {
    return this.totalBytes;
  }

  getUsage(): ByteAccountantUsage {
    return {
      activeCompiled: this.usageBytes.activeCompiled,
      standbyCompiled: this.usageBytes.standbyCompiled,
      grayCompiled: this.usageBytes.grayCompiled,
      stringArena: this.usageBytes.stringArena,
      total: this.totalBytes,
    };
  }

  usage(layer: ByteAccountantLayer): number {
    return this.usageBytes[layer];
  }

  entryCount(layer?: ByteAccountantLayer): number {
    if (layer) return this.entries[layer].size;
    return this.entries.activeCompiled.size + this.entries.standbyCompiled.size
      + this.entries.grayCompiled.size + this.entries.stringArena.size;
  }

  listEntries(layer?: ByteAccountantLayer): ByteAccountantEntryView[] {
    const layers: ByteAccountantLayer[] = layer
      ? [layer]
      : ['activeCompiled', 'standbyCompiled', 'grayCompiled', 'stringArena'];
    const out: ByteAccountantEntryView[] = [];
    for (const l of layers) {
      for (const [id, entry] of this.entries[l].entries()) {
        out.push({ layer: l, id, bytes: entry.bytes, markedForGc: entry.markedForGc, lastTouchSeq: entry.seq });
      }
    }
    return out;
  }

  getEvictionHistory(): readonly ByteAccountantEvictionRecord[] {
    return this.evictionHistory.slice();
  }

  clearEvictionHistory(): void {
    this.evictionHistory = [];
  }

  // Fail-closed preflight for non-evictable layers (activeCompiled / stringArena):
  // never evicts, never mutates existing active entries, throws on layer or 32 MiB total overflow.
  preflightNonEvictable(layer: ByteAccountantLayer, bytes: number): true {
    if (isEvictableLayer(layer)) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_LAYER_IS_EVICTABLE', `${layer} is evictable; preflightNonEvictable only applies to active/string layers`);
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_INVALID_BYTES', `bytes must be non-negative safe integer, got ${String(bytes)}`);
    }
    if (this.usageBytes[layer] + bytes > this.layerLimit(layer)) {
      throw new ByteAccountantError(
        'NON_EVICTABLE_PREFLIGHT_REJECTED',
        `BYTE_ACCOUNTANT_LAYER_BUDGET_EXCEEDED:${layer} used=${this.usageBytes[layer]} add=${bytes} limit=${this.layerLimit(layer)}`,
      );
    }
    if (this.totalBytes + bytes > this.limits.total) {
      throw new ByteAccountantError(
        'NON_EVICTABLE_PREFLIGHT_REJECTED',
        `BYTE_ACCOUNTANT_TOTAL_BUDGET_EXCEEDED: total=${this.totalBytes} add=${bytes} limit=${this.limits.total}`,
      );
    }
    return true;
  }

  canPreflightNonEvictable(layer: ByteAccountantLayer, bytes: number): boolean {
    try {
      this.preflightNonEvictable(layer, bytes);
      return true;
    } catch {
      return false;
    }
  }

  private layerIsOverLimit(layer: ByteAccountantLayer): boolean {
    return this.usageBytes[layer] > this.layerLimit(layer);
  }

  private totalIsOverLimit(): boolean {
    return this.totalBytes > this.limits.total;
  }

  private evictOneOldestFromLayer(layer: ByteAccountantLayer, reason: ByteAccountantEvictionRecord['reason']): number {
    const map = this.entries[layer];
    let oldestId: string | null = null;
    let oldestSeq = Number.POSITIVE_INFINITY;
    for (const [id, entry] of map.entries()) {
      if (entry.seq < oldestSeq) {
        oldestSeq = entry.seq;
        oldestId = id;
      }
    }
    if (oldestId === null) return 0;
    const entry = map.get(oldestId)!;
    map.delete(oldestId);
    this.usageBytes[layer] -= entry.bytes;
    const record: ByteAccountantEvictionRecord = { layer, id: oldestId, bytes: entry.bytes, reason };
    this.evictionHistory.push(record);
    this.emitEviction(record);
    return entry.bytes;
  }

  allocate(layer: ByteAccountantLayer, id: string, bytes: number): number {
    if (!Object.prototype.hasOwnProperty.call(this.entries, layer)) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_INVALID_LAYER', `unknown layer ${String(layer)}`);
    }
    if (typeof id !== 'string' || id.length === 0) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_INVALID_ID', 'id must be a non-empty string');
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_INVALID_BYTES', `bytes must be non-negative safe integer, got ${String(bytes)}`);
    }
    if (this.entries[layer].has(id)) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_DUPLICATE_ID', `${layer}:${id} already allocated`);
    }
    if (!isEvictableLayer(layer)) {
      // Non-evictable preflight is strict and fail-closed; no eviction is attempted.
      this.preflightNonEvictable(layer, bytes);
    } else {
      if (bytes > this.layerLimit(layer)) {
        throw new ByteAccountantError(
          'BYTE_ACCOUNTANT_LAYER_BUDGET_EXCEEDED',
          `${layer} single allocation ${bytes} exceeds layer limit ${this.layerLimit(layer)}`,
        );
      }
      // Evict first if needed to make room; never evict active/stringArena.
      const nonEvictableBytes = this.usageBytes.activeCompiled + this.usageBytes.stringArena;
      if (nonEvictableBytes + bytes > this.limits.total) {
        throw new ByteAccountantError(
          'NON_EVICTABLE_PREFLIGHT_REJECTED',
          `BYTE_ACCOUNTANT_TOTAL_BUDGET_EXCEEDED: non-evictable bytes=${nonEvictableBytes} add=${bytes} limit=${this.limits.total}`,
        );
      }
      if (this.usageBytes[layer] + bytes > this.layerLimit(layer) || this.totalBytes + bytes > this.limits.total) {
        // Temporarily account needed eviction by checking prospective usage.
        this.evictUntilFits(layer, bytes);
      }
    }
    this.seqCounter += 1;
    this.entries[layer].set(id, { bytes, seq: this.seqCounter, markedForGc: false });
    this.usageBytes[layer] += bytes;
    return bytes;
  }

  private evictUntilFits(layer: ByteAccountantLayer, addBytes: number): void {
    let guard = 0;
    while ((this.usageBytes[layer] + addBytes > this.layerLimit(layer) || this.totalBytes + addBytes > this.limits.total)
      && guard < 1_000_000) {
      guard += 1;
      // Priority: grayCompiled first, then standbyCompiled (never active/stringArena).
      // Each bounded cycle targets lruEvictionBatchBytes; if still over after a batch, continue with the same priority.
      let progressed = false;
      const needsMore = (): boolean => this.usageBytes[layer] + addBytes > this.layerLimit(layer)
        || this.totalBytes + addBytes > this.limits.total;
      const grayProspective = this.usageBytes.grayCompiled + (layer === 'grayCompiled' ? addBytes : 0);
      const grayNeeds = grayProspective > this.layerLimit('grayCompiled') || (needsMore() && this.entries.grayCompiled.size > 0);
      if (grayNeeds && this.entries.grayCompiled.size > 0) {
        let batchFreed = 0;
        while (this.entries.grayCompiled.size > 0 && (needsMore() || this.usageBytes.grayCompiled + (layer === 'grayCompiled' ? addBytes : 0) > this.layerLimit('grayCompiled'))) {
          const freed = this.evictOneOldestFromLayer('grayCompiled', 'lru-capacity');
          if (freed <= 0) break;
          progressed = true;
          batchFreed += freed;
          if (batchFreed >= this.limits.lruEvictionBatchBytes && !needsMore()) break;
          if (batchFreed >= this.limits.lruEvictionBatchBytes) break;
        }
      }
      if (needsMore()) {
        if (this.entries.standbyCompiled.size > 0) {
          let batchFreed = 0;
          while (this.entries.standbyCompiled.size > 0 && needsMore()) {
            const freed = this.evictOneOldestFromLayer('standbyCompiled', 'lru-capacity');
            if (freed <= 0) break;
            progressed = true;
            batchFreed += freed;
            if (batchFreed >= this.limits.lruEvictionBatchBytes) break;
          }
        }
      }
      if (!progressed) break;
    }
    if (this.usageBytes[layer] + addBytes > this.layerLimit(layer) || this.totalBytes + addBytes > this.limits.total) {
      throw new ByteAccountantError(
        'BYTE_ACCOUNTANT_UNABLE_TO_EVICT',
        `unable to make room for ${layer} add=${addBytes} used=${this.usageBytes[layer]} total=${this.totalBytes}`,
      );
    }
  }

  touch(layerOrId: ByteAccountantLayer | string, maybeId?: string): boolean {
    let layer: ByteAccountantLayer | null = null;
    let id: string;
    if (maybeId === undefined) {
      id = layerOrId;
      for (const l of ['activeCompiled', 'standbyCompiled', 'grayCompiled', 'stringArena'] as ByteAccountantLayer[]) {
        if (this.entries[l].has(id)) { layer = l; break; }
      }
    } else {
      layer = layerOrId as ByteAccountantLayer;
      id = maybeId;
    }
    if (layer === null || !Object.prototype.hasOwnProperty.call(this.entries, layer)) return false;
    const entry = this.entries[layer].get(id);
    if (!entry) return false;
    this.seqCounter += 1;
    entry.seq = this.seqCounter;
    return true;
  }

  free(layer: ByteAccountantLayer, id: string): number {
    const entry = this.entries[layer].get(id);
    if (!entry) return 0;
    this.entries[layer].delete(id);
    this.usageBytes[layer] -= entry.bytes;
    return entry.bytes;
  }

  markForGc(layer: ByteAccountantLayer, id: string): boolean {
    if (!isEvictableLayer(layer)) return false;
    const entry = this.entries[layer].get(id);
    if (!entry) return false;
    entry.markedForGc = true;
    return true;
  }

  // Bounded GC cycle releases ONLY entries explicitly markedForGc in evictable layers.
  // Unmarked objects and active/stringArena are never touched.
  runBoundedGcCycle(): ByteAccountantGcResult {
    const releasedIds: Array<{ layer: ByteAccountantLayer; id: string; bytes: number }> = [];
    let freedBytes = 0;
    for (const layer of EVICTABLE_LAYERS) {
      const map = this.entries[layer];
      for (const [id, entry] of [...map.entries()]) {
        if (!entry.markedForGc) continue;
        map.delete(id);
        this.usageBytes[layer] -= entry.bytes;
        freedBytes += entry.bytes;
        releasedIds.push({ layer, id, bytes: entry.bytes });
        const record: ByteAccountantEvictionRecord = { layer, id, bytes: entry.bytes, reason: 'explicit-gc' };
        this.evictionHistory.push(record);
        this.emitEviction(record);
      }
    }
    return { freedBytes, releasedIds, totalBytes: this.totalBytes };
  }

  // Explicit force-eviction used by lifecycle release paths (never active/stringArena).
  evictLayer(layer: ByteAccountantLayer): number {
    if (!isEvictableLayer(layer)) {
      throw new ByteAccountantError('BYTE_ACCOUNTANT_LAYER_NOT_EVICTABLE', `cannot evict ${layer}`);
    }
    let freed = 0;
    const map = this.entries[layer];
    for (const [id, entry] of [...map.entries()]) {
      map.delete(id);
      this.usageBytes[layer] -= entry.bytes;
      freed += entry.bytes;
      const record: ByteAccountantEvictionRecord = { layer, id, bytes: entry.bytes, reason: 'lru-capacity' };
      this.evictionHistory.push(record);
      this.emitEviction(record);
    }
    return freed;
  }
}

export class GunzipLimitError extends Error {
  readonly code: string;
  constructor(message: string) {
    super(`GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED: ${message}`);
    this.name = 'GunzipLimitError';
    this.code = 'GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED';
  }
}

export interface GunzipBoundedOptions {
  readonly maxUncompressedBytes?: number;
  readonly chunkHighWaterMarkBytes?: number;
}

export type GunzipInput = Uint8Array | AsyncIterable<Uint8Array | Buffer>;

// Streaming gunzip with hard 1 MiB uncompressed limit. Uses node:zlib createGunzip
// (never gunzipSync) with 16 KiB chunks and destroys the stream immediately on overflow.
export function gunzipBounded(input: GunzipInput, options: GunzipBoundedOptions = {}): Promise<Buffer> {
  const maxBytes = options.maxUncompressedBytes ?? GUNZIP_MAX_UNCOMPRESSED_SEGMENT_BYTES;
  const chunkSize = Math.min(
    Math.max(1024, options.chunkHighWaterMarkBytes ?? GUNZIP_CHUNK_HIGH_WATER_MARK_BYTES),
    GUNZIP_CHUNK_HIGH_WATER_MARK_BYTES,
  );
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    return Promise.reject(new GunzipLimitError(`invalid maxUncompressedBytes ${String(maxBytes)}`));
  }
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let total = 0;
    const chunks: Buffer[] = [];
    const stream = createGunzip({ chunkSize });
    const finish = (error: Error | null, result?: Buffer): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(result ?? Buffer.alloc(0));
    };
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { stream.destroy(); } catch { /* ignore destroy failure */ }
        finish(new GunzipLimitError(`uncompressed bytes ${total} exceeded limit ${maxBytes}`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (error: Error) => {
      if (settled) return;
      finish(error);
    });
    stream.on('end', () => {
      if (settled) return;
      finish(null, Buffer.concat(chunks, total));
    });
    const writeInput = async (): Promise<void> => {
      try {
        if (input instanceof Uint8Array) {
          // Write in bounded chunks to avoid materializing a second copy for large compressed inputs.
          const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
          for (let offset = 0; offset < buf.length; offset += chunkSize) {
            if (settled) return;
            const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
            if (!stream.write(slice)) {
              await new Promise<void>((res) => stream.once('drain', () => res()));
            }
          }
          stream.end();
        } else {
          for await (const chunk of input) {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!stream.write(buf)) {
              await new Promise<void>((res) => stream.once('drain', () => res()));
            }
          }
          stream.end();
        }
      } catch (error) {
        if (!settled) {
          try { stream.destroy(); } catch { /* ignore */ }
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      }
    };
    void writeInput();
  });
}

// Explicit alias matching contract wording (streaming createGunzip helper).
export const createBoundedGunzip = gunzipBounded;
