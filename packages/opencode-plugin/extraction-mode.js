// Automatic extraction source selection (no user switch) and internal release gate.
//
// `B1_CAPABILITY_RELEASE_GATE` is an internal build-time constant. It is not
// derived from config/options/env/UI and cannot be changed at runtime by a
// user. PR-1..PR-3 development builds keep it false.
//
// The legacy `modelSource` config is ignored for automatic selection and only
// produces one deduplicated warning when explicitly present.

import { B1_REDACTION_POLICY_VERSION } from './redaction.js';

export const B1_CAPABILITY_RELEASE_GATE = false;
export const EXTRACTION_MODE = 'auto';
export const B1_EXTRACTION_CONTRACT_VERSION = 'b1';
export const B1_PROVENANCE_AUTHORITY_VERSION = 1;
export const B1_EVIDENCE_SCHEMA_VERSION = 1;
export const B1_REQUIRED_UNICODE_VERSION = '15.1.0';
export const B1_CAPABILITY_SOURCES = Object.freeze([
  'host_b1',
  'heuristic_safe_compat',
  'awaiting_b1_sidecar',
  'heuristic',
]);

export function normalizeUnicodeVersionString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/u.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? 0 : Number(match[3]);
  if (![major, minor, patch].every((part) => Number.isSafeInteger(part))) return null;
  return `${major}.${minor}.${patch}`;
}

