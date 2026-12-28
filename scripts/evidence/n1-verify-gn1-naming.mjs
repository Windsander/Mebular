#!/usr/bin/env node
// N1 G-N1 executable naming gate (AST-based) for the formal 0.4.0 U1/N1 repository tree.
// Mirrors G0-H tools/verify-gn1-naming.mjs 10 checks against evidence sources/tests and embedded seed packs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const ts = require('typescript');
const sha256Buf = (b) => crypto.createHash('sha256').update(b).digest('hex');
const results = [];
const check = (id, pass, detail) => results.push({ id, pass: Boolean(pass), detail: typeof detail === 'string' ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600) });

const memSrc = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
const srcFilesRel = ['evidence.ts', ...fs.readdirSync(path.join(memSrc, 'evidence')).filter((f) => f.endsWith('.ts')).map((f) => 'evidence/' + f),
  ...fs.readdirSync(path.join(memSrc, 'evidence/lexicon')).filter((f) => f.endsWith('.ts')).map((f) => 'evidence/lexicon/' + f)].sort();
const testDir = path.join(ROOT, 'packages/memory-runtime/tests/sidecar');
const testFilesRel = fs.readdirSync(testDir).filter((f) => f.endsWith('.ts')).sort().map((f) => f);

const allScanAbs = [...srcFilesRel.map((r) => path.join(memSrc, r)), ...testFilesRel.map((r) => path.join(testDir, r))];
const manifestLines = allScanAbs.map((p) => `${path.relative(ROOT, p)}:${sha256Buf(fs.readFileSync(p))}`).sort();
const scannedFilesManifestHash = sha256Buf(Buffer.from(manifestLines.join('\n') + '\n', 'utf8'));

const hasExportMod = (n) => Boolean(n.modifiers && n.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

// 1. Zero exported identifiers starting with B1/b1 in evidence source files (adapters AND lexicon cores):
const exportedB1 = [];
const topConstB1 = [];
const exportAliasesAsB1 = [];
for (const rel of srcFilesRel) {
  const p = path.join(memSrc, rel);
  const txt = fs.readFileSync(p, 'utf8');
  const sf = ts.createSourceFile(rel, txt, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        if (/^(?:B1|b1)/.test(el.name.text)) exportedB1.push(`${rel}:export{${el.name.text}}`);
        if (/^(?:B1|b1)/.test(el.name.text) || (el.propertyName && /^(?:B1|b1)/.test(el.propertyName.text))) exportAliasesAsB1.push(`${rel}:${el.name.text}`);
      }
    }
    if (hasExportMod(st)) {
      if ((ts.isFunctionDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isClassDeclaration(st)) && st.name && /^(?:B1|b1)/.test(st.name.text)) {
        exportedB1.push(`${rel}:${st.name.text}`);
      }
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) if (/^(?:B1|b1)/.test(d.name.getText(sf))) exportedB1.push(`${rel}:${d.name.getText(sf)}`);
      }
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const dn = d.name.getText(sf);
        if (/^(?:B1|b1)/.test(dn)) topConstB1.push(`${rel}:${dn}`);
      }
    }
  }
}
check('G-N1.zero-exported-B1-b1-identifiers-in-evidence-sources', exportedB1.length === 0, { count: exportedB1.length, samples: exportedB1.slice(0, 15) });
check('G-N1.zero-top-level-B1-b1-const-variable-names-in-evidence-sources', topConstB1.length === 0, { count: topConstB1.length, samples: topConstB1.slice(0, 15) });
check('G-N1.zero-export-as-B1-legacy-aliases', exportAliasesAsB1.length === 0, { count: exportAliasesAsB1.length });

// 2. Role test topConstNames expectation array has ZERO B1/b1 strings & 5 named old constants appear in ZERO test files:
const FIVE_OLD = ['B1_AUTH_CONTEXT_WINDOW_CHARS', 'B1_VALUE_BLOCKED_CATEGORIES', 'B1_VALUE_BLOCKED_PHRASE_CATEGORIES', 'B1_GLUED_BLOCKED_CATEGORIES', 'B1_CANONICAL_CUES'];
const fiveOldInTests = [];
for (const tf of testFilesRel) {
  const txt = fs.readFileSync(path.join(testDir, tf), 'utf8');
  for (const old of FIVE_OLD) if (txt.includes(old)) fiveOldInTests.push(`${tf}:${old}`);
}
check('G-N1.five-previously-flagged-B1-const-names-absent-from-all-N1-tests', fiveOldInTests.length === 0, { count: fiveOldInTests.length, list: fiveOldInTests });

