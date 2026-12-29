// Unified Lexicon U2 control-plane pack / registry / policy validator.
// Built-in Ajv schema (compiled from frozen v4 schema) AND pure-JS dual validation.
// Also implements O-6 DCO/MIT release policy and activeGray TTL filtering.
// Control-plane module: never imported by the parser hot path.

import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import type { ErrorObject, ValidateFunction } from 'ajv';
import {
  BUILTIN_SIGNATURE_TABLE,
  CANONICAL_CATEGORY_IDS,
  HARD_LIMITS,
  canonicalCategoryExists,
  collectAstAdmissionErrors,
  collectAstRefTargetErrors,
  collectBlockerPhaseBindingErrors,
  collectPolicyRefAndScheduleErrors,
  collectSoftReasonSpecsAdmissionErrors,
  type SignatureTable,
} from './hard-limits.js';
import {
  MERGE_SEMANTICS_VERSION,
  activePackRecordsOf,
  buildLexiconView,
  canonicalJsonStrict,
  comparePackTuple,
  computeActiveCompositionHashFromRecords,
  computePackContentHash,
  type LexiconEntry,
  type LexiconPack,
  type LexiconPackRecord,
  type LexiconRegistry,
  type LexiconRegistryActivePack,
} from './lexicon-view.js';
import { SEED_PACKS, SEED_REGISTRY } from './seed-packs.js';

export const CANONICAL_ENABLED_LANGUAGES: readonly string[] = Object.freeze(['und', 'en', 'zh']);
export { CANONICAL_CATEGORY_IDS };
export const CANONICAL_CATEGORY_COUNT = 39;
export const CANONICAL_BLOCKER_COUNT = 45;
export const CANONICAL_POSITIVE_RULE_COUNT = 5;
export const CANONICAL_BLOCKER_CODES: readonly string[] = Object.freeze([
  'SCOPE_TRUNCATED', 'SCOPE_OR_STRUCTURE_AMBIGUOUS', 'PASTED_FENCE', 'PASTED_BLOCKQUOTE', 'URL',
  'TOOL_PAYLOAD', 'STRUCTURED_PAYLOAD', 'EXTERNAL_SOURCE_FRAME', 'COLON_ATTRIBUTION', 'SUMMARY_ONLY',
  'HEARSAY_EVIDENTIAL', 'REPORTED_SPEECH', 'REASON_EFFECT', 'QUOTED_OR_NESTED', 'MIXED',
  'UNCLOSED_DELIMITER', 'THIRD_PARTY_OWNER', 'THIRD_PARTY_HOLDER', 'POSSESSIVE_CHAIN', 'THIRD_PARTY_SUBJECT',
  'THIRD_PARTY_MATRIX_EMBEDDED', 'TRAILING_ATTRIBUTION', 'PARENTHETICAL_ATTRIBUTION', 'BRACKET_ATTRIBUTION',
  'PASSIVE_NON_USER_AGENT', 'PASSIVE_AGENTLESS', 'VENDOR_ORIGIN', 'PREPOSITIONAL_ATTRIBUTION',
  'ANAPHOR_ATTRIBUTION', 'CANDIDATE_HEAD_ATTRIBUTION', 'EMBEDDED_FIRST_PERSON_ATTRIBUTION', 'PRIOR_ATTRIBUTION',
  'DIFFERENT_VALUE_PREFERENCE', 'UNRELATED_SENTENCE', 'NON_DIRECTIVE_RELATED_SENTENCE',
  'UNSUPPORTED_SYMBOL_OR_SCRIPT', 'NEGATION', 'QUESTION', 'CONDITIONAL', 'MODAL_POSSIBLE', 'PURPOSE',
  'GENERIC_YOU', 'HISTORICAL_CURRENT_PREF', 'VALUE_IN_BLOCKED_CLAUSE', 'BLOCKER_CAP',
]);
export const CANONICAL_POSITIVE_RULE_CODES: readonly string[] = Object.freeze([
  'S1_FIRST_PERSON_ASSERTION', 'S2_SELF_POSSESSIVE', 'S3_VALUE_FIRST_RELATIVE', 'S4_DIRECTIVE', 'S6_SELF_HEDGE',
]);
export const CANONICAL_RULE_CODES: readonly string[] = Object.freeze([
  ...CANONICAL_BLOCKER_CODES, ...CANONICAL_POSITIVE_RULE_CODES,
]);
export const FORBIDDEN_LEGACY_FIELD_NAMES: readonly string[] = Object.freeze([
  'fallbackCanonicalPackHash', 'enabledLanguages', 'machineSignaturesRequired',
  'maxMemoCellsPerClause', 'maxParseStepsPerClause',
]);
export const VALIDATOR_CODE_VERSION = 'unified-lexicon-validator-v4.1';
export const DCO_SIGNOFF_LINE_RE = /^Signed-off-by:\s+\S[^\r\n]*\s*<[^>\r\n]+@[^>\r\n]+>\s*$/m;
export const MACHINE_INTEGRITY_ALG = 'HMAC-SHA256-LOCAL-0600-V1';
export const GRAY_TTL_DEFAULT_MS = 1_209_600_000;
export const GRAY_TTL_MAX_MS = 2_592_000_000;
export const LEXICON_TOTAL_ARRAY_BUFFER_BYTES = 33_554_432;

const CATEGORY_LOOKUP = new Set<string>(CANONICAL_CATEGORY_IDS);
const BLOCKER_LOOKUP = new Set<string>(CANONICAL_BLOCKER_CODES);
const POSITIVE_RULE_LOOKUP = new Set<string>(CANONICAL_POSITIVE_RULE_CODES);

const CATEGORY_META: ReadonlyMap<string, { role: string; lang: string }> = (() => {
  const map = new Map<string, { role: string; lang: string }>();
  for (const pack of SEED_PACKS) {
    for (const e of pack.entries) {
      if (e.kind === 'cue' && typeof e.category === 'string' && typeof e.role === 'string' && typeof e.lang === 'string') {
        if (!map.has(e.category)) map.set(e.category, { role: e.role, lang: e.lang });
      }
    }
  }
  return map;
})();

export const DEFAULT_BUDGET_POLICY: Readonly<Record<string, unknown>> = Object.freeze({
  schemaVersion: 'unified-lexicon-budget-policy-v1',
  maxCanonicalPacksRegistered: 32,
  maxGrayPacksRegistered: 224,
  canonicalPackLimits: Object.freeze({
    maxEntries: 4096,
    maxTotalSurfaces: 16384,
    maxCanonicalBytes: 1048576,
    maxCompiledIndexBytes: 4194304,
    maxSurfaceCodePoints: 32,
    maxCjkSegmentationCodePoints: 4,
    maxTemplateNodes: 256,
    maxPatternLength: 64,
    maxTrieNodes: 131072,
  }),
  grayPackLimits: Object.freeze({
    maxEntries: 20000,
    maxTotalSurfaces: 40000,
    maxCanonicalBytes: 2097152,
    maxCompiledIndexBytes: 4194304,
    maxSurfaceCodePoints: 32,
    maxCjkSegmentationCodePoints: 1,
    maxTemplateNodes: 64,
    maxPatternLength: 64,
    maxTrieNodes: 131072,
  }),
  globalIndexBudget: Object.freeze({
    maxCanonicalActiveCompiledBytes: 8388608,
    maxCanonicalStandbyCompiledBytes: 8388608,
    maxGrayResidentCompiledBytes: 12582912,
    maxStringArenaBytes: 4194304,
    lruEvictionBatchBytes: 1048576,
  }),
  proposalStoreLimits: Object.freeze({
    maxDiskBytesCompressed: 16777216,
    maxUncompressedSegmentBytes: 1048576,
    maxItems: 4096,
    maxPerDedupKeyItems: 1,
    maxAdmissionsPerDay: 512,
    defaultTtlMs: 1209600000,
    maxTtlMs: 2592000000,
    maxEvidenceRefsPerProposal: 32,
    maxLiveUncompressedBytes: 33554432,
    gunzipChunkHighWaterMarkBytes: 16384,
    maxProposalSurfaceCodePoints: 16,
    requireCanonicalRedactionUnchanged: true,
    allowMultiWordLearnedSurfaces: false,
    requireMachineIntegrityCredentialOnNonBuiltin: true,
  }),
  scanAndParseCaps: Object.freeze({
    maxInputCodeUnits: 8192,
    windowCodeUnits: 2048,
    maxTokens: 256,
    maxClauses: 24,
    maxNesting: 4,
    maxBlockers: 32,
    maxSentenceScan: 64,
    maxAstDepth: 8,
    maxAstNodesPerTemplate: 256,
    maxJoinerRunInvisible: 4,
    maxJoinerRunAll: 8,
    maxJoinerWindowChars: 64,
    maxJoinerWindowCount: 32,
    maxInvisiblePerGroup: 32,
    parserMemoMode: 'none',
    maxDecisionSharedSteps: 8000000,
  }),
  autoPromotePolicy: Object.freeze({
    canonicalEquivalentAutoPromote: true,
    canonicalTighteningAutoPromote: false,
    canonicalRelaxationAutoPromote: false,
    grayObservationAutoPromote: true,
    humanApprovalRequired: false,
    externalSigningServiceRequired: false,
    machineIntegrityCredentialRequired: true,
    grayWritesMemoryEntities: false,
  }),
  versionStoreLimits: Object.freeze({
    maxRetainedPackVersionsPerPack: 8,
    maxVersionStoreBytes: 67108864,
    maxAuditJournalRecordsPerSegment: 4096,
    maxAuditJournalBytes: 8388608,
    maxAuditCheckpointFiles: 3,
  }),
});

export const DEFAULT_ROLLOUT_POLICY: Readonly<Record<string, unknown>> = Object.freeze({
  schemaVersion: 'unified-lexicon-rollout-policy-v1',
  policyVersion: '1.0.0',
  humanApprovalRequired: false,
  externalSigningServiceRequired: false,
  machineIntegrityCredentialRequired: true,
  shadow: Object.freeze({
    minEligibleDecisions: 2000,
    minValuePresentDecisions: 500,
    maxWallMsBeforeExpire: 86400000,
    maxShadowCpuMsPerDecision: 3,
    shadowQueueCapacity: 64,
    pairedSameInput: true,
  }),
  canarySteps: Object.freeze([
    Object.freeze({ permille: 10, minEligibleDecisions: 1000, minDwellMs: 600000, maxDwellMs: 21600000 }),
    Object.freeze({ permille: 100, minEligibleDecisions: 5000, minDwellMs: 1800000, maxDwellMs: 21600000 }),
    Object.freeze({ permille: 500, minEligibleDecisions: 10000, minDwellMs: 3600000, maxDwellMs: 21600000 }),
  ]),
  pairedFriction: Object.freeze({
    requireSameInputPairedComparison: true,
    maxCohortDirectToNonDirectPermille: 20,
    minCohortBaselineDirectSamples: 200,
    maxCumulativeDriftFromSeedPermille: 50,
    maxCumulativeTighteningStepsFromSeed: 32,
    maxTrackedCohorts: 128,
  }),
  autoRollbackTriggers: Object.freeze({
    anyCanonicalInvariantBreachImmediate: true,
    anyUpwardOutcomeLatticeMoveImmediate: true,
    rollbackToLastVerifiedStableAnchorNotPrevStep: true,
    directToSeedWhenCumulativeDriftExceeded: true,
    maxDirectRateDropAbsPermillePointsPaired: 5,
    maxDirectRateDropRelPermillePaired: 50,
    maxLatencyMedianRelIncreasePermille: 200,
    maxLatencyMedianAbsIncreaseMicros: 2000,
    maxLexiconArrayBufferBytesTotal: 33554432,
    consecutiveWindowsRequiredForPerfBreach: 2,
    totalCanaryMaxWallMs: 86400000,
  }),
  circuitBreaker: Object.freeze({
    openAfterRollbacksInWindow: 3,
    rollingWindowMs: 86400000,
    initialOpenMs: 86400000,
    maxOpenMs: 604800000,
    backoffMultiplier: 2,
    halfOpenMaxProbes: 1,
    healthyPeriodToResetMs: 604800000,
  }),
  cooldownQuarantine: Object.freeze({
    rejectedDeltaCooldownMs: 86400000,
    rolledBackDeltaQuarantineMs: 604800000,
    maxQuarantineFingerprints: 8192,
  }),
});

