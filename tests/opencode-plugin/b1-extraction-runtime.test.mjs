// B1 PR-3b plugin host extraction runtime: shared 35s cycle budget, real host
// send (`_h`), pre-send fallback (`_fb`) only, post-send full prohibition,
// queued/202 pending, reconciliation, capability-loss awaiting, corrupt
// candidates quarantine and crash recovery.

import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  B1_SPOOL_TTL_MS,
  ExtractionSpool,
  computeBatchIdentity,
  createFallbackMetadataInput,
  canonicalJsonStrict,
  encodeCandidates,
  enrichChunksWithSourceIds,
  prepareBatchChunks,
  spoolSha256Hex,
} from '../../packages/opencode-plugin/extraction-spool.js';
import {
  B1_CYCLE_DEADLINE_MS,
  B1_GENERATE_TIMEOUT_MS,
  B1_INGEST_TIMEOUT_MS,
  createB1ExtractionRuntime,
} from '../../packages/opencode-plugin/b1-extraction-runtime.js';

const T0 = 1_700_000_000_000;
const dirs = [];

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'b1-runtime-'));
  dirs.push(dir);
  return dir;
}

function createFakeClock(start = T0) {
  let now = start;
  let seq = 0;
  let timers = [];
  return {
    get now() { return now; },
    nowFn: () => now,
    setTimeoutFn: (fn, ms) => {
      seq += 1;
      const handle = { id: seq, at: now + Math.max(0, Number(ms) || 0), fn, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => { if (handle) handle.cleared = true; },
    advance(ms) {
      const target = now + Math.max(0, ms);
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const next = timers.find((timer) => !timer.cleared && timer.at <= target);
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        now = Math.max(now, next.at);
        next.fn();
      }
      now = target;
    },
    pending() { return timers.filter((timer) => !timer.cleared).length; },
  };
}

async function settle(times = 12) {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitUntil(predicate, { timeoutMs = 3000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitUntil timeout');
}

async function drive(clock, task, { steps = 20, stepMs = 5000 } = {}) {
  let done = false;
  let result;
  Promise.resolve(task).then((value) => { done = true; result = value; }, (error) => { done = true; result = { error }; });
  for (let index = 0; index < steps && !done; index += 1) {
    await settle(4);
    if (done) break;
    clock.advance(stepMs);
    await settle(4);
  }
  await settle(4);
  return result;
}

function b1Chunks(session = 'ses_1') {
  const raw = [{ messageId: 'u1', role: 'user', chunkIndex: 0, text: 'I use VS Code', at: T0 - 1000 }];
  return prepareBatchChunks({
    agentId: 'opencode',
    threadId: session,
    chunks: enrichChunksWithSourceIds({ agentId: 'opencode', threadId: session, chunks: raw }),
  }).chunks;
}

function writeEntry(spool, { session = 'ses_1', state = 'buffered', now = T0, overrides = {} } = {}) {
  const chunks = overrides.chunks ?? b1Chunks(session);
  const identity = computeBatchIdentity({ agentId: 'opencode', threadId: session, chunks });
  const entry = {
    schema: 1,
    batchId: identity.batchId,
    requestIdH: identity.requestIdH,
    requestIdFb: identity.requestIdFb,
    sessionKey: session,
    agentId: 'opencode',
    threadId: session,
    promptVersion: 'b1-prompt-v1',
    schemaVersion: 'b1',
    inputPolicyVersion: 'b1-input-v1',
    redactionPolicyVersion: 'b1-rules-1',
    createdAt: now,
    expiresAt: now + B1_SPOOL_TTL_MS,
    cycleStartedAt: now,
    cycleDeadlineAt: now + B1_CYCLE_DEADLINE_MS,
    cycleAttempts: 0,
    totalCycles: 0,
    state,
    attempts: 0,
    nextAttemptAt: null,
    fallbackReason: null,
    chunks,
    candidatesEncoding: null,
    candidatesJson: null,
    candidatesBase64: null,
    candidatesHash: null,
    decision: null,
    ...overrides,
  };
  const write = spool.writeEntry(entry, { now });
  if (!write.ok) throw new Error(`writeEntry failed: ${write.reason}`);
  return write.entry;
}

function selectionHost() {
  return { releaseGate: true, selectedSource: 'host_b1', reason: 'test', canSendExtractingIngest: true, hostGenerate: true };
}
function selectionAwaiting() {
  return { releaseGate: true, selectedSource: 'awaiting_b1_sidecar', reason: 'old_sidecar', canSendExtractingIngest: false };
}

const candidateOutput = JSON.stringify([{
  kind: 'preference',
  data: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
  evidence: [{ sourceChunkId: 'c_x', messageId: 'u1', role: 'user', quote: 'VS Code', quoteKind: 'quote' }],
}]);

function successResponse(body) {
  return {
    ok: true,
    status: 200,
    data: {
      accepted: { chunks: 1, records: 1 },
      records: [{ id: 'rec_1', kind: 'preference', domain: 'user' }],
      detail: { ids: ['det_1'], written: 1, queued: 0, failed: 0 },
      extraction: { id: 'ext_1', status: 'completed', extractor: body?.extractor ?? 'host', records: [], warnings: [] },
      queued: false,
      duplicate: false,
      warnings: [],
    },
    warnings: [],
    degraded: false,
  };
}

function makeHarness(options = {}) {
  const home = tempHome();
  const clock = createFakeClock(options.start ?? T0);
  const spool = new ExtractionSpool({ home, now: clock.nowFn });
  let selection = options.selection ?? selectionHost();
  const calls = { generate: [], requests: [] };
  let generateImpl = options.generateImpl ?? (async () => ({ ok: true, text: candidateOutput }));
  let requestImpl = options.requestImpl ?? (async (path, body) => {
    if (path === '/ingest') return successResponse(body);
    if (path.startsWith('/batches/')) return { ok: false, status: 404, code: 'not_found', document: { error: { details: { jointNonReceiptProof: true } } } };
    return { ok: false, status: 404, code: 'not_found' };
  });
  let deletionImpl = options.deletionImpl ?? null;
  const runtime = createB1ExtractionRuntime({
    spool,
    now: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    config: { agentId: 'opencode' },
    refreshSelection: () => selection,
    generate: async (input) => {
      calls.generate.push(input);
      return generateImpl(input);
    },
    requestJson: async (path, body, reqOptions) => {
      calls.requests.push({ path, body, options: reqOptions });
      if (path === '/deletions/query') {
        if (deletionImpl) return deletionImpl(path, body, reqOptions);
        return {
          ok: true,
          status: 200,
          data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] },
          warnings: [],
          degraded: false,
        };
      }
      return requestImpl(path, body, reqOptions);
    },
    pendingPollDelayMs: 1000,
    ...(options.runtimeOptions ?? {}),
  });
  return {
    home, clock, spool, runtime, calls,
    setSelection: (next) => { selection = next; },
    setGenerate: (impl) => { generateImpl = impl; },
    setRequest: (impl) => { requestImpl = impl; },
    setDeletionRequest: (impl) => { deletionImpl = impl; },
    close: () => {
      runtime.dispose();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('B1 extraction runtime shared cycle and real host send', () => {
  it('sends real host _h with persisted candidates, acks completed, and never sends heuristic when host succeeded', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      await h.runtime.enqueue(entry.batchId);
      expect(h.calls.generate).toHaveLength(1);
      expect(h.calls.generate[0].prompt).toContain(entry.batchId ? '<<<TRANSCRIPT' : '');
      expect(h.calls.generate[0].prompt).toContain('I use VS Code');
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extractor).toBe('host');
      expect(posts[0].body.requestId).toBe(entry.requestIdH);
      expect(posts[0].options.idempotencyKey).toBe(entry.requestIdH);
      expect(posts[0].body.extraction.batchId).toBe(entry.batchId);
      expect(posts[0].body.candidates).toHaveLength(1);
      expect(posts[0].body.candidates[0].data.value).toBe('VS Code');
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
      expect(h.runtime.snapshot().terminalCompleted).toBe(1);
    } finally {
      h.close();
    }
  });

  it('empty_valid [] sends host _h decision=no_memory and acks without heuristic fallback', async () => {
    const h = makeHarness({ generateImpl: async () => ({ ok: true, text: '[]' }) });
    try {
      const entry = writeEntry(h.spool);
      await h.runtime.enqueue(entry.batchId);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extractor).toBe('host');
      expect(posts[0].body.candidates).toEqual([]);
      expect(posts[0].body.extraction.decision).toBe('no_memory');
      expect(h.runtime.snapshot().emptyValid).toBe(1);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h.close();
    }
  });

  it('shared 35s budget caps generate timeout and truncates ingest timeout (15+20x2 impossible)', async () => {
    const h = makeHarness({
      runtimeOptions: { generateTimeoutMs: 15000, ingestTimeoutMs: 20000 },
    });
    try {
      const entry = writeEntry(h.spool);
      h.setGenerate(async () => {
        h.clock.advance(15000);
        return { ok: true, text: candidateOutput };
      });
      h.setRequest(async (path) => {
        if (path === '/ingest') {
          h.clock.advance(20000); // timeout consuming remaining budget exactly
          return { ok: false, code: 'timeout' };
        }
        return { ok: false, code: 'timeout' };
      });
      await h.runtime.enqueue(entry.batchId);
      expect(h.calls.generate).toHaveLength(1);
      expect(h.calls.generate[0].timeoutMs).toBe(B1_GENERATE_TIMEOUT_MS);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].options.timeoutMs).toBe(B1_INGEST_TIMEOUT_MS);
      expect(h.clock.now - T0).toBe(35000);
      // No second attempt because the shared deadline was exhausted.
      expect(h.runtime.snapshot().ingestRetries).toBe(0);
      const retained = h.spool.getEntry(entry.batchId);
      expect(['reconcile_wait', 'retry_wait']).toContain(retained?.state);
    } finally {
      h.close();
    }
  });

  it('truncates generate timeout to remaining minus first-ingest reserve and pre-send fallback when budget too small', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        overrides: { cycleDeadlineAt: T0 + 5000 },
      });
      await h.runtime.enqueue(entry.batchId);
      expect(h.calls.generate).toHaveLength(1);
      expect(h.calls.generate[0].timeoutMs).toBe(3000);
    } finally {
      h.close();
    }

    const h2 = makeHarness();
    try {
      const entry = writeEntry(h2.spool, { overrides: { cycleDeadlineAt: T0 + 2500 } });
      await h2.runtime.enqueue(entry.batchId);
      expect(h2.calls.generate).toHaveLength(0);
      const posts = h2.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extractor).toBe('heuristic');
      expect(posts[0].body.requestId).toBe(entry.requestIdFb);
      expect(posts[0].body.extraction.batchId).toBe(entry.batchId);
      expect(h2.runtime.snapshot().fallbackAttempts).toBe(1);
      expect(h2.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h2.close();
    }
  });
});

