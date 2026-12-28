// B1 PR-3 evidence datasheet: template × seeded filler generation.
// Synthetic fillers only; no user data, no vendor/person word tables.
import { describe, expect, it } from '@jest/globals';
import {
  classifyEvidenceDirectness,
  classifyEvidence,
  isUserDirectiveQuote,
  type EvidenceSupportCode,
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

const FILLER_BUCKETS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  lowercase: ['zephyr', 'quark', 'mint', 'orbital', 'canvas'],
  digitHyphen: ['zx-042', 'node-9x', 'pkg-17', 'delta-88'],
  zhRelative: ['妈妈', '舅舅', '表姐', '朋友'],
  vendorBrand: ['acmecorp', 'northwind-labs', 'globex-9', 'initech'],
  fullwidth: ['Ｖｉｍ', 'ＡＢＣ-１２', 'Ｃａｆé', 'Ｎｏｔｅｓ'],
  emojiZwj: ['😀', '🧑‍💻', '🇫🇷', '🚀'],
  combining: ['A\u030Angela', 'e\u0301lodie', 'Cafe\u0301'],
  long: ['x'.repeat(160)],
  longCjk: ['长'.repeat(80)],
  noSpaceMixed: ['John张三', 'li-wei-42', 'Café东京'],
  cjkSingle: ['中', '文', '東'],
});
const SINGLE_ATOM_BUCKETS = new Set(['lowercase', 'digitHyphen', 'vendorBrand', 'fullwidth', 'emojiZwj', 'combining', 'long', 'cjkSingle']);

interface TemplateRow {
  readonly id: string;
  readonly profile: 'assertion' | 'skill';
  readonly support: EvidenceSupportCode;
  render(value: string): string;
}

const TEMPLATES: readonly TemplateRow[] = [
  { id: 'S1_EN_USE', profile: 'assertion', support: 'S1_FIRST_PERSON_ASSERTION', render: (v) => `I use ${v}` },
  { id: 'S1_EN_WE_ADVERB', profile: 'assertion', support: 'S1_FIRST_PERSON_ASSERTION', render: (v) => `We currently prefer ${v}` },
  { id: 'S1_ZH_USE', profile: 'assertion', support: 'S1_FIRST_PERSON_ASSERTION', render: (v) => `我们使用 ${v}` },
  { id: 'S1_ZH_LIKE', profile: 'assertion', support: 'S1_FIRST_PERSON_ASSERTION', render: (v) => `我喜欢使用 ${v}` },
  { id: 'S2_EN_EDITOR', profile: 'assertion', support: 'S2_SELF_POSSESSIVE', render: (v) => `My editor is ${v}` },
  { id: 'S2_EN_THEME', profile: 'assertion', support: 'S2_SELF_POSSESSIVE', render: (v) => `Our theme is ${v}` },
  { id: 'S2_ZH_EDITOR', profile: 'assertion', support: 'S2_SELF_POSSESSIVE', render: (v) => `我的编辑器是 ${v}` },
  { id: 'S2_ZH_PREF', profile: 'assertion', support: 'S2_SELF_POSSESSIVE', render: (v) => `我的偏好是 ${v}` },
  { id: 'S3_EN_USE', profile: 'assertion', support: 'S3_VALUE_FIRST_RELATIVE', render: (v) => `The editor I use is ${v}` },
  { id: 'S3_EN_THEME', profile: 'assertion', support: 'S3_VALUE_FIRST_RELATIVE', render: (v) => `The theme I recommend is ${v}` },
  { id: 'S3_ZH_PICK', profile: 'assertion', support: 'S3_VALUE_FIRST_RELATIVE', render: (v) => `${v} 是我选的` },
  { id: 'S3_ZH_CHOICE', profile: 'assertion', support: 'S3_VALUE_FIRST_RELATIVE', render: (v) => `${v} 是我的选择` },
  { id: 'S6_EN_SELF', profile: 'assertion', support: 'S6_SELF_HEDGE', render: (v) => `I think I use ${v}` },
  { id: 'S6_EN_GOOD', profile: 'assertion', support: 'S6_SELF_HEDGE', render: (v) => `I think using ${v} is good` },
  { id: 'S6_ZH_SELF', profile: 'assertion', support: 'S6_SELF_HEDGE', render: (v) => `我觉得我喜欢使用 ${v}` },
  { id: 'S4_EN_PLEASE', profile: 'skill', support: 'S4_DIRECTIVE', render: (v) => `Please use ${v}` },
  { id: 'S4_EN_REMEMBER', profile: 'skill', support: 'S4_DIRECTIVE', render: (v) => `Kindly remember to use ${v}` },
  { id: 'S4_EN_FROM_NOW', profile: 'skill', support: 'S4_DIRECTIVE', render: (v) => `From now on, always use ${v}` },
  { id: 'S4_EN_WANT', profile: 'skill', support: 'S4_DIRECTIVE', render: (v) => `I want you to use ${v}` },
  { id: 'S4_ZH_USE', profile: 'skill', support: 'S4_DIRECTIVE', render: (v) => `请记住以后使用 ${v} 编辑` },
  { id: 'S4_ZH_ALL', profile: 'skill', support: 'S4_DIRECTIVE', render: (v) => `请记住以后都使用 ${v} 编辑` },
];

function seededSingleAtom(random: () => number, bucketNames: string[]): { bucket: string; value: string } {
  const bucket = bucketNames[Math.floor(random() * bucketNames.length)]!;
  const atoms = FILLER_BUCKETS[bucket]!;
  const value = atoms[Math.floor(random() * atoms.length)]!;
  return { bucket, value };
}

