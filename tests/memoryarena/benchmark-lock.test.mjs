// The frozen benchmark contract for 0.3.9.
//
// This test protects the benchmark from drifting with the semantic work. If a
// benchmark file changes, the lock must be updated intentionally and the
// baseline must be rerun.

import { describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const lockPath = join(repoRoot, 'bench', 'memoryarena', 'BENCHMARK_LOCK.json');

async function sha256(path) {
  return createHash('sha256')
    .update(await readFile(join(repoRoot, path)))
    .digest('hex');
}

describe('MemoryArena benchmark lock', () => {
  it('freezes the adapter, scoring driver and minimal manifest hashes', async () => {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));

    expect(lock).toMatchObject({
      schema: 1,
      status: 'frozen',
      productVersion: '0.3.8',
      scope: 'internal',
      official: false,
      paper: '2507.7811',
      subtasks: [0, 1, 2],
      ruleVersion: '0.3.8.1-wp4-v1',
    });

    for (const [path, expected] of Object.entries(lock.files)) {
      expect(await sha256(path)).toBe(expected);
    }
  });

  it('points at the frozen task manifest and does not inherit a release label', async () => {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    const manifest = JSON.parse(await readFile(join(repoRoot, lock.taskManifest), 'utf8'));

    expect(lock.taskManifest).toBe('docs/quality/0.3.8.1-memoryarena/minimal-manifest.json');
    expect(manifest.selection).toMatchObject({
      paper_name: '2507.7811',
      subtask_ids: [0, 1, 2],
    });
    expect(lock.benchmarkVersion).toMatch(/-postrelease\./);
  });
});
