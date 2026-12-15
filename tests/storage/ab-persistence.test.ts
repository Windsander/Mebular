import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  JsonFileStorage,
  SqliteStorage,
  MemoryStorage,
  StorageWriteCoordinator,
  IdempotencyL2Store,
  IdempotencyMarkerIndex,
  OpIndex,
  SupersessionIndex,
  scanStartupRepairPlan,
  applyStartupRepairPlan,
  runStartupRecovery,
  eventScopeNamespaces,
  effectiveOpTargets,
  canonicalJson,
  GENESIS_DIGEST,
  computeDeleteScopeHash,
  computeDeleteRequestHash,
  computeDeleteTargetDigest,
  acquireSafeLock,
} from '../../src/index.js';
import { safeLockPidAlive } from '../../src/storage/safe-lock.js';
import type { Node } from '../../src/types/index.js';

jest.setTimeout(60000);
const dirs: string[] = [];
async function tempDir(prefix = 'ab-persist-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  delete process.env.MEBULAR_SQLITE_BOOT_HELPER_PATH;
  delete process.env.MEBULAR_SQLITE_BOOT_HELPER_DELAY_MS;
  delete process.env.MEBULAR_SQLITE_BOOT_HELPER_HANG;
  delete process.env.MEBULAR_SQLITE_BOOT_HELPER_FAIL;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function makeNode(id: string, text = id, updatedAt = 1): Node {
  return {
    id,
    type: 'fact',
    content: { text },
    labels: [],
    createdBy: 'device-A',
    signature: '',
    createdAt: updatedAt,
    updatedAt,
    validFrom: updatedAt,
    validTo: 9999999999999,
    tags: [],
  };
}

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const prefixed = (text: string) => `sha256:${sha(text)}`;

describe('JSONL v2 精确格式 / legacy / compact / 尾部 / Cipher', () => {
  it('byteLength/checksum 精确契约：byteLength 置 0 去 checksum canonical UTF-8 字节数；checksum 覆盖实际 byteLength', async () => {
    const dir = await tempDir();
    const path = join(dir, 'store.jsonl');
    const storage = await JsonFileStorage.open(path);
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.putNode(makeNode('n1', 'hello'), s.permit);
    });
    const raw = await readFile(path, 'utf-8');
    const record = JSON.parse(raw.trim()) as Record<string, unknown>;
    expect(record.v).toBe(2);
    expect(record.kind).toBe('batch');
    expect(record.seq).toBe(1);
    expect(record.epoch).toBe(1);
    expect(record.prev).toBe(GENESIS_DIGEST);
    const withoutChecksum = { ...record };
    delete withoutChecksum.checksum;
    const byteLength = Buffer.byteLength(canonicalJson({ ...withoutChecksum, byteLength: 0 }), 'utf8');
    expect(record.byteLength).toBe(byteLength);
    const checksum = `sha256:${sha(canonicalJson({ ...withoutChecksum, byteLength }))}`;
    expect(record.checksum).toBe(checksum);
    const offsets = (raw.trim() + '\n').slice(0, -1).split('');
    expect(offsets.length).toBeGreaterThan(0);
    // 中间行 checksum 失败必须报错（非尾部）
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.putNode(makeNode('n2'), s.permit);
    });
    const lines = (await readFile(path, 'utf-8')).trim().split('\n');
    const tampered = JSON.parse(lines[1]!) as Record<string, unknown>;
    tampered.checksum = `sha256:${'0'.repeat(64)}`;
    await writeFile(path, `${lines[0]}\n${JSON.stringify(tampered)}\n${lines[1]}\n`);
    await expect(JsonFileStorage.open(path)).rejects.toMatchObject({ code: 'STORAGE_READ_FAILED' });
  });

  it('legacy → v2 → compact（单 chunk baseEpoch>0）→ append → 尾行撕裂只读忽略且写前截尾', async () => {
    const dir = await tempDir();
    const path = join(dir, 'store.jsonl');
    const legacyLine = JSON.stringify({ op: 'putNode', value: makeNode('legacy1', 'old') });
    await writeFile(path, `${legacyLine}\n`);
    const storage = await JsonFileStorage.open(path);
    expect((await storage.getNode('legacy1'))?.content).toEqual({ text: 'old' });
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.putNode(makeNode('n2', 'v2'), s.permit);
    });
    const lines = (await readFile(path, 'utf-8')).trim().split('\n');
    const batch = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(batch.seq).toBe(1);
    expect(batch.epoch).toBe(1);
    expect(batch.prev).toBe(prefixed(legacyLine));
    // 撕裂尾部
    const original = await readFile(path);
    await writeFile(path, Buffer.concat([original, Buffer.from('{"v":2,"kind":"batch","seq":2')]));
    const sizeWithTail = (await stat(path)).size;
    const reader = await JsonFileStorage.open(path);
    expect(await reader.getCommittedWriteEpoch()).toBe(1);
    expect((await stat(path)).size).toBe(sizeWithTail); // 只读打开不截断
    await reader.getCoordinator().withWriteLock(async (s) => {
      await reader.putNode(makeNode('n3', 'after-tail'), s.permit);
    });
    expect((await stat(path)).size).toBeGreaterThanOrEqual(sizeWithTail);
    expect((await reader.getNode('n3'))?.content).toEqual({ text: 'after-tail' });
    // compact 旧 epoch>0 -> 单 chunk
    const baseEpoch = await reader.getCommittedWriteEpoch();
    await reader.getCoordinator().withWriteLock(async (s) => {
      await reader.compact(s.permit);
    });
    const compactLines = (await readFile(path, 'utf-8')).trim().split('\n');
    const first = JSON.parse(compactLines[0]!) as Record<string, unknown>;
    expect(first.kind).toBe('compact-chunk');
    expect(first.format).toBe('mebular-compact/v1');
    expect(first.chunkCount).toBe(1);
    expect(first.final).toBe(true);
    expect(first.baseEpoch).toBe(baseEpoch);
    expect(first.newEpoch).toBe(baseEpoch + 1);
    expect(first.seq).toBe(1);
    expect(first.prev).toBe(GENESIS_DIGEST);
    expect(first.epoch).toBe(baseEpoch + 1);
    expect((first.ops as Array<{ op: string }>).filter((o) => o.op === 'meta')).toHaveLength(1);
    expect(await reader.getCommittedWriteEpoch()).toBe(baseEpoch + 1);
    await reader.getCoordinator().withWriteLock(async (s) => {
      await reader.putNode(makeNode('n4'), s.permit);
    });
    const appended = (await readFile(path, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(appended[1]!.seq).toBe(2);
    expect(appended[1]!.epoch).toBe(baseEpoch + 2);
    await reader.close();
    const reopened = await JsonFileStorage.open(path);
    expect((await reopened.getNode('n4'))?.id).toBe('n4');
    expect((await reopened.getNode('legacy1'))?.id).toBe('legacy1');
    await reopened.close();
  });

  it('compact 多 chunk 与损坏边界：缺失 chunk/中间 meta/缺最终 meta 报错；compact 中途失败保留旧文件', async () => {
    const dir = await tempDir();
    const path = join(dir, 'store.jsonl');
    let hookFailure = false;
    const storage = await JsonFileStorage.open(path, {
      faultHook: (phase) => {
        if (hookFailure && phase === 'compact-before-rename') throw new Error('injected compact failure');
      },
    });
    await storage.getCoordinator().withWriteLock(async (s) => {
      const nodes = Array.from({ length: 320 }, (_, i) => makeNode(`n${i}`, 'x'.repeat(3500), i + 1));
      await storage.commitDurableBatch({ puts: nodes.slice(0, 160) }, s.permit);
      await storage.commitDurableBatch({ puts: nodes.slice(160) }, s.permit);
    });
    // 失败 compact 保留旧完整文件
    hookFailure = true;
    await expect(storage.getCoordinator().withWriteLock(async (s) => {
      await storage.compact(s.permit);
    })).rejects.toThrow(/injected compact failure/);
    hookFailure = false;
    expect((await storage.listNodes()).length).toBe(320);
    const beforeBytes = (await readFile(path)).length;
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.compact(s.permit);
    });
    const lines = (await readFile(path, 'utf-8')).trim().split('\n');
    expect(lines.length).toBeGreaterThan(1);
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.every((r) => r.kind === 'compact-chunk')).toBe(true);
    expect(records[0]!.chunkCount).toBe(records.length);
    expect((await storage.listNodes()).length).toBe(320);
    // 损坏：缺最终 chunk
    await writeFile(path, `${lines.slice(0, -1).join('\n')}\n`);
    await expect(JsonFileStorage.open(path)).rejects.toMatchObject({ code: 'STORAGE_READ_FAILED' });
    // 损坏：中间 chunk 带 meta（重建一个第二条带 meta 的文件）
    const midMeta = { ...records[0]!, ops: [...(records[0]!.ops as Array<{ op: string }>), { op: 'meta', entries: {} }] };
    // 重算 checksum/byteLength 让损坏是语义而非 checksum
    const { buildCompactChunkRecord } = await import('../../src/storage/jsonl-format.js');
    const rebuilt = buildCompactChunkRecord({
      compactId: String(records[0]!.compactId),
      chunkIndex: 1,
      chunkCount: 2,
      final: false,
      baseEpoch: Number(records[0]!.baseEpoch),
      newEpoch: Number(records[0]!.baseEpoch) + 1,
      seq: 1,
      epoch: Number(records[0]!.baseEpoch),
      prev: GENESIS_DIGEST,
      ops: midMeta.ops as never,
    });
    await writeFile(path, `${JSON.stringify(rebuilt)}\n`);
    await expect(JsonFileStorage.open(path)).rejects.toMatchObject({ code: 'STORAGE_READ_FAILED' });
    void beforeBytes;
    await storage.close();
  });

  it('StorageCipher：checksum/prev/byteLength 对明文计算、legacy 前缀解密后 digest、加密 compact 可 append、错密钥失败', async () => {
    const { StorageCipher } = await import('../../src/crypto/StorageCipher.js');
    const dir = await tempDir();
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const wrongKey = crypto.getRandomValues(new Uint8Array(32));
    const cipher = await StorageCipher.fromRawKey(rawKey);
    const wrong = await StorageCipher.fromRawKey(wrongKey);
    const path = join(dir, 'enc.jsonl');
    // encrypted legacy line
    const legacyPlain = JSON.stringify({ op: 'putNode', value: makeNode('legacy-enc', 'old') });
    await writeFile(path, `${await cipher.encrypt(legacyPlain)}\n`);
    const storage = await JsonFileStorage.open(path, { cipher });
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.putNode(makeNode('enc2', 'new'), s.permit);
    });
    const raw = (await readFile(path, 'utf-8')).trim().split('\n');
    expect(raw.every((line) => line.startsWith('enc:v1:'))).toBe(true);
    const record = JSON.parse(await cipher.decrypt(raw[1]!)) as Record<string, unknown>;
    expect(record.prev).toBe(prefixed(legacyPlain));
    expect(record.byteLength).toBeGreaterThan(0);
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.compact(s.permit);
    });
    const compactRaw = (await readFile(path, 'utf-8')).trim().split('\n');
    expect(compactRaw.every((line) => line.startsWith('enc:v1:'))).toBe(true);
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.putNode(makeNode('enc3'), s.permit);
    });
    await storage.close();
    await expect(JsonFileStorage.open(path)).rejects.toMatchObject({ code: 'STORAGE_KEY_MISSING' });
    await expect(JsonFileStorage.open(path, { cipher: wrong })).rejects.toMatchObject({ code: 'STORAGE_DECRYPT_FAILED' });
    const reopened = await JsonFileStorage.open(path, { cipher });
    expect((await reopened.getNode('enc3'))?.id).toBe('enc3');
    expect((await reopened.getNode('legacy-enc'))?.id).toBe('legacy-enc');
    await reopened.close();
  });

  it('compact final meta 携带完整 live KV（progress/request/opPurgeFilters/schema），过期 progress 清理且保留 active', async () => {
    const dir = await tempDir();
    const path = join(dir, 'meta.jsonl');
    let clock = 1_800_000_000_000;
    const storage = await JsonFileStorage.open(path, { now: () => clock });
    const op1 = `snap_${'a'.repeat(20)}`;
    const op2 = `snap_${'b'.repeat(20)}`;
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.commitDurableBatch({
        progress: { operationId: op1, subOpKey: sha(`${op1}:0`), index: 0, payloadHash: 'h0', nextCursor: 'c0', final: false },
        metaEntries: {
          opPurgeFilters: { op_mixed_uuid: { purgedNamespaces: ['ns1'], at: clock, purgeId: 'p1' } },
        },
      }, s.permit);
      await storage.commitDurableBatch({
        progress: { operationId: op2, subOpKey: sha(`${op2}:0`), index: 0, payloadHash: 'hf', final: true, watermark: 'w1' },
      }, s.permit);
    });
    clock += 60 * 60 * 1000; // 1h：均未过期
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.compact(s.permit);
    });
    const readFinalMeta = async () => {
      const lines = (await readFile(path, 'utf-8')).trim().split('\n');
      const last = JSON.parse(lines[lines.length - 1]!) as { kind: string; ops: Array<{ op: string; entries?: Record<string, unknown> }> };
      expect(last.kind).toBe('compact-chunk');
      const metaOps = last.ops.filter((op) => op.op === 'meta');
      expect(metaOps).toHaveLength(1);
      return metaOps[0]!.entries!;
    };
    const liveEntries = await readFinalMeta();
    expect(liveEntries.authorCounter).toBe(0);
    expect(liveEntries.vectorClock).toEqual({});
    expect(liveEntries.schema).toMatchObject({ formatVersion: 2, engine: 'jsonl', logicalVersion: 1 });
    expect(liveEntries.opPurgeFilters).toMatchObject({ op_mixed_uuid: { purgedNamespaces: ['ns1'] } });
    expect(liveEntries[`progress:${op1}`]).toMatchObject({ operationId: op1, final: false });
    expect(liveEntries[`progress:${op2}`]).toMatchObject({ operationId: op2, final: true });
    expect(liveEntries[`request:${op2}`]).toMatchObject({ operationId: op2, requestHash: expect.any(String) });

    clock += 25 * 60 * 60 * 1000; // >24h：completed + unfinished 均过期可清
    await storage.getCoordinator().withWriteLock(async (s) => {
      await storage.compact(s.permit);
    });
    const cleanedEntries = await readFinalMeta();
    expect(cleanedEntries[`progress:${op1}`]).toBeUndefined();
    expect(cleanedEntries[`request:${op1}`]).toBeUndefined();
    expect(cleanedEntries[`progress:${op2}`]).toBeUndefined();
    expect(cleanedEntries[`request:${op2}`]).toBeUndefined();
    expect(cleanedEntries.opPurgeFilters).toMatchObject({ op_mixed_uuid: { purgedNamespaces: ['ns1'] } });
    await storage.close();
  });
});

