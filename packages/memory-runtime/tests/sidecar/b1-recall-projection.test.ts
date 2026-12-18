// B1 recall projection: detail slice/hash recomputation, evidence_invalid /
// evidence_unavailable dynamic projection (never written back), restore vector
// and recall effective trustScore V6-V8.

import { createHash } from 'node:crypto';
import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityClient } from '../../src/sidecar/capability-client.js';
import { defaultSidecarConfig } from '../../src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../src/sidecar/domains.js';
import { SidecarLocalLayer } from '../../src/sidecar/local-layer.js';
import { RecallService } from '../../src/sidecar/recall.js';
import { startFakeCapability, type FakeMemoryRecord } from './fake-capability.js';

const NOW = 1_760_000_000_000;
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

async function setup(
  records: FakeMemoryRecord[],
  details: any[] = [],
  dependencies: Record<string, unknown> = { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
) {
  const home = await mkdtemp(join(tmpdir(), 'b1-recall-projection-'));
  const local = new SidecarLocalLayer({ root: join(home, 'memory-runtime'), now: () => NOW });
  await local.init();
  const fake = await startFakeCapability({ now: () => NOW });
  fake.setRecords(records);
  fake.setDetails(details);
  const client = new CapabilityClient({ baseUrl: fake.baseUrl, token: 'cap-token', retries: 0, retryDelayMs: 0 });
  const config = defaultSidecarConfig();
  config.http.port = 0;
  config.model.sourcePresent = false;
  const service = new RecallService({
    config,
    local,
    client,
    identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test', deviceId: 'device-b1' },
    policy: defaultSidecarPolicy(),
    dependencies,
    now: () => NOW,
  });
  cleanups.push(async () => {
    await fake.close();
    await rm(home, { recursive: true, force: true });
  });
  return { service, fake, local, client };
}

function b1Record(id: string, marker: string, overrides: Partial<FakeMemoryRecord> = {}) {
  const text = `I use VS Code ${marker}`;
  const quote = `VS Code ${marker}`;
  const contentHash = sha(text);
  const sourceChunkId = `c_${sha(['opencode', 'th_b1', 'm1', 'user', '0', contentHash].join('\u0000')).slice(0, 40)}`;
  const start = text.indexOf(quote);
  const quoteHash = sha(quote);
  const evidence = {
    sourceChunkId,
    messageId: 'm1',
    role: 'user',
    at: NOW - 1000,
    chunkIndex: 0,
    contentHash,
    quoteHash,
    spanStart: start,
    spanEnd: start + quote.length,
    quoteLength: quote.length,
    normalizationVersion: 'nfkc-utf16-v1',
    unicodeVersion: '15.1.0',
    detailRef: {
      detailDomain: 'user',
      detailKind: 'raw_chunk',
      threadId: 'th_b1',
      chunkIndex: 0,
      contentHash,
      sourceChunkId,
      messageId: 'm1',
      role: 'user',
    },
    verification: 'verified',
    quoteKind: 'quote',
  };
  const detail = {
    id: `det_${id}`,
    detailKind: 'raw_chunk',
    domain: 'user',
    recordIds: [id],
    role: 'user',
    messageId: 'm1',
    chunkIndex: 0,
    threadId: 'th_b1',
    text,
    contentHash: `sha256:${contentHash}`,
    expiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
    provenance: {
      evidenceVersion: 1,
      sourceChunkId,
      messageId: 'm1',
      role: 'user',
      quoteHash,
      normalizationVersion: 'nfkc-utf16-v1',
      unicodeVersion: '15.1.0',
      threadId: 'th_b1',
      spans: [{
        recordId: id,
        sourceChunkId,
        messageId: 'm1',
        role: 'user',
        spanStart: start,
        spanEnd: start + quote.length,
        quoteLength: quote.length,
        quoteHash,
        normalizationVersion: 'nfkc-utf16-v1',
        unicodeVersion: '15.1.0',
      }],
      evidenceRefs: [{ recordId: id, sourceChunkId, messageId: 'm1', role: 'user', quoteHash, quoteLength: quote.length }],
    },
  };
  const record: FakeMemoryRecord = {
    id,
    type: 'fact',
    kind: 'preference',
    domain: 'user',
    ownerType: 'user',
    ownerId: 'user',
    content: { entity: 'user', preferenceType: 'editor', value: quote },
    text: `用户偏好：editor=${quote}`,
    tags: ['preference'],
    provenance: {
      source: 'host',
      writerType: 'agent',
      writerId: 'opencode',
      extractor: 'host',
      model: 'host-provided',
      version: '0.3.9',
      deviceId: 'device-b1',
      hostId: 'h_test',
      threadId: 'th_b1',
      agentId: 'opencode',
      agentName: 'OpenCode',
      messageIds: ['m1'],
      confirmation: 'explicit',
      at: NOW,
      evidenceVersion: 1,
      evidence: [evidence],
      evidenceStatus: 'verified',
      trustScore: '0.8800',
      trustPolicyVersion: 'b1-trust-v1',
      extraction: {
        batchId: 'b1', promptVersion: 'b1-prompt-v1', schemaVersion: 'b1',
        extractor: 'host', degraded: false, fallbackReason: null,
      },
    },
    validFrom: NOW - 1000,
    validTo: null,
    createdAt: NOW,
    updatedAt: NOW,
    detailAvailable: true,
    legacy: false,
    score: 0.9,
    why: 'vector+keyword',
    ...overrides,
  };
  return { record, detail };
}

describe('B1 recall detail recompute projection, evidence_invalid/unavailable and restore', () => {
  it('verifies slice/hash, projects evidence_invalid on tamper, evidence_unavailable on expiry and restores', async () => {
    const marker = 'proj-one';
    const { record, detail } = b1Record('01B1REC0001', marker);
    const { service, fake } = await setup([record], [detail]);
    const query = `VS Code ${marker}`;
    const first = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query, domains: ['user'], limit: 5 });
    expect(first.status).toBe(200);
    expect(first.data.fragments).toHaveLength(1);
    expect(first.data.fragments[0]!.confidence).toBeCloseTo(0.88, 4);
    expect(first.data.fragments[0]!.provenance.evidenceStatus).toBe('verified');
    expect(first.data.fragments[0]!.detailIds).toEqual([detail.id]);
    expect(first.data.warnings).not.toContain('evidence_invalid');

    // Tamper detail text while keeping stored contentHash/span -> recompute mismatch -> evidence_invalid.
    fake.setDetails([{ ...detail, text: detail.text.replace('VS Code', 'VS Codf') }]);
    const tampered = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query, domains: ['user'], limit: 5 });
    const tamperedFragment = tampered.data.fragments[0]!;
    expect(tamperedFragment.provenance.evidenceStatus).toBe('evidence_invalid');
    expect(tamperedFragment.confidence).toBeCloseTo(0.60, 4);
    expect(tamperedFragment.provenance.trustScore).toBe('0.8800'); // static not written back
    expect(tamperedFragment.provenance.effectiveTrustScore).toBe('0.6000');
    expect(tamperedFragment.detailIds).toEqual([]);
    expect(tamperedFragment.detailAvailable).toBe(false);
    expect(tampered.data.warnings).toContain('evidence_invalid');
    expect(JSON.stringify(tampered.data)).not.toContain('VS Codf');

    // Restore detail -> projection disappears, effective returns static 0.8800.
    fake.setDetails([detail]);
    const restored = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query, domains: ['user'], limit: 5 });
    expect(restored.data.fragments[0]!.provenance.evidenceStatus).toBe('verified');
    expect(restored.data.fragments[0]!.confidence).toBeCloseTo(0.88, 4);
    expect(restored.data.warnings).not.toContain('evidence_invalid');

    // Expire detail -> evidence_unavailable cap .60; restore -> verified .88.
    fake.setDetails([{ ...detail, expiresAt: NOW - 1 }]);
    const expired = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query, domains: ['user'], limit: 5 });
    expect(expired.data.fragments[0]!.provenance.evidenceStatus).toBe('evidence_unavailable');
    expect(expired.data.fragments[0]!.confidence).toBeCloseTo(0.60, 4);
    expect(expired.data.warnings).toContain('evidence_unavailable');
    expect(expired.data.fragments[0]!.detailIds).toEqual([]);
    fake.setDetails([detail]);
    const restoredAgain = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query, domains: ['user'], limit: 5 });
    expect(restoredAgain.data.fragments[0]!.provenance.evidenceStatus).toBe('verified');
    expect(restoredAgain.data.fragments[0]!.confidence).toBeCloseTo(0.88, 4);

    // Missing detail -> evidence_unavailable, no fabricated quote in response.
    fake.setDetails([]);
    const missing = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query, domains: ['user'], limit: 5 });
    expect(missing.data.fragments[0]!.provenance.evidenceStatus).toBe('evidence_unavailable');
    expect(missing.data.fragments[0]!.detailIds).toEqual([]);
  });

  it('applies recall effective trustScore V6-V8 conflict/stale penalties without mutating static', async () => {
    const mk = (id: string, staticScore: string, extra: Record<string, unknown> = {}) => {
      const base = b1Record(id, `trust-${id}`);
      const record = {
        ...base.record,
        stale: extra.stale === true,
        conflictState: extra.conflict === true ? 'unresolved' : undefined,
        ...(extra.stale === true ? { stale: true } : {}),
        provenance: {
          ...base.record.provenance,
          evidence: [],
          evidenceStatus: 'verified',
          trustScore: staticScore,
          trustPolicyVersion: 'b1-trust-v1',
          confirmation: extra.kind === 'preference' ? 'explicit' : 'none',
        },
        ...(extra.kind === 'observation' ? {
          kind: 'observation',
          domain: 'agent:opencode',
          content: { content: `observation ${id}` },
          text: `observation ${id} VS Code`,
          provenance: {
            ...base.record.provenance,
            evidence: [],
            evidenceStatus: 'verified',
            trustScore: staticScore,
            trustPolicyVersion: 'b1-trust-v1',
            confirmation: 'none',
          },
        } : {}),
      } as FakeMemoryRecord;
      return record;
    };
    const records = [
      mk('01V6', '0.4200', { kind: 'observation', conflict: true }),
      mk('01V7', '0.8300', { kind: 'preference', conflict: true, stale: true }),
      mk('01V8', '0.4200', { kind: 'observation', conflict: true, stale: true }),
    ];
    const { service } = await setup(records, []);
    const response = await service.handleRecall({
      agentId: 'opencode', threadId: 'th_b1', query: 'VS Code trust', domains: ['user', 'agent:opencode'], limit: 10, includeHistory: true,
    });
    const bySource = new Map<string, any>();
    for (const fragment of response.data.fragments) {
      for (const sourceId of fragment.sourceIds) bySource.set(sourceId, fragment);
    }
    expect(bySource.get('01V6')?.confidence).toBeCloseTo(0.27, 4);
    expect(bySource.get('01V7')?.confidence).toBeCloseTo(0.48, 4);
    expect(bySource.get('01V8')?.confidence).toBeCloseTo(0.07, 4);
    expect(bySource.get('01V6')?.provenance.trustScore).toBe('0.4200');
    expect(bySource.get('01V7')?.provenance.trustScore).toBe('0.8300');
    expect(bySource.get('01V8')?.provenance.trustScore).toBe('0.4200');
  });
});


