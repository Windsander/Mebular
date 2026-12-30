// W2 S2 sidecar deletion outbox/ingest chain: Q6 headers, 409 all-deleted/partial/rebatch/unexplained,
// mirror-unavailable retry, capability-client raw query/401 refresh, Q7 transport-only fallback,
// online 409 deleted_target_skipped, strict staging cleanup and blockedByParent reconciliation.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { createServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../../src/sidecar/outbox/types.js';
import { BoundedOutbox, SidecarLocalLayer } from '../../src/sidecar/local-layer.js';
import {
  CapabilityClient,
  CapabilityClientError,
} from '../../src/sidecar/capability-client.js';
import { OutboxReplayer } from '../../src/sidecar/outbox-replayer.js';
import { defaultSidecarConfig } from '../../src/sidecar/config.js';
import { IngestService, createSidecarDeletionMirror } from '../../src/sidecar/ingest.js';
import {
  buildProvenanceAttestationBinding,
  canonicalBindingBytes,
  computeDetailItemDigests,
  computeWriteItemDigests,
} from '../../src/sidecar/provenance-attestation.js';
import { hmacSha256Hex } from '../../src/sidecar/hmac-canonical.js';
import { SidecarSettlementError } from '../../src/sidecar/errors.js';
import { reconcileDeletionReplacements } from '../../src/sidecar/outbox/intents-replacement.js';

jest.setTimeout(30000);

const dirs = [];
const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'w2-deletion-outbox-'));
  dirs.push(dir);
  return dir;
}

function encodeRow(payload, seq, prevHash) {
  const body = { ...payload, seq, prevHash };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  const checksum = core.sha256Hex(core.canonicalJsonStrict(body));
  const row = { ...body, checksum };
  return { line: `${core.canonicalJsonStrict(row)}\n`, row };
}

function writeLedger(dir, events) {
  mkdirSync(dir, { recursive: true });
  const meta = encodeRow({
    event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema: 2, createdAt: 1000,
  }, 0, '0'.repeat(64));
  const lines = [meta.line];
  let prev = meta.row.checksum;
  let seq = 1;
  for (const event of events) {
    const encoded = encodeRow({ recordType: 'deletion', ledgerVersion: 1, ...event }, seq, prev);
    lines.push(encoded.line);
    prev = encoded.row.checksum;
    seq += 1;
  }
  const file = join(dir, 'deletion-ledger.jsonl');
  writeFileSync(file, lines.join(''), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  return file;
}

function committedRecord({ operationId, domain = 'user', clientItemId, recordId, deletedAt = 2000 } = {}) {
  const targetId = recordId ?? clientItemId;
  return {
    event: 'committed',
    operationId,
    tombstoneId: core.tombstoneIdForTarget(operationId, 'record', targetId),
    scope: 'record',
    domain,
    ...(recordId ? { recordId } : {}),
    ...(clientItemId ? { clientItemId } : {}),
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: [{ targetType: 'record', targetId, origin: { domain, ...(clientItemId ? { clientItemId } : {}) } }],
    deletedAt,
  };
}

function committedDomainScope({ operationId = 'op-scope', domain = 'user', deletedAt = 1000 } = {}) {
  return {
    event: 'committed',
    operationId,
    scopeId: `scope_${operationId}`,
    tombstoneId: core.scopeTombstoneIdFor(`scope_${operationId}`, 'domain', domain),
    scope: 'domain',
    domain,
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: [],
    deletedAt,
  };
}

async function makeOutbox(now = () => 10_000) {
  const dir = tempDir();
  const outboxRoot = join(dir, 'outbox');
  const outbox = new BoundedOutbox({
    root: outboxRoot,
    deadRoot: join(outboxRoot, 'dead'),
    now,
  });
  await outbox.init();
  return { dir, outboxRoot, outbox };
}

function writeItem({ id = 'ob_batch', requestId = 'req_batch', items, meta } = {}) {
  return {
    id,
    requestId,
    endpoint: '/write',
    method: 'POST',
    body: { requestId, actor: { type: 'agent', agentId: 'opencode' }, items },
    createdAt: 500,
    meta: {
      kind: 'record',
      domain: 'user',
      originCreatedAt: 450,
      originExplicit: false,
      ...(meta ?? {}),
    },
  };
}

describe('outbox-replayer S2 Q6 headers and 409 deletion reconciliation', () => {
  it('sends Q6 three headers only for legacy non-attested outbox replay', async () => {
    const { outbox } = await makeOutbox();
    await outbox.enqueue(writeItem({
      id: 'ob_legacy',
      requestId: 'req_legacy',
      items: [{ clientItemId: 'ci_legacy', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } }],
      meta: { originCreatedAt: 400, originExplicit: true },
    }));
    await outbox.enqueue(writeItem({
      id: 'ob_b1',
      requestId: 'req_b1',
      items: [{
        clientItemId: 'ci_b1', domain: 'user', kind: 'fact', content: { a: 2 },
        provenance: { evidenceVersion: 1, at: 400 },
      }],
      meta: { originCreatedAt: 400, originExplicit: true, b1Extraction: { batchId: 'b_1' } },
    }));
    const calls = [];
    const client = {
      post: async (endpoint, body, options) => {
        calls.push({ endpoint, body, options });
        return { data: { created: 1, results: [{ clientItemId: body.items[0].clientItemId, status: 'created', id: 'r1' }] } };
      },
    };
    const summary = await new OutboxReplayer({ outbox, client, now: () => 10_000 }).replayOnce();
    expect(summary).toMatchObject({ settled: 2, retried: 0, dead: 0, remaining: 0 });
    const legacy = calls.find((call) => call.options.idempotencyKey === 'req_legacy');
    expect(legacy.options.outbox).toEqual({ originCreatedAt: 400, originExplicit: true });
    const attested = calls.find((call) => call.options.idempotencyKey === 'req_b1');
    expect(attested.options.outbox).toBeUndefined();
  });

  it('all-deleted 409 refreshes mirror, calls strict cleanup callback and settles', async () => {
    const { dir, outbox } = await makeOutbox();
    writeLedger(dir, [committedRecord({ operationId: 'op_a', clientItemId: 'ci_a', deletedAt: 2000 })]);
    const mirror = (await import('../../src/sidecar/ingest.js')).createSidecarDeletionMirror({ dataDir: dir });
    await outbox.enqueue(writeItem({
      id: 'ob_dead_all',
      requestId: 'req_dead_all',
      items: [{ clientItemId: 'ci_a', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } }],
    }));
    const client = {
      post: async () => {
        throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
      },
    };
    let settledCallback = 0;
    const summary = await new OutboxReplayer({
      outbox,
      client,
      now: () => 10_000,
      deletionMirror: mirror,
      sleep: async () => undefined,
      onDeletionSettled: async () => { settledCallback += 1; },
    }).replayOnce();
    expect(summary).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(settledCallback).toBe(1);
    expect(await outbox.list()).toEqual([]);
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
  });

  it('mirror unavailable 409 is retryable deletion_ledger_unavailable (not dead)', async () => {
    const { outbox } = await makeOutbox();
    const mirror = (await import('../../src/sidecar/ingest.js')).createSidecarDeletionMirror({
      dataDir: join(tempDir(), 'missing'),
    });
    await outbox.enqueue(writeItem({
      id: 'ob_missing_mirror',
      requestId: 'req_missing_mirror',
      items: [{ clientItemId: 'ci_x', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } }],
    }));
    const client = {
      post: async () => {
        throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
      },
    };
    const summary = await new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    }).replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
    const active = await outbox.get('ob_missing_mirror');
    expect(active).toMatchObject({ lastError: 'deletion_ledger_unavailable', attempts: 1 });
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
  });

  it('partial 409 atomically rebatches survivors with deterministic IDs and clears parent body/evidence', async () => {
    const run = async () => {
      const { dir, outboxRoot, outbox } = await makeOutbox();
      writeLedger(dir, [committedRecord({ operationId: 'op_a', clientItemId: 'ci_a', deletedAt: 2000 })]);
      const mirror = (await import('../../src/sidecar/ingest.js')).createSidecarDeletionMirror({ dataDir: dir });
      await outbox.enqueue({
        ...writeItem({
          id: 'ob_partial',
          requestId: 'req_partial',
          items: [
            { clientItemId: 'ci_a', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } },
            { clientItemId: 'ci_b', domain: 'user', kind: 'fact', content: { a: 2 }, provenance: { at: 410 } },
          ],
          meta: {
            stagingChunkIds: ['rc_a', 'rc_b', 'rc_shared'],
            evidence: {
              ci_a: { stagingChunkIds: ['rc_a'], messageIds: [] },
              ci_b: { stagingChunkIds: ['rc_b', 'rc_shared'], messageIds: [] },
            },
            extractionIds: ['ext_1'],
            b1Extraction: { batchId: 'b_old' },
          },
        }),
        body: {
          requestId: 'req_partial',
          batchId: 'b_old',
          actor: { type: 'agent', agentId: 'opencode' },
          items: [
            { clientItemId: 'ci_a', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } },
            { clientItemId: 'ci_b', domain: 'user', kind: 'fact', content: { a: 2 }, provenance: { at: 410 } },
          ],
        },
      });
      let captured = null;
      let call = 0;
      const client = {
        post: async () => {
          call += 1;
          if (call === 1) {
            throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
          }
          return { data: { created: 1, results: [{ clientItemId: 'ci_b', status: 'created', id: 'r_b' }] } };
        },
      };
      const replayer = new OutboxReplayer({
        outbox,
        client: { ...client, tokenId: () => null },
        now: () => 10_000,
        deletionMirror: mirror,
        sleep: async () => undefined,
        onDeletionRebatch: async (parent, children, removedStagingIds) => {
          captured = { parent, children, removedStagingIds };
        },
      });
      const first = await replayer.replayOnce();
      expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
      expect(captured).not.toBeNull();
      expect(captured.removedStagingIds).toEqual(['rc_a']);
      expect(captured.children).toHaveLength(1);
      const child = captured.children[0];
      expect(child.id).toMatch(/^ob_[0-9a-f]{40}$/);
      expect(child.requestId).toMatch(/^req_reb_[0-9a-f]{32}$/);
      expect(child.body.requestId).toBe(child.requestId);
      expect(child.body.batchId).toMatch(/^b_rb_[0-9a-f]{32}$/);
      expect(child.body.items.map((item) => item.clientItemId)).toEqual(['ci_b']);
      expect(child.meta.clientItemIds).toEqual(['ci_b']);
      expect(child.meta.rebatch).toBe(true);
      expect(child.meta.b1Extraction.batchId).toBe(child.body.batchId);
      expect(child.meta.stagingChunkIds).toEqual(['rc_b', 'rc_shared']);
      expect(child.meta.evidence).toEqual({ ci_b: { stagingChunkIds: ['rc_b', 'rc_shared'], messageIds: [] } });
      expect(JSON.stringify({ body: child.body, meta: child.meta })).not.toContain('req_partial');
      expect(JSON.stringify({ body: child.body, meta: child.meta })).not.toContain('b_old');
      // 父项在 replaced/ 且正文/证据/staging 清空，不进 dead
      expect(await outbox.get('ob_partial')).toBeNull();
      expect(await outbox.getDead('ob_partial')).toBeNull();
      const replaced = JSON.parse(readFileSync(join(outboxRoot, 'replaced', 'ob_partial.json'), 'utf8'));
      expect(replaced).toMatchObject({
        state: 'replaced', body: {}, replacedReason: 'deletion_rebatch', replacedBy: child.id,
      });
      expect(replaced.meta.evidence).toBeUndefined();
      expect(replaced.meta.stagingChunkIds).toBeUndefined();
      expect(JSON.stringify(replaced)).not.toContain('"a":1');
      const active = await outbox.list();
      expect(active.map((item) => item.id)).toEqual([child.id]);
      expect(active[0].blockedByParent).toBeUndefined();
      // 下一轮 replay 子项成功 settled
      const second = await replayer.replayOnce();
      expect(second).toMatchObject({ settled: 1, remaining: 0 });
      return { childId: child.id, childRequestId: child.requestId, batchId: child.body.batchId };
    };
    const first = await run();
    const second = await run();
    expect(second).toEqual(first);
  });

  it('unexplained 409 retries 3 times then bounded dead without clearing staging', async () => {
    const { dir, outbox } = await makeOutbox();
    writeLedger(dir, []); // healthy empty ledger
    const mirror = (await import('../../src/sidecar/ingest.js')).createSidecarDeletionMirror({ dataDir: dir });
    await outbox.enqueue(writeItem({
      id: 'ob_unexplained',
      requestId: 'req_unexplained',
      items: [{ clientItemId: 'ci_keep', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } }],
      meta: { stagingChunkIds: ['rc_keep'] },
    }));
    let posts = 0;
    const client = {
      post: async () => {
        posts += 1;
        throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
      },
    };
    const summary = await new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    }).replayOnce();
    expect(posts).toBe(1); // 同一 replayItem 内部重查 3 次镜像，不重复 POST
    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    const dead = await outbox.getDead('ob_unexplained');
    expect(dead).toMatchObject({ error: 'unexplained_deletion_409' });
    expect(dead.meta.stagingChunkIds).toEqual(['rc_keep']);
  });

  it('reconcileDeletionReplacements unblocks orphan-blocked children after parent retired and aborts incomplete', async () => {
    const { dir, outboxRoot, outbox } = await makeOutbox();
    // 1) parent 已被替换 + child 仍 blocked → reconcile 解除 block
    writeLedger(dir, []);
    mkdirSync(join(outboxRoot, 'replaced'), { recursive: true });
    writeFileSync(join(outboxRoot, 'replaced', 'ob_parent.json'), JSON.stringify({
      version: 1, id: 'ob_parent', requestId: 'req_parent', endpoint: '/write', method: 'POST',
      body: {}, createdAt: 100, attempts: 0, lastAttemptAt: null, lastError: null,
      state: 'replaced', replacedBy: 'ob_child', replacedReason: 'deletion_rebatch',
    }));
    writeFileSync(join(outboxRoot, 'ob_child.json'), JSON.stringify({
      version: 1, id: 'ob_child', requestId: 'req_child', endpoint: '/write', method: 'POST',
      body: { items: [] }, createdAt: 100, attempts: 0, lastAttemptAt: null, lastError: null,
      state: 'active', blockedByParent: 'ob_parent', parentId: 'ob_parent',
    }));
    const result = await reconcileDeletionReplacements(outbox, 10_000);
    expect(result).toEqual({ unblocked: 1, aborted: 0 });
    const child = JSON.parse(readFileSync(join(outboxRoot, 'ob_child.json'), 'utf8'));
    expect(child.blockedByParent).toBeUndefined();
    // 解除后不可租状态消失但可正常读取
    expect((await outbox.list()).map((item) => item.id)).toEqual(['ob_child']);

    // 2) parent 仍 active + child blocked（崩溃在 parent 退休前）→ abort 清理 child，parent 保持
    writeFileSync(join(outboxRoot, 'ob_parent2.json'), JSON.stringify({
      version: 1, id: 'ob_parent2', requestId: 'req_parent2', endpoint: '/write', method: 'POST',
      body: { items: [] }, createdAt: 100, attempts: 0, lastAttemptAt: null, lastError: null, state: 'active',
    }));
    writeFileSync(join(outboxRoot, 'ob_child2.json'), JSON.stringify({
      version: 1, id: 'ob_child2', requestId: 'req_child2', endpoint: '/write', method: 'POST',
      body: { items: [] }, createdAt: 100, attempts: 0, lastAttemptAt: null, lastError: null,
      state: 'active', blockedByParent: 'ob_parent2',
    }));
    const result2 = await reconcileDeletionReplacements(outbox, 10_000);
    expect(result2).toEqual({ unblocked: 0, aborted: 1 });
    expect(readFileSync(join(outboxRoot, 'ob_parent2.json'), 'utf8')).toContain('ob_parent2');
    await expect(outbox.get('ob_child2')).resolves.toBeNull();
  });
});

