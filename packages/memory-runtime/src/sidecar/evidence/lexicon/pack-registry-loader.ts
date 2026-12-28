// Unified Lexicon U2 versioned pack registry / loader / packed index lifecycle.
// Control-plane module: validated registry/packs, activeGray TTL + GC/LRU release,
// HashArena/StringArena compiled indexes and P1-4 credential/proof admission.
// Never imported by the parser hot path.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ByteAccountant,
  type ByteAccountantGcResult,
} from './lru-and-budget.js';
import { HashArena, StringArena } from './hash-arena.js';
import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_ROLLOUT_POLICY,
  VALIDATOR_CODE_VERSION,
  computeBudgetPolicyHash,
  buildLexiconCredentialProofContext,
  computeDeterministicStructuralProofHash,
  computeRolloutPolicyHash,
  selectActiveGrayForLoad,
  validateBudgetPolicy,
  validatePack,
  validatePackSet,
  validateRegistry,
  validateRolloutPolicy,
  type ActiveGrayEviction,
} from './pack-validator.js';
import {
  verifyMachineIntegrityCredential,
  type VerifyMachineIntegrityCredentialOptions,
  type VerifyMachineIntegrityCredentialResult,
} from './integrity-credential.js';
import {
  MERGE_SEMANTICS_VERSION,
  activePackRecordsOf,
  buildLexiconView,
  canonicalJsonStrict,
  comparePackTuple,
  computeActiveCompositionHashFromRecords,
  type LexiconPack,
  type LexiconPackRecord,
  type LexiconRegistry,
  type LexiconRegistryActivePack,
  type LexiconView,
} from './lexicon-view.js';
import { SEED_PACKS, SEED_REGISTRY } from './seed-packs.js';
export { buildLexiconCredentialProofContext } from './pack-validator.js';

export const SEED_FALLBACK_CANONICAL_COMPOSITION_HASH = SEED_REGISTRY.fallbackCanonicalCompositionHash;
export const MAX_CANONICAL_PACKS_REGISTERED = 32;
export const MAX_GRAY_PACKS_REGISTERED = 224;

export interface CompiledPackIndex {
  readonly packId: string;
  readonly packVersion: string;
  readonly tier: 'canonical' | 'gray';
  readonly contentHash: string;
  readonly hashArena: HashArena;
  readonly stringArena: StringArena;
  readonly compiledByteLength: number;
  readonly stringArenaByteLength: number;
  readonly entryCount: number;
  readonly keyCount: number;
  hasEntryId(entryId: string): boolean;
  hasSurface(surface: string): boolean;
  hasKey(key: string): boolean;
  lookup(key: string): number | undefined;
}

function nextCapacityForKeys(keyCount: number): number {
  // Keep compiled pack indexes comfortably under both the 0.7 hard cap and the 32-probe bound.
  let capacity = 16;
  while (Math.floor(capacity * 0.5) < keyCount) capacity *= 2;
  return capacity;
}

export function compilePackIndex(pack: LexiconPack, options: { stringArenaMaxBytes?: number } = {}): CompiledPackIndex {
  if (!pack || !Array.isArray(pack.entries)) throw new Error('COMPILE_PACK_INDEX_INVALID_PACK');
  const keys = new Set<string>();
  for (const entry of pack.entries) {
    if (entry && typeof entry.id === 'string' && entry.id.length > 0) keys.add(entry.id);
    if (entry && Array.isArray(entry.surfaces)) {
      for (const s of entry.surfaces) if (typeof s === 'string' && s.length > 0) keys.add(s);
    }
  }
  const capacity = nextCapacityForKeys(keys.size);
  const stringArena = new StringArena(options.stringArenaMaxBytes ?? 4 * 1024 * 1024);
  const hashArena = new HashArena(capacity, { stringArena });
  for (const key of keys) hashArena.insertString(key);
  const compiledByteLength = hashArena.byteLength;
  const stringArenaByteLength = stringArena.usedBytes;
  const budget = pack.budget && typeof pack.budget === 'object' ? pack.budget : null;
  if (budget && typeof budget.maxCompiledIndexBytes === 'number' && compiledByteLength > budget.maxCompiledIndexBytes) {
    throw new Error(`COMPILED_INDEX_BUDGET_EXCEEDED:${pack.packId}:${compiledByteLength}>${budget.maxCompiledIndexBytes}`);
  }
  if (pack.entries.length > (budget && typeof budget.maxEntries === 'number' ? budget.maxEntries : Number.MAX_SAFE_INTEGER)) {
    throw new Error(`PACK_ENTRIES_EXCEED_BUDGET:${pack.packId}`);
  }
  return {
    packId: pack.packId,
    packVersion: pack.packVersion,
    tier: pack.tier,
    contentHash: pack.contentHash,
    hashArena,
    stringArena,
    compiledByteLength,
    stringArenaByteLength,
    entryCount: pack.entries.length,
    keyCount: keys.size,
    hasEntryId(entryId: string): boolean {
      return hashArena.getString(entryId);
    },
    hasSurface(surface: string): boolean {
      return hashArena.getString(surface);
    },
    hasKey(key: string): boolean {
      return hashArena.getString(key);
    },
    lookup(key: string): number | undefined {
      return hashArena.lookupString(key);
    },
  };
}

