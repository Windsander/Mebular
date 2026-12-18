// PR-1 shared sidecar helpers: canonical redaction parity, normalization,
// tuple allowlist, HMAC canonical:v1 vectors, and gate=false `/version`.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from '@jest/globals';

import {
  B1_REDACTION_POLICY_VERSION,
  redactB1 as sidecarRedactB1,
} from '../../../packages/memory-runtime/src/sidecar/redaction.ts';
import {
  B1_NORMALIZATION_UNICODE_VERSION,
  B1_NORMALIZATION_VERSION,
  computeQuoteSpan,
  normalizeB1,
  normalizeB1RuntimeSupported,
  normalizeB1WithMapping,
  normalizeUnicodeVersionString,
  verifyQuoteSpan,
} from '../../../packages/memory-runtime/src/sidecar/normalization.ts';
import {
  B1_MODEL_TUPLE_ALLOWLIST_VERSION,
  B1_MODEL_TUPLE_SLOTS,
  keywordMatchesQuote,
  matchingSlotsForQuote,
  validateModelTupleCandidate,
} from '../../../packages/memory-runtime/src/sidecar/model-tuple.ts';
import {
  B1_CANONICAL_VERSION,
  canonicalJsonV1,
  canonicalSha256HexUtf8,
  detailProvenanceDigest,
  evidenceDigest,
  hmacSha256Hex,
  normalizeCanonicalItem,
  normalizeDetailProvenance,
  normalizeEvidenceMetaArray,
  normalizeProvenanceMeta,
  provenanceDigest,
  topLevelEvidenceDigest,
  topLevelProvenanceDigest,
} from '../../../packages/memory-runtime/src/sidecar/hmac-canonical.ts';
import {
  B1_CAPABILITY_RELEASE_GATE,
  sidecarB1VersionCapabilities,
  sidecarDeclaresB1Contract,
} from '../../../packages/memory-runtime/src/sidecar/b1-release-gate.ts';
import { SidecarServer } from '../../../packages/memory-runtime/src/sidecar/server.ts';
import { defaultSidecarConfig } from '../../../packages/memory-runtime/src/sidecar/config.ts';

const FIXTURE_DIR = fileURLToPath(new URL('../../fixtures/memory-extraction-b1/', import.meta.url));
const EXPECTED_SHAS = {
  'b1-r12-redaction-b1-rules-1.json': 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c',
  'b1-r10-tuple-allowlist-v1.json': '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e',
  'b1-r10-normalization-vectors.json': 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae',
  'b1-r10-hmac-canonical-vectors.json': '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9',
};

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function loadFixture(name) {
  const bytes = readFileSync(join(FIXTURE_DIR, name));
  return { bytes, json: JSON.parse(bytes.toString('utf8')) };
}

describe('frozen PR-1 fixtures (byte-exact sha256)', () => {
  it('binds all four frozen r12/r10 fixture bytes', () => {
    for (const [name, expected] of Object.entries(EXPECTED_SHAS)) {
      const { bytes } = loadFixture(name);
      expect(sha256(bytes)).toBe(expected);
    }
  });
});

