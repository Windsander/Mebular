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

async function setup(records: FakeMemoryRecord[], details: any[] = []) {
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
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
    now: () => NOW,
  });
  cleanups.push(async () => {
    await fake.close();
    await rm(home, { recursive: true, force: true });
  });
  return { service, fake, local };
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
