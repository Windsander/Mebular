// U1 tokenizer 300k synthetic/adversarial differential (formal dist vs 5f55d1d3 baseline).
import path from 'node:path';
import { ROOT, argValue, loadBaselineAll, loadCandidateAll, mulberry32, writeReport } from './u1-verify-lib.mjs';

const N = Number(argValue(process.argv.slice(2), 'n', '300000'));
const base = loadBaselineAll();
const cand = await loadCandidateAll();
const baseTok = base.tok;
const tok = cand.tok;
const baseGram = base.gram;
const J = JSON.stringify;

let rawDiff = 0;
for (const cat of Object.keys(baseGram.B1_EVIDENCE_GRAMMAR_V1.lists)) {
  const a = J(baseGram.b1GrammarList(cat)), b = J(cand.lexiconView.buildLexiconView(cand.seedPacks.SEED_PACKS, { seedActiveRecords: cand.seedPacks.SEED_REGISTRY.activeCanonical }).listCat(cat));
  if (a !== b) rawDiff++;
}
const rnd = mulberry32(0xC0FFEE42);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const allWords = Object.values(baseGram.B1_EVIDENCE_GRAMMAR_V1.lists).flat();
const pieces = [...allWords, '山', '川', 'Zed', 'VS', 'Code', 'iPhone', 'The', 'My', 'a', 'I', 'we', 'you', 'uses', 'used', 'using', 'recommended', 'recommending', 'tested', 'tried', 'studied', 'happened', 'stops', 'buses', 'classes', 'bosses', 'playing', 'making', 'running', ' swimming', '妈妈', '喜欢', '部署区域', "'", '’', '‘', 'ʼ', '\u2032', '`', '´', 'n', 't', 's', '-', '_', '+', '#', '/', '.', '0', '9', '\u200b', '\u200d', '\u2060', '\u00ad', '\uFE0F', '\uFE0E', '\u20E3', '😀', '🇨🇳', '€', 'K', 'ﬁ', 'Ｖ', 'É', 'é', '\u0301', ' ', '\t', '\n', ',', '。', '（', '）', '(', ')', '[', ']', '{', '}', '“', '”', '「', '』', '\u00a0', '\uFEFF'];
const vals = ['VS Code', '山Zed', '山The', 'iPhone', 'iPad', 'MySQL', 'dark', 'The', 'TheCode', 'uses', 'recommends', 'recommend', 'X', 'X1', 'C++', 'C#', 'a-b', 'to Do', 'To Do', 'the', 'a', ''];

const diffs = {
  tokenize: 0, fold: 0, surfaceFold: 0, possessive: 0, inflected: 0, gerund: 0, opaque: 0,
  valueBlocked: 0, closedCue: 0, leadingDetGlue: 0, gluedCat: 0, gluedStruct: 0,
  delimiters: 0, possSpacing: 0, overlay: 0,
};
const samples = {};
const note = (k, input, a, b) => {
  diffs[k]++;
  if (!samples[k] || samples[k].length < 5) (samples[k] ||= []).push({ input, base: a, ours: b });
};