describe('B1 pre-send fallback, prewrite_rejected and terminal_failed', () => {
  it('falls back to _fb only on explicit prewrite_rejected from the first host attempt', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      h.setRequest(async (path, body) => {
        if (path === '/ingest' && body.extractor === 'host') {
          return {
            ok: false,
            status: 422,
            code: 'validation_failed',
            document: {
              error: {
                code: 'validation_failed',
                details: { attemptOutcome: 'prewrite_rejected', fallbackEligible: true, batchId: entry.batchId },
              },
            },
          };
        }
        return successResponse(body);
      });
      await h.runtime.enqueue(entry.batchId);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(2);
      expect(posts[0].body.extractor).toBe('host');
      expect(posts[1].body.extractor).toBe('heuristic');
      expect(posts[1].body.requestId).toBe(entry.requestIdFb);
      expect(posts[1].body.extraction.batchId).toBe(entry.batchId);
      expect(posts[1].body.extraction.degraded).toBe(true);
      expect(h.runtime.snapshot().prewriteRejected).toBe(1);
      expect(h.runtime.snapshot().fallbackSucceeded).toBe(1);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h.close();
    }
  });

  it('does not fallback when prewrite_rejected arrives after a prior timeout/retry', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      let hostCalls = 0;
      h.setRequest(async (path, body) => {
        if (path === '/ingest' && body.extractor === 'host') {
          hostCalls += 1;
          if (hostCalls === 1) {
            h.clock.advance(1000);
            return { ok: false, code: 'timeout' };
          }
          return {
            ok: false,
            status: 422,
            code: 'validation_failed',
            document: { error: { code: 'validation_failed', details: { attemptOutcome: 'prewrite_rejected', fallbackEligible: true } } },
          };
        }
        return successResponse(body);
      });
      const task = h.runtime.enqueue(entry.batchId);
      await settle(6);
      h.clock.advance(2000);
      await drive(h.clock, task, { steps: 10, stepMs: 5000 });
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts.some((call) => call.body.extractor === 'heuristic')).toBe(false);
      expect(posts.every((call) => call.body.requestId === entry.requestIdH)).toBe(true);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
      expect(h.spool.getDeadLetterAudit().some((item) => item.reason === 'terminal_failed')).toBe(true);
    } finally {
      h.close();
    }
  });

  it('terminal_failed (cached/permanent validation failure) never falls back', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      h.setRequest(async (path, body) => {
        if (path === '/ingest') {
          return {
            ok: false,
            status: 422,
            code: 'validation_failed',
            document: { error: { code: 'validation_failed', details: { fallbackEligible: false } } },
          };
        }
        return successResponse(body);
      });
      await h.runtime.enqueue(entry.batchId);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extractor).toBe('host');
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
      expect(h.spool.getDeadLetterAudit().at(-1)).toMatchObject({ batchId: entry.batchId, reason: 'terminal_failed' });
    } finally {
      h.close();
    }
  });

  it('candidates >512KiB canonical before send fall back to heuristic _fb without host send', async () => {
    const huge = 'x'.repeat(540 * 1024);
    const hugeOutput = JSON.stringify([{
      kind: 'fact',
      data: { subject: 'user', predicate: 'editor', object: huge },
      evidence: [{ sourceChunkId: 'c_x', messageId: 'u1', role: 'user', quote: 'VS Code', quoteKind: 'quote' }],
    }]);
    const h = makeHarness({ generateImpl: async () => ({ ok: true, text: hugeOutput }) });
    try {
      const entry = writeEntry(h.spool);
      await h.runtime.enqueue(entry.batchId);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extractor).toBe('heuristic');
      expect(posts[0].body.requestId).toBe(entry.requestIdFb);
      expect(h.runtime.snapshot().generateCalls).toBe(1);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h.close();
    }
  });

  it('high-compression gzip+base64 persisted candidates retry only same _h after send/crash', async () => {
    const h = makeHarness();
    try {
      const bigCandidates = Array.from({ length: 20 }, (_, index) => ({
        kind: 'fact',
        data: { subject: 'user', predicate: 'editor', object: `${index}:${'a'.repeat(7000)}` },
      }));
      const encoded = encodeCandidates(bigCandidates);
      expect(encoded.ok).toBe(true);
      expect(encoded.encoding).toBe('gzip+base64-v1');
      const entry = writeEntry(h.spool, {
        state: 'candidates_stored',
        overrides: {
          candidatesEncoding: encoded.encoding,
          candidatesJson: encoded.candidatesJson,
          candidatesBase64: encoded.candidatesBase64,
          candidatesHash: encoded.candidatesHash,
          hostSent: true,
          sent: true,
          sentAt: T0,
          hostAttempts: 1,
          hostUnknown: true,
        },
      });
      let posts = 0;
      h.setRequest(async (path, _body) => {
        if (path === '/ingest') {
          posts += 1;
          return successResponse(_body);
        }
        return { ok: false, status: 404, code: 'not_found', document: { error: { details: { jointNonReceiptProof: true } } } };
      });
      await h.runtime.enqueue(entry.batchId);
      expect(h.calls.generate).toHaveLength(0);
      const ingestPosts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(ingestPosts).toHaveLength(1);
      expect(ingestPosts[0].body.requestId).toBe(entry.requestIdH);
      expect(ingestPosts[0].body.extractor).toBe('host');
      expect(ingestPosts[0].body.candidates).toHaveLength(20);
      expect(posts).toBe(1);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
      expect(h.runtime.snapshot().fallbackAttempts).toBe(0);
    } finally {
      h.close();
    }
  });

  it('invalid/timeout generate before send falls back to heuristic _fb and never sends host', async () => {
    const h = makeHarness({ generateImpl: async () => ({ ok: true, text: 'not json' }) });
    try {
      const entry = writeEntry(h.spool);
      await h.runtime.enqueue(entry.batchId);
      expect(h.calls.generate).toHaveLength(1);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extractor).toBe('heuristic');
      expect(posts[0].body.requestId).toBe(entry.requestIdFb);
      expect(posts[0].body.extraction.fallbackReason).toBe('invalid_json');
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h.close();
    }
  });
});

