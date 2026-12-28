import { createHash } from 'node:crypto';
import { C } from './engine-singleton.js';

export interface GrammarViewRule {
  readonly id: string;
  readonly template: readonly string[];
  readonly profile?: 'assertion' | 'skill';
  readonly requires?: readonly string[];
  readonly outcome: 'direct';
  readonly priority: number;
}
export interface GrammarViewLookup {
  readonly tokenIndex: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  readonly closedIndex: Readonly<Record<string, boolean>>;
  readonly cjkIndex: Readonly<Record<string, boolean>>;
  readonly leadingArticleIndex: Readonly<Record<string, boolean>>;
}
export interface GrammarV1 {
  readonly version: string;
  readonly hash: string;
  readonly lists: Readonly<Record<string, readonly string[]>>;
  readonly entries: readonly { readonly s: string; readonly lang: string; readonly role: string }[];
  readonly rules: readonly GrammarViewRule[];
  readonly canonicalBytes: number;
}
type RawGrammar = Record<string, readonly string[]>;
type CategoryMeta = Record<string, { readonly role: string; readonly lang: string }>;

export function buildRulesFromView(): readonly GrammarViewRule[] {
  const byCode = new Map<string, GrammarViewRule>();
  for (const e of C.entriesById.values()) {
    if (e.kind !== 'template' || !e.template) continue;
    const t = e.template;
    if (!byCode.has(t.ruleCode)) {
      byCode.set(t.ruleCode, Object.freeze({
        id: t.ruleCode,
        template: Object.freeze([...(t.grammarTokens || [])]),
        profile: t.profile,
        outcome: t.outcome,
        priority: t.priority,
      }));
    }
  }
  return Object.freeze([...byCode.values()].sort((a, b) => a.priority - b.priority));
}

export function computeMaxHint(raw: RawGrammar): number {
  let max = 0;
  for (const entries of Object.values(raw)) {
    for (const entry of entries) {
      for (const part of entry.split(/\s+/u)) if (part.length > max) max = part.length;
    }
  }
  return Math.max(16, max + 4);
}
export function computeMaxCueLen(raw: RawGrammar, minLen: number): number {
  let max = 0;
  for (const entries of Object.values(raw)) {
    for (const entry of entries) {
      const joined = entry.replace(/\s+/gu, '').length;
      if (joined > max) max = joined;
    }
  }
  return Math.max(minLen, max);
}
export function computeMaxCueTokens(raw: RawGrammar, minTokens: number): number {
  let max = 1;
  for (const entries of Object.values(raw)) {
    for (const entry of entries) {
      const words = entry.trim().split(/\s+/u).filter(Boolean).length;
      if (words > max) max = words;
    }
  }
  return Math.max(max, minTokens);
}

export function buildGrammarLookup(raw: RawGrammar, categoryMeta: CategoryMeta): GrammarViewLookup {
  const tokenIndex: Record<string, Readonly<Record<string, boolean>>> = Object.create(null);
  const closedIndex: Record<string, boolean> = Object.create(null);
  const cjkIndex: Record<string, boolean> = Object.create(null);
  const leadingArticleIndex: Record<string, boolean> = Object.create(null);
  const anaphorDet: Record<string, boolean> = Object.create(null);
  for (const cat of Object.keys(raw)) {
    const dict: Record<string, boolean> = Object.create(null);
    for (const token of raw[cat] || []) { dict[token] = true; closedIndex[token] = true; }
    tokenIndex[cat] = Object.freeze(dict);
    if (categoryMeta[cat]!.lang === 'zh') {
      for (const s of raw[cat] || []) {
        if (s.length > 0 && C.ccKeyHas('scriptHanPure', s.codePointAt(0)!)) {
          let allHan = true;
          for (const ch of s) if (!C.ccKeyHas('scriptHanPure', ch.codePointAt(0)!)) allHan = false;
          if (allHan) cjkIndex[s] = true;
        }
      }
    }
  }
  // Multi-word surfaces contribute their parts to closedIndex (baseline behavior)
  for (const cat of Object.keys(raw)) {
    for (const s of raw[cat] || []) {
      if (s.includes(' ')) for (const part of s.split(/\s+/u)) if (part) closedIndex[part.toLowerCase()] = true;
    }
  }
  for (const w of C.listSet(C.setRefId('leadingArticleAnaphorDet'))) anaphorDet[w] = true;
  for (const w of raw.enDet || []) {
    const f = w.toLowerCase();
    if (!anaphorDet[f]) leadingArticleIndex[f] = true;
  }
  return Object.freeze({
    tokenIndex: Object.freeze(tokenIndex), closedIndex: Object.freeze(closedIndex),
    cjkIndex: Object.freeze(cjkIndex), leadingArticleIndex: Object.freeze(leadingArticleIndex),
  });
}

function canonical(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const rec = v as Record<string, unknown>;
  return '{' + Object.keys(rec).sort().map((k) => JSON.stringify(k) + ':' + canonical(rec[k])).join(',') + '}';
}

export function buildGrammarV1(
  raw: RawGrammar,
  rules: readonly GrammarViewRule[],
  categoryMeta: CategoryMeta,
  version: string,
  hash: string,
  expectedMetaHash: string,
): GrammarV1 {
  const entries: Array<{ readonly s: string; readonly lang: string; readonly role: string }> = [];
  const allowedRoles = ['PRON1', 'PRON_OTHER', 'DET', 'AUX', 'NEG', 'PREP', 'CONJ', 'REL', 'DIRECTIVE', 'ATTR_OP', 'STANCE_OP', 'TIME_HIST', 'HEDGE', 'SCHEMA_HEAD', 'CONTENT', 'SYMBOL'];
  const allowedLangs = ['en', 'zh', 'und'];
  for (const category of Object.keys(raw)) {
    const meta = categoryMeta[category];
    if (!meta || !allowedRoles.includes(meta.role)) throw new Error('EVIDENCE_GRAMMAR invalid category metadata: ' + category);
    if (!allowedLangs.includes(meta.lang)) throw new Error('EVIDENCE_GRAMMAR invalid category metadata: ' + category);
    for (const s of raw[category] || []) entries.push(Object.freeze({ s, lang: meta.lang, role: meta.role }));
  }
  const categoryKeys = Object.keys(categoryMeta);
  const rawKeys = Object.keys(raw);
  if (categoryKeys.length !== rawKeys.length || rawKeys.some((k) => !Object.prototype.hasOwnProperty.call(categoryMeta, k))) {
    throw new Error('EVIDENCE_GRAMMAR category metadata mismatch');
  }
  const metaHash = createHash('sha256').update(canonical(categoryMeta), 'utf8').digest('hex');
  if (metaHash !== expectedMetaHash) throw new Error('EVIDENCE_GRAMMAR category metadata hash mismatch');
  const canonicalGrammar = canonical({ entries: raw, rules });
  const bytes = Buffer.byteLength(canonicalGrammar, 'utf8');
  const computedHash = createHash('sha256').update('b1-evidence-grammar-v4\n' + canonicalGrammar, 'utf8').digest('hex'); // frozen legacy preimage domain; public version is renamed
  if (entries.length > 220 || rules.length > 16 || bytes > 8 * 1024 || computedHash !== hash) {
    throw new Error('EVIDENCE_GRAMMAR budget/hash mismatch: bytes=' + bytes + ' hash=' + computedHash);
  }
  return Object.freeze({ version, hash, lists: raw, entries: Object.freeze(entries), rules, canonicalBytes: bytes });
}
