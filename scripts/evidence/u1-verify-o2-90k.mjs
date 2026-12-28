// U1 O-1/O-2 90,000-vector verification (clean cache, formal dist vs 5f55d1d3 baseline).
import path from 'node:path';
import { createRefP2Db } from './test-ref-p2db.mjs';
import { ROOT, loadBaselineAll, loadCandidateAll, mulberry32, sha256Text as sha, writeReport } from './u1-verify-lib.mjs';

const base = loadBaselineAll();
const cand = await loadCandidateAll();
const evBase = base.ev, rpBase = base.rp, tokBase = base.tok, gramBase = base.gram;
const evCand = cand.ev, rpCand = cand.rp, tokCand = cand.tok;

const seedProbe = evCand.classifyEvidence('I use VS Code', 'VS Code');
const seedAnchorPass = seedProbe.grammarVersion === 'evidence-grammar-v4'
  && seedProbe.grammarHash === '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'
  && seedProbe.ruleId.startsWith('evidence-auth-v1:');

const ref = createRefP2Db(gramBase.B1_EVIDENCE_GRAMMAR_V1.lists, tokBase.tokenizeB1Capped);
const refP = (v) => ref.refIsP2DbOpaqueAtomV3(v);

function makeEvalRole(ev, rp) {
  let cid = 0;
  const computeSourceChunkId = ev.computeEvidenceSourceChunkId ?? ev.computeB1SourceChunkId;
  const evaluateCandidate = rp.evaluateEvidenceCandidate ?? rp.evaluateB1Candidate;
  return function evalRole(kind, text, value, quote = text) {
    cid += 1;
    const contentHash = sha(text);
    const messageId = `m_p2db_v3_${cid}`;
    const sourceChunkId = computeSourceChunkId({ agentId: 'opencode', threadId: 'th_p2db_v3', messageId, role: 'user', chunkIndex: 0, contentHash });
    const c = { sourceChunkId, messageId, role: 'user', chunkIndex: 0, contentHash, text, at: 200, atValid: true, threadId: 'th_p2db_v3', agentId: 'opencode', transcriptVisibleChars: text.length, transcriptTruncated: false };
    const content = kind === 'skill' ? { name: value, description: 'use ' + value, category: 'editor' }
      : kind === 'fact' ? { subject: 'user', predicate: 'editor', object: value }
        : { entity: 'user', preferenceType: 'editor', value };
    return evaluateCandidate({
      kind, content, rawEvidence: [{ sourceChunkId, messageId, role: 'user', quote, quoteKind: 'quote' }],
      chunks: [c], agentId: 'opencode', threadId: 'th_p2db_v3', extractor: 'heuristic', modelExtractor: null, receivedAt: 1000, runtimeUnicodeSupported: true,
    });
  };
}