describe('capability-client S2 raw deletions/query and header passthrough', () => {
  it('passes x-mebular-* headers, re-reads token on 401, maps error envelopes and raw 2xx body', async () => {
    const seen = [];
    let calls = 0;
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        calls += 1;
        seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.setHeader('content-type', 'application/json');
        if (calls === 1) {
          res.statusCode = 401;
          res.end(JSON.stringify({ ok: false, error: { code: 'capability_token_invalid', message: 'expired', retryable: false } }));
          return;
        }
        if (calls === 2) {
          res.statusCode = 200;
          res.end(JSON.stringify({ httpStatus: 200, status: 'ok', mode: 'list', ledgerState: 'healthy', matches: [{ id: 'm1' }] }));
          return;
        }
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false, error: { code: 'deletion_ledger_unavailable', message: 'down', retryable: true } }));
      });
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const client = new CapabilityClient({
      baseUrl: `http://127.0.0.1:${port}/internal/memory/v1`,
      token: 'old-token',
      readToken: () => 'new-token',
      retries: 0,
    });
    const ok = await client.queryDeletions({ domain: 'user' });
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ status: 'ok', matches: [{ id: 'm1' }] });
    expect(seen[0].headers.authorization).toBe('Bearer old-token');
    expect(seen[1].headers.authorization).toBe('Bearer new-token');
    expect(seen[1].url).toBe('/internal/memory/v1/deletions/query');
    expect(JSON.parse(seen[1].body)).toEqual({ domain: 'user' });

    await expect(client.post('/write', { items: [] }, {
      headers: {
        'x-mebular-outbox-replay': '1',
        'x-mebular-origin-created-at': '42',
        'x-mebular-origin-explicit': '1',
        authorization: 'Bearer override-attempt',
      },
      outbox: { originCreatedAt: 123, originExplicit: true },
    })).rejects.toMatchObject({
      code: 'deletion_ledger_unavailable', status: 503, retryable: true,
    });
    expect(seen[2].headers['x-mebular-outbox-replay']).toBe('1');
    expect(seen[2].headers['x-mebular-origin-created-at']).toBe('123');
    expect(seen[2].headers['x-mebular-origin-explicit']).toBe('1');
    expect(seen[2].headers.authorization).toBe('Bearer new-token');
  });
});

describe('queryDeletionsForHttp Q7 transport-only fallback', () => {
  it('authoritative responses never fall back to mirror; transport errors use healthy mirror only', async () => {
    const { dir } = await makeOutbox();
    const local = new SidecarLocalLayer({ root: dir });
    await local.init();
    writeLedger(dir, [committedRecord({ operationId: 'op_q7', clientItemId: 'ci_q7', deletedAt: 2000 })]);
    const makeService = (client, ledgerDir = dir) => new IngestService({
      config: defaultSidecarConfig(),
      local,
      client,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: ledgerDir,
      now: () => 10_000,
    });

    // 200 status ok 原样透传
    const okService = makeService({
      queryDeletions: async () => ({
        status: 200,
        data: { httpStatus: 200, status: 'ok', mode: 'list', ledgerState: 'healthy', matches: [{ clientItemId: 'ci_q7' }] },
        warnings: ['w1'],
        degraded: false,
      }),
    });
    expect(await okService.queryDeletionsForHttp({ domain: 'user' })).toMatchObject({
      status: 200, data: { ledgerState: 'healthy', matches: [{ clientItemId: 'ci_q7' }] }, warnings: ['w1'], degraded: false,
    });

    // 200 status unavailable：权威响应不回落 mirror（此时 mirror 健康）
    const unavailable200 = makeService({
      queryDeletions: async () => ({
        status: 200,
        data: { httpStatus: 200, status: 'unavailable', ledgerState: 'incomplete_scope_guard', blocked: true },
        warnings: [], degraded: false,
      }),
    });
    expect(await unavailable200.queryDeletionsForHttp({ domain: 'user' })).toMatchObject({
      status: 503, data: { status: 'unavailable', code: 'deletion_ledger_unavailable', retryable: true }, degraded: true,
    });

    // 503 错误信封：不回落 mirror
    const error503 = makeService({
      queryDeletions: async () => {
        throw new CapabilityClientError('deletion_ledger_unavailable', 'down', { status: 503, retryable: true });
      },
    });
    expect(await error503.queryDeletionsForHttp({ domain: 'user' })).toMatchObject({
      status: 503, data: { code: 'deletion_ledger_unavailable', retryable: true },
    });

    // 仅 transport 不可达 + mirror healthy → mirror_offline 视图
    const transport = makeService({
      queryDeletions: async () => {
        throw new CapabilityClientError('network_error', 'refused', { status: 0, retryable: true });
      },
    });
    const offline = await transport.queryDeletionsForHttp({ domain: 'user' });
    expect(offline).toMatchObject({ status: 200, degraded: true });
    expect(offline.data).toMatchObject({
      httpStatus: 200, status: 'ok', ledgerState: 'mirror_offline', degraded: true,
    });
    expect(offline.data.blocked).toBeUndefined();
    expect(offline.data.matches.map((match) => match.clientItemId)).toEqual(['ci_q7']);

    // transport 不可达 + mirror 缺失/不完整 → 503
    const missingDir = tempDir();
    const missingTransport = new IngestService({
      config: defaultSidecarConfig(),
      local: new SidecarLocalLayer({ root: missingDir }),
      client: {
        queryDeletions: async () => {
          throw new CapabilityClientError('timeout', 'timeout', { status: 0, retryable: true });
        },
      },
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: missingDir,
      now: () => 10_000,
    });
    await missingTransport.local.init();
    expect(await missingTransport.queryDeletionsForHttp({ domain: 'user' })).toMatchObject({
      status: 503, data: { code: 'deletion_ledger_unavailable', status: 'unavailable', retryable: true },
    });

    // 离线 mirror 参数校验失败 → 422 validation_failed
    await expect(transport.queryDeletionsForHttp({ scope: 'bogus' })).rejects.toMatchObject({
      code: 'validation_failed', status: 422,
    });
    await expect(transport.queryDeletionsForHttp({ scope: 'bogus' })).rejects.toBeInstanceOf(SidecarSettlementError);
  });
});