describe('B1 post-send prohibition, pending/queued and reconciliation', () => {
  it('sent/timeout/unknown never regenerates or falls back; only retries same _h with same candidates', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      let batchesCalls = 0;
      h.setRequest(async (path) => {
        if (path === '/ingest') {
          h.clock.advance(500);
          return { ok: false, code: 'timeout' };
        }
        if (path.startsWith('/batches/')) {
          batchesCalls += 1;
          return {
            ok: false,
            status: 404,
            code: 'not_found',
            document: { error: { details: { jointNonReceiptProof: true } } },
          };
        }
        return { ok: false, code: 'not_found' };
      });
      const firstTask = h.runtime.enqueue(entry.batchId);
      await drive(h.clock, firstTask, { steps: 20, stepMs: 5000 });
      // Advance retry backoff and reconcile cycles bounded by maxCycles.
      for (let step = 0; step < 8; step += 1) {
        h.clock.advance(5000);
        await settle();
      }
      expect(h.calls.generate).toHaveLength(1);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts.length).toBeGreaterThanOrEqual(1);
      expect(posts.every((call) => call.body.extractor === 'host')).toBe(true);
      expect(posts.every((call) => call.body.requestId === entry.requestIdH)).toBe(true);
      const candidatesSeen = posts.map((call) => canonicalJsonStrict(call.body.candidates));
      expect(new Set(candidatesSeen).size).toBe(1);
      expect(batchesCalls).toBeGreaterThanOrEqual(1);
      expect(h.runtime.snapshot().fallbackAttempts).toBe(0);
    } finally {
      h.close();
    }
  });

  it('reconciles ledger terminal completed to ack and ledger terminal_failed to dead_letter', async () => {
    for (const outcome of ['completed', 'terminal_failed']) {
      const h = makeHarness();
      try {
        const entry = writeEntry(h.spool, {
          state: 'reconcile_wait',
          overrides: { hostSent: true, sent: true, sentAt: T0, hostAttempts: 1, candidatesEncoding: 'json', candidatesJson: '[]', candidatesBase64: null, candidatesHash: spoolSha256Hex('[]') },
        });
        h.setRequest(async (path) => {
          if (path.startsWith('/batches/')) {
            return { ok: true, status: 200, data: { state: 'terminal', terminalOutcome: outcome, outcomes: {} } };
          }
          return { ok: false, code: 'not_found' };
        });
        await h.runtime.enqueue(entry.batchId);
        expect(h.spool.getEntry(entry.batchId)).toBeNull();
        if (outcome === 'completed') {
          expect(h.spool.getDeadLetterAudit()).toHaveLength(0);
        } else {
          expect(h.spool.getDeadLetterAudit().at(-1)).toMatchObject({ batchId: entry.batchId, reason: 'terminal_failed' });
        }
        expect(h.calls.generate).toHaveLength(0);
      } finally {
        h.close();
      }
    }
  });

  it('queued durable receipt acks; 202 pending persists pendingExtractionId and polls /extractions/:id', async () => {
    const h = makeHarness();
    try {
      const queuedEntry = writeEntry(h.spool, { session: 'ses_q' });
      h.setRequest(async (path, body) => {
        if (path === '/ingest') {
          return {
            ok: true,
            status: 202,
            data: { queued: true, extraction: { id: 'ext_q', status: 'pending' }, records: [], detail: {}, warnings: [] },
          };
        }
        return successResponse(body);
      });
      await h.runtime.enqueue(queuedEntry.batchId);
      expect(h.spool.getEntry(queuedEntry.batchId)).toBeNull();
      expect(h.runtime.snapshot().queued).toBe(1);
    } finally {
      h.close();
    }

    const h2 = makeHarness();
    try {
      const pendingEntry = writeEntry(h2.spool, { session: 'ses_p' });
      let polled = 0;
      h2.setRequest(async (path, body) => {
        if (path === '/ingest') {
          return {
            ok: true,
            status: 202,
            data: { queued: false, extraction: { id: 'ext_pending_1', status: 'pending' }, records: [], detail: {}, warnings: [] },
          };
        }
        if (path === '/extractions/ext_pending_1') {
          polled += 1;
          return { ok: true, status: 200, data: { id: 'ext_pending_1', status: 'pending', warnings: [] } };
        }
        return successResponse(body);
      });
      await h2.runtime.enqueue(pendingEntry.batchId);
      expect(polled).toBe(1);
      const retained = h2.spool.getEntry(pendingEntry.batchId);
      expect(retained).toMatchObject({
        state: 'pending_extraction',
        pendingExtractionId: 'ext_pending_1',
        pendingRequestId: pendingEntry.requestIdH,
      });
      // Next poll completes -> ack.
      h2.setRequest(async (path, body) => {
        if (path === '/extractions/ext_pending_1') {
          polled += 1;
          return { ok: true, status: 200, data: { id: 'ext_pending_1', status: 'completed', records: [], warnings: [] } };
        }
        return successResponse(body);
      });
      h2.clock.advance(1000);
      await settle();
      expect(polled).toBe(2);
      expect(h2.spool.getEntry(pendingEntry.batchId)).toBeNull();
    } finally {
      h2.close();
    }
  });

  it('crash recovery pending_extraction completes via /extractions/:id without regenerating', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        session: 'ses_rec',
        state: 'pending_extraction',
        overrides: { pendingExtractionId: 'ext_after_crash', pendingRequestId: null, pendingMode: 'host' },
      });
      h.setRequest(async (path) => {
        if (path === '/extractions/ext_after_crash') {
          return { ok: true, status: 200, data: { id: 'ext_after_crash', status: 'completed', records: [], warnings: [] } };
        }
        return { ok: false, code: 'not_found' };
      });
      h.runtime.recover({ now: T0 + 100 });
      await settle();
      expect(h.calls.generate).toHaveLength(0);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h.close();
    }
  });
});