describe('B1 PR-2 review fixes: recall Unicode gate, frozen legacy confidence, detail pagination and caps', () => {
  it('fails closed when runtime Unicode is unsupported instead of marking verified', async () => {
    const { record, detail } = b1Record('01B1UNI0001', 'unicode-unsupported');
    const { service } = await setup([record], [detail], {
      b1ReleaseGate: true, runtimeUnicodeSupported: false, runtimeUnicodeVersion: '17.0.0',
    });
    const res = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query: 'VS Code unicode-unsupported', domains: ['user'], limit: 5 });
    const frag = res.data.fragments.find((entry) => entry.sourceIds.includes('01B1UNI0001'))!;
    expect(frag.provenance.evidenceStatus).toBe('evidence_unavailable');
    expect(frag.provenance.evidenceStatus).not.toBe('verified');
    expect(frag.confidence).toBeLessThanOrEqual(0.6);
    expect(res.data.warnings).toContain('evidence_unavailable');
    expect(res.data.warnings).toContain('evidence_unicode_unsupported');
    expect(frag.detailIds).toEqual([]);
  });

  it('keeps gate=false B1-shaped records on legacy path without B1 projection', async () => {
    const base = b1Record('01B1GATE0001', 'gate-off');
    const baseProvenance = base.record.provenance as Record<string, unknown>;
    const baseEvidence = baseProvenance.evidence as unknown[];
    const record = {
      ...base.record,
      kind: 'observation',
      domain: 'agent:opencode',
      content: { content: 'VS Code gate-off observation' },
      text: 'VS Code gate-off observation',
      provenance: { ...baseProvenance, confirmation: 'none', trustScore: '0.4200', evidence: [baseEvidence[0]] },
    } as FakeMemoryRecord;
    const { service } = await setup([record], [], { b1ReleaseGate: false, runtimeUnicodeSupported: true });
    const res = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query: 'VS Code gate-off', domains: ['agent:opencode'], limit: 5 });
    const frag = res.data.fragments.find((entry) => entry.sourceIds.includes('01B1GATE0001'))!;
    expect(frag.confidence).toBeCloseTo(0.45, 4);
    expect(frag.provenance.effectiveTrustScore).toBeUndefined();
    expect(frag.provenance.evidenceStatus).toBeUndefined();
    expect(res.data.warnings).not.toContain('evidence_unavailable');
  });

  it('keeps legacy content.confidence/confirmation semantics when gate=false and uses frozen mapping when gate=true', async () => {
    const makeLegacy = (id: string, confirmation: string) => ({
      id, type: 'fact', kind: 'preference', domain: 'user', namespace: 'user',
      ownerType: 'user', ownerId: 'user',
      content: { entity: 'user', preferenceType: 'editor', value: `legacy-${id}`, confidence: 0.99 },
      text: `legacy ${id}`,
      tags: ['preference'],
      provenance: { source: 'runtime', writerType: 'agent', writerId: 'opencode', confirmation },
      validFrom: NOW - 1000, validTo: null, createdAt: NOW, updatedAt: NOW,
      detailAvailable: false, legacy: false, score: 0.9, why: 'keyword',
    }) as FakeMemoryRecord;
    const gateOff = await setup(
      [makeLegacy('01GATEOFFCONF', 'none'), makeLegacy('01GATEOFFEXP', 'explicit')],
      [],
      { b1ReleaseGate: false, runtimeUnicodeSupported: true },
    );
    const off = await gateOff.service.handleRecall({
      agentId: 'opencode', threadId: 'th_b1', query: 'legacy 01GATEOFF',
      domains: ['user'], limit: 10,
    });
    const offBySource = new Map<string, any>();
    for (const frag of off.data.fragments) for (const id of frag.sourceIds) offBySource.set(id, frag);
    expect(offBySource.get('01GATEOFFCONF')?.confidence).toBeCloseTo(0.99, 4);
    expect(offBySource.get('01GATEOFFEXP')?.confidence).toBeCloseTo(0.99, 4);

    const gateOn = await setup(
      [makeLegacy('01GATEONCONF', 'none'), makeLegacy('01GATEONEXP', 'explicit')],
      [],
      { b1ReleaseGate: true, runtimeUnicodeSupported: true },
    );
    const on = await gateOn.service.handleRecall({
      agentId: 'opencode', threadId: 'th_b1', query: 'legacy 01GATEON',
      domains: ['user'], limit: 10,
    });
    const onBySource = new Map<string, any>();
    for (const frag of on.data.fragments) for (const id of frag.sourceIds) onBySource.set(id, frag);
    expect(onBySource.get('01GATEONCONF')?.confidence).toBeCloseTo(0.85, 4);
    expect(onBySource.get('01GATEONEXP')?.confidence).toBeCloseTo(0.88, 4);
  });

  it('ignores content.confidence for legacy recall and applies frozen legacy + stale + conflict dynamics', async () => {
    const mk = (id: string, withConfidence: boolean) => {
      const b = b1Record(id, `legacy-${id}`);
      return {
        ...b.record,
        content: { entity: 'user', preferenceType: 'editor', value: `legacy-${id}`, ...(withConfidence ? { confidence: 0.99 } : {}) },
        provenance: { source: 'runtime', confirmation: 'explicit' },
        stale: true,
        conflictState: 'unresolved',
        legacy: false,
      } as FakeMemoryRecord;
    };
    const { service } = await setup([mk('01B1LEGCONF', true), mk('01B1LEGNOCONF', false)], []);
    const res = await service.handleRecall({
      agentId: 'opencode', threadId: 'th_b1', query: 'legacy-01B1LEG', domains: ['user'], limit: 10, includeHistory: true,
    });
    const bySource = new Map<string, any>();
    for (const frag of res.data.fragments) for (const id of frag.sourceIds) bySource.set(id, frag);
    expect(bySource.get('01B1LEGCONF')?.confidence).toBeCloseTo(0.53, 4);
    expect(bySource.get('01B1LEGNOCONF')?.confidence).toBeCloseTo(0.53, 4);
  });

  it('does not elevate untrusted/import provenance explicitly stripped to confirmation none', async () => {
    const record = {
      id: '01B1UNTR0001', type: 'fact', kind: 'fact', domain: 'user', namespace: 'user',
      ownerType: 'user', ownerId: 'user',
      content: { subject: 'user', predicate: 'editor', object: 'untrusted VS Code', confidence: 0.99 },
      text: 'untrusted VS Code', tags: [],
      provenance: {
        source: 'import', extractor: 'host', confirmation: 'none',
        evidenceStatus: 'unverified_external', provenanceOrigin: 'untrusted',
      },
      validFrom: NOW - 1000, validTo: null, createdAt: NOW, updatedAt: NOW,
      detailAvailable: false, legacy: false, score: 0.9, why: 'keyword',
    } as FakeMemoryRecord;
    const { service } = await setup([record], []);
    const res = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query: 'untrusted VS Code', domains: ['user'], limit: 5 });
    const frag = res.data.fragments.find((entry) => entry.sourceIds.includes('01B1UNTR0001'))!;
    expect(frag.confidence).toBeCloseTo(0.70, 4);
    expect(frag.confidence).toBeLessThan(0.88);
    expect(frag.provenance.evidenceStatus).toBeUndefined();
  });

  it('queries the unique record detail association across >50 domain details and paginates caps', async () => {
    const { record, detail } = b1Record('01B1DETQ0001', 'detail-query');
    const unrelated = Array.from({ length: 60 }, (_, i) => ({
      ...detail,
      id: `det_other_${i}`,
      recordIds: [`other_record_${i}`],
      text: `unrelated ${i}`,
      contentHash: `sha256:${sha(`unrelated ${i}`)}`,
    }));
    const { service, fake } = await setup([record], [...unrelated, detail]);
    const res = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query: 'VS Code detail-query', domains: ['user'], limit: 5 });
    const frag = res.data.fragments.find((entry) => entry.sourceIds.includes('01B1DETQ0001'))!;
    expect(frag.provenance.evidenceStatus).toBe('verified');
    expect(frag.detailIds).toEqual([detail.id]);
    const listReq = fake.detailRequests.find((request) => request.body?.op === 'list');
    expect((listReq?.body as any)?.recordIds).toEqual(['01B1DETQ0001']);

    // Missing target with unrelated domain details -> unavailable, never invalid.
    fake.setDetails(unrelated);
    const missing = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query: 'VS Code detail-query', domains: ['user'], limit: 5 });
    const missingFrag = missing.data.fragments.find((entry) => entry.sourceIds.includes('01B1DETQ0001'))!;
    expect(missingFrag.provenance.evidenceStatus).toBe('evidence_unavailable');
    expect(missing.data.warnings).not.toContain('evidence_invalid');

    // Pagination cap (>4 pages of linked details) -> unavailable + explicit warning, not invalid.
    const many = Array.from({ length: 230 }, (_, i) => {
      const text = `unrelated many ${i}`;
      const contentHash = `sha256:${sha(text)}`;
      const cid = `c_${sha(`many-${i}`).slice(0, 40)}`;
      return {
        ...detail,
        id: `det_many_${i}`,
        recordIds: ['01B1DETQ0001'],
        text,
        messageId: `m_many_${i}`,
        chunkIndex: i + 1,
        contentHash,
        provenance: { ...detail.provenance, sourceChunkId: cid, messageId: `m_many_${i}`, spans: [] },
        createdAt: 230 - i,
      };
    });
    fake.setDetails([...many, detail]);
    const capped = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query: 'VS Code detail-query', domains: ['user'], limit: 5 });
    const cappedFrag = capped.data.fragments.find((entry) => entry.sourceIds.includes('01B1DETQ0001'))!;
    expect(cappedFrag.provenance.evidenceStatus).toBe('evidence_unavailable');
    expect(capped.data.warnings).toContain('evidence_pagination_incomplete');
    expect(capped.data.warnings).not.toContain('evidence_invalid');
  });

  it('verifies a short quote in a long chunk truncated to the 64KiB detail-get prefix', async () => {
    const { record, detail } = b1Record('01B1LONG0001', 'long-chunk');
    const longDetail = { ...detail, text: detail.text + 'x'.repeat(90_000) };
    const { service, client } = await setup([record], [longDetail]);
    const original = client.detailGet.bind(client);
    (client as any).detailGet = async (body: any) => {
      const response = await original(body);
      const d = response.data?.detail;
      if (d && typeof d.text === 'string') {
        return { ...response, data: { detail: { ...d, text: d.text.slice(0, 64 * 1024), truncated: true } } };
      }
      return response;
    };
    const res = await service.handleRecall({ agentId: 'opencode', threadId: 'th_b1', query: 'VS Code long-chunk', domains: ['user'], limit: 5 });
    const frag = res.data.fragments.find((entry) => entry.sourceIds.includes('01B1LONG0001'))!;
    expect(frag.provenance.evidenceStatus).toBe('verified');
    expect(frag.detailIds).toEqual([detail.id]);
  });
});