describe('sidecar canonical redaction parity and byte-level fixed point', () => {
  it('matches all 112 vectors and plugin JS bytes', async () => {
    const { json } = loadFixture('b1-r12-redaction-b1-rules-1.json');
    const plugin = await import('../../../packages/opencode-plugin/redaction.js');
    expect(B1_REDACTION_POLICY_VERSION).toBe('b1-rules-1');
    expect(json.vectors).toHaveLength(112);
    for (const vector of json.vectors) {
      const options = { injectedLiterals: vector.injectedLiterals ?? [] };
      const sidecarOut = sidecarRedactB1(vector.input, options).text;
      const pluginOut = plugin.redactB1(vector.input, options).text;
      expect(sidecarOut).toBe(vector.output);
      expect(pluginOut).toBe(vector.output);
      expect(Buffer.compare(Buffer.from(sidecarOut, 'utf8'), Buffer.from(pluginOut, 'utf8'))).toBe(0);
      expect(Buffer.compare(
        Buffer.from(sidecarRedactB1(sidecarOut, options).text, 'utf8'),
        Buffer.from(sidecarOut, 'utf8'),
      )).toBe(0);
    }
  });

  it('keeps R12 linear on long CJK and byte-identical with plugin JS', async () => {
    const plugin = await import('../../../packages/opencode-plugin/redaction.js');
    for (const length of [16000, 70000, 230400]) {
      const text = '汉'.repeat(length);
      const started = performance.now();
      const sidecarOut = sidecarRedactB1(text).text;
      const elapsed = performance.now() - started;
      expect(sidecarOut).toBe(text);
      expect(plugin.redactB1(text).text).toBe(text);
      expect(elapsed).toBeLessThan(length >= 200000 ? 4000 : 1500);
    }
    expect(sidecarRedactB1('地址：北京市朝阳区建国路88号').text).toBe('地址：[redacted:address]');
    expect(sidecarRedactB1('地址：北京市朝阳区建国路88号').text).toBe(
      plugin.redactB1('地址：北京市朝阳区建国路88号').text,
    );
  });

  it('keeps adversarial R12 counterexamples linear and byte-identical across plugin/sidecar', async () => {
    const plugin = await import('../../../packages/opencode-plugin/redaction.js');
    for (const length of [16000, 70000, 230400]) {
      const counterexample = `${'汉'.repeat(length)}省${'x'.repeat(25)}市x路1号`;
      const started = performance.now();
      const sidecarResult = sidecarRedactB1(counterexample);
      const elapsed = performance.now() - started;
      expect(sidecarResult.text).toBe(counterexample);
      expect(sidecarResult.rules).toEqual([]);
      expect(elapsed).toBeLessThan(length >= 200000 ? 4000 : 1500);
      const pluginResult = plugin.redactB1(counterexample);
      expect(pluginResult.text).toBe(counterexample);
      expect(Buffer.compare(
        Buffer.from(sidecarResult.text, 'utf8'),
        Buffer.from(pluginResult.text, 'utf8'),
      )).toBe(0);

      for (const tail of [
        `省${'x'.repeat(25)}市x路1号`,
        `省${'x'.repeat(25)}市x街1弄`,
        `省${'x'.repeat(25)}市x大道1号`,
        `省市区县${'x'.repeat(25)}路1号`,
      ]) {
        const multiMarkers = `${'汉'.repeat(length)}${tail}`;
        const multiStarted = performance.now();
        const sidecarMulti = sidecarRedactB1(multiMarkers);
        expect(sidecarMulti.text).toBe(multiMarkers);
        expect(performance.now() - multiStarted).toBeLessThan(length >= 200000 ? 4000 : 1500);
        expect(plugin.redactB1(multiMarkers).text).toBe(multiMarkers);
      }
    }
    // 3000 deterministic random short strings: plugin JS and sidecar TS agree byte-for-byte
    // and match the frozen R12 oracle semantics.
    const oraclePattern = /(?:[\u4e00-\u9fa5]{2,}(?:省|市|区|县)){1,3}[\u4e00-\u9fa5A-Za-z0-9]{1,20}(?:路|街|大道|巷)[\u4e00-\u9fa5A-Za-z0-9]{0,20}(?:号|弄)/g;
    let seed = 0x87654321;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const alphabet = ['省', '市', '区', '县', '路', '街', '大', '道', '巷', '号', '弄', '汉', '京', '朝', '阳', 'a', 'Z', '1', ' ', '😀'];
    for (let index = 0; index < 3000; index += 1) {
      const length = Math.floor(random() * 16);
      let input = '';
      for (let pos = 0; pos < length; pos += 1) input += alphabet[Math.floor(random() * alphabet.length)];
      const expected = input.replace(oraclePattern, '[redacted:address]');
      const sidecarOut = sidecarRedactB1(input).text;
      const pluginOut = plugin.redactB1(input).text;
      expect(sidecarOut).toBe(expected);
      expect(pluginOut).toBe(expected);
      expect(Buffer.compare(Buffer.from(sidecarOut, 'utf8'), Buffer.from(pluginOut, 'utf8'))).toBe(0);
    }
  });

  it('keeps PR-1 redaction helpers deterministic without touching old r8-r11 fixtures', () => {
    expect(sidecarRedactB1('Bearer abc123.').text).toBe('[redacted:bearer].');
    expect(sidecarRedactB1('Basic dXNlcjpwYXNzMQ=').text).toBe('Basic dXNlcjpwYXNzMQ=');
    expect(sidecarRedactB1('Basic YTpi').text).toBe('[redacted:basic]');
    expect(sidecarRedactB1('OPENAI_API_KEY=value123').text).toBe('OPENAI_API_KEY=[redacted:assignment]');
    expect(sidecarRedactB1('oauthClientSecret=value123').text).toBe('oauthClientSecret=[redacted:assignment]');
    expect(sidecarRedactB1('password=abc,def').text).toBe('password=[redacted:assignment]');
    expect(sidecarRedactB1('Bearer tokens.').text).toBe('Bearer tokens.');
    expect(sidecarB1Unchanged('Bearer token-based')).toBe(true);
  });

  function sidecarB1Unchanged(input) {
    return sidecarRedactB1(input).text === input;
  }
});

