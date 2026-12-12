// 0.4 capability 幂等 capped-heap 验收（真实 store + 真实 Mebular/handler）。
// 由 Jest 用 `node --max-old-space-size=128 --expose-gc` 子进程运行：
// - 5100 条 ~3KB 引用：L1 8MiB、L2 5000 行/32MiB 有界，最终仍能命中；
// - 真实 /write（100 条 × 8KB 正文）命中不 execute，DB/WAL 不含正文 marker；
// - heapUsed 保持在受限范围内，证明没有把 memory content 全量留在幂等层。
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '../../../dist/index.js';
import { createMemoryCapabilityHandler } from '../../../packages/mcp/src/memory-capability.mjs';
import { createIdempotencyStore } from '../../../packages/mcp/src/idempotency-store.mjs';
import { idempotencyScopeHash } from '../../../packages/mcp/src/idempotency-replay.mjs';
import { readCapabilityToken } from '../../../packages/mcp/src/memory-runtime-token.mjs';

const MIB = 1024 * 1024;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function forceGc() {
  if (typeof global.gc === 'function') global.gc();
}

function heapUsed() {
  forceGc();
  return process.memoryUsage().heapUsed;
}

async function readMaybe(path) {
  try { return await readFile(path); } catch { return Buffer.alloc(0); }
}

const home = await mkdtemp(join(tmpdir(), 'idem-v2-heap-'));
process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
let app = null;
let handler = null;
try {
  const now = Date.now();
  const store = createIdempotencyStore({ home });
  await store.open();
  for (let index = 0; index < 5100; index += 1) {
    const idemKey = `heap-${index}`;
    const stored = await store.set({
      scopeHash: idempotencyScopeHash({
        deviceId: 'device-heap',
        agentId: 'agent:opencode',
        route: 'write',
        idemKey,
      }),
      deviceId: 'device-heap',
      agentId: 'agent:opencode',
      route: 'write',
      idemKey,
      requestHash: `hash-${index}`,
      resultKind: 'receipt',
      resultRef: { data: { id: `node-${index}`, status: 'created', kind: 'fact', ref: `node-${index}`, padding: 'x'.repeat(3 * 1024) } },
      warnings: [],
      degraded: false,
      createdAt: now,
      expiresAt: now + 24 * 60 * 60 * 1000,
    });
    assert(stored.stored || stored.l1, `store.set failed at ${index}: ${stored.reason}`);
  }
  await store.maintenance();
  const storeStatus = store.status();
  assert(process.env.MEBULAR_REQUIRE_SQLITE !== '1' || storeStatus.mode === 'sqlite',
    `MEBULAR_REQUIRE_SQLITE=1 but store mode is ${storeStatus.mode}`);
  assert(storeStatus.lru.sizeBytes <= 8 * MIB, `L1 exceeded 8MiB: ${storeStatus.lru.sizeBytes}`);
  if (storeStatus.mode === 'sqlite') {
    assert(storeStatus.sqlite.rows <= 5000, `L2 exceeded 5000 rows: ${storeStatus.sqlite.rows}`);
    assert(storeStatus.sqlite.bytes <= 32 * MIB, `L2 exceeded 32MiB: ${storeStatus.sqlite.bytes}`);
  }
  const lastKey = idempotencyScopeHash({
    deviceId: 'device-heap',
    agentId: 'agent:opencode',
    route: 'write',
    idemKey: 'heap-5099',
  });
  const lastHit = await store.get(lastKey);
  assert(lastHit?.resultKind === 'receipt', 'last record not replayable after capacity eviction');
  const heapAfterStore = heapUsed();
  assert(heapAfterStore < 96 * MIB, `heap after store stress exceeds 96MiB: ${heapAfterStore}`);
  await store.close();

  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-heap',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  const service = new MemoryService(app);
  handler = createMemoryCapabilityHandler({
    home,
    getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId: 'device-heap' }),
    getService: () => service,
    getApp: () => app,
    getIdentity: () => ({ userId: 'user', deviceId: 'device-heap' }),
  });
  await handler.prepare();
  const token = (await readCapabilityToken({ home, env: {} }))?.token;
  assert(typeof token === 'string', 'capability token missing');
  const marker = 'heap-content-marker-0123456789';
  const items = Array.from({ length: 100 }, (_, index) => ({
    clientItemId: `heap_cand_${index}`,
    domain: 'agent:opencode',
    kind: 'observation',
    content: { content: `${marker}-${index}-${'y'.repeat(8 * 1024)}` },
    provenance: { source: 'runtime' },
  }));
  const call = async (idempotencyKey) => {
    const res = {
      statusCode: 200,
      headers: {},
      body: '',
      setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
      end(body) { this.body = body; },
    };
    await handler({
      req: {
        method: 'POST',
        socket: { remoteAddress: '127.0.0.1' },
        headers: {
          authorization: `Bearer ${token}`,
          host: '127.0.0.1',
          'idempotency-key': idempotencyKey,
        },
      },
      res,
      url: new URL('http://127.0.0.1/internal/memory/v1/write'),
      body: Buffer.from(JSON.stringify({ actor: { type: 'agent', agentId: 'opencode' }, items })),
      bodyError: null,
    });
    return { status: res.statusCode, json: JSON.parse(res.body) };
  };
  const key = 'heap-http-key';
  const first = await call(key);
  assert(first.status === 200 && first.json.data.created === 100, 'first real write failed');
  const replay = await call(key);
  assert(replay.status === 200 && replay.json.data.replayed === true, 'real write replay failed');
  assert(replay.json.data.results[0].id === first.json.data.results[0].id, 'replay id mismatch');
  const runtimeDir = join(home, 'memory-runtime');
  const dbBytes = [
    await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite')),
    await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-wal')),
    await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-shm')),
  ].map((entry) => entry.toString('latin1')).join('\n');
  assert(!dbBytes.includes(marker), 'memory content marker leaked into idempotency DB/WAL');
  const heapFinal = heapUsed();
  assert(heapFinal < 110 * MIB, `final heap exceeds 110MiB: ${heapFinal}`);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    storeMode: storeStatus.mode,
    l1Bytes: storeStatus.lru.sizeBytes,
    l2Rows: storeStatus.sqlite.rows,
    l2Bytes: storeStatus.sqlite.bytes,
    dbBytes: storeStatus.sqlite.dbBytes,
    walBytes: storeStatus.sqlite.walBytes,
    heapAfterStore,
    heapFinal,
  })}\n`);
} finally {
  await handler?.dispose().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  await rm(home, { recursive: true, force: true });
}
