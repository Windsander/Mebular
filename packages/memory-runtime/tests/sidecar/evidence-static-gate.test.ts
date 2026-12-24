// B1 PR-3 evidence static governance gate: frozen grammar budget/hash,
// category/role whitelist, one-way dependency graph, purity, AST de-permit
// mutation and bounded function syntax. Public-entry tests only.
import { createHash } from 'node:crypto';
import * as nodeCrypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import ts from 'typescript';
import * as normalizationModule from '../../src/sidecar/normalization.js';
import { B1_CATEGORY_META_HASH, B1_EVIDENCE_GRAMMAR_V1, b1GrammarMeta } from '../../src/sidecar/evidence/grammar.js';
import {
  classifyB1Directness,
  classifyB1Evidence,
  hasPastedExternalContent,
  isUserDirectiveQuote,
  parseB1Stage2Output,
  routeUndecided,
  type B1EvidenceDecision,
} from '../../src/sidecar/evidence.js';

const MODULE_FILES = [
  'evidence.ts', 'evidence/types.ts', 'evidence/grammar.ts', 'evidence/tokenizer.ts',
  'evidence/structure.ts', 'evidence/blockers.ts', 'evidence/rules.ts', 'evidence/decision.ts',
] as const;
const SOURCES: Record<string, string> = Object.fromEntries(MODULE_FILES.map((file) => [
  file,
  readFileSync(`packages/memory-runtime/src/sidecar/${file}`, 'utf8'),
]));
const GRAMMAR_SOURCE = SOURCES['evidence/grammar.ts']!;
const ALL_SOURCE = MODULE_FILES.map((file) => SOURCES[file]!).join('\n');

function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function compileEvidenceModules(override?: { file: string; source: string }): typeof import('../../src/sidecar/evidence.js') {
  const cache = new Map<string, { exports: Record<string, unknown> }>();
  const load = (rel: string): Record<string, unknown> => {
    const cached = cache.get(rel);
    if (cached) return cached.exports;
    const source = override && override.file === rel ? override.source : SOURCES[rel]!;
    const js = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText;
    const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
    cache.set(rel, moduleObject);
    const nested = rel.startsWith('evidence/');
    const customRequire = (id: string): unknown => {
      if (id === 'node:crypto') return nodeCrypto;
      if (id === (nested ? '../normalization.js' : './normalization.js')) return normalizationModule;
      if (!nested && id.startsWith('./evidence/') && id.endsWith('.js')) return load(`${id.slice(2, -3)}.ts`);
      if (nested && id.startsWith('./') && id.endsWith('.js')) return load(`${rel.slice(0, 'evidence/'.length)}${id.slice(2, -3)}.ts`);
      throw new Error(`unexpected require: ${id}`);
    };
    new Function('require', 'module', 'exports', js)(customRequire, moduleObject, moduleObject.exports);
    return moduleObject.exports;
  };
  return load('evidence.ts') as typeof import('../../src/sidecar/evidence.js');
}

