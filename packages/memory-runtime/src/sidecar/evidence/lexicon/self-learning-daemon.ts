// Unified Lexicon U3 control-plane orchestration: proposer sandbox + proposal gate/store + rollout state machine + P1-4 credential hooks.
// 0.4.0 does NOT call any real model and does NOT open Stage 2 explicit authorization. All clocks/adapters are injectable.

import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_ROLLOUT_POLICY,
  VALIDATOR_CODE_VERSION,
  computeBudgetPolicyHash,
  computeRolloutPolicyHash,
  computeDeterministicStructuralProof,
  computeDeterministicStructuralProofHash,
} from './pack-validator.js';
import {
  verifyMachineIntegrityCredential,
  type MachineIntegrityBoundTuple,
  type VerifyMachineIntegrityCredentialResult,
} from './integrity-credential.js';
import {
  computeStructuralProof,
  type StructuralProofOptions,
  type StructuralProofResult,
} from './direction-classifier.js';
import {
  validateProposalGate,
  type ProposalGateOptions,
  type ProposalGateResult,
} from './proposal-gate.js';
import {
  ProposalStore,
  createProposalStore,
  type ProposalLoadStats,
} from './proposal-store.js';
import {
  RolloutStateMachine,
  type RolloutComposition,
  type RolloutPairedObservation,
} from './rollout-state-machine.js';
import {
  createSandboxedProposer,
  buildProposalFromSandbox,
  applyGrayObservationProposal,
  type ModelProposerAdapter,
  type SandboxedObservationSource,
  type SandboxProposalBuildResult,
  type GrayObservationUpdateResult,
} from './self-learning-proposer.js';
import {
  GRAY_WRITES_MEMORY_ENTITIES,
  computeGrayObservationHints,
  parseStage2Output,
  stage2OutputCanGrantExplicit,
} from './gray-governance.js';
import type { LexiconPack } from './lexicon-view.js';
import type { GrayPack, GrayObservationHints, GrayObservationInput } from './gray-core.js';

export { validateProposalGate } from './proposal-gate.js';
export { parseStage2Output, stage2OutputCanGrantExplicit, GRAY_WRITES_MEMORY_ENTITIES } from './gray-governance.js';
export const PRODUCTION_AUTO_PROMOTE_POLICY_040 = Object.freeze({
  canonicalEquivalentAutoPromote: true,
  canonicalTighteningAutoPromote: false,
  canonicalRelaxationAutoPromote: false,
  grayObservationAutoPromote: true,
  humanApprovalRequired: false,
  externalSigningServiceRequired: false,
  machineIntegrityCredentialRequired: true,
  grayWritesMemoryEntities: false,
});

