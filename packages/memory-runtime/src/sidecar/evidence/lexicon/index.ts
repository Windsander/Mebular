import { buildLexiconView } from './lexicon-view.js';
import {
  BUILTIN_SIGNATURE_TABLE,
  collectAstAdmissionErrors, collectAstRefTargetErrors,
  collectPolicyRefAndScheduleErrors, collectSoftReasonSpecsAdmissionErrors,
  collectBlockerPhaseBindingErrors, canonicalCategoryExists,
} from './hard-limits.js';
import { createTokenizerCore } from './tokenizer-core.js';
import { createStructureCore } from './structure-core.js';
import { createBlockerCore } from './blockers-core.js';
import { createRulesCore } from './rules-core.js';
import { createDecisionCore } from './decision-core.js';
import { createGrayCore } from './gray-core.js';
import type { LexiconEntry, LexiconPack, LexiconPackRecord, LexiconRegistry, LexiconView } from './lexicon-view.js';
import type { StepBudget } from './step-budget.js';
import type { TokenizerCore } from './tokenizer-core.js';
import type { StructureCore } from './structure-core.js';
import type { BlockerCore } from './blockers-core.js';
import type { RulesCore } from './rules-core.js';
import type { DecisionCore } from './decision-core.js';
import type { GrayCore, GrayObservationHints, GrayObservationInput, GrayObservationOptions, GrayPack } from './gray-core.js';

// Factory-time pure AST admission using the EXACT SAME shared pure functions + signature table as pack-validator.mjs
// (zero hand-copied arity/op/int/category logic; never runs per classify, imports no control-plane modules):
const NON_REF_PATTERN_OPS_FAC = new Set([
  'seq', 'alt', 'not', 'cond-sentence-cue-absent', 'cond-text-cue-absent', 'cond-token-in-category',
  'cond-value-blocked', 'cond-value-not-blocked', 'cond-slot-matches-value', 'cond-surface-in-set',
  'cond-clause-value-present', 'cond-sentence-value-present', 'cond-profile-is', 'builtin-predicate',
]);
function assertEngineAdmissibleAst(entriesIterable: Iterable<LexiconEntry> | readonly LexiconEntry[]): void {
  const entryArr: readonly LexiconEntry[] = Array.isArray(entriesIterable) ? entriesIterable : [...entriesIterable];
  for (const e of entryArr) {
    if (!e || typeof e !== 'object') throw new Error('ENGINE_AST_ADMISSION_REJECTED:entry must be object');
    if (e.kind === 'template' || e.template) {
      if (!e.template || !e.template.pattern || !NON_REF_PATTERN_OPS_FAC.has(e.template.pattern.op)) {
        throw new Error(`ENGINE_AST_ADMISSION_REJECTED:template root must be boolean expr (non-ref): ${e.id}`);
      }
      const errs = collectAstAdmissionErrors(e.template.pattern, 'positive-template', BUILTIN_SIGNATURE_TABLE);
      if (errs.length) throw new Error(`ENGINE_AST_ADMISSION_REJECTED:template:${e.id}:${errs[0]}`);
    }
    if (e.kind === 'blocker-binding' || e.blockerSpec) {
      if (!e.blockerSpec || !e.blockerSpec.condition || e.blockerSpec.condition.op !== 'builtin-predicate') {
        throw new Error(`ENGINE_AST_ADMISSION_REJECTED:blocker condition root must be builtin-predicate: ${e.id}`);
      }
      const errs = collectAstAdmissionErrors(e.blockerSpec.condition, 'blocker', BUILTIN_SIGNATURE_TABLE);
      if (errs.length) throw new Error(`ENGINE_AST_ADMISSION_REJECTED:blocker:${e.id}:${errs[0]}`);
    }
  }
  // R2.1 P1: shared blocker phase <-> category binding check (same function as validatePackSet):
  const phaseErrs = collectBlockerPhaseBindingErrors(entryArr, BUILTIN_SIGNATURE_TABLE);
  if (phaseErrs.length) throw new Error(`ENGINE_AST_ADMISSION_REJECTED:${phaseErrs[0]}`);
}

function assertEngineRefTargetsResolve(C: LexiconView, _packs: readonly LexiconPack[]): void {
  assertEngineAdmissibleAst(C.entriesById.values());
  // R2.1 P2: identical categoryExists domain (39 categoryRegistry IDs via shared helper) as pack-validator:
  const categoryExists = canonicalCategoryExists;
  const errs: string[] = [];
  for (const e of C.entriesById.values()) {
    if (e.template?.pattern) errs.push(...collectAstRefTargetErrors(e.template.pattern, C, categoryExists, `template:${e.id}`));
    if (e.blockerSpec?.condition) errs.push(...collectAstRefTargetErrors(e.blockerSpec.condition, C, categoryExists, `blocker:${e.id}`));
  }
  errs.push(...collectPolicyRefAndScheduleErrors(C));
  errs.push(...collectSoftReasonSpecsAdmissionErrors(C, BUILTIN_SIGNATURE_TABLE, categoryExists));
  if (errs.length) throw new Error(`ENGINE_AST_ADMISSION_REJECTED:${errs[0]}`);
}

