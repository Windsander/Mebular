// Mutation probe: loads candidate TS source from a mutant root via ts.transpileModule recursive loader.
// Exit 0 SURVIVED; exit 1 KILLED_BY:<assertion>; exit 2 PROBE_CRASH (never counted as kill).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT } from './u1-verify-lib.mjs';

class ProbeAssertion extends Error {
  constructor(id) { super(id); this.name = 'ProbeAssertion'; this.isProbeAssertion = true; }
}
const fail = (id) => { throw new ProbeAssertion(id); };

try {
  const mutRoot = path.resolve(process.argv[2]);
  const goldenPath = path.resolve(process.argv[3]);
  const require = createRequire(path.join(ROOT, 'package.json'));
  const ts = require('typescript');
  const cache = new Map();
  const loadModule = (repoRelPath) => {
    if (cache.has(repoRelPath)) return cache.get(repoRelPath).exports;
    const filePath = path.join(mutRoot, repoRelPath);
    const src = fs.readFileSync(filePath, 'utf8');
    const js = ts.transpileModule(src, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText;
    const moduleObject = { exports: {} };
    cache.set(repoRelPath, moduleObject);
    const customRequire = (id) => {
      if (id === 'node:crypto') return crypto;
      if (id.startsWith('.')) {
        let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(repoRelPath), id));
        if (resolved.endsWith('.js')) resolved = resolved.slice(0, -3) + '.ts';
        return loadModule(resolved);
      }
      throw new Error('unexpected require in mutant probe: ' + id);
    };
    new Function('require', 'module', 'exports', js)(customRequire, moduleObject, moduleObject.exports);
    return moduleObject.exports;
  };

  const sidecar = 'packages/memory-runtime/src/sidecar';
  const ev = loadModule(`${sidecar}/evidence.ts`);
  const norm = loadModule(`${sidecar}/normalization.ts`);
  const seed = loadModule(`${sidecar}/evidence/lexicon/seed-packs.ts`);
  const lexiconIndex = loadModule(`${sidecar}/evidence/lexicon/index.ts`);
  const lexiconView = loadModule(`${sidecar}/evidence/lexicon/lexicon-view.ts`);
  const hardLimits = loadModule(`${sidecar}/evidence/lexicon/hard-limits.ts`);
  const stepBudget = loadModule(`${sidecar}/evidence/lexicon/step-budget.ts`);

  const packs = JSON.parse(JSON.stringify(seed.SEED_PACKS));
  const registry = seed.SEED_REGISTRY;
  const engine = lexiconIndex.createPackDrivenEngine(packs, { normalizeB1: norm.normalizeB1, registry });

  const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
  for (const row of golden.vectors) {
    const r = ev.classifyEvidence(row.text, row.value, row.ctx);
    if (JSON.stringify(r) !== row.decisionJson) fail('golden-classify-mismatch:' + row.text.slice(0, 40));
    const re = engine.classifyEvidence(row.text, row.value, row.ctx);
    if (JSON.stringify(re) !== row.decisionJson) fail('golden-engine-classify-mismatch:' + row.text.slice(0, 40));
    const d = ev.classifyEvidenceDirectness(row.text, row.value);
    if (JSON.stringify(d) !== row.directJson) fail('golden-direct-mismatch:' + row.text.slice(0, 40));
    const de = engine.classifyEvidenceDirectness(row.text, row.value);
    if (JSON.stringify(de) !== row.directJson) fail('golden-engine-direct-mismatch:' + row.text.slice(0, 40));
  }
  for (const row of golden.tokenVectors) {
    const tok = loadModule(`${sidecar}/evidence/tokenizer.ts`);
    const p = tok.isEvidenceP2DbOpaqueAtomV3(row.v);
    if (p !== row.opaque) fail('golden-opaque-mismatch:' + row.v);
    const vb = tok.evidenceValueTextHasBlockedStructure(row.v);
    if (vb !== row.valueBlocked) fail('golden-valueblocked-mismatch:' + row.v);
  }
  const st = loadModule(`${sidecar}/evidence/structure.ts`);
  for (const row of golden.slotMatchVectors || []) {
    const got = st.evidenceSlotMatchesValue(row.slot, row.value, row.allow);
    if (got !== row.expected) fail('golden-slot-mismatch:' + row.slot + ':' + String(row.value));
  }

  const mustThrowMatching = (fn, label, expectedSubstr) => {
    let thrown = null;
    try { fn(); } catch (e) { thrown = e; }
    if (!thrown) fail('expected-throw-did-not-throw:' + label);
    if (thrown instanceof TypeError || thrown instanceof ReferenceError || thrown instanceof SyntaxError) {
      throw new Error(`unexpected ${thrown.name} in mustThrow(${label}): ${thrown.message}`);
    }
    const msg = String(thrown.message || thrown);
    if (expectedSubstr && !msg.includes(expectedSubstr)) {
      throw new Error(`wrong error message in mustThrow(${label}): expected substring '${expectedSubstr}', got '${msg}'`);
    }
  };
  mustThrowMatching(() => stepBudget.createStepBudget(undefined), 'budget-undefined', 'INVALID_STEP_BUDGET_LIMIT');
  mustThrowMatching(() => stepBudget.createStepBudget(0), 'budget-zero', 'INVALID_STEP_BUDGET_LIMIT');

  const tiny = stepBudget.createStepBudget(25);
  const exhausted = engine.classifyEvidence('I use VS Code because I like Vim and we use Zed', 'VS Code', { profile: 'assertion' }, undefined, tiny);
  if (exhausted.outcome !== 'undecided' || exhausted.reason !== 'SCOPE_OR_TOKEN_CAP') fail('budget-exhaustion-not-fail-closed');

  const mkConflict = (id, val) => {
    const base = JSON.parse(JSON.stringify(packs[0].entries.find((e) => e.kind === 'policy-binding')));
    base.id = id;
    base.policySpec = { blockerPriority: [], legacyRuleByBlocker: {}, categoryLists: {}, numericParams: { zzConflictK: val } };
    return base;
  };
  const aP = { ...JSON.parse(JSON.stringify(packs[0])), packId: 'mut-probe-a', entries: [mkConflict('pol.mut.a', 1)] };
  const bP = { ...JSON.parse(JSON.stringify(packs[0])), packId: 'mut-probe-b', entries: [mkConflict('pol.mut.b', 2)] };
  aP.contentHash = lexiconView.computePackContentHash(aP); bP.contentHash = lexiconView.computePackContentHash(bP);
  mustThrowMatching(() => lexiconView.buildLexiconView([aP, bP]), 'policy-merge-must-conflict', 'POLICY_KEY_CONFLICT');

  const e0 = JSON.parse(JSON.stringify(packs[0].entries[0]));
  const dupA = { ...JSON.parse(JSON.stringify(packs[0])), packId: 'dup-a', entries: [JSON.parse(JSON.stringify(e0))] };
  const dupB = { ...JSON.parse(JSON.stringify(packs[0])), packId: 'dup-b', entries: [JSON.parse(JSON.stringify(e0))] };
  dupA.contentHash = lexiconView.computePackContentHash(dupA); dupB.contentHash = lexiconView.computePackContentHash(dupB);
  mustThrowMatching(() => lexiconView.buildLexiconView([dupA, dupB]), 'duplicate-id-must-throw', 'DUPLICATE_ENTRY_ID');

  const v1 = lexiconView.buildLexiconView(packs), v2 = lexiconView.buildLexiconView([packs[2], packs[0], packs[1]]);
  if (JSON.stringify(v1.packs.map((p) => p.packId)) !== JSON.stringify(v2.packs.map((p) => p.packId))) fail('view-pack-order-not-canonical');

  // O-3 slot op mismatch must be flagged by shared checker (MUT-13).
  const wrongSlotAst = {
    op: 'builtin-predicate',
    args: [
      { op: 'ref-set', ref: 'set.en.first-person-subject-i-we' },
      { op: 'ref-set', ref: 'set.en.first-person-subject-i-we' },
      { op: 'ref-category', ref: 'enAssertVerbs' },
      { op: 'ref-category', ref: 'enAssertVerbs' },
      { op: 'ref-category', ref: 'enReportVerbs' },
      { op: 'ref-category', ref: 'enReportVerbs' },
      { op: 'ref-char-class', ref: 'cc.punct.trim-edge' },
    ],
    params: { builtinId: 'evidence.pos.s1-en', ints: [1] },
  };
  const wrongSlotErrors = hardLimits.collectAstAdmissionErrors(wrongSlotAst, 'positive-template');
  if (wrongSlotErrors.length === 0) fail('o3-wrong-slot-requiredOp-not-detected');

  // Pack tamper rejection (MUT-14).
  const tampered = JSON.parse(JSON.stringify(packs[0]));
  tampered.packVersion = '9.9.9';
  mustThrowMatching(() => lexiconView.buildLexiconView([tampered]), 'pack-hash-tamper-must-throw', 'PACK_HASH_MISMATCH');

  // Non-seed O-1 metadata (MUT-15).
  const extra = JSON.parse(JSON.stringify(packs[0]));
  extra.packId = 'zz-mut-extra';
  extra.entries = [];
  extra.contentHash = lexiconView.computePackContentHash(extra);
  const nonSeedView = lexiconView.buildLexiconView([...packs, extra]);
  if (nonSeedView.isSeed !== false || nonSeedView.decisionGrammarVersion !== 'evidence-lexicon-v4'
    || nonSeedView.decisionGrammarHash !== nonSeedView.activeCompositionHash) fail('non-seed-o1-grammar-metadata-wrong');

  // Public adapter helpers must exist and behave pack-driven (structure pushB1Span + blocker helper).
  const spans = [];
  st.pushEvidenceSpan(spans, '  hi  ', 0, 6);
  if (spans.length !== 1 || spans[0].text !== 'hi') fail('pushEvidenceSpan-helper-wrong');
  if (engine.blockers.sentenceHasEvidenceUnsupportedContent(st.parseEvidenceStructure('hello', undefined)[0]) !== false) fail('blocker-helper-wrong');

  process.stdout.write('SURVIVED\n');
  process.exit(0);
} catch (error) {
  if (error instanceof ProbeAssertion || error?.isProbeAssertion) {
    process.stdout.write('KILLED_BY:' + error.message + '\n');
    process.exit(1);
  }
  process.stdout.write('PROBE_CRASH:' + String(error?.stack || error) + '\n');
  process.exit(2);
}
