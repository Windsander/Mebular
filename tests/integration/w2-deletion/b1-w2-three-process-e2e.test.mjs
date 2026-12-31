// W2 S3 real three-process e2e: real capability + real sidecar + real plugin
// child process (on-disk spool + HTTP delivery). Covers successful delivery,
// 409 deleted tombstone / scope_guard_incomplete terminal quarantine, 503/
// transport deferral with bounded backoff and no head-of-line blocking, and
// plugin restart recovery of deferred spool entries.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

jest.setTimeout(120000);

const HERE = fileURLToPath(new URL('.', import.meta.url));
const CAP_CHILD = join(HERE, 'helpers', 'w2-cap-child.mjs');
const SIDECAR_CHILD = join(HERE, 'helpers', 'w2-sidecar-child.mjs');
const PLUGIN_CHILD = join(HERE, 'helpers', 'w2-plugin-child.mjs');

const children = [];
const homes = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
  for (const home of homes.splice(0)) {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
});

function tempHome(prefix = 'w2-three-process-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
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
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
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
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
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

async function startCapability(home, device = 'w2-s3-e2e-cap') {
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

async function startPlugin(pluginHome, sidecarReady) {
  const proc = spawnChild(PLUGIN_CHILD, [
    '--home', pluginHome,
    '--runtime-url', sidecarReady.url,
    '--token', sidecarReady.hostToken,
  ]);
  const ready = await proc.waitFor((entry) => entry.event === 'ready');
  return { ...proc, ready };
}

async function sendPluginCommand(plugin, command, responseEvent) {
  plugin.child.stdin.write(`${JSON.stringify(command)}\n`);
  return plugin.waitFor((entry) => entry.event === responseEvent);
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
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, body: json, text };
}

function capabilityRequest(capReady, path, { method = 'POST', body, idempotencyKey } = {}) {
  return requestJson(`${capReady.capabilityUrl}${path}`, {
    method,
    body,
    headers: {
      authorization: `Bearer ${capReady.token}`,
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey, 'x-mebular-idempotency-scope': '2' } : {}),
    },
  });
}

async function queryCapability(capReady, query) {
  const result = await capabilityRequest(capReady, '/query', {
    body: {
      actor: { type: 'agent', agentId: 'opencode' },
      query,
      domains: ['user'],
      limit: 20,
    },
    idempotencyKey: `req_query_${Date.now()}_${Math.random().toString(16).slice(2)}`,
  });
  expect(result.status).toBe(200);
  return result.body?.data?.records ?? [];
}

async function enqueuePluginEntry(plugin, { threadId, text, messageId, originCreatedAt }) {
  const result = await sendPluginCommand(plugin, {
    cmd: 'enqueue',
    threadId,
    text,
    messageId,
    ...(Number.isFinite(originCreatedAt) ? { originCreatedAt } : {}),
  }, 'enqueue');
  expect(result.ok).toBe(true);
  return result;
}

async function deliverPlugin(plugin, options = {}) {
  const result = await sendPluginCommand(plugin, { cmd: 'deliver', ...options }, 'deliver');
  expect(result.error).toBeUndefined();
  return result;
}