export interface LoadLexiconRegistryOptions {
  readonly registry: unknown;
  readonly packs: readonly LexiconPack[] | unknown;
  readonly nowEpochMs?: number;
  readonly budgetPolicy?: unknown;
  readonly rolloutPolicy?: unknown;
  readonly accountant?: ByteAccountant;
  readonly ajv?: boolean;
  readonly integrityCredential?: unknown;
  readonly keyBytes?: Uint8Array;
  readonly keyPath?: string;
  readonly recomputeProofHash?: VerifyMachineIntegrityCredentialOptions['recomputeProofHash'];
  readonly parentHash?: string | null;
  readonly validatorCodeVersion?: string;
  readonly proofResultHash?: string;
  readonly context?: unknown;
  readonly ajvCredentialValidate?: (credential: unknown) => boolean;
  readonly includeStandby?: boolean;
  readonly verifyActivationCredential?: (args: { loaded: LoadedLexiconRegistry }) => boolean | { valid: boolean };
}

export interface LoadedLexiconRegistry {
  readonly registry: LexiconRegistry;
  readonly budgetPolicy: Readonly<Record<string, unknown>>;
  readonly rolloutPolicy: Readonly<Record<string, unknown>>;
  readonly budgetPolicyHash: string;
  readonly rolloutPolicyHash: string;
  readonly canonicalPacks: readonly LexiconPack[];
  readonly activeCanonicalRecords: readonly LexiconPackRecord[];
  readonly activeCompositionHash: string;
  readonly canonicalView: LexiconView;
  readonly compiledCanonical: readonly CompiledPackIndex[];
  readonly standbyCompiled: readonly CompiledPackIndex[];
  readonly activeGray: readonly LexiconRegistryActivePack[];
  readonly grayPacks: readonly LexiconPack[];
  readonly compiledGray: readonly CompiledPackIndex[];
  readonly evictedGray: readonly ActiveGrayEviction[];
  readonly gcReleasedBytes: number;
  readonly seedEquivalent: boolean;
  readonly accountant: ByteAccountant;
  readonly accountingEntries: readonly { layer: 'activeCompiled' | 'standbyCompiled' | 'grayCompiled' | 'stringArena'; id: string }[];
  readonly removeAccountingListener?: () => void;
  readonly integrityVerification: VerifyMachineIntegrityCredentialResult | null;
}

function resolveCanonicalPackForRecord(
  packs: readonly LexiconPack[],
  record: LexiconRegistryActivePack,
): { pack: LexiconPack | null; reason: string } {
  const candidates = packs.filter((p) => p && p.packId === record.packId);
  if (candidates.length === 0) return { pack: null, reason: `MISSING_ACTIVE_CANONICAL_PACK:${record.packId}` };
  const exact = candidates.find((p) => p.packVersion === record.packVersion && p.contentHash === record.contentHash);
  if (exact) return { pack: exact, reason: '' };
  const sameVersion = candidates.find((p) => p.packVersion === record.packVersion);
  if (sameVersion) return { pack: sameVersion, reason: `REGISTRY_CONTENT_HASH_MISMATCH:${record.packId}:${record.contentHash}!=${sameVersion.contentHash}` };
  return { pack: candidates[0]!, reason: `REGISTRY_PACK_VERSION_MISMATCH:${record.packId}:${record.packVersion}!=${candidates[0]!.packVersion}` };
}

function compiledAccountingId(index: CompiledPackIndex): string {
  return `${index.packId}@${index.packVersion}@${index.contentHash}`;
}

function stringsAccountingId(index: CompiledPackIndex): string {
  return `${compiledAccountingId(index)}#strings`;
}

function allocateCompiledIndex(
  accountant: ByteAccountant,
  layer: 'activeCompiled' | 'standbyCompiled' | 'grayCompiled',
  index: CompiledPackIndex,
  accountingEntries: Array<{ layer: 'activeCompiled' | 'standbyCompiled' | 'grayCompiled' | 'stringArena'; id: string }>,
): { compiledId: string; stringsId: string } {
  const compiledId = compiledAccountingId(index);
  const stringsId = stringsAccountingId(index);
  if (index.compiledByteLength > 0) {
    if (accountant.listEntries(layer).some((e) => e.id === compiledId)) {
      throw new Error(`DUPLICATE_ACCOUNTING_ID:${layer}:${compiledId}`);
    }
    accountant.allocate(layer, compiledId, index.compiledByteLength);
    accountingEntries.push({ layer, id: compiledId });
  }
  if (index.stringArenaByteLength > 0) {
    if (accountant.listEntries('stringArena').some((e) => e.id === stringsId)) {
      throw new Error(`DUPLICATE_ACCOUNTING_ID:stringArena:${stringsId}`);
    }
    accountant.allocate('stringArena', stringsId, index.stringArenaByteLength);
    accountingEntries.push({ layer: 'stringArena', id: stringsId });
  }
  return { compiledId, stringsId };
}

export function releaseLoadedLexiconAccounting(loaded: LoadedLexiconRegistry): number {
  if (typeof loaded.removeAccountingListener === 'function') loaded.removeAccountingListener();
  let freed = 0;
  for (const entry of loaded.accountingEntries) {
    freed += loaded.accountant.free(entry.layer, entry.id);
  }
  return freed;
}

