// G0-H preview v4 static gate (mktemp preview; semantic equivalents of U1 source pins on pack-driven grammar & DAG)
import { createHash } from 'node:crypto';
import * as nodeCrypto from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { posix as pathPosix } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import ts from 'typescript';
import * as normalizationModule from '../../src/sidecar/normalization.js';
import { EVIDENCE_GRAMMAR_V1, EVIDENCE_CATEGORY_META_HASH, evidenceGrammarMeta } from '../../src/sidecar/evidence/grammar.js';
import { classifyEvidenceDirectness, classifyEvidence, hasPastedExternalContent, isUserDirectiveQuote, parseEvidenceStage2Output, routeUndecided, type EvidenceDecision } from '../../src/sidecar/evidence.js';
import { E as __Engine } from '../../src/sidecar/evidence/lexicon/engine-singleton.js';
import { buildLexiconView, computePackContentHash } from '../../src/sidecar/evidence/lexicon/lexicon-view.js';

const MODULE_FILES = ['evidence.ts', 'evidence/types.ts', 'evidence/grammar.ts', 'evidence/tokenizer.ts', 'evidence/structure.ts', 'evidence/blockers.ts', 'evidence/rules.ts', 'evidence/decision.ts'] as const;
const SOURCES: Record<string, string> = Object.fromEntries(MODULE_FILES.map((f) => [f, readFileSync('packages/memory-runtime/src/sidecar/' + f, 'utf8')]));
const ALL_SOURCE = MODULE_FILES.map((f) => SOURCES[f]!).join('\n');
const LEX_DIR = 'packages/memory-runtime/src/sidecar/evidence/lexicon';
const LEX_FILES = readdirSync(LEX_DIR).filter((f) => f.endsWith('.ts')).sort();
const LEX_SOURCES: Record<string, string> = Object.fromEntries(LEX_FILES.map((f) => [f, readFileSync(LEX_DIR + '/' + f, 'utf8')]));
function readFileSyncSafe(path: string): string | null {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}
// U2 control-plane modules live in lexicon/ but are NOT part of the parser hot-path import closure.
const CONTROL_PLANE_MODULES = new Set([
  'hash-arena.ts', 'integrity-credential.ts', 'lru-and-budget.ts',
  'pack-registry-loader.ts', 'pack-validator.ts',
  'direction-classifier.ts', 'proposal-gate.ts', 'proposal-store.ts',
  'rollout-state-machine.ts', 'gray-governance.ts',
  'self-learning-proposer.ts', 'self-learning-daemon.ts',
]);

function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map((key) => JSON.stringify(key) + ':' + canonical(record[key])).join(',') + '}';
}

function compileEvidenceRecursive(override?: { file: string; source: string }): typeof import('../../src/sidecar/evidence.js') {
  const cache = new Map<string, { exports: Record<string, unknown> }>();
  const load = (rel: string, fromDir = ''): Record<string, unknown> => {
    const rawRel = pathPosix.normalize(pathPosix.join(fromDir, rel));
    const normRel = rawRel.endsWith('.js') ? rawRel.slice(0, -3) + '.ts' : rawRel;
    const cached = cache.get(normRel);
    if (cached) return cached.exports;
    const source = override && override.file === normRel ? override.source : readFileSync('packages/memory-runtime/src/sidecar/' + normRel, 'utf8');
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
    cache.set(normRel, moduleObject);
    const customRequire = (id: string): unknown => {
      if (id === 'node:crypto') return nodeCrypto;
      if (id.startsWith('.') && id.endsWith('.js')) {
        const resolved = pathPosix.normalize(pathPosix.join(pathPosix.dirname(normRel), id));
        if (resolved === 'normalization.js') return normalizationModule;
        return load(id, pathPosix.dirname(normRel));
      }
      throw new Error('unexpected require: ' + id);
    };
    new Function('require', 'module', 'exports', js)(customRequire, moduleObject, moduleObject.exports);
    return moduleObject.exports;
  };
  return load('evidence.ts') as typeof import('../../src/sidecar/evidence.js');
}

