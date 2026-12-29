// Unified Lexicon U3 (G-U3-4/5) tests: proposal store quotas/TTL/gunzip, rollout state machine fault injection,
// 129th cohort overflow, restoreFromDisk attacks, storage zero-touch, P1-4 credential hooks and daemon orchestration.
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from '@jest/globals';
import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_ROLLOUT_POLICY,
  VALIDATOR_CODE_VERSION,
  computeBudgetPolicyHash,
  computeRolloutPolicyHash,
  computeDeterministicStructuralProofHash,
} from '../../src/sidecar/evidence/lexicon/pack-validator.js';
import {
  ProposalStore,
  openProposalStore,
} from '../../src/sidecar/evidence/lexicon/proposal-store.js';
import {
  PROPOSAL_SCHEMA_VERSION,
  validateProposalGate,
} from '../../src/sidecar/evidence/lexicon/proposal-gate.js';
import {
  RolloutStateMachine,
  createRolloutStateMachine,
  type RolloutComposition,
} from '../../src/sidecar/evidence/lexicon/rollout-state-machine.js';
import {
  PRODUCTION_AUTO_PROMOTE_POLICY_040,
  SelfLearningDaemon,
  createP14ActivationHook,
  createP14RollbackTargetHook,
  createSelfLearningDaemon,
  verifyIntegrityCredentialWithRequiredProofRerun,
} from '../../src/sidecar/evidence/lexicon/self-learning-daemon.js';
import {
  createMachineIntegrityCredential,
  generateLocalIntegrityKey,
  loadLocalIntegrityKey,
  verifyMachineIntegrityCredential,
} from '../../src/sidecar/evidence/lexicon/integrity-credential.js';
import {
  SEED_PACKS,
  SEED_REGISTRY,
} from '../../src/sidecar/evidence/lexicon/seed-packs.js';
import {
  NON_SEED_GRAMMAR_VERSION,
  activePackRecordsOf,
  computeActiveCompositionHashFromRecords,
  computePackContentHash,
  type LexiconPack,
} from '../../src/sidecar/evidence/lexicon/lexicon-view.js';
import { computeEquivalentWitnessFingerprints } from '../../src/sidecar/evidence/lexicon/direction-classifier.js';
import {
  buildProposalFromSandbox,
} from '../../src/sidecar/evidence/lexicon/self-learning-proposer.js';

const tempDirs: string[] = [];
function tempDir(prefix = 'mebular-u3-rollout-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function makeGrayPack(lang = 'fr', surface = 'bonjour'): Record<string, any> {
  const base = clone(SEED_PACKS[0]) as unknown as Record<string, any>;
  const pack: Record<string, any> = {
    schemaVersion: 'mebular-unified-lexicon-v1',
    packId: `${lang}-gray`, packVersion: '1.0.0', tier: 'gray', lang, script: 'Latin', indexMode: 'hash-arena', extendsPacks: [],
    compatibility: base.compatibility,
    budget: {
      maxEntries: 20000, maxTotalSurfaces: 40000, maxCanonicalBytes: 2097152, maxCompiledIndexBytes: 4194304,
      maxSurfaceCodePoints: 32, maxCjkSegmentationCodePoints: 1, maxTemplateNodes: 64, maxPatternLength: 64, maxTrieNodes: 131072,
    },
    entries: [{
      id: `gray.obs.${lang}.one`, version: '1.0.0', order: 0, lang, kind: 'observation-cue', category: `${lang}-gray-cue`,
      surfaces: [surface],
      match: { mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none', joinerPolicy: 'none', maxSurfaceCodePoints: 8, maxTokenSpan: 1 },
      tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' },
      polarity: 'neutral', role: 'NONE', priority: 100, budget: { maxSurfaces: 1, maxSurfaceCodePoints: 8, maxCanonicalBytes: 65536 },
      provenance: { origin: 'gray-auto', originClass: 'local-user-derived', sourceRef: 'local:test', evidenceHashes: [], createdAtEpochMs: 1000, license: 'not-applicable-local-derived' },
    }],
    provenance: { origin: 'gray-self-learning', sourceRef: 'local:test', builtAtEpochMs: 1000, parentContentHash: null, proposalHash: null, license: 'not-applicable-local-derived' },
    contentHash: '',
  };
  pack.contentHash = computePackContentHash(pack as unknown as LexiconPack);
  return pack;
}
function makeGrayProposalInput(surface: string, entryId: string, packId = 'fr-gray'): Record<string, any> {
  return {
    schemaVersion: PROPOSAL_SCHEMA_VERSION,
    proposalId: sha256Hex(`proposal-${surface}-${entryId}`),
    targetTier: 'gray',
    op: 'add-surfaces',
    target: { lang: 'fr', packId, category: 'fr-gray-cue', entryId },
    rationaleCode: 'noise-cue-observed',
    confidenceMilli: 500,
    impactHint: { directionClaim: 'unknown' },
    evidence: {
      sampleCount: 2, positiveCount: 1, negativeCount: 1, counterexampleCount: 0,
      sourceChunkRefs: [{ sourceChunkId: `c_${'b'.repeat(40)}`, contentHash: sha256Hex('s'), spanStart: 0, spanEnd: 4, quoteHash: sha256Hex('s') }],
      featureHashes: [sha256Hex('f')],
    },
    ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 1_209_600_000 },
    provenance: { producer: 'gray-auto-consolidator', modelDigest: 'local-sandbox-v1', promptTemplateHash: sha256Hex('p') },
    delta: { surfaces: [surface] },
  };
}

const SEED_COMPOSITION: RolloutComposition = {
  compositionHash: 'seed-composition-hash',
  grammarVersion: 'evidence-grammar-v4',
  grammarHash: 'grammar-hash',
  packRecords: [{ lang: 'en', packId: 'en-core', packVersion: '1.0.0', contentHash: 'h-en' }],
};
const CAND_COMPOSITION: RolloutComposition = {
  compositionHash: 'cand-composition-hash',
  grammarVersion: 'evidence-lexicon-v4',
  grammarHash: 'cand-composition-hash',
  packRecords: [{ packId: 'en-core', packVersion: '1.0.0', contentHash: 'h-en-2' }],
};
const CAND2_COMPOSITION: RolloutComposition = {
  compositionHash: 'cand2-composition-hash',
  grammarVersion: 'evidence-lexicon-v4',
  grammarHash: 'cand2-composition-hash',
  packRecords: [{ packId: 'en-core', packVersion: '1.0.0', contentHash: 'h-en-3' }],
};

function verifiedHookResult(ctx: Record<string, unknown>): Record<string, unknown> {
  const comp = [ctx.targetComposition, ctx.target, ctx.candidateComposition, ctx.candidate]
    .find((c): c is Record<string, unknown> => c !== null && typeof c === 'object' && !Array.isArray(c) && typeof (c as Record<string, unknown>).compositionHash === 'string');
  if (!comp || !Array.isArray(comp.packRecords)) return { valid: true };
  return {
    valid: true,
    verifiedComposition: {
      compositionHash: comp.compositionHash,
      ...(typeof comp.grammarVersion === 'string' ? { grammarVersion: comp.grammarVersion } : {}),
      ...(typeof comp.grammarHash === 'string' ? { grammarHash: comp.grammarHash } : {}),
      packRecords: comp.packRecords,
    },
  };
}

interface MachineHarness {
  machine: RolloutStateMachine;
  sales: { activationCalls: Array<Record<string, unknown>>; rollbackCalls: Array<Record<string, unknown>> };
  setActivation: (fn: (call: number, ctx: Record<string, unknown>) => unknown) => void;
  setRollback: (fn: (call: number, ctx: Record<string, unknown>) => unknown) => void;
  now: () => number;
  setNow: (v: number) => void;
  addNow: (ms: number) => void;
}

function makeMachine(options: {
  statePath?: string;
  seed?: RolloutComposition;
  activation?: ((call: number, ctx: Record<string, unknown>) => unknown) | null;
  rollback?: ((call: number, ctx: Record<string, unknown>) => unknown) | null;
  noHooks?: boolean;
  autoRestore?: boolean;
} = {}): MachineHarness {
  let now = 1_000_000;
  let activationFn: (call: number, ctx: Record<string, unknown>) => unknown = options.activation ?? ((_call, ctx) => verifiedHookResult(ctx));
  let rollbackFn: (call: number, ctx: Record<string, unknown>) => unknown = options.rollback ?? ((_call, ctx) => verifiedHookResult(ctx));
  const sales = { activationCalls: [] as Array<Record<string, unknown>>, rollbackCalls: [] as Array<Record<string, unknown>> };
  const cfg: Record<string, unknown> = {
    seedComposition: options.seed ?? SEED_COMPOSITION,
    now: () => now,
  };
  if (options.statePath) cfg.statePath = options.statePath;
  if (options.autoRestore !== undefined) cfg.autoRestore = options.autoRestore;
  if (!options.noHooks) {
    cfg.verifyActivationCredential = (ctx: Record<string, unknown>) => {
      sales.activationCalls.push(ctx);
      return activationFn(sales.activationCalls.length, ctx);
    };
    cfg.verifyRollbackTargetIntegrity = (ctx: Record<string, unknown>) => {
      sales.rollbackCalls.push(ctx);
      return rollbackFn(sales.rollbackCalls.length, ctx);
    };
  }
  const machine = createRolloutStateMachine(cfg as unknown as Parameters<typeof createRolloutStateMachine>[0]);
  return {
    machine,
    sales,
    setActivation: (fn) => { activationFn = fn; },
    setRollback: (fn) => { rollbackFn = fn; },
    now: () => now,
    setNow: (v) => { now = v; },
    addNow: (ms) => { now += ms; },
  };
}

function feedShadow(machine: RolloutStateMachine, count = 2000, valuePresent = 500, prefix = 's', now = 1_000_000): void {
  for (let i = 0; i < count; i += 1) {
    const res = machine.recordPairedObservation({
      inputHash: `${prefix}-${i}`,
      baselineOutcome: 'undecided',
      candidateOutcome: 'undecided',
      cohort: 'cohort-1',
      valuePresent: i < valuePresent,
    }, now);
    if (res.accepted !== true) throw new Error(`shadow observation rejected: ${JSON.stringify(res)}`);
  }
}

function promoteToCanaryStep0(h: MachineHarness, prefix = 's'): void {
  const start = h.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: `${prefix}-fp`, declaredParentCompositionHash: 'declared-parent' }, h.now());
  expect(start.accepted).toBe(true);
  feedShadow(h.machine, 2000, 500, prefix, h.now());
  const adv = h.machine.advance(h.now());
  expect(adv.action).toBe('rollout_promoted_to_canary_step0');
}

function feedCanaryStep(h: MachineHarness, eligible: number, dwellMs: number, prefix: string): void {
  for (let i = 0; i < eligible; i += 1) {
    const res = h.machine.recordPairedObservation({
      inputHash: `${prefix}-${i}`,
      baselineOutcome: 'undecided',
      candidateOutcome: 'undecided',
      cohort: 'cohort-1',
    }, h.now());
    if (res.accepted !== true) throw new Error(`canary observation rejected: ${JSON.stringify(res)}`);
  }
  h.addNow(dwellMs);
}

function promoteToActive(h: MachineHarness, candidate: RolloutComposition = CAND_COMPOSITION, prefix = 'p'): void {
  const start = h.machine.startRollout({ composition: candidate, fingerprint: `${prefix}-fp`, declaredParentCompositionHash: 'declared-parent' }, h.now());
  expect(start.accepted).toBe(true);
  feedShadow(h.machine, 2000, 500, `${prefix}-s`, h.now());
  expect(h.machine.advance(h.now()).action).toBe('rollout_promoted_to_canary_step0');
  feedCanaryStep(h, 1000, 600_000, `${prefix}-c0`);
  expect(h.machine.advance(h.now()).action).toBe('rollout_promoted_to_canary_step1');
  feedCanaryStep(h, 5000, 1_800_000, `${prefix}-c1`);
  expect(h.machine.advance(h.now()).action).toBe('rollout_promoted_to_canary_step2');
  feedCanaryStep(h, 10_000, 3_600_000, `${prefix}-c2`);
  expect(h.machine.advance(h.now()).action).toBe('promoted_to_active');
}

