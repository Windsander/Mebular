// PR-4 tokenizer replaceable narrow segmenter port: static gates, facade and
// arity pins, fixed matrix + deterministic >=30,000 Unicode byte-equivalence
// between the default adapter/port entry points and the frozen tokenizer.
import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as tokenizerModule from '../../src/sidecar/evidence/tokenizer.ts';
import * as evidenceModule from '../../src/sidecar/evidence.ts';

const TOKENIZER_SOURCE_PATH = fileURLToPath(new URL('../../src/sidecar/evidence/tokenizer.ts', import.meta.url));
const EVIDENCE_SOURCE_PATH = fileURLToPath(new URL('../../src/sidecar/evidence.ts', import.meta.url));
const TOKENIZER_SOURCE = readFileSync(TOKENIZER_SOURCE_PATH, 'utf8');
const EVIDENCE_SOURCE = readFileSync(EVIDENCE_SOURCE_PATH, 'utf8');
const TOKENIZER_SF = ts.createSourceFile('tokenizer.ts', TOKENIZER_SOURCE, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const EVIDENCE_SF = ts.createSourceFile('evidence.ts', EVIDENCE_SOURCE, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function byteEqualJson(left, right) {
  const a = Buffer.from(JSON.stringify(left), 'utf8');
  const b = Buffer.from(JSON.stringify(right), 'utf8');
  return Buffer.compare(a, b) === 0;
}

function callOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error: `${error?.name ?? 'Error'}:${error?.message ?? String(error)}` };
  }
}

