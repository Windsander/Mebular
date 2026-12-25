// U1 200k evaluateB1Candidate equality (formal dist vs 5f55d1d3 baseline role-policy).
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, argValue, loadBaselineAll, loadCandidateAll, makeChunk, mulberry32, writeReport } from './u1-verify-lib.mjs';

const N = Number(argValue(process.argv.slice(2), 'n', '200000'));
const base = loadBaselineAll();
const cand = await loadCandidateAll();
const rnd = mulberry32(0xE7A1A7E5);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const values = ['VS Code', 'Vim', 'dark', 'Zed', 'iPhone', 'MySQL', '山Zed', 'C++', 'a-b', 'x', '妈妈', 'To Do', 'TheCode', 'VStheCode'];
const templates = [
  (v) => [`I use ${v}`, `I use ${v}`],
  (v) => [`We prefer ${v}`, `We prefer ${v}`],
  (v) => [`My editor is ${v}`, `My editor is ${v}`],
  (v) => [`The theme I recommend is ${v}`, `The theme I recommend is ${v}`],
  (v) => [`我的编辑器是 ${v}`, `我的编辑器是 ${v}`],
  (v) => [`VS Code 是我选的`, `VS Code`],
  (v) => [`Please use ${v}`, `Please use ${v}`],
  (v) => [`I think I use ${v}`, `I think I use ${v}`],
  (v) => [`I do not use ${v}`, `I do not use ${v}`],
  (v) => [`John said I use ${v}`, `I use ${v}`],
  (v) => [`I use ${v} and ${pick(values)}`, `I use ${v}`],
  (v) => [`My editor is ${v} because I like it`, `My editor is ${v}`],
];
const J = JSON.stringify;
let mismatches = 0;
const samples = [];
const t0 = Date.now();
for (let i = 0; i < N; i++) {
  const kind = pick(['preference', 'fact', 'skill', 'observation', 'episode']);
  const v = pick(values);
  const [text, quote] = pick(templates)(v);
  const chunk = makeChunk(base.ev, text, `m_eval_${i}`);
  const content = kind === 'skill' ? { name: v, description: `use ${v}`, category: 'editor' }
    : kind === 'fact' ? { subject: 'user', predicate: 'editor', object: v }
      : kind === 'observation' || kind === 'episode' ? { summary: text }
        : { entity: 'user', preferenceType: 'editor', value: v };
  const quoteKind = pick(['quote', 'quote', 'quote', 'summary']);
  const input = {
    kind,
    content,
    rawEvidence: [{ sourceChunkId: chunk.sourceChunkId, messageId: chunk.messageId, role: 'user', quote, quoteKind }],
    chunks: [chunk],
    agentId: 'opencode',
    threadId: 'th_u1_eval',
    extractor: pick(['heuristic', 'host', 'model', 'legacy']),
    modelExtractor: pick([null, 'host', 'model']),
    receivedAt: 1000,
    runtimeUnicodeSupported: true,
  };
  let b; let o;
  try { b = { ok: base.rp.evaluateB1Candidate(input) }; } catch (e) { b = { err: String(e?.message ?? e) }; }
  try { o = { ok: cand.rp.evaluateB1Candidate(input) }; } catch (e) { o = { err: String(e?.message ?? e) }; }
  if (J(b) !== J(o)) {
    mismatches++;
    if (samples.length < 5) samples.push({ i, kind, text, quote, base: b, candidate: o });
  }
}
const report = {
  schemaVersion: 'u1-evaluate-candidate-equality-v1',
  N,
  durationMs: Date.now() - t0,
  comparedCalls: N,
  mismatchCount: mismatches,
  samples,
  pass: mismatches === 0,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/evaluate-candidate-200k.json', report);
console.log(JSON.stringify({ pass: report.pass, N, durationMs: report.durationMs, mismatchCount: mismatches, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