export function loadLexiconRegistry(options: LoadLexiconRegistryOptions): LoadedLexiconRegistry {
  const useAjv = options.ajv !== false;
  const registryValidation = validateRegistry(options.registry, { ajv: useAjv });
  if (!registryValidation.ok) {
    throw new Error(`REGISTRY_VALIDATION_FAILED:${registryValidation.errors.join(';')}`);
  }
  const registry = options.registry as LexiconRegistry;

  const budgetPolicy = (options.budgetPolicy ?? DEFAULT_BUDGET_POLICY) as Readonly<Record<string, unknown>>;
  const budgetValidation = validateBudgetPolicy(budgetPolicy, { ajv: useAjv });
  if (!budgetValidation.ok) throw new Error(`BUDGET_POLICY_VALIDATION_FAILED:${budgetValidation.errors.join(';')}`);
  const budgetPolicyHash = computeBudgetPolicyHash(budgetPolicy);
  if (budgetPolicyHash !== registry.budgetPolicyHash) {
    throw new Error(`BUDGET_POLICY_HASH_MISMATCH:${registry.budgetPolicyHash}!=${budgetPolicyHash}`);
  }

  const rolloutPolicy = (options.rolloutPolicy ?? DEFAULT_ROLLOUT_POLICY) as Readonly<Record<string, unknown>>;
  const rolloutValidation = validateRolloutPolicy(rolloutPolicy, { ajv: useAjv });
  if (!rolloutValidation.ok) throw new Error(`ROLLOUT_POLICY_VALIDATION_FAILED:${rolloutValidation.errors.join(';')}`);
  const rolloutPolicyHash = computeRolloutPolicyHash(rolloutPolicy);

  // §8.7 TTL policy bound: expiresAt - createdAt must be positive (invalid clocks handled by select)
  // and must never exceed effectiveTtlMs = min(defaultTtlMs, maxTtlMs) from budgetPolicy.proposalStoreLimits.
  const proposalStoreLimitsRaw = budgetPolicy.proposalStoreLimits;
  const proposalStoreLimits = proposalStoreLimitsRaw && typeof proposalStoreLimitsRaw === 'object'
    ? proposalStoreLimitsRaw as Record<string, unknown>
    : null;
  const defaultTtlMs = proposalStoreLimits?.defaultTtlMs;
  const maxTtlMs = proposalStoreLimits?.maxTtlMs;
  if (typeof defaultTtlMs !== 'number' || !Number.isSafeInteger(defaultTtlMs) || defaultTtlMs <= 0
    || typeof maxTtlMs !== 'number' || !Number.isSafeInteger(maxTtlMs) || maxTtlMs <= 0) {
    throw new Error('BUDGET_POLICY_GRAY_TTL_INVALID');
  }
  const effectiveGrayTtlMs = Math.min(defaultTtlMs, maxTtlMs);
  for (const rec of registry.activeGray) {
    const created = rec.createdAtEpochMs;
    const expires = rec.expiresAtEpochMs;
    if (typeof created === 'number' && typeof expires === 'number' && Number.isFinite(created) && Number.isFinite(expires)) {
      const ttlSpan = expires - created;
      if (ttlSpan > effectiveGrayTtlMs) {
        throw new Error(`GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL:${rec.packId}:${ttlSpan}>${effectiveGrayTtlMs}`);
      }
    }
  }

  if (registry.mergeSemanticsVersion !== MERGE_SEMANTICS_VERSION) {
    throw new Error(`MERGE_SEMANTICS_VERSION_MISMATCH:${registry.mergeSemanticsVersion}`);
  }
  if (registry.fallbackCanonicalCompositionHash !== SEED_FALLBACK_CANONICAL_COMPOSITION_HASH) {
    throw new Error(`REGISTRY_FALLBACK_COMPOSITION_HASH_MISMATCH:${registry.fallbackCanonicalCompositionHash}`);
  }
  if (!Array.isArray(options.packs)) throw new Error('LOADER_PACKS_NOT_ARRAY');
  const packs = options.packs as readonly LexiconPack[];
  if (registry.activeCanonical.length > MAX_CANONICAL_PACKS_REGISTERED) throw new Error('MAX_CANONICAL_PACKS_REGISTERED_EXCEEDED');
  if (registry.activeGray.length > MAX_GRAY_PACKS_REGISTERED) throw new Error('MAX_GRAY_PACKS_REGISTERED_EXCEEDED');

  // P1-2: registration cap applies to the FULL packs input (active + standby), independent of includeStandby.
  // Duplicate pack identities are rejected fail-closed before any compilation/retention.
  const canonicalPackIdentities = new Set<string>();
  const grayPackIdentities = new Set<string>();
  for (const pack of packs) {
    if (!pack || typeof pack !== 'object') continue;
    if (pack.tier !== 'canonical' && pack.tier !== 'gray') continue;
    const identity = `${String(pack.packId)}@${String(pack.packVersion)}@${String(pack.contentHash)}`;
    if (pack.tier === 'canonical') {
      if (canonicalPackIdentities.has(identity)) {
        throw new Error(`DUPLICATE_CANONICAL_PACK_REGISTRATION:${identity}`);
      }
      canonicalPackIdentities.add(identity);
    } else {
      if (grayPackIdentities.has(identity)) {
        throw new Error(`DUPLICATE_GRAY_PACK_REGISTRATION:${identity}`);
      }
      grayPackIdentities.add(identity);
    }
  }
  if (canonicalPackIdentities.size > MAX_CANONICAL_PACKS_REGISTERED) {
    throw new Error(`MAX_CANONICAL_PACKS_REGISTERED_EXCEEDED:${canonicalPackIdentities.size}>${MAX_CANONICAL_PACKS_REGISTERED}`);
  }
  if (grayPackIdentities.size > MAX_GRAY_PACKS_REGISTERED) {
    throw new Error(`MAX_GRAY_PACKS_REGISTERED_EXCEEDED:${grayPackIdentities.size}>${MAX_GRAY_PACKS_REGISTERED}`);
  }

  // Resolve + validate active canonical packs and hash chain.
  const activeCanonicalPacks: LexiconPack[] = [];
  for (const record of registry.activeCanonical) {
    const recordLang = typeof record.lang === 'string' ? record.lang : '';
    if (!recordLang || !registry.canonicalEnabledLanguages.includes(recordLang)) {
      throw new Error(`UNKNOWN_CANONICAL_LANGUAGE:${recordLang}`);
    }
    const resolved = resolveCanonicalPackForRecord(packs, record);
    if (!resolved.pack) throw new Error(resolved.reason);
    if (resolved.reason) throw new Error(resolved.reason);
    const pack = resolved.pack;
    if (pack.tier !== 'canonical') throw new Error(`NON_CANONICAL_PACK_IN_REGISTRY:${pack.packId}`);
    if (!registry.canonicalEnabledLanguages.includes(pack.lang)) {
      throw new Error(`UNKNOWN_CANONICAL_PACK_LANGUAGE:${pack.lang}`);
    }
    if (pack.lang !== recordLang) throw new Error(`PACK_LANG_MISMATCH:${pack.packId}:${pack.lang}!=${recordLang}`);
    if (pack.compatibility.parserSemanticsHash !== registry.parserSemanticsHash) {
      throw new Error(`PARSER_SEMANTICS_HASH_MISMATCH:${pack.packId}`);
    }
    activeCanonicalPacks.push(pack);
  }
  const canonicalSetValidation = validatePackSet(activeCanonicalPacks, { ajv: useAjv, budgetPolicy });
  if (!canonicalSetValidation.ok) {
    throw new Error(`PACK_SET_VALIDATION_FAILED:${canonicalSetValidation.errors.join(';')}`);
  }
  const activeCanonicalRecords = activePackRecordsOf(activeCanonicalPacks);
  const registryRecords: LexiconPackRecord[] = registry.activeCanonical
    .map((r) => ({ packId: r.packId, packVersion: r.packVersion, contentHash: r.contentHash }))
    .sort(comparePackTuple);
  if (canonicalJsonStrict(activeCanonicalRecords) !== canonicalJsonStrict(registryRecords)) {
    throw new Error('ACTIVE_CANONICAL_RECORDS_MISMATCH');
  }
  const activeCompositionHash = computeActiveCompositionHashFromRecords(
    activeCanonicalRecords,
    registry.parserSemanticsHash,
    registry.mergeSemanticsVersion,
  );
  const seedRecords = activePackRecordsOf(SEED_PACKS);
  const seedEquivalent = canonicalJsonStrict(activeCanonicalRecords) === canonicalJsonStrict(seedRecords);
  if (seedEquivalent && activeCompositionHash !== registry.fallbackCanonicalCompositionHash) {
    throw new Error('SEED_COMPOSITION_HASH_ANCHOR_MISMATCH');
  }

  // Extra canonical packs (standby) validated individually.
  const activePackIds = new Set(activeCanonicalRecords.map((r) => `${r.packId}@${r.packVersion}@${r.contentHash}`));
  const standbyPacks: LexiconPack[] = [];
  for (const pack of packs) {
    if (!pack || pack.tier !== 'canonical') continue;
    if (activePackIds.has(`${pack.packId}@${pack.packVersion}@${pack.contentHash}`)) continue;
    if (typeof pack.lang !== 'string' || !registry.canonicalEnabledLanguages.includes(pack.lang)) {
      throw new Error(`UNKNOWN_CANONICAL_PACK_LANGUAGE:${String(pack.lang)}`);
    }
    const single = validatePack(pack, { ajv: useAjv, budgetPolicy });
    if (!single.ok) throw new Error(`STANDBY_PACK_VALIDATION_FAILED:${pack.packId}:${single.errors.join(';')}`);
    standbyPacks.push(pack);
  }

  // ActiveGray TTL filtering + GC list (nowEpochMs finite required; invalid clock evicts all).
  const activeGraySelection = selectActiveGrayForLoad(
    registry,
    (packId: string) => packs.find((p) => p && p.packId === packId),
    options.nowEpochMs,
  );
  const grayPacksKept: LexiconPack[] = [];
  for (const record of activeGraySelection.activeGray) {
    const pack = packs.find((p) => p && p.packId === record.packId);
    if (!pack) throw new Error(`GRAY_PACK_MISSING_AFTER_SELECTION:${record.packId}`);
    if (pack.tier !== 'gray') throw new Error(`NON_GRAY_PACK_IN_GRAY_REGISTRY:${pack.packId}`);
    if (!registry.grayObservationLanguages.includes(pack.lang)) {
      throw new Error(`GRAY_LANGUAGE_NOT_IN_GRAY_OBSERVATION_LANGUAGES:${pack.lang}`);
    }
    grayPacksKept.push(pack);
  }
  if (grayPacksKept.length > 0) {
    const grayValidation = validatePackSet(grayPacksKept, {
      ajv: useAjv,
      budgetPolicy,
      grayObservationLanguages: registry.grayObservationLanguages,
    });
    if (!grayValidation.ok) throw new Error(`GRAY_PACK_SET_VALIDATION_FAILED:${grayValidation.errors.join(';')}`);
  }

  // P1-4: any non-builtin local activation (non-seed canonical OR any activeGray record/pack) requires
  // machine integrity credential + mandatory deterministic structural proof rerun over canonical+gray actual bytes.
  let integrityVerification: VerifyMachineIntegrityCredentialResult | null = null;
  const hasActiveGrayActivation = registry.activeGray.length > 0 || grayPacksKept.length > 0;
  if (!seedEquivalent || hasActiveGrayActivation) {
    if (options.integrityCredential === undefined) {
      throw new Error('MACHINE_INTEGRITY_CREDENTIAL_REQUIRED');
    }
    const proofCandidatePacks = [...activeCanonicalPacks, ...grayPacksKept];
    const proofContext = buildLexiconCredentialProofContext(registry, {
      callerContext: options.context ?? null,
      standbyPacks,
    });
    const verifyOptions: VerifyMachineIntegrityCredentialOptions = {
      credential: options.integrityCredential,
      keyBytes: options.keyBytes,
      keyPath: options.keyPath,
      packHash: activeCompositionHash,
      parentHash: options.parentHash !== undefined ? options.parentHash : registry.fallbackCanonicalCompositionHash,
      parserSemanticsHash: registry.parserSemanticsHash,
      budgetPolicyHash,
      rolloutPolicyHash,
      validatorCodeVersion: options.validatorCodeVersion ?? VALIDATOR_CODE_VERSION,
      proofResultHash: options.proofResultHash,
      candidatePacks: proofCandidatePacks,
      context: proofContext,
      recomputeProofHash: options.recomputeProofHash,
      ajvCredentialValidate: options.ajvCredentialValidate,
    };
    integrityVerification = verifyMachineIntegrityCredential(verifyOptions);
    if (!integrityVerification.valid) {
      throw new Error(`MACHINE_INTEGRITY_CREDENTIAL_INVALID:${integrityVerification.failures.join(',')}`);
    }
  }

  const accountant = options.accountant ?? new ByteAccountant();
  const accountingEntries: Array<{ layer: 'activeCompiled' | 'standbyCompiled' | 'grayCompiled' | 'stringArena'; id: string }> = [];
  interface LiveIndexInfo {
    readonly layer: 'standbyCompiled' | 'grayCompiled';
    readonly compiledId: string;
    readonly stringsId: string;
    readonly index: CompiledPackIndex;
    readonly array: CompiledPackIndex[];
  }
  const liveIndexInfo = new Map<string, LiveIndexInfo>();
  const evictLiveIndex = (compiledId: string): void => {
    const info = liveIndexInfo.get(compiledId);
    if (!info) return;
    liveIndexInfo.delete(compiledId);
    const pos = info.array.indexOf(info.index);
    if (pos >= 0) info.array.splice(pos, 1);
    for (let i = accountingEntries.length - 1; i >= 0; i -= 1) {
      const entry = accountingEntries[i]!;
      if ((entry.layer === info.layer && entry.id === info.compiledId) || (entry.layer === 'stringArena' && entry.id === info.stringsId)) {
        accountingEntries.splice(i, 1);
      }
    }
    if (info.stringsId) accountant.free('stringArena', info.stringsId);
  };
  let removeAccountingListener: () => void = () => {};
  try {
  // Compile actual pack indexes via HashArena + StringArena and register in ByteAccountant.
  // Every retained index has a unique ledger id; LRU eviction callbacks remove strong references + string ledger together.
  removeAccountingListener = accountant.addEvictionListener((record) => {
    if (record.layer !== 'standbyCompiled' && record.layer !== 'grayCompiled') return;
    evictLiveIndex(record.id);
  });
  const compiledCanonical: CompiledPackIndex[] = [];
  for (const pack of activeCanonicalPacks) {
    const index = compilePackIndex(pack);
    allocateCompiledIndex(accountant, 'activeCompiled', index, accountingEntries);
    compiledCanonical.push(index);
  }
  const standbyCompiled: CompiledPackIndex[] = [];
  if (options.includeStandby !== false) {
    for (const pack of standbyPacks) {
      const index = compilePackIndex(pack);
      const ids = allocateCompiledIndex(accountant, 'standbyCompiled', index, accountingEntries);
      standbyCompiled.push(index);
      liveIndexInfo.set(ids.compiledId, {
        layer: 'standbyCompiled', compiledId: ids.compiledId, stringsId: ids.stringsId, index, array: standbyCompiled,
      });
    }
  }
  const compiledGray: CompiledPackIndex[] = [];
  for (const pack of grayPacksKept) {
    const index = compilePackIndex(pack);
    const ids = allocateCompiledIndex(accountant, 'grayCompiled', index, accountingEntries);
    compiledGray.push(index);
    liveIndexInfo.set(ids.compiledId, {
      layer: 'grayCompiled', compiledId: ids.compiledId, stringsId: ids.stringsId, index, array: compiledGray,
    });
  }

  // Evicted gray indexes are compiled, accounted, marked for GC and released via bounded GC cycle.
  let gcReleasedBytes = 0;
  for (const eviction of activeGraySelection.evicted) {
    const pack = packs.find((p) => p && p.packId === eviction.packId);
    if (!pack) continue;
    try {
      const index = compilePackIndex(pack);
      const gcEntries: Array<{ layer: 'activeCompiled' | 'standbyCompiled' | 'grayCompiled' | 'stringArena'; id: string }> = [];
      try {
        allocateCompiledIndex(accountant, 'grayCompiled', index, gcEntries);
      } catch {
        // If gray budget cannot fit evicted entry, nothing resident to release.
        for (const e of gcEntries) {
          try { accountant.free(e.layer, e.id); } catch { /* ignore cleanup */ }
        }
      }
      for (const e of gcEntries) {
        if (e.layer === 'grayCompiled') accountant.markForGc('grayCompiled', e.id);
        else accountant.free(e.layer, e.id);
      }
      const gcResult = accountant.runBoundedGcCycle();
      gcReleasedBytes += gcResult.freedBytes;
    } catch {
      // Invalid/tampered evicted pack still stays evicted; no resident bytes to release.
    }
  }

  const canonicalView = buildLexiconView(activeCanonicalPacks, {
    seedActiveRecords: registry.activeCanonical,
  });

  const loaded: LoadedLexiconRegistry = {
    registry,
    budgetPolicy,
    rolloutPolicy,
    budgetPolicyHash,
    rolloutPolicyHash,
    canonicalPacks: activeCanonicalPacks,
    activeCanonicalRecords,
    activeCompositionHash,
    canonicalView,
    compiledCanonical,
    standbyCompiled,
    activeGray: activeGraySelection.activeGray,
    grayPacks: grayPacksKept,
    compiledGray,
    evictedGray: activeGraySelection.evicted,
    gcReleasedBytes,
    seedEquivalent,
    accountant,
    accountingEntries,
    removeAccountingListener,
    integrityVerification,
  };
  if (typeof options.verifyActivationCredential === 'function') {
    let r: boolean | { valid: boolean };
    try { r = options.verifyActivationCredential({ loaded }); } catch { r = false; }
    const valid = r === true || (r !== null && typeof r === 'object' && r.valid === true);
    if (!valid) {
      releaseLoadedLexiconAccounting(loaded);
      throw new Error('ACTIVATION_CREDENTIAL_VERIFICATION_FAILED');
    }
  }
  return loaded;
  } catch (error) {
    removeAccountingListener();
    for (const entry of accountingEntries) {
      try { accountant.free(entry.layer, entry.id); } catch { /* ignore cleanup errors */ }
    }
    throw error;
  }
}

