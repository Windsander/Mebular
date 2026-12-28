// U1 semantic mutation testing on formal TS sources (mutated in isolated temp copies; transpiled probe).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { ROOT, baselineDecisionToN1Expected, loadBaselineAll, writeReport } from './u1-verify-lib.mjs';

const base = loadBaselineAll();
const rows = [
  ['I use VS Code', 'VS Code', { profile: 'assertion' }], ['We prefer Vim', 'Vim', { profile: 'assertion' }],
  ['My editor is dark', 'dark', { profile: 'assertion' }], ['My preference is dark', 'dark', { profile: 'assertion' }],
  ['The editor I recommend is dark', 'dark', { profile: 'assertion' }], ['The theme I use is dark', 'dark', { profile: 'assertion' }],
  ['我的编辑器是 VS Code', 'VS Code', { profile: 'assertion' }], ['VS Code 是我选的', 'VS Code', { profile: 'assertion' }],
  ['VS Code 是我的首选编辑器', 'VS Code', { profile: 'assertion' }], ['VS Code 是我的决定', 'VS Code', { profile: 'assertion' }],
  ['I think I use VS Code', 'VS Code', { profile: 'assertion' }], ['I think using VS Code is good', 'VS Code', { profile: 'assertion' }],
  ['我觉得我喜欢使用 VS Code', 'VS Code', { profile: 'assertion' }], ['Please use Vim', 'Vim', { profile: 'skill' }],
  ['I want you to use Vim', 'Vim', { profile: 'skill' }], ['Please always use Vim', 'Vim', { profile: 'skill' }],
  ['请记住以后使用 Vim 编辑', 'Vim', { profile: 'skill' }], ['请记住以后都使用 Vim 编辑', 'Vim', { profile: 'skill' }],
  ['I do not use VS Code', 'VS Code', { profile: 'assertion' }], ['I never use Vim', 'Vim', { profile: 'assertion' }],
  ['I might use Vim', 'Vim', { profile: 'assertion' }], ['I use VS Code and Vim', 'VS Code', { profile: 'assertion' }],
  ['I do not use VS Code and Vim', 'VS Code', { profile: 'assertion' }], ['John said I use VS Code', 'VS Code', { profile: 'assertion' }],
  ['John recommends Vim', 'Vim', { profile: 'assertion' }], ['John\'s editor is Vim', 'Vim', { profile: 'assertion' }],
  ['He uses Vim', 'Vim', { profile: 'assertion' }], ['张三说我喜欢使用 Vim', 'Vim', { profile: 'assertion' }],
  ['张三使用 Vim', 'Vim', { profile: 'assertion' }], ['我喜欢使用 VS Code，但是 Vim 也不错', 'VS Code', { profile: 'assertion' }],
  ['I might use Vim or use Zed', 'Vim', { profile: 'assertion' }], ['My editor or my choice is Vim', 'Vim', { profile: 'assertion' }],
  ['If I use Vim', 'Vim', { profile: 'assertion' }], ['Because I use Vim', 'Vim', { profile: 'assertion' }],
  ['I used to use Vim', 'Vim', { profile: 'assertion' }], ['I saw Vim today', 'Vim', { profile: 'assertion' }],
  ['Do you use Vim?', 'Vim', { profile: 'assertion' }], ['From now on use Vim', 'Vim', { profile: 'skill' }],
  ['Kindly remember to use Vim', 'Vim', { profile: 'skill' }], ['Use Vim', 'Vim', { profile: 'skill' }],
  ['I use https://example.com VS Code', 'VS Code', { profile: 'assertion' }], ['`I use Vim`', 'Vim', { profile: 'assertion' }],
  ['> I use Vim', 'Vim', { profile: 'assertion' }], ['```\ncode\n```', 'code', { profile: 'assertion' }],
  ['"I use Vim"', 'Vim', { profile: 'assertion' }], ['[I use Vim]', 'Vim', { profile: 'assertion' }],
  ['I use Vim (by John)', 'Vim', { profile: 'assertion' }], ['我使用 Vim', 'Vim', { profile: 'assertion' }],
  ['', undefined, { profile: 'assertion' }], ['   ', 'VS Code', { profile: 'assertion' }], ['x'.repeat(9000), 'VS Code', { profile: 'assertion' }],
  ['I use VS Code', 'q'.repeat(8193), { profile: 'assertion' }],
  ['I use VS Code', 'VS Code', { quoteKind: 'summary', profile: 'assertion' }], ['I use Vim', 'Vim', { quoteKind: 'summary', profile: 'assertion' }],
  ['I use VS Code', undefined, { profile: 'assertion' }], ['我的编辑器是 Vim', 'Vim', { profile: 'skill' }],
  ['I use Vim daily', 'Vim', { profile: 'assertion' }], ['I prefer Vim over Zed', 'Vim', { profile: 'assertion' }], ['I use Vim and Zed', 'Vim', { profile: 'assertion' }],
];
const vectors = rows.map(([text, value, ctx]) => ({
  text, value, ctx,
  decisionJson: JSON.stringify(baselineDecisionToN1Expected(base.ev.classifyB1Evidence(text, value, ctx))),
  directJson: JSON.stringify(base.ev.classifyB1Directness(text, value)),
}));
const tokenVectors = ['iPhone', 'MySQL', 'TheCode', 'VStheCode', '山Zed', '云Kiro', '妈妈', '和平精英', 'zedTool', 'xJohn', 'Go2Land', 'By1', 'O\u02bcBrien', 'don\'t', 'VS Code', 'dark', 'a-b', 'a\u200bb']
  .map((v) => ({ v, opaque: base.tok.isB1P2DbOpaqueAtomV3(v), valueBlocked: base.tok.b1ValueTextHasBlockedStructure(v) }));
