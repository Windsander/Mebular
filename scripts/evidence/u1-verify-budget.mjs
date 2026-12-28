// U1 budget boundary / single shared budget / exhaustion fail-closed verification.
import path from 'node:path';
import { ROOT, loadBaselineAll, loadCandidateAll, n1DecisionToBaselineEquiv, writeReport } from './u1-verify-lib.mjs';

const base = loadBaselineAll();
const cand = await loadCandidateAll();
const { createStepBudget, currentStepBudget } = cand.stepBudget;
const checks = [];
const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });

const tracked = [];
const engine = cand.lexiconIndex.createPackDrivenEngine(cand.seedPacks.SEED_PACKS, {
  normalizeB1: cand.norm.normalizeB1,
  registry: cand.seedPacks.SEED_REGISTRY,
  onBudgetCreated: (b) => tracked.push(b),
});

// 1. createStepBudget guard.
for (const [label, value] of [['undefined', undefined], ['zero', 0], ['negative', -1], ['fraction', 1.5], ['nan', NaN], ['infinity', Infinity]]) {
  let threw = false; let code = '';
  try { createStepBudget(value); } catch (e) { threw = true; code = String(e?.message ?? e); }
  check(`createStepBudget-rejects-${label}`, threw && code.includes('INVALID_STEP_BUDGET_LIMIT'), code);
}

// 2. Single shared budget instance per top-level classify and stack emptied after call.
const sharedVectors = [
  ['I use VS Code', 'VS Code'],
  ['我觉得我喜欢使用 Zed', 'Zed'],
  ['My editor is dark because I like it', 'dark'],
  ['Please use Vim', 'Vim'],
];
let allShared = true;
const sharedDetails = [];
for (const [s, v] of sharedVectors) {
  tracked.length = 0;
  const seen = new Set();
  const origParse = engine.st.parseEvidenceStructure;
  const origTok = engine.tok.tokenizeEvidenceCapped;
  const origBlk = engine.blockers.collectEvidenceBlockers;
  engine.st.parseEvidenceStructure = (a, b, budget) => { seen.add(budget); return origParse(a, b, budget); };
  engine.tok.tokenizeEvidenceCapped = (a, budget) => { seen.add(budget); return origTok(a, budget); };
  engine.blockers.collectEvidenceBlockers = (a, b, c, d, budget) => { seen.add(budget); return origBlk(a, b, c, d, budget); };
  try {
    engine.classifyEvidence(s, v, { profile: 'assertion' });
  } finally {
    engine.st.parseEvidenceStructure = origParse;
    engine.tok.tokenizeEvidenceCapped = origTok;
    engine.blockers.collectEvidenceBlockers = origBlk;
  }
  const ok = tracked.length === 1 && seen.size === 1 && seen.has(tracked[0]) && currentStepBudget() === null;
  allShared = allShared && ok;
  sharedDetails.push({ s, topBudgetCreatedCount: tracked.length, distinctSubcallBudgets: seen.size, stackEmpty: currentStepBudget() === null, ok });
}
check('single-shared-budget-per-classify', allShared, sharedDetails);

// 3. 16 consecutive calls -> exactly 16 budgets, stack empty after each.
tracked.length = 0;
let stackEmptyAll = true;
for (let i = 0; i < 16; i++) {
  const r = engine.classifyEvidence('I use VS Code', 'VS Code', { profile: 'assertion' });
  if (r.outcome !== 'direct') stackEmptyAll = false;
  if (currentStepBudget() !== null) stackEmptyAll = false;
}
check('sixteen-top-level-calls-create-sixteen-budgets', tracked.length === 16 && stackEmptyAll, { created: tracked.length, stackEmptyAll });

// 4. Exhaustion via injected tiny budget -> fail-closed SCOPE_OR_TOKEN_CAP.
const exhaustionResults = [];
let exhaustionPass = true;
for (const steps of [25, 40, 50]) {
  const tiny = createStepBudget(steps);
  const r = engine.classifyEvidence('I use VS Code because I like Vim and we use Zed', 'VS Code', { profile: 'assertion' }, undefined, tiny);
  const ok = r.outcome === 'undecided' && r.reason === 'SCOPE_OR_TOKEN_CAP' && r.ruleId === 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP'
    && r.blockers.length === 0 && r.supports.length === 0 && r.scope.capped === true && r.scope.truncated === true;
  exhaustionPass = exhaustionPass && ok;
  exhaustionResults.push({ steps, ok, outcome: r.outcome, reason: r.reason, ruleId: r.ruleId });
}
check('injected-budget-exhaustion-fail-closed', exhaustionPass, exhaustionResults);

