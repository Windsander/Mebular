// Shared helpers for U1 formal verification scripts.
// Baseline is reconstructed read-only from git object 5f55d1d3; candidate is the built dist.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BASE_COMMIT = '5f55d1d39636114cbca6a3cadbd0eb158008237b';
export const EVIDENCE_DIR = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u1');
export const N1_RULE_PREFIX = 'evidence-auth-v1:';
export const N1_GRAMMAR_VERSION = 'evidence-grammar-v4';
export const AUTHORIZED_MIGRATED_STATIC_GATE_TEST_SHA256 = '5a36ff8ff54bc2bb93998e3d078c2bcf3935c75a69d1a1762a9ff10ce8383472';
const BASELINE_RULE_PREFIX = 'b1-auth-v1:';
const BASELINE_GRAMMAR_VERSION = 'b1-evidence-grammar-v4';
export function n1RuleIdToBaseline(ruleId) {
  return typeof ruleId === 'string' && ruleId.startsWith(N1_RULE_PREFIX)
    ? BASELINE_RULE_PREFIX + ruleId.slice(N1_RULE_PREFIX.length)
    : ruleId;
}
export function n1GrammarVersionToBaseline(version) {
  return version === N1_GRAMMAR_VERSION ? BASELINE_GRAMMAR_VERSION : version;
}
export function n1DecisionToBaselineEquiv(decision) {
  if (!decision || typeof decision !== 'object' || !Object.prototype.hasOwnProperty.call(decision, 'ruleId')) return decision;
  return {
    ...decision,
    ruleId: n1RuleIdToBaseline(decision.ruleId),
    grammarVersion: n1GrammarVersionToBaseline(decision.grammarVersion),
  };
}
export function baselineDecisionToN1Expected(decision) {
  if (!decision || typeof decision !== 'object' || !Object.prototype.hasOwnProperty.call(decision, 'ruleId')) return decision;
  const ruleId = typeof decision.ruleId === 'string' && decision.ruleId.startsWith(BASELINE_RULE_PREFIX)
    ? N1_RULE_PREFIX + decision.ruleId.slice(BASELINE_RULE_PREFIX.length)
    : decision.ruleId;
  const grammarVersion = decision.grammarVersion === BASELINE_GRAMMAR_VERSION ? N1_GRAMMAR_VERSION : decision.grammarVersion;
  return { ...decision, ruleId, grammarVersion };
}

const require = createRequire(path.join(ROOT, 'package.json'));
const ts = require('typescript');

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}
export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}
export function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}
export function canonical(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('canonical non-safe-integer');
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    const record = value;
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort((a, b) =>
      Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(record[k])).join(',') + '}';
  }
  throw new Error('canonical unsupported type ' + typeof value);
}
export function writeReport(relPath, report) {
  const out = path.isAbsolute(relPath) ? relPath : path.join(ROOT, relPath);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return out;
}
export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const baselineCache = new Map();
function loadBaselineModule(repoRelPath) {
  if (baselineCache.has(repoRelPath)) return baselineCache.get(repoRelPath).exports;
  const src = execFileSync('git', ['show', `${BASE_COMMIT}:${repoRelPath}`], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const js = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const moduleObject = { exports: {} };
  baselineCache.set(repoRelPath, moduleObject);
  const customRequire = (id) => {
    if (id === 'node:crypto') return crypto;
    if (id.startsWith('.')) {
      let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(repoRelPath), id));
      if (resolved.endsWith('.js')) resolved = resolved.slice(0, -3) + '.ts';
      return loadBaselineModule(resolved);
    }
    throw new Error(`unexpected baseline require: ${id} in ${repoRelPath}`);
  };
  new Function('require', 'module', 'exports', js)(customRequire, moduleObject, moduleObject.exports);
  return moduleObject.exports;
}

export function loadBaselineAll() {
  const sidecar = 'packages/memory-runtime/src/sidecar';
  return {
    ev: loadBaselineModule(`${sidecar}/evidence.ts`),
    rp: loadBaselineModule(`${sidecar}/role-policy.ts`),
    tok: loadBaselineModule(`${sidecar}/evidence/tokenizer.ts`),
    gram: loadBaselineModule(`${sidecar}/evidence/grammar.ts`),
    st: loadBaselineModule(`${sidecar}/evidence/structure.ts`),
    blk: loadBaselineModule(`${sidecar}/evidence/blockers.ts`),
    rules: loadBaselineModule(`${sidecar}/evidence/rules.ts`),
    decision: loadBaselineModule(`${sidecar}/evidence/decision.ts`),
    norm: loadBaselineModule(`${sidecar}/normalization.ts`),
    types: loadBaselineModule(`${sidecar}/evidence/types.ts`),
  };
}

export function candidateDistDir() {
  return path.join(ROOT, 'packages/memory-runtime/dist/sidecar');
}
export function assertCandidateBuilt() {
  const ev = path.join(candidateDistDir(), 'evidence.js');
  if (!fs.existsSync(ev)) throw new Error('candidate dist missing: run npm run build:memory-runtime first');
}
export async function loadCandidateAll() {
  assertCandidateBuilt();
  const dist = candidateDistDir();
  const imp = (rel) => import(pathToFileURL(path.join(dist, rel)).href);
  return {
    ev: await imp('evidence.js'),
    rp: await imp('role-policy.js'),
    tok: await imp('evidence/tokenizer.js'),
    gram: await imp('evidence/grammar.js'),
    st: await imp('evidence/structure.js'),
    blk: await imp('evidence/blockers.js'),
    rules: await imp('evidence/rules.js'),
    decision: await imp('evidence/decision.js'),
    norm: await imp('normalization.js'),
    types: await imp('evidence/types.js'),
    lexiconView: await imp('evidence/lexicon/lexicon-view.js'),
    lexiconIndex: await imp('evidence/lexicon/index.js'),
    seedPacks: await imp('evidence/lexicon/seed-packs.js'),
    engineSingleton: await imp('evidence/lexicon/engine-singleton.js'),
    stepBudget: await imp('evidence/lexicon/step-budget.js'),
    hardLimits: await imp('evidence/lexicon/hard-limits.js'),
    grayCore: await imp('evidence/lexicon/gray-core.js'),
  };
}
export function makeChunk(ev, text, messageId, role = 'user', threadId = 'th_u1_verify') {
  const contentHash = sha256Text(text);
  const computeSourceChunkId = ev.computeEvidenceSourceChunkId ?? ev.computeB1SourceChunkId;
  const sourceChunkId = computeSourceChunkId({
    agentId: 'opencode', threadId, messageId, role, chunkIndex: 0, contentHash,
  });
  return {
    sourceChunkId, messageId, role, chunkIndex: 0, contentHash, text,
    at: 1000, atValid: true, threadId, agentId: 'opencode',
    transcriptVisibleChars: text.length, transcriptTruncated: false,
  };
}
export function argValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  for (const arg of argv) if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return fallback;
}