export interface IntegrityActivationHookConfig {
  readonly credential?: unknown;
  readonly getCredential?: (context: Record<string, unknown>) => unknown;
  readonly keyBytes?: Uint8Array;
  readonly keyPath?: string;
  readonly parentHash?: string | null;
  readonly parserSemanticsHash?: string;
  readonly budgetPolicyHash?: string;
  readonly rolloutPolicyHash?: string;
  readonly validatorCodeVersion?: string;
  readonly proofContext?: unknown | ((context: Record<string, unknown>, candidatePacks: unknown) => unknown);
  readonly recomputeProofHash?: (candidatePacks: unknown, context?: unknown) => unknown;
  readonly getCandidatePacks?: (context: Record<string, unknown>) => unknown;
  readonly candidatePacks?: unknown;
  readonly basePacks?: readonly LexiconPack[];
  readonly structuralProofOptions?: StructuralProofOptions;
  readonly requireClassEligible?: boolean;
  readonly requireAutoPromoteAllowedEffective?: boolean;
  readonly ajvCredentialValidate?: (credential: unknown) => boolean;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultRecomputeProof(candidatePacks: unknown, context?: unknown): string {
  return computeDeterministicStructuralProofHash(candidatePacks, context);
}

// P1-4 activation verifier: reuses U2 HMAC credential verification (builtin Ajv + mandatory recomputeProofHash)
// AND reruns deterministic structural proof / class eligibility when basePacks supplied.
export function createP14ActivationHook(config: IntegrityActivationHookConfig): (context: Record<string, unknown>) => Record<string, unknown> {
  return (context: Record<string, unknown>): Record<string, unknown> => {
    try {
      const candidatePacks = typeof config.getCandidatePacks === 'function'
        ? config.getCandidatePacks(context)
        : (config.candidatePacks ?? context.candidatePacks);
      if (!Array.isArray(candidatePacks) || candidatePacks.length === 0) {
        return { valid: false, failures: ['CANDIDATE_PACKS_MISSING'] };
      }
      const credential = typeof config.getCredential === 'function' ? config.getCredential(context) : config.credential;
      if (credential === undefined || credential === null) {
        return { valid: false, failures: ['MACHINE_INTEGRITY_CREDENTIAL_MISSING'] };
      }
      const contextLabel = typeof context.phase === 'string' ? context.phase : 'activation';
      const acceptedPhases = ['pre_shadow', 'pre_canary_step0', 'pre_active_switch', 'restore_from_disk'];
      if (!acceptedPhases.includes(contextLabel)) {
        // Still verify credential for other invocation phases.
      }
      const proofContext = typeof config.proofContext === 'function'
        ? config.proofContext(context, candidatePacks)
        : (config.proofContext ?? null);
      const packHash = typeof context.candidateCompositionHash === 'string'
        ? context.candidateCompositionHash
        : (typeof context.candidateHash === 'string' ? context.candidateHash : '');
      if (packHash.length === 0) return { valid: false, failures: ['CANDIDATE_COMPOSITION_HASH_MISSING'] };
      const parentHash = typeof context.declaredParentCompositionHash === 'string'
        ? context.declaredParentCompositionHash
        : (config.parentHash !== undefined ? config.parentHash : null);
      const recompute = typeof config.recomputeProofHash === 'function' ? config.recomputeProofHash : defaultRecomputeProof;
      let proofResultHash: string;
      try {
        const computed = recompute(candidatePacks, proofContext);
        const extracted = typeof computed === 'string'
          ? computed
          : (isObj(computed) && typeof computed.proofResultHash === 'string' ? computed.proofResultHash : '');
        if (!/^[0-9a-f]{64}$/.test(extracted)) return { valid: false, failures: ['STRUCTURAL_PROOF_RERUN_FAILED'] };
        proofResultHash = extracted;
      } catch (error) {
        return { valid: false, failures: [`STRUCTURAL_PROOF_RERUN_FAILED:${String((error as Error)?.message ?? error)}`] };
      }
      const parserSemanticsHash = config.parserSemanticsHash
        ?? (isObj(candidatePacks[0]) && isObj((candidatePacks[0] as Record<string, unknown>).compatibility)
          ? String(((candidatePacks[0] as Record<string, unknown>).compatibility as Record<string, unknown>).parserSemanticsHash ?? '')
          : '');
      const tuple: MachineIntegrityBoundTuple = {
        packHash,
        parentHash,
        parserSemanticsHash,
        budgetPolicyHash: config.budgetPolicyHash ?? computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
        rolloutPolicyHash: config.rolloutPolicyHash ?? computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
        validatorCodeVersion: config.validatorCodeVersion ?? VALIDATOR_CODE_VERSION,
        proofResultHash,
      };
      const verification = verifyMachineIntegrityCredential({
        credential,
        keyBytes: config.keyBytes,
        keyPath: config.keyPath,
        tuple,
        candidatePacks,
        context: proofContext,
        recomputeProofHash: (packs: unknown, ctx?: unknown) => recompute(packs, ctx),
        ajvCredentialValidate: config.ajvCredentialValidate,
      });
      if (!verification.valid) {
        return { valid: false, failures: [...verification.failures], checks: verification.checks };
      }
      let structuralProof: StructuralProofResult | null = null;
      if (Array.isArray(config.basePacks)) {
        structuralProof = computeStructuralProof(
          config.basePacks,
          candidatePacks as LexiconPack[],
          config.structuralProofOptions ?? {},
        );
        const requireEligible = config.requireClassEligible !== false;
        if (requireEligible && (!structuralProof.candidateAdmissionPass || !structuralProof.protectedGolden.pass || !structuralProof.classEligible)) {
          return {
            valid: false,
            failures: [`STRUCTURAL_PROOF_RERUN_NOT_ELIGIBLE:${structuralProof.effectiveReason}`],
            checks: verification.checks,
            structuralProofSummary: {
              classEligible: structuralProof.classEligible,
              effectiveReason: structuralProof.effectiveReason,
              proofHash: structuralProof.proofHash,
              protectedGoldenPass: structuralProof.protectedGolden.pass,
              candidateAdmissionPass: structuralProof.candidateAdmissionPass,
            },
          };
        }
        if (config.requireAutoPromoteAllowedEffective === true && !structuralProof.autoPromoteAllowedEffective) {
          return {
            valid: false,
            failures: [`STRUCTURAL_PROOF_AUTO_PROMOTE_NOT_ALLOWED:${structuralProof.effectiveReason}`],
            checks: verification.checks,
            structuralProofSummary: {
              classEligible: structuralProof.classEligible,
              effectiveReason: structuralProof.effectiveReason,
              proofHash: structuralProof.proofHash,
              autoPromoteAllowedEffective: structuralProof.autoPromoteAllowedEffective,
            },
          };
        }
      }
      return {
        valid: true,
        failures: [],
        checks: verification.checks,
        boundTupleHash: verification.boundTupleHash,
        proofResultHash: verification.proofResultHash,
        structuralProofSummary: structuralProof ? {
          classEligible: structuralProof.classEligible,
          effectiveReason: structuralProof.effectiveReason,
          proofHash: structuralProof.proofHash,
          autoPromoteAllowedEffective: structuralProof.autoPromoteAllowedEffective,
          protectedGoldenPass: structuralProof.protectedGolden.pass,
          candidateAdmissionPass: structuralProof.candidateAdmissionPass,
        } : null,
      };
    } catch (error) {
      return { valid: false, failures: [`ACTIVATION_HOOK_ERROR:${String((error as Error)?.message ?? error)}`] };
    }
  };
}

export interface IntegrityRollbackHookConfig {
  readonly credential?: unknown;
  readonly getCredential?: (context: Record<string, unknown>) => unknown;
  readonly keyBytes?: Uint8Array;
  readonly keyPath?: string;
  readonly parentHash?: string | null;
  readonly parserSemanticsHash?: string;
  readonly budgetPolicyHash?: string;
  readonly rolloutPolicyHash?: string;
  readonly validatorCodeVersion?: string;
  readonly proofContext?: unknown | ((context: Record<string, unknown>, targetPacks: unknown) => unknown);
  readonly recomputeProofHash?: (targetPacks: unknown, context?: unknown) => unknown;
  readonly getTargetPacks?: (context: Record<string, unknown>) => unknown;
  readonly targetPacksByCompositionHash?: Readonly<Record<string, unknown>>;
  readonly allowSeedExemption?: boolean;
  readonly seedCompositionHash?: string;
  readonly ajvCredentialValidate?: (credential: unknown) => boolean;
  readonly verifyStructuralTargetProof?: boolean;
  readonly basePacks?: readonly LexiconPack[];
  readonly structuralProofOptions?: StructuralProofOptions;
}

export function createP14RollbackTargetHook(config: IntegrityRollbackHookConfig): (context: Record<string, unknown>) => Record<string, unknown> {
  return (context: Record<string, unknown>): Record<string, unknown> => {
    try {
      const target = isObj(context.targetComposition) ? context.targetComposition
        : (isObj(context.target) ? context.target : null);
      if (!target || typeof target.compositionHash !== 'string') {
        return { valid: false, failures: ['ROLLBACK_TARGET_MISSING'] };
      }
      if (config.allowSeedExemption === true
        && (context.targetKind === 'builtin_seed_direct'
          || (config.seedCompositionHash !== undefined && target.compositionHash === config.seedCompositionHash))) {
        return { valid: true, failures: [], seedExempt: true };
      }
      let targetPacks: unknown;
      if (typeof config.getTargetPacks === 'function') targetPacks = config.getTargetPacks(context);
      else if (config.targetPacksByCompositionHash && typeof config.targetPacksByCompositionHash[target.compositionHash] === 'object') {
        targetPacks = config.targetPacksByCompositionHash[target.compositionHash];
      } else targetPacks = context.targetPacks;
      if (!Array.isArray(targetPacks) || targetPacks.length === 0) {
        return { valid: false, failures: ['ROLLBACK_TARGET_PACKS_MISSING'] };
      }
      const credential = typeof config.getCredential === 'function' ? config.getCredential(context) : config.credential;
      if (credential === undefined || credential === null) {
        return { valid: false, failures: ['ROLLBACK_TARGET_INTEGRITY_CREDENTIAL_MISSING'] };
      }
      const proofContext = typeof config.proofContext === 'function'
        ? config.proofContext(context, targetPacks)
        : (config.proofContext ?? null);
      const recompute = typeof config.recomputeProofHash === 'function' ? config.recomputeProofHash : defaultRecomputeProof;
      let proofResultHash: string;
      try {
        const computed = recompute(targetPacks, proofContext);
        const extracted = typeof computed === 'string'
          ? computed
          : (isObj(computed) && typeof computed.proofResultHash === 'string' ? computed.proofResultHash : '');
        if (!/^[0-9a-f]{64}$/.test(extracted)) return { valid: false, failures: ['ROLLBACK_TARGET_STRUCTURAL_PROOF_RERUN_FAILED'] };
        proofResultHash = extracted;
      } catch (error) {
        return { valid: false, failures: [`ROLLBACK_TARGET_STRUCTURAL_PROOF_RERUN_FAILED:${String((error as Error)?.message ?? error)}`] };
      }
      const parserSemanticsHash = config.parserSemanticsHash
        ?? (isObj(targetPacks[0]) && isObj((targetPacks[0] as Record<string, unknown>).compatibility)
          ? String(((targetPacks[0] as Record<string, unknown>).compatibility as Record<string, unknown>).parserSemanticsHash ?? '')
          : '');
      const parentHash = config.parentHash !== undefined ? config.parentHash
        : (typeof context.declaredParentCompositionHash === 'string' ? context.declaredParentCompositionHash : null);
      const tuple: MachineIntegrityBoundTuple = {
        packHash: target.compositionHash,
        parentHash,
        parserSemanticsHash,
        budgetPolicyHash: config.budgetPolicyHash ?? computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
        rolloutPolicyHash: config.rolloutPolicyHash ?? computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
        validatorCodeVersion: config.validatorCodeVersion ?? VALIDATOR_CODE_VERSION,
        proofResultHash,
      };
      const verification = verifyMachineIntegrityCredential({
        credential,
        keyBytes: config.keyBytes,
        keyPath: config.keyPath,
        tuple,
        candidatePacks: targetPacks,
        context: proofContext,
        recomputeProofHash: (packs: unknown, ctx?: unknown) => recompute(packs, ctx),
        ajvCredentialValidate: config.ajvCredentialValidate,
      });
      if (!verification.valid) {
        return { valid: false, failures: [...verification.failures], checks: verification.checks };
      }
      if (config.verifyStructuralTargetProof !== false && Array.isArray(config.basePacks)) {
        const proof = computeStructuralProof(config.basePacks, targetPacks as LexiconPack[], config.structuralProofOptions ?? {});
        if (!proof.candidateAdmissionPass || !proof.protectedGolden.pass) {
          return { valid: false, failures: [`ROLLBACK_TARGET_STRUCTURAL_PROOF_INVALID:${proof.effectiveReason}`] };
        }
      }
      return {
        valid: true,
        failures: [],
        checks: verification.checks,
        boundTupleHash: verification.boundTupleHash,
        proofResultHash: verification.proofResultHash,
      };
    } catch (error) {
      return { valid: false, failures: [`ROLLBACK_HOOK_ERROR:${String((error as Error)?.message ?? error)}`] };
    }
  };
}

// Convenience direct verifier for tests/embedding: mandatory recomputeProofHash remains non-optional.
export function verifyIntegrityCredentialWithRequiredProofRerun(options: {
  readonly credential: unknown;
  readonly keyBytes?: Uint8Array;
  readonly keyPath?: string;
  readonly tuple: Partial<MachineIntegrityBoundTuple>;
  readonly candidatePacks?: unknown;
  readonly context?: unknown;
  readonly recomputeProofHash?: (candidatePacks: unknown, context?: unknown) => unknown;
  readonly ajvCredentialValidate?: (credential: unknown) => boolean;
}): VerifyMachineIntegrityCredentialResult {
  return verifyMachineIntegrityCredential({
    credential: options.credential,
    keyBytes: options.keyBytes,
    keyPath: options.keyPath,
    tuple: options.tuple,
    candidatePacks: options.candidatePacks,
    context: options.context,
    recomputeProofHash: options.recomputeProofHash,
    ajvCredentialValidate: options.ajvCredentialValidate,
  });
}

export function recomputeStructuralProofResultHash(candidatePacks: unknown, context: unknown = null): string {
  return computeDeterministicStructuralProofHash(candidatePacks, context);
}

export function recomputeStructuralProofObject(candidatePacks: unknown, context: unknown = null): ReturnType<typeof computeDeterministicStructuralProof> {
  return computeDeterministicStructuralProof(candidatePacks, context);
}

export interface SelfLearningDaemonOptions {
  readonly now?: () => number;
  readonly basePacks?: readonly LexiconPack[];
  readonly grayPacks?: readonly LexiconPack[];
  readonly grayObservationLanguages?: readonly string[];
  readonly proposalStore?: ProposalStore;
  readonly proposalStoreDir?: string;
  readonly rolloutMachine?: RolloutStateMachine;
  readonly modelAdapter?: ModelProposerAdapter;
  readonly autoPromotePolicy?: Readonly<Record<string, unknown>>;
  readonly policy?: unknown;
  readonly gateOptions?: Omit<ProposalGateOptions, 'nowEpochMs'>;
  readonly grayPackSink?: (update: GrayObservationUpdateResult) => void;
  readonly candidateCompositionBuilder?: (input: {
    readonly proposal: Readonly<Record<string, unknown>>;
    readonly candidatePacks: readonly LexiconPack[];
    readonly structuralProof: StructuralProofResult;
    readonly nowEpochMs: number;
  }) => RolloutComposition | null;
}

export interface ProposalSubmissionResult {
  readonly ok: boolean;
  readonly stage: string;
  readonly reason: string | null;
  readonly gate: ProposalGateResult | null;
  readonly stored: boolean;
  readonly structuralProof: StructuralProofResult | null;
  readonly rollout: Readonly<Record<string, unknown>> | null;
  readonly grayUpdate: GrayObservationUpdateResult | null;
  readonly failures: readonly string[];
}

export class SelfLearningDaemon {
  readonly store: ProposalStore;
  readonly machine: RolloutStateMachine | null;
  readonly proposer = createSandboxedProposer();
  private readonly nowFn: () => number;
  private readonly options: SelfLearningDaemonOptions;
  private initialized = false;