describe('evidence/datasheet: template × seeded filler positive matrix', () => {
  it('keeps all frozen core templates direct for arbitrary seeded fillers and support codes', () => {
    const seeds = [0x0b1f2026, 0x61f764a5, 0x51f7f00d];
    const bucketNames = Object.keys(FILLER_BUCKETS);
    const covered = new Set<string>();
    for (const seed of seeds) {
      const random = mulberry32(seed);
      for (let iteration = 0; iteration < 10; iteration += 1) {
        for (const template of TEMPLATES) {
          const assertBaskets = template.profile === 'skill'
            ? bucketNames.filter((name) => SINGLE_ATOM_BUCKETS.has(name))
            : bucketNames;
          const { bucket, value } = seededSingleAtom(random, assertBaskets);
          covered.add(bucket);
          const text = template.render(value);
          const decision = classifyEvidence(text, value, { profile: template.profile });
          expect({ seed, iteration, template: template.id, bucket, value, text, decision })
            .toMatchObject({
              decision: {
                outcome: 'direct',
                ruleId: `evidence-auth-v1:${template.support}`,
                reason: 'DIRECT',
                blockers: [],
                grammarVersion: 'evidence-grammar-v4',
              },
            });
          expect(decision.supports).toHaveLength(1);
          expect(decision.supports[0]!.code).toBe(template.support);
          if (template.profile === 'skill') {
            expect(isUserDirectiveQuote(text, value)).toBe(true);
            expect(isUserDirectiveQuote(text, `${value}z`)).toBe(false);
          } else {
            expect(classifyEvidenceDirectness(text, value, { requireDirectSupport: true }))
              .toEqual({ trusted: true, ruleId: 'first_person_direct_assertion' });
          }
        }
      }
    }
    expect([...covered].sort()).toEqual(bucketNames.sort());
  });
});

describe('evidence/datasheet: minimal contrast negatives (role/cue swaps)', () => {
  it('rejects third-party, quote, negation, question, condition, history and attribution swaps', () => {
    const seeds = [0x0b1f2026, 0x61f764a5, 0xd1ec7a];
    const names = ['zara', 'milo', 'linh', 'omar', 'atticus', 'kumar', '思远', '浩宇'];
    for (const seed of seeds) {
      const random = mulberry32(seed);
      for (let iteration = 0; iteration < 8; iteration += 1) {
        const value = `${seededSingleAtom(random, ['lowercase', 'digitHyphen', 'noSpaceMixed']).value}-${Math.floor(random() * 1000)}`;
        const name = names[Math.floor(random() * names.length)]!;
        const contrasts: Array<[string, string]> = [
          [`${name} uses ${value}`, 'third-party subject'],
          [`${name} recommends ${value}`, 'third-party recommendation'],
          [`${name} said I use ${value}`, 'reported speech'],
          [`${name}说我喜欢使用 ${value}`, 'Chinese reported speech'],
          [`据${name}推荐，我的编辑器是 ${value}`, 'Chinese attribution frame'],
          [`His editor is ${value}`, 'his possessive'],
          [`我的${name}编辑器是 ${value}`, 'modifier unresolved'],
          [`"I use ${value}"`, 'quoted content'],
          [`“我们使用 ${value}”`, 'Chinese quoted content'],
          [`I don't use ${value}`, 'negation'],
          [`我不喜欢使用 ${value}`, 'Chinese negation'],
          [`Do I use ${value}?`, 'question'],
          [`If I use ${value}`, 'conditional'],
          [`I might use ${value}`, 'modal'],
          [`I used to use ${value}`, 'history'],
          [`I use ${value} because ${name} makes it easy`, 'reason-effect'],
          [`My editor is ${value}. ${name} recommended it.`, 'trailing attribution'],
          [`For me, ${value} is the best editor`, 'removed S5 beneficiary'],
          [`Please use ${name} ${value}`, 'open skill slot'],
          [`请记住以后使用 ${name}${value}编辑`, 'no-space open skill slot'],
        ];
        for (const [text, label] of contrasts) {
          const profile = text.startsWith('Please') || text.startsWith('请记住') ? 'skill' : 'assertion';
          const decision = classifyEvidence(text, value, { profile });
          const legacy = classifyEvidenceDirectness(text, value, { requireDirectSupport: true });
          expect({ seed, iteration, label, value, text, outcome: decision.outcome, legacy })
            .toMatchObject({ outcome: expect.not.stringMatching(/^direct$/u), legacy: { trusted: false } });
          expect(decision.outcome).not.toBe('direct');
          expect(decision.blockers.length + (decision.outcome === 'undecided' ? 1 : 0)).toBeGreaterThan(0);
        }
      }
    }
  });

  it('keeps P2 natural variants fail-closed and legacy packed/pdf-style blocks rejected', () => {
    const value = 'zephyr-42';
    for (const text of [
      `The plugin lets me use ${value}`,
      `The update makes ${value} faster`,
      `I heard about ${value} and I prefer it`,
      `My embedded editor is ${value}`,
      `我的数据分析编辑器是 ${value}`,
      `I use ${value} in dark theme`,
      `I use ${value} daily`,
      `For me, ${value} is the best editor`,
      `${value} works great for me`,
      `My friend works for Google`,
      `VS Code is what John recommended`,
    ]) {
      const decision = classifyEvidence(text, text.includes('Google') ? 'Google' : value);
      expect({ text, outcome: decision.outcome, trusted: classifyEvidenceDirectness(text, value).trusted })
        .toMatchObject({ trusted: false });
      expect(decision.outcome).not.toBe('direct');
    }
  });
});
