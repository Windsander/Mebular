// U1 >=5M synthetic/adversarial fast-core differential (formal dist vs 5f55d1d3 baseline).
import path from 'node:path';
import { ROOT, argValue, loadBaselineAll, loadCandidateAll, mulberry32, writeReport } from './u1-verify-lib.mjs';

const N = Number(argValue(process.argv.slice(2), 'n', '5000000'));
const base = loadBaselineAll();
const cand = await loadCandidateAll();
const b = { tok: base.tok, st: base.st };
const c = { tok: cand.tok, st: cand.st };
const J = JSON.stringify;
const rnd = mulberry32(0x5EED5EED);
const pieces = [
  'I', 'we', 'my', 'our', 'the', 'a', 'an', 'not', "n't", 'never', 'if', 'when', 'because', 'and', 'or', 'but',
  'use', 'using', 'used', 'uses', 'prefer', 'recommend', 'think', 'good', 'is', 'are', 'was', 'were', 'be',
  'said', 'say', 'told', 'heard', 'saw', 'read', 'by', 'from', 'for', 'to', 'per', 'of', 'in', 'on', 'at',
  'with', 'according', 'now', 'please', 'remember', 'always', 'want', 'may', 'might', 'can', 'could',
  '我', '我们', '我的', '你', '他', '她', '这', '那', '使用', '用', '喜欢', '是', '为', '的', '由', '被',
  '不', '没', '如果', '因为', '以前', '曾经', '听说', '看到', '觉得', '认为', '请记住', '以后', '都', '编辑',
  '我选的', 'VS', 'Code', 'Vim', 'Zed', 'iPhone', 'MySQL', 'dark', 'The', 'John', '山', '川', '妈妈',
];
const joiners = [' ', '', '\u200b', '\u2060', '\u200d', '\u00ad', '-', '_', "'", '’', '.', ',', ':', ';', '/', '(', ')', '```', '> ', '😀', '\u0301', '\n'];
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const vals = ['VS Code', 'Vim', 'dark', '山Zed', "John's", "n't", 'C++', 'a-b', 'a/b', 'To Do', '', undefined];
const diffs = {
  fold: 0, normalizeNorm: 0, possessiveCue: 0, tokenize: 0, delimiters: 0,
  trimEdge: 0, compact: 0, opaque: 0, valueBlocked: 0, sentenceSpans: 0,
};
const samples = {};
const note = (k, inp, a, o) => {
  diffs[k]++;
  if (!samples[k] || samples[k].length < 3) (samples[k] ||= []).push({ inp, base: a, ours: o });
};

const t0 = Date.now();
for (let it = 0; it < N; it++) {
  const len = 1 + Math.floor(rnd() * 8);
  let s = '';
  for (let j = 0; j < len; j++) {
    s += pick(pieces);
    if (rnd() < 0.55) s += pick(joiners);
  }
  if (rnd() < 0.25) s = pick(joiners) + s;
  const mode = it % 10;
  if (mode === 0) {
    const a = b.tok.foldB1ClosedToken(s), o = c.tok.foldEvidenceClosedToken(s);
    if (a !== o) note('fold', s, a, o);
  } else if (mode === 1) {
    const a = b.tok.normalizeB1TokenNorm(s), o = c.tok.normalizeEvidenceTokenNorm(s);
    if (a !== o) note('normalizeNorm', s, a, o);
  } else if (mode === 2) {
    const a = b.tok.b1TextHasPossessiveCue(s), o = c.tok.evidenceTextHasPossessiveCue(s);
    if (a !== o) note('possessiveCue', s, a, o);
  } else if (mode === 3) {
    const a = b.tok.tokenizeB1Capped(s), o = c.tok.tokenizeEvidenceCapped(s);
    if (J(a) !== J(o)) note('tokenize', s, a, o);
  } else if (mode === 4) {
    const a = b.tok.scanB1Delimiters(s), o = c.tok.scanEvidenceDelimiters(s);
    if (J(a) !== J(o)) note('delimiters', s, a, o);
  } else if (mode === 5) {
    const a = b.st.trimB1EdgePunctuation(s), o = c.st.trimEvidenceEdgePunctuation(s);
    if (a !== o) note('trimEdge', s, a, o);
  } else if (mode === 6) {
    const a = b.st.compactB1Normalized(s), o = c.st.compactEvidenceNormalized(s);
    if (a !== o) note('compact', s, a, o);
  } else if (mode === 7) {
    const v = rnd() < 0.5 ? s : pick(vals);
    const a = b.tok.isB1P2DbOpaqueAtomV3(v), o = c.tok.isEvidenceP2DbOpaqueAtomV3(v);
    if (a !== o) note('opaque', String(v), a, o);
  } else if (mode === 8) {
    const v = rnd() < 0.5 ? s : pick(vals);
    const a = b.tok.b1ValueTextHasBlockedStructure(v), o = c.tok.evidenceValueTextHasBlockedStructure(v);
    if (a !== o) note('valueBlocked', String(v), a, o);
  } else {
    const a = b.st.splitB1SentenceSpans(s), o = c.st.splitEvidenceSentenceSpans(s);
    if (J(a) !== J(o)) note('sentenceSpans', s, a, o);
  }
}
const totalMismatchCount = Object.values(diffs).reduce((x, y) => x + y, 0);
const report = {
  schemaVersion: 'u1-fast-differential-5m-v1',
  N,
  durationMs: Date.now() - t0,
  comparisons: N,
  diffs,
  totalMismatchCount,
  samples,
  pass: totalMismatchCount === 0,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/fast-diff-5m.json', report);
console.log(JSON.stringify({ pass: report.pass, N, durationMs: report.durationMs, totalMismatchCount, diffs, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