export interface PackDrivenEngineOptions {
  readonly normalizeB1?: (text: string) => string;
  readonly registry?: LexiconRegistry;
  readonly seedActiveRecords?: readonly LexiconPackRecord[];
  readonly seedContentHashes?: readonly string[];
  readonly maxDecisionSharedSteps?: number;
  readonly onBudgetCreated?: (b: StepBudget) => void;
  readonly grayPacks?: readonly GrayPack[];
}
export interface PackDrivenEngine {
  readonly view: LexiconView;
  readonly tok: TokenizerCore;
  readonly st: StructureCore;
  readonly blockers: BlockerCore;
  readonly rules: RulesCore;
  readonly decision: DecisionCore;
  classifyEvidence: DecisionCore['classifyEvidence'];
  classifyEvidenceDirectness: DecisionCore['classifyEvidenceDirectness'];
  hasPastedExternalContent: DecisionCore['hasPastedExternalContent'];
  isDirectUserStatementContext: DecisionCore['isDirectUserStatementContext'];
  isDirectSkillEvidenceContext: DecisionCore['isDirectSkillEvidenceContext'];
  routeUndecided: DecisionCore['routeUndecided'];
  parseEvidenceStage2Output: DecisionCore['parseEvidenceStage2Output'];
  stage2OutputCanGrantExplicit: DecisionCore['stage2OutputCanGrantExplicit'];
  isEvidenceStage2Output: DecisionCore['isEvidenceStage2Output'];
  isEvidenceP2DbOpaqueAtomV3: TokenizerCore['isEvidenceP2DbOpaqueAtomV3'];
  evidenceValueTextHasBlockedStructure: TokenizerCore['evidenceValueTextHasBlockedStructure'];
  tokenizeEvidenceCapped: TokenizerCore['tokenizeEvidenceCapped'];
  collectEvidenceBlockers: BlockerCore['collectEvidenceBlockers'];
  matchEvidencePositiveRules: RulesCore['matchEvidencePositiveRules'];
  resolveQuoteContext: StructureCore['resolveQuoteContext'];
  computeGrayObservationHints: (input: string | GrayObservationInput, opts?: GrayObservationOptions) => Readonly<GrayObservationHints>;
  readonly grayCore?: GrayCore;
}

// Pure Lexicon-driven runtime composed from active packs. Hot path depends ONLY on pack data + pure cores.
export function createPackDrivenEngine(packs: readonly LexiconPack[], options: PackDrivenEngineOptions = {}): PackDrivenEngine {
  if (!options.registry?.activeCanonical && !options.seedActiveRecords) {
    throw new Error('MISSING_SEED_ACTIVE_RECORDS_FOR_O1_ANCHOR: pass registry.activeCanonical or explicit seedActiveRecords (never silently guess seed membership)');
  }
  if (!Array.isArray(packs) || packs.length === 0) throw new Error('ENGINE_PACKS_EMPTY_OR_NOT_ARRAY');
  for (const pk of packs) {
    if (!pk || pk.tier !== 'canonical') throw new Error(`NON_CANONICAL_PACK_IN_CANONICAL_VIEW:${pk && pk.packId}:tier=${pk && String(pk.tier)}`);
  }
  assertEngineAdmissibleAst(packs.flatMap((p) => (Array.isArray(p.entries) ? p.entries : [])));
  const C = buildLexiconView(packs, {
    seedActiveRecords: options?.registry?.activeCanonical || options?.seedActiveRecords,
    seedContentHashes: options?.seedContentHashes,
    maxDecisionSharedSteps: options?.maxDecisionSharedSteps,
  });
  assertEngineRefTargetsResolve(C, packs);
  const normalizeB1 = options.normalizeB1 as (text: string) => string;
  const tok = createTokenizerCore(C, { normalizeB1 });
  const st = createStructureCore(C, tok, {
    normalizeB1, summaryQuoteKind: 'summary',
  });
  const blockers = createBlockerCore(C, tok, st);
  const rules = createRulesCore(C, tok, st);
  const decision = createDecisionCore(C, tok, st, blockers, rules, {
    normalizeB1, summaryQuoteKind: 'summary',
    onBudgetCreated: options?.onBudgetCreated,
  });

  const grayCore = createGrayCore(options?.grayPacks || []);
  const computeGrayObservationHints = (input: string | GrayObservationInput, opts?: GrayObservationOptions): Readonly<GrayObservationHints> =>
    grayCore.computeGrayObservationHints(input, opts);

  return {
    view: C, tok, st, blockers, rules, decision,
    // Top-level unified entry points (mirror evidence facade/decision exports):
    classifyEvidence: decision.classifyEvidence,
    classifyEvidenceDirectness: decision.classifyEvidenceDirectness,
    hasPastedExternalContent: decision.hasPastedExternalContent,
    isDirectUserStatementContext: decision.isDirectUserStatementContext,
    isDirectSkillEvidenceContext: decision.isDirectSkillEvidenceContext,
    routeUndecided: decision.routeUndecided,
    parseEvidenceStage2Output: decision.parseEvidenceStage2Output,
    stage2OutputCanGrantExplicit: decision.stage2OutputCanGrantExplicit,
    isEvidenceStage2Output: decision.isEvidenceStage2Output,
    isEvidenceP2DbOpaqueAtomV3: tok.isEvidenceP2DbOpaqueAtomV3,
    evidenceValueTextHasBlockedStructure: tok.evidenceValueTextHasBlockedStructure,
    tokenizeEvidenceCapped: tok.tokenizeEvidenceCapped,
    collectEvidenceBlockers: blockers.collectEvidenceBlockers,
    matchEvidencePositiveRules: rules.matchEvidencePositiveRules,
    resolveQuoteContext: st.resolveQuoteContext,
    computeGrayObservationHints,
  };
}