  constructor(options: SelfLearningDaemonOptions = {}) {
    this.options = options;
    this.nowFn = typeof options.now === 'function' ? options.now : () => 0;
    this.store = options.proposalStore ?? createProposalStore({
      dir: options.proposalStoreDir ?? '.proposal-store',
      now: this.nowFn,
      policy: options.policy,
    });
    this.machine = options.rolloutMachine ?? null;
  }

  async init(): Promise<ProposalLoadStats> {
    const stats = await this.store.load();
    this.initialized = true;
    return stats;
  }

  private policyAutoPromote(): Record<string, unknown> {
    const base = isObj(DEFAULT_BUDGET_POLICY.autoPromotePolicy) ? { ...DEFAULT_BUDGET_POLICY.autoPromotePolicy as Record<string, unknown> } : {};
    if (isObj(this.options.policy) && isObj(this.options.policy.autoPromotePolicy)) {
      return { ...base, ...this.options.policy.autoPromotePolicy as Record<string, unknown> };
    }
    if (isObj(this.options.autoPromotePolicy)) return { ...base, ...this.options.autoPromotePolicy };
    return base;
  }

  buildProposal(input: SandboxedObservationSource): SandboxProposalBuildResult {
    const nowEpochMs = this.nowFn();
    return buildProposalFromSandbox(input, {
      nowEpochMs,
      modelAdapter: this.options.modelAdapter ?? this.proposer.defaultAdapter,
      gateOptions: {
        ...(this.options.gateOptions ?? {}),
        nowEpochMs,
      },
    });
  }

