// Public benchmark evidence must not expose internal infrastructure or model IDs.

import { describe, expect, it } from '@jest/globals';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const roots = [join(repoRoot, 'bench'), join(repoRoot, 'docs')];

// Keep the forbidden tokens split so this guard does not match itself.
const FORBIDDEN = [
  ['10', '10', '0', '1'].join('.'),
  String.fromCharCode(52, 55, 56, 50, 49),
  String.fromCharCode(120, 105, 97, 111, 109, 105, 47, 109, 105, 109, 111),
  String.fromCharCode(105, 110, 116, 101, 114, 110, 97, 108, 45, 109, 105, 109, 111),
  String.fromCharCode(109, 105, 109, 111, 95, 99, 111, 109, 112, 97, 116),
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

describe('public evidence privacy', () => {
  it('does not expose internal endpoint or model identifiers', async () => {
    const files = [];
    for (const root of roots) files.push(...await walk(root));
    for (const path of files) {
      const text = await readFile(path, 'utf8');
      for (const token of FORBIDDEN) {
        if (text.includes(token)) {
          throw new Error(`${relative(repoRoot, path)} contains a private benchmark identifier`);
        }
      }
    }
    expect(files.length).toBeGreaterThan(0);
  });
});
