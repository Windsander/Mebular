// B1 PR-3 evidence properties: short/full parity, monotonicity, determinism,
// caps/nesting fail-closed, privacy and Stage-2 routing guard.
import { describe, expect, it } from '@jest/globals';
import {
  classifyB1Directness,
  classifyB1Evidence,
  parseB1Stage2Output,
  resolveQuoteContext,
  routeUndecided,
  stage2OutputCanGrantExplicit,
  type B1EvidenceDecision,
} from '../../src/sidecar/evidence.js';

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

function assertDecisionShape(decision: B1EvidenceDecision, text: string): void {
  expect(['direct', 'not_direct', 'undecided']).toContain(decision.outcome);
  expect(decision.ruleId.startsWith('b1-auth-v1:')).toBe(true);
  expect(decision.grammarVersion).toBe('b1-evidence-grammar-v3');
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
        const full = classifyB1Evidence(text, value);
        const short = classifyB1Evidence(shortQuote, value, {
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
    expect(classifyB1Evidence(quote, 'VS Code', {
      chunk: { text },
      quoteKind: 'quote',
      meta: { spanStart: start, spanEnd: start + quote.length },
    })).toMatchObject({ outcome: 'direct', ruleId: 'b1-auth-v1:S2_SELF_POSSESSIVE' });
    const fenced = '```\nHe said I use Emacs\n```\n请记住以后使用 Vim 编辑';
    expect(classifyB1Evidence('请记住以后使用 Vim 编辑', 'Vim', {
      profile: 'skill',
      chunk: { text: fenced },
      quoteKind: 'quote',
      meta: { spanStart: fenced.indexOf('请记住'), spanEnd: fenced.length },
    })).toMatchObject({ outcome: 'direct', ruleId: 'b1-auth-v1:S4_DIRECTIVE' });

    // PR-2 v1.4/v1.5: extra sentences in the authorization scope stay fail-closed.
    const base = 'My editor is VS Code';
    expect(classifyB1Evidence(base, 'VS Code').outcome).toBe('direct');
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
          ? classifyB1Evidence(quote, 'VS Code')
          : classifyB1Evidence(quote, 'VS Code', {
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
        expect(classifyB1Directness(resolved, 'VS Code').trusted).toBe(false);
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
        expect({ seed, base, decision: classifyB1Evidence(base, v, { profile }).outcome })
          .toMatchObject({ decision: 'direct' });
        for (const text of perturbations(base, v)) {
          const decision = classifyB1Evidence(text, v, { profile });
          expect({ seed, base, text, outcome: decision.outcome })
            .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u) });
          expect(classifyB1Directness(text, v).trusted).toBe(false);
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
        const positive = classifyB1Evidence(`I use ${value}`, value);
        expect(positive.outcome).toBe('direct');
        assertDecisionShape(positive, `I use ${value}`);
        const negative = classifyB1Evidence(`${name} uses ${value}`, value);
        expect(negative.outcome).not.toBe('direct');
        expect(classifyB1Directness(`His editor is ${value}`, value).trusted).toBe(false);
        expect(classifyB1Directness(`My editor is ${value}`, value).trusted).toBe(true);
        const again = classifyB1Evidence(`I use ${value}`, value);
        expect(again).toEqual(positive);
        expect(JSON.stringify(positive)).not.toContain(value);
        expect(JSON.stringify(positive)).not.toContain('I use');
        expect(classifyB1Evidence(`I use ${value}`, value, { profile: 'skill' }).outcome).not.toBe('direct');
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
      const decision = classifyB1Evidence(sample.text, sample.value);
      expect({ sample: sample.name, outcome: decision.outcome, reason: decision.reason })
        .toMatchObject({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP' });
      expect(decision.blockers).toEqual([]);
      expect(decision.scope.truncated).toBe(true);
      if (sample.capped) expect(decision.scope.capped).toBe(true);
      expect(classifyB1Directness(sample.text, sample.value)).toEqual({ trusted: false, ruleId: 'scope_truncated' });
      expect(routeUndecided(decision)).toBe('none');
    }
    const blockedCap = classifyB1Evidence('John recommended it. '.repeat(40), 'VS Code');
    expect(blockedCap.outcome).toBe('not_direct');
    expect(blockedCap.scope.capped).toBe(true);
    expect(blockedCap.scope.truncated).toBe(true);
    expect(blockedCap.blockers.length).toBeLessThanOrEqual(32);
    expect(blockedCap.blockers.some((blocker) => blocker.code === 'BLOCKER_CAP')).toBe(true);
    expect(classifyB1Directness('John recommended it. '.repeat(40), 'VS Code').trusted).toBe(false);
    expect(routeUndecided(blockedCap)).toBe('none');
  });
});

describe('evidence/properties: Stage-2 gray-zone pure guard', () => {
  it('routes only undecided allowed reasons with no blockers and never grants explicit', () => {
    const direct = classifyB1Evidence('I use VS Code', 'VS Code');
    const blocked = classifyB1Evidence('I don\'t use VS Code', 'VS Code');
    const bare = classifyB1Evidence('VS Code is fast', 'VS Code');
    const modifier = classifyB1Evidence('My embedded editor is VS Code', 'VS Code');
    const ambiguous = classifyB1Evidence('I and John use VS Code', 'VS Code');
    const empty = classifyB1Evidence('', 'VS Code');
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
    expect(parseB1Stage2Output({ output: 'observation_only' })).toBe('observation_only');
    expect(parseB1Stage2Output({ output: 'reject' })).toBe('reject');
    expect(parseB1Stage2Output({ output: 'abstain' })).toBe('abstain');
    for (const bad of [
      null, undefined, 1, [], {}, { output: 'explicit' },
      { output: 'observation_only', confidence: 0.99 },
      { output: 'reject', extra: true }, { confidence: 0.99 }, 'explicit',
    ]) {
      expect({ bad, output: parseB1Stage2Output(bad) }).toMatchObject({ output: 'abstain' });
    }
    expect(stage2OutputCanGrantExplicit('observation_only')).toBe(false);
    expect(stage2OutputCanGrantExplicit('reject')).toBe(false);
    expect(stage2OutputCanGrantExplicit({ confidence: 1 })).toBe(false);
  });
});