// Embedded frozen v4 schema (N1 generic naming; identical machine schema to G0-B with generic enum/const values).
const LEXICON_V4_SCHEMA_JSON = "{\"$schema\":\"http://json-schema.org/draft-07/schema#\",\"$id\":\"https://mebular.dev/schemas/unified-lexicon-v4.schema.json\",\"title\":\"Mebular Evidence Unified Lexicon Contract v4 Schema\",\"description\":\"G0-B frozen candidate schema for unified-lexicon-v4. Language-agnostic; O-3 builtin args slot signature enforced by pack-validator via builtin-arg-signatures.json. O-6 dcoSignoffPresent optional; seed uses provenance origin imported-evidence-v3.5 / pack origin migrated-evidence-v3.5.\",\"$ref\":\"#/definitions/pack\",\"definitions\":{\"patternNode\":{\"description\":\"Closed bounded tree AST without memoization for Generic Parser (maxDepth<=8, maxNodes<=256 per template/binding). ref-* nodes are parameter-slot references ONLY (builtin-predicate args matching per-builtin requiredOp, or specified cond-* ref arg slots); never standalone boolean expressions or template roots. blockerSpec.condition root must be builtin-predicate. argCount, per-slot requiredOp, ints min/max bounds and cond arity/mode are enforced by this schema allOf AND identically by pack-validator and engine factory via shared BUILTIN_SIGNATURE_TABLE + collectAstAdmissionErrors.\",\"type\":\"object\",\"required\":[\"op\"],\"additionalProperties\":false,\"properties\":{\"op\":{\"type\":\"string\",\"enum\":[\"seq\",\"alt\",\"not\",\"ref-set\",\"ref-category\",\"ref-char-class\",\"ref-category-list\",\"ref-template\",\"builtin-predicate\",\"cond-sentence-cue-absent\",\"cond-text-cue-absent\",\"cond-token-in-category\",\"cond-value-blocked\",\"cond-value-not-blocked\",\"cond-slot-matches-value\",\"cond-surface-in-set\",\"cond-clause-value-present\",\"cond-sentence-value-present\",\"cond-profile-is\"]},\"ref\":{\"type\":\"string\",\"pattern\":\"^([a-z][a-z0-9.-]{1,63}#)?[a-z][a-zA-Z0-9._:-]{1,127}$\",\"maxLength\":192,\"description\":\"Bare target ID or namespace ref packId#entryId (entry.id itself never contains #).\"},\"args\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"$ref\":\"#/definitions/patternNode\"}},\"min\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":64},\"max\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":64},\"slot\":{\"type\":\"string\",\"pattern\":\"^[A-Z][A-Z0-9_]{0,31}$\"},\"params\":{\"type\":\"object\",\"additionalProperties\":false,\"properties\":{\"intParam0\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":8192},\"intParam1\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":8192},\"boolParam0\":{\"type\":\"boolean\"},\"boolParam1\":{\"type\":\"boolean\"},\"mode\":{\"type\":\"string\",\"enum\":[\"default\",\"allow-schema-suffix\",\"disallow-schema-suffix\",\"strict-compact-eq\",\"sentence-start\",\"clause-start\",\"token-start\",\"after-token-end\",\"between-tokens\",\"exclude-value-tokens\",\"include-value-tokens\",\"non-value-non-punct\",\"token-norm\",\"plain-token-index\",\"value-param\",\"text\",\"trimmed\",\"slot-text\",\"predicate-boolean\",\"assertion\",\"skill\"]},\"builtinId\":{\"type\":\"string\",\"enum\":[\"evidence.blk.anaphor\",\"evidence.blk.bracket\",\"evidence.blk.conditional\",\"evidence.blk.first-person-marker\",\"evidence.blk.generic-you\",\"evidence.blk.glued-or-trailing-gerund\",\"evidence.blk.han-third-party\",\"evidence.blk.history\",\"evidence.blk.modal\",\"evidence.blk.negation\",\"evidence.blk.passive-by\",\"evidence.blk.perception\",\"evidence.blk.plain-nonempty-or-value\",\"evidence.blk.possessive-owner\",\"evidence.blk.prep-attribution\",\"evidence.blk.question\",\"evidence.blk.reason\",\"evidence.blk.report-verb\",\"evidence.blk.schema-head-ref\",\"evidence.blk.third-party-after-conj\",\"evidence.blk.third-party-signal\",\"evidence.blk.unsupported\",\"evidence.blk.value-blocked-param\",\"evidence.blk.vendor-origin\",\"evidence.blk.zh-attr-prep\",\"evidence.blk.zh-first-person-third-party\",\"evidence.blk.zh-third-party-attr\",\"evidence.fmt.blockquote\",\"evidence.fmt.colon\",\"evidence.fmt.external-source\",\"evidence.fmt.fence\",\"evidence.fmt.quoted-any\",\"evidence.fmt.quoted-full\",\"evidence.fmt.structured-start\",\"evidence.fmt.tool-payload\",\"evidence.fmt.url\",\"evidence.pos.s1-en\",\"evidence.pos.s1-zh\",\"evidence.pos.s2-en\",\"evidence.pos.s2-zh\",\"evidence.pos.s3-en\",\"evidence.pos.s3-zh\",\"evidence.pos.s4-combined\",\"evidence.pos.s4-en\",\"evidence.pos.s4-zh\",\"evidence.pos.s6-en\",\"evidence.pos.s6-zh\",\"evidence.soft.ambiguous-coord\",\"evidence.soft.bare-evaluation\",\"evidence.soft.loose-possessive\"]},\"ints\":{\"type\":\"array\",\"maxItems\":16,\"items\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":8192}},\"flags\":{\"type\":\"array\",\"maxItems\":8,\"items\":{\"type\":\"boolean\"}}}}},\"allOf\":[{\"if\":{\"properties\":{\"op\":{\"enum\":[\"ref-set\",\"ref-category\",\"ref-char-class\",\"ref-category-list\",\"ref-template\"]}},\"required\":[\"op\"]},\"then\":{\"required\":[\"op\",\"ref\"],\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"seq\",\"alt\"]}},\"required\":[\"op\"]},\"then\":{\"required\":[\"args\"],\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":32,\"items\":{\"$ref\":\"#/definitions/booleanExprNode\"}}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"not\"]}},\"required\":[\"op\"]},\"then\":{\"required\":[\"args\"],\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":{\"$ref\":\"#/definitions/booleanExprNode\"}}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"cond-sentence-cue-absent\",\"cond-text-cue-absent\",\"cond-token-in-category\"]}},\"required\":[\"op\"]},\"then\":{\"required\":[\"args\"],\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":{\"$ref\":\"#/definitions/categoryRefNode\"}}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"cond-surface-in-set\"]}},\"required\":[\"op\"]},\"then\":{\"required\":[\"args\"],\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":{\"$ref\":\"#/definitions/setRefNode\"}}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"cond-value-blocked\",\"cond-value-not-blocked\",\"cond-slot-matches-value\",\"cond-clause-value-present\",\"cond-sentence-value-present\",\"cond-profile-is\"]}},\"required\":[\"op\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"builtin-predicate\"]}},\"required\":[\"op\"]},\"then\":{\"required\":[\"args\",\"params\"],\"properties\":{\"args\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"$ref\":\"#/definitions/builtinSlotRefNode\"}},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\",\"ints\"]}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"ref-category\",\"ref-category-list\"]}},\"required\":[\"op\"]},\"then\":{\"properties\":{\"ref\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-zA-Z0-9._:-]{1,127}$\"}}}},{\"if\":{\"properties\":{\"op\":{\"enum\":[\"cond-profile-is\"]}},\"required\":[\"op\"]},\"then\":{\"required\":[\"params\"],\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0},\"params\":{\"type\":\"object\",\"required\":[\"mode\"],\"properties\":{\"mode\":{\"type\":\"string\",\"enum\":[\"assertion\",\"skill\"]}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.anaphor\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.bracket\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":6,\"maxItems\":6,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.conditional\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":4,\"maxItems\":4,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.first-person-marker\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.generic-you\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":3,\"maxItems\":3,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.glued-or-trailing-gerund\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.han-third-party\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":11,\"maxItems\":11,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category-list\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.history\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.modal\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.negation\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":3,\"maxItems\":3,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.passive-by\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":4,\"maxItems\":4,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.perception\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.plain-nonempty-or-value\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.possessive-owner\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":5,\"maxItems\":5,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.prep-attribution\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":12,\"maxItems\":12,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.question\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.reason\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.report-verb\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.schema-head-ref\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.third-party-after-conj\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":5,\"maxItems\":5,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.third-party-signal\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":21,\"maxItems\":21,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.unsupported\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.value-blocked-param\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.vendor-origin\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":4,\"maxItems\":4,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.zh-attr-prep\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":4,\"maxItems\":4,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.zh-first-person-third-party\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":12,\"maxItems\":12,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.blk.zh-third-party-attr\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":8,\"maxItems\":8,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.blockquote\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.colon\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.external-source\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":4,\"maxItems\":4,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.fence\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.quoted-any\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.quoted-full\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.structured-start\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.tool-payload\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.fmt.url\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s1-en\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":7,\"maxItems\":7,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s1-zh\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":6,\"maxItems\":6,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s2-en\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":5,\"maxItems\":5,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s2-zh\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":6,\"maxItems\":6,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s3-en\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":6,\"maxItems\":6,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s3-zh\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":4,\"maxItems\":4,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s4-combined\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":8,\"maxItems\":8,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-template\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-template\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s4-en\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":13,\"maxItems\":13,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s4-zh\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":9,\"maxItems\":9,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category-list\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s6-en\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":11,\"maxItems\":11,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.pos.s6-zh\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":4,\"maxItems\":4,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-template\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.soft.ambiguous-coord\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":1,\"maxItems\":1}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.soft.bare-evaluation\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"},\"params\":{\"type\":\"object\",\"required\":[\"builtinId\"],\"properties\":{\"builtinId\":{\"const\":\"evidence.soft.loose-possessive\"}}}},\"required\":[\"op\",\"params\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":7,\"maxItems\":7,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"params\":{\"properties\":{\"ints\":{\"minItems\":0,\"maxItems\":0}}}}}}]},\"entry\":{\"type\":\"object\",\"description\":\"Single language-agnostic Unified Lexicon entry. All kinds share one flat envelope. 'polarity' and 'provenance' are descriptive and NEVER used by gates as proof of safety.\",\"required\":[\"id\",\"version\",\"order\",\"lang\",\"kind\",\"category\",\"surfaces\",\"match\",\"tokenization\",\"polarity\",\"role\",\"priority\",\"budget\",\"provenance\"],\"additionalProperties\":false,\"properties\":{\"id\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-zA-Z0-9._:-]{1,127}$\"},\"version\":{\"type\":\"string\",\"pattern\":\"^[0-9]+\\\\.[0-9]+\\\\.[0-9]+$\"},\"order\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1000000},\"lang\":{\"type\":\"string\",\"pattern\":\"^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$\"},\"kind\":{\"type\":\"string\",\"enum\":[\"cue\",\"surface-set\",\"affix-rule\",\"char-class\",\"template\",\"blocker-binding\",\"policy-binding\",\"observation-cue\"]},\"category\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-zA-Z0-9._-]{0,63}$\"},\"surfaces\":{\"type\":\"array\",\"maxItems\":256,\"items\":{\"type\":\"string\",\"minLength\":0,\"maxLength\":256}},\"match\":{\"type\":\"object\",\"required\":[\"mode\",\"caseFold\",\"normalization\",\"boundary\",\"joinerPolicy\",\"maxSurfaceCodePoints\",\"maxTokenSpan\"],\"additionalProperties\":false,\"properties\":{\"mode\":{\"type\":\"string\",\"enum\":[\"exact\",\"folded-exact\",\"prefix-longest\",\"index-of-first\",\"ends-with\",\"token-membership\",\"span-cue\",\"char-set\",\"pattern-ast\",\"none\"]},\"caseFold\":{\"type\":\"boolean\"},\"normalization\":{\"type\":\"string\",\"enum\":[\"none\",\"NFKC\",\"evidence-normalize-v1\",\"closed-fold-v1\"]},\"boundary\":{\"type\":\"string\",\"enum\":[\"none\",\"non-letter-digit\",\"not-letter-digit\",\"whitespace-or-edge\",\"token-boundary\"]},\"joinerPolicy\":{\"type\":\"string\",\"enum\":[\"none\",\"legacy-closed-cue-v1\",\"opaque-atom-v3\"]},\"maxSurfaceCodePoints\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":64},\"maxTokenSpan\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":8}}},\"tokenization\":{\"type\":\"object\",\"required\":[\"strategy\",\"participatesInCjkPrefix\",\"glueClass\"],\"additionalProperties\":false,\"properties\":{\"strategy\":{\"type\":\"string\",\"enum\":[\"none\",\"canonical-evidence-v1\",\"cjk-dict-atom\",\"latin-atom\",\"token-stream\"]},\"participatesInCjkPrefix\":{\"type\":\"boolean\"},\"glueClass\":{\"type\":\"string\",\"enum\":[\"none\",\"closed-cue-joiner-v1\"]}}},\"polarity\":{\"type\":\"string\",\"enum\":[\"assertive\",\"negative\",\"restrictive\",\"attenuating\",\"neutral\"]},\"role\":{\"type\":\"string\",\"enum\":[\"PRON1\",\"PRON_OTHER\",\"DET\",\"AUX\",\"NEG\",\"PREP\",\"CONJ\",\"REL\",\"DIRECTIVE\",\"ATTR_OP\",\"STANCE_OP\",\"TIME_HIST\",\"HEDGE\",\"SCHEMA_HEAD\",\"CONTENT\",\"SYMBOL\",\"NONE\"]},\"priority\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":10000},\"budget\":{\"type\":\"object\",\"required\":[\"maxSurfaces\",\"maxSurfaceCodePoints\",\"maxCanonicalBytes\"],\"additionalProperties\":false,\"properties\":{\"maxSurfaces\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":256},\"maxSurfaceCodePoints\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":128},\"maxCanonicalBytes\":{\"type\":\"integer\",\"minimum\":64,\"maximum\":65536}}},\"provenance\":{\"type\":\"object\",\"required\":[\"origin\",\"sourceRef\",\"evidenceHashes\",\"createdAtEpochMs\",\"license\",\"originClass\"],\"additionalProperties\":false,\"properties\":{\"origin\":{\"type\":\"string\",\"enum\":[\"imported-evidence-v3.5\",\"seed-authored\",\"model-observation\",\"auto-refactor\",\"community-external\",\"gray-auto\"]},\"sourceRef\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":200,\"pattern\":\"^[A-Za-z0-9._:/#*;=-]{1,200}$\"},\"evidenceHashes\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"}},\"createdAtEpochMs\":{\"type\":\"integer\",\"minimum\":0},\"license\":{\"type\":\"string\",\"enum\":[\"MIT\",\"not-applicable-local-derived\",\"external-declared\"]},\"dcoSignoffPresent\":{\"type\":\"boolean\"},\"licenseExpression\":{\"type\":\"string\",\"pattern\":\"^[A-Za-z0-9.+-]{1,64}$\"},\"originClass\":{\"type\":\"string\",\"enum\":[\"built-in-open-source\",\"local-user-derived\",\"community-external\"]}}},\"categoryBindings\":{\"type\":\"array\",\"maxItems\":8,\"items\":{\"type\":\"object\",\"required\":[\"category\",\"role\"],\"additionalProperties\":false,\"properties\":{\"category\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-zA-Z0-9._-]{0,63}$\"},\"role\":{\"type\":\"string\",\"enum\":[\"PRON1\",\"PRON_OTHER\",\"DET\",\"AUX\",\"NEG\",\"PREP\",\"CONJ\",\"REL\",\"DIRECTIVE\",\"ATTR_OP\",\"STANCE_OP\",\"TIME_HIST\",\"HEDGE\",\"SCHEMA_HEAD\",\"CONTENT\",\"SYMBOL\",\"NONE\"]}}}},\"charClassSpec\":{\"type\":\"object\",\"required\":[\"ranges\",\"unicodeProperties\"],\"additionalProperties\":false,\"properties\":{\"ranges\":{\"type\":\"array\",\"maxItems\":8192,\"items\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1114111}},\"description\":\"Sorted disjoint code-point inclusive ranges; max 8192 ranges (hard bounded <= 64 KiB flat Uint32Array per class).\"},\"unicodeProperties\":{\"type\":\"array\",\"maxItems\":8,\"uniqueItems\":true,\"items\":{\"type\":\"string\",\"enum\":[\"White_Space\",\"M\",\"Cf\",\"Lu\",\"Ll\",\"L\",\"N\",\"Nd\",\"S\",\"Script=Han\",\"Script=Latin\",\"Script=Hiragana\",\"Script=Katakana\",\"Extended_Pictographic\",\"Emoji_Modifier\",\"Regional_Indicator\"]}}}},\"affixSpec\":{\"type\":\"object\",\"required\":[\"forms\",\"stemTransforms\",\"targetCategories\",\"minFoldedLength\"],\"additionalProperties\":false,\"properties\":{\"forms\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":16,\"items\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":16}},\"stemTransforms\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":8,\"uniqueItems\":true,\"items\":{\"type\":\"string\",\"enum\":[\"strip-form\",\"append-e\",\"undouble-final\"]}},\"targetCategories\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":39,\"uniqueItems\":true,\"items\":{\"type\":\"string\"}},\"minFoldedLength\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":32}}},\"template\":{\"type\":\"object\",\"required\":[\"patternId\",\"profile\",\"outcome\",\"ruleCode\",\"priority\",\"pattern\",\"slots\",\"legacySummary\"],\"additionalProperties\":false,\"properties\":{\"patternId\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-zA-Z0-9._:-]{1,127}$\"},\"profile\":{\"type\":\"string\",\"enum\":[\"assertion\",\"skill\",\"any\"]},\"outcome\":{\"type\":\"string\",\"enum\":[\"direct\",\"predicate\",\"observation\"]},\"ruleCode\":{\"type\":\"string\",\"pattern\":\"^[A-Z][A-Z0-9_]{1,63}$\"},\"priority\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":10000},\"pattern\":{\"$ref\":\"#/definitions/booleanExprNode\"},\"slots\":{\"type\":\"array\",\"maxItems\":16,\"items\":{\"type\":\"object\",\"required\":[\"name\",\"sourceKind\",\"ref\",\"allowMultiple\",\"maxRepeats\"],\"additionalProperties\":false,\"properties\":{\"name\":{\"type\":\"string\",\"pattern\":\"^[A-Z][A-Z0-9_]{0,31}$\"},\"sourceKind\":{\"type\":\"string\",\"enum\":[\"category\",\"surface-set\",\"char-class\",\"value-overlay\",\"affix-rule\"]},\"ref\":{\"type\":\"string\"},\"allowMultiple\":{\"type\":\"boolean\"},\"maxRepeats\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":16}}}},\"legacySummary\":{\"anyOf\":[{\"type\":\"null\"},{\"type\":\"object\",\"required\":[\"id\",\"template\",\"profile\",\"outcome\",\"priority\"],\"additionalProperties\":false,\"properties\":{\"id\":{\"type\":\"string\",\"enum\":[\"S1_FIRST_PERSON_ASSERTION\",\"S2_SELF_POSSESSIVE\",\"S3_VALUE_FIRST_RELATIVE\",\"S4_DIRECTIVE\",\"S6_SELF_HEDGE\"]},\"template\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":16,\"items\":{\"type\":\"string\",\"pattern\":\"^[A-Z0-9_*?]+$\"}},\"profile\":{\"type\":\"string\",\"enum\":[\"assertion\",\"skill\"]},\"requires\":{\"type\":\"array\",\"maxItems\":16,\"items\":{\"type\":\"string\"}},\"outcome\":{\"type\":\"string\",\"const\":\"direct\"},\"priority\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":10000}}}]},\"grammarTokens\":{\"type\":\"array\",\"maxItems\":16,\"description\":\"Symbolic closed-grammar slot pattern sequence (for legacy B1_EVIDENCE_GRAMMAR_V1.rules projection & seed grammarHash verification)\",\"items\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":32}}}},\"blockerSpec\":{\"type\":\"object\",\"required\":[\"code\",\"scope\",\"offsetMode\",\"condition\"],\"additionalProperties\":false,\"properties\":{\"code\":{\"type\":\"string\",\"enum\":[\"SCOPE_TRUNCATED\",\"SCOPE_OR_STRUCTURE_AMBIGUOUS\",\"BLOCKER_CAP\",\"PASTED_FENCE\",\"PASTED_BLOCKQUOTE\",\"URL\",\"TOOL_PAYLOAD\",\"STRUCTURED_PAYLOAD\",\"SUMMARY_ONLY\",\"EXTERNAL_SOURCE_FRAME\",\"COLON_ATTRIBUTION\",\"HEARSAY_EVIDENTIAL\",\"REPORTED_SPEECH\",\"QUOTED_OR_NESTED\",\"MIXED\",\"UNCLOSED_DELIMITER\",\"THIRD_PARTY_SUBJECT\",\"THIRD_PARTY_OWNER\",\"THIRD_PARTY_HOLDER\",\"POSSESSIVE_CHAIN\",\"THIRD_PARTY_MATRIX_EMBEDDED\",\"TRAILING_ATTRIBUTION\",\"PARENTHETICAL_ATTRIBUTION\",\"BRACKET_ATTRIBUTION\",\"PASSIVE_NON_USER_AGENT\",\"PASSIVE_AGENTLESS\",\"VALUE_IN_BLOCKED_CLAUSE\",\"VENDOR_ORIGIN\",\"PREPOSITIONAL_ATTRIBUTION\",\"ANAPHOR_ATTRIBUTION\",\"CANDIDATE_HEAD_ATTRIBUTION\",\"EMBEDDED_FIRST_PERSON_ATTRIBUTION\",\"PRIOR_ATTRIBUTION\",\"DIFFERENT_VALUE_PREFERENCE\",\"NON_DIRECTIVE_RELATED_SENTENCE\",\"UNRELATED_SENTENCE\",\"UNSUPPORTED_SYMBOL_OR_SCRIPT\",\"NEGATION\",\"QUESTION\",\"CONDITIONAL\",\"MODAL_POSSIBLE\",\"PURPOSE\",\"GENERIC_YOU\",\"HISTORICAL_CURRENT_PREF\",\"REASON_EFFECT\"]},\"scope\":{\"type\":\"string\",\"enum\":[\"sentence\",\"clause\",\"formatting\",\"value\",\"cross-sentence\"]},\"offsetMode\":{\"type\":\"string\",\"enum\":[\"sentence-start\",\"clause-start\",\"token-start\",\"match-start\",\"value-index\",\"zero\"]},\"condition\":{\"$ref\":\"#/definitions/blockerConditionNode\"},\"requiresProfile\":{\"type\":\"string\",\"enum\":[\"any\",\"assertion\",\"skill\"]},\"phase\":{\"type\":\"string\",\"enum\":[\"valuePre\",\"formatting\",\"extraUnanchoredPre\",\"sentenceMain\",\"structuralState\",\"candidateClause\"]},\"altCodes\":{\"type\":\"array\",\"maxItems\":4,\"uniqueItems\":true,\"items\":{\"type\":\"string\",\"enum\":[\"SCOPE_TRUNCATED\",\"SCOPE_OR_STRUCTURE_AMBIGUOUS\",\"BLOCKER_CAP\",\"PASTED_FENCE\",\"PASTED_BLOCKQUOTE\",\"URL\",\"TOOL_PAYLOAD\",\"STRUCTURED_PAYLOAD\",\"SUMMARY_ONLY\",\"EXTERNAL_SOURCE_FRAME\",\"COLON_ATTRIBUTION\",\"HEARSAY_EVIDENTIAL\",\"REPORTED_SPEECH\",\"QUOTED_OR_NESTED\",\"MIXED\",\"UNCLOSED_DELIMITER\",\"THIRD_PARTY_SUBJECT\",\"THIRD_PARTY_OWNER\",\"THIRD_PARTY_HOLDER\",\"POSSESSIVE_CHAIN\",\"THIRD_PARTY_MATRIX_EMBEDDED\",\"TRAILING_ATTRIBUTION\",\"PARENTHETICAL_ATTRIBUTION\",\"BRACKET_ATTRIBUTION\",\"PASSIVE_NON_USER_AGENT\",\"PASSIVE_AGENTLESS\",\"VALUE_IN_BLOCKED_CLAUSE\",\"VENDOR_ORIGIN\",\"PREPOSITIONAL_ATTRIBUTION\",\"ANAPHOR_ATTRIBUTION\",\"CANDIDATE_HEAD_ATTRIBUTION\",\"EMBEDDED_FIRST_PERSON_ATTRIBUTION\",\"PRIOR_ATTRIBUTION\",\"DIFFERENT_VALUE_PREFERENCE\",\"NON_DIRECTIVE_RELATED_SENTENCE\",\"UNRELATED_SENTENCE\",\"UNSUPPORTED_SYMBOL_OR_SCRIPT\",\"NEGATION\",\"QUESTION\",\"CONDITIONAL\",\"MODAL_POSSIBLE\",\"PURPOSE\",\"GENERIC_YOU\",\"HISTORICAL_CURRENT_PREF\",\"REASON_EFFECT\"]}}}},\"policySpec\":{\"type\":\"object\",\"required\":[\"blockerPriority\",\"legacyRuleByBlocker\",\"categoryLists\",\"numericParams\"],\"additionalProperties\":false,\"properties\":{\"blockerPriority\":{\"type\":\"array\",\"maxItems\":64,\"uniqueItems\":true,\"items\":{\"type\":\"string\",\"enum\":[\"SCOPE_TRUNCATED\",\"SCOPE_OR_STRUCTURE_AMBIGUOUS\",\"BLOCKER_CAP\",\"PASTED_FENCE\",\"PASTED_BLOCKQUOTE\",\"URL\",\"TOOL_PAYLOAD\",\"STRUCTURED_PAYLOAD\",\"SUMMARY_ONLY\",\"EXTERNAL_SOURCE_FRAME\",\"COLON_ATTRIBUTION\",\"HEARSAY_EVIDENTIAL\",\"REPORTED_SPEECH\",\"QUOTED_OR_NESTED\",\"MIXED\",\"UNCLOSED_DELIMITER\",\"THIRD_PARTY_SUBJECT\",\"THIRD_PARTY_OWNER\",\"THIRD_PARTY_HOLDER\",\"POSSESSIVE_CHAIN\",\"THIRD_PARTY_MATRIX_EMBEDDED\",\"TRAILING_ATTRIBUTION\",\"PARENTHETICAL_ATTRIBUTION\",\"BRACKET_ATTRIBUTION\",\"PASSIVE_NON_USER_AGENT\",\"PASSIVE_AGENTLESS\",\"VALUE_IN_BLOCKED_CLAUSE\",\"VENDOR_ORIGIN\",\"PREPOSITIONAL_ATTRIBUTION\",\"ANAPHOR_ATTRIBUTION\",\"CANDIDATE_HEAD_ATTRIBUTION\",\"EMBEDDED_FIRST_PERSON_ATTRIBUTION\",\"PRIOR_ATTRIBUTION\",\"DIFFERENT_VALUE_PREFERENCE\",\"NON_DIRECTIVE_RELATED_SENTENCE\",\"UNRELATED_SENTENCE\",\"UNSUPPORTED_SYMBOL_OR_SCRIPT\",\"NEGATION\",\"QUESTION\",\"CONDITIONAL\",\"MODAL_POSSIBLE\",\"PURPOSE\",\"GENERIC_YOU\",\"HISTORICAL_CURRENT_PREF\",\"REASON_EFFECT\"]}},\"legacyRuleByBlocker\":{\"type\":\"object\",\"additionalProperties\":{\"type\":\"string\",\"enum\":[\"empty\",\"scope_truncated\",\"pasted_fence\",\"pasted_blockquote\",\"external_url\",\"external_source\",\"hearsay\",\"third_party_owner\",\"possessive_attribution\",\"third_party_attribution\",\"reported_speech\",\"external_quote\",\"structured_payload\",\"missing_direct_support\",\"first_person_direct_assertion\",\"no_external_signal\"]}},\"categoryLists\":{\"type\":\"object\",\"maxProperties\":64,\"additionalProperties\":{\"type\":\"array\",\"maxItems\":128,\"items\":{\"type\":\"string\"}}},\"numericParams\":{\"type\":\"object\",\"maxProperties\":64,\"additionalProperties\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":8192}},\"schedules\":{\"type\":\"object\",\"maxProperties\":32,\"additionalProperties\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"type\":\"string\",\"pattern\":\"^([a-z][a-z0-9.-]{1,63}#)?[a-z][a-zA-Z0-9._:-]{1,127}$\",\"maxLength\":192}}},\"delimiterPairs\":{\"type\":\"array\",\"maxItems\":16,\"items\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":4}}},\"setEntryRefs\":{\"type\":\"object\",\"maxProperties\":128,\"additionalProperties\":{\"type\":\"string\",\"pattern\":\"^([a-z][a-z0-9.-]{1,63}#)?[a-z][a-zA-Z0-9._:-]{1,127}$\",\"maxLength\":192}},\"charClassRefs\":{\"type\":\"object\",\"maxProperties\":128,\"additionalProperties\":{\"type\":\"string\",\"pattern\":\"^([a-z][a-z0-9.-]{1,63}#)?[a-z][a-zA-Z0-9._:-]{1,127}$\",\"maxLength\":192}},\"softReasonSpecs\":{\"type\":\"array\",\"maxItems\":8,\"description\":\"Ordered pack-driven soft-reason evaluation pipeline (P1/O-3): builtin steps parameterized by O-3 slot args, no-value-anchor step for anchor absence.\",\"items\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"stepKind\",\"reasonCode\"],\"properties\":{\"stepKind\":{\"type\":\"string\",\"enum\":[\"builtin\",\"no-value-anchor\"]},\"reasonCode\":{\"type\":\"string\",\"enum\":[\"AMBIGUOUS_ANCHOR\",\"MODIFIER_UNRESOLVED\",\"NO_POSITIVE_SUPPORT\",\"UNRECOGNIZED_STRUCTURE\"]},\"builtinId\":{\"type\":\"string\",\"enum\":[\"evidence.blk.anaphor\",\"evidence.blk.bracket\",\"evidence.blk.conditional\",\"evidence.blk.first-person-marker\",\"evidence.blk.generic-you\",\"evidence.blk.glued-or-trailing-gerund\",\"evidence.blk.han-third-party\",\"evidence.blk.history\",\"evidence.blk.modal\",\"evidence.blk.negation\",\"evidence.blk.passive-by\",\"evidence.blk.perception\",\"evidence.blk.plain-nonempty-or-value\",\"evidence.blk.possessive-owner\",\"evidence.blk.prep-attribution\",\"evidence.blk.question\",\"evidence.blk.reason\",\"evidence.blk.report-verb\",\"evidence.blk.schema-head-ref\",\"evidence.blk.third-party-after-conj\",\"evidence.blk.third-party-signal\",\"evidence.blk.unsupported\",\"evidence.blk.value-blocked-param\",\"evidence.blk.vendor-origin\",\"evidence.blk.zh-attr-prep\",\"evidence.blk.zh-first-person-third-party\",\"evidence.blk.zh-third-party-attr\",\"evidence.fmt.blockquote\",\"evidence.fmt.colon\",\"evidence.fmt.external-source\",\"evidence.fmt.fence\",\"evidence.fmt.quoted-any\",\"evidence.fmt.quoted-full\",\"evidence.fmt.structured-start\",\"evidence.fmt.tool-payload\",\"evidence.fmt.url\",\"evidence.pos.s1-en\",\"evidence.pos.s1-zh\",\"evidence.pos.s2-en\",\"evidence.pos.s2-zh\",\"evidence.pos.s3-en\",\"evidence.pos.s3-zh\",\"evidence.pos.s4-combined\",\"evidence.pos.s4-en\",\"evidence.pos.s4-zh\",\"evidence.pos.s6-en\",\"evidence.pos.s6-zh\",\"evidence.soft.ambiguous-coord\",\"evidence.soft.bare-evaluation\",\"evidence.soft.loose-possessive\"]},\"args\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"$ref\":\"#/definitions/builtinSlotRefNode\"}},\"ints\":{\"type\":\"array\",\"maxItems\":16,\"items\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":8192}}},\"allOf\":[{\"if\":{\"properties\":{\"stepKind\":{\"const\":\"builtin\"}},\"required\":[\"stepKind\"]},\"then\":{\"required\":[\"builtinId\",\"args\",\"ints\"],\"properties\":{\"builtinId\":{\"enum\":[\"evidence.soft.ambiguous-coord\",\"evidence.soft.bare-evaluation\",\"evidence.soft.loose-possessive\"]}}}},{\"if\":{\"properties\":{\"stepKind\":{\"const\":\"builtin\"},\"builtinId\":{\"const\":\"evidence.soft.ambiguous-coord\"}},\"required\":[\"stepKind\",\"builtinId\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":2,\"maxItems\":2,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]}]},\"ints\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1}}}},{\"if\":{\"properties\":{\"stepKind\":{\"const\":\"builtin\"},\"builtinId\":{\"const\":\"evidence.soft.bare-evaluation\"}},\"required\":[\"stepKind\",\"builtinId\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":1,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]}]},\"ints\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0}}}},{\"if\":{\"properties\":{\"stepKind\":{\"const\":\"builtin\"},\"builtinId\":{\"const\":\"evidence.soft.loose-possessive\"}},\"required\":[\"stepKind\",\"builtinId\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"minItems\":7,\"maxItems\":7,\"items\":[{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-category\"}},\"required\":[\"op\"]},{\"type\":\"object\",\"properties\":{\"op\":{\"const\":\"ref-char-class\"}},\"required\":[\"op\"]}]},\"ints\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0}}}},{\"if\":{\"properties\":{\"stepKind\":{\"const\":\"no-value-anchor\"}},\"required\":[\"stepKind\"]},\"then\":{\"properties\":{\"args\":{\"type\":\"array\",\"maxItems\":0}}}}]}}}}},\"allOf\":[{\"if\":{\"properties\":{\"kind\":{\"const\":\"cue\"}}},\"then\":{\"properties\":{\"surfaces\":{\"minItems\":1,\"maxItems\":64}},\"required\":[\"surfaces\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"surface-set\"}}},\"then\":{\"properties\":{\"surfaces\":{\"minItems\":1,\"maxItems\":256}},\"required\":[\"surfaces\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"affix-rule\"}}},\"then\":{\"required\":[\"affixSpec\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"char-class\"}}},\"then\":{\"required\":[\"charClassSpec\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"template\"}}},\"then\":{\"required\":[\"template\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"blocker-binding\"}}},\"then\":{\"required\":[\"blockerSpec\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"policy-binding\"}}},\"then\":{\"required\":[\"policySpec\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"observation-cue\"}}},\"then\":{\"properties\":{\"surfaces\":{\"minItems\":1,\"maxItems\":64},\"category\":{\"pattern\":\"^[a-z][a-z0-9-]{0,31}$\"},\"role\":{\"const\":\"NONE\"},\"match\":{\"type\":\"object\",\"required\":[\"mode\",\"caseFold\",\"normalization\",\"boundary\",\"joinerPolicy\",\"maxSurfaceCodePoints\",\"maxTokenSpan\"],\"additionalProperties\":false,\"properties\":{\"mode\":{\"enum\":[\"exact\",\"folded-exact\",\"prefix-longest\",\"token-membership\"]},\"caseFold\":{\"type\":\"boolean\"},\"normalization\":{\"type\":\"string\",\"enum\":[\"none\",\"NFKC\",\"evidence-normalize-v1\"]},\"boundary\":{\"type\":\"string\",\"enum\":[\"none\",\"non-letter-digit\",\"not-letter-digit\",\"whitespace-or-edge\",\"token-boundary\"]},\"joinerPolicy\":{\"const\":\"none\"},\"maxSurfaceCodePoints\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":64},\"maxTokenSpan\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":8}}},\"tokenization\":{\"type\":\"object\",\"required\":[\"strategy\",\"participatesInCjkPrefix\",\"glueClass\"],\"additionalProperties\":false,\"properties\":{\"strategy\":{\"enum\":[\"none\",\"canonical-evidence-v1\"]},\"participatesInCjkPrefix\":{\"const\":false},\"glueClass\":{\"const\":\"none\"}}}},\"required\":[\"surfaces\"]}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"blocker-binding\"},\"blockerSpec\":{\"type\":\"object\",\"required\":[\"phase\"],\"properties\":{\"phase\":{\"const\":\"valuePre\"}}}},\"required\":[\"kind\",\"blockerSpec\"]},\"then\":{\"properties\":{\"blockerSpec\":{\"properties\":{\"condition\":{\"properties\":{\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.blk.value-blocked-param\"]}}}}}}}}}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"blocker-binding\"},\"blockerSpec\":{\"type\":\"object\",\"required\":[\"phase\"],\"properties\":{\"phase\":{\"const\":\"formatting\"}}}},\"required\":[\"kind\",\"blockerSpec\"]},\"then\":{\"properties\":{\"blockerSpec\":{\"properties\":{\"condition\":{\"properties\":{\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.fmt.blockquote\",\"evidence.fmt.colon\",\"evidence.fmt.external-source\",\"evidence.fmt.fence\",\"evidence.fmt.quoted-any\",\"evidence.fmt.quoted-full\",\"evidence.fmt.structured-start\",\"evidence.fmt.tool-payload\",\"evidence.fmt.url\"]}}}}}}}}}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"blocker-binding\"},\"blockerSpec\":{\"type\":\"object\",\"required\":[\"phase\"],\"properties\":{\"phase\":{\"const\":\"extraUnanchoredPre\"}}}},\"required\":[\"kind\",\"blockerSpec\"]},\"then\":{\"properties\":{\"blockerSpec\":{\"properties\":{\"condition\":{\"properties\":{\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.blk.first-person-marker\",\"evidence.blk.plain-nonempty-or-value\",\"evidence.blk.schema-head-ref\"]}}}}}}}}}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"blocker-binding\"},\"blockerSpec\":{\"type\":\"object\",\"required\":[\"phase\"],\"properties\":{\"phase\":{\"const\":\"sentenceMain\"}}}},\"required\":[\"kind\",\"blockerSpec\"]},\"then\":{\"properties\":{\"blockerSpec\":{\"properties\":{\"condition\":{\"properties\":{\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.blk.anaphor\",\"evidence.blk.bracket\",\"evidence.blk.conditional\",\"evidence.blk.generic-you\",\"evidence.blk.history\",\"evidence.blk.modal\",\"evidence.blk.negation\",\"evidence.blk.passive-by\",\"evidence.blk.perception\",\"evidence.blk.possessive-owner\",\"evidence.blk.prep-attribution\",\"evidence.blk.question\",\"evidence.blk.reason\",\"evidence.blk.report-verb\",\"evidence.blk.unsupported\",\"evidence.blk.zh-attr-prep\"]}}}}}}}}}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"blocker-binding\"},\"blockerSpec\":{\"type\":\"object\",\"required\":[\"phase\"],\"properties\":{\"phase\":{\"const\":\"structuralState\"}}}},\"required\":[\"kind\",\"blockerSpec\"]},\"then\":{\"properties\":{\"blockerSpec\":{\"properties\":{\"condition\":{\"properties\":{\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.blk.first-person-marker\",\"evidence.blk.plain-nonempty-or-value\",\"evidence.blk.schema-head-ref\"]}}}}}}}}}},{\"if\":{\"properties\":{\"kind\":{\"const\":\"blocker-binding\"},\"blockerSpec\":{\"type\":\"object\",\"required\":[\"phase\"],\"properties\":{\"phase\":{\"const\":\"candidateClause\"}}}},\"required\":[\"kind\",\"blockerSpec\"]},\"then\":{\"properties\":{\"blockerSpec\":{\"properties\":{\"condition\":{\"properties\":{\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.blk.glued-or-trailing-gerund\",\"evidence.blk.han-third-party\",\"evidence.blk.third-party-after-conj\",\"evidence.blk.third-party-signal\",\"evidence.blk.vendor-origin\",\"evidence.blk.zh-first-person-third-party\",\"evidence.blk.zh-third-party-attr\"]}}}}}}}}}}]},\"pack\":{\"type\":\"object\",\"description\":\"Versioned, content-addressed Unified Lexicon pack (canonical or gray). contentHash excludes the contentHash key itself; computed automatically by pipeline, no signatures.\",\"required\":[\"schemaVersion\",\"packId\",\"packVersion\",\"tier\",\"lang\",\"script\",\"extendsPacks\",\"compatibility\",\"budget\",\"entries\",\"provenance\",\"contentHash\"],\"additionalProperties\":false,\"properties\":{\"schemaVersion\":{\"type\":\"string\",\"const\":\"mebular-unified-lexicon-v1\"},\"packId\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-z0-9.-]{1,63}$\"},\"packVersion\":{\"type\":\"string\",\"pattern\":\"^[0-9]+\\\\.[0-9]+\\\\.[0-9]+$\"},\"tier\":{\"type\":\"string\",\"enum\":[\"canonical\",\"gray\"]},\"lang\":{\"type\":\"string\",\"pattern\":\"^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$\"},\"script\":{\"type\":\"string\",\"enum\":[\"Latin\",\"Han\",\"CJK-Mixed\",\"Multi\",\"und\"]},\"extendsPacks\":{\"type\":\"array\",\"minItems\":0,\"maxItems\":0,\"description\":\"0.4.0 disables pack inheritance/overlay composition: extendsPacks MUST be an empty array. Non-empty extendsPacks (mode base or overlay-tighten-only) is rejected by schema, validatePackSet and buildLexiconView. Any future overlay inheritance requires a versioned schema + explicit direction proof and is outside 0.4.0.\"},\"compatibility\":{\"type\":\"object\",\"required\":[\"grammarVersion\",\"grammarHash\",\"categoryMetaHash\",\"categoryRegistryHash\",\"parserSemanticsHash\",\"opcodeSetVersion\",\"rulePrefix\",\"normalizationVersion\",\"unicodeVersion\",\"trustPolicyVersion\"],\"additionalProperties\":false,\"properties\":{\"grammarVersion\":{\"type\":\"string\",\"const\":\"evidence-grammar-v4\",\"description\":\"N1 seed grammarVersion schema const: evidence-grammar-v4 (seed grammarHash preimage domain remains frozen legacy tag).\"},\"grammarHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"categoryMetaHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"categoryRegistryHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"parserSemanticsHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"opcodeSetVersion\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":64},\"rulePrefix\":{\"type\":\"string\",\"const\":\"evidence-auth-v1:\",\"description\":\"N1 seed ruleId prefix schema const: 'evidence-auth-v1:' (legacy U1 compatibility prefix removed).\"},\"normalizationVersion\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":32},\"unicodeVersion\":{\"type\":\"string\",\"pattern\":\"^\\\\d+\\\\.\\\\d+(\\\\.\\\\d+)?$\"},\"trustPolicyVersion\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":64}}},\"indexMode\":{\"type\":\"string\",\"enum\":[\"hash-arena\",\"csr-trie\"]},\"budget\":{\"type\":\"object\",\"required\":[\"maxEntries\",\"maxTotalSurfaces\",\"maxCanonicalBytes\",\"maxCompiledIndexBytes\",\"maxTrieNodes\",\"maxSurfaceCodePoints\",\"maxCjkSegmentationCodePoints\",\"maxTemplateNodes\",\"maxPatternLength\"],\"additionalProperties\":false,\"properties\":{\"maxEntries\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":50000},\"maxTotalSurfaces\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":100000},\"maxTrieNodes\":{\"type\":\"integer\",\"minimum\":1024,\"maximum\":2000000},\"maxCanonicalBytes\":{\"type\":\"integer\",\"minimum\":1024,\"maximum\":4194304},\"maxCompiledIndexBytes\":{\"type\":\"integer\",\"minimum\":65536,\"maximum\":8388608},\"maxSurfaceCodePoints\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":64},\"maxCjkSegmentationCodePoints\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":8},\"maxTemplateNodes\":{\"type\":\"integer\",\"minimum\":16,\"maximum\":1024},\"maxPatternLength\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":256}}},\"entries\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":50000,\"items\":{\"$ref\":\"#/definitions/entry\"}},\"provenance\":{\"type\":\"object\",\"required\":[\"origin\",\"sourceRef\",\"builtAtEpochMs\",\"parentContentHash\",\"proposalHash\",\"license\"],\"additionalProperties\":false,\"properties\":{\"origin\":{\"type\":\"string\",\"enum\":[\"migrated-evidence-v3.5\",\"auto-learning-canonical\",\"gray-self-learning\",\"community-external\",\"seed-composition\"]},\"sourceRef\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":200,\"pattern\":\"^[A-Za-z0-9._:/#*;=-]{1,200}$\"},\"builtAtEpochMs\":{\"type\":\"integer\",\"minimum\":0},\"parentContentHash\":{\"anyOf\":[{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},{\"type\":\"null\"}]},\"proposalHash\":{\"anyOf\":[{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},{\"type\":\"null\"}]},\"license\":{\"type\":\"string\",\"enum\":[\"MIT\",\"not-applicable-local-derived\",\"external-declared\"]},\"licenseExpression\":{\"type\":\"string\",\"pattern\":\"^[A-Za-z0-9.+-]{1,64}$\"}}},\"contentHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\",\"description\":\"packWithoutContentHash = shallow copy with key 'contentHash' omitted; contentHash = sha256_utf8('mebular-unified-lexicon-pack-v1\\\\n' + packVersion + '\\\\n' + canonicalJsonStrict(packWithoutContentHash)). Computed automatically by pipeline.\"}}},\"proposal\":{\"type\":\"object\",\"description\":\"Untrusted model/script-generated lexicon proposal. NO plaintext user quotes (hashes + span refs only), NO free-text rationale. Machine recomputes direction.\",\"required\":[\"schemaVersion\",\"proposalId\",\"targetTier\",\"op\",\"target\",\"rationaleCode\",\"confidenceMilli\",\"impactHint\",\"evidence\",\"ttl\",\"provenance\"],\"additionalProperties\":false,\"properties\":{\"schemaVersion\":{\"type\":\"string\",\"const\":\"unified-lexicon-proposal-v1\"},\"proposalId\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"targetTier\":{\"type\":\"string\",\"enum\":[\"gray\",\"canonical\"]},\"op\":{\"type\":\"string\",\"enum\":[\"add-entry\",\"remove-entry\",\"add-surfaces\",\"remove-surfaces\",\"adjust-entry\"]},\"target\":{\"type\":\"object\",\"required\":[\"lang\",\"packId\",\"category\",\"entryId\"],\"additionalProperties\":false,\"properties\":{\"lang\":{\"type\":\"string\",\"pattern\":\"^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$\"},\"packId\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-z0-9.-]{1,63}$\"},\"category\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-zA-Z0-9._-]{0,63}$\"},\"entryId\":{\"anyOf\":[{\"type\":\"string\",\"pattern\":\"^[a-z][a-z0-9-]{0,24}(?:\\\\.[a-zA-Z0-9_-]{1,40}){1,6}$\",\"maxLength\":128},{\"type\":\"null\"}],\"description\":\"Dotted-namespace target entry ID (at least one dot separator, e.g. set.en.xxx or entry.auto.<hex>) or null. Arbitrary single-token strings without namespace separator are forbidden (privacy channel); pure-JS gate additionally requires existing view entry or hex-suffix deterministic ID.\"}}},\"delta\":{\"type\":\"object\",\"additionalProperties\":false,\"properties\":{\"surfaces\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":64,\"items\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":256}},\"priority\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":10000},\"newEntry\":{\"$ref\":\"#/definitions/entry\"}}},\"rationaleCode\":{\"type\":\"string\",\"enum\":[\"recurring-undecided-pattern\",\"false-negative-cluster\",\"overblocking-tighten\",\"segmentation-collision\",\"noise-cue-observed\",\"community-import\",\"auto-consolidation\"]},\"confidenceMilli\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1000},\"impactHint\":{\"type\":\"object\",\"required\":[\"directionClaim\"],\"additionalProperties\":false,\"properties\":{\"directionClaim\":{\"type\":\"string\",\"enum\":[\"tighten\",\"relax\",\"equivalent\",\"unknown\"]},\"affectedCategories\":{\"type\":\"array\",\"maxItems\":16,\"uniqueItems\":true,\"items\":{\"type\":\"string\",\"enum\":[\"enAdverbs\",\"enAssertVerbs\",\"enAttributionPreps\",\"enAuxDo\",\"enConditional\",\"enConj\",\"enCopula\",\"enDet\",\"enDirectiveFrame\",\"enDirectiveMarkers\",\"enDirectivePhrases\",\"enDirectiveVerb\",\"enExternalPhrases\",\"enFirstPerson\",\"enHedge\",\"enHistory\",\"enModal\",\"enNeg\",\"enPerception\",\"enPronOther\",\"enReason\",\"enReportVerbs\",\"schemaEn\",\"schemaZh\",\"zhAnaphor\",\"zhAssertAux\",\"zhAssertVerbs\",\"zhAttributionMarkers\",\"zhAttributionPreps\",\"zhConditional\",\"zhConj\",\"zhFirstPerson\",\"zhHedge\",\"zhHistory\",\"zhModal\",\"zhNeg\",\"zhPerception\",\"zhQuestion\",\"zhReason\"]},\"description\":\"Closed enum of canonical category IDs from category-registry.json only (no free text).\"},\"affectedRuleCodes\":{\"type\":\"array\",\"maxItems\":16,\"uniqueItems\":true,\"items\":{\"type\":\"string\",\"enum\":[\"ANAPHOR_ATTRIBUTION\",\"BLOCKER_CAP\",\"BRACKET_ATTRIBUTION\",\"CANDIDATE_HEAD_ATTRIBUTION\",\"COLON_ATTRIBUTION\",\"CONDITIONAL\",\"DIFFERENT_VALUE_PREFERENCE\",\"EMBEDDED_FIRST_PERSON_ATTRIBUTION\",\"EXTERNAL_SOURCE_FRAME\",\"GENERIC_YOU\",\"HEARSAY_EVIDENTIAL\",\"HISTORICAL_CURRENT_PREF\",\"MIXED\",\"MODAL_POSSIBLE\",\"NEGATION\",\"NON_DIRECTIVE_RELATED_SENTENCE\",\"PARENTHETICAL_ATTRIBUTION\",\"PASSIVE_AGENTLESS\",\"PASSIVE_NON_USER_AGENT\",\"PASTED_BLOCKQUOTE\",\"PASTED_FENCE\",\"POSSESSIVE_CHAIN\",\"PREPOSITIONAL_ATTRIBUTION\",\"PRIOR_ATTRIBUTION\",\"PURPOSE\",\"QUESTION\",\"QUOTED_OR_NESTED\",\"REASON_EFFECT\",\"REPORTED_SPEECH\",\"S1_FIRST_PERSON_ASSERTION\",\"S2_SELF_POSSESSIVE\",\"S3_VALUE_FIRST_RELATIVE\",\"S4_DIRECTIVE\",\"S6_SELF_HEDGE\",\"SCOPE_OR_STRUCTURE_AMBIGUOUS\",\"SCOPE_TRUNCATED\",\"STRUCTURED_PAYLOAD\",\"SUMMARY_ONLY\",\"THIRD_PARTY_HOLDER\",\"THIRD_PARTY_MATRIX_EMBEDDED\",\"THIRD_PARTY_OWNER\",\"THIRD_PARTY_SUBJECT\",\"TOOL_PAYLOAD\",\"TRAILING_ATTRIBUTION\",\"UNCLOSED_DELIMITER\",\"UNRELATED_SENTENCE\",\"UNSUPPORTED_SYMBOL_OR_SCRIPT\",\"URL\",\"VALUE_IN_BLOCKED_CLAUSE\",\"VENDOR_ORIGIN\"]},\"description\":\"Closed enum of 45 blocker codes plus built-in positive rule codes only (no free text).\"}}},\"evidence\":{\"type\":\"object\",\"required\":[\"sampleCount\",\"positiveCount\",\"negativeCount\",\"counterexampleCount\",\"sourceChunkRefs\",\"featureHashes\"],\"additionalProperties\":false,\"properties\":{\"sampleCount\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":10000},\"positiveCount\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":10000},\"negativeCount\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":10000},\"counterexampleCount\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":10000},\"sourceChunkRefs\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"type\":\"object\",\"required\":[\"sourceChunkId\",\"contentHash\",\"spanStart\",\"spanEnd\",\"quoteHash\"],\"additionalProperties\":false,\"properties\":{\"sourceChunkId\":{\"type\":\"string\",\"pattern\":\"^c_[0-9a-f]{40}$\"},\"contentHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"spanStart\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":100000000},\"spanEnd\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":100000000},\"quoteHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"}}}},\"featureHashes\":{\"type\":\"array\",\"maxItems\":64,\"items\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"}}}},\"ttl\":{\"type\":\"object\",\"required\":[\"createdAtEpochMs\",\"expiresAtEpochMs\"],\"additionalProperties\":false,\"properties\":{\"createdAtEpochMs\":{\"type\":\"integer\",\"minimum\":0},\"expiresAtEpochMs\":{\"type\":\"integer\",\"minimum\":1}}},\"provenance\":{\"type\":\"object\",\"required\":[\"producer\",\"modelDigest\",\"promptTemplateHash\"],\"additionalProperties\":false,\"properties\":{\"producer\":{\"type\":\"string\",\"enum\":[\"local-model\",\"host-model\",\"api-model\",\"gray-auto-consolidator\",\"offline-import-script\",\"community-external\"]},\"modelDigest\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":128,\"pattern\":\"^[A-Za-z0-9._:-]{1,128}$\"},\"promptTemplateHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"}}}}},\"budgetPolicy\":{\"type\":\"object\",\"required\":[\"schemaVersion\",\"maxCanonicalPacksRegistered\",\"maxGrayPacksRegistered\",\"canonicalPackLimits\",\"grayPackLimits\",\"globalIndexBudget\",\"proposalStoreLimits\",\"scanAndParseCaps\",\"autoPromotePolicy\",\"versionStoreLimits\"],\"additionalProperties\":false,\"properties\":{\"schemaVersion\":{\"type\":\"string\",\"const\":\"unified-lexicon-budget-policy-v1\"},\"maxCanonicalPacksRegistered\":{\"type\":\"integer\"},\"maxGrayPacksRegistered\":{\"type\":\"integer\"},\"canonicalPackLimits\":{\"$ref\":\"#/definitions/pack/properties/budget\"},\"grayPackLimits\":{\"$ref\":\"#/definitions/pack/properties/budget\"},\"globalIndexBudget\":{\"type\":\"object\",\"required\":[\"maxCanonicalActiveCompiledBytes\",\"maxCanonicalStandbyCompiledBytes\",\"maxGrayResidentCompiledBytes\",\"maxStringArenaBytes\",\"lruEvictionBatchBytes\"],\"additionalProperties\":false,\"properties\":{\"maxCanonicalActiveCompiledBytes\":{\"type\":\"integer\",\"minimum\":65536},\"maxCanonicalStandbyCompiledBytes\":{\"type\":\"integer\",\"minimum\":65536},\"maxGrayResidentCompiledBytes\":{\"type\":\"integer\",\"minimum\":65536},\"maxStringArenaBytes\":{\"type\":\"integer\",\"minimum\":16384},\"lruEvictionBatchBytes\":{\"type\":\"integer\",\"minimum\":65536}}},\"proposalStoreLimits\":{\"type\":\"object\",\"required\":[\"maxDiskBytesCompressed\",\"maxUncompressedSegmentBytes\",\"maxItems\",\"maxPerDedupKeyItems\",\"maxAdmissionsPerDay\",\"defaultTtlMs\",\"maxTtlMs\",\"maxEvidenceRefsPerProposal\",\"maxLiveUncompressedBytes\",\"gunzipChunkHighWaterMarkBytes\",\"maxProposalSurfaceCodePoints\",\"requireCanonicalRedactionUnchanged\",\"allowMultiWordLearnedSurfaces\",\"requireMachineIntegrityCredentialOnNonBuiltin\"],\"additionalProperties\":false,\"properties\":{\"maxDiskBytesCompressed\":{\"type\":\"integer\"},\"maxUncompressedSegmentBytes\":{\"type\":\"integer\"},\"maxItems\":{\"type\":\"integer\"},\"maxPerDedupKeyItems\":{\"type\":\"integer\"},\"maxAdmissionsPerDay\":{\"type\":\"integer\"},\"defaultTtlMs\":{\"type\":\"integer\"},\"maxTtlMs\":{\"type\":\"integer\"},\"maxEvidenceRefsPerProposal\":{\"type\":\"integer\"},\"maxLiveUncompressedBytes\":{\"type\":\"integer\",\"minimum\":65536},\"gunzipChunkHighWaterMarkBytes\":{\"type\":\"integer\",\"minimum\":1024,\"maximum\":65536},\"maxProposalSurfaceCodePoints\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":16},\"requireCanonicalRedactionUnchanged\":{\"type\":\"boolean\",\"const\":true},\"allowMultiWordLearnedSurfaces\":{\"type\":\"boolean\",\"const\":false},\"requireMachineIntegrityCredentialOnNonBuiltin\":{\"type\":\"boolean\",\"const\":true}}},\"scanAndParseCaps\":{\"type\":\"object\",\"required\":[\"maxInputCodeUnits\",\"windowCodeUnits\",\"maxTokens\",\"maxClauses\",\"maxNesting\",\"maxBlockers\",\"maxSentenceScan\",\"maxAstDepth\",\"maxAstNodesPerTemplate\",\"maxJoinerRunInvisible\",\"maxJoinerRunAll\",\"maxJoinerWindowChars\",\"maxJoinerWindowCount\",\"maxInvisiblePerGroup\",\"parserMemoMode\",\"maxDecisionSharedSteps\"],\"additionalProperties\":false,\"properties\":{\"maxInputCodeUnits\":{\"type\":\"integer\"},\"windowCodeUnits\":{\"type\":\"integer\"},\"maxTokens\":{\"type\":\"integer\"},\"maxClauses\":{\"type\":\"integer\"},\"maxNesting\":{\"type\":\"integer\"},\"maxBlockers\":{\"type\":\"integer\"},\"maxSentenceScan\":{\"type\":\"integer\"},\"maxAstDepth\":{\"type\":\"integer\"},\"maxAstNodesPerTemplate\":{\"type\":\"integer\"},\"maxJoinerRunInvisible\":{\"type\":\"integer\"},\"maxJoinerRunAll\":{\"type\":\"integer\"},\"maxJoinerWindowChars\":{\"type\":\"integer\"},\"maxJoinerWindowCount\":{\"type\":\"integer\"},\"maxInvisiblePerGroup\":{\"type\":\"integer\"},\"parserMemoMode\":{\"type\":\"string\",\"const\":\"none\"},\"maxDecisionSharedSteps\":{\"type\":\"integer\",\"minimum\":10000}}},\"autoPromotePolicy\":{\"type\":\"object\",\"required\":[\"canonicalEquivalentAutoPromote\",\"canonicalTighteningAutoPromote\",\"canonicalRelaxationAutoPromote\",\"grayObservationAutoPromote\",\"humanApprovalRequired\",\"externalSigningServiceRequired\",\"machineIntegrityCredentialRequired\",\"grayWritesMemoryEntities\"],\"additionalProperties\":false,\"properties\":{\"canonicalEquivalentAutoPromote\":{\"type\":\"boolean\"},\"canonicalTighteningAutoPromote\":{\"type\":\"boolean\",\"description\":\"0.4.0 production default false (P1-2). Sandbox/test policies may set true to exercise tightening gates.\"},\"canonicalRelaxationAutoPromote\":{\"type\":\"boolean\",\"const\":false},\"grayObservationAutoPromote\":{\"type\":\"boolean\"},\"humanApprovalRequired\":{\"type\":\"boolean\",\"const\":false},\"externalSigningServiceRequired\":{\"type\":\"boolean\",\"const\":false},\"machineIntegrityCredentialRequired\":{\"type\":\"boolean\",\"const\":true},\"grayWritesMemoryEntities\":{\"type\":\"boolean\",\"const\":false}}},\"versionStoreLimits\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"maxRetainedPackVersionsPerPack\",\"maxVersionStoreBytes\",\"maxAuditJournalRecordsPerSegment\",\"maxAuditJournalBytes\",\"maxAuditCheckpointFiles\"],\"properties\":{\"maxRetainedPackVersionsPerPack\":{\"type\":\"integer\",\"minimum\":3},\"maxVersionStoreBytes\":{\"type\":\"integer\",\"minimum\":8388608},\"maxAuditJournalRecordsPerSegment\":{\"type\":\"integer\",\"minimum\":128},\"maxAuditJournalBytes\":{\"type\":\"integer\",\"minimum\":1048576},\"maxAuditCheckpointFiles\":{\"type\":\"integer\",\"minimum\":2}}}}},\"registry\":{\"type\":\"object\",\"required\":[\"schemaVersion\",\"registryVersion\",\"activeCanonical\",\"activeGray\",\"canonicalEnabledLanguages\",\"grayObservationLanguages\",\"fallbackCanonicalCompositionHash\",\"budgetPolicyHash\",\"parserSemanticsHash\",\"mergeSemanticsVersion\"],\"additionalProperties\":false,\"properties\":{\"schemaVersion\":{\"type\":\"string\",\"const\":\"mebular-unified-lexicon-registry-v1\"},\"registryVersion\":{\"type\":\"string\",\"pattern\":\"^[0-9]+\\\\.[0-9]+\\\\.[0-9]+$\"},\"activeCanonical\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"type\":\"object\",\"required\":[\"lang\",\"packId\",\"packVersion\",\"contentHash\"],\"additionalProperties\":false,\"properties\":{\"lang\":{\"type\":\"string\"},\"packId\":{\"type\":\"string\"},\"packVersion\":{\"type\":\"string\"},\"contentHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"}}}},\"activeGray\":{\"type\":\"array\",\"maxItems\":224,\"items\":{\"type\":\"object\",\"required\":[\"lang\",\"packId\",\"packVersion\",\"contentHash\",\"createdAtEpochMs\",\"expiresAtEpochMs\"],\"additionalProperties\":false,\"properties\":{\"lang\":{\"type\":\"string\"},\"packId\":{\"type\":\"string\"},\"packVersion\":{\"type\":\"string\"},\"contentHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"expiresAtEpochMs\":{\"type\":\"integer\",\"minimum\":1,\"description\":\"MUST equal createdAtEpochMs + effectiveGrayTtlMs and be validated at load against current clock\"},\"createdAtEpochMs\":{\"type\":\"integer\",\"minimum\":1,\"description\":\"Relative creation epoch ms from which TTL is computed (never hardcoded past date)\"}}}},\"canonicalEnabledLanguages\":{\"type\":\"array\",\"const\":[\"und\",\"en\",\"zh\"]},\"grayObservationLanguages\":{\"type\":\"array\",\"maxItems\":224,\"uniqueItems\":true,\"items\":{\"type\":\"string\",\"pattern\":\"^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$\"}},\"fallbackCanonicalCompositionHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"budgetPolicyHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"parserSemanticsHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"mergeSemanticsVersion\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":80}}},\"rolloutPolicy\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"schemaVersion\",\"policyVersion\",\"humanApprovalRequired\",\"externalSigningServiceRequired\",\"machineIntegrityCredentialRequired\",\"shadow\",\"canarySteps\",\"autoRollbackTriggers\",\"circuitBreaker\",\"cooldownQuarantine\",\"pairedFriction\"],\"properties\":{\"schemaVersion\":{\"type\":\"string\",\"const\":\"unified-lexicon-rollout-policy-v1\"},\"policyVersion\":{\"type\":\"string\",\"pattern\":\"^[0-9]+\\\\.[0-9]+\\\\.[0-9]+$\"},\"humanApprovalRequired\":{\"type\":\"boolean\",\"const\":false},\"externalSigningServiceRequired\":{\"type\":\"boolean\",\"const\":false},\"machineIntegrityCredentialRequired\":{\"type\":\"boolean\",\"const\":true},\"shadow\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"minEligibleDecisions\",\"minValuePresentDecisions\",\"maxWallMsBeforeExpire\",\"maxShadowCpuMsPerDecision\",\"shadowQueueCapacity\",\"pairedSameInput\"],\"properties\":{\"minEligibleDecisions\":{\"type\":\"integer\"},\"minValuePresentDecisions\":{\"type\":\"integer\"},\"maxWallMsBeforeExpire\":{\"type\":\"integer\"},\"maxShadowCpuMsPerDecision\":{\"type\":\"integer\"},\"shadowQueueCapacity\":{\"type\":\"integer\"},\"pairedSameInput\":{\"type\":\"boolean\",\"const\":true}}},\"canarySteps\":{\"type\":\"array\",\"minItems\":3,\"maxItems\":4,\"items\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"permille\",\"minEligibleDecisions\",\"minDwellMs\",\"maxDwellMs\"],\"properties\":{\"permille\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":1000},\"minEligibleDecisions\":{\"type\":\"integer\"},\"minDwellMs\":{\"type\":\"integer\"},\"maxDwellMs\":{\"type\":\"integer\"}}}},\"pairedFriction\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"requireSameInputPairedComparison\",\"maxCohortDirectToNonDirectPermille\",\"minCohortBaselineDirectSamples\",\"maxCumulativeDriftFromSeedPermille\",\"maxCumulativeTighteningStepsFromSeed\",\"maxTrackedCohorts\"],\"properties\":{\"requireSameInputPairedComparison\":{\"type\":\"boolean\",\"const\":true},\"maxCohortDirectToNonDirectPermille\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":1000},\"minCohortBaselineDirectSamples\":{\"type\":\"integer\",\"minimum\":1},\"maxCumulativeDriftFromSeedPermille\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1000},\"maxCumulativeTighteningStepsFromSeed\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":1000},\"maxTrackedCohorts\":{\"type\":\"integer\",\"minimum\":8,\"maximum\":1024}}},\"autoRollbackTriggers\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"anyCanonicalInvariantBreachImmediate\",\"anyUpwardOutcomeLatticeMoveImmediate\",\"rollbackToLastVerifiedStableAnchorNotPrevStep\",\"directToSeedWhenCumulativeDriftExceeded\",\"maxDirectRateDropAbsPermillePointsPaired\",\"maxDirectRateDropRelPermillePaired\",\"maxLatencyMedianRelIncreasePermille\",\"maxLatencyMedianAbsIncreaseMicros\",\"maxLexiconArrayBufferBytesTotal\",\"consecutiveWindowsRequiredForPerfBreach\",\"totalCanaryMaxWallMs\"],\"properties\":{\"anyCanonicalInvariantBreachImmediate\":{\"type\":\"boolean\",\"const\":true},\"anyUpwardOutcomeLatticeMoveImmediate\":{\"type\":\"boolean\",\"const\":true},\"rollbackToLastVerifiedStableAnchorNotPrevStep\":{\"type\":\"boolean\",\"const\":true},\"directToSeedWhenCumulativeDriftExceeded\":{\"type\":\"boolean\",\"const\":true},\"maxDirectRateDropAbsPermillePointsPaired\":{\"type\":\"integer\"},\"maxDirectRateDropRelPermillePaired\":{\"type\":\"integer\"},\"maxLatencyMedianRelIncreasePermille\":{\"type\":\"integer\"},\"maxLatencyMedianAbsIncreaseMicros\":{\"type\":\"integer\"},\"maxLexiconArrayBufferBytesTotal\":{\"type\":\"integer\"},\"consecutiveWindowsRequiredForPerfBreach\":{\"type\":\"integer\"},\"totalCanaryMaxWallMs\":{\"type\":\"integer\"}}},\"circuitBreaker\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"openAfterRollbacksInWindow\",\"rollingWindowMs\",\"initialOpenMs\",\"maxOpenMs\",\"backoffMultiplier\",\"halfOpenMaxProbes\",\"healthyPeriodToResetMs\"],\"properties\":{\"openAfterRollbacksInWindow\":{\"type\":\"integer\"},\"rollingWindowMs\":{\"type\":\"integer\"},\"initialOpenMs\":{\"type\":\"integer\"},\"maxOpenMs\":{\"type\":\"integer\"},\"backoffMultiplier\":{\"type\":\"integer\"},\"halfOpenMaxProbes\":{\"type\":\"integer\"},\"healthyPeriodToResetMs\":{\"type\":\"integer\"}}},\"cooldownQuarantine\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"rejectedDeltaCooldownMs\",\"rolledBackDeltaQuarantineMs\",\"maxQuarantineFingerprints\"],\"properties\":{\"rejectedDeltaCooldownMs\":{\"type\":\"integer\"},\"rolledBackDeltaQuarantineMs\":{\"type\":\"integer\"},\"maxQuarantineFingerprints\":{\"type\":\"integer\"}}}}},\"machineIntegrityCredential\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"alg\",\"keyId\",\"hmacSha256Hex\",\"boundTupleHash\",\"issuedAtEpochMs\"],\"properties\":{\"alg\":{\"type\":\"string\",\"const\":\"HMAC-SHA256-LOCAL-0600-V1\"},\"keyId\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{16,64}$\"},\"hmacSha256Hex\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"boundTupleHash\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{64}$\"},\"issuedAtEpochMs\":{\"type\":\"integer\",\"minimum\":0}}},\"booleanExprNode\":{\"description\":\"Boolean AST node in template positive context (combinators, cond-* primitives or positive builtin-predicate); ref-* nodes and blocker/soft builtins are forbidden here.\",\"allOf\":[{\"$ref\":\"#/definitions/patternNode\"},{\"properties\":{\"op\":{\"enum\":[\"seq\",\"alt\",\"not\",\"cond-sentence-cue-absent\",\"cond-text-cue-absent\",\"cond-token-in-category\",\"cond-value-blocked\",\"cond-value-not-blocked\",\"cond-slot-matches-value\",\"cond-surface-in-set\",\"cond-clause-value-present\",\"cond-sentence-value-present\",\"cond-profile-is\",\"builtin-predicate\"]}},\"required\":[\"op\"]},{\"if\":{\"properties\":{\"op\":{\"const\":\"builtin-predicate\"}},\"required\":[\"op\"]},\"then\":{\"properties\":{\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.pos.s1-en\",\"evidence.pos.s1-zh\",\"evidence.pos.s2-en\",\"evidence.pos.s2-zh\",\"evidence.pos.s3-en\",\"evidence.pos.s3-zh\",\"evidence.pos.s4-combined\",\"evidence.pos.s4-en\",\"evidence.pos.s4-zh\",\"evidence.pos.s6-en\",\"evidence.pos.s6-zh\"]}}}}}}]},\"blockerConditionNode\":{\"description\":\"blockerSpec.condition root node: must be builtin-predicate of a blocker-* builtin category (matches runtime runBlockerSiteBuiltin switch).\",\"allOf\":[{\"$ref\":\"#/definitions/patternNode\"},{\"properties\":{\"op\":{\"enum\":[\"builtin-predicate\"]},\"params\":{\"properties\":{\"builtinId\":{\"enum\":[\"evidence.blk.anaphor\",\"evidence.blk.bracket\",\"evidence.blk.conditional\",\"evidence.blk.first-person-marker\",\"evidence.blk.generic-you\",\"evidence.blk.glued-or-trailing-gerund\",\"evidence.blk.han-third-party\",\"evidence.blk.history\",\"evidence.blk.modal\",\"evidence.blk.negation\",\"evidence.blk.passive-by\",\"evidence.blk.perception\",\"evidence.blk.plain-nonempty-or-value\",\"evidence.blk.possessive-owner\",\"evidence.blk.prep-attribution\",\"evidence.blk.question\",\"evidence.blk.reason\",\"evidence.blk.report-verb\",\"evidence.blk.schema-head-ref\",\"evidence.blk.third-party-after-conj\",\"evidence.blk.third-party-signal\",\"evidence.blk.unsupported\",\"evidence.blk.value-blocked-param\",\"evidence.blk.vendor-origin\",\"evidence.blk.zh-attr-prep\",\"evidence.blk.zh-first-person-third-party\",\"evidence.blk.zh-third-party-attr\",\"evidence.fmt.blockquote\",\"evidence.fmt.colon\",\"evidence.fmt.external-source\",\"evidence.fmt.fence\",\"evidence.fmt.quoted-any\",\"evidence.fmt.quoted-full\",\"evidence.fmt.structured-start\",\"evidence.fmt.tool-payload\",\"evidence.fmt.url\"]}}}},\"required\":[\"op\",\"params\",\"args\"]}]},\"builtinSlotRefNode\":{\"description\":\"Reference node allowed in a builtin-predicate or softReasonSpecs builtin slot arg (per-builtin argCount/requiredOp/ints length enforced by patternNode/softReasonSpecs allOf in schema AND shared collectAstAdmissionErrors in validator/factory).\",\"allOf\":[{\"$ref\":\"#/definitions/patternNode\"},{\"properties\":{\"op\":{\"enum\":[\"ref-set\",\"ref-category\",\"ref-char-class\",\"ref-category-list\",\"ref-template\"]}},\"required\":[\"op\",\"ref\"]}]},\"categoryRefNode\":{\"description\":\"ref-category node for cond-* category argument slot (bare category name).\",\"allOf\":[{\"$ref\":\"#/definitions/patternNode\"},{\"properties\":{\"op\":{\"const\":\"ref-category\"},\"ref\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-zA-Z0-9._:-]{1,127}$\"}},\"required\":[\"op\",\"ref\"]}]},\"setRefNode\":{\"description\":\"ref-set node for cond-surface-in-set argument slot (bare or packId#entryId).\",\"allOf\":[{\"$ref\":\"#/definitions/patternNode\"},{\"properties\":{\"op\":{\"const\":\"ref-set\"}},\"required\":[\"op\",\"ref\"]}]}}}";
export const LEXICON_V4_SCHEMA: Record<string, unknown> = JSON.parse(LEXICON_V4_SCHEMA_JSON);

