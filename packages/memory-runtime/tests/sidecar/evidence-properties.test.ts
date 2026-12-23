// B1 PR-3 evidence properties (W1 S1 slice): canonical tokenizer stream,
// closed cue registry/scanner budgets, unified group predicate and value guard
// core, independent P2-DB reference differential, decision/route basics and
// deterministic Proxy gates. Synthetic grammar-derived vectors only.
import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import {
  b1ContentHashHex,
  candidateValueMatchesQuote,
  classifyB1Directness,
  classifyB1Evidence,
  computeB1SourceChunkId,
  isUserDirectiveQuote,
  parseB1Stage2Output,
  resolveCandidateEvidence,
  resolveQuoteContext,
  routeUndecided,
  stage2OutputCanGrantExplicit,
  type B1EvidenceDecision,
} from '../../src/sidecar/evidence.js';
import { evaluateB1Candidate } from '../../src/sidecar/role-policy.js';
import {
  B1_EVIDENCE_GRAMMAR_V1,
  b1GrammarEntryCount,
  b1GrammarList,
  type B1GrammarCategory,
} from '../../src/sidecar/evidence-grammar.js';
import {
  B1_NORMALIZATION_UNICODE_VERSION,
  B1_NORMALIZATION_VERSION,
  normalizeB1RuntimeSupported,
  normalizeUnicodeVersionString,
  verifyQuoteSpan,
} from '../../src/sidecar/normalization.js';
import {
  b1SpanFindClosedCue,
  b1TextHasPossessiveCue,
  b1ValueTextHasBlockedStructure,
  foldB1ClosedToken,
  isB1P2DbOpaqueAtomV3,
  markB1ValueOverlay,
  tokenIsGerundClosedVerb,
  tokenIsInflectedClosedVerb,
  tokenizeB1Capped,
} from '../../src/sidecar/evidence-tokenizer.js';

const GRAMMAR_CATEGORIES: readonly B1GrammarCategory[] = [
  'enFirstPerson', 'enDet', 'enConj', 'enNeg', 'enCopula', 'enAttributionPreps',
  'enReportVerbs', 'enPerception', 'enExternalPhrases', 'enDirectivePhrases',
  'zhFirstPerson', 'schemaEn', 'schemaZh', 'enAssertVerbs', 'zhAssertVerbs',
  'zhAssertAux', 'zhConj', 'enDirectiveVerb', 'enAdverbs', 'enDirectiveMarkers',
  'enHistory', 'zhAnaphor', 'zhQuestion', 'zhAttributionMarkers', 'zhReason',
  'enConditional', 'zhConditional', 'enModal', 'zhModal', 'enPronOther',
  'enDirectiveFrame', 'enAuxDo', 'enHedge', 'zhHedge', 'enReason', 'zhNeg',
  'zhHistory', 'zhAttributionPreps', 'zhPerception',
];
const VERB_CATEGORIES: readonly B1GrammarCategory[] = [
  'enAssertVerbs', 'enReportVerbs', 'enPerception', 'enHedge', 'enAuxDo', 'enDirectiveVerb', 'enDirectiveFrame',
];

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertDecisionShape(decision: B1EvidenceDecision, text: string): void {
  expect(['direct', 'not_direct', 'undecided']).toContain(decision.outcome);
  expect(decision.ruleId.startsWith('b1-auth-v1:')).toBe(true);
  expect(decision.grammarVersion).toBe('b1-evidence-grammar-v4');
  expect(decision.grammarHash).toMatch(/^[0-9a-f]{64}$/u);
  expect(decision.scope.start).toBe(0);
  expect(decision.scope.end).toBe(text.length);
  expect(decision.blockers.length).toBeLessThanOrEqual(32);
  expect(decision.blockers.length).toBe(decision.scope.blockerCount);
  for (const blocker of decision.blockers) {
    expect(Number.isInteger(blocker.offset)).toBe(true);
    expect(blocker.offset).toBeGreaterThanOrEqual(0);
    expect(blocker.offset).toBeLessThanOrEqual(text.length);
    expect(typeof blocker.clauseId).toBe('string');
  }
  expect(Object.isFrozen(decision)).toBe(true);
}

function makeChunk(text: string, messageId = 'm_prop') {
  const contentHash = b1ContentHashHex(text);
  const sourceChunkId = computeB1SourceChunkId({
    agentId: 'opencode', threadId: 'th_b1', messageId, role: 'user', chunkIndex: 0, contentHash,
  });
  return {
    sourceChunkId, messageId, role: 'user' as const, chunkIndex: 0, contentHash, text,
    at: 200, atValid: true, threadId: 'th_b1', agentId: 'opencode',
    transcriptVisibleChars: text.length, transcriptTruncated: false,
  };
}

function evaluateRole(
  kind: 'preference' | 'fact' | 'skill',
  text: string,
  quote: string,
  value: string,
  quoteKind: 'quote' | 'summary' = 'quote',
) {
  const chunk = makeChunk(text);
  const content = kind === 'preference'
    ? { entity: 'user', preferenceType: 'editor', value }
    : kind === 'fact'
      ? { subject: 'user', predicate: 'editor', object: value }
      : { name: value, description: `use ${value}`, category: 'editor' };
  return evaluateB1Candidate({
    kind,
    content,
    rawEvidence: [{
      sourceChunkId: chunk.sourceChunkId,
      messageId: chunk.messageId,
      role: chunk.role,
      quote,
      quoteKind,
    }],
    chunks: [chunk],
    agentId: 'opencode',
    threadId: 'th_b1',
    extractor: 'host',
    modelExtractor: null,
    receivedAt: 1000,
    runtimeUnicodeSupported: true,
  });
}

const guardBlocked = (value: string): boolean => b1ValueTextHasBlockedStructure(value);
const predicateTrue = (value: string): boolean => isB1P2DbOpaqueAtomV3(value);
const s1Decision = (value: string) => classifyB1Evidence(`I use ${value}`, value);
const scanValue = (value: string) => {
  const { tokens } = tokenizeB1Capped(value);
  return b1SpanFindClosedCue(tokens, 0, tokens.length);
};
const directFull = (value: string): boolean => !guardBlocked(value)
  && s1Decision(value).outcome === 'direct'
  && classifyB1Directness(`I use ${value}`, value).trusted
  && candidateValueMatchesQuote('preference', { value }, `I use ${value}`);

function expectCorePositive(value: string, expectedRef: boolean): void {
  expect({ value, ref: refIsP2DbOpaqueAtomV3(value) }).toMatchObject({ ref: expectedRef });
  expect({ value, prod: predicateTrue(value) }).toMatchObject({ prod: expectedRef });
  expect({ value, guard: guardBlocked(value) }).toMatchObject({ guard: !expectedRef });
  const text = `I use ${value}`;
  const decision = classifyB1Evidence(text, value);
  assertDecisionShape(decision, text);
  expect({ value, outcome: decision.outcome, blockers: decision.blockers })
    .toMatchObject({ outcome: 'direct', blockers: [] });
  expect(classifyB1Directness(text, value)).toEqual({ trusted: true, ruleId: 'first_person_direct_assertion' });
  expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(true);
  expect(candidateValueMatchesQuote('fact', { object: value }, text)).toBe(true);
  expect(evaluateRole('preference', text, text, value))
    .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
  expect(evaluateRole('fact', text, text, value))
    .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
}

function expectCoreReject(value: string): void {
  expect({ value, ref: refIsP2DbOpaqueAtomV3(value) }).toMatchObject({ ref: false });
  expect({ value, prod: predicateTrue(value) }).toMatchObject({ prod: false });
  expect({ value, guard: guardBlocked(value) }).toMatchObject({ guard: true });
  const text = `I use ${value}`;
  const decision = classifyB1Evidence(text, value);
  expect({ value, outcome: decision.outcome }).toMatchObject({ outcome: 'not_direct' });
  expect(decision.blockers.length).toBeGreaterThan(0);
  expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
  expect(classifyB1Directness(text, value).trusted).toBe(false);
  expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(false);
  expect(candidateValueMatchesQuote('fact', { object: value }, text)).toBe(false);
  for (const kind of ['preference', 'fact', 'skill'] as const) {
    const roleText = kind === 'skill' ? `Please use ${value}` : text;
    const role = evaluateRole(kind, roleText, roleText, value);
    expect({ value, kind, ok: role.ok, hasConfirmation: 'confirmation' in role })
      .toMatchObject({ ok: false, hasConfirmation: false });
  }
}

function expectNonLeakDuals(value: string, other = 'VS Code'): number {
  let checks = 0;
  const text = `I use ${value}`;
  expect(candidateValueMatchesQuote('preference', { value: other }, text)).toBe(false);
  checks += 1;
  const roleOther = evaluateRole('preference', text, text, other);
  expect(roleOther.ok).toBe(false);
  checks += 1;
  const tailText = `I use ${other} ${value} chose Xyz`;
  const tail = classifyB1Evidence(tailText, other);
  expect(tail.outcome).not.toBe('direct');
  expect(classifyB1Directness(tailText, other).trusted).toBe(false);
  checks += 1;
  return checks;
}

