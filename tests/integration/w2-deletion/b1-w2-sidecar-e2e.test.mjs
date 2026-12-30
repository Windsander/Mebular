// W2 S2 real-process e2e: real capability + real sidecar HTTP/disk/outbox/staging,
// deletion mirror/query/guard_check, Q6 legacy outbox 409 non-resurrection, Q7 mirror-offline fallback,
// ledger rebuild after restart, and SIGKILL outbox/staging recovery.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

jest.setTimeout(120000);

const HERE = fileURLToPath(new URL('.', import.meta.url));
const CAP_CHILD = join(HERE, 'helpers', 'w2-cap-child.mjs');
const SIDECAR_CHILD = join(HERE, 'helpers', 'w2-sidecar-child.mjs');

const children = [];
const homes = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
  for (const home of homes.splice(0)) {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), 'w2-sidecar-e2e-'));
  homes.push(home);
  return home;
}

function spawnChild(script, args) {
  const child = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  let buffer = '';
  let stderr = '';
  const lineWaiters = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) {
        let parsed = null;
        try { parsed = JSON.parse(line); } catch { /* ignore non-json */ }
        if (parsed) {
          for (const waiter of lineWaiters.slice()) {
            if (waiter.predicate(parsed)) {
              lineWaiters.splice(lineWaiters.indexOf(waiter), 1);
              waiter.resolve(parsed);
            }
          }
        }
      }
      index = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const waitFor = (predicate, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const waiter = { predicate, resolve };
    lineWaiters.push(waiter);
    const timer = setTimeout(() => {
      const idx = lineWaiters.indexOf(waiter);
      if (idx >= 0) lineWaiters.splice(idx, 1);
      reject(new Error(`child event timeout; stderr=${stderr.slice(-2000)}`));
    }, timeoutMs);
    timer.unref?.();
  });
  return { child, waitFor, stderr: () => stderr };
}

async function startCapability(home, device = 'w2-e2e-cap') {
  const proc = spawnChild(CAP_CHILD, ['--home', home, '--device', device]);
  const ready = await proc.waitFor((entry) => entry.event === 'ready');
  return { ...proc, ready };
}

async function startSidecar(home, capReady, hostToken = 'w2-e2e-host-token') {
  const proc = spawnChild(SIDECAR_CHILD, [
    '--home', home,
    '--cap-url', capReady.capabilityUrl,
    '--token', capReady.token,
    '--host-token', hostToken,
  ]);
  const ready = await proc.waitFor((entry) => entry.event === 'ready');
  return { ...proc, ready };
}

async function waitFor(predicate, timeoutMs = 20000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw lastError ?? new Error('waitFor timeout');
}

async function killHard(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

async function requestJson(url, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: response.status, body: json, text };
}

function capabilityRequest(capReady, path, { method = 'POST', body, headers = {}, idempotencyKey } = {}) {
  return requestJson(`${capReady.capabilityUrl}${path}`, {
    method,
    body,
    headers: {
      authorization: `Bearer ${capReady.token}`,
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey, 'x-mebular-idempotency-scope': '2' } : {}),
      ...headers,
    },
  });
}

function sidecarRequest(sideReady, path, { method = 'POST', body, headers = {} } = {}) {
  return requestJson(`${sideReady.url}${path}`, {
    method,
    body,
    headers: {
      authorization: `Bearer ${sideReady.hostToken}`,
      ...headers,
    },
  });
}