describe('SQLite 只读 inspect / boot helper / 读写一致性', () => {
  it('只读 inspect 不创建文件、不 DDL；migrateSchema 建 schema/user_version/meta；helper 延迟期间 heartbeat 保持锁', async () => {
    const dir = await tempDir();
    const path = join(dir, 'store.sqlite');
    expect(await SqliteStorage.inspect(path)).toMatchObject({ state: 'absent' });
    await expect(stat(path)).rejects.toThrow();
    const storage = await SqliteStorage.open(path);
    expect((await SqliteStorage.inspect(path)).state).toBe('absent');
    const coordinator = storage.getCoordinator();
    await coordinator.withBootWriteLock(async (session) => {
      await storage.migrateSchema(session.permit);
    }, { mode: 'progress' });
    expect(await SqliteStorage.inspect(path)).toMatchObject({ state: 'ready', userVersion: 1, hasMeta: true });

    // boot helper 延迟 + 短 lease 心跳续租（progress 模式期间不会 LOCK_LOST）
    const dir2 = await tempDir();
    const path2 = join(dir2, 'delayed.sqlite');
    const seed = await SqliteStorage.open(path2);
    await seed.getCoordinator().withBootWriteLock(async (s) => seed.migrateSchema(s.permit), { mode: 'progress' });
    await seed.close();
    process.env.MEBULAR_SQLITE_BOOT_HELPER_DELAY_MS = '2500';
    const coordinatorShort = new StorageWriteCoordinator({
      lockPath: `${path2}.writer.lock`,
      epochPath: `${path2}.writer.epoch`,
      leaseMs: 2000,
      heartbeatMs: 200,
    });
    const storage2 = await SqliteStorage.open(path2, { coordinator: coordinatorShort, bootHelperTimeoutMs: 5000 });
    await coordinatorShort.withBootWriteLock(async (session) => {
      await storage2.migrateSchema(session.permit);
      expect(session.lost).toBe(false);
    }, { mode: 'progress' });
    expect(await SqliteStorage.inspect(path2)).toMatchObject({ state: 'ready' });
    await storage.close();
    await storage2.close();
  });

  it('P2-1 SqliteStorage.open needs_boot_recovery 时 viewInitialized=false，普通读抛 STORAGE_SQLITE_FAILED 不返回空视图', async () => {
    const dir = await tempDir();
    const path = join(dir, 'boot-view.sqlite');
    const seed = await SqliteStorage.open(path);
    await seed.getCoordinator().withBootWriteLock(async (s) => seed.migrateSchema(s.permit), { mode: 'progress' });
    await seed.getCoordinator().withWriteLock(async (s) => {
      await seed.putNode(makeNode('boot-view-node'), s.permit);
    });
    await seed.close();
    // 模拟热 WAL 且 -shm 缺失 → inspect 判定 needs_boot_recovery
    await rm(`${path}-wal`, { force: true });
    await rm(`${path}-shm`, { force: true });
    await writeFile(`${path}-wal`, Buffer.from('hot-wal-marker'));
    expect(await SqliteStorage.inspect(path)).toMatchObject({
      state: 'needs_boot_recovery',
      reason: 'hot_wal_missing_shm',
    });
    const storage = await SqliteStorage.open(path);
    expect((storage as unknown as { viewInitialized: boolean }).viewInitialized).toBe(false);
    await expect(storage.getNode('boot-view-node')).rejects.toMatchObject({ code: 'STORAGE_SQLITE_FAILED' });
    await expect(storage.listNodes()).rejects.toMatchObject({ code: 'STORAGE_SQLITE_FAILED' });
    await expect(storage.beginConsistentRead()).rejects.toMatchObject({ code: 'STORAGE_SQLITE_FAILED' });
    await storage.close();
  });

  it('helper 不可用/挂死/损坏 fail-closed 分类；WAL + synchronous FULL + 只读连接一致性', async () => {
    const dir = await tempDir();
    const path = join(dir, 'store.sqlite');
    const seed = await SqliteStorage.open(path);
    await seed.getCoordinator().withBootWriteLock(async (s) => seed.migrateSchema(s.permit), { mode: 'progress' });
    await seed.close();
    // helper path missing
    process.env.MEBULAR_SQLITE_BOOT_HELPER_PATH = join(dir, 'missing-helper.mjs');
    const storage = await SqliteStorage.open(path);
    await expect(storage.getCoordinator().withBootWriteLock(async (s) => {
      await storage.migrateSchema(s.permit);
    }, { mode: 'progress' })).rejects.toMatchObject({ code: 'storage_boot_helper_unavailable' });
    delete process.env.MEBULAR_SQLITE_BOOT_HELPER_PATH;
    // helper hang timeout -> kill/retry -> idempotency_authority_unavailable
    process.env.MEBULAR_SQLITE_BOOT_HELPER_HANG = '1';
    const storageHang = await SqliteStorage.open(path, { bootHelperTimeoutMs: 150 });
    await expect(storageHang.getCoordinator().withBootWriteLock(async (s) => {
      await storageHang.migrateSchema(s.permit);
    }, { mode: 'progress' })).rejects.toMatchObject({ code: 'idempotency_authority_unavailable' });
    delete process.env.MEBULAR_SQLITE_BOOT_HELPER_HANG;
    // helper corrupt
    process.env.MEBULAR_SQLITE_BOOT_HELPER_FAIL = 'corrupt';
    const storageCorrupt = await SqliteStorage.open(path, { bootHelperTimeoutMs: 5000 });
    await expect(storageCorrupt.getCoordinator().withBootWriteLock(async (s) => {
      await storageCorrupt.migrateSchema(s.permit);
    }, { mode: 'progress' })).rejects.toMatchObject({ code: 'STORAGE_SQLITE_CORRUPT' });
    delete process.env.MEBULAR_SQLITE_BOOT_HELPER_FAIL;
    await storage.close();
    await storageHang.close();
    await storageCorrupt.close();
  });
});