const rnd = mulberry32(0x20261223);
const allEntries = Object.values(gramBase.B1_EVIDENCE_GRAMMAR_V1.lists).flat();
const cuePool = allEntries.filter((e) => !/\s/.test(e));
const asciiWords = ['and', 'the', 'a', 'an', 'by', 'to', 'not', 'can', 'may', 'of', 'for', 'is', 'i', 'my', 'you', 'we', 'use', 'because', 'or', 'if', 'no', 'longer', 'in', 'on'];
const bases = ['John', 'Land', 'Code', 'Go', 'Phone', 'Pad', 'x', 'X', 'Q', 'z', 'Z', 'ab', 'xy', 'S', 'T', 'VS', 'Canvas', 'Dark', 'MySQL', 'YouTube'];
const joiners = ['\u200b', '\u2060', '\u200d', '\u00ad', '-', '_', "'", '.', '\u0301', ' ', '’', '\u02bc', '·'];
const cjkPool = ['妈', '妈', '喜', '欢', '和', '平', '精', '英', '名', '称', '因', '为', '张', '三', '深', '色', '使', '用', '不', '好'];
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const corpus = new Set();
for (const e of allEntries) {
  if (/\s/.test(e)) {
    for (const j of ['', '-', '\u200b', ' ']) corpus.add(e.replace(/\s+/g, j));
    continue;
  }
  corpus.add('妈' + e); corpus.add(e + '妈'); corpus.add('妈' + e + '妈');
  for (const j of ['\u200b', '-', '_', ' ', '']) { corpus.add(e + j + 'John'); corpus.add('the' + j + e); }
}
const TARGET_UNIQUE = 90000;
const mixPreSingle = ['山', '川', '云', '石', '林', '风', '雪', '星', '海', '青', '岚', '岳', '松', '竹'];
const mixPreDouble = ['山川', '云山', '青石', '风雪'];
const mixLatinTails = ['Zed', 'Kiro', 'Vega', 'Qingdao', 'MyTool', 'ZedPro', 'VSCode', 'XY', 'iPhone', 'iPad', 'The', 'By', 'May', 'X', 'zedTool', 'xJohn', 'Qingdao2'];
const preSeedMixed = [];
for (const p of [...mixPreSingle, ...mixPreDouble]) {
  for (const t of mixLatinTails) { const v = p + t; preSeedMixed.push(v); corpus.add(v); }
}
const preSeedMixedPredTrue = preSeedMixed.filter((v) => refP(v)).length;
const randAlpha = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
for (let i = 0; corpus.size < TARGET_UNIQUE; i++) {
  const m = i % 12;
  let s = '';
  if (m === 0) { const chars = 'abcdefgxyzAEIOUXZY01927'; const len = 1 + Math.floor(rnd() * 14); for (let j = 0; j < len; j++) s += chars[Math.floor(rnd() * chars.length)]; }
  else if (m === 1) s = pick(asciiWords) + pick(bases);
  else if (m === 2) s = pick(bases) + pick(asciiWords);
  else if (m === 3) s = pick(asciiWords) + pick(joiners) + pick(asciiWords);
  else if (m === 4) s = pick(bases) + pick(joiners) + pick(bases);
  else if (m === 5) { const b = pick(bases); const pos = 1 + Math.floor(rnd() * b.length); s = b.slice(0, pos) + String(Math.floor(rnd() * 10)) + b.slice(pos) + pick(['', 'Land', 'and', 'By', 'John']); }
  else if (m === 6) { const len = 2 + Math.floor(rnd() * 3); for (let j = 0; j < len; j++) s += pick(cjkPool); }
  else if (m === 7) { const cue = pick(cuePool); s = pick(bases) + pick(joiners) + cue + pick(joiners) + pick(bases); }
  else if (m === 8) s = pick([`${pick(bases)} ${pick(bases)}`, `${pick(asciiWords)} ${pick(bases)}`, `The ${pick(bases)} ${pick(bases)}`, `${pick(bases)}/${pick(bases)}`, `😀-${Math.floor(rnd() * 9999)}`]);
  else if (m === 10) { const raw = (pick(asciiWords) + pick(bases)).split(''); s = raw.map((ch) => (rnd() < 0.4 ? ch.toUpperCase() : ch.toLowerCase())).join(''); }
  else { const len = 4 + Math.floor(rnd() * 14); for (let j = 0; j < len; j++) s += randAlpha[Math.floor(rnd() * randAlpha.length)]; if (m % 2 === 1 && rnd() < 0.5) s = pick(asciiWords) + s; }
  corpus.add(s);
}
const corpusArr = [...corpus];
const corpusSha256 = sha(corpusArr.join('\u0000'));

function reductionOriginFromMetas(sub) {
  const groups = [];
  for (let k = 0; k < sub.length; k++) {
    if (k === 0 || sub[k].spaceBefore || sub[k].token.start !== sub[k - 1].token.end) groups.push([k, k + 1]);
    else groups[groups.length - 1][1] = k + 1;
  }
  const hasAtom = sub.some((m) => m.atom);
  const hasSym = sub.some((m) => m.symbolPlain && !m.invisJoiner);
  const hasSlash = sub.some((m) => m.isSlash);
  if (!hasAtom) return { origin: 'V-SYM', dom: false };
  if (hasSym) return { origin: 'V-TAG', dom: false };
  if (hasSlash) return { origin: 'V-PATH', dom: false };
  if (groups.length === 1) return { origin: 'V-WORD-1-PREDICATE', dom: true };
  return { origin: 'V-WORD-MULTI-SHAPE', dom: false };
}

