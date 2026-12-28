// Memory Runtime sidecar 公共入口（独立进程/独立包内部使用）。
//
// 宿主与 MCP 不 import 本模块；它们只通过 `/memory-runtime/v1` HTTP、
// discovery 与 token 文件交互。这里导出给 sidecar 自身、测试与后续 W4 使用。

export * from './config.js';
export * from './discovery.js';
export * from './start-lock.js';
export {
  acquireSafeLock,
  readSafeLock,
  normalizeSafeLockRecord,
  publishSafeLockNoClobber,
  gcSafeLockRecords,
  safeLockIdentityLive,
  safeLockPidAlive,
  safeLockProcessStartTimeOf,
  SafeLockError,
  SafeLockUnsupportedError,
  SafeLockTimeoutError,
  SafeLockBusyError,
  SAFE_LOCK_RECORD_MAX_BYTES,
  type SafeLockRecord,
  type SafeLockHandle,
  type ObservedSafeLock,
} from './safe-lock.js';
export * from './token.js';
export * from './capability-client.js';
export * from './domains.js';
export * from './heuristic.js';
export * from './inference-provider.js';
export * from './inference/index.js';
export * from './cue.js';
export * from './text.js';
export * from './redaction.js';
export * from './normalization.js';
export * from './model-tuple.js';
export * from './hmac-canonical.js';
export * from './b1-release-gate.js';
export * from './trust-score.js';
export * from './evidence.js';
// CandidateKind / Confirmation are exported once via ./candidates.js (identical structural types);
// explicit re-export avoids TS2308 duplicate star-export symbol collision after the N1 rename.
export {
  EVIDENCE_MODEL_EXTRACTOR_SET,
  EVIDENCE_CANONICAL_UNTEXT,
  isModelExtractor,
  sanitizeModelCandidateFields,
  synthesizeHeuristicEvidence,
  deriveEvidenceValidFrom,
  evaluateEvidenceCandidate,
  assertEvidenceMetaMetadataOnly,
  isAllowedEvidenceStatus,
  evidenceStatusFromCounts,
  roleFromEvidenceMeta,
  type ModelFieldSanitizeResult,
  type RoleEvaluationInput,
  type RoleEvaluation,
} from './role-policy.js';
export * from './supersede-policy.js';
export * from './provenance-attestation.js';
export * from './recall.js';
export * from './intervention.js';
export * from './intervention-prefetch.js';
export * from './effective.js';
export * from './policy-store.js';
export * from './candidates.js';
export * from './errors.js';
export * from './ingest.js';
export * from './internal-objects.js';
export * from './outbox-replayer.js';
export * from './diagnostic-log.js';
export * from './settlement.js';
export * from './server.js';
export * from './local-layer.js';
export * from './main.js';
