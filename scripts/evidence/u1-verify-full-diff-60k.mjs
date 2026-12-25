// U1 60k 10-interface byte-equivalence differential (formal dist vs 5f55d1d3 baseline) + shared budget checks.
import path from 'node:path';
import { ROOT, argValue, loadBaselineAll, loadCandidateAll, mulberry32, writeReport } from './u1-verify-lib.mjs';

const N = Number(argValue(process.argv.slice(2), 'n', '60000'));
const base = loadBaselineAll();
const cand = await loadCandidateAll();
const baseEv = base.ev;
const baseBlk = base.blk;
const baseRules = base.rules;
const baseSt = base.st;
const our = {
  classifyB1Evidence: cand.ev.classifyB1Evidence,
  classifyB1Directness: cand.ev.classifyB1Directness,
  hasPastedExternalContent: cand.ev.hasPastedExternalContent,
  isDirectUserStatementContext: cand.ev.isDirectUserStatementContext,
  routeUndecided: cand.ev.routeUndecided,
  parseB1Stage2Output: cand.ev.parseB1Stage2Output,
  collectB1Blockers: cand.blk.collectB1Blockers,
  matchB1PositiveRules: cand.rules.matchB1PositiveRules,
  parseB1Structure: cand.st.parseB1Structure,
  resolveQuoteContext: cand.st.resolveQuoteContext,
};

const trackedBudgets = [];
const engine = cand.lexiconIndex.createPackDrivenEngine(cand.seedPacks.SEED_PACKS, {
  normalizeB1: cand.norm.normalizeB1,
  registry: cand.seedPacks.SEED_REGISTRY,
  onBudgetCreated: (b) => trackedBudgets.push(b),
});

const rnd = mulberry32(0x5EED2026);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
// Use seed pack cues from candidate view instead of parsing TS source.
const cuePool = [...new Set([...engine.view.entriesById.values()].filter((e) => e.kind === 'cue').flatMap((e) => e.surfaces))];
const enWords = ['I', 'we', 'my', 'our', 'me', 'us', 'you', 'your', 'he', 'she', 'they', 'it', 'this', 'that', 'the', 'a', 'an', 'use', 'using', 'prefer', 'recommend', 'speak', 'think', 'good', 'is', 'are', 'was', 'were', 'be', 'not', "n't", 'never', 'no', 'if', 'when', 'unless', 'because', 'so', 'and', 'or', 'but', 'nor', 'said', 'say', 'told', 'heard', 'saw', 'read', 'by', 'from', 'for', 'to', 'per', 'of', 'in', 'on', 'at', 'with', 'according', 'used', 'now', 'please', 'kindly', 'remember', 'always', 'want', 'may', 'might', 'can', 'could', 'would', 'currently', 'usually', 'history', 'formerly', 'previously'];
const zhWords = ['我', '我们', '咱们', '我的', '我们的', '你', '你们', '他', '她', '他们', '这', '那', '这个', '使用', '用', '喜欢', '偏好', '偏爱', '推荐', '选择', '是', '为', '的', '由', '被', '据', '根据', '按照', '不', '没', '没有', '别', '如果', '除非', '可能', '也许', '应该', '因为', '由于', '所以', '以前', '曾经', '过去', '听说', '看到', '读到', '觉得', '认为', '表示', '称', '我觉得', '吗', '呢', '是否', '请', '请记住', '以后', '都', '编辑', '我选的', '我的首选编辑器', '我的决定', '我的选择', '然后', '同时', '但是'];
const values = ['VS Code', 'Vim', 'dark', 'Zed', 'Neovim', 'iPhone', 'MySQL', 'TheCode', 'C++', 'ap-southeast-1', '妈妈', '和平精英', '山Zed', '云Kiro', '部署区域', 'light theme', 'UTC', 'Apple Notes', 'Microsoft To Do', 'x', ''];
const decors = ['.', ',', '，', '。', '!', '?', '！', '？', ';', '；', ':', '：', '(', ')', '（', '）', '[', ']', '"', '“', '”', '\n', '  ', '\u200b', "'s", '’s', '```', '> ', 'http://x.yz', '-', '_'];

