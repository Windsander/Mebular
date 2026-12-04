// Bounded subset evaluation: selection rules, score provenance, key hygiene,
// and the transport-only compatibility patch boundary.

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MEMORY_ARMS,
  INTERNAL_COMPAT_PATCH,
  RUNTIME_ADAPTER_ENTRY,
  readAllResults,
  resolveMemoryArm,
} from '../../bench/memoryarena/src/official-harness.mjs';
import {
  CANDIDATE_MODES,
  resolveCandidateMode,
} from '../../bench/memoryarena/src/config.mjs';
import { sanitizedBaseEnv } from '../../bench/memoryarena/src/smoke-config.mjs';
import { redactSecrets } from '../../bench/memoryarena/src/evidence.mjs';
import { readUnigateKey } from '../../bench/memoryarena/src/unigate-key.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const officialDir = join(repoRoot, 'bench', 'memoryarena', 'official');

function planWith({ maxPapers = 1, maxSubtasks = 0, selectors = [] } = {}) {
  const script = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'from subset_plan import plan_subset',
    'papers = [{"index": i, "paper_name": f"paper-{i}", "subtask_count": 4} for i in range(5)]',
    'print(json.dumps(plan_subset(papers, max_papers=int(sys.argv[2]), max_subtasks=int(sys.argv[3]), selectors=json.loads(sys.argv[4]))))',
  ].join('\n');
  const result = spawnSync('python3', [
    '-c', script, officialDir, String(maxPapers), String(maxSubtasks), JSON.stringify(selectors),
  ], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout.trim());
}

describe('MemoryArena subset planning', () => {
  it('bounds papers and subtasks while preserving real ids', () => {
    const planned = planWith({ maxPapers: 2, maxSubtasks: 3 });
    expect(planned).toHaveLength(2);
    expect(planned[0]).toMatchObject({ index: 0, paper_name: 'paper-0', subtask_indices: [0, 1, 2] });
    expect(planned[1]).toMatchObject({ index: 1, paper_name: 'paper-1', subtask_indices: [0, 1, 2] });
    expect(planned[0].subtask_count).toBe(4);
  });

  it('uses every subtask when max_subtasks is 0', () => {
    const planned = planWith({ maxPapers: 1, maxSubtasks: 0 });
    expect(planned[0].subtask_indices).toEqual([0, 1, 2, 3]);
  });

  it('honors explicit paper selectors (name and index)', () => {
    const byName = planWith({ selectors: ['paper-3'] });
    expect(byName.map((entry) => entry.index)).toEqual([3]);
    const byIndex = planWith({ selectors: ['2', '4'] });
    expect(byIndex.map((entry) => entry.index)).toEqual([2, 4]);
  });

  it('rejects unknown selectors instead of silently evaluating nothing', () => {
    expect(() => planWith({ selectors: ['does-not-exist'] })).toThrow(/selector not found/);
  });
});

describe('MemoryArena score provenance', () => {
  it('returns null when the official eval did not write all_results.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memoryarena-score-'));
    try {
      expect(await readAllResults(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads the score verbatim from all_results.json (never recomputes it)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memoryarena-score-'));
    const sentinel = {
      overall_average_passrate: 0.125,
      avg_progress_score: 0.375,
      passrate_at_k: [0.125],
      source_marker: 'official-eval-only',
    };
    try {
      writeFileSync(join(root, 'all_results.json'), `${JSON.stringify(sentinel)}\n`, 'utf8');
      const result = await readAllResults(root);
      expect(result.data).toEqual(sentinel);
      expect(result.path.endsWith('all_results.json')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('MemoryArena key hygiene', () => {
  it('reads UNIGATE_CLIENT_KEY first and falls back to the key file', () => {
    expect(readUnigateKey({ env: { UNIGATE_CLIENT_KEY: 'sk-direct' } })).toEqual({
      key: 'sk-direct',
      source: 'UNIGATE_CLIENT_KEY',
    });
    const fromFile = readUnigateKey({
      env: {},
      home: '/home/example',
      readFile: () => 'sk-file\n',
    });
    expect(fromFile).toEqual({ key: 'sk-file', source: 'unigate-key-file' });
  });

  it('scrubs the UniGate key from every child environment', () => {
    const env = sanitizedBaseEnv({
      PATH: '/bin',
      UNIGATE_CLIENT_KEY: 'sk-unigate',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent',
      OPENAI_API_KEY: 'sk-openai',
    });
    expect(env.UNIGATE_CLIENT_KEY).toBeUndefined();
    expect(env.MEMORYARENA_AGENT_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.PATH).toBe('/bin');
  });

  it('redacts the key from evidence text', () => {
    expect(redactSecrets('token=sk-secret', ['sk-secret'])).toBe('token=<redacted>');
  });
});

describe('MemoryArena memory arm selection', () => {
  it('defaults to MCP and accepts immersive plus distinctly labeled internal controls', () => {
    expect(resolveMemoryArm(undefined)).toBe('mcp');
    expect(resolveMemoryArm('')).toBe('mcp');
    expect(resolveMemoryArm('immersive-runtime')).toBe('immersive-runtime');
    expect(resolveMemoryArm('none-control')).toBe('none-control');
    expect(resolveMemoryArm('bm25-official-rag')).toBe('bm25-official-rag');
    expect(MEMORY_ARMS).toEqual(expect.arrayContaining([
      'mcp', 'immersive-runtime', 'none-control', 'bm25-official-rag',
    ]));
  });

  it('rejects an unknown arm instead of silently falling back', () => {
    expect(() => resolveMemoryArm('fake-judge')).toThrow(/Unknown MemoryArena memory arm/);
  });

  it('ships the benchmark-only runtime adapter entry as an executable module', () => {
    expect(RUNTIME_ADAPTER_ENTRY.endsWith('mebular-memoryarena-runtime-adapter.mjs')).toBe(true);
    const entry = readFileSync(RUNTIME_ADAPTER_ENTRY, 'utf8');
    expect(entry).toContain('createMemoryArenaRuntimeAdapter');
    expect(entry).toContain('MEMORYARENA_RUNTIME_ADAPTER_READY');
  });
});

describe('MemoryArena candidate transport mode', () => {
  it('defaults to none and accepts episode/host without changing product defaults', () => {
    expect(resolveCandidateMode(undefined)).toBe('none');
    expect(resolveCandidateMode('')).toBe('none');
    expect(resolveCandidateMode('episode')).toBe('episode');
    expect(resolveCandidateMode('host')).toBe('host');
    expect(CANDIDATE_MODES).toEqual(expect.arrayContaining(['none', 'episode', 'host']));
  });

  it('rejects an unknown candidate mode', () => {
    expect(() => resolveCandidateMode('answer-hint')).toThrow(/Unknown candidate mode/);
  });
});

describe('MemoryArena compatibility patch boundary', () => {
  it('touches agent/backend transport only and no scoring code', () => {
    const patch = readFileSync(INTERNAL_COMPAT_PATCH, 'utf8');
    const files = [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((match) => match[1]);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file).not.toMatch(/eval\.py$/);
      expect(file).not.toMatch(/math_env\.py$/);
      expect(file).not.toMatch(/run_math\.py$/);
    }
    expect(patch).toMatch(/MEMORYARENA_REASONING_EFFORT/);
    expect(patch).toMatch(/MEMORYARENA_REQUEST_TIMEOUT_S/);
  });
});
