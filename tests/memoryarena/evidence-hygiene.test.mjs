// Committed MemoryArena evidence must not leak local absolute paths.

import { describe, expect, it } from '@jest/globals';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertEvidenceHygiene,
  assertNoTokenEvidence,
  sanitizeEvidenceValue,
} from '../../bench/memoryarena/src/evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const evidenceRoot = join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena');
const bridgeEvidenceRoot = join(repoRoot, 'docs', 'quality', '0.3.8.1-memoryarena');
const prepEvidenceRoot = join(repoRoot, 'docs', 'quality', '0.3.9-memoryarena');

describe('MemoryArena evidence hygiene', () => {
  it('contains no local home or temporary absolute paths', async () => {
    const result = await assertEvidenceHygiene(evidenceRoot);
    expect(result.files).toBeGreaterThan(0);
  });

  it('runtime-bridge evidence contains no local home or temporary absolute paths', async () => {
    const result = await assertEvidenceHygiene(bridgeEvidenceRoot);
    expect(result.files).toBeGreaterThan(0);
  });

  it('runtime-bridge evidence contains no tokens or bearer values', async () => {
    const result = await assertNoTokenEvidence(bridgeEvidenceRoot);
    expect(result.files).toBeGreaterThan(0);
  });

  it('0.3.9 prep docs and baseline evidence contain no local paths or tokens', async () => {
    const paths = await assertEvidenceHygiene(prepEvidenceRoot);
    expect(paths.files).toBeGreaterThan(0);
    const tokens = await assertNoTokenEvidence(prepEvidenceRoot);
    expect(tokens.files).toBeGreaterThan(0);
  });

  it('sanitizes credential keys and token-like values generically', () => {
    const sanitized = sanitizeEvidenceValue({
      bindingToken: 'obt_abcdefgh',
      tokenFile: '/tmp/host-token',
      authorization: 'Bearer abcdefgh',
      nested: { note: 'before obt_abcdefgh and Bearer abcdefgh after' },
      tokenBudget: 500,
    });
    const text = JSON.stringify(sanitized);
    expect(text).not.toMatch(/bindingToken|tokenFile|authorization|obt_|Bearer|host-token/i);
    expect(sanitized.nested.note).toBe('before <redacted-token> and <redacted-token> after');
    // Non-credential token metrics survive.
    expect(sanitized.tokenBudget).toBe(500);
  });

  it('lists only artifacts that exist in the repository', async () => {
    const summary = JSON.parse(
      await readFile(join(evidenceRoot, 'synthetic-smoke', 'summary.json'), 'utf8'),
    );
    for (const relativePath of Object.values(summary.artifacts ?? {})) {
      expect(typeof relativePath).toBe('string');
      expect(relativePath.startsWith('/')).toBe(false);
      expect(existsSync(join(repoRoot, relativePath))).toBe(true);
    }
  });
});
