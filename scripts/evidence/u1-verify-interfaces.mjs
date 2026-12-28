// U1 public interface freeze proof: facade 24 functions / decision 10 functions .length, 8-field frozen decision.
import path from 'node:path';
import { ROOT, loadBaselineAll, loadCandidateAll, writeReport } from './u1-verify-lib.mjs';

const base = loadBaselineAll();
const cand = await loadCandidateAll();
const facadeFns = [
  ['evidenceContentHashHex', 'b1ContentHashHex', 1], ['buildEvidenceChunkIndex', 'buildB1ChunkIndex', 2],
  ['candidateValueMatchesQuote', 'candidateValueMatchesQuote', 3], ['classifyEvidenceDirectness', 'classifyB1Directness', 3],
  ['classifyEvidence', 'classifyB1Evidence', 4], ['computeEvidenceSourceChunkId', 'computeB1SourceChunkId', 1],
  ['ensureEvidenceMetaNoQuote', 'ensureEvidenceMetaNoQuote', 1], ['evidenceBlockBytes', 'evidenceBlockBytes', 1],
  ['hasPastedExternalContent', 'hasPastedExternalContent', 3], ['isEvidenceStage2Output', 'isB1Stage2Output', 1],
  ['isDirectUserStatementContext', 'isDirectUserStatementContext', 3], ['isMessageIdAmbiguous', 'isMessageIdAmbiguous', 3],
  ['isUserDirectiveQuote', 'isUserDirectiveQuote', 1], ['parseEvidenceStage2Output', 'parseB1Stage2Output', 1],
  ['quoteLimitsOk', 'quoteLimitsOk', 1], ['quoteSpanCodes', 'quoteSpanCodes', 1],
  ['resolveCandidateEvidence', 'resolveCandidateEvidence', 3], ['resolveQuoteContext', 'resolveQuoteContext', 1],
  ['routeUndecided', 'routeUndecided', 1], ['sanitizeEvidenceInput', 'sanitizeB1EvidenceInput', 1],
  ['stage2OutputCanGrantExplicit', 'stage2OutputCanGrantExplicit', 1], ['validateEvidenceChunkForEvidence', 'validateB1ChunkForEvidence', 2],
  ['validateEvidenceMetaShape', 'validateEvidenceMetaShape', 1], ['validateSkillEvidence', 'validateSkillEvidence', 1],
];
const decisionFns = [
  ['evidenceDirectiveSlotMatchesSkillCandidate', 'b1DirectiveSlotMatchesSkillCandidate', 2],
  ['classifyEvidenceDirectness', 'classifyB1Directness', 3], ['classifyEvidence', 'classifyB1Evidence', 4],
  ['hasPastedExternalContent', 'hasPastedExternalContent', 3], ['isDirectSkillEvidenceContext', 'isB1DirectSkillContext', 1],
  ['isEvidenceStage2Output', 'isB1Stage2Output', 1], ['isDirectUserStatementContext', 'isDirectUserStatementContext', 3],
  ['parseEvidenceStage2Output', 'parseB1Stage2Output', 1], ['routeUndecided', 'routeUndecided', 1],
  ['stage2OutputCanGrantExplicit', 'stage2OutputCanGrantExplicit', 1],
];
const facadeChecks = facadeFns.map(([genericName, u1Name, expectedLength]) => ({
  genericName, u1Name, expectedLength,
  baselineLength: typeof base.ev[u1Name] === 'function' ? base.ev[u1Name].length : null,
  candidateLength: typeof cand.ev[u1Name] === 'function' ? cand.ev[u1Name].length : null,
  pass: typeof cand.ev[u1Name] === 'function' && cand.ev[u1Name].length === expectedLength
    && base.ev[u1Name]?.length === expectedLength,
}));
const decisionChecks = decisionFns.map(([genericName, u1Name, expectedLength]) => ({
  genericName, u1Name, expectedLength,
  baselineLength: typeof base.decision[u1Name] === 'function' ? base.decision[u1Name].length : null,
  candidateLength: typeof cand.decision[u1Name] === 'function' ? cand.decision[u1Name].length : null,
  pass: typeof cand.decision[u1Name] === 'function' && cand.decision[u1Name].length === expectedLength
    && base.decision[u1Name]?.length === expectedLength,
}));
const decision = cand.ev.classifyB1Evidence('I use VS Code', 'VS Code');
const fields = Object.keys(decision);
const expectedFields = ['outcome', 'ruleId', 'reason', 'blockers', 'supports', 'scope', 'grammarVersion', 'grammarHash'];
const shapePass = JSON.stringify(fields) === JSON.stringify(expectedFields)
  && Object.isFrozen(decision) && Object.isFrozen(decision.blockers) && Object.isFrozen(decision.supports) && Object.isFrozen(decision.scope)
  && decision.blockers.every((b) => Object.isFrozen(b)) && decision.supports.every((s) => Object.isFrozen(s));
const directnessOnlyNotFacade = !Object.prototype.hasOwnProperty.call(cand.ev, 'b1DirectiveSlotMatchesSkillCandidate')
  && !Object.prototype.hasOwnProperty.call(cand.ev, 'isB1DirectSkillContext')
  && typeof cand.decision.b1DirectiveSlotMatchesSkillCandidate === 'function'
  && typeof cand.decision.isB1DirectSkillContext === 'function';
const seedValuesPass = decision.grammarVersion === 'b1-evidence-grammar-v4'
  && decision.grammarHash === '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'
  && decision.ruleId.startsWith('b1-auth-v1:');
const pass = facadeChecks.every((c) => c.pass) && decisionChecks.every((c) => c.pass)
  && shapePass && directnessOnlyNotFacade && seedValuesPass;
const report = {
  schemaVersion: 'u1-interfaces-freeze-verification-v1',
  facadePublicFunctionCount: facadeFns.length,
  decisionPublicFunctionCount: decisionFns.length,
  facadeChecks,
  decisionChecks,
  decisionShape: { fields, expectedFields, shapePass },
  decisionOnlyExportsNotOnFacade: directnessOnlyNotFacade,
  seedO1Values: { grammarVersion: decision.grammarVersion, grammarHash: decision.grammarHash, ruleId: decision.ruleId, pass: seedValuesPass },
  pass,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/interfaces-verification.json', report);
console.log(JSON.stringify({ pass, facadeCount: facadeFns.length, decisionCount: decisionFns.length, shapePass, directnessOnlyNotFacade, seedValuesPass, report: path.relative(ROOT, out) }, null, 2));
process.exit(pass ? 0 : 1);
