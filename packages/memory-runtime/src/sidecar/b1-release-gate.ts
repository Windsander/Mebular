// Internal build-time capability release gate for B1.
//
// This constant is NOT a user setting and cannot be changed by config/env/UI.
// PR-1..PR-3 development/PR builds stay false: sidecar `/version` never
// declares the B1 extraction contract and the plugin keeps the legacy default
// heuristic path. Only a final approved release build may flip it to true.

export const B1_CAPABILITY_RELEASE_GATE = false as const;

export interface B1ExtractionContractCapabilities {
  extractionContractVersions?: string[];
  evidenceSchemaVersion?: number;
  redactionPolicyVersions?: string[];
  provenanceAuthorityVersion?: number;
  extractionSafeCompat?: { noAutoSupersede: true; version: number };
  b1ReleaseGate?: boolean;
}

/**
 * Capability fields contributed by this build to sidecar `/version`.
 * gate=false: contributes nothing at all — `/version` must not even hint at a
 * B1 contract or an `extractionSafeCompat` promise in PR-1..PR-3.
 */
export function sidecarB1VersionCapabilities(): B1ExtractionContractCapabilities {
  return {};
}

export function sidecarDeclaresB1Contract(): boolean {
  return false;
}
