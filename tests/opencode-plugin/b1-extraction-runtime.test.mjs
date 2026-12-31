// W2 S3 plugin spool delivery invariants:
// (a) only HTTP 200 + body.status==='ok' marks delivered/removes from pending;
// (b) HTTP 409 deleted_tombstone_prevents_resurrection / scope_guard_incomplete
//     locally terminal-quarantines with the original record preserved for audit;
// (c) 503/pending/non-ok 200/transport errors defer with bounded backoff, never
//     drop, and never head-of-line block sibling entries;
// (d) existing capacity/dead-letter policy is not bypassed and quarantine is
//     exposed in observable stats. Also covers index.js wiring and status.
import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  B1_DELIVERY_BACKOFF_BASE_MS,
  B1_DELIVERY_BACKOFF_MAX_MS,
  B1_DELIVERY_ELIGIBLE_STATES,
  B1_DELIVERY_OUTCOMES,
  B1_DELIVERY_TERMINAL_CONFLICT_CODES,
  B1_SPOOL_TTL_MS,
  ExtractionSpool,
  classifySpoolDeliveryResponse,
  computeBatchIdentity,
  createFallbackMetadataInput,
  deliveryBackoffDelayMs,
  enrichChunksWithSourceIds,
  prepareBatchChunks,
} from '../../packages/opencode-plugin/extraction-spool.js';
import { createController } from '../../packages/opencode-plugin/index.js';

const T0 = 1_700_000_000_000;
const dirs = [];

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'b1-extraction-runtime-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch {
      // ignore
    }
  }
});

function chunksFor(threadId, text, messageId = 'm1', at = T0 - 1000) {
  const enriched = enrichChunksWithSourceIds({
    agentId: 'opencode',
    threadId,
    chunks: [{ messageId, role: 'user', chunkIndex: 0, text, at }],
  });
  return prepareBatchChunks({ agentId: 'opencode', threadId, chunks: enriched }).chunks;
}

function makeEntry(threadId, text, options = {}) {
  const now = options.now ?? T0;
  const chunks = options.chunks ?? chunksFor(threadId, text, options.messageId ?? 'm1', now - 1000);
  const identity = computeBatchIdentity({ agentId: 'opencode', threadId, chunks });
  const batchId = options.batchId ?? identity.batchId;
  return {
    schema: 1,
    batchId,
    requestIdH: options.requestIdH ?? `opc_${batchId.slice(2)}_h`,
    requestIdFb: options.requestIdFb ?? `opc_${batchId.slice(2)}_fb`,
    sessionKey: threadId,
    agentId: 'opencode',
    threadId,
    promptVersion: 'b1-prompt-v1',
    schemaVersion: 'b1',
    inputPolicyVersion: 'b1-input-v1',
    redactionPolicyVersion: 'b1-rules-1',
    createdAt: now,
    expiresAt: now + (options.ttlMs ?? B1_SPOOL_TTL_MS),
    cycleStartedAt: now,
    cycleDeadlineAt: Math.min(now + (options.ttlMs ?? B1_SPOOL_TTL_MS), now + 35_000),
    cycleAttempts: 0,
    totalCycles: 0,
    state: options.state ?? 'buffered',
    attempts: 0,
    nextAttemptAt: null,
    fallbackReason: null,
    chunks,
    candidatesEncoding: null,
    candidatesJson: null,
    candidatesBase64: null,
    candidatesHash: null,
    decision: null,
    ...(options.overrides ?? {}),
  };
}

function writeEntry(spool, entry, now = T0) {
  const result = spool.writeEntry(entry, { now });
  if (!result.ok) throw new Error(`writeEntry failed: ${result.reason}`);
  return result.entry;
}

