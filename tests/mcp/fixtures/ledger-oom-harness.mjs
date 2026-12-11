// OOM MR-1 ledger-only 受限内存 harness（child process）。
// 真实 HTTP + 真实 FS + 真实 capability handler；只把 MemoryService.writeDetails
// 换成固定大结果，用来隔离“账本缓存”这一项内存来源，不触碰真实图/同步。
import http from 'node:http';
import { createMemoryCapabilityHandler } from '../../../packages/mcp/src/memory-capability.mjs';

const home = process.env.LEDGER_HOME;
const budgetBytes = Number(process.env.LEDGER_BUDGET_BYTES);
const entryBytes = Number(process.env.LEDGER_ENTRY_BYTES);
const requestCount = Number(process.env.LEDGER_REQUESTS);
const resultTextBytes = Number(process.env.LEDGER_RESULT_TEXT_BYTES);
const token = 'ledger-oom-harness-token-0123456789';

if (!home || !Number.isFinite(budgetBytes) || !Number.isFinite(entryBytes)
  || !Number.isFinite(requestCount) || !Number.isFinite(resultTextBytes)) {
  console.error('missing harness env');
  process.exit(2);
}

let sequence = 0;
const service = {
  async writeDetails(inputs) {
    sequence += 1;
    const results = inputs.map((input, index) => ({
      clientItemId: input.clientItemId,
      status: 'created',
      id: `id-${sequence}-${index}`,
      domain: input.domain,
      detailKind: input.detailKind,
      contentHash: input.contentHash,
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      text: 'y'.repeat(resultTextBytes),
    }));
    return {
      results,
      created: results.length,
      duplicates: 0,
      failed: 0,
      partial: false,
      evicted: [],
    };
  },
};

const handler = createMemoryCapabilityHandler({
  home,
  getConfig: () => ({ memoryRuntime: { enabled: true } }),
  getService: () => service,
  getApp: () => null,
  getIdentity: () => ({ userId: 'user', deviceId: 'device-ledger-oom' }),
  env: { MEBULAR_CAPABILITY_TOKEN: token },
  idempotencyMaxBytes: budgetBytes,
  idempotencyMaxEntryBytes: entryBytes,
  idempotencyMaintenanceIntervalMs: 60_000,
  setIntervalFn: () => ({ unref() {} }),
  clearIntervalFn: () => {},
});

function request(base, path, { method = 'GET', body, headers = {} } = {}) {
  const url = new URL(`${base}${path}`);
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json' } : {}),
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
        resolve({ status: res.statusCode, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const handled = await handler({ req, res, url, body: Buffer.concat(chunks) });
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

try {
  for (let index = 0; index < requestCount; index += 1) {
    const response = await request(base, '/internal/memory/v1/detail', {
      method: 'POST',
      headers: { 'idempotency-key': `oom-detail-${index}` },
      body: {
        actor: { type: 'user' },
        op: 'write',
        items: [{
          clientItemId: `oom_detail_${index}`,
          domain: 'default',
          detailKind: 'raw_chunk',
          role: 'user',
          recordIds: ['record-1'],
          text: 'tiny',
        }],
      },
    });
    if (response.status !== 200) {
      console.error(`request ${index} failed: ${response.status} ${response.text.slice(0, 200)}`);
      process.exit(1);
    }
  }

  const status = await request(base, '/internal/memory/v1/status?actor=user');
  if (status.status !== 200) {
    console.error(`status failed: ${status.status} ${status.text.slice(0, 200)}`);
    process.exit(1);
  }
  const ledger = status.body.data.idempotency.ledger;
  process.stdout.write(`${JSON.stringify({
    requests: requestCount,
    entries: ledger.entries,
    bytes: ledger.bytes,
    maxBytes: ledger.maxBytes,
    evictions: ledger.evictions,
    oversize: ledger.oversize,
    heapUsed: process.memoryUsage().heapUsed,
    rss: process.memoryUsage().rss,
  })}\n`);
  await new Promise((resolve) => server.close(resolve));
  process.exit(0);
} catch (error) {
  console.error(error?.stack ?? String(error));
  process.exit(1);
}