const slotMatchVectors = [];
for (const slot of ['VS Code', 'Vim', 'VS Code today', 'dark', 'Vim and Zed', '选择', 'VS Code is', 'my dark']) {
  for (const v of ['VS Code', 'Vim', 'dark', undefined, '选择']) {
    for (const allow of [false, true]) {
      const expected = base.st.b1SlotMatchesValue(slot, v, allow);
      if (!expected && slotMatchVectors.length < 40) slotMatchVectors.push({ slot, value: v, allow, expected });
    }
  }
}
const golden = { source: '5f55d1d3 baseline outputs', vectors, tokenVectors, slotMatchVectors };

const PREFIX = 'packages/memory-runtime/src/sidecar';
const SOURCE_FILES = [
  `${PREFIX}/normalization.ts`,
  `${PREFIX}/evidence.ts`,
  `${PREFIX}/evidence/types.ts`, `${PREFIX}/evidence/grammar.ts`, `${PREFIX}/evidence/tokenizer.ts`,
  `${PREFIX}/evidence/structure.ts`, `${PREFIX}/evidence/blockers.ts`, `${PREFIX}/evidence/rules.ts`, `${PREFIX}/evidence/decision.ts`,
  ...fs.readdirSync(path.join(ROOT, PREFIX, 'evidence/lexicon')).filter((f) => f.endsWith('.ts')).sort().map((f) => `${PREFIX}/evidence/lexicon/${f}`),
];

const MUTANTS = [
  { id: 'MUT-01-disable-negation-schedule-site', file: `${PREFIX}/evidence/lexicon/lexicon-view.ts`, find: '  const surfaceSets = new Map<string, Set<string>>();', replace: "  mergedPolicy.schedules.blockerPhaseSentenceMain = (mergedPolicy.schedules.blockerPhaseSentenceMain || []).filter((x) => x !== 'blk.site.sent-negation');\n  const surfaceSets = new Map<string, Set<string>>();" },
  { id: 'MUT-02-reverse-blocker-priority', file: `${PREFIX}/evidence/lexicon/decision-core.ts`, find: '    for (const code of priorityList) {', replace: '    for (const code of [...priorityList].reverse()) {' },
  { id: 'MUT-03-skip-summary-only-injection', file: `${PREFIX}/evidence/lexicon/decision-core.ts`, find: '    if (summaryOnly) {\n      const injected', replace: '    if (false) {\n      const injected' },
  { id: 'MUT-04-disable-value-overlay', file: `${PREFIX}/evidence/lexicon/tokenizer-core.ts`, find: '  function markEvidenceValueOverlay(tokens: LexiconToken[], assertedValue: string | undefined, b?: StepBudget): void {', replace: '  function markEvidenceValueOverlay(tokens: LexiconToken[], assertedValue: string | undefined, b?: StepBudget): void {\n    return;' },
  { id: 'MUT-05-soft-fallback-reason-swapped', file: `${PREFIX}/evidence/lexicon/decision-core.ts`, find: "    return 'UNRECOGNIZED_STRUCTURE';", replace: "    return 'NO_POSITIVE_SUPPORT';" },
  { id: 'MUT-06-slot-matches-value-always-true', file: `${PREFIX}/evidence/lexicon/structure-core.ts`, find: '  function evidenceSlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean, b: StepBudget = localB()): boolean {', replace: '  function evidenceSlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean, b: StepBudget = localB()): boolean {\n    if (slot && slot.trim().length > 0) return true;' },
  { id: 'MUT-07-opaque-predicate-always-true', file: `${PREFIX}/evidence/lexicon/tokenizer-core.ts`, find: '  function isEvidenceP2DbOpaqueAtomV3(value: string, b?: StepBudget): boolean {', replace: '  function isEvidenceP2DbOpaqueAtomV3(value: string, b?: StepBudget): boolean {\n    return true;' },
  { id: 'MUT-08-budget-tick-never-increments-used', file: `${PREFIX}/evidence/lexicon/step-budget.ts`, find: '      used += n;', replace: '      used += 0;' },
  { id: 'MUT-09-step-budget-accepts-undefined-limit', file: `${PREFIX}/evidence/lexicon/step-budget.ts`, find: "  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) throw new Error('INVALID_STEP_BUDGET_LIMIT:' + String(maxSteps));", replace: '' },
  { id: 'MUT-10-policy-merge-overwrites-on-conflict', file: `${PREFIX}/evidence/lexicon/lexicon-view.ts`, find: '        throw new Error(`POLICY_KEY_CONFLICT:${domain}:${k}`);', replace: '        acc[k] = v; continue;' },
  { id: 'MUT-11-skip-canonical-pack-sort-before-view-merge', file: `${PREFIX}/evidence/lexicon/lexicon-view.ts`, find: '  const packs = [...inputPacks].sort(comparePackTuple);', replace: '  const packs = [...inputPacks];' },
  { id: 'MUT-12-allow-duplicate-entry-id-in-view', file: `${PREFIX}/evidence/lexicon/lexicon-view.ts`, find: '      if (entriesById.has(e.id)) throw new Error(`DUPLICATE_ENTRY_ID:${e.id}`);', replace: '' },
  { id: 'MUT-13-validator-ignore-o3-arg-slot-op', file: `${PREFIX}/evidence/lexicon/hard-limits.ts`, find: "          if (a && typeof a === 'object' && !Array.isArray(a) && typeof expOp === 'string' && a.op === expOp) {", replace: "          if (a && typeof a === 'object' && !Array.isArray(a)) {" },
  { id: 'MUT-14-allow-tampered-pack-hash', file: `${PREFIX}/evidence/lexicon/lexicon-view.ts`, find: '    if (computePackContentHash(pack) !== pack.contentHash) throw new Error(`PACK_HASH_MISMATCH:${pack.packId}`);', replace: '' },
  { id: 'MUT-15-non-seed-grammar-version-collapsed-to-seed', file: `${PREFIX}/evidence/lexicon/lexicon-view.ts`, find: '    decisionGrammarVersion: isSeed ? compat.grammarVersion : NON_SEED_GRAMMAR_VERSION,', replace: '    decisionGrammarVersion: compat.grammarVersion,' },
];

const workBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mebular-u1-mutants-'));
const goldenPath = path.join(workBase, 'mutation-golden.json');
fs.writeFileSync(goldenPath, JSON.stringify(golden, null, 2) + '\n', 'utf8');
const probePath = path.join(ROOT, 'scripts/evidence/u1-mutation-probe.mjs');

function copySourceTree(destDir) {
  for (const rel of SOURCE_FILES) {
    const dest = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dest);
  }
}
function runProbe(dir) {
  return spawnSync(process.execPath, [probePath, dir, goldenPath], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  });
}

const cleanDir = path.join(workBase, 'clean-control');
copySourceTree(cleanDir);
const cleanProbe = runProbe(cleanDir);
const cleanControl = {
  exitCode: cleanProbe.status,
  signal: cleanProbe.signal,
  stdout: (cleanProbe.stdout || '').trim(),
  pass: cleanProbe.status === 0 && (cleanProbe.stdout || '').trim().endsWith('SURVIVED'),
};

const results = [];
let harnessErrorCount = 0;
for (const mutant of MUTANTS) {
  const dir = path.join(workBase, mutant.id);
  copySourceTree(dir);
  const targetFile = path.join(dir, mutant.file);
  const original = fs.readFileSync(targetFile, 'utf8');
  if (!original.includes(mutant.find)) throw new Error(`mutation target not found: ${mutant.id} in ${mutant.file}`);
  const mutated = original.replace(mutant.find, mutant.replace);
  if (mutated === original) throw new Error(`mutation did not change source: ${mutant.id}`);
  fs.writeFileSync(targetFile, mutated, 'utf8');
  const t0 = Date.now();
  const probe = runProbe(dir);
  const durationMs = Date.now() - t0;
  const lines = (probe.stdout || '').trim().split('\n');
  const last = lines[lines.length - 1] || '';
  const killed = probe.status === 1 && last.startsWith('KILLED_BY:');
  const harnessError = !killed && (probe.status !== 1 || probe.signal !== null || !last.startsWith('KILLED_BY:'));
  if (harnessError) harnessErrorCount += 1;
  results.push({
    id: mutant.id,
    file: mutant.file,
    description: mutant.find.length > 0 ? mutant.id.split('-').slice(1).join('-') : mutant.id,
    killed,
    harnessError,
    probeExitStatus: probe.status,
    probeSignal: probe.signal,
    durationMs,
    reason: last.slice(0, 300),
  });
}
const killedMutants = results.filter((r) => r.killed).length;
const report = {
  schemaVersion: 'u1-semantic-mutation-kill-report-v1',
  cleanControl,
  harnessErrorCount,
  totalMutants: results.length,
  killedMutants,
  survivedMutants: results.length - killedMutants,
  killRatePermille: Math.round((killedMutants / results.length) * 1000),
  goldenVectorCount: vectors.length,
  tokenVectorCount: tokenVectors.length,
  mutants: results,
  pass: cleanControl.pass && harnessErrorCount === 0 && killedMutants === results.length,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/mutation-kill-report.json', report);
console.log(JSON.stringify({ pass: report.pass, cleanControl: cleanControl.pass, killed: killedMutants, total: results.length, harnessErrorCount, report: path.relative(ROOT, out) }, null, 2));
try { fs.rmSync(workBase, { recursive: true, force: true }); } catch {}
process.exit(report.pass ? 0 : 1);
