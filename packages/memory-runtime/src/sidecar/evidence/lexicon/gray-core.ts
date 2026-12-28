// O-4 pure read-only gray observation interface. NEVER grants explicit/verified/policy.
// Output shape intentionally contains NO `output` or authorization fields (compatible with parseB1Stage2Output -> abstain).

export interface GrayPackEntry {
  readonly kind: string;
  readonly category: string;
  readonly id: string;
  readonly surfaces: readonly string[];
  readonly priority: number;
}
export interface GrayPack {
  readonly tier: string;
  readonly entries: readonly GrayPackEntry[];
}
export interface GrayObservationInput {
  readonly text: string;
}
export interface GrayObservationOptions {
  readonly maxHints?: number;
}
export interface GrayObservationHints {
  readonly hintVersion: 'gray-observation-hints-v1';
  readonly cueCount: number;
  readonly matchedCategories: readonly string[];
  readonly observationWeightPermille: number;
}
export interface GrayCore {
  computeGrayObservationHints(input: string | GrayObservationInput, opts?: GrayObservationOptions): Readonly<GrayObservationHints>;
  readonly observationCueEntryCount: number;
}

export function createGrayCore(grayPacks: readonly GrayPack[] | undefined): GrayCore {
  // Compile a read-only lookup over observation-cue entries ONLY (ignore non-gray/non-observation entries defensively).
  const buckets = new Map<string, Array<{ entryId: string; surfaces: readonly string[]; priority: number }>>();
  let totalEntries = 0;
  for (const pack of grayPacks || []) {
    if (pack.tier !== 'gray') continue;
    for (const e of pack.entries) {
      if (e.kind !== 'observation-cue') continue;
      totalEntries++;
      if (!buckets.has(e.category)) buckets.set(e.category, []);
      buckets.get(e.category)!.push({ entryId: e.id, surfaces: e.surfaces, priority: e.priority });
    }
  }
  for (const list of buckets.values()) list.sort((a, b) => (a.priority - b.priority) || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));

  function computeGrayObservationHints(input: string | GrayObservationInput, opts: GrayObservationOptions = {}): Readonly<GrayObservationHints> {
    const text = typeof input === 'string' ? input : (input && typeof input.text === 'string' ? input.text : '');
    const maxHints = opts.maxHints && Number.isSafeInteger(opts.maxHints) ? Math.min(opts.maxHints, 64) : 32;
    const lower = text.toLowerCase();
    const matched: string[] = [];
    let weightSum = 0;
    for (const [category, list] of buckets.entries()) {
      let catHits = 0;
      for (const item of list) {
        const hit = item.surfaces.some((s: string) => s.length > 0 && lower.includes(s.toLowerCase()));
        if (hit) catHits++;
        if (catHits >= 1) break; // one best cue per category per call
      }
      if (catHits > 0 && matched.length < maxHints) {
        matched.push(category);
        weightSum += 250;
      }
    }
    return Object.freeze({
      hintVersion: 'gray-observation-hints-v1',
      cueCount: totalEntries,
      matchedCategories: Object.freeze(matched.map((m) => m)),
      observationWeightPermille: Math.min(1000, weightSum),
    });
  }
  return { computeGrayObservationHints, observationCueEntryCount: totalEntries };
}

// Unified Lexicon U3 O-4 hard runtime constant and Stage 2 whitelist exports (also re-exported by gray-governance).
export const GRAY_WRITES_MEMORY_ENTITIES = false as const;

export function parseStage2Output(raw: unknown): 'observation_only' | 'reject' | 'abstain' {
  if (typeof raw === 'string') {
    return raw === 'observation_only' || raw === 'reject' || raw === 'abstain' ? raw : 'abstain';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'abstain';
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 1 || keys[0] !== 'output') return 'abstain';
  const value = (raw as { output?: unknown }).output;
  return value === 'observation_only' || value === 'reject' || value === 'abstain' ? value : 'abstain';
}

export function stage2OutputCanGrantExplicit(_output?: unknown): false {
  return false;
}