describe('evidence/static-gate v4 preview (G0-H ledger): pack grammar, DAG, purity, literals and de-permit', () => {
  it('keeps one versioned closed grammar <=220 entries / <=8KB with canonical hash and closed categories (pack-projected anchor)', () => {
    const pinnedHash = '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5';
    const pinnedMetaHash = 'ffd9e9df66d16c3ad6ef042489d74acbfb323e8460a54791cdfbbd02c3ccd8a0';
    const rawObj = Object.fromEntries(Object.entries(EVIDENCE_GRAMMAR_V1.lists).map(([k, v]) => [k, [...v]]));
    const rules = EVIDENCE_GRAMMAR_V1.rules;
    const entriesCount = Object.values(rawObj).reduce((sum, words) => sum + new Set(words).size, 0);
    expect(entriesCount).toBe(220);
    expect(entriesCount).toBeLessThanOrEqual(220);
    expect(Buffer.byteLength(canonical({ entries: rawObj, rules }), 'utf8')).toBe(3122);
    expect(rules).toHaveLength(5);
    expect(rules.length).toBeLessThanOrEqual(16);
    expect(EVIDENCE_GRAMMAR_V1.version).toBe('evidence-grammar-v4');
    expect(EVIDENCE_GRAMMAR_V1.hash).toBe(pinnedHash);
    expect(EVIDENCE_GRAMMAR_V1.canonicalBytes).toBe(3122);
    const metaObj = Object.fromEntries(Object.entries(__Engine.view.catRoles).map(([k, role]) => [k, { role, lang: __Engine.view.catLangs[k] }]));
    expect(createHash('sha256').update(canonical(metaObj), 'utf8').digest('hex')).toBe(pinnedMetaHash);
    expect(EVIDENCE_CATEGORY_META_HASH).toBe(pinnedMetaHash);
    expect(evidenceGrammarMeta()).toEqual({ version: 'evidence-grammar-v4', hash: pinnedHash, entries: 220, bytes: 3122, rules: 5 });
    expect(Object.isFrozen(evidenceGrammarMeta())).toBe(true);
    expect(Object.isFrozen(EVIDENCE_GRAMMAR_V1)).toBe(true);
    expect(Reflect.ownKeys(EVIDENCE_GRAMMAR_V1).sort()).toEqual(['canonicalBytes', 'entries', 'hash', 'lists', 'rules', 'version']);
    expect(Object.values(EVIDENCE_GRAMMAR_V1).some((v) => v instanceof Set)).toBe(false);
    expect(Object.isFrozen(EVIDENCE_GRAMMAR_V1.entries)).toBe(true);
    expect(Object.isFrozen(EVIDENCE_GRAMMAR_V1.rules)).toBe(true);
    expect(Object.isFrozen(EVIDENCE_GRAMMAR_V1.lists.enFirstPerson)).toBe(true);
    expect(Object.isFrozen(EVIDENCE_GRAMMAR_V1.entries[0])).toBe(true);
    expect(Object.isFrozen(EVIDENCE_GRAMMAR_V1.rules[0])).toBe(true);
    expect(() => { (EVIDENCE_GRAMMAR_V1.entries as unknown[]).push('mutated'); }).toThrow();
    expect(() => { (EVIDENCE_GRAMMAR_V1.rules as unknown[]).push('mutated'); }).toThrow();
    const allowedRoles = new Set(['PRON1', 'PRON_OTHER', 'DET', 'AUX', 'NEG', 'PREP', 'CONJ', 'REL', 'DIRECTIVE', 'ATTR_OP', 'STANCE_OP', 'TIME_HIST', 'HEDGE', 'SCHEMA_HEAD', 'CONTENT', 'SYMBOL']);
    const allowedLangs = new Set(['en', 'zh', 'und']);
    for (const m of Object.values(metaObj)) { expect(allowedRoles.has(m.role as string)).toBe(true); expect(allowedLangs.has(m.lang as string)).toBe(true); }
    expect(Object.keys(rawObj)).toHaveLength(39);
    expect(Object.keys(rawObj).some((key) => /(?:vendor|brand|company|people|human|occupation|persona|relative|product|modifier|collective)/iu.test(key))).toBe(false);
    // O-1: seed decision grammar anchor and non-seed active composition behavior:
    const dSeed = classifyEvidence('I use VS Code', 'VS Code');
    expect(dSeed.grammarVersion).toBe('evidence-grammar-v4');
    expect(dSeed.grammarHash).toBe(pinnedHash);
    expect(dSeed.outcome).toBe('direct');
    // Non-seed pack composition -> O-1 non-seed grammarVersion & compositionHash:
    const seedPacks = JSON.parse(JSON.stringify(__Engine.view.packs));
    const extraPack = JSON.parse(JSON.stringify(seedPacks[0]));
    extraPack.packId = 'zz-preview-extra';
    extraPack.entries = [];
    extraPack.contentHash = computePackContentHash(extraPack);
    const nonSeedView = buildLexiconView([...seedPacks, extraPack]);
    expect(nonSeedView.isSeed).toBe(false);
    expect(nonSeedView.decisionGrammarVersion).toBe('evidence-lexicon-v4');
    expect(nonSeedView.decisionGrammarHash).toBe(nonSeedView.activeCompositionHash);
    // Tampered pack content with unchanged contentHash is rejected:
    const tampered = JSON.parse(JSON.stringify(seedPacks[0]));
    tampered.packVersion = '9.9.9';
    expect(() => buildLexiconView([tampered])).toThrow(/PACK_HASH_MISMATCH/);
    const ruleIds = rules.map((r) => r.id);
    expect(ruleIds).toEqual(['S1_FIRST_PERSON_ASSERTION', 'S2_SELF_POSSESSIVE', 'S3_VALUE_FIRST_RELATIVE', 'S4_DIRECTIVE', 'S6_SELF_HEDGE']);
    expect(ALL_SOURCE).not.toContain('S5_BENEFICIARY');
    expect(ALL_SOURCE).not.toMatch(/for_me/u);
  });

  it('keeps one-way module dependencies, no mutable module state, no dynamic regex/IO/random and function caps (v4 DAG)', () => {
    // Per-file exact import allowlist (NO wildcard './' pass; each file lists ONLY its declared imports — Track 2 P1-1 non-loosening):
    const allowedImports: Record<string, readonly string[]> = {
      'evidence.ts': ['node:crypto', './normalization.js', './evidence/types.js', './evidence/structure.js', './evidence/tokenizer.js', './evidence/decision.js'],
      'evidence/types.ts': ['../normalization.js'],
      'evidence/grammar.ts': ['./lexicon/engine-singleton.js', './lexicon/grammar-view-helpers.js'],
      'evidence/tokenizer.ts': ['./lexicon/engine-singleton.js', './grammar.js'],
      'evidence/structure.ts': ['./types.js', './lexicon/engine-singleton.js', './grammar.js', './tokenizer.js'],
      'evidence/blockers.ts': ['./lexicon/engine-singleton.js', './types.js', './grammar.js', './tokenizer.js', './structure.js'],
      'evidence/rules.ts': ['./lexicon/engine-singleton.js', './types.js', './tokenizer.js', './structure.js'],
      'evidence/decision.ts': ['../normalization.js', './types.js', './lexicon/step-budget.js', './lexicon/engine-singleton.js', './tokenizer.js', './structure.js', './blockers.js', './rules.js'],
    };
    const collectUnexpectedImports = (src: string, file: string): string[] => {
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const imports: string[] = [];
      for (const st of sf.statements) {
        if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) imports.push(st.moduleSpecifier.text);
      }
      return imports.filter((specifier) => !allowedImports[file]!.includes(specifier));
    };
    const wordAltRegex = /(?:[A-Za-z\u3400-\u9fff]{2,})\||\|(?:[A-Za-z\u3400-\u9fff]{2,})/u;
    const collectBadRegexes = (src: string, file: string): string[] => {
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const out: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isRegularExpressionLiteral(node)) {
          const raw = node.getText(sf);
          const stripped = raw.replace(/\\p\{[^}]+\}/gu, 'P').replace(/\\./gu, 'X').replace(/\[[^\]]*\]/gu, '[]');
          if (wordAltRegex.test(stripped)) out.push(`${file}:${raw}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return out;
    };

    const unexpectedByFile: Array<{ file: string; unexpected: string[] }> = [];
    for (const file of MODULE_FILES) {
      const src = SOURCES[file]!;
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      unexpectedByFile.push({ file, unexpected: collectUnexpectedImports(src, file) });
      expect(SOURCES[file]).not.toMatch(/^(?:export\s+)?(?:let|var)\s/mu);
      expect(SOURCES[file]).not.toContain('new RegExp(');
      expect(SOURCES[file]).not.toMatch(/\b(?:Math\.random|Date\.now|new Date|process\.env|readFileSync|writeFileSync|fetch\(|localStorage|setTimeout)\b/u);
      expect(src).not.toMatch(/\.join\(['"`]\|/u);
      expect(src).not.toMatch(/from ['"]node:(?:fs|http|https|net|tls|dns|child_process)['"]/u);
      expect(src).not.toContain('@mebular/core');
      for (const st of sf.statements) {
        if (ts.isFunctionDeclaration(st) && st.name && st.name.text !== 'resolveCandidateEvidence') {
          const len = sf.getLineAndCharacterOfPosition(st.end).line - sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1;
          expect({ file, name: st.name.text, bounded: len <= 80 }).toMatchObject({ bounded: true });
        }
      }
    }
    expect(unexpectedByFile.filter((x) => x.unexpected.length > 0)).toEqual([]);
    const badRegexes: string[] = [];
    for (const file of MODULE_FILES) badRegexes.push(...collectBadRegexes(SOURCES[file]!, file));
    expect(badRegexes).toEqual([]);

    // In-process negative controls (assertions on the gate functions themselves — test count unchanged):
    expect(collectUnexpectedImports(SOURCES['evidence.ts']! + "\nimport * as __probeModelTuple from './model-tuple.js'; void __probeModelTuple;", 'evidence.ts')).toEqual(['./model-tuple.js']);
    expect(collectUnexpectedImports(SOURCES['evidence/types.ts']! + "\nimport * as __probeDec from './decision.js'; void __probeDec;", 'evidence/types.ts')).toEqual(['./decision.js']);
    expect(collectUnexpectedImports(SOURCES['evidence/types.ts']! + "\nimport * as __probeCore from './lexicon/rules-core.js'; void __probeCore;", 'evidence/types.ts')).toEqual(['./lexicon/rules-core.js']);
    expect(collectBadRegexes(SOURCES['evidence/tokenizer.ts']! + '\nconst __probeWordAltRegex = /the|and/;\n', 'evidence/tokenizer.ts')).toEqual(['evidence/tokenizer.ts:/the|and/']);

    expect(SOURCES['evidence/blockers.ts']).not.toContain('./rules.js');
    expect(SOURCES['evidence/blockers.ts']).not.toContain('./decision.js');
    expect(SOURCES['evidence/rules.ts']).not.toContain('./blockers.js');
    expect(ALL_SOURCE).not.toMatch(/function legacy\w+\(/u);
    // Lexicon hot-path runtime modules: no IO/env/time/random/dynamic-eval and node:crypto only in view/hash modules:
    const hotCoreFiles = LEX_FILES.filter((f) => !['seed-packs.ts', 'grammar-view-helpers.ts', 'gray-core.ts', ...CONTROL_PLANE_MODULES].includes(f));
    for (const f of hotCoreFiles) {
      const src = LEX_SOURCES[f]!;
      expect({ f, hasRegExpCtor: src.includes('new RegExp(') }).toMatchObject({ hasRegExpCtor: false });
      expect(src).not.toMatch(/\b(?:Math\.random|Date\.now|process\.env|readFileSync|writeFileSync|fetch\()\b/u);
      if (f !== 'lexicon-view.ts') expect(src).not.toContain('node:crypto');
      expect(src).not.toContain('node:fs');
      expect(src).not.toContain('observation-cue'); // hot cores do not touch gray observation entries
    }
    // U2 hot-path transitive import closure must exclude all control-plane modules and any fs/zlib/http/process.env loader.
    const srcRoot = 'packages/memory-runtime/src/sidecar';
    const closureVisited = new Set<string>();
    const closureStack = MODULE_FILES.map((f) => 'evidence/' + f);
    while (closureStack.length > 0) {
      const rel = closureStack.pop()!;
      if (closureVisited.has(rel)) continue;
      closureVisited.add(rel);
      const abs = srcRoot + '/' + rel;
      if (!readFileSyncSafe(abs)) continue;
      const src = readFileSyncSafe(abs)!;
      const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
        const spec = st.moduleSpecifier.text;
        if (spec.startsWith('.')) {
          const resolved = pathPosix.normalize(pathPosix.join(pathPosix.dirname(rel), spec)).replace(/\.js$/u, '.ts');
          closureStack.push(resolved);
        } else {
          expect(['node:crypto', 'ajv'].includes(spec)).toBe(true);
        }
      }
    }
    const closureControlPlane = [...closureVisited].filter((rel) => rel.startsWith('evidence/lexicon/') && CONTROL_PLANE_MODULES.has(rel.split('/').pop()!));
    expect(closureControlPlane).toEqual([]);
    for (const rel of closureVisited) {
      const src = readFileSyncSafe(srcRoot + '/' + rel) ?? '';
      expect({ rel, forbidden: /from ['"]node:(?:fs|zlib|http|https|net|tls|dns|child_process)['"]|\bprocess\.env\b|\bDate\.now\b|\bMath\.random\b/u.test(src) }).toMatchObject({ forbidden: false });
      expect(rel.includes('/lexicon/') && CONTROL_PLANE_MODULES.has(rel.split('/').pop()!)).toBe(false);
    }
    expect(ALL_SOURCE).toContain('collectEvidenceBlockers(safeText, value, trimmed, profile)');
    expect(ALL_SOURCE).toContain('const positive = matchEvidencePositiveRules(safeText, value, profile);');
    expect(SOURCES['evidence/decision.ts']!.indexOf('collectEvidenceBlockers')).toBeLessThan(SOURCES['evidence/decision.ts']!.indexOf('matchEvidencePositiveRules'));
    expect(SOURCES['evidence/decision.ts']).toContain("if (decision.outcome !== 'undecided' || decision.blockers.length > 0) return 'none';");
    expect(parseEvidenceStage2Output({ output: 'observation_only', confidence: 1 })).toBe('abstain');
    const decision: EvidenceDecision = classifyEvidence('I use VS Code', 'VS Code');
    expect(decision.outcome).toBe('direct');
    expect(routeUndecided(decision)).toBe('none');
  });

  it('scans adapters and lexicon parser cores for Han or pack-vocabulary word literals', () => {
    const vocab = new Set<string>();
    for (const s of __Engine.view.cjkPrefixSurfaces) vocab.add(s);
    for (const cat of Object.keys(__Engine.view.catLists)) for (const s of __Engine.view.listCat(cat)) vocab.add(s);
    const astOpcodes = new Set(__Engine.view.compatibility.opcodeSetVersion ? ['not', 'seq', 'alt'] : []);
    const control = new Set(['word', 'punct', 'cjk', 'other-letter', 'symbol', 'string', 'number', 'boolean', 'object', 'quote', 'summary', 'verified', 'unverified', 'user', 'direct', 'undecided', 'not_direct', 'none', 'abstain', 'output', 'assertion', 'skill', 'fact', 'preference', 'empty', 'tool', 'other', 'hearsay', 'start', 'nl']);
    const bad: string[] = [];
    for (const f of [...MODULE_FILES.map((x) => 'src/sidecar/' + x), ...LEX_FILES.filter((x) => !['seed-packs.ts', ...CONTROL_PLANE_MODULES].includes(x))]) {
      const full = f.startsWith('src/') ? 'packages/memory-runtime/' + f : LEX_DIR + '/' + f;
      const src = readFileSync(full, 'utf8');
      const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (n: ts.Node) => {
        if (ts.isStringLiteral(n)) {
          const t = n.text;
          if (/[\u3400-\u9fff]/u.test(t)) bad.push(full + ':han:' + t);
          if (/^[a-z][a-z'-]*$/u.test(t) && !control.has(t) && vocab.has(t) && !astOpcodes.has(t)) bad.push(full + ':vocab:' + t);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(bad).toEqual([]);
  });

  it('de-permit mutation: disabling Phase B turns every core/non-core/filler expression non-direct (v4 recursive module graph)', () => {
    const phaseBCall = 'const positive = matchEvidencePositiveRules(safeText, value, profile);';
    expect(SOURCES['evidence/decision.ts']).toContain(phaseBCall);
    const mutated = compileEvidenceRecursive({ file: 'evidence/decision.ts', source: SOURCES['evidence/decision.ts']!.replace(phaseBCall, 'const positive = null;') });
    const positives: Array<[string, string, 'assertion' | 'skill']> = [
      ['I use VS Code', 'VS Code', 'assertion'], ['My editor is VS Code', 'VS Code', 'assertion'],
      ['The theme I recommend is dark', 'dark', 'assertion'], ['我的编辑器是 VS Code', 'VS Code', 'assertion'],
      ['VS Code 是我选的', 'VS Code', 'assertion'], ['I think I use VS Code', 'VS Code', 'assertion'],
      ['我觉得我喜欢使用 VS Code', 'VS Code', 'assertion'], ['Please use Vim', 'Vim', 'skill'],
      ['I want you to use Vim', 'Vim', 'skill'], ['请记住以后使用 Vim 编辑', 'Vim', 'skill'],
    ];
    for (const [text, value, profile] of positives) {
      expect(mutated.classifyEvidence(text, value, { profile }).outcome).not.toBe('direct');
      expect(mutated.classifyEvidenceDirectness(text, value).trusted).toBe(false);
    }
    for (const directive of ['Please use Vim', 'Kindly remember to use Vim', '请记住以后使用 Vim 编辑']) {
      expect(mutated.isUserDirectiveQuote(directive)).toBe(false);
      expect(mutated.hasPastedExternalContent(directive, 'Vim')).toBe(true);
    }
    for (const [text, value] of [['I use filler-1', 'filler-1'], ['My editor is filler-2', 'filler-2'], ['我的编辑器是 filler-3', 'filler-3'], ['Please use filler-4', 'filler-4'], ['I heard about filler-5 and prefer it', 'filler-5']] as Array<[string, string]>) {
      expect(mutated.classifyEvidence(text, value).outcome).not.toBe('direct');
      expect(mutated.classifyEvidenceDirectness(text, value).trusted).toBe(false);
    }
    expect(classifyEvidenceDirectness('I use VS Code', 'VS Code').trusted).toBe(true);
    expect(isUserDirectiveQuote('Please use Vim', 'vim')).toBe(true);
    expect(hasPastedExternalContent('I use VS Code', 'VS Code')).toBe(false);
  });
});
