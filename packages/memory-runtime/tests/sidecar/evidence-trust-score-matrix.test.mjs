// PR-4 trustScore C01-C12 matrix: gate=false legacy preserved, gate=true
// explicit floor suppressed for any non-empty provenanceOrigin, stored
// trustScore projection without writeback, sort snapshot and suppressed count.
import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityClient } from '../../src/sidecar/capability-client.ts';
import { defaultSidecarConfig } from '../../src/sidecar/config.ts';
import { defaultSidecarPolicy } from '../../src/sidecar/domains.ts';
import { SidecarLocalLayer } from '../../src/sidecar/local-layer.ts';
import { RecallService } from '../../src/sidecar/recall.ts';
import { startFakeCapability } from './fake-capability.ts';

const NOW = 1_760_000_000_000;
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()().catch(() => undefined);
});

async function setup(records, { gate }) {
  const home = await mkdtemp(join(tmpdir(), 'pr4-trust-matrix-'));
  const local = new SidecarLocalLayer({ root: join(home, 'memory-runtime'), now: () => NOW });
  await local.init();
  const fake = await startFakeCapability({ now: () => NOW, filterQuery: true });
  fake.setRecords(records);
  const client = new CapabilityClient({ baseUrl: fake.baseUrl, token: 'cap-token', retries: 0, retryDelayMs: 0 });
  const config = defaultSidecarConfig();
  config.http.port = 0;
  config.model.sourcePresent = false;
  const service = new RecallService({
    config,
    local,
    client,
    identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test', deviceId: 'device-pr4' },
    policy: defaultSidecarPolicy(),
    dependencies: { b1ReleaseGate: gate, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
    now: () => NOW,
  });
  cleanups.push(async () => {
    await fake.close();
    await rm(home, { recursive: true, force: true });
  });
  return { service, fake, local, client };
}

function legacyRecord({
  id, kind = 'preference', confirmation = 'none', origin, contentConfidence, marker, preferenceType = 'editor',
}) {
  const value = `${marker}-${id}`;
  const content = kind === 'fact'
    ? { subject: 'user', predicate: preferenceType, object: value }
    : {
      entity: 'user',
      preferenceType,
      value,
      ...(contentConfidence !== undefined ? { confidence: contentConfidence } : {}),
    };
  return {
    id,
    type: 'fact',
    kind,
    domain: 'user',
    namespace: 'user',
    ownerType: 'user',
    ownerId: 'user',
    content,
    text: `legacy ${marker} ${value}`,
    tags: [],
    provenance: {
      source: 'runtime',
      writerType: 'agent',
      writerId: 'opencode',
      confirmation,
      ...(origin !== undefined ? { provenanceOrigin: origin } : {}),
    },
    validFrom: NOW - 1000,
    validTo: null,
    createdAt: NOW,
    updatedAt: NOW,
    detailAvailable: false,
    legacy: false,
    score: 0.9,
    why: 'keyword',
  };
}

function evidenceRecordFixture({
  id, kind = 'preference', trustScore, trustPolicyVersion = true, evidenceStatus = 'verified',
  confirmation = 'explicit', origin, conflict = false, stale = false, marker, preferenceType = 'editor',
}) {
  const value = `${marker}-${id}`;
  const content = kind === 'observation'
    ? { content: `observation ${value}` }
    : { entity: 'user', preferenceType, value };
  return {
    id,
    type: 'fact',
    kind,
    domain: 'user',
    namespace: 'user',
    ownerType: 'user',
    ownerId: 'user',
    content,
    text: `b1 ${marker} ${value}`,
    tags: [],
    provenance: {
      source: 'host',
      writerType: 'agent',
      writerId: 'opencode',
      extractor: 'host',
      confirmation,
      at: NOW,
      evidenceStatus,
      ...(trustPolicyVersion ? { trustPolicyVersion: 'b1-trust-v1' } : {}),
      ...(trustScore !== undefined ? { trustScore } : {}),
      ...(origin !== undefined ? { provenanceOrigin: origin } : {}),
    },
    ...(conflict ? { conflictUnresolved: true } : {}),
    ...(stale ? { stale: true } : {}),
    validFrom: NOW - 1000,
    validTo: null,
    createdAt: NOW,
    updatedAt: NOW,
    detailAvailable: false,
    legacy: false,
    score: 0.9,
    why: 'keyword',
  };
}

async function recallOne({ service, id, marker, includeHistory = false }) {
  const before = service.stats().provenanceExplicitFloorSuppressed;
  const response = await service.handleRecall({
    agentId: 'opencode',
    threadId: 'th_trust',
    query: marker,
    domains: ['user'],
    limit: 10,
    ...(includeHistory ? { includeHistory: true } : {}),
  });
  const after = service.stats().provenanceExplicitFloorSuppressed;
  const fragments = response.data.fragments.filter((entry) => entry.sourceIds.includes(id));
  return { response, fragment: fragments[0], suppressedDelta: after - before };
}

function fmt4(value) {
  return Number(value).toFixed(4);
}

function hasEffectiveKey(provenance) {
  return Object.prototype.hasOwnProperty.call(provenance, 'effectiveTrustScore');
}

describe('PR-4 trustScore C01-C12 matrix', () => {
  it('C01 gate=false legacy preference content.confidence=0.99 explicit keeps 0.99 and no evidence projection', async () => {
    const marker = 'c01marker';
    const record = legacyRecord({ id: 'C01', confirmation: 'explicit', contentConfidence: 0.99, marker });
    const { service } = await setup([record], { gate: false });
    const { fragment, suppressedDelta } = await recallOne({ service, id: 'C01', marker });
    expect(fragment.confidence).toBeCloseTo(0.99, 4);
    expect(hasEffectiveKey(fragment.provenance)).toBe(false);
    expect(suppressedDelta).toBe(0);
  });

  it('C02 gate=false legacy preference no content.confidence confirmation=none stays 0.85', async () => {
    const marker = 'c02marker';
    const record = legacyRecord({ id: 'C02', confirmation: 'none', marker });
    const { service } = await setup([record], { gate: false });
    const { fragment, suppressedDelta } = await recallOne({ service, id: 'C02', marker });
    expect(fragment.confidence).toBeCloseTo(0.85, 4);
    expect(hasEffectiveKey(fragment.provenance)).toBe(false);
    expect(suppressedDelta).toBe(0);
  });

  it('C03/C04 gate=true legacy none preference 0.85 and fact 0.70 without effectiveTrustScore', async () => {
    const c03marker = 'c03marker';
    const c04marker = 'c04marker';
    const c03 = legacyRecord({ id: 'C03', confirmation: 'none', marker: c03marker });
    const c04 = legacyRecord({ id: 'C04', kind: 'fact', confirmation: 'none', marker: c04marker });
    const s3 = await setup([c03], { gate: true });
    const r3 = await recallOne({ service: s3.service, id: 'C03', marker: c03marker });
    expect(r3.fragment.confidence).toBeCloseTo(0.85, 4);
    expect(hasEffectiveKey(r3.fragment.provenance)).toBe(false);
    expect(r3.suppressedDelta).toBe(0);
    const s4 = await setup([c04], { gate: true });
    const r4 = await recallOne({ service: s4.service, id: 'C04', marker: c04marker });
    expect(r4.fragment.confidence).toBeCloseTo(0.70, 4);
    expect(hasEffectiveKey(r4.fragment.provenance)).toBe(false);
    expect(r4.suppressedDelta).toBe(0);
  });

  it('C05 gate=true local explicit without origin keeps 0.88 floor', async () => {
    const marker = 'c05marker';
    const record = legacyRecord({ id: 'C05', confirmation: 'explicit', marker });
    const { service } = await setup([record], { gate: true });
    const { fragment, suppressedDelta } = await recallOne({ service, id: 'C05', marker });
    expect(fragment.confidence).toBeCloseTo(0.88, 4);
    expect(hasEffectiveKey(fragment.provenance)).toBe(false);
    expect(suppressedDelta).toBe(0);
  });

  it('C06/C07 gate=true remote explicit suppresses floor to 0.85 (+1); untrusted none stays 0.85 (0)', async () => {
    const c06marker = 'c06marker';
    const c07marker = 'c07marker';
    const c06 = legacyRecord({ id: 'C06', confirmation: 'explicit', origin: 'remote', marker: c06marker });
    const c07 = legacyRecord({ id: 'C07', confirmation: 'none', origin: 'untrusted', marker: c07marker });
    const s6 = await setup([c06], { gate: true });
    const r6 = await recallOne({ service: s6.service, id: 'C06', marker: c06marker });
    expect(r6.fragment.confidence).toBeCloseTo(0.85, 4);
    expect(hasEffectiveKey(r6.fragment.provenance)).toBe(false);
    expect(r6.suppressedDelta).toBe(1);
    const s7 = await setup([c07], { gate: true });
    const r7 = await recallOne({ service: s7.service, id: 'C07', marker: c07marker });
    expect(r7.fragment.confidence).toBeCloseTo(0.85, 4);
    expect(hasEffectiveKey(r7.fragment.provenance)).toBe(false);
    expect(r7.suppressedDelta).toBe(0);
  });

  it('C08 gate=true stored trustScore 0.8800 conflict+stale returns effective 0.5300 only with includeHistory and never writes back', async () => {
    const marker = 'c08marker';
    const record = evidenceRecordFixture({
      id: 'C08', trustScore: '0.8800', conflict: true, stale: true, marker,
    });
    const { service, fake } = await setup([record], { gate: true });
    const withoutHistory = await recallOne({ service, id: 'C08', marker });
    expect(withoutHistory.fragment).toBeUndefined();
    expect(withoutHistory.response.data.fragments).toHaveLength(0);
    expect(withoutHistory.response.data.silenceReason).toBe('only_stale');
    expect(withoutHistory.suppressedDelta).toBe(0);
    const beforeRecord = JSON.stringify(record.provenance);
    const { fragment, suppressedDelta } = await recallOne({ service, id: 'C08', marker, includeHistory: true });
    expect(fragment.confidence).toBeCloseTo(0.53, 4);
    expect(fragment.provenance.effectiveTrustScore).toBe('0.5300');
    expect(fragment.provenance.trustScore).toBe('0.8800');
    expect(fragment.provenance.evidenceStatus).toBe('verified');
    expect(suppressedDelta).toBe(0);
    expect(JSON.stringify(fake.records[0].provenance)).toBe(beforeRecord);
    expect(Object.prototype.hasOwnProperty.call(fake.records[0].provenance, 'effectiveTrustScore')).toBe(false);
  });

  it('C09 gate=true observation stored trustScore 0.4200 conflict projects effective 0.2700 without writeback', async () => {
    const marker = 'c09marker';
    const record = evidenceRecordFixture({ id: 'C09', kind: 'observation', trustScore: '0.4200', conflict: true, marker });
    const { service, fake } = await setup([record], { gate: true });
    const beforeRecord = JSON.stringify(record.provenance);
    const { fragment, suppressedDelta } = await recallOne({ service, id: 'C09', marker });
    expect(fragment.confidence).toBeCloseTo(0.27, 4);
    expect(fragment.provenance.effectiveTrustScore).toBe('0.2700');
    expect(fragment.provenance.trustScore).toBe('0.4200');
    expect(suppressedDelta).toBe(0);
    expect(JSON.stringify(fake.records[0].provenance)).toBe(beforeRecord);
  });

  it('C10 gate=true legacy mapping remote explicit suppresses floor to 0.85 with effective 0.8500 and no trustScore key (+1)', async () => {
    const marker = 'c10marker';
    const record = evidenceRecordFixture({
      id: 'C10', trustScore: undefined, evidenceStatus: 'verified', confirmation: 'explicit', origin: 'remote', marker,
    });
    const { service } = await setup([record], { gate: true });
    const { fragment, suppressedDelta } = await recallOne({ service, id: 'C10', marker });
    expect(fragment.confidence).toBeCloseTo(0.85, 4);
    expect(fragment.provenance.effectiveTrustScore).toBe('0.8500');
    expect(Object.prototype.hasOwnProperty.call(fragment.provenance, 'trustScore')).toBe(false);
    expect(fragment.provenance.trustScore).toBeUndefined();
    expect(suppressedDelta).toBe(1);
  });

  it('C11/C12 gate=true legacy explicit: no-origin old binary 0.88 (0), unknown non-empty origin 0.85 (+1)', async () => {
    const c11marker = 'c11marker';
    const c12marker = 'c12marker';
    const c11 = legacyRecord({ id: 'C11', confirmation: 'explicit', marker: c11marker });
    const c12 = legacyRecord({ id: 'C12', confirmation: 'explicit', origin: 'legacy-unknown', marker: c12marker });
    const s11 = await setup([c11], { gate: true });
    const r11 = await recallOne({ service: s11.service, id: 'C11', marker: c11marker });
    expect(r11.fragment.confidence).toBeCloseTo(0.88, 4);
    expect(hasEffectiveKey(r11.fragment.provenance)).toBe(false);
    expect(r11.suppressedDelta).toBe(0);
    const s12 = await setup([c12], { gate: true });
    const r12 = await recallOne({ service: s12.service, id: 'C12', marker: c12marker });
    expect(r12.fragment.confidence).toBeCloseTo(0.85, 4);
    expect(hasEffectiveKey(r12.fragment.provenance)).toBe(false);
    expect(r12.suppressedDelta).toBe(1);
  });

  it('sort snapshot: C05 local 0.88 / C06 remote 0.85 / C03 none 0.85 / C04 fact 0.70 sorted descending', async () => {
    const marker = 'g31snapmarker';
    const records = [
      legacyRecord({ id: 'SNAP-C05', confirmation: 'explicit', marker, preferenceType: 'editor' }),
      legacyRecord({ id: 'SNAP-C06', confirmation: 'explicit', origin: 'remote', marker, preferenceType: 'theme' }),
      legacyRecord({ id: 'SNAP-C03', confirmation: 'none', marker, preferenceType: 'format' }),
      legacyRecord({ id: 'SNAP-C04', kind: 'fact', confirmation: 'none', marker, preferenceType: 'tool' }),
    ];
    const { service } = await setup(records, { gate: true });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_trust',
      query: marker,
      domains: ['user'],
      limit: 10,
      includeHistory: true,
    });
    const ids = ['SNAP-C05', 'SNAP-C06', 'SNAP-C03', 'SNAP-C04'];
    const byId = new Map();
    for (const fragment of response.data.fragments) {
      for (const id of ids) if (fragment.sourceIds.includes(id)) byId.set(id, fragment);
    }
    // handleRecall caps fragments at MAX_FRAGMENTS=3, so the 4-fixture snapshot
    // extracts each sourceId (batch first, then per-fixture for any filtered one).
    for (const id of ids) {
      if (byId.has(id)) continue;
      const single = await service.handleRecall({
        agentId: 'opencode',
        threadId: 'th_trust',
        query: id,
        domains: ['user'],
        limit: 10,
        includeHistory: true,
      });
      const fragment = single.data.fragments.find((entry) => entry.sourceIds.includes(id));
      if (fragment) byId.set(id, fragment);
    }
    for (const id of ids) expect(byId.has(id)).toBe(true);
    const confidences = ids.map((id) => byId.get(id).confidence);
    const sorted = [...confidences].sort((a, b) => b - a).map(fmt4);
    expect(sorted).toEqual(['0.8800', '0.8500', '0.8500', '0.7000']);
    expect(confidences[0]).toBeGreaterThan(confidences[1]);
    expect(confidences[1]).toBeCloseTo(confidences[2], 10);
    expect(confidences[2]).toBeGreaterThan(confidences[3]);
    for (const id of ['SNAP-C05', 'SNAP-C06', 'SNAP-C03', 'SNAP-C04']) {
      expect(hasEffectiveKey(byId.get(id).provenance)).toBe(false);
    }
    expect(service.stats().provenanceExplicitFloorSuppressed).toBe(1);
  });
});
