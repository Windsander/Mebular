// W2 S2 sidecar deletion outbox/ingest chain: Q6 headers, 409 all-deleted/partial/rebatch/unexplained,
// mirror-unavailable retry, capability-client raw query/401 refresh, Q7 transport-only fallback,
// online 409 deleted_target_skipped, strict staging cleanup and blockedByParent reconciliation.
import { describe, it, expect, afterEach } from '@jest/globals';
import { createServer } from 'node:http';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
import { IngestService } from '../../src/sidecar/ingest.js';
import { SidecarSettlementError } from '../../src/sidecar/errors.js';
import { reconcileDeletionReplacements } from '../../src/sidecar/outbox/intents-replacement.js';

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