// W1 v3 independent reference factory (same contract §2.6.1 source formula).
const P2DB_REF_FACTORY_SRC: string = "function createRefP2Db(grammarLists, tokenizeFn) {\n  const RAW = grammarLists;\n  const CATS = Object.keys(RAW);\n  const VERB_CATS = ['enAssertVerbs', 'enReportVerbs', 'enPerception', 'enHedge', 'enAuxDo', 'enDirectiveVerb', 'enDirectiveFrame'];\n  function refFold(s) {\n    return s.normalize('NFKC').normalize('NFKD').toLowerCase().replace(/[\\p{M}\\p{Cf}\\uFE0E\\uFE0F_'’‘`.\\u02bc\\u2032·・\\-\\u2010-\\u2015\\u2212\\s]/gu, '');\n  }\n  const singleCatsMap = new Map();\n  const singleSet = new Set();\n  const allSet = new Set();\n  for (const c of CATS) {\n    for (const e of RAW[c]) {\n      const f = refFold(e);\n      if (f) allSet.add(f);\n      if (!/\\s/u.test(e) && f) {\n        singleSet.add(f);\n        if (!singleCatsMap.has(f)) singleCatsMap.set(f, new Set());\n        singleCatsMap.get(f).add(c);\n      }\n    }\n  }\n  function refInf(f) {\n    if (f.length < 3) return false;\n    const stems = [];\n    if (f.endsWith('s')) stems.push(f.slice(0, -1));\n    if (f.endsWith('es')) stems.push(f.slice(0, -2));\n    if (f.endsWith('ed')) {\n      const b = f.slice(0, -2);\n      stems.push(b, b + 'e');\n      if (b.length > 2 && b[b.length - 1] === b[b.length - 2]) stems.push(b.slice(0, -1));\n    }\n    for (const st of stems) for (const c of VERB_CATS) if (RAW[c].includes(st)) return true;\n    return false;\n  }\n  function refGer(f) {\n    if (!f.endsWith('ing') || f.length < 5) return false;\n    const b = f.slice(0, -3);\n    const stems = [b, b + 'e'];\n    if (b.length > 2 && b[b.length - 1] === b[b.length - 2]) stems.push(b.slice(0, -1));\n    for (const st of stems) for (const c of VERB_CATS) if (RAW[c].includes(st)) return true;\n    return false;\n  }\n  const refIsClosedSingle = (f) => Boolean(f) && (singleSet.has(f) || refInf(f) || refGer(f));\n  const refIsClosedAny = (f) => Boolean(f) && (allSet.has(f) || refInf(f) || refGer(f));\n  function refIsPronOnly(f) {\n    if (!f || refInf(f) || refGer(f) || !singleSet.has(f)) return false;\n    return [...singleCatsMap.get(f)].every((c) => c === 'enFirstPerson' || c === 'enPronOther');\n  }\n  const isOneLetterPron1 = (f) => RAW.enFirstPerson.some((w) => Array.from(w).length === 1 && refFold(w) === f);\n  const isLeadingDet = (f) => RAW.enDet.some((w) => refFold(w) === f) && !['it', 'them', 'this', 'these', 'those'].includes(f);\n  const isEnDet = (f) => RAW.enDet.some((w) => refFold(w) === f);\n  const isAllowedTo = (f) => RAW.enDirectiveMarkers.some((w) => refFold(w) === f) && RAW.enAttributionPreps.some((p) => refFold(p) === f);\n  const isAuxDo = (f) => RAW.enAuxDo.some((w) => refFold(w) === f);\n\n  const SEG_SPLIT_RE = /(?<=[\\p{Ll}\\p{Nd}])(?=\\p{Lu})|(?<=\\p{Lu})(?=\\p{Lu}\\p{Ll})|(?<=\\p{Nd})(?=\\p{L})|(?<=\\p{L})(?=\\p{Nd})/u;\n  const SEG_CHUNK_RE = /[-_'’‘`.\\u02bc\\u2032·・\\uFF0D\\u2010-\\u2015\\u2212]+/u;\n  const segSplit = (s) => s.split(SEG_SPLIT_RE).filter(Boolean);\n  const isPascalSeg = (seg) => /^\\d+$/u.test(seg) || /^\\p{Lu}[\\p{Ll}\\p{Lo}\\p{Lm}\\p{Nd}]+$/u.test(seg) || /^\\p{Lu}{2,}$/u.test(seg);\n  const isSingleUpper = (seg) => seg.length === 1 && /^\\p{Lu}$/u.test(seg);\n\n  function refPossessive(text) {\n    if (!/['’‘\\u02bc\\u2032`]/u.test(text)) return false;\n    const cleaned = text.normalize('NFKC').normalize('NFKD').toLowerCase()\n      .replace(/[\\p{M}\\p{Cf}\\uFE0E\\uFE0F]/gu, '').replace(/[’‘`´\\u02bc\\u2032]/gu, \"'\");\n    return /'\\s*s(?![\\p{L}\\p{N}])/u.test(cleaned) || /n'\\s*t(?!\\p{L})/u.test(cleaned);\n  }\n\n  function refMetasOf(tokens) {\n    return tokens.map((t, idx) => {\n      const folded = refFold(t.norm);\n      const isContentKind = t.kind === 'word' || t.kind === 'cjk' || t.kind === 'other-letter';\n      const atom = isContentKind && folded.length > 0;\n      const symbolPlain = t.kind === 'symbol' && t.raw.replace(/[\\p{Cf}\\uFE0E\\uFE0F]/gu, '').length > 0;\n      const orphanMark = isContentKind && folded.length === 0;\n      const invisJoiner = !atom && ((t.kind === 'symbol' && !symbolPlain) || orphanMark);\n      const visConnPunct = t.kind === 'punct' && /^[-_'’‘`.\\u02bc\\u2032·・\\uFF0D]$/u.test(t.raw.normalize('NFKC'));\n      const isSlash = t.kind === 'punct' && t.raw.normalize('NFKC') === '/';\n      const cueJoiner = !atom && (invisJoiner || visConnPunct);\n      const hardBreak = t.kind === 'punct' && !visConnPunct;\n      const invisible = cueJoiner && invisJoiner;\n      const spaceBefore = idx > 0 && t.start > tokens[idx - 1].end;\n      return { token: t, folded, atom, invisJoiner, visConnPunct, cueJoiner, invisible, hardBreak, isSlash, symbolPlain, spaceBefore };\n    });\n  }\n\n  function refBudgetOk(sub) {\n    let invRun = 0, allRun = 0, totalInv = 0;\n    for (const m of sub) {\n      if (m.invisible) totalInv++;\n      if (m.atom || m.hardBreak) { invRun = 0; allRun = 0; }\n      else if (m.cueJoiner) {\n        allRun++;\n        invRun = m.invisible ? invRun + 1 : 0;\n        if (invRun > 4 || allRun > 8) return false;\n      }\n    }\n    return totalInv <= 32;\n  }\n\n  function refPossessiveFree(sub) {\n    const rawCompact = sub.map((m) => m.token.raw).join('');\n    const rawSpaced = sub.map((m) => m.token.raw).join(' ');\n    return !refPossessive(rawCompact) && !refPossessive(rawSpaced);\n  }\n\n  function refConnOk(sub) {\n    const n = sub.length;\n    for (let k = 0; k < n; k++) {\n      const m = sub[k];\n      if (m.hardBreak) return false;\n      if (!m.visConnPunct) continue;\n      let p = k - 1; while (p >= 0 && sub[p].invisJoiner) p--;\n      let q = k + 1; while (q < n && sub[q].invisJoiner) q++;\n      if (p < 0 || q >= n || !sub[p].atom || !sub[q].atom || m.spaceBefore) return false;\n      const rawC = m.token.raw.normalize('NFKC');\n      const prevNorm = sub[p].token.norm, nextNorm = sub[q].token.norm;\n      if (rawC === '.') { if (!/[0-9]$/u.test(prevNorm) || !/^[0-9]/u.test(nextNorm)) return false; }\n      else if (rawC === \"'\") { if (!/\\p{L}$/u.test(prevNorm) || !/^\\p{L}/u.test(nextNorm)) return false; }\n      else if (!/[\\p{L}\\p{N}]$/u.test(prevNorm) || !/^[\\p{L}\\p{N}]/u.test(nextNorm)) return false;\n    }\n    return true;\n  }\n\n  function refJoinerTokenOk(g) {\n    const n = g.length;\n    for (let k = 0; k < n; k++) {\n      if (!g[k].invisJoiner) continue;\n      let a = k - 1; while (a >= 0 && g[a].invisJoiner) a--;\n      let b = k + 1; while (b < n && g[b].invisJoiner) b++;\n      if (a >= 0 && g[a].atom && refIsClosedSingle(g[a].folded)) {\n        const la = Array.from(g[a].folded).length;\n        if (la >= 2 || isOneLetterPron1(g[a].folded)) return false;\n        if (b >= n || !g[b].atom || Array.from(g[b].folded).length < 2) return false;\n        if (/^\\p{Lu}/u.test(g[b].token.raw.normalize('NFKC'))) return false;\n      }\n      if (b < n && g[b].atom && refIsClosedSingle(g[b].folded)) return false;\n    }\n    return true;\n  }\n\n  function refBoundaryCutsOk(L, cuts) {\n    if (L.length < 2 || cuts.length === 0) return true;\n    const uniq = [...new Set(cuts)].filter((g) => g >= 1 && g <= L.length - 1).sort((a, b) => a - b);\n    for (const g of uniq) {\n      const sMin = Math.max(0, g - 15);\n      for (let start = sMin; start < g; start++) {\n        const eMin = Math.max(start + 2, g + 1);\n        const eMax = Math.min(L.length, start + 16);\n        for (let end = eMin; end <= eMax; end++) {\n          if (refIsClosedAny(L.slice(start, end))) return false;\n        }\n      }\n    }\n    return true;\n  }\n\n  function refEdgePreSufOk(L, minLen) {\n    const limit = Math.min(16, L.length - 1);\n    for (let len = minLen; len <= limit; len++) {\n      for (const e of [L.slice(0, len), L.slice(L.length - len)]) {\n        if (e && !isEnDet(e) && refIsClosedSingle(e)) return false;\n      }\n    }\n    return true;\n  }\n\n  function refLowerHeadCamelOk(segLists, noisy, hasCombiningMark) {\n    if (noisy || hasCombiningMark || segLists.length !== 1) return false;\n    const flat = segLists[0];\n    if (flat.length < 2) return false;\n    const h = flat[0];\n    if (Array.from(h).length !== 1 || !isOneLetterPron1(refFold(h))) return false;\n    for (const seg of flat.slice(1)) if (!isPascalSeg(seg)) return false;\n    return true;\n  }\n\n  function refUpperCaseShapeOk(segLists, surface, lettersRaw, L, hasTechSuffix) {\n    const hasLower = /\\p{Ll}/u.test(lettersRaw);\n    const isLongAllCaps = !hasLower && lettersRaw.length >= 4;\n    const hasApostrophe = surface.includes(\"'\");\n    let strictPascal = true;\n    for (let li = 0; li < segLists.length; li++) {\n      const sgs = segLists[li];\n      for (let si = 0; si < sgs.length; si++) {\n        const seg = sgs[si];\n        if (isPascalSeg(seg)) continue;\n        strictPascal = false;\n        if (!isSingleUpper(seg)) return false;\n        const okInitial = hasApostrophe\n          || (hasTechSuffix && segLists.length === 1 && li === 0 && si === 0)\n          || (segLists.length === 1 && sgs.length === 2 && (si === 0 || si === 1));\n        if (!okInitial) return false;\n      }\n    }\n    if (!strictPascal && !refEdgePreSufOk(L, 2)) return false;\n    if (isLongAllCaps && !refEdgePreSufOk(L, 3)) return false;\n    return true;\n  }\n\n  function refFoldOrPartBlocked(f, isPart) {\n    if (!f || !refIsClosedAny(f)) return false;\n    if (isPart && refIsPronOnly(f)) return false;\n    return Array.from(f).length >= 2 || isOneLetterPron1(f);\n  }\n  function refAtomPartsClean(raw) {\n    const surf = raw.normalize('NFKC').replace(/[\\p{Cf}\\u00ad\\uFEFF\\p{M}\\uFE0E\\uFE0F]/gu, '');\n    for (const ch of surf.split(SEG_CHUNK_RE).filter(Boolean)) {\n      for (const part of segSplit(ch)) {\n        const pf = refFold(part);\n        if (pf && !/^\\d+$/u.test(pf) && refFoldOrPartBlocked(pf, true)) return false;\n      }\n    }\n    return true;\n  }\n\n  function refGroupG(g) {\n    const n = g.length;\n    if (n === 0 || !g.some((m) => m.atom)) return false;\n    for (let k = 0; k < n; k++) {\n      const m = g[k];\n      if (m.hardBreak || m.isSlash || m.symbolPlain) return false;\n      if (k > 0 && (m.spaceBefore || m.token.start !== g[k - 1].token.end)) return false;\n    }\n    if (!refBudgetOk(g) || !refPossessiveFree(g) || !refConnOk(g)) return false;\n    for (const m of g) {\n      if (m.atom && m.token.kind === 'cjk' && refIsClosedSingle(m.folded)) return false;\n      if (m.atom && refFoldOrPartBlocked(m.folded, false)) return false;\n      if (m.atom && !refAtomPartsClean(m.token.raw)) return false;\n      if (m.atom && /[\\uFE0E\\uFE0F\\u20E3]/u.test(m.token.raw)) return false;\n    }\n    if (!refJoinerTokenOk(g)) return false;\n    let L = '', surface = '', noisy = false, hasCombiningMark = false;\n    const cuts = [];\n    for (const m of g) {\n      if (m.atom) L += m.folded; else cuts.push(L.length);\n      if (!m.invisJoiner) surface += m.token.raw.normalize('NFKC').replace(/[’‘\\u02bc\\u2032]/gu, \"'\");\n      if (m.invisJoiner || m.visConnPunct || (m.atom && /\\p{M}/u.test(m.token.raw))) noisy = true;\n      if (m.atom && /\\p{M}/u.test(m.token.raw)) hasCombiningMark = true;\n    }\n    surface = surface.replace(/\\p{M}/gu, '');\n    const sForSeg = surface.replace(/[+#]+$/u, '');\n    if (!L || refIsClosedAny(L)) return false;\n    if (/[+#]/u.test(sForSeg)) return false;\n    const chunks = sForSeg.split(SEG_CHUNK_RE).filter(Boolean);\n    for (const ch of chunks) {\n      const cf = refFold(ch);\n      if (cf && !/^\\d+$/u.test(cf) && refIsClosedSingle(cf)) return false;\n    }\n    if (noisy && !refBoundaryCutsOk(L, cuts)) return false;\n    const segLists = [];\n    for (const ch of chunks) {\n      const sgs = segSplit(ch);\n      if (sgs.length) segLists.push(sgs);\n    }\n    for (const sgs of segLists) {\n      for (const seg of sgs) {\n        if (/^\\d+$/u.test(seg)) continue;\n        const sf = refFold(seg);\n        if (sf && refIsClosedSingle(sf) && !refIsPronOnly(sf)) return false;\n      }\n    }\n    const lettersRaw = surface.replace(/[^\\p{L}]/gu, '');\n    if (!/\\p{Lu}/u.test(lettersRaw)) return true;\n    if (/^\\p{Ll}/u.test(lettersRaw)) return refLowerHeadCamelOk(segLists, noisy, hasCombiningMark);\n    return refUpperCaseShapeOk(segLists, surface, lettersRaw, L, sForSeg.length !== surface.length);\n  }\n\n  function refPseudoCueFree(sub, groups, exempt) {\n    const pTokens = [];\n    for (let gi = 0; gi < groups.length; gi++) {\n      if (exempt[gi]) continue;\n      const [s, e] = groups[gi];\n      const raw = sub.slice(s, e).filter((m) => m.atom).map((m) => m.token.raw).join('');\n      if (raw) pTokens.push(raw);\n    }\n    if (pTokens.length <= 1) return true;\n    const folds = pTokens.map((r) => refFold(r));\n    for (let i = 0; i < folds.length; i++) {\n      let acc = folds[i];\n      for (let j = i + 1; j < Math.min(folds.length, i + 8); j++) {\n        if (!folds[j]) break;\n        acc += folds[j];\n        if (acc.length > 16) break;\n        if (allSet.has(acc) || refInf(acc) || refGer(acc)) return false;\n      }\n    }\n    return true;\n  }\n\n  function refMetasAllowed(metas) {\n    const sub = metas;\n    const n = sub.length;\n    if (n === 0) return false;\n    if (!refBudgetOk(sub) || !refPossessiveFree(sub)) return false;\n    const groups = [];\n    for (let k = 0; k < n; k++) {\n      if (k === 0 || sub[k].spaceBefore || sub[k].token.start !== sub[k - 1].token.end) groups.push([k, k + 1]);\n      else groups[groups.length - 1][1] = k + 1;\n    }\n    const hasContentAtom = sub.some((m) => m.atom);\n    const visible = sub.filter((m) => !m.invisJoiner);\n    const hasSymbol = visible.some((m) => m.symbolPlain);\n    if (!hasContentAtom) return visible.length > 0 && visible.every((m) => m.symbolPlain);\n    if (hasSymbol) {\n      return n === 3 && groups.length === 1\n        && sub[0].symbolPlain && sub[1].visConnPunct && sub[1].token.raw.normalize('NFKC') === '-'\n        && sub[2].token.kind === 'word' && /^[0-9]+$/u.test(sub[2].token.norm)\n        && sub[0].token.end === sub[1].token.start && sub[1].token.end === sub[2].token.start;\n    }\n    if (sub.some((m) => m.isSlash)) {\n      if (groups.length !== 1 || n < 3) return false;\n      for (let k = 0; k < n; k++) {\n        const m = sub[k];\n        if (m.invisJoiner || m.atom) continue;\n        if (!m.isSlash || k === 0 || k === n - 1 || !sub[k - 1].atom || !sub[k + 1].atom) return false;\n      }\n      let segStart = 0;\n      const slashPos = sub.map((m, idx) => (m.isSlash ? idx : -1)).filter((idx) => idx >= 0);\n      for (const endB of [...slashPos, n]) {\n        let a = segStart, b = endB - 1;\n        while (a < endB && sub[a].invisJoiner) a++;\n        while (b >= segStart && sub[b].invisJoiner) b--;\n        if (a > b || !refGroupG(sub.slice(a, b + 1))) return false;\n        segStart = endB + 1;\n      }\n      return true;\n    }\n    if (!refConnOk(sub)) return false;\n    if (groups.length === 1) return refGroupG(sub);\n    const exempt = groups.map(() => false);\n    const [s0, e0] = groups[0];\n    if (e0 - s0 === 1 && sub[s0].atom && sub[s0].token.kind === 'word' && isLeadingDet(sub[s0].folded)) exempt[0] = true;\n    for (let gi = 0; gi < groups.length - 1; gi++) {\n      const [s, e] = groups[gi], [s2, e2] = groups[gi + 1];\n      if (e - s !== 1 || e2 - s2 !== 1 || !sub[s].atom || !sub[s2].atom) continue;\n      const rawA = sub[s].token.raw.normalize('NFKC'), rawB = sub[s2].token.raw.normalize('NFKC');\n      if (isAllowedTo(sub[s].folded) && isAuxDo(sub[s2].folded) && /^\\p{Lu}/u.test(rawA) && /^\\p{Lu}/u.test(rawB)) {\n        exempt[gi] = true; exempt[gi + 1] = true;\n      }\n    }\n    for (let gi = 0; gi < groups.length; gi++) {\n      if (exempt[gi]) continue;\n      const [s, e] = groups[gi];\n      if (gi > 0) {\n        const groupRaw = sub.slice(s, e).map((m) => m.token.raw.normalize('NFKC')).join('');\n        if (!/^\\p{Lu}/u.test(groupRaw) && !/\\p{Nd}/u.test(groupRaw)) return false;\n      }\n      if (!refGroupG(sub.slice(s, e))) return false;\n    }\n    return refPseudoCueFree(sub, groups, exempt);\n  }\n\n  function refValueGuardBlocked(v) {\n    if (typeof v !== 'string' || v.length === 0 || v.trim().length === 0) return false;\n    if (v.length > 8192) return true;\n    const { tokens, capped } = tokenizeFn(v);\n    if (capped || tokens.length === 0) return true;\n    return !refMetasAllowed(refMetasOf(tokens));\n  }\n\n  function isVWordSingleDomain(v) {\n    if (typeof v !== 'string' || v.length === 0 || v.trim().length === 0 || v.length > 8192) return false;\n    const { tokens, capped } = tokenizeFn(v);\n    if (capped || !tokens.length) return false;\n    for (let i = 1; i < tokens.length; i++) if (tokens[i].start !== tokens[i - 1].end) return false;\n    const metas = refMetasOf(tokens);\n    return metas.some((m) => m.atom) && !metas.some((m) => m.symbolPlain || m.isSlash);\n  }\n\n  function refIsP2DbOpaqueAtomV3(v) {\n    if (typeof v !== 'string' || v.length === 0 || v.length > 8192 || v.trim().length === 0) return false;\n    const { tokens, capped } = tokenizeFn(v);\n    if (capped || !tokens.length) return false;\n    return refGroupG(refMetasOf(tokens));\n  }\n\n  return { refIsP2DbOpaqueAtomV3, refValueGuardBlocked, isVWordSingleDomain, refFold, refIsClosedSingle, refIsClosedAny, refGroupG, refMetasOf, refMetasAllowed };\n}";
const createRefP2Db: (grammarLists: any, tokenizeFn: any) => any = new Function(P2DB_REF_FACTORY_SRC + '\nreturn createRefP2Db;')() as (grammarLists: any, tokenizeFn: any) => any;
const refApi = createRefP2Db(B1_EVIDENCE_GRAMMAR_V1.lists, tokenizeB1Capped);
const refIsP2DbOpaqueAtomV3: (value: string) => boolean = refApi.refIsP2DbOpaqueAtomV3;