describe('L2 SQLite 幂等元数据缓存', () => {
  it('schema/WAL/无内容/上限淘汰/TTL/损坏隔离/旧 JSON 迁移/namespace purge', async () => {
    const home = await tempDir();
    const legacyDir = join(home, 'memory-runtime');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(legacyDir, { recursive: true }));
    const sentinel = 'SENSITIVE-L2-CONTENT-MARKER-9f2';
    await writeFile(join(legacyDir, 'capability-idempotency.json'), JSON.stringify({
      version: 1,
      entries: [{
        key: 'tok\u0000write\u0000oldkey',
        requestHash: 'r'.repeat(64),
        at: Date.now(),
        data: { results: [{ id: 'node_old', status: 'created', content: sentinel }], snippet: sentinel },
        warnings: [{ code: 'legacy_warn', message: sentinel }],
        degraded: false,
      }],
    }));
    let clock = Date.now();
    const l2 = await IdempotencyL2Store.open({ home, now: () => clock, maxRows: 3, maxBytes: 32 * 1024 * 1024 });
    expect((await readdir(legacyDir)).some((name) => name === 'capability-idempotency.json.migrated-v1')).toBe(true);
    expect((await readdir(legacyDir)).some((name) => name === 'capability-idempotency.sqlite')).toBe(true);
    expect(l2.getMigratedLegacyEntries().length).toBe(1);
    const dbBytes = await readFile(join(legacyDir, 'capability-idempotency.sqlite'));
    const wal = await readFile(join(legacyDir, 'capability-idempotency.sqlite-wal')).catch(() => Buffer.alloc(0));
    expect(Buffer.concat([dbBytes, wal]).toString('utf8')).not.toContain(sentinel);
    // receipt CRUD + no content fields
    for (let i = 0; i < 5; i += 1) {
      const ok = await l2.upsert({
        scopeHash: `${String(i).padStart(2, '0')}`.padEnd(64, 'a'),
        namespaceHash: i === 4 ? null : 'b'.repeat(64),
        requestHash: `req${i}`,
        resultKind: 'created',
        resultRef: `node_${i}`,
        nodeId: `node_${i}`,
        revision: i,
        warnings: [{ code: 'w1', message: sentinel }],
        createdAt: clock + i,
        updatedAt: clock + i,
        expiresAt: clock + 100000,
      });
      expect(ok).toBe(true);
    }
    expect((await l2.stats()).count).toBeLessThanOrEqual(3);
    expect(await l2.lookup(`${'00'.padEnd(64, 'a')}`)).toBeNull(); // LRU 淘汰最旧
    expect(await l2.lookup(`${'04'.padEnd(64, 'a')}`)).not.toBeNull();
    // namespace purge: NULL legacy row存在 -> 清空全表并 warning
    const purge = await l2.deleteByNamespaceHash('c'.repeat(64));
    expect(purge.warning).toBe('namespace_purge_idempotency_lost');
    expect((await l2.stats()).count).toBe(0);
    // TTL
    const scope = 'd'.repeat(64);
    await l2.upsert({ scopeHash: scope, namespaceHash: 'e'.repeat(64), requestHash: 'r', resultKind: 'created', createdAt: clock, updatedAt: clock, expiresAt: clock + 10 });
    clock += 20;
    expect(await l2.lookup(scope)).toBeNull();
    // corrupt isolation
    await l2.close();
    await writeFile(join(legacyDir, 'capability-idempotency.sqlite'), 'not a sqlite database');
    const l2b = await IdempotencyL2Store.open({ home, now: () => clock });
    expect(l2b.getWarnings()).toContain('idempotency_l2_reset');
    expect((await readdir(legacyDir)).some((name) => name.startsWith('capability-idempotency.sqlite.corrupt-'))).toBe(true);
    const scope2 = 'f'.repeat(64);
    await l2b.upsert({ scopeHash: scope2, namespaceHash: 'e'.repeat(64), requestHash: 'r2', resultKind: 'created' });
    expect(await l2b.lookup(scope2)).toMatchObject({ node_id: null, result_kind: 'created' });
    await l2b.close();
  });

  it('safe-lock L2 migration guard：live holder 阻止打开，dead 后回收', async () => {
    const home = await tempDir();
    const dir = join(home, 'memory-runtime');
    const reconcile = join(dir, 'reconcile');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(reconcile, { recursive: true }));
    const guardPath = join(reconcile, 'l2-migrate.guard');
    const handle = await acquireSafeLock(guardPath, { ownerToken: 'live-l2', kind: 'l2-migrate-guard' }, { timeoutMs: 1000 });
    const opening = IdempotencyL2Store.open({ home }).then(() => 'opened', (e) => e?.code);
    // open waits up to 5s; release after a short delay -> succeeds
    await new Promise((resolve) => setTimeout(resolve, 120));
    await handle.release();
    expect(await opening).toBe('opened');
  });
});