export interface ValidationResult {
  readonly ok: boolean;
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly failures: readonly string[];
}

function resultOf(errors: string[]): ValidationResult {
  const unique = [...new Set(errors)];
  return { ok: unique.length === 0, valid: unique.length === 0, errors: unique, failures: unique };
}

function sha256HexUtf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computeBudgetPolicyHash(policy: unknown): string {
  return sha256HexUtf8(canonicalJsonStrict(policy));
}

export function computeRolloutPolicyHash(policy: unknown): string {
  return sha256HexUtf8(canonicalJsonStrict(policy));
}

const compiledAjvValidators = new Map<string, ValidateFunction>();
let ajvInstance: Ajv.Ajv | null = null;

function getAjvValidator(definition: string): ValidateFunction {
  const cached = compiledAjvValidators.get(definition);
  if (cached) return cached;
  if (!ajvInstance) {
    ajvInstance = new Ajv({ allErrors: true, validateSchema: false, unknownFormats: 'ignore' });
  }
  const defs = LEXICON_V4_SCHEMA.definitions;
  if (!defs || typeof defs !== 'object') throw new Error('EMBEDDED_SCHEMA_MISSING_DEFINITIONS');
  const wrapper: Record<string, unknown> = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    definitions: defs,
    $ref: `#/definitions/${definition}`,
  };
  const validator = ajvInstance.compile(wrapper);
  compiledAjvValidators.set(definition, validator);
  return validator;
}

