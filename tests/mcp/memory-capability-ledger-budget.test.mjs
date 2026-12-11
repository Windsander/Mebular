// OOM MR-1：capability 幂等账本字节预算 / 单条上限 / 最旧 at 淘汰 / 413 body 上限。
// 真实 HTTP + 真实 FS：capability handler 由测试起本地 http.Server 驱动；
// 只有子进程 OOM harness 用 stub service 隔离账本（不改图/同步，也不写真实记忆）。
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken, tokenIdForToken } from '../../packages/mcp/src/memory-runtime-token.mjs';

const TEST_TOKEN = 'mebular-ledger-budget-test-token-0123456789';
const agent = { type: 'agent', agentId: 'opencode' };
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;

let appHome;
let app;
let service;

function capability(path) {
  return `/internal/memory/v1${path}`;
}

function request(base, path, { method = 'GET', body, token = TEST_TOKEN, headers = {} } = {}) {
  const url = new URL(`${base}${path}`);
  const payload = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function observation(label) {
  return {
    clientItemId: `cand_${label}`,
    domain: 'agent:opencode',
    kind: 'observation',
    content: { content: `content-${label}` },
    provenance: { source: 'runtime', extractor: 'heuristic' },
  };
}

/** 真 HTTP server 包住真实 capability handler；ledger 目录由每个用例独立提供。 */
async function createHarness({
  maxBytes,
  maxEntryBytes,
  now = () => Date.now(),
  preloadEntries = null,
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'ledger-budget-home-'));
  const ledgerDir = join(home, 'memory-runtime');
  const ledgerFile = join(ledgerDir, 'capability-idempotency.json');
  if (preloadEntries) {
    await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
    await writeFile(ledgerFile, JSON.stringify({ version: 1, entries: preloadEntries }), 'utf-8');
  }
  const handler = createMemoryCapabilityHandler({
    home,
    getConfig: () => ({ memoryRuntime: { enabled: true } }),
    getService: () => service,
    getApp: () => app,
    getIdentity: () => ({ userId: 'user', deviceId: 'device-ledger-budget' }),
    env: { MEBULAR_CAPABILITY_TOKEN: TEST_TOKEN },
    now,
    idempotencyMaxBytes: maxBytes,
    idempotencyMaxEntryBytes: maxEntryBytes,
    idempotencyMaintenanceIntervalMs: 60_000,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  await handler.prepare();
  await handler.idempotencyIdle();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const handled = await handler({
        req,
        res,
        url,
        body: Buffer.concat(chunks),
      });
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    } catch {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    home,
    ledgerFile,
    handler,
    base,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await handler.dispose().catch(() => undefined);
      await rm(home, { recursive: true, force: true });
    },
  };
}

async function statusLedger(harness) {
  const res = await request(harness.base, capability('/status?actor=user'));
  expect(res.status).toBe(200);
  return res.body.data.idempotency;
}

async function postWrite(harness, items, key) {
  return request(harness.base, capability('/write'), {
    method: 'POST',
    body: { actor: agent, items },
    headers: key ? { 'idempotency-key': key } : {},
  });
}

beforeAll(async () => {
  appHome = await mkdtemp(join(tmpdir(), 'ledger-budget-app-'));
  process.env.MEBULAR_CLOUD_ROOT = join(appHome, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(appHome, 'store.jsonl'),
    deviceId: 'device-ledger-budget',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);
});

afterAll(async () => {
  await app?.shutdown().catch(() => undefined);
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (appHome) await rm(appHome, { recursive: true, force: true });
});

