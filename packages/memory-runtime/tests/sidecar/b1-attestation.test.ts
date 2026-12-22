// B1 PR-2 sidecar attestation primitives: canonical fixture parity, secret
// file strict parsing/permissions, v2 header shape and gate/version dormancy.

import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import {
  PROVENANCE_ATTESTATION_KEY_SLOT_CURRENT,
  PROVENANCE_ATTESTATION_SECRET_FILE,
  canonicalBindingBytes,
  createAttestationNonce,
  parseProvenanceAttestationSecret,
  readProvenanceAttestationSecretFile,
  resolveProvenanceAttestationSecretPath,
  signProvenanceAttestation,
  buildWriteAttestationBody,
  buildDetailAttestationBody,
} from '../../src/sidecar/provenance-attestation.js';
import {
  canonicalJsonV1,
  canonicalSha256HexUtf8,
  hmacSha256Hex,
} from '../../src/sidecar/hmac-canonical.js';
import {
  B1_CAPABILITY_RELEASE_GATE,
  resolveB1RuntimeContext,
  sidecarB1VersionCapabilities,
  sidecarDeclaresB1Contract,
} from '../../src/sidecar/b1-release-gate.js';

const FIXTURE = join(process.cwd(), 'tests', 'fixtures', 'memory-extraction-b1', 'b1-r10-hmac-canonical-vectors.json');