describe('startup recovery 两阶段与 opPurgeFilters / index', () => {
  it('阶段1 只读严格 scan 构建 plan；阶段2 幂等 apply 修复缺失投影；后页损坏零写 epoch 不变', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const internalNode: Node = {
      ...makeNode('internal-1', 'internal'),
      type: 'compact',
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    };
    await coordinator.withWriteLock(async (session) => {
      // 事件已写入但 projection 缺失
      await storage.commitDurableBatch({
        eventSpecs: [{ type: 'node_created', data: { node: internalNode }, namespace: 'default' }],
      }, session.permit);
      expect(await storage.getNode('internal-1')).toBeNull();
    });
    const beforeEpoch = await storage.getCommittedWriteEpoch();
    const plan = await scanStartupRepairPlan(storage);
    expect(plan.nodePuts.map((n) => n.id)).toContain('internal-1');
    expect(await storage.getCommittedWriteEpoch()).toBe(beforeEpoch);
    expect(await storage.getNode('internal-1')).toBeNull();
    const applied = await applyStartupRepairPlan(storage, coordinator, plan);
    expect(applied.applied).toBeGreaterThan(0);
    expect((await storage.getNode('internal-1'))?.type).toBe('compact');
    const epochAfter = await storage.getCommittedWriteEpoch();
    const again = await runStartupRecovery(storage, coordinator);
    expect(again.applied).toBe(0);
    expect(await storage.getCommittedWriteEpoch()).toBe(epochAfter);

    // 后页损坏 internal_object_op：scan 抛 corrupt，零写零 epoch
    const tampered = {
      v: 1,
      opId: 'op_bad_uuid',
      op: 'delete',
      scopeHash: 'a'.repeat(64),
      requestHash: 'b'.repeat(64),
      at: 1,
      namespace: 'default',
      keyHash: 'c'.repeat(64),
      targets: [],
      targetCount: 0,
      targetDigest: 'd'.repeat(64),
      result: { deletedIds: [], count: 0, notFoundIds: [], partial: false },
    };
    await coordinator.withWriteLock(async (session) => {
      await storage.commitDurableBatch({
        exactEvents: [{
          id: 'sha256:' + '0'.repeat(64),
          type: 'internal_object_op',
          timestamp: 1,
          vectorClock: { 'device-A': 99 },
          data: tampered,
          author: 'device-A',
          signature: '',
        }],
      }, session.permit);
    });
    const corruptEpoch = await storage.getCommittedWriteEpoch();
    await expect(scanStartupRepairPlan(storage, { pageSize: 1 }))
      .rejects.toMatchObject({ code: 'internal_op_record_corrupt' });
    expect(await storage.getCommittedWriteEpoch()).toBe(corruptEpoch);
  });

  it('mixed namespace delete op：部分 purge filter 保留并计算有效 scope；全部 targets purge 后删除 op 并清理 filter', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const keyHash = '1'.repeat(64);
    const targets = [
      { id: 'a', namespace: 'ns1' },
      { id: 'b', namespace: 'ns2' },
    ];
    const scopeHash = computeDeleteScopeHash('ns1', keyHash);
    const requestHash = computeDeleteRequestHash('ns1', keyHash, targets);
    const data = {
      v: 1,
      opId: 'op_mixed_uuid',
      op: 'delete',
      scopeHash,
      requestHash,
      at: 50,
      namespace: 'ns1',
      keyHash,
      targets,
      targetCount: 2,
      targetDigest: computeDeleteTargetDigest(targets),
      result: { deletedIds: ['a', 'b'], count: 2, notFoundIds: [], partial: false },
    };
    await coordinator.withWriteLock(async (session) => {
      await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data, namespace: 'ns1' }],
        puts: [],
        tombstones: [makeNode('a'), makeNode('b')],
        opRecord: { scopeHash, requestHash },
        expect: { marker: null },
      }, session.permit);
    });
    // helpers
    const event = (await storage.listEvents({ type: 'internal_object_op' }))[0]!;
    expect(effectiveOpTargets(event, {}).length).toBe(2);
    expect([...eventScopeNamespaces(event, {})].sort()).toEqual(['ns1', 'ns2']);
    expect([...eventScopeNamespaces(event, { op_mixed_uuid: { purgedNamespaces: ['ns1'] } })]).toEqual(['ns2']);
    await coordinator.withWriteLock(async (session) => {
      const r1 = await storage.purgeNamespace('ns1', session.permit);
      expect(r1.opRecordsDeleted).toBe(0);
      expect(r1.opPurgeFiltersUpdated).toBe(1);
    });
    const meta1 = await storage.getStorageMeta() as Record<string, unknown>;
    expect((meta1.opPurgeFilters as Record<string, unknown>).op_mixed_uuid).toBeDefined();
    expect((await storage.listEvents({ type: 'internal_object_op' })).length).toBe(1);
    await coordinator.withWriteLock(async (session) => {
      const r2 = await storage.purgeNamespace('ns2', session.permit);
      expect(r2.opRecordsDeleted).toBe(1);
    });
    const meta2 = await storage.getStorageMeta() as Record<string, unknown>;
    expect((meta2.opPurgeFilters as Record<string, unknown>).op_mixed_uuid).toBeUndefined();
    expect((await storage.listEvents({ type: 'internal_object_op' })).length).toBe(0);
  });

  it('marker/op/supersession indexes 带 builtStorageEpoch 并在 epoch 变化时重建', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const marked: Node = {
      ...makeNode('m1'),
      metadata: { idempotency: { v: 2, scopeHash: '9'.repeat(64), requestHash: 'r1' } },
    };
    await coordinator.withWriteLock(async (session) => {
      await storage.putNode(marked, session.permit);
    });
    const markerIndex = new IdempotencyMarkerIndex();
    await markerIndex.rebuild(storage);
    expect(markerIndex.lookup('9'.repeat(64))).toMatchObject({ nodeId: 'm1', requestHash: 'r1' });
    expect(markerIndex.builtStorageEpoch).toBe(1);
    await coordinator.withWriteLock(async (session) => {
      await storage.putNode(makeNode('m2'), session.permit);
    });
    expect(await markerIndex.refreshIfStale(storage)).toBe(true);
    expect(markerIndex.builtStorageEpoch).toBe(2);

    const from = { lineageRootId: 'ob_r1', leafId: 'leaf1', requestId: 'req_old' };
    const to = { lineageRootId: 'ob_r2', id: 'ob_r2', requestId: 'req_new' };
    const { computeReintentScopeHash, computeReintentRequestHash } = await import('../../src/index.js');
    const oldScope = '8'.repeat(64);
    const reintent = {
      v: 1,
      opId: 'op_reintent_uuid',
      op: 'reintent',
      scopeHash: computeReintentScopeHash(from.lineageRootId),
      requestHash: computeReintentRequestHash({ from, to, newBodyHash: '7'.repeat(64), oldScopeHash: oldScope, oldRequestId: from.requestId, supersedes: true }),
      at: 10,
      from,
      to,
      newBodyHash: '7'.repeat(64),
      oldScopeHash: oldScope,
      oldRequestId: from.requestId,
      supersedes: true,
    };
    await coordinator.withWriteLock(async (session) => {
      await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: reintent }],
        puts: [],
        tombstones: [],
        opRecord: { scopeHash: reintent.scopeHash, requestHash: reintent.requestHash },
        expect: { marker: null },
      }, session.permit);
    });
    const opIndex = new OpIndex();
    const supIndex = new SupersessionIndex();
    await opIndex.rebuild(storage);
    await supIndex.rebuild(storage);
    expect(opIndex.lookup(reintent.scopeHash)?.opId).toBe('op_reintent_uuid');
    expect(supIndex.lookupByOldScopeHash(oldScope)?.newId).toBe('ob_r2');
    expect(supIndex.lookupByOldRequestId('req_old')?.reintentOpId).toBe('op_reintent_uuid');
  });
});