describe('evidence/static-gate: frozen grammar, categories and hash budget', () => {
  it('keeps one versioned closed grammar <=220 entries / <=8KB with canonical hash and closed categories', () => {
    const rawBlock = /const raw = \{([\s\S]*?)\n\} as const;/.exec(GRAMMAR_SOURCE)?.[1];
    const rulesBlock = /const rules = \[([\s\S]*?)\n\] as const;/.exec(GRAMMAR_SOURCE)?.[1];
    expect(rawBlock).toBeTruthy();
    expect(rulesBlock).toBeTruthy();
    const rawObj = new Function(`"use strict"; return ({${rawBlock}});`)() as Record<string, readonly string[]>;
    const rules = new Function(`"use strict"; return ([${rulesBlock}]);`)() as Array<Record<string, unknown>>;
    const entries = Object.values(rawObj).reduce((sum, words) => sum + new Set(words).size, 0);
    const canonicalGrammar = canonical({ entries: rawObj, rules });
    expect(entries).toBeLessThanOrEqual(220);
    expect(Buffer.byteLength(canonicalGrammar, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    expect(rules.length).toBeLessThanOrEqual(16);
    const version = /const B1_EVIDENCE_GRAMMAR_VERSION = '([^']+)'/u.exec(GRAMMAR_SOURCE)?.[1];
    const hash = /const B1_EVIDENCE_GRAMMAR_HASH = '([0-9a-f]{64})'/u.exec(GRAMMAR_SOURCE)?.[1];
    const pinnedHash = '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5';
    expect(version).toBe('b1-evidence-grammar-v4');
    expect(hash).toBe(pinnedHash);
    expect(entries).toBe(220);
    expect(Buffer.byteLength(canonicalGrammar, 'utf8')).toBe(3122);
    expect(rules).toHaveLength(5);
    expect(hash).toBe(createHash('sha256').update(`${version}\n${canonicalGrammar}`, 'utf8').digest('hex'));
    expect(b1GrammarMeta()).toEqual({
      version: 'b1-evidence-grammar-v4',
      hash: pinnedHash,
      entries: 220,
      bytes: 3122,
      rules: 5,
    });
    expect(Object.isFrozen(b1GrammarMeta())).toBe(true);
    expect(Object.isFrozen(B1_EVIDENCE_GRAMMAR_V1)).toBe(true);
    expect(Reflect.ownKeys(B1_EVIDENCE_GRAMMAR_V1).sort()).toEqual([
      'canonicalBytes', 'entries', 'hash', 'lists', 'rules', 'version',
    ]);
    expect(Object.values(B1_EVIDENCE_GRAMMAR_V1).some((value) => value instanceof Set)).toBe(false);
    expect(Object.isFrozen(B1_EVIDENCE_GRAMMAR_V1.entries)).toBe(true);
    expect(Object.isFrozen(B1_EVIDENCE_GRAMMAR_V1.rules)).toBe(true);
    expect(Object.isFrozen(B1_EVIDENCE_GRAMMAR_V1.lists.enFirstPerson)).toBe(true);
    expect(Object.isFrozen(B1_EVIDENCE_GRAMMAR_V1.entries[0])).toBe(true);
    expect(Object.isFrozen(B1_EVIDENCE_GRAMMAR_V1.rules[0])).toBe(true);
    expect(() => { (B1_EVIDENCE_GRAMMAR_V1.entries as unknown[]).push('mutated'); }).toThrow();
    expect(() => { (B1_EVIDENCE_GRAMMAR_V1.rules as unknown[]).push('mutated'); }).toThrow();
    expect(GRAMMAR_SOURCE).not.toMatch(/sets\s*:/u);
    expect(GRAMMAR_SOURCE).not.toMatch(/closedWords\s*:/u);
    expect(GRAMMAR_SOURCE).toContain('entriesCount > 220');
    expect(GRAMMAR_SOURCE).toContain('frozenRules.length > 16');
    expect(GRAMMAR_SOURCE).toContain('bytes > 8 * 1024');
    expect(GRAMMAR_SOURCE).toContain('hash !== B1_EVIDENCE_GRAMMAR_HASH');
    expect(GRAMMAR_SOURCE).toContain('Object.freeze');

    expect(Object.keys(rawObj).sort()).toEqual([
      'enAdverbs', 'enAssertVerbs', 'enAttributionPreps', 'enAuxDo', 'enConditional', 'enConj', 'enCopula', 'enDet',
      'enDirectiveFrame', 'enDirectiveMarkers', 'enDirectivePhrases', 'enDirectiveVerb',
      'enExternalPhrases', 'enFirstPerson', 'enHedge', 'enHistory',
      'enModal', 'enNeg', 'enPerception', 'enPronOther', 'enReason', 'enReportVerbs', 'schemaEn', 'schemaZh',
      'zhAnaphor', 'zhAssertAux', 'zhAssertVerbs', 'zhAttributionMarkers', 'zhAttributionPreps',
      'zhConditional', 'zhConj', 'zhFirstPerson', 'zhHedge', 'zhHistory', 'zhModal', 'zhNeg', 'zhPerception',
      'zhQuestion', 'zhReason',
    ].sort());
    expect(Object.keys(rawObj).some((key) => /(?:vendor|brand|company|people|human|occupation|persona|relative|product|modifier|collective)/iu.test(key))).toBe(false);
    const gluedBlock = /const B1_GLUED_BLOCKED_CATEGORIES[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\] as const\)/u.exec(SOURCES['evidence/tokenizer.ts']!)?.[1] ?? '';
    const gluedCategories = [...gluedBlock.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
    expect(gluedCategories.length).toBe(new Set(gluedCategories).size);
    expect([...gluedCategories].sort()).toEqual(Object.keys(rawObj).sort());

    const metaBlock = /const categoryMeta:[^=]+= Object\.freeze\(\{([\s\S]*?)\n\}\);/u.exec(GRAMMAR_SOURCE)?.[1] ?? '';
    const metaKeys = [...metaBlock.matchAll(/\n {2}(\w+): \{/gu)].map((match) => match[1]!);
    expect(metaKeys.sort()).toEqual(Object.keys(rawObj).sort());
    const roles = [...metaBlock.matchAll(/role: '([A-Z0-9_]+)'/gu)].map((match) => match[1]!);
    const allowedRoles = new Set(['PRON1', 'PRON_OTHER', 'DET', 'AUX', 'NEG', 'PREP', 'CONJ', 'REL', 'DIRECTIVE', 'ATTR_OP', 'STANCE_OP', 'TIME_HIST', 'HEDGE', 'SCHEMA_HEAD', 'CONTENT', 'SYMBOL']);
    expect(roles).toHaveLength(metaKeys.length);
    expect(roles.every((role) => allowedRoles.has(role))).toBe(true);
    const langs = [...metaBlock.matchAll(/lang: '([^']+)'/gu)].map((match) => match[1]!);
    const allowedLangs = new Set(['en', 'zh', 'und']);
    expect(langs).toHaveLength(metaKeys.length);
    expect(langs.every((lang) => allowedLangs.has(lang))).toBe(true);
    expect(GRAMMAR_SOURCE).toMatch(/allowedRoles\.includes\(meta\.role\)/u);
    expect(GRAMMAR_SOURCE).toMatch(/allowedLangs\.includes\(meta\.lang\)/u);
    expect(GRAMMAR_SOURCE).toContain('Object.freeze(meta)');
    const metaObj = new Function(`"use strict"; return ({${metaBlock}});`)() as Record<string, { role: string; lang: string }>;
    expect(Object.keys(metaObj).sort()).toEqual(Object.keys(rawObj).sort());
    const pinnedMetaHash = 'ffd9e9df66d16c3ad6ef042489d74acbfb323e8460a54791cdfbbd02c3ccd8a0';
    const metaHash = createHash('sha256').update(canonical(metaObj), 'utf8').digest('hex');
    expect(metaHash).toBe(pinnedMetaHash);
    expect(B1_CATEGORY_META_HASH).toBe(pinnedMetaHash);
    expect(GRAMMAR_SOURCE).toContain("const B1_CATEGORY_META_HASH = '" + pinnedMetaHash + "'");
    expect(GRAMMAR_SOURCE).toContain('category metadata hash mismatch');
    expect(() => compileEvidenceModules({
      file: 'evidence/grammar.ts',
      source: GRAMMAR_SOURCE.replace("lang: 'en'", "lang: 'xx'"),
    })).toThrow(/invalid category metadata/u);
    expect(() => compileEvidenceModules({
      file: 'evidence/grammar.ts',
      source: GRAMMAR_SOURCE.replace("role: 'PRON1'", "role: 'BAD'"),
    })).toThrow(/invalid category metadata/u);
    expect(() => compileEvidenceModules({
      file: 'evidence/grammar.ts',
      source: GRAMMAR_SOURCE.replace("enFirstPerson: { role: 'PRON1', lang: 'en' }", "enFirstPerson: { role: 'PRON1', lang: 'zh' }"),
    })).toThrow(/category metadata hash mismatch/u);
    expect(() => compileEvidenceModules({
      file: 'evidence/grammar.ts',
      source: GRAMMAR_SOURCE.replace("enFirstPerson: { role: 'PRON1', lang: 'en' }", "enFirstPerson: { role: 'PRON_OTHER', lang: 'en' }"),
    })).toThrow(/category metadata hash mismatch/u);
    expect(() => compileEvidenceModules({
      file: 'evidence/grammar.ts',
      source: GRAMMAR_SOURCE.replace("enFirstPerson: { role: 'PRON1', lang: 'en' }", "enFirstPersonX: { role: 'PRON1', lang: 'en' }"),
    })).toThrow(/category metadata/u);

    const ruleIds = rules.map((rule) => String(rule.id));
    expect(ruleIds).toEqual([
      'S1_FIRST_PERSON_ASSERTION', 'S2_SELF_POSSESSIVE', 'S3_VALUE_FIRST_RELATIVE',
      'S4_DIRECTIVE', 'S6_SELF_HEDGE',
    ]);
    expect(ruleIds.some((id) => id.includes('S5'))).toBe(false);
    expect(ALL_SOURCE).not.toContain('S5_BENEFICIARY');
    expect(SOURCES['evidence/rules.ts']).not.toMatch(/S5|BENEFICIARY|for_me/u);
    expect(ALL_SOURCE).not.toMatch(/for_me/u);
  });
});

describe('evidence/static-gate: architecture, purity and de-permit proof', () => {
  it('keeps one-way module dependencies, no mutable module state, no dynamic regex/IO/random and function caps', () => {
    const allowedImports: Record<string, readonly string[]> = {
      'evidence/types.ts': ['../normalization.js'],
      'evidence/grammar.ts': ['node:crypto'],
      'evidence/tokenizer.ts': ['../normalization.js', './types.js', './grammar.js'],
      'evidence/structure.ts': ['../normalization.js', './types.js', './grammar.js', './tokenizer.js'],
      'evidence/blockers.ts': ['./types.js', './grammar.js', './tokenizer.js', './structure.js'],
      'evidence/rules.ts': ['../normalization.js', './types.js', './grammar.js', './tokenizer.js', './structure.js'],
      'evidence/decision.ts': ['../normalization.js', './types.js', './grammar.js', './tokenizer.js', './structure.js', './blockers.js', './rules.js'],
      'evidence.ts': ['node:crypto', './normalization.js', './evidence/types.js', './evidence/structure.js', './evidence/tokenizer.js', './evidence/decision.js'],
    };
    for (const file of MODULE_FILES) {
      const sf = ts.createSourceFile(file, SOURCES[file]!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const imports: string[] = [];
      for (const statement of sf.statements) {
        if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
          imports.push(statement.moduleSpecifier.text);
        }
      }
      expect({ file, unexpected: imports.filter((specifier) => !allowedImports[file]!.includes(specifier)) })
        .toMatchObject({ unexpected: [] });
      expect(SOURCES[file]).not.toMatch(/^(?:export\s+)?(?:let|var)\s/mu);
    }
    expect(SOURCES['evidence/blockers.ts']).not.toContain('./rules.js');
    expect(SOURCES['evidence/blockers.ts']).not.toContain('./decision.js');
    expect(SOURCES['evidence/rules.ts']).not.toContain('./blockers.js');

    expect(ALL_SOURCE).not.toContain('new RegExp(');
    expect(ALL_SOURCE).not.toMatch(/\.join\(['"`]\|/u);
    expect(ALL_SOURCE).not.toMatch(/\b(?:Math\.random|Date\.now|new Date|process\.env|readFileSync|writeFileSync|fetch\(|localStorage|sqlite|setTimeout|console\.)\b/u);
    expect(ALL_SOURCE).not.toMatch(/from ['"]node:(?:fs|http|https|net|tls|dns|child_process)['"]/u);
    expect(ALL_SOURCE).not.toContain('@mebular/core');
    expect(ALL_SOURCE).not.toMatch(/function legacy\w+\(/u);
    for (const forbidden of [
      'hasDirectUserAuthorization', 'B1_EN_VENDOR_NAME_RE', 'B1_EN_COLLECTIVE_OWNER_SOURCE',
      'B1_EN_TARGET_STOP_TOKEN_RE', 'isB1InnocentPriorFinitePossessive', 'buildB1AuthorizationScope',
      'b1RightAfterCommaIsFiniteIndependentClause', 'isB1EnglishReasonEffect', 'makes it easy',
      '__b1', 'verify:at-rest',
    ]) {
      expect({ forbidden, present: ALL_SOURCE.includes(forbidden) }).toMatchObject({ present: false });
    }
    const wordAltRegex = /(?:[A-Za-z\u3400-\u9fff]{2,})\||\|(?:[A-Za-z\u3400-\u9fff]{2,})/u;
    const badRegexes: string[] = [];
    for (const file of MODULE_FILES) {
      const sf = ts.createSourceFile(file, SOURCES[file]!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isRegularExpressionLiteral(node)) {
          const raw = node.getText(sf);
          const stripped = raw.replace(/\\p\{[^}]+\}/gu, 'P').replace(/\\./gu, 'X').replace(/\[[^\]]*\]/gu, '[]');
          if (wordAltRegex.test(stripped)) badRegexes.push(`${file}:${raw}`);
        }
        if (ts.isFunctionDeclaration(node) && node.name) {
          const length = sf.getLineAndCharacterOfPosition(node.end).line - sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if (node.name.text !== 'resolveCandidateEvidence') {
            expect({ file, name: node.name.text, bounded: length <= 80 }).toMatchObject({ bounded: true });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(badRegexes).toEqual([]);
    expect(ALL_SOURCE).toContain('collectB1Blockers(safeText, value, trimmed, profile)');
    expect(ALL_SOURCE).toContain('const positive = matchB1PositiveRules(safeText, value, profile);');
    const decisionSource = SOURCES['evidence/decision.ts']!;
    expect(decisionSource.indexOf('collectB1Blockers')).toBeLessThan(decisionSource.indexOf('matchB1PositiveRules'));
    expect(decisionSource.indexOf('if (blockers.length > 0)')).toBeLessThan(decisionSource.indexOf('matchB1PositiveRules(safeText'));
    expect(decisionSource).toContain("if (decision.outcome !== 'undecided' || decision.blockers.length > 0) return 'none';");
    expect(parseB1Stage2Output({ output: 'observation_only', confidence: 1 })).toBe('abstain');
    const decision: B1EvidenceDecision = classifyB1Evidence('I use VS Code', 'VS Code');
    expect(decision.grammarVersion).toBe('b1-evidence-grammar-v4');
    expect(decision.grammarHash).toBe('0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5');
    expect(decision.outcome).toBe('direct');
    expect(routeUndecided(decision)).toBe('none');
  });

  it('scans structure/tokenizer word literals against grammar + minimal frozen template allowlist', () => {
    const rawBlock = /const raw = \{([\s\S]*?)\n\} as const;/.exec(GRAMMAR_SOURCE)?.[1] ?? '';
    const rawObj = new Function(`"use strict"; return ({${rawBlock}});`)() as Record<string, readonly string[]>;
    const grammarTokens = new Set(Object.values(rawObj).flat());
    const structuralAllowlist: Record<string, readonly string[]> = {
      b1ChineseDirectiveSlotFromText: ['请记住', '以后', '都', '使用', '编辑'],
      matchB1S1EnglishClause: ['i', 'we'],
      matchB1S2English: ['my', 'our', 'that', 'which'],
      matchB1S2Chinese: ['我的', '是', '为'],
      matchB1S3English: ['the', 'i', 'we'],
      matchB1S3Chinese: ['是', '为', '我选的', '我的首选编辑器', '我的决定', '我的选择'],
      matchB1S4English: ['i', 'want', 'you', 'to'],
      matchB1S6HedgeEnglish: ['i', 'think', 'we', 'using', 'is', 'good'],
      matchB1S6HedgeChinese: ['我觉得'],
      b1ClauseHasAnaphor: ['it', 'them', 'this', 'that', 'these', 'those'],
      clauseHasB1VendorOrigin: ['from', 'by'],
      sentenceHasB1ThirdPartyPossessive: ['my', 'our', 'it', 'there', 'what'],
      sentenceHasB1PrepositionalAttribution: ['by', 'from', 'to', 'now', 'on', 'used', 'per'],
      b1SentenceHasFirstPersonMarker: ['i', 'we', 'me', 'us'],
      ensureEvidenceMetaNoQuote: ['text', 'content', 'snippet', 'body'],
      hasB1NegationCue: ["n't"],
      tokenIsInflectedClosedVerb: ['s', 'es', 'ed', 'd', 'e'],
      tokenIsGerundClosedVerb: ['ing', 'e'],
      tokenIsInflectedFolded: ['s', 'es', 'ed', 'd', 'e'],
      tokenIsGerundFolded: ['ing', 'e'],
    };
    const controlWords = new Set(['word', 'punct', 'cjk', 'other-letter', 'symbol', 'string', 'number', 'boolean', 'object', 'quote', 'summary', 'verified', 'unverified', 'user', 'direct', 'undecided', 'not_direct', 'none', 'abstain', 'output', 'assertion', 'skill', 'fact', 'preference', 'empty', 'tool', 'other', 'hearsay']);
    const wordLiteralRe = /^(?:[a-z][a-z'+-]*|[\u3400-\u9fff]+)$/u;
    const violations: string[] = [];
    for (const file of ['evidence/structure.ts', 'evidence/tokenizer.ts']) {
      const sf = ts.createSourceFile(file, SOURCES[file]!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const node of sf.statements) {
        if (!ts.isFunctionDeclaration(node) || !node.name) continue;
        const literals = new Set<string>();
        const collect = (inner: ts.Node): void => {
          if (ts.isStringLiteral(inner) && wordLiteralRe.test(inner.text) && !controlWords.has(inner.text)) literals.add(inner.text);
          ts.forEachChild(inner, collect);
        };
        collect(node.body!);
        const allowed = structuralAllowlist[node.name.text] ?? [];
        for (const literal of literals) {
          if (!grammarTokens.has(literal) && !allowed.includes(literal)) {
            violations.push(`${file}:${node.name.text}:${literal}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('de-permit mutation: disabling Phase B turns every core/non-core/filler expression non-direct', () => {
    const phaseBCall = 'const positive = matchB1PositiveRules(safeText, value, profile);';
    expect(SOURCES['evidence/decision.ts']).toContain(phaseBCall);
    const mutated = compileEvidenceModules({
      file: 'evidence/decision.ts',
      source: SOURCES['evidence/decision.ts']!.replace(phaseBCall, 'const positive = null;'),
    });
    const positives: Array<[string, string, 'assertion' | 'skill']> = [
      ['I use VS Code', 'VS Code', 'assertion'],
      ['My editor is VS Code', 'VS Code', 'assertion'],
      ['The theme I recommend is dark', 'dark', 'assertion'],
      ['我的编辑器是 VS Code', 'VS Code', 'assertion'],
      ['VS Code 是我选的', 'VS Code', 'assertion'],
      ['I think I use VS Code', 'VS Code', 'assertion'],
      ['我觉得我喜欢使用 VS Code', 'VS Code', 'assertion'],
      ['Please use Vim', 'Vim', 'skill'],
      ['I want you to use Vim', 'Vim', 'skill'],
      ['请记住以后使用 Vim 编辑', 'Vim', 'skill'],
    ];
    for (const [text, value, profile] of positives) {
      expect(mutated.classifyB1Evidence(text, value, { profile }).outcome).not.toBe('direct');
      expect(mutated.classifyB1Directness(text, value).trusted).toBe(false);
    }
    for (const directive of ['Please use Vim', 'Kindly remember to use Vim', '请记住以后使用 Vim 编辑']) {
      expect(mutated.isUserDirectiveQuote(directive)).toBe(false);
      expect(mutated.hasPastedExternalContent(directive, 'Vim')).toBe(true);
    }
    for (const [text, value] of [
      ['I use filler-1', 'filler-1'], ['My editor is filler-2', 'filler-2'],
      ['我的编辑器是 filler-3', 'filler-3'], ['Please use filler-4', 'filler-4'],
      ['I heard about filler-5 and prefer it', 'filler-5'],
    ] as Array<[string, string]>) {
      expect(mutated.classifyB1Evidence(text, value).outcome).not.toBe('direct');
      expect(mutated.classifyB1Directness(text, value).trusted).toBe(false);
    }
    expect(classifyB1Directness('I use VS Code', 'VS Code').trusted).toBe(true);
    expect(isUserDirectiveQuote('Please use Vim', 'vim')).toBe(true);
    expect(hasPastedExternalContent('I use VS Code', 'VS Code')).toBe(false);
  });
});
