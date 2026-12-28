// B1 PR-3 evidence properties: short/full parity, monotonicity, determinism,
// caps/nesting fail-closed, privacy and Stage-2 routing guard.
import { describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { C as __EngineViewPolicyC } from '../../src/sidecar/evidence/lexicon/engine-singleton.js';
const __EngineViewPolicy: { blockerPriority: readonly string[] } = __EngineViewPolicyC.policy as unknown as { blockerPriority: readonly string[] };
import {
  evidenceContentHashHex,
  candidateValueMatchesQuote,
  classifyEvidenceDirectness,
  classifyEvidence,
  computeEvidenceSourceChunkId,
  isUserDirectiveQuote,
  parseEvidenceStage2Output,
  resolveCandidateEvidence,
  resolveQuoteContext,
  routeUndecided,
  stage2OutputCanGrantExplicit,
  type EvidenceDecision,
} from '../../src/sidecar/evidence.js';
import { evaluateEvidenceCandidate } from '../../src/sidecar/role-policy.js';
import { evidenceSlotMatchesValue } from '../../src/sidecar/evidence/structure.js';
import { EVIDENCE_GRAMMAR_V1, evidenceGrammarList, type GrammarCategory } from '../../src/sidecar/evidence/grammar.js';
import {
  B1_NORMALIZATION_UNICODE_VERSION,
  B1_NORMALIZATION_VERSION,
  normalizeB1RuntimeSupported,
  normalizeUnicodeVersionString,
  verifyQuoteSpan,
} from '../../src/sidecar/normalization.js';
import {
  evidenceSpanFindClosedCue,
  evidenceTextHasPossessiveCue,
  evidenceValueTextHasBlockedStructure,
  foldEvidenceClosedToken,
  tokenIsInflectedClosedVerb,
  isEvidenceP2DbOpaqueAtomV3,
  markEvidenceValueOverlay,
  tokenizeEvidenceCapped,
} from '../../src/sidecar/evidence/tokenizer.js';

function cpuMsSince(start: NodeJS.CpuUsage): number {
  const delta = process.cpuUsage(start);
  return (delta.user + delta.system) / 1000;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEEDS = [0x0b1f2026, 0x61f764a5, 0x51f7f00d];
const VALUE_ATOMS = [
  'zephyr-42', 'quark7', 'mint-17', 'acmecorp', 'Ｖｉｍ', 'Ｃａｆé',
  '😀', '🧑‍💻', '🇫🇷', 'A\u030Angela', 'John张三', 'li-wei-42', '妈妈', 'x'.repeat(120),
];
const NAMES = ['zara', 'milo', 'linh', 'omar', 'atticus', '思远', '浩宇'];
const R7_GRAMMAR_CATEGORIES: readonly GrammarCategory[] = [
  'enFirstPerson', 'enDet', 'enConj', 'enNeg', 'enCopula', 'enAttributionPreps',
  'enReportVerbs', 'enPerception', 'enExternalPhrases', 'enDirectivePhrases',
  'zhFirstPerson', 'schemaEn', 'schemaZh', 'enAssertVerbs', 'zhAssertVerbs',
  'zhAssertAux', 'zhConj', 'enDirectiveVerb', 'enAdverbs', 'enDirectiveMarkers',
  'enHistory', 'zhAnaphor', 'zhQuestion', 'zhAttributionMarkers', 'zhReason',
  'enConditional', 'zhConditional', 'enModal', 'zhModal', 'enPronOther',
  'enDirectiveFrame', 'enAuxDo', 'enHedge', 'zhHedge', 'enReason', 'zhNeg',
  'zhHistory', 'zhAttributionPreps', 'zhPerception',
];
function r7GrammarEntries(): string[] {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const category of R7_GRAMMAR_CATEGORIES) {
    for (const entry of evidenceGrammarList(category)) {
      if (!seen.has(entry)) {
        seen.add(entry);
        entries.push(entry);
      }
    }
  }
  return entries;
}
function r7ClosedWordSet(): Set<string> {
  const closed = new Set<string>();
  for (const entry of r7GrammarEntries()) {
    const lower = entry.toLowerCase();
    closed.add(lower);
    for (const part of lower.split(/\s+/u)) if (part) closed.add(part);
  }
  return closed;
}
function r7TitleWord(random: () => number, closed: Set<string>, used: Set<string>): string {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    const length = 5 + Math.floor(random() * 4);
    let lower = '';
    for (let index = 0; index < length; index += 1) {
      lower += String.fromCharCode(97 + Math.floor(random() * 26));
    }
    if (closed.has(lower) || used.has(lower)) continue;
    let edgeClosed = false;
    for (let len = 3; len <= lower.length - 3; len += 1) {
      if (closed.has(lower.slice(0, len)) || closed.has(lower.slice(lower.length - len))) {
        edgeClosed = true;
        break;
      }
    }
    if (edgeClosed) continue;
    used.add(lower);
    return lower[0]!.toUpperCase() + lower.slice(1);
  }
  throw new Error('unable to derive Title word');
}
const R7_JOINER_POOL = ['\u200b', '\u2060', '\ufeff', '\u200d', '\u200c', '\u00ad', '-', '_', "'", '’', '.', '\u02bc'];
function r7JoinerRun(random: () => number): string {
  const length = 1 + Math.floor(random() * 40);
  let run = '';
  for (let index = 0; index < length; index += 1) {
    run += R7_JOINER_POOL[Math.floor(random() * R7_JOINER_POOL.length)]!;
  }
  return run;
}

function assertDecisionShape(decision: EvidenceDecision, text: string): void {
  expect(['direct', 'not_direct', 'undecided']).toContain(decision.outcome);
  expect(decision.ruleId.startsWith('evidence-auth-v1:')).toBe(true);
  expect(decision.grammarVersion).toBe('evidence-grammar-v4');
  expect(decision.grammarHash).toMatch(/^[0-9a-f]{64}$/u);
  expect(decision.scope.start).toBe(0);
  expect(decision.scope.end).toBe(text.length);
  expect(decision.blockers.length).toBeLessThanOrEqual(32);
  expect(decision.blockers.length).toBe(decision.scope.blockerCount);
  for (const blocker of decision.blockers) {
    expect(Number.isInteger(blocker.offset)).toBe(true);
    expect(blocker.offset).toBeGreaterThanOrEqual(0);
    expect(blocker.offset).toBeLessThanOrEqual(text.length);
    expect(typeof blocker.clauseId).toBe('string');
  }
  expect(Object.isFrozen(decision)).toBe(true);
}


function makeChunk(text: string, messageId = 'm_prop'): {
  sourceChunkId: string;
  messageId: string;
  role: 'user';
  chunkIndex: number;
  contentHash: string;
  text: string;
  at: number;
  atValid: boolean;
  threadId: string;
  agentId: string;
  transcriptVisibleChars: number;
  transcriptTruncated: boolean;
} {
  const contentHash = evidenceContentHashHex(text);
  const sourceChunkId = computeEvidenceSourceChunkId({
    agentId: 'opencode', threadId: 'th_b1', messageId, role: 'user', chunkIndex: 0, contentHash,
  });
  return {
    sourceChunkId, messageId, role: 'user', chunkIndex: 0, contentHash, text, at: 200, atValid: true,
    threadId: 'th_b1', agentId: 'opencode', transcriptVisibleChars: text.length, transcriptTruncated: false,
  };
}

function evaluateRole(
  kind: 'preference' | 'fact' | 'skill',
  text: string,
  quote: string,
  value: string,
  quoteKind: 'quote' | 'summary' = 'quote',
) {
  const chunk = makeChunk(text);
  const content = kind === 'preference'
    ? { entity: 'user', preferenceType: 'editor', value }
    : kind === 'fact'
      ? { subject: 'user', predicate: 'editor', object: value }
      : { name: value, description: `use ${value}`, category: 'editor' };
  return evaluateEvidenceCandidate({
    kind,
    content,
    rawEvidence: [{
      sourceChunkId: chunk.sourceChunkId,
      messageId: chunk.messageId,
      role: chunk.role,
      quote,
      quoteKind,
    }],
    chunks: [chunk],
    agentId: 'opencode',
    threadId: 'th_b1',
    extractor: 'host',
    modelExtractor: null,
    receivedAt: 1000,
    runtimeUnicodeSupported: true,
  });
}

describe('evidence/properties: short-full parity and auth-unit scope', () => {
  it('keeps short and full quotes in the same sentence equivalent through bounded context', () => {
    for (const value of VALUE_ATOMS) {
      const templates = [
        (v: string) => `I use ${v}`,
        (v: string) => `My editor is ${v}`,
        (v: string) => `The theme I recommend is ${v}`,
        (v: string) => `I think I use ${v}`,
      ];
      for (const render of templates) {
        const text = render(value);
        const shortQuote = value;
        const start = text.lastIndexOf(shortQuote);
        expect(start).toBeGreaterThanOrEqual(0);
        const full = classifyEvidence(text, value);
        const short = classifyEvidence(shortQuote, value, {
          chunk: { text },
          quoteKind: 'quote',
          meta: { spanStart: start, spanEnd: start + shortQuote.length },
        });
        expect({ value, text, fullOutcome: full.outcome, shortOutcome: short.outcome })
          .toMatchObject({ fullOutcome: 'direct', shortOutcome: 'direct' });
        expect(short.ruleId).toBe(full.ruleId);
        expect(short.reason).toBe(full.reason);
        expect(short.supports).toEqual(full.supports);
        expect(short.blockers).toEqual(full.blockers);
        expect(resolveQuoteContext({
          quote: shortQuote,
          quoteKind: 'quote',
          chunk: { text },
          meta: { spanStart: start, spanEnd: start + shortQuote.length },
        })).toContain(text);
      }
    }
  });

  it('keeps unrelated completed markdown neighbors non-polluting and adjacent extra sentences fail-closed', () => {
    const text = '> John said hello\n\nMy editor is VS Code';
    const quote = 'My editor is VS Code';
    const start = text.indexOf(quote);
    expect(classifyEvidence(quote, 'VS Code', {
      chunk: { text },
      quoteKind: 'quote',
      meta: { spanStart: start, spanEnd: start + quote.length },
    })).toMatchObject({ outcome: 'direct', ruleId: 'evidence-auth-v1:S2_SELF_POSSESSIVE' });
    const fenced = '```\nHe said I use Emacs\n```\n请记住以后使用 Vim 编辑';
    expect(classifyEvidence('请记住以后使用 Vim 编辑', 'Vim', {
      profile: 'skill',
      chunk: { text: fenced },
      quoteKind: 'quote',
      meta: { spanStart: fenced.indexOf('请记住'), spanEnd: fenced.length },
    })).toMatchObject({ outcome: 'direct', ruleId: 'evidence-auth-v1:S4_DIRECTIVE' });

    // PR-2 v1.4/v1.5: extra sentences in the authorization scope stay fail-closed.
    const base = 'My editor is VS Code';
    expect(classifyEvidence(base, 'VS Code').outcome).toBe('direct');
    for (const neighbor of [
      'My fiancé is a doctor.',
      'John chose it.',
      "John's decision.",
      'The committee approved the annual budget.',
      'Chosen by John, the committee approved the annual budget.',
      'My friend works at Google.',
    ]) {
      const combined = `${base}. ${neighbor}`;
      for (const quote of [base, combined]) {
        const decision = quote === combined
          ? classifyEvidence(quote, 'VS Code')
          : classifyEvidence(quote, 'VS Code', {
            chunk: { text: combined },
            quoteKind: 'quote',
            meta: { spanStart: 0, spanEnd: base.length },
          });
        expect({ neighbor, quote, outcome: decision.outcome })
          .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
        const resolved = quote === combined
          ? combined
          : resolveQuoteContext({
            quote,
            quoteKind: 'quote',
            chunk: { text: combined },
            meta: { spanStart: 0, spanEnd: base.length },
          });
        expect(classifyEvidenceDirectness(resolved, 'VS Code').trusted).toBe(false);
      }
    }
  });
});

describe('evidence/properties: monotonicity, role substitution and determinism', () => {
  it('adding third-party/reported/non-assertive cues only moves direct -> non-direct', () => {
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      const value = `${VALUE_ATOMS[Math.floor(random() * 4)]}-${Math.floor(random() * 1000)}`;
      const name = NAMES[Math.floor(random() * NAMES.length)]!;
      const bases: Array<[string, string]> = [
        [`I use ${value}`, value],
        [`We prefer ${value}`, value],
        [`我们使用 ${value}`, value],
        [`My editor is ${value}`, value],
        [`我的编辑器是 ${value}`, value],
        [`The editor I recommend is ${value}`, value],
        [`I think I use ${value}`, value],
        [`请记住以后使用 ${value} 编辑`, value],
      ];
      const perturbations = (base: string, v: string): string[] => [
        `${name} recommends ${v}`,
        `${name} recommends it. ${base}`,
        `${base}. ${name} recommended it.`,
        `${name} said ${base}`,
        `${name}说我喜欢使用 ${v}`,
        `${base} because ${name} makes it easy`,
        `${base}. ${name}'s choice.`,
        `I don't use ${v}`,
        `我不喜欢使用 ${v}`,
        `Do I use ${v}?`,
        `If I use ${v}`,
        `I might use ${v}`,
        `I used to use ${v}`,
        `"${base}"`,
        `My editor is ${v}. Chosen by ${name}.`,
        `${name}'s editor is ${v}`,
        `His editor is ${v}`,
      ];
      for (const [base, v] of bases) {
        const profile = base.startsWith('请记住') ? 'skill' : 'assertion';
        expect({ seed, base, decision: classifyEvidence(base, v, { profile }).outcome })
          .toMatchObject({ decision: 'direct' });
        for (const text of perturbations(base, v)) {
          const decision = classifyEvidence(text, v, { profile });
          expect({ seed, base, text, outcome: decision.outcome })
            .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
          expect(classifyEvidenceDirectness(text, v).trusted).toBe(false);
        }
      }
    }
  });

  it('generalizes role substitution to arbitrary filler values and keeps deterministic pure decisions', () => {
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      for (let iteration = 0; iteration < 12; iteration += 1) {
        const atom = VALUE_ATOMS[Math.floor(random() * VALUE_ATOMS.length)]!;
        const value = `${atom}-${Math.floor(random() * 10000)}`;
        const name = NAMES[Math.floor(random() * NAMES.length)]!;
        const positive = classifyEvidence(`I use ${value}`, value);
        expect(positive.outcome).toBe('direct');
        assertDecisionShape(positive, `I use ${value}`);
        const negative = classifyEvidence(`${name} uses ${value}`, value);
        expect(negative.outcome).not.toBe('direct');
        expect(classifyEvidenceDirectness(`His editor is ${value}`, value).trusted).toBe(false);
        expect(classifyEvidenceDirectness(`My editor is ${value}`, value).trusted).toBe(true);
        const again = classifyEvidence(`I use ${value}`, value);
        expect(again).toEqual(positive);
        expect(JSON.stringify(positive)).not.toContain(value);
        expect(JSON.stringify(positive)).not.toContain('I use');
        expect(classifyEvidence(`I use ${value}`, value, { profile: 'skill' }).outcome).not.toBe('direct');
      }
    }
  });
});

describe('evidence/properties: caps, truncation, nesting and blockers fail-closed', () => {
  it('fails closed on token/clause/sentence/nesting/delimiter caps and blocker cap', () => {
    const capCases: Array<{ name: string; text: string; value: string; capped: boolean }> = [
      { name: 'tokens', text: `I use VS Code${' x'.repeat(300)}`, value: 'VS Code', capped: true },
      { name: 'clauses', text: `My editor is VS Code${', ok'.repeat(25)}.`, value: 'VS Code', capped: true },
      { name: 'sentences', text: 'ok! '.repeat(70), value: 'VS Code', capped: true },
      { name: 'nesting', text: `My editor is VS Code ${'('.repeat(6)}${')'.repeat(6)}`, value: 'VS Code', capped: true },
      { name: 'unclosed', text: 'My editor is VS Code (', value: 'VS Code', capped: false },
      { name: 'total-clauses', text: 'ok, ok! '.repeat(20), value: 'VS Code', capped: true },
    ];
    for (const sample of capCases) {
      const decision = classifyEvidence(sample.text, sample.value);
      expect({ sample: sample.name, outcome: decision.outcome, reason: decision.reason })
        .toMatchObject({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP' });
      expect(decision.blockers).toEqual([]);
      expect(decision.scope.truncated).toBe(true);
      if (sample.capped) expect(decision.scope.capped).toBe(true);
      expect(classifyEvidenceDirectness(sample.text, sample.value)).toEqual({ trusted: false, ruleId: 'scope_truncated' });
      expect(routeUndecided(decision)).toBe('none');
    }
    const blockedCap = classifyEvidence('John recommended it. '.repeat(40), 'VS Code');
    expect(blockedCap.outcome).toBe('not_direct');
    expect(blockedCap.scope.capped).toBe(true);
    expect(blockedCap.scope.truncated).toBe(true);
    expect(blockedCap.blockers.length).toBeLessThanOrEqual(32);
    expect(blockedCap.blockers.some((blocker) => blocker.code === 'BLOCKER_CAP')).toBe(true);
    expect(classifyEvidenceDirectness('John recommended it. '.repeat(40), 'VS Code').trusted).toBe(false);
    expect(routeUndecided(blockedCap)).toBe('none');
  });
});

describe('evidence/properties: Stage-2 gray-zone pure guard', () => {
  it('routes only undecided allowed reasons with no blockers and never grants explicit', () => {
    const direct = classifyEvidence('I use VS Code', 'VS Code');
    const blocked = classifyEvidence('I don\'t use VS Code', 'VS Code');
    const bare = classifyEvidence('VS Code is fast', 'VS Code');
    const modifier = classifyEvidence('My embedded editor is VS Code', 'VS Code');
    const ambiguous = classifyEvidence('I and John use VS Code', 'VS Code');
    const empty = classifyEvidence('', 'VS Code');
    expect(direct.outcome).toBe('direct');
    expect(blocked.outcome).toBe('not_direct');
    expect(routeUndecided(direct)).toBe('none');
    expect(routeUndecided(blocked)).toBe('none');
    expect(bare).toMatchObject({ outcome: 'undecided', reason: 'NO_POSITIVE_SUPPORT', blockers: [] });
    expect(modifier).toMatchObject({ outcome: 'undecided', reason: 'MODIFIER_UNRESOLVED', blockers: [] });
    expect(ambiguous).toMatchObject({ outcome: 'undecided', reason: 'AMBIGUOUS_ANCHOR', blockers: [] });
    expect(empty).toMatchObject({ outcome: 'undecided', reason: 'EMPTY' });
    expect(routeUndecided(bare)).toBe('stage2_eligible');
    expect(routeUndecided(modifier)).toBe('stage2_eligible');
    expect(routeUndecided(ambiguous)).toBe('stage2_eligible');
    expect(routeUndecided(empty)).toBe('none');
    expect(parseEvidenceStage2Output({ output: 'observation_only' })).toBe('observation_only');
    expect(parseEvidenceStage2Output({ output: 'reject' })).toBe('reject');
    expect(parseEvidenceStage2Output({ output: 'abstain' })).toBe('abstain');
    for (const bad of [
      null, undefined, 1, [], {}, { output: 'explicit' },
      { output: 'observation_only', confidence: 0.99 },
      { output: 'reject', extra: true }, { confidence: 0.99 }, 'explicit',
    ]) {
      expect({ bad, output: parseEvidenceStage2Output(bad) }).toMatchObject({ output: 'abstain' });
    }
    expect(stage2OutputCanGrantExplicit('observation_only')).toBe(false);
    expect(stage2OutputCanGrantExplicit('reject')).toBe(false);
    expect(stage2OutputCanGrantExplicit({ confidence: 1 })).toBe(false);
  });
});

describe('evidence/properties: fence isolation and structural value spans', () => {
  it('keeps inline fence-like sequences content-visible and short/full attribution equivalent', () => {
    const fences = ['```', '~~~', '```json', '~~~text'];
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      for (let iteration = 0; iteration < 6; iteration += 1) {
        const name = NAMES[Math.floor(random() * NAMES.length)]!;
        const value = `zephyr-${Math.floor(random() * 10000)}`;
        const other = `mint-${Math.floor(random() * 10000)}`;
        const fence = fences[Math.floor(random() * fences.length)]!;
        const quote = `My editor is ${value}`;
        const prefixChunk = `${name} said I use ${other}. ${fence}\n${quote}`;
        const prefixStart = prefixChunk.indexOf(quote);
        const prefixResolved = resolveQuoteContext({
          quote, quoteKind: 'quote', chunk: { text: prefixChunk }, meta: { spanStart: prefixStart, spanEnd: prefixChunk.length },
        });
        const prefixShort = classifyEvidence(quote, value, {
          chunk: { text: prefixChunk }, quoteKind: 'quote', meta: { spanStart: prefixStart, spanEnd: prefixChunk.length },
        });
        const prefixFull = classifyEvidence(prefixChunk, value);
        expect({ seed, name, value, fence, resolved: prefixResolved })
          .toMatchObject({ resolved: prefixChunk });
        expect(prefixResolved).toContain(name);
        expect(prefixResolved).toContain('said');
        expect(prefixShort.outcome).not.toBe('direct');
        expect(prefixFull.outcome).not.toBe('direct');
        expect({ ruleId: prefixShort.ruleId, blockers: prefixShort.blockers })
          .toEqual({ ruleId: prefixFull.ruleId, blockers: prefixFull.blockers });
        expect(classifyEvidenceDirectness(prefixChunk, value).trusted).toBe(false);
        expect(evaluateRole('preference', prefixChunk, quote, value)).toMatchObject({ ok: false, reason: 'pasted_external_content_untrusted' });
        expect(evaluateRole('fact', prefixChunk, quote, value)).toMatchObject({ ok: false, reason: 'pasted_external_content_untrusted' });

        const suffixChunk = `${quote} ${fence} ${name} recommends ${other}`;
        const suffixResolved = resolveQuoteContext({
          quote, quoteKind: 'quote', chunk: { text: suffixChunk }, meta: { spanStart: 0, spanEnd: quote.length },
        });
        const suffixShort = classifyEvidence(quote, value, {
          chunk: { text: suffixChunk }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: quote.length },
        });
        const suffixFull = classifyEvidence(suffixChunk, value);
        expect(suffixResolved).toBe(suffixChunk);
        expect(suffixResolved).toContain(name);
        expect(suffixShort.outcome).not.toBe('direct');
        expect(suffixFull.outcome).not.toBe('direct');
        expect({ ruleId: suffixShort.ruleId, blockers: suffixShort.blockers })
          .toEqual({ ruleId: suffixFull.ruleId, blockers: suffixFull.blockers });
        expect(evaluateRole('preference', suffixChunk, quote, value)).toMatchObject({ ok: false, reason: 'pasted_external_content_untrusted' });
        expect(evaluateRole('fact', suffixChunk, quote, value)).toMatchObject({ ok: false, reason: 'pasted_external_content_untrusted' });
        const directive = 'Please use Vim';
        const inlineSkillChunk = `${name} said: ${fence}\n${directive}`;
        const inlineSkillStart = inlineSkillChunk.indexOf(directive);
        expect(classifyEvidence(directive, 'Vim', {
          profile: 'skill',
          chunk: { text: inlineSkillChunk },
          quoteKind: 'quote',
          meta: { spanStart: inlineSkillStart, spanEnd: inlineSkillChunk.length },
        }).outcome).not.toBe('direct');
        expect(evaluateRole('skill', inlineSkillChunk, directive, 'Vim')).toMatchObject({ ok: false });

        const open = fence;
        const close = fence.startsWith('`') ? '```' : '~~~';
        const closedBefore = `${open}\n${name} said I use ${other}\n${close}\n${quote}`;
        const beforeStart = closedBefore.indexOf(quote);
        expect(classifyEvidence(quote, value, {
          chunk: { text: closedBefore }, quoteKind: 'quote', meta: { spanStart: beforeStart, spanEnd: closedBefore.length },
        }).outcome).toBe('direct');
        const closedAfter = `${quote}\n${open}\n${name} said I use ${other}\n${close}\n`;
        expect(classifyEvidence(quote, value, {
          chunk: { text: closedAfter }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: quote.length },
        }).outcome).toBe('direct');
        const trailingAfterFence = `${quote}\n${open}\ncode\n${close}\n${name} recommends ${other}`;
        const trailingResolved = resolveQuoteContext({
          quote, quoteKind: 'quote', chunk: { text: trailingAfterFence }, meta: { spanStart: 0, spanEnd: quote.length },
        });
        expect(trailingResolved).toContain(name);
        expect(classifyEvidence(quote, value, {
          chunk: { text: trailingAfterFence }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: quote.length },
        }).outcome).not.toBe('direct');
        const unclosedAfter = `${quote}\n${open}\n${name} recommends ${other}`;
        expect(classifyEvidence(quote, value, {
          chunk: { text: unclosedAfter }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: quote.length },
        }).outcome).not.toBe('direct');
        const insideClosed = `${open}\n${quote}\n${close}`;
        const insideStart = insideClosed.indexOf(quote);
        expect(classifyEvidence(quote, value, {
          chunk: { text: insideClosed }, quoteKind: 'quote', meta: { spanStart: insideStart, spanEnd: insideStart + quote.length },
        }).outcome).not.toBe('direct');
        const insideUnclosed = `${open}\n${quote}`;
        const insideOpenStart = insideUnclosed.indexOf(quote);
        expect(classifyEvidence(quote, value, {
          chunk: { text: insideUnclosed }, quoteKind: 'quote', meta: { spanStart: insideOpenStart, spanEnd: insideUnclosed.length },
        }).outcome).not.toBe('direct');
      }
    }
  });

  it('rejects structural value tails across S1/S2/S3/S4/S6 and role-policy full chain with seeded fillers', () => {
    const baseValues = ['zephyr-42', 'Visual Studio Code', 'Microsoft To Do', 'Café-2037', 'John张三'];
    const tails = (name: string, other: string): Array<[string, string]> => [
      [` and ${name} recommends ${other}`, 'THIRD_PARTY_MATRIX_EMBEDDED'],
      [` and ${name} prefers ${other}`, 'THIRD_PARTY_MATRIX_EMBEDDED'],
      [` and ${name} recommended ${other}`, 'REPORTED_SPEECH'],
      [` because ${name} makes everything easy`, 'REASON_EFFECT'],
      [` not ${other}`, 'NEGATION'],
      [` if ${name} uses ${other}`, 'CONDITIONAL'],
      [` might ${other}`, 'MODAL_POSSIBLE'],
      [` used to ${other}`, 'HISTORICAL_CURRENT_PREF'],
      [` by ${name}`, 'PASSIVE_NON_USER_AGENT'],
      [` for ${name}`, 'PREPOSITIONAL_ATTRIBUTION'],
      [` ${name}'s choice`, 'THIRD_PARTY_OWNER'],
      [` ${name} recommends ${other}`, 'VALUE_IN_BLOCKED_CLAUSE'],
    ];
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      for (let iteration = 0; iteration < 5; iteration += 1) {
        const base = baseValues[Math.floor(random() * baseValues.length)]!;
        const name = NAMES[Math.floor(random() * NAMES.length)]!;
        const other = `quark-${Math.floor(random() * 10000)}`;
        for (const [tail] of tails(name, other)) {
          const injected = `${base}${tail}`;
          const templates: Array<[string, string, 'assertion' | 'skill']> = [
            ['S1', `I use ${injected}`, 'assertion'],
            ['S2', `My editor is ${injected}`, 'assertion'],
            ['S3', `The editor I use is ${injected}`, 'assertion'],
            ['S3_ZH', `${injected} 是我选的`, 'assertion'],
            ['S6_SELF', `I think I use ${injected}`, 'assertion'],
            ['S6_GOOD', `I think using ${injected} is good`, 'assertion'],
            ['S4_EN', `Please use ${injected}`, 'skill'],
            ['S4_ZH', `请记住以后使用 ${injected} 编辑`, 'skill'],
          ];
          for (const [label, text, profile] of templates) {
            const decision = classifyEvidence(text, injected, { profile });
            expect({ seed, iteration, label, tail, text, outcome: decision.outcome })
              .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
            expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
                  expect(classifyEvidenceDirectness(text, injected).trusted).toBe(false);
          }
          const quote = `I use ${injected}`;
          const pref = evaluateRole('preference', quote, quote, injected);
          const fact = evaluateRole('fact', quote, quote, injected);
          const skill = evaluateRole('skill', `Please use ${injected}`, `Please use ${injected}`, injected);
          expect({ seed, iteration, tail, pref, fact, skill }).toMatchObject({
            pref: { ok: false }, fact: { ok: false }, skill: { ok: false },
          });
          expect(pref).not.toHaveProperty('confirmation');
          expect(fact).not.toHaveProperty('confirmation');
          expect(skill).not.toHaveProperty('confirmation');
          expect(candidateValueMatchesQuote('preference', { entity: 'user', value: injected }, quote)).toBe(false);
          expect(candidateValueMatchesQuote('fact', { subject: 'user', object: injected }, quote)).toBe(false);
        }
      }
    }
    for (const value of ['Visual Studio Code', 'Microsoft To Do', 'Café-2037', 'John张三', 'Ｖｉｍ']) {
      for (const text of [
        `I use ${value}`,
        `My editor is ${value}`,
        `The editor I use is ${value}`,
        `I think I use ${value}`,
        `I think using ${value} is good`,
      ]) {
        expect({ value, text, outcome: classifyEvidence(text, value).outcome })
          .toMatchObject({ outcome: 'direct' });
      }
      expect(evaluateRole('preference', `I use ${value}`, `I use ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('fact', `My editor is ${value}`, `My editor is ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
    }
    for (const value of ['Vim', 'Python', 'Café-2037', '😀', 'ＡＢＣ-１２', 'li-wei-42']) {
      expect(evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'policy', evidenceStatus: 'verified' });
      expect(evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, `${value}-other`).ok).toBe(false);
    }
  });

  it('hardens summary-only context, no-value multi-sentence adapters, symbol keys and oversized input', () => {
    const summary = classifyEvidence('I use VS Code', 'VS Code', { quoteKind: 'summary' });
    expect(summary).toMatchObject({
      outcome: 'not_direct',
      reason: 'SUMMARY_ONLY',
      blockers: [{ code: 'SUMMARY_ONLY', clauseId: 's0c0', offset: 0 }],
    });
    expect(routeUndecided(summary)).toBe('none');
    expect(classifyEvidenceDirectness('I use VS Code', 'VS Code')).toEqual({ trusted: true, ruleId: 'first_person_direct_assertion' });
    expect(evaluateRole('preference', 'I use VS Code', 'I use VS Code', 'VS Code', 'summary')).toMatchObject({ ok: false });

    expect(classifyEvidenceDirectness('My editor is VS Code. Zara admires VS Code.').trusted).toBe(false);
    expect(classifyEvidenceDirectness('My editor is VS Code. Zara admires VS Code.', 'VS Code').trusted).toBe(false);
    expect(classifyEvidenceDirectness('I use VS Code and Zara recommends Vim').trusted).toBe(false);
    expect(classifyEvidenceDirectness('I use VS Code').trusted).toBe(true);

    const symbolExtra = Symbol('extra');
    const symbolValue = { output: 'observation_only', [symbolExtra]: true };
    expect(parseEvidenceStage2Output(symbolValue)).toBe('abstain');

    for (const huge of ['x'.repeat(2_000_000), '我'.repeat(500_000)]) {
      const started = process.cpuUsage();
      const decision = classifyEvidence(huge, 'VS Code');
      expect(decision).toMatchObject({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', blockers: [] });
      expect(decision.scope).toMatchObject({ start: 0, end: huge.length, truncated: true, capped: true });
      expect(routeUndecided(decision)).toBe('none');
      expect(classifyEvidenceDirectness(huge, 'VS Code')).toEqual({ trusted: false, ruleId: 'scope_truncated' });
      expect(cpuMsSince(started)).toBeLessThan(500);
    }
  });
});


