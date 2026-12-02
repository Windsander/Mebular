// Committed MemoryArena evidence must not leak local absolute paths.

import { describe, expect, it } from '@jest/globals';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertEvidenceHygiene } from '../../bench/memoryarena/src/evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const evidenceRoot = join(here, '..', '..', 'docs', 'quality', '0.3.8-memoryarena');

describe('MemoryArena evidence hygiene', () => {
  it('contains no local home or temporary absolute paths', async () => {
    const result = await assertEvidenceHygiene(evidenceRoot);
    expect(result.files).toBeGreaterThan(0);
  });
});
