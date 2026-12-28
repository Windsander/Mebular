// Code-owned hard safety budgets (cannot be raised by any Lexicon pack).
import type { LexiconView } from './lexicon-view.js';

export interface HardLimits {
  readonly windowCodeUnits: number;
  readonly maxTokens: number;
  readonly maxClauses: number;
  readonly maxNesting: number;
  readonly maxBlockers: number;
  readonly maxSentenceScan: number;
  readonly maxInputCodeUnits: number;
  readonly maxCjkPrefixScanCodePoints: number;
  readonly joinerWindowTokens: number;
  readonly maxInvJoinerRun: number;
  readonly maxAllJoinerRun: number;
  readonly maxWindowJoinerCount: number;
  readonly maxInvisiblePerInput: number;
  readonly maxDecisionSharedSteps: number;
  readonly maxAstDepth: number;
  readonly maxAstNodesPerTemplate: number;
  readonly maxAstMemoCells: number;
}

export interface BuiltinSignatureSpec {
  readonly argCount: number;
  readonly requiredOps: readonly string[];
  readonly minInts: number;
  readonly maxInts: number;
  readonly category: string;
}

export type SignatureTable = Readonly<Record<string, BuiltinSignatureSpec>>;

export interface LexiconAstParams {
  readonly builtinId?: string;
  readonly ints?: readonly number[];
  readonly mode?: string;
  readonly flags?: readonly boolean[];
  readonly intParam0?: number;
  readonly intParam1?: number;
  readonly boolParam0?: boolean;
  readonly boolParam1?: boolean;
  readonly [key: string]: unknown;
}

export interface LexiconAstNode {
  readonly op: string;
  readonly ref?: string;
  readonly args?: readonly LexiconAstNode[];
  readonly min?: number;
  readonly max?: number;
  readonly slot?: string;
  readonly params?: LexiconAstParams;
  readonly [key: string]: unknown;
}
export const HARD_LIMITS: HardLimits = Object.freeze({
  windowCodeUnits: 2048,
  maxTokens: 256,
  maxClauses: 24,
  maxNesting: 4,
  maxBlockers: 32,
  maxSentenceScan: 64,
  maxInputCodeUnits: 8192,
  maxCjkPrefixScanCodePoints: 4,
  joinerWindowTokens: 64,
  maxInvJoinerRun: 4,
  maxAllJoinerRun: 8,
  maxWindowJoinerCount: 32,
  maxInvisiblePerInput: 32,
  maxDecisionSharedSteps: 8_000_000,
  maxAstDepth: 8,
  maxAstNodesPerTemplate: 256,
  maxAstMemoCells: 0, // P1-5: memo disabled (0 cells allowed)
});