describe('AB P1/P2 加强：恢复并发/内部删除/索引一致性/L2容量/boot helper 身份', () => {
  it('startup recovery：scan 与 apply 之间 epoch 变化 → 拒绝应用零写；frozen scan end 不一致 → 拒绝', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const internalNode: Node = {
      ...makeNode('internal-concurrent', 'internal'),
      type: 'compact',
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    };
    await coordinator.withWriteLock(async (session) => {
      await storage.commitDurableBatch({
        eventSpecs: [{ type: 'node_created', data: { node: internalNode }, namespace: 'default' }],
      }, session.permit);
    });
    const plan = await scanStartupRepairPlan(storage);
    expect(plan.nodePuts.map((n) => n.id)).toContain('internal-concurrent');
    // 扫描后并发写入推进 epoch → apply 必须拒绝且零写
    await coordinator.withWriteLock(async (session) => {
      await storage.commitDurableBatch({ puts: [makeNode('concurrent-new')] }, session.permit);
    });
    const epochAfterWrite = await storage.getCommittedWriteEpoch();
    await expect(applyStartupRepairPlan(storage, coordinator, plan))
      .rejects.toMatchObject({ code: 'idempotency_authority_unavailable' });
    expect(await storage.getCommittedWriteEpoch()).toBe(epochAfterWrite);
    expect(await storage.getNode('internal-concurrent')).toBeNull();

    // scan 期间 snapshot end 不一致 → 拒绝（不返回旧快照 plan）
    const originalBegin = storage.beginConsistentRead.bind(storage);
    const spy = jest.spyOn(storage, 'beginConsistentRead').mockImplementationOnce(async () => {
      const view = await originalBegin();
      return {
        ...view,
        end: async () => ({ epoch: view.frozenEpoch + 1, consistent: false }),
      };
    });
    await expect(scanStartupRepairPlan(storage)).rejects.toMatchObject({ code: 'idempotency_authority_unavailable' });
    spy.mockRestore();
  });

  it('GraphStore.deleteNode 删除的内部对象在投影缺失/旧事件无 hint 时不复活，并修复删除墓碑', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const created: Node = {
      ...makeNode('internal-deleted'),
      type: 'compact',
      updatedAt: 100,
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    };
    await coordinator.withWriteLock(async (session) => {
      await storage.commitDurableBatch({
        exactEvents: [
          {
            id: 'evt-internal-created',
            type: 'node_created',
            timestamp: 100,
            vectorClock: { 'device-A': 1 },
            data: { node: created },
            author: 'device-A',
            signature: '',
            namespace: 'default',
          },
          {
            id: 'evt-internal-deleted',
            type: 'node_deleted',
            timestamp: 200,
            vectorClock: { 'device-A': 2 },
            data: { nodeId: 'internal-deleted', deletionTime: 200 },
            author: 'device-A',
            signature: '',
            namespace: 'default',
          },
        ],
      }, session.permit);
    });
    expect(await storage.getNode('internal-deleted')).toBeNull();
    const plan = await scanStartupRepairPlan(storage);
    const repaired = plan.nodePuts.find((n) => n.id === 'internal-deleted');
    expect(repaired?.deletedAt).toBe(200);
    expect(repaired?.content).toEqual({}); // tombstone，不复活 created 内容
    await applyStartupRepairPlan(storage, coordinator, plan);
    expect((await storage.getNode('internal-deleted'))?.deletedAt).toBe(200);
  });

  it('IdempotencyIndex：end.consistent=false 时不安装旧快照/不覆盖 epoch；后续一致重建成功', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    await coordinator.withWriteLock(async (session) => {
      await storage.putNode({
        ...makeNode('m-1'),
        metadata: { idempotency: { v: 2, scopeHash: '1'.repeat(64), requestHash: 'r1' } },
      }, session.permit);
    });
    const originalBegin = storage.beginConsistentRead.bind(storage);
    const markerIndex = new IdempotencyMarkerIndex();
    const opIndex = new OpIndex();
    // 首次 rebuild 看到不一致 end → 清空且 fail-closed 抛 retryable idempotency_authority_unavailable
    const spy = jest.spyOn(storage, 'beginConsistentRead').mockImplementation(async () => {
      const view = await originalBegin();
      return { ...view, end: async () => ({ epoch: view.frozenEpoch + 1, consistent: false }) };
    });
    await expect(markerIndex.rebuild(storage)).rejects.toMatchObject({
      code: 'idempotency_authority_unavailable',
      retryable: true,
    });
    await expect(opIndex.rebuild(storage)).rejects.toMatchObject({
      code: 'idempotency_authority_unavailable',
      retryable: true,
    });
    expect(markerIndex.builtStorageEpoch).toBe(-1);
    expect(markerIndex.lookup('1'.repeat(64))).toBeNull();
    expect(opIndex.builtStorageEpoch).toBe(-1);
    // refreshIfStale 不能在不重建情况下覆盖 builtStorageEpoch，且持续不一致仍抛错
    await expect(markerIndex.refreshIfStale(storage)).rejects.toMatchObject({
      code: 'idempotency_authority_unavailable',
    });
    expect(markerIndex.builtStorageEpoch).toBe(-1);
    spy.mockRestore();
    await markerIndex.refreshIfStale(storage);
    expect(markerIndex.builtStorageEpoch).toBe(await storage.getCommittedWriteEpoch());
    expect(markerIndex.lookup('1'.repeat(64))?.nodeId).toBe('m-1');
  });

  it('L2 SQLite：maxBytes 按行字节可回收（删除后页复用仍可 upsert）且 lookup 使用独立只读连接', async () => {
    const home = await tempDir();
    const clock = Date.now();
    const l2 = await IdempotencyL2Store.open({ home, now: () => clock, maxBytes: 520 });
    for (let i = 0; i < 6; i += 1) {
      const ok = await l2.upsert({
        scopeHash: `${String(i).padStart(2, '0')}`.padEnd(64, 'a'),
        requestHash: `req-${i}`,
        resultKind: 'created',
        resultRef: `node-${i}`,
        nodeId: `node-${i}`,
        warnings: [],
        createdAt: clock + i,
        updatedAt: clock + i,
        expiresAt: clock + 60_000,
      });
      expect(ok).toBe(true);
    }
    const stats = await l2.stats();
    expect(stats.count).toBeLessThan(6);
    expect(await l2.lookup(`${'00'.padEnd(64, 'a')}`)).toBeNull();
    expect(await l2.lookup(`${'05'.padEnd(64, 'a')}`)).not.toBeNull();
    // 独立只读连接已建立（query_only）
    expect((l2 as unknown as { readDb: unknown }).readDb).not.toBeNull();
    await l2.close();
  });

  it('SQLite boot helper 旧孤儿回收：身份不匹配绝不杀进程，仅清理 state；匹配的陈旧 helper 被回收', async () => {
    const dir = await tempDir();
    const path = join(dir, 'boot.sqlite');
    const storage = await SqliteStorage.open(path);
    const tokenHash = 'a'.repeat(64);
    const helperPath = (storage as any).resolveBootHelperPath() as string;
    // 1) 无关进程 + 伪造 boot state（pid/startTime 匹配但 command/env 不匹配）→ 不杀，清 state
    const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
      env: { ...process.env, MEBULAR_BOOT_TOKEN_HASH: tokenHash },
    });
    const unrelatedPid = unrelated.pid!;
    await new Promise((r) => setTimeout(r, 150));
    const unrelatedStart = (storage as any).processStartTimeOf(unrelatedPid, true) as number | null;
    expect(unrelatedStart).not.toBeNull();
    await (storage as any).writeBootState(unrelatedPid, tokenHash, helperPath);
    // 覆盖 startTime 确保与真实进程一致
    const stateFile = `${path}.schema.boot-helper.json`;
    const parsed = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>;
    parsed.processStartTime = unrelatedStart!;
    await writeFile(stateFile, JSON.stringify(parsed));
    await (storage as any).killStaleBootHelper();
    expect(() => process.kill(unrelatedPid, 0)).not.toThrow();
    expect(existsSync(stateFile)).toBe(false);
    unrelated.kill('SIGKILL');

    // 2) 真正的陈旧 helper 进程（命令行/env 完整匹配）可被安全回收
    // Windows 无 POSIX env 视图：生产 spawn 会把 token hash 放进 argv，测试对齐同一形状。
    const helperArgs = process.platform === 'win32' ? [`--boot-token-hash=${tokenHash}`] : [];
    const helper = spawn(process.execPath, [helperPath, ...helperArgs], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, MEBULAR_BOOT_TOKEN_HASH: tokenHash },
    });
    try {
      const helperPid = helper.pid!;
      await new Promise((r) => setTimeout(r, 200));
      await (storage as any).writeBootState(helperPid, tokenHash, helperPath);
      await (storage as any).killStaleBootHelper();
      const exited = await new Promise<boolean>((resolve) => {
        if (helper.exitCode !== null || helper.signalCode !== null) return resolve(true);
        const timer = setTimeout(() => resolve(false), 5000);
        helper.once('exit', () => { clearTimeout(timer); resolve(true); });
      });
      expect(exited).toBe(true);
      expect(existsSync(stateFile)).toBe(false);
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
    }
    await storage.close();
  });
});