  submitProposal(
    proposal: unknown,
    options: {
      readonly basePacks?: readonly LexiconPack[];
      readonly candidatePacks?: readonly LexiconPack[];
      readonly candidateComposition?: RolloutComposition;
      readonly fingerprint?: string;
      readonly witnesses?: unknown;
      readonly baseGrayPack?: LexiconPack;
    } = {},
  ): ProposalSubmissionResult {
    const nowEpochMs = this.nowFn();
    const autoPolicy = this.policyAutoPromote();
    const basePacks = options.basePacks ?? this.options.basePacks;
    const grayKnown = options.baseGrayPack && Array.isArray(options.baseGrayPack.entries)
      ? {
        knownPackIds: [options.baseGrayPack.packId],
        knownEntryIds: options.baseGrayPack.entries.map((e) => e.id),
        knownCategories: options.baseGrayPack.entries
          .map((e) => e.category)
          .filter((c): c is string => typeof c === 'string'),
      }
      : {};
    const gateOptions: ProposalGateOptions = {
      ...(this.options.gateOptions ?? {}),
      nowEpochMs,
      ...(basePacks ? { basePacks } : {}),
      ...(options.candidatePacks ? { candidatePacks: options.candidatePacks } : {}),
      ...(options.witnesses !== undefined ? { witnesses: options.witnesses } : {}),
      grayObservationLanguages: this.options.grayObservationLanguages ?? [],
      ...grayKnown,
      autoPromotePolicy: autoPolicy,
      policy: this.options.policy,
    };
    const gate = validateProposalGate(proposal, gateOptions);
    const storeGateOptions: Omit<ProposalGateOptions, 'nowEpochMs'> = { ...gateOptions };
    delete (storeGateOptions as Record<string, unknown>).nowEpochMs;
    if (!gate.ok) {
      const stored = this.store.admitProposal(proposal, { nowEpochMs, gateOptions: storeGateOptions });
      if (this.machine) {
        const fp = typeof options.fingerprint === 'string' && options.fingerprint.length > 0
          ? options.fingerprint
          : (isObj(proposal) && typeof proposal.proposalId === 'string' ? proposal.proposalId : null);
        if (fp) this.machine.recordRejectedProposal(fp, nowEpochMs);
      }
      return {
        ok: false, stage: gate.failedAtStage ?? 'gate', reason: gate.firstFailure, gate,
        stored: stored.stored, structuralProof: gate.structuralProof ?? null, rollout: null, grayUpdate: null,
        failures: gate.failures,
      };
    }
    const proposalObj = isObj(proposal) ? proposal : {};
    const targetTier = proposalObj.targetTier;
    if (targetTier === 'canonical') {
      let proof = gate.structuralProof;
      if (!proof && basePacks && options.candidatePacks) {
        proof = computeStructuralProof(basePacks, options.candidatePacks, {
          autoPromotePolicy: autoPolicy,
          ...(options.witnesses !== undefined ? { witnesses: options.witnesses } : {}),
        });
      }
      if (!proof) {
        return {
          ok: false, stage: 'canonical_proof', reason: 'CANONICAL_PROPOSAL_REQUIRES_STRUCTURAL_PROOF',
          gate, stored: false, structuralProof: null, rollout: null, grayUpdate: null,
          failures: ['CANONICAL_PROPOSAL_REQUIRES_STRUCTURAL_PROOF'],
        };
      }
      if (!proof.classEligible) {
        const stored = this.store.admitProposal(proposal, {
          nowEpochMs, gateOptions: storeGateOptions, status: 'rejected', failureReason: proof.effectiveReason,
        });
        return {
          ok: false, stage: 'canonical_proof', reason: proof.effectiveReason, gate,
          stored: stored.stored, structuralProof: proof, rollout: null, grayUpdate: null,
          failures: [proof.effectiveReason],
        };
      }
      if (!proof.autoPromoteAllowedEffective) {
        // 0.4.0 production default: tightening auto-promote physically closed here.
        const stored = this.store.admitProposal(proposal, {
          nowEpochMs, gateOptions: storeGateOptions, status: 'rejected', failureReason: proof.effectiveReason,
        });
        return {
          ok: false, stage: 'auto_promote_policy', reason: proof.effectiveReason, gate,
          stored: stored.stored, structuralProof: proof, rollout: null, grayUpdate: null,
          failures: [proof.effectiveReason],
        };
      }
      if (!this.machine || !options.candidateComposition || !options.candidatePacks) {
        return {
          ok: false, stage: 'rollout', reason: 'ROLLOUT_STATE_MACHINE_OR_CANDIDATE_COMPOSITION_MISSING',
          gate, stored: false, structuralProof: proof, rollout: null, grayUpdate: null,
          failures: ['ROLLOUT_STATE_MACHINE_OR_CANDIDATE_COMPOSITION_MISSING'],
        };
      }
      const candidateComposition = this.options.candidateCompositionBuilder
        ? this.options.candidateCompositionBuilder({ proposal: proposalObj, candidatePacks: options.candidatePacks, structuralProof: proof, nowEpochMs })
        : options.candidateComposition;
      if (!candidateComposition) {
        return {
          ok: false, stage: 'rollout', reason: 'CANDIDATE_COMPOSITION_BUILD_FAILED', gate,
          stored: false, structuralProof: proof, rollout: null, grayUpdate: null,
          failures: ['CANDIDATE_COMPOSITION_BUILD_FAILED'],
        };
      }
      const rollout = this.machine.startRollout({
        composition: candidateComposition,
        compositionHash: candidateComposition.compositionHash,
        fingerprint: options.fingerprint ?? proof.proofHash,
        declaredParentCompositionHash: proof.baseCompositionHash ?? undefined,
        proof,
      }, nowEpochMs);
      const accepted = rollout.accepted === true;
      const stored = accepted
        ? this.store.admitProposal(proposal, { nowEpochMs, gateOptions: storeGateOptions })
        : { stored: false };
      return {
        ok: accepted, stage: 'rollout', reason: accepted ? null : String(rollout.reason ?? 'ROLLOUT_START_REJECTED'),
        gate, stored: stored.stored, structuralProof: proof, rollout, grayUpdate: null,
        failures: accepted ? [] : [String(rollout.reason ?? 'ROLLOUT_START_REJECTED')],
      };
    }
    if (targetTier === 'gray') {
      if (!options.baseGrayPack || options.baseGrayPack.tier !== 'gray') {
        return {
          ok: false, stage: 'gray_update', reason: 'GRAY_BASE_PACK_REQUIRED', gate,
          stored: false, structuralProof: null, rollout: null, grayUpdate: null,
          failures: ['GRAY_BASE_PACK_REQUIRED'],
        };
      }
      if (autoPolicy.grayObservationAutoPromote !== true) {
        return {
          ok: false, stage: 'gray_policy', reason: 'GRAY_OBSERVATION_AUTO_PROMOTE_DISABLED', gate,
          stored: false, structuralProof: null, rollout: null, grayUpdate: null,
          failures: ['GRAY_OBSERVATION_AUTO_PROMOTE_DISABLED'],
        };
      }
      if (GRAY_WRITES_MEMORY_ENTITIES !== false) {
        return {
          ok: false, stage: 'gray_policy', reason: 'GRAY_WRITES_MEMORY_ENTITIES_FORBIDDEN', gate,
          stored: false, structuralProof: null, rollout: null, grayUpdate: null,
          failures: ['GRAY_WRITES_MEMORY_ENTITIES_FORBIDDEN'],
        };
      }
      let grayUpdate: GrayObservationUpdateResult | null = null;
      if (options.baseGrayPack) {
        grayUpdate = applyGrayObservationProposal({
          basePack: options.baseGrayPack,
          proposal: proposalObj,
          nowEpochMs,
          grayObservationLanguages: this.options.grayObservationLanguages,
          policy: this.options.policy,
          budgetPolicy: DEFAULT_BUDGET_POLICY,
        });
        if (!grayUpdate.ok) {
          const stored = this.store.admitProposal(proposal, {
            nowEpochMs, gateOptions: storeGateOptions, status: 'rejected', failureReason: grayUpdate.reason,
          });
          return {
            ok: false, stage: 'gray_update', reason: grayUpdate.reason, gate,
            stored: stored.stored, structuralProof: null, rollout: null, grayUpdate,
            failures: grayUpdate.failures,
          };
        }
        if (typeof this.options.grayPackSink === 'function') this.options.grayPackSink(grayUpdate);
      }
      const stored = this.store.admitProposal(proposal, { nowEpochMs, gateOptions: storeGateOptions });
      return {
        ok: stored.stored, stage: 'gray_applied', reason: stored.stored ? null : stored.reason,
        gate, stored: stored.stored, structuralProof: null, rollout: null, grayUpdate,
        failures: stored.stored ? [] : [String(stored.reason ?? 'STORE_REJECTED')],
      };
    }
    return {
      ok: false, stage: 'target_tier', reason: 'UNKNOWN_TARGET_TIER', gate, stored: false,
      structuralProof: null, rollout: null, grayUpdate: null, failures: ['UNKNOWN_TARGET_TIER'],
    };
  }

