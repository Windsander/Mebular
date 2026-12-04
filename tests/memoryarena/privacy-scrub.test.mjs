// Privacy regression: benchmark code, docs, and evidence must not expose the
// internal MemoryArena endpoint, model name, or private artifact names.

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

const SCAN_DIRECTORIES = [
  join(repoRoot, 'bench', 'memoryarena'),
  join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena'),
];

const SCAN_FILES = [
  'CHANGELOG.md',
  'README.md',
  'README_CN.md',
  'RELEASE.md',
  'ROADMAP.md',
  'ROADMAP_CN.md',
  join('docs', 'README.md'),
  join('docs', 'operations', 'RELEASE.md'),
];

// Built from pieces so this test file stays clean if the scan ever widens.
const PRIVATE_MODEL = ['mi', 'mo'].join('');
const PRIVATE_DIR = ['internal', PRIVATE_MODEL].join('-');
const PRIVATE_PATCH = [PRIVATE_MODEL, 'compat.patch'].join('_');
const PRIVATE_FRAGMENTS = [
  ['10', '10', '0', '1'].join('.'),
  ['478', '21'].join(''),
  PRIVATE_MODEL,
  PRIVATE_DIR,
  [PRIVATE_MODEL, 'compat'].join('_'),
  ['d7b03f1d', '62ef'].join(''),
];

async function walk(directory, files = []) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

describe('MemoryArena privacy scrub', () => {
  it('contains no private endpoint, model, or artifact identifiers', async () => {
    const paths = [...SCAN_FILES.map((path) => join(repoRoot, path))];
    for (const directory of SCAN_DIRECTORIES) await walk(directory, paths);

    const hits = [];
    for (const path of paths) {
      const text = (await readFile(path, 'utf8')).toLowerCase();
      for (const fragment of PRIVATE_FRAGMENTS) {
        if (!text.includes(fragment)) continue;
        hits.push(`${relative(repoRoot, path)} contains ${fragment}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('uses neutral artifact names', () => {
    expect(existsSync(join(repoRoot, 'bench', 'memoryarena', 'official', 'transport_compat.patch'))).toBe(true);
    expect(existsSync(join(repoRoot, 'bench', 'memoryarena', 'official', PRIVATE_PATCH))).toBe(false);
    expect(existsSync(join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena', 'internal-run'))).toBe(true);
    expect(existsSync(join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena', PRIVATE_DIR))).toBe(false);
  });

  it('subset-eval fails closed without an explicit endpoint and model', () => {
    const script = join(repoRoot, 'bench', 'memoryarena', 'scripts', 'subset-eval.mjs');
    const result = spawnSync(process.execPath, [script], {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/requires an explicit agent endpoint/);
  });
});