describe('online ingest 409 deletion handling and strict staging cleanup', () => {
  it('all items deleted by domain scope → 409 skips settlement, clears staging, marks extraction/batch deleted_target_skipped', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    writeLedger(dir, [committedDomainScope({ domain: 'user', deletedAt: 1000 })]);
    const client = {
      tokenId: () => null,
      write: async () => {
        throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
      },
      detailWrite: async () => { throw new Error('must not be called'); },
    };
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      now: () => 10_000,
    });
    await service.init();
    const result = await service.ingest({
      requestId: 'req_online_deleted',
      agentId: 'opencode',
      threadId: 'th_online_deleted',
      chunks: [{ role: 'user', text: '我喜欢深色主题', messageId: 'm1', at: 1000 }],
    });
    expect(result.status).toBe(200);
    expect(result.data.extraction.status).toBe('failed');
    expect(result.data.warnings).toContain('deleted_target_skipped');
    expect(result.data.stagingChunkIds).toEqual([]);
    expect(await local.store.countStagingChunks({ includeExpired: true })).toBe(0);
    expect(await local.outbox.stats()).toMatchObject({ items: 0 });
    expect(service.extractionBatchLedger.latest(result.data.extraction.id)).toMatchObject({
      status: 'failed', reason: 'deleted_target_skipped',
    });
  });

  it('clearStagingForDeletionStrict protects other active outbox/pending extraction staging and fails closed on residual', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client: null,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      now: () => 10_000,
    });
    const chunk = (id, text) => ({
      schema: 1, id, threadId: 't', agentId: 'a', hostId: 'h', role: 'user', text, mime: 'text/plain',
      at: 1000, contentHash: core.sha256Hex(text), redaction: { applied: false, rules: [] }, expiresAt: 100_000,
    });
    await local.store.putStagingChunk('c', chunk('rc_1', 'one'));
    await local.store.putStagingChunk('c', chunk('rc_2', 'two'));
    await local.store.putStagingChunk('c', chunk('rc_3', 'three'));
    await local.outbox.enqueue({
      id: 'ob_protect', requestId: 'req_protect', endpoint: '/write', method: 'POST', body: { items: [] },
      createdAt: 1000, meta: { stagingChunkIds: ['rc_2'] },
    });
    const res = await service.clearStagingForDeletionStrict(['rc_1', 'rc_2', 'rc_3'], {
      excludeOutboxIds: [],
    });
    expect(res.purged).toEqual(['rc_1', 'rc_3']);
    expect((await local.store.listStagingChunks({ includeExpired: true })).map((c) => c.id)).toEqual(['rc_2']);
    // 排除自身/指定 outbox 后可清理
    const res2 = await service.clearStagingForDeletionStrict(['rc_2'], { excludeOutboxIds: ['ob_protect'] });
    expect(res2.purged).toEqual(['rc_2']);
    expect(await local.store.countStagingChunks({ includeExpired: true })).toBe(0);
  });

  it('local-store deleteStagingChunks write failure rolls back in-memory staging', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    const chunk = (id, text) => ({
      schema: 1, id, threadId: 't', agentId: 'a', hostId: 'h', role: 'user', text, mime: 'text/plain',
      at: 1000, contentHash: core.sha256Hex(text), redaction: { applied: false, rules: [] }, expiresAt: 100_000,
    });
    await local.store.putStagingChunk('c', chunk('rc_rb_1', 'one'));
    await local.store.putStagingChunk('c', chunk('rc_rb_2', 'two'));
    const original = local.store.writeStagingAtomic.bind(local.store);
    local.store.writeStagingAtomic = async () => {
      throw new Error('disk full');
    };
    try {
      await expect(local.store.deleteStagingChunks(['rc_rb_1'])).rejects.toThrow('disk full');
    } finally {
      local.store.writeStagingAtomic = original;
    }
    expect((await local.store.listStagingChunks({ includeExpired: true })).map((c) => c.id).sort())
      .toEqual(['rc_rb_1', 'rc_rb_2']);
  });
});


// ---------------------------------------------------------------------------
// G1 P1 regression fixtures/helpers（真实 HTTP/磁盘/账本/HMAC/重启）
// ---------------------------------------------------------------------------

function stagingChunk(id, text) {
  return {
    schema: 1, id, threadId: 'th', agentId: 'opencode', hostId: 'h', role: 'user',
    text, mime: 'text/plain', at: 1000, contentHash: core.sha256Hex(text),
    redaction: { applied: false, rules: [] }, expiresAt: 1_000_000,
  };
}

function writeGuardStateIncomplete(dir, domain = 'user') {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'deletion-guard-state.json');
  writeFileSync(file, JSON.stringify({
    version: 1,
    initializedAt: 1000,
    incompleteNamespaces: {
      [domain]: { since: 1000, reasonCodes: ['malformed_scope_additive'], markedClock: { dev: 1 } },
    },
    scopeGuardWatermark: {},
  }), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
}

const SRC_SHARED = `c_${'a'.repeat(40)}`;
const SRC_A = `c_${'b'.repeat(40)}`;
const SRC_B = `c_${'c'.repeat(40)}`;
const SRC_LIVE = `c_${'d'.repeat(40)}`;
const SRC_SIB = `c_${'e'.repeat(40)}`;
const SRC_ON_SHARED = `c_${'1'.repeat(40)}`;
const SRC_ON_LIVE = `c_${'2'.repeat(40)}`;

function b1Evidence(source, messageId = 'm_b1', role = 'user') {
  const contentHash = core.sha256Hex(`content:${messageId}`);
  const quoteHash = core.sha256Hex(`quote:${messageId}`);
  return {
    sourceChunkId: source,
    messageId,
    role,
    at: 400,
    chunkIndex: 0,
    contentHash,
    quoteHash,
    spanStart: 0,
    spanEnd: 5,
    quoteLength: 5,
    normalizationVersion: 'nfkc-utf16-v1',
    unicodeVersion: '15.1.0',
    detailRef: {
      detailDomain: 'user',
      detailKind: 'raw_chunk',
      threadId: 'th',
      chunkIndex: 0,
      contentHash,
      sourceChunkId: source,
      messageId,
      role,
    },
    verification: 'verified',
    quoteKind: 'quote',
  };
}

function b1Span(recordId, sourceChunkId, spanStart, messageId = 'm_live', role = 'user') {
  return {
    recordId,
    sourceChunkId,
    messageId,
    role,
    spanStart,
    spanEnd: spanStart + 4,
    quoteLength: 4,
    quoteHash: core.sha256Hex(`span:${recordId}:${sourceChunkId}:${spanStart}`),
    normalizationVersion: 'nfkc-utf16-v1',
    unicodeVersion: '15.1.0',
  };
}

function b1Ref(recordId, sourceChunkId, messageId = 'm_live', role = 'user') {
  return {
    recordId,
    sourceChunkId,
    messageId,
    role,
    quoteHash: core.sha256Hex(`ref:${recordId}:${sourceChunkId}`),
    quoteLength: 4,
  };
}

async function startJsonServer(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = rawBody.length > 0 ? JSON.parse(rawBody) : null; } catch { /* ignore */ }
      requests.push({ url: req.url, method: req.method, headers: req.headers, rawBody, body });
      const out = handler({ url: req.url, headers: req.headers, rawBody, body, index: requests.length - 1 });
      res.statusCode = out.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(out.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { baseUrl: `http://127.0.0.1:${port}/internal/memory/v1`, requests };
}

function verifyAttestation(header, rawBody, secret, route, requestId) {
  if (typeof header !== 'string') return false;
  const parts = header.split('.');
  if (parts.length !== 5 || parts[0] !== 'v2') return false;
  const payload = JSON.parse(rawBody);
  const binding = buildProvenanceAttestationBinding({
    keySlot: parts[1],
    timestamp: Number(parts[2]),
    nonce: parts[3],
    route,
    serverDerivedActor: 'agent:opencode',
    requestId,
    idempotencyKeyHeader: requestId,
    batchId: typeof payload.batchId === 'string' ? payload.batchId : null,
    rawBody,
    payload,
  });
  return hmacSha256Hex(secret, canonicalBindingBytes(binding)) === parts[4];
}

function makeDetailOutcome() {
  return {
    ids: [],
    written: 0,
    duplicates: 0,
    queued: 0,
    failed: 0,
    queuedRequestIds: [],
    failures: [],
    unknown: false,
    warnings: [],
  };
}

describe('G1 P1-1 outbox partial 409 fixpoint and schema audit', () => {
  it('drops evidence-emptied B1 sibling at fixpoint, keeps independent B1 survivor, and replays with valid HMAC', async () => {
    const { dir, outboxRoot, outbox } = await makeOutbox();
    writeLedger(dir, [committedRecord({ operationId: 'op_dead_src', clientItemId: 'ci_dead', deletedAt: 2000 })]);
    const secretHex = '11'.repeat(32);
    const secretPath = join(dir, 'provenance-attestation-secret');
    writeFileSync(secretPath, secretHex, { mode: 0o600 });
    try { chmodSync(secretPath, 0o600); } catch { /* ignore */ }
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    const itemDead = {
      clientItemId: 'ci_dead', domain: 'user', kind: 'fact', content: { a: 1 },
      provenance: { at: 400, sourceChunkId: SRC_SHARED },
    };
    const itemA = {
      clientItemId: 'ci_a', domain: 'user', kind: 'fact', content: { a: 2 },
      provenance: {
        evidenceVersion: 1, at: 400, sourceChunkId: SRC_A, evidenceStatus: 'verified', trustScore: '0.8800',
        evidence: [b1Evidence(SRC_SHARED, 'm_shared', 'user')],
      },
    };
    const itemB = {
      clientItemId: 'ci_b', domain: 'user', kind: 'fact', content: { a: 3 },
      provenance: {
        evidenceVersion: 1, at: 410, sourceChunkId: SRC_B, evidenceStatus: 'verified', trustScore: '0.8800',
        evidence: [b1Evidence(SRC_B, 'm_b', 'user')],
      },
    };
    await outbox.enqueue(writeItem({
      id: 'ob_fix_parent',
      requestId: 'req_fix_parent',
      items: [itemDead, itemA, itemB],
      meta: {
        stagingChunkIds: ['st_dead', 'st_a', 'st_b'],
        evidence: {
          ci_dead: { stagingChunkIds: ['st_dead'], messageIds: [] },
          ci_a: { stagingChunkIds: ['st_a'], messageIds: [] },
          ci_b: { stagingChunkIds: ['st_b'], messageIds: [] },
        },
        b1Extraction: { batchId: 'b_old' },
      },
    }));
    let calls = 0;
    const server = await startJsonServer(({ body }) => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 409,
          body: { ok: false, error: { code: 'deleted_tombstone_prevents_resurrection', message: 'deleted', retryable: false } },
        };
      }
      const ci = body?.items?.[0]?.clientItemId;
      return {
        status: 200,
        body: {
          ok: true, requestId: 'req_server', capabilityVersion: 1,
          data: {
            created: 1, duplicates: 0, failed: 0, partial: false,
            results: [{ clientItemId: ci, status: 'created', id: 'r_b' }],
          },
        },
      };
    });
    const client = new CapabilityClient({
      baseUrl: server.baseUrl,
      token: 'cap-token',
      retries: 0,
      enableProvenanceAttestation: true,
      attestationSecretPath: secretPath,
      now: () => 10_000,
    });
    const replayer = new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    });
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    const active = await outbox.list();
    expect(active).toHaveLength(1);
    const child = active[0];
    expect(child.meta.clientItemIds).toEqual(['ci_b']);
    expect(child.body.items).toHaveLength(1);
    const survivor = child.body.items[0];
    expect(survivor.clientItemId).toBe('ci_b');
    expect(survivor.provenance.evidence).toHaveLength(1);
    expect(survivor.provenance.evidence[0].sourceChunkId).toBe(SRC_B);
    expect(survivor.provenance.evidenceStatus).toBe('verified');
    expect(survivor.provenance.evidence.every((entry) => Array.isArray(entry) === false)).toBe(true);
    const expectedDigests = computeWriteItemDigests(survivor);
    expect(survivor.provenanceDigest).toBe(expectedDigests.provenanceDigest);
    expect(survivor.evidenceDigest).toBe(expectedDigests.evidenceDigest);
    expect(child.body.items.some((item) => item.clientItemId === 'ci_a')).toBe(false);
    expect(child.meta.stagingChunkIds).toEqual(['st_b']);
    expect(child.meta.evidence).toEqual({ ci_b: { stagingChunkIds: ['st_b'], messageIds: [] } });
    expect(child.meta.requestId).toBe(child.requestId);
    expect(child.meta.batchId).toBe(child.body.batchId);
    const replaced = JSON.parse(readFileSync(join(outboxRoot, 'replaced', 'ob_fix_parent.json'), 'utf8'));
    expect(replaced).toMatchObject({ state: 'replaced', body: {}, replacedReason: 'deletion_rebatch' });
    expect(replaced.meta.stagingChunkIds).toBeUndefined();
    // 下一轮真实 HMAC 签名子项重放成功
    const second = await replayer.replayOnce();
    expect(second).toMatchObject({ settled: 1, remaining: 0 });
    expect(server.requests).toHaveLength(2);
    const childReq = server.requests[1];
    expect(childReq.headers['x-mebular-internal-provenance']).toBe('b1');
    expect(typeof childReq.headers['x-mebular-provenance-attestation']).toBe('string');
    expect(verifyAttestation(
      childReq.headers['x-mebular-provenance-attestation'],
      childReq.rawBody,
      Buffer.from(secretHex, 'hex'),
      '/write',
      childReq.headers['idempotency-key'],
    )).toBe(true);
    expect(childReq.rawBody).not.toContain('ci_a');
    expect(childReq.rawBody).not.toContain(SRC_SHARED);
  });

  it('drops schema-invalid items per item with body-free audit and keeps surviving child', async () => {
    const { dir, outboxRoot, outbox } = await makeOutbox();
    writeLedger(dir, [committedRecord({ operationId: 'op_dead_aud', clientItemId: 'ci_dead', deletedAt: 2000 })]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    await outbox.enqueue(writeItem({
      id: 'ob_audit_parent',
      requestId: 'req_audit_parent',
      items: [
        { clientItemId: 'ci_dead', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } },
        { kind: 'fact', content: { secret: 'DO_NOT_LEAK_BODY' }, provenance: { at: 410 } },
        { clientItemId: 'ci_live', domain: 'user', kind: 'fact', content: { a: 2 }, provenance: { at: 420 } },
      ],
      meta: {
        stagingChunkIds: ['st_dead', 'st_live'],
        evidence: {
          ci_dead: { stagingChunkIds: ['st_dead'], messageIds: [] },
          ci_live: { stagingChunkIds: ['st_live'], messageIds: [] },
        },
      },
    }));
    let calls = 0;
    const client = {
      tokenId: () => null,
      post: async (endpoint, body) => {
        calls += 1;
        if (calls === 1) {
          throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
        }
        return { data: { created: 1, results: [{ clientItemId: body.items[0].clientItemId, status: 'created', id: 'r_live' }] } };
      },
    };
    const replayer = new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    });
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    const active = await outbox.list();
    expect(active).toHaveLength(1);
    const child = active[0];
    expect(child.body.items.map((item) => item.clientItemId)).toEqual(['ci_live']);
    expect(JSON.stringify(child.body)).not.toContain('DO_NOT_LEAK_BODY');
    expect(child.meta.deletionRebatchAudit).toEqual([
      { index: 1, clientItemId: null, reason: 'client_item_id_invalid' },
    ]);
    const replaced = JSON.parse(readFileSync(join(outboxRoot, 'replaced', 'ob_audit_parent.json'), 'utf8'));
    expect(replaced.deletionRebatchAudit).toEqual([
      { index: 1, clientItemId: null, reason: 'client_item_id_invalid' },
    ]);
    expect(JSON.stringify(replaced)).not.toContain('DO_NOT_LEAK_BODY');
    const auditFile = join(outboxRoot, 'deletion-rebatch-audit.jsonl');
    expect(existsSync(auditFile)).toBe(true);
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    const auditText = readFileSync(auditFile, 'utf8');
    expect(auditText).not.toContain('DO_NOT_LEAK_BODY');
    const auditRecord = JSON.parse(auditText.trim().split('\n')[0]);
    expect(auditRecord.entries).toEqual([{ index: 1, clientItemId: null, reason: 'client_item_id_invalid' }]);
    const second = await replayer.replayOnce();
    expect(second).toMatchObject({ settled: 1, remaining: 0 });
  });

  it('all-schema-invalid parent is retained in dead/ with audit rather than faked as deleted_target_skipped', async () => {
    const { dir, outboxRoot, outbox } = await makeOutbox();
    writeLedger(dir, [committedRecord({ operationId: 'op_dead_allbad', clientItemId: 'ci_dead', deletedAt: 2000 })]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    await outbox.enqueue(writeItem({
      id: 'ob_all_bad_parent',
      requestId: 'req_all_bad_parent',
      items: [
        { clientItemId: 'ci_dead', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } },
        { kind: 'fact', content: { a: 2 }, provenance: { at: 410 } },
      ],
    }));
    const client = {
      post: async () => {
        throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
      },
    };
    const summary = await new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    }).replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    const dead = await outbox.getDead('ob_all_bad_parent');
    expect(dead).toMatchObject({ error: 'deletion_rebatch_schema_invalid' });
    expect(dead.body.items).toHaveLength(2);
    expect(existsSync(join(outboxRoot, 'deletion-rebatch-audit.jsonl'))).toBe(true);
    expect(await outbox.list()).toEqual([]);
  });
});

