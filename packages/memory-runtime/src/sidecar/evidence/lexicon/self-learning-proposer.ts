// Unified Lexicon U3 sandboxed proposer (control-plane module).
// Source sentences live only in local variables during sandboxed feature hashing/counting and are released immediately.
// Proposal JSON contains only hashes, chunk/offset/hash references and counts; no source sentence body is persisted.
// No real model is called in 0.4.0; adapters are injectable for offline tests.

import { createHash } from 'node:crypto';
import { CANONICAL_CATEGORY_IDS, CANONICAL_RULE_CODES, DEFAULT_BUDGET_POLICY } from './pack-validator.js';
import { canonicalJsonStrict } from './lexicon-view.js';
import {
  PROPOSAL_DEFAULT_TTL_MS,
  PROPOSAL_MAX_TTL_MS,
  PROPOSAL_SCHEMA_VERSION,
  resolveHardenedProposalLimits,
  validateProposalGate,
  type ProposalGateResult,
} from './proposal-gate.js';
import { validatePack, validatePackSet } from './pack-validator.js';
import { computePackContentHash, canonicalJsonStrict as canonicalStrict } from './lexicon-view.js';
import type { LexiconPack, LexiconEntry } from './lexicon-view.js';

export const PROPOSER_VERSION = 'unified-lexicon-sandbox-proposer-v1';
export const DEFAULT_LCS_AUXILIARY_LIMIT = 16;