describe('sidecar normalization nfkc-utf16-v1 fixture', () => {
  it('matches normalized bytes, mappings, spans and quote hashes', () => {
    const { json } = loadFixture('b1-r10-normalization-vectors.json');
    expect(B1_NORMALIZATION_VERSION).toBe(json.normalizationVersion);
    expect(B1_NORMALIZATION_UNICODE_VERSION).toBe(json.unicodeVersion);
    expect(B1_NORMALIZATION_UNICODE_VERSION).toBe('15.1.0');
    for (const vector of json.vectors) {
      const mapped = normalizeB1WithMapping(vector.input);
      expect(mapped.normalized).toBe(vector.normalized);
      expect(mapped.mapping).toHaveLength(mapped.normalized.length);
      expect(mapped.normalizationVersion).toBe('nfkc-utf16-v1');
      expect(mapped.unicodeVersion).toBe('15.1.0');
      expect(mapped.runtimeUnicodeVersion).toBe(process.versions.unicode);
      expect(mapped.runtimeSupported).toBe(normalizeB1RuntimeSupported());
      if (vector.quote) {
        const span = computeQuoteSpan(vector.input, vector.quote);
        expect(span.ok).toBe(true);
        expect(span).toMatchObject({
          spanStart: vector.spanStart,
          spanEnd: vector.spanEnd,
          quoteLength: vector.quoteLength,
          quoteHash: vector.quoteHash,
          normalizationVersion: 'nfkc-utf16-v1',
          unicodeVersion: '15.1.0',
        });
        expect(vector.input.slice(span.spanStart, span.spanEnd)).toBe(vector.quote);
        expect(sha256(Buffer.from(vector.input.slice(span.spanStart, span.spanEnd), 'utf8'))).toBe(vector.quoteHash);
        expect(verifyQuoteSpan(vector.input, span)).toBe(true);
        expect(verifyQuoteSpan(vector.input, { ...span, quoteHash: '0'.repeat(64) })).toBe(false);
        expect(verifyQuoteSpan(vector.input, { ...span, normalizationVersion: 'other' })).toBe(false);
        expect(verifyQuoteSpan(vector.input, { ...span, unicodeVersion: '14.0.0' })).toBe(false);
      }
    }
  });

  it('handles expansion mappings, duplicates, missing quotes, zero-width and CRLF', () => {
    expect(normalizeB1('ＡＢＣ１２３ ﬁ')).toBe('ABC123 fi');
    const span = computeQuoteSpan('ﬁle ＡＢＣ', 'fi');
    expect(span.ok).toBe(true);
    expect(span.quoteHash).toBe(sha256(Buffer.from('ﬁ', 'utf8')));
    expect(computeQuoteSpan('a x b x', 'x')).toMatchObject({ ok: false, reason: 'quote_ambiguous' });
    expect(computeQuoteSpan('hello world', 'missing')).toMatchObject({ ok: false, reason: 'quote_not_found' });
    expect(computeQuoteSpan('abc', '')).toMatchObject({ ok: false, reason: 'quote_empty' });
    expect(normalizeB1('a\uFEFFb\u200Bc\u2060d\u200Ce\u200Df')).toBe('abcd\u200Ce\u200Df');
    expect(normalizeB1('a\r\nb\rc\u0085d\u2028e\u2029f\u00A0\u3000g')).toBe('a b c d e f g');
    const emoji = '😀 I use VS Code';
    const emojiSpan = computeQuoteSpan(emoji, 'VS Code');
    expect(emojiSpan).toMatchObject({ ok: true, spanStart: 9, spanEnd: 16, quoteLength: 7 });
    expect(emoji.slice(emojiSpan.spanStart, emojiSpan.spanEnd)).toBe('VS Code');
    // Full NFKC composition: Hangul Jamo L+V composes into a syllable.
    expect(normalizeB1('\u1100\u1161')).toBe('\uAC00');
    expect(normalizeB1('\u1100\u1161\u11A8')).toBe('\uAC01');
    expect(normalizeB1('ＡＢＣ１２３ ﬁ ﬃ')).toBe('ABC123 fi ffi');
    const hangulSpan = computeQuoteSpan('prefix \u1100\u1161 suffix', '\uAC00');
    expect(hangulSpan.ok).toBe(true);
    expect(hangulSpan.quoteLength).toBe(2);
    expect('prefix \u1100\u1161 suffix'.slice(hangulSpan.spanStart, hangulSpan.spanEnd)).toBe('\u1100\u1161');
  });

  it('fails closed on missing version fields, empty spans and wrong versions', () => {
    const input = 'hello VS Code world';
    const span = computeQuoteSpan(input, 'VS Code');
    expect(span.ok).toBe(true);
    expect(verifyQuoteSpan(input, span)).toBe(true);
    const emptyHash = sha256(Buffer.from('', 'utf8'));
    expect(verifyQuoteSpan(input, {
      spanStart: 0, spanEnd: 0, quoteLength: 0, quoteHash: emptyHash,
      normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0',
    })).toBe(false);
    expect(verifyQuoteSpan(input, {
      spanStart: 5, spanEnd: 5, quoteLength: 0, quoteHash: emptyHash,
      normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0',
    })).toBe(false);
    expect(verifyQuoteSpan(input, {
      spanStart: 6, spanEnd: 6, quoteLength: 0, quoteHash: emptyHash,
      normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0',
    })).toBe(false);
    const { normalizationVersion: _n, ...withoutNorm } = span;
    const { unicodeVersion: _u, ...withoutUnicode } = span;
    expect(verifyQuoteSpan(input, withoutNorm)).toBe(false);
    expect(verifyQuoteSpan(input, withoutUnicode)).toBe(false);
    expect(verifyQuoteSpan(input, { ...span, normalizationVersion: undefined })).toBe(false);
    expect(verifyQuoteSpan(input, { ...span, unicodeVersion: undefined })).toBe(false);
    expect(verifyQuoteSpan(input, { ...span, normalizationVersion: 'other' })).toBe(false);
    expect(verifyQuoteSpan(input, { ...span, unicodeVersion: '17.0.0' })).toBe(false);
    expect(verifyQuoteSpan(input, { ...span, quoteLength: 0 })).toBe(false);
    expect(verifyQuoteSpan(input, { ...span, spanStart: 10, spanEnd: 6, quoteLength: 0 })).toBe(false);
    expect(verifyQuoteSpan(input, { ...span, quoteHash: 'not-a-hash' })).toBe(false);
  });

  it('canonicalizes runtime Unicode versions and detects mismatch (15.1 supported, 17/unknown rejected)', () => {
    expect(normalizeUnicodeVersionString('15.1')).toBe('15.1.0');
    expect(normalizeUnicodeVersionString('15.1.0')).toBe('15.1.0');
    expect(normalizeUnicodeVersionString('17')).toBeNull();
    expect(normalizeUnicodeVersionString('unknown')).toBeNull();
    expect(normalizeUnicodeVersionString('')).toBeNull();
    expect(normalizeUnicodeVersionString(null)).toBeNull();
    expect(normalizeB1RuntimeSupported('15.1')).toBe(true);
    expect(normalizeB1RuntimeSupported('15.1.0')).toBe(true);
    expect(normalizeB1RuntimeSupported('17')).toBe(false);
    expect(normalizeB1RuntimeSupported('17.0.0')).toBe(false);
    expect(normalizeB1RuntimeSupported('15.1.1')).toBe(false);
    expect(normalizeB1RuntimeSupported('unknown')).toBe(false);
    expect(normalizeB1RuntimeSupported()).toBe(normalizeUnicodeVersionString(process.versions.unicode) === '15.1.0');
    // This environment runs Node26/Unicode17.0: mismatch must be reported false.
    expect(normalizeB1RuntimeSupported()).toBe(false);
    const mapped = normalizeB1WithMapping('abc');
    expect(mapped.runtimeSupported).toBe(false);
    expect(mapped.runtimeUnicodeVersion).toBe(process.versions.unicode);
  });
});