const cb = (fn, ...args) => { try { return { ok: fn(...args) }; } catch (e) { return { err: String(e && e.message || e) }; } };
const co = (fn, ...args) => { try { return { ok: fn(...args) }; } catch (e) { return { err: String(e && e.message || e) }; } };
const J = (v) => JSON.stringify(v);

const mismatches = {
  classifyB1Evidence: 0, classifyB1Directness: 0, collectB1Blockers: 0, matchB1PositiveRules: 0,
  parseB1Structure: 0, resolveQuoteContext: 0, hasPastedExternalContent: 0,
  isDirectUserStatementContext: 0, routeUndecided: 0, parseB1Stage2Output: 0,
};
const samples = {};
const bump = (k, inp, b, o) => {
  mismatches[k]++;
  if (!samples[k] || samples[k].length < 6) {
    (samples[k] ||= []).push({ inpPreview: JSON.stringify(inp).slice(0, 400), base: JSON.stringify(b).slice(0, 600), ours: JSON.stringify(o).slice(0, 600) });
  }
};
const crypto = await import('node:crypto');
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
function makeChunk(text, id) {
  const contentHash = sha(text);
  return {
    sourceChunkId: baseEv.computeB1SourceChunkId({ agentId: 'opencode', threadId: 'th_diff', messageId: id, role: 'user', chunkIndex: 0, contentHash }),
    messageId: id, role: 'user', chunkIndex: 0, contentHash, text, at: 1000, atValid: true, threadId: 'th_diff', agentId: 'opencode',
    transcriptVisibleChars: text.length, transcriptTruncated: false,
  };
}

