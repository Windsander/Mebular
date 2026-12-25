import { normalizeB1 } from '../../normalization.js';
import { createPackDrivenEngine } from './index.js';
import { SEED_PACKS, SEED_REGISTRY } from './seed-packs.js';

const ENGINE = createPackDrivenEngine(SEED_PACKS, { normalizeB1, registry: SEED_REGISTRY });
export const E = ENGINE;
export const C = ENGINE.view;
