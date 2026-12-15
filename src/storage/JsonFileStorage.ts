// JSONL v2 存储适配器（AB Phase 2）
//
// - 普通 open/read/replay 只读稳定文件快照（内存视图忽略尾部坏行，不截断磁盘）；
// - 写路径 v2 单行 batch（meta/events/puts/tombstones）+ fsync；仅持 LCK-4+verifyOwner
//   的写前可截断尾部；
// - compact 写显式 compact-chunk 段（format mебular-compact/v1）temp+fsync+rename；
// - 每个读方法返回前 ensureFreshView（跨进程 durable read-through）；
// - consistent read 冻结同快照 epoch，end() 用新稳定快照比较 committed epoch。

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import type { Node, Edge, Event, NodeFilter, EdgeFilter, EventFilter } from '../types/index.js';
import {
  MemoryStorage,
  cloneJsonValue,
  metaToObject,
  cloneMetaMap,
  applyOpToMaps,
  applyFilterNodes,
  applyFilterEdges,
  applyFilterEvents,
  type DurableCommitPlan,
  type MemoryStorageOptions,
} from './MemoryStorage.js';
import {
  DurableBatchError,
  MAX_DURABLE_BATCH_BYTES,
  MAX_DURABLE_META_BYTES,
  MAX_PROGRESS_BYTES,
  MAX_PROGRESS_COUNT,
  MAX_REQUEST_MARKERS_BYTES,
  MAX_REQUEST_MARKERS_COUNT,
  MAX_OP_PURGE_FILTERS_BYTES,
  type ConsistentReadView,
  type StorageMetaMap,
} from './StorageAdapter.js';
import { StorageCipher } from '../crypto/StorageCipher.js';
import { ErrorCodes, StorageError } from '../errors.js';
import { StorageWriteCoordinator } from './WritePermit.js';
import type { WritePermit } from './WritePermit.js';
import {
  GENESIS_DIGEST,
  buildBatchRecord,
  buildCompactChunkRecord,
  isLegacyOpShape,
  isV2RecordShape,
  verifyRecordChecksum,
  type CompactChunkRecord,
  type StorageOp,
} from './jsonl-format.js';
import { canonicalJson, sha256Prefixed } from './canonical.js';

export interface JsonFileStorageOptions {
  cipher?: StorageCipher | null;
  coordinator?: StorageWriteCoordinator;
  author?: string;
  deviceId?: string;
  now?: () => number;
  faultHook?: (phase: string, detail?: unknown) => void | Promise<void>;
  /** 兼容旧签名：materializer 不直接暴露，由 EventLog/Mebular 通过 configure 注入。 */
  materializer?: MemoryStorageOptions['materializer'];
}

interface ParsedJsonFile {
  state: {
    nodes: Map<string, Node>;
    edges: Map<string, Edge>;
    events: Event[];
    meta: Map<string, unknown>;
  };
  lastSeq: number;
  lastDigest: string;
  lastEpoch: number;
  prefixDigest: string;
  sawV2: boolean;
  afterCompact: boolean;
  validLength: number;
  hasTail: boolean;
}

interface StableSnapshot {
  exists: boolean;
  buffer: Buffer;
  signature: string;
  size: number;
  validBoundaryKnown?: boolean;
}

function defaultMeta(): Map<string, unknown> {
  return new Map<string, unknown>([
    ['authorCounter', 0],
    ['vectorClock', {}],
    ['storageWriteEpoch', 0],
    ['schema', { formatVersion: 2, engine: 'jsonl', logicalVersion: 1 }],
    ['opPurgeFilters', {}],
  ]);
}

export class JsonFileStorage extends MemoryStorage {
  private readonly filePath: string;
  private readonly cipher: StorageCipher | null;
  private viewLoaded = false;
  private viewSignature: string | null = null;
  private lastSeq = 0;
  private lastEpoch = 0;
  private lastDigest = GENESIS_DIGEST;
  private prefixDigest = GENESIS_DIGEST;
  private sawV2 = false;
  private afterCompact = false;
  private validLength = 0;
  private hasTail = false;

  private constructor(
    filePath: string,
    options: JsonFileStorageOptions,
    coordinator: StorageWriteCoordinator,
  ) {
    super({
      coordinator,
      author: options.author ?? options.deviceId,
      deviceId: options.deviceId,
      materializer: options.materializer,
      now: options.now,
      engine: 'jsonl',
      faultHook: options.faultHook,
    });
    this.filePath = filePath;
    this.cipher = options.cipher ?? null;
  }

  static async open(
    filePath: string,
    options: JsonFileStorageOptions = {},
  ): Promise<JsonFileStorage> {
    const absolute = resolve(filePath);
    // canonical 路径（dir 存在时 realpath 解析符号链接；不存在时使用 resolve）。
    let canonicalDir: string;
    try {
      const { realpath } = await import('node:fs/promises');
      canonicalDir = await realpath(dirname(absolute));
    } catch {
      canonicalDir = dirname(absolute);
    }
    const canonical = resolve(canonicalDir, basename(absolute));
    const coordinator = options.coordinator ?? StorageWriteCoordinator.forStoragePath(canonical, {
      ...(options.now ? { now: options.now } : {}),
    });
    const storage = new JsonFileStorage(absolute, options, coordinator);
    // 只读打开/重放：不创建目录、不创建文件、不截断尾部；缺密钥/错密钥如实报错。
    await storage.ensureFreshViewInternal({ mode: 'read' });
    return storage;
  }