export interface ModelProposerAdapter {
  readonly name?: string;
  propose(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>>;
}

export interface SandboxedObservationSource {
  readonly sourceText: string;
  readonly surface?: string;
  readonly value?: string;
  readonly targetTier?: 'canonical' | 'gray';
  readonly op?: 'add-entry' | 'remove-entry' | 'add-surfaces' | 'remove-surfaces' | 'adjust-entry';
  readonly target: {
    readonly lang: string;
    readonly packId: string;
    readonly category: string;
    readonly entryId?: string | null;
  };
  readonly newEntry?: Readonly<Record<string, unknown>>;
  readonly proposalId?: string;
  readonly createdAtEpochMs?: number;
  readonly ttlMs?: number;
  readonly rationaleCode?: string;
  readonly confidenceMilli?: number;
  readonly impactHint?: Readonly<Record<string, unknown>>;
  readonly counts?: {
    readonly sampleCount?: number;
    readonly positiveCount?: number;
    readonly negativeCount?: number;
    readonly counterexampleCount?: number;
  };
  readonly sourceChunkId?: string;
  readonly contentHash?: string;
  readonly spanStart?: number;
  readonly spanEnd?: number;
  readonly quoteHash?: string;
  readonly featureHashes?: readonly string[];
  readonly producer?: string;
  readonly modelDigest?: string;
  readonly promptTemplateHash?: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface SandboxProposalBuildOptions {
  readonly nowEpochMs?: number;
  readonly now?: () => number;
  readonly modelAdapter?: ModelProposerAdapter;
  readonly lcsAuxiliaryLimit?: number;
  readonly sourceReferenceForLcs?: string;
  readonly gateOptions?: Readonly<Record<string, unknown>>;
}

export interface SandboxProposalBuildResult {
  readonly proposal: Readonly<Record<string, unknown>> | null;
  readonly gate: ProposalGateResult | null;
  readonly lcsAuxiliaryMax: number | null;
  readonly sourceTextPersisted: false;
  readonly sourceTextReleased: true;
  readonly error: string | null;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// LCS is an auxiliary signal only; it is not an information-leak guarantee.
export function computeLcsLength(a: string, b: string): number {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return 0;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  const maxA = shorter.length;
  const maxB = longer.length;
  if (maxA * maxB > 4_000_000) {
    // Bounded auxiliary probe: fall back to diagonal prefix/window suffix bound rather than huge DP.
    let best = 0;
    const probeLimit = 64;
    for (let len = Math.min(probeLimit, maxA); len > best; len -= 1) {
      for (let i = 0; i + len <= maxA; i += 1) {
        if (longer.includes(shorter.slice(i, i + len))) { best = len; break; }
      }
    }
    return best;
  }
  let prev = new Uint16Array(maxB + 1);
  let curr = new Uint16Array(maxB + 1);
  let best = 0;
  for (let i = 1; i <= maxA; i += 1) {
    const ca = shorter.charCodeAt(i - 1);
    for (let j = 1; j <= maxB; j += 1) {
      if (ca === longer.charCodeAt(j - 1)) {
        const v = prev[j - 1]! + 1;
        curr[j] = v;
        if (v > best) best = v;
      } else {
        curr[j] = 0;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return best;
}

function computeSourceChunkId(agentId: string, threadId: string, messageId: string, role: string, chunkIndex: number, contentHash: string): string {
  const material = [agentId, threadId, messageId, role, String(chunkIndex), contentHash].join('\u0000');
  return `c_${sha256Hex(material).slice(0, 40)}`;
}

function defaultObservationCueEntry(input: {
  proposalId: string;
  entryId: string;
  lang: string;
  category: string;
  surface: string;
  nowEpochMs: number;
}): Record<string, unknown> {
  return {
    id: input.entryId,
    version: '1.0.0',
    order: 1000,
    lang: input.lang,
    kind: 'observation-cue',
    category: input.category,
    surfaces: [input.surface],
    match: {
      mode: 'folded-exact',
      caseFold: true,
      normalization: 'none',
      boundary: 'none',
      joinerPolicy: 'none',
      maxSurfaceCodePoints: 16,
      maxTokenSpan: 1,
    },
    tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' },
    polarity: 'neutral',
    role: 'NONE',
    priority: 100,
    budget: { maxSurfaces: 8, maxSurfaceCodePoints: 16, maxCanonicalBytes: 65536 },
    provenance: {
      origin: 'gray-auto',
      originClass: 'local-user-derived',
      sourceRef: `proposal:${input.proposalId.slice(0, 16)}`,
      evidenceHashes: [],
      createdAtEpochMs: input.nowEpochMs,
      license: 'not-applicable-local-derived',
    },
  };
}

const IMPACT_HINT_DIRECTIONS = new Set(['tighten', 'relax', 'equivalent', 'unknown']);
const IMPACT_HINT_CATEGORIES = new Set<string>(CANONICAL_CATEGORY_IDS);
const IMPACT_HINT_RULE_CODES = new Set<string>(CANONICAL_RULE_CODES);

// Strict closed-enum impactHint sanitizer for both caller input and model adapter drafts.
function sanitizeImpactHint(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { directionClaim: 'unknown' };
  if (!isObj(raw)) return out;
  if (typeof raw.directionClaim === 'string' && IMPACT_HINT_DIRECTIONS.has(raw.directionClaim)) out.directionClaim = raw.directionClaim;
  if (Array.isArray(raw.affectedCategories)) {
    const list = raw.affectedCategories.filter((c): c is string => typeof c === 'string' && IMPACT_HINT_CATEGORIES.has(c)).slice(0, 16);
    if (list.length > 0) out.affectedCategories = [...new Set(list)];
  }
  if (Array.isArray(raw.affectedRuleCodes)) {
    const list = raw.affectedRuleCodes.filter((c): c is string => typeof c === 'string' && IMPACT_HINT_RULE_CODES.has(c)).slice(0, 16);
    if (list.length > 0) out.affectedRuleCodes = [...new Set(list)];
  }
  return out;
}

// Sandboxed proposal builder. The sourceText reference is never stored on the returned object.
export function buildProposalFromSandbox(
  input: SandboxedObservationSource,
  options: SandboxProposalBuildOptions = {},
): SandboxProposalBuildResult {
  if (!isObj(input) || typeof input.sourceText !== 'string' || input.sourceText.length === 0) {
    return { proposal: null, gate: null, lcsAuxiliaryMax: null, sourceTextPersisted: false, sourceTextReleased: true, error: 'SOURCE_TEXT_REQUIRED_IN_SANDBOX' };
  }
  // Source sentence lives ONLY in this local scope and is hashed/counted then released after return.
  let sourceText: string | null = input.sourceText;
  try {
    const nowEpochMs = typeof options.nowEpochMs === 'number' ? options.nowEpochMs
      : (typeof options.now === 'function' ? options.now() : 0);
    const contentHash = typeof input.contentHash === 'string' && /^[0-9a-f]{64}$/.test(input.contentHash)
      ? input.contentHash : sha256Hex(sourceText);
    const quoteHash = typeof input.quoteHash === 'string' && /^[0-9a-f]{64}$/.test(input.quoteHash)
      ? input.quoteHash : sha256Hex(sourceText);
    const spanStart = typeof input.spanStart === 'number' && Number.isSafeInteger(input.spanStart) && input.spanStart >= 0 ? input.spanStart : 0;
    const spanEnd = typeof input.spanEnd === 'number' && Number.isSafeInteger(input.spanEnd) && input.spanEnd >= 1
      ? input.spanEnd : Math.max(1, spanStart + sourceText.length);
    const sourceChunkId = typeof input.sourceChunkId === 'string' && /^c_[0-9a-f]{40}$/.test(input.sourceChunkId)
      ? input.sourceChunkId
      : computeSourceChunkId('local-agent', 'sandbox-thread', 'sandbox-message', 'user', 0, contentHash);
    const surfaceCandidate = typeof input.surface === 'string' ? input.surface
      : (typeof input.value === 'string' ? input.value : '');
    const surfaceHash = surfaceCandidate.length > 0 ? sha256Hex(surfaceCandidate) : null;
    const target = input.target;
    const lang = typeof target.lang === 'string' ? target.lang : 'und';
    const packId = typeof target.packId === 'string' ? target.packId : 'local.auto';
    const category = typeof target.category === 'string' ? target.category : 'auto-observed';
    const targetTier = input.targetTier === 'gray' ? 'gray' : 'canonical';
    const op = input.op ?? (targetTier === 'gray' ? 'add-entry' : 'add-surfaces');
    const proposalIdSeed = canonicalJsonStrict({
      proposerVersion: PROPOSER_VERSION,
      targetTier,
      op,
      lang,
      packId,
      category,
      entryId: target.entryId ?? null,
      contentHash,
      quoteHash,
      spanStart,
      spanEnd,
      surfaceHash,
      createdAtEpochMs: typeof input.createdAtEpochMs === 'number' ? input.createdAtEpochMs : nowEpochMs,
    });
    const proposalId = typeof input.proposalId === 'string' && /^[0-9a-f]{64}$/.test(input.proposalId)
      ? input.proposalId : sha256Hex(proposalIdSeed);
    const entryId = typeof target.entryId === 'string' && target.entryId.length > 0
      ? target.entryId : `entry.auto.${proposalId.slice(0, 32)}`;

    // Optional injectable proposer adapter sees only a sandboxed draft (never persists source text).
    let modelDraft: Record<string, unknown> | null = null;
    if (options.modelAdapter && typeof options.modelAdapter.propose === 'function') {
      const adapterInput: Record<string, unknown> = {
        contentHash,
        quoteHash,
        sourceChunkId,
        spanStart,
        spanEnd,
        target: { lang, packId, category, entryId },
        targetTier,
        op,
        proposalId,
        evidence: {
          sampleCount: input.counts?.sampleCount ?? 1,
          positiveCount: input.counts?.positiveCount ?? 0,
          negativeCount: input.counts?.negativeCount ?? 0,
          counterexampleCount: input.counts?.counterexampleCount ?? 0,
          sourceChunkRefs: [{ sourceChunkId, contentHash, spanStart, spanEnd, quoteHash }],
          featureHashes: input.featureHashes ? [...input.featureHashes] : [sha256Hex(`feature:${contentHash}`)],
        },
        surfaceHash,
        surface: surfaceCandidate,
      };
      try {
        const draftRaw = options.modelAdapter.propose(Object.freeze(adapterInput));
        if (isObj(draftRaw)) modelDraft = { ...draftRaw };
      } catch {
        modelDraft = null;
      }
    }

    const createdAtEpochMs = typeof input.createdAtEpochMs === 'number' && Number.isSafeInteger(input.createdAtEpochMs) && input.createdAtEpochMs >= 0
      ? input.createdAtEpochMs : nowEpochMs;
    const ttlMsRaw = typeof input.ttlMs === 'number' && Number.isSafeInteger(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : PROPOSAL_DEFAULT_TTL_MS;
    const ttlMs = Math.min(ttlMsRaw, PROPOSAL_MAX_TTL_MS);
    const featureHashes = input.featureHashes && input.featureHashes.length > 0
      ? input.featureHashes.filter((h): h is string => typeof h === 'string')
      : [sha256Hex(`feature:${contentHash}`)];
    const sampleCount = Math.max(1, Math.min(10000, input.counts?.sampleCount ?? 1));
    const positiveCount = Math.max(0, Math.min(10000, input.counts?.positiveCount ?? 0));
    const negativeCount = Math.max(0, Math.min(10000, input.counts?.negativeCount ?? 0));
    const counterexampleCount = Math.max(0, Math.min(10000, input.counts?.counterexampleCount ?? 0));
    const sourceChunkRefs = [{ sourceChunkId, contentHash, spanStart, spanEnd, quoteHash }];

    let newEntry: Record<string, unknown> | undefined;
    if (isObj(input.newEntry)) newEntry = { ...input.newEntry };
    else if (targetTier === 'gray' && op === 'add-entry') {
      newEntry = defaultObservationCueEntry({ proposalId, entryId, lang, category, surface: surfaceCandidate, nowEpochMs });
    }

    let delta: Record<string, unknown> | undefined;
    if (op === 'add-surfaces' || op === 'remove-surfaces') {
      delta = { surfaces: surfaceCandidate.length > 0 ? [surfaceCandidate] : [] };
    } else if (op === 'add-entry') {
      delta = newEntry ? { newEntry } : undefined;
    } else if (op === 'adjust-entry') {
      delta = newEntry ? { newEntry } : undefined;
    }

    const impactHint: Record<string, unknown> = sanitizeImpactHint(input.impactHint);
    const proposal: Record<string, unknown> = {
      schemaVersion: PROPOSAL_SCHEMA_VERSION,
      proposalId,
      targetTier,
      op,
      target: { lang, packId, category, entryId },
      rationaleCode: typeof input.rationaleCode === 'string' ? input.rationaleCode : 'recurring-undecided-pattern',
      confidenceMilli: typeof input.confidenceMilli === 'number' && Number.isSafeInteger(input.confidenceMilli)
        ? Math.max(0, Math.min(1000, input.confidenceMilli)) : 500,
      impactHint,
      evidence: {
        sampleCount,
        positiveCount,
        negativeCount,
        counterexampleCount,
        sourceChunkRefs,
        featureHashes,
      },
      ttl: { createdAtEpochMs, expiresAtEpochMs: createdAtEpochMs + ttlMs },
      provenance: {
        producer: typeof input.producer === 'string' ? input.producer : 'offline-import-script',
        modelDigest: typeof input.modelDigest === 'string' ? input.modelDigest : 'local-sandbox-v1',
        promptTemplateHash: typeof input.promptTemplateHash === 'string' && /^[0-9a-f]{64}$/.test(input.promptTemplateHash)
          ? input.promptTemplateHash : sha256Hex('evidence-sandbox-prompt-template-v1'),
      },
    };
    if (delta) proposal.delta = delta;
    if (modelDraft && modelDraft.impactHint && !input.impactHint) {
      proposal.impactHint = sanitizeImpactHint(modelDraft.impactHint);
    }

    const lcsAuxiliaryMax = typeof input.sourceText === 'string'
      ? computeLcsLength(input.sourceText, typeof options.sourceReferenceForLcs === 'string' ? options.sourceReferenceForLcs : surfaceCandidate)
      : null;
    const gate = options.gateOptions
      ? validateProposalGate(proposal, options.gateOptions as Parameters<typeof validateProposalGate>[1])
      : null;
    return {
      proposal,
      gate,
      lcsAuxiliaryMax,
      sourceTextPersisted: false,
      sourceTextReleased: true,
      error: null,
    };
  } finally {
    // Drop the reference so the sandbox does not retain source sentence text.
    sourceText = null;
  }
}

export interface SandboxedProposer {
  readonly version: string;
  buildProposal(input: SandboxedObservationSource, options?: SandboxProposalBuildOptions): SandboxProposalBuildResult;
  readonly defaultAdapter: ModelProposerAdapter;
}

// Offline deterministic adapter: never calls a real model or Stage 2 explicit gate.
export function createOfflineDeterministicAdapter(): ModelProposerAdapter {
  return Object.freeze({
    name: 'offline-deterministic-sandbox-v1',
    propose(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
      return Object.freeze({
        directionClaim: 'unknown',
        evidenceHash: sha256Hex(canonicalJsonStrict({
          contentHash: input.contentHash ?? null,
          quoteHash: input.quoteHash ?? null,
          surfaceHash: input.surfaceHash ?? null,
        })),
      });
    },
  });
}

export function createSandboxedProposer(): SandboxedProposer {
  const defaultAdapter = createOfflineDeterministicAdapter();
  return {
    version: PROPOSER_VERSION,
    defaultAdapter,
    buildProposal(input, options = {}) {
      return buildProposalFromSandbox(input, { modelAdapter: options.modelAdapter ?? defaultAdapter, ...options });
    },
  };
}

export interface GrayObservationUpdateOptions {
  readonly basePack: LexiconPack;
  readonly proposal: Readonly<Record<string, unknown>> | unknown;
  readonly nowEpochMs: number;
  readonly grayObservationLanguages?: readonly string[];
  readonly policy?: unknown;
  readonly budgetPolicy?: unknown;
}

export interface GrayObservationUpdateResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly pack: LexiconPack | null;
  readonly activeGrayRecord: Readonly<Record<string, unknown>> | null;
  readonly parentContentHash: string | null;
  readonly grayWritesMemoryEntities: false;
  readonly memoryEntitiesTouched: false;
  readonly failures: readonly string[];
}

// Gray self-learning: only observation-cue entries inside a gray pack; never writes memory entities.
export function applyGrayObservationProposal(options: GrayObservationUpdateOptions): GrayObservationUpdateResult {
  const { basePack, proposal, nowEpochMs } = options;
  if (!isObj(proposal)) {
    return { ok: false, reason: 'PROPOSAL_NOT_OBJECT', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['PROPOSAL_NOT_OBJECT'] };
  }
  if (basePack?.tier !== 'gray') {
    return { ok: false, reason: 'GRAY_PACK_TIER_REQUIRED', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_PACK_TIER_REQUIRED'] };
  }
  if (proposal.targetTier !== 'gray') {
    return { ok: false, reason: 'GRAY_PROPOSAL_TARGET_TIER_REQUIRED', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_PROPOSAL_TARGET_TIER_REQUIRED'] };
  }
  if (isObj(options.policy) && isObj(options.policy.autoPromotePolicy)) {
    const ap = options.policy.autoPromotePolicy;
    if (ap.grayObservationAutoPromote === false) {
      return { ok: false, reason: 'GRAY_OBSERVATION_AUTO_PROMOTE_DISABLED', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_OBSERVATION_AUTO_PROMOTE_DISABLED'] };
    }
    if (ap.grayWritesMemoryEntities === true) {
      return { ok: false, reason: 'GRAY_WRITES_MEMORY_ENTITIES_FORBIDDEN', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_WRITES_MEMORY_ENTITIES_FORBIDDEN'] };
    }
  }
  const baseEntryIds = Array.isArray(basePack.entries) ? basePack.entries.map((e) => e.id) : [];
  const baseCategoryIds = Array.isArray(basePack.entries)
    ? basePack.entries.map((e) => e.category).filter((c): c is string => typeof c === 'string') : [];
  const gate = validateProposalGate(proposal, {
    nowEpochMs,
    grayObservationLanguages: options.grayObservationLanguages,
    policy: options.policy,
    budgetPolicy: options.budgetPolicy,
    knownPackIds: [basePack.packId],
    knownEntryIds: baseEntryIds,
    knownCategories: baseCategoryIds,
  });
  if (!gate.ok) {
    return { ok: false, reason: gate.firstFailure ?? 'PROPOSAL_GATE_REJECTED', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: gate.failures };
  }
  const target = isObj(proposal.target) ? proposal.target : {};
  if (target.lang !== basePack.lang) {
    return { ok: false, reason: 'GRAY_LANG_MISMATCH', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_LANG_MISMATCH'] };
  }
  const delta = isObj(proposal.delta) ? proposal.delta : {};
  const newPack = JSON.parse(JSON.stringify(basePack)) as Record<string, unknown>;
  const entries: Array<Record<string, unknown>> = Array.isArray(newPack.entries)
    ? (newPack.entries as Array<Record<string, unknown>>).slice() : [];
  const targetEntryId = typeof target.entryId === 'string' ? target.entryId : null;
  const op = typeof proposal.op === 'string' ? proposal.op : '';
  const surfaces = Array.isArray(delta.surfaces) ? delta.surfaces.filter((s): s is string => typeof s === 'string') : [];
  const allowedOps = new Set(['add-entry', 'add-surfaces', 'remove-surfaces']);
  if (!allowedOps.has(op)) {
    return { ok: false, reason: 'GRAY_OBSERVATION_OP_NOT_ALLOWED', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_OBSERVATION_OP_NOT_ALLOWED'] };
  }
  if (op === 'add-entry') {
    const newEntry = isObj(delta.newEntry) ? delta.newEntry : null;
    if (!newEntry || newEntry.kind !== 'observation-cue') {
      return { ok: false, reason: 'GRAY_PROPOSAL_MUST_TARGET_OBSERVATION_CUE', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_PROPOSAL_MUST_TARGET_OBSERVATION_CUE'] };
    }
    entries.push(newEntry as Record<string, unknown>);
  } else {
    if (!targetEntryId) {
      return { ok: false, reason: 'GRAY_TARGET_ENTRY_ID_REQUIRED', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_TARGET_ENTRY_ID_REQUIRED'] };
    }
    const idx = entries.findIndex((e) => e && e.id === targetEntryId);
    if (idx < 0) {
      return { ok: false, reason: 'GRAY_TARGET_ENTRY_NOT_FOUND', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_TARGET_ENTRY_NOT_FOUND'] };
    }
    const entry = entries[idx]! as unknown as LexiconEntry;
    if (entry.kind !== 'observation-cue') {
      return { ok: false, reason: 'GRAY_PACK_MUST_CONTAIN_ONLY_OBSERVATION_CUE', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_PACK_MUST_CONTAIN_ONLY_OBSERVATION_CUE'] };
    }
    const nextSurfaces = op === 'add-surfaces' ? [...entry.surfaces, ...surfaces] : entry.surfaces.filter((s: string) => !surfaces.includes(s));
    if (nextSurfaces.length < 1) {
      return { ok: false, reason: 'GRAY_OBSERVATION_SURFACES_EMPTY', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: ['GRAY_OBSERVATION_SURFACES_EMPTY'] };
    }
    entries[idx] = { ...entry, surfaces: nextSurfaces } as unknown as Record<string, unknown>;
  }
  // Version hash chain + provenance update.
  const oldVersion = String(newPack.packVersion ?? '1.0.0').split('.').map((x) => Number(x));
  const nextPatch = (Number.isFinite(oldVersion[2]) ? oldVersion[2]! : 0) + 1;
  newPack.packVersion = `${oldVersion[0] ?? 1}.${oldVersion[1] ?? 0}.${nextPatch}`;
  newPack.entries = entries;
  newPack.provenance = {
    ...(isObj(newPack.provenance) ? newPack.provenance : {}),
    origin: 'gray-self-learning',
    sourceRef: `proposal:${String(proposal.proposalId ?? 'unknown').slice(0, 64)}`,
    builtAtEpochMs: nowEpochMs,
    parentContentHash: basePack.contentHash,
    proposalHash: typeof proposal.proposalId === 'string' ? proposal.proposalId : null,
    license: 'not-applicable-local-derived',
  };
  newPack.contentHash = computePackContentHash(newPack as unknown as LexiconPack);
  const newPackTyped = newPack as unknown as LexiconPack;
  const validation = validatePack(newPackTyped, { ajv: false, budgetPolicy: DEFAULT_BUDGET_POLICY });
  if (!validation.ok) {
    return { ok: false, reason: `GRAY_PACK_VALIDATION_FAILED:${validation.errors[0] ?? ''}`, pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: validation.errors };
  }
  const hardened = resolveHardenedProposalLimits({ policy: options.policy, budgetPolicy: options.budgetPolicy });
  if (!hardened.ok) {
    return { ok: false, reason: 'BUDGET_POLICY_INVALID', pack: null, activeGrayRecord: null, parentContentHash: null, grayWritesMemoryEntities: false, memoryEntitiesTouched: false, failures: hardened.errors };
  }
  const defaultTtl = Math.min(hardened.limits.defaultTtlMs, PROPOSAL_DEFAULT_TTL_MS);
  const maxTtl = Math.min(hardened.limits.maxTtlMs, PROPOSAL_MAX_TTL_MS);
  const effectiveTtl = Math.min(defaultTtl, maxTtl);
  const activeGrayRecord = {
    lang: newPackTyped.lang,
    packId: newPackTyped.packId,
    packVersion: newPackTyped.packVersion,
    contentHash: newPackTyped.contentHash,
    createdAtEpochMs: nowEpochMs,
    expiresAtEpochMs: nowEpochMs + effectiveTtl,
  };
  return {
    ok: true,
    reason: null,
    pack: newPackTyped,
    activeGrayRecord,
    parentContentHash: basePack.contentHash,
    grayWritesMemoryEntities: false,
    memoryEntitiesTouched: false,
    failures: [],
  };
}

export function validateGrayObservationPackBudget(pack: LexiconPack, options: { budgetPolicy?: unknown; grayObservationLanguages?: readonly string[] } = {}): boolean {
  const result = validatePackSet([pack], {
    ajv: false,
    budgetPolicy: options.budgetPolicy ?? DEFAULT_BUDGET_POLICY,
    grayObservationLanguages: options.grayObservationLanguages,
  });
  return result.ok === true;
}

export const CANONICAL_JSON_STRICT_SANDBOX = canonicalStrict;