describe('B1 capability loss, corruption and restart recovery', () => {
  it('capability loss parks pre-send entries in awaiting with preserved clocks and resumes same candidates', async () => {
    const h = makeHarness({ selection: selectionAwaiting() });
    try {
      const entry = writeEntry(h.spool, {
        state: 'candidates_stored',
        overrides: (() => {
          const encoded = encodeCandidates([{ kind: 'preference', data: { entity: 'user', preferenceType: 'editor', value: 'VS Code' } }]);
          return {
            candidatesEncoding: encoded.encoding,
            candidatesJson: encoded.candidatesJson,
            candidatesBase64: encoded.candidatesBase64,
            candidatesHash: encoded.candidatesHash,
          };
        })(),
      });
      await h.runtime.enqueue(entry.batchId);
      const parked = h.spool.getEntry(entry.batchId);
      expect(parked).toMatchObject({
        state: 'awaiting_b1_sidecar',
        batchId: entry.batchId,
        requestIdH: entry.requestIdH,
        requestIdFb: entry.requestIdFb,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        cycleStartedAt: entry.cycleStartedAt,
        cycleDeadlineAt: entry.cycleDeadlineAt,
        candidatesHash: entry.candidatesHash,
      });
      expect(h.calls.generate).toHaveLength(0);
      expect(h.calls.requests).toHaveLength(0);

      h.setSelection(selectionHost());
      h.runtime.syncCapabilitySelection();
      await settle();
      expect(h.calls.generate).toHaveLength(0);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.requestId).toBe(entry.requestIdH);
      expect(posts[0].body.candidates[0].data.value).toBe('VS Code');
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h.close();
    }
  });

  it('already-sent _fb never transitions to awaiting on capability loss', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        state: 'ingesting_fallback',
        overrides: { fbSent: true, fbSentAt: T0, fallbackReason: 'invalid_json' },
      });
      h.setSelection(selectionAwaiting());
      h.setRequest(async (path) => {
        if (path.startsWith('/batches/')) return { ok: false, code: 'timeout' };
        return { ok: false, code: 'timeout' };
      });
      await h.runtime.enqueue(entry.batchId);
      const retained = h.spool.getEntry(entry.batchId);
      expect(retained).not.toBeNull();
      expect(retained.state).not.toBe('awaiting_b1_sidecar');
      expect(['reconcile_wait', 'retry_wait', 'ingesting_fallback', 'unknown']).toContain(retained.state);
      expect(h.calls.generate).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it('corrupt persisted candidates are quarantined/dead-lettered without sending or regenerating', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        state: 'candidates_stored',
        overrides: (() => {
          const encoded = encodeCandidates([{ kind: 'fact', data: { x: 1 } }]);
          return {
            candidatesEncoding: encoded.encoding,
            candidatesJson: encoded.candidatesJson,
            candidatesBase64: encoded.candidatesBase64,
            candidatesHash: encoded.candidatesHash,
          };
        })(),
      });
      const entryFile = join(h.home, 'opencode-plugin-spool', `${entry.batchId}.json`);
      const tampered = JSON.parse(readFileSync(entryFile, 'utf8'));
      tampered.candidatesJson = '[{"kind":"fact","data":{"x":2}}]';
      writeFileSync(entryFile, JSON.stringify(tampered));
      await h.runtime.enqueue(entry.batchId);
      expect(h.calls.generate).toHaveLength(0);
      expect(h.calls.requests).toHaveLength(0);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
      expect(h.spool.getDeadLetterAudit().at(-1)).toMatchObject({
        batchId: entry.batchId,
        reason: expect.stringContaining('candidates_invalid'),
      });
    } finally {
      h.close();
    }
  });

  it('recovery sends persisted candidates_stored once after crash without regenerating', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        state: 'candidates_stored',
        overrides: (() => {
          const encoded = encodeCandidates([{ kind: 'preference', data: { entity: 'user', preferenceType: 'editor', value: 'VS Code' } }]);
          return {
            candidatesEncoding: encoded.encoding,
            candidatesJson: encoded.candidatesJson,
            candidatesBase64: encoded.candidatesBase64,
            candidatesHash: encoded.candidatesHash,
          };
        })(),
      });
      h.runtime.recover({ now: T0 + 50 });
      await settle();
      expect(h.calls.generate).toHaveLength(0);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.requestId).toBe(entry.requestIdH);
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
    } finally {
      h.close();
    }
  });

  it('fallback_metadata recovery consults the ledger first: terminal ack, unknown reconcile_wait, proof+no buffer dead_letter', async () => {
    // terminal completed -> ack
    const h1 = makeHarness();
    try {
      const meta = createFallbackMetadataInput({
        batchId: `b_${'a'.repeat(40)}`,
        requestIdH: `opc_${'a'.repeat(64)}_h`,
        requestIdFb: `opc_${'a'.repeat(64)}_fb`,
        omissionReason: 'capacity',
        now: T0,
      });
      const write = h1.spool.writeFallbackMetadata(meta, { now: T0 });
      expect(write.ok).toBe(true);
      let queries = 0;
      h1.setRequest(async (path) => {
        if (path.startsWith('/batches/')) {
          queries += 1;
          return { ok: true, status: 200, data: { state: 'terminal', terminalOutcome: 'completed' } };
        }
        return { ok: false, code: 'not_found' };
      });
      h1.runtime.recover({ now: T0 + 10 });
      await settle();
      expect(queries).toBe(1);
      expect(h1.spool.getEntry(meta.batchId)).toBeNull();
      expect(h1.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
    } finally {
      h1.close();
    }

    // ledger unknown/intent -> reconcile_wait fail-closed
    const h2 = makeHarness();
    try {
      const meta = createFallbackMetadataInput({
        batchId: `b_${'b'.repeat(40)}`,
        requestIdH: `opc_${'b'.repeat(64)}_h`,
        requestIdFb: `opc_${'b'.repeat(64)}_fb`,
        omissionReason: 'capacity',
        now: T0,
      });
      h2.spool.writeFallbackMetadata(meta, { now: T0 });
      h2.setRequest(async (path) => {
        if (path.startsWith('/batches/')) return { ok: true, status: 200, data: { state: 'unknown', inflight: true } };
        return { ok: false, code: 'not_found' };
      });
      h2.runtime.recover({ now: T0 + 10 });
      await settle();
      const retained = h2.spool.getEntry(meta.batchId);
      expect(retained?.state).toBe('reconcile_wait');
      expect(h2.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
    } finally {
      h2.close();
    }

    // joint non-receipt proof but buffer lost -> dead_letter fallback_chunks_not_retained
    const h3 = makeHarness();
    try {
      const meta = createFallbackMetadataInput({
        batchId: `b_${'c'.repeat(40)}`,
        requestIdH: `opc_${'c'.repeat(64)}_h`,
        requestIdFb: `opc_${'c'.repeat(64)}_fb`,
        omissionReason: 'chunks_oversize',
        now: T0,
      });
      h3.spool.writeFallbackMetadata(meta, { now: T0 });
      h3.setRequest(async (path) => {
        if (path.startsWith('/batches/')) {
          return { ok: false, status: 404, code: 'not_found', document: { error: { details: { jointNonReceiptProof: true } } } };
        }
        return { ok: false, code: 'not_found' };
      });
      h3.runtime.recover({ now: T0 + 10 });
      await settle();
      expect(h3.spool.getEntry(meta.batchId)).toBeNull();
      expect(h3.spool.getDeadLetterAudit().at(-1)).toMatchObject({
        batchId: meta.batchId,
        reason: 'fallback_chunks_not_retained',
      });
      expect(h3.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
    } finally {
      h3.close();
    }
  });
});

describe('B1 PR-3b repair: prewrite capability loss, late generate guard, fallback_metadata lifecycle', () => {
  it('prewrite_rejected clears sent flags; capability-loss parks awaiting and resumes same batch fallback', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      h.setRequest(async (path, body) => {
        if (path === '/ingest' && body.extractor === 'host') {
          h.setSelection(selectionAwaiting());
          return {
            ok: false,
            status: 422,
            code: 'validation_failed',
            document: {
              error: {
                code: 'validation_failed',
                details: { attemptOutcome: 'prewrite_rejected', fallbackEligible: true, batchId: entry.batchId },
              },
            },
          };
        }
        return successResponse(body);
      });
      await h.runtime.enqueue(entry.batchId);
      const parked = h.spool.getEntry(entry.batchId);
      expect(parked).toMatchObject({
        state: 'awaiting_b1_sidecar',
        resumeState: 'prewrite_rejected',
        sent: false,
        hostSent: false,
        sentAt: null,
      });
      expect(h.calls.requests.filter((call) => call.path === '/ingest' && call.body.extractor === 'heuristic')).toHaveLength(0);
      h.setSelection(selectionHost());
      h.runtime.syncCapabilitySelection();
      await waitUntil(async () => h.spool.getEntry(entry.batchId) === null);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest' && call.body.extractor === 'heuristic');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.requestId).toBe(entry.requestIdFb);
      expect(posts[0].body.extraction.batchId).toBe(entry.batchId);
    } finally {
      h.close();
    }
  });

  it('capability loss during generating suppresses the late result and keeps awaiting state recoverable', async () => {
    let release;
    const h = makeHarness({
      generateImpl: () => new Promise((resolve) => { release = resolve; }),
    });
    try {
      const entry = writeEntry(h.spool);
      const task = h.runtime.enqueue(entry.batchId);
      await waitUntil(() => h.calls.generate.length === 1);
      h.setSelection(selectionAwaiting());
      h.runtime.syncCapabilitySelection();
      const awaiting = h.spool.getEntry(entry.batchId);
      expect(awaiting).toMatchObject({
        state: 'awaiting_b1_sidecar',
        logicalCancelRequested: true,
        lateGuardRequired: true,
      });
      release({ ok: true, text: candidateOutput });
      await task;
      const after = h.spool.getEntry(entry.batchId);
      expect(after?.state).toBe('awaiting_b1_sidecar');
      expect(after?.candidatesJson ?? null).toBeNull();
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
      expect(h.runtime.snapshot().generateSucceeded).toBe(0);
      expect(h.runtime.snapshot().candidatesStored).toBe(0);
      expect(h.runtime.snapshot().lateSuppressed).toBeGreaterThanOrEqual(1);

      h.setGenerate(async () => ({ ok: true, text: candidateOutput }));
      h.setSelection(selectionHost());
      h.runtime.syncCapabilitySelection();
      await waitUntil(() => h.spool.getEntry(entry.batchId) === null);
      expect(h.calls.generate).toHaveLength(2);
      expect(h.calls.requests.filter((call) => call.path === '/ingest' && call.body.extractor === 'host')).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it('dispose resolves pending waitDelay and aborts in-flight retry quickly', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      h.setRequest(async (path) => {
        if (path === '/ingest') return { ok: false, code: 'timeout' };
        return { ok: false, code: 'not_found' };
      });
      const task = h.runtime.enqueue(entry.batchId);
      await waitUntil(() => h.calls.requests.filter((call) => call.path === '/ingest').length >= 1);
      h.runtime.dispose();
      const outcome = await Promise.race([
        task,
        new Promise((resolve) => setTimeout(() => resolve({ ok: '__hung__' }), 500)),
      ]);
      expect(['aborted', 'closed']).toContain(outcome.code);
    } finally {
      h.close();
    }
  });

  it('fallback_metadata is scheduled ledger-first: fresh _fb uses same batchId, unknown stays reconcile_wait with fallbackMode, joint proof retries only _fb', async () => {
    const chunks = [{
      sourceChunkId: `c_${'1'.repeat(40)}`,
      messageId: 'u_fb',
      role: 'user',
      chunkIndex: 0,
      contentHash: '2'.repeat(64),
      text: 'I use VS Code',
    }];
    const h = makeHarness({ runtimeOptions: { getFallbackChunks: () => chunks } });
    try {
      const meta = createFallbackMetadataInput({
        batchId: `b_${'d'.repeat(40)}`,
        requestIdH: `opc_${'d'.repeat(64)}_h`,
        requestIdFb: `opc_${'d'.repeat(64)}_fb`,
        omissionReason: 'capacity',
        now: T0,
      });
      h.spool.writeFallbackMetadata(meta, { now: T0 });
      h.setRequest(async (path, body) => {
        if (path.startsWith('/batches/')) {
          return { ok: false, status: 404, code: 'not_found', document: { error: { details: { jointNonReceiptProof: true } } } };
        }
        if (path === '/ingest') return successResponse(body);
        return { ok: false, status: 404, code: 'not_found' };
      });
      await h.runtime.enqueue(meta.batchId);
      await waitUntil(async () => h.spool.getEntry(meta.batchId) === null);
      expect(h.calls.generate).toHaveLength(0);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extractor).toBe('heuristic');
      expect(posts[0].body.requestId).toBe(meta.requestIdFb);
      expect(posts[0].body.extraction.batchId).toBe(meta.batchId);
      expect(h.calls.requests.some((call) => call.path.startsWith('/batches/'))).toBe(true);

      // ledger unknown -> reconcile_wait retains fallbackMode; later joint proof retries same _fb not host.
      const meta2 = createFallbackMetadataInput({
        batchId: `b_${'e'.repeat(40)}`,
        requestIdH: `opc_${'e'.repeat(64)}_h`,
        requestIdFb: `opc_${'e'.repeat(64)}_fb`,
        omissionReason: 'capacity',
        now: T0,
      });
      h.spool.writeFallbackMetadata(meta2, { now: T0 });
      let batchQueries = 0;
      h.setRequest(async (path, body) => {
        if (path.startsWith('/batches/')) {
          batchQueries += 1;
          if (batchQueries === 1) return { ok: true, status: 200, data: { state: 'unknown', inflight: true } };
          return { ok: false, status: 404, code: 'not_found', document: { error: { details: { jointNonReceiptProof: true } } } };
        }
        if (path === '/ingest') return successResponse(body);
        return { ok: false, status: 404, code: 'not_found' };
      });
      await h.runtime.enqueue(meta2.batchId);
      await settle();
      const waiting = h.spool.getEntry(meta2.batchId);
      expect(waiting).toMatchObject({ state: 'reconcile_wait', fallbackMode: true });
      h.clock.advance(1000);
      await waitUntil(async () => h.spool.getEntry(meta2.batchId) === null);
      const posts2 = h.calls.requests.filter((call) => call.path === '/ingest' && call.body.extraction.batchId === meta2.batchId);
      expect(posts2).toHaveLength(1);
      expect(posts2[0].body.extractor).toBe('heuristic');
      expect(posts2[0].body.requestId).toBe(meta2.requestIdFb);
      expect(h.calls.generate).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it('fallback_metadata awaiting with no buffer checks ledger joint proof before dead-lettering', async () => {
    const h = makeHarness({ selection: selectionAwaiting() });
    try {
      const meta = createFallbackMetadataInput({
        batchId: `b_${'f'.repeat(40)}`,
        requestIdH: `opc_${'f'.repeat(64)}_h`,
        requestIdFb: `opc_${'f'.repeat(64)}_fb`,
        omissionReason: 'chunks_oversize',
        now: T0,
      });
      h.spool.writeFallbackMetadata(meta, { now: T0 });
      let queried = 0;
      h.setRequest(async (path) => {
        if (path.startsWith('/batches/')) {
          queried += 1;
          return { ok: false, status: 404, code: 'not_found', document: { error: { details: { jointNonReceiptProof: true } } } };
        }
        return { ok: false, code: 'not_found' };
      });
      await h.runtime.enqueue(meta.batchId);
      await waitUntil(async () => h.spool.getEntry(meta.batchId) === null);
      expect(queried).toBeGreaterThanOrEqual(1);
      expect(h.spool.getDeadLetterAudit().at(-1)).toMatchObject({
        batchId: meta.batchId,
        reason: 'fallback_chunks_not_retained',
      });
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
    } finally {
      h.close();
    }
  });
});

describe('B1 PR-3b repair: plugin deletion query fail-closed cleanup and prompt quotas', () => {
  it('pre-send partial deletion removes only matched chunk, re-batches remaining with new batchId/requestId', async () => {
    const h = makeHarness();
    try {
      const c1 = `c_${'a'.repeat(40)}`;
      const c2 = `c_${'b'.repeat(40)}`;
      const entry = writeEntry(h.spool, {
        state: 'buffered',
        overrides: {
          chunks: [
            { sourceChunkId: c1, messageId: 'u_del', role: 'user', chunkIndex: 0, contentHash: '1'.repeat(64), text: 'secret-deleted-content' },
            { sourceChunkId: c2, messageId: 'u_keep', role: 'user', chunkIndex: 1, contentHash: '2'.repeat(64), text: 'keep-this-content' },
          ],
        },
      });
      h.setGenerate(async () => ({ ok: true, text: '[]' }));
      h.setDeletionRequest(async (path, body) => {
        if (body?.sourceChunkId === c1) {
          return {
            ok: true, status: 200,
            data: {
              status: 'ok',
              matches: [{ state: 'committed', tombstoneId: 't1', recordId: 'r1', sourceChunkIds: [c1] }],
              committed: [{ state: 'committed', tombstoneId: 't1', recordId: 'r1', sourceChunkIds: [c1] }],
              pendingIntents: [],
              contentHashCandidates: [],
            },
          };
        }
        return {
          ok: true, status: 200,
          data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] },
        };
      });
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.listEntries().length === 0 && h.calls.requests.some((call) => call.path === '/ingest'));
      expect(h.spool.getEntry(entry.batchId)).toBeNull();
      expect(h.spool.getDeadLetterAudit().some((item) => item.batchId === entry.batchId && item.reason === 'deleted_target_skipped')).toBe(true);
      expect(h.runtime.snapshot().deletedTargetSkipped).toBeGreaterThanOrEqual(1);
      expect(h.runtime.snapshot().deletedPartialRebatched).toBe(1);
      expect(h.calls.generate).toHaveLength(1);
      expect(h.calls.generate[0].prompt).not.toContain('secret-deleted-content');
      expect(h.calls.generate[0].prompt).toContain('keep-this-content');
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.extraction.batchId).not.toBe(entry.batchId);
      expect(posts[0].body.chunks.map((chunk) => chunk.sourceChunkId)).toEqual([c2]);
      expect(JSON.stringify(posts[0].body)).not.toContain('secret-deleted-content');
    } finally {
      h.close();
    }
  });

  it('whole-batch pre-send deletion cancels without generate/ingest; sent deletion clears content and only reconciles', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, { state: 'buffered' });
      h.setDeletionRequest(async (path, body) => {
        if (body?.batchId === entry.batchId) {
          const tombstone = { state: 'committed', tombstoneId: 'tb', sourceChunkIds: [] };
          return {
            ok: true, status: 200,
            data: { status: 'ok', matches: [tombstone], committed: [tombstone], pendingIntents: [], contentHashCandidates: [] },
          };
        }
        return {
          ok: true, status: 200,
          data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] },
        };
      });
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.getEntry(entry.batchId) === null);
      expect(h.calls.generate).toHaveLength(0);
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
      expect(h.runtime.snapshot().deletedBatchesCancelled).toBeGreaterThanOrEqual(1);
      expect(h.spool.getDeadLetterAudit().some((item) => item.batchId === entry.batchId && item.reason === 'deleted_target_skipped')).toBe(true);
    } finally {
      h.close();
    }

    const h2 = makeHarness();
    try {
      const encoded = encodeCandidates([{ kind: 'preference', data: { entity: 'user', preferenceType: 'editor', value: 'VS Code' } }]);
      const sent = writeEntry(h2.spool, {
        state: 'sent',
        overrides: {
          sent: true,
          hostSent: true,
          sentAt: T0,
          candidatesEncoding: encoded.encoding,
          candidatesJson: encoded.candidatesJson,
          candidatesBase64: encoded.candidatesBase64,
          candidatesHash: encoded.candidatesHash,
        },
      });
      h2.setDeletionRequest(async (path, body) => {
        if (body?.sourceChunkId) {
          const tombstone = { state: 'committed', tombstoneId: 'ts', recordId: 'rs', sourceChunkIds: [body.sourceChunkId] };
          return {
            ok: true, status: 200,
            data: { status: 'ok', matches: [tombstone], committed: [tombstone], pendingIntents: [], contentHashCandidates: [] },
          };
        }
        return {
          ok: true, status: 200,
          data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] },
        };
      });
      h2.setRequest(async (path) => {
        if (path.startsWith('/batches/')) {
          return { ok: false, status: 404, code: 'not_found', document: { error: { details: { jointNonReceiptProof: true } } } };
        }
        return { ok: false, code: 'not_found' };
      });
      await h2.runtime.enqueue(sent.batchId);
      await waitUntil(async () => h2.spool.getEntry(sent.batchId) === null);
      expect(h2.calls.generate).toHaveLength(0);
      expect(h2.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
      expect(h2.runtime.snapshot().deletedTargetSkipped).toBeGreaterThanOrEqual(1);
      expect(h2.spool.getDeadLetterAudit().some((item) => item.batchId === sent.batchId && item.reason === 'deleted_target_skipped')).toBe(true);
    } finally {
      h2.close();
    }
  });

  it('deletion query unavailable fails closed to reconcile_wait without generate/ingest, then recovers when available', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      h.setDeletionRequest(async () => ({ ok: false, code: 'timeout' }));
      await h.runtime.enqueue(entry.batchId);
      await settle();
      const waiting = h.spool.getEntry(entry.batchId);
      expect(waiting).toMatchObject({
        state: 'reconcile_wait',
        lastErrorCode: 'deletion_query_unavailable',
        deletionRetry: true,
        deletionResumeState: 'buffered',
      });
      expect(h.calls.generate).toHaveLength(0);
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
      expect(h.runtime.snapshot().deletionQueryFailures).toBeGreaterThanOrEqual(1);
      h.setDeletionRequest(null);
      h.clock.advance(1000);
      await settle(30);
      h.clock.advance(1000);
      await waitUntil(() => h.calls.generate.length >= 1, { timeoutMs: 3000 });
      // restored to buffered and later retry cycle completes; no stale deleted content generation before query success
      expect(h.calls.generate.length).toBeGreaterThanOrEqual(1);
    } finally {
      h.close();
    }
  });

  it('P1-3 deletion query failures use bounded cycle retries then dead-letter; old sidecar 404 is bounded too', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool);
      h.setDeletionRequest(async () => ({ ok: false, code: 'timeout' }));
      await h.runtime.enqueue(entry.batchId);
      await settle();
      expect(h.spool.getEntry(entry.batchId)).toMatchObject({ state: 'reconcile_wait', deletionRetry: true });
      for (let index = 0; index < 25 && h.spool.getEntry(entry.batchId); index += 1) {
        await settle(8);
        h.clock.advance(250);
        await settle(8);
      }
      await waitUntil(async () => h.spool.getEntry(entry.batchId) === null, { timeoutMs: 2000 });
      const snapshot = h.runtime.snapshot();
      expect(snapshot.deletionQueryFailures).toBeGreaterThanOrEqual(1);
      expect(snapshot.deletionQueryFailures).toBeLessThanOrEqual(20);
      expect(snapshot.deletionQueries).toBeLessThanOrEqual(40);
      expect(snapshot.deadLettered).toBeGreaterThanOrEqual(1);
      expect(h.spool.getDeadLetterAudit().some((item) => (
        item.batchId === entry.batchId && item.reason === 'deletion_query_unavailable'
      ))).toBe(true);
      expect(h.calls.generate).toHaveLength(0);
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
    } finally {
      h.close();
    }
    const h2 = makeHarness();
    try {
      const entry = writeEntry(h2.spool);
      h2.setDeletionRequest(async () => ({ ok: false, status: 404, code: 'not_found' }));
      await h2.runtime.enqueue(entry.batchId);
      await settle();
      for (let index = 0; index < 25 && h2.spool.getEntry(entry.batchId); index += 1) {
        await settle(8);
        h2.clock.advance(250);
        await settle(8);
      }
      await waitUntil(async () => h2.spool.getEntry(entry.batchId) === null, { timeoutMs: 2000 });
      expect(h2.spool.getDeadLetterAudit().some((item) => (
        item.batchId === entry.batchId && item.reason === 'deletion_query_unavailable'
      ))).toBe(true);
      expect(h2.calls.generate).toHaveLength(0);
      expect(h2.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
    } finally {
      h2.close();
    }
    const chunks = [{
      sourceChunkId: `c_${'5'.repeat(40)}`, messageId: 'u_old', role: 'user', chunkIndex: 0, contentHash: '5'.repeat(64), text: 'old sidecar fallback metadata',
    }];
    const h3 = makeHarness({ runtimeOptions: { getFallbackChunks: () => chunks } });
    try {
      const meta = createFallbackMetadataInput({
        batchId: `b_${'7'.repeat(40)}`,
        requestIdH: `opc_${'7'.repeat(64)}_h`,
        requestIdFb: `opc_${'7'.repeat(64)}_fb`,
        omissionReason: 'capacity',
        now: T0,
      });
      h3.spool.writeFallbackMetadata(meta, { now: T0 });
      h3.setDeletionRequest(async () => ({ ok: false, status: 404, code: 'not_found' }));
      await h3.runtime.enqueue(meta.batchId);
      await settle();
      expect(h3.spool.getEntry(meta.batchId)).toMatchObject({ state: 'reconcile_wait', deletionRetry: true });
      for (let index = 0; index < 25 && h3.spool.getEntry(meta.batchId); index += 1) {
        await settle(8);
        h3.clock.advance(250);
        await settle(8);
      }
      await waitUntil(async () => h3.spool.getEntry(meta.batchId) === null, { timeoutMs: 2000 });
      expect(h3.spool.getDeadLetterAudit().some((item) => (
        item.batchId === meta.batchId && item.reason === 'deletion_query_unavailable'
      ))).toBe(true);
      expect(h3.calls.generate).toHaveLength(0);
      expect(h3.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
    } finally {
      h3.close();
    }
  });

  it('P2 queryDeletions paginates offset/limit and includes domain/threadId filters', async () => {
    const c1 = `c_${'8'.repeat(40)}`;
    const c2 = `c_${'9'.repeat(40)}`;
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        state: 'buffered',
        overrides: {
          domain: 'agent:opencode',
          chunks: [
            { sourceChunkId: c1, messageId: 'u_pg1', role: 'user', chunkIndex: 0, contentHash: '8'.repeat(64), text: 'pagination deleted content' },
            { sourceChunkId: c2, messageId: 'u_pg2', role: 'user', chunkIndex: 1, contentHash: '9'.repeat(64), text: 'pagination kept content' },
          ],
        },
      });
      const seenOffsets = [];
      const seenFilters = [];
      h.setDeletionRequest(async (path, body) => {
        seenFilters.push(body);
        if (body.sourceChunkId === c1) {
          seenOffsets.push(body.offset);
          if (body.offset === 0) {
            return {
              ok: true, status: 200,
              data: { status: 'ok', matches: [], committed: [], pendingIntents: [], hasMore: true, nextOffset: 1, contentHashCandidates: [] },
            };
          }
          const tombstone = { state: 'committed', tombstoneId: 'tp', recordId: 'rp', sourceChunkIds: [c1] };
          return {
            ok: true, status: 200,
            data: {
              status: 'ok',
              matches: [tombstone], committed: [tombstone], pendingIntents: [],
              hasMore: false, nextOffset: null, contentHashCandidates: [],
            },
          };
        }
        return {
          ok: true, status: 200,
          data: { status: 'ok', matches: [], committed: [], pendingIntents: [], hasMore: false, nextOffset: null, contentHashCandidates: [] },
        };
      });
      h.setGenerate(async () => ({ ok: true, text: '[]' }));
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.getEntry(entry.batchId) === null && h.calls.requests.some((call) => call.path === '/ingest'));
      expect(seenOffsets).toEqual([0, 1]);
      expect(seenFilters.some((body) => body.threadId === entry.threadId)).toBe(true);
      expect(seenFilters.some((body) => body.domain === 'agent:opencode')).toBe(true);
      expect(seenFilters.every((body) => body.limit === 100)).toBe(true);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      expect(posts[0].body.chunks.map((chunk) => chunk.sourceChunkId)).toEqual([c2]);
      expect(JSON.stringify(posts[0].body)).not.toContain('pagination deleted content');
      expect(h.calls.generate[0].prompt).not.toContain('pagination deleted content');
    } finally {
      h.close();
    }
  });

  it('P2 pre-send deletion full/partial uses unified dead-letter callbacks and clears fallback chunk cache', async () => {
    const c1 = `c_${'a'.repeat(40)}`;
    const c2 = `c_${'b'.repeat(40)}`;
    const dead = [];
    const cleared = [];
    const fallbackChunks = [
      { sourceChunkId: c1, messageId: 'u_fb1', role: 'user', chunkIndex: 0, contentHash: 'a'.repeat(64), text: 'secret fallback deleted text' },
    ];
    const h = makeHarness({
      runtimeOptions: {
        getFallbackChunks: () => fallbackChunks,
        onDeadLetter: (entry, reason) => dead.push({ batchId: entry.batchId, reason }),
        clearFallbackChunks: (batchId) => cleared.push(batchId),
      },
    });
    try {
      const meta = createFallbackMetadataInput({
        batchId: `b_${'c'.repeat(40)}`,
        requestIdH: `opc_${'c'.repeat(64)}_h`,
        requestIdFb: `opc_${'c'.repeat(64)}_fb`,
        omissionReason: 'capacity',
        now: T0,
      });
      h.spool.writeFallbackMetadata(meta, { now: T0 });
      h.setDeletionRequest(async (path, body) => {
        if (body.sourceChunkId === c1) {
          const tombstone = { state: 'committed', tombstoneId: 'tf', recordId: 'rf', sourceChunkIds: [c1] };
          return {
            ok: true, status: 200,
            data: { status: 'ok', matches: [tombstone], committed: [tombstone], pendingIntents: [], hasMore: false, contentHashCandidates: [] },
          };
        }
        return {
          ok: true, status: 200,
          data: { status: 'ok', matches: [], committed: [], pendingIntents: [], hasMore: false, contentHashCandidates: [] },
        };
      });
      await h.runtime.enqueue(meta.batchId);
      await waitUntil(async () => h.spool.getEntry(meta.batchId) === null);
      expect(dead).toContainEqual({ batchId: meta.batchId, reason: 'deleted_target_skipped' });
      expect(cleared).toContain(meta.batchId);
      expect(h.spool.getDeadLetterAudit().some((item) => (
        item.batchId === meta.batchId && item.reason === 'deleted_target_skipped'
      ))).toBe(true);
      expect(h.runtime.snapshot().deadLettered).toBeGreaterThanOrEqual(1);
      expect(h.runtime.snapshot().deletedBatchesCancelled).toBeGreaterThanOrEqual(1);
      expect(h.calls.generate).toHaveLength(0);
    } finally {
      h.close();
    }
    // Partial hit: old entry also goes through unified dead-letter + cache cleanup.
    const dead2 = [];
    const cleared2 = [];
    const h2 = makeHarness({
      runtimeOptions: {
        onDeadLetter: (entry, reason) => dead2.push({ batchId: entry.batchId, reason }),
        clearFallbackChunks: (batchId) => cleared2.push(batchId),
      },
    });
    try {
      const entry = writeEntry(h2.spool, {
        state: 'buffered',
        overrides: {
          chunks: [
            { sourceChunkId: c1, messageId: 'u_pp1', role: 'user', chunkIndex: 0, contentHash: 'a'.repeat(64), text: 'secret partial text' },
            { sourceChunkId: c2, messageId: 'u_pp2', role: 'user', chunkIndex: 1, contentHash: 'b'.repeat(64), text: 'kept partial text' },
          ],
        },
      });
      h2.setDeletionRequest(async (path, body) => {
        if (body.sourceChunkId === c1) {
          const tombstone = { state: 'committed', tombstoneId: 'tpp', recordId: 'rpp', sourceChunkIds: [c1] };
          return {
            ok: true, status: 200,
            data: { status: 'ok', matches: [tombstone], committed: [tombstone], pendingIntents: [], hasMore: false, contentHashCandidates: [] },
          };
        }
        return {
          ok: true, status: 200,
          data: { status: 'ok', matches: [], committed: [], pendingIntents: [], hasMore: false, contentHashCandidates: [] },
        };
      });
      h2.setGenerate(async () => ({ ok: true, text: '[]' }));
      await h2.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h2.calls.requests.some((call) => call.path === '/ingest'));
      expect(dead2.some((item) => item.batchId === entry.batchId && item.reason === 'deleted_target_skipped')).toBe(true);
      expect(cleared2).toContain(entry.batchId);
      expect(h2.runtime.snapshot().deadLettered).toBeGreaterThanOrEqual(1);
      expect(h2.runtime.snapshot().deletedPartialRebatched).toBe(1);
      expect(h2.spool.getDeadLetterAudit().some((item) => (
        item.batchId === entry.batchId && item.reason === 'deleted_target_skipped'
      ))).toBe(true);
    } finally {
      h2.close();
    }
  });

  it('late generate result is suppressed by logicalCancel independent of selectionAwaiting fallback', async () => {
    let release;
    const h = makeHarness({
      generateImpl: () => new Promise((resolve) => { release = resolve; }),
    });
    try {
      const entry = writeEntry(h.spool);
      const task = h.runtime.enqueue(entry.batchId);
      await waitUntil(() => h.calls.generate.length === 1);
      const generating = h.spool.getEntry(entry.batchId);
      expect(generating?.state).toBe('generating');
      const cancelled = h.spool.writeEntry({
        ...generating,
        logicalCancelRequested: true,
        lateGuardRequired: true,
      }, { now: h.clock.now });
      expect(cancelled.ok).toBe(true);
      release({ ok: true, text: candidateOutput });
      const result = await task;
      expect(result.code).toBe('late_suppressed');
      const after = h.spool.getEntry(entry.batchId);
      expect(after?.candidatesJson ?? null).toBeNull();
      expect(after?.candidatesHash ?? null).toBeNull();
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
      expect(h.runtime.snapshot().generateSucceeded).toBe(0);
      expect(h.runtime.snapshot().candidatesStored).toBe(0);
      expect(h.runtime.snapshot().lateSuppressed).toBeGreaterThanOrEqual(1);
      expect(h.spool.getEntry(entry.batchId)?.state).toBe('generating');
    } finally {
      h.close();
    }
  });

  it('prompt applies §5.2 user/assistant role quotas and per-role caps with visible boundaries', async () => {
    const h = makeHarness();
    try {
      const longUser = 'u'.repeat(10000);
      const longAssistant = 'a'.repeat(10000);
      const entry = writeEntry(h.spool, {
        state: 'buffered',
        overrides: {
          chunks: [
            { sourceChunkId: `c_${'3'.repeat(40)}`, messageId: 'u_long', role: 'user', chunkIndex: 0, contentHash: '3'.repeat(64), text: longUser },
            { sourceChunkId: `c_${'4'.repeat(40)}`, messageId: 'a_long', role: 'assistant', chunkIndex: 0, contentHash: '4'.repeat(64), text: longAssistant },
          ],
        },
      });
      h.setGenerate(async () => ({ ok: true, text: '[]' }));
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.getEntry(entry.batchId) === null);
      const prompt = h.calls.generate[0].prompt;
      const transcript = /<<<TRANSCRIPT\n([\s\S]*)\nTRANSCRIPT>>>/u.exec(prompt)?.[1];
      const parsed = JSON.parse(transcript);
      const userTurns = parsed.turns.filter((turn) => turn.role === 'user');
      const assistantTurns = parsed.turns.filter((turn) => turn.role === 'assistant');
      expect(userTurns.reduce((sum, turn) => sum + turn.text.length, 0)).toBeLessThanOrEqual(3300);
      expect(assistantTurns.reduce((sum, turn) => sum + turn.text.length, 0)).toBeLessThanOrEqual(2100);
      for (const turn of userTurns) expect(turn.text.length).toBeLessThanOrEqual(2000);
      for (const turn of assistantTurns) expect(turn.text.length).toBeLessThanOrEqual(1500);
      expect(userTurns.every((turn) => turn.transcriptTruncated === true)).toBe(true);
      expect(assistantTurns.every((turn) => turn.transcriptTruncated === true)).toBe(true);
      const post = h.calls.requests.find((call) => call.path === '/ingest');
      const userChunk = post.body.chunks.find((chunk) => chunk.role === 'user');
      const assistantChunk = post.body.chunks.find((chunk) => chunk.role === 'assistant');
      expect(userChunk.transcriptVisibleChars).toBeLessThanOrEqual(2000);
      expect(userChunk.transcriptTruncated).toBe(true);
      expect(assistantChunk.transcriptVisibleChars).toBeLessThanOrEqual(1500);
      expect(assistantChunk.transcriptTruncated).toBe(true);
    } finally {
      h.close();
    }
  });


  it('P1-D deletion scope queries do not kill unrelated domain/thread and never invent agent:<id> domain', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        state: 'buffered',
        overrides: { domain: 'agent:opencode', threadId: 'ses_1' },
      });
      const filters = [];
      h.setDeletionRequest(async (path, body) => {
        filters.push(body);
        if (body.threadId) {
          const tomb = { state: 'committed', tombstoneId: 'tb_other_thread', scope: 'thread', domain: 'agent:other', threadId: 'th_other', deletedAt: T0 - 100 };
          return { ok: true, status: 200, data: { status: 'ok', matches: [tomb], committed: [tomb], pendingIntents: [], contentHashCandidates: [] } };
        }
        if (body.domain) {
          const tomb = { state: 'committed', tombstoneId: 'tb_other_domain', scope: 'domain', domain: 'agent:other', deletedAt: T0 - 100 };
          return { ok: true, status: 200, data: { status: 'ok', matches: [tomb], committed: [tomb], pendingIntents: [], contentHashCandidates: [] } };
        }
        return { ok: true, status: 200, data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] } };
      });
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.getEntry(entry.batchId) === null);
      expect(filters.some((body) => body.threadId === 'ses_1' && body.scope === 'thread')).toBe(true);
      expect(filters.some((body) => body.domain === 'agent:opencode' && body.scope === 'domain')).toBe(true);
      expect(h.calls.generate).toHaveLength(1);
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(1);
    } finally {
      h.close();
    }
    const h2 = makeHarness();
    try {
      const entry = writeEntry(h2.spool);
      const filters = [];
      h2.setDeletionRequest(async (path, body) => {
        filters.push(body);
        return { ok: true, status: 200, data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] } };
      });
      await h2.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h2.spool.getEntry(entry.batchId) === null);
      // No explicit entry domain: never fabricate agent:<agentId> as a domain.
      expect(filters.some((body) => body.domain === 'agent:opencode')).toBe(false);
      expect(h2.calls.generate).toHaveLength(1);
    } finally {
      h2.close();
    }
  });

  it('P1-D B1 scope proof: same-ms replay blocked, post-delete new batch/request/source allowed', async () => {
    const h = makeHarness();
    try {
      const entry = writeEntry(h.spool, {
        state: 'buffered',
        overrides: { domain: 'agent:opencode', threadId: 'ses_1', createdAt: T0, originCreatedAt: T0, expiresAt: T0 + B1_SPOOL_TTL_MS },
      });
      h.setDeletionRequest(async (path, body) => {
        if (body.threadId) {
          const tomb = { state: 'committed', tombstoneId: 'tb_thread_same_ms', scope: 'thread', domain: 'agent:opencode', threadId: 'ses_1', deletedAt: T0 };
          return { ok: true, status: 200, data: { status: 'ok', matches: [tomb], committed: [tomb], pendingIntents: [], contentHashCandidates: [] } };
        }
        return { ok: true, status: 200, data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] } };
      });
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.getEntry(entry.batchId) === null);
      expect(h.calls.generate).toHaveLength(0);
      expect(h.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(0);
      expect(h.spool.getDeadLetterAudit().some((item) => item.batchId === entry.batchId && item.reason === 'deleted_target_skipped')).toBe(true);
    } finally {
      h.close();
    }
    const h2 = makeHarness();
    try {
      const freshChunks = b1Chunks('ses_1').map((chunk) => ({ ...chunk, at: T0 + 1 }));
      const entry = writeEntry(h2.spool, {
        state: 'buffered',
        overrides: {
          domain: 'agent:opencode', threadId: 'ses_1', chunks: freshChunks,
          createdAt: T0 + 1, originCreatedAt: T0 + 1, expiresAt: T0 + 1 + B1_SPOOL_TTL_MS,
        },
      });
      h2.setDeletionRequest(async (path, body) => {
        if (body.threadId) {
          const tomb = { state: 'committed', tombstoneId: 'tb_thread_old', scope: 'thread', domain: 'agent:opencode', threadId: 'ses_1', deletedAt: T0 };
          return { ok: true, status: 200, data: { status: 'ok', matches: [tomb], committed: [tomb], pendingIntents: [], contentHashCandidates: [] } };
        }
        return { ok: true, status: 200, data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] } };
      });
      await h2.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h2.spool.getEntry(entry.batchId) === null);
      expect(h2.calls.generate).toHaveLength(1);
      expect(h2.calls.requests.filter((call) => call.path === '/ingest')).toHaveLength(1);
      expect(h2.spool.getDeadLetterAudit().some((item) => item.batchId === entry.batchId)).toBe(false);
    } finally {
      h2.close();
    }
  });


  it('P1-1 record-scope tombstone deletes only matching candidate A, leaves B; unrelated record tombstone does not kill thread batch', async () => {
    const h = makeHarness();
    try {
      const c1 = `c_${'1'.repeat(40)}`;
      const c2 = `c_${'2'.repeat(40)}`;
      const chunks = [
        { sourceChunkId: c1, messageId: 'u_a', role: 'user', chunkIndex: 0, contentHash: 'a'.repeat(64), text: 'alpha-content', at: T0 - 1000 },
        { sourceChunkId: c2, messageId: 'u_b', role: 'user', chunkIndex: 1, contentHash: 'b'.repeat(64), text: 'beta-content', at: T0 - 1000 },
      ];
      const candidates = [
        {
          clientItemId: 'ci_a',
          kind: 'preference',
          data: { entity: 'user', preferenceType: 'editor', value: 'Alpha' },
          evidence: [{ sourceChunkId: c1, messageId: 'u_a', role: 'user', quote: 'Alpha', quoteKind: 'quote' }],
        },
        {
          clientItemId: 'ci_b',
          kind: 'preference',
          data: { entity: 'user', preferenceType: 'editor', value: 'Beta' },
          evidence: [{ sourceChunkId: c2, messageId: 'u_b', role: 'user', quote: 'Beta', quoteKind: 'quote' }],
        },
      ];
      const enc = encodeCandidates(candidates);
      const entry = writeEntry(h.spool, {
        state: 'candidates_stored',
        overrides: {
          chunks,
          candidatesEncoding: enc.encoding,
          candidatesJson: enc.candidatesJson,
          candidatesBase64: enc.candidatesBase64,
          candidatesHash: enc.candidatesHash,
        },
      });
      const filters = [];
      h.setDeletionRequest(async (path, body) => {
        filters.push(body);
        if (body?.clientItemId === 'ci_a') {
          const tomb = {
            state: 'committed', tombstoneId: 'tb_rec_a', scope: 'record', targetType: 'record',
            recordId: 'rec_a', clientItemId: 'ci_a', deletedAt: T0 - 100,
          };
          return { ok: true, status: 200, data: { status: 'ok', matches: [tomb], committed: [tomb], pendingIntents: [], contentHashCandidates: [] } };
        }
        // Unrelated record-scope tombstone returned by thread query, even when its
        // primary batch/request ids intersect the entry, must not whole-batch kill.
        if (body?.scope === 'thread') {
          const tomb = {
            state: 'committed', tombstoneId: 'tb_unrelated', scope: 'record', targetType: 'record',
            recordId: 'rec_other', batchIds: [entry.batchId], requestIds: [entry.requestIdH],
            deletedAt: T0 - 100,
          };
          return { ok: true, status: 200, data: { status: 'ok', matches: [tomb], committed: [tomb], pendingIntents: [], contentHashCandidates: [] } };
        }
        return { ok: true, status: 200, data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] } };
      });
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.listEntries().length === 0
        && h.calls.requests.some((call) => call.path === '/ingest'));
      expect(filters.some((body) => body.scope === 'thread')).toBe(true);
      const posts = h.calls.requests.filter((call) => call.path === '/ingest');
      expect(posts).toHaveLength(1);
      const sentClientIds = (posts[0].body.candidates ?? []).map((candidate) => candidate?.clientItemId ?? candidate?.data?.value);
      expect(JSON.stringify(posts[0].body)).toContain('Beta');
      expect(JSON.stringify(posts[0].body)).not.toContain('Alpha');
      expect(sentClientIds.length).toBe(1);
    } finally {
      h.close();
    }
  });

  it('N15 partial rebatch preserves non-default createdAt/expiresAt/originCreatedAt and chunk.at=O', async () => {
    const h = makeHarness();
    try {
      const c1 = `c_${'d'.repeat(40)}`;
      const c2 = `c_${'e'.repeat(40)}`;
      const O = T0 - 200;
      const origCreatedAt = T0 - 100;
      const origExpiresAt = T0 + 777_777;
      const entry = writeEntry(h.spool, {
        now: origCreatedAt,
        state: 'buffered',
        overrides: {
          createdAt: origCreatedAt,
          expiresAt: origExpiresAt,
          originCreatedAt: O,
          chunks: [
            { sourceChunkId: c1, messageId: 'u_del', role: 'user', chunkIndex: 0, contentHash: '3'.repeat(64), text: 'secret-n15', at: O },
            { sourceChunkId: c2, messageId: 'u_keep', role: 'user', chunkIndex: 1, contentHash: '4'.repeat(64), text: 'keep-n15', at: O },
          ],
        },
      });
      const writes = [];
      const originalWrite = h.spool.writeEntry.bind(h.spool);
      h.spool.writeEntry = (next, options) => {
        const result = originalWrite(next, options);
        if (result?.ok && next?.batchId && next.batchId !== entry.batchId) writes.push(result.entry ?? next);
        return result;
      };
      h.setGenerate(async () => ({ ok: true, text: '[]' }));
      h.setDeletionRequest(async (path, body) => {
        if (body?.sourceChunkId === c1) {
          const tomb = {
            state: 'committed', tombstoneId: 't1', recordId: 'r1',
            sourceChunkIds: [c1], scope: 'record', targetType: 'record', deletedAt: T0 - 100,
          };
          return { ok: true, status: 200, data: { status: 'ok', matches: [tomb], committed: [tomb], pendingIntents: [], contentHashCandidates: [] } };
        }
        return { ok: true, status: 200, data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] } };
      });
      await h.runtime.enqueue(entry.batchId);
      await waitUntil(async () => h.spool.listEntries().length === 0 && h.calls.requests.some((call) => call.path === '/ingest'));
      expect(writes.length).toBeGreaterThanOrEqual(1);
      const rebatched = writes.find((item) => item.chunks?.length === 1) ?? writes[0];
      expect(rebatched.batchId).not.toBe(entry.batchId);
      expect(rebatched.createdAt).toBe(origCreatedAt);
      expect(rebatched.expiresAt).toBe(origExpiresAt);
      expect(rebatched.originCreatedAt).toBe(O);
      expect(rebatched.originExplicit).false;
    } finally {
      h.close();
    }
  });

});