function runSuite(ev, rp, tok) {
  const evalRole = makeEvalRole(ev, rp);
  const isOpaqueAtom = tok.isEvidenceP2DbOpaqueAtomV3 ?? tok.isB1P2DbOpaqueAtomV3;
  const valueBlocked = tok.evidenceValueTextHasBlockedStructure ?? tok.b1ValueTextHasBlockedStructure;
  const tokenizeCapped = tok.tokenizeEvidenceCapped ?? tok.tokenizeB1Capped;
  const classifyEvidenceFn = ev.classifyEvidence ?? ev.classifyB1Evidence;
  const classifyDirectnessFn = ev.classifyEvidenceDirectness ?? ev.classifyB1Directness;
  const counters = {
    corpusSize: corpus.size, domCount: 0, cleanDomCount: 0, predTrueCount: 0, roleCheckedPredTrue: 0,
    predRefDiff: 0, prodPredGuardDiffDom: 0, prodPredS1DiffDom: 0, cleanDomPredGuardS1Diff: 0, nonDomPredTrue: 0,
    guardRefGuardDiff: 0, predTrueNotDirect: 0, predTrueLegacyFalse: 0, predTrueCvmqFalse: 0, predTrueRoleFail: 0,
    guardPassWithoutOrigin: 0, originPredicateVsPassDiff: 0,
    guardBlockedCount: 0, guardBlockedCheckedClassify: 0, guardBlockedLaunderedDirect: 0, guardBlockedLegacyTrusted: 0,
  };
  const predOutcomes = new Array(corpusArr.length);
  let idx = 0;
  for (const v of corpusArr) {
    const i = idx++;
    const prodP = isOpaqueAtom(v), guardB = valueBlocked(v);
    predOutcomes[i] = prodP;
    const tk = v.length > 8192 ? { tokens: [], capped: false } : tokenizeCapped(v);
    const validTok = v.trim().length > 0 && v.length <= 8192 && !tk.capped && tk.tokens.length > 0;
    const metas = validTok ? ref.refMetasOf(tk.tokens) : [];
    const info = validTok ? reductionOriginFromMetas(metas) : { origin: null, dom: false };
    const refPVal = info.origin === 'V-WORD-1-PREDICATE' ? ref.refGroupG(metas) : false;
    const refGB = !validTok ? true : !ref.refMetasAllowed(metas);
    if (refPVal !== prodP) counters.predRefDiff++;
    if (guardB !== refGB) counters.guardRefGuardDiff++;
    const origin = info.origin, guardPass = !guardB;
    if (guardPass && origin === null) counters.guardPassWithoutOrigin++;
    if (origin === 'V-WORD-1-PREDICATE' && guardPass !== refPVal) counters.originPredicateVsPassDiff++;
    const dom = info.dom;
    if (dom) {
      counters.domCount++;
      const s1d = classifyEvidenceFn(`I use ${v}`, v).outcome === 'direct';
      if (prodP !== guardPass) counters.prodPredGuardDiffDom++;
      if (prodP !== s1d) counters.prodPredS1DiffDom++;
      if (/^[\p{L}\p{Nd}]+$/u.test(v) && !/[\p{M}\p{Cf}\uFE0E\uFE0F]/u.test(v)) {
        counters.cleanDomCount++;
        if (!(prodP === guardPass && prodP === s1d)) counters.cleanDomPredGuardS1Diff++;
      }
    } else if (prodP) counters.nonDomPredTrue++;
    if (prodP) {
      counters.predTrueCount++;
      const t = `I use ${v}`;
      if (classifyEvidenceFn(t, v).outcome !== 'direct') counters.predTrueNotDirect++;
      if (!classifyDirectnessFn(t, v).trusted) counters.predTrueLegacyFalse++;
      if (!ev.candidateValueMatchesQuote('preference', { value: v }, t)) counters.predTrueCvmqFalse++;
      if ((i + 1) % 3 === 0) {
        counters.roleCheckedPredTrue++;
        const r = evalRole('preference', t, v);
        if (!r.ok || r.confirmation !== 'explicit' || r.evidenceStatus !== 'verified') counters.predTrueRoleFail++;
      }
    }
    if (guardB && v.trim().length > 0) {
      counters.guardBlockedCount++;
      if ((i + 1) % 4 === 0) {
        for (const [tx, prof] of [[`I use ${v}`, 'assertion'], [`My editor is ${v}`, 'assertion'], [`The editor I recommend is ${v}`, 'assertion'], [`I think I use ${v}`, 'assertion'], [`Please use ${v}`, 'skill']]) {
          counters.guardBlockedCheckedClassify++;
          if (classifyEvidenceFn(tx, v, { profile: prof }).outcome === 'direct') counters.guardBlockedLaunderedDirect++;
        }
        if (classifyDirectnessFn(`I use ${v}`, v).trusted) counters.guardBlockedLegacyTrusted++;
      }
    }
  }
  return { counters, predOutcomes };
}