const t0 = Date.now();
for (let it = 0; it < N; it++) {
  const kind = it % 6;
  let s = '';
  if (kind === 0) {
    const n = 1 + Math.floor(rnd() * 6);
    for (let j = 0; j < n; j++) s += pick(pieces);
  } else if (kind === 1) {
    const baseVal = pick(vals);
    s = baseVal.split('').map((c) => (rnd() < 0.35 ? c.toUpperCase() : c.toLowerCase())).join('');
    if (rnd() < 0.4) s = pick(['山', '川', '妈', '喜欢', '名']) + s;
    if (rnd() < 0.3) s += pick(['-Tool', "'", '’', '\u200b', 'The', 'e', "'s", "n't"]);
  } else if (kind === 2) {
    s = pick(pieces) + pick(['', ' ', '-', '_', '\u200b', "'", '.']) + pick(allWords) + pick(pieces);
  } else if (kind === 3) {
    const w = pick(allWords);
    s = w + pick(['s', 'es', 'ed', 'ing', 'd', "'s", "n't"]);
  } else if (kind === 4) {
    s = pick(pieces) + ' ' + pick(vals) + ' ' + pick(pieces) + pick(['.', ',', '(', ')', '’s', "'s"]);
  } else {
    const chars = 'abcXYZ019_-\'’‘`´.+\uFF0D#/\u200b\u200d\u0301';
    for (let j = 0, l = Math.floor(rnd() * 20); j < l; j++) s += chars[Math.floor(rnd() * chars.length)];
  }
  const v = pick(vals);
  const cats = ['enConj', 'enAssertVerbs', 'enFirstPerson', 'enDet', 'enCopula', 'zhNeg', 'schemaEn', undefined];
  const cat = pick(cats);

  const btk = baseTok.tokenizeB1Capped(s), otk = tok.tokenizeEvidenceCapped(s);
  if (J(btk) !== J(otk)) note('tokenize', s, btk, otk);
  const bf = baseTok.foldB1ClosedToken(s), of = tok.foldEvidenceClosedToken(s);
  if (bf !== of) note('fold', s, bf, of);
  const bsf = baseTok.foldB1SurfaceText(s), osf = tok.foldEvidenceSurfaceText(s);
  if (bsf !== osf) note('surfaceFold', s, bsf, osf);
  const bp = baseTok.b1TextHasPossessiveCue(s), op = tok.evidenceTextHasPossessiveCue(s);
  if (bp !== op) note('possessive', s, bp, op);
  const bi1 = baseTok.tokenIsInflectedClosedVerb(s), oi1 = tok.tokenIsInflectedClosedVerb(s);
  if (bi1 !== oi1) note('inflected', s, bi1, oi1);
  const bg = baseTok.tokenIsGerundClosedVerb(s), og = tok.tokenIsGerundClosedVerb(s);
  if (bg !== og) note('gerund', s, bg, og);
  const bo = baseTok.isB1P2DbOpaqueAtomV3(s), oo = tok.isEvidenceP2DbOpaqueAtomV3(s);
  if (bo !== oo) note('opaque', s, bo, oo);
  const bv = baseTok.b1ValueTextHasBlockedStructure(s), ov = tok.evidenceValueTextHasBlockedStructure(s);
  if (bv !== ov) note('valueBlocked', s, bv, ov);
  const bcc = baseTok.b1SpanFindClosedCue(btk.tokens, 0, btk.tokens.length, cat), occ = tok.evidenceSpanFindClosedCue(otk.tokens, 0, otk.tokens.length, cat);
  if (J(bcc) !== J(occ)) note('closedCue', [s, cat], bcc, occ);
  const bld = baseTok.b1SpanHasLeadingDetArticleGlue(btk.tokens, 0, btk.tokens.length), old = tok.evidenceSpanHasLeadingDetArticleGlue(otk.tokens, 0, otk.tokens.length);
  if (bld !== old) note('leadingDetGlue', s, bld, old);
  const gc = cat || 'enConj';
  const bgc = btk.tokens.filter((t) => baseTok.tokenMatchesB1GluedCategory(t, gc)).length, ogc = otk.tokens.filter((t) => tok.tokenMatchesEvidenceGluedCategory(t, gc)).length;
  if (bgc !== ogc) note('gluedCat', s, bgc, ogc);
  const bgs = btk.tokens.filter((t) => baseTok.tokenHasB1GluedClosedStructure(t)).length, ogs = otk.tokens.filter((t) => tok.tokenHasEvidenceGluedClosedStructure(t)).length;
  if (bgs !== ogs) note('gluedStruct', s, bgs, ogs);
  const bdel = baseTok.scanB1Delimiters(s), odel = tok.scanEvidenceDelimiters(s);
  if (J(bdel) !== J(odel)) note('delimiters', s, bdel, odel);
  const bps = baseTok.normalizeB1PossessiveSpacing(s), ops = tok.normalizeEvidencePossessiveSpacing(s);
  if (bps !== ops) note('possSpacing', s, bps, ops);
  const bt2 = structuredClone(btk.tokens), ot2 = structuredClone(otk.tokens);
  baseTok.markB1ValueOverlay(bt2, v); tok.markEvidenceValueOverlay(ot2, v);
  if (J(bt2) !== J(ot2)) note('overlay', [s, v], bt2.map((t) => t.isValue), ot2.map((t) => t.isValue));
}

const totalDiffs = Object.values(diffs).reduce((a, b) => a + b, 0);
const report = {
  schemaVersion: 'u1-tokenizer-differential-verification-v1',
  N,
  durationMs: Date.now() - t0,
  rawGrammarListDiff: rawDiff,
  diffs,
  totalDiffCount: totalDiffs,
  samples,
  pass: rawDiff === 0 && totalDiffs === 0,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/tokenizer-diff-300k.json', report);
console.log(JSON.stringify({ pass: report.pass, N, durationMs: report.durationMs, diffs, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