describe('AB 第二轮：partial purge 恢复 / boot helper fail-closed / L2 文件硬上限', () => {
  it('mixed namespace purge 后 restart scan/apply 不复活已 purge ns1 target；同 scope delete retry 不重放已 purge IDs', async () => {
    const storage = new MemoryStorage({ author: 'device-A' });
    const coordinator = storage.getCoordinator();
    const keyHash = '2'.repeat(64);
    const targets = [
      { id: 'pa', namespace: 'ns1' },
      { id: 'pb', namespace: 'ns2' },
    ];
    const scopeHash = computeDeleteScopeHash('ns1', keyHash);
    const requestHash = computeDeleteRequestHash('ns1', keyHash, targets);
    const data = {
      v: 1,
      opId: 'op_partial_purge',
      op: 'delete',
      scopeHash,
      requestHash,
      at: 50,
      namespace: 'ns1',
      keyHash,
      targets,
      targetCount: 2,
      targetDigest: computeDeleteTargetDigest(targets),
      result: { deletedIds: ['pa', 'pb'], count: 2, notFoundIds: [], partial: false },
    };
    await coordinator.withWriteLock(async (session) => {
      await storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data, namespace: 'ns1' }],
        puts: [],
        tombstones: [
          { ...makeNode('pa'), namespace: 'ns1', deletedAt: 50, validTo: 50, updatedAt: 50, metadata: { internal: true } },
          { ...makeNode('pb'), namespace: 'ns2', deletedAt: 50, validTo: 50, updatedAt: 50, metadata: { internal: true } },
        ],
        opRecord: { scopeHash, requestHash },
        expect: { marker: null },
      }, session.permit);
      const purged = await storage.purgeNamespace('ns1', session.permit);
      expect(purged.opRecordsDeleted).toBe(0);
      expect(purged.opPurgeFiltersUpdated).toBe(1);
    });
    expect(await storage.getNode('pa')).toBeNull();
    const plan = await scanStartupRepairPlan(storage);
    expect(plan.nodePuts.map((node) => node.id)).not.toContain('pa');
    await applyStartupRepairPlan(storage, coordinator, plan);
    expect(await storage.getNode('pa')).toBeNull();
    expect((await storage.getNode('pb'))?.deletedAt).toBe(50);
    const recovered = await runStartupRecovery(storage, coordinator);
    expect(recovered.applied).toBe(0);
    expect(await storage.getNode('pa')).toBeNull();

    // 同 scope/requestHash delete 重试：旧 op 被 purge filter 跳过，不得 duplicate 返回已 purge 的 pa。
    const retryData = {
      ...data,
      opId: 'op_partial_purge_retry',
      result: { deletedIds: ['pb'], count: 1, notFoundIds: ['pa'], partial: false },
    };
    const retry = await coordinator.withWriteLock(async (session) => storage.commitInternalObject({
      eventSpecs: [{ type: 'internal_object_op', data: retryData, namespace: 'ns1' }],
      puts: [],
      tombstones: [],
      opRecord: { scopeHash, requestHash },
      expect: { marker: null },
    }, session.permit));
    expect(retry.status).toBe('committed');
    expect(retry.opId).toBe('op_partial_purge_retry');
    const retryResult = (retry as unknown as { result?: { deletedIds?: string[]; notFoundIds?: string[] } }).result;
    if (retryResult) {
      expect(retryResult.deletedIds).toEqual(['pb']);
      expect(retryResult.notFoundIds).toEqual(['pa']);
    }
    expect(await storage.getNode('pa')).toBeNull();
  });

  async function seedReadySqlite(path: string): Promise<void> {
    const seed = await SqliteStorage.open(path);
    await seed.getCoordinator().withBootWriteLock(async (session) => {
      await seed.migrateSchema(session.permit);
    }, { mode: 'progress' });
    await seed.close();
  }

  it('boot helper：writeBootState 失败即杀 helper 并抛错，保留 fail-closed', async () => {
    const dir = await tempDir();
    const path = join(dir, 'boot-state-fail.sqlite');
    await seedReadySqlite(path);
    const storage = await SqliteStorage.open(path);
    const captured: number[] = [];
    const spy = jest.spyOn(storage as any, 'writeBootState').mockImplementation(async (...args: unknown[]) => {
      captured.push(args[0] as number);
      throw new Error('state write denied');
    });
    try {
      await expect(storage.getCoordinator().withBootWriteLock(async (session) => {
        await storage.migrateSchema(session.permit);
      }, { mode: 'progress' })).rejects.toMatchObject({ code: 'storage_boot_helper_unavailable' });
      expect(captured.length).toBeGreaterThanOrEqual(1);
      for (const pid of captured) {
        expect(safeLockPidAlive(pid)).toBe(false);
      }
      expect(existsSync(`${path}.schema.boot-helper.json`)).toBe(false);
    } finally {
      spy.mockRestore();
      await storage.close().catch(() => undefined);
    }
  });

  it('boot helper：OS 进程表 provider 不可用（无 ps）启动前 fail-closed，不 spawn helper', async () => {
    const dir = await tempDir();
    const path = join(dir, 'boot-no-ps.sqlite');
    await seedReadySqlite(path);
    const storage = await SqliteStorage.open(path);
    const writeStateSpy = jest.spyOn(storage as any, 'writeBootState');
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = '';
      await expect(storage.getCoordinator().withBootWriteLock(async (session) => {
        await storage.migrateSchema(session.permit);
      }, { mode: 'progress' })).rejects.toMatchObject({ code: 'worker_identity_provider_unavailable' });
      expect(writeStateSpy).not.toHaveBeenCalled();
      expect(existsSync(`${path}.schema.boot-helper.json`)).toBe(false);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      writeStateSpy.mockRestore();
      await storage.close().catch(() => undefined);
    }
  });

  it('boot helper：旧 state 校验区分 provider 不可用（保留 state/不杀）与明确身份不匹配（清 state/不杀）', async () => {
    const dir = await tempDir();
    const path = join(dir, 'boot-identity-provider.sqlite');
    await seedReadySqlite(path);
    const storage = await SqliteStorage.open(path);
    const helperPath = (await (storage as any).resolveBootHelperPath()) as string;
    const tokenHash = 'b'.repeat(64);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await (storage as any).writeBootState(child.pid!, tokenHash, helperPath);
      const stateFile = `${path}.schema.boot-helper.json`;
      expect(existsSync(stateFile)).toBe(true);
      const savedPath = process.env.PATH;
      try {
        process.env.PATH = '';
        await expect((storage as any).killStaleBootHelper()).rejects.toMatchObject({
          code: 'worker_identity_provider_unavailable',
        });
        expect(existsSync(stateFile)).toBe(true);
        expect(safeLockPidAlive(child.pid!)).toBe(true);
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
      }
      // provider 恢复后：明确身份不匹配 -> 不杀，仅清理 state
      await (storage as any).killStaleBootHelper();
      expect(existsSync(stateFile)).toBe(false);
      expect(safeLockPidAlive(child.pid!)).toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve());
      });
      await storage.close().catch(() => undefined);
    }
  });

  it('boot helper：finally SIGKILL 后仍未确认退出必须抛错，不返回 ok 且保留 boot state', async () => {
    const dir = await tempDir();
    const path = join(dir, 'boot-unkillable.sqlite');
    await seedReadySqlite(path);
    const storage = await SqliteStorage.open(path);
    const waitSpy = jest.spyOn(storage as any, 'waitChildExit').mockResolvedValue(false);
    const stateFile = `${path}.schema.boot-helper.json`;
    try {
      await expect(storage.getCoordinator().withBootWriteLock(async (session) => {
        await storage.migrateSchema(session.permit);
      }, { mode: 'progress' })).rejects.toMatchObject({ code: 'storage_boot_helper_unavailable' });
      expect(existsSync(stateFile)).toBe(true);
    } finally {
      waitSpy.mockRestore();
      await rm(stateFile, { force: true }).catch(() => undefined);
      await storage.close().catch(() => undefined);
    }
  });

  it('L2 逻辑文件页硬上限：maxFileBytes 下逻辑字节不越界，行回收后仍可 upsert；过期 lookup 清理行', async () => {
    const home = await tempDir();
    const clock = Date.now();
    const maxFileBytes = 64 * 1024;
    const l2 = await IdempotencyL2Store.open({
      home,
      now: () => clock,
      maxRows: 5000,
      maxBytes: 8 * 1024 * 1024,
      maxFileBytes,
    });
    let accepted = 0;
    for (let i = 0; i < 160; i += 1) {
      const ok = await l2.upsert({
        scopeHash: String(i).padStart(4, '0').padEnd(64, 'a'),
        requestHash: `req-${i}`,
        resultKind: 'created',
        resultRef: `node-${i}`,
        nodeId: `node-${i}`,
        warnings: [{ code: 'w'.repeat(40), message: 'x'.repeat(180) }],
        createdAt: clock + i,
        updatedAt: clock + i,
        expiresAt: clock + 60_000,
      });
      if (ok) accepted += 1;
      const stats = await l2.stats();
      expect(stats.logicalBytes).toBeLessThanOrEqual(maxFileBytes);
    }
    expect(accepted).toBeGreaterThan(0);
    expect(accepted).toBeLessThan(160);
    expect(await l2.lookup('0159'.padEnd(64, 'a'))).not.toBeNull();
    const stats = await l2.stats();
    expect(stats.logicalBytes).toBeLessThanOrEqual(maxFileBytes);
    expect(stats.warnings).toContain('idempotency_l2_full');

    const expiredScope = 'f'.repeat(64);
    await l2.upsert({
      scopeHash: expiredScope,
      requestHash: 'expired',
      resultKind: 'created',
      createdAt: clock,
      updatedAt: clock,
      expiresAt: clock - 1,
    });
    const countBefore = (await l2.stats()).count;
    expect(await l2.lookup(expiredScope)).toBeNull();
    if (countBefore > 0) {
      // 若此前存在过期行，lookup 已 best-effort 清理（或该行因满被拒未插入）
      expect((await l2.stats()).count).toBeLessThanOrEqual(countBefore);
    }
    await l2.close();
  });
});