const FROZEN_EXPECTED = {
  corpusSize: 90000, predTrueCount: 14475, domCount: 83087, cleanDomCount: 60992,
  roleCheckedPredTrue: 4859, guardBlockedCount: 72553, guardBlockedCheckedClassify: 90535,
  preSeedMixedCount: 306, preSeedMixedPredTrue: 198,
};
const CRITICAL_ZERO = [
  'predRefDiff', 'prodPredGuardDiffDom', 'prodPredS1DiffDom', 'cleanDomPredGuardS1Diff', 'nonDomPredTrue',
  'guardRefGuardDiff', 'predTrueNotDirect', 'predTrueLegacyFalse', 'predTrueCvmqFalse', 'predTrueRoleFail',
  'guardPassWithoutOrigin', 'originPredicateVsPassDiff', 'guardBlockedLaunderedDirect', 'guardBlockedLegacyTrusted',
];

const t0 = Date.now();
const baseRun = runSuite(evBase, rpBase, tokBase);
const baseMs = Date.now() - t0;
const t1 = Date.now();
const candRun = runSuite(evCand, rpCand, tokCand);
const candMs = Date.now() - t1;

let vectorPredDiffs = 0;
for (let i = 0; i < corpusArr.length; i++) if (baseRun.predOutcomes[i] !== candRun.predOutcomes[i]) vectorPredDiffs++;

const frozenChecks = {};
for (const [k, exp] of Object.entries(FROZEN_EXPECTED)) {
  const obs = k === 'preSeedMixedCount' ? preSeedMixed.length : k === 'preSeedMixedPredTrue' ? preSeedMixedPredTrue : candRun.counters[k];
  frozenChecks[k] = { expected: exp, observed: obs, pass: obs === exp };
}

// P3(d) counts (157 / 36 / 9).
const prefixes = ['山', '川', '云', '石', '林', '风', '雪', '星', '海', '青', '岚', '岳', '松', '竹'];
const upperTails = ['Zed', 'Kiro', 'Vega', 'Qingdao', 'MyTool', 'ZedPro', 'VSCode', 'XY', 'iPhone', 'iPad', 'Pro2'];
const posSet = new Set();
for (const p of prefixes) for (const t of upperTails) posSet.add(p + t);
for (const v of ['山Zed', '山东Qingdao', '山川VSCode', '云Kiro', '川Vega', '石Zed2']) posSet.add(v);
const positives = [...posSet];
const negatives = [
  '山The', '山By', '山May', '川And', '石Not', '云For', '山X', '山zedTool', '山xJohn', '川bY',
  '喜欢Zed', '因为Zed', '的Zed', '和Zed', '用Zed', '不Zed', '与Zed', '或Zed', '如果Zed', '可能Zed',
  '山-Zed', '山_Zed', '山.Zed', "山'Zed", '山\u200bZed', '山Zed\u200bTool', '山Zed-Tool', '山Zed+',
  "山Zed's", '山Zed\u0301', '山2Zed', '山By2', '山i', 'VStheCode', 'xandJohn', 'xnotQJohn',
];
const cjkRetained = ['妈妈喜欢', '和平精英', '名称', '因为喜欢', '和平喜欢', '因为和', '喜欢妈妈', '根据妈妈', '名称和平'];
let posOk = 0;
for (const v of positives) {
  const d1 = evCand.classifyEvidence(`I use ${v}`, v);
  if (!tokBase.b1ValueTextHasBlockedStructure(v) && d1.outcome === 'direct' && evCand.classifyEvidenceDirectness(`I use ${v}`, v).trusted) posOk++;
}
const negPredFalse = negatives.filter((v) => !refP(v) && !tokCand.isEvidenceP2DbOpaqueAtomV3(v)).length;
const cjkPredFalse = cjkRetained.filter((v) => !refP(v) && !tokCand.isEvidenceP2DbOpaqueAtomV3(v)).length;
const p3dResult = { positivesCount: positives.length, positivesPass: posOk, negativesCount: negatives.length, negativesPredFalse: negPredFalse, cjkRetainedCount: cjkRetained.length, cjkRetainedPredFalse: cjkPredFalse };