describe('spool delivery response classification invariants', () => {
  it('marks delivered only on HTTP 200 with body.status === ok', () => {
    const delivered = classifySpoolDeliveryResponse({ status: 200, body: { status: 'ok' } });
    expect(delivered).toMatchObject({
      outcome: B1_DELIVERY_OUTCOMES.DELIVERED,
      delivered: true,
      quarantined: false,
      deferred: false,
    });
    for (const response of [
      { status: 201, body: { status: 'ok' } },
      { status: 204, body: { status: 'ok' } },
      { status: 200, body: { status: 'unavailable' } },
      { status: 200, body: { status: 'pending' } },
      { status: 200, body: { status: 'error' } },
      { status: 200, body: { ok: true, data: {} } },
      { status: 200, body: null },
      { status: 202, body: { status: 'ok' } },
      { status: 503, body: { status: 'unavailable' } },
      { status: 0, body: { status: 'unavailable' } },
      { status: 500, body: { status: 'ok' } },
      null,
      new Error('socket hang up'),
    ]) {
      const result = classifySpoolDeliveryResponse(response);
      expect(result.outcome).toBe(B1_DELIVERY_OUTCOMES.DEFERRED);
      expect(result.delivered).toBe(false);
      expect(result.deferred).toBe(true);
    }
  });

  it('quarantines only the two terminal 409 deletion guard codes', () => {
    expect(B1_DELIVERY_TERMINAL_CONFLICT_CODES).toEqual([
      'deleted_tombstone_prevents_resurrection',
      'scope_guard_incomplete',
    ]);
    for (const code of B1_DELIVERY_TERMINAL_CONFLICT_CODES) {
      for (const body of [
        { error: { code } },
        { code },
        { data: { error: { code } } },
      ]) {
        const result = classifySpoolDeliveryResponse({ status: 409, body });
        expect(result).toMatchObject({
          outcome: B1_DELIVERY_OUTCOMES.QUARANTINED,
          delivered: false,
          quarantined: true,
          deferred: false,
          code,
        });
      }
    }
    for (const body of [
      { error: { code: 'idempotency_conflict' } },
      { error: { code: 'mode_mismatch' } },
      { status: 'unavailable' },
      null,
    ]) {
      const result = classifySpoolDeliveryResponse({ status: 409, body });
      expect(result.outcome).toBe(B1_DELIVERY_OUTCOMES.DEFERRED);
      expect(result.quarantined).toBe(false);
    }
    // Non-409 status with a terminal deletion code is not a terminal quarantine.
    const wrongStatus = classifySpoolDeliveryResponse({
      status: 200,
      body: { error: { code: 'deleted_tombstone_prevents_resurrection' } },
    });
    expect(wrongStatus.outcome).toBe(B1_DELIVERY_OUTCOMES.DEFERRED);
  });

  it('classifier is stateless across repeated calls (no global regex state pollution)', () => {
    const responses = [
      { status: 200, body: { status: 'ok' } },
      { status: 409, body: { error: { code: 'deleted_tombstone_prevents_resurrection' } } },
      { status: 409, body: { error: { code: 'scope_guard_incomplete' } } },
      { status: 200, body: { status: 'unavailable' } },
      { status: 503, body: null },
    ];
    const expected = responses.map((response) => classifySpoolDeliveryResponse(response));
    for (let round = 0; round < 5; round += 1) {
      expect(responses.map((response) => classifySpoolDeliveryResponse(response))).toEqual(expected);
    }
    expect(expected.map((item) => item.outcome)).toEqual([
      'delivered',
      'quarantined',
      'quarantined',
      'deferred',
      'deferred',
    ]);
  });
});

