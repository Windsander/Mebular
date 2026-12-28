// Unified Lexicon U3 O-4 / O-5 gray read-only observation interface + Stage 2 closure.
// GRAY_WRITES_MEMORY_ENTITIES is a hard runtime constant: gray learning NEVER writes memory entities.

import { createGrayCore, type GrayObservationHints, type GrayObservationInput, type GrayObservationOptions, type GrayPack } from './gray-core.js';

export const GRAY_WRITES_MEMORY_ENTITIES = false as const;
export const GRAY_OBSERVATION_HINTS_VERSION = 'gray-observation-hints-v1' as const;
export const STAGE2_ALLOWED_OUTPUTS: readonly string[] = Object.freeze(['observation_only', 'reject', 'abstain'] as const);

export type Stage2OutputValue = 'observation_only' | 'reject' | 'abstain';

// Historical whitelist unchanged: only exact strings or single-key {output} objects; everything else abstains.
export function parseStage2Output(raw: unknown): Stage2OutputValue {
  if (typeof raw === 'string') {
    return (STAGE2_ALLOWED_OUTPUTS as readonly string[]).includes(raw) ? raw as Stage2OutputValue : 'abstain';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'abstain';
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 1 || keys[0] !== 'output') return 'abstain';
  const value = (raw as { output?: unknown }).output;
  return typeof value === 'string' && (STAGE2_ALLOWED_OUTPUTS as readonly string[]).includes(value)
    ? value as Stage2OutputValue : 'abstain';
}

// Stage 2 explicit authorization is permanently closed in 0.4.0.
export function stage2OutputCanGrantExplicit(_output?: unknown): false {
  return false;
}

export interface GrayGovernanceHintOptions extends GrayObservationOptions {
  readonly grayPacks?: readonly GrayPack[];
  readonly grayObservationLanguages?: readonly string[];
}

function packLang(pack: unknown): string | null {
  if (!pack || typeof pack !== 'object') return null;
  const lang = (pack as { lang?: unknown }).lang;
  return typeof lang === 'string' ? lang : null;
}

// O-5 language governance: unknown language or an absent/empty allowlist fails closed (no gray pack enters observation).
export function filterGrayPacksByObservationLanguage(
  grayPacks: readonly GrayPack[] | undefined,
  grayObservationLanguages: readonly string[] | undefined,
): GrayPack[] {
  if (!Array.isArray(grayPacks) || grayPacks.length === 0) return [];
  if (!Array.isArray(grayObservationLanguages)) return [];
  const allowed = new Set<string>(grayObservationLanguages.filter((l): l is string => typeof l === 'string'));
  if (allowed.size === 0) return [];
  const out: GrayPack[] = [];
  for (const pack of grayPacks) {
    if (!pack || pack.tier !== 'gray') continue;
    const lang = packLang(pack);
    if (lang === null || !allowed.has(lang)) continue;
    out.push(pack);
  }
  return out;
}

export function computeGrayObservationHints(
  input: string | GrayObservationInput,
  options: GrayGovernanceHintOptions = {},
): Readonly<GrayObservationHints> {
  // O-5 fail-closed: absent/empty grayObservationLanguages allows no gray pack into observation hints.
  const packs = filterGrayPacksByObservationLanguage(options.grayPacks, options.grayObservationLanguages);
  const core = createGrayCore(packs);
  const hints = core.computeGrayObservationHints(input, options.maxHints !== undefined ? { maxHints: options.maxHints } : {});
  // Re-freeze and return ONLY the allowed four fields (no output/permit/explicit/verified fields ever).
  return Object.freeze({
    hintVersion: GRAY_OBSERVATION_HINTS_VERSION,
    cueCount: hints.cueCount,
    matchedCategories: Object.freeze([...hints.matchedCategories]),
    observationWeightPermille: hints.observationWeightPermille,
  });
}

export function isGrayLanguageAllowed(lang: unknown, grayObservationLanguages: readonly string[] | undefined): boolean {
  return typeof lang === 'string' && Array.isArray(grayObservationLanguages) && grayObservationLanguages.includes(lang);
}
