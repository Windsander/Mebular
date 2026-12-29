// Unified Lexicon U3 rollout state machine (contract §8).
// Node built-in imports are strictly limited to node:fs (own state.json only) and node:path.
// No atomic-json / memory store / outbox / graph / ledger / entity write module is ever imported or touched.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export const ROLLOUT_STATE_SCHEMA_VERSION = 'unified-lexicon-rollout-machine-state-v1';

export type RolloutState = 'idle' | 'shadow' | 'canary' | 'rolling_back' | 'circuit_open' | 'half_open';

export interface RolloutComposition {
  readonly compositionHash: string;
  readonly grammarVersion?: string;
  readonly grammarHash?: string;
  readonly packRecords?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface RolloutAuditRecord {
  readonly seq: number;
  readonly event: string;
  readonly atEpochMs: number;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface SafeHookResult {
  readonly valid: boolean;
  readonly failures: readonly string[];
  readonly verifiedComposition?: unknown;
  readonly verifiedPackRecords?: unknown;
  readonly verifiedGrammarVersion?: unknown;
  readonly verifiedGrammarHash?: unknown;
  readonly verifiedCompositionHash?: unknown;
  readonly verifiedParentHash?: unknown;
  readonly seedExempt?: boolean;
}

export interface RolloutPairedObservation {
  readonly inputHash?: string;
  readonly decisionInputHash?: string;
  readonly cohort?: string;
  readonly cohortKey?: string;
  readonly baselineOutcome?: string;
  readonly candidateOutcome?: string;
  readonly baselineDirect?: boolean;
  readonly candidateDirect?: boolean;
  readonly eligible?: boolean;
  readonly valuePresent?: boolean;
  readonly baselineValuePresent?: boolean;
  readonly candidateValuePresent?: boolean;
  readonly baselineLatencyMicros?: number;
  readonly candidateLatencyMicros?: number;
  readonly shadowCpuMs?: number;
  readonly candidateCpuMs?: number;
  readonly queueDepth?: number;
  readonly canonicalInvariantBreach?: boolean;
  readonly canonicalInvariantBreached?: boolean;
  readonly canonicalInvariantOk?: boolean;
  readonly cumulativeDriftFromSeedPermille?: number;
  readonly driftFromSeedPermille?: number;
  readonly cumulativeTighteningStepsFromSeed?: number;
  readonly tighteningStepsFromSeed?: number;
  readonly lexiconArrayBufferBytes?: number;
}

export interface RolloutStateMachineOptions {
  readonly statePath?: string;
  readonly now?: () => number;
  readonly seedComposition: RolloutComposition;
  readonly seedCompositionHash?: string;
  readonly rolloutPolicy?: unknown;
  readonly verifyActivationCredential?: unknown;
  readonly verifyRollbackTargetIntegrity?: unknown;
  readonly verifyStructuralProof?: unknown;
  readonly autoRestore?: boolean;
}

export interface RolloutCandidateInput {
  readonly composition?: RolloutComposition;
  readonly candidateComposition?: RolloutComposition;
  readonly compositionHash?: string;
  readonly fingerprint?: string;
  readonly proposalFingerprint?: string;
  readonly declaredParentCompositionHash?: string;
  readonly parentCompositionHash?: string;
  readonly cumulativeDriftFromSeedPermille?: number;
  readonly cumulativeTighteningStepsFromSeed?: number;
  readonly proof?: unknown;
  readonly [key: string]: unknown;
}

interface CohortStats {
  baselineDirectSamples: number;
  lostDirectToNonDirect: number;
}

interface RolloutContext {
  candidate: RolloutComposition;
  candidateHash: string;
  fingerprint: string;
  declaredParentCompositionHash: string | null;
  wasHalfOpen: boolean;
  phase: 'shadow' | 'canary';
  canaryStepIndex: number;
  phaseStartEpochMs: number;
  stepStartEpochMs: number;
  totalStartEpochMs: number;
  eligibleCount: number;
  valuePresentCount: number;
  stepEligibleCount: number;
  cohorts: Map<string, CohortStats>;
  totalBaselineDirect: number;
  totalLostDirectToNonDirect: number;
  totalPairedObservations: number;
  totalCandidateDirect: number;
  overflowCohortObservations: number;
  trackedCohorts: number;
  observedUpwardMoves: number;
  canonicalInvariantBreaches: number;
  latencyWindowBaselineMicros: number[];
  latencyWindowCandidateMicros: number[];
  consecutivePerfBreachWindows: number;
  lastArrayBufferBytes: number;
  cumulativeDriftFromSeedPermille: number;
  cumulativeTighteningStepsFromSeed: number;
  queueDepthMax: number;
  shadowCpuMsMax: number;
}

export interface RolloutEndSummary {
  readonly trigger: string;
  readonly totalBaselineDirect: number;
  readonly totalLostDirectToNonDirect: number;
  readonly totalPairedObservations: number;
  readonly overflowCohortObservations: number;
  readonly trackedCohorts: number;
  readonly atEpochMs: number;
}

export interface RestoreFromDiskReport {
  readonly restored: boolean;
  readonly failClosedToSeed: boolean;
  readonly persistedFileOverwritten: boolean;
  readonly integrityVerified: boolean;
  readonly persistedState: string | null;
  readonly effectiveState: RolloutState;
  readonly activeCompositionHash: string;
  readonly reason: string | null;
  readonly failures: readonly string[];
}

interface RolloutPolicyResolved {
  shadow: {
    minEligibleDecisions: number;
    minValuePresentDecisions: number;
    maxWallMsBeforeExpire: number;
    maxShadowCpuMsPerDecision: number;
    shadowQueueCapacity: number;
    pairedSameInput: boolean;
  };
  canarySteps: readonly { permille: number; minEligibleDecisions: number; minDwellMs: number; maxDwellMs: number }[];
  pairedFriction: {
    requireSameInputPairedComparison: boolean;
    maxCohortDirectToNonDirectPermille: number;
    minCohortBaselineDirectSamples: number;
    maxCumulativeDriftFromSeedPermille: number;
    maxCumulativeTighteningStepsFromSeed: number;
    maxTrackedCohorts: number;
  };
  autoRollbackTriggers: {
    anyCanonicalInvariantBreachImmediate: boolean;
    anyUpwardOutcomeLatticeMoveImmediate: boolean;
    rollbackToLastVerifiedStableAnchorNotPrevStep: boolean;
    directToSeedWhenCumulativeDriftExceeded: boolean;
    maxDirectRateDropAbsPermillePointsPaired: number;
    maxDirectRateDropRelPermillePaired: number;
    maxLatencyMedianRelIncreasePermille: number;
    maxLatencyMedianAbsIncreaseMicros: number;
    maxLexiconArrayBufferBytesTotal: number;
    consecutiveWindowsRequiredForPerfBreach: number;
    totalCanaryMaxWallMs: number;
  };
  circuitBreaker: {
    openAfterRollbacksInWindow: number;
    rollingWindowMs: number;
    initialOpenMs: number;
    maxOpenMs: number;
    backoffMultiplier: number;
    halfOpenMaxProbes: number;
    healthyPeriodToResetMs: number;
  };
  cooldownQuarantine: {
    rejectedDeltaCooldownMs: number;
    rolledBackDeltaQuarantineMs: number;
    maxQuarantineFingerprints: number;
  };
}

const DEFAULT_ROLLOUT_POLICY_INTERNAL: RolloutPolicyResolved = {
  shadow: {
    minEligibleDecisions: 2000,
    minValuePresentDecisions: 500,
    maxWallMsBeforeExpire: 86_400_000,
    maxShadowCpuMsPerDecision: 3,
    shadowQueueCapacity: 64,
    pairedSameInput: true,
  },
  canarySteps: [
    { permille: 10, minEligibleDecisions: 1000, minDwellMs: 600_000, maxDwellMs: 21_600_000 },
    { permille: 100, minEligibleDecisions: 5000, minDwellMs: 1_800_000, maxDwellMs: 21_600_000 },
    { permille: 500, minEligibleDecisions: 10_000, minDwellMs: 3_600_000, maxDwellMs: 21_600_000 },
  ],
  pairedFriction: {
    requireSameInputPairedComparison: true,
    maxCohortDirectToNonDirectPermille: 20,
    minCohortBaselineDirectSamples: 200,
    maxCumulativeDriftFromSeedPermille: 50,
    maxCumulativeTighteningStepsFromSeed: 32,
    maxTrackedCohorts: 128,
  },
  autoRollbackTriggers: {
    anyCanonicalInvariantBreachImmediate: true,
    anyUpwardOutcomeLatticeMoveImmediate: true,
    rollbackToLastVerifiedStableAnchorNotPrevStep: true,
    directToSeedWhenCumulativeDriftExceeded: true,
    maxDirectRateDropAbsPermillePointsPaired: 5,
    maxDirectRateDropRelPermillePaired: 50,
    maxLatencyMedianRelIncreasePermille: 200,
    maxLatencyMedianAbsIncreaseMicros: 2000,
    maxLexiconArrayBufferBytesTotal: 33_554_432,
    consecutiveWindowsRequiredForPerfBreach: 2,
    totalCanaryMaxWallMs: 86_400_000,
  },
  circuitBreaker: {
    openAfterRollbacksInWindow: 3,
    rollingWindowMs: 86_400_000,
    initialOpenMs: 86_400_000,
    maxOpenMs: 604_800_000,
    backoffMultiplier: 2,
    halfOpenMaxProbes: 1,
    healthyPeriodToResetMs: 604_800_000,
  },
  cooldownQuarantine: {
    rejectedDeltaCooldownMs: 86_400_000,
    rolledBackDeltaQuarantineMs: 604_800_000,
    maxQuarantineFingerprints: 8192,
  },
};

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

function canonicalPackRecordArray(records: unknown): Array<{ packId: string; packVersion: string; contentHash: string }> | null {
  if (!Array.isArray(records)) return null;
  const normalized: Array<{ packId: string; packVersion: string; contentHash: string }> = [];
  for (const item of records) {
    if (!isObj(item)) return null;
    const packId = item.packId;
    const packVersion = item.packVersion;
    const contentHash = item.contentHash;
    if (typeof packId !== 'string' || typeof packVersion !== 'string' || typeof contentHash !== 'string') return null;
    normalized.push({ packId, packVersion, contentHash });
  }
  normalized.sort((a, b) => {
    if (a.packId !== b.packId) return a.packId < b.packId ? -1 : 1;
    if (a.packVersion !== b.packVersion) return a.packVersion < b.packVersion ? -1 : 1;
    return a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : 0;
  });
  return normalized;
}

function normalizePackRecords(records: unknown): string | null {
  const normalized = canonicalPackRecordArray(records);
  return normalized === null ? null : stableStringify(normalized);
}

function sanitizeComposition(target: Record<string, unknown>): RolloutComposition {
  const out: Record<string, unknown> = {
    compositionHash: String(target.compositionHash),
  };
  if (typeof target.grammarVersion === 'string') out.grammarVersion = target.grammarVersion;
  if (typeof target.grammarHash === 'string') out.grammarHash = target.grammarHash;
  if (typeof target.declaredParentCompositionHash === 'string' && target.declaredParentCompositionHash.length > 0) {
    out.declaredParentCompositionHash = target.declaredParentCompositionHash;
  }
  if (Array.isArray(target.packRecords)) {
    out.packRecords = target.packRecords.map((r) => {
      if (!isObj(r)) return r;
      const record: Record<string, unknown> = {};
      for (const key of ['lang', 'packId', 'packVersion', 'contentHash']) {
        if (r[key] !== undefined) record[key] = r[key];
      }
      return record;
    });
  }
  return out as RolloutComposition;
}

function resolvePolicy(raw: unknown): RolloutPolicyResolved {
  const base = deepClone(DEFAULT_ROLLOUT_POLICY_INTERNAL);
  if (raw === undefined) return base;
  const expected = {
    schemaVersion: 'unified-lexicon-rollout-policy-v1',
    policyVersion: '1.0.0',
    humanApprovalRequired: false,
    externalSigningServiceRequired: false,
    machineIntegrityCredentialRequired: true,
    shadow: base.shadow,
    canarySteps: base.canarySteps,
    pairedFriction: base.pairedFriction,
    autoRollbackTriggers: base.autoRollbackTriggers,
    circuitBreaker: base.circuitBreaker,
    cooldownQuarantine: base.cooldownQuarantine,
  };
  if (!isObj(raw) || stableStringify(raw) !== stableStringify(expected)) {
    throw new Error('ROLLOUT_POLICY_INVALID:non_default_or_weakened_rollout_policy');
  }
  return base;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class RolloutStateMachine {
  readonly statePath: string | null;
  readonly seedComposition: RolloutComposition;
  readonly seedCompositionHash: string;
  readonly policy: RolloutPolicyResolved;

  state: RolloutState = 'idle';
  seq = 0;
  lastVerifiedStableAnchor: RolloutComposition;
  activeComposition: RolloutComposition;
  activeCompositionHash: string;
  rollbackHistoryEpochMs: number[] = [];
  consecutiveBackoffs = 0;
  circuitOpenUntilEpochMs = 0;
  lastHealthySinceEpochMs: number | null = null;
  cooldownUntilByFingerprint: Record<string, number> = {};
  quarantineUntilByFingerprint: Record<string, number> = {};
  auditJournalTail: RolloutAuditRecord[] = [];
  rollout: RolloutContext | null = null;
  halfOpenProbesUsed = 0;
  lastRolloutEndSummary: RolloutEndSummary | null = null;
  lastRestoreReport: RestoreFromDiskReport | null = null;

  private readonly nowFn: (() => number) | null;
  private readonly verifyActivationCredentialHook: unknown;
  private readonly verifyRollbackTargetIntegrityHook: unknown;
  private readonly verifyStructuralProofHook: unknown;
  private tmpSeq = 0;
  private readonly maxAuditTail = 500;

  constructor(options: RolloutStateMachineOptions) {
    if (!isObj(options) || !isObj(options.seedComposition) || typeof options.seedComposition.compositionHash !== 'string') {
      throw new Error('SEED_COMPOSITION_REQUIRED');
    }
    const seed = sanitizeComposition(options.seedComposition as unknown as Record<string, unknown>);
    this.seedComposition = deepClone(seed);
    this.seedCompositionHash = typeof options.seedCompositionHash === 'string' && options.seedCompositionHash.length > 0
      ? options.seedCompositionHash
      : seed.compositionHash;
    this.statePath = typeof options.statePath === 'string' && options.statePath.length > 0 ? options.statePath : null;
    this.nowFn = typeof options.now === 'function' ? options.now : null;
    this.policy = resolvePolicy(options.rolloutPolicy);
    this.verifyActivationCredentialHook = typeof options.verifyActivationCredential === 'function'
      ? options.verifyActivationCredential
      : (_ctx: unknown): SafeHookResult => ({ valid: false, failures: ['MISSING_VERIFY_ACTIVATION_CREDENTIAL_HOOK'] });
    this.verifyRollbackTargetIntegrityHook = typeof options.verifyRollbackTargetIntegrity === 'function'
      ? options.verifyRollbackTargetIntegrity
      : (_ctx: unknown): SafeHookResult => ({ valid: false, failures: ['MISSING_VERIFY_ROLLBACK_TARGET_INTEGRITY_HOOK'] });
    this.verifyStructuralProofHook = typeof options.verifyStructuralProof === 'function' ? options.verifyStructuralProof : null;
    this.lastVerifiedStableAnchor = deepClone(this.seedComposition);
    this.activeComposition = deepClone(this.seedComposition);
    this.activeCompositionHash = this.seedCompositionHash;
    if (this.statePath && existsSync(this.statePath) && options.autoRestore !== false) {
      this.restoreFromDisk();
    }
  }

  private now(override?: number | Record<string, unknown>): number {
    if (typeof override === 'number' && Number.isFinite(override)) return override;
    if (override && typeof override === 'object') {
      const candidate = (override as Record<string, unknown>).nowEpochMs ?? (override as Record<string, unknown>).now;
      if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
    }
    if (this.nowFn) {
      const v = this.nowFn();
      return Number.isFinite(v) ? v : 0;
    }
    return 0;
  }

  private safeCallHook(hook: unknown, context: Record<string, unknown>): SafeHookResult {
    if (typeof hook !== 'function') return { valid: false, failures: ['HOOK_MISSING'] };
    try {
      const result = (hook as (ctx: Record<string, unknown>, extra?: Record<string, unknown>) => unknown)(context, context);
      if (result !== null && typeof result === 'object' && (result as { valid?: unknown }).valid === true) {
        const failures = Array.isArray((result as { failures?: unknown }).failures)
          ? ((result as { failures?: unknown[] }).failures ?? []).map(String) : [];
        const record = result as Record<string, unknown>;
        const extras: Record<string, unknown> = {};
        for (const key of ['verifiedComposition', 'verifiedPackRecords', 'verifiedGrammarVersion', 'verifiedGrammarHash', 'verifiedCompositionHash', 'verifiedParentHash', 'seedExempt']) {
          if (record[key] !== undefined) extras[key] = deepClone(record[key]);
        }
        return { valid: true, failures, ...extras } as SafeHookResult;
      }
      let failures: string[] = [];
      if (result !== null && typeof result === 'object' && Array.isArray((result as { failures?: unknown }).failures)) {
        failures = ((result as { failures?: unknown[] }).failures ?? []).map(String);
      }
      return { valid: false, failures: failures.length > 0 ? failures : ['HOOK_RETURNED_INVALID'] };
    } catch (error) {
      return { valid: false, failures: [`HOOK_THREW:${String((error as Error)?.message ?? error)}`] };
    }
  }

  private audit(event: string, detail: Record<string, unknown>, nowEpochMs: number): void {
    this.seq += 1;
    this.auditJournalTail.push({
      seq: this.seq,
      event,
      atEpochMs: nowEpochMs,
      detail: deepClone(detail),
    });
    if (this.auditJournalTail.length > this.maxAuditTail) {
      this.auditJournalTail.splice(0, this.auditJournalTail.length - this.maxAuditTail);
    }
  }

  private snapshotState(): Record<string, unknown> {
    return {
      schemaVersion: ROLLOUT_STATE_SCHEMA_VERSION,
      state: this.state,
      seq: this.seq,
      lastVerifiedStableAnchor: deepClone(this.lastVerifiedStableAnchor),
      activeComposition: deepClone(this.activeComposition),
      activeCompositionHash: this.activeCompositionHash,
      rollbackHistoryEpochMs: [...this.rollbackHistoryEpochMs],
      consecutiveBackoffs: this.consecutiveBackoffs,
      circuitOpenUntilEpochMs: this.circuitOpenUntilEpochMs,
      lastHealthySinceEpochMs: this.lastHealthySinceEpochMs,
      cooldownUntilByFingerprint: { ...this.cooldownUntilByFingerprint },
      quarantineUntilByFingerprint: { ...this.quarantineUntilByFingerprint },
      auditJournalTail: deepClone(this.auditJournalTail),
    };
  }

  private persist(): void {
    if (!this.statePath) return;
    const dir = dirname(this.statePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    const tmpPath = `${this.statePath}.tmp-${process.pid}-${this.tmpSeq++}`;
    try {
      writeFileSync(tmpPath, JSON.stringify(this.snapshotState(), null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(tmpPath, 0o600); } catch { /* best effort */ }
      renameSync(tmpPath, this.statePath);
      try { chmodSync(this.statePath, 0o600); } catch { /* best effort */ }
    } catch (error) {
      try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup */ }
      throw error;
    }
  }

  private pruneExpiredMaps(nowEpochMs: number): void {
    for (const key of Object.keys(this.cooldownUntilByFingerprint)) {
      if ((this.cooldownUntilByFingerprint[key] ?? 0) <= nowEpochMs) delete this.cooldownUntilByFingerprint[key];
    }
    for (const key of Object.keys(this.quarantineUntilByFingerprint)) {
      if ((this.quarantineUntilByFingerprint[key] ?? 0) <= nowEpochMs) delete this.quarantineUntilByFingerprint[key];
    }
  }

  private addQuarantine(fingerprint: string | null, nowEpochMs: number): boolean {
    if (!fingerprint) return true;
    this.pruneExpiredMaps(nowEpochMs);
    if (!Object.prototype.hasOwnProperty.call(this.quarantineUntilByFingerprint, fingerprint)
      && Object.keys(this.quarantineUntilByFingerprint).length >= this.policy.cooldownQuarantine.maxQuarantineFingerprints) {
      return false;
    }
    this.quarantineUntilByFingerprint[fingerprint] = nowEpochMs + this.policy.cooldownQuarantine.rolledBackDeltaQuarantineMs;
    return true;
  }

  private addCooldown(fingerprint: string | null, nowEpochMs: number): void {
    if (!fingerprint) return;
    this.pruneExpiredMaps(nowEpochMs);
    this.cooldownUntilByFingerprint[fingerprint] = nowEpochMs + this.policy.cooldownQuarantine.rejectedDeltaCooldownMs;
  }

  private isFingerprintBlocked(fingerprint: string, nowEpochMs: number): { blocked: boolean; reason: string | null } {
    this.pruneExpiredMaps(nowEpochMs);
    const q = this.quarantineUntilByFingerprint[fingerprint];
    if (typeof q === 'number' && q > nowEpochMs) return { blocked: true, reason: 'DELTA_IN_QUARANTINE' };
    const c = this.cooldownUntilByFingerprint[fingerprint];
    if (typeof c === 'number' && c > nowEpochMs) return { blocked: true, reason: 'DELTA_IN_COOLDOWN' };
    return { blocked: false, reason: null };
  }

  private tickCircuitAndHealth(nowEpochMs: number): void {
    if (this.state === 'circuit_open' && nowEpochMs >= this.circuitOpenUntilEpochMs) {
      this.state = 'half_open';
      this.halfOpenProbesUsed = 0;
      this.audit('circuit_transition_half_open', {}, nowEpochMs);
      this.persist();
    }
    if (this.state === 'idle' && this.lastHealthySinceEpochMs !== null
      && nowEpochMs - this.lastHealthySinceEpochMs >= this.policy.circuitBreaker.healthyPeriodToResetMs) {
      this.consecutiveBackoffs = 0;
      this.lastHealthySinceEpochMs = null;
      this.audit('circuit_backoff_reset_after_healthy_period', {}, nowEpochMs);
      this.persist();
    }
  }

  private contextTotals(ctx: RolloutContext): { totalBaselineDirect: number; totalLostDirectToNonDirect: number; overflowCohortObservations: number; trackedCohorts: number } {
    return {
      totalBaselineDirect: ctx.totalBaselineDirect,
      totalLostDirectToNonDirect: ctx.totalLostDirectToNonDirect,
      overflowCohortObservations: ctx.overflowCohortObservations,
      trackedCohorts: ctx.trackedCohorts,
    };
  }

  private failClosedToSeed(reason: string, failures: readonly string[] = [], nowEpochMs = 0): RestoreFromDiskReport {
    this.activeComposition = deepClone(this.seedComposition);
    this.lastVerifiedStableAnchor = deepClone(this.seedComposition);
    this.activeCompositionHash = this.seedCompositionHash;
    this.state = 'idle';
    this.rollout = null;
    this.halfOpenProbesUsed = 0;
    this.circuitOpenUntilEpochMs = 0;
    this.consecutiveBackoffs = 0;
    this.lastHealthySinceEpochMs = null;
    this.audit('restore_from_disk_integrity_verification_failed', {
      reason,
      failures: [...failures],
      effectiveState: 'idle',
      activeCompositionHash: this.activeCompositionHash,
      persistedFileOverwritten: false,
    }, nowEpochMs);
    return {
      restored: false,
      failClosedToSeed: true,
      persistedFileOverwritten: false,
      integrityVerified: false,
      persistedState: null,
      effectiveState: 'idle',
      activeCompositionHash: this.activeCompositionHash,
      reason,
      failures: [...failures],
    };
  }

  private extractHookVerifiedComposition(result: SafeHookResult, expectedHash: string): { ok: boolean; composition: RolloutComposition | null; failures: string[] } {
    let raw: unknown = result.verifiedComposition;
    if (!isObj(raw) && Array.isArray(result.verifiedPackRecords)) {
      raw = {
        compositionHash: typeof result.verifiedCompositionHash === 'string' ? result.verifiedCompositionHash : expectedHash,
        packRecords: result.verifiedPackRecords,
        ...(typeof result.verifiedGrammarVersion === 'string' ? { grammarVersion: result.verifiedGrammarVersion } : {}),
        ...(typeof result.verifiedGrammarHash === 'string' ? { grammarHash: result.verifiedGrammarHash } : {}),
      };
    }
    if (!isObj(raw)) return { ok: false, composition: null, failures: ['VERIFIED_COMPOSITION_REQUIRED'] };
    if (typeof raw.compositionHash !== 'string' || raw.compositionHash !== expectedHash) {
      return { ok: false, composition: null, failures: ['VERIFIED_COMPOSITION_HASH_MISMATCH'] };
    }
    const records = canonicalPackRecordArray(raw.packRecords);
    if (records === null) return { ok: false, composition: null, failures: ['VERIFIED_PACK_RECORDS_INVALID'] };
    if (raw.grammarVersion !== undefined && typeof raw.grammarVersion !== 'string') {
      return { ok: false, composition: null, failures: ['VERIFIED_GRAMMAR_VERSION_INVALID'] };
    }
    if (raw.grammarHash !== undefined && typeof raw.grammarHash !== 'string') {
      return { ok: false, composition: null, failures: ['VERIFIED_GRAMMAR_HASH_INVALID'] };
    }
    if (raw.declaredParentCompositionHash !== undefined && typeof raw.declaredParentCompositionHash !== 'string') {
      return { ok: false, composition: null, failures: ['VERIFIED_DECLARED_PARENT_HASH_INVALID'] };
    }
    const out: Record<string, unknown> = { compositionHash: expectedHash, packRecords: records };
    if (typeof raw.grammarVersion === 'string') out.grammarVersion = raw.grammarVersion;
    if (typeof raw.grammarHash === 'string') out.grammarHash = raw.grammarHash;
    if (typeof raw.declaredParentCompositionHash === 'string' && raw.declaredParentCompositionHash.length > 0) {
      out.declaredParentCompositionHash = raw.declaredParentCompositionHash;
    } else if (typeof result.verifiedParentHash === 'string' && result.verifiedParentHash.length > 0) {
      out.declaredParentCompositionHash = result.verifiedParentHash;
    }
    return { ok: true, composition: out as RolloutComposition, failures: [] };
  }

  private compareCompositionToVerified(target: Record<string, unknown>, verified: RolloutComposition): string[] {
    const failures: string[] = [];
    const targetRecords = normalizePackRecords(target.packRecords);
    const verifiedRecords = normalizePackRecords(verified.packRecords);
    if (targetRecords === null || verifiedRecords === null || targetRecords !== verifiedRecords) failures.push('TARGET_PACK_RECORDS_MISMATCH');
    if (typeof target.grammarVersion === 'string') {
      if (typeof verified.grammarVersion !== 'string' || target.grammarVersion !== verified.grammarVersion) failures.push('TARGET_GRAMMAR_VERSION_MISMATCH');
    } else if (target.grammarVersion !== undefined && target.grammarVersion !== null) {
      failures.push('TARGET_GRAMMAR_VERSION_MISMATCH');
    }
    if (typeof target.grammarHash === 'string') {
      if (typeof verified.grammarHash !== 'string' || target.grammarHash !== verified.grammarHash) failures.push('TARGET_GRAMMAR_HASH_MISMATCH');
    } else if (target.grammarHash !== undefined && target.grammarHash !== null) {
      failures.push('TARGET_GRAMMAR_HASH_MISMATCH');
    }
    if (typeof target.declaredParentCompositionHash === 'string') {
      if (typeof verified.declaredParentCompositionHash !== 'string'
        || target.declaredParentCompositionHash !== verified.declaredParentCompositionHash) {
        failures.push('TARGET_DECLARED_PARENT_HASH_MISMATCH');
      }
    } else if (target.declaredParentCompositionHash !== undefined && target.declaredParentCompositionHash !== null) {
      failures.push('TARGET_DECLARED_PARENT_HASH_MISMATCH');
    }
    return failures;
  }

  private materializeVerifiedTarget(target: unknown, field: string, nowEpochMs: number): { ok: boolean; materialized: RolloutComposition | null; isSeed: boolean; failures: string[] } {
    if (!isObj(target) || typeof target.compositionHash !== 'string' || target.compositionHash.length === 0) {
      return { ok: false, materialized: null, isSeed: false, failures: [`${field}:TARGET_INVALID`] };
    }
    const targetRecordsRaw = target.packRecords;
    const seedRecordsRaw = this.seedComposition.packRecords;
    const targetHasRecords = targetRecordsRaw !== undefined && targetRecordsRaw !== null;
    const seedHasRecords = seedRecordsRaw !== undefined && seedRecordsRaw !== null;
    const recordsNorm = normalizePackRecords(targetRecordsRaw);
    const seedRecordsNorm = normalizePackRecords(seedRecordsRaw);
    let recordsMatch = false;
    if (!targetHasRecords && !seedHasRecords) recordsMatch = true;
    else if (targetHasRecords && seedHasRecords) {
      recordsMatch = recordsNorm !== null && seedRecordsNorm !== null && recordsNorm === seedRecordsNorm;
    }
    if (target.compositionHash === this.seedCompositionHash && !recordsMatch) {
      return { ok: false, materialized: null, isSeed: false, failures: [`${field}:SEED_COMPOSITION_BINDING_MISMATCH`] };
    }
    const isSeed = target.compositionHash === this.seedCompositionHash && recordsMatch;
    if (isSeed) {
      // Seed target MUST materialize from constructor deep clone; never copy extra fields from disk.
      return { ok: true, materialized: deepClone(this.seedComposition), isSeed: true, failures: [] };
    }
    const targetDeclaredParent = typeof target.declaredParentCompositionHash === 'string' && target.declaredParentCompositionHash.length > 0
      ? { declaredParentCompositionHash: target.declaredParentCompositionHash, targetDeclaredParentCompositionHash: target.declaredParentCompositionHash }
      : {};
    const integrity = this.safeCallHook(this.verifyRollbackTargetIntegrityHook, {
      phase: 'restore_from_disk',
      field,
      target,
      targetKind: 'non_seed',
      targetComposition: target,
      targetCompositionHash: target.compositionHash,
      compositionHash: target.compositionHash,
      seedCompositionHash: this.seedCompositionHash,
      ...targetDeclaredParent,
      nowEpochMs,
    });
    const activation = this.safeCallHook(this.verifyActivationCredentialHook, {
      phase: 'restore_from_disk',
      field,
      target,
      targetKind: 'non_seed',
      candidateComposition: target,
      candidateCompositionHash: target.compositionHash,
      seedCompositionHash: this.seedCompositionHash,
      ...targetDeclaredParent,
      nowEpochMs,
    });
    const failures: string[] = [];
    if (!integrity.valid) failures.push(...integrity.failures.map((f) => `ROLLBACK_TARGET_INTEGRITY:${f}`));
    if (!activation.valid) failures.push(...activation.failures.map((f) => `ACTIVATION_CREDENTIAL:${f}`));
    if (failures.length > 0) return { ok: false, materialized: null, isSeed: false, failures };
    const verifiedCompositions: RolloutComposition[] = [];
    if (integrity.valid) {
      const verified = this.extractHookVerifiedComposition(integrity, target.compositionHash);
      if (!verified.ok || !verified.composition) {
        failures.push(...verified.failures.map((f) => `ROLLBACK_TARGET_VERIFIED_COMPOSITION:${f}`));
      } else verifiedCompositions.push(verified.composition);
    }
    if (activation.valid) {
      const verified = this.extractHookVerifiedComposition(activation, target.compositionHash);
      if (!verified.ok || !verified.composition) {
        failures.push(...verified.failures.map((f) => `ACTIVATION_VERIFIED_COMPOSITION:${f}`));
      } else verifiedCompositions.push(verified.composition);
    }
    if (failures.length > 0) {
      return { ok: false, materialized: null, isSeed: false, failures };
    }
    if (verifiedCompositions.length === 0) {
      failures.push(`${field}:VERIFIED_COMPOSITION_REQUIRED`);
      return { ok: false, materialized: null, isSeed: false, failures };
    }
    if (verifiedCompositions.length > 1 && stableStringify(verifiedCompositions[0]) !== stableStringify(verifiedCompositions[1])) {
      failures.push(`${field}:VERIFIED_COMPOSITION_INCONSISTENT`);
      return { ok: false, materialized: null, isSeed: false, failures };
    }
    const verified = verifiedCompositions[0]!;
    const mismatches = this.compareCompositionToVerified(target, verified);
    if (mismatches.length > 0) {
      failures.push(...mismatches.map((f) => `${field}:${f}`));
      return { ok: false, materialized: null, isSeed: false, failures };
    }
    return { ok: true, materialized: deepClone(verified), isSeed: false, failures: [] };
  }

  restoreFromDisk(pathOverride?: string): RestoreFromDiskReport {
    const nowEpochMs = this.now();
    const readPath = typeof pathOverride === 'string' && pathOverride.length > 0 ? pathOverride : this.statePath;
    if (!readPath) {
      const report: RestoreFromDiskReport = {
        restored: false, failClosedToSeed: false, persistedFileOverwritten: false, integrityVerified: false,
        persistedState: null, effectiveState: this.state, activeCompositionHash: this.activeCompositionHash,
        reason: 'NO_STATE_PATH', failures: ['NO_STATE_PATH'],
      };
      this.lastRestoreReport = report;
      return report;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(readPath, 'utf8')) as unknown;
    } catch (error) {
      const report = this.failClosedToSeed('RESTORE_PARSE_FAILED', [String((error as Error)?.message ?? error)], nowEpochMs);
      this.lastRestoreReport = { ...report, persistedFileOverwritten: false };
      return this.lastRestoreReport;
    }
    if (!isObj(raw) || typeof raw.state !== 'string') {
      const report = this.failClosedToSeed('RESTORE_STATE_INVALID', ['RAW_STATE_INVALID'], nowEpochMs);
      this.lastRestoreReport = report;
      return report;
    }
    const persistedState = raw.state;
    const crashState = persistedState === 'shadow' || persistedState === 'canary' || persistedState === 'rolling_back';
    const nonCrashAllowed = persistedState === 'idle' || persistedState === 'circuit_open' || persistedState === 'half_open';
    if (!crashState && !nonCrashAllowed) {
      const report = this.failClosedToSeed('RESTORE_STATE_UNKNOWN', [`UNKNOWN_STATE:${persistedState}`], nowEpochMs);
      this.lastRestoreReport = { ...report, persistedState };
      return this.lastRestoreReport;
    }
    const rawActive = raw.activeComposition;
    const rawAnchor = raw.lastVerifiedStableAnchor;
    if (crashState) {
      const anchorRes = this.materializeVerifiedTarget(rawAnchor, 'lastVerifiedStableAnchor', nowEpochMs);
      if (!anchorRes.ok || !anchorRes.materialized) {
        const report = this.failClosedToSeed('ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED', anchorRes.failures, nowEpochMs);
        this.lastRestoreReport = { ...report, persistedState };
        return this.lastRestoreReport;
      }
      // Restore rollback/circuit/quarantine metadata from disk (sanitized).
      this.restoreMetadata(raw);
      this.activeComposition = anchorRes.materialized;
      this.lastVerifiedStableAnchor = deepClone(anchorRes.materialized);
      this.activeCompositionHash = anchorRes.materialized.compositionHash;
      this.rollout = null;
      this.state = 'idle';
      this.halfOpenProbesUsed = 0;
      this.audit('restart_restored_state', {
        persistedState,
        effectiveState: 'idle',
        activeCompositionHash: this.activeCompositionHash,
        integrityVerified: true,
      }, nowEpochMs);
      let persistedFileOverwritten = false;
      if (this.statePath) {
        this.persist();
        persistedFileOverwritten = true;
      }
      const report: RestoreFromDiskReport = {
        restored: true, failClosedToSeed: false, persistedFileOverwritten, integrityVerified: true,
        persistedState, effectiveState: 'idle', activeCompositionHash: this.activeCompositionHash,
        reason: null, failures: [],
      };
      this.lastRestoreReport = report;
      return report;
    }
    // Non-crash: verify active + anchor targets; idle requires raw activeCompositionHash self-consistency.
    if (persistedState === 'idle' && (!isObj(rawActive) || raw.activeCompositionHash !== rawActive.compositionHash)) {
      const report = this.failClosedToSeed('ACTIVE_COMPOSITION_HASH_SELF_INCONSISTENT', ['ACTIVE_COMPOSITION_HASH_MISMATCH'], nowEpochMs);
      this.lastRestoreReport = { ...report, persistedState };
      return this.lastRestoreReport;
    }
    const activeRes = this.materializeVerifiedTarget(rawActive, 'activeComposition', nowEpochMs);
    if (!activeRes.ok || !activeRes.materialized) {
      const report = this.failClosedToSeed('ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED', activeRes.failures, nowEpochMs);
      this.lastRestoreReport = { ...report, persistedState };
      return this.lastRestoreReport;
    }
    const anchorRes = this.materializeVerifiedTarget(rawAnchor, 'lastVerifiedStableAnchor', nowEpochMs);
    if (!anchorRes.ok || !anchorRes.materialized) {
      const report = this.failClosedToSeed('ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED', anchorRes.failures, nowEpochMs);
      this.lastRestoreReport = { ...report, persistedState };
      return this.lastRestoreReport;
    }
    this.restoreMetadata(raw);
    this.activeComposition = activeRes.materialized;
    this.lastVerifiedStableAnchor = deepClone(anchorRes.materialized);
    this.activeCompositionHash = activeRes.materialized.compositionHash;
    this.rollout = null;
    this.state = persistedState as RolloutState;
    this.audit('restart_restored_state', {
      persistedState,
      effectiveState: this.state,
      activeCompositionHash: this.activeCompositionHash,
      integrityVerified: true,
    }, nowEpochMs);
    // Non-crash restore leaves disk untouched (no unnecessary rewrite); report reflects zero disk writes.
    const report: RestoreFromDiskReport = {
      restored: true, failClosedToSeed: false, persistedFileOverwritten: false, integrityVerified: true,
      persistedState, effectiveState: this.state, activeCompositionHash: this.activeCompositionHash,
      reason: null, failures: [],
    };
    this.lastRestoreReport = report;
    return report;
  }

  private restoreMetadata(raw: Record<string, unknown>): void {
    if (typeof raw.seq === 'number' && Number.isSafeInteger(raw.seq) && raw.seq >= 0) this.seq = raw.seq;
    if (Array.isArray(raw.rollbackHistoryEpochMs)) {
      this.rollbackHistoryEpochMs = raw.rollbackHistoryEpochMs.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    } else this.rollbackHistoryEpochMs = [];
    if (typeof raw.consecutiveBackoffs === 'number' && Number.isSafeInteger(raw.consecutiveBackoffs) && raw.consecutiveBackoffs >= 0) {
      this.consecutiveBackoffs = raw.consecutiveBackoffs;
    }
    if (typeof raw.circuitOpenUntilEpochMs === 'number' && Number.isFinite(raw.circuitOpenUntilEpochMs)) {
      this.circuitOpenUntilEpochMs = raw.circuitOpenUntilEpochMs;
    }
    if (typeof raw.lastHealthySinceEpochMs === 'number' && Number.isFinite(raw.lastHealthySinceEpochMs)) {
      this.lastHealthySinceEpochMs = raw.lastHealthySinceEpochMs;
    } else this.lastHealthySinceEpochMs = null;
    this.cooldownUntilByFingerprint = {};
    if (isObj(raw.cooldownUntilByFingerprint)) {
      for (const [fp, until] of Object.entries(raw.cooldownUntilByFingerprint)) {
        if (typeof until === 'number' && Number.isFinite(until)) this.cooldownUntilByFingerprint[fp] = until;
      }
    }
    this.quarantineUntilByFingerprint = {};
    if (isObj(raw.quarantineUntilByFingerprint)) {
      const entries = Object.entries(raw.quarantineUntilByFingerprint)
        .filter(([, until]) => typeof until === 'number' && Number.isFinite(until))
        .sort((a, b) => (a[1] as number) - (b[1] as number));
      const max = this.policy.cooldownQuarantine.maxQuarantineFingerprints;
      for (const [fp, until] of entries.slice(Math.max(0, entries.length - max))) {
        this.quarantineUntilByFingerprint[fp] = until as number;
      }
    }
    if (Array.isArray(raw.auditJournalTail)) {
      const records: RolloutAuditRecord[] = [];
      for (const item of raw.auditJournalTail) {
        if (!isObj(item) || typeof item.event !== 'string') continue;
        records.push({
          seq: typeof item.seq === 'number' && Number.isFinite(item.seq) ? item.seq : 0,
          event: item.event,
          atEpochMs: typeof item.atEpochMs === 'number' && Number.isFinite(item.atEpochMs) ? item.atEpochMs : 0,
          detail: isObj(item.detail) ? deepClone(item.detail) : {},
        });
      }
      this.auditJournalTail = records.slice(Math.max(0, records.length - this.maxAuditTail));
    }
  }

  private normalizeCandidate(candidate: RolloutCandidateInput): { composition: RolloutComposition | null; candidateHash: string | null; fingerprint: string; declaredParent: string | null; rejectionReason: string | null } {
    const rawComp = isObj(candidate.composition) ? candidate.composition
      : (isObj(candidate.candidateComposition) ? candidate.candidateComposition
        : (isObj(candidate.candidate) ? candidate.candidate
          : (typeof candidate.compositionHash === 'string' ? candidate as unknown as Record<string, unknown> : null)));
    if (!rawComp || typeof rawComp.compositionHash !== 'string' || rawComp.compositionHash.length === 0) {
      return { composition: null, candidateHash: null, fingerprint: '', declaredParent: null, rejectionReason: 'CANDIDATE_COMPOSITION_HASH_MISSING' };
    }
    const innerHash = rawComp.compositionHash;
    if (typeof candidate.compositionHash === 'string' && candidate.compositionHash.length > 0 && candidate.compositionHash !== innerHash) {
      return { composition: null, candidateHash: null, fingerprint: '', declaredParent: null, rejectionReason: 'CANDIDATE_COMPOSITION_HASH_MISMATCH' };
    }
    const composition = sanitizeComposition(rawComp as unknown as Record<string, unknown>);
    // Validate packRecords shape and seed identity binding.
    if (rawComp.packRecords !== undefined && rawComp.packRecords !== null) {
      const recordsNorm = normalizePackRecords(rawComp.packRecords);
      if (recordsNorm === null) {
        return { composition: null, candidateHash: null, fingerprint: '', declaredParent: null, rejectionReason: 'CANDIDATE_PACK_RECORDS_INVALID' };
      }
      if (innerHash === this.seedCompositionHash) {
        const seedNorm = normalizePackRecords(this.seedComposition.packRecords);
        if (seedNorm === null || recordsNorm !== seedNorm) {
          return { composition: null, candidateHash: null, fingerprint: '', declaredParent: null, rejectionReason: 'CANDIDATE_SEED_COMPOSITION_BINDING_MISMATCH' };
        }
      }
    } else if (innerHash === this.seedCompositionHash && this.seedComposition.packRecords !== undefined && this.seedComposition.packRecords !== null) {
      return { composition: null, candidateHash: null, fingerprint: '', declaredParent: null, rejectionReason: 'CANDIDATE_SEED_COMPOSITION_BINDING_MISMATCH' };
    }
    const candidateHash = innerHash;
    const fingerprint = typeof candidate.fingerprint === 'string' && candidate.fingerprint.length > 0
      ? candidate.fingerprint
      : (typeof candidate.proposalFingerprint === 'string' && candidate.proposalFingerprint.length > 0
        ? candidate.proposalFingerprint : candidateHash);
    const declaredParent = typeof candidate.declaredParentCompositionHash === 'string'
      ? candidate.declaredParentCompositionHash
      : (typeof candidate.parentCompositionHash === 'string' ? candidate.parentCompositionHash : null);
    return { composition, candidateHash, fingerprint, declaredParent, rejectionReason: null };
  }

  startRollout(candidateInput: RolloutCandidateInput, optionsOrNow?: number | Record<string, unknown>): Record<string, unknown> {
    let candidateRaw = isObj(candidateInput) ? { ...(candidateInput as Record<string, unknown>) } : {};
    let nowOverride: number | Record<string, unknown> | undefined = typeof optionsOrNow === 'number' ? optionsOrNow : undefined;
    if (isObj(optionsOrNow)) {
      candidateRaw = { ...candidateRaw, ...optionsOrNow };
      if (typeof optionsOrNow.nowEpochMs === 'number') nowOverride = optionsOrNow.nowEpochMs;
    }
    const nowEpochMs = this.now(nowOverride);
    this.tickCircuitAndHealth(nowEpochMs);
    if (this.state === 'shadow' || this.state === 'canary' || this.state === 'rolling_back') {
      return { ok: false, accepted: false, action: 'start_rejected', reason: 'ROLLOUT_ALREADY_ACTIVE', state: this.state };
    }
    if (this.state === 'circuit_open') {
      return {
        ok: false, accepted: false, action: 'start_rejected', reason: 'CIRCUIT_OPEN',
        state: this.state, circuitOpenUntilEpochMs: this.circuitOpenUntilEpochMs,
      };
    }
    const wasHalfOpen = this.state === 'half_open';
    if (wasHalfOpen && this.halfOpenProbesUsed >= this.policy.circuitBreaker.halfOpenMaxProbes) {
      return { ok: false, accepted: false, action: 'start_rejected', reason: 'HALF_OPEN_PROBE_LIMIT_REACHED', state: this.state };
    }
    const candidate = candidateRaw;
    const normalized = this.normalizeCandidate(candidate as RolloutCandidateInput);
    if (!normalized.composition || !normalized.candidateHash || normalized.rejectionReason !== null) {
      return {
        ok: false, accepted: false, action: 'start_rejected',
        reason: normalized.rejectionReason ?? 'CANDIDATE_COMPOSITION_HASH_MISSING', state: this.state,
      };
    }
    const blocked = this.isFingerprintBlocked(normalized.fingerprint, nowEpochMs);
    if (blocked.blocked) {
      this.audit('rollout_start_rejected_fingerprint_state', { fingerprint: normalized.fingerprint, reason: blocked.reason }, nowEpochMs);
      this.persist();
      return { ok: false, accepted: false, action: 'start_rejected', reason: blocked.reason, state: this.state, fingerprint: normalized.fingerprint };
    }
    if (isObj(candidate.proof) && candidate.proof.classEligible === false) {
      this.audit('rollout_start_rejected_proof', { reason: 'CANDIDATE_STRUCTURAL_PROOF_INELIGIBLE' }, nowEpochMs);
      this.persist();
      return { ok: false, accepted: false, action: 'start_rejected', reason: 'CANDIDATE_STRUCTURAL_PROOF_INELIGIBLE', state: this.state };
    }
    const credentialCheck = this.safeCallHook(this.verifyActivationCredentialHook, {
      phase: 'pre_shadow',
      candidate: candidateInput,
      candidateComposition: normalized.composition,
      candidateCompositionHash: normalized.candidateHash,
      candidateHash: normalized.candidateHash,
      compositionHash: normalized.candidateHash,
      fingerprint: normalized.fingerprint,
      declaredParentCompositionHash: normalized.declaredParent,
      activeComposition: deepClone(this.activeComposition),
      activeCompositionHash: this.activeCompositionHash,
      lastVerifiedStableAnchor: deepClone(this.lastVerifiedStableAnchor),
      seedCompositionHash: this.seedCompositionHash,
      nowEpochMs,
      wasHalfOpen,
    });
    if (!credentialCheck.valid) {
      this.audit('rollout_start_rejected_activation_credential', {
        candidateHash: normalized.candidateHash,
        fingerprint: normalized.fingerprint,
        failures: [...credentialCheck.failures],
      }, nowEpochMs);
      this.persist();
      return {
        ok: false, accepted: false, action: 'rollout_rejected_activation_credential',
        reason: 'ACTIVATION_CREDENTIAL_VERIFICATION_FAILED',
        failures: [...credentialCheck.failures], state: this.state,
      };
    }
    let acceptedComposition = normalized.composition;
    if (credentialCheck.verifiedComposition !== undefined || credentialCheck.verifiedPackRecords !== undefined) {
      const extracted = this.extractHookVerifiedComposition(credentialCheck, normalized.candidateHash);
      if (!extracted.ok || !extracted.composition) {
        const failures = extracted.failures;
        this.audit('rollout_start_rejected_verified_composition', {
          candidateHash: normalized.candidateHash,
          fingerprint: normalized.fingerprint,
          failures: [...failures],
        }, nowEpochMs);
        this.persist();
        return {
          ok: false, accepted: false, action: 'rollout_rejected_verified_composition',
          reason: 'VERIFIED_COMPOSITION_MISMATCH', failures: [...failures], state: this.state,
        };
      }
      const mismatches = this.compareCompositionToVerified(
        normalized.composition as unknown as Record<string, unknown>,
        extracted.composition,
      );
      if (mismatches.length > 0) {
        this.audit('rollout_start_rejected_verified_composition', {
          candidateHash: normalized.candidateHash,
          fingerprint: normalized.fingerprint,
          failures: [...mismatches],
        }, nowEpochMs);
        this.persist();
        return {
          ok: false, accepted: false, action: 'rollout_rejected_verified_composition',
          reason: 'VERIFIED_COMPOSITION_MISMATCH', failures: [...mismatches], state: this.state,
        };
      }
      acceptedComposition = {
        ...deepClone(normalized.composition),
        compositionHash: normalized.candidateHash,
        packRecords: extracted.composition.packRecords,
        ...(extracted.composition.grammarVersion !== undefined ? { grammarVersion: extracted.composition.grammarVersion } : {}),
        ...(extracted.composition.grammarHash !== undefined ? { grammarHash: extracted.composition.grammarHash } : {}),
        ...(typeof extracted.composition.declaredParentCompositionHash === 'string'
          ? { declaredParentCompositionHash: extracted.composition.declaredParentCompositionHash } : {}),
      } as RolloutComposition;
    }
    if (wasHalfOpen) this.halfOpenProbesUsed += 1;
    const cumulativeDrift = typeof (candidate as Record<string, unknown>).cumulativeDriftFromSeedPermille === 'number'
      ? Number((candidate as Record<string, unknown>).cumulativeDriftFromSeedPermille) : 0;
    const cumulativeSteps = typeof (candidate as Record<string, unknown>).cumulativeTighteningStepsFromSeed === 'number'
      ? Number((candidate as Record<string, unknown>).cumulativeTighteningStepsFromSeed) : 0;
    this.rollout = {
      candidate: deepClone(acceptedComposition),
      candidateHash: normalized.candidateHash,
      fingerprint: normalized.fingerprint,
      declaredParentCompositionHash: normalized.declaredParent,
      wasHalfOpen,
      phase: 'shadow',
      canaryStepIndex: 0,
      phaseStartEpochMs: nowEpochMs,
      stepStartEpochMs: nowEpochMs,
      totalStartEpochMs: nowEpochMs,
      eligibleCount: 0,
      valuePresentCount: 0,
      stepEligibleCount: 0,
      cohorts: new Map<string, CohortStats>(),
      totalBaselineDirect: 0,
      totalLostDirectToNonDirect: 0,
      totalPairedObservations: 0,
      totalCandidateDirect: 0,
      overflowCohortObservations: 0,
      trackedCohorts: 0,
      observedUpwardMoves: 0,
      canonicalInvariantBreaches: 0,
      latencyWindowBaselineMicros: [],
      latencyWindowCandidateMicros: [],
      consecutivePerfBreachWindows: 0,
      lastArrayBufferBytes: 0,
      cumulativeDriftFromSeedPermille: Number.isFinite(cumulativeDrift) ? cumulativeDrift : 0,
      cumulativeTighteningStepsFromSeed: Number.isFinite(cumulativeSteps) ? cumulativeSteps : 0,
      queueDepthMax: 0,
      shadowCpuMsMax: 0,
    };
    this.state = 'shadow';
    this.lastRolloutEndSummary = null;
    this.audit('rollout_enter_shadow', {
      candidateHash: normalized.candidateHash,
      declaredParentCompositionHash: normalized.declaredParent,
      stableAnchorHash: this.lastVerifiedStableAnchor.compositionHash,
      wasHalfOpen,
    }, nowEpochMs);
    this.persist();
    return {
      ok: true, accepted: true, action: 'rollout_enter_shadow', state: this.state,
      candidateHash: normalized.candidateHash, fingerprint: normalized.fingerprint,
      wasHalfOpen, activeCompositionHash: this.activeCompositionHash,
    };
  }

  recordUnpairedAggregateComparison(_input?: unknown): { accepted: false; reason: 'UNPAIRED_AGGREGATE_RATIO_REJECTED_USE_SAME_INPUT_PAIRS' } {
    // Never increments any eligible/sample counter; unpaired aggregate ratios are always rejected.
    return { accepted: false, reason: 'UNPAIRED_AGGREGATE_RATIO_REJECTED_USE_SAME_INPUT_PAIRS' };
  }

  private nextBackoffOpen(nowEpochMs: number, trigger: string, forceMaxOpen = false): void {
    if (this.consecutiveBackoffs < 1) this.consecutiveBackoffs = 1;
    else if (!forceMaxOpen) this.consecutiveBackoffs += 1;
    const duration = forceMaxOpen
      ? this.policy.circuitBreaker.maxOpenMs
      : Math.min(
        this.policy.circuitBreaker.maxOpenMs,
        this.policy.circuitBreaker.initialOpenMs * Math.pow(this.policy.circuitBreaker.backoffMultiplier, this.consecutiveBackoffs - 1),
      );
    this.circuitOpenUntilEpochMs = nowEpochMs + duration;
    this.state = 'circuit_open';
    this.lastHealthySinceEpochMs = null;
    this.audit('circuit_opened', {
      trigger,
      consecutiveBackoffs: this.consecutiveBackoffs,
      circuitOpenUntilEpochMs: this.circuitOpenUntilEpochMs,
    }, nowEpochMs);
  }

  private openCircuitOnRollback(nowEpochMs: number, trigger: string, wasHalfOpen: boolean): void {
    const cutoff = nowEpochMs - this.policy.circuitBreaker.rollingWindowMs;
    this.rollbackHistoryEpochMs = this.rollbackHistoryEpochMs.filter((t) => t >= cutoff);
    this.rollbackHistoryEpochMs.push(nowEpochMs);
    const inWindow = this.rollbackHistoryEpochMs.length;
    if (wasHalfOpen) {
      this.nextBackoffOpen(nowEpochMs, trigger);
      return;
    }
    if (inWindow >= this.policy.circuitBreaker.openAfterRollbacksInWindow) {
      this.nextBackoffOpen(nowEpochMs, trigger);
    } else {
      this.state = 'idle';
      this.lastHealthySinceEpochMs = null;
    }
  }

  private endSummary(ctx: RolloutContext, trigger: string, nowEpochMs: number): RolloutEndSummary {
    const summary: RolloutEndSummary = {
      trigger,
      totalBaselineDirect: ctx.totalBaselineDirect,
      totalLostDirectToNonDirect: ctx.totalLostDirectToNonDirect,
      totalPairedObservations: ctx.totalPairedObservations,
      overflowCohortObservations: ctx.overflowCohortObservations,
      trackedCohorts: ctx.trackedCohorts,
      atEpochMs: nowEpochMs,
    };
    this.lastRolloutEndSummary = summary;
    return summary;
  }

  private isolateShadow(ctx: RolloutContext, trigger: string, nowEpochMs: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const summary = this.endSummary(ctx, trigger, nowEpochMs);
    const quarantineStored = this.addQuarantine(ctx.fingerprint, nowEpochMs);
    this.audit('shadow_candidate_isolated', {
      trigger,
      candidateHash: ctx.candidateHash,
      fingerprint: ctx.fingerprint,
      totalBaselineDirect: ctx.totalBaselineDirect,
      totalLostDirectToNonDirect: ctx.totalLostDirectToNonDirect,
      overflowCohortObservations: ctx.overflowCohortObservations,
      trackedCohorts: ctx.trackedCohorts,
      quarantineStored,
      ...extra,
    }, nowEpochMs);
    this.audit('shadow_rejection_final_counters', {
      trigger,
      totalBaselineDirect: ctx.totalBaselineDirect,
      totalLostDirectToNonDirect: ctx.totalLostDirectToNonDirect,
      overflowCohortObservations: ctx.overflowCohortObservations,
      trackedCohorts: ctx.trackedCohorts,
    }, nowEpochMs);
    const wasHalfOpen = ctx.wasHalfOpen;
    this.rollout = null;
    if (wasHalfOpen) {
      this.nextBackoffOpen(nowEpochMs, trigger);
      // If half-open probe fails, circuit opens with incremented backoff. Ensure active stays unchanged.
      this.activeComposition = deepClone(this.lastVerifiedStableAnchor);
      this.activeCompositionHash = this.lastVerifiedStableAnchor.compositionHash;
    } else {
      this.state = 'idle';
      this.lastHealthySinceEpochMs = null;
    }
    this.persist();
    return {
      ok: false,
      accepted: false,
      action: 'shadow_isolated_candidate',
      trigger,
      state: this.state,
      activeCompositionHash: this.activeCompositionHash,
      activeUnchanged: true,
      quarantineUntilEpochMs: this.quarantineUntilByFingerprint[ctx.fingerprint] ?? null,
      finalCounters: summary,
      ...extra,
    };
  }

  private abandonShadowTimeout(ctx: RolloutContext, nowEpochMs: number): Record<string, unknown> {
    const trigger = 'SHADOW_SAMPLE_INSUFFICIENT_TIMEOUT';
    const summary = this.endSummary(ctx, trigger, nowEpochMs);
    const elapsed = nowEpochMs - ctx.totalStartEpochMs;
    this.audit('shadow_abandoned_timeout_insufficient_samples', {
      eligible: ctx.eligibleCount,
      valuePresent: ctx.valuePresentCount,
      elapsed,
    }, nowEpochMs);
    this.addCooldown(ctx.fingerprint, nowEpochMs);
    this.audit('shadow_cooldown_delta', { fingerprint: ctx.fingerprint, trigger }, nowEpochMs);
    this.audit('shadow_rejection_final_counters', {
      trigger,
      totalBaselineDirect: ctx.totalBaselineDirect,
      totalLostDirectToNonDirect: ctx.totalLostDirectToNonDirect,
      overflowCohortObservations: ctx.overflowCohortObservations,
      trackedCohorts: ctx.trackedCohorts,
    }, nowEpochMs);
    const wasHalfOpen = ctx.wasHalfOpen;
    this.rollout = null;
    if (wasHalfOpen) {
      this.nextBackoffOpen(nowEpochMs, trigger);
    } else {
      this.state = 'idle';
      this.lastHealthySinceEpochMs = null;
    }
    this.persist();
    return {
      ok: false, accepted: false, action: 'shadow_abandoned_timeout', trigger,
      state: this.state, activeCompositionHash: this.activeCompositionHash, activeUnchanged: true,
      cooldownUntilEpochMs: this.cooldownUntilByFingerprint[ctx.fingerprint] ?? null,
      finalCounters: summary,
    };
  }

  private recheckCandidateIntegrity(ctx: RolloutContext, nowEpochMs: number, phase: string): SafeHookResult {
    const credentialCheck = this.safeCallHook(this.verifyActivationCredentialHook, {
      phase,
      candidateComposition: deepClone(ctx.candidate),
      candidateCompositionHash: ctx.candidateHash,
      candidateHash: ctx.candidateHash,
      compositionHash: ctx.candidateHash,
      fingerprint: ctx.fingerprint,
      declaredParentCompositionHash: ctx.declaredParentCompositionHash,
      activeComposition: deepClone(this.activeComposition),
      activeCompositionHash: this.activeCompositionHash,
      lastVerifiedStableAnchor: deepClone(this.lastVerifiedStableAnchor),
      seedCompositionHash: this.seedCompositionHash,
      nowEpochMs,
    });
    if (!credentialCheck.valid) return credentialCheck;
    if (this.verifyStructuralProofHook !== null) {
      const proofCheck = this.safeCallHook(this.verifyStructuralProofHook, {
        phase,
        candidateComposition: deepClone(ctx.candidate),
        candidateCompositionHash: ctx.candidateHash,
        fingerprint: ctx.fingerprint,
        activeComposition: deepClone(this.activeComposition),
        lastVerifiedStableAnchor: deepClone(this.lastVerifiedStableAnchor),
        nowEpochMs,
      });
      if (!proofCheck.valid) return proofCheck;
    }
    const pendingTriggers = this.pendingImmediateTriggers(ctx, nowEpochMs);
    if (pendingTriggers.length > 0) {
      return { valid: false, failures: pendingTriggers };
    }
    return { valid: true, failures: [] };
  }

  private pendingImmediateTriggers(ctx: RolloutContext, nowEpochMs: number): string[] {
    const triggers: string[] = [];
    if (ctx.observedUpwardMoves > 0) triggers.push('UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE');
    if (ctx.canonicalInvariantBreaches > 0) triggers.push('CANONICAL_INVARIANT_BREACH_IMMEDIATE');
    if (ctx.overflowCohortObservations > 0) triggers.push('COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED');
    if (ctx.cumulativeDriftFromSeedPermille > this.policy.pairedFriction.maxCumulativeDriftFromSeedPermille) {
      triggers.push('CUMULATIVE_DRIFT_FROM_SEED_EXCEEDED');
    }
    if (ctx.cumulativeTighteningStepsFromSeed > this.policy.pairedFriction.maxCumulativeTighteningStepsFromSeed) {
      triggers.push('CUMULATIVE_TIGHTENING_STEPS_FROM_SEED_EXCEEDED');
    }
    if (ctx.totalBaselineDirect > 0) {
      const absDrop = (ctx.totalLostDirectToNonDirect / Math.max(1, ctx.totalPairedObservations)) * 1000;
      const relDrop = (ctx.totalLostDirectToNonDirect / ctx.totalBaselineDirect) * 1000;
      if (absDrop > this.policy.autoRollbackTriggers.maxDirectRateDropAbsPermillePointsPaired
        && relDrop > this.policy.autoRollbackTriggers.maxDirectRateDropRelPermillePaired) {
        triggers.push('PAIRED_DIRECT_RATE_DROP_THRESHOLD');
      }
    }
    if (ctx.lastArrayBufferBytes > this.policy.autoRollbackTriggers.maxLexiconArrayBufferBytesTotal) {
      triggers.push('LEXICON_ARRAY_BUFFER_BUDGET_EXCEEDED');
    }
    if (nowEpochMs - ctx.totalStartEpochMs > this.policy.autoRollbackTriggers.totalCanaryMaxWallMs && ctx.phase === 'canary') {
      triggers.push('CANARY_TOTAL_WALL_EXCEEDED');
    }
    return triggers;
  }

  private executeRollback(
    trigger: string,
    nowEpochMs: number,
    options: {
      targetKind?: 'last_verified_stable_anchor' | 'builtin_seed_direct';
      ctx?: RolloutContext | null;
      candidateHash?: string | null;
      fingerprint?: string | null;
      declaredParent?: string | null;
      extra?: Record<string, unknown>;
      wasHalfOpen?: boolean;
    } = {},
  ): Record<string, unknown> {
    const ctx = options.ctx ?? this.rollout;
    const candidateHash = options.candidateHash ?? ctx?.candidateHash ?? null;
    const fingerprint = options.fingerprint ?? ctx?.fingerprint ?? null;
    const declaredParent = options.declaredParent ?? ctx?.declaredParentCompositionHash ?? null;
    const wasHalfOpen = options.wasHalfOpen ?? ctx?.wasHalfOpen ?? false;
    const directToSeed = options.targetKind === 'builtin_seed_direct'
      || (trigger === 'CUMULATIVE_DRIFT_FROM_SEED_EXCEEDED' || trigger === 'CUMULATIVE_TIGHTENING_STEPS_FROM_SEED_EXCEEDED');
    const targetKind: 'last_verified_stable_anchor' | 'builtin_seed_direct' = directToSeed
      ? 'builtin_seed_direct' : 'last_verified_stable_anchor';
    const target: RolloutComposition = directToSeed
      ? deepClone(this.seedComposition)
      : deepClone(this.lastVerifiedStableAnchor);
    const previousActiveHash = this.activeCompositionHash;
    this.state = 'rolling_back';
    const verification = this.safeCallHook(this.verifyRollbackTargetIntegrityHook, {
      phase: 'rollback',
      trigger,
      target: deepClone(target),
      targetComposition: deepClone(target),
      targetCompositionHash: target.compositionHash,
      compositionHash: target.compositionHash,
      grammarVersion: target.grammarVersion,
      grammarHash: target.grammarHash,
      packRecords: target.packRecords,
      targetKind,
      candidateComposition: ctx ? deepClone(ctx.candidate) : null,
      candidateHash,
      fingerprint,
      declaredParentCompositionHash: declaredParent,
      targetDeclaredParentCompositionHash: typeof target.declaredParentCompositionHash === 'string'
        ? target.declaredParentCompositionHash : undefined,
      activeComposition: deepClone(this.activeComposition),
      activeCompositionHash: previousActiveHash,
      seedCompositionHash: this.seedCompositionHash,
      nowEpochMs,
    });
    const rollbackFailures = [...verification.failures];
    let rollbackVerifiedTarget = deepClone(target);
    let rollbackVerificationOk = verification.valid;
    if (rollbackVerificationOk && (verification.verifiedComposition !== undefined || verification.verifiedPackRecords !== undefined)) {
      const extracted = this.extractHookVerifiedComposition(verification, target.compositionHash);
      if (!extracted.ok || !extracted.composition) {
        rollbackVerificationOk = false;
        rollbackFailures.push(...extracted.failures);
      } else {
        const mismatches = this.compareCompositionToVerified(
          target as unknown as Record<string, unknown>,
          extracted.composition,
        );
        if (mismatches.length > 0) {
          rollbackVerificationOk = false;
          rollbackFailures.push(...mismatches);
        } else {
          rollbackVerifiedTarget = {
            ...deepClone(target),
            compositionHash: target.compositionHash,
            packRecords: extracted.composition.packRecords,
            ...(extracted.composition.grammarVersion !== undefined ? { grammarVersion: extracted.composition.grammarVersion } : {}),
            ...(extracted.composition.grammarHash !== undefined ? { grammarHash: extracted.composition.grammarHash } : {}),
            ...(typeof extracted.composition.declaredParentCompositionHash === 'string'
              ? { declaredParentCompositionHash: extracted.composition.declaredParentCompositionHash } : {}),
          } as RolloutComposition;
        }
      }
    }
    if (!rollbackVerificationOk) {
      // Never write unverified target to active. Preserve previous active pointer unchanged.
      const quarantineStored = this.addQuarantine(fingerprint, nowEpochMs);
      this.consecutiveBackoffs = Math.max(this.consecutiveBackoffs, 1);
      this.circuitOpenUntilEpochMs = nowEpochMs + this.policy.circuitBreaker.maxOpenMs;
      this.state = 'circuit_open';
      this.lastHealthySinceEpochMs = null;
      const finalTotals = ctx ? this.contextTotals(ctx) : {
        totalBaselineDirect: 0, totalLostDirectToNonDirect: 0, overflowCohortObservations: 0, trackedCohorts: 0,
      };
      this.audit('rollback_blocked_target_integrity_failed', {
        trigger,
        reason: 'ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED',
        failures: [...rollbackFailures],
        targetNotWrittenToActive: true,
        activeCompositionHash: previousActiveHash,
        quarantineStored,
        finalObservedTotals: finalTotals,
      }, nowEpochMs);
      if (ctx) this.endSummary(ctx, trigger, nowEpochMs);
      this.rollout = null;
      this.persist();
      return {
        ok: false,
        action: 'rollback_blocked_target_integrity_failed',
        reason: 'ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED',
        targetNotWrittenToActive: true,
        activeCompositionHash: this.activeCompositionHash,
        state: this.state,
        circuitOpenUntilEpochMs: this.circuitOpenUntilEpochMs,
        failures: [...rollbackFailures],
        finalCounters: finalTotals,
      };
    }
    // Write verified target (seed target materialized from constructor deep clone above).
    this.activeComposition = deepClone(rollbackVerifiedTarget);
    this.activeCompositionHash = target.compositionHash;
    const quarantineStored = this.addQuarantine(fingerprint, nowEpochMs);
    const openCircuitNow = wasHalfOpen;
    this.openCircuitOnRollback(nowEpochMs, trigger, openCircuitNow);
    const finalTotals = ctx ? this.contextTotals(ctx) : {
      totalBaselineDirect: 0, totalLostDirectToNonDirect: 0, overflowCohortObservations: 0, trackedCohorts: 0,
    };
    if (ctx) this.endSummary(ctx, trigger, nowEpochMs);
    const rollbackTargetIntegrityVerified = true;
    const circuitOpenedNow = (this.state as RolloutState) === 'circuit_open';
    this.audit('rollback_executed', {
      trigger,
      rolledBackCandidateHash: candidateHash,
      declaredParentCompositionHash: declaredParent,
      rollbackTargetCompositionHash: target.compositionHash,
      rollbackTargetKind: targetKind,
      notDeclaredParent: declaredParent !== null && target.compositionHash !== declaredParent,
      circuitOpened: circuitOpenedNow,
      circuitOpenUntilEpochMs: this.circuitOpenUntilEpochMs,
      consecutiveBackoffs: this.consecutiveBackoffs,
      activeCompositionHash: this.activeCompositionHash,
      rollbackTargetIntegrityVerified,
      quarantineStored,
      finalObservedTotals: finalTotals,
      ...(options.extra ?? {}),
    }, nowEpochMs);
    this.rollout = null;
    this.halfOpenProbesUsed = openCircuitNow ? this.halfOpenProbesUsed : 0;
    this.persist();
    return {
      ok: true,
      action: 'rollback_executed',
      trigger,
      targetCompositionHash: target.compositionHash,
      rollbackTargetKind: targetKind,
      rollbackTargetIntegrityVerified,
      activeCompositionHash: this.activeCompositionHash,
      state: this.state,
      circuitOpenUntilEpochMs: this.circuitOpenUntilEpochMs,
      consecutiveBackoffs: this.consecutiveBackoffs,
      finalCounters: finalTotals,
      ...(options.extra ?? {}),
    };
  }

  rollback(triggerOrOptions?: unknown, maybeOptions?: unknown): Record<string, unknown> {
    let trigger = 'MANUAL_ROLLBACK';
    let opts: Record<string, unknown> = {};
    if (typeof triggerOrOptions === 'string') {
      trigger = triggerOrOptions;
      if (isObj(maybeOptions)) opts = maybeOptions;
    } else if (isObj(triggerOrOptions)) {
      opts = triggerOrOptions;
      if (typeof opts.trigger === 'string') trigger = opts.trigger;
      else if (typeof opts.reason === 'string') trigger = opts.reason;
    }
    const targetKindRaw = typeof opts.targetKind === 'string' ? opts.targetKind : undefined;
    const targetKind = targetKindRaw === 'builtin_seed_direct' || targetKindRaw === 'last_verified_stable_anchor' ? targetKindRaw : undefined;
    const nowOverride = typeof opts.nowEpochMs === 'number' ? opts.nowEpochMs : (typeof maybeOptions === 'number' ? maybeOptions : undefined);
    const nowAt = this.now(nowOverride);
    return this.executeRollback(trigger, nowAt, {
      targetKind,
      fingerprint: typeof opts.fingerprint === 'string' ? opts.fingerprint : null,
    });
  }

  private handleImmediateTrigger(ctx: RolloutContext, trigger: string, nowEpochMs: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    if (ctx.phase === 'shadow') {
      return this.isolateShadow(ctx, trigger, nowEpochMs, extra);
    }
    const targetKind = (trigger === 'CUMULATIVE_DRIFT_FROM_SEED_EXCEEDED'
      || trigger === 'CUMULATIVE_TIGHTENING_STEPS_FROM_SEED_EXCEEDED')
      && this.policy.autoRollbackTriggers.directToSeedWhenCumulativeDriftExceeded
      ? 'builtin_seed_direct' : 'last_verified_stable_anchor';
    return this.executeRollback(trigger, nowEpochMs, { targetKind, ctx, extra });
  }

  recordPairedObservation(observation: RolloutPairedObservation, nowArg?: number): Record<string, unknown> {
    const nowEpochMs = this.now(nowArg);
    this.tickCircuitAndHealth(nowEpochMs);
    const ctx = this.rollout;
    if (!ctx || (this.state !== 'shadow' && this.state !== 'canary')) {
      return { ok: false, accepted: false, reason: 'NOT_IN_ACTIVE_ROLLOUT', state: this.state };
    }
    if (!isObj(observation)) {
      return { ok: false, accepted: false, reason: 'OBSERVATION_INVALID', state: this.state };
    }
    const inputHash = typeof observation.inputHash === 'string' && observation.inputHash.length > 0
      ? observation.inputHash
      : (typeof observation.decisionInputHash === 'string' && observation.decisionInputHash.length > 0 ? observation.decisionInputHash : '');
    if (inputHash.length === 0) {
      return { ok: false, accepted: false, reason: 'PAIRED_OBSERVATION_MISSING_INPUT_HASH', state: this.state };
    }
    const baselineDirect = observation.baselineOutcome === 'direct' || observation.baselineDirect === true;
    const candidateDirect = observation.candidateOutcome === 'direct' || observation.candidateDirect === true;
    const eligible = observation.eligible !== false;
    // Global totals MUST accumulate unconditionally on every paired observation (never silently undercount).
    ctx.totalPairedObservations += 1;
    if (baselineDirect) ctx.totalBaselineDirect += 1;
    if (baselineDirect && !candidateDirect) ctx.totalLostDirectToNonDirect += 1;
    if (candidateDirect) ctx.totalCandidateDirect += 1;
    if (eligible) {
      if (ctx.phase === 'shadow') ctx.eligibleCount += 1;
      else ctx.stepEligibleCount += 1;
      ctx.stepEligibleCount = Math.max(ctx.stepEligibleCount, 0);
    }
    if (observation.valuePresent === true || observation.baselineValuePresent === true || observation.candidateValuePresent === true) {
      ctx.valuePresentCount += 1;
    }
    // Shadow queue / CPU limits.
    if (typeof observation.queueDepth === 'number' && Number.isFinite(observation.queueDepth)) {
      ctx.queueDepthMax = Math.max(ctx.queueDepthMax, observation.queueDepth);
      if (observation.queueDepth > this.policy.shadow.shadowQueueCapacity) {
        return this.handleImmediateTrigger(ctx, 'SHADOW_QUEUE_CAPACITY_EXCEEDED', nowEpochMs, { queueDepth: observation.queueDepth });
      }
    }
    const shadowCpu = typeof observation.shadowCpuMs === 'number' ? observation.shadowCpuMs
      : (typeof observation.candidateCpuMs === 'number' ? observation.candidateCpuMs : null);
    if (shadowCpu !== null && Number.isFinite(shadowCpu)) {
      ctx.shadowCpuMsMax = Math.max(ctx.shadowCpuMsMax, shadowCpu);
      if (ctx.phase === 'shadow' && shadowCpu > this.policy.shadow.maxShadowCpuMsPerDecision) {
        return this.handleImmediateTrigger(ctx, 'SHADOW_CPU_MS_PER_DECISION_EXCEEDED', nowEpochMs, { shadowCpuMs: shadowCpu });
      }
    }
    // Immediate canonical invariant / upward lattice checks.
    if (observation.canonicalInvariantBreach === true || observation.canonicalInvariantBreached === true || observation.canonicalInvariantOk === false) {
      ctx.canonicalInvariantBreaches += 1;
      return this.handleImmediateTrigger(ctx, 'CANONICAL_INVARIANT_BREACH_IMMEDIATE', nowEpochMs);
    }
    if (!baselineDirect && candidateDirect) {
      ctx.observedUpwardMoves += 1;
      return this.handleImmediateTrigger(ctx, 'UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE', nowEpochMs);
    }
    // Cohort tracking with hard 128 cap and fail-closed overflow (global totals already accumulated above).
    const cohortKey = typeof observation.cohort === 'string' && observation.cohort.length > 0
      ? observation.cohort
      : (typeof observation.cohortKey === 'string' && observation.cohortKey.length > 0 ? observation.cohortKey : 'default');
    let cohort = ctx.cohorts.get(cohortKey);
    if (!cohort) {
      if (ctx.cohorts.size >= this.policy.pairedFriction.maxTrackedCohorts) {
        ctx.overflowCohortObservations += 1;
        return this.handleImmediateTrigger(ctx, 'COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED', nowEpochMs, {
          overflowCohortKey: cohortKey,
          trackedCohorts: ctx.cohorts.size,
        });
      }
      cohort = { baselineDirectSamples: 0, lostDirectToNonDirect: 0 };
      ctx.cohorts.set(cohortKey, cohort);
      ctx.trackedCohorts = ctx.cohorts.size;
    }
    if (baselineDirect) cohort.baselineDirectSamples += 1;
    if (baselineDirect && !candidateDirect) cohort.lostDirectToNonDirect += 1;
    if (cohort.baselineDirectSamples >= this.policy.pairedFriction.minCohortBaselineDirectSamples
      && cohort.lostDirectToNonDirect * 1000 > this.policy.pairedFriction.maxCohortDirectToNonDirectPermille * cohort.baselineDirectSamples) {
      return this.handleImmediateTrigger(ctx, 'COHORT_DIRECT_TO_NON_DIRECT_LOSS_EXCEEDED', nowEpochMs, {
        cohort: cohortKey,
        cohortBaselineDirectSamples: cohort.baselineDirectSamples,
        cohortLostDirectToNonDirect: cohort.lostDirectToNonDirect,
      });
    }
    // Paired direct rate drop gate.
    if (ctx.totalBaselineDirect > 0) {
      const absDrop = (ctx.totalLostDirectToNonDirect / Math.max(1, ctx.totalPairedObservations)) * 1000;
      const relDrop = (ctx.totalLostDirectToNonDirect / ctx.totalBaselineDirect) * 1000;
      if (absDrop > this.policy.autoRollbackTriggers.maxDirectRateDropAbsPermillePointsPaired
        && relDrop > this.policy.autoRollbackTriggers.maxDirectRateDropRelPermillePaired) {
        return this.handleImmediateTrigger(ctx, 'PAIRED_DIRECT_RATE_DROP_THRESHOLD', nowEpochMs, { absDropPermillePoints: absDrop, relDropPermille: relDrop });
      }
    }
    // Cumulative seed drift / tightening step gates.
    const driftProvided = typeof observation.cumulativeDriftFromSeedPermille === 'number'
      ? observation.cumulativeDriftFromSeedPermille
      : (typeof observation.driftFromSeedPermille === 'number' ? observation.driftFromSeedPermille : null);
    if (driftProvided !== null && Number.isFinite(driftProvided)) {
      ctx.cumulativeDriftFromSeedPermille = Math.max(ctx.cumulativeDriftFromSeedPermille, driftProvided);
    }
    const stepsProvided = typeof observation.cumulativeTighteningStepsFromSeed === 'number'
      ? observation.cumulativeTighteningStepsFromSeed
      : (typeof observation.tighteningStepsFromSeed === 'number' ? observation.tighteningStepsFromSeed : null);
    if (stepsProvided !== null && Number.isFinite(stepsProvided)) {
      ctx.cumulativeTighteningStepsFromSeed = Math.max(ctx.cumulativeTighteningStepsFromSeed, stepsProvided);
    }
    if (ctx.cumulativeDriftFromSeedPermille > this.policy.pairedFriction.maxCumulativeDriftFromSeedPermille) {
      return this.handleImmediateTrigger(ctx, 'CUMULATIVE_DRIFT_FROM_SEED_EXCEEDED', nowEpochMs, { cumulativeDriftFromSeedPermille: ctx.cumulativeDriftFromSeedPermille });
    }
    if (ctx.cumulativeTighteningStepsFromSeed > this.policy.pairedFriction.maxCumulativeTighteningStepsFromSeed) {
      return this.handleImmediateTrigger(ctx, 'CUMULATIVE_TIGHTENING_STEPS_FROM_SEED_EXCEEDED', nowEpochMs, { cumulativeTighteningStepsFromSeed: ctx.cumulativeTighteningStepsFromSeed });
    }
    // Latency observation accumulation.
    if (typeof observation.baselineLatencyMicros === 'number' && Number.isFinite(observation.baselineLatencyMicros)) {
      ctx.latencyWindowBaselineMicros.push(observation.baselineLatencyMicros);
    }
    if (typeof observation.candidateLatencyMicros === 'number' && Number.isFinite(observation.candidateLatencyMicros)) {
      ctx.latencyWindowCandidateMicros.push(observation.candidateLatencyMicros);
    }
    // ArrayBuffer hard cap.
    if (typeof observation.lexiconArrayBufferBytes === 'number' && Number.isFinite(observation.lexiconArrayBufferBytes)) {
      ctx.lastArrayBufferBytes = observation.lexiconArrayBufferBytes;
      if (observation.lexiconArrayBufferBytes > this.policy.autoRollbackTriggers.maxLexiconArrayBufferBytesTotal) {
        return this.handleImmediateTrigger(ctx, 'LEXICON_ARRAY_BUFFER_BUDGET_EXCEEDED', nowEpochMs, { bytes: observation.lexiconArrayBufferBytes });
      }
    }
    return {
      ok: true, accepted: true, trigger: null, state: this.state,
      totalBaselineDirect: ctx.totalBaselineDirect,
      totalLostDirectToNonDirect: ctx.totalLostDirectToNonDirect,
      trackedCohorts: ctx.cohorts.size,
      overflowCohortObservations: ctx.overflowCohortObservations,
      eligibleCount: ctx.phase === 'shadow' ? ctx.eligibleCount : ctx.stepEligibleCount,
      valuePresentCount: ctx.valuePresentCount,
    };
  }

  recordLatencyWindow(window: Record<string, unknown>, nowArg?: number): Record<string, unknown> {
    const nowEpochMs = this.now(nowArg);
    const ctx = this.rollout;
    if (!ctx || (this.state !== 'shadow' && this.state !== 'canary')) {
      return { ok: false, accepted: false, reason: 'NOT_IN_ACTIVE_ROLLOUT', state: this.state };
    }
    const baselineList = Array.isArray(window.baselineLatenciesMicros)
      ? (window.baselineLatenciesMicros as unknown[]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
      : ctx.latencyWindowBaselineMicros;
    const candidateList = Array.isArray(window.candidateLatenciesMicros)
      ? (window.candidateLatenciesMicros as unknown[]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
      : ctx.latencyWindowCandidateMicros;
    const baselineMedian = typeof window.baselineMedianMicros === 'number' && Number.isFinite(window.baselineMedianMicros)
      ? window.baselineMedianMicros : median(baselineList);
    const candidateMedian = typeof window.candidateMedianMicros === 'number' && Number.isFinite(window.candidateMedianMicros)
      ? window.candidateMedianMicros : median(candidateList);
    const absIncrease = candidateMedian - baselineMedian;
    const relIncreasePermille = baselineMedian > 0 ? (absIncrease / baselineMedian) * 1000 : (absIncrease > 0 ? 1001 : 0);
    const breach = relIncreasePermille > this.policy.autoRollbackTriggers.maxLatencyMedianRelIncreasePermille
      && absIncrease > this.policy.autoRollbackTriggers.maxLatencyMedianAbsIncreaseMicros;
    if (breach) ctx.consecutivePerfBreachWindows += 1;
    else ctx.consecutivePerfBreachWindows = 0;
    ctx.latencyWindowBaselineMicros = [];
    ctx.latencyWindowCandidateMicros = [];
    if (ctx.consecutivePerfBreachWindows >= this.policy.autoRollbackTriggers.consecutiveWindowsRequiredForPerfBreach) {
      return this.handleImmediateTrigger(ctx, 'LATENCY_MEDIAN_REGRESSION_CONSECUTIVE_WINDOWS', nowEpochMs, {
        baselineMedianMicros: baselineMedian,
        candidateMedianMicros: candidateMedian,
        consecutiveWindows: ctx.consecutivePerfBreachWindows,
      });
    }
    return {
      ok: true, accepted: true, trigger: null, breach,
      consecutivePerfBreachWindows: ctx.consecutivePerfBreachWindows,
      baselineMedianMicros: baselineMedian,
      candidateMedianMicros: candidateMedian,
      relIncreasePermille,
      absIncreaseMicros: absIncrease,
      state: this.state,
    };
  }

  reportArrayBufferBytes(bytes: number, nowArg?: number): Record<string, unknown> {
    const nowEpochMs = this.now(nowArg);
    const ctx = this.rollout;
    if (!ctx || (this.state !== 'shadow' && this.state !== 'canary')) {
      return { ok: true, accepted: true, trigger: null, state: this.state };
    }
    ctx.lastArrayBufferBytes = bytes;
    if (Number.isFinite(bytes) && bytes > this.policy.autoRollbackTriggers.maxLexiconArrayBufferBytesTotal) {
      return this.handleImmediateTrigger(ctx, 'LEXICON_ARRAY_BUFFER_BUDGET_EXCEEDED', nowEpochMs, { bytes });
    }
    return { ok: true, accepted: true, trigger: null, state: this.state, bytes };
  }

  reportCumulativeDrift(input: { cumulativeDriftFromSeedPermille?: number; cumulativeTighteningStepsFromSeed?: number }, nowArg?: number): Record<string, unknown> {
    const nowEpochMs = this.now(nowArg);
    const ctx = this.rollout;
    if (!ctx || (this.state !== 'shadow' && this.state !== 'canary')) {
      return { ok: false, accepted: false, reason: 'NOT_IN_ACTIVE_ROLLOUT', state: this.state };
    }
    if (typeof input.cumulativeDriftFromSeedPermille === 'number' && Number.isFinite(input.cumulativeDriftFromSeedPermille)) {
      ctx.cumulativeDriftFromSeedPermille = input.cumulativeDriftFromSeedPermille;
    }
    if (typeof input.cumulativeTighteningStepsFromSeed === 'number' && Number.isFinite(input.cumulativeTighteningStepsFromSeed)) {
      ctx.cumulativeTighteningStepsFromSeed = input.cumulativeTighteningStepsFromSeed;
    }
    if (ctx.cumulativeDriftFromSeedPermille > this.policy.pairedFriction.maxCumulativeDriftFromSeedPermille) {
      return this.handleImmediateTrigger(ctx, 'CUMULATIVE_DRIFT_FROM_SEED_EXCEEDED', nowEpochMs, { cumulativeDriftFromSeedPermille: ctx.cumulativeDriftFromSeedPermille });
    }
    if (ctx.cumulativeTighteningStepsFromSeed > this.policy.pairedFriction.maxCumulativeTighteningStepsFromSeed) {
      return this.handleImmediateTrigger(ctx, 'CUMULATIVE_TIGHTENING_STEPS_FROM_SEED_EXCEEDED', nowEpochMs, { cumulativeTighteningStepsFromSeed: ctx.cumulativeTighteningStepsFromSeed });
    }
    return { ok: true, accepted: true, trigger: null, state: this.state };
  }

  recordRejectedProposal(fingerprint: string, nowArg?: number): { ok: true; cooldownUntilEpochMs: number } {
    const nowEpochMs = this.now(nowArg);
    this.addCooldown(fingerprint, nowEpochMs);
    this.audit('proposal_rejected_cooldown', { fingerprint }, nowEpochMs);
    this.persist();
    return { ok: true, cooldownUntilEpochMs: this.cooldownUntilByFingerprint[fingerprint]! };
  }

  advance(nowArg?: number): Record<string, unknown> {
    const nowEpochMs = this.now(nowArg);
    this.tickCircuitAndHealth(nowEpochMs);
    const ctx = this.rollout;
    if (!ctx) return { ok: true, action: 'noop', state: this.state, activeCompositionHash: this.activeCompositionHash };
    if (this.state === 'shadow') {
      const elapsed = nowEpochMs - ctx.totalStartEpochMs;
      if (elapsed > this.policy.shadow.maxWallMsBeforeExpire) {
        return this.abandonShadowTimeout(ctx, nowEpochMs);
      }
      if (ctx.eligibleCount >= this.policy.shadow.minEligibleDecisions
        && ctx.valuePresentCount >= this.policy.shadow.minValuePresentDecisions) {
        const recheck = this.recheckCandidateIntegrity(ctx, nowEpochMs, 'pre_canary_step0');
        if (!recheck.valid) {
          this.audit('candidate_recheck_blocked_promotion', {
            phase: 'pre_canary_step0',
            failures: [...recheck.failures],
            candidateHash: ctx.candidateHash,
          }, nowEpochMs);
          return this.isolateShadow(ctx, 'CANDIDATE_RECHECK_FAILED_PRE_CANARY', nowEpochMs, { failures: [...recheck.failures] });
        }
        this.state = 'canary';
        ctx.phase = 'canary';
        ctx.canaryStepIndex = 0;
        ctx.stepStartEpochMs = nowEpochMs;
        ctx.stepEligibleCount = 0;
        ctx.consecutivePerfBreachWindows = 0;
        const step0 = this.policy.canarySteps[0]!;
        this.audit('rollout_promoted_to_canary_step0', { permille: step0.permille }, nowEpochMs);
        this.persist();
        return {
          ok: true, accepted: true, action: 'rollout_promoted_to_canary_step0', state: this.state,
          stepIndex: 0, permille: step0.permille, candidateHash: ctx.candidateHash,
        };
      }
      return {
        ok: true, action: 'shadow_in_progress', state: this.state,
        eligibleCount: ctx.eligibleCount, valuePresentCount: ctx.valuePresentCount,
        elapsedMs: elapsed,
      };
    }
    if (this.state === 'canary') {
      const steps = this.policy.canarySteps;
      const step = steps[ctx.canaryStepIndex]!;
      const totalElapsed = nowEpochMs - ctx.totalStartEpochMs;
      if (totalElapsed > this.policy.autoRollbackTriggers.totalCanaryMaxWallMs) {
        return this.executeRollback('CANARY_TOTAL_WALL_EXCEEDED', nowEpochMs, { ctx, targetKind: 'last_verified_stable_anchor' });
      }
      const dwell = nowEpochMs - ctx.stepStartEpochMs;
      if (dwell > step.maxDwellMs && ctx.stepEligibleCount < step.minEligibleDecisions) {
        return this.executeRollback('CANARY_STEP_MAX_DWELL_EXCEEDED', nowEpochMs, { ctx, targetKind: 'last_verified_stable_anchor', extra: { stepIndex: ctx.canaryStepIndex } });
      }
      if (ctx.stepEligibleCount >= step.minEligibleDecisions && dwell >= step.minDwellMs) {
        const isLast = ctx.canaryStepIndex >= steps.length - 1;
        if (isLast) {
          const recheck = this.recheckCandidateIntegrity(ctx, nowEpochMs, 'pre_active_switch');
          if (!recheck.valid) {
            this.audit('candidate_recheck_blocked_promotion', {
              phase: 'pre_active_switch',
              failures: [...recheck.failures],
              candidateHash: ctx.candidateHash,
            }, nowEpochMs);
            // Blocked promotion MUST NOT write candidate to active.
            const blocked = this.executeRollback('CANDIDATE_RECHECK_FAILED_PRE_ACTIVE_SWITCH', nowEpochMs, {
              ctx,
              targetKind: 'last_verified_stable_anchor',
              extra: { recheckFailures: [...recheck.failures] },
            });
            return {
              ...blocked,
              ok: false,
              action: 'promotion_blocked_recheck_failed',
              promotionBlocked: true,
              activeCompositionRemainsAnchor: true,
            };
          }
          if (ctx.candidate.compositionHash !== ctx.candidateHash) {
            return {
              ok: false, accepted: false, action: 'promotion_blocked_candidate_hash_mismatch',
              reason: 'CANDIDATE_COMPOSITION_HASH_MISMATCH', state: this.state,
              activeCompositionHash: this.activeCompositionHash,
            };
          }
          const promotedComposition = { ...deepClone(ctx.candidate), compositionHash: ctx.candidateHash } as RolloutComposition;
          this.activeComposition = promotedComposition;
          this.activeCompositionHash = ctx.candidateHash;
          this.lastVerifiedStableAnchor = deepClone(promotedComposition);
          this.state = 'idle';
          this.rollout = null;
          this.lastHealthySinceEpochMs = nowEpochMs;
          this.halfOpenProbesUsed = 0;
          this.audit('rollout_promoted_to_active', {
            activeCompositionHash: this.activeCompositionHash,
            candidateHash: ctx.candidateHash,
            lastVerifiedStableAnchorHash: this.lastVerifiedStableAnchor.compositionHash,
          }, nowEpochMs);
          this.persist();
          return {
            ok: true, accepted: true, action: 'promoted_to_active', state: this.state,
            activeCompositionHash: this.activeCompositionHash,
            lastVerifiedStableAnchorHash: this.lastVerifiedStableAnchor.compositionHash,
          };
        }
        ctx.canaryStepIndex += 1;
        ctx.stepStartEpochMs = nowEpochMs;
        ctx.stepEligibleCount = 0;
        ctx.consecutivePerfBreachWindows = 0;
        const nextStep = steps[ctx.canaryStepIndex]!;
        this.audit(`rollout_promoted_to_canary_step${ctx.canaryStepIndex}`, { permille: nextStep.permille }, nowEpochMs);
        this.persist();
        return {
          ok: true, accepted: true, action: `rollout_promoted_to_canary_step${ctx.canaryStepIndex}`,
          state: this.state, stepIndex: ctx.canaryStepIndex, permille: nextStep.permille,
        };
      }
      return {
        ok: true, action: 'canary_in_progress', state: this.state,
        stepIndex: ctx.canaryStepIndex, permille: step.permille,
        stepEligibleCount: ctx.stepEligibleCount, dwellMs: dwell,
      };
    }
    return { ok: true, action: 'noop', state: this.state, activeCompositionHash: this.activeCompositionHash };
  }

  getSnapshot(): Record<string, unknown> {
    return this.snapshotState();
  }
}

export function createRolloutStateMachine(options: RolloutStateMachineOptions): RolloutStateMachine {
  return new RolloutStateMachine(options);
}