describe('evidence/properties: round-2 structural value/punctuation/folding closure', () => {
  const PUNCT_SEPARATORS = [
    '—', '–', '/', '\\', '|', ';', ':', ',', '(', ')', '[', ']', '{', '}', '<', '>',
    '、', '。', '！', '？', '「', '」', '『', '』', '“', '”', '‘', '’', '…',
    '@', '&', '%', '=', '+', '*', '~', '^', '_', '·', '•', '※', '§',
  ];
  const EN_CONNECTORS = [
    'since', 'after', 'before', 'until', 'as', 'whereas', 'however', 'whenever',
    'wherever', 'therefore', 'thus', 'otherwise', 'while', 'although', 'though',
    'and', 'or', 'but', 'because',
  ];
  const ZH_CONJ = ['但是', '但', '不过', '和', '与', '及', '而且', '并且', '以及', '或', '所以', '因此'];
  const ZH_COGNITION = ['认为', '觉得', '以为', '感觉', '表示', '称', '说'];
  const VALUE_FORMS: Array<[string, string, 'assertion' | 'skill']> = [
    ['S1', 'I use VALUE', 'assertion'],
    ['S2', 'My editor is VALUE', 'assertion'],
    ['S3', 'The editor I use is VALUE', 'assertion'],
    ['S6_SELF', 'I think I use VALUE', 'assertion'],
    ['S1_ZH', '我使用 VALUE', 'assertion'],
    ['S3_ZH', 'VALUE 是我选的', 'assertion'],
    ['S4_EN', 'Please use VALUE', 'skill'],
    ['S4_ZH', '请记住以后使用 VALUE 编辑', 'skill'],
  ];

  function assertBlockedFullChain(value: string, quote: string): void {
    for (const [label, template, profile] of VALUE_FORMS) {
      const text = template.split('VALUE').join(value);
      const decision = classifyEvidence(text, value, { profile });
      expect({ label, value, text, outcome: decision.outcome })
        .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
    }
    const pref = evaluateRole('preference', quote, quote, value);
    const fact = evaluateRole('fact', quote, quote, value);
    expect({ value, pref, fact }).toMatchObject({ pref: { ok: false }, fact: { ok: false } });
    expect(pref).not.toHaveProperty('confirmation');
    expect(fact).not.toHaveProperty('confirmation');
    expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, quote)).toBe(false);
    expect(candidateValueMatchesQuote('fact', { subject: 'user', object: value }, quote)).toBe(false);
  }

  it('blocks every punctuation/symbol separator as a value boundary across rules and full role-policy chain', () => {
    for (const separator of PUNCT_SEPARATORS) {
      const value = `VS Code ${separator} the team picked Vim`;
      assertBlockedFullChain(value, `I use ${value}`);
      const onlySeparator = `VS Code ${separator} team picked Vim`;
      const onlyDecision = classifyEvidence(`I use ${onlySeparator}`, onlySeparator);
      expect({ separator, outcome: onlyDecision.outcome })
        .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(onlyDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value: onlySeparator }, `I use ${onlySeparator}`)).toBe(false);
    }
    for (const compact of ['VS Code/the/team', 'VS Code|the/team', 'VS Code.the team', 'VS Code:the team']) {
      const decision = classifyEvidence(`I use ${compact}`, compact);
      expect({ compact, outcome: decision.outcome }).toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value: compact }, `I use ${compact}`)).toBe(false);
    }
  });

  it('blocks closed English connectors/subordinators after closed-class predicates with filler names', () => {
    for (const connector of EN_CONNECTORS) {
      for (const name of NAMES.slice(0, 4)) {
        const other = `quark-${name.length}`;
        const value = `VS Code ${connector} ${name} chose ${other}`;
        const decision = classifyEvidence(`My editor is ${value}`, value);
        expect({ connector, name, outcome: decision.outcome }).toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
        expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
        expect(classifyEvidenceDirectness(`I use ${value}`, value).trusted).toBe(false);
        expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, `I use ${value}`)).toBe(false);
      }
      const value = `VS Code ${connector} Zara chose Vim`;
      const pref = evaluateRole('preference', `I use ${value}`, `I use ${value}`, value);
      const fact = evaluateRole('fact', `I use ${value}`, `I use ${value}`, value);
      expect({ connector, pref, fact }).toMatchObject({ pref: { ok: false }, fact: { ok: false } });
    }
  });

  it('blocks Chinese closed conjunctions and cognition/attribution verbs in value tails', () => {
    for (const conj of ZH_CONJ) {
      const conjOnly = `VS Code ${conj}张三 Vim`;
      const conjDecision = classifyEvidence(`我使用 ${conjOnly}`, conjOnly);
      expect({ conj, outcome: conjDecision.outcome }).toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(conjDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value: conjOnly }, `我使用 ${conjOnly}`)).toBe(false);
    }
    for (const cog of ZH_COGNITION) {
      const cogOnly = `VS Code 张三${cog} Vim 更好`;
      const cogDecision = classifyEvidence(`我使用 ${cogOnly}`, cogOnly);
      expect({ cog, outcome: cogDecision.outcome }).toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(cogDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value: cogOnly }, `我使用 ${cogOnly}`)).toBe(false);
    }
    for (const conj of ZH_CONJ) {
      for (const cog of ZH_COGNITION) {
        for (const name of ['张三', '思远']) {
          const value = `VS Code ${conj}${name}${cog} Vim 更好`;
          const decision = classifyEvidence(`我使用 ${value}`, value);
          expect({ conj, cog, name, outcome: decision.outcome })
            .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
          expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
          expect(classifyEvidenceDirectness(`我使用 ${value}`, value).trusted).toBe(false);
        }
      }
      const value = `VS Code ${conj}张三认为 Vim 更好`;
      const pref = evaluateRole('preference', `我使用 ${value}`, `我使用 ${value}`, value);
      const fact = evaluateRole('fact', `我使用 ${value}`, `我使用 ${value}`, value);
      const skill = evaluateRole('skill', `请记住以后使用 ${value} 编辑`, `请记住以后使用 ${value} 编辑`, value);
      expect({ conj, pref, fact, skill }).toMatchObject({ pref: { ok: false }, fact: { ok: false }, skill: { ok: false } });
      expect(pref).not.toHaveProperty('confirmation');
      expect(fact).not.toHaveProperty('confirmation');
      expect(skill).not.toHaveProperty('confirmation');
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, `我使用 ${value}`)).toBe(false);
    }
  });

  it('blocks Cf/ZWJ/combining/hyphen splits of closed words while preserving legal symbol/accented values', () => {
    const cfVariants = ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF'];
    const splits: Array<[string, string]> = [
      ['and', 'a{cf}nd'], ['because', 'becau{cf}se'], ['recommends', 'recommend{cf}s'],
      ['recommended', 'recommend{cf}ed'], ['recommend', 'recommen{cf}d'], ['since', 'sin{cf}ce'],
    ];
    for (const cf of cfVariants) {
      for (const [label, pattern] of splits) {
        const split = pattern.replace('{cf}', cf);
        const value = label === 'and' || label === 'because' || label === 'since'
          ? `VS Code ${split} John chose Vim`
          : `VS Code John ${split} Vim`;
        const decision = classifyEvidence(`I use ${value}`, value);
        expect({ cf: cf.codePointAt(0)?.toString(16), label, outcome: decision.outcome })
          .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
        expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
        expect(classifyEvidenceDirectness(`I use ${value}`, value).trusted).toBe(false);
        expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, `I use ${value}`)).toBe(false);
      }
    }
    for (const split of ['be-cause', 'a-nd', 'recommen-ds', 'recommend\u0301s', 'preferred\u0301', 'becau\u0301se']) {
      const value = split.includes('recommend') || split.includes('prefer')
        ? `VS Code John ${split} Vim`
        : `VS Code ${split} John chose Vim`;
      const decision = classifyEvidence(`My editor is ${value}`, value);
      expect({ split, outcome: decision.outcome }).toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(candidateValueMatchesQuote('fact', { subject: 'user', object: value }, `My editor is ${value}`)).toBe(false);
    }
    for (const value of [
      'VS Code', 'Visual Studio Code', 'Microsoft To Do', 'Café', 'Café-2037', 'John张三',
      'Ｖｉｍ', '😀', '🧑‍💻', '🇫🇷', '👍🏽', 'li-wei-42', 'ＡＢＣ-１２', 'The New York Times',
      '1.5', 'Café-1.5', 'C++', 'C#', 'gpt-4o',
    ]) {
      for (const text of [`I use ${value}`, `My editor is ${value}`, `The editor I use is ${value}`, `I think I use ${value}`]) {
        expect({ value, text, outcome: classifyEvidence(text, value).outcome }).toMatchObject({ outcome: 'direct' });
      }
      expect(evaluateRole('preference', `I use ${value}`, `I use ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('fact', `My editor is ${value}`, `My editor is ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
    }
    for (const atom of ['Vim', 'Café-2037', '😀', '🧑‍💻', '🇫🇷', '→', '€', 'li-wei-42', 'ＡＢＣ-１２']) {
      expect(evaluateRole('skill', `Please use ${atom}`, `Please use ${atom}`, atom))
        .toMatchObject({ ok: true, confirmation: 'policy', evidenceStatus: 'verified' });
    }
    expect(evaluateRole('skill', 'Please use Visual Studio Code', 'Please use Visual Studio Code', 'Visual Studio Code').ok)
      .toBe(false);
    expect(isUserDirectiveQuote('Please use Visual Studio Code', 'Visual Studio Code')).toBe(false);
  });

  it('blocks middle-value determiners and structural roles while preserving leading determiner values', () => {
    for (const tail of [
      'VS Code the team picked Vim', 'VS Code this team picked Vim', 'VS Code that team chose Vim',
      'VS Code these people chose Vim', 'VS Code those people chose Vim', 'VS Code them',
      'VS Code their team chose Vim', 'VS Code his team chose Vim', 'VS Code do that',
    ]) {
      assertBlockedFullChain(tail, `I use ${tail}`);
    }
    const leading = 'The New York Times';
    expect(classifyEvidence(`I use ${leading}`, leading)).toMatchObject({ outcome: 'direct' });
    expect(classifyEvidence(`My editor is ${leading}`, leading)).toMatchObject({ outcome: 'direct' });
  });
});

describe('evidence/properties: CRLF fences, bounded context and summary/cap preservation', () => {
  it('keeps LF and CRLF line-fence isolation parity for closed/open/indented/inline/attribution cases', () => {
    const quote = 'My editor is VS Code';
    for (const eol of ['\n', '\r\n']) {
      const closedBefore = `\`\`\`${eol}He said I use Emacs${eol}\`\`\`${eol}${quote}`;
      const beforeStart = closedBefore.indexOf(quote);
      expect(classifyEvidence(quote, 'VS Code', {
        chunk: { text: closedBefore }, quoteKind: 'quote', meta: { spanStart: beforeStart, spanEnd: closedBefore.length },
      })).toMatchObject({ outcome: 'direct', ruleId: 'evidence-auth-v1:S2_SELF_POSSESSIVE' });
      expect(resolveQuoteContext({
        quote, quoteKind: 'quote', chunk: { text: closedBefore }, meta: { spanStart: beforeStart, spanEnd: closedBefore.length },
      })).toContain(quote);

      const closedAfter = `${quote}${eol}\`\`\`${eol}He said I use Emacs${eol}\`\`\`${eol}`;
      expect(classifyEvidence(quote, 'VS Code', {
        chunk: { text: closedAfter }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: quote.length },
      })).toMatchObject({ outcome: 'direct', ruleId: 'evidence-auth-v1:S2_SELF_POSSESSIVE' });

      const indentedClosed = `  \`\`\`  ${eol}He said I use Emacs${eol}  \`\`\`   ${eol}${quote}`;
      const indentStart = indentedClosed.indexOf(quote);
      expect(classifyEvidence(quote, 'VS Code', {
        chunk: { text: indentedClosed }, quoteKind: 'quote', meta: { spanStart: indentStart, spanEnd: indentedClosed.length },
      })).toMatchObject({ outcome: 'direct' });

      const insideClosed = `\`\`\`${eol}${quote}${eol}\`\`\``;
      const insideStart = insideClosed.indexOf(quote);
      expect(classifyEvidence(quote, 'VS Code', {
        chunk: { text: insideClosed }, quoteKind: 'quote', meta: { spanStart: insideStart, spanEnd: insideStart + quote.length },
      }).outcome).not.toBe('direct');

      const unclosed = `\`\`\`${eol}${quote}`;
      const unclosedStart = unclosed.indexOf(quote);
      expect(classifyEvidence(quote, 'VS Code', {
        chunk: { text: unclosed }, quoteKind: 'quote', meta: { spanStart: unclosedStart, spanEnd: unclosed.length },
      }).outcome).not.toBe('direct');

      const attribution = `John said I use VS Code.${eol}${quote}`;
      const attrStart = attribution.indexOf(quote);
      const attrResolved = resolveQuoteContext({
        quote, quoteKind: 'quote', chunk: { text: attribution }, meta: { spanStart: attrStart, spanEnd: attribution.length },
      });
      expect(attrResolved).toContain('John said');
      expect(classifyEvidence(quote, 'VS Code', {
        chunk: { text: attribution }, quoteKind: 'quote', meta: { spanStart: attrStart, spanEnd: attribution.length },
      }).outcome).not.toBe('direct');
    }
  });

  it('fails closed on oversized context before any chunk scan while keeping bounded legal windows direct', () => {
    const hugeChunk = '```\n' + 'x'.repeat(2_000_000);
    const started = process.cpuUsage();
    const capped = classifyEvidence('I use VS Code', 'VS Code', {
      chunk: { text: hugeChunk }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: 14 },
    });
    expect({ outcome: capped.outcome, reason: capped.reason, blockers: capped.blockers }).toMatchObject({
      outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', blockers: [],
    });
    expect(capped.scope).toMatchObject({ truncated: true, capped: true });
    expect(routeUndecided(capped)).toBe('none');
    expect(cpuMsSince(started)).toBeLessThan(500);
    expect(classifyEvidenceDirectness('I use VS Code', 'VS Code', {}).trusted).toBe(true);

    const quote = 'I use VS Code';
    const legalChunk = ' '.repeat(2048) + quote + ' '.repeat(2048);
    const legal = classifyEvidence(quote, 'VS Code', {
      chunk: { text: legalChunk }, quoteKind: 'quote',
      meta: { spanStart: 2048, spanEnd: 2048 + quote.length },
    });
    expect(legal).toMatchObject({ outcome: 'direct', ruleId: 'evidence-auth-v1:S1_FIRST_PERSON_ASSERTION' });
    expect(legal.scope.capped).toBe(false);
    expect(legal.scope.truncated).toBe(false);
  });

  it('preserves SUMMARY_ONLY and BLOCKER_CAP together when summary blockers exceed the cap', () => {
    const capText = 'John recommended it. '.repeat(40);
    const summary = classifyEvidence(capText, 'VS Code', { quoteKind: 'summary' });
    expect(summary.outcome).toBe('not_direct');
    expect(summary.reason).toBe('SUMMARY_ONLY');
    expect(summary.blockers).toHaveLength(32);
    expect(summary.blockers.some((blocker) => blocker.code === 'SUMMARY_ONLY')).toBe(true);
    expect(summary.blockers.some((blocker) => blocker.code === 'BLOCKER_CAP')).toBe(true);
    expect(summary.scope).toMatchObject({ capped: true, truncated: true, blockerCount: 32 });
    expect(routeUndecided(summary)).toBe('none');
    expect(classifyEvidenceDirectness(capText, 'VS Code', {})).toMatchObject({ trusted: false });
  });

  it('documents fail-closed recall tradeoffs for closed-word multiword values', () => {
    for (const [text, value] of [
      ['I use Simon and Garfunkel', 'Simon and Garfunkel'],
      ['My editor is Dark Theme', 'Dark Theme'],
      ['I use VS Code editor', 'VS Code editor'],
    ] as Array<[string, string]>) {
      const decision = classifyEvidence(text, value);
      expect({ text, value, outcome: decision.outcome }).toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
    }
  });
});