// Non-seed composition O-1 + O-2 (real canonical tightening via pure blocker append on formal runtime).
const seedPacks = JSON.parse(JSON.stringify(cand.seedPacks.SEED_PACKS));
const registry = cand.seedPacks.SEED_REGISTRY;
const computePackContentHash = cand.lexiconView.computePackContentHash;
const customPacks = JSON.parse(JSON.stringify(seedPacks));
const undPack = customPacks.find((p) => p.packId === 'und-core');
const newSet = JSON.parse(JSON.stringify(undPack.entries.find((e) => e.kind === 'surface-set')));
newSet.id = 'set.test.tighten-trigger'; newSet.surfaces = ['zxqtrigger99']; newSet.order = 990001;
newSet.budget = { ...newSet.budget, maxSurfaces: Math.max(newSet.budget.maxSurfaces || 1, 4) };
const fmtToolSite = undPack.entries.find((e) => e.kind === 'blocker-binding' && e.blockerSpec.condition?.params?.builtinId === 'evidence.fmt.tool-payload');
const newBlk = JSON.parse(JSON.stringify(fmtToolSite));
newBlk.id = 'blk.test.tighten-fmt-tool'; newBlk.order = 990002;
newBlk.blockerSpec = JSON.parse(JSON.stringify(fmtToolSite.blockerSpec));
newBlk.blockerSpec.condition.args = [{ op: 'ref-set', ref: 'set.test.tighten-trigger' }];
newBlk.blockerSpec.code = fmtToolSite.blockerSpec.code;
const polBinding = undPack.entries.find((e) => e.kind === 'policy-binding');
polBinding.policySpec.schedules.blockerPhaseFormatting = [...polBinding.policySpec.schedules.blockerPhaseFormatting, 'blk.test.tighten-fmt-tool'];
undPack.entries.push(newSet, newBlk);
undPack.entries.sort((a, b) => a.order - b.order);
for (const cp of customPacks) cp.contentHash = computePackContentHash(cp);

const nonSeedEngineReal = cand.lexiconIndex.createPackDrivenEngine(customPacks, {
  normalizeB1: cand.norm.normalizeB1, registry, seedActiveRecords: registry.activeCanonical,
});
const LATTICE = { not_direct: 0, undecided: 1, direct: 2 };
const tightenProbeInputs = ['I use VS Code zxqtrigger99', 'zxqtrigger99 I use VS Code', 'I use VS Code with zxqtrigger99'];
for (let i = 0; i < 2500; i++) {
  const v = corpusArr[(i * 37) % corpusArr.length];
  tightenProbeInputs.push(`I use ${v}`);
  tightenProbeInputs.push(v);
}
let latticeUpwardViolations = 0, strictTighteningCount = 0, tightenPair = null;
for (const tx of tightenProbeInputs) {
  const dSeed = evCand.classifyEvidence(tx, 'VS Code', { profile: 'assertion' });
  const dTight = nonSeedEngineReal.classifyEvidence(tx, 'VS Code', { profile: 'assertion' });
  if (LATTICE[dTight.outcome] > LATTICE[dSeed.outcome]) latticeUpwardViolations++;
  if (LATTICE[dTight.outcome] < LATTICE[dSeed.outcome]) {
    strictTighteningCount++;
    if (!tightenPair) tightenPair = { input: tx, seedOutcome: dSeed.outcome, tightOutcome: dTight.outcome, tightReason: dTight.reason, routeUndecidedSeed: evCand.routeUndecided(dSeed), routeUndecidedTight: nonSeedEngineReal.routeUndecided(dTight) };
  }
}
const explicitFmtProbe = 'I use VS Code zxqtrigger99';
const dSeedF = evCand.classifyEvidence(explicitFmtProbe, 'VS Code', { profile: 'assertion' });
const dTightF = nonSeedEngineReal.classifyEvidence(explicitFmtProbe, 'VS Code', { profile: 'assertion' });
const explicitTightProbePass = LATTICE[dTightF.outcome] < LATTICE[dSeedF.outcome] && dTightF.reason === 'TOOL_PAYLOAD' && nonSeedEngineReal.routeUndecided(dTightF) === 'none';
const nonSeedProbe = nonSeedEngineReal.classifyEvidence('I use VS Code', 'VS Code', { profile: 'assertion' });
const nonSeedCompositionHashExpected = cand.lexiconView.computeActiveCompositionHashFromRecords(nonSeedEngineReal.view.activePackRecords, nonSeedEngineReal.view.compatibility.parserSemanticsHash, cand.lexiconView.MERGE_SEMANTICS_VERSION);
let nonSeedPredDiffCount = 0;
for (let i = 0; i < corpusArr.length; i++) if (nonSeedEngineReal.tok.isEvidenceP2DbOpaqueAtomV3(corpusArr[i]) !== baseRun.predOutcomes[i]) nonSeedPredDiffCount++;