function formatAjvErrors(errors: readonly ErrorObject[] | null | undefined): string[] {
  if (!errors) return [];
  return errors.map((e) => {
    const err = e as unknown as { dataPath?: string; instancePath?: string; params?: unknown; keyword?: string; message?: string };
    const path = err.dataPath || err.instancePath || '';
    const params = err.params && typeof err.params === 'object' ? err.params as Record<string, unknown> : null;
    const extra = params && 'additionalProperty' in params ? `:${String(params.additionalProperty)}` : '';
    return `AJV:${path}:${String(err.keyword ?? '')}${extra}:${String(err.message ?? '')}`;
  });
}

export function validateWithAjv(definition: 'pack' | 'registry' | 'budgetPolicy' | 'rolloutPolicy' | 'machineIntegrityCredential' | 'entry' | 'proposal', value: unknown): string[] {
  const validate = getAjvValidator(definition);
  const ok = validate(value);
  return ok ? [] : formatAjvErrors(validate.errors);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function checkExactKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  allowed: readonly string[],
  label: string,
  errors: string[],
): void {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) errors.push(`${label}:missing_required:${key}`);
  }
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) errors.push(`${label}:additional_property:${key}`);
  }
}

function checkForbiddenLegacyFields(value: unknown, label: string, errors: string[], depth = 0): void {
  if (depth > 12 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) checkForbiddenLegacyFields(item, label, errors, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_LEGACY_FIELD_NAMES.includes(key)) errors.push(`${label}:FORBIDDEN_LEGACY_FIELD:${key}`);
    checkForbiddenLegacyFields(child, label, errors, depth + 1);
  }
}

