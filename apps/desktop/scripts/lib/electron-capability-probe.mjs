// Run under the packaged Electron executable with ELECTRON_RUN_AS_NODE=1.
// args: <resourcesDir> <expectedMode: sqlite|l1-only>
// Exercises the real packaged capability HTTP path (idempotency L2/L1-only disclosure).

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKER = 'MEBULAR_D_CAPABILITY_PROBE:';

function fail(message) {
  throw new Error(message);
}

async function request(base, path, { method = 'GET', body, headers = {}, token } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const url = new URL(base + path);
  return new Promise((resolvePromise, reject) => {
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
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolvePromise({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const warningCodes = (body) => (Array.isArray(body?.warnings) ? body.warnings : [])
  .map((entry) => (typeof entry === 'string' ? entry : entry?.code))
  .filter((entry) => typeof entry === 'string');

async function main() {
  const resources = process.argv[2];
  const expectedMode = process.argv[3];
  if (!resources) fail('resources dir required');
  if (expectedMode !== 'sqlite' && expectedMode !== 'l1-only') fail(`invalid expected mode: ${String(expectedMode)}`);

  const importFrom = (relative) => import(pathToFileURL(join(resources, relative)).href);
  const core = await importFrom('node_modules/@mebular/core/dist/index.js');
  const { startHttpServer } = await importFrom('node_modules/@mebular/core/packages/mcp/src/serve.mjs');
  const { readCapabilityToken } = await importFrom('node_modules/@mebular/core/packages/mcp/src/memory-runtime-token.mjs');
  const { IdentityManager, Mebular, MemoryService } = core;

  const home = mkdtempSync(join(tmpdir(), 'mebular-d-cap-probe-'));
  let server = null;
  let app = null;
  try {
    process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
    delete process.env.MEBULAR_CAPABILITY_TOKEN;
    const master = await new IdentityManager().generateUserMasterKey();
    app = new Mebular({
      storagePath: join(home, 'store.jsonl'),
      deviceId: 'device-d-probe',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      sync: { autoSync: false },
    });
    await app.initialize();
    const service = new MemoryService(app);
    server = await startHttpServer({
      home,
      app,
      service,
      config: {
        deviceId: 'device-d-probe',
        memoryRuntime: { enabled: true },
        sync: { namespaces: [] },
        mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
      },
      buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
      host: '127.0.0.1',
      port: 0,
      auth: 'none',
      manageMemoryRuntime: false,
    });
    const base = `http://127.0.0.1:${server.port}`;
    const tokenRecord = await readCapabilityToken({ home, env: process.env });
    if (!tokenRecord?.token) fail('capability token 不可读');
    const token = tokenRecord.token;
    const headers = { 'idempotency-key': 'd-probe-key', 'x-mebular-idempotency-scope': '2' };
    const body = {
      actor: { type: 'user' },
      items: [{
        clientItemId: 'd-probe-client',
        domain: 'default',
        kind: 'fact',
        content: { subject: 'project', predicate: 'probe', object: 'd-electron-abi146' },
        provenance: { source: 'runtime', extractor: 'heuristic' },
      }],
    };
    const post = (path, payload, extra = {}) => request(base, `/internal/memory/v1${path}`, {
      method: 'POST', body: payload, headers: { ...headers, ...extra }, token,
    });
    const first = await post('/write', body);
    if (first.status !== 200) fail(`第一次 write HTTP ${first.status}: ${first.text.slice(0, 300)}`);
    const replay = await post('/write', body);
    if (replay.status !== 200) fail(`重放 write HTTP ${replay.status}: ${replay.text.slice(0, 300)}`);
    const status = await request(base, '/internal/memory/v1/status?actor=user', { token });
    if (status.status !== 200) fail(`status HTTP ${status.status}: ${status.text.slice(0, 300)}`);
    const store = status.body?.data?.idempotency?.store ?? null;
    const sqliteFile = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    const summary = {
      expectedMode,
      actualMode: store?.mode ?? null,
      firstStatus: first.status,
      replayStatus: replay.status,
      replayed: replay.body?.data?.replayed === true,
      firstHeader: typeof first.headers['x-mebular-idempotency'] === 'string' ? first.headers['x-mebular-idempotency'] : null,
      replayHeader: typeof replay.headers['x-mebular-idempotency'] === 'string' ? replay.headers['x-mebular-idempotency'] : null,
      firstWarnings: warningCodes(first.body),
      replayWarnings: warningCodes(replay.body),
      sqliteAvailable: store?.sqlite?.available === true,
      sqliteProvider: typeof store?.sqlite?.provider === 'string' ? store.sqlite.provider : null,
      sqliteReason: store?.sqlite?.reason ?? null,
      statusHeader: typeof status.headers['x-mebular-idempotency'] === 'string'
        ? status.headers['x-mebular-idempotency'] : null,
      statusWarnings: Array.isArray(status.body?.data?.idempotency?.warnings)
        ? status.body.data.idempotency.warnings : [],
      sqliteFileExists: existsSync(sqliteFile),
    };
    if (summary.actualMode !== expectedMode) fail(`store mode ${String(summary.actualMode)} != ${expectedMode}`);
    if (summary.replayed !== true) fail('L1/L2 重放未标记 replayed=true');
    if (expectedMode === 'sqlite') {
      if (!summary.sqliteAvailable) fail('sqlite 模式 sqlite.available 应为 true');
      if (!summary.sqliteFileExists) fail('sqlite 模式未创建 L2 文件');
      if (!summary.sqliteProvider) fail('sqlite 模式缺少 store.sqlite.provider');
      if (summary.firstWarnings.includes('idempotency_l1_only')
        || summary.replayWarnings.includes('idempotency_l1_only')
        || summary.statusWarnings.includes('idempotency_l1_only')) {
        fail('sqlite 模式不应披露 idempotency_l1_only');
      }
    } else {
      if (summary.firstHeader !== 'unavailable' || summary.replayHeader !== 'unavailable') fail('L1-only keyed 响应缺少 x-mebular-idempotency: unavailable');
      if (!summary.firstWarnings.includes('idempotency_l1_only') || !summary.replayWarnings.includes('idempotency_l1_only')) fail('L1-only 响应缺少 idempotency_l1_only warning');
      if (summary.sqliteAvailable) fail('L1-only 模式 sqlite.available 应为 false');
      if (summary.sqliteReason !== 'native_module_unavailable') fail(`L1-only sqlite.reason=${String(summary.sqliteReason)}`);
      if (!summary.statusWarnings.includes('idempotency_l1_only')) fail('L1-only /status warnings 缺少 idempotency_l1_only');
      if (summary.sqliteFileExists) fail('L1-only 模式不得创建 L2 SQLite 文件');
    }
    console.log(`${MARKER}${JSON.stringify(summary)}`);
  } finally {
    await server?.close?.().catch(() => undefined);
    await app?.shutdown?.().catch(() => undefined);
    try { rmSync(home, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }
}

main().catch((error) => {
  console.error(String(error?.stack ?? error?.message ?? error));
  process.exit(1);
});