const t0 = Date.now();
for (let it = 0; it < N; it++) {
  let s = '';
  const mode = it % 6;
  if (mode === 0) {
    const v = pick(values);
    const forms = [
      `I use ${v}`, `We use ${v}`, `I prefer ${v}`, `I recommend ${v}`, `I really use ${v}`,
      `My editor is ${v}`, `My preference is ${v}`, `My decision is ${v}`, `我的编辑器是 ${v}`, `我的偏好是 ${v}`,
      `The editor I recommend is ${v}`, `The theme I use is ${v}`, `The editor I prefer is ${v}`,
      `${v} 是我选的`, `${v} 是我的首选编辑器`, `I think I use ${v}`, `I think using ${v} is good`,
      `Please use ${v}`, `Kindly remember to use ${v}`, `Please remember to always use ${v}`, `I want you to use ${v}`,
      `请记住以后使用 ${v} 编辑`, `请记住以后都使用 ${v} 编辑`, `我觉得我喜欢使用 ${v}`,
    ];
    s = pick(forms);
  } else if (mode === 1) {
    const zh = rnd() < 0.45;
    const pool = zh ? zhWords : enWords;
    const cnt = 2 + Math.floor(rnd() * 12);
    for (let j = 0; j < cnt; j++) s += pick(pool) + (rnd() < (zh ? 0.3 : 0.8) ? ' ' : '');
    if (rnd() < 0.5) s += pick(values);
  } else if (mode === 2) {
    const a = pick(['John', 'The', 'By', 'and', 'not', 'no', 'more', 'VSthe', '山', 'Zed', 'speak', 'used', 'x']);
    const j = pick(['\u200b', '\u2060', '-', '_', '.', '', ' ', '’', "'"]);
    s = a + j + pick(['Code', 'John', 'land', 'use', 'speak', 's', 't', 'Zed', '']);
  } else {
    const pool = rnd() < 0.5 ? enWords.concat(values) : zhWords.concat(values);
    for (let j = 0; j < 3 + Math.floor(rnd() * 15); j++) s += pick(pool) + (rnd() < 0.7 ? pick(decors) : '');
  }
  if (rnd() < 0.25) s += pick(decors) + s;
  const v = rnd() < 0.85 ? pick(values) : undefined;
  const prof = rnd() < 0.25 ? 'skill' : 'assertion';
  let ctxOpt = { profile: prof };
  const ctxMode = rnd();
  let contextInput = null;
  if (ctxMode < 0.12) {
    const chunkText = pick(['User: ', '', 'prefix ']) + s + pick([' suffix', '', ' trailing']);
    const chunk = makeChunk(chunkText, 'm_diff_' + it);
    const spanStart = 0, spanEnd = Math.min(chunkText.length, s.length + (chunkText.startsWith('User: ') ? 6 : 0));
    contextInput = { quote: s, quoteKind: pick(['quote', 'summary']), chunk, meta: { spanStart, spanEnd, messageId: chunk.messageId, sourceChunkId: chunk.sourceChunkId } };
    ctxOpt = contextInput;
  } else if (ctxMode < 0.22) {
    ctxOpt = { quoteKind: pick(['summary', 'quote']), profile: prof };
  }

  const bDec = cb(baseEv.classifyB1Evidence, s, v, ctxOpt), oDec = co(our.classifyB1Evidence, s, v, ctxOpt);
  if (J(bDec) !== J(oDec)) bump('classifyB1Evidence', [s, v, ctxOpt], bDec, oDec);

  if (it % 2 === 0) {
    const bDir = cb(baseEv.classifyB1Directness, s, v), oDir = co(our.classifyB1Directness, s, v);
    if (J(bDir) !== J(oDir)) bump('classifyB1Directness', [s, v], bDir, oDir);
  }
  if (it % 4 === 0) {
    const trimB = baseSt.trimB1EdgePunctuation(s);
    const bBlk = cb(baseBlk.collectB1Blockers, s, v, trimB, prof), oBlk = co(our.collectB1Blockers, s, v, trimB, prof);
    if (J(bBlk) !== J(oBlk)) bump('collectB1Blockers', [s, v, trimB, prof], bBlk, oBlk);
    const bR = cb(baseRules.matchB1PositiveRules, s, v, prof), oR = co(our.matchB1PositiveRules, s, v, prof);
    if (J(bR) !== J(oR)) bump('matchB1PositiveRules', [s, v, prof], bR, oR);
    const bP = cb(baseSt.parseB1Structure, s, v), oP = co(our.parseB1Structure, s, v);
    if (J(bP) !== J(oP)) bump('parseB1Structure', [s, v], bP, oP);
  }
  if (contextInput && it % 3 === 0) {
    const bQ = cb(baseSt.resolveQuoteContext, contextInput), oQ = co(our.resolveQuoteContext, contextInput);
    if (J(bQ) !== J(oQ)) bump('resolveQuoteContext', [contextInput], bQ, oQ);
  }
  if (it % 50 === 0) {
    const stg = pick([undefined, null, 'abstain', 'explicit', { output: 'observation_only', confidence: 1 }, { output: 'explicit' }, { output: 'reject' }]);
    const bS = cb(baseEv.parseB1Stage2Output, stg), oS = co(our.parseB1Stage2Output, stg);
    if (J(bS) !== J(oS)) bump('parseB1Stage2Output', [stg], bS, oS);
    const bU = cb(baseEv.hasPastedExternalContent, s, v), oU = co(our.hasPastedExternalContent, s, v);
    if (J(bU) !== J(oU)) bump('hasPastedExternalContent', [s, v], bU, oU);
    const bC = cb(baseEv.isDirectUserStatementContext, s, v), oC = co(our.isDirectUserStatementContext, s, v);
    if (J(bC) !== J(oC)) bump('isDirectUserStatementContext', [s, v], bC, oC);
    const bR = cb(baseEv.routeUndecided, bDec.ok), oR = co(our.routeUndecided, oDec.ok);
    if (J(bR) !== J(oR)) bump('routeUndecided', [s, v], bR, oR);
  }
}