describe('G1 P1-1 outbox detail fixpoint and span/digest rebuild', () => {
  it('removes detail source-in-removedSourceIds and prunes surviving B1 spans/refs with recomputed digests', async () => {
    const { dir, outbox } = await makeOutbox();
    writeLedger(dir, [
      committedRecord({ operationId: 'op_detail_ci', clientItemId: 'ci_detail_src', deletedAt: 2000 }),
      committedRecord({ operationId: 'op_rec_dead', recordId: 'rec_dead', deletedAt: 2000 }),
    ]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    const liveSpan = b1Span('rec_live', SRC_LIVE, 0);
    const deadSpan = b1Span('rec_dead', SRC_LIVE, 4);
    const removedSourceSpan = b1Span('rec_live', SRC_SHARED, 8);
    const liveRef = b1Ref('rec_live', SRC_LIVE);
    const deadRef = b1Ref('rec_dead', SRC_LIVE);
    const removedSourceRef = b1Ref('rec_live', SRC_SHARED);
    const itemRemoved = {
      clientItemId: 'ci_detail_src', domain: 'user', detailKind: 'raw_chunk', text: 'removed text',
      recordIds: ['rec_live'],
      provenance: {
        source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 400,
        sourceChunkId: SRC_SHARED, spans: [removedSourceSpan], evidenceRefs: [removedSourceRef],
      },
    };
    const itemFromRemovedSource = {
      clientItemId: 'ci_detail_from_deleted', domain: 'user', detailKind: 'raw_chunk', text: 'from deleted source',
      recordIds: ['rec_live'],
      provenance: {
        source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 410,
        sourceChunkId: SRC_SHARED, spans: [{ ...liveSpan, sourceChunkId: SRC_SHARED }], evidenceRefs: [{ ...liveRef, sourceChunkId: SRC_SHARED }],
      },
    };
    const itemLive = {
      clientItemId: 'ci_detail_live', domain: 'user', detailKind: 'raw_chunk', text: 'live blue',
      recordIds: ['rec_dead', 'rec_live'],
      provenance: {
        source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'explicit',
        hostId: 'h', messageIds: ['m_live'], evidenceVersion: 1, sourceChunkId: SRC_LIVE,
        messageId: 'm_live', role: 'user', quoteHash: null,
        normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0', at: 420,
        spans: [deadSpan, removedSourceSpan, liveSpan],
        evidenceRefs: [deadRef, removedSourceRef, liveRef],
      },
      provenanceDigest: 'stale-provenance-digest',
      evidenceDigest: 'stale-evidence-digest',
    };
    await outbox.enqueue({
      id: 'ob_detail_fix',
      requestId: 'req_detail_fix',
      endpoint: '/detail',
      method: 'POST',
      body: {
        requestId: 'req_detail_fix',
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'write',
        items: [itemRemoved, itemFromRemovedSource, itemLive],
      },
      createdAt: 500,
      meta: {
        kind: 'detail',
        domain: 'user',
        stagingChunkIds: ['st_src', 'st_from_src', 'st_live'],
        evidence: {
          ci_detail_src: { stagingChunkIds: ['st_src'], messageIds: [] },
          ci_detail_from_deleted: { stagingChunkIds: ['st_from_src'], messageIds: [] },
          ci_detail_live: { stagingChunkIds: ['st_live'], messageIds: [] },
        },
        b1Extraction: { batchId: 'b_detail_old' },
      },
    });
    let calls = 0;
    let captured = null;
    const client = {
      tokenId: () => null,
      post: async (endpoint, body) => {
        calls += 1;
        if (calls === 1) {
          throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
        }
        captured = { endpoint, body };
        return { data: { created: 1, results: [{ clientItemId: body.items[0].clientItemId, status: 'created', id: 'det_live' }] } };
      },
    };
    const replayer = new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    });
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    const active = await outbox.list();
    expect(active).toHaveLength(1);
    const child = active[0];
    expect(child.body.items.map((item) => item.clientItemId)).toEqual(['ci_detail_live']);
    const survivor = child.body.items[0];
    expect(survivor.recordIds).toEqual(['rec_live']);
    expect(survivor.provenance.sourceChunkId).toBe(SRC_LIVE);
    expect(survivor.provenance.spans.every((span) => span.recordId === 'rec_live' && span.sourceChunkId === SRC_LIVE)).toBe(true);
    expect(survivor.provenance.evidenceRefs.every((ref) => ref.recordId === 'rec_live' && ref.sourceChunkId === SRC_LIVE)).toBe(true);
    expect(survivor.provenanceDigest).not.toBe('stale-provenance-digest');
    expect(survivor.evidenceDigest).not.toBe('stale-evidence-digest');
    const derived = computeDetailItemDigests(survivor);
    expect(survivor.provenanceDigest).toBe(derived.provenanceDigest);
    expect(survivor.evidenceDigest).toBe(derived.evidenceDigest);
    expect(child.meta.stagingChunkIds).toEqual(['st_live']);
    expect(child.meta.evidence).toEqual({ ci_detail_live: { stagingChunkIds: ['st_live'], messageIds: [] } });
    const second = await replayer.replayOnce();
    expect(second).toMatchObject({ settled: 1, remaining: 0 });
    expect(captured.endpoint).toBe('/detail');
    expect(captured.body.items[0].recordIds).toEqual(['rec_live']);
  });
});