function checkLicenseHonestyPack(pack: Record<string, unknown>, label: string, errors: string[]): void {
  const prov = pack.provenance;
  if (!isRecord(prov)) return;
  if (Object.prototype.hasOwnProperty.call(prov, 'originClass')) {
    errors.push(`${label}:PACK_PROVENANCE_ORIGIN_CLASS_FORBIDDEN`);
  }
  const packLicense = prov.license;
  const packOrigin = prov.origin;
  if (typeof packLicense !== 'string' || !['MIT', 'not-applicable-local-derived', 'external-declared'].includes(packLicense)) {
    errors.push(`${label}:PACK_LICENSE_INVALID:${String(packLicense)}`);
  }
  if (packOrigin === 'gray-self-learning' || packOrigin === 'auto-learning-canonical') {
    if (packLicense !== 'not-applicable-local-derived') {
      errors.push(`${label}:LOCAL_DERIVED_PACK_LICENSE_MUST_NOT_BE_MIT:${String(packLicense)}`);
    }
  }
  if (packOrigin === 'migrated-evidence-v3.5') {
    if (packLicense !== 'MIT') errors.push(`${label}:MIGRATED_PACK_LICENSE_MUST_BE_MIT:${String(packLicense)}`);
  }
  if (packOrigin === 'community-external' && packLicense !== 'MIT') {
    errors.push(`${label}:COMMUNITY_EXTERNAL_PACK_LICENSE_MUST_BE_MIT:${String(packLicense)}`);
  }
  const entries = Array.isArray(pack.entries) ? pack.entries : [];
  let allLocalDerived = entries.length > 0;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!isRecord(e)) { allLocalDerived = false; continue; }
    const ep = e.provenance;
    if (!isRecord(ep)) { allLocalDerived = false; continue; }
    const originClass = ep.originClass;
    const license = ep.license;
    if (originClass === 'local-user-derived') {
      if (license !== 'not-applicable-local-derived') {
        errors.push(`${label}:ENTRY_${String(e.id ?? i)}_LOCAL_DERIVED_LICENSE_MUST_NOT_BE_MIT:${String(license)}`);
      }
    } else {
      allLocalDerived = false;
    }
    if (originClass === 'built-in-open-source') {
      if (license !== 'MIT' && license !== 'external-declared') {
        errors.push(`${label}:ENTRY_${String(e.id ?? i)}_BUILTIN_LICENSE_INVALID:${String(license)}`);
      }
    }
    if (originClass === 'community-external' && license !== 'MIT') {
      errors.push(`${label}:ENTRY_${String(e.id ?? i)}_COMMUNITY_LICENSE_MUST_BE_MIT:${String(license)}`);
    }
    if (ep.origin === 'imported-evidence-v3.5' && license !== 'MIT') {
      errors.push(`${label}:ENTRY_${String(e.id ?? i)}_MIGRATED_ORIGIN_LICENSE_MUST_BE_MIT`);
    }
    if (Object.prototype.hasOwnProperty.call(ep, 'dcoSignoffPresent') && typeof ep.dcoSignoffPresent !== 'boolean') {
      errors.push(`${label}:ENTRY_${String(e.id ?? i)}_DCO_SIGNOFF_PRESENT_NOT_BOOLEAN`);
    }
  }
  if (allLocalDerived && packLicense === 'MIT') {
    errors.push(`${label}:ALL_ENTRIES_LOCAL_DERIVED_PACK_LICENSE_MUST_NOT_BE_MIT`);
  }
}

function validateEntryPureJs(entry: unknown, pack: Record<string, unknown>, index: number, errors: string[]): void {
  const label = `entry[${index}]`;
  if (!isRecord(entry)) { errors.push(`${label}:not_object`); return; }
  const required = ['id', 'version', 'order', 'lang', 'kind', 'category', 'surfaces', 'match', 'tokenization', 'polarity', 'role', 'priority', 'budget', 'provenance'];
  const allowed = [...required, 'categoryBindings', 'charClassSpec', 'affixSpec', 'template', 'blockerSpec', 'policySpec'];
  checkExactKeys(entry, required, allowed, label, errors);
  if (typeof entry.id !== 'string' || !/^[a-z][a-zA-Z0-9._:-]{1,127}$/.test(entry.id)) errors.push(`${label}:invalid_id:${String(entry.id)}`);
  if (typeof entry.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(entry.version)) errors.push(`${label}:invalid_version`);
  if (!isSafeNonNegInt(entry.order)) errors.push(`${label}:invalid_order`);
  if (typeof entry.lang !== 'string' || !/^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$/.test(entry.lang)) errors.push(`${label}:invalid_lang`);
  if (typeof entry.kind !== 'string' || !['cue', 'surface-set', 'affix-rule', 'char-class', 'template', 'blocker-binding', 'policy-binding', 'observation-cue'].includes(entry.kind)) {
    errors.push(`${label}:invalid_kind:${String(entry.kind)}`);
  }
  if (typeof entry.category !== 'string' || !/^[a-z][a-zA-Z0-9._-]{0,63}$/.test(entry.category)) errors.push(`${label}:invalid_category`);
  if (!Array.isArray(entry.surfaces) || !entry.surfaces.every((s) => typeof s === 'string')) errors.push(`${label}:invalid_surfaces`);
  if (typeof entry.role !== 'string') errors.push(`${label}:invalid_role`);
  if (!isSafeNonNegInt(entry.priority)) errors.push(`${label}:invalid_priority`);
  if (!isRecord(entry.provenance)) errors.push(`${label}:missing_provenance`);
  else {
    const ep = entry.provenance;
    const epReq = ['origin', 'sourceRef', 'evidenceHashes', 'createdAtEpochMs', 'license', 'originClass'];
    const epAllowed = [...epReq, 'dcoSignoffPresent', 'licenseExpression'];
    checkExactKeys(ep, epReq, epAllowed, `${label}.provenance`, errors);
    if (typeof ep.license !== 'string' || !['MIT', 'not-applicable-local-derived', 'external-declared'].includes(ep.license)) errors.push(`${label}:invalid_license`);
    if (typeof ep.originClass !== 'string' || !['built-in-open-source', 'local-user-derived', 'community-external'].includes(ep.originClass)) errors.push(`${label}:invalid_originClass`);
    if (ep.originClass === 'local-user-derived' && ep.license !== 'not-applicable-local-derived') errors.push(`${label}:local_derived_license_must_not_be_mit`);
    if (ep.origin === 'imported-evidence-v3.5' && ep.license !== 'MIT') errors.push(`${label}:migrated_origin_license_must_be_mit`);
  }
  const packTier = pack.tier;
  const kind = entry.kind;
  if (packTier === 'canonical' && kind === 'observation-cue') errors.push(`${label}:canonical_pack_cannot_contain_observation_cue`);
  if (packTier === 'gray' && kind !== 'observation-cue') errors.push(`${label}:gray_pack_must_contain_only_observation_cue:${String(kind)}`);
  const surfaces = Array.isArray(entry.surfaces) ? entry.surfaces : [];
  if (kind === 'cue') {
    if (surfaces.length < 1 || surfaces.length > 64) errors.push(`${label}:cue_surfaces_length_out_of_range`);
    if (typeof entry.category === 'string' && !CATEGORY_LOOKUP.has(entry.category)) errors.push(`${label}:cue_category_not_in_canonical_39:${entry.category}`);
    const meta = typeof entry.category === 'string' ? CATEGORY_META.get(entry.category) : undefined;
    if (meta) {
      if (entry.role !== meta.role) errors.push(`${label}:cue_role_mismatch:${String(entry.role)}!=${meta.role}`);
      if (entry.lang !== meta.lang) errors.push(`${label}:cue_lang_mismatch:${String(entry.lang)}!=${meta.lang}`);
    }
    const tok = isRecord(entry.tokenization) ? entry.tokenization : null;
    if (tok && tok.participatesInCjkPrefix === true) {
      const budget = isRecord(pack.budget) ? pack.budget : null;
      const maxCp = budget && typeof budget.maxCjkSegmentationCodePoints === 'number' ? budget.maxCjkSegmentationCodePoints : 0;
      for (const s of surfaces) {
        if (typeof s === 'string' && Array.from(s).length > maxCp) {
          errors.push(`${label}:cjk_prefix_surface_exceeds_pack_budget:${s}`);
        }
      }
    }
  } else if (kind === 'surface-set') {
    if (surfaces.length < 1 || surfaces.length > 256) errors.push(`${label}:surface_set_surfaces_length_out_of_range`);
  } else if (kind === 'affix-rule') {
    const spec = entry.affixSpec;
    if (!isRecord(spec)) errors.push(`${label}:missing_affixSpec`);
    else {
      if (!Array.isArray(spec.forms) || spec.forms.length < 1 || spec.forms.length > 16) errors.push(`${label}:affix_forms_length`);
      if (!Array.isArray(spec.stemTransforms) || !spec.stemTransforms.every((x) => ['strip-form', 'append-e', 'undouble-final'].includes(String(x)))) {
        errors.push(`${label}:affix_stemTransforms_invalid`);
      } else if (new Set(spec.stemTransforms).size !== spec.stemTransforms.length) errors.push(`${label}:affix_stemTransforms_not_unique`);
      if (!Array.isArray(spec.targetCategories)) errors.push(`${label}:affix_targetCategories_invalid`);
      if (typeof spec.minFoldedLength !== 'number' || !Number.isInteger(spec.minFoldedLength) || spec.minFoldedLength < 1 || spec.minFoldedLength > 32) {
        errors.push(`${label}:affix_minFoldedLength_invalid`);
      }
    }
  } else if (kind === 'char-class') {
    const spec = entry.charClassSpec;
    if (!isRecord(spec)) errors.push(`${label}:missing_charClassSpec`);
    else {
      const ranges = spec.ranges;
      if (!Array.isArray(ranges) || ranges.length === 0 || ranges.length > 8192) errors.push(`${label}:charClass_ranges_length`);
      else {
        let prevStart = -1;
        for (let i = 0; i < ranges.length; i += 1) {
          const pair = ranges[i];
          if (!Array.isArray(pair) || pair.length !== 2) { errors.push(`${label}:charClass_range_invalid_shape`); continue; }
          const [a, b] = pair as [unknown, unknown];
          if (typeof a !== 'number' || typeof b !== 'number' || !Number.isInteger(a) || !Number.isInteger(b)
            || a < 0 || b > 0x10ffff || a > b) {
            errors.push(`${label}:charClass_range_invalid:${String(a)}-${String(b)}`);
          } else {
            if (a < prevStart) errors.push(`${label}:charClass_ranges_not_sorted`);
            prevStart = a;
          }
        }
      }
      if (spec.unicodeProperties !== undefined) {
        if (!Array.isArray(spec.unicodeProperties) || spec.unicodeProperties.length > 8) errors.push(`${label}:charClass_unicodeProperties_invalid`);
        else if (new Set(spec.unicodeProperties.map(String)).size !== spec.unicodeProperties.length) errors.push(`${label}:charClass_unicodeProperties_not_unique`);
      }
    }
  } else if (kind === 'template') {
    const tpl = entry.template;
    if (!isRecord(tpl)) errors.push(`${label}:missing_template`);
    else {
      if (typeof tpl.patternId !== 'string' || !/^[a-z][a-zA-Z0-9._:-]{1,127}$/.test(tpl.patternId)) errors.push(`${label}:template_patternId_invalid`);
      if (!['assertion', 'skill'].includes(String(tpl.profile))) errors.push(`${label}:template_profile_invalid`);
      if (tpl.outcome !== 'direct') errors.push(`${label}:template_outcome_must_be_direct`);
      if (typeof tpl.ruleCode !== 'string' || !POSITIVE_RULE_LOOKUP.has(tpl.ruleCode)) errors.push(`${label}:template_ruleCode_not_in_canonical_5:${String(tpl.ruleCode)}`);
      if (!isRecord(tpl.pattern)) errors.push(`${label}:template_missing_pattern`);
      else if (tpl.pattern.op === 'ref-category' || tpl.pattern.op === 'ref-category-list' || tpl.pattern.op === 'ref-char-class' || tpl.pattern.op === 'ref-set' || tpl.pattern.op === 'ref-template') {
        errors.push(`${label}:template_pattern_root_must_be_boolean_expr`);
      }
    }
  } else if (kind === 'blocker-binding') {
    const bs = entry.blockerSpec;
    if (!isRecord(bs)) errors.push(`${label}:missing_blockerSpec`);
    else {
      if (typeof bs.code !== 'string' || !BLOCKER_LOOKUP.has(bs.code)) errors.push(`${label}:blocker_code_not_in_canonical_45:${String(bs.code)}`);
      if (bs.altCodes !== undefined) {
        if (!Array.isArray(bs.altCodes)) errors.push(`${label}:blocker_altCodes_not_array`);
        else {
          for (const c of bs.altCodes) if (typeof c !== 'string' || !BLOCKER_LOOKUP.has(c)) errors.push(`${label}:blocker_altCode_not_in_canonical_45:${String(c)}`);
          if (new Set(bs.altCodes.map(String)).size !== bs.altCodes.length) errors.push(`${label}:blocker_altCodes_not_unique`);
        }
      }
      if (!['valuePre', 'formatting', 'extraUnanchoredPre', 'sentenceMain', 'structuralState', 'candidateClause'].includes(String(bs.phase))) {
        errors.push(`${label}:blocker_phase_invalid:${String(bs.phase)}`);
      }
      if (!isRecord(bs.condition) || bs.condition.op !== 'builtin-predicate') errors.push(`${label}:blocker_condition_root_must_be_builtin_predicate`);
    }
  } else if (kind === 'policy-binding') {
    const ps = entry.policySpec;
    if (!isRecord(ps)) errors.push(`${label}:missing_policySpec`);
    else {
      if (ps.blockerPriority !== undefined) {
        if (!Array.isArray(ps.blockerPriority) || ps.blockerPriority.length !== CANONICAL_BLOCKER_COUNT
          || new Set(ps.blockerPriority.map(String)).size !== CANONICAL_BLOCKER_COUNT
          || !ps.blockerPriority.every((c) => typeof c === 'string' && BLOCKER_LOOKUP.has(c))) {
          errors.push(`${label}:policy_blockerPriority_must_be_exact_canonical_45`);
        }
      }
      if (ps.legacyRuleByBlocker !== undefined) {
        if (!isRecord(ps.legacyRuleByBlocker)) errors.push(`${label}:policy_legacyRuleByBlocker_not_object`);
        else {
          const keys = Object.keys(ps.legacyRuleByBlocker);
          if (keys.length !== CANONICAL_BLOCKER_COUNT || !CANONICAL_BLOCKER_CODES.every((c) => Object.prototype.hasOwnProperty.call(ps.legacyRuleByBlocker, c))) {
            errors.push(`${label}:policy_legacyRuleByBlocker_must_cover_canonical_45`);
          }
        }
      }
      if (ps.numericParams !== undefined) {
        if (!isRecord(ps.numericParams)) errors.push(`${label}:policy_numericParams_not_object`);
        else {
          for (const [k, v] of Object.entries(ps.numericParams)) {
            if (typeof v !== 'number' || !Number.isSafeInteger(v)) errors.push(`${label}:policy_numericParam_not_int:${k}`);
            const hard = (HARD_LIMITS as unknown as Record<string, number>)[k];
            if (typeof hard === 'number' && typeof v === 'number' && v > hard) {
              errors.push(`${label}:BUDGET_HARD_LIMIT_EXCEEDED:${k}`);
            }
          }
        }
      }
    }
  } else if (kind === 'observation-cue') {
    if (typeof entry.category !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(entry.category)) errors.push(`${label}:observation_category_invalid`);
    if (entry.role !== 'NONE') errors.push(`${label}:observation_role_must_be_NONE`);
    if (surfaces.length < 1 || surfaces.length > 64) errors.push(`${label}:observation_surfaces_length`);
    const match = isRecord(entry.match) ? entry.match : null;
    if (!match || match.joinerPolicy !== 'none') errors.push(`${label}:observation_joinerPolicy_must_be_none`);
    const tok = isRecord(entry.tokenization) ? entry.tokenization : null;
    if (!tok || tok.participatesInCjkPrefix !== false) errors.push(`${label}:observation_participatesInCjkPrefix_must_be_false`);
  }
}

