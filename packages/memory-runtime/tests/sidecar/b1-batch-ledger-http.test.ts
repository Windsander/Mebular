// B1 PR-3b sidecar HTTP batch ledger: write-ahead intents, pending recovery,
// prewrite_rejected vs terminal, joint non-receipt proof, proxy routes and
// fail-closed ledger unavailability.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  close: () => Promise<void>;
}

const harnesses: Harness[] = [];

async function setup(options: { corruptLedger?: boolean; now?: () => number; home?: string } = {}): Promise<Harness> {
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
  const runtime = new SettlementRuntime({
    config,
    local,
    client,
    identity,
    policy: defaultSidecarPolicy(),
    autoStartReplayer: false,
    now,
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
}): Record<string, unknown> {
  return {
    requestId: options.requestId,
    agentId: options.agentId ?? 'opencode',
    agentName: 'OpenCode',
    threadId: 'th_batch_http',
    extractor: options.extractor ?? 'host',
    chunks: [{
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

  it('filters deleted staging chunks and outbox items using the local deletion ledger mirror', async () => {
    const harness = await setup();
    const ledgerPath = join(harness.dataDir, 'deletion-ledger.jsonl');
    await writeFile(ledgerPath, `${JSON.stringify({
      recordType: 'deletion',
      ledgerVersion: 1,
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
    })}\n`, { mode: 0o600 });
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

    const enqueued = await harness.local.outbox.enqueue({
      id: 'ob_del_filter_1',
      requestId: 'req_del_filter_1',
      endpoint: '/write',
      method: 'POST',
      body: {
        requestId: 'req_del_filter_1',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [
          { clientItemId: 'ci_deleted', domain: 'agent:opencode', kind: 'fact', content: { subject: 'user', predicate: 'note', object: 'deleted' } },
          { clientItemId: 'ci_kept', domain: 'agent:opencode', kind: 'fact', content: { subject: 'user', predicate: 'note', object: 'kept' } },
        ],
      },
      createdAt: 1_700_000_000_000,
      meta: { kind: 'record' },
    });
    expect(enqueued.duplicate).toBe(false);
    const decision = await harness.runtime.ingest.prepareOutboxReplayForDeletion(enqueued.item);
    expect(decision).toEqual({ action: 'settled' });
    const active = await harness.local.outbox.list();
    // Direct hook call enqueues the filtered replacement; the real replayer then
    // settles the old leased item (idempotency/lease completion is covered elsewhere).
    const replacement = active.find((item) => item.requestId !== 'req_del_filter_1');
    expect(replacement).toBeTruthy();
    const body = replacement?.body as { items?: Array<{ clientItemId?: string }> } | undefined;
    expect(body?.items?.map((item) => item.clientItemId)).toEqual(['ci_kept']);
    expect(harness.runtime.ingest.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(2);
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