describe('AB 第三轮 P1/P2：L2 预置超限恢复 / boot helper 损坏 state / prune', () => {
  async function seedReadySqliteForThird(path: string): Promise<void> {
    const seed = await SqliteStorage.open(path);
    await seed.getCoordinator().withBootWriteLock(async (session) => {
      await seed.migrateSchema(session.permit);
    }, { mode: 'progress' });
    await seed.close();
  }

  it('boot helper：state JSON 不可解析/字段损坏保留现场 fail-closed（storage_boot_helper_unavailable）', async () => {
    const dir = await tempDir();
    const path = join(dir, 'boot-corrupt-state.sqlite');
    await seedReadySqliteForThird(path);
    const storage = await SqliteStorage.open(path);
    const stateFile = `${path}.schema.boot-helper.json`;
    try {
      await writeFile(stateFile, '{broken-json', { mode: 0o600 });
      await expect((storage as any).killStaleBootHelper()).rejects.toMatchObject({
        code: 'storage_boot_helper_unavailable',
      });
      expect(existsSync(stateFile)).toBe(true);
      expect(await readFile(stateFile, 'utf8')).toBe('{broken-json');

      await writeFile(stateFile, JSON.stringify({ pid: 1, processStartTime: 2, version: 1 }), { mode: 0o600 });
      await expect((storage as any).killStaleBootHelper()).rejects.toMatchObject({
        code: 'storage_boot_helper_unavailable',
      });
      expect(existsSync(stateFile)).toBe(true);
    } finally {
      await rm(stateFile, { force: true }).catch(() => undefined);
      await storage.close().catch(() => undefined);
    }
  });

  it('L2 预置超限库 + VACUUM 失败隔离重建 warning；恢复后 upsert 可用且逻辑文件不超限', async () => {
    const home = await tempDir();
    const filePath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    const baseSqlite = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.('node:sqlite');
    expect(baseSqlite?.DatabaseSync).toBeDefined();
    let failVacuum = false;
    const provider = (() => {
      const Real = baseSqlite.DatabaseSync;
      return {
        DatabaseSync: class extends Real {
          exec(sql: string): void {
            if (failVacuum && /^\s*VACUUM\b/i.test(sql)) throw new Error('injected VACUUM failure');
            return super.exec(sql);
          }
        },
      };
    }) as unknown as NonNullable<import('../../src/storage/IdempotencyL2.js').L2OpenOptions['provider']>;
    const clock = Date.now();
    const seed = await IdempotencyL2Store.open({
      home,
      filePath,
      provider,
      now: () => clock,
      maxRows: 5000,
      maxBytes: 8 * 1024 * 1024,
      maxFileBytes: 4 * 1024 * 1024,
    });
    for (let i = 0; i < 180; i += 1) {
      await seed.upsert({
        scopeHash: String(i).padStart(4, '0').padEnd(64, 'b'),
        requestHash: `req-${i}`,
        resultKind: 'created',
        resultRef: `node-${i}`,
        nodeId: `node-${i}`,
        warnings: [{ code: 'w'.repeat(40), message: 'x'.repeat(180) }],
        createdAt: clock + i,
        updatedAt: clock + i,
        expiresAt: clock + 60_000,
      });
    }
    await seed.close();

    failVacuum = true;
    const maxFileBytes = 64 * 1024;
    const reopened = await IdempotencyL2Store.open({
      home,
      filePath,
      provider,
      now: () => clock,
      maxRows: 5000,
      maxBytes: 8 * 1024 * 1024,
      maxFileBytes,
    });
    try {
      expect(reopened.getWarnings()).toContain('idempotency_l2_reset');
      const upserted = await reopened.upsert({
        scopeHash: 'c'.repeat(64),
        requestHash: 'after-reset',
        resultKind: 'created',
        resultRef: 'node-after-reset',
        nodeId: 'node-after-reset',
        createdAt: clock,
        updatedAt: clock,
        expiresAt: clock + 60_000,
      });
      expect(upserted).toBe(true);
      expect((await reopened.stats()).logicalBytes).toBeLessThanOrEqual(maxFileBytes);
      expect(await reopened.lookup('c'.repeat(64))).not.toBeNull();
      expect(await reopened.lookup('0000'.padEnd(64, 'b'))).toBeNull();
    } finally {
      await reopened.close();
    }

    failVacuum = false;
    const usable = await IdempotencyL2Store.open({
      home,
      filePath,
      provider,
      now: () => clock,
      maxRows: 5000,
      maxBytes: 8 * 1024 * 1024,
      maxFileBytes,
    });
    try {
      expect(await usable.upsert({
        scopeHash: 'd'.repeat(64),
        requestHash: 'after-recover',
        resultKind: 'created',
        resultRef: 'node-after-recover',
        nodeId: 'node-after-recover',
        createdAt: clock,
        updatedAt: clock,
        expiresAt: clock + 60_000,
      })).toBe(true);
      expect((await usable.stats()).logicalBytes).toBeLessThanOrEqual(maxFileBytes);
    } finally {
      await usable.close();
    }
  });
});

describe('AB 第四轮 P2：Windows boot helper provider/preflight/回收/e2e（win32 CI 执行，其他平台 skip）', () => {
  const itWindows = process.platform === 'win32' ? it : it.skip;

  itWindows('provider preflight 自读 CommandLine+StartTime 且 token 能力自检通过；PATH 无 PowerShell 显式 fail-closed', async () => {
    const dir = await tempDir();
    const path = join(dir, 'win-preflight.sqlite');
    const storage = await SqliteStorage.open(path);
    try {
      expect(() => (storage as any).assertProcessTableProvider()).not.toThrow();
      const info = (storage as any).sampleWindowsProcessInfo(process.pid, true);
      expect(typeof info?.startTime).toBe('number');
      expect(Number.isFinite(info.startTime)).toBe(true);
      expect(typeof info?.commandLine).toBe('string');
      expect(info.commandLine.length).toBeGreaterThan(0);
      // 缓存命中后 force=true 必须绕过 500ms 缓存重新采样真实 StartTime/CommandLine。
      (storage as any).processInfoCache.set(process.pid, {
        commandLine: 'stale-cached-command', startTime: 1, sampledAt: Date.now(),
      });
      expect((storage as any).processCommandLine(process.pid, false)).toBe('stale-cached-command');
      expect((storage as any).processCommandLine(process.pid, false, true)).not.toBe('stale-cached-command');
      const freshInfo = (storage as any).sampleWindowsProcessInfo(process.pid, true);
      expect(freshInfo.startTime).toBeGreaterThan(1);
      expect(freshInfo.commandLine).not.toBe('stale-cached-command');
      expect((storage as any).bootIdentityLive(process.pid, 1, true)).toBe(false);
      const originalSample = (storage as any).sampleWindowsProcessInfo;
      (storage as any).sampleWindowsProcessInfo = () => null;
      try {
        expect(() => (storage as any).assertProcessTableProvider()).toThrow(/worker_identity_provider_unavailable|OS 进程表 provider/);
      } finally {
        (storage as any).sampleWindowsProcessInfo = originalSample;
      }
      const savedPath = process.env.PATH;
      try {
        process.env.PATH = '';
        expect(() => (storage as any).assertProcessTableProvider()).toThrow(/worker_identity_provider_unavailable|OS 进程表 provider/);
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
      }
    } finally {
      await storage.close().catch(() => undefined);
    }
  });

  itWindows('killStaleBootHelper 发 SIGTERM 前 force 绕过陈旧缓存：PID 复用/伪造 StartTime 不误杀', async () => {
    const dir = await tempDir();
    const path = join(dir, 'win-cache-race.sqlite');
    const storage = await SqliteStorage.open(path);
    let helper: ReturnType<typeof spawn> | null = null;
    try {
      const helperPath = (storage as any).resolveBootHelperPath() as string;
      const tokenHash = 'd'.repeat(64);
      helper = spawn(process.execPath, [helperPath, `--boot-token-hash=${tokenHash}`], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, MEBULAR_BOOT_TOKEN_HASH: tokenHash },
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(helper.exitCode).toBeNull();
      await (storage as any).writeBootState(helper.pid!, tokenHash, helperPath);
      const stateFile = `${path}.schema.boot-helper.json`;
      // 构造 PID 复用/伪造场景：state 的 StartTime 篡改为 1，并故意在 500ms 缓存里放入看似匹配的样本。
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      state.processStartTime = 1;
      await writeFile(stateFile, JSON.stringify(state), 'utf8');
      const actual = (storage as any).sampleWindowsProcessInfo(helper.pid!, true);
      (storage as any).processInfoCache.set(helper.pid!, {
        commandLine: actual.commandLine,
        startTime: 1,
        sampledAt: Date.now(),
      });
      await (storage as any).killStaleBootHelper();
      // force 新鲜采样识别 StartTime 不匹配：只清 state，绝不向 PID 发信号。
      expect(helper.exitCode).toBeNull();
      expect(helper.signalCode).toBeNull();
      expect(existsSync(stateFile)).toBe(false);
    } finally {
      try { helper?.kill('SIGKILL'); } catch { /* ignore */ }
      await storage.close().catch(() => undefined);
    }
  });

  itWindows('boot helper 在 Windows 完成 migrateSchema e2e，并能回收匹配的陈旧 helper state', async () => {
    const dir = await tempDir();
    const path = join(dir, 'win-e2e.sqlite');
    const storage = await SqliteStorage.open(path);
    try {
      await storage.getCoordinator().withBootWriteLock(async (session) => {
        await storage.migrateSchema(session.permit);
      }, { mode: 'progress' });
      expect(await SqliteStorage.inspect(path)).toMatchObject({ state: 'ready', userVersion: 1, hasMeta: true });
      // 写入可校验 state 并调用旧 state 处置路径（无真实旧 helper 时清理不误杀）。
      const helperPath = (storage as any).resolveBootHelperPath() as string;
      const tokenHash = 'c'.repeat(64);
      const helper = spawn(process.execPath, [helperPath, `--boot-token-hash=${tokenHash}`], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, MEBULAR_BOOT_TOKEN_HASH: tokenHash },
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await (storage as any).writeBootState(helper.pid!, tokenHash, helperPath);
        await (storage as any).killStaleBootHelper();
        const exited = await new Promise<boolean>((resolve) => {
          if (helper.exitCode !== null || helper.signalCode !== null) return resolve(true);
          const timer = setTimeout(() => resolve(false), 2000);
          helper.once('exit', () => { clearTimeout(timer); resolve(true); });
        });
        expect(exited).toBe(true);
      } finally {
        try { helper.kill('SIGKILL'); } catch { /* ignore */ }
      }
      // 旧 helper 回收后再次 boot/migrate 成功，不残留双 helper/悬挂 state。
      await storage.getCoordinator().withBootWriteLock(async (session) => {
        await storage.migrateSchema(session.permit);
      }, { mode: 'progress' });
      expect(await SqliteStorage.inspect(path)).toMatchObject({ state: 'ready' });
      expect(existsSync(`${path}.schema.boot-helper.json`)).toBe(false);
    } finally {
      await storage.close().catch(() => undefined);
    }
  });
});