function validatePackPureJs(pack: unknown, options: { budgetPolicy?: unknown } = {}): string[] {
  const errors: string[] = [];
  if (!isRecord(pack)) return ['PACK_NOT_OBJECT'];
  const label = `pack:${typeof pack.packId === 'string' ? pack.packId : '<unknown>'}`;
  const required = ['schemaVersion', 'packId', 'packVersion', 'tier', 'lang', 'script', 'extendsPacks', 'compatibility', 'budget', 'entries', 'provenance', 'contentHash'];
  const allowed = [...required, 'indexMode'];
  checkExactKeys(pack, required, allowed, label, errors);
  checkForbiddenLegacyFields(pack, label, errors);
  if (pack.schemaVersion !== 'mebular-unified-lexicon-v1') errors.push(`${label}:schemaVersion_invalid`);
  if (typeof pack.packId !== 'string' || !/^[a-z][a-z0-9.-]{1,63}$/.test(pack.packId)) errors.push(`${label}:packId_invalid`);
  if (typeof pack.packVersion !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(pack.packVersion)) errors.push(`${label}:packVersion_invalid`);
  if (pack.tier !== 'canonical' && pack.tier !== 'gray') errors.push(`${label}:tier_invalid:${String(pack.tier)}`);
  if (typeof pack.lang !== 'string' || !/^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$/.test(pack.lang)) errors.push(`${label}:lang_invalid`);
  if (!['Latin', 'Han', 'CJK-Mixed', 'Multi', 'und'].includes(String(pack.script))) errors.push(`${label}:script_invalid`);
  if (!Array.isArray(pack.extendsPacks)) errors.push(`${label}:extendsPacks_not_array`);
  else if (pack.extendsPacks.length > 0) errors.push(`${label}:EXTENDS_PACKS_NON_EMPTY_REJECTED`);
  if (pack.indexMode !== undefined && !['hash-arena', 'csr-trie'].includes(String(pack.indexMode))) errors.push(`${label}:indexMode_invalid`);
  const compat = pack.compatibility;
  if (!isRecord(compat)) errors.push(`${label}:compatibility_missing`);
  else {
    const cReq = ['grammarVersion', 'grammarHash', 'categoryMetaHash', 'categoryRegistryHash', 'parserSemanticsHash', 'opcodeSetVersion', 'rulePrefix', 'normalizationVersion', 'unicodeVersion', 'trustPolicyVersion'];
    checkExactKeys(compat, cReq, cReq, `${label}.compatibility`, errors);
    if (compat.grammarVersion !== 'evidence-grammar-v4') errors.push(`${label}:compatibility_grammarVersion_invalid`);
    if (compat.rulePrefix !== 'evidence-auth-v1:') errors.push(`${label}:compatibility_rulePrefix_invalid`);
    for (const k of ['grammarHash', 'categoryMetaHash', 'categoryRegistryHash', 'parserSemanticsHash']) {
      if (!isHex64(compat[k])) errors.push(`${label}:compatibility_${k}_invalid`);
    }
    if (!isNonEmptyString(compat.opcodeSetVersion)) errors.push(`${label}:compatibility_opcodeSetVersion_invalid`);
    if (!isNonEmptyString(compat.normalizationVersion)) errors.push(`${label}:compatibility_normalizationVersion_invalid`);
    if (typeof compat.unicodeVersion !== 'string' || !/^\d+\.\d+(\.\d+)?$/.test(compat.unicodeVersion)) errors.push(`${label}:compatibility_unicodeVersion_invalid`);
    if (!isNonEmptyString(compat.trustPolicyVersion)) errors.push(`${label}:compatibility_trustPolicyVersion_invalid`);
  }
  const budget = pack.budget;
  if (!isRecord(budget)) errors.push(`${label}:budget_missing`);
  else {
    const bReq = ['maxEntries', 'maxTotalSurfaces', 'maxCanonicalBytes', 'maxCompiledIndexBytes', 'maxTrieNodes', 'maxSurfaceCodePoints', 'maxCjkSegmentationCodePoints', 'maxTemplateNodes', 'maxPatternLength'];
    checkExactKeys(budget, bReq, bReq, `${label}.budget`, errors);
    for (const k of bReq) {
      if (!isSafeNonNegInt(budget[k])) errors.push(`${label}:budget_${k}_invalid`);
    }
    const policy = isRecord(options.budgetPolicy) ? options.budgetPolicy : DEFAULT_BUDGET_POLICY;
    const tierLimits = pack.tier === 'gray' ? policy.grayPackLimits : policy.canonicalPackLimits;
    if (isRecord(tierLimits)) {
      for (const k of bReq) {
        const limit = tierLimits[k];
        const value = budget[k];
        if (typeof limit === 'number' && typeof value === 'number' && value > limit) {
          errors.push(`${label}:PACK_BUDGET_EXCEEDS_POLICY_LIMIT:${k}:${value}>${limit}`);
        }
      }
    }
  }
  const prov = pack.provenance;
  if (!isRecord(prov)) errors.push(`${label}:provenance_missing`);
  else {
    const pReq = ['origin', 'sourceRef', 'builtAtEpochMs', 'parentContentHash', 'proposalHash', 'license'];
    const pAllowed = [...pReq, 'licenseExpression'];
    checkExactKeys(prov, pReq, pAllowed, `${label}.provenance`, errors);
    if (typeof prov.origin !== 'string' || !['migrated-evidence-v3.5', 'auto-learning-canonical', 'gray-self-learning', 'community-external', 'seed-composition'].includes(prov.origin)) {
      errors.push(`${label}:provenance_origin_invalid`);
    }
    if (!isNonEmptyString(prov.sourceRef)) errors.push(`${label}:provenance_sourceRef_invalid`);
    if (!isSafeNonNegInt(prov.builtAtEpochMs)) errors.push(`${label}:provenance_builtAtEpochMs_invalid`);
    if (prov.parentContentHash !== null && !isHex64(prov.parentContentHash)) errors.push(`${label}:provenance_parentContentHash_invalid`);
    if (prov.proposalHash !== null && !isHex64(prov.proposalHash)) errors.push(`${label}:provenance_proposalHash_invalid`);
    if (typeof prov.license !== 'string' || !['MIT', 'not-applicable-local-derived', 'external-declared'].includes(prov.license)) errors.push(`${label}:provenance_license_invalid`);
  }
  if (!Array.isArray(pack.entries)) errors.push(`${label}:entries_not_array`);
  else {
    for (let i = 0; i < pack.entries.length; i += 1) validateEntryPureJs(pack.entries[i], pack, i, errors);
    const ids = new Set<string>();
    for (const e of pack.entries) {
      if (isRecord(e) && typeof e.id === 'string') {
        if (ids.has(e.id)) errors.push(`${label}:DUPLICATE_ENTRY_ID:${e.id}`);
        ids.add(e.id);
      }
    }
  }
  if (!isHex64(pack.contentHash)) errors.push(`${label}:contentHash_invalid`);
  else {
    try {
      const recomputed = computePackContentHash(pack as unknown as LexiconPack);
      if (recomputed !== pack.contentHash) errors.push(`${label}:PACK_HASH_MISMATCH:${String(pack.packId)}`);
    } catch (error) {
      errors.push(`${label}:PACK_HASH_RECOMPUTE_FAILED:${String((error as Error)?.message ?? error)}`);
    }
  }
  checkLicenseHonestyPack(pack, label, errors);
  return errors;
}

export interface ValidatePackOptions {
  readonly ajv?: boolean;
  readonly budgetPolicy?: unknown;
}

export function validatePack(pack: unknown, options: ValidatePackOptions = {}): ValidationResult {
  const errors: string[] = [];
  if (options.ajv !== false) errors.push(...validateWithAjv('pack', pack));
  errors.push(...validatePackPureJs(pack, { budgetPolicy: options.budgetPolicy }));
  return resultOf(errors);
}

export type ValidationResultArray = ValidationResult & readonly string[];

function resultArrayOf(errors: string[]): ValidationResultArray {
  const unique = [...new Set(errors)];
  const arr = unique as unknown as string[] & Record<string, unknown>;
  arr.ok = unique.length === 0;
  arr.valid = unique.length === 0;
  arr.errors = arr;
  arr.failures = arr;
  return arr as unknown as ValidationResultArray;
}

export function validateBuiltinAstSignatures(input: LexiconPack | readonly LexiconPack[], options: { view?: unknown; signatureTable?: SignatureTable } = {}): ValidationResultArray {
  const packs: readonly LexiconPack[] = Array.isArray(input) ? input : [input as LexiconPack];
  const errors: string[] = [];
  const signatureTable = options.signatureTable ?? BUILTIN_SIGNATURE_TABLE;
  const entries: LexiconEntry[] = [];
  for (const pack of packs) {
    if (!pack || !Array.isArray(pack.entries)) continue;
    for (const e of pack.entries) entries.push(e);
  }
  for (const e of entries) {
    if (e.kind === 'template' || e.template) {
      if (!e.template || !isRecord(e.template.pattern)) errors.push(`${e.id}:template pattern missing`);
      else {
        for (const err of collectAstAdmissionErrors(e.template.pattern, 'positive-template', signatureTable)) {
          errors.push(`template:${e.id}:${err}`);
        }
      }
    }
    if (e.kind === 'blocker-binding' || e.blockerSpec) {
      if (!e.blockerSpec || !isRecord(e.blockerSpec.condition)) errors.push(`${e.id}:blockerSpec condition missing`);
      else {
        if (e.blockerSpec.condition.op !== 'builtin-predicate') errors.push(`${e.id}:blocker condition root must be builtin-predicate`);
        for (const err of collectAstAdmissionErrors(e.blockerSpec.condition, 'blocker', signatureTable)) {
          errors.push(`blocker:${e.id}:${err}`);
        }
      }
    }
  }
  for (const err of collectBlockerPhaseBindingErrors(entries, signatureTable)) errors.push(err);
  return resultArrayOf(errors);
}

function checkPolicySpecMergedConflicts(packs: readonly LexiconPack[], view: ReturnType<typeof buildLexiconView> | null, errors: string[]): void {
  const blockerPriorityValues: string[][] = [];
  const softSpecs: string[] = [];
  for (const pack of packs) {
    for (const e of pack.entries) {
      if (e.kind !== 'policy-binding' || !e.policySpec) continue;
      if (Array.isArray(e.policySpec.blockerPriority) && e.policySpec.blockerPriority.length > 0) {
        blockerPriorityValues.push([...e.policySpec.blockerPriority]);
      }
      if (Array.isArray(e.policySpec.softReasonSpecs) && e.policySpec.softReasonSpecs.length > 0) {
        softSpecs.push(canonicalJsonStrict(e.policySpec.softReasonSpecs));
      }
    }
  }
  if (blockerPriorityValues.length > 1) {
    const first = canonicalJsonStrict(blockerPriorityValues[0]);
    for (let i = 1; i < blockerPriorityValues.length; i += 1) {
      if (canonicalJsonStrict(blockerPriorityValues[i]) !== first) {
        errors.push('POLICY_ARRAY_CONFLICT:blockerPriority');
        break;
      }
    }
  }
  if (softSpecs.length > 1) {
    for (let i = 1; i < softSpecs.length; i += 1) {
      if (softSpecs[i] !== softSpecs[0]) { errors.push('POLICY_ARRAY_CONFLICT:softReasonSpecs'); break; }
    }
  }
  if (view) {
    for (const err of collectAstRefTargetErrorsForView(view)) errors.push(err);
    for (const err of collectPolicyRefAndScheduleErrors(view)) errors.push(err);
    for (const err of collectSoftReasonSpecsAdmissionErrors(view, BUILTIN_SIGNATURE_TABLE, canonicalCategoryExists)) errors.push(err);
  }
}

function collectAstRefTargetErrorsForView(view: ReturnType<typeof buildLexiconView>): string[] {
  const errors: string[] = [];
  for (const e of view.entriesById.values()) {
    if (e.template?.pattern) {
      errors.push(...collectAstRefTargetErrors(e.template.pattern, view, canonicalCategoryExists, `template:${e.id}`));
    }
    if (e.blockerSpec?.condition) {
      errors.push(...collectAstRefTargetErrors(e.blockerSpec.condition, view, canonicalCategoryExists, `blocker:${e.id}`));
    }
  }
  return errors;
}

export interface ValidatePackSetOptions {
  readonly ajv?: boolean;
  readonly budgetPolicy?: unknown;
  readonly grayObservationLanguages?: readonly string[];
}

export function validatePackSet(packs: unknown, options: ValidatePackSetOptions = {}): ValidationResult {
  const errors: string[] = [];
  if (!Array.isArray(packs) || packs.length === 0) return resultOf(['EMPTY_PACK_SET']);
  const useAjv = options.ajv !== false;
  const tiers = new Set<string>();
  for (const pack of packs) {
    if (!isRecord(pack) || (pack.tier !== 'canonical' && pack.tier !== 'gray')) {
      errors.push('MIXED_OR_INVALID_PACK_TIERS_IN_PACK_SET');
      continue;
    }
    tiers.add(pack.tier);
    if (useAjv) errors.push(...validateWithAjv('pack', pack));
    errors.push(...validatePackPureJs(pack, { budgetPolicy: options.budgetPolicy }));
    if (pack.extendsPacks !== undefined && Array.isArray(pack.extendsPacks) && pack.extendsPacks.length > 0) {
      errors.push(`EXTENDS_PACKS_NON_EMPTY_REJECTED:${String(pack.packId)}`);
    }
    if (pack.tier === 'canonical') {
      if (typeof pack.lang !== 'string' || !CANONICAL_ENABLED_LANGUAGES.includes(pack.lang)) {
        errors.push(`UNKNOWN_CANONICAL_LANGUAGE:${String(pack.lang)}`);
      }
    } else if (pack.tier === 'gray') {
      const grayLangs = options.grayObservationLanguages;
      if (grayLangs !== undefined && (typeof pack.lang !== 'string' || !grayLangs.includes(pack.lang))) {
        errors.push(`GRAY_LANGUAGE_NOT_IN_GRAY_OBSERVATION_LANGUAGES:${String(pack.lang)}`);
      }
    }
  }
  if (tiers.size !== 1) {
    errors.push('MIXED_OR_INVALID_PACK_TIERS_IN_PACK_SET');
    return resultOf(errors);
  }
  const tier = tiers.has('canonical') ? 'canonical' : 'gray';
  // Duplicate entry IDs across composed pack set.
  const seenIds = new Set<string>();
  for (const pack of packs as LexiconPack[]) {
    if (!pack || !Array.isArray(pack.entries)) continue;
    for (const e of pack.entries) {
      if (!e || typeof e.id !== 'string') continue;
      if (seenIds.has(e.id)) errors.push(`DUPLICATE_ENTRY_ID:${e.id}`);
      seenIds.add(e.id);
    }
  }
  if (errors.length > 0) {
    // Still attempt AST checks below when shape is usable; avoid throwing from view build.
  }
  let view: ReturnType<typeof buildLexiconView> | null = null;
  try {
    view = buildLexiconView(packs as LexiconPack[], { tierMode: tier });
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    errors.push(message);
  }
  if (view) {
    checkPolicySpecMergedConflicts(packs as LexiconPack[], view, errors);
  }
  const astResult = validateBuiltinAstSignatures(packs as LexiconPack[]);
  errors.push(...astResult.errors);
  return resultOf(errors);
}

