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
