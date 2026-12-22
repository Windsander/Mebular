// Supersede authority policy: all automatic/model/fallback/heuristic/legacy/sync
// paths keep auto-supersede disabled while the internal B1 gate is active.
// Explicit governance `/write supersedes` (legacy capability API) is preserved.

export const B1_HOST_AUTO_SUPERSEDE_MODE = 'off' as const;

export interface SupersedePolicyInput {
  b1Active: boolean;
  path: 'host' | 'local' | 'api' | 'model' | 'fallback' | 'heuristic' | 'legacy' | 'sync' | 'explicit_governance';
  extractionSchemaVersion?: string | null;
  explicitRequested?: boolean;
}

export interface SupersedePolicyDecision {
  allowAutoSupersede: boolean;
  allowExplicitGovernanceSupersede: boolean;
  reason: 'b1_auto_supersede_disabled' | 'legacy_path_preserved' | 'explicit_governance_preserved';
  warnings: string[];
}

export function resolveSupersedePolicy(input: SupersedePolicyInput): SupersedePolicyDecision {
  if (input.path === 'explicit_governance') {
    return {
      allowAutoSupersede: false,
      allowExplicitGovernanceSupersede: input.explicitRequested === true,
      reason: 'explicit_governance_preserved',
      warnings: [],
    };
  }
  if (input.b1Active || input.extractionSchemaVersion === 'b1') {
    return {
      allowAutoSupersede: false,
      allowExplicitGovernanceSupersede: false,
      reason: 'b1_auto_supersede_disabled',
      warnings: ['auto_supersede_disabled'],
    };
  }
  return {
    allowAutoSupersede: true,
    allowExplicitGovernanceSupersede: false,
    reason: 'legacy_path_preserved',
    warnings: [],
  };
}

/** Attested B1 extraction batches must never carry auto supersedes. */
export function stripAttestedAutoSupersedes(items: Array<Record<string, unknown>>): {
  items: Array<Record<string, unknown>>;
  stripped: number;
} {
  let stripped = 0;
  const out = items.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    if (item.supersedes === undefined) return item;
    stripped += 1;
    const { supersedes: _ignored, ...rest } = item;
    return rest;
  });
  return { items: out, stripped };
}