const roleTestTxt = fs.readFileSync(path.join(testDir, 'b1-evidence-role.test.ts'), 'utf8');
const roleSf = ts.createSourceFile('role.test.ts', roleTestTxt, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const topConstExpectedStrings = [];
const visitRole = (n) => {
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'toEqual') {
    const exprText = n.expression.getText(roleSf);
    if (exprText.includes('topConstNames') && n.arguments.length === 1) {
      let arrNode = n.arguments[0];
      if (ts.isCallExpression(arrNode) && ts.isPropertyAccessExpression(arrNode.expression) && arrNode.expression.name.text === 'sort') arrNode = arrNode.expression.expression;
      if (ts.isArrayLiteralExpression(arrNode)) {
        for (const el of arrNode.elements) if (ts.isStringLiteral(el)) topConstExpectedStrings.push(el.text);
      }
    }
  }
  ts.forEachChild(n, visitRole);
};
visitRole(roleSf);
const topConstB1Expected = topConstExpectedStrings.filter((s) => /^(?:B1|b1)/.test(s));
check('G-N1.role-test-topConstNames-expected-array-contains-zero-B1-b1-names',
  topConstExpectedStrings.length > 20 && topConstB1Expected.length === 0,
  { expectedCount: topConstExpectedStrings.length, b1Entries: topConstB1Expected });

