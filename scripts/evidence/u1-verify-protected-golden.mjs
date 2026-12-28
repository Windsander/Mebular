// U1 ProtectedGolden 59-vector regression gate (frozen G0-D samples) on formal dist + baseline parity.
import path from 'node:path';
import { ROOT, canonical, loadBaselineAll, loadCandidateAll, n1DecisionToBaselineEquiv, readJson, sha256Text, writeReport } from './u1-verify-lib.mjs';

const vectorsFile = path.join(ROOT, 'scripts/evidence/protected-golden-vectors.json');
const data = readJson(vectorsFile);
const expectedVectorsHash = 'cf490b5f518ed0cbdc09886c55b7b563f24d2d0efd6acd073d803c5cf90f8a8f';
const computedVectorsHash = sha256Text(canonical(data.vectors));
const base = loadBaselineAll();
const cand = await loadCandidateAll();

const semanticOf = (decision) => ({
  outcome: decision.outcome,
  reason: decision.reason,
  ruleId: decision.ruleId,
  blockerCodes: decision.blockers.map((b) => b.code),
  supportCodes: decision.supports.map((s) => s.code),
});

const failures = [];
let checked = 0;
let baseFailed = 0;
for (const vector of data.vectors) {
  checked += 1;
  const args = vector.ctx
    ? [vector.text, vector.hasValue ? vector.value : undefined, vector.ctx]
    : [vector.text, vector.hasValue ? vector.value : undefined];
  const candDecisionRaw = cand.ev.classifyEvidence(...args);
  const candDecision = n1DecisionToBaselineEquiv(candDecisionRaw);
  const candSemantic = semanticOf(candDecision);
  if (canonical(candSemantic) !== canonical(vector.expectedSemantic)) {
    failures.push({ id: vector.id, kind: 'candidate-mismatch', expected: vector.expectedSemantic, got: candSemantic });
  }
  const baseDecision = base.ev.classifyB1Evidence(...args);
  const baseSemantic = semanticOf(baseDecision);
  if (canonical(baseSemantic) !== canonical(vector.expectedSemantic)) {
    baseFailed += 1;
    failures.push({ id: vector.id, kind: 'baseline-mismatch', expected: vector.expectedSemantic, got: baseSemantic });
  }
  if (canonical(candDecision) !== canonical(baseDecision)) {
    failures.push({ id: vector.id, kind: 'n1-equivalence-mismatch', base: baseDecision, candidate: candDecision, candidateRaw: candDecisionRaw });
  }
}

const report = {
  schemaVersion: 'u1-protected-golden-verification-v1',
  vectorsFile: 'scripts/evidence/protected-golden-vectors.json',
  vectorCount: data.vectors.length,
  vectorsHashExpected: expectedVectorsHash,
  vectorsHashComputed: computedVectorsHash,
  vectorsHashMatches: computedVectorsHash === expectedVectorsHash,
  checkedCount: checked,
  failedCount: failures.length,
  baselineFailedCount: baseFailed,
  failures: failures.slice(0, 20),
  pass: data.vectors.length === 59 && checked === 59 && computedVectorsHash === expectedVectorsHash && failures.length === 0,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/protected-golden-verification.json', report);
console.log(JSON.stringify({ pass: report.pass, checked: report.checkedCount, failed: report.failedCount, vectorsHashMatches: report.vectorsHashMatches, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
