// B1 PR-3b sidecar HTTP batch ledger: write-ahead intents, pending recovery,
// prewrite_rejected vs terminal, joint non-receipt proof, proxy routes and
// fail-closed ledger unavailability.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import { CapabilityClient } from '../../src/sidecar/capability-client.js';
import { defaultSidecarConfig } from '../../src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../src/sidecar/domains.js';
import { SidecarLocalLayer } from '../../src/sidecar/local-layer.js';
import { SidecarServer } from '../../src/sidecar/server.js';
import { SettlementRuntime } from '../../src/sidecar/settlement.js';
import { EXTRACTION_BATCH_LEDGER_FILE } from '../../src/sidecar/extraction-batch-ledger.js';
import { DiagnosticLog } from '../../src/sidecar/diagnostic-log.js';
import { canonicalJsonV1 } from '../../src/sidecar/hmac-canonical.js';

interface StubCapability {
  url: string;
  receiptQueries: Array<Record<string, unknown>>;
  pinRequests: Array<Record<string, unknown>>;
  deletionQueries: Array<Record<string, unknown>>;
  writeCalls: number;
  setReceiptMode: (mode: 'none' | 'seen' | 'compaction-none') => void;
  close: () => Promise<void>;
}

async function startStubCapability(): Promise<StubCapability> {
  const receiptQueries: Array<Record<string, unknown>> = [];
  const pinRequests: Array<Record<string, unknown>> = [];
  const deletionQueries: Array<Record<string, unknown>> = [];
  let receiptMode: 'none' | 'seen' | 'compaction-none' = 'none';
  let writeCalls = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try { body = raw ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { body = {}; }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (status: number, data: unknown) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, requestId: 'stub', capabilityVersion: 1, data, warnings: [], degraded: false }));
      };
      if (url.pathname === '/internal/memory/v1/receipts/query') {
        receiptQueries.push(body);
        const since = typeof body.since === 'number' ? body.since : 0;
        const baseWindow = {
          requestedSince: typeof body.since === 'number' ? body.since : null,
          effectiveSince: since,
          ledgerCreatedAt: 0,
          retentionWatermark: 0,
          hasCompaction: false,
          compactedBeforeCreatedAt: null,
          compactedBeforeSeq: 0,
          coverageStart: since,
          coverageEnd: Date.now(),
        };
        if (receiptMode === 'seen') {
          send(200, { status: 'seen', items: [{ requestId: 'seen_req', status: 'seen', createdAt: since }], queryWindow: baseWindow, pins: [] });
          return;
        }
        if (receiptMode === 'compaction-none') {
          send(200, {
            status: 'none',
            items: [],
            queryWindow: {
              ...baseWindow,
              hasCompaction: true,
              compactedBeforeCreatedAt: since,
              compactedBeforeSeq: 3,
              coverageStart: since + 1,
            },
            pins: [],
          });
          return;
        }
        send(200, { status: 'none', items: [], queryWindow: baseWindow, pins: [] });
        return;
      }
      if (url.pathname === '/internal/memory/v1/receipts/pin') {
        pinRequests.push(body);
        send(200, { status: 'active', pinId: 'pin_stub', leaseExpiresAt: 1, renewalSeq: 1 });
        return;
      }
      if (url.pathname === '/internal/memory/v1/deletions/query') {
        deletionQueries.push(body);
        send(200, {
          status: 'ok',
          ledgerState: 'healthy',
          matches: [],
          committed: [],
          pendingIntents: [],
          blocked: false,
        });
        return;
      }
      if (url.pathname === '/internal/memory/v1/write') {
        writeCalls += 1;
        send(200, {
          results: [],
          created: 0,
          duplicates: 0,
          failed: 0,
          partial: false,
          replayed: false,
        });
        return;
      }
      send(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/internal/memory/v1`,
    receiptQueries,
    pinRequests,
    deletionQueries,
    get writeCalls() { return writeCalls; },
    setReceiptMode(mode) { receiptMode = mode; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface Harness {
  home: string;
  dataDir: string;
  stub: StubCapability;
  local: SidecarLocalLayer;
  runtime: SettlementRuntime;
  server: SidecarServer;
  diagnostics?: DiagnosticLog;
  close: () => Promise<void>;
}

const harnesses: Harness[] = [];

async function setup(options: { corruptLedger?: boolean; now?: () => number; home?: string; withDiagnostics?: boolean } = {}): Promise<Harness> {
  const home = options.home ?? await mkdtemp(join(tmpdir(), 'b1-batch-http-'));
  dirsToCleanup.push(home);
  const dataDir = join(home, 'memory-runtime');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (options.corruptLedger) {
    await writeFile(join(dataDir, EXTRACTION_BATCH_LEDGER_FILE), '{"recordType":"batch","ledgerVersion":1,"seq":1,"prevHash":"broken"}\n', 'utf8');
  }
  const now = options.now ?? (() => 1_700_000_000_000);
  const local = new SidecarLocalLayer({ root: dataDir, now });
  await local.init();
  const stub = await startStubCapability();
  const client = new CapabilityClient({ baseUrl: stub.url, token: 'cap-token', retries: 0, retryDelayMs: 0 });
  const identity = { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' };
  const config = defaultSidecarConfig();
  config.http.port = 0;
  const diagnostics = options.withDiagnostics
    ? new DiagnosticLog({ dir: join(dataDir, 'diagnostic-logs'), now })
    : undefined;
  const runtime = new SettlementRuntime({
    config,
    local,
    client,
    identity,
    policy: defaultSidecarPolicy(),
    autoStartReplayer: false,
    now,
    ...(diagnostics ? { diagnostics } : {}),
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
  });
  await runtime.init();
  const server = new SidecarServer({
    config,
    hostToken: 'host-token',
    identity,
    getStatus: () => runtime.statusSnapshot({
      mode: 'immersive',
      identity,
      capability: { reachable: true, version: 1, lastOkAt: null, error: null },
      model: { configured: 'heuristic', active: 'heuristic', degraded: false, reason: null },
      limits: {
        maxChunkBytes: config.limits.maxChunkBytes,
        maxContextTokens: config.limits.maxContextTokens,
        maxRecall: config.limits.maxRecall,
      },
      warnings: [],
    }),
    ingest: runtime,
    namespaces: runtime,
    getDegraded: () => runtime.degraded,
    now,
  });
  await server.listen();
  const harness: Harness = {
    home, dataDir, stub, local, runtime, server,
    ...(diagnostics ? { diagnostics } : {}),
    close: async () => {
      await runtime.stop().catch(() => undefined);
      await server.close().catch(() => undefined);
      await stub.close().catch(() => undefined);
    },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.close();
  }
  for (const dir of dirsToCleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
const dirsToCleanup: string[] = [];
const LEDGER_GENESIS = '0'.repeat(64);

function canonicalSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function writeCanonicalDeletionLedger(dataDir: string, records: Array<Record<string, unknown>>): Promise<void> {
  let seq = 0;
  let prevHash = LEDGER_GENESIS;
  const meta = { recordType: 'meta', ledgerVersion: 1, schema: 1, createdAt: 1_700_000_000_000, seq: 0, prevHash: LEDGER_GENESIS };
  const metaChecksum = canonicalSha256(canonicalJsonV1(meta));
  const lines = [canonicalJsonV1({ ...meta, checksum: metaChecksum })];
  prevHash = metaChecksum;
  for (const record of records) {
    seq += 1;
    const base = { recordType: 'deletion', ledgerVersion: 1, seq, prevHash, ...record };
    base.seq = seq;
    base.prevHash = prevHash;
    const checksum = canonicalSha256(canonicalJsonV1(base));
    lines.push(canonicalJsonV1({ ...base, checksum }));
    prevHash = checksum;
  }
  await writeFile(join(dataDir, 'deletion-ledger.jsonl'), `${lines.join('\n')}\n`, { mode: 0o600 });
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: 'Bearer host-token', 'content-type': 'application/json', ...extra };
}

function b1Body(options: {
  batchId: string;
  requestId: string;
  candidates?: unknown[];
  extractor?: string;
  agentId?: string;
  text?: string;
  chunks?: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    requestId: options.requestId,
    agentId: options.agentId ?? 'opencode',
    agentName: 'OpenCode',
    threadId: 'th_batch_http',
    extractor: options.extractor ?? 'host',
    chunks: options.chunks ?? [{
      role: 'user',
      text: options.text ?? 'hello batch ledger',
      messageId: `m_${options.requestId}`,
      chunkIndex: 0,
    }],
    ...(options.candidates !== undefined ? { candidates: options.candidates } : {}),
    extraction: {
      batchId: options.batchId,
      promptVersion: 'b1-prompt-v1',
      schemaVersion: 'b1',
      inputPolicyVersion: 'b1-input-v1',
      redactionPolicyVersion: 'b1-rules-1',
      extractor: options.extractor ?? 'host',
      degraded: false,
      fallbackReason: null,
    },
  };
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = authHeaders()): Promise<{ status: number; body: any }> {
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

describe('sidecar batch ledger HTTP and proxy routes', () => {
  it('records completed batch terminal, exposes batches/:id and proxies receipts query/pin with host auth', async () => {
    const harness = await setup();
    const ok = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_comp_1', requestId: 'opc_comp_1_h', candidates: [], extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_comp_1_h' }),
    );
    expect(ok.status).toBe(200);
    expect(ok.body.data.extraction.status).toBe('completed');
    expect(harness.stub.writeCalls).toBe(0);

    const batch = await fetch(`${harness.server.url}/batches/b_comp_1?since=1700000000000`, { headers: authHeaders() });
    expect(batch.status).toBe(200);
    const batchBody = await batch.json() as any;
    expect(batchBody.data).toMatchObject({
      batchId: 'b_comp_1',
      state: 'terminal',
      terminal: true,
      terminalOutcome: 'completed',
      ledgerState: 'healthy',
    });
    expect(batchBody.data.createdAt).toBe(1_700_000_000_000);

    const unauth = await fetch(`${harness.server.url}/batches/b_comp_1`, { headers: { authorization: 'Bearer wrong' } });
    expect(unauth.status).toBe(401);

    const query = await postJson(`${harness.server.url}/receipts/query`, { requestIds: ['req_proxy'], since: 42 });
    expect(query.status).toBe(200);
    expect(query.body.data.status).toBe('none');
    expect(harness.stub.receiptQueries.at(-1)).toMatchObject({ requestIds: ['req_proxy'], since: 42 });

    const pin = await postJson(`${harness.server.url}/receipts/pin`, { action: 'acquire', holderId: 'h', requestIds: ['r'] });
    expect(pin.status).toBe(200);
    expect(pin.body.data.pinId).toBe('pin_stub');
    expect(harness.stub.pinRequests).toHaveLength(1);

    const deletions = await postJson(`${harness.server.url}/deletions/query`, { recordId: 'rec_proxy' });
    expect(deletions.status).toBe(200);
    expect(deletions.body.data).toMatchObject({ status: 'ok', blocked: false });
    expect(harness.stub.deletionQueries.at(-1)).toMatchObject({ recordId: 'rec_proxy' });
    const unauthDeletions = await fetch(`${harness.server.url}/deletions/query`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: JSON.stringify({ recordId: 'rec_proxy' }),
    });
    expect(unauthDeletions.status).toBe(401);
  });

  it('persists pendingExtractionId across crash/restart past 72h without expiring pending', async () => {
    let now = 1_700_000_000_000;
    const harness = await setup({ now: () => now });
    const pending = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_pend_1', requestId: 'opc_pend_1_h', extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_pend_1_h' }),
    );
    expect(pending.status).toBe(202);
    expect(pending.body.data.extraction.status).toBe('pending');
    const pendingExtractionId = pending.body.data.extraction.id;
    expect(typeof pendingExtractionId).toBe('string');

    const before = await fetch(`${harness.server.url}/batches/b_pend_1?since=1700000000000`, { headers: authHeaders() });
    const beforeBody = await before.json() as any;
    expect(beforeBody.data).toMatchObject({
      state: 'pending',
      pendingExtractionId,
      terminal: false,
      inflight: true,
    });
    await harness.close();
    harnesses.pop();

    now += 100 * 60 * 60 * 1000;
    const restarted = await setup({ now: () => now, home: harness.home });
    const after = await fetch(`${restarted.server.url}/batches/b_pend_1?since=1700000000000`, { headers: authHeaders() });
    const afterBody = await after.json() as any;
    expect(afterBody.data).toMatchObject({
      batchId: 'b_pend_1',
      state: 'pending',
      pendingExtractionId,
      ledgerState: 'healthy',
    });
  });

  it('records prewrite_rejected only for the first side-effect-free host attempt and allows fallback terminal', async () => {
    const harness = await setup();
    const missingSince = await fetch(`${harness.server.url}/batches/b_pre_1`, { headers: authHeaders() });
    expect(missingSince.status).toBe(200);
    expect((await missingSince.json() as any).data.reason).toBe('joint_proof_requires_since');

    const rejected = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_pre_1', requestId: 'opc_pre_1_h', agentId: 'bad id!', candidates: [], extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_pre_1_h' }),
    );
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.details).toMatchObject({
      attemptOutcome: 'prewrite_rejected',
      fallbackEligible: true,
      batchId: 'b_pre_1',
      requestId: 'opc_pre_1_h',
    });
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const afterReject = await fetch(`${harness.server.url}/batches/b_pre_1?since=1700000000000`, { headers: authHeaders() });
    const afterRejectBody = await afterReject.json() as any;
    expect(afterRejectBody.data).toMatchObject({ state: 'unknown', terminal: false, inflight: true, ledgerState: 'healthy' });
    expect(afterRejectBody.data.outcomes.h).toMatchObject({
      state: 'prewrite_rejected',
      outcome: 'prewrite_rejected',
      fallbackEligible: true,
    });

    const fallback = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_pre_1', requestId: 'opc_pre_1_fb', candidates: [], extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_pre_1_fb' }),
    );
    expect(fallback.status).toBe(200);
    const finalBatch = await fetch(`${harness.server.url}/batches/b_pre_1?since=1700000000000`, { headers: authHeaders() });
    const finalBody = await finalBatch.json() as any;
    expect(finalBody.data).toMatchObject({ state: 'terminal', terminalOutcome: 'completed' });
    expect(finalBody.data.outcomes.fb.state).toBe('terminal');
    expect(finalBody.data.outcomes.h.state).toBe('prewrite_rejected');

    // A later host request after terminal is ignored: first terminal wins, no
    // new staging/extraction/prewrite attempt outcome or fallbackEligible.
    const lateReject = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_pre_1', requestId: 'opc_pre_1_h2', agentId: 'bad id!', candidates: [], extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_pre_1_h2' }),
    );
    expect(lateReject.status).toBe(200);
    expect(lateReject.body.data.duplicate).toBe(true);
    expect(lateReject.body.data.warnings).toContain('batch_outcome_already_recorded');
    expect(lateReject.body.error).toBeUndefined();
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const afterLate = await fetch(`${harness.server.url}/batches/b_pre_1?since=1700000000000`, { headers: authHeaders() });
    const afterLateBody = await afterLate.json() as any;
    expect(afterLateBody.data).toMatchObject({ state: 'terminal', terminalOutcome: 'completed' });
    expect(afterLateBody.data.outcomes.fb.state).toBe('terminal');
    expect(afterLateBody.data.outcomes.h2).toBeUndefined();
  });

  it('returns not_found only under joint non-receipt proof and unknown for seen/compaction/staging/missing since', async () => {
    const harness = await setup();
    harness.stub.setReceiptMode('none');
    const notFound = await fetch(
      `${harness.server.url}/batches/b_missing_1?since=123&requestIds=opc_missing_h&clientItemIds=ci_1`,
      { headers: authHeaders() },
    );
    expect(notFound.status).toBe(404);
    const notFoundBody = await notFound.json() as any;
    expect(notFoundBody.error.code).toBe('not_found');
    expect(notFoundBody.error.details).toMatchObject({
      state: 'not_found',
      jointNonReceiptProof: true,
      stagingAbsent: true,
      outboxAbsent: true,
      receiptStatus: 'none',
      since: 123,
    });
    expect(harness.stub.receiptQueries.at(-1)).toMatchObject({
      batchIds: ['b_missing_1'],
      requestIds: ['opc_missing_h'],
      clientItemIds: ['ci_1'],
      since: 123,
    });

    harness.stub.setReceiptMode('seen');
    const seen = await fetch(`${harness.server.url}/batches/b_missing_1?since=123`, { headers: authHeaders() });
    expect(seen.status).toBe(200);
    const seenBody = await seen.json() as any;
    expect(seenBody.data).toMatchObject({ state: 'unknown', reason: 'receipt_seen', ledgerState: 'healthy' });

    harness.stub.setReceiptMode('compaction-none');
    const compaction = await fetch(`${harness.server.url}/batches/b_missing_t?since=123`, { headers: authHeaders() });
    expect(compaction.status).toBe(200);
    const compactionBody = await compaction.json() as any;
    expect(compactionBody.data).toMatchObject({ state: 'unknown', reason: 'receipt_coverage_insufficient' });

    harness.stub.setReceiptMode('none');
    const callsBefore = harness.stub.receiptQueries.length;
    const noSince = await fetch(`${harness.server.url}/batches/b_missing_2`, { headers: authHeaders() });
    expect(noSince.status).toBe(200);
    expect((await noSince.json() as any).data).toMatchObject({ state: 'unknown', reason: 'joint_proof_requires_since' });
    expect(harness.stub.receiptQueries.length).toBe(callsBefore);

    // Local staging evidence for the batch blocks not_found.
    await harness.local.putStagingChunk('cl_test', {
      schema: 1,
      id: 'rc_stage_batch_1',
      threadId: 'th_x',
      agentId: 'opencode',
      hostId: 'h_test',
      role: 'user',
      text: 'staged text',
      mime: 'text/plain',
      at: 1_700_000_000_000,
      contentHash: 'e'.repeat(64),
      redaction: { applied: false, rules: [] },
      expiresAt: 1_700_100_000_000,
      batchId: 'b_missing_3',
      requestId: 'opc_missing_3_h',
    });
    const staging = await fetch(`${harness.server.url}/batches/b_missing_3?since=123`, { headers: authHeaders() });
    expect(staging.status).toBe(200);
    expect((await staging.json() as any).data).toMatchObject({ state: 'unknown', reason: 'staging_present', inflight: true });
    await harness.local.clearStaging(['rc_stage_batch_1']);

    // Local outbox evidence for the batch blocks not_found.
    await harness.local.outbox.enqueue({
      id: 'ob_batch_evidence_1',
      requestId: 'req_batch_evidence_1',
      endpoint: '/write',
      method: 'POST',
      body: { requestId: 'req_batch_evidence_1', items: [] },
      createdAt: 1_700_000_000_000,
      meta: { kind: 'record', batchId: 'b_missing_4' },
    });
    const outbox = await fetch(`${harness.server.url}/batches/b_missing_4?since=123`, { headers: authHeaders() });
    expect(outbox.status).toBe(200);
    expect((await outbox.json() as any).data).toMatchObject({ state: 'unknown', reason: 'outbox_present', inflight: true });
  });

  it('late HTTP _h/_fb after either terminal is ignored with no staging/extraction side effects; concurrent first terminal wins', async () => {
    const harness = await setup();
    const firstHost = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_late_http', requestId: 'opc_late_http_h', candidates: [], extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_late_http_h' }),
    );
    expect(firstHost.status).toBe(200);
    expect(firstHost.body.data.extraction.status).toBe('completed');
    const lateFallback = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_late_http', requestId: 'opc_late_http_fb', extractor: 'heuristic' }),
      authHeaders({ 'idempotency-key': 'opc_late_http_fb' }),
    );
    expect(lateFallback.status).toBe(200);
    expect(lateFallback.body.data.duplicate).toBe(true);
    expect(lateFallback.body.data.warnings).toContain('batch_outcome_already_recorded');
    expect(lateFallback.body.data.records).toEqual([]);
    expect(lateFallback.body.data.stagingChunkIds).toEqual([]);
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const summary = await fetch(`${harness.server.url}/batches/b_late_http?since=1700000000000`, { headers: authHeaders() });
    const summaryBody = await summary.json() as any;
    expect(summaryBody.data).toMatchObject({ state: 'terminal', terminalOutcome: 'completed' });
    expect(summaryBody.data.outcomes.fb).toBeUndefined();

    const [left, right] = await Promise.all([
      postJson(
        `${harness.server.url}/ingest`,
        b1Body({ batchId: 'b_concurrent', requestId: 'opc_concurrent_h', candidates: [], extractor: 'host' }),
        authHeaders({ 'idempotency-key': 'opc_concurrent_h' }),
      ),
      postJson(
        `${harness.server.url}/ingest`,
        b1Body({ batchId: 'b_concurrent', requestId: 'opc_concurrent_fb', extractor: 'heuristic' }),
        authHeaders({ 'idempotency-key': 'opc_concurrent_fb' }),
      ),
    ]);
    expect(left.status).toBe(200);
    expect(right.status).toBe(200);
    const duplicateCount = [left, right].filter((response) => response.body.data.duplicate === true).length;
    expect(duplicateCount).toBe(1);
    const concurrentSummary = await fetch(`${harness.server.url}/batches/b_concurrent?since=1700000000000`, { headers: authHeaders() });
    const concurrentBody = await concurrentSummary.json() as any;
    expect(concurrentBody.data).toMatchObject({ state: 'terminal', terminalOutcome: 'completed' });
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
  });

  it('filters deleted staging chunks and reports deletion audit using the canonical local mirror', async () => {
    const harness = await setup({ withDiagnostics: true });
    await writeCanonicalDeletionLedger(harness.dataDir, [{
      event: 'committed',
      operationId: 'delop_1',
      tombstoneId: 'del_1',
      recordId: 'rec_deleted',
      scope: 'record',
      domain: 'agent:opencode',
      clientItemId: 'ci_deleted',
      batchIds: ['b_chunk_filter'],
      requestIds: ['req_deleted'],
      deletedAt: 1_700_000_000_000,
      reason: 'record_deleted',
    }]);
    const skipped = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_chunk_filter', requestId: 'opc_chunk_filter_h', candidates: [], extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_chunk_filter_h' }),
    );
    expect(skipped.status).toBe(200);
    expect(skipped.body.data.warnings).toContain('deleted_target_skipped');
    expect(skipped.body.data.accepted.chunks).toBe(0);
    expect(skipped.body.data.stagingChunkIds).toEqual([]);
    expect(harness.stub.writeCalls).toBe(0);
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    expect(harness.runtime.ingest.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(1);
  });

  it('P1-B completeExtraction physically purges deleted staging bodies for whole and partial hits', async () => {
    const harness = await setup();
    const c1 = `c_${'a'.repeat(40)}`;
    const c2 = `c_${'b'.repeat(40)}`;
    const pendingWhole = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({
        batchId: 'b_ext_whole_del',
        requestId: 'req_ext_whole_del',
        extractor: 'host',
        chunks: [{ role: 'user', text: 'secret-whole-deleted-text', messageId: 'm_w', chunkIndex: 0, sourceChunkId: c1 }],
      }),
      authHeaders({ 'idempotency-key': 'req_ext_whole_del' }),
    );
    expect(pendingWhole.status).toBe(202);
    const wholeExtractionId = pendingWhole.body.data.extraction.id;
    await writeCanonicalDeletionLedger(harness.dataDir, [{
      event: 'committed',
      operationId: 'delop_ext_whole',
      tombstoneId: 'del_ext_whole',
      scope: 'record',
      targetType: 'record',
      recordId: 'rec_ext_whole',
      domain: 'agent:opencode',
      batchIds: ['b_ext_whole_del'],
      deletedAt: 1_700_000_000_000,
      reason: 'record_deleted',
    }]);
    const wholeComplete = await postJson(
      `${harness.server.url}/extractions/${wholeExtractionId}`,
      { candidates: [] },
      authHeaders(),
    );
    expect(wholeComplete.status).toBe(200);
    expect(wholeComplete.body.data.extraction.status).toBe('failed');
    expect(wholeComplete.body.data.extraction.warnings).toContain('deleted_target_skipped');
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const stagingText = await readFile(join(harness.dataDir, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingText).not.toContain('secret-whole-deleted-text');

    // Partial hit: only matched chunk body is purged; kept chunk never leaks deleted text.
    const pendingPartial = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({
        batchId: 'b_ext_partial_del',
        requestId: 'req_ext_partial_del',
        extractor: 'host',
        chunks: [
          { role: 'user', text: 'secret-partial-deleted-text', messageId: 'm_p1', chunkIndex: 0, sourceChunkId: c1 },
          { role: 'user', text: 'keep-partial-staging-text', messageId: 'm_p2', chunkIndex: 1, sourceChunkId: c2 },
        ],
      }),
      authHeaders({ 'idempotency-key': 'req_ext_partial_del' }),
    );
    expect(pendingPartial.status).toBe(202);
    const partialExtractionId = pendingPartial.body.data.extraction.id;
    await writeCanonicalDeletionLedger(harness.dataDir, [{
      event: 'committed',
      operationId: 'delop_ext_partial',
      tombstoneId: 'del_ext_partial',
      scope: 'record',
      targetType: 'record',
      recordId: 'rec_ext_partial',
      domain: 'agent:opencode',
      sourceChunkIds: [c1],
      deletedAt: 1_700_000_000_000,
      reason: 'record_deleted',
    }]);
    const partialComplete = await postJson(
      `${harness.server.url}/extractions/${partialExtractionId}`,
      { candidates: [] },
      authHeaders(),
    );
    expect(partialComplete.status).toBe(200);
    expect(partialComplete.body.data.warnings).toContain('deleted_target_skipped');
    const remainingStaging = await harness.local.store.listStagingChunks({ includeExpired: true });
    expect(remainingStaging.some((chunk) => chunk.sourceChunkId === c1)).toBe(false);
    const stagingTextAfter = await readFile(join(harness.dataDir, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingTextAfter).not.toContain('secret-partial-deleted-text');
    expect(harness.runtime.ingest.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(1);
  });

  async function waitForDiagnostic(harness: Harness, needle: string): Promise<string> {
    const path = harness.diagnostics?.currentPath;
    if (!path) throw new Error('diagnostics missing');
    const deadline = Date.now() + 1500;
    for (;;) {
      try {
        const text = await readFile(path, 'utf8');
        if (text.includes(needle)) return text;
      } catch { /* not written yet */ }
      if (Date.now() >= deadline) {
        throw new Error(`diagnostic event not written: ${needle}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('P1-B real replayer lease+replayOnce partial deletion purges staging, rebatches new ids, finalizes extraction and audits', async () => {
    const harness = await setup({ withDiagnostics: true });
    const c1 = `c_${'d'.repeat(40)}`;
    const c2 = `c_${'e'.repeat(40)}`;
    const pending = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({
        batchId: 'b_replay_partial_del',
        requestId: 'req_replay_partial_del',
        extractor: 'host',
        chunks: [
          { role: 'user', text: 'secret-replay-deleted-text', messageId: 'm_r1', chunkIndex: 0, sourceChunkId: c1 },
          { role: 'user', text: 'keep-replay-staging-text', messageId: 'm_r2', chunkIndex: 1, sourceChunkId: c2 },
        ],
      }),
      authHeaders({ 'idempotency-key': 'req_replay_partial_del' }),
    );
    expect(pending.status).toBe(202);
    const extractionId = pending.body.data.extraction.id;
    const stagingChunkIds = pending.body.data.stagingChunkIds as string[];
    expect(stagingChunkIds).toHaveLength(2);
    await writeCanonicalDeletionLedger(harness.dataDir, [{
      event: 'committed',
      operationId: 'delop_replay_partial',
      tombstoneId: 'del_replay_partial',
      scope: 'record',
      targetType: 'record',
      recordId: 'rec_replay_deleted',
      domain: 'agent:opencode',
      clientItemId: 'ci_deleted_item',
      requestIds: ['req_deleted_old'],
      sourceChunkIds: [c1],
      deletedAt: 1_700_000_000_000,
      reason: 'record_deleted',
    }]);
    const original = await harness.local.outbox.enqueue({
      id: 'ob_replay_partial_del',
      requestId: 'req_outbox_partial',
      endpoint: '/write',
      method: 'POST',
      body: {
        requestId: 'req_outbox_partial',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [
          { clientItemId: 'ci_deleted_item', domain: 'agent:opencode', kind: 'fact', content: { subject: 'user', predicate: 'note', object: 'secret-replay-deleted-text' } },
          { clientItemId: 'ci_kept_item', domain: 'agent:opencode', kind: 'fact', content: { subject: 'user', predicate: 'note', object: 'keep-replay-staging-text' } },
        ],
      },
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_100_000_000,
      meta: {
        kind: 'record',
        stagingChunkIds,
        extractionIds: [extractionId],
        evidence: {
          ci_deleted_item: { stagingChunkIds: [stagingChunkIds[0]!], messageIds: ['m_r1'] },
          ci_kept_item: { stagingChunkIds: [stagingChunkIds[1]!], messageIds: ['m_r2'] },
        },
        clientItemIds: ['ci_deleted_item', 'ci_kept_item'],
        requestId: 'req_outbox_partial',
        clientItemId: 'ci_deleted_item',
        ledgerRequestId: 'req_deleted_old',
        capabilityScope: { v: 1, scopeHash: 'old-scope', route: 'write', requestId: 'req_outbox_partial', bodyHash: 'old-body' },
      } as any,
    });
    expect(original.duplicate).toBe(false);
    harness.runtime.replayer.start({ registerReader: false });
    let summary;
    try {
      summary = await harness.runtime.replayer.replayOnce();
    } finally {
      await harness.runtime.replayer.stop({ flushMs: 0 });
    }
    const active = await harness.local.outbox.list();
    expect(active.find((item) => item.id === 'ob_replay_partial_del')).toBeUndefined();
    expect(active).toHaveLength(1);
    const replacement = active[0]!;
    expect(replacement.requestId).not.toBe('req_outbox_partial');
    const replacementBody = replacement.body as { requestId?: string; items?: Array<{ clientItemId?: string }> };
    expect(replacementBody.requestId).toBe(replacement.requestId);
    expect(replacementBody.items).toHaveLength(1);
    const newClientId = replacementBody.items![0]!.clientItemId as string;
    expect(typeof newClientId).toBe('string');
    expect(newClientId).not.toBe('ci_kept_item');
    expect(newClientId).not.toBe('ci_deleted_item');
    expect((replacement.meta as any).clientItemIds).toEqual([newClientId]);
    expect((replacement.meta as any).requestId).toBeUndefined();
    expect((replacement.meta as any).clientItemId).toBeUndefined();
    expect((replacement.meta as any).ledgerRequestId).toBeUndefined();
    expect((replacement.meta as any).stagingChunkIds).toEqual([stagingChunkIds[1]!]);
    expect(Object.keys((replacement.meta as any).evidence)).toEqual([newClientId]);
    expect((replacement.meta as any).evidence[newClientId].stagingChunkIds).toEqual([stagingChunkIds[1]!]);
    expect((replacement.meta as any).capabilityScope?.requestId ?? replacement.requestId).toBe(replacement.requestId);
    const replacementText = JSON.stringify(replacement);
    expect(replacementText).not.toContain('ci_deleted_item');
    expect(replacementText).not.toContain('req_deleted_old');
    expect(replacementText).not.toContain('secret-replay-deleted-text');
    // Physical staging cleanup: only kept body remains; deleted body gone from store/file.
    const staging = await harness.local.store.listStagingChunks({ includeExpired: true });
    expect(staging.map((chunk) => chunk.sourceChunkId)).toEqual([c2]);
    const stagingText = await readFile(join(harness.dataDir, 'staging', 'chunks.jsonl'), 'utf8');
    expect(stagingText).not.toContain('secret-replay-deleted-text');
    expect(stagingText).toContain('keep-replay-staging-text');
    // Extraction stays pending linked to replacement; finalize cleanup ran.
    const extraction = await harness.runtime.ingest.getExtraction(extractionId);
    expect(extraction?.status).toBe('pending');
    expect(extraction?.warnings).toContain('replay_dependency_pending');
    expect(harness.runtime.ingest.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(1);
    expect(harness.stub.writeCalls).toBe(0);
    expect(summary?.remaining).toBe(1);
    const diagText = await waitForDiagnostic(harness, 'deletion_target_excluded');
    expect(diagText).toContain('deletion_target_excluded');
    expect(diagText).toContain('rebatched');
  });

  it('P1-B real replayer whole-hit deletion settles, cleans staging/extraction and never sends', async () => {
    const harness = await setup({ withDiagnostics: true });
    const c1 = `c_${'f'.repeat(40)}`;
    const pending = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({
        batchId: 'b_replay_whole_del',
        requestId: 'req_replay_whole_del',
        extractor: 'host',
        chunks: [{ role: 'user', text: 'secret-whole-replay-text', messageId: 'm_w1', chunkIndex: 0, sourceChunkId: c1 }],
      }),
      authHeaders({ 'idempotency-key': 'req_replay_whole_del' }),
    );
    expect(pending.status).toBe(202);
    const extractionId = pending.body.data.extraction.id;
    const stagingChunkIds = pending.body.data.stagingChunkIds as string[];
    await writeCanonicalDeletionLedger(harness.dataDir, [{
      event: 'committed',
      operationId: 'delop_replay_whole',
      tombstoneId: 'del_replay_whole',
      scope: 'record',
      targetType: 'record',
      recordId: 'rec_replay_whole',
      domain: 'agent:opencode',
      clientItemId: 'ci_whole_deleted',
      deletedAt: 1_700_000_000_000,
      reason: 'record_deleted',
    }]);
    await harness.local.outbox.enqueue({
      id: 'ob_replay_whole_del',
      requestId: 'req_outbox_whole',
      endpoint: '/write',
      method: 'POST',
      body: {
        requestId: 'req_outbox_whole',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{ clientItemId: 'ci_whole_deleted', domain: 'agent:opencode', kind: 'fact', content: { subject: 'user', predicate: 'note', object: 'secret-whole-replay-text' } }],
      },
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_100_000_000,
      meta: { kind: 'record', stagingChunkIds, extractionIds: [extractionId] },
    });
    harness.runtime.replayer.start({ registerReader: false });
    try {
      await harness.runtime.replayer.replayOnce();
    } finally {
      await harness.runtime.replayer.stop({ flushMs: 0 });
    }
    expect(await harness.local.outbox.list()).toHaveLength(0);
    expect(await harness.local.outbox.deadStats()).toMatchObject({ items: 0 });
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const stagingText = await readFile(join(harness.dataDir, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingText).not.toContain('secret-whole-replay-text');
    const extraction = await harness.runtime.ingest.getExtraction(extractionId);
    expect(extraction?.status).toBe('completed');
    expect(harness.stub.writeCalls).toBe(0);
    expect(harness.runtime.ingest.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(1);
    const diagText = await waitForDiagnostic(harness, 'deletion_target_excluded');
    expect(diagText).toContain('settled');
  });

  it('P1-C typed hash namespace keeps staging chunks with matching contentHash and true-shape detail recordIds never matches record targets', async () => {
    const harness = await setup();
    const text = `typed-hash-keep ${'k'.repeat(8)}`;
    const hex = canonicalSha256(text);
    await writeCanonicalDeletionLedger(harness.dataDir, [
      {
        event: 'committed', operationId: 'delop_hash_record', tombstoneId: 'del_hash_record',
        scope: 'record', targetType: 'record', recordId: 'rec_hash_other', domain: 'agent:opencode',
        clientItemId: 'ci_hash_other', sourceChunkIds: ['c_hash_other'],
        contentHash: hex, hashKind: 'record_semantic',
        deletedAt: 1_700_000_000_000, reason: 'record_deleted',
      },
      {
        event: 'committed', operationId: 'delop_hash_detail', tombstoneId: 'del_hash_detail',
        scope: 'detail', targetType: 'detail', detailId: 'det_hash_other', recordIds: ['rec_parent_only'],
        domain: 'agent:opencode', clientItemId: 'ci_hash_detail_other',
        contentHash: `sha256:${hex}`, hashKind: 'detail_text',
        deletedAt: 1_700_000_000_000, reason: 'detail_deleted',
      },
    ]);
    const sourceChunkId = `c_${'1'.repeat(40)}`;
    const response = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({
        batchId: 'b_typed_hash_keep', requestId: 'req_typed_hash_keep', extractor: 'host',
        chunks: [{ role: 'user', text, messageId: 'm_hash_keep', chunkIndex: 0, sourceChunkId }],
      }),
      authHeaders({ 'idempotency-key': 'req_typed_hash_keep' }),
    );
    expect(response.status).toBe(202);
    expect(response.body.data.warnings).not.toContain('deleted_target_skipped');
    expect(response.body.data.stagingChunkIds).toHaveLength(1);
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(1);
    const stagingText = await readFile(join(harness.dataDir, 'staging', 'chunks.jsonl'), 'utf8');
    expect(stagingText).toContain(text);
    expect(harness.runtime.ingest.stats().deletedTargetSkipped).toBe(0);
    // True-shape detail tombstone recordIds parent must not filter a record tombstone target
    // or detail item referencing parentId: enqueue detail item with recordIds [rec_hash_other]
    // but a new clientItemId/sourceChunkId; preflight allow must not treat recordIds as target.
    const detailBody = {
      requestId: 'req_detail_parent_alive',
      actor: { type: 'agent', agentId: 'opencode' },
      op: 'write',
      items: [{
        clientItemId: 'ci_detail_parent_new', domain: 'agent:opencode', detailKind: 'raw_chunk',
        threadId: 'th_parent_alive', recordIds: ['rec_parent_only'], role: 'user', messageId: 'm_parent',
        chunkIndex: 0, text: 'parent reference body', contentHash: `sha256:${canonicalSha256('parent reference body')}`,
        retentionClass: 'conversation',
        provenance: { source: 'runtime', writerType: 'agent', writerId: 'opencode', at: 1_700_000_000_000 },
      }],
    };
    await harness.local.outbox.enqueue({
      id: 'ob_detail_parent_alive', requestId: 'req_detail_parent_alive', endpoint: '/detail', method: 'POST',
      body: detailBody, createdAt: 1_700_000_000_000, expiresAt: 1_700_100_000_000,
      meta: { kind: 'detail', domain: 'agent:opencode', originCreatedAt: 1_700_000_000_000 },
    });
    const items = await harness.local.outbox.list();
    const decision = await harness.runtime.ingest.prepareOutboxReplayForDeletion(items[0]!);
    expect(decision.action).toBe('allow');
  });

  it('fails closed with unknown for corrupt ledger and 503 no side effects on new ingest', async () => {
    const harness = await setup({ corruptLedger: true });
    const batch = await fetch(`${harness.server.url}/batches/b_any?since=123`, { headers: authHeaders() });
    expect(batch.status).toBe(200);
    expect((await batch.json() as any).data).toMatchObject({
      state: 'unknown',
      ledgerState: 'unavailable',
      reason: 'ledger_unavailable',
    });
    const rejected = await postJson(
      `${harness.server.url}/ingest`,
      b1Body({ batchId: 'b_unavail', requestId: 'opc_unavail_h', candidates: [], extractor: 'host' }),
      authHeaders({ 'idempotency-key': 'opc_unavail_h' }),
    );
    expect(rejected.status).toBe(503);
    expect(rejected.body.error.code).toBe('ledger_unavailable');
    expect(harness.stub.writeCalls).toBe(0);
    expect(await harness.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
  });
});
