#!/usr/bin/env node
// P1b-1 write-path performance probe (manual, not part of CI).
//
// This is single-process, single-writer evidence only. It is not a default-on
// claim and not a 300-concurrent-client benchmark.
//
// Scenario: 10k same-domain legacy-shaped facts, then repeated 100-item
// non-entity capability /write batches with requestId + Idempotency-Key.
// Reports p50/p95/max latency, storage.listNodes scan count, and the share of
// time spent inside MemoryService.writeRecords (lock + dedupe index + graph
// create + relatedTo + vector index). No vector index and no relatedTo are
// configured, so those costs are expected to be ~0 in this probe.

import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../packages/mcp/src/memory-runtime-token.mjs';
import { withWritePermit } from './lib/write-permit.mjs';

const SEED_NODES = Number(process.env.PROBE_SEED_NODES ?? 10_000);
const BATCH_ITEMS = Number(process.env.PROBE_BATCH_ITEMS ?? 100);
const RUNS = Number(process.env.PROBE_RUNS ?? 5);
const DOMAIN = 'agent:probe';
const agent = { type: 'agent', agentId: 'probe' };

function request(base, path, { method = 'POST', body, token, headers = {} } = {}) {
  const url = new URL(`${base}${path}`);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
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
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function randomId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const home = await mkdtemp(join(tmpdir(), 'p1b1-probe-'));
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedToken = process.env.MEBULAR_CAPABILITY_TOKEN;
process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
delete process.env.MEBULAR_CAPABILITY_TOKEN;

let app;
let server;
try {
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-probe',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  const service = new MemoryService(app);

  console.log(`[probe] seeding ${SEED_NODES} facts in ${DOMAIN} ...`);
  const seedStarted = performance.now();
  await withWritePermit(app, async (permit, session) => {
    for (let index = 0; index < SEED_NODES; index += 1) {
      await app.graph.createNode('fact', {
        subject: 'seed',
        predicate: 'value',
        object: `seed-${index}`,
      }, undefined, {
        namespace: DOMAIN,
        metadata: { kind: 'fact', contentHash: `sha256:seed-${index}` },
      }, permit);
      if ((index + 1) % 25 === 0) session.renewProgress();
    }
  }, { mode: 'progress' });
  console.log(`[probe] seed done in ${(performance.now() - seedStarted).toFixed(0)}ms`);

  const originalListNodes = app.storage.listNodes.bind(app.storage);
  let scanCalls = 0;
  app.storage.listNodes = async (filter) => {
    scanCalls += 1;
    return originalListNodes(filter);
  };
  const originalWriteRecords = service.writeRecords.bind(service);
  let writeRecordsCalls = 0;
  let writeRecordsMs = 0;
  service.writeRecords = async (...args) => {
    const started = performance.now();
    try {
      return await originalWriteRecords(...args);
    } finally {
      writeRecordsCalls += 1;
      writeRecordsMs += performance.now() - started;
    }
  };

  server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-probe',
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
  if (typeof token !== 'string') throw new Error('capability token unavailable');

  const runBatch = async (run) => {
    const requestId = `probe-req-${run}-${randomId()}`;
    const items = Array.from({ length: BATCH_ITEMS }, (_, index) => ({
      clientItemId: `probe-client-${run}-${index}-${randomId()}`.slice(0, 120),
      domain: DOMAIN,
      kind: 'fact',
      content: {
        subject: 'batch',
        predicate: 'value',
        object: `batch-${run}-${index}-${randomId()}`,
      },
      provenance: { source: 'runtime', extractor: 'heuristic' },
    }));
    const scansBefore = scanCalls;
    const writesBefore = writeRecordsCalls;
    const writeMsBefore = writeRecordsMs;
    const started = performance.now();
    const response = await request(base, '/internal/memory/v1/write', {
      token,
      body: { actor: agent, requestId, items },
      headers: { 'idempotency-key': `probe-idem-${requestId}`.slice(0, 120) },
    });
    const elapsedMs = performance.now() - started;
    if (response.status !== 200 || response.body?.ok !== true) {
      throw new Error(`batch failed: status=${response.status} body=${response.text.slice(0, 500)}`);
    }
    const data = response.body.data;
    if (data.failed !== 0 || data.created !== BATCH_ITEMS) {
      throw new Error(`unexpected batch counts: ${JSON.stringify({
        created: data.created, duplicates: data.duplicates, failed: data.failed,
      })}`);
    }
    return {
      elapsedMs,
      scans: scanCalls - scansBefore,
      writeRecordsCalls: writeRecordsCalls - writesBefore,
      writeRecordsMs: writeRecordsMs - writeMsBefore,
      handlerOverheadMs: elapsedMs - (writeRecordsMs - writeMsBefore),
    };
  };

  await runBatch('warmup');
  const samples = [];
  for (let run = 0; run < RUNS; run += 1) {
    samples.push(await runBatch(run));
  }
  const sorted = [...samples].map((sample) => sample.elapsedMs).sort((a, b) => a - b);
  const summary = {
    seedNodes: SEED_NODES,
    batchItems: BATCH_ITEMS,
    runs: RUNS,
    latencyMs: {
      p50: Number(percentile(sorted, 50).toFixed(1)),
      p95: Number(percentile(sorted, 95).toFixed(1)),
      max: Number(Math.max(...sorted).toFixed(1)),
      samples: sorted.map((value) => Number(value.toFixed(1))),
    },
    scansPerBatch: samples.map((sample) => sample.scans),
    writeRecordsCallsPerBatch: samples.map((sample) => sample.writeRecordsCalls),
    avgWriteRecordsMsPerBatch: Number((samples.reduce((sum, sample) => sum + sample.writeRecordsMs, 0) / samples.length).toFixed(1)),
    avgHandlerOverheadMsPerBatch: Number((samples.reduce((sum, sample) => sum + sample.handlerOverheadMs, 0) / samples.length).toFixed(1)),
    vectorIndex: Boolean(app.semanticVectorIndex),
    relatedTo: false,
  };
  console.log(`[probe] ${JSON.stringify(summary, null, 2)}`);
} finally {
  await server?.close().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedToken;
  await rm(home, { recursive: true, force: true });
}