describe('B1 sidecar attestation canonical and secret file', () => {
  it('matches frozen HMAC canonical fixture bytes and signs v2 headers with fresh nonce/timestamp', () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    const canonical = canonicalJsonV1(fixture.signatureVector.input);
    expect(canonical).toBe(fixture.signatureVector.canonicalBytes);
    expect(canonicalSha256HexUtf8(canonical)).toBe(fixture.signatureVector.canonicalSha256);
    const secret = Buffer.from(fixture.syntheticTestSecretHex, 'hex');
    expect(hmacSha256Hex(secret, canonical)).toBe(fixture.signatureVector.hmacSha256);

    const payload = {
      items: [{ ...fixture.sampleCanonicalItem, provenance: fixture.sampleProvenanceMeta }],
    };
    const body = buildWriteAttestationBody({
      requestId: 'opc_r10_0001',
      actor: { type: 'agent', agentId: 'r10-test' },
      items: payload.items,
      batchId: 'b_r10',
    });
    const signed = signProvenanceAttestation({
      secret,
      keySlot: PROVENANCE_ATTESTATION_KEY_SLOT_CURRENT,
      timestamp: fixture.signatureVector.input.timestamp,
      nonce: fixture.signatureVector.input.nonce,
      route: '/write',
      serverDerivedActor: 'agent:r10-test',
      requestId: 'opc_r10_0001',
      idempotencyKeyHeader: 'opc_r10_0001',
      batchId: 'b_r10',
      rawBody: 'raw-body',
      payload: body,
    });
    expect(signed.binding.canonicalItems).toEqual(fixture.signatureVector.input.canonicalItems);
    expect(signed.binding.provenanceDigest).toBe(fixture.signatureVector.input.provenanceDigest);
    expect(signed.binding.evidenceDigest).toBe(fixture.signatureVector.input.evidenceDigest);
    expect(signed.header).toMatch(/^v2\.current\.1730000000\.n_r10_0000000000000001\.[0-9a-f]{64}$/u);
    expect(canonicalBindingBytes(signed.binding)).toContain('"attestationVersion":"v2"');

    const nonceA = createAttestationNonce();
    const nonceB = createAttestationNonce();
    expect(nonceA).toMatch(/^n_[0-9a-f]{36}$/u);
    expect(nonceA).not.toBe(nonceB);

    const detailBody = buildDetailAttestationBody({
      requestId: 'det_1',
      actor: { type: 'agent', agentId: 'opencode' },
      items: [{
        clientItemId: 'det_item_1',
        domain: 'user',
        detailKind: 'raw_chunk',
        threadId: 'th_1',
        recordIds: ['rec_1'],
        role: 'user',
        text: 'I use VS Code',
        provenance: {
          evidenceVersion: 1,
          sourceChunkId: 'c_' + 'a'.repeat(40),
          messageId: 'm1',
          role: 'user',
          quoteHash: 'b'.repeat(64),
          normalizationVersion: 'nfkc-utf16-v1',
          unicodeVersion: '15.1.0',
          spans: [],
          evidenceRefs: [],
        },
      }],
    });
    expect(detailBody.provenanceDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(detailBody.evidenceDigest).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('validates secret file presence/permissions/corruption and parses 32-byte hex/base64', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b1-secret-test-'));
    try {
      const path = resolveProvenanceAttestationSecretPath(dir);
      expect(path).toBe(join(dir, PROVENANCE_ATTESTATION_SECRET_FILE));
      expect(await readProvenanceAttestationSecretFile(path)).toMatchObject({ ok: false, reason: 'missing' });

      const hex = '11'.repeat(32);
      await writeFile(path, hex, { mode: 0o600 });
      await chmod(path, 0o600);
      const good = await readProvenanceAttestationSecretFile(path);
      expect(good.ok).toBe(true);
      if (good.ok) expect(good.secret.equals(Buffer.from(hex, 'hex'))).toBe(true);

      if (process.platform !== 'win32') {
        await chmod(path, 0o644);
        expect(await readProvenanceAttestationSecretFile(path)).toMatchObject({ ok: false, reason: 'permissions' });
        // POSIX group/other bits remain strict; Windows skips POSIX mode bits.
        await chmod(path, 0o640);
        expect(await readProvenanceAttestationSecretFile(path)).toMatchObject({ ok: false, reason: 'permissions' });
        expect(await readProvenanceAttestationSecretFile(path, { platform: 'linux' })).toMatchObject({ ok: false, reason: 'permissions' });
      } else {
        // Real Windows chmod cannot clear POSIX group/other bits; native reader
        // must accept the valid 32-byte secret via the win32 guard.
        await chmod(path, 0o644);
        expect((await readProvenanceAttestationSecretFile(path)).ok).toBe(true);
        await chmod(path, 0o640);
        expect((await readProvenanceAttestationSecretFile(path)).ok).toBe(true);
      }
      expect((await readProvenanceAttestationSecretFile(path, { platform: 'win32' })).ok).toBe(true);
      await chmod(path, 0o600);
      await writeFile(path, 'short', { mode: 0o600 });
      expect(await readProvenanceAttestationSecretFile(path)).toMatchObject({ ok: false });
      await writeFile(path, 'zz'.repeat(32), { mode: 0o600 });
      expect(await readProvenanceAttestationSecretFile(path)).toMatchObject({ ok: false, reason: 'corrupt' });
      expect(parseProvenanceAttestationSecret(Buffer.alloc(32, 5).toString('base64'))).toHaveLength(32);
      expect(parseProvenanceAttestationSecret('A'.repeat(40) + 'AAB=')).toBeNull();
      expect(parseProvenanceAttestationSecret('not-a-secret')).toBeNull();
      expect(() => canonicalJsonV1({ d: new Date() })).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps hidden gate context and sidecar /version dormancy', () => {
    expect(B1_CAPABILITY_RELEASE_GATE).toBe(false);
    expect(sidecarDeclaresB1Contract()).toBe(false);
    expect(sidecarB1VersionCapabilities()).toEqual({});
    expect(resolveB1RuntimeContext()).toMatchObject({ releaseGate: false, active: false });
    expect(resolveB1RuntimeContext({ dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true } }))
      .toMatchObject({ releaseGate: true, runtimeUnicodeSupported: true, active: true });
    expect(resolveB1RuntimeContext({ dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: false } }))
      .toMatchObject({ releaseGate: true, active: false });
  });
});