export const loadRegistry = loadLexiconRegistry;

export function loadSeedLexiconRuntime(options: {
  nowEpochMs?: number;
  accountant?: ByteAccountant;
  ajv?: boolean;
} = {}): LoadedLexiconRegistry {
  return loadLexiconRegistry({
    registry: SEED_REGISTRY,
    packs: SEED_PACKS,
    nowEpochMs: options.nowEpochMs ?? 0,
    accountant: options.accountant,
    ajv: options.ajv,
  });
}

export interface RollbackAnchor {
  readonly registry: unknown;
  readonly packs: readonly LexiconPack[];
  readonly budgetPolicy?: unknown;
  readonly rolloutPolicy?: unknown;
}

export function loadRollbackToLastVerifiedStableAnchor(
  anchor: RollbackAnchor,
  options: Omit<LoadLexiconRegistryOptions, 'registry' | 'packs' | 'budgetPolicy' | 'rolloutPolicy'> = {},
): LoadedLexiconRegistry {
  // Pure lexicon runtime swap only; never imports or touches graph/entity/outbox/storage write modules.
  return loadLexiconRegistry({
    ...options,
    registry: anchor.registry,
    packs: anchor.packs,
    budgetPolicy: anchor.budgetPolicy,
    rolloutPolicy: anchor.rolloutPolicy,
  });
}

