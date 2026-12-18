// Internal build-time capability release gate for B1.
//
// This constant is NOT a user setting and cannot be changed by config/env/UI.
// PR-1..PR-3 development/PR builds stay false: sidecar `/version` never
// declares the B1 extraction contract and the plugin keeps the legacy default
// heuristic path. Only a final approved release build may flip it to true.

import { B1_NORMALIZATION_UNICODE_VERSION } from './normalization.js';

export const B1_CAPABILITY_RELEASE_GATE = false as const;
export const B1_PROVENANCE_AUTHORITY_VERSION = 1 as const;
export const B1_EVIDENCE_SCHEMA_VERSION = 1 as const;
export const B1_REQUIRED_UNICODE_VERSION = B1_NORMALIZATION_UNICODE_VERSION;

export interface B1ExtractionContractCapabilities {
  extractionContractVersions?: string[];
  evidenceSchemaVersion?: number;
  redactionPolicyVersions?: string[];
  provenanceAuthorityVersion?: number;
  extractionSafeCompat?: { noAutoSupersede: true; version: number };
  b1ReleaseGate?: boolean;
}

/** Hidden, test-only dependency injection shape (never read from config/env/UI). */
export interface B1HiddenDependencies {
  b1ReleaseGate?: boolean;
  releaseGate?: boolean;
  runtimeUnicodeSupported?: boolean;
  runtimeUnicodeVersion?: string;
  b1RuntimeUnicodeSupported?: boolean;
  /** Startup preflight: gate requested but attestation secret unavailable -> fail closed, never legacy. */
  b1ProvenanceSecretUnavailable?: boolean;
  provenanceSecretUnavailable?: boolean;
}

export interface B1RuntimeContext {
  releaseGate: boolean;
  runtimeUnicodeSupported: boolean;
  runtimeUnicodeVersion: string;
  /** False when hidden gate requests B1 but verified attestation secret is unavailable. */
  provenanceAvailable: boolean;
  /** True only when gate=true, Unicode gate passes and provenance secret is available. */
  active: boolean;
}

function normalizeUnicodeVersion(value: unknown): string | null {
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

/**
 * Resolve the hidden internal B1 runtime context.
 * `dependencies` is accepted only from code-level test/embedding injection, never
 * from user configuration, environment variables, or UI.
 */
export function resolveB1RuntimeContext(input: {
  dependencies?: B1HiddenDependencies | null;
  b1ReleaseGate?: boolean;
  releaseGate?: boolean;
  runtimeUnicodeSupported?: boolean;
  runtimeUnicodeVersion?: string;
} = {}): B1RuntimeContext {
  const dependencies = input.dependencies ?? {};
  const injectedGate = typeof dependencies.b1ReleaseGate === 'boolean'
    ? dependencies.b1ReleaseGate
    : typeof dependencies.releaseGate === 'boolean'
      ? dependencies.releaseGate
      : typeof input.b1ReleaseGate === 'boolean'
        ? input.b1ReleaseGate
        : typeof input.releaseGate === 'boolean'
          ? input.releaseGate
          : null;
  const releaseGate = injectedGate === null ? (B1_CAPABILITY_RELEASE_GATE as boolean) === true : injectedGate;
  const rawVersion = typeof dependencies.runtimeUnicodeVersion === 'string'
    ? dependencies.runtimeUnicodeVersion
    : typeof input.runtimeUnicodeVersion === 'string'
      ? input.runtimeUnicodeVersion
      : String(process.versions.unicode ?? '');
  const injectedSupported = typeof dependencies.runtimeUnicodeSupported === 'boolean'
    ? dependencies.runtimeUnicodeSupported
    : typeof dependencies.b1RuntimeUnicodeSupported === 'boolean'
      ? dependencies.b1RuntimeUnicodeSupported
      : typeof input.runtimeUnicodeSupported === 'boolean'
        ? input.runtimeUnicodeSupported
        : null;
  const runtimeUnicodeSupported = injectedSupported === null
    ? normalizeUnicodeVersion(rawVersion) === B1_REQUIRED_UNICODE_VERSION
    : injectedSupported;
  const provenanceAvailable = dependencies.b1ProvenanceSecretUnavailable !== true
    && dependencies.provenanceSecretUnavailable !== true;
  return {
    releaseGate,
    runtimeUnicodeSupported,
    runtimeUnicodeVersion: rawVersion,
    provenanceAvailable,
    active: releaseGate && runtimeUnicodeSupported && provenanceAvailable,
  };
}

/**
 * Capability fields contributed by this build to sidecar `/version`.
 * gate=false: contributes nothing at all — `/version` must not even hint at a
 * B1 contract or an `extractionSafeCompat` promise in PR-1..PR-3.
 * PR-2 keeps this empty even when hidden tests inject gate=true: PR-2 sidecar
 * `/version` never advertises B1/safeCompat.
 */
export function sidecarB1VersionCapabilities(): B1ExtractionContractCapabilities {
  return {};
}

export function sidecarDeclaresB1Contract(): boolean {
  return false;
}