describe('G1 P1-2 scope_guard_incomplete local terminal isolation', () => {
  it('outbox 409 scope_guard_incomplete dead-letters original record preserving body/staging and batch reason', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client: null,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    await service.init();
    const result = await service.ingest({
      requestId: 'req_in_outbox',
      agentId: 'opencode',
      threadId: 'th_in_outbox',
      chunks: [{ role: 'user', text: '我喜欢蓝色主题', messageId: 'm_in_outbox', at: 1000 }],
    });
    expect([200, 202]).toContain(result.status);
    expect(result.data.queued).toBe(true);
    const activeBefore = await local.outbox.list();
    expect(activeBefore).toHaveLength(1);
    const item = activeBefore[0];
    const extractionId = result.data.extraction.id;
    const server = await startJsonServer(() => ({
      status: 409,
      body: {
        ok: false,
        error: {
          code: 'scope_guard_incomplete',
          message: '目标 scope 删除守卫不完整（incomplete/unproven）',
          retryable: false,
          details: { code: 'scope_guard_incomplete', state: 'incomplete_unproven', writesGraphAllowed: false },
        },
      },
    }));
    const client = new CapabilityClient({
      baseUrl: server.baseUrl, token: 'cap-token', retries: 0, now: () => 10_000,
    });
    const replayer = new OutboxReplayer({
      outbox: local.outbox,
      client,
      now: () => 10_000,
      deletionMirror: service.deletionMirror,
      sleep: async () => undefined,
      onComplete: async (deadItem, outcome) => {
        await service.finalizeReplayedOutbox(deadItem, outcome);
      },
    });
    const summary = await replayer.replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    expect(server.requests).toHaveLength(1);
    expect(await local.outbox.list()).toEqual([]);
    const dead = await local.outbox.getDead(item.id);
    expect(dead).toBeTruthy();
    expect(dead.error).toBe('scope_guard_incomplete');
    expect(dead.lastFailure).toMatchObject({ code: 'scope_guard_incomplete', retryable: false, disposition: 'permanent' });
    expect(dead.body.items.length).toBeGreaterThan(0);
    expect(dead.body.items[0].content).toBeTruthy();
    expect(dead.meta.stagingChunkIds.length).toBeGreaterThan(0);
    expect(await local.store.countStagingChunks({ includeExpired: true })).toBeGreaterThan(0);
    const storedExtraction = await local.cache.get(`extraction:v1:${extractionId}`);
    expect(storedExtraction.status).toBe('failed');
    expect(storedExtraction.warnings).toContain('scope_guard_incomplete');
    expect(storedExtraction.warnings).not.toContain('deleted_target_skipped');
    expect(storedExtraction.permanentFailures).toEqual(expect.arrayContaining([
      { code: 'scope_guard_incomplete', retryable: false },
    ]));
    expect(service.extractionBatchLedger.latest(extractionId)).toMatchObject({
      status: 'failed', reason: 'scope_guard_incomplete',
    });
  });

  it('online ingest 409 scope_guard_incomplete isolates to dead/, keeps staging, and never fakes deleted_target_skipped', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    writeLedger(dir, []);
    const server = await startJsonServer(() => ({
      status: 409,
      body: {
        ok: false,
        error: {
          code: 'scope_guard_incomplete',
          message: '目标 scope 删除守卫不完整（incomplete/unproven）',
          retryable: false,
          details: { code: 'scope_guard_incomplete', state: 'incomplete_unproven', writesGraphAllowed: false },
        },
      },
    }));
    const client = new CapabilityClient({
      baseUrl: server.baseUrl, token: 'cap-token', retries: 0, now: () => 10_000,
    });
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    await service.init();
    const result = await service.ingest({
      requestId: 'req_in_online',
      agentId: 'opencode',
      threadId: 'th_in_online',
      chunks: [{ role: 'user', text: '我喜欢绿色主题', messageId: 'm_in_online', at: 1000 }],
    });
    expect(result.status).toBe(200);
    expect(result.data.extraction.status).toBe('failed');
    expect(result.data.warnings).toContain('scope_guard_incomplete');
    expect(result.data.warnings).not.toContain('deleted_target_skipped');
    expect(result.data.stagingChunkIds.length).toBeGreaterThan(0);
    expect(await local.store.countStagingChunks({ includeExpired: true })).toBeGreaterThan(0);
    expect(await local.outbox.list()).toEqual([]);
    const deadList = await local.outbox.listDead();
    expect(deadList).toHaveLength(1);
    const dead = deadList[0];
    expect(dead.error).toBe('scope_guard_incomplete');
    expect(dead.body.items.length).toBeGreaterThan(0);
    expect(dead.meta.stagingChunkIds.length).toBeGreaterThan(0);
    const storedExtraction = await local.cache.get(`extraction:v1:${result.data.extraction.id}`);
    expect(storedExtraction.status).toBe('failed');
    expect(storedExtraction.warnings).toContain('scope_guard_incomplete');
    expect(storedExtraction.warnings).not.toContain('deleted_target_skipped');
    expect(storedExtraction.permanentFailures).toEqual(expect.arrayContaining([
      { code: 'scope_guard_incomplete', retryable: false },
    ]));
    expect(storedExtraction.stagingChunkIds.length).toBeGreaterThan(0);
    expect(service.extractionBatchLedger.latest(result.data.extraction.id)).toMatchObject({
      status: 'failed', reason: 'scope_guard_incomplete',
    });
  });

  it('online 409 deleted_tombstone in an IN namespace classifies as scope_guard_incomplete isolation (exact code distinction)', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    writeLedger(dir, []);
    writeGuardStateIncomplete(dir, 'user');
    const server = await startJsonServer(() => ({
      status: 409,
      body: { ok: false, error: { code: 'deleted_tombstone_prevents_resurrection', message: 'deleted', retryable: false } },
    }));
    const client = new CapabilityClient({
      baseUrl: server.baseUrl, token: 'cap-token', retries: 0, now: () => 10_000,
    });
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    await service.init();
    const result = await service.ingest({
      requestId: 'req_in_mixed_code',
      agentId: 'opencode',
      threadId: 'th_in_mixed_code',
      chunks: [{ role: 'user', text: '我喜欢紫色主题', messageId: 'm_in_mixed_code', at: 1000 }],
    });
    expect(result.status).toBe(200);
    expect(result.data.extraction.status).toBe('failed');
    expect(result.data.warnings).toContain('scope_guard_incomplete');
    expect(result.data.warnings).not.toContain('deleted_target_skipped');
    expect(await local.store.countStagingChunks({ includeExpired: true })).toBeGreaterThan(0);
    const deadList = await local.outbox.listDead();
    expect(deadList).toHaveLength(1);
    expect(deadList[0].error).toBe('scope_guard_incomplete');
    expect(service.extractionBatchLedger.latest(result.data.extraction.id)).toMatchObject({
      status: 'failed', reason: 'scope_guard_incomplete',
    });
  });
});

describe('G1 P1-3 sibling rebatch restart and online detail partial', () => {
  it('mixed b1+legacy partial rebatch children remain active and leasable after real SidecarLocalLayer restart', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    writeLedger(dir, [committedRecord({ operationId: 'op_sib_dead', clientItemId: 'ci_sib_dead', deletedAt: 2000 })]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    await local.outbox.enqueue(writeItem({
      id: 'ob_sib_mix_parent',
      requestId: 'req_sib_mix_parent',
      items: [
        { clientItemId: 'ci_sib_dead', domain: 'user', kind: 'fact', content: { a: 1 }, provenance: { at: 400 } },
        { clientItemId: 'ci_sib_leg_live', domain: 'user', kind: 'fact', content: { a: 2 }, provenance: { at: 410 } },
        {
          clientItemId: 'ci_sib_b1_live', domain: 'user', kind: 'fact', content: { a: 3 },
          provenance: {
            evidenceVersion: 1, at: 420, sourceChunkId: SRC_SIB, evidenceStatus: 'verified', trustScore: '0.8800',
            evidence: [b1Evidence(SRC_SIB, 'm_sib_b1', 'user')],
          },
        },
      ],
      meta: {
        stagingChunkIds: ['st_sib_leg', 'st_sib_b1'],
        evidence: {
          ci_sib_leg_live: { stagingChunkIds: ['st_sib_leg'], messageIds: [] },
          ci_sib_b1_live: { stagingChunkIds: ['st_sib_b1'], messageIds: [] },
        },
      },
    }));
    const client = {
      tokenId: () => null,
      post: async () => {
        throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
      },
    };
    const replayer = new OutboxReplayer({
      outbox: local.outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    });
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    const activeBefore = await local.outbox.list();
    expect(activeBefore).toHaveLength(2);
    const cis = activeBefore.map((entry) => entry.body.items[0].clientItemId).sort();
    expect(cis).toEqual(['ci_sib_b1_live', 'ci_sib_leg_live']);
    for (const child of activeBefore) {
      expect(child.meta.rebatch).toBe(true);
      expect(child.parentId).toBeUndefined();
      expect(child.lineageRootId).toBe(child.id);
      expect(child.splitDepth).toBe(1);
      const lease = await local.outbox.acquireReplayLease(child.id, { now: 10_000, leaseMs: 60_000 });
      expect(lease.state).toBe('acquired');
      if (lease.state === 'acquired') {
        await local.outbox.completeReplay(child.id, {
          outcome: 'retry',
          owner: lease.item.replayLeaseOwner,
          now: 10_000,
          error: 'lease_release',
          retryDelayMs: 0,
        });
      }
    }
    // 真实磁盘重启：init() 触发 recoverRotations/enforceSingleExecutableLeaf
    const local2 = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local2.init();
    const activeAfter = await local2.outbox.list();
    expect(activeAfter.map((entry) => entry.body.items[0].clientItemId).sort())
      .toEqual(['ci_sib_b1_live', 'ci_sib_leg_live']);
    expect(await local2.outbox.deadStats()).toMatchObject({ items: 0 });
    expect(await local2.outbox.get('ob_sib_mix_parent')).toBeNull();
    for (const child of activeAfter) {
      const lease = await local2.outbox.acquireReplayLease(child.id, { now: 10_000, leaseMs: 60_000 });
      expect(lease.state).toBe('acquired');
      if (lease.state === 'acquired') {
        await local2.outbox.completeReplay(child.id, {
          outcome: 'retry',
          owner: lease.item.replayLeaseOwner,
          now: 10_000,
          error: 'lease_release',
          retryDelayMs: 0,
        });
      }
    }
  });

  it('online detail 409 with only partial parent death enqueues pruned B1 survivor (never early none) and filters spans/refs/digests', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    writeLedger(dir, [
      committedRecord({ operationId: 'op_det_ci_dead', clientItemId: 'ci_det_dead', deletedAt: 2000 }),
      committedRecord({ operationId: 'op_det_rec_dead', recordId: 'rec_dead', deletedAt: 2000 }),
    ]);
    await local.store.putStagingChunk('c', stagingChunk('st_det_dead', 'dead detail text'));
    await local.store.putStagingChunk('c', stagingChunk('st_det_live', 'live detail text'));
    await local.cache.set('extraction:v1:ext_detail_partial', {
      version: 1, id: 'ext_detail_partial', status: 'pending', extractor: 'heuristic',
      records: [], detailIds: [], warnings: [], degraded: false,
      expiresAt: 1_000_000, createdAt: 1000, agentId: 'opencode', threadId: 'th',
      domain: 'user', stagingChunkIds: ['st_det_dead', 'st_det_live'], rawChunkIds: ['st_det_dead', 'st_det_live'],
      messageIds: ['m1'], outboxIds: ['ob_online_detail_old'],
    }, { ttlMs: 990_000 });
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client: { tokenId: () => null },
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    const liveSpan = b1Span('rec_live', SRC_LIVE, 0);
    const deadSpan = b1Span('rec_dead', SRC_LIVE, 4);
    const liveRef = b1Ref('rec_live', SRC_LIVE);
    const deadRef = b1Ref('rec_dead', SRC_LIVE);
    const itemDead = {
      clientItemId: 'ci_det_dead', domain: 'user', detailKind: 'raw_chunk', text: 'dead detail text',
      recordIds: ['rec_live'],
      provenance: { source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 400 },
    };
    const itemPartial = {
      clientItemId: 'ci_det_partial', domain: 'user', detailKind: 'raw_chunk', text: 'live detail text',
      recordIds: ['rec_dead', 'rec_live'],
      provenance: {
        source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'explicit',
        hostId: 'h', messageIds: ['m_live'], evidenceVersion: 1, sourceChunkId: SRC_LIVE,
        messageId: 'm_live', role: 'user', quoteHash: null,
        normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0', at: 420,
        spans: [deadSpan, liveSpan], evidenceRefs: [deadRef, liveRef],
      },
      provenanceDigest: 'stale-detail-provenance',
      evidenceDigest: 'stale-detail-evidence',
    };
    const outcome = makeDetailOutcome();
    const context = {
      agentId: 'opencode', threadId: 'th', messageIds: ['m_live'],
      stagingChunkIds: ['st_det_dead', 'st_det_live'], extractionId: 'ext_detail_partial',
      extractor: 'heuristic', source: 'runtime', originCreatedAt: 450, originExplicit: false,
    };
    const handled = await service.handleOnlineDetailDeletion409({
      batch: [itemDead, itemPartial],
      batchStagingIds: ['st_det_dead', 'st_det_live'],
      requestId: 'req_online_detail_old',
      actor: { type: 'agent', agentId: 'opencode' },
      outcome,
      extractionIds: ['ext_detail_partial'],
      context,
      detailChunkIds: new Map([['ci_det_dead', 'st_det_dead'], ['ci_det_partial', 'st_det_live']]),
      error: new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false }),
    });
    expect(handled).toBe('partial');
    expect(outcome.queued).toBe(1);
    expect(outcome.failed).toBe(0);
    expect(outcome.warnings).toContain('deleted_409_partial_rebatch');
    const active = await local.outbox.list();
    expect(active).toHaveLength(1);
    const child = active[0];
    expect(child.body.items.map((item) => item.clientItemId)).toEqual(['ci_det_partial']);
    const survivor = child.body.items[0];
    expect(survivor.recordIds).toEqual(['rec_live']);
    expect(survivor.provenance.spans.every((span) => span.recordId === 'rec_live')).toBe(true);
    expect(survivor.provenance.evidenceRefs.every((ref) => ref.recordId === 'rec_live')).toBe(true);
    expect(survivor.provenanceDigest).not.toBe('stale-detail-provenance');
    expect(survivor.evidenceDigest).not.toBe('stale-detail-evidence');
    const derived = computeDetailItemDigests(survivor);
    expect(survivor.provenanceDigest).toBe(derived.provenanceDigest);
    expect(survivor.evidenceDigest).toBe(derived.evidenceDigest);
    expect(child.meta.stagingChunkIds).toEqual(['st_det_live']);
    expect(child.meta.originCreatedAt).toBe(450);
    expect(child.requestId).not.toBe('req_online_detail_old');
    expect(context.stagingChunkIds).toEqual(['st_det_live']);
    const remainingStaging = (await local.store.listStagingChunks({ includeExpired: true })).map((c) => c.id);
    expect(remainingStaging).toEqual(['st_det_live']);
    const extraction = await local.cache.get('extraction:v1:ext_detail_partial');
    expect(extraction.status).toBe('pending');
    expect(extraction.stagingChunkIds).toEqual(['st_det_live']);
    expect(extraction.outboxIds).toContain(child.id);
  });
});