export function loadRollbackToSeed(options: { nowEpochMs?: number; accountant?: ByteAccountant; ajv?: boolean } = {}): LoadedLexiconRegistry {
  return loadSeedLexiconRuntime(options);
}

export interface LexiconRuntimeLifecycleOptions {
  readonly dataDir?: string;
  readonly registryPath?: string;
  readonly packsDir?: string;
  readonly budgetPolicyPath?: string;
  readonly rolloutPolicyPath?: string;
  readonly nowEpochMs?: number;
  readonly now?: () => number;
  readonly ajv?: boolean;
  readonly includeStandby?: boolean;
  readonly integrityCredentialPath?: string;
  readonly integrityKeyPath?: string;
  readonly maxIntegrityKeyDir?: string;
}

export interface LexiconRuntimeLifecycleStats {
  readonly loaded: boolean;
  readonly registryVersion: string | null;
  readonly activeCanonicalCount: number;
  readonly activeGrayCount: number;
  readonly evictedGrayCount: number;
  readonly compiledCanonicalCount: number;
  readonly compiledGrayCount: number;
  readonly residentBytes: number;
  readonly usage: ReturnType<ByteAccountant['getUsage']> | null;
  readonly seedEquivalent: boolean | null;
  readonly fallbackReason: string | null;
}

