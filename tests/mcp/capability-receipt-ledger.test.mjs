// B1 PR-3b CapabilityReceiptLedger: seen/committed ordering, query window
// sentinel/compaction inclusive boundary, pins/leases/zombie reclaim, torn/
// corrupt/unreadable fail-closed, cross-process and real capability HTTP.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import {
  CAPABILITY_RECEIPT_LEDGER_FILE,
  CAPABILITY_RECEIPT_LEDGER_RETENTION_MS,
  CAPABILITY_RECEIPT_PIN_DEFAULT_TTL_MS,
  CAPABILITY_RECEIPT_PIN_MAX_TTL_MS,
  CAPABILITY_RECEIPT_PIN_ZOMBIE_GRACE_MS,
  CapabilityReceiptLedger,
  ReceiptLedgerError,
} from '../../packages/mcp/src/capability-receipt-ledger.mjs';
import {
  canonicalJsonStrict,
  ledgerSha256Hex,
} from '../../packages/mcp/src/ledger-jsonl.mjs';
import { createCapabilityRefPredicate } from '../../packages/mcp/src/capability-ledgers.mjs';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const T0 = 1_700_000_000_000;
const dirs = [];
const cleanups = [];

function tempDir(prefix = 'b1-receipt-ledger-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function sha(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

const LEDGER_GENESIS = '0'.repeat(64);

function writeCanonicalBatchLedger(path, records) {
  let previousHash = LEDGER_GENESIS;
  let seq = 0;
  let out = '';
  for (const record of records) {
    seq += 1;
    const base = {
      recordType: 'batch',
      ledgerVersion: 1,
      seq,
      prevHash: previousHash,
      event: 'received',
      mode: 'host',
      at: T0,
      ...record,
    };
    base.seq = seq;
    base.prevHash = previousHash;
    const checksum = ledgerSha256Hex(canonicalJsonStrict(base));
    out += `${canonicalJsonStrict({ ...base, checksum })}\n`;
    previousHash = checksum;
  }
  writeFileSync(path, out);
}

function tamperCanonicalLedger(path, mutate) {
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  mutate(lines);
  let previousHash = LEDGER_GENESIS;
  const out = lines.map((line) => {
    const { checksum: _old, ...rest } = line;
    const next = { ...rest, prevHash: rest.seq === 0 ? LEDGER_GENESIS : (rest.prevHash ?? previousHash) };
    const checksum = ledgerSha256Hex(canonicalJsonStrict(next));
    previousHash = checksum;
    return `${canonicalJsonStrict({ ...next, checksum })}\n`;
  }).join('');
  writeFileSync(path, out);
}

function newLedger(dir, { now = () => T0, retentionMs } = {}) {
  return new CapabilityReceiptLedger({
    dataDir: dir,
    now,
    ...(retentionMs !== undefined ? { retentionMs } : {}),
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()().catch(() => undefined);
  }
  for (const dir of dirs.splice(0)) {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    try { chmodSync(join(dir, CAPABILITY_RECEIPT_LEDGER_FILE), 0o600); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CapabilityReceiptLedger', () => {
  it('records seen before committed with stable createdAt, 0600/0700 modes and no-body fields', async () => {
    const dir = tempDir();
    let clock = T0;
    const ledger = newLedger(dir, { now: () => clock });
    const init = await ledger.init();
    expect(init.ok).toBe(true);
    const file = join(dir, CAPABILITY_RECEIPT_LEDGER_FILE);
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const seen = await ledger.recordSeen({
      requestId: 'req_1', clientItemIds: ['ci_1'], batchIds: ['b_1'], actor: 'agent:opencode',
      route: 'write', bodyHash: sha('body'), capabilityMode: 'b1',
    });
    expect(seen.appended).toBe(true);
    expect(seen.status).toBe('seen');
    clock = T0 + 100;
    const seenRetry = await ledger.recordSeen({ requestId: 'req_1', clientItemIds: ['ci_1'], actor: 'agent:opencode', route: 'write', bodyHash: sha('body'), capabilityMode: 'b1' });
    expect(seenRetry.appended).toBe(false);
    const seenQuery = await ledger.query({ requestIds: ['req_1'] });
    expect(seenQuery.status).toBe('seen');
    clock = T0 + 200;
    const committed = await ledger.recordCommitted({ requestId: 'req_1', capabilityResultDigest: 'd'.repeat(64) });
    expect(committed.appended).toBe(true);
    expect(committed.status).toBe('committed');
    const committedDuplicate = await ledger.recordCommitted({ requestId: 'req_1' });
    expect(committedDuplicate.appended).toBe(false);
    const query = await ledger.query({ requestIds: ['req_1'] });
    expect(query.status).toBe('committed');
    expect(query.items).toHaveLength(1);
    expect(query.items[0]).toMatchObject({ requestId: 'req_1', status: 'committed', createdAt: T0, clientItemIds: ['ci_1'] });
    // Retained createdAt is the stable origin even after retries.
    const fileText = readFileSync(file, 'utf8');
    expect(fileText).not.toContain('body text');
    const lines = fileText.trim().split('\n').map((line) => JSON.parse(line));
    expect(lines[0].recordType).toBe('meta');
    expect(lines[0].ledgerCreatedAt).toBe(T0);
    expect(lines[0]).toMatchObject({ hasCompaction: false, compactedBeforeCreatedAt: null, compactedBeforeSeq: 0 });
  });

  it('returns none only for full safe coverage and validates hasCompaction sentinel', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    const none = await ledger.query({ requestIds: ['missing'] });
    expect(none.status).toBe('none');
    expect(none.queryWindow).toMatchObject({
      requestedSince: null,
      effectiveSince: T0,
      ledgerCreatedAt: T0,
      retentionWatermark: T0,
      hasCompaction: false,
      compactedBeforeCreatedAt: null,
      compactedBeforeSeq: 0,
    });
    const explicit = await ledger.query({ requestIds: ['missing'], since: T0 + 10 }, { now: T0 + 20 });
    expect(explicit.status).toBe('none');
    expect(explicit.queryWindow.requestedSince).toBe(T0 + 10);
    await expect(ledger.query({ since: -1 })).rejects.toMatchObject({ status: 422, code: 'invalid_since' });
    await expect(ledger.query({ since: T0 + 1 })).rejects.toMatchObject({ status: 422, code: 'invalid_since' });

    // Retention exhaustion (no compaction) must return unknown, never none.
    const lateNow = T0 + CAPABILITY_RECEIPT_LEDGER_RETENTION_MS + 1000;
    const exhausted = await ledger.query({ requestIds: ['missing'], since: T0 + 1 }, { now: lateNow });
    expect(exhausted.status).toBe('unknown');
  });

  it('enforces inclusive compaction boundary T with T-1/T/T+1, same-T multi receipts and seq separation', async () => {
    const dir = tempDir();
    let clock = T0;
    const ledger = newLedger(dir, { now: () => clock, retentionMs: 1000 });
    await ledger.init(); // ledgerCreatedAt = T0
    const T = T0 + 100;
    clock = T;
    await ledger.recordSeen({ requestId: 'req_a', clientItemIds: ['ci_a'], batchIds: ['b_a'], actor: 'agent:x', route: 'write', bodyHash: sha('a'), capabilityMode: 'b1' });
    await ledger.recordCommitted({ requestId: 'req_a' });
    await ledger.recordSeen({ requestId: 'req_b', clientItemIds: ['ci_b'], batchIds: ['b_b'], actor: 'agent:x', route: 'write', bodyHash: sha('b'), capabilityMode: 'b1' });
    await ledger.recordCommitted({ requestId: 'req_b' });
    clock = T + 2;
    await ledger.recordSeen({ requestId: 'req_c', clientItemIds: ['ci_c'], batchIds: ['b_c'], actor: 'agent:x', route: 'write', bodyHash: sha('c'), capabilityMode: 'b1' });
    await ledger.recordCommitted({ requestId: 'req_c' });
    const preCompact = ledger.ledger.records.filter((record) => record.recordType === 'receipt');
    const maxSeqOfAB = Math.max(...preCompact.filter((record) => ['req_a', 'req_b'].includes(record.requestId)).map((record) => record.seq));

    // now = T + retentionMs + 1 => watermark = T + 1; deletes createdAt < T+1 (req_a/req_b at T), retains req_c at T+2.
    clock = T + 1001;
    const compacted = await ledger.compact({ now: clock });
    expect(compacted.compacted).toBe(true);
    expect(compacted.removedReceipts).toBe(2);
    expect(ledger.status()).toMatchObject({
      hasCompaction: true,
      compactedBeforeCreatedAt: T,
      compactedBeforeSeq: maxSeqOfAB,
    });
    const meta = ledger.ledger.meta;
    expect(meta.hasCompaction).toBe(true);
    expect(meta.compactedBeforeCreatedAt).toBe(T);
    expect(meta.compactedBeforeSeq).toBe(maxSeqOfAB);
    expect(typeof meta.compactedBeforeCreatedAt).toBe('number');
    expect(typeof meta.compactedBeforeSeq).toBe('number');
    const q = (since, extra = {}) => ledger.query({ ...extra, since }, { now: clock, autoReclaim: false });
    const qTMinus = await q(T - 1);
    expect(qTMinus.status).toBe('unknown');
    const qT = await q(T);
    expect(qT.status).toBe('unknown');
    const qTplusCompactedKeys = await q(T + 1, { requestIds: ['req_a', 'req_b'] });
    expect(qTplusCompactedKeys.status).toBe('none');
    const qTplusRetained = await q(T + 1, { requestIds: ['req_c'] });
    expect(qTplusRetained.status).toBe('committed');
    const qTplusClean = await q(T + 3, { requestIds: ['missing'] });
    expect(qTplusClean.status).toBe('none');
    const qTplusCleanDefaultSince = await ledger.query({ requestIds: ['missing'] }, { now: clock, autoReclaim: false });
    expect(qTplusCleanDefaultSince.status).toBe('unknown');
    expect(await q(T, { clientItemIds: ['ci_b'] })).toMatchObject({ status: 'unknown' });
    expect(await q(T, { batchIds: ['b_a'] })).toMatchObject({ status: 'unknown' });
    expect(await q(T + 1, { clientItemIds: ['ci_b'] })).toMatchObject({ status: 'none' });

    // Sentinel inconsistency written with a valid checksum is rejected as unavailable.
    const badDir = tempDir();
    const seeded = newLedger(badDir);
    await seeded.init();
    await seeded.recordSeen({ requestId: 'req_z', actor: 'agent:x', route: 'write', bodyHash: sha('z'), capabilityMode: 'legacy' });
    const file = join(badDir, CAPABILITY_RECEIPT_LEDGER_FILE);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const metaRecord = JSON.parse(lines[0]);
    delete metaRecord.checksum;
    metaRecord.hasCompaction = true;
    metaRecord.compactedBeforeCreatedAt = null;
    metaRecord.compactedBeforeSeq = 0;
    const rebuiltMeta = { ...metaRecord, checksum: ledgerSha256Hex(canonicalJsonStrict(metaRecord)) };
    // Rechain the following event to the tampered meta so only the sentinel is invalid.
    const nextRecord = JSON.parse(lines[1]);
    delete nextRecord.checksum;
    nextRecord.prevHash = rebuiltMeta.checksum;
    const rebuiltNext = { ...nextRecord, checksum: ledgerSha256Hex(canonicalJsonStrict(nextRecord)) };
    writeFileSync(file, `${canonicalJsonStrict(rebuiltMeta)}\n${canonicalJsonStrict(rebuiltNext)}\n`);
    const broken = newLedger(badDir);
    const badInit = await broken.init();
    expect(badInit.ok).toBe(false);
    const badQuery = await broken.query({ requestIds: ['req_z'] });
    expect(badQuery.status).toBe('unavailable');
    expect(badQuery.status).not.toBe('none');
  });

  it('supports pin acquire/renew/release/query, active pin blocks compaction >72h, expired unknown and zombie reclaim', async () => {
    const dir = tempDir();
    let clock = T0;
    const ledger = newLedger(dir, { now: () => clock, retentionMs: 1000 });
    await ledger.init();
    clock = T0 + 100;
    await ledger.recordSeen({ requestId: 'req_pin', clientItemIds: ['ci_pin'], batchIds: ['b_pin'], actor: 'agent:x', route: 'write', bodyHash: sha('pin'), capabilityMode: 'b1' });
    await ledger.recordCommitted({ requestId: 'req_pin' });

    const acquired = await ledger.pin({
      action: 'acquire', owner: 'sidecar', holderId: 'sidecar-1', requestIds: ['req_pin'], batchIds: ['b_pin'],
      leaseTtlMs: 300_000,
    }, { now: clock });
    expect(acquired.status).toBe('active');
    expect(acquired.leaseTtlMs).toBe(300_000);
    expect(acquired.leaseExpiresAt).toBe(clock + 300_000);
    expect(acquired.renewalSeq).toBe(1);
    const defaultTtl = await ledger.pin({ action: 'acquire', owner: 'plugin', holderId: 'plugin-1', requestIds: ['req_other'] }, { now: clock });
    expect(defaultTtl.leaseTtlMs).toBe(CAPABILITY_RECEIPT_PIN_DEFAULT_TTL_MS);
    const clamped = await ledger.pin({
      action: 'acquire', owner: 'other', holderId: 'other-1', requestIds: ['req_clamp'], leaseTtlMs: CAPABILITY_RECEIPT_PIN_MAX_TTL_MS * 3,
    }, { now: clock });
    expect(clamped.leaseTtlMs).toBe(CAPABILITY_RECEIPT_PIN_MAX_TTL_MS);
    // Multi-owner pins coexist.
    const second = await ledger.pin({ action: 'acquire', owner: 'plugin', holderId: 'plugin-2', requestIds: ['req_pin'] }, { now: clock });
    expect(second.pinId).not.toBe(acquired.pinId);

    clock += 60_000;
    const renewed = await ledger.pin({ action: 'renew', pinId: acquired.pinId, holderId: 'sidecar-1', leaseTtlMs: 300_000 }, { now: clock });
    expect(renewed.renewalSeq).toBe(2);
    expect(renewed.leaseExpiresAt).toBe(clock + 300_000);
    await expect(ledger.pin({ action: 'renew', pinId: acquired.pinId, holderId: 'wrong-holder' }, { now: clock }))
      .rejects.toMatchObject({ status: 403, code: 'forbidden_scope' });
    const queryPins = await ledger.pin({ action: 'query', requestIds: ['req_pin'] }, { now: clock });
    expect(queryPins.pins.length).toBe(2);
    await ledger.pin({ action: 'release', pinId: acquired.pinId, holderId: 'sidecar-1' }, { now: clock });
    const releasedAgain = await ledger.pin({ action: 'release', pinId: acquired.pinId, holderId: 'sidecar-1' }, { now: clock });
    expect(releasedAgain.status).toBe('released');
    await ledger.pin({ action: 'release', pinId: second.pinId, holderId: 'plugin-2' }, { now: clock });
    await ledger.pin({ action: 'release', pinId: defaultTtl.pinId, holderId: 'plugin-1' }, { now: clock });
    await ledger.pin({ action: 'release', pinId: clamped.pinId, holderId: 'other-1' }, { now: clock });

    // Active pin blocks receipt compaction far beyond the retention window.
    clock = T0 + 80 * 60 * 60 * 1000;
    const longPin = await ledger.pin({
      action: 'acquire', owner: 'sidecar', holderId: 'sidecar-long', requestIds: ['req_pin'], leaseTtlMs: CAPABILITY_RECEIPT_PIN_MAX_TTL_MS,
    }, { now: clock });
    expect(longPin.status).toBe('active');
    const compacted = await ledger.compact({ now: clock });
    expect(compacted.compacted).toBe(false);
    expect(ledger.status().hasCompaction).toBe(false);
    const stillThere = await ledger.query({ requestIds: ['req_pin'] }, { now: clock, autoReclaim: false });
    expect(stillThere.status).toBe('committed');
    await ledger.pin({ action: 'release', pinId: longPin.pinId, holderId: 'sidecar-long' }, { now: clock });

    // Expired unreclaimed pin blocks none with unknown until zombie reclaim.
    const expDir = tempDir();
    let expClock = T0;
    const expLedger = newLedger(expDir, { now: () => expClock, retentionMs: 1000 });
    await expLedger.init();
    const pin = await expLedger.pin({ action: 'acquire', owner: 'sidecar', holderId: 'holder-x', requestIds: ['req_exp'], leaseTtlMs: 300_000 }, { now: expClock });
    expClock = pin.leaseExpiresAt + 1;
    const expiredQuery = await expLedger.query({ requestIds: ['req_exp'], since: expClock }, { now: expClock });
    expect(expiredQuery.status).toBe('unknown');
    expect(expiredQuery.pins[0].status).toBe('expired');
    // Before zombie grace + capability refs present: no reclaim.
    expClock = pin.leaseExpiresAt + 1000;
    const sweepBlocked = await expLedger.sweepPins({ now: expClock, capabilityRefPredicate: () => true });
    expect(sweepBlocked.reclaimed).toHaveLength(0);
    expClock = pin.leaseExpiresAt + CAPABILITY_RECEIPT_PIN_ZOMBIE_GRACE_MS + 1;
    const reclaimed = await expLedger.sweepPins({ now: expClock });
    expect(reclaimed.reclaimed).toEqual([pin.pinId]);
    const afterReclaim = await expLedger.query({ requestIds: ['req_exp'], since: expClock }, { now: expClock });
    expect(afterReclaim.status).toBe('none');
    const pinView = await expLedger.pin({ action: 'query', pinId: pin.pinId }, { now: expClock });
    expect(pinView.pins[0].status).toBe('reclaimed');
    expect(expLedger.status().pinReclaimedExpired).toBe(1);
  });

  it('quarantines a torn tail and fails closed on corrupt/unreadable files', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    await ledger.recordSeen({ requestId: 'req_torn', actor: 'agent:x', route: 'write', bodyHash: sha('x'), capabilityMode: 'b1' });
    await ledger.recordCommitted({ requestId: 'req_torn' });
    const file = join(dir, CAPABILITY_RECEIPT_LEDGER_FILE);
    writeFileSync(file, '{"recordType":"receipt","ledgerVersion":1,"seq":99', { flag: 'a' });
    const reopened = newLedger(dir);
    const init = await reopened.init();
    expect(init.ok).toBe(true);
    expect(init.quarantinedTorn).not.toBeNull();
    expect((await reopened.query({ requestIds: ['req_torn'] })).status).toBe('committed');
    expect(readdirSync(dir).some((name) => name.includes('.torn-'))).toBe(true);

    const corruptDir = tempDir();
    const good = newLedger(corruptDir);
    await good.init();
    await good.recordSeen({ requestId: 'req_c', actor: 'agent:x', route: 'write', bodyHash: sha('c'), capabilityMode: 'legacy' });
    await good.recordCommitted({ requestId: 'req_c' });
    const corruptFile = join(corruptDir, CAPABILITY_RECEIPT_LEDGER_FILE);
    const lines = readFileSync(corruptFile, 'utf8').trim().split('\n');
    lines[0] = lines[0].replace('"hasCompaction":false', '"hasCompaction":true');
    writeFileSync(corruptFile, `${lines.join('\n')}\n`);
    const broken = newLedger(corruptDir);
    expect((await broken.init()).ok).toBe(false);
    const brokenQuery = await broken.query({ requestIds: ['req_c'] });
    expect(brokenQuery.status).toBe('unavailable');
    await expect(broken.recordSeen({ requestId: 'req_d', actor: 'agent:x', route: 'write', bodyHash: sha('d'), capabilityMode: 'legacy' }))
      .rejects.toMatchObject({ code: 'receipt_ledger_unavailable' });

    if (process.platform !== 'win32') {
      const unreadableDir = tempDir();
      const seeded = newLedger(unreadableDir);
      await seeded.init();
      await seeded.recordSeen({ requestId: 'req_u', actor: 'agent:x', route: 'write', bodyHash: sha('u'), capabilityMode: 'legacy' });
      chmodSync(join(unreadableDir, CAPABILITY_RECEIPT_LEDGER_FILE), 0o000);
      const unreadable = newLedger(unreadableDir);
      expect((await unreadable.init()).ok).toBe(false);
      expect((await unreadable.query({ requestIds: ['req_u'] })).status).toBe('unavailable');
      chmodSync(join(unreadableDir, CAPABILITY_RECEIPT_LEDGER_FILE), 0o600);
    }
  });

  it('is durable across processes', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    await ledger.recordSeen({ requestId: 'req_parent', actor: 'agent:x', route: 'write', bodyHash: sha('parent'), capabilityMode: 'b1' });
    await ledger.recordCommitted({ requestId: 'req_parent' });
    const moduleUrl = pathToFileURL(join(ROOT, 'packages/mcp/src/capability-receipt-ledger.mjs')).href;
    const script = `
      const { CapabilityReceiptLedger } = await import(${JSON.stringify(moduleUrl)});
      const ledger = new CapabilityReceiptLedger({ dataDir: ${JSON.stringify(dir)}, now: () => ${T0 + 5000} });
      await ledger.init();
      const before = await ledger.query({ requestIds: ['req_parent'] }, { now: ${T0 + 5000} });
      await ledger.recordSeen({ requestId: 'req_child', clientItemIds: ['ci_child'], actor: 'agent:y', route: 'write', bodyHash: '${sha('child')}', capabilityMode: 'legacy', now: ${T0 + 5000} });
      const after = await ledger.query({ requestIds: ['req_child'] }, { now: ${T0 + 5000} });
      console.log(JSON.stringify({ before: before.status, after: after.status }));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, encoding: 'utf8', timeout: 30_000,
    });
    expect(child.status).toBe(0);
    const out = JSON.parse(child.stdout.trim().split('\n').at(-1));
    expect(out).toEqual({ before: 'committed', after: 'seen' });
    const reopened = newLedger(dir, { now: () => T0 + 6000 });
    await reopened.init();
    expect((await reopened.query({ requestIds: ['req_child'] }, { now: T0 + 6000 })).status).toBe('seen');
  });
});

describe('capability receipt and pin HTTP routes', () => {
  let home;
  let app;
  let service;
  let handler;
  let token;
  const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
  const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

  function callCapability(targetHandler, { method = 'POST', path = '/internal/memory/v1/receipts/query', bearer = token, payload, headers = {} } = {}) {
    const text = payload === undefined ? null : JSON.stringify(payload);
    const body = text === null ? undefined : Buffer.from(text, 'utf8');
    const req = {
      method,
      url: path,
      headers: {
        host: '127.0.0.1:7331',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(text !== null ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      socket: { remoteAddress: '127.0.0.1', localPort: 7331 },
    };
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
      end(value = '') {
        this.text = String(value);
        try { this.body = JSON.parse(this.text); } catch { this.body = null; }
      },
    };
    return Promise.resolve(targetHandler({
      req,
      res,
      url: new URL(`http://127.0.0.1:7331${path}`),
      body,
    })).then(() => ({ status: res.statusCode, headers: res.headers, body: res.body }));
  }

  beforeAll(async () => {
    home = tempDir('b1-receipt-cap-');
    const cloudRoot = join(home, 'cloud');
    process.env.MEBULAR_CLOUD_ROOT = cloudRoot;
    delete process.env.MEBULAR_CAPABILITY_TOKEN;
    const master = await new IdentityManager().generateUserMasterKey();
    app = new Mebular({
      storagePath: join(home, 'store.jsonl'),
      deviceId: 'device-receipt',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      sync: { autoSync: false },
    });
    await app.initialize();
    service = new MemoryService(app);
    handler = createMemoryCapabilityHandler({
      home,
      dataDir: join(home, 'memory-runtime'),
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
    });
    const prepared = await handler.prepare();
    expect(prepared.enabled).toBe(true);
    token = (await readCapabilityToken({ home, env: {} }))?.token;
  }, 90000);

  afterAll(async () => {
    await handler?.dispose().catch(() => undefined);
    await app?.shutdown().catch(() => undefined);
    if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
    else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
    if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
    else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
  }, 90000);

  it('records seen/committed around a real capability write and serves query/pin', async () => {
    const requestId = 'req_http_receipt_1';
    const write = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: {
        requestId,
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId: 'ci_http_1',
          domain: 'agent:opencode',
          kind: 'fact',
          content: { subject: 'user', predicate: 'note', object: 'receipt ledger hello' },
        }],
      },
      headers: { 'idempotency-key': requestId, 'x-mebular-idempotency-scope': '2' },
    });
    expect(write.status).toBe(200);
    expect(write.body.ok).toBe(true);

    const query = await callCapability(handler, {
      path: '/internal/memory/v1/receipts/query',
      payload: { requestIds: [requestId] },
    });
    expect(query.status).toBe(200);
    expect(query.body.data.status).toBe('committed');
    expect(query.body.data.items[0]).toMatchObject({ requestId, status: 'committed', clientItemIds: ['ci_http_1'] });
    expect(query.body.data.queryWindow).toMatchObject({ hasCompaction: false, compactedBeforeCreatedAt: null, compactedBeforeSeq: 0 });

    const invalidSince = await callCapability(handler, {
      path: '/internal/memory/v1/receipts/query',
      payload: { requestIds: [requestId], since: -5 },
    });
    expect(invalidSince.status).toBe(422);
    expect(invalidSince.body.error.code).toBe('invalid_since');

    const acquired = await callCapability(handler, {
      path: '/internal/memory/v1/receipts/pin',
      payload: { action: 'acquire', owner: 'sidecar', holderId: 'h1', requestIds: [requestId], leaseTtlMs: 60_000 },
    });
    expect(acquired.status).toBe(200);
    expect(acquired.body.data.status).toBe('active');
    const pinId = acquired.body.data.pinId;
    const renewed = await callCapability(handler, {
      path: '/internal/memory/v1/receipts/pin',
      payload: { action: 'renew', pinId, holderId: 'h1', leaseTtlMs: 60_000 },
    });
    expect(renewed.body.data.renewalSeq).toBe(2);
    const pinQuery = await callCapability(handler, {
      path: '/internal/memory/v1/receipts/pin',
      payload: { action: 'query', pinId },
    });
    expect(pinQuery.body.data.pins[0].status).toBe('active');
    const released = await callCapability(handler, {
      path: '/internal/memory/v1/receipts/pin',
      payload: { action: 'release', pinId, holderId: 'h1' },
    });
    expect(released.body.data.status).toBe('released');
    const badAction = await callCapability(handler, {
      path: '/internal/memory/v1/receipts/pin',
      payload: { action: 'bogus' },
    });
    expect(badAction.status).toBe(422);
  });

  it('capability write fails closed on seen failure (zero graph write) and reconciles seen→committed after committed failure', async () => {
    const ledger = handler.getReceiptLedger();
    const originalSeen = ledger.recordSeen.bind(ledger);
    const originalCommitted = ledger.recordCommitted.bind(ledger);
    try {
      ledger.recordSeen = async () => {
        throw new ReceiptLedgerError(503, 'receipt_ledger_unavailable', 'injected seen failure', undefined, true);
      };
      const beforeNodes = (await app.graph.listNodes()).length;
      const seenFailed = await callCapability(handler, {
        path: '/internal/memory/v1/write',
        payload: {
          requestId: 'req_seen_failure_injected',
          actor: { type: 'agent', agentId: 'opencode' },
          items: [{
            clientItemId: 'ci_seen_failure_injected',
            domain: 'agent:opencode',
            kind: 'fact',
            content: { subject: 'user', predicate: 'note', object: 'must not write without seen' },
          }],
        },
        headers: { 'idempotency-key': 'req_seen_failure_injected', 'x-mebular-idempotency-scope': '2' },
      });
      expect(seenFailed.status).toBe(503);
      expect(seenFailed.body.error.code).toBe('receipt_ledger_unavailable');
      expect((await app.graph.listNodes()).length).toBe(beforeNodes);

      ledger.recordSeen = originalSeen;
      ledger.recordCommitted = async () => {
        throw new ReceiptLedgerError(503, 'receipt_ledger_unavailable', 'injected committed failure', undefined, true);
      };
      const commitFailed = await callCapability(handler, {
        path: '/internal/memory/v1/write',
        payload: {
          requestId: 'req_commit_failure_injected',
          actor: { type: 'agent', agentId: 'opencode' },
          items: [{
            clientItemId: 'ci_commit_failure_injected',
            domain: 'agent:opencode',
            kind: 'fact',
            content: { subject: 'user', predicate: 'note', object: 'written but committed receipt failed' },
          }],
        },
        headers: { 'idempotency-key': 'req_commit_failure_injected', 'x-mebular-idempotency-scope': '2' },
      });
      expect(commitFailed.status).toBe(503);
      const seenQuery = await callCapability(handler, {
        path: '/internal/memory/v1/receipts/query',
        payload: { requestIds: ['req_commit_failure_injected'] },
      });
      expect(seenQuery.body.data.status).toBe('seen');
      expect(seenQuery.body.data.items[0].status).toBe('seen');

      ledger.recordCommitted = originalCommitted;
      const retry = await callCapability(handler, {
        path: '/internal/memory/v1/write',
        payload: {
          requestId: 'req_commit_failure_injected',
          actor: { type: 'agent', agentId: 'opencode' },
          items: [{
            clientItemId: 'ci_commit_failure_injected',
            domain: 'agent:opencode',
            kind: 'fact',
            content: { subject: 'user', predicate: 'note', object: 'written but committed receipt failed' },
          }],
        },
        headers: { 'idempotency-key': 'req_commit_failure_injected', 'x-mebular-idempotency-scope': '2' },
      });
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(true);
      const committedQuery = await callCapability(handler, {
        path: '/internal/memory/v1/receipts/query',
        payload: { requestIds: ['req_commit_failure_injected'] },
      });
      expect(committedQuery.body.data.status).toBe('committed');
    } finally {
      ledger.recordSeen = originalSeen;
      ledger.recordCommitted = originalCommitted;
    }
  });

  it('real capability ref predicate protects compact/reclaim/query and fails closed; pin release requires holderId', async () => {
    const dir = tempDir('b1-receipt-predicate-');
    let clock = T0;
    const predicate = createCapabilityRefPredicate(dir, { now: () => clock });
    writeCanonicalBatchLedger(join(dir, 'extraction-batch-ledger.jsonl'), [{
      event: 'received', batchId: 'b_active_live', requestId: 'req_live_batch', mode: 'host', at: T0,
    }]);
    mkdirSync(join(dir, 'outbox'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'outbox', 'ob_live.json'), JSON.stringify({
      requestId: 'req_outbox', body: { items: [{ clientItemId: 'ci_outbox_live' }] },
    }));
    mkdirSync(join(dir, 'staging'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'staging', 'chunks.jsonl'), `${JSON.stringify({
      cloudId: 'c', chunk: { batchId: 'b_staging_live', requestId: 'req_staging', sourceChunkId: `c_${'9'.repeat(40)}` },
    })}\n`);
    expect(predicate({ requestIds: ['req_live_batch'], clientItemIds: [], batchIds: [] })).toBe(true);
    expect(predicate({ requestIds: [], clientItemIds: ['ci_outbox_live'], batchIds: [] })).toBe(true);
    expect(predicate({ requestIds: [], clientItemIds: [], batchIds: ['b_staging_live'] })).toBe(true);
    expect(predicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(false);
    // contentHash-only/empty key query never invents a reference.
    expect(predicate({ requestIds: [], clientItemIds: [], batchIds: [] })).toBe(false);

    const ledger = new CapabilityReceiptLedger({
      dataDir: dir,
      now: () => clock,
      capabilityRefPredicate: predicate,
    });
    await ledger.init();
    await ledger.recordSeen({ requestId: 'req_live_batch', clientItemIds: ['ci_old'], batchIds: [], actor: 'user', route: 'write', bodyHash: sha('b'), capabilityMode: 'legacy', now: T0 });
    await ledger.recordCommitted({ requestId: 'req_live_batch', clientItemIds: ['ci_old'], batchIds: [], actor: 'user', route: 'write', bodyHash: sha('b'), capabilityMode: 'legacy', resultDigest: sha('r'), now: T0 });
    clock = T0 + CAPABILITY_RECEIPT_LEDGER_RETENTION_MS + 1000;
    // Query with external pending ref returns unknown, never none.
    const referenced = await ledger.query({ requestIds: ['req_staging'], since: T0 });
    expect(referenced.status).toBe('unknown');
    expect(referenced.reason).toBe('capability_refs');
    // Predicate true protects old receipt from compaction.
    const protectedCompact = await ledger.compact({ now: clock });
    expect(protectedCompact).toMatchObject({ compacted: false, removedReceipts: 0, blockedReason: 'capability_refs' });
    // Expired pin zombie reclaim is blocked while capability refs exist.
    await ledger.pin({ action: 'acquire', holderId: 'h_z', requestIds: ['req_live_batch'], leaseTtlMs: CAPABILITY_RECEIPT_PIN_DEFAULT_TTL_MS });
    clock = T0 + CAPABILITY_RECEIPT_PIN_DEFAULT_TTL_MS + CAPABILITY_RECEIPT_PIN_ZOMBIE_GRACE_MS + 2000;
    const sweptBlocked = await ledger.pin({ action: 'reclaim' }, { now: clock });
    expect(sweptBlocked.reclaimed).toHaveLength(0);

    // Corrupt batch ledger/predicate uncertainty fails closed (no compact/reclaim/none).
    writeFileSync(join(dir, 'extraction-batch-ledger.jsonl'), 'not-json\n');
    expect(predicate({ requestIds: ['req_live_batch'], clientItemIds: [], batchIds: [] })).toBe(true);
    const uncertain = await ledger.query({ requestIds: ['req_staging'], since: T0 });
    expect(uncertain.status).toBe('unknown');
    const uncertainCompact = await ledger.compact({ now: clock });
    expect(uncertainCompact).toMatchObject({ compacted: false, removedReceipts: 0 });

    // Pin release requires holderId and only holder can release.
    const dir2 = tempDir('b1-receipt-pin-holder-');
    const pinLedger = new CapabilityReceiptLedger({ dataDir: dir2, now: () => T0 });
    await pinLedger.init();
    const acquired = await pinLedger.pin({ action: 'acquire', holderId: 'h1', requestIds: ['req_pin'], leaseTtlMs: 60_000 });
    await expect(pinLedger.pin({ action: 'release', pinId: acquired.pinId })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(pinLedger.pin({ action: 'release', pinId: acquired.pinId, holderId: 'other' })).rejects.toMatchObject({ code: 'forbidden_scope' });
    const released = await pinLedger.pin({ action: 'release', pinId: acquired.pinId, holderId: 'h1' });
    expect(released.status).toBe('released');
  });

  it('handler default capabilityRefPredicate wiring turns unreferenced query into unknown instead of none', async () => {
    const dataDir = join(home, 'memory-runtime');
    const batchLedgerPath = join(dataDir, 'extraction-batch-ledger.jsonl');
    const existed = existsSync(batchLedgerPath);
    const previous = existed ? readFileSync(batchLedgerPath, 'utf8') : null;
    try {
      writeCanonicalBatchLedger(batchLedgerPath, [{
        event: 'received',
        batchId: 'b_handler_pred',
        requestId: 'req_handler_pred_live',
        mode: 'host',
        at: T0,
      }]);
      const query = await callCapability(handler, {
        path: '/internal/memory/v1/receipts/query',
        payload: { requestIds: ['req_handler_pred_live'], since: T0 },
      });
      expect(query.status).toBe(200);
      expect(query.body.data.status).toBe('unknown');
      expect(query.body.data.reason).toBe('capability_refs');
    } finally {
      if (existed && previous !== null) writeFileSync(batchLedgerPath, previous);
      else rmSync(batchLedgerPath, { force: true });
    }
  });

  it('fails closed with 503 when the receipt ledger is corrupt before prepare (no write side effect)', async () => {
    const corruptHome = tempDir('b1-receipt-corrupt-');
    const dataDir = join(corruptHome, 'memory-runtime');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, CAPABILITY_RECEIPT_LEDGER_FILE), '{"broken":\n', { mode: 0o600 });
    const corrupted = createMemoryCapabilityHandler({
      home: corruptHome,
      dataDir,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
    });
    cleanups.push(() => corrupted.dispose());
    await corrupted.prepare();
    const corruptToken = (await readCapabilityToken({ home: corruptHome, env: {} }))?.token;
    const query = await callCapability(corrupted, {
      path: '/internal/memory/v1/receipts/query',
      payload: { requestIds: ['req_x'] },
      bearer: corruptToken,
    });
    expect(query.status).toBe(200);
    expect(query.body.data.status).toBe('unavailable');
    const write = await callCapability(corrupted, {
      path: '/internal/memory/v1/write',
      payload: {
        requestId: 'req_corrupt_write',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId: 'ci_corrupt',
          domain: 'agent:opencode',
          kind: 'fact',
          content: { subject: 'user', predicate: 'note', object: 'must not write' },
        }],
      },
      headers: { 'idempotency-key': 'req_corrupt_write' },
      bearer: corruptToken,
    });
    expect(write.status).toBe(503);
    expect(write.body.error.code).toBe('receipt_ledger_unavailable');
  });

  it('P1-1 orphan seen does not self-protect; compact cleans expired receipts and skips protected entries', async () => {
    const dir = tempDir('b1-receipt-orphan-');
    let clock = T0;
    const predicate = createCapabilityRefPredicate(dir, { now: () => clock });
    const ledger = new CapabilityReceiptLedger({
      dataDir: dir,
      now: () => clock,
      retentionMs: 1000,
      capabilityRefPredicate: predicate,
    });
    await ledger.init();
    // Protected entry first: compact must skip it and continue with later eligible entries.
    await ledger.recordSeen({ requestId: 'req_protected', clientItemIds: ['ci_protected'], batchIds: [], actor: 'user', route: 'write', bodyHash: sha('p'), capabilityMode: 'legacy', now: T0 });
    await ledger.recordCommitted({ requestId: 'req_protected', clientItemIds: ['ci_protected'], batchIds: [], actor: 'user', route: 'write', bodyHash: sha('p'), capabilityMode: 'legacy', now: T0 });
    await ledger.recordSeen({ requestId: 'req_orphan', clientItemIds: [], batchIds: [], actor: 'user', route: 'write', bodyHash: sha('o'), capabilityMode: 'legacy', now: T0 });
    await ledger.recordSeen({ requestId: 'req_done', clientItemIds: [], batchIds: [], actor: 'user', route: 'write', bodyHash: sha('d'), capabilityMode: 'legacy', now: T0 });
    await ledger.recordCommitted({ requestId: 'req_done', actor: 'user', route: 'write', bodyHash: sha('d'), capabilityMode: 'legacy', now: T0 });
    // Active/unexpired seen is an in-flight reference and still protected.
    expect(predicate({ requestIds: ['req_orphan'], clientItemIds: [], batchIds: [] })).toBe(true);
    clock = T0 + 5000;
    await Promise.resolve();
    // Expired orphan seen no longer self-protects.
    expect(predicate({ requestIds: ['req_orphan'], clientItemIds: [], batchIds: [] })).toBe(false);
    const protectedPredicate = (view) => (view.requestIds ?? []).includes('req_protected');
    const compacted = await ledger.compact({ now: clock, capabilityRefPredicate: protectedPredicate });
    expect(compacted.compacted).toBe(true);
    expect(compacted.removedReceipts).toBe(2);
    expect(ledger.ledger.records.some((record) => record.requestId === 'req_orphan')).toBe(false);
    expect(ledger.ledger.records.some((record) => record.requestId === 'req_protected')).toBe(true);
    // With the real predicate (external refs only) the remaining expired orphan clears too.
    const second = await ledger.compact({ now: clock, capabilityRefPredicate: predicate });
    expect(second.compacted).toBe(true);
    expect(second.removedReceipts).toBe(1);
    expect(ledger.ledger.records.some((record) => record.recordType === 'receipt')).toBe(false);
  });

  it('P1-2 predicate validates canonical batch/receipt ledger chains and fails closed on tamper', async () => {
    const dir = tempDir('b1-receipt-predicate-tamper-');
    const batchPath = join(dir, 'extraction-batch-ledger.jsonl');
    let clock = T0;
    const predicate = createCapabilityRefPredicate(dir, { now: () => clock });
    const batchRecords = () => [
      { event: 'received', batchId: 'b_tamper', requestId: 'req_tamper', mode: 'host', at: T0 },
      { event: 'staging', batchId: 'b_tamper', requestId: 'req_tamper', mode: 'host', at: T0 + 1 },
    ];
    writeCanonicalBatchLedger(batchPath, batchRecords());
    // Fresh-mutation snapshot cache: each await/yield clears the microtask snapshot.
    expect(predicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(false);
    expect(predicate({ requestIds: ['req_tamper'], clientItemIds: [], batchIds: [] })).toBe(true);
    await Promise.resolve();

    const cases = [
      ['prevHash', (lines) => { lines[1].prevHash = 'f'.repeat(64); }],
      ['seq', (lines) => { lines[1].seq = 9; }],
      ['ledgerVersion', (lines) => { lines[1].ledgerVersion = 2; }],
    ];
    for (const [name, mutate] of cases) {
      writeCanonicalBatchLedger(batchPath, batchRecords());
      // Keep a valid checksum after mutating non-checksum fields so only the
      // intended chain/validator rule is violated.
      tamperCanonicalLedger(batchPath, mutate);
      await Promise.resolve();
      expect({ name, result: predicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] }) })
        .toEqual({ name, result: true });
      await Promise.resolve();
    }
    // Checksum mismatch with otherwise valid JSON fails closed.
    writeCanonicalBatchLedger(batchPath, batchRecords());
    const checksumLines = readFileSync(batchPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    checksumLines[1].checksum = 'f'.repeat(64);
    writeFileSync(batchPath, `${checksumLines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    expect(predicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(true);
    // invalid_json / torn / middle corrupt all fail closed.
    writeCanonicalBatchLedger(batchPath, batchRecords());
    const validText = readFileSync(batchPath, 'utf8');
    writeFileSync(batchPath, 'not-json\n');
    expect(predicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(true);
    writeFileSync(batchPath, validText.trimEnd());
    expect(predicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(true);
    const lines = validText.trimEnd().split('\n');
    lines[0] = '{"corrupt":';
    writeFileSync(batchPath, `${lines.join('\n')}\n`);
    expect(predicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(true);

    // Receipt ledger chain tamper also fails closed.
    const receiptDir = tempDir('b1-receipt-ledger-tamper-');
    const receiptLedger = new CapabilityReceiptLedger({ dataDir: receiptDir, now: () => clock });
    await receiptLedger.init();
    await receiptLedger.recordSeen({ requestId: 'req_receipt_ok', clientItemIds: [], batchIds: [], actor: 'user', route: 'write', bodyHash: sha('r'), capabilityMode: 'legacy', now: T0 });
    await receiptLedger.recordCommitted({ requestId: 'req_receipt_ok', actor: 'user', route: 'write', bodyHash: sha('r'), capabilityMode: 'legacy', now: T0 });
    const receiptPredicate = createCapabilityRefPredicate(receiptDir, { now: () => clock });
    expect(receiptPredicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(false);
    await Promise.resolve();
    const receiptPath = join(receiptDir, CAPABILITY_RECEIPT_LEDGER_FILE);
    tamperCanonicalLedger(receiptPath, (ledgerLines) => {
      ledgerLines[ledgerLines.length - 1].prevHash = 'f'.repeat(64);
    });
    await Promise.resolve();
    expect(receiptPredicate({ requestIds: ['req_unrelated'], clientItemIds: [], batchIds: [] })).toBe(true);
  });


  it('P2-C requestCreatedAt isolates bodyHash minimums and stays O(1) after incremental appends/rewrite', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir, { now: () => T0 });
    await ledger.init();
    await ledger.recordSeen({
      requestId: 'req_hash_iso', clientItemIds: ['ci_a'], batchIds: ['b_a'], actor: 'user',
      route: 'write', bodyHash: sha('body-a'), capabilityMode: 'legacy', now: T0,
    });
    await ledger.recordCommitted({
      requestId: 'req_hash_iso', actor: 'user', route: 'write', bodyHash: sha('body-a'),
      capabilityMode: 'legacy', now: T0 + 1,
    });
    await ledger._appendReceipt({
      event: 'seen',
      requestId: 'req_hash_iso',
      clientItemIds: ['ci_b'],
      batchIds: ['b_b'],
      actor: 'user',
      route: 'write',
      bodyHash: sha('body-b'),
      capabilityMode: 'legacy',
      createdAt: T0 + 50,
      seenAt: T0 + 50,
      expiresAt: T0 + 50 + CAPABILITY_RECEIPT_LEDGER_RETENTION_MS,
    });
    expect(ledger.requestCreatedAt('req_hash_iso', sha('body-a'))).toBe(T0);
    expect(ledger.requestCreatedAt('req_hash_iso', sha('body-b'))).toBe(T0 + 50);
    expect(ledger.requestCreatedAt('req_hash_iso', sha('body-c'))).toBeNull();
    expect(ledger.requestCreatedAt('req_hash_iso')).toBe(T0);
    await ledger.recordSeen({
      requestId: 'req_hash_iso_2', clientItemIds: ['ci_c'], batchIds: ['b_c'], actor: 'user',
      route: 'write', bodyHash: sha('body-c'), capabilityMode: 'legacy', now: T0 + 60,
    });
    await ledger.recordCommitted({
      requestId: 'req_hash_iso_2', actor: 'user', route: 'write', bodyHash: sha('body-c'),
      capabilityMode: 'legacy', now: T0 + 61,
    });
    expect(ledger.requestCreatedAt('req_hash_iso_2', sha('body-c'))).toBe(T0 + 60);
    expect(ledger.requestCreatedAt('req_hash_iso', sha('body-a'))).toBe(T0);
    await ledger.ledger.rewrite({ records: ledger.ledger.records, meta: ledger._buildMeta() });
    expect(ledger.requestCreatedAt('req_hash_iso', sha('body-b'))).toBe(T0 + 50);
    expect(ledger.requestCreatedAt('req_hash_iso_2', sha('body-c'))).toBe(T0 + 60);
  });

});