describe('G1 P1-1 online write partial 409 B1 fixpoint', () => {
  it('online write 409 moves evidence-emptied B1 item to removed and enqueues only valid survivor with recomputed digests', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    writeLedger(dir, [committedRecord({ operationId: 'op_on_dead', clientItemId: 'ci_on_dead', deletedAt: 2000 })]);
    await local.store.putStagingChunk('c', stagingChunk('st_on_shared', 'shared source'));
    await local.store.putStagingChunk('c', stagingChunk('st_on_live', 'live source'));
    await local.cache.set('extraction:v1:ext_on_partial', {
      version: 1, id: 'ext_on_partial', status: 'pending', extractor: 'heuristic',
      records: [], detailIds: [], warnings: [], degraded: false,
      expiresAt: 1_000_000, createdAt: 1000, agentId: 'opencode', threadId: 'th',
      domain: 'user', stagingChunkIds: ['st_on_shared', 'st_on_live'], rawChunkIds: ['st_on_shared', 'st_on_live'],
      messageIds: ['m1'], outboxIds: ['ob_online_write_old'],
    }, { ttlMs: 990_000 });
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client: { tokenId: () => null, write: async () => { throw new Error('must not call'); } },
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    const items = [
      {
        clientItemId: 'ci_on_dead', domain: 'user', kind: 'fact', content: { a: 1 },
        provenance: { at: 400, sourceChunkId: SRC_ON_SHARED },
      },
      {
        clientItemId: 'ci_on_empty', domain: 'user', kind: 'fact', content: { a: 2 },
        provenance: {
          evidenceVersion: 1, at: 400, sourceChunkId: SRC_A,
          evidence: [b1Evidence(SRC_ON_SHARED, 'm_shared', 'user')],
        },
      },
      {
        clientItemId: 'ci_on_live', domain: 'user', kind: 'fact', content: { a: 3 },
        provenance: {
          evidenceVersion: 1, at: 410, sourceChunkId: SRC_ON_LIVE,
          evidence: [b1Evidence(SRC_ON_LIVE, 'm_live', 'user')],
        },
      },
    ];
    const context = {
      agentId: 'opencode', threadId: 'th', messageIds: ['m1'],
      stagingChunkIds: ['st_on_shared', 'st_on_live'], extractionId: 'ext_on_partial',
      extractor: 'heuristic', source: 'runtime', originCreatedAt: 450, originExplicit: false,
      evidenceByClientItemId: new Map([
        ['ci_on_dead', { stagingChunkIds: ['st_on_shared'], messageIds: [] }],
        ['ci_on_empty', { stagingChunkIds: ['st_on_shared'], messageIds: [] }],
        ['ci_on_live', { stagingChunkIds: ['st_on_live'], messageIds: [] }],
      ]),
    };
    const warnings = [];
    const outcome = await service.handleOnlineWriteDeletion409({
      items,
      requestBody: { requestId: 'req_online_write_old', actor: { type: 'agent', agentId: 'opencode' }, items },
      requestId: 'req_online_write_old',
      actor: { type: 'agent', agentId: 'opencode' },
      context,
      warnings,
      error: new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false }),
    });
    expect(outcome).toMatchObject({ queued: true, failed: 0, status: 'pending' });
    expect(outcome.warnings).toContain('deleted_409_partial_rebatch');
    const active = await local.outbox.list();
    expect(active).toHaveLength(1);
    const child = active[0];
    expect(child.body.items.map((item) => item.clientItemId)).toEqual(['ci_on_live']);
    const survivor = child.body.items[0];
    expect(survivor.provenance.evidence).toHaveLength(1);
    expect(survivor.provenance.evidence[0].sourceChunkId).toBe(SRC_ON_LIVE);
    expect(survivor.provenance.sourceChunkIds ?? []).not.toContain(SRC_ON_SHARED);
    const digests = computeWriteItemDigests(survivor);
    expect(survivor.provenanceDigest).toBe(digests.provenanceDigest);
    expect(survivor.evidenceDigest).toBe(digests.evidenceDigest);
    expect(child.meta.stagingChunkIds).toEqual(['st_on_live']);
    expect(child.requestId).not.toBe('req_online_write_old');
  });
});