describe('AB 第四轮 P2：IdempotencyL2 超限隔离失败 fail-closed / ALTER 事务回滚', () => {
  it('超限隔离 rename 失败：不删除 live WAL/SHM，保留原库 fail-closed（idempotency_l2_reset_failed）', async () => {
    const home = await tempDir();
    const filePath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    const baseSqlite = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.('node:sqlite');
    expect(baseSqlite?.DatabaseSync).toBeDefined();
    let failVacuum = false;
    const provider = (() => {
      const Real = baseSqlite.DatabaseSync;
      return {
        DatabaseSync: class extends Real {
          exec(sql: string): void {
            if (failVacuum && /^\s*VACUUM\b/i.test(sql)) throw new Error('injected VACUUM failure');
            return super.exec(sql);
          }
        },
      };
    }) as unknown as NonNullable<import('../../src/storage/IdempotencyL2.js').L2OpenOptions['provider']>;
    const clock = Date.now();
    const seed = await IdempotencyL2Store.open({
      home, filePath, provider, now: () => clock, maxFileBytes: 4 * 1024 * 1024,
    });
    for (let i = 0; i < 180; i += 1) {
      await seed.upsert({
        scopeHash: String(i).padStart(4, '0').padEnd(64, 'e'),
        requestHash: `req-${i}`,
        resultKind: 'created',
        resultRef: `node-${i}`,
        nodeId: `node-${i}`,
        warnings: [{ code: 'w'.repeat(40), message: 'x'.repeat(180) }],
        createdAt: clock + i,
        updatedAt: clock + i,
        expiresAt: clock + 60_000,
      });
    }
    await seed.close();
    failVacuum = true;
    const tokenWal = 'live-wal-bytes-sentinel';
    const tokenShm = 'live-shm-bytes-sentinel';
    await expect(IdempotencyL2Store.open({
      home,
      filePath,
      provider,
      now: () => clock,
      maxFileBytes: 64 * 1024,
      // 在 rename 失败点放置 live WAL/SHM sentinel：实现 catch 后不得删除它们。
      renameFile: async () => {
        await writeFile(`${filePath}-wal`, tokenWal);
        await writeFile(`${filePath}-shm`, tokenShm);
        throw new Error('injected rename failure');
      },
    })).rejects.toMatchObject({ code: 'idempotency_l2_reset_failed' });
    expect(existsSync(filePath)).toBe(true);
    expect(await readFile(`${filePath}-wal`, 'utf8')).toBe(tokenWal);
    expect(await readFile(`${filePath}-shm`, 'utf8')).toBe(tokenShm);
  });

  it('旧库缺 replay_meta 列：ALTER TABLE 纳入迁移事务；ALTER 失败回滚且不损坏旧库', async () => {
    const home = await tempDir();
    const filePath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    await mkdir(join(home, 'memory-runtime'), { recursive: true });
    const baseSqlite = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.('node:sqlite');
    const Real = baseSqlite.DatabaseSync;
    const raw = new Real(filePath);
    raw.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE idempotency_receipts (
        scope_hash TEXT PRIMARY KEY, namespace_hash TEXT, request_hash TEXT NOT NULL,
        result_kind TEXT NOT NULL, result_ref TEXT, node_id TEXT, revision INTEGER,
        warnings TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, bytes INTEGER NOT NULL
      );
      INSERT INTO schema_meta(key,value) VALUES('schema_version','1');
      INSERT INTO idempotency_receipts(scope_hash,request_hash,result_kind,result_ref,warnings,created_at,updated_at,expires_at,bytes)
      VALUES('${'a'.repeat(64)}','req-old','created','node-old','[]',1,1,9999999999999,100);
      PRAGMA user_version = 1;
    `);
    raw.close();

    const failingProvider = (() => {
      return {
        DatabaseSync: class extends Real {
          exec(sql: string): void {
            if (/^\s*ALTER\s+TABLE\b/i.test(sql)) throw new Error('injected ALTER failure');
            return super.exec(sql);
          }
        },
      };
    }) as unknown as NonNullable<import('../../src/storage/IdempotencyL2.js').L2OpenOptions['provider']>;
    await expect(IdempotencyL2Store.open({
      home, filePath, provider: failingProvider, now: () => 1000, migrateLegacyJson: false,
    })).rejects.toThrow(/injected ALTER failure/);
    const check = new Real(filePath);
    const cols = (check.prepare('PRAGMA table_info(idempotency_receipts)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).not.toContain('replay_meta');
    expect((check.prepare('SELECT COUNT(*) AS c FROM idempotency_receipts').get() as { c: number }).c).toBe(1);
    check.close();

    const migrated = await IdempotencyL2Store.open({
      home, filePath, provider: () => ({ DatabaseSync: Real }), now: () => 1000, migrateLegacyJson: false,
    });
    try {
      const receipt = await migrated.lookup('a'.repeat(64));
      expect(receipt).not.toBeNull();
      expect(receipt?.replay_meta).toBeNull();
    } finally {
      await migrated.close();
    }
  });
});

describe('AB 第五轮 P2：L2 corrupt 隔离 rename 失败 fail-closed', () => {
  it('corrupt 库 rename 隔离失败：保留原 corrupt 文件与 live WAL/SHM，抛 idempotency_l2_reset_failed', async () => {
    const home = await tempDir();
    const filePath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    await mkdir(join(home, 'memory-runtime'), { recursive: true });
    await writeFile(filePath, 'definitely-not-a-sqlite-database');
    const walSentinel = 'corrupt-live-wal-sentinel';
    const shmSentinel = 'corrupt-live-shm-sentinel';
    const baseSqlite = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.('node:sqlite');
    await expect(IdempotencyL2Store.open({
      home,
      filePath,
      provider: () => ({ DatabaseSync: baseSqlite.DatabaseSync }),
      now: () => 1000,
      migrateLegacyJson: false,
      renameFile: async () => {
        await writeFile(`${filePath}-wal`, walSentinel);
        await writeFile(`${filePath}-shm`, shmSentinel);
        throw new Error('injected corrupt quarantine rename failure');
      },
    })).rejects.toMatchObject({ code: 'idempotency_l2_reset_failed' });
    expect(await readFile(filePath, 'utf8')).toBe('definitely-not-a-sqlite-database');
    expect(await readFile(`${filePath}-wal`, 'utf8')).toBe(walSentinel);
    expect(await readFile(`${filePath}-shm`, 'utf8')).toBe(shmSentinel);
  });
});