describe('W2 S3 three-process plugin spool e2e', () => {
  it('delivers to real capability, quarantines 409 deleted tombstone without blocking a healthy sibling, and preserves audit', async () => {
    const home = tempHome();
    const pluginHome = tempHome('w2-three-process-plugin-');
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);
    const plugin = await startPlugin(pluginHome, sidecar.ready);

    const seedText = '我喜欢深色主题';
    const seed = await enqueuePluginEntry(plugin, {
      threadId: 'th_del_seed',
      text: seedText,
      messageId: 'm_seed',
      originCreatedAt: Date.now() - 5000,
    });
    const delivered = await deliverPlugin(plugin);
    expect(delivered.summary).toMatchObject({ attempted: 1, delivered: 1, quarantined: 0, deferred: 0 });
    expect(delivered.entries).toHaveLength(0);
    expect(delivered.status.spool).toMatchObject({
      entries: 0,
      deliveredCount: 1,
      delivery: { attempted: 1, delivered: 1, quarantined: 0, deferred: 0 },
    });

    const seededRecords = await waitFor(async () => {
      const records = await queryCapability(cap.ready, '深色主题');
      return records.length > 0 ? records : null;
    });
    const seedRecord = seededRecords.find((record) => JSON.stringify(record.content ?? {}).includes(seedText))
      ?? seededRecords[0];
    expect(seedRecord).toBeTruthy();

    const del = await capabilityRequest(cap.ready, '/delete', {
      body: {
        actor: { type: 'user' },
        ids: [seedRecord.id],
        domain: seedRecord.domain ?? 'user',
      },
      idempotencyKey: `req_del_${Date.now()}`,
    });
    expect(del.status).toBe(200);

    // Same content/message-independent heuristic candidate -> same deterministic
    // clientItemId; new messageId gives a fresh batch/request id so it hits the
    // real capability deletion tombstone guard (409) through the sidecar.
    const deletedTarget = await enqueuePluginEntry(plugin, {
      threadId: 'th_del_seed',
      text: seedText,
      messageId: 'm_deleted_target',
      originCreatedAt: Date.now() - 5000,
    });
    const freshText = '我喜欢橙色主题';
    const fresh = await enqueuePluginEntry(plugin, {
      threadId: 'th_fresh_sibling',
      text: freshText,
      messageId: 'm_fresh',
      originCreatedAt: Date.now() - 5000,
    });
    expect(deletedTarget.batchId).not.toBe(seed.batchId);
    expect(fresh.batchId).not.toBe(seed.batchId);

    const mixed = await deliverPlugin(plugin);
    expect(mixed.summary).toMatchObject({ attempted: 2, delivered: 1, quarantined: 1, deferred: 0 });
    expect(mixed.entries).toHaveLength(0);
    expect(mixed.summary.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ batchId: deletedTarget.batchId, outcome: 'quarantined', code: 'deleted_tombstone_prevents_resurrection' }),
      expect.objectContaining({ batchId: fresh.batchId, outcome: 'delivered' }),
    ]));
    expect(mixed.quarantine).toHaveLength(1);
    const q = mixed.quarantine[0];
    expect(q).toMatchObject({
      batchId: deletedTarget.batchId,
      status: 'quarantined',
      delivered: false,
      terminal: true,
      code: 'deleted_tombstone_prevents_resurrection',
      httpStatus: 409,
    });
    expect(q.originalEntry.chunks[0].text).toBe(seedText);
    expect(existsSync(join(pluginHome, 'opencode-plugin-spool', 'quarantine', `${deletedTarget.batchId}.json`))).toBe(true);
    const qFile = JSON.parse(readFileSync(
      join(pluginHome, 'opencode-plugin-spool', 'quarantine', `${deletedTarget.batchId}.json`),
      'utf8',
    ));
    expect(qFile.originalEntry.batchId).toBe(deletedTarget.batchId);
    expect(qFile.originalEntry.chunks[0].text).toBe(seedText);
    expect(mixed.status.spool).toMatchObject({
      entries: 0,
      quarantineCount: 1,
      deliveredCount: 2,
      delivery: { attempted: 3, delivered: 2, quarantined: 1, deferred: 0 },
    });
    expect(mixed.status.spool.stats.spoolDeliveryQuarantined).toBe(1);

    const freshRecords = await waitFor(async () => {
      const records = await queryCapability(cap.ready, '橙色主题');
      return records.length > 0 ? records : null;
    });
    expect(freshRecords.some((record) => JSON.stringify(record.content ?? {}).includes('橙色主题'))).toBe(true);
    const deletedStillGone = await queryCapability(cap.ready, '深色主题');
    expect(deletedStillGone.filter((record) => JSON.stringify(record.content ?? {}).includes('深色主题'))).toHaveLength(0);

    // Quarantined entry is terminal: a second deliver performs zero resend.
    const after = await deliverPlugin(plugin);
    expect(after.summary).toMatchObject({ attempted: 0, delivered: 0, quarantined: 0, deferred: 0 });
    expect(after.entries).toHaveLength(0);
    expect(after.quarantine).toHaveLength(1);
    expect(after.status.spool.quarantineCount).toBe(1);
  });

  it('defers transport errors with bounded backoff and recovers deferred spool entries after plugin restart', async () => {
    const home = tempHome();
    const pluginHome = tempHome('w2-three-process-plugin-');
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);
    const plugin = await startPlugin(pluginHome, sidecar.ready);

    const textA = '默认使用蓝色主题';
    const textB = '我喜欢绿色主题';
    const entryA = await enqueuePluginEntry(plugin, {
      threadId: 'th_backoff_a',
      text: textA,
      messageId: 'm_backoff_a',
      originCreatedAt: Date.now() - 5000,
    });
    const entryB = await enqueuePluginEntry(plugin, {
      threadId: 'th_backoff_b',
      text: textB,
      messageId: 'm_backoff_b',
      originCreatedAt: Date.now() - 5000,
    });

    // Transport failure (sidecar killed) -> both deferred and retained, no HOL block.
    await killHard(sidecar.child);
    const deferred = await deliverPlugin(plugin);
    expect(deferred.summary).toMatchObject({ attempted: 2, delivered: 0, quarantined: 0, deferred: 2 });
    expect(deferred.entries).toHaveLength(2);
    for (const entry of deferred.entries) {
      expect(entry).toMatchObject({
        deliveryStatus: 'deferred',
        deliveryDeferred: true,
        lastDeliveryError: 'transport_error',
      });
      expect(Number.isFinite(entry.nextAttemptAt)).toBe(true);
      expect(entry.nextAttemptAt).toBeGreaterThan(Date.now());
    }
    const deferredIds = deferred.entries.map((entry) => entry.batchId).sort();
    expect(deferredIds).toEqual([entryA.batchId, entryB.batchId].sort());
    expect(deferred.status.spool).toMatchObject({
      entries: 2,
      quarantineCount: 0,
      delivery: { attempted: 2, delivered: 0, quarantined: 0, deferred: 2 },
    });

    // Crash the plugin process with deferred entries persisted on disk.
    await killHard(plugin.child);

    // Restart real sidecar on the same home and a fresh real plugin child.
    const sidecar2 = await startSidecar(home, cap.ready);
    const plugin2 = await startPlugin(pluginHome, sidecar2.ready);
    const statusAfterRestart = await sendPluginCommand(plugin2, { cmd: 'status' }, 'status');
    expect(statusAfterRestart.entries).toHaveLength(2);
    expect(statusAfterRestart.entries.map((entry) => entry.batchId).sort()).toEqual(deferredIds);

    // Bounded backoff is honored then both entries deliver without dropping.
    const recovered = await waitFor(async () => {
      const result = await deliverPlugin(plugin2);
      if (result.summary.delivered === 2 && result.entries.length === 0) return result;
      return null;
    }, 15000, 150);
    expect(recovered.summary).toMatchObject({ attempted: 2, delivered: 2, quarantined: 0, deferred: 0 });
    expect(recovered.entries).toHaveLength(0);
    expect(recovered.status.spool).toMatchObject({
      entries: 0,
      quarantineCount: 0,
      deliveredCount: 2,
    });
    const recordsA = await waitFor(async () => {
      const records = await queryCapability(cap.ready, '蓝色主题');
      return records.length > 0 ? records : null;
    });
    const recordsB = await waitFor(async () => {
      const records = await queryCapability(cap.ready, '绿色主题');
      return records.length > 0 ? records : null;
    });
    expect(recordsA.some((record) => JSON.stringify(record.content ?? {}).includes('蓝色主题'))).toBe(true);
    expect(recordsB.some((record) => JSON.stringify(record.content ?? {}).includes('绿色主题'))).toBe(true);
  });

  it('quarantines 409 scope_guard_incomplete from a real incomplete capability namespace', async () => {
    const home = tempHome();
    const pluginHome = tempHome('w2-three-process-plugin-');
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);
    const plugin = await startPlugin(pluginHome, sidecar.ready);

    cap.child.stdin.write('incomplete\n');
    const incomplete = await cap.waitFor((entry) => entry.event === 'incomplete');
    expect(incomplete.ok).toBe(true);

    const text = '我喜欢靛蓝主题';
    const entry = await enqueuePluginEntry(plugin, {
      threadId: 'th_incomplete',
      text,
      messageId: 'm_incomplete',
      originCreatedAt: Date.now() - 5000,
    });
    const result = await deliverPlugin(plugin);
    expect(result.summary).toMatchObject({ attempted: 1, delivered: 0, quarantined: 1, deferred: 0 });
    expect(result.entries).toHaveLength(0);
    expect(result.quarantine).toHaveLength(1);
    expect(result.quarantine[0]).toMatchObject({
      batchId: entry.batchId,
      status: 'quarantined',
      delivered: false,
      code: 'scope_guard_incomplete',
      httpStatus: 409,
    });
    expect(result.quarantine[0].originalEntry.chunks[0].text).toBe(text);
    expect(result.status.spool).toMatchObject({
      entries: 0,
      quarantineCount: 1,
      deliveredCount: 0,
      delivery: { attempted: 1, delivered: 0, quarantined: 1, deferred: 0 },
    });
    expect(result.status.spool.stats.spoolDeliveryQuarantined).toBe(1);
    const records = await queryCapability(cap.ready, '靛蓝主题');
    expect(records.filter((record) => JSON.stringify(record.content ?? {}).includes('靛蓝主题'))).toHaveLength(0);

    const after = await deliverPlugin(plugin);
    expect(after.summary).toMatchObject({ attempted: 0, delivered: 0, quarantined: 0, deferred: 0 });
    expect(after.quarantine).toHaveLength(1);
  });
});