export function validateRegistry(registry: unknown, options: { ajv?: boolean } = {}): ValidationResult {
  const errors: string[] = [];
  if (options.ajv !== false) errors.push(...validateWithAjv('registry', registry));
  if (!isRecord(registry)) return resultOf([...errors, 'REGISTRY_NOT_OBJECT']);
  const req = ['schemaVersion', 'registryVersion', 'activeCanonical', 'activeGray', 'canonicalEnabledLanguages', 'grayObservationLanguages', 'fallbackCanonicalCompositionHash', 'budgetPolicyHash', 'parserSemanticsHash', 'mergeSemanticsVersion'];
  checkExactKeys(registry, req, req, 'registry', errors);
  checkForbiddenLegacyFields(registry, 'registry', errors);
  if (registry.schemaVersion !== 'mebular-unified-lexicon-registry-v1') errors.push('REGISTRY_SCHEMA_VERSION_INVALID');
  if (typeof registry.registryVersion !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(registry.registryVersion)) errors.push('REGISTRY_VERSION_INVALID');
  const canonicalLangs = registry.canonicalEnabledLanguages;
  if (!Array.isArray(canonicalLangs) || canonicalLangs.length !== 3
    || !CANONICAL_ENABLED_LANGUAGES.every((l, i) => canonicalLangs[i] === l)) {
    errors.push('REGISTRY_CANONICAL_ENABLED_LANGUAGES_MUST_BE_CONST_UND_EN_ZH');
  }
  if (!Array.isArray(registry.activeCanonical) || registry.activeCanonical.length === 0 || registry.activeCanonical.length > 32) {
    errors.push('REGISTRY_ACTIVE_CANONICAL_INVALID_LENGTH');
  } else {
    for (let i = 0; i < registry.activeCanonical.length; i += 1) {
      const rec = registry.activeCanonical[i];
      if (!isRecord(rec)) { errors.push(`REGISTRY_ACTIVE_CANONICAL_${i}_NOT_OBJECT`); continue; }
      checkExactKeys(rec, ['lang', 'packId', 'packVersion', 'contentHash'], ['lang', 'packId', 'packVersion', 'contentHash'], `registry.activeCanonical[${i}]`, errors);
      if (typeof rec.lang !== 'string' || !CANONICAL_ENABLED_LANGUAGES.includes(rec.lang)) {
        errors.push(`REGISTRY_ACTIVE_CANONICAL_UNKNOWN_LANGUAGE:${String(rec.lang)}`);
      }
      if (typeof rec.packId !== 'string' || rec.packId.length === 0) errors.push(`REGISTRY_ACTIVE_CANONICAL_${i}_PACK_ID_INVALID`);
      if (typeof rec.packVersion !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(rec.packVersion)) errors.push(`REGISTRY_ACTIVE_CANONICAL_${i}_VERSION_INVALID`);
      if (!isHex64(rec.contentHash)) errors.push(`REGISTRY_ACTIVE_CANONICAL_${i}_HASH_INVALID`);
    }
  }
  if (!Array.isArray(registry.activeGray) || registry.activeGray.length > 224) {
    errors.push('REGISTRY_ACTIVE_GRAY_INVALID');
  } else {
    for (let i = 0; i < registry.activeGray.length; i += 1) {
      const rec = registry.activeGray[i];
      if (!isRecord(rec)) { errors.push(`REGISTRY_ACTIVE_GRAY_${i}_NOT_OBJECT`); continue; }
      const grayReq = ['lang', 'packId', 'packVersion', 'contentHash', 'createdAtEpochMs', 'expiresAtEpochMs'];
      checkExactKeys(rec, grayReq, grayReq, `registry.activeGray[${i}]`, errors);
      if (typeof rec.lang !== 'string' || !/^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$/.test(rec.lang)) errors.push(`REGISTRY_ACTIVE_GRAY_${i}_LANG_INVALID`);
      if (typeof rec.packId !== 'string' || rec.packId.length === 0) errors.push(`REGISTRY_ACTIVE_GRAY_${i}_PACK_ID_INVALID`);
      if (typeof rec.packVersion !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(rec.packVersion)) errors.push(`REGISTRY_ACTIVE_GRAY_${i}_VERSION_INVALID`);
      if (!isHex64(rec.contentHash)) errors.push(`REGISTRY_ACTIVE_GRAY_${i}_HASH_INVALID`);
      if (!isSafeNonNegInt(rec.createdAtEpochMs) || rec.createdAtEpochMs < 1) errors.push(`REGISTRY_ACTIVE_GRAY_${i}_CREATED_INVALID`);
      if (!isSafeNonNegInt(rec.expiresAtEpochMs) || rec.expiresAtEpochMs < 1) errors.push(`REGISTRY_ACTIVE_GRAY_${i}_EXPIRES_INVALID`);
    }
  }
  if (!Array.isArray(registry.grayObservationLanguages) || registry.grayObservationLanguages.length > 224) {
    errors.push('REGISTRY_GRAY_OBSERVATION_LANGUAGES_INVALID');
  } else {
    if (new Set(registry.grayObservationLanguages).size !== registry.grayObservationLanguages.length) {
      errors.push('REGISTRY_GRAY_OBSERVATION_LANGUAGES_NOT_UNIQUE');
    }
    for (const lang of registry.grayObservationLanguages) {
      if (typeof lang !== 'string' || !/^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$/.test(lang)) {
        errors.push(`REGISTRY_GRAY_OBSERVATION_LANGUAGE_UNKNOWN:${String(lang)}`);
      }
    }
  }
  for (const k of ['fallbackCanonicalCompositionHash', 'budgetPolicyHash', 'parserSemanticsHash']) {
    if (!isHex64(registry[k])) errors.push(`REGISTRY_${k}_INVALID`);
  }
  if (!isNonEmptyString(registry.mergeSemanticsVersion) || registry.mergeSemanticsVersion.length > 80) errors.push('REGISTRY_MERGE_SEMANTICS_VERSION_INVALID');
  if (registry.mergeSemanticsVersion !== MERGE_SEMANTICS_VERSION) errors.push(`REGISTRY_MERGE_SEMANTICS_VERSION_MISMATCH:${String(registry.mergeSemanticsVersion)}`);
  return resultOf(errors);
}

export function validateBudgetPolicy(policy: unknown, options: { ajv?: boolean } = {}): ValidationResult {
  const errors: string[] = [];
  if (options.ajv !== false) errors.push(...validateWithAjv('budgetPolicy', policy));
  if (!isRecord(policy)) return resultOf([...errors, 'BUDGET_POLICY_NOT_OBJECT']);
  checkForbiddenLegacyFields(policy, 'budgetPolicy', errors);
  if (policy.schemaVersion !== 'unified-lexicon-budget-policy-v1') errors.push('BUDGET_POLICY_SCHEMA_VERSION_INVALID');
  if (policy.maxCanonicalPacksRegistered !== 32) errors.push('BUDGET_POLICY_MAX_CANONICAL_PACKS_INVALID');
  if (policy.maxGrayPacksRegistered !== 224) errors.push('BUDGET_POLICY_MAX_GRAY_PACKS_INVALID');
  const gib = policy.globalIndexBudget;
  if (!isRecord(gib)) errors.push('BUDGET_POLICY_GLOBAL_INDEX_BUDGET_MISSING');
  else {
    const keys = ['maxCanonicalActiveCompiledBytes', 'maxCanonicalStandbyCompiledBytes', 'maxGrayResidentCompiledBytes', 'maxStringArenaBytes', 'lruEvictionBatchBytes'];
    checkExactKeys(gib, keys, keys, 'budgetPolicy.globalIndexBudget', errors);
    let sum = 0;
    for (const k of keys.slice(0, 4)) {
      const v = gib[k];
      if (!isSafeNonNegInt(v)) errors.push(`BUDGET_POLICY_GLOBAL_${k}_INVALID`);
      else sum += v;
    }
    if (sum > LEXICON_TOTAL_ARRAY_BUFFER_BYTES) errors.push(`BUDGET_POLICY_TOTAL_RESIDENT_BUDGET_EXCEEDS_32MIB:${sum}`);
    if (gib.maxCanonicalActiveCompiledBytes !== 8388608 || gib.maxCanonicalStandbyCompiledBytes !== 8388608
      || gib.maxGrayResidentCompiledBytes !== 12582912 || gib.maxStringArenaBytes !== 4194304) {
      errors.push('BUDGET_POLICY_GLOBAL_INDEX_BUDGET_MUST_MATCH_32MIB_SPLIT');
    }
    if (!isSafeNonNegInt(gib.lruEvictionBatchBytes) || (gib.lruEvictionBatchBytes as number) <= 0) errors.push('BUDGET_POLICY_LRU_BATCH_INVALID');
  }
  const caps = policy.scanAndParseCaps;
  if (!isRecord(caps)) errors.push('BUDGET_POLICY_SCAN_AND_PARSE_CAPS_MISSING');
  else {
    if (caps.parserMemoMode !== 'none') errors.push('BUDGET_POLICY_PARSER_MEMO_MODE_MUST_BE_NONE');
    if (caps.maxDecisionSharedSteps !== 8000000) errors.push('BUDGET_POLICY_MAX_DECISION_SHARED_STEPS_INVALID');
    const hardPairs: Array<[string, number]> = [
      ['maxInputCodeUnits', HARD_LIMITS.maxInputCodeUnits], ['windowCodeUnits', HARD_LIMITS.windowCodeUnits],
      ['maxTokens', HARD_LIMITS.maxTokens], ['maxClauses', HARD_LIMITS.maxClauses],
      ['maxNesting', HARD_LIMITS.maxNesting], ['maxBlockers', HARD_LIMITS.maxBlockers],
      ['maxSentenceScan', HARD_LIMITS.maxSentenceScan], ['maxAstDepth', HARD_LIMITS.maxAstDepth],
      ['maxAstNodesPerTemplate', HARD_LIMITS.maxAstNodesPerTemplate],
      ['maxJoinerRunInvisible', HARD_LIMITS.maxInvJoinerRun], ['maxJoinerRunAll', HARD_LIMITS.maxAllJoinerRun],
      ['maxJoinerWindowChars', HARD_LIMITS.joinerWindowTokens], ['maxJoinerWindowCount', HARD_LIMITS.maxWindowJoinerCount],
      ['maxInvisiblePerGroup', HARD_LIMITS.maxInvisiblePerInput],
    ];
    for (const [key, hard] of hardPairs) {
      const v = caps[key];
      if (!isSafeNonNegInt(v) || (v as number) > hard) errors.push(`BUDGET_POLICY_SCAN_CAP_EXCEEDS_HARD_LIMIT:${key}`);
    }
  }
  const ap = policy.autoPromotePolicy;
  if (!isRecord(ap)) errors.push('BUDGET_POLICY_AUTO_PROMOTE_POLICY_MISSING');
  else {
    if (typeof ap.canonicalEquivalentAutoPromote !== 'boolean') errors.push('BUDGET_POLICY_CANONICAL_EQUIVALENT_AUTO_PROMOTE_NOT_BOOL');
    if (typeof ap.canonicalTighteningAutoPromote !== 'boolean') errors.push('BUDGET_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_NOT_BOOL');
    if (ap.canonicalRelaxationAutoPromote !== false) errors.push('BUDGET_POLICY_CANONICAL_RELAXATION_AUTO_PROMOTE_MUST_BE_FALSE');
    if (typeof ap.grayObservationAutoPromote !== 'boolean') errors.push('BUDGET_POLICY_GRAY_OBSERVATION_AUTO_PROMOTE_NOT_BOOL');
    if (ap.humanApprovalRequired !== false) errors.push('BUDGET_POLICY_HUMAN_APPROVAL_REQUIRED_MUST_BE_FALSE');
    if (ap.externalSigningServiceRequired !== false) errors.push('BUDGET_POLICY_EXTERNAL_SIGNING_SERVICE_REQUIRED_MUST_BE_FALSE');
    if (ap.machineIntegrityCredentialRequired !== true) errors.push('BUDGET_POLICY_MACHINE_INTEGRITY_CREDENTIAL_REQUIRED_MUST_BE_TRUE');
    if (ap.grayWritesMemoryEntities !== false) errors.push('BUDGET_POLICY_GRAY_WRITES_MEMORY_ENTITIES_MUST_BE_FALSE');
  }
  const ps = policy.proposalStoreLimits;
  if (!isRecord(ps)) errors.push('BUDGET_POLICY_PROPOSAL_STORE_LIMITS_MISSING');
  else {
    const boundedInt = (key: string, min: number, max: number): void => {
      const v = ps[key];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
        errors.push(`BUDGET_POLICY_PROPOSAL_STORE_LIMIT_INVALID:${key}`);
      }
    };
    boundedInt('maxDiskBytesCompressed', 1, 16 * 1024 * 1024);
    boundedInt('maxUncompressedSegmentBytes', 1, 1024 * 1024);
    boundedInt('maxItems', 1, 4096);
    boundedInt('maxPerDedupKeyItems', 1, 1);
    boundedInt('maxAdmissionsPerDay', 1, 512);
    boundedInt('maxEvidenceRefsPerProposal', 1, 32);
    boundedInt('maxLiveUncompressedBytes', 1, 32 * 1024 * 1024);
    boundedInt('gunzipChunkHighWaterMarkBytes', 1024, 16384);
    boundedInt('maxProposalSurfaceCodePoints', 1, 16);
    boundedInt('defaultTtlMs', 1, 1209600000);
    boundedInt('maxTtlMs', 1, 2592000000);
    if (typeof ps.defaultTtlMs === 'number' && typeof ps.maxTtlMs === 'number' && ps.defaultTtlMs > ps.maxTtlMs) {
      errors.push('BUDGET_POLICY_PROPOSAL_STORE_DEFAULT_TTL_EXCEEDS_MAX');
    }
    if (ps.requireCanonicalRedactionUnchanged !== true) errors.push('BUDGET_POLICY_REQUIRE_CANONICAL_REDACTION_UNCHANGED_INVALID');
    if (ps.allowMultiWordLearnedSurfaces !== false) errors.push('BUDGET_POLICY_ALLOW_MULTI_WORD_LEARNED_SURFACES_INVALID');
    if (ps.requireMachineIntegrityCredentialOnNonBuiltin !== true) errors.push('BUDGET_POLICY_REQUIRE_MACHINE_INTEGRITY_CREDENTIAL_ON_NON_BUILTIN_INVALID');
  }
  return resultOf(errors);
}

export function validateRolloutPolicy(policy: unknown, options: { ajv?: boolean } = {}): ValidationResult {
  const errors: string[] = [];
  if (options.ajv !== false) errors.push(...validateWithAjv('rolloutPolicy', policy));
  if (!isRecord(policy)) return resultOf([...errors, 'ROLLOUT_POLICY_NOT_OBJECT']);
  checkForbiddenLegacyFields(policy, 'rolloutPolicy', errors);
  if (policy.schemaVersion !== 'unified-lexicon-rollout-policy-v1') errors.push('ROLLOUT_POLICY_SCHEMA_VERSION_INVALID');
  if (typeof policy.policyVersion !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(policy.policyVersion)) errors.push('ROLLOUT_POLICY_VERSION_INVALID');
  if (policy.humanApprovalRequired !== false) errors.push('ROLLOUT_POLICY_HUMAN_APPROVAL_REQUIRED_MUST_BE_FALSE');
  if (policy.externalSigningServiceRequired !== false) errors.push('ROLLOUT_POLICY_EXTERNAL_SIGNING_SERVICE_REQUIRED_MUST_BE_FALSE');
  if (policy.machineIntegrityCredentialRequired !== true) errors.push('ROLLOUT_POLICY_MACHINE_INTEGRITY_CREDENTIAL_REQUIRED_MUST_BE_TRUE');
  const shadow = policy.shadow;
  if (!isRecord(shadow)) errors.push('ROLLOUT_POLICY_SHADOW_MISSING');
  else {
    if (shadow.pairedSameInput !== true) errors.push('ROLLOUT_POLICY_SHADOW_PAIRED_SAME_INPUT_MUST_BE_TRUE');
    if (shadow.minEligibleDecisions !== 2000 || shadow.minValuePresentDecisions !== 500
      || shadow.maxWallMsBeforeExpire !== 86400000 || shadow.maxShadowCpuMsPerDecision !== 3
      || shadow.shadowQueueCapacity !== 64) errors.push('ROLLOUT_POLICY_SHADOW_PARAMS_INVALID');
  }
  if (!Array.isArray(policy.canarySteps) || policy.canarySteps.length < 3 || policy.canarySteps.length > 4) {
    errors.push('ROLLOUT_POLICY_CANARY_STEPS_INVALID');
  } else {
    const expectedPermille = [10, 100, 500];
    for (let i = 0; i < expectedPermille.length; i += 1) {
      const step = policy.canarySteps[i];
      if (!isRecord(step) || step.permille !== expectedPermille[i]) errors.push(`ROLLOUT_POLICY_CANARY_STEP_${i}_INVALID`);
    }
  }
  const pf = policy.pairedFriction;
  if (!isRecord(pf)) errors.push('ROLLOUT_POLICY_PAIRED_FRICTION_MISSING');
  else {
    if (pf.requireSameInputPairedComparison !== true) errors.push('ROLLOUT_POLICY_PAIRED_FRICTION_SAME_INPUT_MUST_BE_TRUE');
    if (pf.maxCohortDirectToNonDirectPermille !== 20 || pf.minCohortBaselineDirectSamples !== 200
      || pf.maxCumulativeDriftFromSeedPermille !== 50 || pf.maxCumulativeTighteningStepsFromSeed !== 32
      || pf.maxTrackedCohorts !== 128) errors.push('ROLLOUT_POLICY_PAIRED_FRICTION_PARAMS_INVALID');
  }
  const art = policy.autoRollbackTriggers;
  if (!isRecord(art)) errors.push('ROLLOUT_POLICY_AUTO_ROLLBACK_TRIGGERS_MISSING');
  else {
    if (art.maxLexiconArrayBufferBytesTotal !== 33554432) errors.push('ROLLOUT_POLICY_MAX_ARRAY_BUFFER_BYTES_TOTAL_MUST_BE_33554432');
    if (art.anyUpwardOutcomeLatticeMoveImmediate !== true || art.anyCanonicalInvariantBreachImmediate !== true
      || art.rollbackToLastVerifiedStableAnchorNotPrevStep !== true || art.directToSeedWhenCumulativeDriftExceeded !== true) {
      errors.push('ROLLOUT_POLICY_AUTO_ROLLBACK_IMMEDIATE_TRIGGERS_INVALID');
    }
  }
  const cb = policy.circuitBreaker;
  if (isRecord(cb)) {
    if (cb.openAfterRollbacksInWindow !== 3 || cb.rollingWindowMs !== 86400000 || cb.initialOpenMs !== 86400000
      || cb.maxOpenMs !== 604800000 || cb.backoffMultiplier !== 2 || cb.halfOpenMaxProbes !== 1
      || cb.healthyPeriodToResetMs !== 604800000) errors.push('ROLLOUT_POLICY_CIRCUIT_BREAKER_PARAMS_INVALID');
  }
  const cq = policy.cooldownQuarantine;
  if (isRecord(cq)) {
    if (cq.rejectedDeltaCooldownMs !== 86400000 || cq.rolledBackDeltaQuarantineMs !== 604800000
      || cq.maxQuarantineFingerprints !== 8192) errors.push('ROLLOUT_POLICY_COOLDOWN_QUARANTINE_PARAMS_INVALID');
  }
  return resultOf(errors);
}

export function validateMachineIntegrityCredential(credential: unknown, options: { ajv?: boolean; ajvCredentialValidate?: (value: unknown) => boolean } = {}): ValidationResult {
  const errors: string[] = [];
  // Built-in Ajv validation is unconditional and cannot be bypassed by an external stub.
  errors.push(...validateWithAjv('machineIntegrityCredential', credential));
  if (typeof options.ajvCredentialValidate === 'function') {
    let externalValid = false;
    try { externalValid = options.ajvCredentialValidate(credential) === true; } catch { externalValid = false; }
    if (!externalValid) errors.push('SCHEMA_INVALID:EXTERNAL_AJV_VALIDATOR_REJECTED');
  }
  if (!isRecord(credential)) return resultOf([...errors, 'SCHEMA_INVALID:credential_not_object']);
  const req = ['alg', 'keyId', 'hmacSha256Hex', 'boundTupleHash', 'issuedAtEpochMs'];
  checkExactKeys(credential, req, req, 'machineIntegrityCredential', errors);
  if (credential.alg !== MACHINE_INTEGRITY_ALG) errors.push('SCHEMA_INVALID:alg_const');
  if (typeof credential.keyId !== 'string' || !/^[0-9a-f]{16,64}$/.test(credential.keyId)) errors.push('SCHEMA_INVALID:keyId_pattern');
  if (!isHex64(credential.hmacSha256Hex)) errors.push('SCHEMA_INVALID:hmacSha256Hex_pattern');
  if (!isHex64(credential.boundTupleHash)) errors.push('SCHEMA_INVALID:boundTupleHash_pattern');
  if (!isSafeNonNegInt(credential.issuedAtEpochMs)) errors.push('SCHEMA_INVALID:issuedAtEpochMs_integer');
  return resultOf(errors);
}