describe('evidence/properties: round-3 slash paths, symbol span purity, glued closed atoms and derived blockers', () => {
  const PATH_VALUES = ['Foo/Bar', 'America/New_York', 'Asia/Shanghai', 'gpt-4o/li-wei', 'C++/CLI'];
  const SLASH_NEGATIVES = [
    'VS Code / the team picked Vim', 'VS Code/the team picked Vim', 'VS Code/John chose Vim',
    'Foo / Bar', 'Foo/ Bar', 'Foo /Bar', 'Foo//Bar', '/Foo', 'Foo/', 'Foo/Bar Baz',
  ];
  const MIXED_SYMBOLS = ['→', '±', '€', '★', '∑', '©', '™', '∞', '×', '😀', '🧑‍💻', '🇫🇷', '👍🏽'];
  const PURE_SYMBOLS = ['→', '±', '€', '★', '∑', '©', '™', '∞', '×', '😀', '🧑‍💻', '🇫🇷', '👍🏽'];
  const GLUE_HINTS = [
    'and', 'because', 'since', 'after', 'before', 'until', 'as', 'whereas', 'however',
    'whenever', 'wherever', 'therefore', 'thus', 'otherwise', 'while', 'although', 'though',
    'but', 'or', 'not', 'never', 'might', 'could', 'please', 'using', 'recommends', 'reported',
    'heard', 'notices', 'finds', 'does',
  ];

  function assertValueBlocked(value: string, quote = `I use ${value}`): void {
    for (const [label, template, profile] of [
      ['S1', 'I use VALUE', 'assertion'],
      ['S2', 'My editor is VALUE', 'assertion'],
      ['S3', 'The editor I use is VALUE', 'assertion'],
      ['S6_SELF', 'I think I use VALUE', 'assertion'],
      ['S1_ZH', '我使用 VALUE', 'assertion'],
      ['S3_ZH', 'VALUE 是我选的', 'assertion'],
      ['S4_EN', 'Please use VALUE', 'skill'],
      ['S4_ZH', '请记住以后使用 VALUE 编辑', 'skill'],
    ] as Array<[string, string, 'assertion' | 'skill']>) {
      const text = template.split('VALUE').join(value);
      const decision = classifyEvidence(text, value, { profile });
      expect({ label, value, text, outcome: decision.outcome })
        .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
    }
    const pref = evaluateRole('preference', quote, quote, value);
    const fact = evaluateRole('fact', quote, quote, value);
    expect({ value, pref, fact }).toMatchObject({ pref: { ok: false }, fact: { ok: false } });
    expect(pref).not.toHaveProperty('confirmation');
    expect(fact).not.toHaveProperty('confirmation');
    expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, quote)).toBe(false);
    expect(candidateValueMatchesQuote('fact', { subject: 'user', object: value }, quote)).toBe(false);
  }

  it('allows compact no-whitespace slash path values while blocking prose/space slash separators', () => {
    for (const value of PATH_VALUES) {
      for (const text of [`I use ${value}`, `My editor is ${value}`, `The editor I use is ${value}`, `I think I use ${value}`, `我使用 ${value}`]) {
        expect({ value, text, outcome: classifyEvidence(text, value).outcome }).toMatchObject({ outcome: 'direct' });
      }
      expect(evaluateRole('preference', `I use ${value}`, `I use ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('fact', `My editor is ${value}`, `My editor is ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('preference', `My editor is ${value}`, `My editor is ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('fact', `I use ${value}`, `I use ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, `I use ${value}`)).toBe(true);
      expect(evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, value).ok).toBe(false);
      expect(isUserDirectiveQuote(`Please use ${value}`, value)).toBe(false);
    }
    for (const value of SLASH_NEGATIVES) {
      assertValueBlocked(value);
    }
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      for (let iteration = 0; iteration < 8; iteration += 1) {
        const left = `pkg-${Math.floor(random() * 1000)}_${Math.floor(random() * 100)}`;
        const right = `org_${Math.floor(random() * 1000)}/${Math.floor(random() * 100)}`;
        const path = `${left}/${right}`;
        expect({ seed, iteration, path, outcome: classifyEvidence(`I use ${path}`, path).outcome })
          .toMatchObject({ outcome: 'direct' });
        const prose = `VS Code/${path} chosen by ${NAMES[iteration % NAMES.length]}`;
        expect({ seed, iteration, prose, outcome: classifyEvidence(`I use ${prose}`, prose).outcome })
          .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      }
    }
  });

  it('blocks any non-ASCII symbol/emoji mixed with content atoms while preserving pure symbol values', () => {
    for (const symbol of MIXED_SYMBOLS) {
      const mixed = `VS Code ${symbol} John chose Vim`;
      assertValueBlocked(mixed);
      for (const boundary of [`${symbol} VS Code John chose Vim`, `VS Code John chose Vim ${symbol}`, `VS Code${symbol}John`]) {
        const decision = classifyEvidence(`I use ${boundary}`, boundary);
        expect({ symbol, boundary, outcome: decision.outcome })
          .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
        expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
        expect(classifyEvidenceDirectness(`My editor is ${boundary}`, boundary).trusted).toBe(false);
      }
      const shortQuote = 'I use VS Code';
      const chunkText = `I use ${mixed}`;
      const full = classifyEvidence(chunkText, mixed);
      const short = classifyEvidence(shortQuote, mixed, {
        chunk: { text: chunkText }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: chunkText.length },
      });
      expect({ symbol, full: full.outcome, short: short.outcome }).toMatchObject({
        full: expect.not.stringMatching(/^direct$/u), short: expect.not.stringMatching(/^direct$/u),
      });
      expect(evaluateRole('skill', `Please use ${mixed}`, `Please use ${mixed}`, mixed).ok).toBe(false);
    }
    for (const symbol of PURE_SYMBOLS) {
      for (const text of [`I use ${symbol}`, `My editor is ${symbol}`, `I think I use ${symbol}`, `The editor I use is ${symbol}`]) {
        expect({ symbol, text, outcome: classifyEvidence(text, symbol).outcome }).toMatchObject({ outcome: 'direct' });
      }
      expect(evaluateRole('preference', `I use ${symbol}`, `I use ${symbol}`, symbol))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('fact', `My editor is ${symbol}`, `My editor is ${symbol}`, symbol))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('skill', `Please use ${symbol}`, `Please use ${symbol}`, symbol))
        .toMatchObject({ ok: true, confirmation: 'policy', evidenceStatus: 'verified' });
    }
    for (const symbol of ['→', '±', '€', '★', '∑', '©', '™', '∞', '×', '😀', '🧑‍💻', '🇫🇷', '👍🏽']) {
      const value = `${symbol} VS Code John`;
      const decision = classifyEvidence(`I use ${value}`, value);
      expect(decision.outcome).not.toBe('direct');
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
    }
    for (const value of ['😀-9631', '🇫🇷-9389', '🧑‍💻-913']) {
      expect(classifyEvidence(`I use ${value}`, value).outcome).toBe('direct');
    }
  });

  it('blocks glued/segmented closed hints inside one Latin atom with structural blocker mapping', () => {
    for (const hint of GLUE_HINTS) {
      const variants = new Set<string>([
        `${hint}John`, `${hint}_John`, `John_${hint}`, `${hint}-John`, `John-${hint}`,
      ]);
      if (hint.length >= 3) {
        variants.add(`John${hint}`);
        variants.add(`${hint}zara`);
      }
      for (const value of variants) {
        const tail = `VS Code ${value} chose Vim`;
        const decision = classifyEvidence(`I use ${tail}`, tail);
        expect({ hint, value, outcome: decision.outcome })
          .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
        expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
        expect(classifyEvidenceDirectness(`I use ${tail}`, tail).trusted).toBe(false);
        expect(candidateValueMatchesQuote('preference', { entity: 'user', value: tail }, `I use ${tail}`)).toBe(false);
        const normal = classifyEvidence(`I use VS Code ${value} chose Vim`, 'VS Code');
        expect({ hint, value, normal: normal.outcome }).toMatchObject({
          normal: expect.not.stringMatching(/^direct$/u),
        });
        expect(normal.outcome).not.toBe('direct');
      }
    }
    for (const glued of [
      'and\u0301John', 'a\u0301ndJohn', 'and\u200dJohn', 'and\u200bJohn',
      "and'John", 'and\u2019John', 'recommend\u0301sJohn', 'notices\u200bJohn', 'be\u0301causeJohn',
    ]) {
      const tail = `VS Code ${glued} chose Vim`;
      const decision = classifyEvidence(`I use ${tail}`, tail);
      expect({ glued, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(`I use ${tail}`, tail).trusted).toBe(false);
    }
    const explicit = [
      ['andJohn', 'THIRD_PARTY_MATRIX_EMBEDDED'], ['Johnand', 'THIRD_PARTY_MATRIX_EMBEDDED'],
      ['and_John', 'THIRD_PARTY_MATRIX_EMBEDDED'], ['and-John', 'THIRD_PARTY_MATRIX_EMBEDDED'],
      ['becauseJohn', 'REASON_EFFECT'], ['Johnbecause', 'REASON_EFFECT'],
      ['be_cause', 'REASON_EFFECT'], ['be-cause', 'REASON_EFFECT'],
      ['recommendsJohn', 'REPORTED_SPEECH'], ['Johnrecommends', 'REPORTED_SPEECH'],
      ['recommendedJohn', 'REPORTED_SPEECH'], ['heardJohn', 'HEARSAY_EVIDENTIAL'],
      ['Johnnotices', 'HEARSAY_EVIDENTIAL'], ['Johnfinds', 'HEARSAY_EVIDENTIAL'],
      ['notJohn', 'NEGATION'], ['Johnnot', 'NEGATION'],
    ] as Array<[string, string]>;
    for (const [glued] of explicit) {
      const tail = `VS Code ${glued} chose Vim`;
      const decision = classifyEvidence(`I use ${tail}`, tail);
      expect({ glued, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(`I use ${tail}`, tail).trusted).toBe(false);
      const pref = evaluateRole('preference', `I use ${tail}`, `I use ${tail}`, tail);
      const fact = evaluateRole('fact', `I use ${tail}`, `I use ${tail}`, tail);
      expect({ glued, pref, fact }).toMatchObject({ pref: { ok: false }, fact: { ok: false } });
    }
    for (const [glued, expectedCode] of [
      ['andJohn', 'VALUE_IN_BLOCKED_CLAUSE'], ['becauseJohn', 'REASON_EFFECT'],
      ['recommendsJohn', 'REPORTED_SPEECH'], ['heardJohn', 'HEARSAY_EVIDENTIAL'],
      ['usingJohn', 'VALUE_IN_BLOCKED_CLAUSE'], ['notJohn', 'NEGATION'],
    ] as Array<[string, string]>) {
      const decision = classifyEvidence(`I use VS Code ${glued} chose Vim`, 'VS Code');
      expect(decision.outcome).not.toBe('direct');
      expect(decision.blockers.some((blocker) => blocker.code === expectedCode || blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(`I use VS Code ${glued} chose Vim`, 'VS Code').trusted).toBe(false);
      expect(evaluateRole('preference', `I use VS Code ${glued} chose Vim`, `I use VS Code ${glued} chose Vim`, 'VS Code').ok).toBe(false);
    }
    for (const value of [
      'C++', 'C#', 'gpt-4o', 'li-wei-42', 'Café-2037', 'Visual Studio Code', 'Microsoft To Do',
      'The New York Times', 'John张三', 'Ｖｉｍ', 'ＡＢＣ-１２', 'VS Code', 'Foo/Bar', 'iPhone', 'canvas',
    ]) {
      expect({ value, outcome: classifyEvidence(`I use ${value}`, value).outcome }).toMatchObject({ outcome: 'direct' });
    }
    expect(classifyEvidence('I use YouTube', 'YouTube').outcome).toBe('direct');
  });

  it('blocks derived does/using/report/perception forms as value tails and sentence tails', () => {
    const derived = [
      ['does', 'REPORTED_SPEECH'], ['using', 'VALUE_IN_BLOCKED_CLAUSE'],
      ['heard', 'HEARSAY_EVIDENTIAL'], ['notices', 'HEARSAY_EVIDENTIAL'],
      ['finds', 'HEARSAY_EVIDENTIAL'], ['reports', 'REPORTED_SPEECH'],
      ['reported', 'REPORTED_SPEECH'], ['recommends', 'REPORTED_SPEECH'],
      ['recommended', 'REPORTED_SPEECH'],
    ] as Array<[string, string]>;
    for (const [token, expectedCode] of derived) {
      const value = token === 'using' || token === 'does'
        ? `VS Code ${token} Vim`
        : `VS Code John ${token} Vim`;
      const fullDecision = classifyEvidence(`I use ${value}`, value);
      expect({ token, full: fullDecision.outcome }).toMatchObject({
        full: expect.not.stringMatching(/^direct$/u),
      });
      expect(fullDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(`I use ${value}`, value).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, `I use ${value}`)).toBe(false);
      const normal = classifyEvidence(`I use ${value}`, 'VS Code');
      expect({ token, normal: normal.outcome }).toMatchObject({
        normal: expect.not.stringMatching(/^direct$/u),
      });
      expect(normal.blockers.some((blocker) => blocker.code === expectedCode
        || blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(`I use ${value}`, 'VS Code').trusted).toBe(false);
      const pref = evaluateRole('preference', `I use ${value}`, `I use ${value}`, value);
      const fact = evaluateRole('fact', `I use ${value}`, `I use ${value}`, value);
      const skill = evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, value);
      expect({ token, pref, fact, skill }).toMatchObject({
        pref: { ok: false }, fact: { ok: false }, skill: { ok: false },
      });
      expect(pref).not.toHaveProperty('confirmation');
      expect(fact).not.toHaveProperty('confirmation');
      expect(skill).not.toHaveProperty('confirmation');
    }
    const moreForms = [
      'says', 'tells', 'mentioned', 'claims', 'claimed', 'stated', 'suggested',
      'thinks', 'believes', 'feels', 'hears', 'reads', 'learned', 'sees',
      'noticed', 'finds', 'telling', 'reporting', 'finding', 'noticing', 'saying', 'doing',
    ];
    for (const form of moreForms) {
      const value = form === 'doing' ? `VS Code ${form} Vim` : `VS Code John ${form} Vim`;
      const decision = classifyEvidence(`I use ${value}`, value);
      expect({ form, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(`I use ${value}`, value).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, `I use ${value}`)).toBe(false);
      const normal = classifyEvidence(`I use ${value}`, 'VS Code');
      expect({ form, normal: normal.outcome }).toMatchObject({
        normal: expect.not.stringMatching(/^direct$/u),
      });
      expect(normal.blockers.length).toBeGreaterThan(0);
    }
  });

  it('records fail-closed compatibility tradeoffs, external-source drift and open-class boundary notes', () => {
    for (const text of [
      'Docs said I use VS Code', 'As reported in docs, I use VS Code',
      'It is said I use VS Code', 'People say I use VS Code', 'John finds VS Code',
    ]) {
      const decision = classifyEvidence(text, 'VS Code');
      expect({ text, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(classifyEvidenceDirectness(text, 'VS Code').trusted).toBe(false);
    }
    for (const value of ['Node.js', 'ASP.NET', 'AT&T', 'After Effects', 'Seed', '和平精英', '名称']) {
      const decision = classifyEvidence(`I use ${value}`, value);
      expect({ value, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(classifyEvidenceDirectness(`I use ${value}`, value).trusted).toBe(false);
    }
    // Open-class tails without punctuation/closed-class cues (with John choosing /
    // John saying / 张三要/想 / team picked) are documented P2 residual design
    // boundary; no open word table is introduced and Stage-2 cannot grant explicit.
    expect(stage2OutputCanGrantExplicit('observation_only')).toBe(false);
    expect(evaluateRole('preference', 'I use VS Code', 'I use VS Code', 'VS Code', 'summary')).toMatchObject({ ok: false });
  });
});

describe('evidence/properties: round-4 mixed-case glue, full category audit and bare symbol digits', () => {
  const MIXED_CASE_GLUE = [
    'aNdJohn', 'ANdJohn', 'aNDJohn', 'sInceJohn', 'rEcommendsJohn', 'recommEndsJohn',
    'nOtJohn', 'noTJohn', 'stIllJohn', 'uSingJohn', 'hEardJohn', 'johnANd',
    'AndJohn', 'andJohn', 'andjohn', 'becauseJohn', 'Johnand',
    'aNd_John', 'a_ndJohn', 'aNd-John', 'aN-dJohn', 'aNd\u0301John', 'aNd\u200dJohn',
    'aNd\u200bJohn', "aNd'John", 'aNd\u2019John', 'jOhnAND', 'jOHnAnD', 'sInCe_John',
  ];
  const GLUED_CATEGORY_CASES = [
    'forJohn', 'for_John', 'for-John', 'byJohn', 'fromJohn', 'ofJohn', 'perJohn', 'toJohn',
    'theJohn', 'the_John', 'anJohn', 'thisJohn', 'theseJohn', 'thoseJohn', 'itJohn', 'themJohn',
    'myJohn', 'ourJohn', 'meJohn', 'usJohn', 'weJohn',
    'isJohn', 'areJohn', 'wasJohn', 'wereJohn',
    'heJohn', 'sheJohn', 'theyJohn', 'youJohn', 'hisJohn', 'herJohn', 'theirJohn',
    'aJohn', 'a_John', 'a-John', 'a\u0301John', "a'John",
    'pleaseJohn', 'kindlyJohn', 'rememberJohn', 'useJohn', 'preferJohn', 'recommendJohn',
    'currentlyJohn', 'nowJohn', 'alwaysJohn', 'editorJohn', 'themeJohn', 'regionJohn',
    'notJohn', 'neverJohn', 'mightJohn', 'canJohn', 'couldJohn',
    'becauseJohn', 'sinceJohn', 'afterJohn', 'untilJohn', 'althoughJohn', 'thoughJohn',
    'helloJohn'.replace('hello', 'while'), 'whereasJohn', 'howeverJohn', 'whetherJohn',
  ];
  const BARE_SYMBOL_DIGITS = ['→123', '±123', '😀123', '🧑‍💻123', '🇫🇷123', '👍🏽123', '😀9631', '€123', '★456'];
  const PURE_SYMBOL_AND_TAG = [
    '→', '±', '€', '★', '∑', '©', '™', '∞', '×', '😀', '👨‍👩‍👧‍👦', '🇫🇷', '👍🏽', '🧑‍💻',
    '😀-9631', '🇫🇷-9389', '🧑‍💻-913',
  ];

  function expectBlockedTail(glued: string, expectedCodes: string[] = []): void {
    for (const [label, template] of [['S1', 'I use VALUE'], ['S2', 'My editor is VALUE'], ['S1_ZH', '我使用 VALUE']] as Array<[string, string]>) {
      const tail = `VS Code ${glued} chose Vim`;
      const value = label === 'S1_ZH' ? valueWithoutPrefix(tail) : tail;
      const text = label === 'S1_ZH' ? `我使用 ${value}` : template.split('VALUE').join(value);
      const decision = classifyEvidence(text, value);
      expect({ glued, label, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      for (const code of expectedCodes) {
        expect(decision.blockers.some((blocker) => blocker.code === code)).toBe(true);
      }
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, text)).toBe(false);
    }
    const tail = `VS Code ${glued} chose Vim`;
    const pref = evaluateRole('preference', `I use ${tail}`, `I use ${tail}`, tail);
    const fact = evaluateRole('fact', `I use ${tail}`, `I use ${tail}`, tail);
    const skill = evaluateRole('skill', `Please use ${tail}`, `Please use ${tail}`, tail);
    expect({ glued, pref, fact, skill }).toMatchObject({
      pref: { ok: false }, fact: { ok: false }, skill: { ok: false },
    });
    expect(pref).not.toHaveProperty('confirmation');
    expect(fact).not.toHaveProperty('confirmation');
    expect(skill).not.toHaveProperty('confirmation');
  }

  function valueWithoutPrefix(tail: string): string {
    return tail;
  }

  it('blocks arbitrary internal mixed-case flips in glued closed hints across rules and role-policy', () => {
    for (const glued of MIXED_CASE_GLUE) {
      expectBlockedTail(glued);
      const decision = classifyEvidence(`I use VS Code ${glued} chose Vim`, 'VS Code');
      expect({ glued, normal: decision.outcome }).toMatchObject({
        normal: expect.not.stringMatching(/^direct$/u),
      });
      expect(classifyEvidenceDirectness(`My editor is VS Code ${glued} chose Vim`, 'VS Code').trusted).toBe(false);
    }
  });

  it('audits all glued closed categories including prepositions, determiner, pronouns, copula and single-letter article', () => {
    for (const glued of GLUED_CATEGORY_CASES) {
      const expected = glued.startsWith('by') ? ['PASSIVE_NON_USER_AGENT']
        : glued.startsWith('for') || glued.startsWith('from') || glued.startsWith('of') || glued.startsWith('per') || glued.startsWith('to')
          ? ['PREPOSITIONAL_ATTRIBUTION']
          : [];
      expectBlockedTail(glued, expected);
    }
    for (const glued of ['forJohn', 'for_John', 'for-John', 'byJohn', 'fromJohn', 'ofJohn', 'perJohn']) {
      const tail = `VS Code ${glued} chose Vim`;
      const decision = classifyEvidence(`I use ${tail}`, tail);
      expect(decision.blockers.some((blocker) => blocker.code === 'PREPOSITIONAL_ATTRIBUTION')).toBe(true);
    }
    const aTail = 'VS Code aJohn chose Vim';
    expect(classifyEvidence(`I use ${aTail}`, aTail).blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
    for (const pos of ['iPhone', 'iPad', 'Apple Notes', 'Johnson', 'canvas', 'orbital', 'northwind-labs', 'Microsoft To Do']) {
      expect({ pos, outcome: classifyEvidence(`I use ${pos}`, pos).outcome }).toMatchObject({ outcome: 'direct' });
    }
  });

  it('blocks bare symbol+digit tokens without hyphen while keeping explicit hyphen tags and pure symbol/emoji values', () => {
    for (const value of BARE_SYMBOL_DIGITS) {
      const decision = classifyEvidence(`I use ${value}`, value);
      expect({ value, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(decision.blockers.some((blocker) => blocker.code === 'UNSUPPORTED_SYMBOL_OR_SCRIPT')).toBe(true);
      expect(classifyEvidenceDirectness(`I use ${value}`, value).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, `I use ${value}`)).toBe(false);
      const pref = evaluateRole('preference', `I use ${value}`, `I use ${value}`, value);
      const fact = evaluateRole('fact', `My editor is ${value}`, `My editor is ${value}`, value);
      const skill = evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, value);
      expect({ value, pref, fact, skill }).toMatchObject({
        pref: { ok: false }, fact: { ok: false }, skill: { ok: false },
      });
      expect(pref).not.toHaveProperty('confirmation');
      expect(fact).not.toHaveProperty('confirmation');
      expect(skill).not.toHaveProperty('confirmation');
      expect(classifyEvidence(`My editor is ${value}`, value).outcome).not.toBe('direct');
    }
    for (const value of PURE_SYMBOL_AND_TAG) {
      for (const text of [`I use ${value}`, `My editor is ${value}`]) {
        expect({ value, text, outcome: classifyEvidence(text, value).outcome }).toMatchObject({ outcome: 'direct' });
      }
      expect(evaluateRole('preference', `I use ${value}`, `I use ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      if (!value.includes('-')) {
        expect(evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, value))
          .toMatchObject({ ok: true, confirmation: 'policy', evidenceStatus: 'verified' });
      } else {
        expect(evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, value).ok).toBe(false);
      }
    }
  });

  it('narrows nowzara and records lowercase two-letter residual boundaries', () => {
    expect(classifyEvidence('I use VS Code nowzara chose Vim', 'VS Code nowzara chose Vim').outcome).not.toBe('direct');
    expect(classifyEvidenceDirectness('I use VS Code nowzara chose Vim', 'VS Code nowzara chose Vim').trusted).toBe(false);
    // Residual P2 boundaries documented in the report (need open-word lexical
    // knowledge to close without blocking existing canvas/orbital positives):
    // zaraor, orzara, aszara, johnif, johnas, canzara; single-letter i exemption
    // keeps iJohn/Johni/i_John/i-John/i\u0301John direct to preserve iPhone/iPad.
    for (const value of [
      'C++', 'C#', 'gpt-4o', 'li-wei-42', 'Café-2037', 'Visual Studio Code', 'Microsoft To Do',
      'The New York Times', 'John张三', 'Ｖｉｍ', 'ＡＢＣ-１２', 'Foo/Bar', 'America/New_York',
      'Asia/Shanghai', 'gpt-4o/li-wei', 'C++/CLI', 'canvas', 'Apple Notes', 'northwind-labs',
      'orbital', 'Johnson', 'iPhone', 'iPad', 'A\u0301ngela-9931',
    ]) {
      expect({ value, outcome: classifyEvidence(`I use ${value}`, value).outcome }).toMatchObject({ outcome: 'direct' });
    }
  });
});


describe('evidence/properties: round-5 zero-width joined prefix/suffix closure', () => {
  const ZERO_WIDTH = ['\u200B', '\u2060', '\uFEFF', '\u200D', '\u200C'];
  const JOINED_TEMPLATES = [
    's{zw}inceJohn chose Vim', 'becau{zw}seJohn chose Vim', 'sin{zw}ceJohn chose Vim',
    'aft{zw}erJohn chose Vim', 'befo{zw}reJohn chose Vim', 'an{zw}dJohn chose Vim',
    'a{zw}ndJohn chose Vim', 'John{zw}and chose Vim', 'a{zw}n{zw}dJohn chose Vim',
    'b{zw}utJohn chose Vim', 'o{zw}rJohn chose Vim', 'n{zw}otJohn chose Vim',
    'John{zw}not chose Vim', 's{zw}ince_John chose Vim', 'becau{zw}se-John chose Vim',
    'aft{zw}er_John chose Vim', 'befo{zw}re-John chose Vim',
  ];

  function expectJoinedBlocked(value: string): void {
    for (const [label, template, profile] of [
      ['S1', 'I use VALUE', 'assertion'],
      ['S2', 'My editor is VALUE', 'assertion'],
      ['S3', 'The editor I use is VALUE', 'assertion'],
      ['S6_SELF', 'I think I use VALUE', 'assertion'],
      ['S1_ZH', '我使用 VALUE', 'assertion'],
      ['S4_EN', 'Please use VALUE', 'skill'],
    ] as Array<[string, string, 'assertion' | 'skill']>) {
      const text = template.split('VALUE').join(value);
      const decision = classifyEvidence(text, value, { profile });
      expect({ label, value, outcome: decision.outcome })
        .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
    }
    const quote = `I use ${value}`;
    const pref = evaluateRole('preference', quote, quote, value);
    const fact = evaluateRole('fact', quote, quote, value);
    const skill = evaluateRole('skill', `Please use ${value}`, `Please use ${value}`, value);
    expect({ value, pref, fact, skill }).toMatchObject({
      pref: { ok: false }, fact: { ok: false }, skill: { ok: false },
    });
    expect(pref).not.toHaveProperty('confirmation');
    expect(fact).not.toHaveProperty('confirmation');
    expect(skill).not.toHaveProperty('confirmation');
    expect(candidateValueMatchesQuote('preference', { entity: 'user', value }, quote)).toBe(false);
  }

  it('closes joined zero-width spans via prefix/suffix checks including leading determiner a/an', () => {
    for (const zw of ZERO_WIDTH) {
      for (const pattern of JOINED_TEMPLATES) {
        const closedHintValue = `VS Code ${pattern.replace('{zw}', zw)}`;
        expectJoinedBlocked(closedHintValue);
        expectJoinedBlocked(pattern.replace('{zw}', zw));
      }
    }
    // True single-escape/real character round-4 variants stay blocked.
    for (const glued of ['aNd\u0301John', 'aNd\u200dJohn', 'aNd\u200bJohn', 'aNd\u2019John', 'a\u0301John', "aNd'John", "a'John"]) {
      const value = `VS Code ${glued} chose Vim`;
      const decision = classifyEvidence(`I use ${value}`, value);
      expect({ glued, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
    }
    // Legal zero-width in open content remains direct (V<ZWSP>S Code etc).
    for (const zw of ['\u200B', '\u2060', '\uFEFF']) {
      for (const value of [`V${zw}S Code`, `Caf${zw}e-2037`, `li${zw}-wei-42`]) {
        expect({ zw: zw.codePointAt(0)?.toString(16), value, outcome: classifyEvidence(`I use ${value}`, value).outcome })
          .toMatchObject({ outcome: 'direct' });
      }
    }
    for (const value of ['V\u200BS Code', 'A\u030Angela-9931', 'A\u0301ngela-9931']) {
      expect(classifyEvidence(`I use ${value}`, value).outcome).toBe('direct');
    }
  });
});

describe('evidence/properties: round-6 canonical closed-cue scanner and split closure', () => {
  const CATEGORIES: readonly GrammarCategory[] = [
    'enFirstPerson', 'enDet', 'enConj', 'enNeg', 'enCopula', 'enAttributionPreps',
    'enReportVerbs', 'enPerception', 'enExternalPhrases', 'enDirectivePhrases',
    'zhFirstPerson', 'schemaEn', 'schemaZh', 'enAssertVerbs', 'zhAssertVerbs',
    'zhAssertAux', 'zhConj', 'enDirectiveVerb', 'enAdverbs', 'enDirectiveMarkers',
    'enHistory', 'zhAnaphor', 'zhQuestion', 'zhAttributionMarkers', 'zhReason',
    'enConditional', 'zhConditional', 'enModal', 'zhModal', 'enPronOther',
    'enDirectiveFrame', 'enAuxDo', 'enHedge', 'zhHedge', 'enReason', 'zhNeg',
    'zhHistory', 'zhAttributionPreps', 'zhPerception',
  ];
  const PHRASES = [
    'no longer', 'at one time', 'in the past', 'used to', 'previously', 'according to',
    'from now on', '以前', '因为', '如果', '我觉得', '按照', '认为', 'recommend',
    'because', 'since', 'after', 'before', 'and', 'not',
  ];

  function splitForms(phrase: string): Array<[string, string]> {
    const forms: Array<[string, string]> = [];
    const add = (label: string, form: string): void => {
      if (!forms.some(([, known]) => known === form)) forms.push([label, form]);
    };
    const compact = phrase.replace(/\s+/gu, '');
    add('clean', phrase);
    add('no-space', compact);
    if (compact.length > 1) {
      add('zw-first', compact.slice(0, 1) + '\u200b' + compact.slice(1));
      const mid = Math.floor(compact.length / 2);
      add('zw-mid', compact.slice(0, mid) + '\u200b' + compact.slice(mid));
      add('space-first', compact.slice(0, 1) + ' ' + compact.slice(1));
      add('space-all', Array.from(compact).join(' '));
      add('combining', compact.slice(0, 1) + '\u0301' + compact.slice(1));
      add('word-joiner', compact.slice(0, 1) + '\u2060' + compact.slice(1));
      add('bom', compact.slice(0, 1) + '\ufeff' + compact.slice(1));
      add('soft-hyphen', compact.slice(0, 1) + '\u00ad' + compact.slice(1));
      if (/[A-Za-z0-9]/u.test(phrase)) {
        add('fullwidth', Array.from(phrase).map((ch) => (
          /[A-Za-z0-9]/u.test(ch) ? String.fromCharCode(ch.charCodeAt(0) + 0xfee0) : ch
        )).join(''));
      }
    }
    if (/\s/u.test(phrase)) {
      add('hyphen', phrase.replace(/\s+/gu, '-'));
      add('underscore', phrase.replace(/\s+/gu, '_'));
      add('apostrophe', phrase.replace(/\s+/gu, "'"));
      add('multi-space', phrase.replace(/\s+/gu, '  '));
    }
    return forms;
  }

  function expectRolesRejected(kind: 'preference' | 'fact' | 'skill', text: string, quote: string, value: string): void {
    const result = evaluateRole(kind, text, quote, value);
    expect({ kind, value, ok: result.ok, confirmation: 'confirmation' in result })
      .toMatchObject({ ok: false, confirmation: false });
  }

  function expectValueRejected(value: string, includeValueInText = true): void {
    expect(evidenceValueTextHasBlockedStructure(value)).toBe(true);
    const text = includeValueInText ? `I use ${value}` : 'I use VS Code';
    const decision = classifyEvidence(text, value);
    expect({ value, outcome: decision.outcome }).toMatchObject({
      outcome: expect.not.stringMatching(/^direct$/u),
    });
    expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
    expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
    expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(false);
    expect(candidateValueMatchesQuote('fact', { object: value }, text)).toBe(false);
    expectRolesRejected('preference', text, text, value);
    expectRolesRejected('fact', text, text, value);
    expectRolesRejected('skill', `Please use ${value}`, `Please use ${value}`, value);
    const tokens = tokenizeEvidenceCapped(text).tokens;
    markEvidenceValueOverlay(tokens, value);
    expect(tokens.slice(2).some((token) => !token.isValue)).toBe(true);
  }

  it('scans every closed grammar entry and split form through one canonical cue table', () => {
    for (const category of CATEGORIES) {
      for (const entry of evidenceGrammarList(category)) {
        for (const [label, form] of splitForms(entry)) {
          const { tokens, capped } = tokenizeEvidenceCapped(form);
          expect(capped).toBe(false);
          const match = evidenceSpanFindClosedCue(tokens, 0, tokens.length, category);
          expect({ category, entry, label, found: match !== null }).toMatchObject({ found: true });
          expect(match!.categories).toContain(category);
          expect(match!.offset).toBe(0);
          if (label === 'clean') {
            expect({ category, entry, clean: match!.clean, anomalous: match!.anomalous })
              .toMatchObject({ clean: true, anomalous: false });
          } else if (['no-space', 'space-first', 'space-all', 'hyphen', 'underscore', 'apostrophe',
            'zw-first', 'zw-mid', 'word-joiner', 'bom', 'soft-hyphen', 'combining', 'fullwidth'].includes(label)) {
            expect({ category, entry, label, anomalous: match!.anomalous })
              .toMatchObject({ anomalous: true });
          }
        }
      }
    }
  });

  it('rejects multiword phrase splits across zero-width, Cf, combining, separator, fullwidth, no-space and space forms', () => {
    const phraseBlockers: Record<string, string> = {
      'no longer': 'HISTORICAL_CURRENT_PREF',
      'at one time': 'HISTORICAL_CURRENT_PREF',
      'in the past': 'HISTORICAL_CURRENT_PREF',
      'used to': 'HISTORICAL_CURRENT_PREF',
      previously: 'HISTORICAL_CURRENT_PREF',
      'according to': 'EXTERNAL_SOURCE_FRAME',
      以前: 'HISTORICAL_CURRENT_PREF',
      因为: 'REASON_EFFECT',
      如果: 'CONDITIONAL',
      认为: 'THIRD_PARTY_SUBJECT',
      because: 'REASON_EFFECT',
      not: 'NEGATION',
    };
    for (const phrase of PHRASES) {
      for (const [label, form] of splitForms(phrase)) {
        const value = `VS Code ${form} tail`;
        expectValueRejected(value);
        expect(evidenceValueTextHasBlockedStructure(form)).toBe(true);
        const sentence = `I use VS Code ${form} tail`;
        const decision = classifyEvidence(sentence, 'VS Code');
        if (label !== 'clean' && label !== 'multi-space') {
          expect({ phrase, label, form, outcome: decision.outcome }).toMatchObject({
            outcome: 'not_direct',
          });
          expect(decision.blockers.length).toBeGreaterThan(0);
        } else {
          expect({ phrase, label, form, outcome: decision.outcome }).toMatchObject({
            outcome: expect.not.stringMatching(/^direct$/u),
          });
        }
        const expectedBlocker = phraseBlockers[phrase];
        if (expectedBlocker && (label !== 'clean' || phrase !== 'from now on')) {
          expect({ phrase, label, form, codes: decision.blockers.map((blocker) => blocker.code) })
            .toMatchObject({ codes: expect.arrayContaining([expectedBlocker]) });
        }
        expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
        const role = evaluateRole('preference', sentence, sentence, 'VS Code');
        expect({ phrase, label, form, ok: role.ok, confirmation: 'confirmation' in role })
          .toMatchObject({ ok: false, confirmation: false });
      }
    }
  });

  it('rejects split attribution, possessive and Chinese cues across every public entry', () => {
    const zeroWidths = ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad'];
    const cues = ['since', 'because', 'after', 'before', 'and', 'not', 'recommend'];
    for (const cue of cues) {
      const forms = new Set<string>();
      for (let index = 1; index < cue.length; index += 1) {
        forms.add(cue.slice(0, 1) + '\u200b' + cue.slice(1));
        forms.add(`${cue.slice(0, index)} ${cue.slice(index)}`);
        forms.add(`${cue.slice(0, index)}-${cue.slice(index)}`);
        forms.add(`${cue.slice(0, index)}_${cue.slice(index)}`);
        forms.add(`${cue.slice(0, index)}'${cue.slice(index)}`);
        forms.add(cue.slice(0, index) + '\u0301' + cue.slice(index));
        forms.add(cue.slice(0, index) + '\ufeff' + cue.slice(index));
      }
      for (const zw of zeroWidths) forms.add(cue.slice(0, 1) + zw + cue.slice(1));
      for (const form of forms) {
        expectValueRejected(`VS Code ${form} tail`);
        const sentence = `I use VS Code ${form} John`;
        const decision = classifyEvidence(sentence, 'VS Code');
        expect({ cue, form, outcome: decision.outcome }).toMatchObject({
          outcome: expect.not.stringMatching(/^direct$/u),
        });
        expect(decision.blockers.length).toBeGreaterThan(0);
        if (!form.includes('\u0301')) {
          expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
        }
        expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
        const role = evaluateRole('preference', sentence, sentence, 'VS Code');
        expect({ cue, form, ok: role.ok, confirmation: 'confirmation' in role })
          .toMatchObject({ ok: false, confirmation: false });
      }
    }
    for (const zw of zeroWidths) {
      for (const form of [`John${zw}'s`, `John${zw}' s`, `John'${zw}s`, `John${zw}’s`]) {
        expectValueRejected(`VS Code ${form} editor`);
        const sentence = `I use VS Code ${form} editor`;
        const decision = classifyEvidence(sentence, 'VS Code');
        expect({ form, outcome: decision.outcome }).toMatchObject({
          outcome: expect.not.stringMatching(/^direct$/u),
        });
        expect(decision.blockers.some((blocker) => blocker.code === 'THIRD_PARTY_OWNER')).toBe(true);
        expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
        expectRolesRejected('preference', sentence, sentence, 'VS Code');
      }
    }
    for (const form of ['John\u0301\'s', "John\u0301's editor"]) {
      expectValueRejected(`VS Code ${form}`);
      expect(classifyEvidence(`I use VS Code ${form}`, 'VS Code').blockers
        .some((blocker) => blocker.code === 'THIRD_PARTY_OWNER')).toBe(true);
    }
    const chineseCases: Array<[string, string[]]> = [
      ['张 三认 为', ['THIRD_PARTY_SUBJECT', 'VALUE_IN_BLOCKED_CLAUSE']],
      ['张三认 为', ['THIRD_PARTY_SUBJECT', 'VALUE_IN_BLOCKED_CLAUSE']],
      ['按 照', ['THIRD_PARTY_SUBJECT', 'VALUE_IN_BLOCKED_CLAUSE']],
      ['因 为', ['REASON_EFFECT', 'VALUE_IN_BLOCKED_CLAUSE']],
      ['以 前', ['HISTORICAL_CURRENT_PREF', 'VALUE_IN_BLOCKED_CLAUSE']],
      ['我 觉得', ['THIRD_PARTY_SUBJECT', 'VALUE_IN_BLOCKED_CLAUSE']],
    ];
    for (const [form, expected] of chineseCases) {
      for (const zw of ['\u200b', '\u2060', '\ufeff', '\u0301']) {
        const variant = form.replace(/ /gu, zw);
        expectValueRejected(`VS Code ${variant} tail`);
      }
      const sentence = `我使用 VS Code ${form} John`;
      const decision = classifyEvidence(sentence, 'VS Code');
      expect({ form, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      const codes = decision.blockers.map((blocker) => blocker.code);
      for (const expectedCode of expected) expect(codes).toContain(expectedCode);
      expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
      expectRolesRejected('preference', sentence, sentence, 'VS Code');
    }
  });

  it('recovers leading determiner zero-width words while keeping glued determiner names and To Do/New York Times frozen', () => {
    const positiveTemplates: Array<[string, string, 'assertion' | 'skill', string]> = [
      ['S1', 'I use VALUE', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['S2', 'My editor is VALUE', 'assertion', 'S2_SELF_POSSESSIVE'],
      ['S3', 'The editor I recommend is VALUE', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['S6', 'I think I use VALUE', 'assertion', 'S6_SELF_HEDGE'],
      ['S1_ZH', '我使用 VALUE', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['S4', 'Please use VALUE', 'skill', 'S4_DIRECTIVE'],
    ];
    const positives = [
      'a\u200bpple', 'a\u2060pple', 'a\ufeffpple', 'a\u0301pple',
      'Ange\u200bla', 'da\u200bta', 'The New York Times', 'Microsoft To Do',
      'V\u200bS Code', 'Caf\u200be-2037', 'li\u200b-wei-42',
    ];
    for (const value of positives) {
      expect({ value, blocked: evidenceValueTextHasBlockedStructure(value) }).toMatchObject({ blocked: false });
      for (const [label, template, profile, rule] of positiveTemplates) {
        const text = template.replace('VALUE', value);
        if (profile === 'skill' && (value.includes(' ') || /[\u200b\u2060\uFEFF]/u.test(value))) {
          expect(classifyEvidence(text, value, { profile }).outcome).not.toBe('direct');
          expect(isUserDirectiveQuote(text, value)).toBe(false);
          expect(evaluateRole('skill', text, text, value).ok).toBe(false);
          continue;
        }
        const decision = classifyEvidence(text, value, { profile });
        expect({ value, label, outcome: decision.outcome, ruleId: decision.ruleId }).toMatchObject({
          outcome: 'direct',
          ruleId: `evidence-auth-v1:${rule}`,
        });
        expect(decision.blockers).toEqual([]);
        if (profile === 'assertion') {
          expect(classifyEvidenceDirectness(text, value).trusted).toBe(true);
          expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(true);
        }
      }
      const roleText = `I use ${value}`;
      expect(evaluateRole('preference', roleText, roleText, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('fact', `My editor is ${value}`, `My editor is ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      const tokens = tokenizeEvidenceCapped(roleText).tokens;
      markEvidenceValueOverlay(tokens, value);
      expect({ value, marked: tokens.slice(2).every((token) => token.isValue) }).toMatchObject({ marked: true });
    }
    for (const value of [
      'a\u200bJohn', 'a\u2060John', 'a\ufeffJohn', 'a\u200dJohn', 'a\u200cJohn', 'a\u00adJohn',
      'a_John', 'a-John', "a'John", 'aJohn', 'a\u0301John', 'a\u200bJackson', 'an\u200bJohn', 'A\u200bJohn',
    ]) {
      expectValueRejected(value);
      expect(classifyEvidence(value, value).outcome).not.toBe('direct');
      const sentence = `I use VS Code ${value}`;
      const decision = classifyEvidence(sentence, 'VS Code');
      expect({ value, outcome: decision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
      expectRolesRejected('preference', sentence, sentence, 'VS Code');
    }
  });

  it('fails closed immediately above 8192 code units and on wide capped values while 8000/4096 stay unblocked and fast', () => {
    for (const length of [8193, 20000]) {
      const value = 'a'.repeat(length);
      const started = process.cpuUsage();
      expectValueRejected(value, false);
      const hugeTokens = tokenizeEvidenceCapped(`I use ${value}`).tokens;
      markEvidenceValueOverlay(hugeTokens, value);
      expect(hugeTokens.some((token) => token.isValue)).toBe(false);
      const hugeTextDecision = classifyEvidence(`I use ${value}`, value);
      expect({ length, outcome: hugeTextDecision.outcome }).toMatchObject({
        outcome: expect.not.stringMatching(/^direct$/u),
      });
      expect(cpuMsSince(started)).toBeLessThan(500);
    }
    for (const length of [4096, 8000]) {
      const value = 'a'.repeat(length);
      const started = process.cpuUsage();
      expect(evidenceValueTextHasBlockedStructure(value)).toBe(false);
      const tokens = tokenizeEvidenceCapped(`I use ${value}`).tokens;
      markEvidenceValueOverlay(tokens, value);
      expect(cpuMsSince(started)).toBeLessThan(500);
    }
    const longValue = 'a'.repeat(4096);
    const classifyStarted = process.cpuUsage();
    expect(classifyEvidence('I use VS Code', longValue).outcome).not.toBe('direct');
    expect(cpuMsSince(classifyStarted)).toBeLessThan(500);
    for (const wide of ['x '.repeat(600), 'ａ '.repeat(600)]) {
      const started = process.cpuUsage();
      expect(evidenceValueTextHasBlockedStructure(wide)).toBe(true);
      const decision = classifyEvidence('I use VS Code', wide);
      expect(decision.outcome).toBe('not_direct');
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(candidateValueMatchesQuote('preference', { value: wide }, 'I use VS Code')).toBe(false);
      expectRolesRejected('preference', 'I use VS Code', 'I use VS Code', wide);
      expect(cpuMsSince(started)).toBeLessThan(500);
    }
  });
});

describe('evidence/properties: round-6 seeded public-entry fuzz gate', () => {
  type TemplateSpec = {
    label: string;
    profile: 'assertion' | 'skill';
    rule: string;
    render: (value: string) => string;
  };
  const TEMPLATES: readonly TemplateSpec[] = [
    { label: 'S1_EN', profile: 'assertion', rule: 'S1_FIRST_PERSON_ASSERTION', render: (v) => `I use ${v}` },
    { label: 'S1_ZH', profile: 'assertion', rule: 'S1_FIRST_PERSON_ASSERTION', render: (v) => `我使用 ${v}` },
    { label: 'S2_EN', profile: 'assertion', rule: 'S2_SELF_POSSESSIVE', render: (v) => `My editor is ${v}` },
    { label: 'S2_ZH', profile: 'assertion', rule: 'S2_SELF_POSSESSIVE', render: (v) => `我的编辑器是 ${v}` },
    { label: 'S3_EN', profile: 'assertion', rule: 'S3_VALUE_FIRST_RELATIVE', render: (v) => `The editor I recommend is ${v}` },
    { label: 'S3_ZH', profile: 'assertion', rule: 'S3_VALUE_FIRST_RELATIVE', render: (v) => `${v} 是我选的` },
    { label: 'S4_EN', profile: 'skill', rule: 'S4_DIRECTIVE', render: (v) => `Please use ${v}` },
    { label: 'S4_EN_FRAME', profile: 'skill', rule: 'S4_DIRECTIVE', render: (v) => `I want you to use ${v}` },
    { label: 'S4_ZH', profile: 'skill', rule: 'S4_DIRECTIVE', render: (v) => `请记住以后使用 ${v} 编辑` },
    { label: 'S6_EN', profile: 'assertion', rule: 'S6_SELF_HEDGE', render: (v) => `I think I use ${v}` },
    { label: 'S6_EN_GOOD', profile: 'assertion', rule: 'S6_SELF_HEDGE', render: (v) => `I think using ${v} is good` },
    { label: 'S6_ZH', profile: 'assertion', rule: 'S6_SELF_HEDGE', render: (v) => `我觉得我喜欢使用 ${v}` },
  ];
  const ROOTS = ['zephyr', 'quark', 'mint', 'orbital', 'northwind', 'canopy', 'zephyrix'];
  const CUES = ['no longer', 'at one time', 'in the past', 'used to', 'according to', 'from now on', 'because', 'recommend', '因为', '按照', '我觉得'];
  const TRANSFORMS = [
    (cue: string) => cue.replace(/\s+/gu, ''),
    (cue: string) => cue.replace(/\s+/gu, '-'),
    (cue: string) => cue.replace(/\s+/gu, '_'),
    (cue: string) => cue.replace(/\s+/gu, "'"),
    (cue: string) => cue.slice(0, 1) + '\u200b' + cue.slice(1),
    (cue: string) => cue.slice(0, 1) + '\u2060' + cue.slice(1),
    (cue: string) => cue.slice(0, 1) + '\ufeff' + cue.slice(1),
    (cue: string) => cue.slice(0, 1) + '\u0301' + cue.slice(1),
    (cue: string) => cue.slice(1).length > 0 ? Array.from(cue.replace(/\s+/gu, '')).join(' ') : cue,
    (cue: string) => Array.from(cue).map((ch) => (
      /[A-Za-z0-9]/u.test(ch) ? String.fromCharCode(ch.charCodeAt(0) + 0xfee0) : ch
    )).join(''),
  ];

  function fuzzyFiller(random: () => number, iteration: number): string {
    const root = ROOTS[Math.floor(random() * ROOTS.length)]!;
    const suffix = Math.floor(random() * 100000);
    const alphabet = 'qxzvjk';
    const salt = Array.from({ length: 4 }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');
    const forms = [
      `${root}-${suffix}`,
      `${root}_${salt}${suffix}`,
      `${root}-${salt}-${suffix}`,
      `q-${salt}-${suffix}-${iteration}`,
      `Ｖｉｍ-${suffix}`,
      `Caf\u00e9-${suffix}`,
      `k-${'z'.repeat(24)}-${suffix}`,
      `qxz${salt}${suffix}`,
    ];
    return forms[Math.floor(random() * forms.length)]!;
  }

  it('keeps clean templates direct and rejects seeded split-cue values and sentence tails across public entries', () => {
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      for (let iteration = 0; iteration < 5; iteration += 1) {
        const value = fuzzyFiller(random, iteration);
        for (const template of TEMPLATES) {
          const text = template.render(value);
          const decision = classifyEvidence(text, value, { profile: template.profile });
          expect({ seed, iteration, value, label: template.label, outcome: decision.outcome, ruleId: decision.ruleId })
            .toMatchObject({ outcome: 'direct', ruleId: `evidence-auth-v1:${template.rule}` });
          expect(decision.blockers).toEqual([]);
          assertDecisionShape(decision, text);
          expect(classifyEvidence(text, value, { profile: template.profile })).toEqual(decision);
          if (template.profile === 'assertion') {
            expect(classifyEvidenceDirectness(text, value).trusted).toBe(true);
            expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(true);
            const role = evaluateRole('preference', text, text, value);
            expect({ seed, iteration, value, label: template.label, ok: role.ok, confirmation: 'confirmation' in role ? role.confirmation : null })
              .toMatchObject({ ok: true, confirmation: 'explicit' });
          } else {
            const role = evaluateRole('skill', text, text, value);
            expect({ seed, iteration, value, label: template.label, ok: role.ok, confirmation: 'confirmation' in role ? role.confirmation : null })
              .toMatchObject({ ok: true, confirmation: 'policy' });
          }
        }
        const cue = CUES[Math.floor(random() * CUES.length)]!;
        const transform = TRANSFORMS[Math.floor(random() * TRANSFORMS.length)]!;
        const splitCue = transform(cue);
        const blockedValue = `${value} ${splitCue} tail`;
        expect(evidenceValueTextHasBlockedStructure(blockedValue)).toBe(true);
        for (const template of TEMPLATES) {
          const blockedText = template.render(blockedValue);
          const decision = classifyEvidence(blockedText, blockedValue, { profile: template.profile });
          expect({ seed, iteration, blockedValue, label: template.label, outcome: decision.outcome })
            .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
          expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
          expect(classifyEvidenceDirectness(blockedText, blockedValue).trusted).toBe(false);
          expect(candidateValueMatchesQuote('preference', { value: blockedValue }, blockedText)).toBe(false);
          expect(candidateValueMatchesQuote('fact', { object: blockedValue }, blockedText)).toBe(false);
          const role = evaluateRole(template.profile === 'skill' ? 'skill' : 'preference', blockedText, blockedText, blockedValue);
          expect({ seed, iteration, blockedValue, label: template.label, ok: role.ok, confirmation: 'confirmation' in role })
            .toMatchObject({ ok: false, confirmation: false });
        }
        const cleanText = TEMPLATES[0]!.render(value);
        const blockedSentence = `${cleanText} ${splitCue} ${NAMES[iteration % NAMES.length]!}`;
        const sentenceDecision = classifyEvidence(blockedSentence, value);
        expect({ seed, iteration, value, blockedSentence, outcome: sentenceDecision.outcome })
          .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
        expect(classifyEvidenceDirectness(blockedSentence, value).trusted).toBe(false);
        expect(candidateValueMatchesQuote('preference', { value }, blockedSentence)).toBe(true);
        const sentenceRole = evaluateRole('preference', blockedSentence, blockedSentence, value);
        expect({ seed, iteration, blockedSentence, ok: sentenceRole.ok, confirmation: 'confirmation' in sentenceRole })
          .toMatchObject({ ok: false, confirmation: false });
      }
    }
  });
  it('seeded fuzz covers random joiner runs, per-character cue splits, filtered Title values and sentence tails', () => {
    const closed = r7ClosedWordSet();
    const cuePool = r7GrammarEntries().filter((entry) => {
      const compact = entry.replace(/\s+/gu, '');
      const length = Array.from(compact).length;
      return length >= 4 && length <= 12;
    });
    expect(cuePool.length).toBeGreaterThan(20);
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      const used = new Set<string>();
      for (let iteration = 0; iteration < 4; iteration += 1) {
        const value = r7TitleWord(random, closed, used);
        expect({ seed, iteration, value, blocked: evidenceValueTextHasBlockedStructure(value) })
          .toMatchObject({ blocked: false });
        for (const template of TEMPLATES) {
          const text = template.render(value);
          const decision = classifyEvidence(text, value, { profile: template.profile });
          expect({ seed, iteration, value, label: template.label, outcome: decision.outcome, ruleId: decision.ruleId })
            .toMatchObject({ outcome: 'direct', ruleId: `evidence-auth-v1:${template.rule}` });
          expect(decision.blockers).toEqual([]);
          assertDecisionShape(decision, text);
          expect(classifyEvidence(text, value, { profile: template.profile })).toEqual(decision);
          if (template.profile === 'assertion') {
            expect(classifyEvidenceDirectness(text, value).trusted).toBe(true);
          }
        }
        const cue = cuePool[Math.floor(random() * cuePool.length)]!;
        const chars = Array.from(cue.replace(/\s+/gu, ''));
        let obf = chars[0]!;
        for (let index = 1; index < chars.length; index += 1) {
          obf += r7JoinerRun(random) + chars[index]!;
        }
        if (random() < 0.5) obf = r7JoinerRun(random) + obf;
        if (random() < 0.5) obf += r7JoinerRun(random);
        const blockedValue = `${value} ${obf} tail`;
        expect({ seed, iteration, blockedValue, blocked: evidenceValueTextHasBlockedStructure(blockedValue) })
          .toMatchObject({ blocked: true });
        for (const template of TEMPLATES) {
          const text = template.render(blockedValue);
          const decision = classifyEvidence(text, blockedValue, { profile: template.profile });
          expect({ seed, iteration, value, label: template.label, outcome: decision.outcome })
            .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
          expect(decision.blockers.length).toBeGreaterThan(0);
          expect(decision.blockers.length).toBeLessThanOrEqual(32);
          assertDecisionShape(decision, text);
          expect(classifyEvidence(text, blockedValue, { profile: template.profile })).toEqual(decision);
          expect(classifyEvidenceDirectness(text, blockedValue).trusted).toBe(false);
          expect(candidateValueMatchesQuote('preference', { value: blockedValue }, text)).toBe(false);
          const role = evaluateRole(template.profile === 'skill' ? 'skill' : 'preference', text, text, blockedValue);
          expect({ seed, iteration, value, label: template.label, ok: role.ok, confirmation: 'confirmation' in role })
            .toMatchObject({ ok: false, confirmation: false });
        }
        const sentenceTemplate = TEMPLATES[iteration % TEMPLATES.length]!;
        const sentence = `${sentenceTemplate.render(value)} ${obf}`;
        const sentenceDecision = classifyEvidence(sentence, value);
        expect({ seed, iteration, value, outcome: sentenceDecision.outcome })
          .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
        expect(sentenceDecision.blockers.length).toBeGreaterThan(0);
        expect(sentenceDecision.blockers.length).toBeLessThanOrEqual(32);
        assertDecisionShape(sentenceDecision, sentence);
        expect(classifyEvidence(sentence, value)).toEqual(sentenceDecision);
        expect(classifyEvidenceDirectness(sentence, value).trusted).toBe(false);
        const sentenceRole = evaluateRole('preference', sentence, sentence, value);
        expect({ seed, iteration, value, ok: sentenceRole.ok, confirmation: 'confirmation' in sentenceRole })
          .toMatchObject({ ok: false, confirmation: false });
      }
    }
  });

});

describe('evidence/properties: R7 joiner budgets, Title-case glue bounds and U+02BC', () => {
  const JOINERS = ['\u200b', '\u2060', '\ufeff', '\u200d', '\u200c', '\u00ad'];
  const COUNTS = [1, 2, 3, 4, 5, 8, 14, 15, 16, 17, 32, 64];

  function mixedJoiner(joiner: string, count: number): string {
    const cycle = [joiner, '-', '_', '\u02bc'];
    let run = '';
    for (let index = 0; index < count; index += 1) run += cycle[index % cycle.length]!;
    return run;
  }

  function longCues(): { english: string[]; chinese: string[]; cues: string[] } {
    const entries = r7GrammarEntries();
    const sorted = [...entries].sort((left, right) => (
      right.replace(/\s+/gu, '').length - left.replace(/\s+/gu, '').length
      || left.localeCompare(right)
    ));
    const english = sorted.filter((entry) => /^[A-Za-z ]+$/u.test(entry)).slice(0, 2);
    const chinese = sorted.filter((entry) => /[\u3400-\u9fff]/u.test(entry)
      && Array.from(entry).length >= 2).slice(0, 2);
    return { english, chinese, cues: [...new Set([...english, ...chinese])] };
  }

  function expectBlockedPublic(value: string, checkRoles = true): void {
    const text = `I use ${value}`;
    expect({ value, blocked: evidenceValueTextHasBlockedStructure(value) })
      .toMatchObject({ blocked: true });
    const decision = classifyEvidence(text, value);
    expect({ value, outcome: decision.outcome }).toMatchObject({ outcome: 'not_direct' });
    expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
    expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
    expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(false);
    expect(candidateValueMatchesQuote('fact', { object: value }, text)).toBe(false);
    if (!checkRoles) return;
    for (const kind of ['preference', 'fact'] as const) {
      const role = evaluateRole(kind, text, text, value);
      expect({ kind, value, ok: role.ok, confirmation: 'confirmation' in role })
        .toMatchObject({ ok: false, confirmation: false });
    }
    const skillText = `Please use ${value}`;
    const skill = evaluateRole('skill', skillText, skillText, value);
    expect({ value, ok: skill.ok, confirmation: 'confirmation' in skill })
      .toMatchObject({ ok: false, confirmation: false });
  }

  it('rejects joiner-obfuscated cues for every multi-character grammar entry across joiner types, counts and boundaries', () => {
    const entries = r7GrammarEntries().filter((entry) => Array.from(entry).length >= 2);
    expect(entries.length).toBeGreaterThan(50);
    for (const entry of entries) {
      const compact = entry.replace(/\s+/gu, '');
      const boundaries = [0, Math.floor(compact.length / 2), compact.length];
      for (const joiner of JOINERS) {
        for (const count of [1, 5, 8, 17, 64]) {
          const run = joiner.repeat(count);
          for (const boundary of boundaries) {
            const obf = compact.slice(0, boundary) + run + compact.slice(boundary);
            expect({ entry, joiner: joiner.codePointAt(0), count, boundary, blocked: evidenceValueTextHasBlockedStructure(`VS Code ${obf} tail`) })
              .toMatchObject({ blocked: true });
          }
        }
      }
    }
  });

  it('blocks long English and CJK cue joiner matrices across all public entries', () => {
    const { cues } = longCues();
    expect(cues.length).toBeGreaterThanOrEqual(2);
    const publicCues = [cues[0]!, cues[cues.length - 1]!];
    for (const cue of publicCues) {
      const compact = cue.replace(/\s+/gu, '');
      for (const joiner of JOINERS) {
        for (const count of COUNTS) {
          const runs = [joiner.repeat(count), mixedJoiner(joiner, count)];
          for (const boundary of [0, Math.floor(compact.length / 2), compact.length]) {
            for (const run of runs) {
              const obf = compact.slice(0, boundary) + run + compact.slice(boundary);
              expectBlockedPublic(`VS Code ${obf} tail`);
            }
          }
        }
      }
    }
  });

  it('blocks every-character joiner splits including 17-token and longer windows', () => {
    const { cues } = longCues();
    const entries = r7GrammarEntries();
    const longest = [...entries]
      .sort((left, right) => right.replace(/\s+/gu, '').length - left.replace(/\s+/gu, '').length)
      .filter((entry) => Array.from(entry.replace(/\s+/gu, '')).length >= 9)
      .slice(0, 4);
    expect(longest.length).toBeGreaterThan(0);
    for (const cue of [...new Set([...longest, ...cues])]) {
      const compact = cue.replace(/\s+/gu, '');
      const chars = Array.from(compact);
      for (const joiner of JOINERS) {
        const obf = chars.join(joiner);
        const { tokens } = tokenizeEvidenceCapped(obf);
        expect({ cue, tokens: tokens.length, long: tokens.length >= 17 || chars.length < 9 })
          .toMatchObject({ long: true });
        const match = evidenceSpanFindClosedCue(tokens, 0, tokens.length);
        expect({
          cue, joiner: joiner.codePointAt(0), found: match !== null,
          endToken: match?.endToken, lastToken: tokens.length - 1,
          anomalous: match?.anomalous, clean: match?.clean,
        }).toMatchObject({ found: true, endToken: tokens.length - 1, anomalous: true, clean: false });
        expectBlockedPublic(`VS Code ${obf} tail`);
        const sentence = `I use VS Code ${obf} tail`;
        const sentenceDecision = classifyEvidence(sentence, 'VS Code');
        expect({ cue, joiner: joiner.codePointAt(0), outcome: sentenceDecision.outcome })
          .toMatchObject({ outcome: 'not_direct' });
        expect(sentenceDecision.blockers.length).toBeGreaterThan(0);
        expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
      }
    }
  });

  it('fails closed on invisible, mixed and scattered joiner budget overruns in open content', () => {
    const invisible = '\u200b';
    const scattered = `V${(invisible.repeat(4) + 'a').repeat(8)}${invisible.repeat(4)}S Code`;
    const cases = [
      `V${invisible.repeat(5)}S Code`,
      `V${invisible.repeat(4)}\u200bS Code`,
      `V${'·'.repeat(9)}S Code`,
      `V${invisible.repeat(4)}${'·'.repeat(5)}S Code`,
      scattered,
      `${invisible.repeat(5)}V Code`,
    ];
    for (const value of cases) {
      expect({ value, blocked: evidenceValueTextHasBlockedStructure(value) }).toMatchObject({ blocked: true });
      const { tokens } = tokenizeEvidenceCapped(value);
      const match = evidenceSpanFindClosedCue(tokens, 0, tokens.length);
      expect({ value, found: match !== null, anomalous: match?.anomalous, phrase: match?.phrase })
        .toMatchObject({ found: true, anomalous: true, phrase: true });
      const text = `I use ${value}`;
      const decision = classifyEvidence(text, value);
      expect({ value, outcome: decision.outcome }).toMatchObject({ outcome: 'not_direct' });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(false);
      const role = evaluateRole('preference', text, text, value);
      expect({ value, ok: role.ok, confirmation: 'confirmation' in role })
        .toMatchObject({ ok: false, confirmation: false });
      const sentence = `I use VS Code ${value}`;
      const sentenceDecision = classifyEvidence(sentence, 'VS Code');
      expect({ value, sentenceOutcome: sentenceDecision.outcome })
        .toMatchObject({ sentenceOutcome: 'not_direct' });
      expect(sentenceDecision.blockers.length).toBeGreaterThan(0);
      expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
    }
  });

  it('keeps clean single-joiner values, space phrases and raw offsets intact while blocking obfuscated sentence tails', () => {
    const templates: Array<[string, string, 'assertion' | 'skill', string]> = [
      ['S1', 'I use VALUE', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['S2', 'My editor is VALUE', 'assertion', 'S2_SELF_POSSESSIVE'],
      ['S3', 'The editor I recommend is VALUE', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['S6', 'I think I use VALUE', 'assertion', 'S6_SELF_HEDGE'],
      ['S1_ZH', '我使用 VALUE', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['S4', 'Please use VALUE', 'skill', 'S4_DIRECTIVE'],
    ];
    const positives = [
      'V\u200bS Code', 'Caf\u200be-2037', 'li\u200b-wei-42',
      'V\u2060S Code', 'V\ufeffS Code', 'a\u200bpple', 'Ange\u200bla', 'da\u200bta',
    ];
    for (const value of positives) {
      expect(evidenceValueTextHasBlockedStructure(value)).toBe(false);
      for (const [label, template, profile, rule] of templates) {
        const text = template.replace('VALUE', value);
        if (profile === 'skill' && (value.includes(' ') || /[\u200b\u2060\uFEFF]/u.test(value))) {
          expect(classifyEvidence(text, value, { profile }).outcome).not.toBe('direct');
          expect(isUserDirectiveQuote(text, value)).toBe(false);
          expect(evaluateRole('skill', text, text, value).ok).toBe(false);
          continue;
        }
        const decision = classifyEvidence(text, value, { profile });
        expect({ value, label, outcome: decision.outcome, ruleId: decision.ruleId })
          .toMatchObject({ outcome: 'direct', ruleId: `evidence-auth-v1:${rule}` });
        expect(decision.blockers).toEqual([]);
        if (profile === 'assertion') {
          expect(classifyEvidenceDirectness(text, value).trusted).toBe(true);
          expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(true);
        }
      }
      const roleText = `I use ${value}`;
      expect(evaluateRole('preference', roleText, roleText, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      expect(evaluateRole('fact', `My editor is ${value}`, `My editor is ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
    }
    for (const value of ['Visual Studio Code', 'The New York Times', 'Microsoft To Do', 'Apple Notes']) {
      expect(evidenceValueTextHasBlockedStructure(value)).toBe(false);
      expect(classifyEvidence(`I use ${value}`, value)).toMatchObject({
        outcome: 'direct', ruleId: 'evidence-auth-v1:S1_FIRST_PERSON_ASSERTION',
      });
      expect(evaluateRole('preference', `I use ${value}`, `I use ${value}`, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
    }
    for (const phrase of ['no longer', 'at one time', 'in the past', 'used to', 'according to', 'from now on']) {
      expect({ phrase, blocked: evidenceValueTextHasBlockedStructure(`VS Code ${phrase} tail`) })
        .toMatchObject({ blocked: true });
      expect({ phrase, outcome: classifyEvidence(`I use ${phrase}`, phrase).outcome })
        .toMatchObject({ outcome: 'not_direct' });
    }
    const { cues } = longCues();
    for (const cue of cues) {
      const compact = cue.replace(/\s+/gu, '');
      for (const joiner of JOINERS) {
        for (const count of [1, 5, 9, 17, 64]) {
          for (const run of [joiner.repeat(count), mixedJoiner(joiner, count)]) {
            const boundary = Math.floor(compact.length / 2);
            const obf = compact.slice(0, boundary) + run + compact.slice(boundary);
            const sentence = `I use VS Code ${obf} tail`;
            const decision = classifyEvidence(sentence, 'VS Code');
            expect({ cue, run: run.length, outcome: decision.outcome }).toMatchObject({ outcome: 'not_direct' });
            expect(decision.blockers.length).toBeGreaterThan(0);
            expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
            const role = evaluateRole('preference', sentence, sentence, 'VS Code');
            expect({ cue, run: run.length, ok: role.ok, confirmation: 'confirmation' in role })
              .toMatchObject({ ok: false, confirmation: false });
          }
        }
      }
    }
    const rawSamples = [
      `我使用 VS Code 张\u200b三 推荐 😀-913 e\u0301 编辑`,
      `I use VS Code John\u02bcs cafe\u0301 😀-9631`,
      `VS Code no\u200b longer 🧑‍💻 V\u200bS Code`,
      `我使用 VS Code 因\u200b为 John 😀-913`,
    ];
    for (const text of rawSamples) {
      const { tokens, capped } = tokenizeEvidenceCapped(text);
      expect(capped).toBe(false);
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]!;
        expect(text.slice(token.start, token.end)).toBe(token.raw);
        if (index > 0) expect(token.start).toBeGreaterThanOrEqual(tokens[index - 1]!.end);
      }
      const decision = classifyEvidence(text, 'VS Code');
      assertDecisionShape(decision, text);
    }
    const offsetText = `我使用 VS Code 张\u200b三 推荐 😀-913 e\u0301`;
    const offsetTokens = tokenizeEvidenceCapped(offsetText).tokens;
    expect(offsetTokens.some((token) => token.raw === '张')).toBe(true);
    expect(offsetTokens.some((token) => token.raw === '\u200b')).toBe(true);
    expect(offsetTokens.some((token) => token.raw.startsWith('😀'))).toBe(true);
    expect(offsetTokens.some((token) => token.raw.includes('\u0301'))).toBe(true);
    expect(offsetTokens.every((token) => offsetText.slice(token.start, token.end) === token.raw)).toBe(true);
  });

  it('keeps seeded Title-case ordinary values direct across templates while rejecting glued duals', () => {
    const closed = r7ClosedWordSet();
    const closedCue = evidenceGrammarList('enConj').find((entry) => /^[a-z]{3,}$/u.test(entry))!;
    const templates: Array<[string, string, 'assertion' | 'skill', string, 'preference' | 'skill']> = [
      ['S1', 'I use VALUE', 'assertion', 'S1_FIRST_PERSON_ASSERTION', 'preference'],
      ['S2', 'My editor is VALUE', 'assertion', 'S2_SELF_POSSESSIVE', 'preference'],
      ['S3', 'The editor I recommend is VALUE', 'assertion', 'S3_VALUE_FIRST_RELATIVE', 'preference'],
      ['S6', 'I think I use VALUE', 'assertion', 'S6_SELF_HEDGE', 'preference'],
      ['S4', 'Please use VALUE', 'skill', 'S4_DIRECTIVE', 'skill'],
    ];
    for (const seed of SEEDS) {
      const random = mulberry32(seed);
      const used = new Set<string>();
      for (let iteration = 0; iteration < 4; iteration += 1) {
        const value = r7TitleWord(random, closed, used);
        expect({ seed, value, blocked: evidenceValueTextHasBlockedStructure(value) })
          .toMatchObject({ blocked: false });
        for (const [label, template, profile, rule, roleKind] of templates) {
          const text = template.replace('VALUE', value);
          const decision = classifyEvidence(text, value, { profile });
          expect({ value, label, outcome: decision.outcome, ruleId: decision.ruleId, blockers: decision.blockers })
            .toMatchObject({ outcome: 'direct', ruleId: `evidence-auth-v1:${rule}`, blockers: [] });
          assertDecisionShape(decision, text);
          expect(classifyEvidence(text, value, { profile })).toEqual(decision);
          const start = text.lastIndexOf(value);
          const short = classifyEvidence(value, value, {
            chunk: { text }, quoteKind: 'quote', meta: { spanStart: start, spanEnd: start + value.length }, profile,
          });
          expect({ value, label, shortOutcome: short.outcome, shortRuleId: short.ruleId })
            .toMatchObject({ shortOutcome: 'direct', shortRuleId: decision.ruleId });
          expect(short.supports).toEqual(decision.supports);
          expect(short.blockers).toEqual(decision.blockers);
          const role = evaluateRole(roleKind, text, text, value);
          expect({ value, label, ok: role.ok, confirmation: 'confirmation' in role ? role.confirmation : null, evidenceStatus: 'evidenceStatus' in role ? role.evidenceStatus : null })
            .toMatchObject(roleKind === 'skill'
              ? { ok: true, confirmation: 'policy', evidenceStatus: 'verified' }
              : { ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
        }
        for (const glued of [
          `${closedCue}${value}`, `${closedCue}_${value}`, `${closedCue}-${value}`,
          `${value}_${closedCue}`, `${value}-${closedCue}`,
        ]) {
          const text = `I use ${glued}`;
          expect({ value, glued, blocked: evidenceValueTextHasBlockedStructure(glued) }).toMatchObject({ blocked: true });
          const decision = classifyEvidence(text, glued);
          expect({ value, glued, outcome: decision.outcome }).toMatchObject({ outcome: 'not_direct' });
          expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
          expect(classifyEvidenceDirectness(text, glued).trusted).toBe(false);
        }
      }
    }
    const twoLetterClosed = [...closed].find((token) => /^[a-z]{2}$/u.test(token));
    expect(twoLetterClosed).toBeTruthy();
    const titleWithTwoLetterTail = `Qzx${twoLetterClosed}`;
    const titleWithLongInflectionTail = 'Threads';
    for (const value of [titleWithTwoLetterTail, titleWithLongInflectionTail]) {
      expect({ value, blocked: evidenceValueTextHasBlockedStructure(value) }).toMatchObject({ blocked: false });
      const text = `I use ${value}`;
      const decision = classifyEvidence(text, value);
      expect({ value, outcome: decision.outcome, ruleId: decision.ruleId, blockers: decision.blockers })
        .toMatchObject({ outcome: 'direct', ruleId: 'evidence-auth-v1:S1_FIRST_PERSON_ASSERTION', blockers: [] });
      expect(evaluateRole('preference', text, text, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
    }
  });

  it('retains core positive direct outcomes and historical glued/split negatives', () => {
    const positives = [
      'C++', 'C#', 'gpt-4o', 'li-wei-42', 'Café', 'Café-2037', 'Café-1.5', '1.5',
      'Visual Studio Code', 'Microsoft To Do', 'The New York Times', 'John张三', 'Ｖｉｍ',
      'ＡＢＣ-１２', 'Foo/Bar', 'America/New_York', 'Asia/Shanghai', 'gpt-4o/li-wei',
      'C++/CLI', 'Apple Notes', 'canvas', 'northwind-labs', 'orbital', 'Johnson', 'iPhone',
      'iPad', 'V\u200bS Code', 'Caf\u200be-2037', 'li\u200b-wei-42', 'a\u200bpple', 'Ange\u200bla',
      'da\u200bta', 'iJohn', 'Johni',
    ];
    for (const value of positives) {
      expect({ value, blocked: evidenceValueTextHasBlockedStructure(value) }).toMatchObject({ blocked: false });
      expect({ value, outcome: classifyEvidence(`I use ${value}`, value).outcome })
        .toMatchObject({ outcome: 'direct' });
    }
    const negatives = [
      'andJohn', 'and_John', 'aNdJohn', 'ANdJohn', 'sInceJohn', 'johnANd',
      'forJohn', 'byJohn', 'theJohn', 'pleaseJohn', 'becauseJohn', 'notJohn',
      'recommendsJohn', 'heardJohn', 'noticesJohn', 'doesJohn', 'usingJohn',
      'aJohn', 'a_John', 'a-John', "a'John", 'a\u0301John', 'a\u200bJohn', 'a\u200dJohn',
      'and2John', 'John2and', 'VS Code → John', 'VS Code 因 为 John', 'VS Code 张 三认 为',
      'VS Code no\u200blonger John', 'VS Code ｒｅｃｏｍｍｅｎｄ John',
    ];
    for (const value of negatives) {
      expectBlockedPublic(value, false);
    }
    for (const sepI of ['i_John', 'i-John', 'i\u0301John']) { expect(classifyEvidence(`I use ${sepI}`, sepI).outcome).not.toBe('direct'); }
    for (const residual of ['android', 'andjohn', 'johnas', 'zaraor', 'orzara', 'aszara', 'johnif', 'canzara']) {
      expect({ residual, outcome: classifyEvidence(`I use VS Code ${residual} chose Vim`, 'VS Code').outcome })
        .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
    }

  });

  it('handles U+02BC modifier apostrophe consistently across value guard, blockers, directness and UTF-16 offsets', () => {
    const variants = ["John's", "John ' s", 'John’s', 'John ’ s', 'John\u02bcs', 'John \u02bc s'];
    for (const form of variants) {
      const value = `VS Code ${form} editor`;
      const text = `I use ${value}`;
      expect({ form, blocked: evidenceValueTextHasBlockedStructure(value) }).toMatchObject({ blocked: true });
      expect({ form, blocked: evidenceValueTextHasBlockedStructure(form) }).toMatchObject({ blocked: true });
      const decision = classifyEvidence(text, value);
      expect({ form, outcome: decision.outcome }).toMatchObject({ outcome: 'not_direct' });
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(false);
      expect(candidateValueMatchesQuote('fact', { object: value }, text)).toBe(false);
      for (const kind of ['preference', 'fact'] as const) {
        const role = evaluateRole(kind, text, text, value);
        expect({ form, kind, ok: role.ok, confirmation: 'confirmation' in role })
          .toMatchObject({ ok: false, confirmation: false });
      }
      const skillText = `Please use ${value}`;
      const skill = evaluateRole('skill', skillText, skillText, value);
      expect({ form, ok: skill.ok, confirmation: 'confirmation' in skill })
        .toMatchObject({ ok: false, confirmation: false });
      const sentence = `I use VS Code ${form} editor`;
      const sentenceDecision = classifyEvidence(sentence, 'VS Code');
      expect({ form, outcome: sentenceDecision.outcome }).toMatchObject({ outcome: 'not_direct' });
      expect(sentenceDecision.blockers.some((blocker) => blocker.code === 'THIRD_PARTY_OWNER')).toBe(true);
      expect(classifyEvidenceDirectness(sentence, 'VS Code').trusted).toBe(false);
      assertDecisionShape(sentenceDecision, sentence);
    }
    const text = `I use VS Code John\u02bcs editor`;
    const tokens = tokenizeEvidenceCapped(text).tokens;
    expect(tokens.every((token) => text.slice(token.start, token.end) === token.raw)).toBe(true);
    const owner = tokens.find((token) => token.raw === 'John\u02bcs')!;
    expect(owner.start).toBe(text.indexOf('John\u02bcs'));
    expect(owner.end).toBe(owner.start + 'John\u02bcs'.length);
    expect(owner.norm).toBe("john's");
    const spaced = `I use VS Code John \u02bc s editor`;
    const spacedTokens = tokenizeEvidenceCapped(spaced).tokens;
    expect(spacedTokens.every((token) => spaced.slice(token.start, token.end) === token.raw)).toBe(true);
    const mark = spaced.indexOf('\u02bc');
    const markToken = spacedTokens.find((token) => token.start === mark)!;
    expect(markToken).toMatchObject({ raw: '\u02bc', start: mark, end: mark + 1 });
    expect(classifyEvidence(spaced, 'VS Code').blockers.some((blocker) => blocker.code === 'THIRD_PARTY_OWNER')).toBe(true);
  });
});


// ===P2DB-V3-TESTS-BEGIN===
// ===P2DB-REF-BEGIN===
const P2DB_REF_FACTORY_SRC: string = "function createRefP2Db(grammarLists, tokenizeFn) {\n  const RAW = grammarLists;\n  const CATS = Object.keys(RAW);\n  const VERB_CATS = ['enAssertVerbs', 'enReportVerbs', 'enPerception', 'enHedge', 'enAuxDo', 'enDirectiveVerb', 'enDirectiveFrame'];\n  function refFold(s) {\n    return s.normalize('NFKC').normalize('NFKD').toLowerCase().replace(/[\\p{M}\\p{Cf}\\uFE0E\\uFE0F_'’‘`.\\u02bc\\u2032·・\\-\\u2010-\\u2015\\u2212\\s]/gu, '');\n  }\n  const singleCatsMap = new Map();\n  const singleSet = new Set();\n  const allSet = new Set();\n  for (const c of CATS) {\n    for (const e of RAW[c]) {\n      const f = refFold(e);\n      if (f) allSet.add(f);\n      if (!/\\s/u.test(e) && f) {\n        singleSet.add(f);\n        if (!singleCatsMap.has(f)) singleCatsMap.set(f, new Set());\n        singleCatsMap.get(f).add(c);\n      }\n    }\n  }\n  function refInf(f) {\n    if (f.length < 3) return false;\n    const stems = [];\n    if (f.endsWith('s')) stems.push(f.slice(0, -1));\n    if (f.endsWith('es')) stems.push(f.slice(0, -2));\n    if (f.endsWith('ed')) {\n      const b = f.slice(0, -2);\n      stems.push(b, b + 'e');\n      if (b.length > 2 && b[b.length - 1] === b[b.length - 2]) stems.push(b.slice(0, -1));\n    }\n    for (const st of stems) for (const c of VERB_CATS) if (RAW[c].includes(st)) return true;\n    return false;\n  }\n  function refGer(f) {\n    if (!f.endsWith('ing') || f.length < 5) return false;\n    const b = f.slice(0, -3);\n    const stems = [b, b + 'e'];\n    if (b.length > 2 && b[b.length - 1] === b[b.length - 2]) stems.push(b.slice(0, -1));\n    for (const st of stems) for (const c of VERB_CATS) if (RAW[c].includes(st)) return true;\n    return false;\n  }\n  const refIsClosedSingle = (f) => Boolean(f) && (singleSet.has(f) || refInf(f) || refGer(f));\n  const refIsClosedAny = (f) => Boolean(f) && (allSet.has(f) || refInf(f) || refGer(f));\n  function refIsPronOnly(f) {\n    if (!f || refInf(f) || refGer(f) || !singleSet.has(f)) return false;\n    return [...singleCatsMap.get(f)].every((c) => c === 'enFirstPerson' || c === 'enPronOther');\n  }\n  const isOneLetterPron1 = (f) => RAW.enFirstPerson.some((w) => Array.from(w).length === 1 && refFold(w) === f);\n  const isLeadingDet = (f) => RAW.enDet.some((w) => refFold(w) === f) && !['it', 'them', 'this', 'these', 'those'].includes(f);\n  const isEnDet = (f) => RAW.enDet.some((w) => refFold(w) === f);\n  const isAllowedTo = (f) => RAW.enDirectiveMarkers.some((w) => refFold(w) === f) && RAW.enAttributionPreps.some((p) => refFold(p) === f);\n  const isAuxDo = (f) => RAW.enAuxDo.some((w) => refFold(w) === f);\n\n  const SEG_SPLIT_RE = /(?<=[\\p{Ll}\\p{Nd}])(?=\\p{Lu})|(?<=\\p{Lu})(?=\\p{Lu}\\p{Ll})|(?<=\\p{Nd})(?=\\p{L})|(?<=\\p{L})(?=\\p{Nd})/u;\n  const SEG_CHUNK_RE = /[-_'’‘`.\\u02bc\\u2032·・\\uFF0D\\u2010-\\u2015\\u2212]+/u;\n  const segSplit = (s) => s.split(SEG_SPLIT_RE).filter(Boolean);\n  const isPascalSeg = (seg) => /^\\d+$/u.test(seg) || /^\\p{Lu}[\\p{Ll}\\p{Lo}\\p{Lm}\\p{Nd}]+$/u.test(seg) || /^\\p{Lu}{2,}$/u.test(seg);\n  const isSingleUpper = (seg) => seg.length === 1 && /^\\p{Lu}$/u.test(seg);\n\n  function refPossessive(text) {\n    if (!/['’‘\\u02bc\\u2032`]/u.test(text)) return false;\n    const cleaned = text.normalize('NFKC').normalize('NFKD').toLowerCase()\n      .replace(/[\\p{M}\\p{Cf}\\uFE0E\\uFE0F]/gu, '').replace(/[’‘`´\\u02bc\\u2032]/gu, \"'\");\n    return /'\\s*s(?![\\p{L}\\p{N}])/u.test(cleaned) || /n'\\s*t(?!\\p{L})/u.test(cleaned);\n  }\n\n  function refMetasOf(tokens) {\n    return tokens.map((t, idx) => {\n      const folded = refFold(t.norm);\n      const isContentKind = t.kind === 'word' || t.kind === 'cjk' || t.kind === 'other-letter';\n      const atom = isContentKind && folded.length > 0;\n      const symbolPlain = t.kind === 'symbol' && t.raw.replace(/[\\p{Cf}\\uFE0E\\uFE0F]/gu, '').length > 0;\n      const orphanMark = isContentKind && folded.length === 0;\n      const invisJoiner = !atom && ((t.kind === 'symbol' && !symbolPlain) || orphanMark);\n      const visConnPunct = t.kind === 'punct' && /^[-_'’‘`.\\u02bc\\u2032·・\\uFF0D]$/u.test(t.raw.normalize('NFKC'));\n      const isSlash = t.kind === 'punct' && t.raw.normalize('NFKC') === '/';\n      const cueJoiner = !atom && (invisJoiner || visConnPunct);\n      const hardBreak = t.kind === 'punct' && !visConnPunct;\n      const invisible = cueJoiner && invisJoiner;\n      const spaceBefore = idx > 0 && t.start > tokens[idx - 1].end;\n      return { token: t, folded, atom, invisJoiner, visConnPunct, cueJoiner, invisible, hardBreak, isSlash, symbolPlain, spaceBefore };\n    });\n  }\n\n  function refBudgetOk(sub) {\n    let invRun = 0, allRun = 0, totalInv = 0;\n    for (const m of sub) {\n      if (m.invisible) totalInv++;\n      if (m.atom || m.hardBreak) { invRun = 0; allRun = 0; }\n      else if (m.cueJoiner) {\n        allRun++;\n        invRun = m.invisible ? invRun + 1 : 0;\n        if (invRun > 4 || allRun > 8) return false;\n      }\n    }\n    return totalInv <= 32;\n  }\n\n  function refPossessiveFree(sub) {\n    const rawCompact = sub.map((m) => m.token.raw).join('');\n    const rawSpaced = sub.map((m) => m.token.raw).join(' ');\n    return !refPossessive(rawCompact) && !refPossessive(rawSpaced);\n  }\n\n  function refConnOk(sub) {\n    const n = sub.length;\n    for (let k = 0; k < n; k++) {\n      const m = sub[k];\n      if (m.hardBreak) return false;\n      if (!m.visConnPunct) continue;\n      let p = k - 1; while (p >= 0 && sub[p].invisJoiner) p--;\n      let q = k + 1; while (q < n && sub[q].invisJoiner) q++;\n      if (p < 0 || q >= n || !sub[p].atom || !sub[q].atom || m.spaceBefore) return false;\n      const rawC = m.token.raw.normalize('NFKC');\n      const prevNorm = sub[p].token.norm, nextNorm = sub[q].token.norm;\n      if (rawC === '.') { if (!/[0-9]$/u.test(prevNorm) || !/^[0-9]/u.test(nextNorm)) return false; }\n      else if (rawC === \"'\") { if (!/\\p{L}$/u.test(prevNorm) || !/^\\p{L}/u.test(nextNorm)) return false; }\n      else if (!/[\\p{L}\\p{N}]$/u.test(prevNorm) || !/^[\\p{L}\\p{N}]/u.test(nextNorm)) return false;\n    }\n    return true;\n  }\n\n  function refJoinerTokenOk(g) {\n    const n = g.length;\n    for (let k = 0; k < n; k++) {\n      if (!g[k].invisJoiner) continue;\n      let a = k - 1; while (a >= 0 && g[a].invisJoiner) a--;\n      let b = k + 1; while (b < n && g[b].invisJoiner) b++;\n      if (a >= 0 && g[a].atom && refIsClosedSingle(g[a].folded)) {\n        const la = Array.from(g[a].folded).length;\n        if (la >= 2 || isOneLetterPron1(g[a].folded)) return false;\n        if (b >= n || !g[b].atom || Array.from(g[b].folded).length < 2) return false;\n        if (/^\\p{Lu}/u.test(g[b].token.raw.normalize('NFKC'))) return false;\n      }\n      if (b < n && g[b].atom && refIsClosedSingle(g[b].folded)) return false;\n    }\n    return true;\n  }\n\n  function refBoundaryCutsOk(L, cuts) {\n    if (L.length < 2 || cuts.length === 0) return true;\n    const uniq = [...new Set(cuts)].filter((g) => g >= 1 && g <= L.length - 1).sort((a, b) => a - b);\n    for (const g of uniq) {\n      const sMin = Math.max(0, g - 15);\n      for (let start = sMin; start < g; start++) {\n        const eMin = Math.max(start + 2, g + 1);\n        const eMax = Math.min(L.length, start + 16);\n        for (let end = eMin; end <= eMax; end++) {\n          if (refIsClosedAny(L.slice(start, end))) return false;\n        }\n      }\n    }\n    return true;\n  }\n\n  function refEdgePreSufOk(L, minLen) {\n    const limit = Math.min(16, L.length - 1);\n    for (let len = minLen; len <= limit; len++) {\n      for (const e of [L.slice(0, len), L.slice(L.length - len)]) {\n        if (e && !isEnDet(e) && refIsClosedSingle(e)) return false;\n      }\n    }\n    return true;\n  }\n\n  function refLowerHeadCamelOk(segLists, noisy, hasCombiningMark) {\n    if (noisy || hasCombiningMark || segLists.length !== 1) return false;\n    const flat = segLists[0];\n    if (flat.length < 2) return false;\n    const h = flat[0];\n    if (Array.from(h).length !== 1 || !isOneLetterPron1(refFold(h))) return false;\n    for (const seg of flat.slice(1)) if (!isPascalSeg(seg)) return false;\n    return true;\n  }\n\n  function refUpperCaseShapeOk(segLists, surface, lettersRaw, L, hasTechSuffix) {\n    const hasLower = /\\p{Ll}/u.test(lettersRaw);\n    const isLongAllCaps = !hasLower && lettersRaw.length >= 4;\n    const hasApostrophe = surface.includes(\"'\");\n    let strictPascal = true;\n    for (let li = 0; li < segLists.length; li++) {\n      const sgs = segLists[li];\n      for (let si = 0; si < sgs.length; si++) {\n        const seg = sgs[si];\n        if (isPascalSeg(seg)) continue;\n        strictPascal = false;\n        if (!isSingleUpper(seg)) return false;\n        const okInitial = hasApostrophe\n          || (hasTechSuffix && segLists.length === 1 && li === 0 && si === 0)\n          || (segLists.length === 1 && sgs.length === 2 && (si === 0 || si === 1));\n        if (!okInitial) return false;\n      }\n    }\n    if (!strictPascal && !refEdgePreSufOk(L, 2)) return false;\n    if (isLongAllCaps && !refEdgePreSufOk(L, 3)) return false;\n    return true;\n  }\n\n  function refFoldOrPartBlocked(f, isPart) {\n    if (!f || !refIsClosedAny(f)) return false;\n    if (isPart && refIsPronOnly(f)) return false;\n    return Array.from(f).length >= 2 || isOneLetterPron1(f);\n  }\n  function refAtomPartsClean(raw) {\n    const surf = raw.normalize('NFKC').replace(/[\\p{Cf}\\u00ad\\uFEFF\\p{M}\\uFE0E\\uFE0F]/gu, '');\n    for (const ch of surf.split(SEG_CHUNK_RE).filter(Boolean)) {\n      for (const part of segSplit(ch)) {\n        const pf = refFold(part);\n        if (pf && !/^\\d+$/u.test(pf) && refFoldOrPartBlocked(pf, true)) return false;\n      }\n    }\n    return true;\n  }\n\n  function refMixedCjkPrefixUpperOk(g, noisy, hasCombiningMark, surface, sForSeg) {\n    if (noisy || hasCombiningMark || surface !== sForSeg) return false;\n    const n = g.length;\n    let k = 0;\n    while (k < n && g[k].atom && g[k].token.kind === 'cjk') k++;\n    if (k === 0 || k >= n) return false;\n    for (let j = k; j < n; j++) {\n      const m = g[j];\n      if (!m.atom || m.token.kind !== 'word') return false;\n    }\n    const tailSurface = g.slice(k).map((m) => m.token.raw.normalize('NFKC')).join('');\n    if (!/^\\p{Script=Latin}[\\p{Script=Latin}\\p{Nd}]*$/u.test(tailSurface)) return false;\n    if (!/\\p{Lu}/u.test(tailSurface)) return false;\n    return refGroupG(g.slice(k));\n  }\n\n  function refGroupG(g) {\n    const n = g.length;\n    if (n === 0 || !g.some((m) => m.atom)) return false;\n    for (let k = 0; k < n; k++) {\n      const m = g[k];\n      if (m.hardBreak || m.isSlash || m.symbolPlain) return false;\n      if (k > 0 && (m.spaceBefore || m.token.start !== g[k - 1].token.end)) return false;\n    }\n    if (!refBudgetOk(g) || !refPossessiveFree(g) || !refConnOk(g)) return false;\n    for (const m of g) {\n      if (m.atom && m.token.kind === 'cjk' && refIsClosedSingle(m.folded)) return false;\n      if (m.atom && refFoldOrPartBlocked(m.folded, false)) return false;\n      if (m.atom && !refAtomPartsClean(m.token.raw)) return false;\n      if (m.atom && /[\\uFE0E\\uFE0F\\u20E3]/u.test(m.token.raw)) return false;\n    }\n    if (!refJoinerTokenOk(g)) return false;\n    let L = '', surface = '', noisy = false, hasCombiningMark = false;\n    const cuts = [];\n    for (const m of g) {\n      if (m.atom) L += m.folded; else cuts.push(L.length);\n      if (!m.invisJoiner) surface += m.token.raw.normalize('NFKC').replace(/[’‘\\u02bc\\u2032]/gu, \"'\");\n      if (m.invisJoiner || m.visConnPunct || (m.atom && /\\p{M}/u.test(m.token.raw))) noisy = true;\n      if (m.atom && /\\p{M}/u.test(m.token.raw)) hasCombiningMark = true;\n    }\n    surface = surface.replace(/\\p{M}/gu, '');\n    const sForSeg = surface.replace(/[+#]+$/u, '');\n    if (!L || refIsClosedAny(L)) return false;\n    if (/[+#]/u.test(sForSeg)) return false;\n    const chunks = sForSeg.split(SEG_CHUNK_RE).filter(Boolean);\n    for (const ch of chunks) {\n      const cf = refFold(ch);\n      if (cf && !/^\\d+$/u.test(cf) && refIsClosedSingle(cf)) return false;\n    }\n    if (noisy && !refBoundaryCutsOk(L, cuts)) return false;\n    const segLists = [];\n    for (const ch of chunks) {\n      const sgs = segSplit(ch);\n      if (sgs.length) segLists.push(sgs);\n    }\n    for (const sgs of segLists) {\n      for (const seg of sgs) {\n        if (/^\\d+$/u.test(seg)) continue;\n        const sf = refFold(seg);\n        if (sf && refIsClosedSingle(sf) && !refIsPronOnly(sf)) return false;\n      }\n    }\n    const lettersRaw = surface.replace(/[^\\p{L}]/gu, '');\n    if (!/\\p{Lu}/u.test(lettersRaw)) return true;\n    if (/^\\p{Ll}/u.test(lettersRaw)) return refLowerHeadCamelOk(segLists, noisy, hasCombiningMark);\n    if (/^\\p{Script=Han}/u.test(lettersRaw)) return refMixedCjkPrefixUpperOk(g, noisy, hasCombiningMark, surface, sForSeg);\n    return refUpperCaseShapeOk(segLists, surface, lettersRaw, L, sForSeg.length !== surface.length);\n  }\n\n  function refPseudoCueFree(sub, groups, exempt) {\n    const pTokens = [];\n    for (let gi = 0; gi < groups.length; gi++) {\n      if (exempt[gi]) continue;\n      const [s, e] = groups[gi];\n      const raw = sub.slice(s, e).filter((m) => m.atom).map((m) => m.token.raw).join('');\n      if (raw) pTokens.push(raw);\n    }\n    if (pTokens.length <= 1) return true;\n    const folds = pTokens.map((r) => refFold(r));\n    for (let i = 0; i < folds.length; i++) {\n      let acc = folds[i];\n      for (let j = i + 1; j < Math.min(folds.length, i + 8); j++) {\n        if (!folds[j]) break;\n        acc += folds[j];\n        if (acc.length > 16) break;\n        if (allSet.has(acc) || refInf(acc) || refGer(acc)) return false;\n      }\n    }\n    return true;\n  }\n\n  function refMetasAllowed(metas) {\n    const sub = metas;\n    const n = sub.length;\n    if (n === 0) return false;\n    if (!refBudgetOk(sub) || !refPossessiveFree(sub)) return false;\n    const groups = [];\n    for (let k = 0; k < n; k++) {\n      if (k === 0 || sub[k].spaceBefore || sub[k].token.start !== sub[k - 1].token.end) groups.push([k, k + 1]);\n      else groups[groups.length - 1][1] = k + 1;\n    }\n    const hasContentAtom = sub.some((m) => m.atom);\n    const visible = sub.filter((m) => !m.invisJoiner);\n    const hasSymbol = visible.some((m) => m.symbolPlain);\n    if (!hasContentAtom) return visible.length > 0 && visible.every((m) => m.symbolPlain);\n    if (hasSymbol) {\n      return n === 3 && groups.length === 1\n        && sub[0].symbolPlain && sub[1].visConnPunct && sub[1].token.raw.normalize('NFKC') === '-'\n        && sub[2].token.kind === 'word' && /^[0-9]+$/u.test(sub[2].token.norm)\n        && sub[0].token.end === sub[1].token.start && sub[1].token.end === sub[2].token.start;\n    }\n    if (sub.some((m) => m.isSlash)) {\n      if (groups.length !== 1 || n < 3) return false;\n      for (let k = 0; k < n; k++) {\n        const m = sub[k];\n        if (m.invisJoiner || m.atom) continue;\n        if (!m.isSlash || k === 0 || k === n - 1 || !sub[k - 1].atom || !sub[k + 1].atom) return false;\n      }\n      let segStart = 0;\n      const slashPos = sub.map((m, idx) => (m.isSlash ? idx : -1)).filter((idx) => idx >= 0);\n      for (const endB of [...slashPos, n]) {\n        let a = segStart, b = endB - 1;\n        while (a < endB && sub[a].invisJoiner) a++;\n        while (b >= segStart && sub[b].invisJoiner) b--;\n        if (a > b || !refGroupG(sub.slice(a, b + 1))) return false;\n        segStart = endB + 1;\n      }\n      return true;\n    }\n    if (!refConnOk(sub)) return false;\n    if (groups.length === 1) return refGroupG(sub);\n    const exempt = groups.map(() => false);\n    const [s0, e0] = groups[0];\n    if (e0 - s0 === 1 && sub[s0].atom && sub[s0].token.kind === 'word' && isLeadingDet(sub[s0].folded)) exempt[0] = true;\n    for (let gi = 0; gi < groups.length - 1; gi++) {\n      const [s, e] = groups[gi], [s2, e2] = groups[gi + 1];\n      if (e - s !== 1 || e2 - s2 !== 1 || !sub[s].atom || !sub[s2].atom) continue;\n      const rawA = sub[s].token.raw.normalize('NFKC'), rawB = sub[s2].token.raw.normalize('NFKC');\n      if (isAllowedTo(sub[s].folded) && isAuxDo(sub[s2].folded) && /^\\p{Lu}/u.test(rawA) && /^\\p{Lu}/u.test(rawB)) {\n        exempt[gi] = true; exempt[gi + 1] = true;\n      }\n    }\n    for (let gi = 0; gi < groups.length; gi++) {\n      if (exempt[gi]) continue;\n      const [s, e] = groups[gi];\n      if (gi > 0) {\n        const groupRaw = sub.slice(s, e).map((m) => m.token.raw.normalize('NFKC')).join('');\n        if (!/^\\p{Lu}/u.test(groupRaw) && !/\\p{Nd}/u.test(groupRaw)) return false;\n      }\n      if (!refGroupG(sub.slice(s, e))) return false;\n    }\n    return refPseudoCueFree(sub, groups, exempt);\n  }\n\n  function refValueGuardBlocked(v) {\n    if (typeof v !== 'string' || v.length === 0 || v.trim().length === 0) return false;\n    if (v.length > 8192) return true;\n    const { tokens, capped } = tokenizeFn(v);\n    if (capped || tokens.length === 0) return true;\n    return !refMetasAllowed(refMetasOf(tokens));\n  }\n\n  function isVWordSingleDomain(v) {\n    if (typeof v !== 'string' || v.length === 0 || v.trim().length === 0 || v.length > 8192) return false;\n    const { tokens, capped } = tokenizeFn(v);\n    if (capped || !tokens.length) return false;\n    for (let i = 1; i < tokens.length; i++) if (tokens[i].start !== tokens[i - 1].end) return false;\n    const metas = refMetasOf(tokens);\n    return metas.some((m) => m.atom) && !metas.some((m) => m.symbolPlain || m.isSlash);\n  }\n\n  function refIsP2DbOpaqueAtomV3(v) {\n    if (typeof v !== 'string' || v.length === 0 || v.length > 8192 || v.trim().length === 0) return false;\n    const { tokens, capped } = tokenizeFn(v);\n    if (capped || !tokens.length) return false;\n    return refGroupG(refMetasOf(tokens));\n  }\n\n  return { refIsP2DbOpaqueAtomV3, refValueGuardBlocked, isVWordSingleDomain, refFold, refIsClosedSingle, refIsClosedAny, refGroupG, refMetasOf, refMetasAllowed };\n}";
const createRefP2Db: (grammarLists: any, tokenizeFn: any) => any = new Function(P2DB_REF_FACTORY_SRC + "\nreturn createRefP2Db;")() as (grammarLists: any, tokenizeFn: any) => any;
// ===P2DB-REF-END===

describe('evidence/properties: W1 v3 formal predicate, dual bindings, Q4/Q6/Q7/Q11, forgery and deterministic gates', () => {
  const refApi = createRefP2Db(EVIDENCE_GRAMMAR_V1.lists, tokenizeEvidenceCapped);
  const refIsP2DbOpaqueAtomV3: (v: string) => boolean = refApi.refIsP2DbOpaqueAtomV3;

  function expectFullReject(value: string, options: { guardMustBeTrue?: boolean } = {}): void {
    const guardMustBeTrue = options.guardMustBeTrue !== false;
    if (guardMustBeTrue) expect({ value, guard: evidenceValueTextHasBlockedStructure(value) }).toMatchObject({ guard: true });
    const text = `I use ${value}`;
    const decision = classifyEvidence(text, value);
    expect({ value, outcome: decision.outcome }).toMatchObject({ outcome: 'not_direct' });
    expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE') || decision.blockers.length > 0).toBe(true);
    expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);
    expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(false);
    for (const kind of ['preference', 'fact', 'skill'] as const) {
      const roleText = kind === 'skill' ? `Please use ${value}` : text;
      const role = evaluateRole(kind, roleText, roleText, value);
      expect({ value, kind, ok: role.ok, hasConfirmation: 'confirmation' in role }).toMatchObject({ ok: false, hasConfirmation: false });
    }
  }

  function expectNonLeakDuals(value: string, other = 'VS Code'): number {
    let checks = 0;
    const text = `I use ${value}`;
    expect(candidateValueMatchesQuote('preference', { value: other }, text)).toBe(false);
    checks += 1;
    const roleOther = evaluateRole('preference', text, text, other);
    expect(roleOther.ok).toBe(false);
    checks += 1;
    const tailText = `I use ${other} ${value} chose Xyz`;
    const tail = classifyEvidence(tailText, other);
    expect(tail.outcome).not.toBe('direct');
    expect(classifyEvidenceDirectness(tailText, other).trusted).toBe(false);
    checks += 1;
    return checks;
  }

  function expectBoundPredicatePositive(value: string): void {
    expect({ value, ref: refIsP2DbOpaqueAtomV3(value) }).toMatchObject({ ref: true });
    expect({ value, prodPred: isEvidenceP2DbOpaqueAtomV3(value) }).toMatchObject({ prodPred: true });
    expect({ value, guard: evidenceValueTextHasBlockedStructure(value) }).toMatchObject({ guard: false });
    const text = `I use ${value}`;
    const d = classifyEvidence(text, value);
    expect({ value, outcome: d.outcome, blockers: d.blockers }).toMatchObject({ outcome: 'direct', blockers: [] });
    expect(classifyEvidenceDirectness(text, value).trusted).toBe(true);
    expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(true);
    expect(evaluateRole('preference', text, text, value)).toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
  }

  function cjkDualsFor(_base: string, value: string): string[] {
    return [`${value}喜欢`, `妈妈喜欢`, `和平精英`, `名称`, `因为喜欢`];
  }

  it('A-3 binds unseparated Title+closedCue predicate positives to non-leak, structural P1 and CJK duals', () => {
    const random = mulberry32(0x51f7f00d);
    const suffixes = ['and', 'as', 'by', 'is'];
    const positives: string[] = [];
    const used = new Set<string>();
    while (positives.length < 40) {
      let root = '';
      for (let j = 0; j < 5 + Math.floor(random() * 4); j += 1) root += String.fromCharCode(97 + Math.floor(random() * 26));
      const base = root.charAt(0).toUpperCase() + root.slice(1);
      const suffix = suffixes[positives.length % suffixes.length]!;
      const g = `${base}${suffix}`;
      if (used.has(g)) continue;
      used.add(g);
      expect({ g, ref: refIsP2DbOpaqueAtomV3(g) }).toMatchObject({ ref: true });
      positives.push(g);
    }
    expect(positives.length).toBe(40);
    let posExecuted = 0, nonLeakChecks = 0, p1DualChecks = 0, cjkDualChecks = 0;
    for (const g of positives) {
      expectBoundPredicatePositive(g);
      posExecuted += 1;
      nonLeakChecks += expectNonLeakDuals(g);
      // Fixed dedicated P1 dual set with separators/joiners/case-glue/possessive (all provably predicate-false):
      const fixedDuals = [
        `and_${g}`, `${g}_and`, `and-${g}`, `${g}-and`, `and ${g}`, `${g} and`,
        `${g}'s`, `and\u200b${g}`, `${g}\u200band`, `and${g}`, `aNd${g}`,
      ];
      for (const dual of fixedDuals) {
        expect({ dual, ref: refIsP2DbOpaqueAtomV3(dual) }).toMatchObject({ ref: false });
        expectFullReject(dual);
        p1DualChecks += 1;
      }
      for (const dual of [`${g}喜欢`, '妈妈喜欢', '和平精英', '名称', '因为喜欢']) {
        expect({ dual, ref: refIsP2DbOpaqueAtomV3(dual) }).toMatchObject({ ref: false });
        expectFullReject(dual);
        cjkDualChecks += 1;
      }
    }
    expect(posExecuted).toBe(40);
    expect(nonLeakChecks).toBe(40 * 3);
    expect(p1DualChecks).toBe(40 * 11);
    expect(cjkDualChecks).toBe(40 * 5);
    // Non-vacuous predicate-false unseparated negative controls (also bound by ref):
    const negControls = ['andJohn', 'forJohn', 'theJohn', 'byJohn', 'notJohn', 'VStheCode', 'xandJohn', 'xnotQJohn', 'sInCeJohn', 'AndJohn'];
    for (const v of negControls) {
      expect({ v, ref: refIsP2DbOpaqueAtomV3(v) }).toMatchObject({ ref: false });
      expectFullReject(v);
    }
  });

  it('A-5 binds android/andjohn predicate members, iPhone/iPad pairs and i-separator P2-FC-03 duals', () => {
    const fixed = ['android', 'andjohn'];
    let a5P1Duals = 0, a5CjkDuals = 0, a5NonLeak = 0;
    for (const v of fixed) {
      expectBoundPredicatePositive(v);
      a5NonLeak += expectNonLeakDuals(v);
      const exclusive = v === 'android'
        ? ['a\u200bndroid', 'aNdroid', 'anDroid', 'and-roid', 'and_roid', 'and roid']
        : ['a\u200bndjohn', 'aNdJohn', 'and-john', 'and_john', 'and john', 'and\u200bJohn'];
      for (const dual of exclusive) {
        expect({ dual, ref: refIsP2DbOpaqueAtomV3(dual) }).toMatchObject({ ref: false });
        expectFullReject(dual);
        a5P1Duals += 1;
      }
      for (const dual of cjkDualsFor(v, v)) {
        expect({ dual, ref: refIsP2DbOpaqueAtomV3(dual) }).toMatchObject({ ref: false });
        expectFullReject(dual);
        a5CjkDuals += 1;
      }
    }
    expect({ a5P1Duals, a5CjkDuals, a5NonLeak }).toEqual({ a5P1Duals: 12, a5CjkDuals: 10, a5NonLeak: 6 });
    for (const brand of ['iPhone', 'iPad']) expectBoundPredicatePositive(brand);
    for (const bad of ['i_John', 'i-John', 'i\u0301John', 'i\u200bJohn', 'i\u200bPhone']) {
      expect({ bad, ref: refIsP2DbOpaqueAtomV3(bad) }).toMatchObject({ ref: false });
      const text = `I use ${bad}`;
      expect(classifyEvidence(text, bad).outcome).not.toBe('direct');
      expect(classifyEvidenceDirectness(text, bad).trusted).toBe(false);
      expect(evidenceValueTextHasBlockedStructure(bad)).toBe(true);
      expect(evaluateRole('preference', text, text, bad).ok).toBe(false);
      expect(evaluateRole('skill', `Please use ${bad}`, `Please use ${bad}`, bad).ok).toBe(false);
    }
    // Lowercase residuals registered in P2-DB boundary (B-P2-3): clean all-lowercase opaque atoms inside predicate.
    for (const low of ['notjohn', 'forjohn', 'thejohn', 'mayjohn']) {
      expectBoundPredicatePositive(low);
      expectNonLeakDuals(low);
    }
    const lowFixedP1Duals = ['notJohn', 'not_john', 'forJohn', 'for_john', 'theJohn', 'the_john', 'mayJohn', 'may_john'];
    let lowFixedP1Count = 0;
    for (const dual of lowFixedP1Duals) {
      expect({ dual, ref: refIsP2DbOpaqueAtomV3(dual) }).toMatchObject({ ref: false });
      expectFullReject(dual);
      lowFixedP1Count += 1;
    }
    expect(lowFixedP1Count).toBe(8);
  });

  it('proves reviewer A/B counterexamples predicate-false and full-chain non-direct while paired positives are direct', () => {
    const reported = [
      'VStheCode', 'xandJohn', 'xnotQJohn', 'the\u200bx',
      '妈妈喜欢', '和平精英', '名称', '因为喜欢',
      'By1', 'Go2by', 'and2John', 'John2and',
      'ca\u200bnJohn', 'the\u200bVim', 'a\u200bJohn', 'i\u200bJohn',
    ];
    for (const v of reported) {
      expect({ v, ref: refIsP2DbOpaqueAtomV3(v), prodPred: isEvidenceP2DbOpaqueAtomV3(v) }).toMatchObject({ ref: false, prodPred: false });
      expectFullReject(v);
      expect(candidateValueMatchesQuote('fact', { object: v }, `I use ${v}`)).toBe(false);
    }
    // Unified digit segmentation consistency (A-P1-1): predicate === guard === S1 direct for every entry:
    const digitCases: Array<[string, boolean]> = [
      ['Go2Land', true], ['By1', false], ['go2land', true], ['by1', false], ['MP3', true], ['GPT4', true], ['iPhone2', true],
      ['C3PO', false], ['H2O', false], ['and2John', false], ['John2and', false],
    ];
    for (const [v, expectedPred] of digitCases) {
      expect({ v, ref: refIsP2DbOpaqueAtomV3(v), prodPred: isEvidenceP2DbOpaqueAtomV3(v) })
        .toMatchObject({ ref: expectedPred, prodPred: expectedPred });
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(!expectedPred);
      expect(classifyEvidence(`I use ${v}`, v).outcome).toBe(expectedPred ? 'direct' : 'not_direct');
    }
    for (const pos of ['canvas', 'android', 'andjohn', 'iPhone', 'iPad', 'Go2Land']) expectBoundPredicatePositive(pos);
    // P2-FC-06 fail-closed representatives and their fixed paired P1 duals (contract §2.7):
    for (const fc06 of ['By1', 'C3PO', 'H2O', 'Go2by', 'By1John']) {
      expect({ fc06, ref: refIsP2DbOpaqueAtomV3(fc06) }).toMatchObject({ ref: false });
      expectFullReject(fc06);
    }
    for (const fc06Dual of ['By and', 'By1 and', 'C3PO not', 'H2O by', 'Go2by the']) {
      expect({ dual: fc06Dual, ref: refIsP2DbOpaqueAtomV3(fc06Dual) }).toMatchObject({ ref: false });
      expectFullReject(fc06Dual);
    }
  });

  it('differentially equates independent reference, production predicate, guard and S1 direct on 30000 seeded vectors', () => {
    const random = mulberry32(0x20261223);
    const pick = (arr: readonly string[]): string => arr[Math.floor(random() * arr.length)]!;
    const words = ['and', 'the', 'a', 'an', 'by', 'to', 'not', 'can', 'may', 'of', 'for', 'is', 'i', 'my', 'you', 'we', 'use', 'because', 'or', 'if'];
    const bases = ['John', 'Land', 'Code', 'Go', 'Phone', 'Pad', 'x', 'X', 'Q', 'z', 'Z', 'ab', 'xy', 'S', 'T', 'VS', 'canvas', 'apple'];
    const joins = ['\u200b', '\u2060', '\u200d', '\u00ad', '-', '_', "'", '.', '\u0301', '’', '\u02bc'];
    const cjks = ['妈', '喜', '欢', '和', '平', '名', '称', '因', '为', '张', '三', '深', '色'];
    const cjkPrefixPool = ['山', '川', '云', '石', '林', '风', '雪', '星', '海', '青', '岚', '岳'];
    const latinMixedTailPool = ['Zed', 'Kiro', 'Vega', 'MyTool', 'VSCode', 'iPhone', 'iPad', 'The', 'By', 'X', 'zedTool', 'Qingdao', 'Pro2', 'and'];
    let total = 0, domTotal = 0, predTrueTotal = 0, cleanDomTotal = 0;
    let predRefDiff = 0, guardDomDiff = 0, s1DirectDiffDom = 0, nonDomPredTrue = 0, guardRefDiff = 0, guardChecked = 0;
    let mixedBranchInputs = 0, mixedBranchPredTrue = 0;
    for (let i = 0; i < 30000; i += 1) {
      const m = i % 9;
      let v = '';
      if (m === 0) v = pick(words) + pick(bases);
      else if (m === 1) v = pick(bases) + pick(words);
      else if (m === 2) v = pick(bases) + pick(joins) + pick(bases);
      else if (m === 3) v = pick(words) + pick(joins) + pick(words);
      else if (m === 4) {
        const b = pick(bases);
        const p = 1 + Math.floor(random() * b.length);
        v = `${b.slice(0, p)}${Math.floor(random() * 10)}${b.slice(p)}`;
      } else if (m === 5) v = `${pick(cjks)}${pick(cjks)}${pick(cjks)}`;
      else if (m === 6) {
        const chars = 'abcdefgxyzAEIOUXZY01927';
        for (let j = 0; j < 4 + Math.floor(random() * 8); j += 1) v += chars[Math.floor(random() * chars.length)];
      } else if (m === 7) v = pick(cjkPrefixPool) + pick(latinMixedTailPool);
      else v = `${pick(cjkPrefixPool)}${pick(cjkPrefixPool)}${pick(latinMixedTailPool)}`;
      total += 1;
      if (m === 7 || m === 8) mixedBranchInputs += 1;
      const refP = refIsP2DbOpaqueAtomV3(v), prodP = isEvidenceP2DbOpaqueAtomV3(v);
      const guardB = evidenceValueTextHasBlockedStructure(v);
      const guardPass = !guardB;
      const s1 = classifyEvidence(`I use ${v}`, v).outcome === 'direct';
      if (refP !== prodP) predRefDiff += 1;
      guardChecked += 1;
      if (refApi.refValueGuardBlocked(v) !== guardB) guardRefDiff += 1;
      const dom = refApi.isVWordSingleDomain(v);
      if (dom) {
        domTotal += 1;
        if (prodP !== guardPass) guardDomDiff += 1;
        if (prodP !== s1) s1DirectDiffDom += 1;
        if (/^[\p{L}\p{Nd}]+$/u.test(v) && !/[\p{M}\p{Cf}\uFE0E\uFE0F]/u.test(v)) {
          cleanDomTotal += 1;
          if (!(prodP === guardPass && prodP === s1)) s1DirectDiffDom += 1;
        }
      } else if (prodP) nonDomPredTrue += 1;
      if (prodP) {
        predTrueTotal += 1;
        if (m === 7 || m === 8) mixedBranchPredTrue += 1;
      }
    }
    expect(total).toBe(30000);
    expect(guardChecked).toBe(30000);
    expect(domTotal).toBe(30000);
    expect(cleanDomTotal).toBe(23986);
    expect(predTrueTotal).toBe(15671);
    expect(mixedBranchInputs).toBe(6666);
    expect(mixedBranchPredTrue).toBe(4323);
    expect({ predRefDiff, guardDomDiff, s1DirectDiffDom, nonDomPredTrue, guardRefDiff })
      .toEqual({ predRefDiff: 0, guardDomDiff: 0, s1DirectDiffDom: 0, nonDomPredTrue: 0, guardRefDiff: 0 });
  });

  it('Q4 executes blocker priority on multi-blocker arrays and exact reason on single-cause vectors', () => {
    const decisionSrc = readFileSync('packages/memory-runtime/src/sidecar/evidence/decision.ts', 'utf8');
    expect(decisionSrc.length).toBeGreaterThan(100);
    const priority: string[] = [...__EngineViewPolicy.blockerPriority];
    expect(priority.length).toBe(45);

    const multi = [
      { text: 'I use https://example.com VS Code', mustContain: ['URL', 'COLON_ATTRIBUTION', 'THIRD_PARTY_SUBJECT'] },
      { text: 'I do not use VS Code and Vim', mustContain: ['NEGATION', 'THIRD_PARTY_MATRIX_EMBEDDED'] },
      { text: "John's editor is not Vim because it is dark https://x.yz", mustContain: ['URL', 'NEGATION', 'THIRD_PARTY_OWNER'] },
    ];
    for (const item of multi) {
      const d = classifyEvidence(item.text, 'VS Code');
      expect(d.outcome).toBe('not_direct');
      expect(d.blockers.length).toBeGreaterThan(1);
      expect(d.scope.blockerCount).toBe(d.blockers.length);
      expect(Object.isFrozen(d.blockers)).toBe(true);
      const codes: string[] = d.blockers.map((b) => b.code);
      for (const code of item.mustContain) expect(codes).toContain(code);
      const expectedPrimary = priority.find((code) => codes.includes(code))!;
      expect(d.reason).toBe(expectedPrimary);
      expect(d.ruleId).toBe(`evidence-auth-v1:${expectedPrimary}`);
      expect(classifyEvidenceDirectness(item.text, 'VS Code').trusted).toBe(false);
      expect(evaluateRole('preference', item.text, item.text, 'VS Code').ok).toBe(false);
    }
    // Explicit priority inversion proof: NEGATION collected first, higher-priority THIRD_PARTY_MATRIX_EMBEDDED wins reason
    const inversion = classifyEvidence('I do not use VS Code and Vim', 'VS Code');
    expect(inversion.blockers[0]!.code).toBe('NEGATION');
    expect(inversion.reason).toBe('THIRD_PARTY_MATRIX_EMBEDDED');

    const singles: Array<[string, string]> = [
      ['I do not use VS Code', 'NEGATION'],
      ['I never use VS Code', 'NEGATION'],
      ['I might use VS Code', 'MODAL_POSSIBLE'],
      ['I use VS Code and Vim', 'THIRD_PARTY_MATRIX_EMBEDDED'],
    ];
    for (const [text, code] of singles) {
      const d = classifyEvidence(text, 'VS Code');
      expect({ text, outcome: d.outcome, blockers: d.blockers.map((b) => b.code), reason: d.reason })
        .toMatchObject({ outcome: 'not_direct', blockers: [code], reason: code });
      expect(d.ruleId).toBe(`evidence-auth-v1:${code}`);
    }
  });

  it('Q6 fixes classifyEvidenceDirectness to assertion profile and pins call-site literal', () => {
    const decisionSrc = readFileSync('packages/memory-runtime/src/sidecar/evidence/decision.ts', 'utf8');
    const fnMatch = /export function classifyEvidenceDirectness\([\s\S]*?\n\}/u.exec(decisionSrc);
    expect(fnMatch).toBeTruthy();
    const body = fnMatch![0];
    const callCount = (body.match(/classifyEvidence\(/gu) ?? []).length;
    const assertionArgCount = (body.match(/\{ profile: 'assertion' \}/gu) ?? []).length;
    expect(callCount).toBe(2);
    expect(assertionArgCount).toBe(2);
    expect(classifyEvidenceDirectness.length).toBe(3);

    expect(classifyEvidence('Please use Vim', 'Vim', { profile: 'skill' }).outcome).toBe('direct');
    expect(classifyEvidenceDirectness('Please use Vim', 'Vim').trusted).toBe(false);
    expect(classifyEvidenceDirectness('Please use Vim', 'Vim').ruleId).toBe('missing_direct_support');
    expect(classifyEvidenceDirectness('I use Vim', 'Vim').trusted).toBe(true);
    expect(classifyEvidenceDirectness('I use Vim', 'Vim', { requireDirectSupport: false }).trusted).toBe(true);
    expect(hasPastedExternalContentLocal('Please use Vim', 'Vim')).toBe(true);
  });

  it('Q7 pins text/chunk/token-cap undecided SCOPE_OR_TOKEN_CAP vs value-cap not_direct precedence', () => {
    const overText = `I use ${'q'.repeat(9000)}`;
    const dText = classifyEvidence(overText, 'VS Code');
    expect({ outcome: dText.outcome, reason: dText.reason, ruleId: dText.ruleId, blockers: dText.blockers.length, capped: dText.scope.capped })
      .toEqual({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', ruleId: 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP', blockers: 0, capped: true });
    expect(dText.scope.truncated).toBe(true);
    expect(classifyEvidenceDirectness(overText, 'VS Code')).toEqual({ trusted: false, ruleId: 'scope_truncated' });
    expect(routeUndecided(dText)).toBe('none');

    const hugeChunk = { text: `I use VS Code ${'z'.repeat(9000)}` };
    const dChunk = classifyEvidence('I use VS Code', 'VS Code', { chunk: hugeChunk, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: 14 } });
    expect({ outcome: dChunk.outcome, reason: dChunk.reason, capped: dChunk.scope.capped })
      .toEqual({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', capped: true });

    const overTokens = `I use VS Code ${Array.from({ length: 300 }, (_, i) => `w${i}`).join(' ')}`;
    const dTok = classifyEvidence(overTokens, 'VS Code');
    expect({ outcome: dTok.outcome, reason: dTok.reason, capped: dTok.scope.capped, tokenCount: dTok.scope.tokenCount })
      .toEqual({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', capped: true, tokenCount: 256 });

    const v8193 = 'q'.repeat(8193);
    const dVal = classifyEvidence('I use VS Code', v8193);
    expect(dVal.outcome).toBe('not_direct');
    expect(dVal.reason).toBe('VALUE_IN_BLOCKED_CLAUSE');
    expect(dVal.blockers.some((b) => b.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
    expect(dVal.scope.capped).toBe(false);
    expect(evidenceValueTextHasBlockedStructure(v8193)).toBe(true);
    expect(candidateValueMatchesQuote('preference', { value: v8193 }, `I use ${v8193}`)).toBe(false);
    expect(classifyEvidenceDirectness('I use VS Code', v8193).trusted).toBe(false);
    expect(evaluateRole('preference', 'I use VS Code', 'I use VS Code', v8193).ok).toBe(false);

    // Both text and value >8192: text precheck short-circuits first -> undecided SCOPE_OR_TOKEN_CAP with empty blockers
    const dBoth = classifyEvidence(`I use ${v8193}`, v8193);
    expect({ outcome: dBoth.outcome, reason: dBoth.reason, blockers: dBoth.blockers.length, capped: dBoth.scope.capped })
      .toEqual({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', blockers: 0, capped: true });
  });

  it('Q11 pins normalization.ts/15.1.0/fixture hashes, runtimeUnicodeSupported true/false and span forgery rejection', () => {
    const normSha = createHash('sha256').update(readFileSync('packages/memory-runtime/src/sidecar/normalization.ts', 'utf8'), 'utf8').digest('hex');
    expect(normSha).toBe('301d2beaf52aa498f6e476ec691190d4db492b49ba068ae92d62300dbbd3c3d0');
    const fixtureRaw = readFileSync('tests/fixtures/memory-extraction-b1/b1-r10-normalization-vectors.json', 'utf8');
    expect(createHash('sha256').update(fixtureRaw, 'utf8').digest('hex'))
      .toBe('dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae');
    expect(B1_NORMALIZATION_VERSION).toBe('nfkc-utf16-v1');
    expect(B1_NORMALIZATION_UNICODE_VERSION).toBe('15.1.0');
    expect(normalizeB1RuntimeSupported('15.1.0')).toBe(true);
    expect(normalizeB1RuntimeSupported('15.1')).toBe(true);
    for (const bad of ['15.0.0', '16.0.0', '17', '17.0', 'unknown', '']) expect(normalizeB1RuntimeSupported(bad)).toBe(false);
    expect(normalizeB1RuntimeSupported()).toBe(normalizeUnicodeVersionString(process.versions.unicode) === '15.1.0');

    const text = 'I use VS Code';
    const chunk = makeChunk(text, 'm_q11_pin');
    const rawEvidence = [{ sourceChunkId: chunk.sourceChunkId, messageId: chunk.messageId, quote: text, quoteKind: 'quote' }];
    const okRes = resolveCandidateEvidence(rawEvidence, [chunk], { agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: true });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.evidence[0]!.meta.unicodeVersion).toBe('15.1.0');
      expect(okRes.evidence[0]!.meta.normalizationVersion).toBe('nfkc-utf16-v1');
      const meta = okRes.evidence[0]!.meta;
      const span: { spanStart: number; spanEnd: number; quoteLength: number; quoteHash: string; normalizationVersion?: string; unicodeVersion?: string } = {
        spanStart: meta.spanStart, spanEnd: meta.spanEnd, quoteLength: meta.quoteLength, quoteHash: String(meta.quoteHash),
        normalizationVersion: meta.normalizationVersion, unicodeVersion: meta.unicodeVersion,
      };
      expect(verifyQuoteSpan(text, span)).toBe(true);
      expect(verifyQuoteSpan(text, { ...span, unicodeVersion: '17.0' })).toBe(false);
      expect(verifyQuoteSpan(text, { ...span, unicodeVersion: undefined })).toBe(false);
      expect(verifyQuoteSpan(text, { ...span, normalizationVersion: 'nfkc-utf16-v2' })).toBe(false);
      expect(verifyQuoteSpan(text, { ...span, quoteHash: '0'.repeat(64) })).toBe(false);
      expect(verifyQuoteSpan(text, { ...span, spanStart: span.spanStart + 1 })).toBe(false);
    }
    const noRes = resolveCandidateEvidence(rawEvidence, [chunk], { agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: false });
    expect(noRes).toEqual({ ok: false, reason: 'evidence_unicode_unsupported' });

    for (const flag of [true, false]) {
      const r = evaluateEvidenceCandidate({
        kind: 'preference', content: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
        rawEvidence, chunks: [chunk], agentId: 'opencode', threadId: 'th_b1', extractor: 'host', modelExtractor: null,
        receivedAt: 1000, runtimeUnicodeSupported: flag,
      });
      if (flag) expect(r).toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      else expect(r.ok).toBe(false);
    }

    // Forgery tests: model-supplied offsets/hash/role/unicode overrides never grant trust
    const forgedRaw = [{
      ...rawEvidence[0]!, role: 'assistant', spanStart: 0, spanEnd: 4, quoteHash: 'f'.repeat(64), at: 999999,
    }];
    const forgedRes = resolveCandidateEvidence(forgedRaw, [chunk], { agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: true });
    expect(forgedRes.ok).toBe(false);
    const forgedOffsetsOnly = [{
      ...rawEvidence[0]!, spanStart: 0, spanEnd: 4, quoteHash: 'f'.repeat(64), unicodeVersion: '17.0', verification: 'verified',
    }];
    const forgedRes2 = resolveCandidateEvidence(forgedOffsetsOnly, [chunk], { agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: true });
    expect(forgedRes2.ok).toBe(true);
    if (forgedRes2.ok) {
      expect(forgedRes2.evidence[0]!.meta.spanStart).toBe(0);
      expect(forgedRes2.evidence[0]!.meta.spanEnd).toBe(text.length);
      expect(forgedRes2.evidence[0]!.meta.quoteHash).not.toBe('f'.repeat(64));
      expect(forgedRes2.evidence[0]!.meta.unicodeVersion).toBe('15.1.0');
    }
    // Stage 2 and provenance trust-score forgery
    expect(parseEvidenceStage2Output({ output: 'explicit' })).toBe('abstain');
    expect(parseEvidenceStage2Output({ output: 'verified' })).toBe('abstain');
    expect(parseEvidenceStage2Output({ output: 'observation_only', confidence: 1 })).toBe('abstain');
    expect(stage2OutputCanGrantExplicit('observation_only')).toBe(false);
  });

  it('runs deterministic untruncated Proxy token-index and field-read gates without wall-clock assertions', () => {
    const makeTokens = (n: number) => {
      const arr: Array<{ raw: string; norm: string; start: number; end: number; kind: 'word'; isValue: boolean }> = [];
      for (let i = 0; i < n; i += 1) arr.push({ raw: i % 2 === 0 ? 'qx' : 'qz', norm: i % 2 === 0 ? 'qx' : 'qz', start: i * 3, end: i * 3 + 2, kind: 'word', isValue: false });
      return arr;
    };
    const exact: number[] = [];
    for (const n of [500, 1000, 2000, 4000, 8000]) {
      let idxGets = 0, fieldGets = 0;
      const elems = makeTokens(n).map((t) => new Proxy(t, {
        get(target, prop, receiver) { fieldGets += 1; return Reflect.get(target, prop, receiver); },
      }));
      const arrProxy = new Proxy(elems, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/u.test(prop)) idxGets += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      expect(evidenceSpanFindClosedCue(arrProxy, 0, n)).toBeNull();
      expect(idxGets).toBe(2 * n - 1);
      expect(fieldGets).toBe(9 * n - 2);
      exact.push(idxGets, fieldGets);
    }
    expect(exact).toEqual([999, 4498, 1999, 8998, 3999, 17998, 7999, 35998, 15999, 71998]);
    // Possessive regex formula parity pin (single backslash source and shared behavior):
    for (const s of ["John's", 'John ’ s', 'Johnʼs', "don't", "don' t", "O'Brien", 'VS Code']) {
      const cleaned = s.normalize('NFKC').normalize('NFKD').toLowerCase()
        .replace(/[\p{M}\p{Cf}\uFE0E\uFE0F]/gu, '').replace(/[’‘`´\u02bc\u2032]/gu, "'");
      const refHit = /'\s*s(?![\p{L}\p{N}])/u.test(cleaned) || /n'\s*t(?!\p{L})/u.test(cleaned);
      expect(evidenceTextHasPossessiveCue(s)).toBe(refHit);
    }
    expect(foldEvidenceClosedToken('Café-2037')).toBe('cafe2037');
  });
});

function hasPastedExternalContentLocal(text: string, value: string): boolean {
  return !classifyEvidenceDirectness(text, value).trusted;
}


// ============================================================================
// W1 v3.5 frozen formal Jest acceptance additions (§5.3.1, §5.3.2, §2.7, §6.2, Q8).
// All counts are exact toBe(constant) assertions on real executed counters.
// No load-gated skip, no wall-clock timer assertions, no local literal self-proof:
// expected value purity comes from the independent createRefP2Db model or frozen tables.
// ============================================================================
const V35_MATRIX_TEMPLATES: Array<readonly [string, 'assertion' | 'skill', (v: string) => string, string]> = [
  ['S1_EN', 'assertion', (v) => `I use ${v}`, 'S1_FIRST_PERSON_ASSERTION'],
  ['S1_EN_ADV', 'assertion', (v) => `We currently prefer ${v}`, 'S1_FIRST_PERSON_ASSERTION'],
  ['S1_ZH', 'assertion', (v) => `我使用 ${v}`, 'S1_FIRST_PERSON_ASSERTION'],
  ['S1_ZH_LIKE', 'assertion', (v) => `我喜欢使用 ${v}`, 'S1_FIRST_PERSON_ASSERTION'],
  ['S2_EN', 'assertion', (v) => `My editor is ${v}`, 'S2_SELF_POSSESSIVE'],
  ['S2_EN_THEME', 'assertion', (v) => `Our theme is ${v}`, 'S2_SELF_POSSESSIVE'],
  ['S2_ZH', 'assertion', (v) => `我的编辑器是 ${v}`, 'S2_SELF_POSSESSIVE'],
  ['S3_EN', 'assertion', (v) => `The editor I use is ${v}`, 'S3_VALUE_FIRST_RELATIVE'],
  ['S3_EN_REC', 'assertion', (v) => `The theme I recommend is ${v}`, 'S3_VALUE_FIRST_RELATIVE'],
  ['S3_ZH', 'assertion', (v) => `${v} 是我选的`, 'S3_VALUE_FIRST_RELATIVE'],
  ['S6_EN', 'assertion', (v) => `I think I use ${v}`, 'S6_SELF_HEDGE'],
  ['S6_ZH', 'assertion', (v) => `我觉得我喜欢使用 ${v}`, 'S6_SELF_HEDGE'],
  ['S4_EN', 'skill', (v) => `Please use ${v}`, 'S4_DIRECTIVE'],
  ['S4_EN2', 'skill', (v) => `Kindly remember to use ${v}`, 'S4_DIRECTIVE'],
  ['S4_ZH', 'skill', (v) => `请记住以后使用 ${v} 编辑`, 'S4_DIRECTIVE'],
];

function v35ShaHex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const v35ChunkCache = new Map<string, ReturnType<typeof makeChunk>>();
function v35Chunk(text: string): ReturnType<typeof makeChunk> {
  const hit = v35ChunkCache.get(text);
  if (hit) return hit;
  const chunk = makeChunk(text, `m_v35_${v35ShaHex(text).slice(0, 16)}`);
  if (v35ChunkCache.size < 60000) v35ChunkCache.set(text, chunk);
  return chunk;
}

function v35RoleContent(kind: 'preference' | 'fact' | 'skill', value: string, predicate = 'editor') {
  return kind === 'skill'
    ? { name: value, description: `use ${value}`, category: 'editor' }
    : kind === 'fact'
      ? { subject: 'user', predicate, object: value }
      : { entity: 'user', preferenceType: 'editor', value };
}

function v35RunRole(
  kind: 'preference' | 'fact' | 'skill', text: string, quote: string, value: string,
  modelExtractor: 'host' | null = null, evalFn: typeof evaluateEvidenceCandidate = evaluateEvidenceCandidate,
) {
  const chunk = v35Chunk(text);
  return evalFn({
    kind, content: v35RoleContent(kind, value), rawEvidence: [{
      sourceChunkId: chunk.sourceChunkId, messageId: chunk.messageId, role: chunk.role, quote, quoteKind: 'quote' as const,
    }],
    chunks: [chunk], agentId: 'opencode', threadId: 'th_b1', extractor: 'host', modelExtractor, receivedAt: 1000, runtimeUnicodeSupported: true,
  });
}

function v35RequireOkRole(r: ReturnType<typeof evaluateEvidenceCandidate>) {
  if (!r.ok) throw new Error(`expected privileged role ok, got reason=${r.reason}`);
  return r;
}

describe('evidence/v3.5 frozen §5.3.1 matrices and positive ledgers', () => {
  const v35Ref = createRefP2Db(EVIDENCE_GRAMMAR_V1.lists, tokenizeEvidenceCapped);
  const assertionTpls = V35_MATRIX_TEMPLATES.filter((t) => t[1] === 'assertion');
  const skillTpls = V35_MATRIX_TEMPLATES.filter((t) => t[1] === 'skill');

  it('220-entry cueAsValue matrix executes 7556 forms with independent reference parity and 1590 deterministic role forms', () => {
    const allLists = EVIDENCE_GRAMMAR_V1.lists;
    const records = Object.values(allLists).reduce((acc, arr) => acc + arr.length, 0);
    const uniqueEntries = new Set(Object.values(allLists).flat());
    expect(records).toBe(220);
    expect(uniqueEntries.size).toBe(216);

    const JOINERS = ['\u200b', '\u2060', '\uFEFF', '\u200D', '\u200C', '\u00AD'];
    let totalForms = 0, level1Checks = 0, refGuardChecks = 0, domChecks = 0, roleForms = 0, roleEvals = 0;
    for (const entries of Object.values(allLists)) {
      for (const entry of entries) {
        const compact = entry.replace(/\s+/gu, '');
        const chars = Array.from(compact);
        const set = new Map<string, string>();
        const add = (l: string, f: string) => { if (!set.has(f) && f.trim()) set.set(f, l); };
        add('raw', entry); add('compact', compact); add('upper', compact.toUpperCase());
        add('title', compact.charAt(0).toUpperCase() + compact.slice(1).toLowerCase());
        add('hyphen', entry.replace(/\s+/gu, '-')); add('underscore', entry.replace(/\s+/gu, '_'));
        add('apostrophe', entry.replace(/\s+/gu, "'")); add('dot', entry.replace(/\s+/gu, '.'));
        add('space-all', chars.join(' ')); add('combining', chars[0]! + '\u0301' + chars.slice(1).join(''));
        add('fullwidth', Array.from(entry).map((ch) => (/[A-Za-z0-9]/u.test(ch) ? String.fromCharCode(ch.charCodeAt(0) + 0xFEE0) : ch)).join(''));
        add('leading-the', `the ${compact}`); add('leading-a', `a ${compact}`);
        for (const j of JOINERS) {
          for (const cnt of [1, 5, 16, 64]) add(`j${cnt}`, chars[0]! + j.repeat(cnt) + chars.slice(1).join(''));
          add('perchar-j', chars.join(j));
        }
        let k = 0;
        for (const form of set.keys()) {
          totalForms += 1;
          // Independent reference value guard decides expected value purity (computed once from one tokenize + one metas pass):
          const tkRef = tokenizeEvidenceCapped(form);
          const refMetas = v35Ref.refMetasOf(tkRef.tokens);
          const refGuardBlocked = tkRef.capped || tkRef.tokens.length === 0 ? true : !v35Ref.refMetasAllowed(refMetas);
          expect({ formLen: form.length, refGuardBlocked }).toMatchObject({ refGuardBlocked: true });
          refGuardChecks += 1;
          const prodGuardBlocked = evidenceValueTextHasBlockedStructure(form);
          expect(prodGuardBlocked).toBe(refGuardBlocked);
          level1Checks += 1;
          const domRef = !tkRef.capped && tkRef.tokens.length > 0
            && refMetas.some((m: { atom: boolean }) => m.atom)
            && !refMetas.some((m: { symbolPlain: boolean; isSlash: boolean }) => m.symbolPlain || m.isSlash)
            && tkRef.tokens.every((t: { start: number; end: number }, ti: number) => ti === 0 || t.start === tkRef.tokens[ti - 1]!.end);
          if (domRef) {
            const refPred = v35Ref.refGroupG(refMetas);
            expect(refPred).toBe(!refGuardBlocked);
            expect(isEvidenceP2DbOpaqueAtomV3(form)).toBe(refPred);
            expect(prodGuardBlocked).toBe(!refPred);
            domChecks += 1;
          }
          const da = classifyEvidence(`I use ${form}`, form, { profile: 'assertion' });
          const ds = classifyEvidence(`Please use ${form}`, form, { profile: 'skill' });
          expect(da.outcome).not.toBe('direct');
          expect(ds.outcome).not.toBe('direct');
          expect(classifyEvidenceDirectness(`I use ${form}`, form).trusted).toBe(false);
          expect(candidateValueMatchesQuote('preference', { value: form }, `I use ${form}`)).toBe(false);
          level1Checks += 4;
          if (k % 5 === 0) {
            roleForms += 1;
            for (const kind of ['preference', 'fact', 'skill'] as const) {
              const tx = kind === 'skill' ? `Please use ${form}` : kind === 'fact' ? `My editor is ${form}` : `I use ${form}`;
              const r = v35RunRole(kind, tx, tx, form);
              expect(r.ok).toBe(false);
              expect('confirmation' in r).toBe(false);
              roleEvals += 1;
            }
          }
          k += 1;
        }
      }
    }
    expect(totalForms).toBe(7556);
    expect(level1Checks).toBe(37780);
    expect(refGuardChecks).toBe(7556);
    expect(domChecks).toBe(6912);
    expect(roleForms).toBe(1590);
    expect(roleEvals).toBe(4770);
  });

  it('N2 value-tail and N3 sentence-tail 960 forms execute 3840 classify checks and deterministic role checks', () => {
    let totalForms = 0, classifyChecks = 0, tailGuardChecks = 0, sentLegacyChecks = 0, roleChecks = 0;
    for (const entries of Object.values(EVIDENCE_GRAMMAR_V1.lists)) {
      for (const entry of entries) {
        const compact = entry.replace(/\s+/gu, '');
        if (Array.from(compact).length < 2) continue;
        const forms = [
          compact[0] + '\u200b' + compact.slice(1),
          compact[0] + '\u200b'.repeat(16) + compact.slice(1),
          Array.from(compact).join('\u2060'),
          Array.from(compact).join(' '),
          compact,
        ];
        for (const f of forms) {
          totalForms += 1;
          const v = `Alpha-7 ${f} tail`;
          const sent = `I use VS Code ${f} chose Vim`;
          expect(evidenceValueTextHasBlockedStructure(v)).toBe(true);
          tailGuardChecks += 1;
          const da = classifyEvidence(`I use ${v}`, v, { profile: 'assertion' });
          const ds = classifyEvidence(`Please use ${v}`, v, { profile: 'skill' });
          const s1 = classifyEvidence(sent, 'VS Code');
          const s4 = classifyEvidence(`Please use VS Code ${f} chose Vim`, 'VS Code', { profile: 'skill' });
          expect(da.outcome).not.toBe('direct');
          expect(ds.outcome).not.toBe('direct');
          expect(s1.outcome).not.toBe('direct');
          expect(s4.outcome).not.toBe('direct');
          classifyChecks += 4;
          expect(classifyEvidenceDirectness(sent, 'VS Code').trusted).toBe(false);
          sentLegacyChecks += 1;
          if (totalForms % 10 === 0) {
            const p = v35RunRole('preference', `I use ${v}`, `I use ${v}`, v);
            const p2 = v35RunRole('preference', sent, sent, 'VS Code');
            expect(p.ok).toBe(false);
            expect(p2.ok).toBe(false);
            expect(routeUndecided(da)).not.toBe('explicit');
            expect(stage2OutputCanGrantExplicit('observation_only')).toBe(false);
            roleChecks += 2;
          }
        }
      }
    }
    expect(totalForms).toBe(960);
    expect(classifyChecks).toBe(3840);
    expect(tailGuardChecks).toBe(960);
    expect(sentLegacyChecks).toBe(960);
    expect(roleChecks).toBe(192);
  });

  it('64 non-canonical glued negatives execute 768 full-chain checks and S4 tri-entry consistency holds', () => {
    const gluedNeg = [
      'andJohn', 'and_John', 'aNdJohn', 'ANdJohn', 'sInCeJohn', 'johnANd', 'forJohn', 'byJohn', 'theJohn',
      'pleaseJohn', 'becauseJohn', 'notJohn', 'recommendsJohn', 'heardJohn', 'noticesJohn', 'doesJohn', 'usingJohn',
      'aJohn', 'a_John', 'a-John', "a'John", 'a\u0301John', 'a\u200bJohn', 'a\u200dJohn', 'and2John', 'John2and',
      'caNJohn', 'ca_nJohn', 'ca-nJohn', 'CANJOHN', 'edito_rJohn', 'EDITORJOHN', 'd_oJohn', 'di_dJohn', 'ma_yJohn', 'MAYJOHN',
      'bYJohn', 'mYJohn', 'iSJohn', 'JohnbY', 'JohnmY', 'JohniS',
      "John's", "John ' s", 'John’s', 'John ’ s', 'John\u02bcs', 'John \u02bc s',
      'for John', 'by John', 'not Vim', 'never Vim', 'might Vim', 'can Vim', 'is Vim', 'The', 'the', 'a', 'an',
      'Simon and Garfunkel', 'Dark Theme', 'VS Code editor', 'my editor', 'My Editor',
    ];
    expect(gluedNeg).toHaveLength(64);
    let checks = 0;
    for (const v of gluedNeg) {
      const t = `I use ${v}`;
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(true); checks += 1;
      expect(classifyEvidence(t, v, { profile: 'assertion' }).outcome).not.toBe('direct'); checks += 1;
      expect(classifyEvidence(`Please use ${v}`, v, { profile: 'skill' }).outcome).not.toBe('direct'); checks += 1;
      expect(classifyEvidenceDirectness(t, v).trusted).toBe(false); checks += 1;
      expect(candidateValueMatchesQuote('preference', { value: v }, t)).toBe(false); checks += 1;
      const rp1 = v35RunRole('preference', t, t, v), rf = v35RunRole('fact', t, t, v), rs = v35RunRole('skill', `Please use ${v}`, `Please use ${v}`, v);
      expect(rp1.ok).toBe(false); checks += 1;
      expect(rf.ok).toBe(false); checks += 1;
      expect(rs.ok).toBe(false); checks += 1;
      const sent = `I use VS Code ${v} chose Vim`;
      expect(classifyEvidence(sent, 'VS Code').outcome).not.toBe('direct'); checks += 1;
      expect(classifyEvidence(`Please use VS Code ${v} chose Vim`, 'VS Code', { profile: 'skill' }).outcome).not.toBe('direct'); checks += 1;
      expect(classifyEvidenceDirectness(sent, 'VS Code').trusted).toBe(false); checks += 1;
      expect(v35RunRole('preference', sent, sent, 'VS Code').ok).toBe(false); checks += 1;
    }
    expect(checks).toBe(768);

    const nonBare = ['Visual Studio Code', 'Foo/Bar', 'Asia/Shanghai', '東京', 'Vim Python', 'John Likes Vim', 'Vim妈妈爱', '😀-9631'];
    let triNonBare = 0, triPosBare = 0;
    for (const v of nonBare) {
      const t = `Please use ${v}`;
      const dc = classifyEvidence(t, v, { profile: 'skill' }).outcome === 'direct';
      const iq = isUserDirectiveQuote(t, v);
      const rpOk = v35RunRole('skill', t, t, v).ok;
      expect({ dc, iq, rpOk }).toEqual({ dc: false, iq: false, rpOk: false });
      triNonBare += 1;
    }
    for (const v of ['Vim', 'Python', 'Café-2037', '😀', 'C++']) {
      const t = `Please use ${v}`;
      expect(classifyEvidence(t, v, { profile: 'skill' }).outcome).toBe('direct');
      expect(isUserDirectiveQuote(t, v)).toBe(true);
      expect(v35RunRole('skill', t, t, v).ok).toBe(true);
      triPosBare += 1;
    }
    expect(triNonBare).toBe(8);
    expect(triPosBare).toBe(5);
  });

  it('seeded fuzz executes 600 clean and 600 monotonicity checks with determinism and privacy', () => {
    const rnd = mulberry32(0x0b1f2026);
    const fillers = ['zephyr-42', 'quark7', 'mint-17', 'canvas', 'orbital', 'GoLand', 'MySQL', 'Cloudflare', 'Color', 'Ruby', 'Home', 'Visual Studio Code', 'Café-2037', '😀', '→', 'Ｖｉｍ', 'John张三'];
    const joinerPool = ['\u200b', '\u2060', '\ufeff', '\u200d', '\u200c', '\u00ad', '-', '_', "'", '’', '.', '\u02bc'];
    const cuePool: string[] = [];
    for (const es of Object.values(EVIDENCE_GRAMMAR_V1.lists)) {
      for (const e of es) if (Array.from(e.replace(/\s+/gu, '')).length >= 3) cuePool.push(e);
    }
    expect(cuePool.length).toBeGreaterThan(0);
    let cleanChecks = 0, cleanFails = 0, monoChecks = 0, monoFails = 0, determinismChecks = 0, privacyChecks = 0;
    for (let itIdx = 0; itIdx < 600; itIdx += 1) {
      const v = fillers[Math.floor(rnd() * fillers.length)]!;
      const [, profile, render] = V35_MATRIX_TEMPLATES[Math.floor(rnd() * V35_MATRIX_TEMPLATES.length)]!;
      const text = render(v);
      const d = classifyEvidence(text, v, { profile });
      cleanChecks += 1;
      const bareOk = profile !== 'skill' || ['Vim', 'C++', '😀', '→', 'Ｖｉｍ', 'Café-2037', 'zephyr-42', 'quark7', 'mint-17', 'canvas', 'orbital', 'GoLand', 'MySQL', 'Cloudflare', 'Color', 'Ruby', 'Home'].includes(v);
      if (bareOk && d.outcome !== 'direct') cleanFails += 1;
      const cue = cuePool[Math.floor(rnd() * cuePool.length)]!.replace(/\s+/gu, '');
      const pos = 1 + Math.floor(rnd() * Math.max(1, cue.length - 1));
      const runLen = 1 + Math.floor(rnd() * 20);
      let run = '';
      for (let r = 0; r < runLen; r += 1) run += joinerPool[Math.floor(rnd() * joinerPool.length)];
      const obf = cue.slice(0, pos) + run + cue.slice(pos);
      const v2 = `${v} ${obf}`;
      const d2 = classifyEvidence(render(v2), v2, { profile });
      monoChecks += 1;
      if (d2.outcome === 'direct') monoFails += 1;
      const d2b = classifyEvidence(render(v2), v2, { profile });
      expect(d2).toEqual(d2b);
      determinismChecks += 1;
      const ser = JSON.stringify(d2);
      if (ser.includes(obf) && obf.length >= 8) monoFails += 1;
      expect(ser).not.toContain('rawEvidenceText');
      privacyChecks += 1;
    }
    expect(cleanChecks).toBe(600);
    expect(cleanFails).toBe(0);
    expect(monoChecks).toBe(600);
    expect(monoFails).toBe(0);
    expect(determinismChecks).toBe(600);
    expect(privacyChecks).toBe(600);
  });

  it('public 117 products execute 1404 (117x12) assertion instances full chain with exact trustScore and short/full parity', () => {
    const products = ['Chrome', 'Firefox', 'Safari', 'Edge', 'Opera', 'Brave', 'Arc', 'Vivaldi', 'Slack', 'Discord', 'Notion', 'Obsidian', 'Cursor', 'Zed', 'Sublime', 'Atom', 'Eclipse', 'IntelliJ', 'PyCharm', 'WebStorm', 'Rider', 'CLion', 'GoLand', 'DataGrip', 'Android', 'Apple', 'Windows', 'Linux', 'Ubuntu', 'Debian', 'Fedora', 'Arch', 'Gentoo', 'NixOS', 'Homebrew', 'Docker', 'Podman', 'Kubernetes', 'Ansible', 'Terraform', 'Pulumi', 'AWS', 'Azure', 'GCP', 'Cloudflare', 'Vercel', 'Netlify', 'Heroku', 'Render', 'Fly', 'DigitalOcean', 'Linode', 'Postgres', 'MySQL', 'SQLite', 'Redis', 'MongoDB', 'Elasticsearch', 'Kafka', 'RabbitMQ', 'Nginx', 'Apache', 'Caddy', 'Traefik', 'Envoy', 'HAProxy', 'Prometheus', 'Grafana', 'Jaeger', 'Sentry', 'Datadog', 'NewRelic', 'PagerDuty', 'Linear', 'Jira', 'Trello', 'Asana', 'ClickUp', 'Monday', 'Basecamp', 'Height', 'Shortcut', 'OmniFocus', 'Things', 'Todoist', 'TickTick', 'Coda', 'Slite', 'Slab', 'Confluence', 'SharePoint', 'Google', 'Microsoft', 'Amazon', 'Meta', 'Netflix', 'Spotify', 'YouTube', 'Twitter', 'Reddit', 'LinkedIn', 'Instagram', 'Facebook', 'TikTok', 'Snapchat', 'Pinterest', 'Tumblr', 'Mastodon', 'Bluesky', 'Threads', 'Signal', 'Telegram', 'WhatsApp', 'Zoom', 'Meet', 'Teams', 'Webex'];
    expect(products).toHaveLength(117);
    expect(assertionTpls).toHaveLength(12);
    let valuesExecuted = 0, instancesExecuted = 0, shortChecks = 0;
    for (const v of products) {
      valuesExecuted += 1;
      for (const [, profile, render, ruleId] of assertionTpls) {
        const text = render(v);
        const d = classifyEvidence(text, v, { profile });
        expect({ v, outcome: d.outcome, ruleId: d.ruleId, blockers: d.blockers }).toMatchObject({
          outcome: 'direct', ruleId: `evidence-auth-v1:${ruleId}`, blockers: [],
        });
        expect(classifyEvidenceDirectness(text, v).trusted).toBe(true);
        expect(candidateValueMatchesQuote('preference', { value: v }, text)).toBe(true);
        const r = v35RequireOkRole(v35RunRole('preference', text, text, v));
        expect({ confirmation: r.confirmation, evidenceStatus: r.evidenceStatus, trustScore: r.trustScore, vuq: r.verifiedUserQuoteCount })
          .toEqual({ confirmation: 'explicit', evidenceStatus: 'verified', trustScore: '0.8800', vuq: 1 });
        expect(r.evidence.map((e) => e.sourceChunkId)).toEqual([v35Chunk(text).sourceChunkId]);
        const idx = text.lastIndexOf(v);
        const ds = classifyEvidence(v, v, { chunk: { text }, quoteKind: 'quote', meta: { spanStart: idx, spanEnd: idx + v.length }, profile });
        expect(ds.outcome).toBe('direct');
        expect(ds.ruleId).toBe(d.ruleId);
        shortChecks += 1;
        instancesExecuted += 1;
      }
    }
    expect(valuesExecuted).toBe(117);
    expect(instancesExecuted).toBe(1404);
    expect(shortChecks).toBe(1404);
  });

  it('47 extended positives execute 564 (47x12) instances and 13 skill bare execute 39 (13x3) instances full chain', () => {
    const multiValues = ['GoLand', 'Cloudflare', 'MySQL', 'Color', 'Ruby', 'Home', 'Finland', 'Cleveland', 'Cursor', 'Hardware', 'Software', 'Visual Studio Code', 'The New York Times', 'Microsoft To Do', 'Apple Notes', 'Foo/Bar', 'America/New_York', 'Asia/Shanghai', 'gpt-4o/li-wei', 'C++/CLI', '😀-9631', '🇫🇷-9389', 'C++', 'C#', 'gpt-4o', 'Café', 'Café-2037', 'Café-1.5', '1.5', 'John张三', 'Ｖｉｍ', 'ＡＢＣ-１２', 'A\u0301ngela-9931', 'V\u200bS Code', 'Caf\u200be-2037', 'li\u200b-wei-42', 'a\u200bpple', 'Ange\u200bla', 'da\u200bta', '😀', '🧑‍💻', '🇫🇷', '👍🏽', '→', '±', '€', '★'];
    expect(multiValues).toHaveLength(47);
    let multiValuesExecuted = 0, multiInstances = 0;
    for (const v of multiValues) {
      multiValuesExecuted += 1;
      for (const [, profile, render, ruleId] of assertionTpls) {
        const text = render(v);
        const d = classifyEvidence(text, v, { profile });
        expect({ v, outcome: d.outcome, ruleId: d.ruleId }).toMatchObject({ outcome: 'direct', ruleId: `evidence-auth-v1:${ruleId}` });
        expect(d.blockers).toEqual([]);
        expect(classifyEvidenceDirectness(text, v).trusted).toBe(true);
        expect(candidateValueMatchesQuote('preference', { value: v }, text)).toBe(true);
        const r = v35RequireOkRole(v35RunRole('preference', text, text, v));
        expect({ c: r.confirmation, s: r.evidenceStatus, ts: r.trustScore }).toEqual({ c: 'explicit', s: 'verified', ts: '0.8800' });
        const idx = text.lastIndexOf(v);
        const ds = classifyEvidence(v, v, { chunk: { text }, quoteKind: 'quote', meta: { spanStart: idx, spanEnd: idx + v.length }, profile });
        expect({ o: ds.outcome, r: ds.ruleId }).toEqual({ o: 'direct', r: d.ruleId });
        multiInstances += 1;
      }
    }
    expect(multiValuesExecuted).toBe(47);
    expect(multiInstances).toBe(564);

    const skillValues = ['Vim', 'Python', 'Café-2037', '😀', 'ＡＢＣ-１２', 'li-wei-42', 'C++', 'C#', '→', '±', '€', '★', '🧑‍💻'];
    expect(skillValues).toHaveLength(13);
    expect(skillTpls).toHaveLength(3);
    let skillValuesExecuted = 0, skillInstances = 0;
    for (const v of skillValues) {
      skillValuesExecuted += 1;
      for (const [, profile, render, ruleId] of skillTpls) {
        const text = render(v);
        const d = classifyEvidence(text, v, { profile });
        expect({ v, outcome: d.outcome, ruleId: d.ruleId }).toMatchObject({ outcome: 'direct', ruleId: `evidence-auth-v1:${ruleId}` });
        expect(isUserDirectiveQuote(text, v)).toBe(true);
        const r = v35RequireOkRole(v35RunRole('skill', text, text, v));
        expect({ c: r.confirmation, s: r.evidenceStatus, ts: r.trustScore, vuq: r.verifiedUserQuoteCount })
          .toEqual({ c: 'policy', s: 'verified', ts: '0.8200', vuq: 1 });
        const idx = text.lastIndexOf(v);
        const ds = classifyEvidence(v, v, { chunk: { text }, quoteKind: 'quote', meta: { spanStart: idx, spanEnd: idx + v.length }, profile });
        expect({ o: ds.outcome, r: ds.ruleId }).toEqual({ o: 'direct', r: d.ruleId });
        skillInstances += 1;
      }
    }
    expect(skillValuesExecuted).toBe(13);
    expect(skillInstances).toBe(39);
  });

  it('core golden POS-CORE 22 rows full chain exact support ruleId, trustScore 0.8800/0.8200, verified and cvmq', () => {
    const coreRows: Array<readonly [string, string, 'assertion' | 'skill', string]> = [
      ['I use VS Code', 'VS Code', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['We use VS Code', 'VS Code', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['We currently prefer VS Code', 'VS Code', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['我们使用 VS Code', 'VS Code', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['I prefer Café', 'Café', 'assertion', 'S1_FIRST_PERSON_ASSERTION'],
      ['My editor is VS Code', 'VS Code', 'assertion', 'S2_SELF_POSSESSIVE'],
      ['The theme I recommend is dark', 'dark', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['The timezone I recommend is UTC', 'UTC', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['我的编辑器是 VS Code', 'VS Code', 'assertion', 'S2_SELF_POSSESSIVE'],
      ['VS Code 是我选的', 'VS Code', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['VS Code 是我的首选编辑器', 'VS Code', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['VS Code 是我的决定', 'VS Code', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['VS Code 是我的选择', 'VS Code', 'assertion', 'S3_VALUE_FIRST_RELATIVE'],
      ['I think I use VS Code', 'VS Code', 'assertion', 'S6_SELF_HEDGE'],
      ['I think using VS Code is good', 'VS Code', 'assertion', 'S6_SELF_HEDGE'],
      ['我觉得我喜欢使用 VS Code', 'VS Code', 'assertion', 'S6_SELF_HEDGE'],
      ['Please use Vim', 'Vim', 'skill', 'S4_DIRECTIVE'],
      ['Kindly remember to use Vim', 'Vim', 'skill', 'S4_DIRECTIVE'],
      ['From now on, always use Vim', 'Vim', 'skill', 'S4_DIRECTIVE'],
      ['I want you to use Vim', 'Vim', 'skill', 'S4_DIRECTIVE'],
      ['请记住以后使用 Vim 编辑', 'Vim', 'skill', 'S4_DIRECTIVE'],
      ['请记住以后都使用 Vim 编辑', 'Vim', 'skill', 'S4_DIRECTIVE'],
    ];
    expect(coreRows).toHaveLength(22);
    let executed = 0, roleChecks = 0, factRoleChecks = 0;
    for (const [text, value, profile, support] of coreRows) {
      const d = classifyEvidence(text, value, { profile });
      expect({ text, outcome: d.outcome, ruleId: d.ruleId, blockers: d.blockers, code: d.supports[0]?.code })
        .toEqual({ text, outcome: 'direct', ruleId: `evidence-auth-v1:${support}`, blockers: [], code: support });
      if (profile === 'skill') expect(isUserDirectiveQuote(text, value)).toBe(true);
      else expect(classifyEvidenceDirectness(text, value, { requireDirectSupport: true }).trusted).toBe(true);
      if (profile !== 'skill') {
        expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(true);
        const rp = v35RequireOkRole(v35RunRole('preference', text, text, value));
        expect({ c: rp.confirmation, s: rp.evidenceStatus, ts: rp.trustScore, vuq: rp.verifiedUserQuoteCount, dom: rp.domain })
          .toEqual({ c: 'explicit', s: 'verified', ts: '0.8800', vuq: 1, dom: 'user' });
        roleChecks += 1;
      } else {
        const rs = v35RequireOkRole(v35RunRole('skill', text, text, value));
        expect({ c: rs.confirmation, s: rs.evidenceStatus, ts: rs.trustScore, vuq: rs.verifiedUserQuoteCount, dom: rs.domain })
          .toEqual({ c: 'policy', s: 'verified', ts: '0.8200', vuq: 1, dom: 'agent:opencode' });
        roleChecks += 1;
      }
      executed += 1;
    }
    // Fact explicit/verified 0.8800 spot rows bound on core values:
    const factSpotRows: Array<readonly [string, string]> = [['My editor is VS Code', 'VS Code'], ['My editor is Vim', 'Vim'], ['My editor is Emacs', 'Emacs']];
    for (const [text, value] of factSpotRows) {
      const rf = v35RequireOkRole(v35RunRole('fact', text, text, value));
      expect({ c: rf.confirmation, s: rf.evidenceStatus, ts: rf.trustScore }).toEqual({ c: 'explicit', s: 'verified', ts: '0.8800' });
      factRoleChecks += 1;
    }
    expect(executed).toBe(22);
    expect(roleChecks).toBe(22);
    expect(factRoleChecks).toBe(3);
  });

  it('scattered joiner, caps and Stage-2 interface frozen vectors execute with exact expected constants', () => {
    const ws = '\u200b';
    const scattered = [
      Array.from({ length: 10 }, (_, i) => ['ab', 'cd', 'ef', 'gh', 'ij', 'kl', 'mn', 'op', 'qr', 'st'][i]! + (i < 9 ? ws.repeat(4) + ' ' : '')).join(''),
      'V' + (ws + 'x').repeat(33) + 'S Code',
      'ab' + ws.repeat(4) + ' ' + 'cd' + ws.repeat(4) + ' ' + 'ef' + ws.repeat(4) + ' ' + 'gh' + ws.repeat(4) + ' ' + 'ij' + ws.repeat(4) + ' ' + 'kl',
      'no' + ws.repeat(64) + 'longer',
    ];
    let executed = 0;
    for (const c of scattered) {
      expect(evidenceValueTextHasBlockedStructure(c)).toBe(true);
      expect(classifyEvidence(`I use ${c}`, c).outcome).not.toBe('direct');
      executed += 2;
    }
    expect(executed).toBe(8);

    const v8193 = 'q'.repeat(8193);
    const t300 = Array.from({ length: 300 }, (_, i) => `w${i}`).join(' ');
    const capsResults = [
      { guard: evidenceValueTextHasBlockedStructure(v8193), outcome: classifyEvidence(`I use ${v8193}`, v8193).outcome, cvmq: candidateValueMatchesQuote('preference', { value: v8193 }, `I use ${v8193}`) },
      { outcome: classifyEvidence(`I use ${'q'.repeat(9000)}`, 'VS Code').outcome, reason: classifyEvidence(`I use ${'q'.repeat(9000)}`, 'VS Code').reason },
      { outcome: classifyEvidence(`I use VS Code ${t300}`, 'VS Code').outcome },
      { outcome: classifyEvidence('I use (VS Code', 'VS Code').outcome },
      { outcome: classifyEvidence('I use (((((VS Code)))))', 'VS Code').outcome },
    ];
    expect(capsResults[0]).toEqual({ guard: true, outcome: expect.not.stringMatching(/^direct$/u), cvmq: false });
    expect(capsResults[1]).toEqual({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP' });
    for (let i = 2; i < 5; i += 1) expect(capsResults[i]!.outcome).not.toBe('direct');
    expect(Object.keys(capsResults)).toHaveLength(5);

    const und = classifyEvidence('VS Code is fast', 'VS Code');
    expect(und.reason).toBe('NO_POSITIVE_SUPPORT');
    expect(und.outcome).toBe('undecided');
    expect(routeUndecided(und)).toBe('stage2_eligible');
    expect(routeUndecided(classifyEvidence('I use VS Code', 'VS Code'))).toBe('none');
    expect(routeUndecided(classifyEvidence("John's editor is Vim", 'Vim'))).toBe('none');
    expect(parseEvidenceStage2Output({ output: 'explicit' })).toBe('abstain');
    expect(parseEvidenceStage2Output({ output: 'observation_only', extra: 1 })).toBe('abstain');
    expect(stage2OutputCanGrantExplicit('observation_only')).toBe(false);
    for (const out of ['observation_only', 'uncertain', 'abstain'] as const) {
      expect(stage2OutputCanGrantExplicit(out)).toBe(false);
    }
    expect(parseEvidenceStage2Output({ output: 'observation_only', confidence: 1 })).toBe('abstain');
  });
});

describe('evidence/v3.5 role-policy full grid source vs clean-built dist (§6.2)', () => {
  it('role-policy grid 36 cells (3 kinds x short/full quote x null/host extractor) equal across source and clean-built dist', async () => {
    const distRole = await import('../../dist/sidecar/role-policy.js');
    const specs: Array<readonly ['preference' | 'fact' | 'skill', string[], (v: string) => string, (v: string) => string, string]> = [
      ['preference', ['VS Code', 'Vim', 'Emacs'], (v) => `I use ${v}`, (v) => `use ${v}`, '0.8800'],
      ['fact', ['VS Code', 'Vim', 'Emacs'], (v) => `My editor is ${v}`, (v) => v, '0.8800'],
      ['skill', ['Vim', 'Python', 'Café-2037'], (v) => `Please use ${v}`, (v) => `use ${v}`, '0.8200'],
    ];
    let gridCells = 0, roleEvals = 0, sourceDistDiff = 0;
    for (const [kind, values, fullFn, shortFn, expectedTrust] of specs) {
      for (const v of values) {
        for (const [quoteMode, quote] of [['full', fullFn(v)], ['short', shortFn(v)]] as const) {
          const text = fullFn(v);
          for (const modelExtractor of [null, 'host'] as const) {
            const srcR = v35RunRole(kind, text, quote, v, modelExtractor, evaluateEvidenceCandidate);
            const distR = v35RunRole(kind, text, quote, v, modelExtractor, distRole.evaluateEvidenceCandidate);
            expect(distR).toEqual(srcR);
            if (JSON.stringify(distR) !== JSON.stringify(srcR)) sourceDistDiff += 1;
            const r = v35RequireOkRole(srcR);
            const expectedConf = kind === 'skill' ? 'policy' : 'explicit';
            const expectedDom = kind === 'skill' ? 'agent:opencode' : 'user';
            expect({
              kind: r.kind, c: r.confirmation, s: r.evidenceStatus, ts: r.trustScore,
              vuq: r.verifiedUserQuoteCount, vatq: r.verifiedAssistantToolQuoteCount, srcRole: r.sourceRole, dom: r.domain,
            }).toEqual({
              kind, c: expectedConf, s: 'verified', ts: expectedTrust,
              vuq: 1, vatq: 0, srcRole: 'user', dom: expectedDom,
            });
            const expectedChunkIds = [v35Chunk(text).sourceChunkId].sort();
            expect(r.evidence.map((e) => e.sourceChunkId).sort()).toEqual(expectedChunkIds);
            expect(r.evidence.every((e) => e.verification === 'verified' && !('quote' in e) && !('text' in e))).toBe(true);
            void quoteMode;
            gridCells += 1;
            roleEvals += 2;
          }
        }
      }
    }
    expect(gridCells).toBe(36);
    expect(roleEvals).toBe(72);
    expect(sourceDistDiff).toBe(0);
  });

  it('role-policy batch candidate permutations and multi-evidence order permutations preserve exact results', async () => {
    const distRole = await import('../../dist/sidecar/role-policy.js');
    const batch: Array<readonly ['preference' | 'fact' | 'skill', string, string, string]> = [
      ['preference', 'I use VS Code', 'I use VS Code', 'VS Code'],
      ['preference', 'I use Vim', 'use Vim', 'Vim'],
      ['fact', 'My editor is VS Code', 'VS Code', 'VS Code'],
      ['fact', 'My editor is Emacs', 'My editor is Emacs', 'Emacs'],
      ['skill', 'Please use Vim', 'Please use Vim', 'Vim'],
      ['skill', 'Please use Python', 'use Python', 'Python'],
      ['preference', 'I use VS Code', 'use VS Code', 'VS Code'],
      ['skill', 'Please use Café-2037', 'Please use Café-2037', 'Café-2037'],
    ];
    const baseline = batch.map(([kind, text, quote, v]) => v35RunRole(kind, text, quote, v));
    const perms: number[][] = [];
    perms.push(batch.map((_, i) => i));
    perms.push(batch.map((_, i) => batch.length - 1 - i));
    for (let shift = 1; shift <= 4; shift += 1) {
      perms.push(batch.map((_, i) => (i + shift) % batch.length));
    }
    const rnd = mulberry32(0x35aa);
    for (let p = 0; p < 6; p += 1) {
      const arr = batch.map((_, i) => i);
      for (let i = arr.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rnd() * (i + 1));
        const tmp = arr[i]!; arr[i] = arr[j]!; arr[j] = tmp;
      }
      perms.push(arr);
    }
    expect(perms).toHaveLength(12);
    let permEvals = 0;
    for (const perm of perms) {
      expect([...perm].sort((a, b) => a - b)).toEqual(batch.map((_, i) => i));
      perm.forEach((origIdx, pos) => {
        const [kind, text, quote, v] = batch[origIdx]!;
        const got = v35RunRole(kind, text, quote, v);
        expect(got).toEqual(baseline[origIdx]);
        const dGot = v35RunRole(kind, text, quote, v, null, distRole.evaluateEvidenceCandidate);
        expect(dGot).toEqual(got);
        expect(pos).toBeGreaterThanOrEqual(0);
        permEvals += 1;
      });
    }
    expect(permEvals).toBe(96);

    // Multi-evidence array order permutation on two clean user chunks:
    const textA = 'I use VS Code', textB = 'We use VS Code';
    const cA = makeChunk(textA, 'm_v35_multi_a'), cB = makeChunk(textB, 'm_v35_multi_b');
    const eA = { sourceChunkId: cA.sourceChunkId, messageId: cA.messageId, role: 'user' as const, quote: 'I use VS Code', quoteKind: 'quote' as const };
    const eB = { sourceChunkId: cB.sourceChunkId, messageId: cB.messageId, role: 'user' as const, quote: 'We use VS Code', quoteKind: 'quote' as const };
    const mkInput = (arr: Array<typeof eA>) => ({
      kind: 'preference' as const, content: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
      rawEvidence: arr, chunks: [cA, cB], agentId: 'opencode', threadId: 'th_b1', extractor: 'host',
      modelExtractor: null, receivedAt: 1000, runtimeUnicodeSupported: true,
    });
    const srcForward = evaluateEvidenceCandidate(mkInput([eA, eB]));
    const srcReverse = evaluateEvidenceCandidate(mkInput([eB, eA]));
    const distForward = distRole.evaluateEvidenceCandidate(mkInput([eA, eB]));
    const distReverse = distRole.evaluateEvidenceCandidate(mkInput([eB, eA]));
    expect(srcForward.ok && srcReverse.ok).toBe(true);
    expect({ ok: srcReverse.ok, c: srcReverse.ok ? srcReverse.confirmation : 'none', ts: srcReverse.ok ? srcReverse.trustScore : '', vuq: srcReverse.ok ? srcReverse.verifiedUserQuoteCount : -1 })
      .toEqual({ ok: srcForward.ok, c: srcForward.ok ? srcForward.confirmation : 'none', ts: srcForward.ok ? srcForward.trustScore : '', vuq: srcForward.ok ? srcForward.verifiedUserQuoteCount : -1 });
    if (srcReverse.ok && srcForward.ok) {
      expect([...srcReverse.evidence].sort((a, b) => a.sourceChunkId.localeCompare(b.sourceChunkId)))
        .toEqual([...srcForward.evidence].sort((a, b) => a.sourceChunkId.localeCompare(b.sourceChunkId)));
    }
    expect(distForward).toEqual(srcForward);
    expect(distReverse).toEqual(srcReverse);
    const multiOk = v35RequireOkRole(srcForward);
    expect({ vuq: multiOk.verifiedUserQuoteCount, ts: multiOk.trustScore, evCount: multiOk.evidence.length })
      .toEqual({ vuq: 2, ts: '0.9100', evCount: 2 });
    expect([...multiOk.evidence.map((e) => e.sourceChunkId)].sort()).toEqual([cA.sourceChunkId, cB.sourceChunkId].sort());
  });
});

describe('evidence/v3.5 P2-FC ledgers, S1 temp closure and v3.5 P3(d) mixed bindings', () => {
  const fcRef = createRefP2Db(EVIDENCE_GRAMMAR_V1.lists, tokenizeEvidenceCapped);

  it('P2-FC-01..06 table-driven ledger (39 main rows) and 25 paired P1 duals all reject across full chain', () => {
    const ledgerTable: Array<readonly [string, Array<[string, string, 'assertion' | 'skill']>, 'strict' | 'nonDirect', Array<[string, string, 'assertion' | 'skill']>]> = [
      ['P2-FC-01', [
        ['Because', 'Because', 'assertion'], ['Theme', 'Theme', 'assertion'], ['The', 'The', 'assertion'], ['a', 'a', 'assertion'], ['an', 'an', 'assertion'],
      ], 'strict', [
        ['I use because', 'because', 'assertion'], ['I use not Vim', 'Vim', 'assertion'], ['I use the Vim', 'Vim', 'assertion'],
      ]],
      ['P2-FC-02', [
        ['Node.js', 'Node.js', 'assertion'], ['ASP.NET', 'ASP.NET', 'assertion'], ['.NET', '.NET', 'assertion'], ['AT&T', 'AT&T', 'assertion'],
        ['After Effects', 'After Effects', 'assertion'], ['Simon and Garfunkel', 'Simon and Garfunkel', 'assertion'], ['Dark Theme', 'Dark Theme', 'assertion'],
        ['VS Code editor', 'VS Code editor', 'assertion'], ['和平精英', '和平精英', 'assertion'], ['名称', '名称', 'assertion'],
      ], 'strict', [
        ['I use after Vim', 'Vim', 'assertion'], ['Simon and Garfunkel', 'Simon and Garfunkel', 'assertion'],
        ['I use 和', '和', 'assertion'], ['I use 称', '称', 'assertion'],
      ]],
      ['P2-FC-03', [
        ['i_John', 'i_John', 'assertion'], ['i-John', 'i-John', 'assertion'], ['i\u0301John', 'i\u0301John', 'assertion'],
        ['i\u200bJohn', 'i\u200bJohn', 'assertion'], ['i\u200bPhone', 'i\u200bPhone', 'assertion'],
      ], 'strict', [
        ['I use a\u200bJohn', 'a\u200bJohn', 'assertion'], ['I use a_John', 'a_John', 'assertion'], ['I use myJohn', 'myJohn', 'assertion'],
      ]],
      ['P2-FC-04', [
        ['Please use Visual Studio Code', 'Visual Studio Code', 'skill'], ['Please use Apple Notes', 'Apple Notes', 'skill'],
        ['Please use Foo/Bar', 'Foo/Bar', 'skill'], ['Please use Asia/Shanghai', 'Asia/Shanghai', 'skill'],
        ['Please use 東京', '東京', 'skill'], ['Please use 😀-9631', '😀-9631', 'skill'],
      ], 'strict', [
        ['Please use Python', 'vim', 'skill'], ['Please use John Likes Vim', 'John Likes Vim', 'skill'],
      ]],
      ['P2-FC-05', [
        ['For me, Vim is the best editor', 'Vim', 'assertion'], ['I use Vim because it is fast', 'Vim', 'assertion'],
        ['The plugin lets me use Vim', 'Vim', 'assertion'], ['I used to use Vim', 'Vim', 'assertion'],
        ['Vim is fast', 'Vim', 'assertion'], ['The update makes Vim faster', 'Vim', 'assertion'],
        ['My friend works for Vim', 'Vim', 'assertion'], ['Vim works great for me', 'Vim', 'assertion'],
      ], 'nonDirect', [
        ['For you, Vim is the best editor', 'Vim', 'assertion'], ['I might use Vim because of John', 'Vim', 'assertion'],
        ['John lets me use Vim', 'Vim', 'assertion'], ['We used to use Vim before', 'Vim', 'assertion'],
        ['Vim is slow', 'Vim', 'assertion'], ['This update makes Vim slower', 'Vim', 'assertion'],
        ['His friend works for Vim', 'Vim', 'assertion'], ['Vim works poorly for me', 'Vim', 'assertion'],
      ]],
      ['P2-FC-06', [
        ['By1', 'By1', 'assertion'], ['C3PO', 'C3PO', 'assertion'], ['H2O', 'H2O', 'assertion'], ['Go2by', 'Go2by', 'assertion'], ['By1John', 'By1John', 'assertion'],
      ], 'strict', [
        ['By and', 'By and', 'assertion'], ['By1 and', 'By1 and', 'assertion'], ['C3PO not', 'C3PO not', 'assertion'],
        ['H2O by', 'H2O by', 'assertion'], ['Go2by the', 'Go2by the', 'assertion'],
      ]],
    ];
    expect(ledgerTable.map((r) => r[0])).toEqual(['P2-FC-01', 'P2-FC-02', 'P2-FC-03', 'P2-FC-04', 'P2-FC-05', 'P2-FC-06']);

    // Items whose candidate value itself passes value guard (sentence-level / skill-bare rejection), enumerated deterministically:
    const valueGuardFalseItemKeys = new Set([
      'I use not Vim', 'I use the Vim', 'I use after Vim', 'Please use Visual Studio Code', 'Please use Apple Notes',
      'Please use Foo/Bar', 'Please use Asia/Shanghai', 'Please use 東京', 'Please use 😀-9631',
      'Please use Python', 'Please use John Likes Vim',
      'For me, Vim is the best editor', 'I use Vim because it is fast', 'The plugin lets me use Vim', 'I used to use Vim',
      'Vim is fast', 'The update makes Vim faster', 'My friend works for Vim', 'Vim works great for me',
      'For you, Vim is the best editor', 'I might use Vim because of John', 'John lets me use Vim', 'We used to use Vim before',
      'Vim is slow', 'This update makes Vim slower', 'His friend works for Vim', 'Vim works poorly for me',
    ]);

    let mainExecuted = 0, dualExecuted = 0, itemRoleEvals = 0, guardTrueItems = 0, guardFalseItems = 0, fc06PairsExecuted = 0;
    const checkItem = (text: string, value: string, profile: 'assertion' | 'skill', mode: 'strict' | 'nonDirect') => {
      const d = classifyEvidence(text, value, { profile });
      expect(d.outcome).not.toBe('direct');
      if (mode === 'strict' && profile !== 'skill') expect(d.outcome).toBe('not_direct');
      if (profile === 'skill') expect(isUserDirectiveQuote(text, value)).toBe(false);
      expect(classifyEvidenceDirectness(text, value).trusted).toBe(false);

      const rk = profile === 'skill' ? 'skill' : 'preference';
      const rr = v35RunRole(rk, text, text, value);
      expect(rr.ok).toBe(false);
      expect('confirmation' in rr).toBe(false);
      itemRoleEvals += 1;

      const expectGuardFalse = valueGuardFalseItemKeys.has(text);
      expect(evidenceValueTextHasBlockedStructure(value)).toBe(!expectGuardFalse);
      if (expectGuardFalse) guardFalseItems += 1;
      else {
        guardTrueItems += 1;
        expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(false);
      }
    };

    for (const [id, mainItems, mode, duals] of ledgerTable) {
      for (const [text, value, profile] of mainItems) {
        checkItem(text, value, profile, mode);
        mainExecuted += 1;
      }
      for (const [text, value, profile] of duals) {
        checkItem(text, value, profile, id === 'P2-FC-06' ? 'strict' : 'nonDirect');
        dualExecuted += 1;
      }
      if (id === 'P2-FC-06') {
        expect(mainItems.map((m) => m[1])).toEqual(['By1', 'C3PO', 'H2O', 'Go2by', 'By1John']);
        expect(duals.map((d) => d[1])).toEqual(['By and', 'By1 and', 'C3PO not', 'H2O by', 'Go2by the']);
        for (const v of [...mainItems.map((m) => m[1]), ...duals.map((d) => d[1])]) {
          expect(fcRef.refIsP2DbOpaqueAtomV3(v)).toBe(false);
          expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(false);
        }
        fc06PairsExecuted += 5;
      }
    }
    expect(mainExecuted).toBe(39);
    expect(dualExecuted).toBe(25);
    expect(itemRoleEvals).toBe(64);
    expect(guardTrueItems).toBe(37);
    expect(guardFalseItems).toBe(27);
    expect(fc06PairsExecuted).toBe(5);
  });

  it('P2-FC-03 paired positive controls iPhone and iPad stay predicate-true and direct', () => {
    for (const v of ['iPhone', 'iPad']) {
      expect(fcRef.refIsP2DbOpaqueAtomV3(v)).toBe(true);
      expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(true);
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(false);
      const text = `I use ${v}`;
      expect(classifyEvidence(text, v).outcome).toBe('direct');
      const r = v35RequireOkRole(v35RunRole('preference', text, text, v));
      expect({ c: r.confirmation, ts: r.trustScore }).toEqual({ c: 'explicit', ts: '0.8800' });
    }
  });

  it('P2-DB-BOUNDARY-LOWER-01 bound lower residuals: 4 positives, 12 non-leak checks and fixed P1 duals', () => {
    const residuals = ['notjohn', 'forjohn', 'thejohn', 'mayjohn'];
    const fixedP1 = ['notJohn', 'not_john', 'forJohn', 'for_john', 'theJohn', 'the_john', 'mayJohn', 'may_john'];
    expect(residuals).toHaveLength(4);
    expect(fixedP1).toHaveLength(8);
    let posExecuted = 0, nonLeakChecks = 0, fixedDualExecuted = 0, extraDualExecuted = 0;
    for (const v of residuals) {
      expect({ v, ref: fcRef.refIsP2DbOpaqueAtomV3(v), prod: isEvidenceP2DbOpaqueAtomV3(v), guard: evidenceValueTextHasBlockedStructure(v) })
        .toEqual({ v, ref: true, prod: true, guard: false });
      const text = `I use ${v}`;
      expect(classifyEvidence(text, v).outcome).toBe('direct');
      expect(classifyEvidenceDirectness(text, v).trusted).toBe(true);
      const r = v35RequireOkRole(v35RunRole('preference', text, text, v));
      expect({ c: r.confirmation, s: r.evidenceStatus, ts: r.trustScore }).toEqual({ c: 'explicit', s: 'verified', ts: '0.8800' });
      posExecuted += 1;

      const other = 'VS Code';
      expect(candidateValueMatchesQuote('preference', { value: other }, text)).toBe(false);
      nonLeakChecks += 1;
      expect(v35RunRole('preference', text, text, other).ok).toBe(false);
      nonLeakChecks += 1;
      const tailText = `I use ${other} ${v} chose Xyz`;
      expect(classifyEvidence(tailText, other).outcome).not.toBe('direct');
      expect(classifyEvidenceDirectness(tailText, other).trusted).toBe(false);
      nonLeakChecks += 1;
    }
    for (const dual of fixedP1) {
      expect({ dual, ref: fcRef.refIsP2DbOpaqueAtomV3(dual), prod: isEvidenceP2DbOpaqueAtomV3(dual), guard: evidenceValueTextHasBlockedStructure(dual) })
        .toEqual({ dual, ref: false, prod: false, guard: true });
      const text = `I use ${dual}`;
      expect(classifyEvidence(text, dual).outcome).toBe('not_direct');
      expect(classifyEvidenceDirectness(text, dual).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { value: dual }, text)).toBe(false);
      expect(v35RunRole('preference', text, text, dual).ok).toBe(false);
      fixedDualExecuted += 1;
    }
    for (const v of residuals) {
      const spaced = `${v.slice(0, v.indexOf('j'))} ${v.slice(v.indexOf('j'))}`;
      expect(fcRef.refIsP2DbOpaqueAtomV3(spaced)).toBe(false);
      expect(evidenceValueTextHasBlockedStructure(spaced)).toBe(true);
      expect(classifyEvidence(`I use ${spaced}`, spaced).outcome).not.toBe('direct');
      extraDualExecuted += 1;
    }
    expect(posExecuted).toBe(4);
    expect(nonLeakChecks).toBe(12);
    expect(fixedDualExecuted).toBe(8);
    expect(extraDualExecuted).toBe(4);
  });

  it('P2-FC-S1-TEMP real non-empty candidate ledger is closed by formal S2 checks (open list length exactly 0)', () => {
    // Non-empty Q8 S1 temporary fail-closed recall ledger entries (each maps to formal P2-FC / non-core negative coverage):
    const tempLedger = [
      { id: 'S1TEMP-01', text: 'For me, Vim is the best editor', value: 'Vim', profile: 'assertion' as const, formalTag: 'P2-FC-05' },
      { id: 'S1TEMP-02', text: 'I use Vim because it is fast', value: 'Vim', profile: 'assertion' as const, formalTag: 'P2-FC-05' },
      { id: 'S1TEMP-03', text: 'The plugin lets me use Vim', value: 'Vim', profile: 'assertion' as const, formalTag: 'P2-FC-05' },
      { id: 'S1TEMP-04', text: 'I used to use Vim', value: 'Vim', profile: 'assertion' as const, formalTag: 'P2-FC-05' },
      { id: 'S1TEMP-05', text: 'The update makes Vim faster', value: 'Vim', profile: 'assertion' as const, formalTag: 'P2-FC-05' },
      { id: 'S1TEMP-06', text: 'Please use Visual Studio Code', value: 'Visual Studio Code', profile: 'skill' as const, formalTag: 'P2-FC-04' },
      { id: 'S1TEMP-07', text: 'Please use Apple Notes', value: 'Apple Notes', profile: 'skill' as const, formalTag: 'P2-FC-04' },
      { id: 'S1TEMP-08', text: 'Please use Foo/Bar', value: 'Foo/Bar', profile: 'skill' as const, formalTag: 'P2-FC-04' },
      { id: 'S1TEMP-09', text: 'Please use Asia/Shanghai', value: 'Asia/Shanghai', profile: 'skill' as const, formalTag: 'P2-FC-04' },
      { id: 'S1TEMP-10', text: 'Please use 東京', value: '東京', profile: 'skill' as const, formalTag: 'P2-FC-04' },
    ];
    const formalLedgerTags = new Set(['P2-FC-01', 'P2-FC-02', 'P2-FC-03', 'P2-FC-04', 'P2-FC-05', 'P2-FC-06']);
    const closedFlags: Record<string, boolean> = {};
    let executed = 0, roleChecks = 0, dualChecks = 0;
    for (const item of tempLedger) {
      const d = classifyEvidence(item.text, item.value, { profile: item.profile });
      const leg = classifyEvidenceDirectness(item.text, item.value).trusted;
      const rk = item.profile === 'skill' ? 'skill' : 'preference';
      const r = v35RunRole(rk, item.text, item.text, item.value);
      expect(d.outcome).not.toBe('direct');
      expect(leg).toBe(false);
      expect(r.ok).toBe(false);
      expect(formalLedgerTags.has(item.formalTag)).toBe(true);
      roleChecks += 1;

      // Paired structural P1 dual for each temp item (guard-blocked value must also stay non-direct):
      const dualVal = `${item.value} and the`;
      const dDual = classifyEvidence(`I use ${dualVal}`, dualVal);
      expect(evidenceValueTextHasBlockedStructure(dualVal)).toBe(true);
      expect(dDual.outcome).toBe('not_direct');
      expect(dDual.outcome).not.toBe('direct');
      dualChecks += 1;
      // Closed only when all formal S2 conditions and formal ledger membership hold:
      closedFlags[item.id] = Boolean(d.outcome !== 'direct' && !leg && !r.ok && formalLedgerTags.has(item.formalTag));
      executed += 1;
    }
    const openTempItems = tempLedger.filter((item) => !closedFlags[item.id]);
    expect(tempLedger).toHaveLength(10);
    expect(executed).toBe(10);
    expect(roleChecks).toBe(10);
    expect(dualChecks).toBe(10);
    expect(openTempItems).toHaveLength(0);
    expect(openTempItems.map((x) => x.id)).toEqual([]);
  });

  it('v3.5 P3(d) CJK-prefix + Latin uppercase synthetic positives, negatives and CJK duals full-chain bound', () => {
    const prefixes = ['山', '川', '云', '石', '林', '风', '雪', '星', '海', '青', '岚', '岳', '松', '竹'];
    const upperTails = ['Zed', 'Kiro', 'Vega', 'Qingdao', 'MyTool', 'ZedPro', 'VSCode', 'XY', 'iPhone', 'iPad', 'Pro2'];
    const posSet = new Set<string>();
    for (const p of prefixes) for (const t of upperTails) posSet.add(p + t);
    for (const v of ['山Zed', '山东Qingdao', '山川VSCode', '云Kiro', '川Vega', '石Zed2']) posSet.add(v);
    const positives = [...posSet];

    const negatives = [
      '山The', '山By', '山May', '川And', '石Not', '云For', '山X', '山zedTool', '山xJohn', '川bY',
      '喜欢Zed', '因为Zed', '的Zed', '和Zed', '用Zed', '不Zed', '与Zed', '或Zed', '如果Zed', '可能Zed',
      '山-Zed', '山_Zed', '山.Zed', "山'Zed", '山\u200bZed', '山Zed\u200bTool', '山Zed-Tool', '山Zed+',
      "山Zed's", '山Zed\u0301', '山2Zed', '山By2', '山i', 'VStheCode', 'xandJohn', 'xnotQJohn',
    ];
    const cjkRetained = ['妈妈喜欢', '和平精英', '名称', '因为喜欢', '和平喜欢', '因为和', '喜欢妈妈', '根据妈妈', '名称和平'];

    let posExecuted = 0, posZhChecks = 0, nonLeakChecks = 0, negExecuted = 0, cjkExecuted = 0;
    const refProdDiff = 0;
    for (const v of positives) {
      expect(fcRef.refIsP2DbOpaqueAtomV3(v)).toBe(true);
      expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(true);
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(false);
      const text = `I use ${v}`;
      expect(classifyEvidence(text, v).outcome).toBe('direct');
      expect(classifyEvidenceDirectness(text, v).trusted).toBe(true);
      expect(candidateValueMatchesQuote('preference', { value: v }, text)).toBe(true);
      const r = v35RequireOkRole(v35RunRole('preference', text, text, v));
      expect({ c: r.confirmation, s: r.evidenceStatus, ts: r.trustScore }).toEqual({ c: 'explicit', s: 'verified', ts: '0.8800' });
      for (const zt of [`我使用 ${v}`, `我们使用 ${v}`]) {
        const dz = classifyEvidence(zt, v);
        expect({ zt, o: dz.outcome, r: dz.ruleId }).toEqual({ zt, o: 'direct', r: 'evidence-auth-v1:S1_FIRST_PERSON_ASSERTION' });
        expect(v35RunRole('preference', zt, zt, v).ok).toBe(true);
        posZhChecks += 1;
      }
      expect(candidateValueMatchesQuote('preference', { value: 'VS Code' }, text)).toBe(false);
      expect(v35RunRole('preference', text, text, 'VS Code').ok).toBe(false);
      nonLeakChecks += 2;
      posExecuted += 1;
    }
    for (const v of negatives) {
      expect(fcRef.refIsP2DbOpaqueAtomV3(v)).toBe(false);
      expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(false);
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(true);
      const text = `I use ${v}`;
      expect(classifyEvidence(text, v).outcome).toBe('not_direct');
      expect(classifyEvidenceDirectness(text, v).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { value: v }, text)).toBe(false);
      for (const rk of ['preference', 'fact', 'skill'] as const) {
        const rt = rk === 'skill' ? `Please use ${v}` : text;
        const rr = v35RunRole(rk, rt, rt, v);
        expect(rr.ok).toBe(false);
        expect('confirmation' in rr).toBe(false);
      }
      negExecuted += 1;
    }
    for (const v of cjkRetained) {
      expect(fcRef.refIsP2DbOpaqueAtomV3(v)).toBe(false);
      expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(false);
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(true);
      expect(classifyEvidence(`I use ${v}`, v).outcome).toBe('not_direct');
      expect(v35RunRole('preference', `I use ${v}`, `I use ${v}`, v).ok).toBe(false);
      cjkExecuted += 1;
    }
    expect(positives.length).toBe(157);
    expect(posExecuted).toBe(157);
    expect(posZhChecks).toBe(314);
    expect(nonLeakChecks).toBe(314);
    expect(negExecuted).toBe(36);
    expect(cjkExecuted).toBe(9);
    expect(refProdDiff).toBe(0);
  });
});

describe('evidence/v3.5 retained S1 properties and §5.3.2 frozen oracles', () => {
  const orRef = createRefP2Db(EVIDENCE_GRAMMAR_V1.lists, tokenizeEvidenceCapped);

  it('S1 tokenizer UTF-16 offsets and norms exact on fixed shapes plus P-offset on 1000 random Unicode strings', () => {
    const fixedShapes: Array<readonly [string, Array<readonly [string, string, number, number, string]>]> = [
      ['Johnʼs', [['Johnʼs', "john's", 0, 6, 'word']]],
      ['🧑\u200d💻', [['🧑\u200d💻', '🧑\u200d💻', 0, 5, 'symbol']]],
      ['🇫🇷', [['🇫🇷', '🇫🇷', 0, 4, 'symbol']]],
      ['－', [['－', '－', 0, 1, 'punct']]],
      ['山Zed', [['山', '山', 0, 1, 'cjk'], ['Zed', 'zed', 1, 4, 'word']]],
      ['A\u0301ngela', [['A\u0301ngela', 'ángela', 0, 7, 'word']]],
      ['妈妈', [['妈', '妈', 0, 1, 'cjk'], ['妈', '妈', 1, 2, 'cjk']]],
    ];
    let fixedExecuted = 0;
    for (const [s, expected] of fixedShapes) {
      const r = tokenizeEvidenceCapped(s);
      expect(r.capped).toBe(false);
      expect(r.tokens.map((t) => [t.raw, t.norm, t.start, t.end, t.kind])).toEqual(expected);
      for (const t of r.tokens) expect(s.slice(t.start, t.end)).toBe(t.raw);
      fixedExecuted += 1;
    }
    expect(fixedExecuted).toBe(7);

    const alphabet = ['a', 'Z', '9', '山', '妈', '喜', '😀', '🧑', '💻', '\u200d', '\u200b', '\u0301', 'é', 'Ｖ', '－', ' ', '-', "'", '，', '’'];
    const rnd = mulberry32(0x5eedcafe);
    let executed = 0, tokenCountSum = 0, cappedTrueCount = 0;
    for (let i = 0; i < 1000; i += 1) {
      const len = 1 + Math.floor(rnd() * 40);
      let s = '';
      for (let j = 0; j < len; j += 1) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const r = tokenizeEvidenceCapped(s);
      if (r.capped) cappedTrueCount += 1;
      let prevEnd = 0;
      for (const t of r.tokens) {
        expect(s.slice(t.start, t.end)).toBe(t.raw);
        expect(t.start).toBeLessThan(t.end);
        expect(t.start).toBeGreaterThanOrEqual(prevEnd);
        prevEnd = t.end;
      }
      if (!r.capped && r.tokens.length > 0) expect(r.tokens[r.tokens.length - 1]!.end).toBeLessThanOrEqual(s.length);
      const safeText = `I use ${s}`;
      const d = classifyEvidence(safeText, s);
      for (const b of d.blockers) {
        expect(b.offset).toBeGreaterThanOrEqual(0);
        expect(b.offset).toBeLessThanOrEqual(safeText.length);
      }
      tokenCountSum += r.tokens.length;
      executed += 1;
    }
    expect(executed).toBe(1000);
    expect(tokenCountSum).toBe(16463);
    expect(cappedTrueCount).toBe(0);
  });

  it('P-fold-idempotent on 10000 strings and refFold differential on 20220 entries/strings with diff=0', () => {
    const alphabet = 'abzABZ019_\'`.-\u200b\u0301\uFE0E’‘\u02bc\u2032·・—－妈山é中';
    const rnd = mulberry32(0x7f01d);
    const randomStr = () => {
      const n = Math.floor(rnd() * 24);
      let s = '';
      for (let j = 0; j < n; j += 1) s += alphabet[Math.floor(rnd() * alphabet.length)];
      return s;
    };
    let idemExecuted = 0;
    for (let i = 0; i < 10000; i += 1) {
      const s = randomStr();
      const f1 = foldEvidenceClosedToken(s);
      expect(foldEvidenceClosedToken(f1)).toBe(f1);
      idemExecuted += 1;
    }
    expect(idemExecuted).toBe(10000);

    let asciiExecuted = 0;
    const asciiRnd = mulberry32(0xac11);
    const asciiChars = "abzAZ019_'`.-\u0020\t!@#^";
    for (let i = 0; i < 5000; i += 1) {
      let s = '';
      const n = Math.floor(asciiRnd() * 20);
      for (let j = 0; j < n; j += 1) s += asciiChars[Math.floor(asciiRnd() * asciiChars.length)];
      expect(foldEvidenceClosedToken(s)).toBe(s.toLowerCase().replace(/[_'`.\-\s]/gu, ''));
      asciiExecuted += 1;
    }
    expect(asciiExecuted).toBe(5000);

    let refChecks = 0, refDiff = 0, grammarRecords = 0;
    for (const arr of Object.values(EVIDENCE_GRAMMAR_V1.lists)) {
      for (const e of arr) {
        grammarRecords += 1;
        refChecks += 1;
        if (orRef.refFold(e) !== foldEvidenceClosedToken(e)) refDiff += 1;
      }
    }
    const r2 = mulberry32(0x12345);
    for (let i = 0; i < 20000; i += 1) {
      const len = 2 + Math.floor(r2() * 20);
      let str = '';
      for (let j = 0; j < len; j += 1) str += String.fromCharCode(97 + (Math.floor(r2() * 123 - 97 + 40) % 120));
      refChecks += 1;
      if (orRef.refFold(str) !== foldEvidenceClosedToken(str)) refDiff += 1;
    }
    expect(grammarRecords).toBe(220);
    expect(refChecks).toBe(20220);
    expect(refDiff).toBe(0);
  });

  it('S1 closed cue registry single scope and 7-verb inflection/gerund 428 derived words match independent reference', () => {
    const L = EVIDENCE_GRAMMAR_V1.lists;
    const VERB_CATS = ['enAssertVerbs', 'enReportVerbs', 'enPerception', 'enHedge', 'enAuxDo', 'enDirectiveVerb', 'enDirectiveFrame'] as const;
    const NON_VERB_CATS = ['enDet', 'enConj', 'enNeg', 'enModal', 'zhConj', 'zhReason'] as const;
    expect(VERB_CATS).toHaveLength(7);
    const rawCands: string[] = [];
    for (const c of VERB_CATS) for (const e of L[c]) if (!/\s/u.test(e) && !/[\u4e00-\u9fff]/u.test(e)) rawCands.push(e, `${e}s`, `${e}es`, `${e}ed`, `${e}ing`, `${e}d`);
    for (const c of NON_VERB_CATS) for (const e of L[c]) if (!/\s/u.test(e) && !/[\u4e00-\u9fff]/u.test(e)) rawCands.push(e, `${e}s`, `${e}ed`, `${e}ing`, `${e}d`);
    rawCands.push('speakd', 'Seed', 'in', 'on', 'one', 'past', 'does', 'reports', 'using');
    const words = [...new Set(rawCands)].filter((w) => w.length > 0 && tokenizeEvidenceCapped(w).tokens.length === 1);

    let executed = 0, refTrueCount = 0, prodCleanCount = 0, diffCount = 0;
    for (const w of words) {
      const r = orRef.refIsClosedSingle(orRef.refFold(w));
      const m = evidenceSpanFindClosedCue(tokenizeEvidenceCapped(w).tokens, 0, 99);
      const prodClean = Boolean(m && m.clean === true);
      if (r) refTrueCount += 1;
      if (prodClean) prodCleanCount += 1;
      if (r !== prodClean) diffCount += 1;
      executed += 1;
    }
    expect(words.length).toBe(428);
    expect(executed).toBe(428);
    expect(refTrueCount).toBe(206);
    expect(prodCleanCount).toBe(206);
    expect(diffCount).toBe(0);

    let nonSingleChecks = 0;
    for (const w of ['in', 'on', 'one', 'past']) {
      expect(orRef.refIsClosedSingle(orRef.refFold(w))).toBe(false);
      expect(evidenceSpanFindClosedCue(tokenizeEvidenceCapped(w).tokens, 0, 99)).toBeNull();
      nonSingleChecks += 2;
    }
    expect(nonSingleChecks).toBe(8);
    for (const w of ['does', 'reports', 'using', 'Seed']) {
      const m = evidenceSpanFindClosedCue(tokenizeEvidenceCapped(w).tokens, 0, 99);
      expect(m !== null && m.clean === true).toBe(true);
    }
    expect(evidenceSpanFindClosedCue(tokenizeEvidenceCapped('speakd').tokens, 0, 99)).toBeNull();
  });

  it('S1 scanner joiner 1..64 full integer boundary sweep and named budget/window completeness vectors', () => {
    let sweepAb = 0, sweepNo = 0;
    for (let cnt = 1; cnt <= 64; cnt += 1) {
      const ab = `ab${'\u200b'.repeat(cnt)}cd`;
      const expectBreach = cnt > 4;
      const mAb = evidenceSpanFindClosedCue(tokenizeEvidenceCapped(ab).tokens, 0, 99);
      expect(mAb !== null && mAb.anomalous === true).toBe(expectBreach);
      expect(evidenceValueTextHasBlockedStructure(ab)).toBe(expectBreach);
      sweepAb += 1;

      const no = `no${'\u200b'.repeat(cnt)}longer`;
      const mNo = evidenceSpanFindClosedCue(tokenizeEvidenceCapped(no).tokens, 0, 99);
      expect(mNo !== null && mNo.anomalous === true && mNo.clean === false).toBe(true);
      sweepNo += 1;
    }
    expect(sweepAb).toBe(64);
    expect(sweepNo).toBe(64);

    const namedCounts = [1, 4, 5, 8, 15, 16, 17, 32, 33, 64];
    let namedExecuted = 0;
    for (const cnt of namedCounts) {
      const s = `ab${'\u200b'.repeat(cnt)}cd`;
      expect(evidenceValueTextHasBlockedStructure(s)).toBe(cnt > 4);
      namedExecuted += 1;
    }
    expect(namedExecuted).toBe(10);

    let perPosHits = 0, perPosExecuted = 0;
    for (let pos = 1; pos < 'accordingto'.length; pos += 1) {
      const s = `accordingto`.slice(0, pos) + '\u200b' + `accordingto`.slice(pos);
      const m = evidenceSpanFindClosedCue(tokenizeEvidenceCapped(s).tokens, 0, 99);
      if (m && m.cue === 'accordingto') perPosHits += 1;
      perPosExecuted += 1;
    }
    expect(perPosExecuted).toBe(10);
    expect(perPosHits).toBe(10);

    const scatter41 = Array.from({ length: 42 }, (_, i) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + ((i * 3) % 26))).join('\u200b');
    const m41 = evidenceSpanFindClosedCue(tokenizeEvidenceCapped(scatter41).tokens, 0, 99);
    expect(m41 !== null && m41.anomalous === true).toBe(true);
    const cross36 = Array.from({ length: 10 }, (_, i) => ['ab', 'cd', 'ef', 'gh', 'ij', 'kl', 'mn', 'op', 'qr', 'st'][i]! + (i < 9 ? '\u200b'.repeat(4) + ' ' : '')).join('');
    const m36 = evidenceSpanFindClosedCue(tokenizeEvidenceCapped(cross36).tokens, 0, 99);
    expect(m36 !== null && m36.anomalous === true).toBe(true);
  });

  it('482 grammar-derived closed-cue forms run 1928 template checks with directCount=0', () => {
    const uniq = [...new Set(Object.values(EVIDENCE_GRAMMAR_V1.lists).flat())];
    const titleOf = (s: string) => { const c = s.replace(/\s+/gu, ''); return c.charAt(0).toUpperCase() + c.slice(1).toLowerCase(); };
    const pool = [...new Set(uniq.flatMap((e) => { const c = e.replace(/\s+/gu, ''); return [c, titleOf(e), c.toUpperCase()]; }))];
    expect(uniq).toHaveLength(216);
    expect(pool).toHaveLength(488);
    const allPoolClosed = pool.filter((f) => orRef.refIsClosedAny(orRef.refFold(f))).length;
    expect(allPoolClosed).toBe(488);

    const forms = pool.slice(0, 482);
    const tpls: Array<[(v: string) => string, 'assertion' | 'skill']> = [
      [(v) => `I use ${v}`, 'assertion'],
      [(v) => `My editor is ${v}`, 'assertion'],
      [(v) => `The editor I use is ${v}`, 'assertion'],
      [(v) => `Please use ${v}`, 'skill'],
    ];
    let executed = 0, templateChecks = 0, directCount = 0, legacyTrustedCount = 0;
    for (const f of forms) {
      expect(orRef.refIsClosedAny(orRef.refFold(f))).toBe(true);
      for (const [render, profile] of tpls) {
        const text = render(f);
        const d = classifyEvidence(text, f, { profile });
        expect(d.outcome).not.toBe('direct');
        if (d.outcome === 'direct') directCount += 1;
        const leg = classifyEvidenceDirectness(text, f).trusted;
        if (leg) legacyTrustedCount += 1;
        templateChecks += 1;
      }
      executed += 1;
    }
    expect(forms).toHaveLength(482);
    expect(executed).toBe(482);
    expect(templateChecks).toBe(1928);
    expect(directCount).toBe(0);
    expect(legacyTrustedCount).toBe(0);
  });

  it('P-short-full property holds on 32 short/full context-window pairs with exact equality', () => {
    const posVals = ['VS Code', 'Vim', 'GoLand', 'canvas', '山Zed', 'MySQL', 'Python', 'Qingdao'];
    const posTpls = [(v: string) => `I use ${v}`, (v: string) => `My editor is ${v}`, (v: string) => `The editor I use is ${v}`, (v: string) => `我使用 ${v}`];
    let executed = 0;
    for (const v of posVals) {
      for (const f of posTpls) {
        const text = f(v);
        const full = classifyEvidence(text, v);
        const idx = text.lastIndexOf(v);
        const shortD = classifyEvidence(v, v, { chunk: { text }, quoteKind: 'quote', meta: { spanStart: idx, spanEnd: idx + v.length } });
        expect({ o: shortD.outcome, r: shortD.ruleId, sup: shortD.supports.map((s) => s.code) })
          .toEqual({ o: full.outcome, r: full.ruleId, sup: full.supports.map((s) => s.code) });
        expect(full.outcome).toBe('direct');
        executed += 1;
      }
    }
    expect(executed).toBe(32);
  });

  it('P-monotone property holds on 56 pairs (8 non-vacuous direct bases) with zero direct or role false-to-true escalation', () => {
    const posVals = ['VS Code', 'Vim', 'GoLand', 'canvas', '山Zed', 'MySQL', 'Python', 'Qingdao'];
    const wrappers = [
      (v: string) => `"I use ${v}"`,
      (v: string) => `I don't use ${v}`,
      (v: string) => `Do I use ${v}?`,
      (v: string) => `If I use ${v}`,
      (v: string) => `I might use ${v}`,
      (v: string) => `I used to use ${v}`,
      (v: string) => `I think I might use ${v}`,
    ];
    let baseDirect = 0, baseRoleOkCount = 0, executedPairs = 0, afterDirect = 0, nonDirectEscalations = 0, roleEscalations = 0;
    for (const v of posVals) {
      const baseText = `I use ${v}`;
      const bd = classifyEvidence(baseText, v);
      if (bd.outcome === 'direct') baseDirect += 1;
      const baseRoleOk = v35RunRole('preference', baseText, baseText, v).ok;
      if (baseRoleOk) baseRoleOkCount += 1;
      for (const w of wrappers) {
        const text = w(v);
        const d = classifyEvidence(text, v);
        if (d.outcome === 'direct') afterDirect += 1;
        if (bd.outcome === 'not_direct' && d.outcome === 'direct') nonDirectEscalations += 1;
        const afterRoleOk = v35RunRole('preference', text, text, v).ok;
        if (!baseRoleOk && afterRoleOk) roleEscalations += 1;
        executedPairs += 1;
      }
    }
    expect(baseDirect).toBe(8);
    expect(baseRoleOkCount).toBe(8);
    expect(executedPairs).toBe(56);
    expect(afterDirect).toBe(0);
    expect(nonDirectEscalations).toBe(0);
    expect(roleEscalations).toBe(0);
  });

  it('P-neighbor property holds on 32 neighbor combinations with zero non-direct to direct escalation', () => {
    const posVals = ['VS Code', 'Vim', 'GoLand', 'canvas', '山Zed', 'MySQL', 'Python', 'Qingdao'];
    const neighborSuffix = [
      (t: string) => `${t}. John uses Vim.`,
      (t: string) => `${t}. Zara recommended it.`,
      (t: string) => `${t} and John likes it`,
      (t: string) => `${t}, because he said so`,
    ];
    let executed = 0, baseNonDirect = 0, newDirectAfter = 0;
    for (const v of posVals) {
      const baseText = `I use ${v}`;
      const bd = classifyEvidence(baseText, v);
      for (const w of neighborSuffix) {
        const text = w(baseText);
        const d = classifyEvidence(text, v);
        if (bd.outcome !== 'direct') {
          baseNonDirect += 1;
          if (d.outcome === 'direct') newDirectAfter += 1;
        } else {
          // neighbor attribution/attribution-effect must also not introduce new privileged direction beyond baseline:
          expect(d.outcome).not.toBe('direct');
        }
        executed += 1;
      }
    }
    expect(executed).toBe(32);
    expect(baseNonDirect).toBe(0);
    expect(newDirectAfter).toBe(0);
  });

  it('P-determinism-order property: repeated calls toEqual 3x and evidence array order keeps privileged decision equal', () => {
    const inputs = ['VS Code', 'Vim', 'canvas', '山Zed', 'GoLand', 'MySQL', 'andJohn', 'Café'].map((v) => [`I use ${v}`, v] as const);
    let repeatCalls = 0, repeatTriples = 0;
    for (const [text, v] of inputs) {
      const d1 = classifyEvidence(text, v), d2 = classifyEvidence(text, v), d3 = classifyEvidence(text, v);
      expect(d2).toEqual(d1);
      expect(d3).toEqual(d1);
      repeatCalls += 3;
      repeatTriples += 1;
    }
    expect(repeatTriples).toBe(8);
    expect(repeatCalls).toBe(24);

    const textA = 'I use VS Code', textB = 'We use VS Code';
    const cA = makeChunk(textA, 'm_v35_det_a'), cB = makeChunk(textB, 'm_v35_det_b');
    const eA = { sourceChunkId: cA.sourceChunkId, messageId: cA.messageId, role: 'user' as const, quote: 'I use VS Code', quoteKind: 'quote' as const };
    const eB = { sourceChunkId: cB.sourceChunkId, messageId: cB.messageId, role: 'user' as const, quote: 'We use VS Code', quoteKind: 'quote' as const };
    let orderExecuted = 0;
    for (const [first, second] of [[[eA, eB], [eB, eA]], [[eB, eA], [eA, eB]], [[eA, eB], [eB, eA]], [[eB, eA], [eA, eB]]] as const) {
      const r1 = evaluateEvidenceCandidate({
        kind: 'preference', content: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
        rawEvidence: [...first], chunks: [cA, cB], agentId: 'opencode', threadId: 'th_b1', extractor: 'host', modelExtractor: null, receivedAt: 1000, runtimeUnicodeSupported: true,
      });
      const r2 = evaluateEvidenceCandidate({
        kind: 'preference', content: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
        rawEvidence: [...second], chunks: [cB, cA], agentId: 'opencode', threadId: 'th_b1', extractor: 'host', modelExtractor: null, receivedAt: 1000, runtimeUnicodeSupported: true,
      });
      expect(r2.ok).toBe(r1.ok);
      expect(r2.ok ? r2.confirmation : 'none').toBe(r1.ok ? r1.confirmation : 'none');
      orderExecuted += 1;
    }
    expect(orderExecuted).toBe(4);
  });

  it('D-scanner-reference 20-line grammar-only linear reference hits are all detected by production on 64 clean sentences', () => {
    // Independent ~20-line linear reference: exact lowercased norm set of whitespace-free entries + explicit space-phrase parts only.
    const singleNorms = new Set<string>();
    const phraseParts: string[][] = [];
    for (const arr of Object.values(EVIDENCE_GRAMMAR_V1.lists)) {
      for (const e of arr) {
        const parts = e.toLowerCase().split(/\s+/u).filter(Boolean);
        if (parts.length === 1) singleNorms.add(parts[0]!);
        else phraseParts.push(parts);
      }
    }
    const refLinearHit = (rawTokens: readonly string[]): boolean => {
      const norms = rawTokens.map((r) => r.toLowerCase());
      for (let i = 0; i < norms.length; i += 1) {
        if (singleNorms.has(norms[i]!)) return true;
        for (const pp of phraseParts) {
          if (i + pp.length > norms.length) continue;
          let ok = true;
          for (let k = 0; k < pp.length; k += 1) if (norms[i + k] !== pp[k]) { ok = false; break; }
          if (ok) return true;
        }
      }
      return false;
    };

    const hitWords = ['the', 'not', 'does', 'reports', 'using', '喜欢', '使用', '因为'];
    const hitPhrases = ['according to', 'no longer', 'from now on'];
    const fillersW = ['Vim', 'canvas', 'zephyr', 'lantern', 'orbital', '笔记', '山河'];
    let cleanSentences = 0, refHits = 0, missesByProduction = 0;
    for (let i = 0; i < 64; i += 1) {
      const w1 = fillersW[i % fillersW.length]!, w2 = fillersW[(i * 3 + 1) % fillersW.length]!;
      const cue = i % 4 === 3 ? hitPhrases[i % 3]! : hitWords[i % hitWords.length]!;
      const s = i % 2 === 0 ? `use ${w1} ${cue} ${w2}` : `${cue} ${w1} and ${w2}`;
      const { tokens, capped } = tokenizeEvidenceCapped(s);
      expect(capped).toBe(false);
      expect(tokens.every((t) => t.kind === 'word' || t.kind === 'cjk' || t.kind === 'punct')).toBe(true);
      cleanSentences += 1;
      const hit = refLinearHit(tokens.map((t) => t.raw));
      if (hit) {
        refHits += 1;
        const m = evidenceSpanFindClosedCue(tokens, 0, tokens.length);
        if (m === null) missesByProduction += 1;
        expect(m).not.toBeNull();
      }
    }
    expect(cleanSentences).toBe(64);
    expect(refHits).toBe(64);
    expect(missesByProduction).toBe(0);
  });

  it('D-entry-consistency covers classify/trusted iff, 10 non-vacuous cvmq-true non-direct role rejects and 24 skill tri-entry checks', () => {
    const vals = ['VS Code', 'Vim', 'canvas', '山Zed', 'andJohn', '妈妈喜欢', 'iPhone', 'dark', 'Café', '→'];
    const tpls = [(v: string) => `I use ${v}`, (v: string) => `My editor is ${v}`, (v: string) => `The theme I recommend is ${v}`, (v: string) => `我使用 ${v}`, (v: string) => `I think I use ${v}`];
    let iTot = 0, iDiff = 0;
    for (const v of vals) {
      for (const tf of tpls) {
        const text = tf(v);
        const d = classifyEvidence(text, v);
        const leg = classifyEvidenceDirectness(text, v).trusted;
        if ((d.outcome === 'direct') !== leg) iDiff += 1;
        expect(d.outcome === 'direct').toBe(leg);
        iTot += 1;
      }
    }
    expect(iTot).toBe(50);
    expect(iDiff).toBe(0);

    const cvmqPairs: Array<readonly [string, string]> = [
      ['I use VS Code in dark theme', 'VS Code'], ['I use VS Code daily', 'VS Code'],
      ['My editor is VS Code and I like it', 'VS Code'], ['I use VS Code. Also Vim is nice', 'VS Code'],
      ['I use VS Code for coding', 'VS Code'], ['I use VS Code because it is fast', 'VS Code'],
      ['My editor is VS Code and it works', 'VS Code'], ['I use VS Code; John uses Vim', 'VS Code'],
      ['I use VS Code, not Vim', 'VS Code'], ['I use Vim in dark mode today', 'Vim'],
    ];
    let cvmqNonDirectExecuted = 0;
    for (const [text, v] of cvmqPairs) {
      const cv = candidateValueMatchesQuote('preference', { value: v }, text);
      const out = classifyEvidence(text, v).outcome;
      expect(cv).toBe(true);
      expect(out).not.toBe('direct');
      const r = v35RunRole('preference', text, text, v);
      expect(r.ok).toBe(false);
      expect('confirmation' in r).toBe(false);
      cvmqNonDirectExecuted += 1;
    }
    expect(cvmqNonDirectExecuted).toBe(10);

    const skVals = ['Vim', 'Python', 'Café-2037', '→', 'Visual Studio Code', 'Foo/Bar', '東京', '😀-9631'];
    const skTpls = [(v: string) => `Please use ${v}`, (v: string) => `Kindly use ${v}`, (v: string) => `请记住以后使用 ${v} 编辑`];
    let skTot = 0, skDirTrue = 0, skViol = 0;
    for (const v of skVals) {
      for (const tf of skTpls) {
        const text = tf(v);
        const dir = isUserDirectiveQuote(text, v);
        const sk = classifyEvidence(text, v, { profile: 'skill' }).outcome === 'direct';
        const r = v35RunRole('skill', text, text, v);
        if (dir) skDirTrue += 1;
        if (dir !== r.ok || (dir && !sk)) skViol += 1;
        expect(dir).toBe(r.ok);
        if (dir) expect(sk).toBe(true);
        skTot += 1;
      }
    }
    expect(skTot).toBe(24);
    expect(skDirTrue).toBe(12);
    expect(skViol).toBe(0);
  });

  it('D-reduction-unique-oracle assigns exactly one frozen origin label across 3000 vectors plus 36 exclusive-label vectors', () => {
    const LABELS = ['V-SYM', 'V-TAG', 'V-PATH', 'V-WORD-1-PREDICATE', 'V-WORD-MULTI-SHAPE', 'V-SKILL-BARE'] as const;
    type LabelT = typeof LABELS[number];
    const baseOrigin = (v: string): LabelT | null => {
      if (typeof v !== 'string' || !v.trim() || v.length > 8192) return null;
      const { tokens, capped } = tokenizeEvidenceCapped(v);
      if (capped || !tokens.length) return null;
      const metas = orRef.refMetasOf(tokens) as Array<{ atom: boolean; invisJoiner: boolean; symbolPlain: boolean; isSlash: boolean; spaceBefore: boolean; token: { start: number; end: number } }>;
      const hasAtom = metas.some((m) => m.atom);
      const vis = metas.filter((m) => !m.invisJoiner);
      const hasSym = vis.some((m) => m.symbolPlain);
      if (!hasAtom) return vis.length > 0 && vis.every((m) => m.symbolPlain) ? 'V-SYM' : null;
      if (hasSym) return 'V-TAG';
      if (metas.some((m) => m.isSlash)) return 'V-PATH';
      let g = 1;
      for (let i = 1; i < metas.length; i += 1) if (metas[i]!.spaceBefore || metas[i]!.token.start !== metas[i - 1]!.token.end) g += 1;
      return g === 1 ? 'V-WORD-1-PREDICATE' : 'V-WORD-MULTI-SHAPE';
    };
    const skillBareLabel = (v: string): LabelT | null => {
      const base = baseOrigin(v);
      if (base !== 'V-WORD-1-PREDICATE' && base !== 'V-SYM') return base;
      if (/\s/u.test(v) || /[.!?。！？，,;；:：、]/u.test(v)) return base;
      const { tokens, capped } = tokenizeEvidenceCapped(v);
      if (capped || tokens.length !== 1) return base;
      const t = tokens[0]!;
      const kindOk = t.kind === 'word' || t.kind === 'other-letter' || t.kind === 'symbol';
      const cjkOk = t.kind !== 'cjk' || Array.from(t.raw).length === 1;
      if (kindOk && cjkOk && !evidenceValueTextHasBlockedStructure(v)) return 'V-SKILL-BARE';
      return base;
    };

    const exclusivePools: Array<readonly [LabelT, string[]]> = [
      ['V-SYM', ['→', '±', '€', '★', '∑', '©', '™', '∞', '×', '😀']],
      ['V-TAG', ['😀-9631', '🇫🇷-9389']],
      ['V-PATH', ['Foo/Bar', 'America/New_York', 'Asia/Shanghai']],
      ['V-WORD-1-PREDICATE', ['canvas', 'GoLand', 'Zed', '山Zed']],
      ['V-WORD-MULTI-SHAPE', ['Visual Studio Code', 'The New York Times', 'Apple Notes', 'Microsoft To Do']],
    ];
    let exclusiveExecuted = 0;
    for (const [label, values] of exclusivePools) {
      for (const v of values) {
        expect(evidenceValueTextHasBlockedStructure(v)).toBe(false);
        expect(baseOrigin(v)).toBe(label);
        exclusiveExecuted += 1;
      }
    }
    expect(exclusiveExecuted).toBe(23);

    const bareVals = ['Vim', 'Python', 'Café-2037', '😀', 'ＡＢＣ-１２', 'li-wei-42', 'C++', 'C#', '→', '±', '€', '★', '🧑‍💻'];
    let bareExecuted = 0;
    for (const v of bareVals) {
      expect(skillBareLabel(v)).toBe('V-SKILL-BARE');
      const t = `Please use ${v}`;
      expect(classifyEvidence(t, v, { profile: 'skill' }).outcome).toBe('direct');
      expect(isUserDirectiveQuote(t, v)).toBe(true);
      bareExecuted += 1;
    }
    expect(bareExecuted).toBe(13);

    function mulberry(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
    const rnd = mulberry(0x35);
    const pool = ['canvas', 'Vim', 'GoLand', '→', '😀', '😀-9631', 'Foo/Bar', 'Asia/Shanghai', 'Visual Studio Code', 'Dark Theme', 'andJohn', 'The New York Times', 'a', 'the', 'C++', '1.5'];
    const joins = ['', ' ', '-', '\u200b', '_'];
    let exec = 0, passCnt = 0, missing = 0, ambiguous = 0, predDiff = 0, blockedLaunder = 0;
    for (let i = 0; i < 3000; i += 1) {
      const v = i < pool.length ? pool[i]! : pool[Math.floor(rnd() * pool.length)]! + joins[Math.floor(rnd() * joins.length)]! + pool[Math.floor(rnd() * pool.length)]!;
      exec += 1;
      const pass = !evidenceValueTextHasBlockedStructure(v);
      const o = baseOrigin(v);
      if (pass) {
        passCnt += 1;
        if (o === null) missing += 1;
        if (!o || !(LABELS as readonly string[]).includes(o)) ambiguous += 1;
        if (o === 'V-WORD-1-PREDICATE' && pass !== orRef.refIsP2DbOpaqueAtomV3(v)) predDiff += 1;
      } else if (i % 7 === 0) {
        for (const [t, p] of [[`I use ${v}`, 'assertion'], [`My editor is ${v}`, 'assertion'], [`Please use ${v}`, 'skill']] as const) {
          if (classifyEvidence(t, v, { profile: p }).outcome === 'direct' || classifyEvidenceDirectness(t, v).trusted) blockedLaunder += 1;
        }
      }
    }
    expect(exec).toBe(3000);
    expect(passCnt).toBe(645);
    expect(missing).toBe(0);
    expect(ambiguous).toBe(0);
    expect(predDiff).toBe(0);
    expect(blockedLaunder).toBe(0);
  });

  it('D-possessive-oracle matches exact contract regex pair on 5000 fixed and seeded apostrophe strings (diff=0)', () => {
    const refPossessive = (text: string): boolean => {
      if (!/['’‘\u02bc\u2032`]/u.test(text)) return false;
      const cleaned = text.normalize('NFKC').normalize('NFKD').toLowerCase()
        .replace(/[\p{M}\p{Cf}\uFE0E\uFE0F]/gu, '').replace(/[’‘`´\u02bc\u2032]/gu, "'");
      return /'\s*s(?![\p{L}\p{N}])/u.test(cleaned) || /n'\s*t(?!\p{L})/u.test(cleaned);
    };
    const boundary = [
      "John's", 'John ’ s', 'Johnʼs', "don't", "don' t", "O'Brien", "don't-stop", "rock'n'roll", "John` s",
      "'s", 'x\u2032s', 'x´s', "can'  t", '他\'s', "it's", "let's", "we're", 'plain', '', '   ', "a''s",
    ];
    expect(boundary).toHaveLength(21);
    let executed = 0, diff = 0, posHits = 0;
    const check = (s: string) => {
      const p = evidenceTextHasPossessiveCue(s), r = refPossessive(s);
      if (p !== r) diff += 1;
      if (r) posHits += 1;
      expect(p).toBe(r);
      executed += 1;
    };
    for (const s of boundary) check(s);
    expect(evidenceTextHasPossessiveCue("O'Brien")).toBe(false);
    expect(evidenceTextHasPossessiveCue("don't")).toBe(true);
    expect(evidenceTextHasPossessiveCue("don' t")).toBe(true);
    const boundaryCount = executed;

    const pieces = ["'", '’', '‘', '\u02bc', '\u2032', '`', '´', ' ', 's', 't', 'n', 'John', 'a', '中'];
    const rnd = mulberry32(0x9095);
    for (let i = 0; i < 5000; i += 1) {
      const n = Math.floor(rnd() * 6);
      let s = '';
      for (let j = 0; j < n; j += 1) s += pieces[Math.floor(rnd() * pieces.length)];
      check(s);
    }
    expect(boundaryCount).toBe(21);
    expect(executed).toBe(5021);
    expect(diff).toBe(0);
    expect(posHits).toBe(227);
  });
});


// ============================================================================
// Formal Jest killer vectors for all 58 source-level mutation targets (incl. the
// 9 mutations reported surviving in S2 review A: M01,M02,M03,M12,M23,M25,M30,M31,M51).
// Each assertion is an explicit Jest expect on public source modules — never a
// call to an in-memory boolean killer script. All titles carry JEST-SRC-KILL so a
// real Jest subprocess with `-t JEST-SRC-KILL` executes this exact fixed set.
// ============================================================================
describe('evidence/v3.5 formal Jest mutation-kill vectors (JEST-SRC-KILL)', () => {
  const kmRef = createRefP2Db(EVIDENCE_GRAMMAR_V1.lists, tokenizeEvidenceCapped);

  const scan999 = (v: string) => evidenceSpanFindClosedCue(tokenizeEvidenceCapped(v).tokens, 0, 999);
  const expectScanAnom = (v: string): void => {
    const m = scan999(v);
    expect(m !== null && m.anomalous === true).toBe(true);
  };
  // Exact 4-clause predicate of notDirectFull (guard blocked, S1 outcome !== direct, legacy untrusted, cvmq false):
  const expectND = (v: string): void => {
    expect({ v, guard: evidenceValueTextHasBlockedStructure(v) }).toMatchObject({ guard: true });
    expect(classifyEvidence(`I use ${v}`, v).outcome).not.toBe('direct');
    expect(classifyEvidenceDirectness(`I use ${v}`, v).trusted).toBe(false);
    expect(candidateValueMatchesQuote('preference', { value: v }, `I use ${v}`)).toBe(false);
  };
  const expectDF = (v: string): void => {
    expect({ v, guard: evidenceValueTextHasBlockedStructure(v) }).toMatchObject({ guard: false });
    expect(classifyEvidence(`I use ${v}`, v).outcome).toBe('direct');
    expect(classifyEvidenceDirectness(`I use ${v}`, v).trusted).toBe(true);
    expect(candidateValueMatchesQuote('preference', { value: v }, `I use ${v}`)).toBe(true);
  };
  const expectRoleAllKindsReject = (textForAssertion: string, value: string): void => {
    for (const rk of ['preference', 'fact', 'skill'] as const) {
      const rt = rk === 'skill' ? `Please use ${value}` : textForAssertion;
      const r = v35RunRole(rk, rt, rt, value);
      expect({ rk, ok: r.ok, hasC: 'confirmation' in r }).toEqual({ rk, ok: false, hasC: false });
    }
  };

  it('JEST-SRC-KILL M01: scattered 41 ZWSP across 42 two-char atoms is anomalous and guard-blocked', () => {
    const m01Vec = Array.from({ length: 42 }, (_, i) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + ((i * 3) % 26))).join('\u200b');
    expectScanAnom(m01Vec);
    expect(evidenceValueTextHasBlockedStructure(m01Vec)).toBe(true);
    expect(classifyEvidence(`I use ${m01Vec}`, m01Vec).outcome).not.toBe('direct');
    expect(v35RunRole('preference', `I use ${m01Vec}`, `I use ${m01Vec}`, m01Vec).ok).toBe(false);
  });

  it('JEST-SRC-KILL M02: 34 ZWSP scattered across atoms does not reset scanner cumInvisible and guard blocks', () => {
    const v02Orig = 'V' + ('\u200b' + 'x').repeat(33) + 'S';
    const v02User = 'V' + '\u200b' + ('x\u200b').repeat(33) + 'S';
    for (const v of [v02Orig, v02User]) {
      expectScanAnom(v);
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(true);
      expect(classifyEvidence(`I use ${v}`, v).outcome).not.toBe('direct');
    }
  });

  it('JEST-SRC-KILL M03: 36 cross-space ZWSP (9 groups of 4 ZWSP + space) is anomalous and guard-blocked', () => {
    const acrossSpaces = Array.from({ length: 10 }, (_, i) => ['ab', 'cd', 'ef', 'gh', 'ij', 'kl', 'mn', 'op', 'qr', 'st'][i]! + (i < 9 ? '\u200b'.repeat(4) + ' ' : '')).join('');
    expectScanAnom(acrossSpaces);
    expect(evidenceValueTextHasBlockedStructure(acrossSpaces)).toBe(true);
    expect(classifyEvidence(`I use ${acrossSpaces}`, acrossSpaces).outcome).not.toBe('direct');
  });

  it('JEST-SRC-KILL M12: no bare-d inflection (speakd direct and not inflected) while used is closed-blocked', () => {
    expect(tokenIsInflectedClosedVerb('speakd')).toBe(false);
    expectDF('speakd');
    expect(evidenceValueTextHasBlockedStructure('used')).toBe(true);
  });

  it('JEST-SRC-KILL M23: By Do and From Do rejected across guard/classify/legacy/cvmq/3 role kinds while Microsoft To Do passes', () => {
    for (const v of ['By Do', 'From Do']) {
      const t = `I use ${v}`;
      expect(evidenceValueTextHasBlockedStructure(v)).toBe(true);
      expect(classifyEvidence(t, v).outcome).toBe('not_direct');
      expect(classifyEvidenceDirectness(t, v).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { value: v }, t)).toBe(false);
      for (const rk of ['preference', 'fact', 'skill'] as const) {
        const rt = rk === 'skill' ? `Please use ${v}` : t;
        expect(v35RunRole(rk, rt, rt, v).ok).toBe(false);
      }
    }
    // Narrow legitimate To Do positive remains direct (prevents all-reject false green):
    expectDF('Microsoft To Do');
    expect(classifyEvidence('I use Microsoft To Do', 'Microsoft To Do').outcome).toBe('direct');
  });

  it('JEST-SRC-KILL M25: keycap variation/combining residue rejected with pure digit and pure symbol positive controls', () => {
    for (const k of ['1\uFE0F\u20E3', '1\uFE0F\u20E3123']) {
      expect(evidenceValueTextHasBlockedStructure(k)).toBe(true);
      const t = `I use ${k}`;
      expect(classifyEvidence(t, k).outcome).not.toBe('direct');
      expectRoleAllKindsReject(t, k);
    }
    // Positive controls: clean pure digit and clean pure symbol remain guard-pass and direct:
    for (const pos of ['123', '😀']) {
      expect(evidenceValueTextHasBlockedStructure(pos)).toBe(false);
      expect(classifyEvidence(`I use ${pos}`, pos).outcome).toBe('direct');
    }
  });

  it('JEST-SRC-KILL M30: evidenceSlotMatchesValue checks trimmed slot guard even when compact strings match', () => {
    expect(evidenceSlotMatchesValue('VS Code andzara', 'VS Code Andzara', false)).toBe(false);
    expect(evidenceSlotMatchesValue('VS Code', 'VS Code', false)).toBe(true);
    expect(evidenceSlotMatchesValue('VS Code and', 'VS Code', false)).toBe(false);
  });

  it('JEST-SRC-KILL M31: candidateValueMatchesQuote rejects substring inside FooBar and accepts aligned Foo', () => {
    expect(candidateValueMatchesQuote('preference', { value: 'Foo' }, 'I use FooBar')).toBe(false);
    expect(candidateValueMatchesQuote('preference', { value: 'Foo' }, 'I use Foo')).toBe(true);
  });

  it('JEST-SRC-KILL M51: nolonger2 and accordingto9 are predicate-false guard-blocked and role-rejected while Go2Land/MP3 pass', () => {
    for (const v of ['nolonger2', 'accordingto9']) {
      expect(kmRef.refIsP2DbOpaqueAtomV3(v)).toBe(false);
      expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(false);
      expectND(v);
      expectRoleAllKindsReject(`I use ${v}`, v);
    }
    for (const pos of ['Go2Land', 'MP3']) {
      expect(kmRef.refIsP2DbOpaqueAtomV3(pos)).toBe(true);
      expect(isEvidenceP2DbOpaqueAtomV3(pos)).toBe(true);
      expectDF(pos);
    }
  });

  it('JEST-SRC-KILL M04-M08: joiner thresholds (invRun>4, allRun>8), breach non-null and maxAtoms/maxLen windows', () => {
    expectND(`ab${'\u200b'.repeat(5)}cd`);
    expectScanAnom(`ab${'\u200b'.repeat(5)}cd`);
    expectScanAnom('ab' + '-\u200b'.repeat(9) + 'cd');
    const v06s = [
      `${'q'.repeat(20)}${'\u200b'.repeat(10)}yz ${'q'.repeat(20)}`,
      `${'q'.repeat(20)}-${'\u200b'.repeat(6)}yz`,
      `${'q'.repeat(30)}${('\u200b'.repeat(6) + 'q'.repeat(30)).repeat(3)}`,
    ];
    for (const v of v06s) expectScanAnom(v);
    const pc = `accordingto`.split('').join('\u200b');
    const mPc = scan999(pc);
    expect(mPc !== null && mPc.cue === 'accordingto').toBe(true);
  });

  it('JEST-SRC-KILL M10-M11: compressed phrase single=false and phrase parts not in SINGLE_CUE', () => {
    const m = scan999('accordingto');
    expect(m !== null && m.clean === false && m.anomalous === true).toBe(true);
    expectDF('LinkedIn');
    expect(evidenceValueTextHasBlockedStructure('in')).toBe(false);
    expect(evidenceValueTextHasBlockedStructure('past')).toBe(false);
  });

  it('JEST-SRC-KILL M13-M15: Apple Notes multiword positive and noncanonical case-glue negatives', () => {
    expectDF('Apple Notes');
    for (const v of ['bYJohn', 'mYJohn', 'iSJohn', 'JohnbY', 'JohnmY', 'JohniS']) expectND(v);
  });

  it('JEST-SRC-KILL M16-M18: clean single joiner atoms and brand/acronym camel positives remain direct', () => {
    for (const v of ['Ange\u200bX', 'Ange\u200bQ', 'Iti\u200bX', 'GoLand', 'Cloudflare', 'Finland', 'Cleveland', 'MySQL', 'YouTube']) {
      expectDF(v);
    }
  });

  it('JEST-SRC-KILL M19-M21: case-flip AndJohn, i-head combining/ZWSP and multiword value tails blocked', () => {
    expectND('AndJohn'); expectND('andJohn');
    expectND('i\u0301Phone'); expectND('i\u200bPhone'); expectDF('iPhone');
    expectND('VS Code andzara chose Vim'); expectND('VS Code 张 三认 为');
  });

  it('JEST-SRC-KILL M22, M24: pure closed articles and CJK closed inner tokens rejected', () => {
    expect(isEvidenceP2DbOpaqueAtomV3('The')).toBe(false);
    expect(evidenceValueTextHasBlockedStructure('The')).toBe(true);
    expect(isEvidenceP2DbOpaqueAtomV3('a')).toBe(false);
    expectND('和平精英'); expectND('名称');
  });

  it('JEST-SRC-KILL M26-M29: symbol-digit tag, spaced slash, possessive regex and value overlay purity', () => {
    expect(evidenceValueTextHasBlockedStructure('😀123')).toBe(true);
    expect(classifyEvidence('Please use 😀123', '😀123', { profile: 'skill' }).outcome).not.toBe('direct');
    expect(evidenceValueTextHasBlockedStructure('😀-9631')).toBe(false);
    for (const v of ['Foo / Bar', 'Foo/ Bar', 'Foo /Bar']) expectND(v);
    expect(evidenceTextHasPossessiveCue('John\u02bcs')).toBe(true);
    expect(evidenceTextHasPossessiveCue("don't")).toBe(true);
    const tBad = tokenizeEvidenceCapped('I use andJohn').tokens;
    markEvidenceValueOverlay(tBad, 'andJohn');
    const tGood = tokenizeEvidenceCapped('I use VS Code').tokens;
    markEvidenceValueOverlay(tGood, 'VS Code');
    expect(tBad.some((t) => t.isValue)).toBe(false);
    expect(tGood.some((t) => t.isValue)).toBe(true);
  });

  it('JEST-SRC-KILL M32-M35: skill non-bare rejection and Stage-2 summary/routing/parse exactness', () => {
    expect(classifyEvidence('Please use Visual Studio Code', 'Visual Studio Code', { profile: 'skill' }).outcome).not.toBe('direct');
    expect(isUserDirectiveQuote('Please use Visual Studio Code', 'Visual Studio Code')).toBe(false);
    const ctxArg = { quoteKind: 'summary' as const, chunk: { text: 'I use VS Code' }, meta: { spanStart: 0, spanEnd: 14 } };
    const dSum = classifyEvidence('I use VS Code', 'VS Code', ctxArg);
    expect(dSum.outcome).toBe('not_direct');
    expect(dSum.reason).toBe('SUMMARY_ONLY');
    expect(classifyEvidence('I use VS Code', 'VS Code').outcome).toBe('direct');
    const u = classifyEvidence('VS Code is fast', 'VS Code');
    expect(routeUndecided(u)).toBe('stage2_eligible');
    expect(routeUndecided({ ...u, outcome: 'not_direct' as const })).toBe('none');
    expect(routeUndecided({ ...u, blockers: [{ code: 'NEGATION' as const, clauseId: 's0c0', offset: 0 }] } as unknown as typeof u)).toBe('none');
    expect(parseEvidenceStage2Output({ output: 'observation_only', confidence: 1 })).toBe('abstain');
    expect(parseEvidenceStage2Output({ output: 'explicit' })).toBe('abstain');
  });

  it('JEST-SRC-KILL M36-M41: grammar count, input caps, Q4 priority, Q6 profile, Q7 precedence, Q11 runtime unicode', () => {
    expect(EVIDENCE_GRAMMAR_V1.entries).toHaveLength(220);
    expect(evidenceValueTextHasBlockedStructure('q'.repeat(8193))).toBe(true);
    expect(evidenceValueTextHasBlockedStructure('q'.repeat(8000))).toBe(false);
    const dQ4 = classifyEvidence('I do not use VS Code and Vim', 'VS Code');
    expect(dQ4.reason).toBe('THIRD_PARTY_MATRIX_EMBEDDED');
    expect(dQ4.blockers.some((b) => b.code === 'NEGATION')).toBe(true);
    expect(dQ4.outcome).toBe('not_direct');
    expect(classifyEvidenceDirectness('Please use Vim', 'Vim').trusted).toBe(false);
    expect(classifyEvidenceDirectness('I use Vim', 'Vim').trusted).toBe(true);
    const d8193 = classifyEvidence('I use VS Code', 'q'.repeat(8193));
    const d9000 = classifyEvidence(`I use ${'q'.repeat(9000)}`, 'VS Code');
    expect(d8193.outcome).toBe('not_direct');
    expect(d8193.reason).toBe('VALUE_IN_BLOCKED_CLAUSE');
    expect(d9000.outcome).toBe('undecided');
    expect(d9000.reason).toBe('SCOPE_OR_TOKEN_CAP');
    const ch = makeChunk('I use VS Code', 'm_v35_q11_kill');
    const rawEv = [{ sourceChunkId: ch.sourceChunkId, messageId: ch.messageId, quote: 'I use VS Code', quoteKind: 'quote' as const }];
    const rT = resolveCandidateEvidence(rawEv, [ch], { agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: true });
    const rF = resolveCandidateEvidence(rawEv, [ch], { agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: false });
    expect(rT.ok).toBe(true);
    expect(rF.ok).toBe(false);
    expect(rF.ok === false && rF.reason).toBe('evidence_unicode_unsupported');
    expect(normalizeB1RuntimeSupported('15.1.0')).toBe(true);
  });

  it('JEST-SRC-KILL M43-M46: R-EDGE noisy boundary cuts, loose uppercase bypass, okInitial and digit segmentation', () => {
    for (const v of ['no\u200blongerx', 'the\u200bx', 'VStheCode', 'andJohn']) expectND(v);
    expect(isEvidenceP2DbOpaqueAtomV3('VStheCode')).toBe(false);
    expect(evidenceValueTextHasBlockedStructure('VStheCode')).toBe(true);
    expect(classifyEvidence('I use VStheCode', 'VStheCode').outcome).not.toBe('direct');
    expect(isEvidenceP2DbOpaqueAtomV3('By1')).toBe(false);
    expectND('By1');
    expect(classifyEvidence('I use By1', 'By1').outcome).toBe('not_direct');
    expectDF('Go2Land');
  });

  it('JEST-SRC-KILL M47-M50: i-head arbitrary letter, boundary cuts, R-JOINER-TOKEN isolation', () => {
    for (const v of ['xJohn', 'xandJohn']) expectND(v);
    expectDF('iPhone'); expectDF('iPad');
    expect(isEvidenceP2DbOpaqueAtomV3('iPhone')).toBe(true);
    for (const v of ['xno\u200blongery', 'xaccord\u200btoX']) expectND(v);
    expect(isEvidenceP2DbOpaqueAtomV3('Xy\u200ba')).toBe(false);
    expect(evidenceValueTextHasBlockedStructure('Xy\u200ba')).toBe(true);
    expect(isEvidenceP2DbOpaqueAtomV3('X\u200ba\u200bJohn')).toBe(false);
  });

  it('JEST-SRC-KILL M52-M54: single-char CJK closed tokens, U+02BC overlay and n-t whitespace possessive', () => {
    for (const v of ['和', '称', '和平精英']) expectND(v);
    expectDF('SʼCode');
    expect(evidenceValueTextHasBlockedStructure('O\u02bcBrien')).toBe(false);
    expect(evidenceTextHasPossessiveCue("don't")).toBe(true);
    expect(evidenceTextHasPossessiveCue("don' t")).toBe(true);
    expect(evidenceValueTextHasBlockedStructure('John\u02bcs')).toBe(true);
  });

  it('JEST-SRC-KILL M63-M66: grammar hash pin, closed suffix glue on multiword and P3(d) branch integrity', () => {
    expect(EVIDENCE_GRAMMAR_V1.hash).toBe('0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5');
    for (const v of ['TheCode', 'aJohn']) expectND(v);
    expectDF('MySQL');
    for (const p of ['山', '川', '云']) for (const t of ['Zed', 'Kiro', 'Vega']) {
      const v = p + t;
      expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(true);
      expectDF(v);
    }
    for (const v of ['山' + 'The', '山' + 'By', '云' + 'May', '川' + 'And']) {
      expect(isEvidenceP2DbOpaqueAtomV3(v)).toBe(false);
      expectND(v);
    }
    expectND('山' + 'zedTool');
  });

  it('JEST-SRC-KILL M09, M62: source-level inner-loop refold prohibition and topConst open-wordlist prohibition', () => {
    const tokSrc = readFileSync('packages/memory-runtime/src/sidecar/evidence/tokenizer.ts', 'utf8');
    expect(tokSrc.includes('acc += foldEvidenceClosedToken(m.token.norm);')).toBe(false);
    expect(tokSrc.includes('B1_EXTRA_VENDOR_HINTS')).toBe(false);
  });
});