// 5. options.maxDecisionSharedSteps validation + cap truncation + init with tiny request budget.
let invalidRejected = true;
const invalidDetails = [];
for (const bad of [0, -1, 1.5, NaN]) {
  let threw = false; let msg = '';
  try {
    cand.lexiconIndex.createPackDrivenEngine(cand.seedPacks.SEED_PACKS, {
      normalizeB1: cand.norm.normalizeB1, registry: cand.seedPacks.SEED_REGISTRY, maxDecisionSharedSteps: bad,
    });
  } catch (e) { threw = true; msg = String(e?.message ?? e); }
  const ok = threw && msg.includes('INVALID_STEP_BUDGET_LIMIT');
  invalidRejected = invalidRejected && ok;
  invalidDetails.push({ bad: String(bad), ok, msg });
}
check('maxDecisionSharedSteps-invalid-rejected', invalidRejected, invalidDetails);
const cappedEngine = cand.lexiconIndex.createPackDrivenEngine(cand.seedPacks.SEED_PACKS, {
  normalizeB1: cand.norm.normalizeB1, registry: cand.seedPacks.SEED_REGISTRY, maxDecisionSharedSteps: 20_000_000,
});
check('maxDecisionSharedSteps-clamped-8m', cappedEngine.view.maxDecisionSharedSteps === 8_000_000, cappedEngine.view.maxDecisionSharedSteps);
const tinyEngine = cand.lexiconIndex.createPackDrivenEngine(cand.seedPacks.SEED_PACKS, {
  normalizeB1: cand.norm.normalizeB1, registry: cand.seedPacks.SEED_REGISTRY, maxDecisionSharedSteps: 10,
});
const tinyEngineResult = tinyEngine.classifyEvidence('I use VS Code', 'VS Code', { profile: 'assertion' });
check('tiny-engine-init-succeeds-and-classify-fails-closed',
  tinyEngineResult.outcome === 'undecided' && tinyEngineResult.reason === 'SCOPE_OR_TOKEN_CAP'
    && tinyEngineResult.ruleId === 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP', tinyEngineResult);

// 6. Deterministic boundary matrix: baseline vs candidate byte equality.
const boundaryCases = [
  ['', undefined], ['   ', undefined], ['x'.repeat(8192), 'x'], ['x'.repeat(8193), 'x'],
  ['I use VS Code', 'q'.repeat(8192)], ['I use VS Code', 'q'.repeat(8193)],
  [`I use ${'q'.repeat(9000)}`, 'q'.repeat(8193)],
  ['I use VS Code ' + Array.from({ length: 300 }, (_, i) => `w${i}`).join(' '), 'VS Code'],
  ['I use Zed ' + Array.from({ length: 255 }, (_, i) => `w${i}`).join(' '), 'Zed'],
  ['I use Zed ' + Array.from({ length: 256 }, (_, i) => `w${i}`).join(' '), 'Zed'],
  ['请记住以后都使用 Vim 编辑', 'Vim'], ['VS Code 是我的首选编辑器', 'VS Code'],
  ['The theme I recommend is dark', 'dark'], ['I use Zed', ''],
  ['((' .repeat(10) + 'I use Zed' + '))'.repeat(10), 'Zed'],
  ['I use Zed' + ' and Zed'.repeat(80), 'Zed'],
];
for (const sep of ['，', ';', '；', '\n']) boundaryCases.push([Array.from({ length: 26 }, (_, i) => `w${i}`).join(sep), 'w0']);
for (const qk of ['summary', 'quote']) {
  boundaryCases.push(['I use VS Code', 'VS Code', { quoteKind: qk, chunk: { text: 'prefix ' + 'a'.repeat(3000) + ' I use VS Code suffix' }, meta: { spanStart: 3007, spanEnd: 3020 } }]);
}
const boundaryDiffs = [];
let boundaryN = 0;
const J = JSON.stringify;
const compare = (s, v, ctx) => {
  boundaryN += 1;
  let b; let o;
  try { b = { ok: base.ev.classifyB1Evidence(s, v, ctx) }; } catch (e) { b = { err: String(e?.message ?? e) }; }
  try { o = { ok: n1DecisionToBaselineEquiv(cand.ev.classifyEvidence(s, v, ctx)) }; } catch (e) { o = { err: String(e?.message ?? e) }; }
  if (J(b) !== J(o)) boundaryDiffs.push({ s: s.slice(0, 60), v: v && v.length, ctx, base: b, candidate: o });
};
for (const [s, v] of boundaryCases) {
  for (const ctx of [{ profile: 'assertion' }, { profile: 'skill' }, { quoteKind: 'summary', profile: 'assertion' }, undefined]) {
    compare(s, v, ctx);
  }
}
check('baseline-boundary-matrix-0-diff', boundaryDiffs.length === 0, { boundaryN, boundaryDiffCount: boundaryDiffs.length });

const pass = checks.every((c) => c.pass);
const report = {
  schemaVersion: 'u1-budget-boundary-verification-v1',
  pass,
  engineViewMaxDecisionSharedSteps: engine.view.maxDecisionSharedSteps,
  hardLimitMaxDecisionSharedSteps: cand.hardLimits.HARD_LIMITS.maxDecisionSharedSteps,
  checks,
  boundaryN,
  boundaryDiffCount: boundaryDiffs.length,
  boundaryDiffs: boundaryDiffs.slice(0, 10),
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/budget-boundary-verification.json', report);
console.log(JSON.stringify({ pass, checks: checks.map((c) => ({ id: c.id, pass: c.pass })), boundaryN, boundaryDiffCount: boundaryDiffs.length, report: path.relative(ROOT, out) }, null, 2));
process.exit(pass ? 0 : 1);