// O-6: DCO Signed-off-by must be present on EVERY commit (non-empty array .every, never .some).
export function computeDcoSignoffPresentInCommits(commitMessages: unknown): boolean {
  return Array.isArray(commitMessages)
    && commitMessages.length > 0
    && commitMessages.every((m) => typeof m === 'string' && DCO_SIGNOFF_LINE_RE.test(m));
}

export type ExternalPackBranchKind = 'external-pr' | 'community-external' | 'local-learning' | 'local-import' | 'local';

export interface ExternalPackReleasePolicyOptions {
  readonly branch?: ExternalPackBranchKind | string;
  readonly isExternal?: boolean;
  readonly commitMessages?: readonly unknown[];
  readonly ciDcoPresent?: boolean;
}

export function validateExternalPackReleasePolicy(
  packOrPacks: unknown,
  options: ExternalPackReleasePolicyOptions = {},
): ValidationResult {
  const errors: string[] = [];
  const packs: unknown[] = Array.isArray(packOrPacks) ? packOrPacks : [packOrPacks];
  const branchRaw = typeof options.branch === 'string' ? options.branch : '';
  const LOCAL_DCO_EXEMPT_BRANCHES = new Set(['local-learning', 'local-import', 'local']);
  const KNOWN_EXTERNAL_BRANCHES = new Set(['external-pr', 'community-external', 'external', 'github-pr']);
  const isLocalExplicit = LOCAL_DCO_EXEMPT_BRANCHES.has(branchRaw) && options.isExternal !== true;
  const isExternal = !isLocalExplicit;
  if (branchRaw.length > 0 && !isLocalExplicit && !KNOWN_EXTERNAL_BRANCHES.has(branchRaw)) {
    errors.push(`UNKNOWN_EXTERNAL_PACK_BRANCH_KIND:${branchRaw}`);
  }
  const ciDcoPresent = typeof options.ciDcoPresent === 'boolean'
    ? options.ciDcoPresent
    : computeDcoSignoffPresentInCommits(options.commitMessages);
  if (isExternal) {
    if (!ciDcoPresent) errors.push('CI_DCO_SIGNED_OFF_BY_STRING_MISSING');
  }
  for (const packUnknown of packs) {
    if (!isRecord(packUnknown)) { errors.push('EXTERNAL_PACK_NOT_OBJECT'); continue; }
    const pack = packUnknown;
    const packId = typeof pack.packId === 'string' ? pack.packId : '<unknown>';
    const prov = isRecord(pack.provenance) ? pack.provenance : null;
    if (!prov) { errors.push(`PACK_PROVENANCE_MISSING:${packId}`); continue; }
    if (Object.prototype.hasOwnProperty.call(prov, 'originClass')) errors.push(`PACK_PROVENANCE_ORIGIN_CLASS_FORBIDDEN:${packId}`);
    const packLicense = prov.license;
    const packOrigin = prov.origin;
    const entries = Array.isArray(pack.entries) ? pack.entries : [];
    // Pack/entry-level license honesty rules apply on both local and external branches.
    if (packOrigin === 'gray-self-learning' || packOrigin === 'auto-learning-canonical') {
      if (packLicense !== 'not-applicable-local-derived') {
        errors.push(`LOCAL_DERIVED_PACK_LICENSE_MUST_NOT_BE_MIT:${packId}:${String(packLicense)}`);
      }
    }
    if (packOrigin === 'migrated-evidence-v3.5' && packLicense !== 'MIT') {
      errors.push(`MIGRATED_PACK_LICENSE_MUST_BE_MIT:${packId}:${String(packLicense)}`);
    }
    if (packOrigin === 'community-external' && packLicense !== 'MIT') {
      errors.push(`COMMUNITY_EXTERNAL_PACK_LICENSE_MUST_BE_MIT:${packId}:${String(packLicense)}`);
    }
    let allEntriesLocalDerived = entries.length > 0;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (!isRecord(e)) { allEntriesLocalDerived = false; errors.push(`ENTRY_NOT_OBJECT:${packId}:${i}`); continue; }
      const ep = isRecord(e.provenance) ? e.provenance : null;
      if (!ep) { allEntriesLocalDerived = false; errors.push(`ENTRY_PROVENANCE_MISSING:${packId}:${i}`); continue; }
      const originClass = ep.originClass;
      const license = ep.license;
      if (originClass === 'local-user-derived') {
        if (license !== 'not-applicable-local-derived') {
          errors.push(`LOCAL_DERIVED_ENTRY_LICENSE_MUST_NOT_BE_MIT:${packId}:${String(e.id ?? i)}:${String(license)}`);
        }
      } else {
        allEntriesLocalDerived = false;
      }
      if (originClass === 'community-external' && license !== 'MIT') {
        errors.push(`COMMUNITY_EXTERNAL_ENTRY_LICENSE_MUST_BE_MIT:${packId}:${String(e.id ?? i)}`);
      }
      if (originClass === 'built-in-open-source' && license !== 'MIT') {
        errors.push(`BUILTIN_ENTRY_LICENSE_MUST_BE_MIT:${packId}:${String(e.id ?? i)}`);
      }
      if (ep.origin === 'imported-evidence-v3.5' && license !== 'MIT') {
        errors.push(`MIGRATED_ENTRY_LICENSE_MUST_BE_MIT:${packId}:${String(e.id ?? i)}`);
      }
      if (Object.prototype.hasOwnProperty.call(ep, 'dcoSignoffPresent')) {
        if (typeof ep.dcoSignoffPresent !== 'boolean') {
          errors.push(`DCO_SIGNOFF_PRESENT_NOT_BOOLEAN:${packId}:${String(e.id ?? i)}`);
        } else if (isExternal && ep.dcoSignoffPresent !== ciDcoPresent) {
          errors.push(`DCO_SIGNOFF_PRESENT_CI_MISMATCH:${packId}:${String(e.id ?? i)}:declared=${String(ep.dcoSignoffPresent)}:ci=${String(ciDcoPresent)}`);
        }
      }
    }
    if (allEntriesLocalDerived && packLicense === 'MIT') {
      errors.push(`ALL_ENTRIES_LOCAL_DERIVED_PACK_LICENSE_MUST_NOT_BE_MIT:${packId}`);
    }
    if (isExternal) {
      if (packLicense !== 'MIT') errors.push(`EXTERNAL_PACK_LICENSE_MUST_BE_MIT:${packId}:${String(packLicense)}`);
      if (entries.length === 0) errors.push(`EXTERNAL_PACK_ENTRIES_EMPTY:${packId}`);
      for (let i = 0; i < entries.length; i += 1) {
        const e = entries[i];
        if (!isRecord(e)) continue;
        const ep = isRecord(e.provenance) ? e.provenance : null;
        if (!ep) continue;
        if (ep.originClass === 'local-user-derived') errors.push(`EXTERNAL_BRANCH_REJECTS_LOCAL_DERIVED_ENTRY:${packId}:${String(e.id ?? i)}`);
        if (ep.license !== 'MIT') errors.push(`EXTERNAL_ENTRY_LICENSE_MUST_BE_MIT:${packId}:${String(e.id ?? i)}:${String(ep.license)}`);
        if (ep.originClass !== 'community-external') errors.push(`EXTERNAL_ENTRY_ORIGIN_CLASS_INVALID:${packId}:${String(e.id ?? i)}:${String(ep.originClass)}`);
      }
      if (prov.origin !== 'community-external') errors.push(`EXTERNAL_PACK_ORIGIN_MUST_BE_COMMUNITY_EXTERNAL:${packId}:${String(prov.origin)}`);
    }
  }
  return resultOf(errors);
}

export interface ActiveGrayEviction {
  readonly record: LexiconRegistryActivePack;
  readonly packId: string;
  readonly reason: string;
}

export interface ActiveGraySelection {
  readonly ok: true;
  readonly activeGray: readonly LexiconRegistryActivePack[];
  readonly kept: readonly LexiconRegistryActivePack[];
  readonly keptActiveGray: readonly LexiconRegistryActivePack[];
  readonly evicted: readonly ActiveGrayEviction[];
  readonly grayObservationLanguages: readonly string[];
}

// ActiveGray TTL filter + GC eviction list. nowEpochMs MUST be a finite number.
export function selectActiveGrayForLoad(
  registry: LexiconRegistry | Record<string, unknown>,
  packsOrResolveFn: readonly LexiconPack[] | ((packId: string) => LexiconPack | undefined),
  nowEpochMs: unknown,
): ActiveGraySelection {
  const reg = isRecord(registry) ? registry : {};
  const activeGrayRaw = Array.isArray(reg.activeGray) ? reg.activeGray : [];
  const grayLangsRaw = Array.isArray(reg.grayObservationLanguages) ? reg.grayObservationLanguages : [];
  const grayLangs = new Set<string>(grayLangsRaw.filter((x): x is string => typeof x === 'string'));
  const resolvePack = (packId: string): LexiconPack | undefined => {
    if (typeof packsOrResolveFn === 'function') return packsOrResolveFn(packId);
    if (Array.isArray(packsOrResolveFn)) return packsOrResolveFn.find((p) => p && p.packId === packId);
    return undefined;
  };
  const nowValid = typeof nowEpochMs === 'number' && Number.isFinite(nowEpochMs);
  const kept: LexiconRegistryActivePack[] = [];
  const evicted: ActiveGrayEviction[] = [];
  for (const raw of activeGrayRaw) {
    if (!isRecord(raw)) continue;
    const record = raw as unknown as LexiconRegistryActivePack;
    const packId = typeof record.packId === 'string' ? record.packId : '';
    const evict = (reason: string): void => { evicted.push({ record, packId, reason }); };
    const expires = record.expiresAtEpochMs;
    const created = record.createdAtEpochMs;
    if (!nowValid || typeof expires !== 'number' || !Number.isFinite(expires)
      || typeof created !== 'number' || !Number.isFinite(created)
      || expires <= created || (nowEpochMs as number) >= expires) {
      evict('GRAY_TTL_EXPIRED_OR_INVALID');
      continue;
    }
    if (typeof record.lang !== 'string' || !grayLangs.has(record.lang)) {
      evict('GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES');
      continue;
    }
    const pack = resolvePack(packId);
    if (!pack) { evict('GRAY_CONTENT_HASH_MISMATCH'); continue; }
    if (typeof record.lang !== 'string' || record.lang !== pack.lang) {
      evict('GRAY_LANG_MISMATCH');
      continue;
    }
    let recomputed = '';
    try { recomputed = computePackContentHash(pack); } catch { recomputed = ''; }
    if (pack.contentHash !== record.contentHash || recomputed !== record.contentHash
      || pack.packVersion !== record.packVersion || pack.packId !== record.packId) {
      evict('GRAY_CONTENT_HASH_MISMATCH');
      continue;
    }
    const prov = isRecord(pack.provenance) ? pack.provenance : null;
    if (!prov || prov.builtAtEpochMs !== record.createdAtEpochMs) {
      evict('GRAY_BUILT_AT_MISMATCH');
      continue;
    }
    kept.push(record);
  }
  return {
    ok: true,
    activeGray: kept,
    kept,
    keptActiveGray: kept,
    evicted,
    grayObservationLanguages: [...grayLangs],
  };
}

export interface LexiconCredentialProofContextOptions {
  readonly callerContext?: unknown;
  readonly standbyPacks?: readonly LexiconPack[];
}

// Deterministic activation context bound into P1-4 proof contextDigest/boundTupleHash.
// Canonical-only with no activeGray records and no standby packs returns callerContext/null to preserve legacy proof bytes.
// Whenever activeGray records or standby packs exist, binds normalized activeGray records (incl. TTL
// createdAt/expiresAt), registryVersion, grayObservationLanguages and normalized standby pack records.
export function buildLexiconCredentialProofContext(
  registry: unknown,
  callerContextOrOptions: unknown = null,
): unknown {
  let callerContext: unknown = callerContextOrOptions;
  let standbyPacks: readonly LexiconPack[] = [];
  if (isRecord(callerContextOrOptions)
    && (Object.prototype.hasOwnProperty.call(callerContextOrOptions, 'callerContext')
      || Object.prototype.hasOwnProperty.call(callerContextOrOptions, 'standbyPacks'))) {
    callerContext = callerContextOrOptions.callerContext ?? null;
    const rawStandby = callerContextOrOptions.standbyPacks;
    if (Array.isArray(rawStandby)) standbyPacks = rawStandby as readonly LexiconPack[];
  }
  const reg = isRecord(registry) ? registry : {};
  const activeGrayRaw = Array.isArray(reg.activeGray) ? reg.activeGray : [];
  const standbyRecords = standbyPacks
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      lang: typeof p.lang === 'string' ? p.lang : null,
      packId: typeof p.packId === 'string' ? p.packId : null,
      packVersion: typeof p.packVersion === 'string' ? p.packVersion : null,
      contentHash: typeof p.contentHash === 'string' ? p.contentHash : null,
    }))
    .sort((a, b) => Buffer.compare(Buffer.from(canonicalJsonStrict(a), 'utf8'), Buffer.from(canonicalJsonStrict(b), 'utf8')));
  if (activeGrayRaw.length === 0 && standbyRecords.length === 0) {
    return callerContext === undefined ? null : callerContext;
  }
  const normalizedActiveGray = activeGrayRaw
    .filter((r) => isRecord(r))
    .map((r) => ({
      lang: typeof r.lang === 'string' ? r.lang : null,
      packId: typeof r.packId === 'string' ? r.packId : null,
      packVersion: typeof r.packVersion === 'string' ? r.packVersion : null,
      contentHash: typeof r.contentHash === 'string' ? r.contentHash : null,
      createdAtEpochMs: typeof r.createdAtEpochMs === 'number' ? r.createdAtEpochMs : null,
      expiresAtEpochMs: typeof r.expiresAtEpochMs === 'number' ? r.expiresAtEpochMs : null,
    }))
    .sort((a, b) => Buffer.compare(Buffer.from(canonicalJsonStrict(a), 'utf8'), Buffer.from(canonicalJsonStrict(b), 'utf8')));
  const grayLangs = (Array.isArray(reg.grayObservationLanguages) ? reg.grayObservationLanguages : [])
    .filter((x): x is string => typeof x === 'string')
    .slice()
    .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  return {
    contextVersion: 'evidence-lexicon-credential-proof-context-v1',
    callerContext: callerContext === undefined ? null : callerContext,
    registryVersion: typeof reg.registryVersion === 'string' ? reg.registryVersion : null,
    grayObservationLanguages: grayLangs,
    activeGray: normalizedActiveGray,
    standbyRecords,
  };
}

// Deterministic structural proof rerun over actual candidate pack bytes (P1-4).
export interface StructuralProofResult {
  readonly proofVersion: string;
  readonly candidateAdmissionPass: boolean;
  readonly activeCompositionHash: string | null;
  readonly packRecords: readonly LexiconPackRecord[];
  readonly entriesDigest: string;
  readonly grayPackRecords?: readonly LexiconPackRecord[];
  readonly grayEntriesDigest?: string | null;
  readonly proofResultHash: string;
}

export function computeDeterministicStructuralProof(candidatePacks: unknown, context: unknown = null): StructuralProofResult {
  const packs: LexiconPack[] = Array.isArray(candidatePacks) ? candidatePacks as LexiconPack[] : [];
  const canonicalPacks = packs.filter((p) => p && p.tier === 'canonical');
  const grayPacks = packs.filter((p) => p && p.tier === 'gray');
  const otherPacks = packs.filter((p) => !p || (p.tier !== 'canonical' && p.tier !== 'gray'));
  // Mixed canonical+gray activation is validated as two homogeneous sets (canonical/gray), then bound into one proof core.
  const canonicalAdmission = canonicalPacks.length > 0 ? validatePackSet(canonicalPacks, { ajv: false }) : { ok: canonicalPacks.length === 0, errors: [] };
  const grayAdmission = grayPacks.length > 0 ? validatePackSet(grayPacks, { ajv: false }) : { ok: grayPacks.length === 0, errors: [] };
  const candidateAdmissionPass = packs.length > 0 && otherPacks.length === 0
    && canonicalAdmission.ok && grayAdmission.ok;
  let activeCompositionHash: string | null = null;
  let packRecords: LexiconPackRecord[] = [];
  let entriesDigest = '';
  let grayPackRecords: LexiconPackRecord[] = [];
  let grayEntriesDigest: string | null = null;
  try {
    if (canonicalPacks.length > 0) {
      packRecords = activePackRecordsOf(canonicalPacks);
      const parserSemanticsHash = canonicalPacks[0]!.compatibility?.parserSemanticsHash ?? '';
      activeCompositionHash = computeActiveCompositionHashFromRecords(packRecords, parserSemanticsHash, MERGE_SEMANTICS_VERSION);
      const view = buildLexiconView(canonicalPacks, { seedActiveRecords: SEED_REGISTRY.activeCanonical });
      const entries = [...view.entriesById.values()]
        .map((e) => ({
          id: e.id,
          kind: e.kind,
          order: e.order,
          surfaces: Array.isArray(e.surfaces) ? [...e.surfaces] : [],
        }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      entriesDigest = sha256HexUtf8(canonicalJsonStrict(entries));
    }
    if (grayPacks.length > 0) {
      grayPackRecords = grayPacks
        .map((p) => ({ packId: p.packId, packVersion: p.packVersion, contentHash: p.contentHash }))
        .sort((a, b) => comparePackTuple(a, b));
      const grayEntries = grayPacks
        .slice()
        .sort((a, b) => comparePackTuple(
          { packId: a.packId, packVersion: a.packVersion, contentHash: a.contentHash },
          { packId: b.packId, packVersion: b.packVersion, contentHash: b.contentHash },
        ))
        .flatMap((p) => (Array.isArray(p.entries) ? p.entries : []).map((e) => ({
          packId: p.packId,
          id: e.id,
          kind: e.kind,
          order: e.order,
          lang: e.lang,
          category: e.category,
          surfaces: Array.isArray(e.surfaces) ? [...e.surfaces] : [],
          provenance: e.provenance ?? null,
        })))
        .sort((a, b) => {
          const pk = a.packId < b.packId ? -1 : a.packId > b.packId ? 1 : 0;
          if (pk !== 0) return pk;
          if (a.order !== b.order) return a.order - b.order;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
      grayEntriesDigest = sha256HexUtf8(canonicalJsonStrict(grayEntries));
    }
  } catch {
    activeCompositionHash = null;
    entriesDigest = '';
    grayEntriesDigest = null;
  }
  const proofCore: Record<string, unknown> = {
    proofVersion: 'evidence-structural-proof-result-v1',
    candidateAdmissionPass,
    activeCompositionHash,
    packRecords: packRecords.map((r) => ({ packId: r.packId, packVersion: r.packVersion, contentHash: r.contentHash })),
    entriesDigest,
    contextDigest: context === null || context === undefined ? null : sha256HexUtf8(canonicalJsonStrict(context)),
  };
  // Preserve canonical-only proofResultHash bytes exactly; only add gray binding fields when gray packs are activated.
  if (grayPacks.length > 0) {
    proofCore.grayPackRecords = grayPackRecords.map((r) => ({ packId: r.packId, packVersion: r.packVersion, contentHash: r.contentHash }));
    proofCore.grayEntriesDigest = grayEntriesDigest;
  }
  const proofResultHash = sha256HexUtf8(`evidence-structural-proof-result-v1\n${canonicalJsonStrict(proofCore)}`);
  return {
    proofVersion: 'evidence-structural-proof-result-v1',
    candidateAdmissionPass,
    activeCompositionHash,
    packRecords,
    entriesDigest,
    grayPackRecords,
    grayEntriesDigest,
    proofResultHash,
  };
}

export function computeDeterministicStructuralProofHash(candidatePacks: unknown, context: unknown = null): string {
  return computeDeterministicStructuralProof(candidatePacks, context).proofResultHash;
}

export function validatePackContentHash(pack: LexiconPack): boolean {
  try {
    return computePackContentHash(pack) === pack.contentHash;
  } catch {
    return false;
  }
}

export function comparePackRecordTuple(a: LexiconPackRecord, b: LexiconPackRecord): number {
  return comparePackTuple(a, b);
}