describe('spool delivery state machine', () => {
  it('removes only delivered entries on 200 status ok and records delivery stats', async () => {
    const spool = new ExtractionSpool({ home: tempHome(), now: () => T0 });
    const entry = writeEntry(spool, makeEntry('ses_ok', 'I prefer dark theme'));
    const calls = [];
    const summary = await spool.deliverPending({
      now: T0 + 10,
      send: async (sent) => {
        calls.push(sent.batchId);
        return { status: 200, body: { status: 'ok' } };
      },
    });
    expect(calls).toEqual([entry.batchId]);
    expect(summary).toMatchObject({ attempted: 1, delivered: 1, quarantined: 0, deferred: 0 });
    expect(spool.getEntry(entry.batchId)).toBeNull();
    expect(spool.listQuarantinedEntries()).toHaveLength(0);
    expect(spool.stats.spoolDelivered).toBe(1);
    expect(spool.stats.spoolDeliveryQuarantined).toBe(0);
    expect(spool.snapshot().delivery).toMatchObject({ delivered: 1, quarantined: 0, deferred: 0 });
  });

  it('terminal-quarantines both 409 codes, preserves original record auditable, and stops resend', async () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => T0 });
    const entryA = writeEntry(spool, makeEntry('ses_q1', 'deleted target A', { batchId: `b_${'a'.repeat(40)}` }));
    const entryB = writeEntry(spool, makeEntry('ses_q2', 'incomplete scope B', { batchId: `b_${'b'.repeat(40)}` }));
    const entryC = writeEntry(spool, makeEntry('ses_ok', 'healthy sibling', { batchId: `b_${'c'.repeat(40)}` }));
    const calls = [];
    const summary = await spool.deliverPending({
      now: T0 + 10,
      send: async (sent) => {
        calls.push(sent.batchId);
        if (sent.batchId === entryA.batchId) {
          return { status: 409, body: { error: { code: 'deleted_tombstone_prevents_resurrection' } } };
        }
        if (sent.batchId === entryB.batchId) {
          return { status: 409, body: { error: { code: 'scope_guard_incomplete' } } };
        }
        return { status: 200, body: { status: 'ok' } };
      },
    });
    expect(calls).toEqual([entryA.batchId, entryB.batchId, entryC.batchId]);
    expect(summary).toMatchObject({ attempted: 3, delivered: 1, quarantined: 2, deferred: 0 });
    expect(spool.listEntries()).toHaveLength(0);
    expect(spool.getEntry(entryA.batchId)).toBeNull();
    expect(spool.getEntry(entryB.batchId)).toBeNull();
    expect(spool.getEntry(entryC.batchId)).toBeNull();

    const quarantined = spool.listQuarantinedEntries();
    expect(quarantined).toHaveLength(2);
    const qA = spool.getQuarantinedEntry(entryA.batchId);
    const qB = spool.getQuarantinedEntry(entryB.batchId);
    expect(qA).toMatchObject({
      status: 'quarantined',
      deliveryStatus: 'quarantined',
      delivered: false,
      terminal: true,
      code: 'deleted_tombstone_prevents_resurrection',
      httpStatus: 409,
    });
    expect(qB).toMatchObject({
      status: 'quarantined',
      delivered: false,
      code: 'scope_guard_incomplete',
    });
    expect(qA.originalEntry).toMatchObject({ batchId: entryA.batchId, state: 'buffered' });
    expect(qA.originalEntry.chunks[0].text).toBe('deleted target A');
    expect(qB.originalEntry.chunks[0].text).toBe('incomplete scope B');
    const files = spool.listQuarantinedEntries().map((record) => record.batchId);
    expect(files.sort()).toEqual([entryA.batchId, entryB.batchId].sort());
    const qFile = join(home, 'opencode-plugin-spool', 'quarantine', `${entryA.batchId}.json`);
    expect(JSON.parse(readFileSync(qFile, 'utf8')).originalEntry.chunks[0].text).toBe('deleted target A');
    if (process.platform !== 'win32') {
      expect(statSync(join(home, 'opencode-plugin-spool', 'quarantine')).mode & 0o777).toBe(0o700);
      expect(statSync(qFile).mode & 0o777).toBe(0o600);
    }

    // Quarantine is separate from delivered and never auto-resends.
    expect(spool.stats.spoolDelivered).toBe(1);
    expect(spool.stats.spoolDeliveryQuarantined).toBe(2);
    expect(spool.stats.spoolQuarantined).toBe(2);
    expect(spool.snapshot()).toMatchObject({
      entries: 0,
      quarantineCount: 2,
      deliveredCount: 1,
      delivery: { attempted: 3, delivered: 1, quarantined: 2, deferred: 0 },
    });
    let resendCalls = 0;
    const second = await spool.deliverPending({
      now: T0 + 20,
      send: async () => {
        resendCalls += 1;
        return { status: 200, body: { status: 'ok' } };
      },
    });
    expect(resendCalls).toBe(0);
    expect(second).toMatchObject({ attempted: 0, delivered: 0, quarantined: 0, deferred: 0 });
    expect(spool.getQuarantinedEntry(entryA.batchId)).not.toBeNull();
  });

  it('defers 503/pending/non-ok 200/transport errors with bounded backoff and no head-of-line blocking', async () => {
    const spool = new ExtractionSpool({ home: tempHome(), now: () => T0 });
    const entryA = writeEntry(spool, makeEntry('ses_a', 'first deferred', { batchId: `b_${'1'.repeat(40)}` }));
    const entryB = writeEntry(spool, makeEntry('ses_b', 'second delivered', { batchId: `b_${'2'.repeat(40)}` }));
    const calls = [];
    const summary = await spool.deliverPending({
      now: T0 + 10,
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      send: async (sent) => {
        calls.push(sent.batchId);
        if (sent.batchId === entryA.batchId) {
          return { status: 200, body: { status: 'unavailable' } };
        }
        return { status: 200, body: { status: 'ok' } };
      },
    });
    expect(calls).toEqual([entryA.batchId, entryB.batchId]);
    expect(summary).toMatchObject({ attempted: 2, delivered: 1, quarantined: 0, deferred: 1 });
    expect(spool.getEntry(entryB.batchId)).toBeNull();
    const deferred = spool.getEntry(entryA.batchId);
    expect(deferred).not.toBeNull();
    expect(deferred).toMatchObject({
      deliveryStatus: 'deferred',
      deliveryDeferred: true,
      deliveryAttempts: 1,
      lastDeliveryError: 'http_200:unavailable',
      lastDeliveryStatusCode: 200,
    });
    expect(deferred.nextAttemptAt).toBe(T0 + 10 + 100);

    // Backoff is respected: no send before nextAttemptAt.
    let callsBeforeDue = 0;
    const skipped = await spool.deliverPending({
      now: T0 + 50,
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      send: async () => {
        callsBeforeDue += 1;
        return { status: 200, body: { status: 'ok' } };
      },
    });
    expect(callsBeforeDue).toBe(0);
    expect(skipped).toMatchObject({ attempted: 0, skipped: 1, delivered: 0, deferred: 0 });

    // Second attempt at due time uses a larger but bounded delay.
    const second = await spool.deliverPending({
      now: T0 + 110,
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      send: async () => ({ status: 503, body: { status: 'unavailable' } }),
    });
    expect(second).toMatchObject({ attempted: 1, deferred: 1 });
    const deferred2 = spool.getEntry(entryA.batchId);
    expect(deferred2.deliveryAttempts).toBe(2);
    expect(deferred2.lastDeliveryError).toBe('http_503');
    expect(deferred2.nextAttemptAt).toBe(T0 + 110 + 200);

    // Transport throw is also retained and deferred.
    const third = await spool.deliverPending({
      now: T0 + 310,
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      send: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      },
    });
    expect(third).toMatchObject({ attempted: 1, deferred: 1, delivered: 0, quarantined: 0 });
    const deferred3 = spool.getEntry(entryA.batchId);
    expect(deferred3).not.toBeNull();
    expect(deferred3.lastDeliveryError).toBe('transport_error');
    expect(deferred3.nextAttemptAt).toBe(T0 + 310 + 400);
    expect(spool.stats.spoolDeliveryDeferred).toBe(3);

    // Eventually delivers at the due time with 200 status ok.
    const fourth = await spool.deliverPending({
      now: T0 + 710,
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      send: async () => ({ status: 200, body: { status: 'ok' } }),
    });
    expect(fourth).toMatchObject({ attempted: 1, delivered: 1, deferred: 0 });
    expect(spool.getEntry(entryA.batchId)).toBeNull();
  });

  it('treats 202/pending and 503 as deferrals and keeps non-terminal 409 pending', async () => {
    const spool = new ExtractionSpool({ home: tempHome(), now: () => T0 });
    const entry = writeEntry(spool, makeEntry('ses_pending', 'pending target'));
    for (const response of [
      { status: 202, body: { status: 'pending' } },
      { status: 200, body: { status: 'pending' } },
      { status: 200, body: { status: 'ok', pending: true } },
      { status: 503, body: { status: 'unavailable', retryable: true } },
      { status: 409, body: { error: { code: 'idempotency_conflict' } } },
    ]) {
      const result = await spool.deliverEntry(entry.batchId, {
        now: T0 + 1,
        force: true,
        send: async () => response,
      });
      expect(result.outcome).toBe(B1_DELIVERY_OUTCOMES.DEFERRED);
      expect(result.retained).toBe(true);
      expect(spool.getEntry(entry.batchId)).not.toBeNull();
      expect(spool.listQuarantinedEntries()).toHaveLength(0);
    }
  });

  it('bounded backoff formula caps exponential growth and honors Retry-After up to max', () => {
    expect(B1_DELIVERY_BACKOFF_BASE_MS).toBeLessThan(B1_DELIVERY_BACKOFF_MAX_MS);
    expect(deliveryBackoffDelayMs(1)).toBe(B1_DELIVERY_BACKOFF_BASE_MS);
    expect(deliveryBackoffDelayMs(2)).toBe(B1_DELIVERY_BACKOFF_BASE_MS * 2);
    expect(deliveryBackoffDelayMs(50)).toBe(B1_DELIVERY_BACKOFF_MAX_MS);
    expect(deliveryBackoffDelayMs(1, { baseMs: 100, maxMs: 250 })).toBe(100);
    expect(deliveryBackoffDelayMs(10, { baseMs: 100, maxMs: 250 })).toBe(250);
    expect(deliveryBackoffDelayMs(1, { baseMs: 100, maxMs: 250, retryAfterMs: 200 })).toBe(200);
    expect(deliveryBackoffDelayMs(1, { baseMs: 100, maxMs: 250, retryAfterMs: 9999 })).toBe(250);
  });

  it('keeps existing capacity and TTL/dead-letter policy for deferred entries (no bypass)', async () => {
    const home = tempHome();
    const spool = new ExtractionSpool({ home, now: () => T0 });
    const entry = writeEntry(spool, makeEntry('ses_ttl', 'expires while deferred', { ttlMs: 1000 }));
    await spool.deliverPending({
      now: T0 + 10,
      send: async () => ({ status: 503, body: null }),
    });
    expect(spool.getEntry(entry.batchId)).not.toBeNull();
    // Deferred entry still obeys TTL recovery dead-letter policy.
    const recovery = spool.recover({ now: T0 + 2000 });
    expect(recovery.deadLettered).toBeGreaterThanOrEqual(1);
    expect(spool.getEntry(entry.batchId)).toBeNull();
    expect(spool.getDeadLetterAudit().at(-1)).toMatchObject({
      batchId: entry.batchId,
      reason: 'expired',
    });

    // Capacity policy untouched: normal data max entries still applies.
    const capacitySpool = new ExtractionSpool({ home: tempHome(), now: () => T0 });
    const capacityEntry = makeEntry('ses_cap', 'capacity entry');
    let rejected = null;
    for (let index = 0; index < 260; index += 1) {
      const batchId = `b_${String(index).padStart(40, '0')}`;
      const result = capacitySpool.writeEntry({
        ...capacityEntry,
        batchId,
        requestIdH: `req_${index}_h`,
        requestIdFb: `req_${index}_fb`,
      }, { now: T0 });
      if (!result.ok) {
        rejected = result;
        break;
      }
    }
    expect(rejected).toMatchObject({ ok: false, reason: 'capacity', omissionReason: 'capacity' });
  });

  it('does not unlink pending entry when quarantine audit write fails', async () => {
    const spool = new ExtractionSpool({ home: tempHome(), now: () => T0 });
    const entry = writeEntry(spool, makeEntry('ses_qfail', 'quarantine write failure'));
    spool.atomicWriteQuarantine = () => { throw new Error('ENOSPC'); };
    const result = await spool.deliverEntry(entry.batchId, {
      now: T0 + 10,
      send: async () => ({ status: 409, body: { error: { code: 'scope_guard_incomplete' } } }),
    });
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe(B1_DELIVERY_OUTCOMES.DEFERRED);
    expect(result.reason).toBe('quarantine_write_failed');
    expect(spool.getEntry(entry.batchId)).not.toBeNull();
    expect(spool.stats.spoolDeliveryQuarantined).toBe(0);
    expect(spool.stats.spoolDeliveryErrors).toBe(1);
  });

  it('keeps eligible state set closed and does not auto-send fallback_metadata', async () => {
    expect(B1_DELIVERY_ELIGIBLE_STATES).toEqual([
      'buffered',
      'generated',
      'candidates_stored',
      'retry_wait',
      'prewrite_rejected',
    ]);
    const spool = new ExtractionSpool({ home: tempHome(), now: () => T0 });
    const metadata = createFallbackMetadataInput({
      batchId: `b_${'e'.repeat(40)}`,
      requestIdH: 'opc_meta_h',
      requestIdFb: 'opc_meta_fb',
      omissionReason: 'chunks_oversize',
      fallbackReason: 'chunks_oversize',
      now: T0,
    });
    expect(spool.writeFallbackMetadata(metadata, { now: T0 }).ok).toBe(true);
    let calls = 0;
    const summary = await spool.deliverPending({
      now: T0 + 1,
      send: async () => {
        calls += 1;
        return { status: 200, body: { status: 'ok' } };
      },
    });
    expect(calls).toBe(0);
    expect(summary.attempted).toBe(0);
    expect(summary.skipped).toBeGreaterThanOrEqual(1);
    expect(spool.getEntry(metadata.batchId)).not.toBeNull();
  });
});