describe('G-U3-4 proposal store quotas/TTL/gunzip/atomic-0600 and rollout state machine fault injection', () => {
  it('persists sanitized proposals (hashes only, 0600) and enforces TTL/GC/items/dedup/day quotas for passed and failed proposals', async () => {
    const storeDir = tempDir('u3-store-');
    const store = new ProposalStore({ dir: storeDir, now: () => 2000 });
    const proposal = makeGrayProposalInput('bonjour', 'gray.obs.fr.one');
    const admitted = store.admitProposal(proposal, { nowEpochMs: 2000, gateOptions: { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] } });
    expect(admitted.ok).toBe(true);
    expect(admitted.stored).toBe(true);
    expect(admitted.record!.surfaceHashes).toHaveLength(1);
    expect(admitted.record!.surfaceHashes[0]).toMatch(/^[0-9a-f]{64}$/);
    const files = readdirSync(storeDir).filter((f) => f.endsWith('.json.gz'));
    expect(files).toHaveLength(1);
    const filePath = join(storeDir, files[0]!);
    if (process.platform !== 'win32') {
      // CD-U2-WIN32-POSIX-MODE-20261228: NTFS has no POSIX 0600/0700 bit semantics; keep strict checks on POSIX.
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
      expect(statSync(storeDir).mode & 0o777).toBe(0o700);
    }
    expect(existsSync(filePath)).toBe(true);
    expect(readdirSync(storeDir).some((f) => f.includes('.tmp-'))).toBe(false);
    // Sanitized persisted record contains no raw surface atom/source body.
    const reopened = await openProposalStore({ dir: storeDir, now: () => 3000 });
    expect(reopened.stats.count).toBe(1);
    expect(JSON.stringify(reopened.store.getRecords())).not.toContain('bonjour');
    expect(JSON.stringify(reopened.store.getRecords())).toContain(admitted.record!.surfaceHashes[0]!);
    // Failed proposals are stored under same TTL/quotas, with privacy keys stripped from persisted payload.
    const failedProposal = { ...makeGrayProposalInput('salut', 'gray.obs.fr.one'), quote: 'SECRET SOURCE SENTENCE' };
    const failed = reopened.store.admitProposal(failedProposal, { nowEpochMs: 4000, gateResult: validateProposalGate(failedProposal, { nowEpochMs: 4000 }) });
    expect(failed.ok).toBe(false);
    expect(failed.stored).toBe(true);
    expect(failed.record!.status).toBe('rejected');
    expect(JSON.stringify(reopened.store.getRecords())).not.toContain('SECRET SOURCE SENTENCE');
    expect(reopened.store.getRecords()).toHaveLength(2);
    // GC removes expired records.
    const gc = reopened.store.gc(1000 + 1_209_600_000);
    expect(gc.removed).toBe(2);
    expect(reopened.store.getRecords()).toHaveLength(0);
    // maxItems + maxPerDedupKeyItems + maxAdmissionsPerDay counters.
    const qDir = tempDir('u3-store-quota-');
    const quotaStore = new ProposalStore({ dir: qDir, now: () => 2000, limits: { maxItems: 2, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 3 } });
    const p1 = makeGrayProposalInput('un', 'gray.obs.fr.one');
    const p2 = makeGrayProposalInput('deux', 'gray.obs.fr.one');
    const p3 = makeGrayProposalInput('trois', 'gray.obs.fr.one');
    const p4 = makeGrayProposalInput('quatre', 'gray.obs.fr.one');
    const gateOpts = { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] };
    expect(quotaStore.admitProposal(p1, { nowEpochMs: 2000, gateOptions: gateOpts }).stored).toBe(true);
    const dup = quotaStore.admitProposal(p1, { nowEpochMs: 2000, gateOptions: gateOpts });
    expect(dup.stored).toBe(false);
    expect(dup.reason).toBe('PROPOSAL_DEDUP_KEY_LIMIT_EXCEEDED');
    expect(quotaStore.admitProposal(p2, { nowEpochMs: 2000, gateOptions: gateOpts }).stored).toBe(true);
    const full = quotaStore.admitProposal(p3, { nowEpochMs: 2000, gateOptions: gateOpts });
    expect(full.stored).toBe(false);
    expect(full.reason).toBe('PROPOSAL_STORE_MAX_ITEMS_EXCEEDED');
    // Day admission quota enforced with separate store/maxItems=10/maxAdmissionsPerDay=2.
    const dayDir = tempDir('u3-store-day-');
    const dayStore = new ProposalStore({ dir: dayDir, now: () => 2000, limits: { maxItems: 10, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 2 } });
    expect(dayStore.admitProposal(p1, { nowEpochMs: 2000, gateOptions: gateOpts }).stored).toBe(true);
    expect(dayStore.admitProposal(p2, { nowEpochMs: 2000, gateOptions: gateOpts }).stored).toBe(true);
    const overDay = dayStore.admitProposal(p3, { nowEpochMs: 2000, gateOptions: gateOpts });
    expect(overDay.stored).toBe(false);
    expect(overDay.reason).toBe('MAX_ADMISSIONS_PER_DAY_EXCEEDED');
    // Next day accepted.
    expect(dayStore.admitProposal(p4, { nowEpochMs: 86_400_000 + 2000, gateOptions: gateOpts }).stored).toBe(true);
    // Cooldown/quarantine records use same quota/TTL rules.
    const cq = quotaStore.recordCooldown(p4, 'fp-cooldown', 2000);
    expect(cq.stored).toBe(false); // item cap full
    // TTL validation rules on gate: default 14d/max 30d; expired rejected; >max rejected.
    expect(PROPOSAL_SCHEMA_VERSION).toBe('unified-lexicon-proposal-v1');
    expect((DEFAULT_BUDGET_POLICY.proposalStoreLimits as Record<string, number>).defaultTtlMs).toBe(1_209_600_000);
    expect((DEFAULT_BUDGET_POLICY.proposalStoreLimits as Record<string, number>).maxTtlMs).toBe(2_592_000_000);
    expect(validateProposalGate({ ...p1, ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 2_592_000_001 } }, { nowEpochMs: 2000, ajv: false }).ok).toBe(false);
  }, 60_000);

  it('uses streaming bounded gunzip for segments (no gunzipSync) and splits segments under 1MiB with disk/live limits', async () => {
    const dir = tempDir('u3-store-seg-');
    const store = new ProposalStore({ dir, now: () => 2000, limits: { maxUncompressedSegmentBytes: 3000, maxItems: 20, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 20 } });
    const gateOpts = { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] };
    for (let i = 0; i < 6; i += 1) {
      const surface = ['un', 'deux', 'trois', 'quatre', 'cinq', 'six'][i]!;
      const proposal = makeGrayProposalInput(surface, 'gray.obs.fr.one');
      proposal.proposalId = sha256Hex(`seg-${i}`);
      const res = store.admitProposal(proposal, { nowEpochMs: 2000, gateOptions: gateOpts });
      expect(res.stored).toBe(true);
    }
    const files = readdirSync(dir).filter((f) => f.endsWith('.json.gz'));
    expect(files.length).toBeGreaterThan(1);
    const loaded = await openProposalStore({ dir, now: () => 3000, limits: { maxUncompressedSegmentBytes: 3000, maxItems: 20, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 20 } });
    expect(loaded.stats.count).toBe(6);
    expect(loaded.stats.segmentCount).toBe(files.length);
    expect(loaded.stats.uncompressedBytes).toBeLessThanOrEqual(6 * 3000);
    // Gunzip bomb segment > 1 MiB must be rejected with exact streaming code, never gunzipSync.
    const bombDir = tempDir('u3-store-bomb-');
    writeFileSync(join(bombDir, 'proposals-000000.json.gz'), gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x61)));
    const bombStore = new ProposalStore({ dir: bombDir, now: () => 2000 });
    await expect(bombStore.load()).rejects.toMatchObject({ code: 'GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED' });
    // Compressed disk limit.
    const diskDir = tempDir('u3-store-disk-');
    const diskStore = new ProposalStore({ dir: diskDir, now: () => 2000, limits: { maxDiskBytesCompressed: 10 } });
    const oversize = diskStore.admitProposal(makeGrayProposalInput('bonjour', 'gray.obs.fr.one'), { nowEpochMs: 2000, gateOptions: gateOpts });
    expect(oversize.stored).toBe(false);
    expect(oversize.reason).toBe('PROPOSAL_STORE_DISK_LIMIT_EXCEEDED');
    // Corrupted checksum fails closed on load.
    const corruptDir = tempDir('u3-store-corrupt-');
    const corruptStore = new ProposalStore({ dir: corruptDir, now: () => 2000 });
    expect(corruptStore.admitProposal(makeGrayProposalInput('bonjour', 'gray.obs.fr.one'), { nowEpochMs: 2000, gateOptions: gateOpts }).stored).toBe(true);
    const corruptFile = join(corruptDir, readdirSync(corruptDir).find((f) => f.endsWith('.json.gz'))!);
    const raw = JSON.parse(gunzipSync(readFileSync(corruptFile)).toString('utf8')) as Array<Record<string, any>>;
    raw[0]!.fingerprint = 'tampered';
    writeFileSync(corruptFile, gzipSync(Buffer.from(JSON.stringify(raw), 'utf8')));
    await expect(new ProposalStore({ dir: corruptDir, now: () => 2000 }).load()).rejects.toMatchObject({ code: 'PROPOSAL_STORE_CORRUPT' });
  }, 60_000);

  it('promotes shadow -> canary 10/100/500 -> active with three activation rechecks and updates stable anchor only after full pass', () => {
    const h = makeMachine();
    promoteToActive(h);
    expect(h.sales.activationCalls.map((c) => c.phase)).toEqual(['pre_shadow', 'pre_canary_step0', 'pre_active_switch']);
    expect(h.machine.state).toBe('idle');
    expect(h.machine.activeCompositionHash).toBe(CAND_COMPOSITION.compositionHash);
    expect(h.machine.lastVerifiedStableAnchor.compositionHash).toBe(CAND_COMPOSITION.compositionHash);
    expect(h.machine.lastHealthySinceEpochMs).toBe(h.now());
    expect(h.machine.auditJournalTail.map((a) => a.event)).toEqual(expect.arrayContaining([
      'rollout_enter_shadow', 'rollout_promoted_to_canary_step0', 'rollout_promoted_to_canary_step1',
      'rollout_promoted_to_canary_step2', 'rollout_promoted_to_active',
    ]));
    // Unpaired aggregate comparison is always rejected and increments nothing.
    const before = JSON.stringify(h.machine.getSnapshot());
    expect(h.machine.recordUnpairedAggregateComparison({ baselineDirectRate: 0.9, candidateDirectRate: 0.8 })).toEqual({
      accepted: false, reason: 'UNPAIRED_AGGREGATE_RATIO_REJECTED_USE_SAME_INPUT_PAIRS',
    });
    expect(JSON.stringify(h.machine.getSnapshot())).toBe(before);
  }, 60_000);

  it('fails closed on missing/invalid hooks and blocks promotion when pre-canary or pre-active recheck fails', () => {
    const noHooksStart = makeMachine({ noHooks: true });
    const rejectedStart = noHooksStart.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'no-hook' }, noHooksStart.now());
    expect(rejectedStart.ok).toBe(false);
    expect(rejectedStart.action).toBe('rollout_rejected_activation_credential');
    expect(rejectedStart.reason).toBe('ACTIVATION_CREDENTIAL_VERIFICATION_FAILED');
    expect(rejectedStart.failures).toContain('MISSING_VERIFY_ACTIVATION_CREDENTIAL_HOOK');
    expect(noHooksStart.machine.state).toBe('idle');
    // Default rollback hook fail-closed even without injected hooks.
    const blockedDefaultRollback = noHooksStart.machine.rollback('MANUAL', { nowEpochMs: noHooksStart.now() });
    expect(blockedDefaultRollback.ok).toBe(false);
    expect(blockedDefaultRollback.reason).toBe('ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED');
    expect(blockedDefaultRollback.targetNotWrittenToActive).toBe(true);
    expect(noHooksStart.machine.state).toBe('circuit_open');
    expect(noHooksStart.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    // Strict valid===true: {}, null, throw, boolean true all invalid.
    for (const badReturn of [() => ({}), () => null, () => { throw new Error('hook boom'); }, () => true]) {
      const h = makeMachine({ activation: badReturn });
      const r = h.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'fp-bad-hook' }, h.now());
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('ACTIVATION_CREDENTIAL_VERIFICATION_FAILED');
    }
    // Pre-canary recheck failure isolates candidate in shadow (active unchanged).
    const preCanary = makeMachine({ activation: (n) => ({ valid: n < 2 }) });
    preCanary.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'fp-pre-canary' }, preCanary.now());
    feedShadow(preCanary.machine, 2000, 500, 'pc', preCanary.now());
    const blockedCanary = preCanary.machine.advance(preCanary.now());
    expect(blockedCanary.action).toBe('shadow_isolated_candidate');
    expect(blockedCanary.trigger).toBe('CANDIDATE_RECHECK_FAILED_PRE_CANARY');
    expect(preCanary.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(preCanary.machine.state).toBe('idle');
    expect(preCanary.machine.quarantineUntilByFingerprint['fp-pre-canary']).toBeGreaterThan(preCanary.now());
    // Pre-active recheck failure blocks final active pointer switch.
    const preActive = makeMachine({ activation: (n) => ({ valid: n < 3 }) });
    preActive.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'fp-pre-active' }, preActive.now());
    feedShadow(preActive.machine, 2000, 500, 'pa-s', preActive.now());
    expect(preActive.machine.advance(preActive.now()).action).toBe('rollout_promoted_to_canary_step0');
    feedCanaryStep(preActive, 1000, 600_000, 'pa-c0');
    expect(preActive.machine.advance(preActive.now()).action).toBe('rollout_promoted_to_canary_step1');
    feedCanaryStep(preActive, 5000, 1_800_000, 'pa-c1');
    expect(preActive.machine.advance(preActive.now()).action).toBe('rollout_promoted_to_canary_step2');
    feedCanaryStep(preActive, 10_000, 3_600_000, 'pa-c2');
    const blocked = preActive.machine.advance(preActive.now());
    expect(blocked.ok).toBe(false);
    expect(blocked.action).toBe('promotion_blocked_recheck_failed');
    expect(blocked.promotionBlocked).toBe(true);
    expect(preActive.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(preActive.machine.lastVerifiedStableAnchor.compositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(preActive.machine.state).toBe('idle');
    expect(preActive.sales.activationCalls.map((c) => c.phase)).toEqual(['pre_shadow', 'pre_canary_step0', 'pre_active_switch']);
  }, 120_000);

  it('verifies rollback target integrity unconditionally before writing active; blocks to circuit maxOpen and restores anchor/direct seed rules', () => {
    // Rollback from canary with declared parent different from stable anchor -> restores lastVerifiedStableAnchor (seed), not declared parent.
    const h = makeMachine();
    promoteToCanaryStep0(h, 'rb');
    h.setRollback(() => ({ valid: true }));
    const rolled = h.machine.rollback('MANUAL_ROLLBACK', { nowEpochMs: h.now() });
    expect(rolled.ok).toBe(true);
    expect(rolled.action).toBe('rollback_executed');
    expect(rolled.rollbackTargetKind).toBe('last_verified_stable_anchor');
    expect(rolled.targetCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(h.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(h.machine.lastVerifiedStableAnchor.compositionHash).toBe(SEED_COMPOSITION.compositionHash);
    const rbCall = h.sales.rollbackCalls.at(-1)!;
    expect(rbCall.targetKind).toBe('last_verified_stable_anchor');
    expect(rbCall.declaredParentCompositionHash).toBe('declared-parent');
    expect(h.machine.quarantineUntilByFingerprint['rb-fp']).toBeGreaterThan(h.now());
    // Blocked rollback target integrity: never writes target, quarantines, opens circuit to maxOpenMs.
    const h2 = makeMachine();
    promoteToActive(h2, CAND_COMPOSITION, 'blk');
    const activeBefore = h2.machine.activeCompositionHash;
    const nowBefore = h2.now();
    h2.setRollback(() => ({ valid: false, failures: ['TAMPERED_TARGET'] }));
    const blocked = h2.machine.rollback('MANUAL_BLOCKED', { nowEpochMs: nowBefore, fingerprint: 'fp-blocked' });
    expect(blocked.ok).toBe(false);
    expect(blocked.action).toBe('rollback_blocked_target_integrity_failed');
    expect(blocked.reason).toBe('ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED');
    expect(blocked.targetNotWrittenToActive).toBe(true);
    expect(h2.machine.activeCompositionHash).toBe(activeBefore);
    expect(h2.machine.state).toBe('circuit_open');
    expect(h2.machine.circuitOpenUntilEpochMs).toBe(nowBefore + 604_800_000);
    expect(h2.machine.quarantineUntilByFingerprint['fp-blocked']).toBeGreaterThan(nowBefore);
    // Invalid hook shapes never write active.
    for (const bad of [() => ({}), () => null, () => { throw new Error('x'); }, () => true]) {
      const hs = makeMachine();
      hs.setRollback(bad);
      const r = hs.machine.rollback('BAD_HOOK', { nowEpochMs: hs.now() });
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED');
      expect(hs.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    }
    // Cumulative drift/steps exceeding seed budget rollback directly to builtin seed, not intermediate stable anchor.
    const h3 = makeMachine();
    promoteToActive(h3, CAND_COMPOSITION, 'anchor1');
    expect(h3.machine.lastVerifiedStableAnchor.compositionHash).toBe(CAND_COMPOSITION.compositionHash);
    h3.machine.startRollout({ composition: CAND2_COMPOSITION, fingerprint: 'drift-fp' }, h3.now());
    feedShadow(h3.machine, 2000, 500, 'drift-s', h3.now());
    expect(h3.machine.advance(h3.now()).action).toBe('rollout_promoted_to_canary_step0');
    const driftRollback = h3.machine.reportCumulativeDrift({ cumulativeDriftFromSeedPermille: 51 }, h3.now());
    expect(driftRollback.ok).toBe(true);
    expect(driftRollback.trigger).toBe('CUMULATIVE_DRIFT_FROM_SEED_EXCEEDED');
    expect(driftRollback.rollbackTargetKind).toBe('builtin_seed_direct');
    expect(h3.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(h3.machine.lastVerifiedStableAnchor.compositionHash).toBe(CAND_COMPOSITION.compositionHash);
    // Tightening steps > 32 also direct seed.
    const h4 = makeMachine();
    promoteToActive(h4, CAND_COMPOSITION, 'anchor2');
    h4.machine.startRollout({ composition: CAND2_COMPOSITION, fingerprint: 'steps-fp' }, h4.now());
    feedShadow(h4.machine, 2000, 500, 'steps-s', h4.now());
    expect(h4.machine.advance(h4.now()).action).toBe('rollout_promoted_to_canary_step0');
    const stepsRollback = h4.machine.reportCumulativeDrift({ cumulativeTighteningStepsFromSeed: 33 }, h4.now());
    expect(stepsRollback.trigger).toBe('CUMULATIVE_TIGHTENING_STEPS_FROM_SEED_EXCEEDED');
    expect(stepsRollback.rollbackTargetKind).toBe('builtin_seed_direct');
    expect(h4.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
  }, 120_000);

  it('triggers all 8 immediate fault-injection groups (upward move, invariant, cohort, paired drop, latency, arraybuffer, canary wall/samples, shadow timeout/cpu/queue)', () => {
    // 1. Upward permission lattice move (shadow isolate + canary rollback).
    const upShadow = makeMachine();
    upShadow.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'up-shadow' }, upShadow.now());
    const upRes = upShadow.machine.recordPairedObservation({ inputHash: 'u1', baselineOutcome: 'undecided', candidateOutcome: 'direct', cohort: 'c' }, upShadow.now());
    expect(upRes.trigger).toBe('UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE');
    expect(upRes.action).toBe('shadow_isolated_candidate');
    expect(upShadow.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(upShadow.machine.state).toBe('idle');
    const upCanary = makeMachine();
    promoteToCanaryStep0(upCanary, 'upc');
    const upCanaryRes = upCanary.machine.recordPairedObservation({ inputHash: 'u2', baselineOutcome: 'not_direct', candidateOutcome: 'direct', cohort: 'c' }, upCanary.now());
    expect(upCanaryRes.trigger).toBe('UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE');
    expect(upCanaryRes.action).toBe('rollback_executed');
    expect(upCanary.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    // 2. Canonical invariant breach immediate.
    const inv = makeMachine();
    promoteToCanaryStep0(inv, 'inv');
    const invRes = inv.machine.recordPairedObservation({ inputHash: 'i1', baselineOutcome: 'direct', candidateOutcome: 'direct', canonicalInvariantBreach: true, cohort: 'c' }, inv.now());
    expect(invRes.trigger).toBe('CANONICAL_INVARIANT_BREACH_IMMEDIATE');
    expect(invRes.action).toBe('rollback_executed');
    // 3. Cohort direct->non-direct >20 permille at baseline>=200 samples.
    const coh = makeMachine();
    promoteToCanaryStep0(coh, 'coh');
    let cohortRes: Record<string, unknown> | null = null;
    for (let i = 0; i < 195; i += 1) {
      coh.machine.recordPairedObservation({ inputHash: `ch-${i}`, baselineOutcome: 'direct', candidateOutcome: 'direct', cohort: 'bad-cohort' }, coh.now());
    }
    for (let i = 0; i < 5; i += 1) {
      cohortRes = coh.machine.recordPairedObservation({ inputHash: `ch-lost-${i}`, baselineOutcome: 'direct', candidateOutcome: 'not_direct', cohort: 'bad-cohort' }, coh.now());
    }
    expect(cohortRes!.trigger).toBe('COHORT_DIRECT_TO_NON_DIRECT_LOSS_EXCEEDED');
    expect(cohortRes!.action).toBe('rollback_executed');
    // 4. Paired direct rate drop thresholds (spread across unique cohorts to avoid cohort trigger).
    const drop = makeMachine();
    promoteToCanaryStep0(drop, 'drop');
    let dropRes: Record<string, unknown> | null = null;
    for (let i = 0; i < 50; i += 1) {
      drop.machine.recordPairedObservation({ inputHash: `d-ok-${i}`, baselineOutcome: 'direct', candidateOutcome: 'direct', cohort: `ok-${i}` }, drop.now());
    }
    for (let i = 0; i < 50; i += 1) {
      const res = drop.machine.recordPairedObservation({ inputHash: `d-lost-${i}`, baselineOutcome: 'direct', candidateOutcome: 'not_direct', cohort: `bad-${i}` }, drop.now());
      if (res.trigger === 'PAIRED_DIRECT_RATE_DROP_THRESHOLD') { dropRes = res; break; }
    }
    expect(dropRes!.trigger).toBe('PAIRED_DIRECT_RATE_DROP_THRESHOLD');
    expect(dropRes!.action).toBe('rollback_executed');
    // 5. Latency median regression consecutive 2 windows.
    const lat = makeMachine();
    promoteToCanaryStep0(lat, 'lat');
    const firstWindow = lat.machine.recordLatencyWindow({ baselineMedianMicros: 10_000, candidateMedianMicros: 15_000 }, lat.now());
    expect(firstWindow.breach).toBe(true);
    expect(firstWindow.trigger).toBeNull();
    const secondWindow = lat.machine.recordLatencyWindow({ baselineMedianMicros: 10_000, candidateMedianMicros: 15_000 }, lat.now());
    expect(secondWindow.trigger).toBe('LATENCY_MEDIAN_REGRESSION_CONSECUTIVE_WINDOWS');
    expect(secondWindow.action).toBe('rollback_executed');
    // 6. ArrayBuffer total > 32 MiB.
    const ab = makeMachine();
    promoteToCanaryStep0(ab, 'ab');
    const abRes = ab.machine.reportArrayBufferBytes(33_554_433, ab.now());
    expect(abRes.trigger).toBe('LEXICON_ARRAY_BUFFER_BUDGET_EXCEEDED');
    expect(abRes.action).toBe('rollback_executed');
    // 7. Canary total wall > 24h and step maxDwell insufficient samples.
    const wall = makeMachine();
    promoteToCanaryStep0(wall, 'wall');
    wall.addNow(86_400_001);
    const wallRes = wall.machine.advance(wall.now());
    expect(wallRes.trigger).toBe('CANARY_TOTAL_WALL_EXCEEDED');
    expect(wallRes.action).toBe('rollback_executed');
    const dwell = makeMachine();
    promoteToCanaryStep0(dwell, 'dwell');
    dwell.addNow(21_600_001);
    const dwellRes = dwell.machine.advance(dwell.now());
    expect(dwellRes.trigger).toBe('CANARY_STEP_MAX_DWELL_EXCEEDED');
    expect(dwellRes.action).toBe('rollback_executed');
    // 8. Shadow timeout (cooldown, active unchanged), CPU per decision, queue capacity.
    const timeout = makeMachine();
    timeout.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'timeout-fp' }, timeout.now());
    feedShadow(timeout.machine, 100, 100, 'to', timeout.now());
    timeout.addNow(86_400_001);
    const timeoutRes = timeout.machine.advance(timeout.now());
    expect(timeoutRes.action).toBe('shadow_abandoned_timeout');
    expect(timeoutRes.trigger).toBe('SHADOW_SAMPLE_INSUFFICIENT_TIMEOUT');
    expect(timeout.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(timeout.machine.cooldownUntilByFingerprint['timeout-fp']).toBeGreaterThan(timeout.now());
    expect(timeout.machine.quarantineUntilByFingerprint['timeout-fp']).toBeUndefined();
    const cpu = makeMachine();
    cpu.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'cpu-fp' }, cpu.now());
    const cpuRes = cpu.machine.recordPairedObservation({ inputHash: 'cpu1', baselineOutcome: 'undecided', candidateOutcome: 'undecided', shadowCpuMs: 3.5, cohort: 'c' }, cpu.now());
    expect(cpuRes.trigger).toBe('SHADOW_CPU_MS_PER_DECISION_EXCEEDED');
    expect(cpuRes.action).toBe('shadow_isolated_candidate');
    const queue = makeMachine();
    queue.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'queue-fp' }, queue.now());
    const queueRes = queue.machine.recordPairedObservation({ inputHash: 'q1', baselineOutcome: 'undecided', candidateOutcome: 'undecided', queueDepth: 65, cohort: 'c' }, queue.now());
    expect(queueRes.trigger).toBe('SHADOW_QUEUE_CAPACITY_EXCEEDED');
  }, 180_000);

  it('fails closed on the 129th cohort in shadow and canary without undercounting global totals', () => {
    // Shadow overflow -> idle, active unchanged, quarantine, global totals include all 129 observations.
    const shadow = makeMachine();
    shadow.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'cohort-overflow-shadow' }, shadow.now());
    let shadowLast: Record<string, unknown> | null = null;
    for (let i = 0; i < 129; i += 1) {
      shadowLast = shadow.machine.recordPairedObservation({
        inputHash: `co-${i}`, baselineOutcome: 'direct', candidateOutcome: 'direct', cohort: `cohort-${i}`,
      }, shadow.now());
    }
    expect(shadowLast!.trigger).toBe('COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED');
    expect(shadowLast!.action).toBe('shadow_isolated_candidate');
    expect(shadow.machine.state).toBe('idle');
    expect(shadow.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(shadow.machine.quarantineUntilByFingerprint['cohort-overflow-shadow']).toBeGreaterThan(shadow.now());
    expect(shadow.machine.lastRolloutEndSummary).toMatchObject({
      totalBaselineDirect: 129,
      totalLostDirectToNonDirect: 0,
      overflowCohortObservations: 1,
      trackedCohorts: 128,
    });
    expect(shadow.machine.getSnapshot().quarantineUntilByFingerprint).toHaveProperty('cohort-overflow-shadow');
    // Canary overflow -> immediate rollback, final counts include all observations (no silent totalLost=0).
    const canary = makeMachine();
    promoteToCanaryStep0(canary, 'cohort-overflow-canary');
    let canaryLast: Record<string, unknown> | null = null;
    for (let i = 0; i < 140; i += 1) {
      const res = canary.machine.recordPairedObservation({
        inputHash: `cc-${i}`,
        baselineOutcome: i === 0 ? 'direct' : 'undecided',
        candidateOutcome: i === 0 ? 'not_direct' : 'undecided',
        cohort: `ccohort-${i}`,
      }, canary.now());
      if (res.trigger === 'COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED') { canaryLast = res; break; }
    }
    expect(canaryLast!.trigger).toBe('COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED');
    expect(canaryLast!.action).toBe('rollback_executed');
    expect(canary.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    const summary = canary.machine.lastRolloutEndSummary!;
    expect(summary.overflowCohortObservations).toBe(1);
    expect(summary.trackedCohorts).toBe(128);
    expect(summary.totalBaselineDirect).toBeGreaterThanOrEqual(1);
    expect(summary.totalLostDirectToNonDirect).toBe(1);
    expect(summary.totalPairedObservations).toBeGreaterThanOrEqual(129);
  }, 120_000);

  it('handles cooldown/quarantine rejection, circuit breaker backoff/half-open probe/healthy reset and cooldown expiry', () => {
    const h = makeMachine();
    // Rejected proposal cooldown blocks start; expires after 24h.
    h.machine.recordRejectedProposal('fp-cool', h.now());
    const coolReject = h.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'fp-cool' }, h.now());
    expect(coolReject.ok).toBe(false);
    expect(coolReject.reason).toBe('DELTA_IN_COOLDOWN');
    const afterCool = h.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'fp-cool' }, h.now() + 86_400_000);
    expect(afterCool.ok).toBe(true);
    h.machine.rollback('COOL_TEST', { nowEpochMs: h.now() + 86_400_000 });
    const quarantined = h.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'fp-cool' }, h.now() + 86_401_000);
    expect(quarantined.ok).toBe(false);
    expect(quarantined.reason).toBe('DELTA_IN_QUARANTINE');
    // Circuit breaker: 3 rollbacks in 24h window -> open 24h (backoff=1), half-open one probe fail -> 48h (backoff=2).
    const cb = makeMachine();
    for (let i = 0; i < 3; i += 1) {
      const r = cb.machine.rollback(`RB-${i}`, { nowEpochMs: cb.now() });
      expect(r.ok).toBe(true);
      cb.addNow(1000);
    }
    expect(cb.machine.state).toBe('circuit_open');
    expect(cb.machine.consecutiveBackoffs).toBe(1);
    expect(cb.machine.circuitOpenUntilEpochMs).toBe(cb.now() - 1000 + 86_400_000);
    const blockedStart = cb.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'circuit-fp' }, cb.now());
    expect(blockedStart.reason).toBe('CIRCUIT_OPEN');
    cb.setNow(cb.machine.circuitOpenUntilEpochMs);
    cb.machine.advance(cb.now());
    expect(cb.machine.state).toBe('half_open');
    cb.machine.halfOpenProbesUsed = 1;
    const halfLimit = cb.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'half-fp' }, cb.now());
    expect(halfLimit.reason).toBe('HALF_OPEN_PROBE_LIMIT_REACHED');
    cb.machine.halfOpenProbesUsed = 0;
    const probe = cb.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'half-fp' }, cb.now());
    expect(probe.accepted).toBe(true);
    expect(probe.wasHalfOpen).toBe(true);
    const probeFail = cb.machine.recordPairedObservation({ inputHash: 'probe-1', baselineOutcome: 'undecided', candidateOutcome: 'direct', cohort: 'c' }, cb.now());
    expect(probeFail.trigger).toBe('UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE');
    expect(cb.machine.state).toBe('circuit_open');
    expect(cb.machine.consecutiveBackoffs).toBe(2);
    expect(cb.machine.circuitOpenUntilEpochMs).toBe(cb.now() + 2 * 86_400_000);
    // Healthy 7d period resets backoff count.
    const healthy = makeMachine();
    promoteToActive(healthy, CAND_COMPOSITION, 'healthy');
    healthy.machine.consecutiveBackoffs = 3;
    healthy.addNow(604_800_000);
    healthy.machine.advance(healthy.now());
    expect(healthy.machine.consecutiveBackoffs).toBe(0);
  }, 120_000);

  it('restoreFromDisk fails closed to constructor seed without overwriting disk; validates non-seed with both strict hooks; crash recovers anchor/idle; seed materialization strips extras', () => {
    // 1) Seed target with extra disk fields materializes constructor seed deep clone, zero hooks called.
    const dir1 = tempDir('u3-restore-seed-');
    const statePath1 = join(dir1, 'state.json');
    const seedWithExtra = clone(SEED_COMPOSITION) as unknown as Record<string, any>;
    writeFileSync(statePath1, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1',
      state: 'idle', seq: 5,
      activeComposition: { ...clone(SEED_COMPOSITION), extraEvilField: { poisoned: true } },
      activeCompositionHash: SEED_COMPOSITION.compositionHash,
      lastVerifiedStableAnchor: { ...clone(SEED_COMPOSITION), anotherExtra: 123 },
      rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
      cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    const seedMachine = makeMachine({ statePath: statePath1, noHooks: false });
    expect(seedMachine.machine.lastRestoreReport!.restored).toBe(true);
    expect(seedMachine.machine.lastRestoreReport!.integrityVerified).toBe(true);
    expect(seedMachine.sales.activationCalls).toHaveLength(0);
    expect(seedMachine.sales.rollbackCalls).toHaveLength(0);
    expect(seedMachine.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(Object.prototype.hasOwnProperty.call(seedMachine.machine.activeComposition, 'extraEvilField')).toBe(false);
    expect(JSON.stringify(seedMachine.machine.activeComposition)).toBe(JSON.stringify(SEED_COMPOSITION));
    // 2) Non-seed idle target requires both hooks called and strict valid===true; valid hooks restore sanitized target.
    const dir2 = tempDir('u3-restore-nonseed-');
    const statePath2 = join(dir2, 'state.json');
    writeFileSync(statePath2, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1',
      state: 'idle', seq: 7,
      activeComposition: { ...clone(CAND_COMPOSITION), extraField: 'strip' },
      activeCompositionHash: CAND_COMPOSITION.compositionHash,
      lastVerifiedStableAnchor: clone(CAND_COMPOSITION),
      rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
      cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    const nonSeedOk = makeMachine({ statePath: statePath2 });
    expect(nonSeedOk.machine.lastRestoreReport!.restored).toBe(true);
    expect(nonSeedOk.machine.activeCompositionHash).toBe(CAND_COMPOSITION.compositionHash);
    expect(Object.prototype.hasOwnProperty.call(nonSeedOk.machine.activeComposition, 'extraField')).toBe(false);
    expect(nonSeedOk.sales.activationCalls.length).toBeGreaterThanOrEqual(1);
    expect(nonSeedOk.sales.rollbackCalls.length).toBeGreaterThanOrEqual(1);
    // 3) Non-seed attack: missing/invalid/throw/true-boolean hooks -> fail closed seed, disk NOT overwritten, both hooks attempted.
    const hookBehaviors: Array<{ name: string; hooks?: 'missing'; activation?: (n: number) => unknown; rollback?: (n: number) => unknown }> = [
      { name: 'missing', hooks: 'missing' },
      { name: 'empty-object', activation: () => ({}), rollback: () => ({ valid: true }) },
      { name: 'null', activation: () => ({ valid: true }), rollback: () => null },
      { name: 'throw', activation: () => { throw new Error('boom'); }, rollback: () => ({ valid: true }) },
      { name: 'boolean-true', activation: () => true, rollback: () => ({ valid: true }) },
    ];
    for (const behavior of hookBehaviors) {
      const dir = tempDir(`u3-restore-attack-${behavior.name}-`);
      const statePath = join(dir, 'state.json');
      const raw = JSON.stringify({
        schemaVersion: 'unified-lexicon-rollout-machine-state-v1',
        state: 'idle', seq: 3,
        activeComposition: clone(CAND_COMPOSITION),
        activeCompositionHash: CAND_COMPOSITION.compositionHash,
        lastVerifiedStableAnchor: clone(CAND_COMPOSITION),
        rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
        cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
      });
      writeFileSync(statePath, raw);
      const beforeBytes = readFileSync(statePath);
      const h = makeMachine({
        statePath,
        ...(behavior.hooks === 'missing' ? { noHooks: true } : { activation: (n) => behavior.activation!(n), rollback: (n) => behavior.rollback!(n) }),
      });
      expect(h.machine.lastRestoreReport!.restored).toBe(false);
      expect(h.machine.lastRestoreReport!.failClosedToSeed).toBe(true);
      expect(h.machine.lastRestoreReport!.persistedFileOverwritten).toBe(false);
      expect(h.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
      expect(h.machine.lastVerifiedStableAnchor.compositionHash).toBe(SEED_COMPOSITION.compositionHash);
      expect(h.machine.state).toBe('idle');
      expect(readFileSync(statePath).equals(beforeBytes)).toBe(true);
      expect(h.machine.auditJournalTail.some((a) => a.event === 'restore_from_disk_integrity_verification_failed')).toBe(true);
      if (behavior.hooks !== 'missing') {
        expect(h.sales.activationCalls.length).toBeGreaterThanOrEqual(1);
        expect(h.sales.rollbackCalls.length).toBeGreaterThanOrEqual(1);
      }
    }
    // 4) Idle activeCompositionHash self-inconsistency fails closed to seed.
    const dir4 = tempDir('u3-restore-inconsistent-');
    const statePath4 = join(dir4, 'state.json');
    writeFileSync(statePath4, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1',
      state: 'idle', seq: 1,
      activeComposition: clone(SEED_COMPOSITION),
      activeCompositionHash: 'mismatched-hash',
      lastVerifiedStableAnchor: clone(SEED_COMPOSITION),
      rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
      cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    const beforeInconsistent = readFileSync(statePath4);
    const inconsistent = makeMachine({ statePath: statePath4 });
    expect(inconsistent.machine.lastRestoreReport!.failClosedToSeed).toBe(true);
    expect(inconsistent.machine.lastRestoreReport!.persistedFileOverwritten).toBe(false);
    expect(inconsistent.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(readFileSync(statePath4).equals(beforeInconsistent)).toBe(true);
    // 5) Crash states shadow/canary/rolling_back recover lastVerifiedStableAnchor and idle; persist only after success.
    for (const crashState of ['shadow', 'canary', 'rolling_back']) {
      const dir = tempDir(`u3-restore-crash-${crashState}-`);
      const statePath = join(dir, 'state.json');
      writeFileSync(statePath, JSON.stringify({
        schemaVersion: 'unified-lexicon-rollout-machine-state-v1',
        state: crashState, seq: 9,
        activeComposition: clone(CAND_COMPOSITION),
        activeCompositionHash: CAND_COMPOSITION.compositionHash,
        lastVerifiedStableAnchor: clone(SEED_COMPOSITION),
        rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
        cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
      }));
      const h = makeMachine({ statePath });
      expect(h.machine.lastRestoreReport!.restored).toBe(true);
      expect(h.machine.state).toBe('idle');
      expect(h.machine.rollout).toBeNull();
      expect(h.machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
      const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, any>;
      expect(persisted.state).toBe('idle');
      expect(persisted.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    }
    // 6) circuit_open restores open state/until; forward valid SEED_COMPOSITION has no extra field; keep seedWithExtra referenced.
    expect(seedWithExtra.compositionHash).toBe(SEED_COMPOSITION.compositionHash);
    const dir6 = tempDir('u3-restore-circuit-');
    const statePath6 = join(dir6, 'state.json');
    writeFileSync(statePath6, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1',
      state: 'circuit_open', seq: 12,
      activeComposition: clone(SEED_COMPOSITION),
      activeCompositionHash: SEED_COMPOSITION.compositionHash,
      lastVerifiedStableAnchor: clone(SEED_COMPOSITION),
      rollbackHistoryEpochMs: [1], consecutiveBackoffs: 2, circuitOpenUntilEpochMs: 5_000_000,
      lastHealthySinceEpochMs: null, cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    const openMachine = makeMachine({ statePath: statePath6 });
    expect(openMachine.machine.lastRestoreReport!.restored).toBe(true);
    expect(openMachine.machine.state).toBe('circuit_open');
    expect(openMachine.machine.circuitOpenUntilEpochMs).toBe(5_000_000);
    expect(openMachine.machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'circuit-x' }, openMachine.now()).reason).toBe('CIRCUIT_OPEN');
    openMachine.setNow(5_000_000);
    openMachine.machine.advance(openMachine.now());
    expect(openMachine.machine.state).toBe('half_open');
  }, 120_000);

  it('persists state atomically 0600/0700 and rollback never rewrites storage witness bytes/mtime/size (T5)', () => {
    const dir = tempDir('u3-state-persist-');
    const statePath = join(dir, 'state.json');
    const witnessPath = join(dir, 'memory-entity-witness.json');
    writeFileSync(witnessPath, JSON.stringify({ entity: 'user-pref', graph: { nodes: 1 }, outbox: [] }), { mode: 0o600 });
    const beforeSha = sha256File(witnessPath);
    const beforeStat = statSync(witnessPath);
    const beforeMtime = beforeStat.mtimeMs;
    const beforeSize = beforeStat.size;
    const beforeBytes = readFileSync(witnessPath);
    const h = makeMachine({ statePath });
    promoteToCanaryStep0(h, 'persist');
    expect(existsSync(statePath)).toBe(true);
    if (process.platform !== 'win32') {
      // CD-U2-WIN32-POSIX-MODE-20261228: POSIX mode bits are asserted only on POSIX platforms.
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(dir).some((f) => f.includes('.tmp-'))).toBe(false);
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    for (const key of ['schemaVersion', 'state', 'seq', 'lastVerifiedStableAnchor', 'activeComposition', 'activeCompositionHash',
      'rollbackHistoryEpochMs', 'consecutiveBackoffs', 'circuitOpenUntilEpochMs', 'lastHealthySinceEpochMs',
      'cooldownUntilByFingerprint', 'quarantineUntilByFingerprint', 'auditJournalTail']) {
      expect(Object.prototype.hasOwnProperty.call(persisted, key)).toBe(true);
    }
    // Trigger rollback + blocked rollback + restore failure path; witness must be byte/mtime/size zero-touched.
    h.setRollback(() => ({ valid: true }));
    h.machine.rollback('T5_ROLLBACK', { nowEpochMs: h.now() });
    h.setRollback(() => ({ valid: false }));
    h.machine.rollback('T5_BLOCKED', { nowEpochMs: h.now(), fingerprint: 'blocked-fp' });
    const reopened = makeMachine({ statePath, autoRestore: true });
    expect(reopened.machine.state).toBe('circuit_open');
    const afterStat = statSync(witnessPath);
    expect(sha256File(witnessPath)).toBe(beforeSha);
    expect(afterStat.size).toBe(beforeSize);
    expect(afterStat.mtimeMs).toBe(beforeMtime);
    expect(readFileSync(witnessPath).equals(beforeBytes)).toBe(true);
  }, 120_000);

  it('P1-4 machine integrity credential: 0600 key, mandatory Ajv + recomputeProofHash, cross-pack copy rejection, seed exemption, rollback target hook', () => {
    const work = tempDir('u3-p14-');
    const keyDir = join(work, 'keys');
    const keyMaterial = generateLocalIntegrityKey({ dir: keyDir });
    if (process.platform !== 'win32') {
      // CD-U2-WIN32-POSIX-MODE-20261228: key dir/file POSIX bits are strict on POSIX; win32 keeps keyId/bytes/HMAC checks.
      expect(statSync(keyDir).mode & 0o777).toBe(0o700);
      expect(statSync(keyMaterial.keyPath).mode & 0o777).toBe(0o600);
    }
    expect(keyMaterial.keyBytes.length).toBe(32);
    expect(existsSync(keyMaterial.keyPath)).toBe(true);
    expect(keyMaterial.keyId).toMatch(/^[0-9a-f]{32}$/);
    const loadedKey = loadLocalIntegrityKey(keyMaterial.keyPath);
    expect(loadedKey.keyId).toBe(keyMaterial.keyId);
    const seedRecords = SEED_PACKS.map((p) => ({ packId: p.packId, packVersion: p.packVersion, contentHash: p.contentHash }));
    const compositionHash = computeActiveCompositionHashFromRecords(seedRecords, SEED_REGISTRY.parserSemanticsHash, SEED_REGISTRY.mergeSemanticsVersion);
    const proofContext = null;
    const proofResultHash = computeDeterministicStructuralProofHash(SEED_PACKS, proofContext);
    const baseTuple = {
      packHash: compositionHash,
      parentHash: null,
      parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      validatorCodeVersion: VALIDATOR_CODE_VERSION,
      proofResultHash,
    };
    const credential = createMachineIntegrityCredential({ keyPath: keyMaterial.keyPath, issuedAtEpochMs: 1000, tuple: baseTuple });
    // Mandatory recomputeProofHash hook fail-closed (even though HMAC/schema valid).
    const missingRerun = verifyMachineIntegrityCredential({
      credential, keyPath: keyMaterial.keyPath, tuple: baseTuple, candidatePacks: SEED_PACKS, context: proofContext,
    });
    expect(missingRerun.valid).toBe(false);
    expect(missingRerun.failures).toContain('MISSING_STRUCTURAL_PROOF_RERUN');
    // Mandatory built-in Ajv cannot be stubbed away: extra property + external stub still fails.
    const tamperedCredential = { ...credential, extra: 'evil' };
    const ajvStubAttack = verifyMachineIntegrityCredential({
      credential: tamperedCredential, keyPath: keyMaterial.keyPath, tuple: baseTuple,
      candidatePacks: SEED_PACKS, context: proofContext,
      recomputeProofHash: (packs: unknown, ctx?: unknown) => computeDeterministicStructuralProofHash(packs, ctx),
      ajvCredentialValidate: () => true,
    });
    expect(ajvStubAttack.valid).toBe(false);
    expect(ajvStubAttack.checks.builtinSchemaValid).toBe(false);
    expect(ajvStubAttack.failures.join('\n')).toContain('SCHEMA_INVALID');
    // Direct required-rerun wrapper.
    const directValid = verifyIntegrityCredentialWithRequiredProofRerun({
      credential, keyPath: keyMaterial.keyPath, tuple: baseTuple, candidatePacks: SEED_PACKS, context: proofContext,
      recomputeProofHash: (packs: unknown, ctx?: unknown) => computeDeterministicStructuralProofHash(packs, ctx),
    });
    expect(directValid.valid).toBe(true);
    // U3 P1-4 activation hook validates credential + structural proof rerun.
    const activationHook = createP14ActivationHook({
      credential,
      keyPath: keyMaterial.keyPath,
      parentHash: null,
      parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      proofContext,
      getCandidatePacks: () => SEED_PACKS,
      basePacks: SEED_PACKS,
      requireAutoPromoteAllowedEffective: true,
      structuralProofOptions: { witnesses: (() => {
        const fps = computeEquivalentWitnessFingerprints(SEED_PACKS);
        return [
          { method: 'sorted-surface-set-equality', fingerprint: fps['sorted-surface-set-equality'] },
          { method: 'sha256-multiset-fingerprint', fingerprint: fps['sha256-multiset-fingerprint'] },
        ];
      })() },
    });
    const hookOk = activationHook({
      phase: 'pre_shadow', candidateCompositionHash: compositionHash, candidateHash: compositionHash,
      candidateComposition: { compositionHash, packRecords: seedRecords },
      declaredParentCompositionHash: null, nowEpochMs: 1000,
    });
    expect(hookOk.valid).toBe(true);
    expect(hookOk.checks).toMatchObject({ builtinSchemaValid: true, hmacValid: true, structuralProofRerunMatch: true });
    expect(hookOk.structuralProofSummary).toMatchObject({ classEligible: true, protectedGoldenPass: true, candidateAdmissionPass: true });
    // Missing credential fails closed.
    const missingCred = createP14ActivationHook({
      keyPath: keyMaterial.keyPath, basePacks: SEED_PACKS, getCandidatePacks: () => SEED_PACKS,
      parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
    })({ phase: 'pre_shadow', candidateCompositionHash: compositionHash });
    expect(missingCred.valid).toBe(false);
    expect(missingCred.failures).toContain('MACHINE_INTEGRITY_CREDENTIAL_MISSING');
    // Cross-pack credential copy attack: credential bound to seed composition reused for different candidate packs.
    const alteredPacks = clone(SEED_PACKS) as unknown as Record<string, any>[];
    alteredPacks[0]!.provenance.origin = 'community-external';
    alteredPacks[0]!.contentHash = computePackContentHash(alteredPacks[0] as unknown as LexiconPack);
    const copyHook = createP14ActivationHook({
      credential, keyPath: keyMaterial.keyPath, parentHash: null,
      parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      proofContext,
      getCandidatePacks: () => alteredPacks,
      basePacks: SEED_PACKS,
    });
    const copyResult = copyHook({
      phase: 'pre_shadow', candidateCompositionHash: compositionHash,
      candidateComposition: { compositionHash, packRecords: seedRecords },
    });
    expect(copyResult.valid).toBe(false);
    expect(String(copyResult.failures)).toMatch(/CANDIDATE_COMPOSITION_(PACK_RECORDS_MISMATCH|HASH_BINDING_MISMATCH)|STRUCTURAL_PROOF_RERUN_MISMATCH|BOUND_TUPLE_HASH_MISMATCH/);
    // Key mode not 0600 rejected on POSIX.
    if (process.platform !== 'win32') {
      chmodSync(keyMaterial.keyPath, 0o644);
      expect(() => loadLocalIntegrityKey(keyMaterial.keyPath)).toThrow(/INTEGRITY_KEY_MODE_NOT_0600/);
      chmodSync(keyMaterial.keyPath, 0o600);
    }
    // Rollback target verifier with seed exemption and credential-bound target verification.
    const p14SeedComp = {
      compositionHash,
      grammarVersion: SEED_PACKS[0]!.compatibility.grammarVersion,
      grammarHash: SEED_PACKS[0]!.compatibility.grammarHash,
      packRecords: seedRecords,
    };
    const rollbackHookSeed = createP14RollbackTargetHook({
      allowSeedExemption: true, seedCompositionHash: compositionHash,
      seedPackRecords: seedRecords,
    });
    expect(rollbackHookSeed({ targetKind: 'builtin_seed_direct', targetCompositionHash: compositionHash, target: clone(p14SeedComp) })).toMatchObject({ valid: true, seedExempt: true });
    expect(rollbackHookSeed({
      targetKind: 'builtin_seed_direct', targetCompositionHash: compositionHash,
      target: { compositionHash, packRecords: [{ packId: 'evil', packVersion: '9.9.9', contentHash: 'e1' }] },
    }).valid).toBe(false);
    // Track A P2-2: seedPackRecords must match built-in seed records AND hash pairing.
    expect(createP14RollbackTargetHook({
      allowSeedExemption: true, seedCompositionHash: 'non-seed-hash', seedPackRecords: seedRecords,
    })({ targetCompositionHash: 'non-seed-hash', target: { compositionHash: 'non-seed-hash', packRecords: seedRecords } }).valid).toBe(false);
    expect(createP14RollbackTargetHook({
      allowSeedExemption: true, seedCompositionHash: compositionHash,
      seedPackRecords: [{ packId: 'evil', packVersion: '9.9.9', contentHash: 'e1' }],
    })({ targetCompositionHash: compositionHash, target: { compositionHash, packRecords: [{ packId: 'evil', packVersion: '9.9.9', contentHash: 'e1' }] } }).valid).toBe(false);
    const rollbackHookBound = createP14RollbackTargetHook({
      credential, keyPath: keyMaterial.keyPath, parentHash: null,
      parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      proofContext,
      getTargetPacks: () => SEED_PACKS,
    });
    const rollbackValid = rollbackHookBound({
      trigger: 'X', targetKind: 'last_verified_stable_anchor', targetCompositionHash: compositionHash,
      targetComposition: { compositionHash, packRecords: seedRecords }, target: { compositionHash, packRecords: seedRecords },
      seedCompositionHash: SEED_COMPOSITION.compositionHash,
    });
    expect(rollbackValid.valid).toBe(true);
    // Missing credential on non-seed rollback target fails closed.
    const rollbackNoCred = createP14RollbackTargetHook({ getTargetPacks: () => SEED_PACKS, parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash });
    expect(rollbackNoCred({ targetCompositionHash: compositionHash, targetComposition: { compositionHash, packRecords: seedRecords }, target: { compositionHash, packRecords: seedRecords } }).valid).toBe(false);
    // State machine accepts our P14 activation hook across shadow -> canary recheck flow.
    const h = makeMachine({ activation: (call, ctx) => activationHook(ctx), rollback: () => ({ valid: true }) });
    const p14Comp: RolloutComposition = {
      compositionHash,
      grammarVersion: SEED_PACKS[0]!.compatibility.grammarVersion,
      grammarHash: SEED_PACKS[0]!.compatibility.grammarHash,
      packRecords: seedRecords,
    };
    const p14Start = h.machine.startRollout({ composition: p14Comp, fingerprint: 'p14-hook' }, h.now());
    expect(p14Start.accepted).toBe(true);
    feedShadow(h.machine, 2000, 500, 'p14-hook', h.now());
    expect(h.machine.advance(h.now()).action).toBe('rollout_promoted_to_canary_step0');
    expect(h.sales.activationCalls.map((c) => c.phase)).toEqual(['pre_shadow', 'pre_canary_step0']);
  }, 120_000);

  it('daemon orchestrates sandbox proposer, gate/store, production default tightening closure, gray observation update and unpaired/Stage2 closure', async () => {
    expect(PRODUCTION_AUTO_PROMOTE_POLICY_040).toEqual({
      canonicalEquivalentAutoPromote: true,
      canonicalTighteningAutoPromote: false,
      canonicalRelaxationAutoPromote: false,
      grayObservationAutoPromote: true,
      humanApprovalRequired: false,
      externalSigningServiceRequired: false,
      machineIntegrityCredentialRequired: true,
      grayWritesMemoryEntities: false,
    });
    const storeDir = tempDir('u3-daemon-store-');
    const gray = makeGrayPack('fr');
    const daemon = createSelfLearningDaemon({
      now: () => 5000,
      proposalStoreDir: storeDir,
      basePacks: SEED_PACKS,
      grayPacks: [gray as never],
      grayObservationLanguages: ['fr'],
    });
    await daemon.init();
    // Gray observation proposal accepted via sandbox -> gate -> gray pack update -> store.
    const grayProposal = buildProposalFromSandbox({
      sourceText: 'bonjour le monde',
      surface: 'salut',
      targetTier: 'gray',
      op: 'add-surfaces',
      target: { lang: 'fr', packId: gray.packId, category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
      createdAtEpochMs: 5000,
      counts: { sampleCount: 2, positiveCount: 2, negativeCount: 0 },
      featureHashes: [sha256Hex('fh')],
    }, { nowEpochMs: 5000 }).proposal;
    const graySubmit = daemon.submitProposal(grayProposal, { baseGrayPack: gray as unknown as LexiconPack });
    expect(graySubmit.ok).toBe(true);
    expect(graySubmit.stage).toBe('gray_applied');
    expect(graySubmit.grayUpdate!.ok).toBe(true);
    expect(graySubmit.grayUpdate!.grayWritesMemoryEntities).toBe(false);
    expect(graySubmit.grayUpdate!.pack!.entries[0]!.surfaces).toContain('salut');
    // Canonical tightening proposal with test policy on proof but production default disabled -> rejected with exact reason.
    const class2Base = clone(SEED_PACKS) as unknown as Record<string, any>[];
    const want = class2Base[1]!.entries.find((e: Record<string, any>) => e.id === 'set.en.s4-frame-want');
    want.surfaces.push('wanna');
    for (const pack of class2Base) pack.contentHash = computePackContentHash(pack as unknown as LexiconPack);
    const candidate = clone(class2Base);
    const wantCand = candidate[1]!.entries.find((e: Record<string, any>) => e.id === 'set.en.s4-frame-want');
    wantCand.surfaces = wantCand.surfaces.filter((s: string) => s !== 'wanna');
    for (const pack of candidate) pack.contentHash = computePackContentHash(pack as unknown as LexiconPack);
    const canonicalProposal = {
      schemaVersion: PROPOSAL_SCHEMA_VERSION,
      proposalId: sha256Hex('daemon-canonical'),
      targetTier: 'canonical',
      op: 'remove-surfaces',
      target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'set.en.s4-frame-want' },
      rationaleCode: 'overblocking-tighten',
      confidenceMilli: 800,
      impactHint: { directionClaim: 'tighten', affectedRuleCodes: ['S4_DIRECTIVE'] },
      evidence: {
        sampleCount: 5, positiveCount: 4, negativeCount: 1, counterexampleCount: 0,
        sourceChunkRefs: [{ sourceChunkId: `c_${'c'.repeat(40)}`, contentHash: sha256Hex('q'), spanStart: 0, spanEnd: 3, quoteHash: sha256Hex('q') }],
        featureHashes: [sha256Hex('f')],
      },
      ttl: { createdAtEpochMs: 5000, expiresAtEpochMs: 5000 + 1_209_600_000 },
      provenance: { producer: 'offline-import-script', modelDigest: 'local-sandbox-v1', promptTemplateHash: sha256Hex('p') },
      delta: { surfaces: ['wanna'] },
    };
    const canonicalSubmit = daemon.submitProposal(canonicalProposal, {
      basePacks: class2Base as unknown as LexiconPack[],
      candidatePacks: candidate as unknown as LexiconPack[],
    });
    expect(canonicalSubmit.ok).toBe(false);
    expect(canonicalSubmit.stage).toBe('auto_promote_policy');
    expect(canonicalSubmit.reason).toBe('TIGHTEN_DISABLED_BY_DEFAULT_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_FALSE');
    expect(canonicalSubmit.structuralProof!.classEligible).toBe(true);
    expect(canonicalSubmit.structuralProof!.autoPromoteAllowedEffective).toBe(false);
    expect(canonicalSubmit.stored).toBe(true);
    // Daemon gray hints and stage2 closure.
    expect(daemon.grayHints('bonjour').matchedCategories).toEqual(['fr-gray-cue']);
    expect(daemon.parseStage2Output({ output: 'explicit' })).toBe('abstain');
    expect(daemon.stage2OutputCanGrantExplicit('observation_only')).toBe(false);
    // Store persisted both admitted gray and rejected canonical proposal under quotas.
    expect(daemon.store.getRecords().length).toBe(2);
    // Rejected proposal cooldown applied when fingerprint present.
    const rejected = daemon.submitProposal({ ...grayProposal, proposalId: sha256Hex('bad-gray'), delta: { surfaces: ['use vscode'] } }, { fingerprint: 'fp-rejected' });
    expect(rejected.ok).toBe(false);
    // Daemon tick returns store gc/machine status.
    const tick = daemon.tick();
    expect(tick.ok).toBe(true);
    expect(tick.machine).toEqual({ ok: true, action: 'no_machine' });
  }, 120_000);

describe('Track B review fixes P1-3/P1-4/P1-5/P1-6/P2-2/P2-3', () => {
  it('P1-3 rejected/admitted proposals persist only safe hashes/enums and never raw client text/surface', async () => {
    const dir = tempDir('u3-p13-');
    const secret = 'my private sentence secret alpha bravo';
    const store = new ProposalStore({ dir, now: () => 2000 });
    // Model adapter drafts are filtered to closed impactHint enums before merging into proposal.
    const built = buildProposalFromSandbox({
      sourceText: 'bonjour le monde', surface: 'bonjour', targetTier: 'gray', op: 'add-entry',
      target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue' }, createdAtEpochMs: 2000,
    }, {
      nowEpochMs: 2000,
      modelAdapter: { propose: () => ({ impactHint: { directionClaim: 'unknown', note: secret } }) },
    });
    expect(built.error).toBeNull();
    expect(JSON.stringify(built.proposal)).not.toContain(secret);
    expect(Object.prototype.hasOwnProperty.call((built.proposal as Record<string, any>).impactHint, 'note')).toBe(false);
    // Direct malformed proposal with secrets in allowed fields is rejected and sanitized on disk.
    const bad = makeGrayProposalInput('use vscode', 'gray.obs.fr.one');
    bad.impactHint = { directionClaim: 'unknown', note: secret };
    bad.provenance = { ...bad.provenance, modelDigest: secret };
    bad.evidence = { ...bad.evidence, note: secret } as Record<string, unknown>;
    const gateOpts = { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] };
    const res = store.admitProposal(bad, { nowEpochMs: 2000, gateOptions: gateOpts });
    expect(res.ok).toBe(false);
    expect(res.stored).toBe(true);
    expect(res.record!.status).toBe('rejected');
    expect(res.record!.proposal!.provenance).toMatchObject({ modelDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const recordsJson = JSON.stringify(store.getRecords());
    expect(recordsJson).not.toContain(secret);
    expect(recordsJson).not.toContain('use vscode');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json.gz'));
    expect(files.length).toBeGreaterThanOrEqual(1);
    const diskText = files.map((f) => gunzipSync(readFileSync(join(dir, f))).toString('utf8')).join('\n');
    expect(diskText).not.toContain(secret);
    expect(diskText).not.toContain('use vscode');
    const reopened = await openProposalStore({ dir, now: () => 3000 });
    expect(reopened.stats.count).toBe(1);
    const gc = reopened.store.gc(1000 + 1_209_600_000);
    expect(gc.removed).toBe(1);
  }, 60_000);

  it('P1-4 proposal store rejects weakened limits/budget policy overrides', () => {
    const dir = tempDir('u3-p14-limits-');
    expect(() => new ProposalStore({ dir, limits: { requireCanonicalRedactionUnchanged: false } as never })).toThrow(/BUDGET_POLICY_INVALID/);
    expect(() => new ProposalStore({ dir, limits: { allowMultiWordLearnedSurfaces: true } as never })).toThrow(/BUDGET_POLICY_INVALID/);
    expect(() => new ProposalStore({ dir, limits: { maxTtlMs: 100 * 2_592_000_000 } })).toThrow(/BUDGET_POLICY_INVALID/);
    expect(() => new ProposalStore({ dir, limits: { maxItems: 99_999 } })).toThrow(/BUDGET_POLICY_INVALID/);
    expect(() => new ProposalStore({ dir, limits: { maxPerDedupKeyItems: 2 } })).toThrow(/BUDGET_POLICY_INVALID/);
    expect(() => new ProposalStore({ dir, policy: { proposalStoreLimits: { requireCanonicalRedactionUnchanged: false } } })).toThrow(/BUDGET_POLICY_INVALID/);
    expect(() => new ProposalStore({ dir, policy: { schemaVersion: 'invalid' } })).toThrow(/BUDGET_POLICY_INVALID/);
    expect(() => new ProposalStore({ dir, limits: { maxItems: 2 } })).not.toThrow();
  });

  it('P1-5 canonical gate/store fail closed without base/candidate packs and ignore forged gateResult/skipGate', async () => {
    const canonical = makeGrayProposalInput('bonjour', 'gray.obs.fr.one');
    canonical.targetTier = 'canonical';
    canonical.target = { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'set.en.self-possessive-pronouns' };
    canonical.op = 'add-surfaces';
    canonical.delta = { surfaces: ['bonjour'] };
    const gate = validateProposalGate(canonical, { nowEpochMs: 2000 });
    expect(gate.ok).toBe(false);
    expect(gate.failures).toContain('CANONICAL_STRUCTURAL_PROOF_REQUIRED');
    expect(gate.structuralProof).toBeNull();
    const dir = tempDir('u3-p15-');
    const store = new ProposalStore({ dir, now: () => 2000 });
    const forged = store.admitProposal(canonical, {
      nowEpochMs: 2000, skipGate: true, status: 'admitted',
      gateResult: { ok: true, valid: true, pass: true, accepted: true, gate: true, failures: [], errors: [], reason: null, firstFailure: null, failedAtStage: null, stageOrder: [], stages: {}, surfaceResults: [], structuralProof: null, schemaAjvErrors: [], ttl: { createdAtEpochMs: null, expiresAtEpochMs: null, maxTtlMs: 0 } },
    });
    expect(forged.ok).toBe(false);
    expect(forged.record?.status).not.toBe('admitted');
    expect(forged.gate!.ok).toBe(false);
    expect(store.getRecords().every((r) => r.status !== 'admitted')).toBe(true);
    // With real base/candidate structural proof options, gate and store admit normally.
    const p15Fps = computeEquivalentWitnessFingerprints(SEED_PACKS);
    const proofOpts = {
      basePacks: SEED_PACKS, candidatePacks: SEED_PACKS,
      witnesses: [
        { method: 'sorted-surface-set-equality', fingerprint: p15Fps['sorted-surface-set-equality'] },
        { method: 'sha256-multiset-fingerprint', fingerprint: p15Fps['sha256-multiset-fingerprint'] },
      ],
    };
    const gateOk = validateProposalGate(canonical, { nowEpochMs: 2000, ...proofOpts });
    expect(gateOk.ok).toBe(true);
    expect(gateOk.structuralProof).not.toBeNull();
    const store2 = new ProposalStore({ dir: tempDir('u3-p15-ok-'), now: () => 2000 });
    const admitted = store2.admitProposal(canonical, { nowEpochMs: 2000, gateOptions: proofOpts });
    expect(admitted.ok).toBe(true);
    expect(admitted.stored).toBe(true);
    expect(admitted.record!.status).toBe('admitted');
  }, 60_000);

  it('P1-6 state machine rejects outer/inner hash mismatch and seed packRecords spoof; writes same verified hash', () => {
    let hookCalls = 0;
    const machine = createRolloutStateMachine({
      seedComposition: SEED_COMPOSITION,
      now: () => 1_000_000,
      verifyActivationCredential: () => { hookCalls += 1; return { valid: true }; },
      verifyRollbackTargetIntegrity: () => ({ valid: true }),
    });
    const attack = machine.startRollout({
      composition: {
        compositionHash: 'evil-hash', grammarVersion: 'evil',
        packRecords: [{ packId: 'evil-pack', packVersion: '9.9.9', contentHash: 'e1' }],
      },
      compositionHash: 'verified-hash', fingerprint: 'fp-mismatch',
    }, 1_000_000);
    expect(attack.ok).toBe(false);
    expect(attack.reason).toBe('CANDIDATE_COMPOSITION_HASH_MISMATCH');
    expect(hookCalls).toBe(0);
    expect(machine.state).toBe('idle');
    expect(machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    const seedSpoof = machine.startRollout({
      composition: {
        compositionHash: SEED_COMPOSITION.compositionHash,
        packRecords: [{ packId: 'evil-pack', packVersion: '9.9.9', contentHash: 'e1' }],
      },
      fingerprint: 'fp-seed-spoof',
    }, 1_000_000);
    expect(seedSpoof.ok).toBe(false);
    expect(seedSpoof.reason).toBe('CANDIDATE_SEED_COMPOSITION_BINDING_MISMATCH');
    expect(machine.state).toBe('idle');
    // Normal matching candidate still works and binds same hash.
    const okStart = machine.startRollout({ composition: CAND_COMPOSITION, fingerprint: 'ok-fp' }, 1_000_000);
    expect(okStart.accepted).toBe(true);
    expect(machine.rollout!.candidate.compositionHash).toBe(CAND_COMPOSITION.compositionHash);
    expect(machine.rollout!.candidateHash).toBe(CAND_COMPOSITION.compositionHash);
  });

  it('P2-2 state machine rejects tampered/weakened rolloutPolicy and accepts exact contract policy only', () => {
    const tampered = clone(DEFAULT_ROLLOUT_POLICY) as Record<string, any>;
    tampered.shadow.minEligibleDecisions = 1;
    tampered.shadow.minValuePresentDecisions = 0;
    tampered.shadow.maxShadowCpuMsPerDecision = 999_999;
    tampered.canarySteps[0].minEligibleDecisions = 1;
    tampered.canarySteps[0].minDwellMs = 0;
    tampered.pairedFriction.maxTrackedCohorts = 100_000;
    tampered.autoRollbackTriggers.anyUpwardOutcomeLatticeMoveImmediate = false;
    tampered.circuitBreaker.openAfterRollbacksInWindow = 999;
    expect(() => createRolloutStateMachine({
      seedComposition: SEED_COMPOSITION,
      rolloutPolicy: tampered,
      verifyActivationCredential: () => ({ valid: true }),
      verifyRollbackTargetIntegrity: () => ({ valid: true }),
    })).toThrow(/ROLLOUT_POLICY_INVALID/);
    const exact = createRolloutStateMachine({
      seedComposition: SEED_COMPOSITION,
      rolloutPolicy: clone(DEFAULT_ROLLOUT_POLICY),
      verifyActivationCredential: () => ({ valid: true }),
      verifyRollbackTargetIntegrity: () => ({ valid: true }),
    });
    expect(exact.policy.shadow.minEligibleDecisions).toBe(2000);
    expect(exact.policy.pairedFriction.maxTrackedCohorts).toBe(128);
    expect(exact.policy.circuitBreaker.openAfterRollbacksInWindow).toBe(3);
    const extra = { ...clone(DEFAULT_ROLLOUT_POLICY) as Record<string, any>, extraKey: true };
    expect(() => createRolloutStateMachine({
      seedComposition: SEED_COMPOSITION,
      rolloutPolicy: extra,
      verifyActivationCredential: () => ({ valid: true }),
      verifyRollbackTargetIntegrity: () => ({ valid: true }),
    })).toThrow(/ROLLOUT_POLICY_INVALID/);
  });

  it('P2-3 daemon gray fail-closed: rejects disallowed language, requires baseGrayPack, passes grayObservationLanguages', async () => {
    const daemon = new SelfLearningDaemon({
      now: () => 5000,
      proposalStoreDir: tempDir('u3-p23-store-'),
      grayObservationLanguages: ['fr'],
    });
    await daemon.init();
    const wrongLang = makeGrayProposalInput('bonjour', 'gray.obs.fr.one');
    wrongLang.target.lang = 'xx';
    const wrongRes = daemon.submitProposal(wrongLang);
    expect(wrongRes.ok).toBe(false);
    expect(wrongRes.stage).not.toBe('gray_applied');
    expect(wrongRes.failures.join('\n')).toContain('GRAY_LANGUAGE_NOT_ALLOWED');
    const noBaseBuilt = buildProposalFromSandbox({
      sourceText: 'bonjour le monde', surface: 'bonjour', targetTier: 'gray', op: 'add-entry',
      target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue' }, createdAtEpochMs: 5000,
    }, { nowEpochMs: 5000 });
    expect(noBaseBuilt.error).toBeNull();
    const noBaseRes = daemon.submitProposal(noBaseBuilt.proposal);
    expect(noBaseRes.ok).toBe(false);
    expect(noBaseRes.stage).toBe('gray_update');
    expect(noBaseRes.reason).toBe('GRAY_BASE_PACK_REQUIRED');
    expect(noBaseRes.stored).toBe(false);
    expect(noBaseRes.rollout).toBeNull();
    expect(noBaseRes.grayUpdate).toBeNull();
    expect(daemon.store.getRecords().every((r) => r.status !== 'admitted')).toBe(true);
    // Daemon without grayObservationLanguages fails closed for gray proposals even with base gray pack.
    const daemonNoLangs = new SelfLearningDaemon({
      now: () => 5000,
      proposalStoreDir: tempDir('u3-p23-store2-'),
    });
    await daemonNoLangs.init();
    const gray = makeGrayPack('fr');
    const withBase = daemonNoLangs.submitProposal(makeGrayProposalInput('bonjour', 'gray.obs.fr.one'), { baseGrayPack: gray as unknown as LexiconPack });
    expect(withBase.ok).toBe(false);
    expect(withBase.failures.join('\n')).toContain('GRAY_LANGUAGE_NOT_ALLOWED');
    expect(withBase.stage).not.toBe('gray_applied');
    expect(daemonNoLangs.store.getRecords().every((r) => r.status !== 'admitted')).toBe(true);
  }, 60_000);
});
});

describe('Track A review fixes P1-3 and P2-2/P2-4', () => {
  const writeMachineState = (dir: string, state: string, active: unknown, anchor: unknown, activeHash?: string): string => {
    const statePath = join(dir, 'state.json');
    writeFileSync(statePath, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1',
      state, seq: 1,
      activeComposition: active,
      activeCompositionHash: activeHash ?? (active as Record<string, unknown>).compositionHash,
      lastVerifiedStableAnchor: anchor,
      rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
      cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    return statePath;
  };

  it('Track A P1-3 real HMAC official hooks bind restore target packRecords/grammar, seed exemption and persistedFileOverwritten', () => {
    const work = tempDir('u3-ta-p13-');
    const keyMaterial = generateLocalIntegrityKey({ dir: join(work, 'keys') });
    const seedRecords = activePackRecordsOf(SEED_PACKS);
    const seedHash = computeActiveCompositionHashFromRecords(seedRecords, SEED_REGISTRY.parserSemanticsHash, SEED_REGISTRY.mergeSemanticsVersion);
    const seedComp: RolloutComposition = {
      compositionHash: seedHash,
      grammarVersion: SEED_PACKS[0]!.compatibility.grammarVersion,
      grammarHash: SEED_PACKS[0]!.compatibility.grammarHash,
      packRecords: seedRecords,
    };
    const alteredPacks = clone(SEED_PACKS) as unknown as Record<string, any>[];
    alteredPacks[0]!.provenance.builtAtEpochMs = 12345;
    alteredPacks[0]!.contentHash = computePackContentHash(alteredPacks[0] as unknown as LexiconPack);
    const targetRecords = activePackRecordsOf(alteredPacks as unknown as LexiconPack[]);
    const targetHash = computeActiveCompositionHashFromRecords(targetRecords, SEED_REGISTRY.parserSemanticsHash, SEED_REGISTRY.mergeSemanticsVersion);
    const targetComp: RolloutComposition = {
      compositionHash: targetHash,
      grammarVersion: NON_SEED_GRAMMAR_VERSION,
      grammarHash: targetHash,
      packRecords: targetRecords,
    };
    const proofResultHash = computeDeterministicStructuralProofHash(alteredPacks, null);
    const tuple = {
      packHash: targetHash, parentHash: null, parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      validatorCodeVersion: VALIDATOR_CODE_VERSION, proofResultHash,
    };
    const credential = createMachineIntegrityCredential({ keyPath: keyMaterial.keyPath, issuedAtEpochMs: 1000, tuple });
    const seedProofHash = computeDeterministicStructuralProofHash(SEED_PACKS, null);
    const seedTuple = { ...tuple, packHash: seedHash, proofResultHash: seedProofHash };
    const seedCredential = createMachineIntegrityCredential({ keyPath: keyMaterial.keyPath, issuedAtEpochMs: 1000, tuple: seedTuple });
    const baseCfg = {
      keyPath: keyMaterial.keyPath, parentHash: null, parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: tuple.budgetPolicyHash, rolloutPolicyHash: tuple.rolloutPolicyHash, proofContext: null,
    };
    const activationHook = createP14ActivationHook({ ...baseCfg, credential, getCandidatePacks: () => alteredPacks });
    const rollbackHook = createP14RollbackTargetHook({
      ...baseCfg, credential, targetPacksByCompositionHash: { [targetHash]: alteredPacks },
    });
    const seedActivationHook = createP14ActivationHook({ ...baseCfg, credential: seedCredential, getCandidatePacks: () => SEED_PACKS });
    const seedRollbackHook = createP14RollbackTargetHook({
      allowSeedExemption: true, seedCompositionHash: seedHash, seedPacks: SEED_PACKS, ...baseCfg,
    });
    const machineFor = (statePath: string): RolloutStateMachine => createRolloutStateMachine({
      statePath, seedComposition: seedComp, now: () => 1_000_000,
      verifyActivationCredential: (ctx: Record<string, unknown>) => activationHook(ctx),
      verifyRollbackTargetIntegrity: (ctx: Record<string, unknown>) => rollbackHook(ctx),
    });
    const assertUnchanged = (statePath: string, beforeSha: string, beforeMtime: number, beforeSize: number): void => {
      const st = statSync(statePath);
      expect(sha256File(statePath)).toBe(beforeSha);
      expect(st.mtimeMs).toBe(beforeMtime);
      expect(st.size).toBe(beforeSize);
    };
    // Positive non-seed idle restore: verified records/grammar materialized; non-crash does not rewrite disk.
    const okDir = tempDir('u3-ta-p13-ok-');
    const okPath = writeMachineState(okDir, 'idle', targetComp, targetComp);
    const okSha = sha256File(okPath); const okStat = statSync(okPath);
    const okMachine = machineFor(okPath);
    expect(okMachine.lastRestoreReport).toMatchObject({ restored: true, failClosedToSeed: false, persistedFileOverwritten: false, integrityVerified: true });
    expect(okMachine.activeCompositionHash).toBe(targetHash);
    expect(okMachine.activeComposition.packRecords).toEqual(targetRecords);
    expect(okMachine.activeComposition.grammarVersion).toBe(NON_SEED_GRAMMAR_VERSION);
    assertUnchanged(okPath, okSha, okStat.mtimeMs, okStat.size);
    // Positive crash restore: state normalized to idle and persistedFileOverwritten truthfully true.
    const crashDir = tempDir('u3-ta-p13-crash-ok-');
    const crashPath = writeMachineState(crashDir, 'canary', targetComp, targetComp);
    const crashMachine = machineFor(crashPath);
    expect(crashMachine.lastRestoreReport).toMatchObject({ restored: true, failClosedToSeed: false, persistedFileOverwritten: true, integrityVerified: true });
    expect(crashMachine.state).toBe('idle');
    const crashPersisted = JSON.parse(readFileSync(crashPath, 'utf8')) as Record<string, any>;
    expect(crashPersisted.state).toBe('idle');
    expect(crashPersisted.activeComposition.packRecords).toEqual(targetRecords);
    expect(crashPersisted.activeComposition.grammarVersion).toBe(NON_SEED_GRAMMAR_VERSION);
    // Attack A: non-seed packRecords tamper with legal compositionHash -> fail-closed, disk untouched.
    for (const tamper of [
      { packRecords: [{ packId: 'attacker-injected-pack', packVersion: '9.9.9', contentHash: 'f'.repeat(64) }] },
      { grammarVersion: 'attacker-tampered-grammar' },
      { grammarHash: 'attacker-tampered-grammar-hash' },
    ]) {
      const dir = tempDir('u3-ta-p13-tamper-');
      const statePath = writeMachineState(dir, 'idle', { ...targetComp, ...tamper }, targetComp);
      const beforeSha = sha256File(statePath); const beforeStat = statSync(statePath);
      const machine = machineFor(statePath);
      expect(machine.lastRestoreReport).toMatchObject({ restored: false, failClosedToSeed: true, persistedFileOverwritten: false, integrityVerified: false });
      expect(machine.activeCompositionHash).toBe(seedHash);
      expect(machine.activeComposition.packRecords).toEqual(seedRecords);
      assertUnchanged(statePath, beforeSha, beforeStat.mtimeMs, beforeStat.size);
    }
    // Attack A2: crash canary tampered lastVerifiedStableAnchor -> fail-closed, disk untouched.
    const crashAttackDir = tempDir('u3-ta-p13-crash-attack-');
    const crashAttackPath = writeMachineState(crashAttackDir, 'canary', targetComp, {
      ...targetComp,
      packRecords: [{ packId: 'attacker-injected-pack', packVersion: '9.9.9', contentHash: 'f'.repeat(64) }],
      grammarVersion: 'attacker-tampered-grammar',
    });
    const crashAttackSha = sha256File(crashAttackPath); const crashAttackStat = statSync(crashAttackPath);
    const crashAttackMachine = machineFor(crashAttackPath);
    expect(crashAttackMachine.lastRestoreReport).toMatchObject({ restored: false, failClosedToSeed: true, persistedFileOverwritten: false });
    expect(crashAttackMachine.activeCompositionHash).toBe(seedHash);
    assertUnchanged(crashAttackPath, crashAttackSha, crashAttackStat.mtimeMs, crashAttackStat.size);
    // Attack B: seed hash string + forged packRecords cannot use rollback/activation seed exemption.
    const forgedSeedTarget = {
      compositionHash: seedHash, grammarVersion: 'evil-grammar-v',
      packRecords: [{ packId: 'attacker-injected-pack', packVersion: '9.9.9', contentHash: 'f'.repeat(64) }],
    };
    expect(seedRollbackHook({
      targetKind: 'builtin_seed_direct', targetCompositionHash: seedHash, targetComposition: forgedSeedTarget, target: forgedSeedTarget,
    }).valid).toBe(false);
    expect(seedRollbackHook({
      targetKind: 'non_seed', targetCompositionHash: seedHash, targetComposition: clone(seedComp), target: clone(seedComp),
    })).toMatchObject({ valid: true, seedExempt: true });
    const hashOnlySeedHook = createP14RollbackTargetHook({ allowSeedExemption: true, seedCompositionHash: seedHash });
    expect(hashOnlySeedHook({ targetKind: 'builtin_seed_direct', targetCompositionHash: seedHash, targetComposition: clone(seedComp), target: clone(seedComp) }).valid).toBe(false);
    expect(seedActivationHook({
      phase: 'restore_from_disk', candidateCompositionHash: seedHash, candidateComposition: forgedSeedTarget,
    }).valid).toBe(false);
    expect(seedActivationHook({
      phase: 'restore_from_disk', candidateCompositionHash: seedHash, candidateComposition: clone(seedComp),
    }).valid).toBe(true);
    const spoofDir = tempDir('u3-ta-p13-seed-spoof-');
    const spoofPath = writeMachineState(spoofDir, 'idle', forgedSeedTarget, clone(seedComp), seedHash);
    const spoofSha = sha256File(spoofPath); const spoofStat = statSync(spoofPath);
    const spoofMachine = machineFor(spoofPath);
    expect(spoofMachine.lastRestoreReport).toMatchObject({ restored: false, failClosedToSeed: true, persistedFileOverwritten: false });
    expect(spoofMachine.activeCompositionHash).toBe(seedHash);
    assertUnchanged(spoofPath, spoofSha, spoofStat.mtimeMs, spoofStat.size);
  }, 60_000);

  it('Track A P2-2 recordRejected sanitizes arbitrary failureReason and skipGate cannot mint admitted', async () => {
    const dir = tempDir('u3-ta-p22-');
    const secret = 'raw secret source sentence zebra falcon quokka 12345';
    const store = new ProposalStore({ dir, now: () => 2000 });
    const p = makeGrayProposalInput('bonjour', 'gray.obs.fr.one');
    const rejected = store.recordRejected(p, secret);
    expect(rejected.ok).toBe(false);
    expect(rejected.stored).toBe(true);
    expect(rejected.record!.status).toBe('rejected');
    expect(rejected.record!.failureReason).toMatch(/^PROPOSAL_GATE_REJECTED:[0-9a-f]{16}$/);
    expect(JSON.stringify(store.getRecords())).not.toContain(secret);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json.gz'));
    const diskText = files.map((f) => gunzipSync(readFileSync(join(dir, f))).toString('utf8')).join('\n');
    expect(diskText).not.toContain(secret);
    const uppercase = store.recordRejected(makeGrayProposalInput('salut', 'gray.obs.fr.one'), 'SECRET_TOKEN_ABC');
    expect(uppercase.record!.failureReason).toMatch(/^PROPOSAL_GATE_REJECTED:[0-9a-f]{16}$/);
    expect(JSON.stringify(store.getRecords())).not.toContain('SECRET_TOKEN_ABC');
    // skipGate without a terminal status must never produce admitted, even for a gate-valid canonical proposal.
    const skipDir = tempDir('u3-ta-p22-skip-');
    const skipStore = new ProposalStore({ dir: skipDir, now: () => 2000 });
    const invalidSkip = skipStore.admitProposal(makeGrayProposalInput('use vscode', 'gray.obs.fr.one'), {
      nowEpochMs: 2000, skipGate: true,
      gateOptions: { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] },
    });
    expect(invalidSkip.ok).toBe(false);
    expect(invalidSkip.record?.status).not.toBe('admitted');
    expect(skipStore.getRecords().every((r) => r.status !== 'admitted')).toBe(true);
    const validSkipDir = tempDir('u3-ta-p22-skip-valid-');
    const validSkipStore = new ProposalStore({ dir: validSkipDir, now: () => 2000 });
    const validSkip = validSkipStore.admitProposal(makeGrayProposalInput('bonjour', 'gray.obs.fr.one'), {
      nowEpochMs: 2000, skipGate: true,
      gateOptions: { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] },
    });
    expect(validSkip.record?.status).toBe('rejected');
    expect(validSkip.ok).toBe(false);
    expect(validSkipStore.getRecords().every((r) => r.status !== 'admitted')).toBe(true);
    const explicitTerminal = validSkipStore.recordCooldown(makeGrayProposalInput('salut', 'gray.obs.fr.one'), 'fp-cooldown', 2000);
    expect(explicitTerminal.record?.status).toBe('cooldown');
  }, 60_000);
});

describe('Track A delta P2-2/P2-3 hardening', () => {
  it('P2-2 fails closed when either hook verifiedComposition extraction fails despite other side valid', () => {
    const dir = tempDir('u3-ta-p22-single-');
    const statePath = join(dir, 'state.json');
    writeFileSync(statePath, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1', state: 'idle', seq: 1,
      activeComposition: clone(CAND_COMPOSITION), activeCompositionHash: CAND_COMPOSITION.compositionHash,
      lastVerifiedStableAnchor: clone(CAND_COMPOSITION),
      rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
      cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    const before = readFileSync(statePath);
    const beforeStat = statSync(statePath);
    const machine = createRolloutStateMachine({
      statePath, seedComposition: SEED_COMPOSITION, now: () => 1_000_000,
      verifyActivationCredential: (_ctx: Record<string, unknown>) => ({
        valid: true,
        verifiedComposition: { compositionHash: '0'.repeat(64), packRecords: 'not-an-array' },
      }),
      verifyRollbackTargetIntegrity: (ctx: Record<string, unknown>) => verifiedHookResult(ctx),
    });
    expect(machine.lastRestoreReport).toMatchObject({
      restored: false, failClosedToSeed: true, integrityVerified: false, persistedFileOverwritten: false,
    });
    expect(machine.activeCompositionHash).toBe(SEED_COMPOSITION.compositionHash);
    expect(readFileSync(statePath).equals(before)).toBe(true);
    expect(statSync(statePath).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(statSync(statePath).size).toBe(beforeStat.size);
  });

  it('P2-3 non-null parentHash credential promotion persists declaredParentCompositionHash and restores with official hooks', () => {
    const work = tempDir('u3-ta-p23-parent-');
    const keyMaterial = generateLocalIntegrityKey({ dir: join(work, 'keys') });
    const seedRecords = activePackRecordsOf(SEED_PACKS);
    const seedHash = computeActiveCompositionHashFromRecords(seedRecords, SEED_REGISTRY.parserSemanticsHash, SEED_REGISTRY.mergeSemanticsVersion);
    const seedComp: RolloutComposition = {
      compositionHash: seedHash,
      grammarVersion: SEED_PACKS[0]!.compatibility.grammarVersion,
      grammarHash: SEED_PACKS[0]!.compatibility.grammarHash,
      packRecords: seedRecords,
    };
    const alteredPacks = clone(SEED_PACKS) as unknown as Record<string, any>[];
    alteredPacks[0]!.provenance.builtAtEpochMs = 12345;
    alteredPacks[0]!.contentHash = computePackContentHash(alteredPacks[0] as unknown as LexiconPack);
    const targetRecords = activePackRecordsOf(alteredPacks as unknown as LexiconPack[]);
    const targetHash = computeActiveCompositionHashFromRecords(targetRecords, SEED_REGISTRY.parserSemanticsHash, SEED_REGISTRY.mergeSemanticsVersion);
    const targetComp: RolloutComposition = {
      compositionHash: targetHash,
      grammarVersion: NON_SEED_GRAMMAR_VERSION,
      grammarHash: targetHash,
      packRecords: targetRecords,
    };
    const tuple = {
      packHash: targetHash, parentHash: seedHash, parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      validatorCodeVersion: VALIDATOR_CODE_VERSION,
      proofResultHash: computeDeterministicStructuralProofHash(alteredPacks, null),
    };
    const credential = createMachineIntegrityCredential({ keyPath: keyMaterial.keyPath, issuedAtEpochMs: 1000, tuple });
    const baseCfg = {
      credential, keyPath: keyMaterial.keyPath, parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: tuple.budgetPolicyHash, rolloutPolicyHash: tuple.rolloutPolicyHash, proofContext: null,
    };
    const activationHook = createP14ActivationHook({ ...baseCfg, getCandidatePacks: () => alteredPacks });
    const rollbackHook = createP14RollbackTargetHook({
      ...baseCfg, targetPacksByCompositionHash: { [targetHash]: alteredPacks },
    });
    const statePath = join(tempDir('u3-ta-p23-state-'), 'state.json');
    const h = makeMachine({
      statePath, seed: seedComp, autoRestore: false,
      activation: (_call, ctx) => activationHook(ctx),
      rollback: (_call, ctx) => rollbackHook(ctx),
    });
    const start = h.machine.startRollout({
      composition: targetComp, fingerprint: 'parent-fp', declaredParentCompositionHash: seedHash,
    }, h.now());
    expect(start.accepted).toBe(true);
    feedShadow(h.machine, 2000, 500, 'parent', h.now());
    expect(h.machine.advance(h.now()).action).toBe('rollout_promoted_to_canary_step0');
    feedCanaryStep(h, 1000, 600_000, 'parent-c0');
    expect(h.machine.advance(h.now()).action).toBe('rollout_promoted_to_canary_step1');
    feedCanaryStep(h, 5000, 1_800_000, 'parent-c1');
    expect(h.machine.advance(h.now()).action).toBe('rollout_promoted_to_canary_step2');
    feedCanaryStep(h, 10_000, 3_600_000, 'parent-c2');
    expect(h.machine.advance(h.now()).action).toBe('promoted_to_active');
    expect(h.machine.activeCompositionHash).toBe(targetHash);
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, any>;
    expect(persisted.activeComposition.declaredParentCompositionHash).toBe(seedHash);
    expect(persisted.lastVerifiedStableAnchor.declaredParentCompositionHash).toBe(seedHash);
    const beforeSha = sha256File(statePath);
    const beforeStat = statSync(statePath);
    const restarted = makeMachine({
      statePath, seed: seedComp,
      activation: (_call, ctx) => activationHook(ctx),
      rollback: (_call, ctx) => rollbackHook(ctx),
    });
    expect(restarted.machine.lastRestoreReport).toMatchObject({
      restored: true, failClosedToSeed: false, integrityVerified: true, persistedFileOverwritten: false,
    });
    expect(restarted.machine.activeCompositionHash).toBe(targetHash);
    expect(restarted.machine.activeComposition.declaredParentCompositionHash).toBe(seedHash);
    expect(sha256File(statePath)).toBe(beforeSha);
    expect(statSync(statePath).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(statSync(statePath).size).toBe(beforeStat.size);
  }, 60_000);
});