const budgetChecks = [];
for (const [s, v] of [['I use VS Code', 'VS Code'], ['我觉得我喜欢使用 Zed', 'Zed'], ['My editor is dark because I like it', 'dark'], ['Please use Vim', 'Vim']]) {
  trackedBudgets.length = 0;
  const seen = new Set();
  const origP = engine.st.parseB1Structure, origT = engine.tok.tokenizeB1Capped, origB = engine.blockers.collectB1Blockers;
  engine.st.parseB1Structure = (a, b, budget) => { seen.add(budget); return origP(a, b, budget); };
  engine.tok.tokenizeB1Capped = (a, budget) => { seen.add(budget); return origT(a, budget); };
  engine.blockers.collectB1Blockers = (a, b, c, d, budget) => { seen.add(budget); return origB(a, b, c, d, budget); };
  engine.classifyB1Evidence(s, v, { profile: 'assertion' });
  engine.st.parseB1Structure = origP; engine.tok.tokenizeB1Capped = origT; engine.blockers.collectB1Blockers = origB;
  budgetChecks.push({ s, topBudgetCreatedCount: trackedBudgets.length, distinctBudgetRefsInSubcalls: seen.size, singleSharedBudget: trackedBudgets.length === 1 && seen.size === 1 && seen.has(trackedBudgets[0]) });
}
let maxStepsObservedInSample = 0;
for (let i = 0; i < 2000; i++) {
  trackedBudgets.length = 0;
  const tx = i % 2 === 0 ? `I use VS Code because ${pick(enWords)} ${pick(enWords)} and we prefer Vim when coding` : `我觉得我喜欢使用 ${pick(values)} 因为 ${pick(zhWords)} 和 ${pick(zhWords)}`;
  engine.classifyB1Evidence(tx, 'VS Code', { profile: 'assertion' });
  for (const b of trackedBudgets) maxStepsObservedInSample = Math.max(maxStepsObservedInSample, b.usedSteps());
}
const tinyB = cand.stepBudget.createStepBudget(40);
const exhausted = engine.classifyB1Evidence('I use VS Code because I like Vim and we use Zed', 'VS Code', { profile: 'assertion' }, undefined, tinyB);
const budgetExhaustionPass = exhausted.outcome === 'undecided' && exhausted.reason === 'SCOPE_OR_TOKEN_CAP' && exhausted.ruleId === 'b1-auth-v1:SCOPE_OR_TOKEN_CAP';

const boundaryCases = [
  ['', undefined], ['   ', undefined], ['x'.repeat(8192), 'x'], ['x'.repeat(8193), 'x'], ['I use VS Code', 'q'.repeat(8192)], ['I use VS Code', 'q'.repeat(8193)],
  [`I use ${'q'.repeat(9000)}`, 'q'.repeat(8193)], ['I use VS Code ' + Array.from({ length: 300 }, (_, i) => `w${i}`).join(' '), 'VS Code'],
  ['请记住以后都使用 Vim 编辑', 'Vim'], ['VS Code 是我的首选编辑器', 'VS Code'], ['The theme I recommend is dark', 'dark'],
];
for (const [s, v] of boundaryCases) {
  for (const ctx of [{ profile: 'assertion' }, { profile: 'skill' }, { quoteKind: 'summary', profile: 'assertion' }]) {
    const b = cb(baseEv.classifyB1Evidence, s, v, ctx), o = co(our.classifyB1Evidence, s, v, ctx);
    if (J(b) !== J(o)) bump('classifyB1Evidence', [s.slice(0, 50), v && v.length, ctx], b, o);
  }
}

const totalMismatchCount = Object.values(mismatches).reduce((a, b) => a + b, 0);
const report = {
  schemaVersion: 'u1-full-differential-verification-v1',
  N,
  durationMs: Date.now() - t0,
  mismatchCounts: mismatches,
  totalMismatchCount,
  samples,
  o1SeedGrammarAnchorObservedOnDirect: (() => { const d = our.classifyB1Evidence('I use VS Code', 'VS Code'); return { grammarVersion: d.grammarVersion, grammarHash: d.grammarHash, ruleId: d.ruleId }; })(),
  budgetSharingIdentityChecks: budgetChecks,
  allBudgetSharingIdentityPass: budgetChecks.every((c) => c.singleSharedBudget),
  budgetExhaustionFailClosed: { pass: budgetExhaustionPass, result: exhausted },
  maxStepsObservedInSample2000: maxStepsObservedInSample,
  pass: totalMismatchCount === 0 && budgetChecks.every((c) => c.singleSharedBudget) && budgetExhaustionPass,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/full-diff-60k.json', report);
console.log(JSON.stringify({ pass: report.pass, N, durationMs: report.durationMs, totalMismatchCount, mismatchCounts: mismatches, budgetSharing: report.allBudgetSharingIdentityPass, budgetExhaustion: budgetExhaustionPass, maxStepsObservedInSample2000: maxStepsObservedInSample, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