// 3. Public rulePrefix / seed grammarVersion strings in N1 sources & embedded packs:
const badPublicStrings = [];
const preimageDomainAllowlistHits = [];
for (const abs of allScanAbs) {
  const txt = fs.readFileSync(abs, 'utf8');
  const sf = ts.createSourceFile(abs, txt, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (n) => {
    if (ts.isStringLiteral(n)) {
      if (n.text === 'b1-auth-v1:') badPublicStrings.push(`${path.basename(abs)}:b1-auth-v1:`);
      const isFrozenPreVar = n.text === 'b1-evidence-grammar-v4' && n.parent && ts.isVariableDeclaration(n.parent) && n.parent.name.getText(sf) === 'frozenPreimageDomain';
      if (n.text === 'b1-evidence-grammar-v4' && !isFrozenPreVar) badPublicStrings.push(`${path.basename(abs)}:b1-evidence-grammar-v4`);
      if (n.text === 'b1-evidence-grammar-v4\n') preimageDomainAllowlistHits.push(path.basename(abs));
      if (n.text === 'b1-evidence-grammar-v4' && n.parent && ts.isVariableDeclaration(n.parent) && n.parent.name.getText(sf) === 'frozenPreimageDomain') {
        preimageDomainAllowlistHits.push(path.basename(abs) + ':frozenPreimageDomain-var');
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
check('G-N1.zero-public-b1-auth-v1-or-b1-evidence-grammar-v4-string-literals-only-frozen-preimage-domain-allowed',
  badPublicStrings.length === 0 && preimageDomainAllowlistHits.length >= 1,
  { badPublicStrings, preimageDomainLiteralFileCount: preimageDomainAllowlistHits.length, allowlist: "exact frozen hash preimage domain 'b1-evidence-grammar-v4\\n' only" });

const spTxt = fs.readFileSync(path.join(memSrc, 'evidence/lexicon/seed-packs.ts'), 'utf8');
const mP = /export const SEED_PACKS: LexiconPack\[\] = JSON\.parse\(("(?:[^"\\]|\\.)*")\);/.exec(spTxt);
const embeddedPacks = JSON.parse(JSON.parse(mP[1]));
check('G-N1.N1-embedded-seed-packs-compatibility-generic-values-and-KEEP-trustPolicyVersion',
  embeddedPacks.length === 3 && embeddedPacks.every((p) => p.compatibility.rulePrefix === 'evidence-auth-v1:' && p.compatibility.grammarVersion === 'evidence-grammar-v4' && p.compatibility.trustPolicyVersion === 'b1-trust-v1' && p.compatibility.grammarHash === '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'),
  embeddedPacks.map((p) => [p.packId, p.compatibility.rulePrefix, p.compatibility.grammarVersion, p.compatibility.trustPolicyVersion]));

// 4. Mapping table completeness & zero collisions & no legacy alias:
const nm = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/evidence/n1-naming-mapping-table.json'), 'utf8'));
const byOld = new Map(nm.symbolMappings.map((r) => [r.oldName, r]));
const fiveMappedOk = FIVE_OLD.every((old) => byOld.has(old) && byOld.get(old).action === 'rename-in-N1' && byOld.get(old).keepLegacyAlias === false && byOld.get(old).newName.startsWith('EVIDENCE_'));
const allRenameNoAlias = nm.symbolMappings.filter((r) => r.action === 'rename-in-N1').every((r) => r.keepLegacyAlias === false && !r.newName.includes('B1') && !r.newName.startsWith('b1'));
check('G-N1.naming-mapping-table-includes-all-5-flagged-consts-and-zero-collision-no-alias',
  fiveMappedOk && allRenameNoAlias && nm.summary.collisionsAmongNewNames === 0 && nm.summary.symbolsToRenameInN1 >= 189,
  { total: nm.summary.totalDistinctSymbolsInventoried, rename: nm.summary.symbolsToRenameInN1, keep: nm.summary.symbolsAlreadyGenericKeepName, collisions: nm.summary.collisionsAmongNewNames, fiveMappedOk });

// 5. Protected non-role-policy files byte-identical to 5f55d1d3; role-policy identifier codemod applied:
const prot = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/evidence/zero-change-protected-files.json'), 'utf8'));
const badProt = [];
const protectedAudit = [];
const INTEGRATION_REL = 'tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs';
const INTEGRATION_W1_SHA = '4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9';
const INTEGRATION_N1_SHA = '3fa9bf2b626c6044fac1f0a845a147ebdf622a6daeb92393dc1e29be276b85b2';
for (const f of prot.files) {
  const p = path.join(ROOT, f.path);
  if (!fs.existsSync(p)) { badProt.push(f.path + ':missing'); continue; }
  const bytes = fs.readFileSync(p);
  const h = sha256Buf(bytes);
  if (f.path.endsWith('/role-policy.ts')) {
    if (h === f.sha256At5f55d1d3) badProt.push('role-policy.ts:unexpectedly-unchanged');
    protectedAudit.push({ path: f.path, policy: 'identifier-only-rename-in-N1', before: f.sha256At5f55d1d3, after: h });
  } else if (f.path === INTEGRATION_REL) {
    const reverse = bytes.toString('utf8')
      .replaceAll('computeEvidenceSourceChunkId', 'computeB1SourceChunkId')
      .replaceAll('evaluateEvidenceCandidate', 'evaluateB1Candidate');
    const reverseSha = sha256Buf(Buffer.from(reverse, 'utf8'));
    if (h === f.sha256At5f55d1d3) badProt.push('b1-pr2-integration:unexpectedly-unchanged');
    if (h !== INTEGRATION_N1_SHA) badProt.push('b1-pr2-integration:after-sha-mismatch');
    if (f.sha256At5f55d1d3 !== INTEGRATION_W1_SHA) badProt.push('b1-pr2-integration:before-pin-mismatch');
    if (reverseSha !== INTEGRATION_W1_SHA) badProt.push('b1-pr2-integration:reverse-projection-mismatch');
    protectedAudit.push({ path: f.path, policy: 'identifier-only-rename-in-N1-per-CD-N1-01', before: f.sha256At5f55d1d3, after: h, reverseProjectionSha256: reverseSha, reverseMatchesW1Patched: reverseSha === INTEGRATION_W1_SHA });
  } else if (h !== f.sha256At5f55d1d3) {
    badProt.push(f.path + ':sha-changed');
  }
}
check('G-N1.N1-9-non-role-policy-protected-files-sha-unchanged-role-policy-codemod-applied', badProt.length === 0, { badProt, protectedAudit });

// 6. Post-N1 schema enum/const simulation: after N1 rulePrefix const + grammarVersion const rename, 0 b1 values in schema enum/const:
const schemaU1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/evidence/n1-unified-lexicon-v4.schema.json'), 'utf8'));
const schemaN1 = JSON.parse(JSON.stringify(schemaU1));
schemaN1.definitions.pack.properties.compatibility.properties.rulePrefix.const = 'evidence-auth-v1:';
schemaN1.definitions.pack.properties.compatibility.properties.grammarVersion.const = 'evidence-grammar-v4';
const n1EnumConstB1 = [];
const walkEc = (o, p = '$') => {
  if (Array.isArray(o)) { o.forEach((x, i) => walkEc(x, `${p}[${i}]`)); return; }
  if (o && typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) {
      if (k === 'enum' || k === 'const') {
        for (const x of (Array.isArray(v) ? v : [v])) if (typeof x === 'string' && /b1-|B1_|b1_|b1\./.test(x)) n1EnumConstB1.push(`${p}.${k}=${x}`);
      }
      walkEc(v, `${p}.${k}`);
    }
  }
};
walkEc(schemaN1);
check('G-N1.post-N1-schema-enum-const-simulated-zero-b1-values', n1EnumConstB1.length === 0, n1EnumConstB1);

const failed = results.filter((r) => !r.pass);
const report = {
  pass: failed.length === 0,
  sandbox: 'repo-formal-n1',
  totalChecks: results.length,
  passedChecks: results.length - failed.length,
  failedChecks: failed.length,
  failedItems: failed,
  results,
  scannedSourceFileCount: srcFilesRel.length,
  scannedTestFileCount: testFilesRel.length,
  scannedFilesManifestHash,
  testFileSha256: sha256Buf(fs.readFileSync(path.join(testDir, 'b1-evidence-role.test.ts'))),
  mappingTableSha256: sha256Buf(fs.readFileSync(path.join(ROOT, 'scripts/evidence/n1-naming-mapping-table.json'))),
  schemaSha256: sha256Buf(fs.readFileSync(path.join(ROOT, 'scripts/evidence/n1-unified-lexicon-v4.schema.json'))),
};
const outDir = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/n1');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, 'gn1-naming-gate-report.json');
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: report.pass, totalChecks: report.totalChecks, failedChecks: report.failedChecks, failedItems: report.failedItems, scannedFilesManifestHash, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
