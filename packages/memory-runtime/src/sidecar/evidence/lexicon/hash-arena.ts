// Unified Lexicon U2 control-plane compact index primitives.
// Pure deterministic HashArena (open addressing + linear probing, hard MAX_PROBES=32)
// and UTF-8 StringArena with a 4 MiB budget. Not imported by the parser hot path.

export const HASH_ARENA_MAX_PROBES = 32;
export const HASH_ARENA_LOAD_FACTOR_CAP = 0.7;
export const MAX_PROBES = HASH_ARENA_MAX_PROBES;
export const MAX_LOAD_FACTOR = HASH_ARENA_LOAD_FACTOR_CAP;
export const STRING_ARENA_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
export const HASH_ARENA_MAX_LOAD_FACTOR = HASH_ARENA_LOAD_FACTOR_CAP;
export const STRING_ARENA_HEADER_BYTES = 8;

export class HashArenaError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'HashArenaError';
    this.code = code;
  }
}

export class StringArenaError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'StringArenaError';
    this.code = code;
  }
}

const textEncoder = new TextEncoder();

export function utf8ByteLengthOfString(value: string): number {
  return textEncoder.encode(value).byteLength;
}

// Deterministic 32-bit FNV-1a over UTF-8 bytes mixed with murmur3 avalanche finalizer.
// Stateless (no per-request/random seed).
export function hashString32(value: string): number {
  const bytes = textEncoder.encode(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  hash = murmur3Avalanche(hash >>> 0);
  // Never return 0 for the all-zero hash because hash 0 uses slot empty marker? Slot id 0 is empty;
  // hash 0 itself is a valid 32-bit hash value, keep deterministic mapping.
  return hash >>> 0;
}

export function murmur3Avalanche(value: number): number {
  let h = value >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function isPowerOfTwoInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && (value & (value - 1)) === 0;
}

export interface StringArenaOptions {
  readonly maxBytes?: number;
}

export class StringArena {
  readonly maxBytes: number;
  private readonly offsets: Map<number, string> = new Map();
  private readonly idsByValue: Map<string, number> = new Map();
  private nextId = 1;
  private used = 0;
  private totalInternCalls = 0;

  constructor(optionsOrMaxBytes: StringArenaOptions | number = {}) {
    const maxBytes = typeof optionsOrMaxBytes === 'number'
      ? optionsOrMaxBytes
      : (optionsOrMaxBytes.maxBytes ?? STRING_ARENA_DEFAULT_MAX_BYTES);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new StringArenaError('STRING_ARENA_INVALID_BUDGET', `maxBytes must be a positive safe integer, got ${String(maxBytes)}`);
    }
    this.maxBytes = maxBytes;
  }

  get usedBytes(): number {
    return this.used;
  }

  get byteLength(): number {
    return this.used;
  }

  get count(): number {
    return this.idsByValue.size;
  }

  get internCalls(): number {
    return this.totalInternCalls;
  }

  intern(value: string): number {
    this.totalInternCalls += 1;
    if (typeof value !== 'string') {
      throw new StringArenaError('STRING_ARENA_INVALID_VALUE', 'intern value must be a string');
    }
    const existing = this.idsByValue.get(value);
    if (existing !== undefined) return existing;
    const bytes = utf8ByteLengthOfString(value) + STRING_ARENA_HEADER_BYTES;
    if (this.used + bytes > this.maxBytes) {
      throw new StringArenaError(
        'STRING_ARENA_BUDGET_EXCEEDED',
        `string arena budget exceeded: used=${this.used} add=${bytes} max=${this.maxBytes}`,
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    this.idsByValue.set(value, id);
    this.offsets.set(id, value);
    this.used += bytes;
    return id;
  }

  get(id: number): string | undefined {
    return this.offsets.get(id);
  }

  hasValue(value: string): boolean {
    return this.idsByValue.has(value);
  }

  idOf(value: string): number | undefined {
    return this.idsByValue.get(value);
  }

  reset(): void {
    this.offsets.clear();
    this.idsByValue.clear();
    this.nextId = 1;
    this.used = 0;
    this.totalInternCalls = 0;
  }
}

export interface HashArenaOptions {
  readonly stringArena?: StringArena;
  readonly maxProbes?: number;
}

export class HashArena {
  readonly capacity: number;
  readonly mask: number;
  readonly ids: Uint32Array;
  readonly hashes: Uint32Array;
  readonly stringArena: StringArena;
  readonly maxProbes: number;
  private readonly layerByStringId: Map<number, string> = new Map();
  private sizeValue = 0;
  private maxInsertProbeCount = 0;
  private maxGetProbeCount = 0;
  private lastInsertProbeCount = 0;
  private lastGetProbeCount = 0;
  private insertCountValue = 0;
  private getCountValue = 0;

  constructor(capacity: number, options: HashArenaOptions = {}) {
    if (!isPowerOfTwoInt(capacity)) {
      throw new HashArenaError('HASH_ARENA_INVALID_CAPACITY', `capacity must be a positive power of two, got ${String(capacity)}`);
    }
    const maxProbes = options.maxProbes ?? HASH_ARENA_MAX_PROBES;
    if (!Number.isSafeInteger(maxProbes) || maxProbes < 1 || maxProbes > HASH_ARENA_MAX_PROBES) {
      throw new HashArenaError('HASH_ARENA_INVALID_MAX_PROBES', `maxProbes must be in [1,${HASH_ARENA_MAX_PROBES}]`);
    }
    this.capacity = capacity;
    this.mask = capacity - 1;
    this.ids = new Uint32Array(capacity);
    this.hashes = new Uint32Array(capacity);
    this.stringArena = options.stringArena ?? new StringArena();
    this.maxProbes = maxProbes;
  }

  get size(): number {
    return this.sizeValue;
  }

  get byteLength(): number {
    return this.ids.byteLength + this.hashes.byteLength;
  }

  get maxInsertProbes(): number {
    return this.maxInsertProbeCount;
  }

  get maxGetProbes(): number {
    return this.maxGetProbeCount;
  }

  get lastInsertProbes(): number {
    return this.lastInsertProbeCount;
  }

  get lastGetProbes(): number {
    return this.lastGetProbeCount;
  }

  get insertCount(): number {
    return this.insertCountValue;
  }

  get getCount(): number {
    return this.getCountValue;
  }

  get loadFactor(): number {
    return this.sizeValue / this.capacity;
  }

  private ensureLoadFactorForOneMore(): void {
    const prospective = (this.sizeValue + 1) / this.capacity;
    if (prospective > HASH_ARENA_LOAD_FACTOR_CAP) {
      throw new HashArenaError(
        'HASH_ARENA_LOAD_FACTOR_CAP_EXCEEDED',
        `load factor ${prospective} exceeds hard cap ${HASH_ARENA_LOAD_FACTOR_CAP} (size=${this.sizeValue} capacity=${this.capacity})`,
      );
    }
  }

  bucketIndexOfHash(hash: number): number {
    return (hash >>> 0) & this.mask;
  }

  // Low-level numeric insertion: slot stores string id (must be non-zero) and 32-bit hash.
  // Returns the probe count used. Throws HashArenaError(HASH_ARENA_PROBE_OVERFLOW) after 32 probes.
  insert(id: number, hash: number): number {
    if (!Number.isSafeInteger(id) || id <= 0 || id > 0xffffffff) {
      throw new HashArenaError('HASH_ARENA_INVALID_STRING_ID', `string id must be a positive uint32, got ${String(id)}`);
    }
    if (!Number.isSafeInteger(hash) || hash < 0 || hash > 0xffffffff) {
      throw new HashArenaError('HASH_ARENA_INVALID_HASH', `hash must be a uint32, got ${String(hash)}`);
    }
    this.insertCountValue += 1;
    this.ensureLoadFactorForOneMore();
    const h = hash >>> 0;
    const base = this.bucketIndexOfHash(h);
    for (let probe = 0; probe < this.maxProbes; probe += 1) {
      const slot = (base + probe) & this.mask;
      const existingId = this.ids[slot]!;
      if (existingId === 0) {
        this.ids[slot] = id >>> 0;
        this.hashes[slot] = h;
        this.sizeValue += 1;
        const count = probe + 1;
        this.lastInsertProbeCount = count;
        if (count > this.maxInsertProbeCount) this.maxInsertProbeCount = count;
        return count;
      }
      if (existingId === (id >>> 0) && this.hashes[slot] === h) {
        const count = probe + 1;
        this.lastInsertProbeCount = count;
        if (count > this.maxInsertProbeCount) this.maxInsertProbeCount = count;
        return count;
      }
    }
    throw new HashArenaError(
      'HASH_ARENA_PROBE_OVERFLOW',
      `probe overflow after ${this.maxProbes} probes (base=${base} id=${id})`,
    );
  }

  // Low-level bounded numeric lookup: at most 32 structural probes, fail-closed false.
  get(id: number, hash: number): boolean {
    this.getCountValue += 1;
    if (!Number.isSafeInteger(id) || id <= 0 || id > 0xffffffff) return false;
    if (!Number.isSafeInteger(hash) || hash < 0 || hash > 0xffffffff) return false;
    const h = hash >>> 0;
    const base = this.bucketIndexOfHash(h);
    for (let probe = 0; probe < this.maxProbes; probe += 1) {
      const slot = (base + probe) & this.mask;
      const existingId = this.ids[slot]!;
      if (existingId === 0) {
        const count = probe + 1;
        this.lastGetProbeCount = count;
        if (count > this.maxGetProbeCount) this.maxGetProbeCount = count;
        return false;
      }
      if (existingId === (id >>> 0) && this.hashes[slot] === h) {
        const count = probe + 1;
        this.lastGetProbeCount = count;
        if (count > this.maxGetProbeCount) this.maxGetProbeCount = count;
        return true;
      }
    }
    this.lastGetProbeCount = this.maxProbes;
    if (this.maxProbes > this.maxGetProbeCount) this.maxGetProbeCount = this.maxProbes;
    return false;
  }

  // String-level insertion: interns into StringArena then inserts numeric slot.
  insertString(key: string): number {
    if (typeof key !== 'string') {
      throw new HashArenaError('HASH_ARENA_INVALID_KEY', 'insertString key must be a string');
    }
    const existingId = this.stringArena.idOf(key);
    const hash = hashString32(key);
    if (existingId !== undefined && this.stringArena.get(existingId) === key) {
      // If exact key is already in the arena and present in this hash table, return existing probe path.
      const already = this.lookupHashSlot(existingId, hash, key);
      if (already.found) {
        const count = already.probes;
        this.lastInsertProbeCount = count;
        if (count > this.maxInsertProbeCount) this.maxInsertProbeCount = count;
        this.insertCountValue += 1;
        return count;
      }
    }
    const id = this.stringArena.intern(key);
    const count = this.insert(id, hash);
    this.layerByStringId.set(id, key);
    return count;
  }

  private lookupHashSlot(id: number, hash: number, key: string): { found: boolean; probes: number } {
    const h = hash >>> 0;
    const base = this.bucketIndexOfHash(h);
    for (let probe = 0; probe < this.maxProbes; probe += 1) {
      const slot = (base + probe) & this.mask;
      const existingId = this.ids[slot]!;
      if (existingId === 0) return { found: false, probes: probe + 1 };
      if (existingId === id && this.hashes[slot] === h) {
        const stored = this.stringArena.get(existingId) ?? this.layerByStringId.get(existingId);
        if (stored === key) return { found: true, probes: probe + 1 };
      }
    }
    return { found: false, probes: this.maxProbes };
  }

  // String-level lookup: at most 32 probes, verifies stored key on hash match (zero false positives).
  lookupString(key: string): number | undefined {
    this.getCountValue += 1;
    if (typeof key !== 'string') return undefined;
    const h = hashString32(key);
    const base = this.bucketIndexOfHash(h);
    for (let probe = 0; probe < this.maxProbes; probe += 1) {
      const slot = (base + probe) & this.mask;
      const existingId = this.ids[slot]!;
      if (existingId === 0) {
        const count = probe + 1;
        this.lastGetProbeCount = count;
        if (count > this.maxGetProbeCount) this.maxGetProbeCount = count;
        return undefined;
      }
      if (this.hashes[slot] === h) {
        const stored = this.stringArena.get(existingId);
        if (stored === key) {
          const count = probe + 1;
          this.lastGetProbeCount = count;
          if (count > this.maxGetProbeCount) this.maxGetProbeCount = count;
          return existingId;
        }
      }
    }
    this.lastGetProbeCount = this.maxProbes;
    if (this.maxProbes > this.maxGetProbeCount) this.maxGetProbeCount = this.maxProbes;
    return undefined;
  }

  getString(key: string): boolean {
    return this.lookupString(key) !== undefined;
  }

  hasString(key: string): boolean {
    return this.getString(key);
  }
}