describe('G1 P1-2 partial rebatch strict staging cleanup retry marker', () => {
  it('persists cleanup job on strict staging failure and retries to completion on restart/replay', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    await local.store.putStagingChunk('c', stagingChunk('rc_a', 'deleted detail body'));
    await local.store.putStagingChunk('c', stagingChunk('rc_b', 'live detail body'));
    writeLedger(dir, [committedRecord({ operationId: 'op_clean_a', clientItemId: 'ci_clean_a', deletedAt: 2000 })]);
    await local.cache.set('extraction:v1:ext_clean', {
      version: 1, id: 'ext_clean', status: 'pending', extractor: 'heuristic',
      records: [], detailIds: [], warnings: [], degraded: false,
      expiresAt: 1_000_000, createdAt: 1000, agentId: 'opencode', threadId: 'th',
      domain: 'user', stagingChunkIds: ['rc_a', 'rc_b'], rawChunkIds: ['rc_a', 'rc_b'],
      messageIds: ['m_clean'], outboxIds: ['ob_clean_parent'],
    }, { ttlMs: 990_000 });
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client: { tokenId: () => null },
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    await service.init();
    await local.outbox.enqueue({
      id: 'ob_clean_parent',
      requestId: 'req_clean_parent',
      endpoint: '/detail',
      method: 'POST',
      body: {
        requestId: 'req_clean_parent',
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'write',
        items: [
          {
            clientItemId: 'ci_clean_a', domain: 'user', detailKind: 'raw_chunk', text: 'deleted detail body',
            recordIds: ['rec_clean'], provenance: { source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 400 },
          },
          {
            clientItemId: 'ci_clean_b', domain: 'user', detailKind: 'raw_chunk', text: 'live detail body',
            recordIds: ['rec_clean'], provenance: { source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 410 },
          },
        ],
      },
      createdAt: 500,
      meta: {
        kind: 'detail',
        domain: 'user',
        stagingChunkIds: ['rc_a', 'rc_b'],
        evidence: {
          ci_clean_a: { stagingChunkIds: ['rc_a'], messageIds: [] },
          ci_clean_b: { stagingChunkIds: ['rc_b'], messageIds: [] },
        },
        extractionIds: ['ext_clean'],
        originCreatedAt: 450,
        originExplicit: false,
      },
    });
    let calls = 0;
    const client = {
      tokenId: () => null,
      post: async (endpoint, body) => {
        calls += 1;
        if (calls === 1) {
          throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
        }
        return {
          data: {
            created: 1, duplicates: 0, failed: 0,
            results: [{ clientItemId: body.items[0].clientItemId, domain: body.items[0].domain, status: 'created', id: 'det_clean_b' }],
          },
        };
      },
      detailGet: async () => ({
        data: {
          detail: {
            id: 'det_clean_b', domain: 'user', detailKind: 'raw_chunk',
            recordIds: ['rec_clean'], availability: ['available'],
          },
        },
      }),
    };
    const replayer = new OutboxReplayer({
      outbox: local.outbox,
      client,
      now: () => 10_000,
      deletionMirror: service.deletionMirror,
      sleep: async () => undefined,
      onDeletionRebatch: (parent, children, removedStagingIds) => service.applyDeletionRebatch(parent, children, removedStagingIds),
      onDeletionSettled: (item) => service.finalizeDeletedOutbox(item),
      onSettled: (item, data) => service.applyReplayedOutbox(item, data),
      onComplete: (item, outcome) => service.finalizeReplayedOutbox(item, outcome),
    });
    const originalClear = local.clearStaging.bind(local);
    let injected = false;
    local.clearStaging = async (ids) => {
      if (!injected) {
        injected = true;
        throw new Error('injected clearStaging failure');
      }
      return originalClear(ids);
    };
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
    const markerFile = join(dir, 'deletion-staging-cleanup.json');
    expect(existsSync(markerFile)).toBe(true);
    const jobs = JSON.parse(readFileSync(markerFile, 'utf8')).jobs;
    expect(jobs).toHaveLength(1);
    expect(jobs[0].stagingIds).toEqual(['rc_a']);
    const activeAfterFirst = await local.outbox.list();
    expect(activeAfterFirst).toHaveLength(1);
    const child = activeAfterFirst[0];
    expect(child.meta.stagingChunkIds).toEqual(['rc_b']);
    expect((await local.store.listStagingChunks({ includeExpired: true })).map((entry) => entry.id).sort())
      .toEqual(['rc_a', 'rc_b']);
    // 真实重启：新 SidecarLocalLayer + IngestService.init() 重试持久化清理任务
    const local2 = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local2.init();
    const service2 = new IngestService({
      config: defaultSidecarConfig(),
      local: local2,
      client,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    await service2.init();
    expect(existsSync(markerFile)).toBe(false);
    expect((await local2.store.listStagingChunks({ includeExpired: true })).map((entry) => entry.id))
      .toEqual(['rc_b']);
    const replayer2 = new OutboxReplayer({
      outbox: local2.outbox,
      client,
      now: () => 10_000,
      deletionMirror: service2.deletionMirror,
      sleep: async () => undefined,
      onDeletionRebatch: (parent, children, removedStagingIds) => service2.applyDeletionRebatch(parent, children, removedStagingIds),
      onDeletionSettled: (item) => service2.finalizeDeletedOutbox(item),
      onSettled: (item, data) => service2.applyReplayedOutbox(item, data),
      onComplete: (item, outcome) => service2.finalizeReplayedOutbox(item, outcome),
    });
    const second = await replayer2.replayOnce();
    expect(second).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(await local2.store.countStagingChunks({ includeExpired: true })).toBe(0);
    expect(await local2.outbox.list()).toEqual([]);
  });
});


describe('Chief REOPEN-01 R1/R2/R3 regressions', () => {
  it('R1: retry-child parent with meta.replacementOf splits mixed b1+legacy siblings that survive real restart and stay leasable; C1 single-leaf unchanged', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    writeLedger(dir, [committedRecord({ operationId: 'op_r1_dead', clientItemId: 'ci_r1_dead', deletedAt: 2000 })]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    await local.outbox.enqueue(writeItem({
      id: 'ob_r1_orig',
      requestId: 'req_r1_orig',
      items: [{ clientItemId: 'ci_r1_orig', domain: 'user', kind: 'fact', content: { a: 0 }, provenance: { at: 400 } }],
    }));
    const retryChild = await local.outbox.replaceWithRetryChild('ob_r1_orig', {
      id: 'ob_r1_retry_parent',
      requestId: 'req_r1_retry_parent',
      endpoint: '/write',
      createdAt: 450,
      body: {
        requestId: 'req_r1_retry_parent',
        batchId: 'b_r1_old',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [
          {
            clientItemId: 'ci_r1_dead', domain: 'user', kind: 'fact', content: { a: 1 },
            provenance: { at: 400, sourceChunkId: SRC_SHARED },
          },
          {
            clientItemId: 'ci_r1_leg_live', domain: 'user', kind: 'fact', content: { a: 2 },
            provenance: { at: 410 },
          },
          {
            clientItemId: 'ci_r1_b1_live', domain: 'user', kind: 'fact', content: { a: 3 },
            provenance: {
              evidenceVersion: 1, at: 420, sourceChunkId: SRC_SIB, evidenceStatus: 'verified', trustScore: '0.8800',
              evidence: [b1Evidence(SRC_SIB, 'm_r1_b1', 'user')],
            },
          },
        ],
      },
      meta: {
        kind: 'record',
        domain: 'user',
        originCreatedAt: 450,
        originExplicit: false,
        stagingChunkIds: ['st_r1_leg', 'st_r1_b1'],
        evidence: {
          ci_r1_leg_live: { stagingChunkIds: ['st_r1_leg'], messageIds: [] },
          ci_r1_b1_live: { stagingChunkIds: ['st_r1_b1'], messageIds: [] },
        },
      },
    }, {
      error: 'validation_failed',
      failure: {
        code: 'validation_failed', message: 'permanent mixed', at: 10_000,
        retryable: false, disposition: 'permanent', stage: 'settle',
      },
      now: 10_000,
    });
    expect(retryChild.outcome).toBe('dead');
    expect(retryChild.child).toMatchObject({
      id: 'ob_r1_retry_parent',
      state: 'active',
      meta: { replacementOf: 'ob_r1_orig' },
    });
    const client = {
      tokenId: () => null,
      post: async () => {
        throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
      },
    };
    const replayer = new OutboxReplayer({
      outbox: local.outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    });
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    const activeBefore = await local.outbox.list();
    expect(activeBefore).toHaveLength(2);
    expect(activeBefore.map((entry) => entry.body.items[0].clientItemId).sort())
      .toEqual(['ci_r1_b1_live', 'ci_r1_leg_live']);
    for (const child of activeBefore) {
      expect(child.meta.rebatch).toBe(true);
      expect(child.meta.replacementOf).toBeUndefined();
      expect(child.meta.replacedBy).toBeUndefined();
      expect(child.parentId).toBeUndefined();
      expect(child.lineageRootId).toBe(child.id);
    }
    for (let round = 0; round < 2; round += 1) {
      const restarted = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
      await restarted.init();
      const active = await restarted.outbox.list();
      expect(active.map((entry) => entry.body.items[0].clientItemId).sort())
        .toEqual(['ci_r1_b1_live', 'ci_r1_leg_live']);
      const dead = await restarted.outbox.listDead();
      expect(dead.filter((entry) => entry.error === 'lineage_conflict' || entry.lastFailure?.code === 'lineage_conflict'))
        .toEqual([]);
      for (const child of active) {
        const lease = await restarted.outbox.acquireReplayLease(child.id, { now: 10_000, leaseMs: 60_000 });
        expect(lease.state).toBe('acquired');
        if (lease.state === 'acquired') {
          await restarted.outbox.completeReplay(child.id, {
            outcome: 'retry', owner: lease.item.replayLeaseOwner, now: 10_000, error: 'lease_release', retryDelayMs: 0,
          });
        }
      }
    }

    // C1 普通同 lineage 仍按 enforceSingleExecutableLeaf 合并为单 leaf，其余显式 dead/lineage_conflict。
    const dirC1 = tempDir();
    const localC1 = new SidecarLocalLayer({ root: dirC1, now: () => 10_000 });
    await localC1.init();
    const c1Root = join(dirC1, 'outbox');
    const c1Base = (id, createdAt) => ({
      version: 1,
      id,
      requestId: `req_${id}`,
      endpoint: '/write',
      method: 'POST',
      body: { requestId: `req_${id}`, actor: { type: 'agent', agentId: 'opencode' }, items: [] },
      createdAt,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_c1_root',
      generation: 0,
      splitDepth: 1,
      parentId: 'ob_c1_root',
      meta: { kind: 'record', domain: 'user', replacementOf: 'ob_c1_root' },
    });
    writeFileSync(join(c1Root, 'ob_c1_a.json'), JSON.stringify(c1Base('ob_c1_a', 500)));
    writeFileSync(join(c1Root, 'ob_c1_b.json'), JSON.stringify(c1Base('ob_c1_b', 501)));
    const restartedC1 = new SidecarLocalLayer({ root: dirC1, now: () => 10_000 });
    await restartedC1.init();
    const activeC1 = await restartedC1.outbox.list();
    expect(activeC1).toHaveLength(1);
    const deadC1 = await restartedC1.outbox.listDead();
    expect(deadC1).toHaveLength(1);
    expect(deadC1[0]).toMatchObject({ error: 'lineage_conflict', state: 'dead' });
  });

  it('R2: persists extraction reconciliation job before extraction cache mutation; restart retry updates extraction and cleans deleted staging', async () => {
    const dir = tempDir();
    const local = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local.init();
    await local.store.putStagingChunk('c', stagingChunk('rc_r2_a', 'deleted r2 body'));
    await local.store.putStagingChunk('c', stagingChunk('rc_r2_b', 'live r2 body'));
    writeLedger(dir, [committedRecord({ operationId: 'op_r2_a', clientItemId: 'ci_r2_a', deletedAt: 2000 })]);
    await local.cache.set('extraction:v1:ext_r2', {
      version: 1, id: 'ext_r2', status: 'pending', extractor: 'heuristic',
      records: [], detailIds: [], warnings: [], degraded: false,
      expiresAt: 1_000_000, createdAt: 1000, agentId: 'opencode', threadId: 'th',
      domain: 'user', stagingChunkIds: ['rc_r2_a', 'rc_r2_b'], rawChunkIds: ['rc_r2_a', 'rc_r2_b'],
      messageIds: ['m_r2'], outboxIds: ['ob_r2_parent'],
    }, { ttlMs: 990_000 });
    const service = new IngestService({
      config: defaultSidecarConfig(),
      local,
      client: { tokenId: () => null },
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    await service.init();
    await local.outbox.enqueue({
      id: 'ob_r2_parent',
      requestId: 'req_r2_parent',
      endpoint: '/detail',
      method: 'POST',
      body: {
        requestId: 'req_r2_parent',
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'write',
        items: [
          {
            clientItemId: 'ci_r2_a', domain: 'user', detailKind: 'raw_chunk', text: 'deleted r2 body',
            recordIds: ['rec_r2'], provenance: { source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 400 },
          },
          {
            clientItemId: 'ci_r2_b', domain: 'user', detailKind: 'raw_chunk', text: 'live r2 body',
            recordIds: ['rec_r2'], provenance: { source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 410 },
          },
        ],
      },
      createdAt: 500,
      meta: {
        kind: 'detail',
        domain: 'user',
        stagingChunkIds: ['rc_r2_a', 'rc_r2_b'],
        evidence: {
          ci_r2_a: { stagingChunkIds: ['rc_r2_a'], messageIds: [] },
          ci_r2_b: { stagingChunkIds: ['rc_r2_b'], messageIds: [] },
        },
        extractionIds: ['ext_r2'],
        originCreatedAt: 450,
        originExplicit: false,
      },
    });
    let calls = 0;
    const client = {
      tokenId: () => null,
      post: async (endpoint, body) => {
        calls += 1;
        if (calls === 1) {
          throw new CapabilityClientError('deleted_tombstone_prevents_resurrection', 'deleted', { status: 409, retryable: false });
        }
        return {
          data: {
            created: 1, duplicates: 0, failed: 0,
            results: [{ clientItemId: body.items[0].clientItemId, domain: body.items[0].domain, status: 'created', id: 'det_r2_b' }],
          },
        };
      },
      detailGet: async () => ({
        data: {
          detail: {
            id: 'det_r2_b', domain: 'user', detailKind: 'raw_chunk',
            recordIds: ['rec_r2'], availability: ['available'],
          },
        },
      }),
    };
    const replayer = new OutboxReplayer({
      outbox: local.outbox,
      client,
      now: () => 10_000,
      deletionMirror: service.deletionMirror,
      sleep: async () => undefined,
      onDeletionRebatch: (parent, children, removedStagingIds) => service.applyDeletionRebatch(parent, children, removedStagingIds),
      onDeletionSettled: (item) => service.finalizeDeletedOutbox(item),
      onSettled: (item, data) => service.applyReplayedOutbox(item, data),
      onComplete: (item, outcome) => service.finalizeReplayedOutbox(item, outcome),
    });
    const originalCacheSet = local.cache.set.bind(local.cache);
    let injected = false;
    local.cache.set = async (key, value, opts) => {
      if (!injected && typeof key === 'string' && key.startsWith('extraction:v1:')) {
        injected = true;
        throw new Error('injected extraction cache set failure');
      }
      return originalCacheSet(key, value, opts);
    };
    try {
      const first = await replayer.replayOnce();
      expect(first).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
      expect(injected).toBe(true);
    } finally {
      local.cache.set = originalCacheSet;
    }
    const markerFile = join(dir, 'deletion-staging-cleanup.json');
    expect(existsSync(markerFile)).toBe(true);
    const marker = JSON.parse(readFileSync(markerFile, 'utf8'));
    expect(marker.jobs).toHaveLength(1);
    expect(marker.jobs[0].stagingIds).toEqual(['rc_r2_a']);
    expect(marker.jobs[0].extractionRecons).toEqual([
      {
        extractionId: 'ext_r2',
        parentId: 'ob_r2_parent',
        childIds: [expect.stringMatching(/^ob_[0-9a-f]{40}$/)],
        survivingStagingIds: ['rc_r2_b'],
      },
    ]);
    const replaced = JSON.parse(readFileSync(join(dir, 'outbox', 'replaced', 'ob_r2_parent.json'), 'utf8'));
    expect(replaced).toMatchObject({ state: 'replaced', body: {}, replacedReason: 'deletion_rebatch' });
    const activeAfterFirst = await local.outbox.list();
    expect(activeAfterFirst).toHaveLength(1);
    const child = activeAfterFirst[0];
    expect(child.meta.stagingChunkIds).toEqual(['rc_r2_b']);
    expect((await local.store.listStagingChunks({ includeExpired: true })).map((entry) => entry.id).sort())
      .toEqual(['rc_r2_a', 'rc_r2_b']);
    const extractionBeforeRestart = await local.cache.get('extraction:v1:ext_r2');
    expect(extractionBeforeRestart.stagingChunkIds).toEqual(['rc_r2_a', 'rc_r2_b']);
    expect(extractionBeforeRestart.outboxIds).toEqual(['ob_r2_parent']);

    const local2 = new SidecarLocalLayer({ root: dir, now: () => 10_000 });
    await local2.init();
    const service2 = new IngestService({
      config: defaultSidecarConfig(),
      local: local2,
      client,
      identity: { cloudId: 'c', profileId: 'p', hostId: 'h' },
      deletionDataDir: dir,
      now: () => 10_000,
    });
    await service2.init();
    expect(existsSync(markerFile)).toBe(false);
    expect((await local2.store.listStagingChunks({ includeExpired: true })).map((entry) => entry.id))
      .toEqual(['rc_r2_b']);
    const extractionAfterRestart = await local2.cache.get('extraction:v1:ext_r2');
    expect(extractionAfterRestart.status).toBe('pending');
    expect(extractionAfterRestart.stagingChunkIds).toEqual(['rc_r2_b']);
    expect(extractionAfterRestart.rawChunkIds).toEqual(['rc_r2_b']);
    expect(extractionAfterRestart.outboxIds).toContain(child.id);
    expect(extractionAfterRestart.outboxIds).not.toContain('ob_r2_parent');
    const replayer2 = new OutboxReplayer({
      outbox: local2.outbox,
      client,
      now: () => 10_000,
      deletionMirror: service2.deletionMirror,
      sleep: async () => undefined,
      onDeletionRebatch: (parent, children, removedStagingIds) => service2.applyDeletionRebatch(parent, children, removedStagingIds),
      onDeletionSettled: (item) => service2.finalizeDeletedOutbox(item),
      onSettled: (item, data) => service2.applyReplayedOutbox(item, data),
      onComplete: (item, outcome) => service2.finalizeReplayedOutbox(item, outcome),
    });
    const second = await replayer2.replayOnce();
    expect(second).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(await local2.store.countStagingChunks({ includeExpired: true })).toBe(0);
    expect(await local2.outbox.list()).toEqual([]);
  });

  it('R3: nested malformed B1 evidence entry is dropped with audit while legal B1 sibling keeps real HMAC replay settled', async () => {
    const { dir, outboxRoot, outbox } = await makeOutbox();
    writeLedger(dir, [committedRecord({ operationId: 'op_r3_w_dead', clientItemId: 'ci_r3_w_dead', deletedAt: 2000 })]);
    const secretHex = '33'.repeat(32);
    const secretPath = join(dir, 'provenance-attestation-secret');
    writeFileSync(secretPath, secretHex, { mode: 0o600 });
    try { chmodSync(secretPath, 0o600); } catch { /* ignore */ }
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    await outbox.enqueue(writeItem({
      id: 'ob_r3_write_parent',
      requestId: 'req_r3_write_parent',
      items: [
        {
          clientItemId: 'ci_r3_w_dead', domain: 'user', kind: 'fact', content: { a: 1 },
          provenance: { at: 400, sourceChunkId: SRC_SHARED },
        },
        {
          clientItemId: 'ci_r3_w_bad', domain: 'user', kind: 'fact', content: { secret: 'BAD_EVIDENCE_BODY' },
          provenance: { evidenceVersion: 1, at: 400, evidence: [{}] },
        },
        {
          clientItemId: 'ci_r3_w_live', domain: 'user', kind: 'fact', content: { a: 3 },
          provenance: {
            evidenceVersion: 1, at: 410, sourceChunkId: SRC_LIVE, evidenceStatus: 'verified', trustScore: '0.8800',
            evidence: [b1Evidence(SRC_LIVE, 'm_r3_live', 'user')],
          },
        },
      ],
      meta: {
        stagingChunkIds: ['st_r3_dead', 'st_r3_live'],
        evidence: {
          ci_r3_w_dead: { stagingChunkIds: ['st_r3_dead'], messageIds: [] },
          ci_r3_w_live: { stagingChunkIds: ['st_r3_live'], messageIds: [] },
        },
      },
    }));
    let calls = 0;
    const server = await startJsonServer(({ body }) => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 409,
          body: { ok: false, error: { code: 'deleted_tombstone_prevents_resurrection', message: 'deleted', retryable: false } },
        };
      }
      return {
        status: 200,
        body: {
          ok: true, requestId: 'req_server', capabilityVersion: 1,
          data: {
            created: 1, duplicates: 0, failed: 0, partial: false,
            results: [{ clientItemId: body.items[0].clientItemId, status: 'created', id: 'r_r3_live' }],
          },
        },
      };
    });
    const client = new CapabilityClient({
      baseUrl: server.baseUrl,
      token: 'cap-token',
      retries: 0,
      enableProvenanceAttestation: true,
      attestationSecretPath: secretPath,
      now: () => 10_000,
    });
    const replayer = new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    });
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    const active = await outbox.list();
    expect(active).toHaveLength(1);
    const child = active[0];
    expect(child.body.items.map((item) => item.clientItemId)).toEqual(['ci_r3_w_live']);
    expect(JSON.stringify(child.body)).not.toContain('BAD_EVIDENCE_BODY');
    expect(child.meta.deletionRebatchAudit).toEqual([
      { index: 1, clientItemId: 'ci_r3_w_bad', reason: 'b1_evidence_source_chunk_id_invalid' },
    ]);
    const replaced = JSON.parse(readFileSync(join(outboxRoot, 'replaced', 'ob_r3_write_parent.json'), 'utf8'));
    expect(replaced.deletionRebatchAudit).toEqual([
      { index: 1, clientItemId: 'ci_r3_w_bad', reason: 'b1_evidence_source_chunk_id_invalid' },
    ]);
    const auditText = readFileSync(join(outboxRoot, 'deletion-rebatch-audit.jsonl'), 'utf8');
    expect(auditText).not.toContain('BAD_EVIDENCE_BODY');
    const second = await replayer.replayOnce();
    expect(second).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(server.requests).toHaveLength(2);
    const childReq = server.requests[1];
    expect(verifyAttestation(
      childReq.headers['x-mebular-provenance-attestation'],
      childReq.rawBody,
      Buffer.from(secretHex, 'hex'),
      '/write',
      childReq.headers['idempotency-key'],
    )).toBe(true);
    expect(childReq.rawBody).not.toContain('ci_r3_w_bad');
  });

  it('R3: nested malformed B1 detail spans/evidenceRefs are dropped with audit while legal B1 sibling keeps real HMAC replay settled', async () => {
    const { dir, outboxRoot, outbox } = await makeOutbox();
    writeLedger(dir, [
      committedRecord({ operationId: 'op_r3_d_dead', clientItemId: 'ci_r3_d_dead', deletedAt: 2000 }),
    ]);
    const secretHex = '44'.repeat(32);
    const secretPath = join(dir, 'provenance-attestation-secret');
    writeFileSync(secretPath, secretHex, { mode: 0o600 });
    try { chmodSync(secretPath, 0o600); } catch { /* ignore */ }
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    const validProvenance = (extra) => ({
      source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'explicit',
      hostId: 'h', deviceId: 'dev', threadId: 'th', messageIds: ['m_live'], rawChunkIds: [],
      evidenceVersion: 1, sourceChunkId: SRC_LIVE, messageId: 'm_live', role: 'user', quoteHash: null,
      normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0', at: 420,
      ...extra,
    });
    await outbox.enqueue({
      id: 'ob_r3_detail_parent',
      requestId: 'req_r3_detail_parent',
      endpoint: '/detail',
      method: 'POST',
      body: {
        requestId: 'req_r3_detail_parent',
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'write',
        items: [
          {
            clientItemId: 'ci_r3_d_dead', domain: 'user', detailKind: 'raw_chunk', text: 'deleted detail',
            recordIds: ['rec_live'],
            provenance: { source: 'runtime', extractor: 'heuristic', agentId: 'opencode', confirmation: 'none', at: 400 },
          },
          {
            clientItemId: 'ci_r3_d_bad_spans', domain: 'user', detailKind: 'raw_chunk', text: 'bad spans detail',
            recordIds: ['rec_live'],
            provenance: validProvenance({ spans: [{}], evidenceRefs: [] }),
          },
          {
            clientItemId: 'ci_r3_d_bad_refs', domain: 'user', detailKind: 'raw_chunk', text: 'bad refs detail',
            recordIds: ['rec_live'],
            provenance: validProvenance({
              spans: [b1Span('rec_live', SRC_LIVE, 0)],
              evidenceRefs: [{}],
            }),
          },
          {
            clientItemId: 'ci_r3_d_live', domain: 'user', detailKind: 'raw_chunk', text: 'live detail',
            recordIds: ['rec_live'],
            provenance: validProvenance({
              spans: [b1Span('rec_live', SRC_LIVE, 4)],
              evidenceRefs: [b1Ref('rec_live', SRC_LIVE)],
            }),
          },
        ],
      },
      createdAt: 500,
      meta: {
        kind: 'detail',
        domain: 'user',
        stagingChunkIds: ['st_r3_d_dead', 'st_r3_d_bad1', 'st_r3_d_bad2', 'st_r3_d_live'],
        evidence: {
          ci_r3_d_dead: { stagingChunkIds: ['st_r3_d_dead'], messageIds: [] },
          ci_r3_d_bad_spans: { stagingChunkIds: ['st_r3_d_bad1'], messageIds: [] },
          ci_r3_d_bad_refs: { stagingChunkIds: ['st_r3_d_bad2'], messageIds: [] },
          ci_r3_d_live: { stagingChunkIds: ['st_r3_d_live'], messageIds: [] },
        },
        b1Extraction: { batchId: 'b_r3_detail_old' },
      },
    });
    let calls = 0;
    const server = await startJsonServer(({ body }) => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 409,
          body: { ok: false, error: { code: 'deleted_tombstone_prevents_resurrection', message: 'deleted', retryable: false } },
        };
      }
      return {
        status: 200,
        body: {
          ok: true, requestId: 'req_server', capabilityVersion: 1,
          data: {
            created: 1, duplicates: 0, failed: 0, partial: false,
            results: [{ clientItemId: body.items[0].clientItemId, domain: body.items[0].domain, status: 'created', id: 'det_r3_live' }],
          },
        },
      };
    });
    const client = new CapabilityClient({
      baseUrl: server.baseUrl,
      token: 'cap-token',
      retries: 0,
      enableProvenanceAttestation: true,
      attestationSecretPath: secretPath,
      now: () => 10_000,
    });
    const replayer = new OutboxReplayer({
      outbox, client, now: () => 10_000, deletionMirror: mirror, sleep: async () => undefined,
    });
    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    const active = await outbox.list();
    expect(active).toHaveLength(1);
    const child = active[0];
    expect(child.body.items.map((item) => item.clientItemId)).toEqual(['ci_r3_d_live']);
    expect(child.meta.deletionRebatchAudit).toEqual([
      { index: 1, clientItemId: 'ci_r3_d_bad_spans', reason: 'spans_invalid' },
      { index: 2, clientItemId: 'ci_r3_d_bad_refs', reason: 'evidence_refs_invalid' },
    ]);
    const replaced = JSON.parse(readFileSync(join(outboxRoot, 'replaced', 'ob_r3_detail_parent.json'), 'utf8'));
    expect(replaced.deletionRebatchAudit).toHaveLength(2);
    const auditText = readFileSync(join(outboxRoot, 'deletion-rebatch-audit.jsonl'), 'utf8');
    expect(auditText).not.toContain('bad spans detail');
    expect(auditText).not.toContain('bad refs detail');
    const second = await replayer.replayOnce();
    expect(second).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(server.requests).toHaveLength(2);
    const childReq = server.requests[1];
    expect(verifyAttestation(
      childReq.headers['x-mebular-provenance-attestation'],
      childReq.rawBody,
      Buffer.from(secretHex, 'hex'),
      '/detail',
      childReq.headers['idempotency-key'],
    )).toBe(true);
    expect(childReq.rawBody).not.toContain('ci_r3_d_bad_spans');
    expect(childReq.rawBody).not.toContain('ci_r3_d_bad_refs');
  });
});