describe('index.js spool delivery wiring and status exposure', () => {
  function fakeFetch(handler) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      const path = parsed.pathname.replace(/^\/memory-runtime\/v1/, '');
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({ path, method, body, headers: init.headers ?? {} });
      if (path === '/health') {
        return {
          ok: true,
          status: 200,
          headers: {},
          async json() {
            return {
              ok: true,
              apiVersion: 1,
              state: 'ready',
              ready: true,
              degraded: false,
              runtimeVersion: '0.3.9',
            };
          },
        };
      }
      if (path === '/status') {
        return {
          ok: true,
          status: 200,
          headers: {},
          async json() {
            return {
              ok: true,
              apiVersion: 1,
              data: {
                runtimeVersion: '0.3.9',
                mode: 'immersive',
                state: 'ready',
                degraded: false,
                capabilities: { ingest: true, recall: true, context: true, checkpoint: true },
              },
            };
          },
        };
      }
      if (path === '/version') {
        return {
          ok: true,
          status: 200,
          headers: {},
          async json() {
            return { ok: true, apiVersion: 1, data: { runtimeVersion: '0.3.9', capabilities: { ingest: true } } };
          },
        };
      }
      const handled = await handler(path, body, init);
      return {
        ok: handled.status >= 200 && handled.status < 300,
        status: handled.status,
        headers: handled.headers ?? {},
        async json() {
          return handled.body;
        },
      };
    };
    fetchImpl.calls = calls;
    return fetchImpl;
  }

  function makeCtx() {
    return {
      app: { version: '2.2.0' },
      options: {},
      session: {
        hook: async () => ({ dispose: async () => {} }),
        generate: async () => ({ text: '[]' }),
        context: async () => [],
        prompt: async () => { throw new Error('no prompt'); },
        synthetic: async () => { throw new Error('no synthetic'); },
        instructions: { entry: { put: async () => { throw new Error('no instructions'); } } },
      },
      event: {
        subscribe: async () => ({
          async *[Symbol.asyncIterator]() {
            await new Promise(() => {});
            yield undefined;
          },
        }),
      },
      tool: { transform: async () => ({ dispose: async () => {} }) },
    };
  }

  it('delivers through real requestJson wiring and exposes delivered/quarantined status', async () => {
    const homeDir = tempHome();
    const seen = [];
    const fetchImpl = fakeFetch(async (path, body) => {
      if (path !== '/ingest') return { status: 404, body: { ok: false, error: { code: 'not_found' } } };
      seen.push(body);
      if (body?.threadId === 'ses_del_ok') {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              queued: false,
              extraction: { id: 'ext_ok', status: 'completed', extractor: 'heuristic', warnings: [] },
              records: [{ id: 'rec_1' }],
            },
            warnings: [],
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            queued: false,
            extraction: { id: 'ext_del', status: 'failed', extractor: 'heuristic', warnings: ['deleted_target_skipped'] },
            records: [],
          },
          warnings: ['deleted_target_skipped'],
        },
      };
    });
    const controller = createController({
      ctx: makeCtx(),
      fetchImpl,
      env: {},
      homeDir,
      config: { runtimeUrl: 'http://127.0.0.1:7331' },
      b1ReleaseGate: true,
      runtimeUnicodeVersion: '15.1.0',
    });
    try {
      await controller.start();
      const liveNow = Date.now();
      const okEntry = makeEntry('ses_del_ok', 'deliver through controller', { now: liveNow });
      const delEntry = makeEntry('ses_del_gone', 'deleted target', {
        now: liveNow,
        batchId: `b_${'d'.repeat(40)}`,
      });
      controller.spool.writeEntry(okEntry, { now: liveNow });
      controller.spool.writeEntry(delEntry, { now: liveNow });
      const summary = await controller.deliverSpool({ now: liveNow });
      expect(summary).toMatchObject({ attempted: 2, delivered: 1, quarantined: 1, deferred: 0 });
      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({
        extractor: 'heuristic',
        agentId: 'opencode',
        threadId: 'ses_del_ok',
        source: 'host',
      });
      expect(seen[0].chunks[0].text).toBe('deliver through controller');
      const status = controller.getStatus();
      expect(status.spool).toMatchObject({
        entries: 0,
        quarantineCount: 1,
        deliveredCount: 1,
        delivery: { attempted: 2, delivered: 1, quarantined: 1, deferred: 0 },
      });
      expect(status.spool.stats.spoolDeliveryQuarantined).toBe(1);
      expect(status.spool.deliveryState.lastRunAt).toBeGreaterThan(0);
      expect(status.spool.deliveryState.lastSummary).toMatchObject({
        attempted: 2, delivered: 1, quarantined: 1, deferred: 0,
      });
      expect(controller.spool.getQuarantinedEntry(delEntry.batchId)).toMatchObject({
        code: 'deleted_tombstone_prevents_resurrection',
        status: 'quarantined',
      });
      expect(controller.getStatus().spool.entries).toBe(0);
      // Quarantine entry is not resurrected by controller restart/recovery.
      await controller.dispose();
      const restarted = createController({
        ctx: makeCtx(),
        fetchImpl,
        env: {},
        homeDir,
        config: { runtimeUrl: 'http://127.0.0.1:7331' },
        b1ReleaseGate: true,
        runtimeUnicodeVersion: '15.1.0',
      });
      await restarted.start();
      expect(restarted.spool.listEntries()).toHaveLength(0);
      expect(restarted.spool.listQuarantinedEntries()).toHaveLength(1);
      expect(restarted.getStatus().spool.quarantineCount).toBe(1);
      await restarted.dispose();
    } finally {
      await controller.dispose().catch(() => undefined);
    }
  });

  it('maps sidecar scope_guard_incomplete warning to terminal quarantine and pending to deferral', async () => {
    const homeDir = tempHome();
    const fetchImpl = fakeFetch(async (path, body) => {
      if (path !== '/ingest') return { status: 404, body: { ok: false, error: { code: 'not_found' } } };
      if (body?.threadId === 'ses_incomplete') {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              queued: false,
              extraction: { id: 'ext_in', status: 'failed', extractor: 'heuristic', warnings: ['scope_guard_incomplete'] },
              records: [],
            },
            warnings: ['scope_guard_incomplete', 'scope_guard_isolated'],
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            queued: true,
            extraction: { id: 'ext_q', status: 'pending', extractor: 'heuristic', warnings: [] },
            records: [],
          },
          warnings: ['queued_outbox'],
        },
      };
    });
    const controller = createController({
      ctx: makeCtx(),
      fetchImpl,
      env: {},
      homeDir,
      config: { runtimeUrl: 'http://127.0.0.1:7331' },
      b1ReleaseGate: true,
      runtimeUnicodeVersion: '15.1.0',
    });
    try {
      await controller.start();
      const liveNow = Date.now();
      const incEntry = makeEntry('ses_incomplete', 'scope incomplete', { now: liveNow });
      const queuedEntry = makeEntry('ses_queued', 'queued pending', {
        now: liveNow,
        batchId: `b_${'q'.repeat(40)}`,
      });
      controller.spool.writeEntry(incEntry, { now: liveNow });
      controller.spool.writeEntry(queuedEntry, { now: liveNow });
      const summary = await controller.deliverSpool({ now: liveNow });
      expect(summary).toMatchObject({ attempted: 2, delivered: 0, quarantined: 1, deferred: 1 });
      expect(controller.spool.getQuarantinedEntry(incEntry.batchId)).toMatchObject({
        code: 'scope_guard_incomplete',
        status: 'quarantined',
      });
      const deferred = controller.spool.getEntry(queuedEntry.batchId);
      expect(deferred).toMatchObject({
        deliveryStatus: 'deferred',
        lastDeliveryError: 'pending',
      });
      const status = controller.getStatus();
      expect(status.spool).toMatchObject({
        entries: 1,
        quarantineCount: 1,
        delivery: { attempted: 2, delivered: 0, quarantined: 1, deferred: 1 },
      });
    } finally {
      await controller.dispose().catch(() => undefined);
    }
  });
});
