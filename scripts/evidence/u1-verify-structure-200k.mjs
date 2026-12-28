// U1 structure parser 200k synthetic/adversarial differential (formal dist vs 5f55d1d3 baseline).
import path from 'node:path';
import { ROOT, argValue, loadBaselineAll, loadCandidateAll, mulberry32, writeReport } from './u1-verify-lib.mjs';

const N = Number(argValue(process.argv.slice(2), 'n', '200000'));
const base = loadBaselineAll();
const cand = await loadCandidateAll();
const baseSt = base.st;
const st = cand.st;
const J = JSON.stringify;
const rnd = mulberry32(0x57A0B123);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const pieces = ['我', '我们', '我的', '我觉得', '是', '为', '的', '请记住', '以后', '都', '使用', '编辑', '我选的', '我的首选编辑器', '我的决定', '我的选择', 'it', 'them', 'this', 'that', 'these', 'those', 'the', 'editor', 'theme', 'is', 'my', 'I', 'we', 'use', 'Vim', 'VS Code', 'dark', 'Zed', 'The', 'according to', 'and', 'or'];
const seps = [' ', '\n', '\r\n', '\t', '.', '...', '。', '！', '？', '!', '?', ',', '，', ';', '；', ':', '：', '、', '>', '>\n', '> quote\n', '```\n', '```\nblock\n```\n', '~~~\n', '"', '“', '”', '（', '）', '[', ']', "'s", '’s', 'Mr. Smith. ', 'e.g. ', '3.14 ', 'a. ', 'A. '];
const vals = ['VS Code', 'Vim', 'dark', 'Zed', 'dark theme', '', undefined, '山Zed'];
const diffs = {};
const samples = {};
const keys = ['scanFences', 'sentSpans', 'clauseSpans', 'parseStructure', 'trimEdge', 'compact', 'bareValueValid', 'zhDirectiveSlot', 'directiveSlotText', 'anaphor', 'slotMatchesValueTrue', 'slotMatchesValueFalse', 'resolveQuoteContext'];
for (const k of keys) diffs[k] = 0;
const bump = (k, inp, b, o) => {
  diffs[k] = (diffs[k] || 0) + 1;
  if (!samples[k] || samples[k].length < 6) (samples[k] ||= []).push({ inp, base: b, ours: o });
};

const t0 = Date.now();
for (let it = 0; it < N; it++) {
  let s = '';
  const n = 1 + Math.floor(rnd() * 10);
  for (let j = 0; j < n; j++) s += pick(pieces) + (rnd() < 0.6 ? pick(seps) : '');
  if (rnd() < 0.3) s = '```\n' + s;
  if (rnd() < 0.3) s += '```\n';
  if (rnd() < 0.3) s = '> ' + s;
  if (rnd() < 0.2) s = 'x'.repeat(Math.floor(rnd() * 20)) + '\n' + s;
  const v = pick(vals);

  const cmp = (k, bfn, ofn) => {
    let b; let o;
    try { b = bfn(); } catch (e) { b = 'ERR:' + e.message; }
    try { o = ofn(); } catch (e) { o = 'ERR:' + e.message; }
    if (J(b) !== J(o)) bump(k, s, b, o);
  };
  cmp('scanFences', () => baseSt.b1ScanLineFences(s), () => st.evidenceScanLineFences(s));
  cmp('sentSpans', () => baseSt.splitB1SentenceSpans(s), () => st.splitEvidenceSentenceSpans(s));
  const bSent = baseSt.splitB1SentenceSpans(s)[0] || { text: '', start: 0, end: 0 };
  cmp('clauseSpans', () => baseSt.splitB1ClauseSpans(bSent), () => st.splitEvidenceClauseSpans(bSent));
  cmp('parseStructure', () => baseSt.parseB1Structure(s, v), () => st.parseEvidenceStructure(s, v));
  cmp('trimEdge', () => baseSt.trimB1EdgePunctuation(s), () => st.trimEvidenceEdgePunctuation(s));
  cmp('compact', () => baseSt.compactB1Normalized(s), () => st.compactEvidenceNormalized(s));
  cmp('bareValueValid', () => baseSt.b1DirectiveBareValueValid(s), () => st.evidenceDirectiveBareValueValid(s));
  cmp('zhDirectiveSlot', () => baseSt.b1ChineseDirectiveSlotFromText(s), () => st.evidenceChineseDirectiveSlotFromText(s));
  cmp('directiveSlotText', () => { const views = baseSt.parseB1Structure(s, v); return views.map((vw) => baseSt.b1DirectiveSlotText(vw)); }, () => { const views = st.parseEvidenceStructure(s, v); return views.map((vw) => st.evidenceDirectiveSlotText(vw)); });
  cmp('anaphor', () => { const views = baseSt.parseB1Structure(s, v); return views.map((vw) => [baseSt.b1SentenceHasAnaphor(vw), vw.clauses.map((c) => baseSt.b1ClauseHasAnaphor(c))]); }, () => { const views = st.parseEvidenceStructure(s, v); return views.map((vw) => [st.evidenceSentenceHasAnaphor(vw), vw.clauses.map((c) => st.evidenceClauseHasAnaphor(c))]); });
  cmp('slotMatchesValueTrue', () => baseSt.b1SlotMatchesValue(s, v, true), () => st.evidenceSlotMatchesValue(s, v, true));
  cmp('slotMatchesValueFalse', () => baseSt.b1SlotMatchesValue(s, v, false), () => st.evidenceSlotMatchesValue(s, v, false));
  const qk = pick(['quote', 'summary', undefined]);
  const spStart = s.length ? Math.floor(rnd() * s.length) : 0;
  const spEnd = Math.min(s.length, spStart + Math.floor(rnd() * 20));
  const ctxIn = { quote: s.slice(spStart, spEnd), quoteKind: qk, chunk: { text: s }, meta: { spanStart: spStart, spanEnd: spEnd } };
  cmp('resolveQuoteContext', () => baseSt.resolveQuoteContext(ctxIn), () => st.resolveQuoteContext(ctxIn));
}

const totalDiffCount = Object.values(diffs).reduce((a, b) => a + b, 0);
const report = {
  schemaVersion: 'u1-structure-differential-verification-v1',
  N,
  durationMs: Date.now() - t0,
  diffs,
  totalDiffCount,
  samples,
  pass: totalDiffCount === 0,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/structure-diff-200k.json', report);
console.log(JSON.stringify({ pass: report.pass, N, durationMs: report.durationMs, totalDiffCount, diffs, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
