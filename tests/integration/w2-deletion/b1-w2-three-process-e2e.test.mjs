// W2 S3 real three-process e2e: real capability + real sidecar + real plugin
// child process (on-disk spool + HTTP delivery). Covers successful delivery,
// 409 deleted tombstone / scope_guard_incomplete terminal quarantine, 503/
// transport deferral with bounded backoff and no head-of-line blocking, and
// plugin restart recovery of deferred spool entries.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

jest.setTimeout(180000);

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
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

async function startPlugin(pluginHome, sidecarReady, options = {}) {
  const proc = spawnChild(PLUGIN_CHILD, [
    '--home', pluginHome,
    '--runtime-url', sidecarReady.url,
    '--token', sidecarReady.hostToken,
    '--gate', options.gate === false ? 'false' : 'true',
  ]);
  const ready = await proc.waitFor((entry) => entry.event === 'ready');
  return { ...proc, ready };
}

async function startGatedSidecar(home, capReady, hostToken = 'w2-e2e-host-token') {
  const dataDir = join(home, 'memory-runtime');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const secretPath = join(dataDir, 'provenance-attestation-secret');
  writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600 });
  try {
    chmodSync(secretPath, 0o600);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  }
  const sourceDir = tempHome('w2-gated-sidecar-src-');
  const scriptPath = join(sourceDir, 'gated-sidecar.mjs');
  const sidecarEntry = JSON.stringify(pathToFileURL(join(REPO_ROOT, 'packages', 'memory-runtime', 'dist', 'sidecar', 'main.js')).href);
  writeFileSync(scriptPath, `import { mkdirSync } from 'node:fs';
const [home, capUrl, token, hostToken] = process.argv.slice(2);
mkdirSync(home, { recursive: true, mode: 0o700 });
const { startSidecar } = await import(${sidecarEntry});
const handle = await startSidecar({
  home,
  port: 0,
  hostToken,
  heartbeatMs: 100,
  env: {
    ...process.env,
    MEBULAR_HOME: home,
    MEBULAR_CAPABILITY_URL: capUrl,
    MEBULAR_CAPABILITY_TOKEN: token,
  },
  dependencies: { b1ReleaseGate: true },
});
process.stdout.write(JSON.stringify({
  event: 'ready',
  pid: process.pid,
  home,
  url: handle.url,
  port: handle.server.listenedPort,
  hostToken,
}) + '\\n');
const stop = async () => { await handle.stop().catch(() => undefined); process.exit(0); };
process.on('SIGTERM', () => { void stop(); });
process.on('SIGINT', () => { void stop(); });
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { if (String(chunk).includes('stop')) void stop(); });
process.stdin.resume();
setInterval(() => undefined, 1_000_000);
`, 'utf8');
  const proc = spawnChild(scriptPath, [
    home,
    capReady.capabilityUrl,
    capReady.token,
    hostToken,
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

async function enqueuePluginEntry(plugin, {
  threadId,
  text,
  messageId,
  originCreatedAt,
  ttlMs,
  state,
}) {
  const result = await sendPluginCommand(plugin, {
    cmd: 'enqueue',
    threadId,
    text,
    messageId,
    ...(Number.isFinite(originCreatedAt) ? { originCreatedAt } : {}),
    ...(Number.isFinite(ttlMs) ? { ttlMs } : {}),
    ...(typeof state === 'string' ? { state } : {}),
  }, 'enqueue');
  expect(result.ok).toBe(true);
  return result;
}

async function capturePluginSession(plugin, { threadId, text, messageId }) {
  const result = await sendPluginCommand(plugin, {
    cmd: 'capture',
    threadId,
    text,
    messageId,
  }, 'capture');
  expect(result.error).toBeUndefined();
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
    const deliverStartedAt = Date.now();
    const deferred = await deliverPlugin(plugin);
    expect(deferred.summary).toMatchObject({ attempted: 2, delivered: 0, quarantined: 0, deferred: 2 });
    expect(deferred.entries).toHaveLength(2);
    for (const entry of deferred.entries) {
      expect(entry).toMatchObject({
        deliveryStatus: 'deferred',
        deliveryDeferred: true,
        lastDeliveryError: 'transport_error',
      });
      expect(Number.isFinite(entry.lastDeliveryAttemptAt)).toBe(true);
      expect(entry.lastDeliveryAttemptAt).toBeGreaterThanOrEqual(deliverStartedAt);
      expect(Number.isFinite(entry.nextAttemptAt)).toBe(true);
      expect(entry.nextAttemptAt).toBeGreaterThan(entry.lastDeliveryAttemptAt);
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

  it('dead-letters expired spool entries without sending or graph writes', async () => {
    const home = tempHome();
    const pluginHome = tempHome('w2-three-process-plugin-');
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);
    const plugin = await startPlugin(pluginHome, sidecar.ready);

    const expired = await enqueuePluginEntry(plugin, {
      threadId: 'th_expired_ttl',
      text: '我喜欢过期海蓝色',
      messageId: 'm_expired_ttl',
      ttlMs: -60000,
    });
    const result = await deliverPlugin(plugin);
    expect(result.summary).toMatchObject({
      attempted: 0,
      delivered: 0,
      quarantined: 0,
      deferred: 0,
      deadLettered: 1,
    });
    expect(result.entries).toHaveLength(0);
    expect(result.audit.filter((audit) => audit.batchId === expired.batchId && audit.reason === 'expired')).toHaveLength(1);
    expect(result.status.spool).toMatchObject({ entries: 0, deliveredCount: 0 });
    expect(result.status.spool.stats.spoolExpired).toBe(1);

    const again = await deliverPlugin(plugin);
    expect(again.summary).toMatchObject({ attempted: 0, delivered: 0, deadLettered: 0 });
    expect(again.audit.filter((audit) => audit.batchId === expired.batchId)).toHaveLength(1);
    const records = await queryCapability(cap.ready, '过期海蓝色');
    expect(records.filter((record) => JSON.stringify(record.content ?? {}).includes('过期海蓝色'))).toHaveLength(0);
  });

  it('handles permanent spool 403 without poisoning global writes and recovers normal session capture', async () => {
    const home = tempHome();
    const pluginHome = tempHome('w2-three-process-plugin-');
    const cap = await startCapability(home);
    const sidecar = await startSidecar(home, cap.ready);
    const plugin = await startPlugin(pluginHome, sidecar.ready, { gate: false });

    const stored = await sendPluginCommand(plugin, {
      cmd: 'store',
      threadId: 'th_spool_403',
      text: 'domain forbidden preference',
      messageId: 'm_spool_403',
      candidates: [{
        kind: 'preference',
        domain: 'system',
        content: { entity: 'user', preferenceType: 'theme', value: 'forbidden-pref' },
      }],
    }, 'store');
    expect(stored.ok).toBe(true);
    expect(stored.entries).toHaveLength(1);

    const delivered = await deliverPlugin(plugin);
    expect(delivered.summary).toMatchObject({
      attempted: 1,
      delivered: 0,
      quarantined: 0,
      deferred: 0,
      deadLettered: 1,
    });
    expect(delivered.entries).toHaveLength(0);
    expect(delivered.quarantine).toHaveLength(0);
    expect(delivered.audit.filter((audit) => audit.batchId === stored.batchId && audit.reason === 'domain_write_forbidden')).toHaveLength(1);
    expect(delivered.status.writes.disabled).toBe(false);
    expect(delivered.status.features.writes).toBe(true);
    expect(delivered.status.spool).toMatchObject({
      entries: 0,
      quarantineCount: 0,
      delivery: { attempted: 1, delivered: 0, quarantined: 0, deferred: 0 },
    });

    const capture = await capturePluginSession(plugin, {
      threadId: 'th_capture_after_403',
      text: '我喜欢琥珀色主题',
      messageId: 'm_capture_after_403',
    });
    expect(capture.finOk).toBe(true);
    expect(capture.status.writes.disabled).toBe(false);
    expect(capture.status.features.writes).toBe(true);
    expect(capture.status.features.ingest).toBe(true);
    expect(capture.status.ingest.rejected).toBe(0);
    const records = await waitFor(async () => {
      const found = await queryCapability(cap.ready, '琥珀色主题');
      return found.length > 0 ? found : null;
    });
    expect(records.some((record) => JSON.stringify(record.content ?? {}).includes('琥珀色主题'))).toBe(true);

    const after = await deliverPlugin(plugin);
    expect(after.summary).toMatchObject({ attempted: 0, delivered: 0, deferred: 0 });
    expect(after.audit.filter((audit) => audit.batchId === stored.batchId)).toHaveLength(1);
  });

  it('delivers explicit empty host candidates [] as host empty_valid and auto-resumes after restart without heuristic writes', async () => {
    const home = tempHome();
    const pluginHome = tempHome('w2-three-process-plugin-');
    const cap = await startCapability(home);
    const sidecar = await startGatedSidecar(home, cap.ready);
    const plugin = await startPlugin(pluginHome, sidecar.ready);

    const stored = await sendPluginCommand(plugin, {
      cmd: 'store',
      threadId: 'th_empty_valid',
      text: '我喜欢珊瑚玛瑙色',
      messageId: 'm_empty_valid',
      candidates: [],
    }, 'store');
    expect(stored.ok).toBe(true);
    expect(stored.entries).toHaveLength(1);
    expect(stored.entries[0]).toMatchObject({
      state: 'candidates_stored',
      candidatesJson: '[]',
    });

    await killHard(plugin.child);
    const plugin2 = await startPlugin(pluginHome, sidecar.ready);
    const status = await waitFor(async () => {
      const result = await sendPluginCommand(plugin2, { cmd: 'status' }, 'status');
      return result.status.spool.deliveredCount === 1
        && result.entries.length === 0
        && result.status.spool.entries === 0
        ? result
        : null;
    }, 20000, 200);
    expect(status.status.spool).toMatchObject({
      entries: 0,
      quarantineCount: 0,
      deliveredCount: 1,
      delivery: { delivered: 1, quarantined: 0 },
    });
    expect(status.status.spool.stats.spoolDelivered).toBe(1);
    const records = await queryCapability(cap.ready, '珊瑚玛瑙色');
    expect(records.filter((record) => JSON.stringify(record.content ?? {}).includes('珊瑚玛瑙色'))).toHaveLength(0);
  });
});