describe('evidence/properties: W1 S1 canonical stream and closed registry', () => {
  it('keeps tokenizer UTF-16 offsets exact, fold idempotent and possessive cue parity', () => {
    const samples = [
      'Johnʼs', 'John’s', '👨‍👩‍👧‍👦 x', '🇫🇷🇩🇪', 'Ｖｉｍ', 'Café－2037', '－', '编辑器',
      '因为喜欢', 'Café-1.5', 'Node.js', 'a\u0301', 'John张三', '🧑‍💻', '🇫🇷', 'a\u200bpple',
    ];
    let tokenChecks = 0;
    for (const sample of samples) {
      const { tokens, capped } = tokenizeB1Capped(sample);
      expect(capped).toBe(false);
      let previousEnd = 0;
      for (const token of tokens) {
        expect(sample.slice(token.start, token.end)).toBe(token.raw);
        expect(token.end).toBeGreaterThan(token.start);
        expect(token.start).toBeGreaterThanOrEqual(previousEnd);
        previousEnd = token.end;
        tokenChecks += 1;
      }
      expect(previousEnd).toBeLessThanOrEqual(sample.length);
    }
    const first = tokenizeB1Capped('Johnʼs').tokens[0]!;
    expect(first).toMatchObject({ raw: 'Johnʼs', norm: "john's", kind: 'word', start: 0, end: 6 });
    expect(tokenizeB1Capped('👨‍👩‍👧‍👦 x').tokens[0]).toMatchObject({ kind: 'symbol', start: 0, end: 11 });
    expect(tokenizeB1Capped('🇫🇷🇩🇪').tokens.map((token) => token.raw)).toEqual(['🇫🇷', '🇩🇪']);
    expect(tokenizeB1Capped('Ｖｉｍ').tokens[0]).toMatchObject({ raw: 'Ｖｉｍ', norm: 'vim', kind: 'word' });
    expect(tokenizeB1Capped('Café－2037').tokens).toHaveLength(1);
    expect(tokenizeB1Capped('因为喜欢').tokens.map((token) => token.raw)).toEqual(['因为', '喜欢']);
    expect(tokenizeB1Capped('编辑器').tokens.map((token) => token.raw)).toEqual(['编辑器']);
    expect(tokenizeB1Capped('Node.js').tokens.map((token) => token.raw)).toEqual(['Node', '.', 'js']);
    expect(tokenChecks).toBe(25);

    const generalFold = (value: string): string => value
      .normalize('NFKC').normalize('NFKD').toLowerCase()
      .replace(/[\p{M}\p{Cf}\uFE0E\uFE0F_'’‘`.\u02bc\u2032·・\-\u2010-\u2015\u2212\s]/gu, '');
    const random = mulberry32(0x0b1f2026);
    const pool = ['a', 'Z', '0', '_', "'", '’', 'ʼ', '-', '.', '\u200b', '\u0301', 'é', '－', ' ', '中', '🧑‍💻', 'A', '+', '#'];
    let foldChecks = 0;
    for (let index = 0; index < 500; index += 1) {
      let sample = '';
      const length = 1 + Math.floor(random() * 10);
      for (let j = 0; j < length; j += 1) sample += pool[Math.floor(random() * pool.length)]!;
      const folded = foldB1ClosedToken(sample);
      expect(foldB1ClosedToken(folded)).toBe(folded);
      if (/^[\x20-\x7E]*$/u.test(sample)) expect(folded).toBe(generalFold(sample));
      foldChecks += 1;
    }
    expect(foldChecks).toBe(500);
    let asciiParityChecks = 0;
    for (const sample of ['a_b-c.d', "John's", '123.45', 'A+B#C', 'x`y', '  spaced  ']) {
      expect(foldB1ClosedToken(sample)).toBe(generalFold(sample));
      expect(foldB1ClosedToken(foldB1ClosedToken(sample))).toBe(foldB1ClosedToken(sample));
      asciiParityChecks += 1;
    }
    expect(asciiParityChecks).toBe(6);
    expect(foldB1ClosedToken('Café-2037')).toBe('cafe2037');
    expect(foldB1ClosedToken('1.5')).toBe('15');

    for (const hit of ["John's", 'John ’ s', 'Johnʼs', "don't", "don' t", 'John\u200b\'s']) {
      expect({ hit, cue: b1TextHasPossessiveCue(hit) }).toMatchObject({ cue: true });
    }
    for (const miss of ["O'Brien", 'VS Code', 'plain']) {
      expect({ miss, cue: b1TextHasPossessiveCue(miss) }).toMatchObject({ cue: false });
    }
  });

  it('derives the closed cue registry, single-only membership and inflection/gerund bounds', () => {
    expect(b1GrammarEntryCount()).toBe(220);
    expect(GRAMMAR_CATEGORIES).toHaveLength(39);
    let entriesSeen = 0;
    for (const category of GRAMMAR_CATEGORIES) {
      for (const entry of b1GrammarList(category)) {
        const { tokens, capped } = tokenizeB1Capped(entry);
        expect(capped).toBe(false);
        const match = b1SpanFindClosedCue(tokens, 0, tokens.length, category);
        expect({ category, entry, found: match !== null }).toMatchObject({ found: true });
        expect(match!.categories).toContain(category);
        if (!/\s/u.test(entry)) {
          expect({ category, entry, clean: match!.clean, anomalous: match!.anomalous })
            .toMatchObject({ clean: true, anomalous: false });
        }
        entriesSeen += 1;
      }
    }
    expect(entriesSeen).toBe(220);

    // Phrase parts never join the single-cue set; compressed phrases stay anomalous.
    for (const standalone of ['in', 'on', 'one', 'past']) {
      expect({ standalone, match: scanValue(standalone) }).toMatchObject({ match: null });
      expect({ standalone, blocked: guardBlocked(standalone) }).toMatchObject({ blocked: false });
      expect({ standalone, direct: directFull(standalone) }).toMatchObject({ direct: true });
    }
    expect(directFull('LinkedIn')).toBe(true);
    const compressed = scanValue('accordingto');
    expect(compressed).not.toBeNull();
    expect({ cue: compressed!.cue, clean: compressed!.clean, anomalous: compressed!.anomalous })
      .toMatchObject({ cue: 'accordingto', clean: false, anomalous: true });

    expect(tokenIsInflectedClosedVerb('does', 'enAuxDo')).toBe(true);
    expect(tokenIsInflectedClosedVerb('reports', 'enReportVerbs')).toBe(true);
    expect(tokenIsInflectedClosedVerb('not', 'enNeg')).toBe(false);
    expect(tokenIsInflectedClosedVerb('speakd')).toBe(false);
    expect(tokenIsInflectedClosedVerb('Seed')).toBe(true);
    expect(tokenIsGerundClosedVerb('using')).toBe(true);
    expect(tokenIsGerundClosedVerb('noticing')).toBe(true);
    expect(tokenIsGerundClosedVerb('finding')).toBe(true);
    expect(directFull('speakd')).toBe(true);
    expect(guardBlocked('used')).toBe(true);
    expect(directFull('Apple Notes')).toBe(true);
    const tokenizerSource = readFileSync('packages/memory-runtime/src/sidecar/evidence-tokenizer.ts', 'utf8');
    const matchBody = /function matchClosedCueAt\([\s\S]*?\n\}/u.exec(tokenizerSource)?.[0] ?? '';
    expect(matchBody).toContain('acc += m.folded;');
    expect(matchBody).not.toContain('foldB1ClosedToken(');

    const refStems = (folded: string, category?: B1GrammarCategory): string[] => {
      const stems: string[] = [];
      if (folded.length < 3) return stems;
      if (/s$/u.test(folded)) stems.push(folded.slice(0, -1));
      if (/es$/u.test(folded)) stems.push(folded.slice(0, -2));
      if (/ed$/u.test(folded)) {
        const base = folded.slice(0, -2);
        stems.push(base, `${base}e`);
        if (base.length > 2 && base.at(-1) === base.at(-2)) stems.push(base.slice(0, -1));
      }
      const categories = category ? [category] : VERB_CATEGORIES;
      return stems.filter((stem) => categories.some((cat) => b1GrammarList(cat).includes(stem)));
    };
    let derivationChecks = 0;
    for (const category of VERB_CATEGORIES) {
      for (const entry of b1GrammarList(category)) {
        const folded = foldB1ClosedToken(entry);
        for (const form of [folded, `${folded}s`, `${folded}es`, `${folded}ed`, `${folded}d`, `${folded}ing`, `${folded}n`]) {
          const refHit = category
            ? refStems(form, category).length > 0
            : refStems(form).length > 0;
          expect({ category, entry, form, hit: tokenIsInflectedClosedVerb(form, category) })
            .toMatchObject({ hit: refHit });
          derivationChecks += 1;
        }
      }
    }
    expect(derivationChecks).toBe(217);
  });

  it('enforces scanner joiner budgets and window limits across 1..64 joiners', () => {
    const boundaries = [1, 4, 5, 8, 15, 16, 17, 32, 33, 64];
    let boundaryChecks = 0;
    for (const count of boundaries) {
      const value = `th${'\u200b'.repeat(count)}e`;
      const { tokens } = tokenizeB1Capped(value);
      const match = b1SpanFindClosedCue(tokens, 0, tokens.length);
      expect({ count, guard: guardBlocked(value) }).toMatchObject({ guard: true });
      expect({ count, found: match !== null }).toMatchObject({ found: true });
      expect({ count, anomalous: match!.anomalous }).toMatchObject({ anomalous: true });
      expect(match!.cue).toBe(count <= 4 ? 'the' : 'th');
      boundaryChecks += 1;
    }
    expect(boundaryChecks).toBe(boundaries.length);

    const perChar = scanValue('accordingto'.split('').join('\u200b'));
    expect({ cue: perChar!.cue, anomalous: perChar!.anomalous })
      .toMatchObject({ cue: 'accordingto', anomalous: true });
    expect(guardBlocked('accordingto'.split('').join('\u200b'))).toBe(true);
    const spaced = scanValue('a c c o r d i n g t o');
    expect({ cue: spaced!.cue, anomalous: spaced!.anomalous })
      .toMatchObject({ cue: 'accordingto', anomalous: true });
    expect(guardBlocked('a c c o r d i n g t o')).toBe(true);
    let phraseChecks = 0;
    for (const phrase of ['according to', 'from now on', 'used to', 'no longer', 'at one time', 'in the past']) {
      const compact = phrase.replace(/\s+/gu, '');
      const match = scanValue(compact.split('').join('\u200b'));
      expect({ phrase, cue: match!.cue, anomalous: match!.anomalous })
        .toMatchObject({ cue: compact, anomalous: true });
      expect(guardBlocked(compact.split('').join('\u200b'))).toBe(true);
      phraseChecks += 1;
    }
    expect(phraseChecks).toBe(6);

    const scattered42 = Array.from({ length: 42 }, (_, index) => (
      String.fromCharCode(97 + (index % 26)) + String.fromCharCode(97 + ((index * 3) % 26))
    )).join('\u200b');
    expect(scanValue(scattered42)!.anomalous).toBe(true);
    expect(scanValue(`V${'\u200b'.repeat(1)}${'x\u200b'.repeat(33)}S`)!.anomalous).toBe(true);
    const acrossSpaces = Array.from({ length: 10 }, (_, index) => (
      ['ab', 'cd', 'ef', 'gh', 'ij', 'kl', 'mn', 'op', 'qr', 'st'][index]! + (index < 9 ? '\u200b'.repeat(4) + ' ' : '')
    )).join('');
    expect(scanValue(acrossSpaces)!.anomalous).toBe(true);
    expect(guardBlocked(acrossSpaces)).toBe(true);
    expect(scanValue(`ab${'-\u200b'.repeat(4)}cd`)).toBeNull();
    expect(scanValue(`ab${'-\u200b'.repeat(5)}cd`)!.anomalous).toBe(true);
  });
});

describe('evidence/properties: W1 S1 predicate, value shapes and decision basics', () => {
  it('binds single-group predicate to value guard and S1 direct on core positives and stop-line negatives', () => {
    const positives = [
      'canvas', 'GoLand', 'MySQL', 'YouTube', 'iPhone', 'iPad', 'C++', 'C#', 'gpt-4o',
      'android', 'andjohn', 'Go2Land', 'in', 'on', 'Café-2037', 'John张三', 'Ｖｉｍ',
      'Ange\u200bla', 'a\u200bpple', 'OʼBrien', 'SʼCode', 'speakd',
    ];
    let positiveChecks = 0;
    for (const value of positives) {
      expectCorePositive(value, true);
      positiveChecks += 1;
    }
    expect(positiveChecks).toBe(22);

    const negatives = [
      'VStheCode', 'xandJohn', 'xnotQJohn', 'the\u200bx',
      '妈妈喜欢', '和平精英', '名称', '因为喜欢',
      'By1', 'Go2by', 'C3PO', 'H2O', 'By1John', 'Node.js', 'ASP.NET',
      '1️⃣123', '😀123', 'For John', 'The', 'a', 'an', 'no\u200blongerx',
    ];
    let negativeChecks = 0;
    for (const value of negatives) {
      expectCoreReject(value);
      negativeChecks += 1;
    }
    expect(negativeChecks).toBe(22);

    let a5P1Duals = 0;
    let a5CjkDuals = 0;
    let a5NonLeak = 0;
    for (const value of ['android', 'andjohn']) {
      expectCorePositive(value, true);
      a5NonLeak += expectNonLeakDuals(value);
      const exclusive = value === 'android'
        ? ['a\u200bndroid', 'aNdroid', 'anDroid', 'and-roid', 'and_roid', 'and roid']
        : ['a\u200bndjohn', 'aNdJohn', 'and-john', 'and_john', 'and john', 'and\u200bJohn'];
      for (const dual of exclusive) {
        expect({ dual, ref: refIsP2DbOpaqueAtomV3(dual) }).toMatchObject({ ref: false });
        expectCoreReject(dual);
        a5P1Duals += 1;
      }
      for (const dual of [`${value}喜欢`, '妈妈喜欢', '和平精英', '名称', '因为喜欢']) {
        expect({ dual, ref: refIsP2DbOpaqueAtomV3(dual) }).toMatchObject({ ref: false });
        expectCoreReject(dual);
        a5CjkDuals += 1;
      }
    }
    expect({ a5P1Duals, a5CjkDuals, a5NonLeak }).toEqual({ a5P1Duals: 12, a5CjkDuals: 10, a5NonLeak: 6 });

    for (const value of ['iPhone', 'iPad']) {
      expectCorePositive(value, true);
    }
    for (const dual of ['i_John', 'i-John', 'i\u0301John', 'i\u200bJohn', 'i\u200bPhone']) {
      expectCoreReject(dual);
    }
    let residualChecks = 0;
    for (const value of ['notjohn', 'forjohn', 'thejohn', 'mayjohn']) {
      expectCorePositive(value, true);
      residualChecks += 1;
    }
    for (const dual of ['notJohn', 'not_john', 'forJohn', 'for_john', 'theJohn', 'the_john', 'mayJohn', 'may_john']) {
      expectCoreReject(dual);
      residualChecks += 1;
    }
    expect(residualChecks).toBe(12);
  });

  it('publishes core S1..S4/S6 templates and value shape boundaries', () => {
    const golden: Array<[string, string, string, 'assertion' | 'skill']> = [
      ['I use VS Code', 'VS Code', 'S1_FIRST_PERSON_ASSERTION', 'assertion'],
      ['We currently prefer VS Code', 'VS Code', 'S1_FIRST_PERSON_ASSERTION', 'assertion'],
      ['我们使用 VS Code', 'VS Code', 'S1_FIRST_PERSON_ASSERTION', 'assertion'],
      ['My editor is VS Code', 'VS Code', 'S2_SELF_POSSESSIVE', 'assertion'],
      ['我的编辑器是 VS Code', 'VS Code', 'S2_SELF_POSSESSIVE', 'assertion'],
      ['The theme I recommend is dark', 'dark', 'S3_VALUE_FIRST_RELATIVE', 'assertion'],
      ['The timezone I recommend is UTC', 'UTC', 'S3_VALUE_FIRST_RELATIVE', 'assertion'],
      ['VS Code 是我选的', 'VS Code', 'S3_VALUE_FIRST_RELATIVE', 'assertion'],
      ['I think I use VS Code', 'VS Code', 'S6_SELF_HEDGE', 'assertion'],
      ['I think using VS Code is good', 'VS Code', 'S6_SELF_HEDGE', 'assertion'],
      ['我觉得我喜欢使用 VS Code', 'VS Code', 'S6_SELF_HEDGE', 'assertion'],
      ['Please use Vim', 'Vim', 'S4_DIRECTIVE', 'skill'],
      ['Kindly remember to use Vim', 'Vim', 'S4_DIRECTIVE', 'skill'],
      ['From now on, always use Vim', 'Vim', 'S4_DIRECTIVE', 'skill'],
      ['I want you to use Vim', 'Vim', 'S4_DIRECTIVE', 'skill'],
      ['请记住以后使用 Vim 编辑', 'Vim', 'S4_DIRECTIVE', 'skill'],
      ['请记住以后都使用 Vim 编辑', 'Vim', 'S4_DIRECTIVE', 'skill'],
    ];
    for (const [text, value, support, profile] of golden) {
      const decision = classifyB1Evidence(text, value, { profile });
      assertDecisionShape(decision, text);
      expect({ text, outcome: decision.outcome, ruleId: decision.ruleId }).toMatchObject({
        outcome: 'direct',
        ruleId: `b1-auth-v1:${support}`,
      });
      expect(decision.supports).toEqual([{ code: support, clauseId: expect.any(String) }]);
      expect(decision.blockers).toEqual([]);
      if (profile === 'assertion') {
        expect(classifyB1Directness(text, value).trusted).toBe(true);
        expect(candidateValueMatchesQuote('preference', { value }, text)).toBe(true);
      }
    }
    expect(golden).toHaveLength(17);

    const shapePositives = [
      'Visual Studio Code', 'The New York Times', 'Microsoft To Do', 'Apple Notes', 'V\u200bS Code',
      'Foo/Bar', 'America/New_York', 'Asia/Shanghai', 'gpt-4o/li-wei', 'C++/CLI',
      '😀-9631', '🇫🇷-9389', '🧑‍💻-913',
      '→', '±', '€', '★', '∑', '©', '™', '∞', '×', '😀', '🧑‍💻', '👨‍👩‍👧‍👦', '🇫🇷', '👍🏽',
    ];
    let shapePosOk = 0;
    for (const value of shapePositives) {
      const text = `I use ${value}`;
      const decision = classifyB1Evidence(text, value);
      expect({ value, blocked: guardBlocked(value), outcome: decision.outcome })
        .toMatchObject({ blocked: false, outcome: 'direct' });
      expect(evaluateRole('preference', text, text, value))
        .toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
      shapePosOk += 1;
    }
    expect(shapePosOk).toBe(27);

    const shapeNegatives = [
      'Foo / Bar', 'Foo/ Bar', 'Foo /Bar', 'Foo//Bar', '/Foo', 'Foo/', 'Foo/Bar Baz',
      '→123', '😀123', '±123', '😀--9631', '1️⃣-123', '+Foo',
      'Simon and Garfunkel', 'Dark Theme', 'VS Code editor', 'VS Code with John', 'VS Code andzara chose Vim',
      'AndJohn', 'The', 'a', 'a text tool', 'VS Code in dark theme',
    ];
    let shapeNegOk = 0;
    for (const value of shapeNegatives) {
      expect({ value, blocked: guardBlocked(value), outcome: s1Decision(value).outcome })
        .toMatchObject({ blocked: true, outcome: 'not_direct' });
      expect(classifyB1Directness(`I use ${value}`, value).trusted).toBe(false);
      shapeNegOk += 1;
    }
    expect(shapeNegOk).toBe(23);

    const skillPositives = ['Vim', 'Python', 'Café-2037', 'ＡＢＣ-１２', 'li-wei-42', 'C++', 'C#', '😀', '🧑‍💻', '→', '±', '€', '★'];
    let skillPosOk = 0;
    for (const value of skillPositives) {
      const text = `Please use ${value}`;
      expect(classifyB1Evidence(text, value, { profile: 'skill' }))
        .toMatchObject({ outcome: 'direct', ruleId: 'b1-auth-v1:S4_DIRECTIVE', blockers: [] });
      expect(isUserDirectiveQuote(text, value)).toBe(true);
      expect(evaluateRole('skill', text, text, value))
        .toMatchObject({ ok: true, confirmation: 'policy', evidenceStatus: 'verified' });
      skillPosOk += 1;
    }
    expect(skillPosOk).toBe(13);
    const skillNegatives = ['Visual Studio Code', 'Apple Notes', 'Foo/Bar', 'Asia/Shanghai', '東京', 'Vim张三', 'John Likes Vim', '😀-9631'];
    let skillNegOk = 0;
    for (const value of skillNegatives) {
      const text = `Please use ${value}`;
      expect(classifyB1Evidence(text, value, { profile: 'skill' }).outcome).not.toBe('direct');
      expect(isUserDirectiveQuote(text, value)).toBe(false);
      const role = evaluateRole('skill', text, text, value);
      expect({ value, ok: role.ok, hasConfirmation: 'confirmation' in role })
        .toMatchObject({ ok: false, hasConfirmation: false });
      skillNegOk += 1;
    }
    expect(skillNegOk).toBe(8);
  });

  it('differentially equates independent reference, production predicate, guard and S1 direct on S1 seeded vectors', () => {
    const random = mulberry32(0x20261223);
    const pick = (arr: readonly string[]): string => arr[Math.floor(random() * arr.length)]!;
    const words = ['and', 'the', 'a', 'an', 'by', 'to', 'not', 'can', 'may', 'of', 'for', 'is', 'i', 'my', 'you', 'we', 'use', 'because', 'or', 'if'];
    const bases = ['John', 'Land', 'Code', 'Go', 'Phone', 'Pad', 'x', 'X', 'Q', 'z', 'Z', 'ab', 'xy', 'S', 'T', 'VS', 'canvas', 'apple'];
    const joins = ['\u200b', '\u2060', '\u200d', '\u00ad', '-', '_', "'", '.', '\u0301', '’', '\u02bc'];
    const cjks = ['妈', '喜', '欢', '和', '平', '名', '称', '因', '为', '张', '三', '深', '色'];
    let total = 0;
    let domTotal = 0;
    let predTrueTotal = 0;
    let cleanDomTotal = 0;
    let predRefDiff = 0;
    let guardDomDiff = 0;
    let guardRefDiff = 0;
    let s1DirectDiffDom = 0;
    let nonDomPredTrue = 0;
    for (let index = 0; index < 3000; index += 1) {
      const mode = index % 7;
      let value = '';
      if (mode === 0) value = pick(words) + pick(bases);
      else if (mode === 1) value = pick(bases) + pick(words);
      else if (mode === 2) value = pick(bases) + pick(joins) + pick(bases);
      else if (mode === 3) value = pick(words) + pick(joins) + pick(words);
      else if (mode === 4) {
        const base = pick(bases);
        const pos = 1 + Math.floor(random() * base.length);
        value = `${base.slice(0, pos)}${Math.floor(random() * 10)}${base.slice(pos)}`;
      } else if (mode === 5) value = `${pick(cjks)}${pick(cjks)}${pick(cjks)}`;
      else {
        const chars = 'abcdefgxyzAEIOUXZY01927';
        for (let j = 0; j < 4 + Math.floor(random() * 8); j += 1) value += chars[Math.floor(random() * chars.length)]!;
      }
      total += 1;
      const refP = refIsP2DbOpaqueAtomV3(value);
      const prodP = predicateTrue(value);
      const guard = guardBlocked(value);
      const refGuard = refApi.refValueGuardBlocked(value);
      const s1 = classifyB1Evidence(`I use ${value}`, value).outcome === 'direct';
      if (refP !== prodP) predRefDiff += 1;
      if (guard !== refGuard) guardRefDiff += 1;
      const domain = refApi.isVWordSingleDomain(value);
      if (domain) {
        domTotal += 1;
        if (prodP !== !guard) guardDomDiff += 1;
        if (prodP !== s1) s1DirectDiffDom += 1;
        if (/^[\p{L}\p{Nd}]+$/u.test(value) && !/[\p{M}\p{Cf}\uFE0E\uFE0F]/u.test(value)) {
          cleanDomTotal += 1;
          if (!(prodP === !guard && prodP === s1)) s1DirectDiffDom += 1;
        }
      } else if (prodP) nonDomPredTrue += 1;
      if (prodP) predTrueTotal += 1;
    }
    expect(total).toBe(3000);
    expect(domTotal).toBe(3000);
    expect(cleanDomTotal).toBe(2224);
    expect(predTrueTotal).toBe(1457);
    expect({ predRefDiff, guardDomDiff, guardRefDiff, s1DirectDiffDom, nonDomPredTrue })
      .toEqual({ predRefDiff: 0, guardDomDiff: 0, guardRefDiff: 0, s1DirectDiffDom: 0, nonDomPredTrue: 0 });
  });

  it('keeps P2-FC-S1-TEMP empty and proves no predicate-external direct on grammar entry forms', () => {
    const p2FcS1Temp: readonly string[] = [];
    expect(p2FcS1Temp).toHaveLength(0);
    let executed = 0;
    let blocked = 0;
    let directCount = 0;
    const seen = new Set<string>();
    for (const category of GRAMMAR_CATEGORIES) {
      for (const entry of b1GrammarList(category)) {
        const compact = entry.replace(/\s+/gu, '');
        const forms = new Set([
          entry,
          compact,
          entry.toLowerCase(),
          entry.toUpperCase(),
          entry.replace(/\b\w/gu, (ch) => ch.toUpperCase()),
          compact.charAt(0).toUpperCase() + compact.slice(1),
        ]);
        for (const form of forms) {
          if (seen.has(form)) continue;
          seen.add(form);
          if (!refApi.isVWordSingleDomain(form)) continue;
          executed += 1;
          const guard = guardBlocked(form);
          const decision = classifyB1Evidence(`I use ${form}`, form);
          const prod = predicateTrue(form);
          if (guard) blocked += 1;
          if (decision.outcome === 'direct') {
            directCount += 1;
            expect({ form, guard, prod }).toMatchObject({ guard: false, prod: true });
          } else {
            expect(decision.outcome).toBe('not_direct');
          }
          expect(prod).toBe(!guard);
        }
      }
    }
    expect(executed).toBe(482);
    expect(blocked).toBe(482);
    expect(directCount).toBe(0);
  });

  it('keeps Phase A before Phase B, Stage-2 route guards and cap precedence deterministic', () => {
    const contextArg = { quoteKind: 'summary', chunk: { text: 'I use VS Code' }, meta: { spanStart: 0, spanEnd: 14 } };
    const summary = classifyB1Evidence('I use VS Code', 'VS Code', contextArg);
    expect(summary).toMatchObject({ outcome: 'not_direct', reason: 'SUMMARY_ONLY' });
    expect(summary.blockers.some((blocker) => blocker.code === 'SUMMARY_ONLY')).toBe(true);
    expect(classifyB1Evidence('I use VS Code', 'VS Code')).toMatchObject({ outcome: 'direct' });

    const undecided = classifyB1Evidence('VS Code is fast', 'VS Code');
    expect(undecided).toMatchObject({ outcome: 'undecided', reason: 'NO_POSITIVE_SUPPORT', blockers: [] });
    expect(routeUndecided(undecided)).toBe('stage2_eligible');
    expect(routeUndecided(summary)).toBe('none');
    expect(routeUndecided({ ...undecided, outcome: 'not_direct' })).toBe('none');
    expect(routeUndecided({
      ...undecided,
      blockers: [{ code: 'NEGATION', clauseId: 's0c0', offset: 0 }],
    })).toBe('none');
    expect(parseB1Stage2Output({ output: 'observation_only' })).toBe('observation_only');
    expect(parseB1Stage2Output({ output: 'reject', confidence: 0.99 })).toBe('abstain');
    expect(parseB1Stage2Output({ output: 'observation_only', extra: true })).toBe('abstain');
    expect(parseB1Stage2Output({ output: 'explicit' })).toBe('abstain');
    expect(parseB1Stage2Output({ output: 'verified' })).toBe('abstain');
    expect(stage2OutputCanGrantExplicit('observation_only')).toBe(false);
    expect(classifyB1Evidence('', '')).toMatchObject({ outcome: 'undecided', reason: 'EMPTY' });
    expect(classifyB1Evidence('I do not use VS Code', 'VS Code'))
      .toMatchObject({ outcome: 'not_direct', reason: 'NEGATION' });

    const overValue = 'q'.repeat(8193);
    expect(guardBlocked(overValue)).toBe(true);
    expect(guardBlocked('q'.repeat(8000))).toBe(false);
    const valueCap = classifyB1Evidence('I use VS Code', overValue);
    expect({ outcome: valueCap.outcome, reason: valueCap.reason, capped: valueCap.scope.capped })
      .toEqual({ outcome: 'not_direct', reason: 'VALUE_IN_BLOCKED_CLAUSE', capped: false });
    expect(valueCap.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
    const overText = classifyB1Evidence(`I use ${overValue}`, 'VS Code');
    expect({ outcome: overText.outcome, reason: overText.reason, blockers: overText.blockers.length, capped: overText.scope.capped })
      .toEqual({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', blockers: 0, capped: true });
    const bothOver = classifyB1Evidence(`I use ${overValue}`, overValue);
    expect({ outcome: bothOver.outcome, reason: bothOver.reason, blockers: bothOver.blockers.length })
      .toEqual({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', blockers: 0 });

    const text = 'I use VS Code';
    const chunk = makeChunk(text, 'm_q11_s1');
    const rawEvidence = [{ sourceChunkId: chunk.sourceChunkId, messageId: chunk.messageId, quote: text, quoteKind: 'quote' }];
    const ok = resolveCandidateEvidence(rawEvidence, [chunk], {
      agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: true,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const meta = ok.evidence[0]!.meta;
      expect(meta.unicodeVersion).toBe(B1_NORMALIZATION_UNICODE_VERSION);
      expect(meta.normalizationVersion).toBe(B1_NORMALIZATION_VERSION);
      const span = {
        spanStart: meta.spanStart, spanEnd: meta.spanEnd, quoteLength: meta.quoteLength,
        quoteHash: String(meta.quoteHash), normalizationVersion: meta.normalizationVersion, unicodeVersion: meta.unicodeVersion,
      };
      expect(verifyQuoteSpan(text, span)).toBe(true);
      expect(verifyQuoteSpan(text, { ...span, unicodeVersion: '17.0' })).toBe(false);
      expect(verifyQuoteSpan(text, { ...span, quoteHash: '0'.repeat(64) })).toBe(false);
      expect(verifyQuoteSpan(text, { ...span, spanStart: span.spanStart + 1 })).toBe(false);
    }
    expect(resolveCandidateEvidence(rawEvidence, [chunk], {
      agentId: 'opencode', detailDomain: 'editor', threadId: 'th_b1', runtimeUnicodeSupported: false,
    })).toEqual({ ok: false, reason: 'evidence_unicode_unsupported' });
    expect(B1_NORMALIZATION_UNICODE_VERSION).toBe('15.1.0');
    expect(B1_NORMALIZATION_VERSION).toBe('nfkc-utf16-v1');
    expect(normalizeB1RuntimeSupported('15.1.0')).toBe(true);
    expect(normalizeB1RuntimeSupported('15.1')).toBe(true);
    expect(normalizeB1RuntimeSupported('17.0')).toBe(false);
    expect(normalizeB1RuntimeSupported()).toBe(normalizeUnicodeVersionString(process.versions.unicode) === '15.1.0');
  });

  it('keeps short/full parity, monotonicity, neighbor isolation and role-policy order independence', () => {
    let parityChecks = 0;
    for (const value of ['zephyr-42', 'Café-2037', 'canvas', 'Visual Studio Code', 'John张三']) {
      for (const render of [
        (v: string) => `I use ${v}`,
        (v: string) => `My editor is ${v}`,
        (v: string) => `The theme I recommend is ${v}`,
        (v: string) => `I think I use ${v}`,
      ]) {
        const text = render(value);
        const start = text.lastIndexOf(value);
        const full = classifyB1Evidence(text, value);
        const short = classifyB1Evidence(value, value, {
          chunk: { text }, quoteKind: 'quote', meta: { spanStart: start, spanEnd: start + value.length },
        });
        expect({ value, text, full: full.outcome, short: short.outcome })
          .toMatchObject({ full: 'direct', short: 'direct' });
        expect(short.ruleId).toBe(full.ruleId);
        expect(short.supports).toEqual(full.supports);
        expect(short.blockers).toEqual(full.blockers);
        expect(resolveQuoteContext({
          quote: value, quoteKind: 'quote', chunk: { text }, meta: { spanStart: start, spanEnd: start + value.length },
        })).toContain(text);
        parityChecks += 1;
      }
    }
    expect(parityChecks).toBe(20);

    const neighbor = '> John said hello\n\nMy editor is VS Code';
    const quote = 'My editor is VS Code';
    const start = neighbor.indexOf(quote);
    expect(classifyB1Evidence(quote, 'VS Code', {
      chunk: { text: neighbor }, quoteKind: 'quote', meta: { spanStart: start, spanEnd: start + quote.length },
    })).toMatchObject({ outcome: 'direct', ruleId: 'b1-auth-v1:S2_SELF_POSSESSIVE' });
    const base = 'My editor is VS Code';
    for (const extra of ['John chose it.', "John's decision.", 'My friend works at Google.']) {
      const combined = `${base}. ${extra}`;
      expect(classifyB1Evidence(combined, 'VS Code').outcome).not.toBe('direct');
      expect(classifyB1Directness(combined, 'VS Code').trusted).toBe(false);
      expect(evaluateRole('preference', combined, combined, 'VS Code').ok).toBe(false);
    }

    let monotoneChecks = 0;
    for (const seed of [0x0b1f2026, 0x61f764a5, 0x51f7f00d]) {
      const random = mulberry32(seed);
      const value = `zephyr-${Math.floor(random() * 1000)}`;
      const name = ['zara', 'milo', 'linh', 'omar'][Math.floor(random() * 4)]!;
      const bases: Array<[string, string, 'assertion' | 'skill']> = [
        [`I use ${value}`, value, 'assertion'],
        [`My editor is ${value}`, value, 'assertion'],
        [`我的编辑器是 ${value}`, value, 'assertion'],
        [`请记住以后使用 ${value} 编辑`, value, 'skill'],
      ];
      for (const [baseText, val, profile] of bases) {
        expect(classifyB1Evidence(baseText, val, { profile }).outcome).toBe('direct');
        const perturbations = [
          `${name} recommends ${val}`,
          `${name} recommends it. ${baseText}`,
          `${baseText}. ${name} recommended it.`,
          `${name} said ${baseText}`,
          `${baseText} because ${name} makes it easy`,
          `I don't use ${val}`,
          `I might use ${val}`,
          `I used to use ${val}`,
        ];
        for (const text of perturbations) {
          const decision = classifyB1Evidence(text, val, { profile });
          expect({ seed, text, outcome: decision.outcome }).toMatchObject({
            outcome: expect.not.stringMatching(/^direct$/u),
          });
          expect(classifyB1Directness(text, val).trusted).toBe(false);
          const roleText = profile === 'skill' ? text : text;
          expect(evaluateRole(profile === 'skill' ? 'skill' : 'preference', roleText, roleText, val).ok).toBe(false);
          monotoneChecks += 1;
        }
      }
    }
    expect(monotoneChecks).toBe(96);

    const text = 'I use VS Code';
    const first = classifyB1Evidence(text, 'VS Code');
    expect(classifyB1Evidence(text, 'VS Code')).toEqual(first);
    expect(classifyB1Evidence(text, 'VS Code')).toEqual(first);
    const chunkA = makeChunk(text, 'm_order_a');
    const chunkB = makeChunk(text, 'm_order_b');
    const evidenceA = { sourceChunkId: chunkA.sourceChunkId, messageId: chunkA.messageId, role: 'user' as const, quote: text, quoteKind: 'quote' as const };
    const evidenceB = { sourceChunkId: chunkB.sourceChunkId, messageId: chunkB.messageId, role: 'user' as const, quote: text, quoteKind: 'quote' as const };
    const runOrder = (rawEvidence: unknown[]) => evaluateB1Candidate({
      kind: 'preference',
      content: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
      rawEvidence,
      chunks: [chunkA, chunkB],
      agentId: 'opencode', threadId: 'th_b1', extractor: 'host', modelExtractor: null,
      receivedAt: 1000, runtimeUnicodeSupported: true,
    });
    const orderAB = runOrder([evidenceA, evidenceB]);
    const orderBA = runOrder([evidenceB, evidenceA]);
    const pickOrder = (result: ReturnType<typeof runOrder>) => ({
      ok: result.ok,
      ...(result.ok ? { confirmation: result.confirmation, evidenceStatus: result.evidenceStatus } : {}),
    });
    expect(orderAB).toMatchObject({ ok: true, confirmation: 'explicit', evidenceStatus: 'verified' });
    expect(pickOrder(orderBA)).toEqual(pickOrder(orderAB));
  });

  it('runs deterministic untruncated Proxy token-index and field-read gates without wall-clock assertions', () => {
    const makeTokens = (n: number) => {
      const arr: Array<{ raw: string; norm: string; start: number; end: number; kind: 'word'; isValue: boolean }> = [];
      for (let index = 0; index < n; index += 1) {
        arr.push({
          raw: index % 2 === 0 ? 'qx' : 'qz',
          norm: index % 2 === 0 ? 'qx' : 'qz',
          start: index * 3,
          end: index * 3 + 2,
          kind: 'word',
          isValue: false,
        });
      }
      return arr;
    };
    const exact: number[] = [];
    for (const n of [500, 1000, 2000, 4000, 8000]) {
      let idxGets = 0;
      let fieldGets = 0;
      const elems = makeTokens(n).map((token) => new Proxy(token, {
        get(target, prop, receiver) { fieldGets += 1; return Reflect.get(target, prop, receiver); },
      }));
      const arrProxy = new Proxy(elems, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/u.test(prop)) idxGets += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      expect(b1SpanFindClosedCue(arrProxy, 0, n)).toBeNull();
      expect(idxGets).toBe(2 * n - 1);
      expect(fieldGets).toBe(9 * n - 2);
      exact.push(idxGets, fieldGets);
    }
    expect(exact).toEqual([999, 4498, 1999, 8998, 3999, 17998, 7999, 35998, 15999, 71998]);
    for (const sample of ["John's", 'John ’ s', 'Johnʼs', "don't", "don' t", "O'Brien", 'VS Code']) {
      const cleaned = sample.normalize('NFKC').normalize('NFKD').toLowerCase()
        .replace(/[\p{M}\p{Cf}\uFE0E\uFE0F]/gu, '').replace(/[’‘`´\u02bc\u2032]/gu, "'");
      const refHit = /'\s*s(?![\p{L}\p{N}])/u.test(cleaned) || /n'\s*t(?!\p{L})/u.test(cleaned);
      expect(b1TextHasPossessiveCue(sample)).toBe(refHit);
    }
    const tokens = tokenizeB1Capped('I use VS Code').tokens;
    markB1ValueOverlay(tokens, 'VS Code');
    expect(tokens.filter((token) => token.isValue).map((token) => token.raw).join(' ')).toBe('VS Code');
  });
});