// R2 P1-2: Pure constant builtin signature table mechanically derived from G0-B/builtin-arg-signatures.json.
// Shared by pure-JS pack-validator AND engine factory (assertEngineAdmissibleAst) so argCount / requiredOps /
// minInts / maxInts / category never drift across layers. Verified field-by-field against builtin-arg-signatures.json
// in G0-B tests and cross-consistency. Deeply frozen; pure module with zero imports (hot-path safe).
export const BUILTIN_SIGNATURE_TABLE: SignatureTable = Object.freeze({
  "evidence.blk.anaphor": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-set", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.bracket": Object.freeze({ argCount: 6, requiredOps: Object.freeze(["ref-char-class", "ref-char-class", "ref-char-class", "ref-char-class", "ref-set", "ref-set"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.conditional": Object.freeze({ argCount: 4, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-set", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.first-person-marker": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-set", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-structural-state" }),
  "evidence.blk.generic-you": Object.freeze({ argCount: 3, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-set"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.glued-or-trailing-gerund": Object.freeze({ argCount: 0, requiredOps: Object.freeze([]), minInts: 0, maxInts: 0, category: "blocker-clause" }),
  "evidence.blk.han-third-party": Object.freeze({ argCount: 11, requiredOps: Object.freeze(["ref-category", "ref-set", "ref-set", "ref-set", "ref-set", "ref-set", "ref-category-list", "ref-char-class", "ref-char-class", "ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-clause" }),
  "evidence.blk.history": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.modal": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.negation": Object.freeze({ argCount: 3, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-set"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.passive-by": Object.freeze({ argCount: 4, requiredOps: Object.freeze(["ref-set", "ref-category", "ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.perception": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.plain-nonempty-or-value": Object.freeze({ argCount: 0, requiredOps: Object.freeze([]), minInts: 0, maxInts: 0, category: "blocker-structural-state" }),
  "evidence.blk.possessive-owner": Object.freeze({ argCount: 5, requiredOps: Object.freeze(["ref-char-class", "ref-char-class", "ref-char-class", "ref-char-class", "ref-set"]), minInts: 1, maxInts: 1, category: "blocker-sentence" }),
  "evidence.blk.prep-attribution": Object.freeze({ argCount: 12, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-category", "ref-category", "ref-category", "ref-set", "ref-set", "ref-set", "ref-set", "ref-set", "ref-set", "ref-set"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.question": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-char-class", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.reason": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.report-verb": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.schema-head-ref": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-category"]), minInts: 0, maxInts: 0, category: "blocker-structural-state" }),
  "evidence.blk.third-party-after-conj": Object.freeze({ argCount: 5, requiredOps: Object.freeze(["ref-set", "ref-category", "ref-category", "ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-clause" }),
  "evidence.blk.third-party-signal": Object.freeze({ argCount: 21, requiredOps: Object.freeze(["ref-set", "ref-set", "ref-category", "ref-category", "ref-set", "ref-category", "ref-category", "ref-category", "ref-category", "ref-category", "ref-char-class", "ref-char-class", "ref-char-class", "ref-char-class", "ref-set", "ref-category", "ref-category", "ref-category", "ref-category", "ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-clause" }),
  "evidence.blk.unsupported": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.value-blocked-param": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-value-pre" }),
  "evidence.blk.vendor-origin": Object.freeze({ argCount: 4, requiredOps: Object.freeze(["ref-category", "ref-set", "ref-char-class", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-clause" }),
  "evidence.blk.zh-attr-prep": Object.freeze({ argCount: 4, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-sentence" }),
  "evidence.blk.zh-first-person-third-party": Object.freeze({ argCount: 12, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-char-class", "ref-char-class", "ref-char-class", "ref-char-class", "ref-set", "ref-category", "ref-category", "ref-category", "ref-category", "ref-category"]), minInts: 0, maxInts: 0, category: "blocker-clause" }),
  "evidence.blk.zh-third-party-attr": Object.freeze({ argCount: 8, requiredOps: Object.freeze(["ref-set", "ref-set", "ref-category", "ref-category", "ref-category", "ref-set", "ref-category", "ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-clause" }),
  "evidence.fmt.blockquote": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.fmt.colon": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-set"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.fmt.external-source": Object.freeze({ argCount: 4, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-char-class", "ref-char-class"]), minInts: 1, maxInts: 1, category: "blocker-formatting" }),
  "evidence.fmt.fence": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.fmt.quoted-any": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.fmt.quoted-full": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.fmt.structured-start": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.fmt.tool-payload": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-set"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.fmt.url": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-set", "ref-char-class"]), minInts: 0, maxInts: 0, category: "blocker-formatting" }),
  "evidence.pos.s1-en": Object.freeze({ argCount: 7, requiredOps: Object.freeze(["ref-category", "ref-set", "ref-category", "ref-category", "ref-category", "ref-category", "ref-char-class"]), minInts: 1, maxInts: 1, category: "positive-template" }),
  "evidence.pos.s1-zh": Object.freeze({ argCount: 6, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-category", "ref-category", "ref-category", "ref-char-class"]), minInts: 1, maxInts: 1, category: "positive-template" }),
  "evidence.pos.s2-en": Object.freeze({ argCount: 5, requiredOps: Object.freeze(["ref-set", "ref-category", "ref-category", "ref-set", "ref-category"]), minInts: 1, maxInts: 1, category: "positive-template" }),
  "evidence.pos.s2-zh": Object.freeze({ argCount: 6, requiredOps: Object.freeze(["ref-set", "ref-category", "ref-set", "ref-set", "ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "positive-template" }),
  "evidence.pos.s3-en": Object.freeze({ argCount: 6, requiredOps: Object.freeze(["ref-set", "ref-category", "ref-set", "ref-category", "ref-category", "ref-category"]), minInts: 1, maxInts: 1, category: "positive-template" }),
  "evidence.pos.s3-zh": Object.freeze({ argCount: 4, requiredOps: Object.freeze(["ref-set", "ref-set", "ref-set", "ref-char-class"]), minInts: 1, maxInts: 1, category: "positive-template" }),
  "evidence.pos.s4-combined": Object.freeze({ argCount: 8, requiredOps: Object.freeze(["ref-template", "ref-template", "ref-category", "ref-category", "ref-category", "ref-char-class", "ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "positive-template" }),
  "evidence.pos.s4-en": Object.freeze({ argCount: 13, requiredOps: Object.freeze(["ref-category", "ref-category", "ref-category", "ref-category", "ref-category", "ref-set", "ref-set", "ref-set", "ref-set", "ref-char-class", "ref-char-class", "ref-char-class", "ref-char-class"]), minInts: 1, maxInts: 1, category: "positive-template" }),
  "evidence.pos.s4-zh": Object.freeze({ argCount: 9, requiredOps: Object.freeze(["ref-set", "ref-set", "ref-set", "ref-set", "ref-set", "ref-category-list", "ref-char-class", "ref-char-class", "ref-category"]), minInts: 0, maxInts: 0, category: "positive-template" }),
  "evidence.pos.s6-en": Object.freeze({ argCount: 11, requiredOps: Object.freeze(["ref-set", "ref-set", "ref-set", "ref-category", "ref-set", "ref-set", "ref-set", "ref-category", "ref-category", "ref-char-class", "ref-char-class"]), minInts: 1, maxInts: 1, category: "positive-template" }),
  "evidence.pos.s6-zh": Object.freeze({ argCount: 4, requiredOps: Object.freeze(["ref-category", "ref-template", "ref-char-class", "ref-char-class"]), minInts: 0, maxInts: 0, category: "positive-template" }),
  "evidence.soft.ambiguous-coord": Object.freeze({ argCount: 2, requiredOps: Object.freeze(["ref-set", "ref-set"]), minInts: 1, maxInts: 1, category: "soft-reason" }),
  "evidence.soft.bare-evaluation": Object.freeze({ argCount: 1, requiredOps: Object.freeze(["ref-category"]), minInts: 0, maxInts: 0, category: "soft-reason" }),
  "evidence.soft.loose-possessive": Object.freeze({ argCount: 7, requiredOps: Object.freeze(["ref-set", "ref-category", "ref-category", "ref-set", "ref-set", "ref-category", "ref-char-class"]), minInts: 0, maxInts: 0, category: "soft-reason" }),
});
export const AST_PARAM_MODE_ENUM = Object.freeze(["default", "allow-schema-suffix", "disallow-schema-suffix", "strict-compact-eq", "sentence-start", "clause-start", "token-start", "after-token-end", "between-tokens", "exclude-value-tokens", "include-value-tokens", "non-value-non-punct", "token-norm", "plain-token-index", "value-param", "text", "trimmed", "slot-text", "predicate-boolean", "assertion", "skill"]);

const AST_PARAM_MODE_SET = new Set(AST_PARAM_MODE_ENUM);
const AST_PARAM_ALLOWED_KEYS = new Set(['intParam0', 'intParam1', 'boolParam0', 'boolParam1', 'mode', 'builtinId', 'ints', 'flags']);
const AST_NODE_ALLOWED_KEYS = new Set(['op', 'ref', 'args', 'min', 'max', 'slot', 'params']);
const REF_OPS_SHARED = new Set(['ref-set', 'ref-category', 'ref-char-class', 'ref-category-list', 'ref-template']);
const NAMESPACE_REF_RE_SHARED = /^([a-z][a-z0-9.-]{1,63}#)?[a-z][a-zA-Z0-9._:-]{1,127}$/;
const BARE_CATEGORY_REF_RE_SHARED = /^[a-z][a-zA-Z0-9._:-]{1,127}$/;
const AST_SLOT_RE_SHARED = /^[A-Z][A-Z0-9_]{0,31}$/;
const SEQ_ALT_SET = new Set(['seq', 'alt']);
const COND_CAT_ARG_SET = new Set(['cond-sentence-cue-absent', 'cond-text-cue-absent', 'cond-token-in-category']);
const COND_ZERO_ARG_SET = new Set(['cond-value-blocked', 'cond-value-not-blocked', 'cond-slot-matches-value', 'cond-clause-value-present', 'cond-sentence-value-present', 'cond-profile-is']);
const SOFT_REASON_CODES_SHARED = new Set(['AMBIGUOUS_ANCHOR', 'MODIFIER_UNRESOLVED', 'NO_POSITIVE_SUPPORT', 'UNRECOGNIZED_STRUCTURE']);
const SOFT_SPEC_ALLOWED_KEYS = new Set(['stepKind', 'reasonCode', 'builtinId', 'args', 'ints']);

function isSafeInt0To8192(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= 8192;
}

// Shared pure AST position / arity / O-3 slot signature / params shape / context category checker.
// contextCategory: 'any' | 'positive-template' | 'blocker' | 'soft-reason'.
// Bounded traversal: stops descending once node budget (HARD_LIMITS.maxAstNodesPerTemplate) is exceeded.
// Used verbatim by pack-validator (validateBuiltinAstSignatures) and createPackDrivenEngine factory admission.
export function collectAstAdmissionErrors(
  ast: unknown,
  contextCategory = 'any',
  signatureTable: SignatureTable = BUILTIN_SIGNATURE_TABLE,
): string[] {
  const errors: string[] = [];
  let visitedNodes = 0;
  const maxNodes = HARD_LIMITS.maxAstNodesPerTemplate;
  const maxDepth = HARD_LIMITS.maxAstDepth;

  const checkParamsShape = (p: unknown, label: string): void => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      errors.push(`${label} params must be a non-array object`);
      return;
    }
    const params = p as Record<string, unknown>;
    for (const k of Object.keys(params)) {
      if (!AST_PARAM_ALLOWED_KEYS.has(k)) errors.push(`${label} params unexpected key ${k}`);
    }
    if (params.intParam0 !== undefined && (typeof params.intParam0 !== 'number' || !Number.isInteger(params.intParam0) || params.intParam0 < 0 || params.intParam0 > 8192)) errors.push(`${label} params.intParam0 out of 0..8192`);
    if (params.intParam1 !== undefined && (typeof params.intParam1 !== 'number' || !Number.isInteger(params.intParam1) || params.intParam1 < 0 || params.intParam1 > 8192)) errors.push(`${label} params.intParam1 out of 0..8192`);
    if (params.boolParam0 !== undefined && typeof params.boolParam0 !== 'boolean') errors.push(`${label} params.boolParam0 must be boolean`);
    if (params.boolParam1 !== undefined && typeof params.boolParam1 !== 'boolean') errors.push(`${label} params.boolParam1 must be boolean`);
    if (params.mode !== undefined && (typeof params.mode !== 'string' || !AST_PARAM_MODE_SET.has(params.mode))) errors.push(`${label} params.mode not in schema enum: ${String(params.mode)}`);
    if (params.builtinId !== undefined && (typeof params.builtinId !== 'string' || !Object.prototype.hasOwnProperty.call(signatureTable, params.builtinId))) errors.push(`${label} params.builtinId not a known builtinId: ${String(params.builtinId)}`);
    if (params.ints !== undefined) {
      if (!Array.isArray(params.ints)) errors.push(`${label} params.ints must be an array`);
      else {
        if (params.ints.length > 16) errors.push(`${label} params.ints exceeds maxItems 16`);
        for (let i = 0; i < params.ints.length; i++) if (!isSafeInt0To8192(params.ints[i])) errors.push(`${label} params.ints[${i}] not safe integer in [0,8192]: ${String(params.ints[i])}`);
      }
    }
    if (params.flags !== undefined && (!Array.isArray(params.flags) || params.flags.length > 8 || !params.flags.every((x) => typeof x === 'boolean'))) {
      errors.push(`${label} params.flags must be boolean[] maxItems 8`);
    }
  };

  const walk = (input: unknown, allowRef: boolean, ctxCat: string, depth: number): void => {
    visitedNodes += 1;
    if (visitedNodes > maxNodes) return; // Already over node budget; record once below via guard flag
    if (depth > maxDepth) { errors.push(`AST depth ${depth} exceeds maxDepth ${maxDepth}`); return; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      errors.push('AST node must be a non-array object');
      return;
    }
    const n = input as Record<string, unknown>;
    for (const k of Object.keys(n)) {
      if (!AST_NODE_ALLOWED_KEYS.has(k)) errors.push(`AST node unexpected property ${k} (additionalProperties:false)`);
    }
    if (n.ref !== undefined) {
      if (typeof n.ref !== 'string' || !NAMESPACE_REF_RE_SHARED.test(n.ref) || n.ref.length > 192) errors.push(`invalid ref string value: ${String(n.ref)}`);
    }
    if (n.min !== undefined && (typeof n.min !== 'number' || !Number.isInteger(n.min) || n.min < 0 || n.min > 64)) errors.push(`node min must be integer in 0..64`);
    if (n.max !== undefined && (typeof n.max !== 'number' || !Number.isInteger(n.max) || n.max < 0 || n.max > 64)) errors.push(`node max must be integer in 0..64`);
    if (n.slot !== undefined && (typeof n.slot !== 'string' || !AST_SLOT_RE_SHARED.test(n.slot))) errors.push(`node slot pattern invalid: ${String(n.slot)}`);
    if (n.params !== undefined) checkParamsShape(n.params, String(n.op || 'node'));

    if (typeof n.op !== 'string') { errors.push('AST node op must be string'); return; }

    if (REF_OPS_SHARED.has(n.op)) {
      if (!allowRef) errors.push(`ref node op=${n.op} not allowed at this AST position (only builtin slot args and specified cond-* ref slots)`);
      if (typeof n.ref !== 'string' || !n.ref) errors.push(`ref node missing ref string (${n.op})`);
      else if (!NAMESPACE_REF_RE_SHARED.test(n.ref) || n.ref.length > 192) errors.push(`ref string pattern invalid: ${n.ref}`);
      if (n.op === 'ref-category' || n.op === 'ref-category-list') {
        if (typeof n.ref === 'string' && (n.ref.includes('#') || !BARE_CATEGORY_REF_RE_SHARED.test(n.ref))) errors.push(`${n.op} ref must be a bare category/category-list name (no #): ${n.ref}`);
      }
      if (n.args !== undefined && (!Array.isArray(n.args) || n.args.length !== 0)) errors.push(`ref node ${n.op} must not have child args`);
      return;
    }
    if (n.op === 'builtin-predicate') {
      if (!n.params || typeof n.params !== 'object' || Array.isArray(n.params)) {
        errors.push('builtin-predicate params must be an object');
        return;
      }
      const params = n.params as Record<string, unknown>;
      const bid = params.builtinId;
      const spec = typeof bid === 'string' ? signatureTable[bid] : undefined;
      if (!spec) { errors.push(`unknown builtinId: ${String(bid)}`); return; }
      if (ctxCat === 'positive-template' && spec.category !== 'positive-template') {
        errors.push(`builtin context mismatch: template AST requires positive-template builtin, got ${bid} (${spec.category})`);
      } else if (ctxCat === 'blocker' && !spec.category.startsWith('blocker-')) {
        errors.push(`builtin context mismatch: blocker condition requires blocker-* builtin, got ${bid} (${spec.category})`);
      } else if (ctxCat === 'soft-reason' && spec.category !== 'soft-reason') {
        errors.push(`builtin context mismatch: softReasonSpecs requires soft-reason builtin, got ${bid} (${spec.category})`);
      }
      if (!Array.isArray(n.args)) {
        errors.push(`${String(bid)} args must be an array`);
      } else {
        if (n.args.length !== spec.argCount) errors.push(`${String(bid)} args.length=${n.args.length} expected ${spec.argCount}`);
        for (let i = 0; i < n.args.length && i < maxNodes; i++) {
          const a = n.args[i] as Record<string, unknown> | null | undefined;
          const expOp = spec.requiredOps[i];
          if (a && typeof a === 'object' && !Array.isArray(a) && typeof expOp === 'string' && a.op === expOp) {
            walk(a, true, ctxCat, depth + 1);
          } else {
            if (!a || typeof a !== 'object' || Array.isArray(a)) errors.push(`${String(bid)} arg[${i}] must be object`);
            else if (typeof expOp !== 'string' || a.op !== expOp) errors.push(`${String(bid)} arg[${i}] op=${String(a.op)} expected ${expOp}`);
          }
        }
      }
      if (!Array.isArray(params.ints)) {
        errors.push(`${String(bid)} params.ints must be an array`);
      } else if (params.ints.length < spec.minInts || params.ints.length > spec.maxInts) {
        errors.push(`${String(bid)} ints.length=${params.ints.length} outside [${spec.minInts},${spec.maxInts}]`);
      }
      return;
    }
    if (SEQ_ALT_SET.has(n.op)) {
      if (!Array.isArray(n.args)) { errors.push(`${n.op} args must be an array`); return; }
      if (n.args.length < 1 || n.args.length > 32) errors.push(`${n.op} args.length=${n.args.length} outside [1,32]`);
      for (const c of n.args) { if (visitedNodes >= maxNodes) { errors.push('AST nodes exceed maxNodes 256'); return; } walk(c, false, ctxCat, depth + 1); }
      return;
    }
    if (n.op === 'not') {
      if (!Array.isArray(n.args) || n.args.length !== 1) { errors.push(`not args.length must be 1`); return; }
      walk(n.args[0], false, ctxCat, depth + 1);
      return;
    }
    if (n.op === 'cond-surface-in-set') {
      const firstArg = Array.isArray(n.args) ? n.args[0] as Record<string, unknown> | undefined : undefined;
      if (!Array.isArray(n.args) || n.args.length !== 1 || !firstArg || firstArg.op !== 'ref-set') { errors.push(`cond-surface-in-set must have exactly 1 ref-set arg`); return; }
      walk(firstArg, true, ctxCat, depth + 1);
      return;
    }
    if (COND_CAT_ARG_SET.has(n.op)) {
      const firstArg = Array.isArray(n.args) ? n.args[0] as Record<string, unknown> | undefined : undefined;
      if (!Array.isArray(n.args) || n.args.length !== 1 || !firstArg || firstArg.op !== 'ref-category') { errors.push(`${n.op} must have exactly 1 ref-category arg`); return; }
      walk(firstArg, true, ctxCat, depth + 1);
      return;
    }
    if (COND_ZERO_ARG_SET.has(n.op)) {
      if (n.args !== undefined && (!Array.isArray(n.args) || n.args.length !== 0)) errors.push(`${n.op} must have 0 args (args omitted or [])`);
      if (n.op === 'cond-profile-is') {
        const p = n.params as Record<string, unknown> | undefined;
        if (!p || typeof p !== 'object' || Array.isArray(p) || !['assertion', 'skill'].includes(String(p.mode))) {
          errors.push('cond-profile-is params.mode must be explicitly assertion or skill');
        }
      }
      return;
    }
    errors.push(`unknown AST op: ${String(n.op)}`);
  };

  walk(ast, false, contextCategory, 1);
  if (visitedNodes > maxNodes && !errors.some((e) => e.includes('maxNodes') || e.includes('exceeds'))) {
    errors.push(`AST node count exceeds maxNodes ${maxNodes}`);
  }
  return errors;
}

export function deriveSignatureTableFromDoc(sigDoc: unknown): Record<string, BuiltinSignatureSpec> {
  const out: Record<string, BuiltinSignatureSpec> = {};
  const doc = (sigDoc && typeof sigDoc === 'object' ? sigDoc : {}) as { builtins?: Record<string, { argCount: number; args?: ReadonlyArray<{ requiredOp: string }>; minInts: number; maxInts: number; category: string }> };
  const builtins = doc.builtins || {};
  for (const bid of Object.keys(builtins)) {
    const s = builtins[bid]!;
    out[bid] = { argCount: s.argCount, requiredOps: (s.args || []).map((a) => a.requiredOp), minInts: s.minInts, maxInts: s.maxInts, category: s.category };
  }
  return out;
}

export function collectAstRefNodes(ast: unknown): LexiconAstNode[] {
  const out: LexiconAstNode[] = [];
  const w = (input: unknown): void => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const n = input as Record<string, unknown>;
    if (typeof n.op === 'string' && REF_OPS_SHARED.has(n.op)) { out.push(input as LexiconAstNode); return; }
    for (const c of (Array.isArray(n.args) ? n.args : [])) w(c);
  };
  w(ast);
  return out;
}

// Shared AST ref existence + target-kind resolver rules (validator AND engine factory both call this verbatim):
export function collectAstRefTargetErrors(
  ast: unknown,
  view: LexiconView,
  categoryExistsFn: (ref: unknown) => boolean,
  ownerLabel = '',
): string[] {
  const errors: string[] = [];
  for (const n of collectAstRefNodes(ast)) {
    try {
      const ref = n.ref as string;
      if (n.op === 'ref-category') {
        if (!categoryExistsFn(ref)) errors.push(`${ownerLabel}:dangling category ref ${ref}`);
      } else if (n.op === 'ref-category-list') {
        if (!view.policy.categoryLists || !view.policy.categoryLists[ref]) errors.push(`${ownerLabel}:dangling category-list ref ${ref}`);
      } else if (n.op === 'ref-template') {
        const t = view.resolveEntryRef(ref);
        if (t.kind !== 'template') errors.push(`${ownerLabel}:ref-template points to non-template ${ref}`);
      } else if (n.op === 'ref-set') {
        const s = view.resolveEntryRef(ref);
        if (s.kind !== 'surface-set') errors.push(`${ownerLabel}:ref-set target kind must be surface-set (got ${s.kind}) ${ref}`);
        else if (!Array.isArray(s.surfaces) || s.surfaces.length === 0) errors.push(`${ownerLabel}:empty ref-set ${ref}`);
      } else if (n.op === 'ref-char-class') {
        const cc = view.resolveEntryRef(ref);
        if (cc.kind !== 'char-class') errors.push(`${ownerLabel}:ref-char-class points to non-char-class ${ref}`);
        else if (!view.charClassRanges.has(cc.id)) errors.push(`${ownerLabel}:dangling char-class ref ${ref}`);
      }
    } catch (err) {
      errors.push(`${ownerLabel}:ref resolution error ${String(err && (err as Error).message ? (err as Error).message : err)}`);
    }
  }
  return errors;
}

// Shared policy setEntryRefs / charClassRefs / schedules resolution & kind checks (validator AND factory):
export function collectPolicyRefAndScheduleErrors(view: LexiconView): string[] {
  const errors: string[] = [];
  for (const [k, refStr] of Object.entries(view.policy.setEntryRefs || {})) {
    try { view.resolveEntryRef(refStr); } catch (err) { errors.push(`policy.setEntryRefs.${k}:ref resolution error ${(err as Error).message}`); }
  }
  for (const [k, refStr] of Object.entries(view.policy.charClassRefs || {})) {
    try {
      const cc = view.resolveEntryRef(refStr);
      if (cc.kind !== 'char-class') errors.push(`policy.charClassRefs.${k}:target is not char-class (${cc.kind})`);
      else if (!view.charClassRanges.has(cc.id)) errors.push(`policy.charClassRefs.${k}:char-class ranges missing`);
    } catch (err) { errors.push(`policy.charClassRefs.${k}:ref resolution error ${(err as Error).message}`); }
  }
  for (const [sk, list] of Object.entries(view.policy.schedules || {})) {
    if (!Array.isArray(list)) { errors.push(`schedule ${sk} must be array`); continue; }
    for (const id of list) {
      if (typeof id !== 'string' || !NAMESPACE_REF_RE_SHARED.test(id)) { errors.push(`schedule ${sk} invalid ref string ${String(id)}`); continue; }
      let e: ReturnType<LexiconView['resolveEntryRef']> | null = null;
      try { e = view.resolveEntryRef(id); } catch (err) { errors.push(`schedule ${sk} ref resolution error ${(err as Error).message}`); continue; }
      if (sk.startsWith('positive') || sk.startsWith('coreStructure')) {
        if (!e || e.kind !== 'template') errors.push(`schedule ${sk} references non-template ${id}`);
      } else if (sk.startsWith('blockerPhase')) {
        if (!e || e.kind !== 'blocker-binding') errors.push(`schedule ${sk} references non-blocker ${id}`);
        else if (e.blockerSpec!.phase !== sk.replace('blockerPhase', '').replace(/^[A-Z]/, (c) => c.toLowerCase())) errors.push(`blocker ${id} phase field mismatch with schedule ${sk}`);
      } else {
        errors.push(`schedule ${sk} is not a recognized schedule domain (positive*/coreStructure*/blockerPhase* only)`);
      }
    }
  }
  return errors;
}

// Shared softReasonSpecs admission check on merged policy.softReasonSpecs (validator AND factory):
export function collectSoftReasonSpecsAdmissionErrors(
  view: LexiconView,
  signatureTable: SignatureTable = BUILTIN_SIGNATURE_TABLE,
  categoryExistsFn: ((ref: unknown) => boolean) | null = null,
): string[] {
  const errors: string[] = [];
  for (const s of view.policy.softReasonSpecs || []) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) { errors.push('softReasonSpecs item must be object'); continue; }
    for (const k of Object.keys(s)) if (!SOFT_SPEC_ALLOWED_KEYS.has(k)) errors.push(`softReasonSpecs unexpected key ${k}`);
    if (!SOFT_REASON_CODES_SHARED.has(s.reasonCode)) errors.push(`softReasonSpecs invalid reasonCode ${String(s.reasonCode)}`);
    if (s.stepKind === 'builtin') {
      const astNode = { op: 'builtin-predicate', args: s.args, params: { builtinId: s.builtinId, ints: s.ints } };
      for (const e of collectAstAdmissionErrors(astNode, 'soft-reason', signatureTable)) errors.push(`softReasonSpecs(${String(s.builtinId)}):${e}`);
      if (typeof categoryExistsFn === 'function') {
        for (const e of collectAstRefTargetErrors(astNode, view, categoryExistsFn, `softReasonSpecs(${String(s.builtinId)})`)) errors.push(e);
      }
    } else if (s.stepKind === 'no-value-anchor') {
      if (s.args !== undefined && (!Array.isArray(s.args) || s.args.length > 0)) errors.push(`softReasonSpecs(no-value-anchor) must not carry args`);
    } else {
      errors.push(`softReasonSpecs unknown stepKind ${String(s.stepKind)}`);
    }
  }
  return errors;
}

// === R2.1 additions (idempotent managed block — do not edit by hand; derived from category-registry.json and seed contract) ===
// Shared 39-category categoryRegistry domain (identical set used by validator and engine factory for categoryExists — no fs needed in hot path):
export const CANONICAL_CATEGORY_IDS = Object.freeze(["enAdverbs", "enAssertVerbs", "enAttributionPreps", "enAuxDo", "enConditional", "enConj", "enCopula", "enDet", "enDirectiveFrame", "enDirectiveMarkers", "enDirectivePhrases", "enDirectiveVerb", "enExternalPhrases", "enFirstPerson", "enHedge", "enHistory", "enModal", "enNeg", "enPerception", "enPronOther", "enReason", "enReportVerbs", "schemaEn", "schemaZh", "zhAnaphor", "zhAssertAux", "zhAssertVerbs", "zhAttributionMarkers", "zhAttributionPreps", "zhConditional", "zhConj", "zhFirstPerson", "zhHedge", "zhHistory", "zhModal", "zhNeg", "zhPerception", "zhQuestion", "zhReason"]);

export const CANONICAL_CATEGORY_LOOKUP = Object.freeze({"enAdverbs": true, "enAssertVerbs": true, "enAttributionPreps": true, "enAuxDo": true, "enConditional": true, "enConj": true, "enCopula": true, "enDet": true, "enDirectiveFrame": true, "enDirectiveMarkers": true, "enDirectivePhrases": true, "enDirectiveVerb": true, "enExternalPhrases": true, "enFirstPerson": true, "enHedge": true, "enHistory": true, "enModal": true, "enNeg": true, "enPerception": true, "enPronOther": true, "enReason": true, "enReportVerbs": true, "schemaEn": true, "schemaZh": true, "zhAnaphor": true, "zhAssertAux": true, "zhAssertVerbs": true, "zhAttributionMarkers": true, "zhAttributionPreps": true, "zhConditional": true, "zhConj": true, "zhFirstPerson": true, "zhHedge": true, "zhHistory": true, "zhModal": true, "zhNeg": true, "zhPerception": true, "zhQuestion": true, "zhReason": true});

export function canonicalCategoryExists(ref: unknown): boolean {
  return typeof ref === 'string' && Object.prototype.hasOwnProperty.call(CANONICAL_CATEGORY_LOOKUP, ref);
}

// R2.1 P1: exact phase -> allowed builtin site category binding (100% matches seed and call-site context shape):
// valuePre & formatting pass valueCtx (no sentence/clause); sentenceMain passes sentence ctx (no clause); candidateClause passes clause ctx.
export const BLOCKER_PHASE_ALLOWED_CATEGORIES = Object.freeze({
  "valuePre": Object.freeze(["blocker-value-pre"]),
  "formatting": Object.freeze(["blocker-formatting"]),
  "extraUnanchoredPre": Object.freeze(["blocker-structural-state"]),
  "sentenceMain": Object.freeze(["blocker-sentence"]),
  "structuralState": Object.freeze(["blocker-structural-state"]),
  "candidateClause": Object.freeze(["blocker-clause"]),
});

export function collectBlockerPhaseBindingErrors(
  entriesIterable: Iterable<unknown> | readonly unknown[] | undefined,
  signatureTable: SignatureTable = BUILTIN_SIGNATURE_TABLE,
): string[] {
  const errors: string[] = [];
  for (const e0 of entriesIterable || []) {
    if (!e0 || typeof e0 !== 'object') continue;
    const e = e0 as { id?: unknown; blockerSpec?: { phase?: unknown; condition?: { op?: unknown; params?: { builtinId?: unknown } } } };
    const bs = e.blockerSpec;
    if (!bs || typeof bs !== 'object') continue;
    const ph = String(bs.phase);
    if (!Object.prototype.hasOwnProperty.call(BLOCKER_PHASE_ALLOWED_CATEGORIES, ph)) {
      errors.push(`${e.id}:blockerSpec.phase invalid or unknown (${String(ph)})`);
      continue;
    }
    const cond = bs.condition;
    if (!cond || cond.op !== 'builtin-predicate' || !cond.params || typeof cond.params.builtinId !== 'string') {
      errors.push(`${e.id}:blocker condition must be builtin-predicate for phase/category binding`);
      continue;
    }
    const bid = cond.params.builtinId;
    const spec = signatureTable[bid];
    if (!spec) {
      errors.push(`${e.id}:unknown blocker builtinId ${bid}`);
      continue;
    }
    const allowed = (BLOCKER_PHASE_ALLOWED_CATEGORIES as Record<string, readonly string[]>)[ph]!;
    if (!allowed.includes(spec.category)) {
      errors.push(`${e.id}:blocker phase/category binding mismatch (phase=${ph} allows categories [${allowed.join(', ')}], got ${bid} category=${spec.category})`);
    }
  }
  return errors;
}
// === end R2.1 additions ===