export class LexiconRuntimeLifecycle {
  private readonly options: LexiconRuntimeLifecycleOptions;
  private readonly accountant: ByteAccountant;
  private loadedValue: LoadedLexiconRegistry | null = null;
  private fallbackReasonValue: string | null = null;

  constructor(options: LexiconRuntimeLifecycleOptions = {}) {
    this.options = options;
    this.accountant = new ByteAccountant();
  }

  private nowEpochMs(override?: number): number {
    if (override !== undefined) return override;
    if (this.options.nowEpochMs !== undefined) return this.options.nowEpochMs;
    if (typeof this.options.now === 'function') return this.options.now();
    return Date.now();
  }

  private readJsonFile(path: string): unknown {
    return JSON.parse(readFileSync(path, 'utf8'));
  }

  private loadFromOptions(nowEpochMsOverride?: number): LoadedLexiconRegistry {
    const nowEpochMs = this.nowEpochMs(nowEpochMsOverride);
    const dir = this.options.dataDir ?? null;
    const registryPath = this.options.registryPath ?? (dir ? join(dir, 'registry.json') : null);
    const packsDir = this.options.packsDir ?? (dir ? join(dir, 'packs') : null);
    const hasRegistryFile = registryPath !== null && existsSync(registryPath);
    if (!hasRegistryFile) {
      this.fallbackReasonValue = registryPath ? 'seed-default-no-registry-file' : 'seed-default';
      return loadSeedLexiconRuntime({ nowEpochMs, accountant: this.accountant, ajv: this.options.ajv });
    }
    const registry = this.readJsonFile(registryPath!);
    const packs: LexiconPack[] = [];
    if (packsDir && existsSync(packsDir)) {
      for (const name of readdirSync(packsDir).filter((f) => f.endsWith('.json')).sort()) {
        const parsed = this.readJsonFile(join(packsDir, name));
        if (Array.isArray(parsed)) packs.push(...parsed as LexiconPack[]);
        else packs.push(parsed as LexiconPack);
      }
    }
    const budgetPolicyPath = this.options.budgetPolicyPath ?? (dir ? join(dir, 'budget-policy.json') : null);
    const rolloutPolicyPath = this.options.rolloutPolicyPath ?? (dir ? join(dir, 'rollout-policy.json') : null);
    const budgetPolicy = budgetPolicyPath && existsSync(budgetPolicyPath) ? this.readJsonFile(budgetPolicyPath) : undefined;
    const rolloutPolicy = rolloutPolicyPath && existsSync(rolloutPolicyPath) ? this.readJsonFile(rolloutPolicyPath) : undefined;
    const credentialPath = this.options.integrityCredentialPath
      ?? (dir ? join(dir, 'integrity-credential.json') : null);
    const integrityCredential = credentialPath && existsSync(credentialPath) ? this.readJsonFile(credentialPath) : undefined;
    let keyPath = this.options.integrityKeyPath;
    if (!keyPath && this.options.maxIntegrityKeyDir && existsSync(this.options.maxIntegrityKeyDir)) {
      const keyDir = this.options.maxIntegrityKeyDir;
      const keyId = integrityCredential && typeof integrityCredential === 'object'
        && typeof (integrityCredential as Record<string, unknown>).keyId === 'string'
        ? String((integrityCredential as Record<string, unknown>).keyId)
        : null;
      if (keyId) {
        const candidate = join(keyDir, `${keyId}.key`);
        if (existsSync(candidate)) keyPath = candidate;
      }
    }
    if (!keyPath && dir && integrityCredential && typeof integrityCredential === 'object') {
      const keyId = (integrityCredential as Record<string, unknown>).keyId;
      if (typeof keyId === 'string') {
        const candidate = join(dir, 'keys', `${keyId}.key`);
        if (existsSync(candidate)) keyPath = candidate;
      }
    }
    this.fallbackReasonValue = null;
    return loadLexiconRegistry({
      registry,
      packs,
      nowEpochMs,
      budgetPolicy,
      rolloutPolicy,
      accountant: this.accountant,
      ajv: this.options.ajv,
      includeStandby: this.options.includeStandby,
      integrityCredential,
      keyPath,
      recomputeProofHash: optionsRecomputeStructuralProofHash,
    });
  }