  processPairedObservation(observation: RolloutPairedObservation): Record<string, unknown> {
    if (!this.machine) return { ok: false, accepted: false, reason: 'ROLLOUT_MACHINE_MISSING' };
    return this.machine.recordPairedObservation(observation, this.nowFn());
  }

  tick(): Record<string, unknown> {
    const nowEpochMs = this.nowFn();
    const machineResult = this.machine ? this.machine.advance(nowEpochMs) : { ok: true, action: 'no_machine' };
    const gc = this.store.gc(nowEpochMs);
    return { ok: true, nowEpochMs, machine: machineResult, storeGc: gc };
  }

  grayHints(input: string | GrayObservationInput, options: { maxHints?: number; grayPacks?: readonly GrayPack[] } = {}): Readonly<GrayObservationHints> {
    return computeGrayObservationHints(input, {
      maxHints: options.maxHints,
      grayPacks: options.grayPacks ?? this.options.grayPacks,
      grayObservationLanguages: this.options.grayObservationLanguages,
    });
  }

  parseStage2Output(raw: unknown): 'observation_only' | 'reject' | 'abstain' {
    return parseStage2Output(raw);
  }

  stage2OutputCanGrantExplicit(output?: unknown): false {
    return stage2OutputCanGrantExplicit(output);
  }
}

export function createSelfLearningDaemon(options: SelfLearningDaemonOptions = {}): SelfLearningDaemon {
  return new SelfLearningDaemon(options);
}
