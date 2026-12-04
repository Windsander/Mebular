// The benchmark branch must stay a measurement artifact, not a product checkout.

import { describe, expect, it } from '@jest/globals';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

const FORBIDDEN_ROOTS = ['src', 'packages', 'apps'];
const SOURCE_MARKERS = [
  'packages/mcp/bin/mebular.mjs',
  'packages/memory-runtime/bin/mebular-memory-runtime.mjs',
  'dist/index.js',
  'workspace:',
  'file:../',
  'file:../../',
];

async function walk(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else files.push(path);
  }
  return files;
}

describe('benchmark repository boundary', () => {
  it('contains no Mebular product implementation tree', () => {
    for (const root of FORBIDDEN_ROOTS) {
      expect(existsSync(join(repoRoot, root))).toBe(false);
    }
  });

  it('has no Mebular or workspace dependency in the benchmark package', async () => {
    const manifest = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
    const all = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.optionalDependencies,
    };
    for (const name of Object.keys(all)) {
      expect(name.startsWith('@mebular/')).toBe(false);
      expect(String(all[name])).not.toMatch(/^(?:file:|workspace:)/);
    }
  });

  it('has no source-runtime markers in benchmark executable code', async () => {
    const files = [
      ...await walk(join(repoRoot, 'bench', 'memoryarena', 'src')),
      ...await walk(join(repoRoot, 'bench', 'memoryarena', 'scripts')),
      ...await walk(join(repoRoot, 'bench', 'memoryarena', 'bin')),
    ].filter((path) => path.endsWith('.mjs'));
    for (const path of files) {
      const text = await readFile(path, 'utf8');
      for (const marker of SOURCE_MARKERS) {
        if (text.includes(marker)) {
          throw new Error(`${relative(repoRoot, path)} contains forbidden source marker: ${marker}`);
        }
      }
    }
  });

  it('does not contain a source runtime entrypoint', () => {
    expect(existsSync(join(repoRoot, 'bench', 'memoryarena', 'src', 'runtime-bridge.mjs')))
      .toBe(true);
    expect(existsSync(join(repoRoot, 'dist', 'index.js'))).toBe(false);
  });
});