describe('sidecar tuple allowlist B1_MODEL_TUPLE_ALLOWLIST_V1 (model candidates only)', () => {
  it('matches frozen slots and positive/negative/multi-slot vectors', () => {
    const { json } = loadFixture('b1-r10-tuple-allowlist-v1.json');
    expect(B1_MODEL_TUPLE_ALLOWLIST_VERSION).toBe(json.version);
    expect(Object.keys(B1_MODEL_TUPLE_SLOTS).sort()).toEqual(Object.keys(json.slots).sort());
    for (const [slot, keywords] of Object.entries(json.slots)) {
      expect([...B1_MODEL_TUPLE_SLOTS[slot]]).toEqual(keywords);
    }
    for (const vector of json.positiveVectors) {
      const result = validateModelTupleCandidate({
        extractor: 'host',
        kind: 'preference',
        content: { entity: 'user', preferenceType: vector.slot, value: vector.object },
        quote: vector.quote,
      });
      expect(result).toEqual({ ok: true, applicable: true, slot: vector.slot });
    }
    for (const vector of json.negativeVectors) {
      const result = validateModelTupleCandidate({
        extractor: 'host',
        kind: 'preference',
        content: { entity: 'user', preferenceType: vector.slot, value: vector.object },
        quote: vector.quote,
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe(vector.expected);
      expect(matchingSlotsForQuote(vector.quote)).not.toContain(vector.slot);
    }
    for (const vector of json.multiSlotVectors) {
      const result = validateModelTupleCandidate({
        extractor: 'local',
        kind: 'preference',
        content: { entity: 'user', preferenceType: vector.declaredSlot, value: vector.object },
        quote: vector.quote,
      });
      expect(result).toMatchObject({ ok: false, applicable: true, reason: 'predicate_ambiguous_multiple_slots' });
      expect(matchingSlotsForQuote(vector.quote).length).toBeGreaterThan(1);
    }
    expect(keywordMatchesQuote('I use VS Code', 'VS Code')).toBe(true);
    expect(keywordMatchesQuote('I am the president', 'IDE')).toBe(false);
    expect(keywordMatchesQuote('regional news', 'region')).toBe(false);
    expect(keywordMatchesQuote('我使用编辑器', '编辑器')).toBe(true);
  });

  it('rejects wrong subject/predicate for all model extractors and skips heuristic/legacy', () => {
    for (const extractor of ['host', 'local', 'api']) {
      expect(validateModelTupleCandidate({
        extractor,
        kind: 'fact',
        content: { subject: 'team', predicate: 'editor', object: 'VS Code' },
        quote: 'I use VS Code',
      })).toMatchObject({ ok: false, reason: 'wrong_subject' });
      expect(validateModelTupleCandidate({
        extractor,
        kind: 'preference',
        content: { entity: 'user', preferenceType: 'not_a_slot', value: 'VS Code' },
        quote: 'I use VS Code',
      })).toMatchObject({ ok: false, reason: 'predicate_not_allowed' });
      expect(validateModelTupleCandidate({
        extractor,
        kind: 'fact',
        content: { subject: 'user', predicate: 'editor', object: 'Emacs' },
        quote: 'I use VS Code',
      })).toMatchObject({ ok: false, reason: 'predicate_quote_mismatch' });
    }
    for (const extractor of ['heuristic', 'legacy']) {
      expect(validateModelTupleCandidate({
        extractor,
        kind: 'preference',
        content: { entity: 'anyone', preferenceType: 'default', value: 'whatever' },
        quote: '随便',
      })).toEqual({ ok: true, applicable: false, reason: 'not_model_candidate' });
    }
    expect(validateModelTupleCandidate({
      extractor: 'host',
      kind: 'fact',
      content: { subject: 'user', predicate: 'editor', object: 'VS Code' },
      quote: 'I use VS Code',
    })).toEqual({ ok: true, applicable: true, slot: 'editor' });
  });
});

describe('sidecar HMAC canonical:v1 fixture', () => {
  it('reproduces canonical bytes, sha256, HMAC and digests including evidenceDigest array layer', () => {
    const { json } = loadFixture('b1-r10-hmac-canonical-vectors.json');
    expect(B1_CANONICAL_VERSION).toBe(json.canonicalVersion);
    expect(json.syntheticTestSecretHex).toMatch(/^[0-9a-f]{64}$/u);
    const canonical = canonicalJsonV1(json.signatureVector.input);
    expect(canonical).toBe(json.signatureVector.canonicalBytes);
    expect(canonicalSha256HexUtf8(canonical)).toBe(json.signatureVector.canonicalSha256);
    const hmac = hmacSha256Hex(Buffer.from(json.syntheticTestSecretHex, 'hex'), canonical);
    expect(hmac).toBe(json.signatureVector.hmacSha256);
    expect(provenanceDigest(json.sampleProvenanceMeta)).toBe(json.sampleCanonicalItem.provenanceDigest);
    const evDigest = evidenceDigest(json.sampleProvenanceMeta.evidence);
    expect(evDigest).toBe('2659428889a57994e2e12e31c468d79ce4875a98b9f64f46e46a6b866c7411cf');
    expect(evDigest).toBe(json.sampleCanonicalItem.evidenceDigest);
    // Single object is NOT the contract evidenceDigest (missing array layer).
    expect(sha256(Buffer.from(canonicalJsonV1(json.sampleEvidenceMeta), 'utf8'))).not.toBe(evDigest);
    expect(sha256(Buffer.from(canonicalJsonV1(json.sampleEvidenceMeta), 'utf8'))).toMatch(/^516371/u);
    expect(topLevelProvenanceDigest([json.sampleCanonicalItem])).toBe(json.signatureVector.input.provenanceDigest);
    expect(topLevelEvidenceDigest([json.sampleCanonicalItem])).toBe(json.signatureVector.input.evidenceDigest);
    expect(detailProvenanceDigest(normalizeDetailProvenance({}))).toBe(
      sha256(Buffer.from(canonicalJsonV1(normalizeDetailProvenance({})), 'utf8')),
    );
  });

  it('fills fixed schema defaults and rejects non-canonical values', () => {
    const minimalItem = normalizeCanonicalItem({ clientItemId: 'ci_1' });
    expect(minimalItem).toEqual({
      clientItemId: 'ci_1',
      domain: '',
      kind: '',
      content: {},
      validFrom: null,
      validTo: null,
      confirmation: 'none',
      tags: [],
      relatedTo: [],
      provenanceDigest: null,
      evidenceDigest: null,
    });
    expect(Object.keys(normalizeCanonicalItem({ clientItemId: 'ci_1' }))).toHaveLength(11);
    const provenance = normalizeProvenanceMeta({});
    expect(Object.keys(provenance).sort()).toEqual([
      'agentName', 'confirmation', 'evidence', 'evidenceStatus', 'evidenceVersion', 'extraction',
      'extractor', 'messageIds', 'model', 'source', 'threadId', 'trustPolicyVersion', 'trustScore',
    ]);
    expect(provenance).toMatchObject({
      source: null,
      extractor: null,
      model: null,
      threadId: null,
      confirmation: 'none',
      evidenceVersion: 1,
      evidence: [],
      evidenceStatus: 'legacy_unverified',
      trustScore: '0.0000',
      trustPolicyVersion: 'b1-trust-v1',
      extraction: {
        batchId: null,
        promptVersion: null,
        schemaVersion: null,
        extractor: null,
        degraded: false,
        fallbackReason: null,
      },
      agentName: null,
      messageIds: [],
    });
    const evidence = normalizeEvidenceMetaArray([{}])[0];
    expect(Object.keys(evidence).sort()).toEqual([
      'at', 'chunkIndex', 'contentHash', 'detailRef', 'messageId', 'normalizationVersion',
      'quoteHash', 'quoteKind', 'quoteLength', 'role', 'sourceChunkId', 'spanEnd', 'spanStart',
      'unicodeVersion', 'verification',
    ]);
    expect(evidence).toMatchObject({
      sourceChunkId: null,
      messageId: null,
      role: null,
      at: null,
      chunkIndex: 0,
      contentHash: null,
      quoteHash: null,
      spanStart: 0,
      spanEnd: 0,
      quoteLength: 0,
      normalizationVersion: 'nfkc-utf16-v1',
      unicodeVersion: '15.1.0',
      detailRef: {
        detailDomain: null,
        detailKind: null,
        threadId: null,
        chunkIndex: 0,
        contentHash: null,
        sourceChunkId: null,
        messageId: null,
        role: null,
      },
      verification: 'unverified',
      quoteKind: 'quote',
    });
    expect(normalizeDetailProvenance({})).toEqual({
      evidenceVersion: 1,
      spans: [],
      evidenceRefs: [],
      sourceChunkId: null,
      messageId: null,
      role: null,
      quoteHash: null,
      normalizationVersion: 'nfkc-utf16-v1',
      unicodeVersion: '15.1.0',
    });
    expect(canonicalJsonV1(-0)).toBe('0');
    expect(canonicalJsonV1({ 'é': 1, z: 2, a: 3, '中': 4 })).toBe('{"a":3,"z":2,"é":1,"中":4}');
    for (const bad of [1.5, NaN, Infinity, -Infinity, 2 ** 53, undefined, () => {}, Symbol('x'), 1n, { a: undefined }, '\uD800']) {
      expect(() => canonicalJsonV1(bad)).toThrow();
    }
    // Sparse arrays must not collapse to [] / [,] and collide with dense arrays.
    const hole1 = new Array(1);
    const hole2 = new Array(2);
    const sparse = [];
    sparse[0] = 1;
    sparse[2] = 3;
    expect(canonicalJsonV1([])).toBe('[]');
    expect(() => canonicalJsonV1(hole1)).toThrow(/sparse/u);
    expect(() => canonicalJsonV1(hole2)).toThrow(/sparse/u);
    expect(() => canonicalJsonV1(sparse)).toThrow(/sparse/u);
    expect(() => canonicalJsonV1(Array.from({ length: 1 }, () => undefined))).toThrow(/undefined/u);
  });
});

describe('PR-1 release gate and sidecar /version declaration', () => {
  it('keeps B1_CAPABILITY_RELEASE_GATE=false and declares no B1 contract', () => {
    expect(B1_CAPABILITY_RELEASE_GATE).toBe(false);
    expect(sidecarDeclaresB1Contract()).toBe(false);
    const caps = sidecarB1VersionCapabilities();
    expect(caps).toEqual({});
    expect(caps).not.toHaveProperty('extractionContractVersions');
    expect(caps).not.toHaveProperty('extractionSafeCompat');
    expect(caps).not.toHaveProperty('evidenceSchemaVersion');
    expect(caps).not.toHaveProperty('provenanceAuthorityVersion');
  });

  it('serves /memory-runtime/v1/version without B1 contract fields (isolated temp config)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mebular-b1-sidecar-version-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const config = defaultSidecarConfig();
    config.http.port = 0;
    const server = new SidecarServer({ config, hostToken: 'host-token' });
    await server.listen();
    cleanups.push(() => server.close());
    const response = await fetch(`${server.url}/version`, {
      headers: { authorization: 'Bearer host-token' },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    const capabilities = body.data.capabilities;
    expect(capabilities).not.toHaveProperty('b1ReleaseGate');
    expect(capabilities).not.toHaveProperty('extractionContractVersions');
    expect(capabilities).not.toHaveProperty('extractionSafeCompat');
    expect(capabilities).not.toHaveProperty('evidenceSchemaVersion');
    expect(capabilities).not.toHaveProperty('redactionPolicyVersions');
    expect(capabilities).not.toHaveProperty('provenanceAuthorityVersion');
    expect(body.data.model?.configured ?? body.data.model?.source ?? 'heuristic').toBe('heuristic');
  });
});