const criticalZeroPass = CRITICAL_ZERO.every((k) => candRun.counters[k] === 0 && baseRun.counters[k] === 0);
const countersEqualBase = Object.keys(candRun.counters).every((k) => candRun.counters[k] === baseRun.counters[k]);
const frozenAllPass = Object.values(frozenChecks).every((x) => x.pass);
const nonSeedCompositionO1O2 = {
  isSeed: nonSeedEngineReal.view.isSeed,
  decisionGrammarVersion: nonSeedProbe.grammarVersion,
  decisionGrammarHash: nonSeedProbe.grammarHash,
  expectedActiveCompositionHash: nonSeedCompositionHashExpected,
  grammarFieldsMatchO1: nonSeedProbe.grammarVersion === 'evidence-lexicon-v4' && nonSeedProbe.grammarHash === nonSeedCompositionHashExpected,
  isEvidenceP2DbOpaqueAtomV3DiffCountVsSeed90k: nonSeedPredDiffCount,
  latticeUpwardViolations,
  strictTighteningCount,
  explicitTightProbePass,
  tightenPairProof: tightenPair,
};

const report = {
  schemaVersion: 'u1-o2-90k-verification-v1',
  cachePolicy: 'clean-run-no-cache',
  pass: seedAnchorPass && vectorPredDiffs === 0 && criticalZeroPass && countersEqualBase && frozenAllPass
    && nonSeedPredDiffCount === 0 && nonSeedEngineReal.view.isSeed === false
    && nonSeedProbe.grammarVersion === 'evidence-lexicon-v4' && nonSeedProbe.grammarHash === nonSeedCompositionHashExpected
    && latticeUpwardViolations === 0 && strictTighteningCount > 0 && explicitTightProbePass
    && p3dResult.positivesCount === 157 && p3dResult.positivesPass === 157
    && p3dResult.negativesCount === 36 && p3dResult.negativesPredFalse === 36
    && p3dResult.cjkRetainedCount === 9 && p3dResult.cjkRetainedPredFalse === 9,
  corpusSize: corpusArr.length,
  corpusSha256,
  durationsMs: { baseline: baseMs, candidate: candMs },
  seedAnchorO1: { pass: seedAnchorPass, grammarVersion: seedProbe.grammarVersion, grammarHash: seedProbe.grammarHash, ruleId: seedProbe.ruleId },
  baselineCounters: baseRun.counters,
  candidateCounters: candRun.counters,
  countersEqualBase,
  criticalZeroPass,
  frozenChecks,
  isEvidenceP2DbOpaqueAtomV3VectorParity: { vectorsChecked: corpusArr.length, vectorDiffCount: vectorPredDiffs },
  p3d: p3dResult,
  nonSeedCompositionO1O2,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/90k-o2-verification.json', report);
console.log(JSON.stringify({
  pass: report.pass, corpusSize: report.corpusSize, corpusSha256,
  durationsMs: report.durationsMs, vectorDiffCount: vectorPredDiffs, criticalZeroPass, countersEqualBase, frozenAllPass, p3d: p3dResult,
  nonSeedCompositionO1O2: { isSeed: nonSeedCompositionO1O2.isSeed, grammarFieldsMatchO1: nonSeedCompositionO1O2.grammarFieldsMatchO1, predicateDiff: nonSeedCompositionO1O2.isEvidenceP2DbOpaqueAtomV3DiffCountVsSeed90k, latticeUpwardViolations, strictTighteningCount, explicitTightProbePass },
  report: path.relative(ROOT, out),
}, null, 2));
process.exit(report.pass ? 0 : 1);