  load(nowEpochMs?: number): LoadedLexiconRegistry {
    if (this.loadedValue) releaseLoadedLexiconAccounting(this.loadedValue);
    this.loadedValue = null;
    try {
      const loaded = this.loadFromOptions(nowEpochMs);
      this.loadedValue = loaded;
      return loaded;
    } catch (error) {
      // Fail-closed rollback to built-in seed when a local control-plane registry is invalid.
      this.fallbackReasonValue = `ROLLBACK_TO_SEED:${String((error as Error)?.message ?? error)}`;
      const seed = loadSeedLexiconRuntime({ nowEpochMs: this.nowEpochMs(nowEpochMs), accountant: this.accountant, ajv: this.options.ajv });
      this.loadedValue = seed;
      return seed;
    }
  }

  reload(nowEpochMs?: number): LoadedLexiconRegistry {
    return this.load(nowEpochMs);
  }

  rollbackToSeed(nowEpochMs?: number): LoadedLexiconRegistry {
    if (this.loadedValue) releaseLoadedLexiconAccounting(this.loadedValue);
    this.loadedValue = null;
    const seed = loadSeedLexiconRuntime({ nowEpochMs: this.nowEpochMs(nowEpochMs), accountant: this.accountant, ajv: this.options.ajv });
    this.loadedValue = seed;
    this.fallbackReasonValue = 'explicit-rollback-to-seed';
    return seed;
  }