export function b1RuntimeUnicodeSupported(unicodeVersion = process.versions.unicode) {
  return normalizeUnicodeVersionString(unicodeVersion) === B1_REQUIRED_UNICODE_VERSION;
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function asStringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

function asFiniteInteger(value) {
  return Number.isInteger(value) ? value : null;
}

function capabilitiesOf(versionData) {
  const data = asObject(versionData?.data) ?? asObject(versionData) ?? {};
  const caps = asObject(data.capabilities) ?? {};
  return { data, caps };
}

function downstreamCapabilityNegotiated(data, caps) {
  const candidate = asObject(caps.downstreamCapability)
    ?? asObject(data.downstreamCapability)
    ?? asObject(caps.b1DownstreamCapability)
    ?? asObject(data.b1DownstreamCapability);
  if (candidate) {
    const provenance = candidate.provenanceAuthority === true
      || candidate.provenanceAuthorityAttestation === true
      || candidate.attestation === true;
    const evidence = candidate.evidence === true || candidate.b1Evidence === true;
    const detailSpans = candidate.detailSpans === true;
    if (provenance && evidence && detailSpans) return true;
  }
  return caps.downstreamCapabilityNegotiated === true
    || data.downstreamCapabilityNegotiated === true
    || caps.b1DownstreamCapabilityNegotiated === true
    || data.b1DownstreamCapabilityNegotiated === true;
}

/** Whether a sidecar `/version` payload explicitly declares the B1 contract. */
export function sidecarDeclaresB1Contract(versionData) {
  const { data, caps } = capabilitiesOf(versionData);
  const contractVersions = [
    ...asStringArray(caps.extractionContractVersions),
    ...asStringArray(data.extractionContractVersions),
  ];
  if (!contractVersions.includes(B1_EXTRACTION_CONTRACT_VERSION)) return false;
  const evidenceSchemaVersion = asFiniteInteger(caps.evidenceSchemaVersion ?? data.evidenceSchemaVersion);
  if (evidenceSchemaVersion === null || evidenceSchemaVersion < B1_EVIDENCE_SCHEMA_VERSION) return false;
  const redactionVersions = [
    ...asStringArray(caps.redactionPolicyVersions),
    ...asStringArray(data.redactionPolicyVersions),
  ];
  if (!redactionVersions.includes(B1_REDACTION_POLICY_VERSION)) return false;
  const provenanceVersion = asFiniteInteger(
    caps.provenanceAuthorityVersion ?? data.provenanceAuthorityVersion,
  );
  if (provenanceVersion === null || provenanceVersion < B1_PROVENANCE_AUTHORITY_VERSION) return false;
  // Sidecar only declares this contract after downstream capability
  // negotiation. If the payload exposes a negotiation object/flag, require it
  // to be positive; the four contract fields above are sufficient otherwise.
  const hasDownstreamSignal = caps.downstreamCapability !== undefined
    || data.downstreamCapability !== undefined
    || caps.b1DownstreamCapability !== undefined
    || data.b1DownstreamCapability !== undefined
    || caps.downstreamCapabilityNegotiated !== undefined
    || data.downstreamCapabilityNegotiated !== undefined
    || caps.b1DownstreamCapabilityNegotiated !== undefined
    || data.b1DownstreamCapabilityNegotiated !== undefined;
  return !hasDownstreamSignal || downstreamCapabilityNegotiated(data, caps);
}

/**
 * Explicit safe-compat declaration: only
 * `capabilities.extractionSafeCompat = { noAutoSupersede: true, version: 1 }`.
 * Legacy/missing/invalid shapes never qualify.
 */
export function sidecarDeclaresExtractionSafeCompat(versionData) {
  const { caps } = capabilitiesOf(versionData);
  const compat = asObject(caps.extractionSafeCompat);
  if (!compat) return false;
  return compat.noAutoSupersede === true && compat.version === 1;
}

/** Whether legacy modelSource was explicitly supplied (one warning only, no default noise). */
export function legacyModelSourcePresence({ optionsValue, fileValue, env }) {
  const hasOwn = (object, key) => Boolean(object)
    && Object.prototype.hasOwnProperty.call(object, key)
    && object[key] !== undefined;
  if (hasOwn(optionsValue, 'modelSource')) return true;
  if (hasOwn(fileValue, 'modelSource')) return true;
  return typeof env?.MEBULAR_MEMORY_RUNTIME_MODEL === 'string'
    && env.MEBULAR_MEMORY_RUNTIME_MODEL.trim().length > 0;
}

/**
 * Four-branch automatic selection.
 *
 * gate=false keeps the legacy default heuristic branch (B1 logic dormant).
 * gate=true:
 *   host_b1             host generate + B1 sidecar contract (with downstream capability)
 *   heuristic_safe_compat  only explicit extractionSafeCompat {noAutoSupersede:true,version:1}
 *   awaiting_b1_sidecar old/incompatible/no-safe-flag sidecar: never send extracting ingest
 */
export function selectExtractionSource(input = {}) {
  const releaseGate = input.releaseGate === undefined ? B1_CAPABILITY_RELEASE_GATE : input.releaseGate === true;
  const hostGenerate = input.hostGenerate === true;
  const abortSupported = input.hostGenerateSupportsAbort === true;
  const emergencyBrake = input.emergencyBrake === true;
  const sidecarVersion = input.sidecarVersion ?? null;
  const runtimeUnicodeVersion = input.runtimeUnicodeVersion ?? process.versions.unicode;
  const runtimeUnicodeSupported = typeof input.runtimeUnicodeSupported === 'boolean'
    ? input.runtimeUnicodeSupported
    : b1RuntimeUnicodeSupported(runtimeUnicodeVersion);
  const b1Contract = sidecarDeclaresB1Contract(sidecarVersion);
  const safeCompat = sidecarDeclaresExtractionSafeCompat(sidecarVersion);
  const b1Ready = releaseGate && runtimeUnicodeSupported && !emergencyBrake && b1Contract;
  const base = {
    extractionMode: EXTRACTION_MODE,
    releaseGate,
    hostGenerate,
    hostGenerateSupportsAbort: abortSupported,
    sidecarB1Contract: b1Contract,
    sidecarSafeCompat: safeCompat,
    emergencyBrake,
    runtimeUnicodeVersion: String(runtimeUnicodeVersion ?? ''),
    runtimeUnicodeSupported,
    runtimeReady: runtimeUnicodeSupported,
    b1Ready,
    hostB1Eligible: b1Ready && hostGenerate,
  };
  if (!releaseGate) {
    return {
      ...base,
      selectedSource: 'heuristic',
      reason: 'release_gate_disabled',
      awaiting: false,
      canSendExtractingIngest: true,
      legacyDefaultHeuristic: true,
    };
  }
  if (!runtimeUnicodeSupported) {
    // Runtime Unicode/NFKC tables do not match the frozen 15.1.0 contract:
    // never enable B1 host; fall back to heuristic only when the sidecar is
    // proven safe (B1 contract or explicit safe-compat); old sidecars still
    // must not receive extracting ingest.
    if (b1Contract || safeCompat) {
      return {
        ...base,
        selectedSource: 'heuristic',
        reason: 'runtime_unicode_unsupported',
        awaiting: false,
        canSendExtractingIngest: true,
        legacyDefaultHeuristic: false,
      };
    }
    return {
      ...base,
      selectedSource: 'awaiting_b1_sidecar',
      reason: 'runtime_unicode_unsupported_sidecar_unsafe',
      awaiting: true,
      canSendExtractingIngest: false,
      legacyDefaultHeuristic: false,
    };
  }
  if (emergencyBrake) {
    if (safeCompat || b1Contract) {
      return {
        ...base,
        selectedSource: 'heuristic_safe_compat',
        reason: 'emergency_brake',
        awaiting: false,
        canSendExtractingIngest: true,
        legacyDefaultHeuristic: false,
      };
    }
    return {
      ...base,
      selectedSource: 'awaiting_b1_sidecar',
      reason: 'emergency_brake_no_safe_sidecar',
      awaiting: true,
      canSendExtractingIngest: false,
      legacyDefaultHeuristic: false,
    };
  }
  if (hostGenerate && b1Contract) {
    return {
      ...base,
      selectedSource: 'host_b1',
      reason: 'host_generate_and_sidecar_b1_contract',
      awaiting: false,
      canSendExtractingIngest: true,
      legacyDefaultHeuristic: false,
    };
  }
  if (safeCompat) {
    return {
      ...base,
      selectedSource: 'heuristic_safe_compat',
      reason: hostGenerate ? 'b1_contract_missing_safe_compat' : 'host_generate_unavailable_safe_compat',
      awaiting: false,
      canSendExtractingIngest: true,
      legacyDefaultHeuristic: false,
    };
  }
  return {
    ...base,
    selectedSource: 'awaiting_b1_sidecar',
    reason: !b1Contract
      ? 'sidecar_b1_contract_missing'
      : 'host_generate_unavailable',
    awaiting: true,
    canSendExtractingIngest: false,
    legacyDefaultHeuristic: false,
  };
}