describe('幂等账本字节预算', () => {
  it('加载历史账本时按最旧 at 淘汰，status 与磁盘都收敛到预算内', async () => {
    const base = Date.now();
    const now = () => base + 10_000;
    const tokenId = tokenIdForToken(TEST_TOKEN);
    const entryOf = (label, at) => ({
      key: `${tokenId}\u0000write\u0000load-${label}`,
      requestHash: 'a'.repeat(64),
      at,
      data: {
        replayed: false,
        results: [{
          clientItemId: `load_${label}`,
          status: 'created',
          id: `id-load-${label}`,
          type: 'episode',
          kind: 'observation',
          domain: 'agent:opencode',
          ownerType: 'agent',
          ownerId: 'opencode',
        }],
      },
      warnings: [],
      degraded: false,
    });
    // 文件顺序 A,B,C；at 顺序 A(3000) > C(2000) > B(1000)。
    const entries = [entryOf('aaa', base + 3000), entryOf('bbb', base + 1000), entryOf('ccc', base + 2000)];
    const sizes = entries.map((entry) => Buffer.byteLength(JSON.stringify(entry), 'utf8'));
    // 预算恰好容纳 A+C、容不下 A+B+C；预期淘汰 B（at 最旧），而不是文件里最早的 A。
    const budget = sizes[0] + sizes[2];
    const harness = await createHarness({
      maxBytes: budget,
      maxEntryBytes: Math.max(...sizes) + 1,
      now,
      preloadEntries: entries,
    });
    try {
      const idempotency = await statusLedger(harness);
      expect(idempotency.ledger).toMatchObject({
        entries: 2,
        bytes: budget,
        evictions: 1,
        oversize: 0,
      });
      expect(idempotency.ledger.maxBytes).toBe(budget);

      await harness.handler.runIdempotencyMaintenance();
      await harness.handler.idempotencyIdle();
      const persisted = JSON.parse(await readFile(harness.ledgerFile, 'utf-8'));
      const keys = persisted.entries.map((entry) => entry.key.split('\u0000').at(-1));
      expect(keys.sort()).toEqual(['load-aaa', 'load-ccc']);
      expect(JSON.stringify(persisted)).not.toContain('load-bbb');
      expect((await stat(harness.ledgerFile)).size).toBeLessThanOrEqual(budget + 64);
      if (process.platform !== 'win32') {
        expect((await stat(harness.ledgerFile)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await harness.close();
    }
  });

  it('运行期写入超总预算按 at 淘汰；最新 replay 仍命中，被淘汰键重试不重复写', async () => {
    let clock = Date.now();
    const harness = await createHarness({
      maxBytes: 4096,
      maxEntryBytes: 2048,
      now: () => clock,
    });
    try {
      const bodies = [];
      const keys = [];
      const resultIds = [];
      for (let index = 0; index < 12; index += 1) {
        clock += 1000;
        const key = `budget-key-${String(index).padStart(2, '0')}`;
        const body = [observation(`budget_${index}`)];
        keys.push(key);
        bodies.push(body);
        const res = await postWrite(harness, body, key);
        expect(res.status).toBe(200);
        expect(res.body.data.replayed).toBe(false);
        resultIds.push(res.body.data.results[0].id);
        const current = await statusLedger(harness);
        expect(current.ledger.bytes).toBeLessThanOrEqual(4096);
      }

      const idempotency = await statusLedger(harness);
      expect(idempotency.ledger.entries).toBeGreaterThan(0);
      expect(idempotency.ledger.entries).toBeLessThan(12);
      expect(idempotency.ledger.evictions).toBeGreaterThan(0);
      expect(idempotency.ledger.oversize).toBe(0);
      expect(idempotency.ledger.rejected).toBe(0);

      const persisted = JSON.parse(await readFile(harness.ledgerFile, 'utf-8'));
      expect(persisted.entries).toHaveLength(idempotency.ledger.entries);
      const persistedBytes = persisted.entries
        .reduce((total, entry) => total + Buffer.byteLength(JSON.stringify(entry), 'utf8'), 0);
      expect(persistedBytes).toBe(idempotency.ledger.bytes);
      expect((await stat(harness.ledgerFile)).size).toBeLessThanOrEqual(idempotency.ledger.bytes + 64);
      const persistedKeys = persisted.entries.map((entry) => entry.key.split('\u0000').at(-1));
      expect(persistedKeys).toContain(keys.at(-1));
      expect(persistedKeys).not.toContain(keys[0]);

      // 最新键仍可重放：返回首次结果，且不新增条目。
      const replay = await postWrite(harness, bodies.at(-1), keys.at(-1));
      expect(replay.status).toBe(200);
      expect(replay.body.data.replayed).toBe(true);
      expect(replay.body.data.results[0].id).toBe(resultIds.at(-1));
      const afterReplay = await statusLedger(harness);
      expect(afterReplay.ledger.entries).toBe(idempotency.ledger.entries);
      expect(afterReplay.ledger.bytes).toBe(idempotency.ledger.bytes);

      // 被淘汰的键重试：重新执行，但 clientItemId/contentHash 去重，不写第二条。
      const retried = await postWrite(harness, bodies[0], keys[0]);
      expect(retried.status).toBe(200);
      expect(retried.body.data.replayed).toBe(false);
      expect(retried.body.data.created).toBe(0);
      expect(retried.body.data.duplicates).toBe(1);
      const records = (await app.storage.listNodes({ namespace: 'agent:opencode' }))
        .filter((node) => node.content?.content === `content-budget_0`);
      expect(records).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it('单条超限不缓存并返回 warning；同键重试重新执行，后续小结果仍可缓存', async () => {
    const harness = await createHarness({
      maxBytes: 64 * 1024,
      maxEntryBytes: 1024,
    });
    try {
      const smallBody = [observation('small_entry')];
      const smallKey = 'entry-small-key';
      const small = await postWrite(harness, smallBody, smallKey);
      expect(small.status).toBe(200);
      expect(small.body.warnings.some((warning) => warning.code === 'idempotency_entry_oversize')).toBe(false);
      let idempotency = await statusLedger(harness);
      expect(idempotency.ledger).toMatchObject({ entries: 1, oversize: 0, rejected: 0 });

      const bigBody = Array.from({ length: 8 }, (_, index) => observation(`big_entry_${index}`));
      const bigKey = 'entry-big-key';
      const big = await postWrite(harness, bigBody, bigKey);
      expect(big.status).toBe(200);
      expect(big.body.data.created).toBe(8);
      const warning = big.body.warnings.find((entry) => entry.code === 'idempotency_entry_oversize');
      expect(warning).toBeTruthy();
      expect(warning.bytes).toBeGreaterThan(1024);
      expect(warning.maxEntryBytes).toBe(1024);
      idempotency = await statusLedger(harness);
      expect(idempotency.ledger).toMatchObject({ entries: 1, oversize: 1, rejected: 1 });
      const persisted = JSON.parse(await readFile(harness.ledgerFile, 'utf-8'));
      expect(JSON.stringify(persisted)).not.toContain('entry-big-key');

      const retry = await postWrite(harness, bigBody, bigKey);
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(false);
      expect(retry.body.data.created).toBe(0);
      expect(retry.body.data.duplicates).toBe(8);
      expect(retry.body.warnings.some((entry) => entry.code === 'idempotency_entry_oversize')).toBe(true);
      idempotency = await statusLedger(harness);
      expect(idempotency.ledger).toMatchObject({ entries: 1, oversize: 2, rejected: 2 });

      const replaySmall = await postWrite(harness, smallBody, smallKey);
      expect(replaySmall.body.data.replayed).toBe(true);
    } finally {
      await harness.close();
    }
  });
});

describe('capability HTTP body 上限', () => {
  function requestEarly413(base, path, { token, headers = {}, preBody = null } = {}) {
    const url = new URL(`${base}${path}`);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        fn(value);
      };
      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          ...headers,
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          finish(resolve, { status: res.statusCode, headers: res.headers, body: json });
        });
      });
      req.on('error', () => {}); // destroy 后的 socket error 不作为用例失败
      timer = setTimeout(() => {
        finish(reject, new Error('超限请求体未在读取阶段被拒绝（旧行为会等待完整 body）'));
      }, 5000);
      timer.unref?.();
      if (preBody) req.write(preBody);
      else req.flushHeaders();
      // 故意不 end：若服务端等完整 body 才校验，这里永远拿不到 413。
    });
  }

  it('声明的 content-length 超限时不等 body 就 413；chunked 超限在读满 2 MiB 时立即 413', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ledger-budget-http-'));
    let server = null;
    try {
      server = await startHttpServer({
        home,
        app,
        service,
        config: {
          deviceId: 'device-ledger-budget',
          memoryRuntime: { enabled: true },
          sync: { namespaces: [] },
          mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
        },
        buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
        host: '127.0.0.1',
        port: 0,
        auth: 'none',
      });
      const base = `http://127.0.0.1:${server.port}`;
      const token = (await readCapabilityToken({ home, env: {} }))?.token;
      expect(typeof token).toBe('string');
      const limit = 2 * 1024 * 1024;

      // 1) declared：只发 headers（content-length=8 MiB），不发送 body。
      //    旧实现会等 body 结束，永远无法在此刻返回；新实现读取前即 413。
      const declared = await requestEarly413(base, capability('/write'), {
        token,
        headers: { 'content-length': String(8 * 1024 * 1024) },
      });
      expect(declared.status).toBe(413);
      expect(declared.body.error.code).toBe('payload_too_large');
      expect(declared.body.error.details.maxBodyBytes).toBe(limit);
      expect(declared.headers['x-mebular-capability-version']).toBe('1');

      // 2) chunked：写入 3 MiB 但故意不 end；应在累计超过 2 MiB 时立即 413。
      const chunked = await requestEarly413(base, capability('/write'), {
        token,
        preBody: Buffer.alloc(3 * 1024 * 1024, 'x'),
      });
      expect(chunked.status).toBe(413);
      expect(chunked.body.error.code).toBe('payload_too_large');

      // 服务未被超限请求卡死；计数只读可见。
      const status = await request(base, capability('/status?actor=user'), { token });
      expect(status.status).toBe(200);
      expect(status.body.data.idempotency.body.maxBytes).toBe(limit);
      expect(status.body.data.idempotency.body.rejected).toBeGreaterThanOrEqual(2);
      expect(status.body.data.idempotency.ledger.entries).toBe(0);
    } finally {
      await server?.close().catch(() => undefined);
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('ledger-only 受限内存', () => {
  it('子进程 --max-old-space-size=64 下持续写入大结果仍被账本预算钉住', async () => {
    const harnessPath = fileURLToPath(new URL('./fixtures/ledger-oom-harness.mjs', import.meta.url));
    const registerPath = fileURLToPath(new URL('./fixtures/ledger-core-register.mjs', import.meta.url));
    const coreDist = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
    const home = await mkdtemp(join(tmpdir(), 'ledger-oom-'));
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--max-old-space-size=64',
        '--import',
        // --import 在 Windows 必须是 file:// URL；入口仍用平台路径（Node CLI 不接受 file: 入口）。
        pathToFileURL(registerPath).href,
        harnessPath,
      ], {
        env: {
          ...process.env,
          MEBULAR_CORE_DIST: coreDist,
          LEDGER_HOME: home,
          LEDGER_BUDGET_BYTES: String(1024 * 1024),
          LEDGER_ENTRY_BYTES: String(400 * 1024),
          LEDGER_REQUESTS: '220',
          LEDGER_RESULT_TEXT_BYTES: String(256 * 1024),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('ledger OOM harness 超时'));
      }, 120_000);
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf-8'); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf-8'); });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });
    try {
      if (result.code !== 0) {
        throw new Error(`ledger OOM harness 退出 code=${result.code} signal=${result.signal}\n${result.stderr}\n${result.stdout}`);
      }
      expect({ code: result.code, signal: result.signal }).toEqual({ code: 0, signal: null });
      const lines = result.stdout.trim().split('\n').filter(Boolean);
      const summary = JSON.parse(lines.at(-1));
      expect(summary.requests).toBe(220);
      expect(summary.entries).toBeGreaterThan(0);
      expect(summary.bytes).toBeLessThanOrEqual(1024 * 1024);
      expect(summary.entries).toBeLessThanOrEqual(8);
      expect(summary.heapUsed).toBeLessThan(64 * 1024 * 1024);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);
});