function sameCallOutcome(left, right) {
  return JSON.stringify(callOutcome(left)) === JSON.stringify(callOutcome(right));
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CORPUS_ATOMS = [
  'a', 'b', 'z', 'A', 'Z', '0', '7', ' ', '\n', '\t', ',', '.', '!', '?', ':', ';', '-', '_', '/', '\\',
  "'", '"', '(', ')', '[', ']', '{', '}',
  '中', '文', '编', '辑', '器', '测', '试',
  '😀', '🚀', '🧑', '💻', '👩', '🏽', '👨', '👧', '👦',
  '\u200D', '\uFE0F', '\u0301', '\u0308', '\u2019', '\u2018', '\u201C', '\u201D',
  '\uFF21', '\uFF41', '\uFF10', '\u3000', '\u1100', '\u1161', '\uAC00', '\u00E9', '\u00DF',
];

function pseudoRandomUnicodeCorpus(count, seed = 0x5EED1234) {
  const rng = mulberry32(seed);
  const strings = [];
  const coverage = { cjk: 0, emoji: 0, zwj: 0, variation: 0, curlyQuote: 0, combining: 0, fullwidth: 0, hangulJamo: 0 };
  for (let index = 0; index < count; index += 1) {
    const length = Math.floor(rng() * 20);
    let text = '';
    for (let part = 0; part < length; part += 1) {
      const atom = CORPUS_ATOMS[Math.floor(rng() * CORPUS_ATOMS.length)];
      text += atom;
      if (/[\u3400-\u9fff]/u.test(atom)) coverage.cjk += 1;
      if (/\p{Extended_Pictographic}/u.test(atom)) coverage.emoji += 1;
      if (atom === '\u200D') coverage.zwj += 1;
      if (atom === '\uFE0F') coverage.variation += 1;
      if (atom === '\u2019' || atom === '\u2018' || atom === '\u201C' || atom === '\u201D') coverage.curlyQuote += 1;
      if (atom === '\u0301' || atom === '\u0308') coverage.combining += 1;
      if (atom === '\uFF21' || atom === '\uFF41' || atom === '\uFF10' || atom === '\u3000') coverage.fullwidth += 1;
      if (atom === '\u1100' || atom === '\u1161') coverage.hangulJamo += 1;
    }
    strings.push(text);
  }
  return { strings, coverage };
}

describe('PR-4 evidence segmenter port static gates and export surface', () => {
  it('keeps tokenizer export declarations 30 / runtime 24, facade 24 functions / 37 runtime, and arity pins', () => {
    const exports = [];
    let importCount = 0;
    let topConstCount = 0;
    for (const statement of TOKENIZER_SF.statements) {
      if (ts.isImportDeclaration(statement)) importCount += 1;
      if (ts.isVariableStatement(statement)) {
        topConstCount += statement.declarationList.declarations.length;
      }
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        const exported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
        if (exported) exports.push({ kind: 'function', name: statement.name.text, node: statement });
      }
      if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
        const exported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
        if (exported) exports.push({ kind: 'type', name: statement.name.text, node: statement });
      }
    }
    expect(importCount).toBe(2);
    expect(topConstCount).toBe(4);
    expect(exports.filter((entry) => entry.kind === 'type').map((entry) => entry.name).sort()).toEqual([
      'ClosedCueMatch', 'DelimiterScan', 'EvidenceCjkPrefixResolver', 'EvidenceSegmenterPort', 'Token', 'TokenKind',
    ]);
    expect(exports.filter((entry) => entry.kind === 'function')).toHaveLength(24);
    expect(exports).toHaveLength(30);

    const newFunctions = ['createDefaultEvidenceSegmenter', 'createEvidenceSegmenterPort', 'tokenizeEvidenceWithPort', 'normalizeEvidenceTokenNormWithPort'];
    for (const name of newFunctions) {
      const entry = exports.find((candidate) => candidate.kind === 'function' && candidate.name === name);
      expect(entry).toBeTruthy();
      const node = entry.node;
      const literals = [];
      collectStrings(node, literals);
      expect({ name, literals }).toMatchObject({ name, literals: [] });
      const lineCount = TOKENIZER_SF.getLineAndCharacterOfPosition(node.end).line
        - TOKENIZER_SF.getLineAndCharacterOfPosition(node.getStart(TOKENIZER_SF)).line + 1;
      expect({ name, lineCount, bounded: lineCount <= 80 }).toMatchObject({ name, bounded: true });
    }

    const runtimeNames = runtimeExportNames(tokenizerModule);
    expect(runtimeNames).toHaveLength(24);
    expect(runtimeNames).toEqual([
      'consumeEvidenceLatinAtom', 'consumeEvidenceSymbolCluster', 'createDefaultEvidenceSegmenter',
      'createEvidenceSegmenterPort', 'evidenceSpanFindClosedCue', 'evidenceSpanHasClosedCue',
      'evidenceSpanHasLeadingDetArticleGlue', 'evidenceTextHasPossessiveCue', 'evidenceValueTextHasBlockedStructure',
      'foldEvidenceClosedToken', 'foldEvidenceSurfaceText', 'isEvidenceHanChar', 'isEvidenceP2DbOpaqueAtomV3',
      'markEvidenceValueOverlay', 'normalizeEvidencePossessiveSpacing', 'normalizeEvidenceTokenNorm',
      'normalizeEvidenceTokenNormWithPort', 'scanEvidenceDelimiters', 'tokenHasEvidenceGluedClosedStructure',
      'tokenIsGerundClosedVerb', 'tokenIsInflectedClosedVerb', 'tokenMatchesEvidenceGluedCategory',
      'tokenizeEvidenceCapped', 'tokenizeEvidenceWithPort',
    ].sort());
    expect(tokenizerModule.tokenizeEvidenceCapped.length).toBe(1);
    expect(tokenizerModule.createDefaultEvidenceSegmenter.length).toBe(0);
    expect(tokenizerModule.createEvidenceSegmenterPort.length).toBe(0);
    expect(tokenizerModule.tokenizeEvidenceWithPort.length).toBe(2);
    expect(tokenizerModule.normalizeEvidenceTokenNormWithPort.length).toBe(2);

    const facadeExports = runtimeExportNames(evidenceModule);
    expect(facadeExports).toHaveLength(37);
    const facadeFunctions = facadeExports.filter((name) => typeof evidenceModule[name] === 'function');
    expect(facadeFunctions).toHaveLength(24);
    const expectedLengths = {
      buildEvidenceChunkIndex: 2, candidateValueMatchesQuote: 3, classifyEvidence: 4, classifyEvidenceDirectness: 3,
      computeEvidenceSourceChunkId: 1, ensureEvidenceMetaNoQuote: 1, evidenceBlockBytes: 1, evidenceContentHashHex: 1,
      hasPastedExternalContent: 3, isDirectUserStatementContext: 3, isEvidenceStage2Output: 1, isMessageIdAmbiguous: 3,
      isUserDirectiveQuote: 1, parseEvidenceStage2Output: 1, quoteLimitsOk: 1, quoteSpanCodes: 1,
      resolveCandidateEvidence: 3, resolveQuoteContext: 1, routeUndecided: 1, sanitizeEvidenceInput: 1,
      stage2OutputCanGrantExplicit: 1, validateEvidenceChunkForEvidence: 2, validateEvidenceMetaShape: 1, validateSkillEvidence: 1,
    };
    expect([...facadeFunctions].sort()).toEqual(Object.keys(expectedLengths).sort());
    for (const [name, arity] of Object.entries(expectedLengths)) {
      expect({ name, arity: evidenceModule[name].length }).toMatchObject({ name, arity });
    }
    for (const name of newFunctions) {
      expect(Object.prototype.hasOwnProperty.call(evidenceModule, name)).toBe(false);
    }

    // Static gate non-loosening for tokenizer.ts: imports unchanged, no dynamic
    // IO/time/random/regex, section marker retained.
    expect(TOKENIZER_SOURCE).toContain('// §5 Tokenizer/segmenter');
    expect(TOKENIZER_SOURCE).not.toMatch(/new RegExp\(/u);
    expect(TOKENIZER_SOURCE).not.toMatch(/\b(?:Math\.random|Date\.now|new Date|process\.env|readFileSync|writeFileSync|fetch\()/u);
    const facadeExportNames = [];
    for (const statement of EVIDENCE_SF.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name
        && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        facadeExportNames.push(statement.name.text);
      }
    }
    expect(facadeExportNames.length).toBeGreaterThan(0);
  });

  it('compares default adapter and port entry points byte-for-byte on fixed matrix and >=30,000 Unicode corpus', () => {
    const defaultPort = tokenizerModule.createDefaultEvidenceSegmenter();
    const freshPort = tokenizerModule.createEvidenceSegmenterPort();
    const fixed = [
      '', 'I use VS Code 编辑器', '😀 I use VS Code', 'John’s editor', 'a '.repeat(300),
      '👨‍👩‍👧‍👦', 'e\u0301', 'ＡＢＣ１２３', '한글', '가', '\u1100\u1161', '“quote” ‘x’',
      'a\uFE0Fb', '👩🏽‍💻', '中文測試， punctuation.', 'a'.repeat(4096), '中'.repeat(512),
    ];
    const checkSample = (text) => {
      const expected = tokenizerModule.tokenizeEvidenceCapped(text);
      const adapter = defaultPort.tokenizeCapped(text);
      const viaFreshPort = freshPort.tokenizeCapped(text);
      const viaPort = tokenizerModule.tokenizeEvidenceWithPort(text, defaultPort);
      expect(byteEqualJson(adapter, expected)).toBe(true);
      expect(byteEqualJson(viaFreshPort, expected)).toBe(true);
      expect(byteEqualJson(viaPort, expected)).toBe(true);
      const expectedNorm = tokenizerModule.normalizeEvidenceTokenNorm(text);
      expect(defaultPort.normalizeTokenNorm(text)).toBe(expectedNorm);
      expect(freshPort.normalizeTokenNorm(text)).toBe(expectedNorm);
      expect(tokenizerModule.normalizeEvidenceTokenNormWithPort(text, defaultPort)).toBe(expectedNorm);
      if (text.length > 0) {
        expect(sameCallOutcome(
          () => defaultPort.consumeLatinAtom(text, 0),
          () => tokenizerModule.consumeEvidenceLatinAtom(text, 0),
        )).toBe(true);
        expect(sameCallOutcome(
          () => defaultPort.consumeSymbolCluster(text, 0),
          () => tokenizerModule.consumeEvidenceSymbolCluster(text, 0),
        )).toBe(true);
      }
      for (const ch of [...text].slice(0, 32)) {
        expect(defaultPort.isHanChar(ch)).toBe(tokenizerModule.isEvidenceHanChar(ch));
      }
    };
    for (const text of fixed) checkSample(text);

    const { strings, coverage } = pseudoRandomUnicodeCorpus(30_000);
    expect(strings).toHaveLength(30_000);
    for (const [key, count] of Object.entries(coverage)) {
      expect({ key, present: count > 0 }).toMatchObject({ key, present: true });
    }
    let samplesChecked = 0;
    for (const text of strings) {
      const expected = tokenizerModule.tokenizeEvidenceCapped(text);
      const adapter = defaultPort.tokenizeCapped(text);
      const viaPort = tokenizerModule.tokenizeEvidenceWithPort(text, defaultPort);
      if (!byteEqualJson(adapter, expected) || !byteEqualJson(viaPort, expected)) {
        throw new Error(`tokenizer byte-equivalence mismatch for sample ${samplesChecked}`);
      }
      if (defaultPort.normalizeTokenNorm(text) !== tokenizerModule.normalizeEvidenceTokenNorm(text)) {
        throw new Error(`tokenizer norm mismatch for sample ${samplesChecked}`);
      }
      if (tokenizerModule.normalizeEvidenceTokenNormWithPort(text, defaultPort) !== tokenizerModule.normalizeEvidenceTokenNorm(text)) {
        throw new Error(`tokenizer port norm mismatch for sample ${samplesChecked}`);
      }
      if (text.length > 0) {
        if (!sameCallOutcome(
          () => defaultPort.consumeLatinAtom(text, 0),
          () => tokenizerModule.consumeEvidenceLatinAtom(text, 0),
        )) {
          throw new Error(`tokenizer latin mismatch for sample ${samplesChecked}`);
        }
        if (!sameCallOutcome(
          () => defaultPort.consumeSymbolCluster(text, 0),
          () => tokenizerModule.consumeEvidenceSymbolCluster(text, 0),
        )) {
          throw new Error(`tokenizer symbol mismatch for sample ${samplesChecked}`);
        }
      }
      samplesChecked += 1;
    }
    expect(samplesChecked).toBe(30_000);
  });

  it('supports replaceable overrides and keeps the default adapter frozen/delegating', () => {
    const defaultPort = tokenizerModule.createDefaultEvidenceSegmenter();
    expect(Object.prototype.hasOwnProperty.call(defaultPort, 'resolveCjkPrefix')).toBe(false);
    expect(defaultPort.config).toBeUndefined();
    expect(evidenceModule).not.toHaveProperty('createDefaultEvidenceSegmenter');
    const text = 'John’s editor';
    const overridden = tokenizerModule.createEvidenceSegmenterPort({
      normalizeTokenNorm: (raw) => `custom:${raw}`,
    });
    expect(overridden.normalizeTokenNorm('John’s')).toBe('custom:John’s');
    expect(tokenizerModule.normalizeEvidenceTokenNormWithPort('John’s', overridden)).toBe('custom:John’s');
    expect(defaultPort.normalizeTokenNorm('John’s')).toBe(tokenizerModule.normalizeEvidenceTokenNorm('John’s'));
    expect(overridden.tokenizeCapped(text)).toEqual(tokenizerModule.tokenizeEvidenceCapped(text));
    const resolver = (input, index) => (index < input.length ? input.slice(index, index + 1) : null);
    const withResolver = tokenizerModule.createEvidenceSegmenterPort({ resolveCjkPrefix: resolver });
    expect(withResolver.resolveCjkPrefix).toBe(resolver);
    expect(withResolver.resolveCjkPrefix('编辑器', 1)).toBe('辑');
    const sentinel = { tokens: [], capped: true };
    const customTokenizer = tokenizerModule.createEvidenceSegmenterPort({ tokenizeCapped: () => sentinel });
    expect(tokenizerModule.tokenizeEvidenceWithPort(text, customTokenizer)).toBe(sentinel);
    expect(tokenizerModule.tokenizeEvidenceCapped(text)).not.toBe(sentinel);
  });
});

function collectStrings(node, out) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
  ts.forEachChild(node, (child) => collectStrings(child, out));
}

function runtimeExportNames(moduleNamespace) {
  const synthetic = new Set(['__esModule', 'default', 'module.exports']);
  return Object.keys(moduleNamespace).filter((name) => !synthetic.has(name)).sort();
}