  // ---------- 稳定快照 / 解析 ----------

  private snapshotSignature(exists: boolean, st?: { size: number; mtimeMs: number; ctimeMs: number; ino: number }): string {
    if (!exists || !st) return 'absent';
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
  }

  private async readStableSnapshot(): Promise<StableSnapshot> {
    let handle;
    try {
      handle = await open(this.filePath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { exists: false, buffer: Buffer.alloc(0), signature: 'absent', size: 0 };
      }
      throw error;
    }
    try {
      const st = await handle.stat();
      const size = st.size;
      const buffer = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, size - offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (bytesRead <= 0) break;
        chunk.copy(buffer, offset, 0, bytesRead);
        offset += bytesRead;
      }
      return {
        exists: true,
        buffer: offset === size ? buffer : buffer.subarray(0, offset),
        signature: this.snapshotSignature(true, st),
        size: offset,
      };
    } finally {
      await handle.close();
    }
  }

  private async decodeLine(text: string): Promise<string> {
    if (StorageCipher.isEnvelope(text)) {
      if (!this.cipher) {
        throw new StorageError(
          `存储文件已加密，但未提供静态加密密钥：${this.filePath}`,
          ErrorCodes.STORAGE_KEY_MISSING,
        );
      }
      return this.cipher.decrypt(text);
    }
    if (this.cipher) {
      throw new StorageError(
        `存储文件为明文，但已启用静态加密（明文/密文混合不允许）：${this.filePath}`,
        ErrorCodes.STORAGE_READ_FAILED,
      );
    }
    return text;
  }

  private async encodeLine(plaintext: string): Promise<string> {
    return this.cipher ? this.cipher.encrypt(plaintext) : plaintext;
  }

  private corrupt(message: string, cause?: unknown): never {
    throw new StorageError(
      `${message}：${this.filePath}`,
      ErrorCodes.STORAGE_READ_FAILED,
      cause instanceof Error ? cause : undefined,
    );
  }

  private validateMetaEntriesShape(entries: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(entries)) {
      if (key.startsWith('progress:')) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          this.corrupt(`meta ${key} 损坏`);
        }
        const record = value as Record<string, unknown>;
        if (record.operationId !== key.slice('progress:'.length)
          || typeof record.subOpKey !== 'string'
          || typeof record.index !== 'number'
          || typeof record.payloadHash !== 'string'
          || typeof record.final !== 'boolean'
          || typeof record.updatedAt !== 'number'
          || typeof record.expiresAt !== 'number') {
          this.corrupt(`meta ${key} 字段非法`);
        }
      } else if (key.startsWith('request:')) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          this.corrupt(`meta ${key} 损坏`);
        }
        const record = value as Record<string, unknown>;
        if (record.operationId !== key.slice('request:'.length)
          || typeof record.requestHash !== 'string'
          || typeof record.completedAt !== 'number'
          || typeof record.expiresAt !== 'number') {
          this.corrupt(`meta ${key} 字段非法`);
        }
      } else if (key === 'opPurgeFilters') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          this.corrupt('meta opPurgeFilters 损坏');
        }
      } else if (key === 'vectorClock') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          this.corrupt('meta vectorClock 损坏');
        }
        for (const count of Object.values(value as Record<string, unknown>)) {
          if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
            this.corrupt('meta vectorClock 字段非法');
          }
        }
      } else if (key === 'authorCounter' || key === 'storageWriteEpoch') {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          this.corrupt(`meta ${key} 非法`);
        }
      }
    }
  }

  private validateCombinedMeta(meta: Map<string, unknown>): void {
    const progressCount = [...meta.keys()].filter((k) => k.startsWith('progress:')).length;
    const requestCount = [...meta.keys()].filter((k) => k.startsWith('request:')).length;
    if (progressCount > MAX_PROGRESS_COUNT) this.corrupt('compact meta progress 数量超限');
    if (requestCount > MAX_REQUEST_MARKERS_COUNT) this.corrupt('compact meta request marker 数量超限');
    let progressBytes = 0;
    let requestBytes = 0;
    for (const [key, value] of meta) {
      const bytes = Buffer.byteLength(canonicalJson(value), 'utf8');
      if (key.startsWith('progress:')) progressBytes += bytes;
      else if (key.startsWith('request:')) requestBytes += bytes;
    }
    if (progressBytes > MAX_PROGRESS_BYTES) this.corrupt('compact meta progress 超长');
    if (requestBytes > MAX_REQUEST_MARKERS_BYTES) this.corrupt('compact meta request marker 超长');
    const opPurge = meta.get('opPurgeFilters');
    if (opPurge !== undefined
      && Buffer.byteLength(canonicalJson(opPurge), 'utf8') > MAX_OP_PURGE_FILTERS_BYTES) {
      this.corrupt('compact meta opPurgeFilters 超长');
    }
    const total = Buffer.byteLength(canonicalJson(metaToObject(meta)), 'utf8');
    if (total > MAX_DURABLE_META_BYTES) this.corrupt('compact meta 总量超过 512KiB');
  }

  private applyRecordOps(
    state: { nodes: Map<string, Node>; edges: Map<string, Edge>; events: Event[]; meta: Map<string, unknown> },
    ops: StorageOp[],
  ): void {
    for (const op of ops) {
      if (!op || typeof op !== 'object' || typeof (op as { op?: unknown }).op !== 'string') {
        this.corrupt('op 记录非法');
      }
      applyOpToMaps(state.nodes, state.edges, state.events, state.meta, op);
    }
  }

  private async parseSnapshot(buffer: Buffer): Promise<ParsedJsonFile> {
    const state = {
      nodes: new Map<string, Node>(),
      edges: new Map<string, Edge>(),
      events: [] as Event[],
      meta: defaultMeta(),
    };
    let lastSeq = 0;
    let lastDigest = GENESIS_DIGEST;
    let lastEpoch = 0;
    let prefixDigest = GENESIS_DIGEST;
    let sawV2 = false;
    let afterCompact = false;
    let lastValidEnd = 0;
    let hasTail = false;
    const legacyLines: string[] = [];

    interface Segment { text: string; start: number; end: number; hasNewline: boolean; }
    const segments: Segment[] = [];
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer[i] === 0x0a) {
        const end = i + 1;
        segments.push({ text: buffer.subarray(start, i).toString('utf8'), start, end, hasNewline: true });
        start = end;
      }
    }
    if (start < buffer.length) {
      segments.push({ text: buffer.subarray(start).toString('utf8'), start, end: buffer.length, hasNewline: false });
    }
    const nonEmpty = segments.filter((seg) => seg.text.trim() !== '');
    const lastNonEmpty = nonEmpty.length > 0 ? nonEmpty[nonEmpty.length - 1] : null;

    let compactState: {
      compactId: string;
      chunkCount: number;
      baseEpoch: number;
      newEpoch: number;
      nextIndex: number;
      prev: string;
    } | null = null;

    const tailOrCorrupt = (seg: Segment, message: string, cause?: unknown): 'tail' | never => {
      const isLast = lastNonEmpty === seg;
      const looksCompact = seg.text.includes('compact-chunk');
      if (isLast && !compactState && !looksCompact) {
        hasTail = true;
        return 'tail';
      }
      let lineNumber = 0;
      for (const candidate of segments) {
        if (candidate.text.trim() !== '') lineNumber += 1;
        if (candidate === seg) break;
      }
      this.corrupt(`第 ${lineNumber} 行损坏：${message}`, cause);
    };

    for (const seg of segments) {
      if (seg.text.trim() === '') continue;
      let plaintext: string;
      try {
        plaintext = await this.decodeLine(seg.text);
      } catch (error) {
        if (error instanceof StorageError
          && (error.code === ErrorCodes.STORAGE_KEY_MISSING || error.code === ErrorCodes.STORAGE_DECRYPT_FAILED)) {
          throw error;
        }
        if (error instanceof StorageError && /混合/.test(error.message)) throw error;
        const outcome = tailOrCorrupt(seg, '解密失败');
        if (outcome === 'tail') break;
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(plaintext);
      } catch (error) {
        const outcome = tailOrCorrupt(seg, 'JSON 损坏', error);
        if (outcome === 'tail') break;
        continue;
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const outcome = tailOrCorrupt(seg, '记录必须是对象');
        if (outcome === 'tail') break;
        continue;
      }

      const obj = parsed as Record<string, unknown>;
      if (obj.v === 2 || isV2RecordShape(obj)) {
        if (!isV2RecordShape(obj)) {
          this.corrupt('未知 v2 record kind');
        }
        const record = obj as unknown as Record<string, unknown>;
        const checksumResult = verifyRecordChecksum(record);
        if (!checksumResult.ok) {
          const outcome = tailOrCorrupt(seg, `v2 记录校验失败（${checksumResult.reason}）`);
          if (outcome === 'tail') break;
          continue;
        }
        const ops = record.ops;
        if (!Array.isArray(ops)) this.corrupt('v2 记录 ops 必须是数组');

        if (record.kind === 'compact-chunk') {
          if (sawV2 || compactState) {
            if (compactState && record.compactId && record.compactId !== compactState.compactId) {
              this.corrupt('compactId 不一致');
            }
            if (sawV2) this.corrupt('compact-chunk 出现在 batch/legacy 之后');
          }
          if (legacyLines.length > 0) this.corrupt('compact 文件不得含 legacy 前缀');
          if (record.format !== 'mebular-compact/v1') this.corrupt('compact format 非法');
          if (typeof record.compactId !== 'string' || record.compactId.length === 0) this.corrupt('compactId 非法');
          if (!Number.isInteger(record.chunkCount) || (record.chunkCount as number) < 1) this.corrupt('chunkCount 非法');
          if (!Number.isInteger(record.chunkIndex) || (record.chunkIndex as number) < 1) this.corrupt('chunkIndex 非法');
          if (!Number.isInteger(record.baseEpoch) || (record.baseEpoch as number) < 0) this.corrupt('baseEpoch 非法');
          if (!Number.isInteger(record.newEpoch) || record.newEpoch !== (record.baseEpoch as number) + 1) {
            this.corrupt('newEpoch 必须等于 baseEpoch+1');
          }
          if (!Number.isInteger(record.seq) || record.seq !== record.chunkIndex) this.corrupt('compact seq 必须等于 chunkIndex');
          if (typeof record.final !== 'boolean') this.corrupt('compact final 非法');
          if (record.final !== (record.chunkIndex === record.chunkCount)) this.corrupt('compact final 与 chunkIndex 不一致');
          const metaOps = (ops as StorageOp[]).filter((op) => op && typeof op === 'object' && op.op === 'meta');
          const chunkIndex = record.chunkIndex as number;
          const chunkCount = record.chunkCount as number;
          if (chunkCount === 1 && !compactState) {
            if (chunkIndex !== 1) this.corrupt('首 chunkIndex 必须为 1');
            if (record.prev !== GENESIS_DIGEST) this.corrupt('compact 首 prev 必须为 genesis');
            if (record.final !== true) this.corrupt('单 chunk compact 必须 final');
            if (record.epoch !== record.newEpoch) this.corrupt('单 chunk compact epoch 必须为 newEpoch');
            if (metaOps.length !== 1) this.corrupt('compact final chunk 必须有且仅有一个 meta op');
            const metaOp = metaOps[0] as Extract<StorageOp, { op: 'meta' }>;
            if (!metaOp.entries || typeof metaOp.entries !== 'object' || Array.isArray(metaOp.entries)) {
              this.corrupt('compact meta entries 非法');
            }
            const entries = metaOp.entries as Record<string, unknown>;
            for (const requiredKey of ['authorCounter', 'vectorClock', 'storageWriteEpoch', 'schema', 'opPurgeFilters']) {
              if (!(requiredKey in entries)) this.corrupt(`compact final meta 缺少键 ${requiredKey}`);
            }
            if (entries.storageWriteEpoch !== record.newEpoch) this.corrupt('compact meta storageWriteEpoch 不一致');
            this.validateMetaEntriesShape(entries);
            this.applyRecordOps(state, ops as StorageOp[]);
            this.validateCombinedMeta(state.meta);
            sawV2 = true;
            afterCompact = true;
            lastSeq = 1;
            lastDigest = record.checksum as string;
            lastEpoch = record.newEpoch as number;
            prefixDigest = GENESIS_DIGEST;
            lastValidEnd = seg.end;
            continue;
          }
          if (!compactState) {
            // 多 chunk 首块
            if (chunkIndex !== 1) this.corrupt('compact 首 chunkIndex 必须为 1');
            if (record.seq !== 1) this.corrupt('compact 首 seq 必须为 1');
            if (record.prev !== GENESIS_DIGEST) this.corrupt('compact 首 prev 必须为 genesis');
            if (record.final) this.corrupt('首块不得 final（多 chunk）');
            if (record.epoch !== record.baseEpoch) this.corrupt('中间 chunk epoch 必须为 baseEpoch');
            if (metaOps.length !== 0) this.corrupt('中间 chunk 不得含 meta op');
            this.applyRecordOps(state, ops as StorageOp[]);
            compactState = {
              compactId: record.compactId as string,
              chunkCount,
              baseEpoch: record.baseEpoch as number,
              newEpoch: record.newEpoch as number,
              nextIndex: 2,
              prev: record.checksum as string,
            };
            lastValidEnd = seg.end;
            continue;
          }
          if (record.compactId !== compactState.compactId) this.corrupt('compactId 不一致');
          if (chunkIndex !== compactState.nextIndex) this.corrupt('compact chunkIndex 不连续');
          if (record.prev !== compactState.prev) this.corrupt('compact prev 链断裂');
          if (record.baseEpoch !== compactState.baseEpoch || record.newEpoch !== compactState.newEpoch) {
            this.corrupt('compact baseEpoch/newEpoch 不一致');
          }
          if (chunkIndex !== compactState.chunkCount) {
            if (record.epoch !== compactState.baseEpoch) this.corrupt('中间 chunk epoch 必须为 baseEpoch');
            if (metaOps.length !== 0) this.corrupt('中间 chunk 不得含 meta op');
            if (record.final) this.corrupt('非末 chunk 不得 final');
            this.applyRecordOps(state, ops as StorageOp[]);
            compactState.nextIndex += 1;
            compactState.prev = record.checksum as string;
            lastValidEnd = seg.end;
            continue;
          }
          // 末 chunk
          if (!record.final) this.corrupt('末 chunk 必须 final');
          if (record.epoch !== compactState.newEpoch) this.corrupt('末 chunk epoch 必须为 newEpoch');
          if (metaOps.length !== 1) this.corrupt('compact final chunk 必须有且仅有一个 meta op');
          const metaOp = metaOps[0] as Extract<StorageOp, { op: 'meta' }>;
          if (!metaOp.entries || typeof metaOp.entries !== 'object' || Array.isArray(metaOp.entries)) {
            this.corrupt('compact meta entries 非法');
          }
          const entries = metaOp.entries as Record<string, unknown>;
          for (const requiredKey of ['authorCounter', 'vectorClock', 'storageWriteEpoch', 'schema', 'opPurgeFilters']) {
            if (!(requiredKey in entries)) this.corrupt(`compact final meta 缺少键 ${requiredKey}`);
          }
          if (entries.storageWriteEpoch !== compactState.newEpoch) this.corrupt('compact meta storageWriteEpoch 不一致');
          this.validateMetaEntriesShape(entries);
          this.applyRecordOps(state, ops as StorageOp[]);
          this.validateCombinedMeta(state.meta);
          const completedCount = compactState.chunkCount;
          sawV2 = true;
          afterCompact = true;
          lastSeq = completedCount;
          lastDigest = record.checksum as string;
          lastEpoch = compactState.newEpoch;
          prefixDigest = GENESIS_DIGEST;
          compactState = null;
          lastValidEnd = seg.end;
          continue;
        }

        // 普通 v2 batch
        if (compactState) this.corrupt('compact 段未完整即出现 batch');
        if (afterCompact) {
          // 允许正常 append
        }
        if (typeof record.seq !== 'number' || !Number.isInteger(record.seq)) this.corrupt('batch seq 非法');
        if (typeof record.epoch !== 'number' || !Number.isInteger(record.epoch)) this.corrupt('batch epoch 非法');
        if (typeof record.prev !== 'string') this.corrupt('batch prev 非法');
        const metaOps = (ops as StorageOp[]).filter((op) => op && typeof op === 'object' && op.op === 'meta');
        if (metaOps.length !== 1) this.corrupt('batch 必须有且仅有一个 meta op');
        const metaOp = metaOps[0] as Extract<StorageOp, { op: 'meta' }>;
        if (!metaOp.entries || typeof metaOp.entries !== 'object' || Array.isArray(metaOp.entries)) {
          this.corrupt('batch meta entries 非法');
        }
        const entries = metaOp.entries as Record<string, unknown>;
        this.validateMetaEntriesShape(entries);
        if (!sawV2) {
          const expectedPrefix = legacyLines.length > 0
            ? sha256Prefixed(legacyLines.join('\n'))
            : GENESIS_DIGEST;
          if (record.seq !== 1) this.corrupt('首个 v2 batch seq 必须为 1');
          if (record.epoch !== 1) this.corrupt('首个 v2 batch epoch 必须为 1');
          if (record.prev !== expectedPrefix) this.corrupt('首个 v2 batch prev 必须为 legacy/genesis prefixDigest');
          if (entries.storageWriteEpoch !== 1) this.corrupt('首个 v2 batch meta storageWriteEpoch 必须为 1');
          prefixDigest = expectedPrefix;
          this.applyRecordOps(state, ops as StorageOp[]);
          sawV2 = true;
          afterCompact = false;
          lastSeq = 1;
          lastDigest = record.checksum as string;
          lastEpoch = 1;
          lastValidEnd = seg.end;
          continue;
        }
        if (record.seq !== lastSeq + 1) this.corrupt('batch seq 不连续');
        if (record.prev !== lastDigest) this.corrupt('batch prev 链断裂');
        if (record.epoch !== lastEpoch + 1) this.corrupt('batch epoch 不连续');
        if (entries.storageWriteEpoch !== record.epoch) this.corrupt('batch meta storageWriteEpoch 与 epoch 不一致');
        this.applyRecordOps(state, ops as StorageOp[]);
        lastSeq = record.seq as number;
        lastDigest = record.checksum as string;
        lastEpoch = record.epoch as number;
        lastValidEnd = seg.end;
        continue;
      }

      // legacy 行（无 v:2）
      if (sawV2 || compactState || afterCompact) {
        this.corrupt('legacy 行出现在 v2/compact 记录之后');
      }
      if (!isLegacyOpShape(obj)) {
        const outcome = tailOrCorrupt(seg, 'legacy 行 op 非法');
        if (outcome === 'tail') break;
        continue;
      }
      applyOpToMaps(state.nodes, state.edges, state.events, state.meta, obj);
      legacyLines.push(plaintext);
      lastValidEnd = seg.end;
    }

    if (compactState) this.corrupt('compact 段不完整（缺少后续 chunk）');

    if (legacyLines.length > 0) {
      prefixDigest = sha256Prefixed(legacyLines.join('\n'));
      if (!sawV2) {
        lastSeq = 0;
        lastDigest = prefixDigest;
        lastEpoch = 0;
      }
    }
    return {
      state,
      lastSeq,
      lastDigest,
      lastEpoch,
      prefixDigest,
      sawV2,
      afterCompact,
      validLength: lastValidEnd,
      hasTail,
    };
  }

  private installParsed(parsed: ParsedJsonFile, signature: string, snapshotLength: number): void {
    this.state = parsed.state;
    this.loadedEpoch = parsed.lastEpoch;
    this.lastSeq = parsed.lastSeq;
    this.lastEpoch = parsed.lastEpoch;
    this.lastDigest = parsed.lastDigest;
    this.prefixDigest = parsed.prefixDigest;
    this.sawV2 = parsed.sawV2;
    this.afterCompact = parsed.afterCompact;
    this.validLength = parsed.hasTail ? parsed.validLength : snapshotLength;
    this.hasTail = parsed.hasTail;
    this.viewSignature = signature;
    this.viewLoaded = true;
  }

  private async currentStatSignature(): Promise<{ exists: boolean; signature: string }> {
    try {
      const st = await stat(this.filePath);
      return { exists: true, signature: this.snapshotSignature(true, st) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { exists: false, signature: 'absent' };
      }
      throw error;
    }
  }

  protected override async ensureFreshViewInternal(options?: { mode?: 'exclusive' | 'read' }): Promise<void> {
    void options;
    this.assertOpenForView();
    // 快速路径：stat 签名一致说明 durable 文件未变，避免每次读都重读整文件。
    const statSig = await this.currentStatSignature();
    if (this.viewLoaded && this.viewSignature === statSig.signature) {
      return;
    }
    const snapshot = await this.readStableSnapshot();
    if (this.viewLoaded && this.viewSignature === snapshot.signature && snapshot.exists) {
      return;
    }
    if (!snapshot.exists && this.viewLoaded && this.viewSignature === 'absent') {
      return;
    }
    if (!snapshot.exists) {
      const parsed = await this.parseSnapshot(Buffer.alloc(0));
      this.installParsed(parsed, snapshot.signature, 0);
      return;
    }
    const parsed = await this.parseSnapshot(snapshot.buffer);
    // 尾部被忽略时 validLength 为最后有效字节边界（不修改磁盘）
    this.installParsed(parsed, snapshot.signature, snapshot.buffer.length);
  }

  private assertOpenForView(): void {
    if (this.closed) throw new StorageError('Storage closed', ErrorCodes.STORAGE_CLOSED);
  }

  protected override async durableCommittedEpoch(): Promise<number> {
    const statSig = await this.currentStatSignature();
    if (this.viewLoaded && this.viewSignature === statSig.signature) {
      return this.loadedEpoch;
    }
    const snapshot = await this.readStableSnapshot();
    if (!snapshot.exists) return 0;
    const parsed = await this.parseSnapshot(snapshot.buffer);
    return parsed.lastEpoch;
  }

  // ---------- durable commit ----------

  protected override async persistDurableCommit(plan: DurableCommitPlan): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    await chmod(dir, 0o700).catch(() => undefined);
    // 尾部修复唯一归属：仅在持 LCK-4 + verifyOwner 的 write 路径执行。
    if (this.hasTail) {
      try {
        const handle = await open(this.filePath, 'r+');
        try {
          await handle.truncate(this.validLength);
          await handle.sync();
        } finally {
          await handle.close();
        }
        this.hasTail = false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        this.hasTail = false;
      }
    }
    const seq = this.lastSeq + 1;
    const prev = this.lastDigest;
    const record = buildBatchRecord({ seq, epoch: plan.epoch, prev, ops: plan.ops });
    if (record.byteLength > MAX_DURABLE_BATCH_BYTES) {
      throw new DurableBatchError('DURABLE_BATCH_TOO_LARGE', 'JSON batch 超过 1MiB', {
        code: 'DURABLE_BATCH_TOO_LARGE',
        maxBytes: MAX_DURABLE_BATCH_BYTES,
        bytes: record.byteLength,
      });
    }
    const plaintext = canonicalJson(record as unknown as Record<string, unknown>);
    const line = await this.encodeLine(plaintext);
    const buffer = Buffer.from(`${line}\n`, 'utf8');
    await this.faultHook?.('json-append', { seq, epoch: plan.epoch, bytes: buffer.length });
    const handle = await open(this.filePath, 'a', 0o600);
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
        if (bytesWritten <= 0) {
          throw new StorageError('JSONL 写入不完整', ErrorCodes.STORAGE_WRITE_FAILED);
        }
        offset += bytesWritten;
      }
      await this.faultHook?.('json-fsync', { seq, epoch: plan.epoch });
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(this.filePath, 0o600).catch(() => undefined);
    const previousValid = this.validLength;
    this.lastSeq = seq;
    this.lastDigest = record.checksum;
    this.lastEpoch = plan.epoch;
    this.loadedEpoch = plan.epoch;
    this.sawV2 = true;
    this.afterCompact = false;
    this.prefixDigest = GENESIS_DIGEST;
    this.hasTail = false;
    this.validLength = (this.hasTail ? this.validLength : previousValid) + buffer.length;
    try {
      const st = await stat(this.filePath);
      this.viewSignature = this.snapshotSignature(true, st);
    } catch {
      this.viewSignature = null;
    }
    this.viewLoaded = true;
  }

  // ---------- consistent read ----------

  override async beginConsistentRead(): Promise<ConsistentReadView> {
    this.assertOpenForView();
    const snapshot = await this.readStableSnapshot();
    const parsed = snapshot.exists
      ? await this.parseSnapshot(snapshot.buffer)
      : await this.parseSnapshot(Buffer.alloc(0));
    const frozenEpoch = parsed.lastEpoch;
    const frozen = parsed.state;
    const frozenMeta = cloneJsonValue(metaToObject(frozen.meta)) as StorageMetaMap;
    return {
      frozenEpoch,
      async getNode(id: string) {
        return frozen.nodes.get(id) ?? null;
      },
      async listNodes(filter?: NodeFilter) {
        return applyFilterNodes([...frozen.nodes.values()], filter);
      },
      async getEdge(id: string) {
        return frozen.edges.get(id) ?? null;
      },
      async listEdges(filter?: EdgeFilter) {
        return applyFilterEdges([...frozen.edges.values()], filter);
      },
      async getEvent(id: string) {
        return frozen.events.find((e) => e.id === id) ?? null;
      },
      async listEvents(filter?: EventFilter) {
        return applyFilterEvents(frozen.events, filter);
      },
      async getStorageMeta() {
        return cloneJsonValue(frozenMeta) as StorageMetaMap;
      },
      end: async () => {
        const current = await this.durableCommittedEpoch();
        return { epoch: current, consistent: frozenEpoch === current };
      },
    };
  }

  private filterNodes(nodes: Node[], filter?: NodeFilter): Node[] {
    return applyFilterNodes(nodes, filter);
  }

  private filterEdges(edges: Edge[], filter?: EdgeFilter): Edge[] {
    return applyFilterEdges(edges, filter);
  }

  private filterEvents(events: Event[], filter?: EventFilter): Event[] {
    return applyFilterEvents(events, filter);
  }

  // ---------- boot / compact ----------

  override async migrateSchema(permit: WritePermit): Promise<void> {
    this.assertOpenForView();
    this.coordinator.assertWriteLocked(permit);
    // JSON 初始化 meta 默认在内存视图中提供；空/legacy 文件无需强制写盘。
  }

  override async compact(permit: WritePermit): Promise<void> {
    this.assertOpenForView();
    await this.coordinator.runAuthorizedTransaction(permit, async (txn) => {
      await this.ensureFreshViewInternal({ mode: 'read' });
      const now = this.nowFn();
      const cleanedMeta = cloneMetaMap(this.state.meta);
      this.cleanupExpiredMeta(cleanedMeta, now);
      const baseEpoch = this.loadedEpoch;
      const newEpoch = baseEpoch + 1;
      const entries: Record<string, unknown> = {};
      for (const [key, value] of cleanedMeta) entries[key] = value;
      if (!entries.schema) entries.schema = { formatVersion: 2, engine: 'jsonl', logicalVersion: 1 };
      if (entries.opPurgeFilters === undefined) entries.opPurgeFilters = {};
      if (entries.vectorClock === undefined) entries.vectorClock = {};
      if (entries.authorCounter === undefined) entries.authorCounter = 0;
      entries.storageWriteEpoch = newEpoch;
      // 清理后的 meta 完整快照必须在 512KiB 内
      const metaBytes = Buffer.byteLength(canonicalJson(entries), 'utf8');
      if (metaBytes > MAX_DURABLE_META_BYTES) {
        throw new DurableBatchError('COMPACT_META_TOO_LARGE', `compact meta 超过 512KiB（${metaBytes}）`, {
          bytes: metaBytes,
          limit: MAX_DURABLE_META_BYTES,
        });
      }
      // 校验 progress/request/opPurgeFilters 分项上限
      const progressEntries = Object.keys(entries).filter((k) => k.startsWith('progress:'));
      const requestEntries = Object.keys(entries).filter((k) => k.startsWith('request:'));
      if (progressEntries.length > MAX_PROGRESS_COUNT
        || progressEntries.reduce((sum, k) => sum + Buffer.byteLength(canonicalJson(entries[k]), 'utf8'), 0) > MAX_PROGRESS_BYTES) {
        throw new DurableBatchError('COMPACT_META_TOO_LARGE', 'compact progress meta 超限', {});
      }
      if (requestEntries.length > MAX_REQUEST_MARKERS_COUNT
        || requestEntries.reduce((sum, k) => sum + Buffer.byteLength(canonicalJson(entries[k]), 'utf8'), 0) > MAX_REQUEST_MARKERS_BYTES) {
        throw new DurableBatchError('COMPACT_META_TOO_LARGE', 'compact request marker meta 超限', {});
      }
      if (Buffer.byteLength(canonicalJson(entries.opPurgeFilters), 'utf8') > MAX_OP_PURGE_FILTERS_BYTES) {
        throw new DurableBatchError('COMPACT_META_TOO_LARGE', 'compact opPurgeFilters 超限', {});
      }
      const dataOps: StorageOp[] = [];
      for (const node of this.state.nodes.values()) dataOps.push({ op: 'putNode', value: node });
      for (const edge of this.state.edges.values()) dataOps.push({ op: 'putEdge', value: edge });
      for (const event of this.state.events) dataOps.push({ op: 'putEvent', value: event });
      const metaOp: StorageOp = { op: 'meta', entries };

      const compactId = `cmp_${randomUUID()}`;
      const chunks: StorageOp[][] = [];
      let current: StorageOp[] = [];
      const maxDataChunkBytes = Math.floor(MAX_DURABLE_BATCH_BYTES * 0.8);
      const chunkFits = (ops: StorageOp[]): boolean => {
        const test = buildCompactChunkRecord({
          compactId,
          chunkIndex: 1,
          chunkCount: 1,
          final: false,
          baseEpoch,
          newEpoch,
          seq: 1,
          epoch: baseEpoch,
          prev: GENESIS_DIGEST,
          ops,
        });
        return test.byteLength <= maxDataChunkBytes;
      };
      for (const op of dataOps) {
        const candidate = [...current, op];
        if (current.length > 0 && (!chunkFits(candidate) || current.length >= 500)) {
          chunks.push(current);
          current = [op];
        } else {
          current = candidate;
        }
      }
      if (current.length > 0 || chunks.length === 0) chunks.push(current);
      const lastIndex = chunks.length - 1;
      const withMeta = [...chunks[lastIndex]!, metaOp];
      const lastTest = buildCompactChunkRecord({
        compactId,
        chunkIndex: chunks.length,
        chunkCount: chunks.length,
        final: true,
        baseEpoch,
        newEpoch,
        seq: chunks.length,
        epoch: newEpoch,
        prev: GENESIS_DIGEST,
        ops: withMeta,
      });
      if (lastTest.byteLength <= MAX_DURABLE_BATCH_BYTES) {
        chunks[lastIndex] = withMeta;
      } else {
        const metaOnly = buildCompactChunkRecord({
          compactId,
          chunkIndex: chunks.length + 1,
          chunkCount: chunks.length + 1,
          final: true,
          baseEpoch,
          newEpoch,
          seq: chunks.length + 1,
          epoch: newEpoch,
          prev: GENESIS_DIGEST,
          ops: [metaOp],
        });
        if (metaOnly.byteLength > MAX_DURABLE_BATCH_BYTES) {
          throw new DurableBatchError('COMPACT_META_TOO_LARGE', 'compact final meta chunk 超过 1MiB', {
            bytes: metaOnly.byteLength,
          });
        }
        chunks.push([metaOp]);
      }

      const chunkCount = chunks.length;
      const records: CompactChunkRecord[] = [];
      let prev = GENESIS_DIGEST;
      for (let i = 0; i < chunks.length; i += 1) {
        const chunkIndex = i + 1;
        const final = i === chunks.length - 1;
        const record = buildCompactChunkRecord({
          compactId,
          chunkIndex,
          chunkCount,
          final,
          baseEpoch,
          newEpoch,
          seq: chunkIndex,
          epoch: final ? newEpoch : baseEpoch,
          prev,
          ops: chunks[i]!,
        });
        if (record.byteLength > MAX_DURABLE_BATCH_BYTES) {
          if (final) {
            throw new DurableBatchError('COMPACT_META_TOO_LARGE', 'compact final chunk 超过 1MiB', {
              bytes: record.byteLength,
            });
          }
          throw new DurableBatchError('COMPACT_META_TOO_LARGE', 'compact chunk 超过 1MiB', {
            bytes: record.byteLength,
          });
        }
        records.push(record);
        prev = record.checksum;
      }

      const dir = dirname(this.filePath);
      await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      const tmp = `${this.filePath}.compact-${randomUUID()}.tmp`;
      await txn.commit(async () => {
        this.coordinator.markCommitPhase(permit.session, 'committing');
        let totalBytes = 0;
        try {
          const handle = await open(tmp, 'wx', 0o600);
          try {
            for (const record of records) {
              const plaintext = canonicalJson(record as unknown as Record<string, unknown>);
              const line = await this.encodeLine(plaintext);
              const buffer = Buffer.from(`${line}\n`, 'utf8');
              let offset = 0;
              while (offset < buffer.length) {
                const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
                if (bytesWritten <= 0) throw new StorageError('JSONL compact 写入不完整', ErrorCodes.STORAGE_WRITE_FAILED);
                offset += bytesWritten;
              }
              totalBytes += buffer.length;
              permit.session.renewProgress();
            }
            await handle.sync();
          } finally {
            await handle.close();
          }
          await this.faultHook?.('compact-before-rename', { records: records.length, bytes: totalBytes });
          await chmod(tmp, 0o600).catch(() => undefined);
          await rename(tmp, this.filePath);
          await chmod(this.filePath, 0o600).catch(() => undefined);
          try {
            const dirHandle = await open(dir, 'r');
            try {
              await dirHandle.sync();
            } finally {
              await dirHandle.close();
            }
          } catch {
            // ignore dir fsync unsupported
          }
          // 更新内存视图（数据未变，meta 清 epoch）
          const newMeta = new Map<string, unknown>();
          for (const [key, value] of Object.entries(entries)) newMeta.set(key, value);
          this.state.meta = newMeta;
          this.loadedEpoch = newEpoch;
          this.lastSeq = chunkCount;
          this.lastDigest = records[records.length - 1]!.checksum;
          this.lastEpoch = newEpoch;
          this.prefixDigest = GENESIS_DIGEST;
          this.sawV2 = true;
          this.afterCompact = true;
          this.validLength = totalBytes;
          this.hasTail = false;
          try {
            const st = await stat(this.filePath);
            this.viewSignature = this.snapshotSignature(true, st);
          } catch {
            this.viewSignature = null;
          }
          this.viewLoaded = true;
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw error;
        }
      });
    });
  }
}