function readCommittedLedgerRows(home) {
  const file = join(home, 'memory-runtime', 'deletion-ledger.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter((row) => row && row.event === 'committed');
}

describe('W2 S2 sidecar real-process e2e', () => {
  it('ingest → delete → mirror/query/guard_check → Q6 409 non-resurrection → Q7 offline → ledger rebuild', async () => {
    const home = tempHome();
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);

    // M1/M6 基线：真实 sidecar ingest 写入 capability（memory record + detail）
    const ingest = await sidecarRequest(sidecar.ready, '/ingest', {
      body: {
        requestId: 'req_e2e_1',
        agentId: 'opencode',
        threadId: 'th_e2e_1',
        chunks: [{ role: 'user', text: '我喜欢深色主题', messageId: 'm_e2e_1' }],
      },
    });
    expect(ingest.status).toBe(200);
    expect(ingest.body).toMatchObject({ ok: true });
    expect(ingest.body.data.records.length).toBeGreaterThanOrEqual(1);
    const recordId = ingest.body.data.records[0].id;
    const clientItemId = ingest.body.data.records[0].clientItemId;
    expect(typeof recordId).toBe('string');

    const query = await capabilityRequest(cap.ready, '/query', {
      body: { actor: { type: 'agent', agentId: 'opencode' }, query: '深色主题', domains: ['user'], limit: 10 },
      idempotencyKey: 'req_e2e_query_1',
    });
    expect(query.status).toBe(200);
    expect(query.body.data.records.some((record) => record.id === recordId)).toBe(true);

    // M2/M5：真实能力删除（窄墓碑写入 deletion ledger）
    const del = await capabilityRequest(cap.ready, '/delete', {
      body: { actor: { type: 'user' }, ids: [recordId], domain: 'user' },
      idempotencyKey: 'req_e2e_del_1',
    });
    expect(del.status).toBe(200);
    const committedRows = await waitFor(() => {
      const rows = readCommittedLedgerRows(home);
      return rows.length > 0 ? rows : null;
    });
    const row = committedRows.find((entry) => entry.recordId === recordId
      || Array.isArray(entry.targets) && entry.targets.some((target) => target.targetId === recordId));
    expect(row).toBeTruthy();
    const ledgerClientItemId = row.clientItemId
      ?? row.targets?.find((target) => target.targetId === recordId)?.origin?.clientItemId
      ?? clientItemId;

    // S2：sidecar /deletions/query 走 capability 权威（不回落 mirror）
    const list = await sidecarRequest(sidecar.ready, '/deletions/query', { body: { domain: 'user' } });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ ok: true });
    expect(list.body.data).toMatchObject({ status: 'ok', ledgerState: 'healthy' });
    expect(list.body.data.matches.length).toBeGreaterThanOrEqual(1);
    const guardCheck = await sidecarRequest(sidecar.ready, '/deletions/query', {
      body: {
        items: [
          { domain: 'user', recordId, clientItemId: ledgerClientItemId, explicit: false },
          { domain: 'agent:free', clientItemId: 'ci_free_e2e', explicit: false, createdAt: Date.now() + 10_000 },
        ],
      },
    });
    expect(guardCheck.status).toBe(200);
    expect(guardCheck.body.data).toMatchObject({ status: 'ok', mode: 'guard_check', ledgerState: 'healthy' });
    expect(guardCheck.body.data.decisions[0]).toMatchObject({
      allow: false, code: 'deleted_tombstone_prevents_resurrection',
    });
    expect(guardCheck.body.data.decisions[1].allow).toBe(true);

    // Q6：真实 capability 接收 legacy outbox 三头；已删目标旧 replay 409 且不复活
    const replayWrite = await capabilityRequest(cap.ready, '/write', {
      body: {
        requestId: 'req_e2e_q6_replay',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId: ledgerClientItemId,
          domain: 'user',
          kind: 'preference',
          content: { entity: 'user', preferenceType: 'theme', value: 'dark' },
          provenance: { source: 'runtime', extractor: 'heuristic', at: 500 },
        }],
      },
      idempotencyKey: 'req_e2e_q6_replay',
      headers: {
        'x-mebular-outbox-replay': '1',
        'x-mebular-origin-created-at': '500',
        'x-mebular-origin-explicit': '0',
      },
    });
    expect(replayWrite.status).toBe(409);
    expect(replayWrite.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const liveAfterReplay = await capabilityRequest(cap.ready, '/query', {
      body: { actor: { type: 'agent', agentId: 'opencode' }, query: '深色主题', domains: ['user'], limit: 10 },
      idempotencyKey: 'req_e2e_query_2',
    });
    expect(liveAfterReplay.body.data.records.filter((record) => record.id === recordId)).toHaveLength(0);
    // Q6 头值非法 → 422 validation_failed
    const badHeader = await capabilityRequest(cap.ready, '/write', {
      body: {
        requestId: 'req_e2e_q6_bad',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId: 'ci_bad_header',
          domain: 'user',
          kind: 'preference',
          content: { entity: 'user', preferenceType: 'theme', value: 'light' },
          provenance: { source: 'runtime', extractor: 'heuristic', at: 500 },
        }],
      },
      idempotencyKey: 'req_e2e_q6_bad',
      headers: {
        'x-mebular-outbox-replay': '2',
        'x-mebular-origin-created-at': '500',
        'x-mebular-origin-explicit': '0',
      },
    });
    expect(badHeader.status).toBe(422);
    expect(badHeader.body.error.code).toBe('validation_failed');

    // Q7：capability 被 SIGKILL（transport 不可达）→ sidecar 健康 mirror 离线回落
    await killHard(cap.child);
    const offline = await sidecarRequest(sidecar.ready, '/deletions/query', { body: { domain: 'user' } });
    expect(offline.status).toBe(200);
    expect(offline.body.data).toMatchObject({
      status: 'ok', ledgerState: 'mirror_offline', degraded: true,
    });
    expect(offline.body.data.matches.length).toBeGreaterThanOrEqual(1);
    const offlineGuard = await sidecarRequest(sidecar.ready, '/deletions/query', {
      body: { items: [{ domain: 'user', recordId, clientItemId: ledgerClientItemId, explicit: false }] },
    });
    expect(offlineGuard.status).toBe(200);
    expect(offlineGuard.body.data.decisions[0]).toMatchObject({
      allow: false, code: 'deleted_tombstone_prevents_resurrection',
    });

    // M7 真实重建：删除 ledger 文件后由 capability 从图 tombstone 重建
    const ledgerFile = join(home, 'memory-runtime', 'deletion-ledger.jsonl');
    rmSync(ledgerFile, { force: true });
    const cap2 = await startCapability(home);
    const rebuiltQuery = await waitFor(async () => {
      const result = await capabilityRequest(cap2.ready, '/deletions/query', {
        body: { domain: 'user' },
        idempotencyKey: 'req_e2e_rebuild_query',
      });
      if (result.status !== 200) return null;
      const fileOk = existsSync(ledgerFile) && readCommittedLedgerRows(home).length > 0;
      return fileOk ? result : null;
    }, 15000, 100);
    expect(rebuiltQuery.body.status).toBe('ok');
    expect(rebuiltQuery.body.matches.length).toBeGreaterThanOrEqual(1);
    // sidecar mirror stat 变化后自动恢复健康镜像（capability URL 仍旧端口不可达 → mirror_offline）
    const recovered = await waitFor(async () => {
      const result = await sidecarRequest(sidecar.ready, '/deletions/query', { body: { domain: 'user' } });
      return result.status === 200 && result.body.data?.ledgerState === 'mirror_offline'
        && result.body.data.matches.length >= 1 ? result : null;
    }, 10000, 100);
    expect(recovered.body.data.matches.length).toBeGreaterThanOrEqual(1);
  });

  it('SIGKILL sidecar with queued outbox/staging recovers on restart against restarted capability', async () => {
    const home = tempHome();
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);

    // capability 先下线，sidecar ingest 进入 outbox + 保留 staging
    await killHard(cap.child);
    const queued = await sidecarRequest(sidecar.ready, '/ingest', {
      body: {
        requestId: 'req_e2e_sigkill',
        agentId: 'opencode',
        threadId: 'th_e2e_sigkill',
        chunks: [{ role: 'user', text: '我喜欢深色主题', messageId: 'm_sigkill_1' }],
      },
    });
    expect([200, 202]).toContain(queued.status);
    expect(queued.body).toMatchObject({ ok: true });
    expect(queued.body.data.queued === true || queued.body.data.extraction.status === 'pending').toBe(true);
    const extractionId = queued.body.data.extraction.id;
    const outboxDir = join(home, 'memory-runtime', 'outbox');
    const activeOutbox = () => readdirSync(outboxDir).filter((name) => name.endsWith('.json'));
    expect(activeOutbox().length).toBeGreaterThan(0);
    const stagingFile = join(home, 'memory-runtime', 'staging', 'chunks.jsonl');
    expect(existsSync(stagingFile)).toBe(true);
    expect(readFileSync(stagingFile, 'utf8').trim().length).toBeGreaterThan(0);

    // SIGKILL sidecar 进程（模拟进程崩溃）；持久化 outbox/staging 仍在盘上
    await killHard(sidecar.child);
    expect(activeOutbox().length).toBeGreaterThan(0);

    // 重启 capability + sidecar（同 home）；startup 恢复并重放 outbox
    const cap2 = await startCapability(home);
    const sidecar2 = await startSidecar(home, cap2.ready);
    sidecar2.child.stdin.write('replay\n');

    await waitFor(async () => {
      const result = await capabilityRequest(cap2.ready, '/query', {
        body: { actor: { type: 'agent', agentId: 'opencode' }, query: '深色主题', domains: ['user'], limit: 10 },
        idempotencyKey: `req_e2e_sigkill_query_${Date.now()}`,
      });
      return result.status === 200 && result.body.data.records.length > 0 ? result : null;
    }, 20000, 150);
    await waitFor(() => activeOutbox().length === 0, 10000, 100);
    const extraction = await sidecarRequest(sidecar2.ready, `/extractions/${extractionId}`, { method: 'GET' });
    expect(extraction.status).toBe(200);
    expect(extraction.body.data.status).toBe('completed');
    expect(readFileSync(stagingFile, 'utf8').trim()).toBe('');
  });

  it('IN scope_guard_incomplete online ingest isolates to dead outbox, keeps staging, and records batch reason', async () => {
    const home = tempHome();
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);
    cap.child.stdin.write('incomplete\n');
    const ack = await cap.waitFor((entry) => entry.event === 'incomplete');
    expect(ack.ok).toBe(true);
    const ingest = await sidecarRequest(sidecar.ready, '/ingest', {
      body: {
        requestId: 'req_e2e_in_online',
        agentId: 'opencode',
        threadId: 'th_e2e_in_online',
        chunks: [{ role: 'user', text: '我喜欢靛蓝主题', messageId: 'm_e2e_in_online' }],
      },
    });
    expect([200, 202]).toContain(ingest.status);
    expect(ingest.body.ok).toBe(true);
    expect(ingest.body.data.extraction.status).toBe('failed');
    expect(ingest.body.data.warnings).toContain('scope_guard_incomplete');
    expect(ingest.body.data.warnings).not.toContain('deleted_target_skipped');
    expect(ingest.body.data.stagingChunkIds.length).toBeGreaterThan(0);
    const stagingFile = join(home, 'memory-runtime', 'staging', 'chunks.jsonl');
    expect(existsSync(stagingFile)).toBe(true);
    expect(readFileSync(stagingFile, 'utf8').trim().length).toBeGreaterThan(0);
    const deadDir = join(home, 'memory-runtime', 'outbox', 'dead');
    const deadFiles = readdirSync(deadDir).filter((name) => name.endsWith('.json'));
    expect(deadFiles).toHaveLength(1);
    const dead = JSON.parse(readFileSync(join(deadDir, deadFiles[0]), 'utf8'));
    expect(dead.error).toBe('scope_guard_incomplete');
    expect(dead.body.items.length).toBeGreaterThan(0);
    expect(dead.meta.stagingChunkIds.length).toBeGreaterThan(0);
    const batchRows = readFileSync(join(home, 'memory-runtime', 'extraction-batch-ledger.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const latest = batchRows.filter((row) => row.batchId === ingest.body.data.extraction.id).at(-1);
    expect(latest).toMatchObject({ status: 'failed', reason: 'scope_guard_incomplete' });
    const query = await capabilityRequest(cap.ready, '/query', {
      body: { actor: { type: 'agent', agentId: 'opencode' }, query: '靛蓝', domains: ['user'], limit: 5 },
      idempotencyKey: 'req_e2e_in_online_query',
    });
    expect(query.status).toBe(200);
    expect(query.body.data.records).toHaveLength(0);
  });

  it('IN scope_guard_incomplete outbox replay preserves original record in dead/ and staging across restart', async () => {
    const home = tempHome();
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);
    await killHard(cap.child);
    const queued = await sidecarRequest(sidecar.ready, '/ingest', {
      body: {
        requestId: 'req_e2e_in_outbox',
        agentId: 'opencode',
        threadId: 'th_e2e_in_outbox',
        chunks: [{ role: 'user', text: '我喜欢青色主题', messageId: 'm_e2e_in_outbox' }],
      },
    });
    expect([200, 202]).toContain(queued.status);
    expect(queued.body.ok).toBe(true);
    const extractionId = queued.body.data.extraction.id;
    const outboxDir = join(home, 'memory-runtime', 'outbox');
    expect(readdirSync(outboxDir).filter((name) => name.endsWith('.json')).length).toBeGreaterThan(0);
    await killHard(sidecar.child);
    const cap2 = await startCapability(home);
    cap2.child.stdin.write('incomplete\n');
    const ack = await cap2.waitFor((entry) => entry.event === 'incomplete');
    expect(ack.ok).toBe(true);
    const sidecar2 = await startSidecar(home, cap2.ready);
    sidecar2.child.stdin.write('replay\n');
    const deadDir = join(outboxDir, 'dead');
    const deadFile = await waitFor(() => {
      if (!existsSync(deadDir)) return null;
      const files = readdirSync(deadDir).filter((name) => name.endsWith('.json'));
      return files.length === 1 ? files[0] : null;
    }, 20000, 100);
    expect(readdirSync(outboxDir).filter((name) => name.endsWith('.json'))).toHaveLength(0);
    const dead = JSON.parse(readFileSync(join(deadDir, deadFile), 'utf8'));
    expect(dead.error).toBe('scope_guard_incomplete');
    expect(dead.body.items.length).toBeGreaterThan(0);
    expect(dead.meta.stagingChunkIds.length).toBeGreaterThan(0);
    const stagingFile = join(home, 'memory-runtime', 'staging', 'chunks.jsonl');
    expect(existsSync(stagingFile)).toBe(true);
    expect(readFileSync(stagingFile, 'utf8').trim().length).toBeGreaterThan(0);
    const extraction = await waitFor(async () => {
      const res = await sidecarRequest(sidecar2.ready, `/extractions/${extractionId}`, { method: 'GET' });
      return res.status === 200 && res.body.data?.status === 'failed' ? res : null;
    }, 15000, 100);
    expect(extraction.body.data.warnings).toContain('scope_guard_incomplete');
    expect(extraction.body.data.warnings).not.toContain('deleted_target_skipped');
    const batchRows = readFileSync(join(home, 'memory-runtime', 'extraction-batch-ledger.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const latest = batchRows.filter((row) => row.batchId === extractionId).at(-1);
    expect(latest).toMatchObject({ status: 'failed', reason: 'scope_guard_incomplete' });
  });
});