  rollbackToAnchor(anchor: RollbackAnchor, nowEpochMs?: number): LoadedLexiconRegistry {
    if (this.loadedValue) releaseLoadedLexiconAccounting(this.loadedValue);
    this.loadedValue = null;
    const loaded = loadRollbackToLastVerifiedStableAnchor(anchor, {
      nowEpochMs: this.nowEpochMs(nowEpochMs),
      accountant: this.accountant,
      ajv: this.options.ajv,
    });
    this.loadedValue = loaded;
    return loaded;
  }

  getLoaded(): LoadedLexiconRegistry | null {
    return this.loadedValue;
  }

  getAccountant(): ByteAccountant {
    return this.accountant;
  }

  runGcCycle(): ByteAccountantGcResult {
    return this.accountant.runBoundedGcCycle();
  }

  getStats(): LexiconRuntimeLifecycleStats {
    const loaded = this.loadedValue;
    if (!loaded) {
      return {
        loaded: false,
        registryVersion: null,
        activeCanonicalCount: 0,
        activeGrayCount: 0,
        evictedGrayCount: 0,
        compiledCanonicalCount: 0,
        compiledGrayCount: 0,
        residentBytes: this.accountant.totalBytes,
        usage: null,
        seedEquivalent: null,
        fallbackReason: this.fallbackReasonValue,
      };
    }
    return {
      loaded: true,
      registryVersion: loaded.registry.registryVersion,
      activeCanonicalCount: loaded.activeCanonicalRecords.length,
      activeGrayCount: loaded.activeGray.length,
      evictedGrayCount: loaded.evictedGray.length,
      compiledCanonicalCount: loaded.compiledCanonical.length,
      compiledGrayCount: loaded.compiledGray.length,
      residentBytes: this.accountant.totalBytes,
      usage: this.accountant.getUsage(),
      seedEquivalent: loaded.seedEquivalent,
      fallbackReason: this.fallbackReasonValue,
    };
  }

  dispose(): number {
    if (!this.loadedValue) return 0;
    const freed = releaseLoadedLexiconAccounting(this.loadedValue);
    this.loadedValue = null;
    return freed;
  }
}

// Explicit named recompute hook (never omitted by loader; missing hook only tested via direct verifier call).
const optionsRecomputeStructuralProofHash = (candidatePacks: unknown, context?: unknown): string =>
  computeDeterministicStructuralProofHash(candidatePacks, context);

export function createLexiconRuntimeLifecycle(options: LexiconRuntimeLifecycleOptions = {}): LexiconRuntimeLifecycle {
  return new LexiconRuntimeLifecycle(options);
}

export function buildFullExampleRegistry(
  grayPacks: readonly LexiconPack[],
  options: { registryVersion?: string; grayObservationLanguages?: readonly string[]; ttlMs?: number } = {},
): LexiconRegistry {
  const ttl = Math.min(Math.max(options.ttlMs ?? 1_209_600_000, 1), 2_592_000_000);
  const activeGray: LexiconRegistryActivePack[] = grayPacks
    .filter((p) => p && p.tier === 'gray')
    .map((p) => {
      const builtAt = p.provenance && typeof p.provenance.builtAtEpochMs === 'number' ? p.provenance.builtAtEpochMs : 1;
      return {
        lang: p.lang,
        packId: p.packId,
        packVersion: p.packVersion,
        contentHash: p.contentHash,
        createdAtEpochMs: builtAt,
        expiresAtEpochMs: builtAt + ttl,
      };
    });
  const langs = options.grayObservationLanguages
    ? [...options.grayObservationLanguages]
    : [...new Set(grayPacks.map((p) => p.lang))];
  return {
    ...SEED_REGISTRY,
    registryVersion: options.registryVersion ?? '1.1.0',
    activeGray,
    grayObservationLanguages: langs,
  };
}

export function createLexiconEngineFromLoaded(
  loaded: LoadedLexiconRegistry,
  createEngine: (packs: readonly LexiconPack[], options: { registry: LexiconRegistry }) => unknown,
): unknown {
  return createEngine(loaded.canonicalPacks, { registry: loaded.registry });
}
