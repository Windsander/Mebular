// WP3 model-ladder helpers: percentile math, smoke verdicts, recommendation,
// and the fixed official task fixture. No model, network, or product code.

import { describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateRuns,
  latencySummary,
  percentile,
  recommendModel,
} from '../../bench/memoryarena/src/model-ladder.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const fixturePath = join(
  repoRoot,
  'bench',
  'memoryarena',
  'fixtures',
  'memoryarena-2507.7811.json',
);

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function run({
  ingest = {},
  context = {},
} = {}) {
  return {
    ingest: {
      status: 200,
      wallMs: 1000,
      extractor: 'local',
      extractionStatus: 'completed',
      degraded: false,
      warnings: [],
      recordCount: 1,
      ...ingest,
    },
    context: {
      status: 200,
      wallMs: 40,
      timingTotalMs: 40,
      blocks: 1,
      degraded: false,
      warnings: [],
      ...context,
    },
  };
}

describe('model-ladder percentile helpers', () => {
  it('uses nearest-rank and handles empty samples', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([10, 20, 30], 50)).toBe(20);
    expect(percentile([10, 20, 30], 95)).toBe(30);
    expect(latencySummary([30, 10, 20])).toEqual({
      count: 3,
      p50Ms: 20,
      p95Ms: 30,
      maxMs: 30,
    });
  });
});

describe('model-ladder verdicts', () => {
  it('passes a majority of local ingests and responsive contexts', () => {
    const evaluation = evaluateRuns([
      run({ context: { blocks: 0, silenceReason: 'no_hits' } }),
      run({ ingest: { wallMs: 2000 }, context: { blocks: 0, silenceReason: 'no_hits' } }),
      run({ ingest: { wallMs: 1500 }, context: { timingTotalMs: 80, blocks: 0 } }),
    ]);
    expect(evaluation.chainReady).toBe(true);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.ingest.localCount).toBe(3);
    expect(evaluation.context.okCount).toBe(3);
    expect(evaluation.notes).toContain('context_returned_no_blocks');
  });

  it('fails on a local inference timeout even when other runs succeed', () => {
    const evaluation = evaluateRuns([
      run({ ingest: {
        wallMs: 60_000,
        extractor: 'heuristic',
        degraded: true,
        warnings: ['model_timeout', 'model_unavailable'],
        recordCount: 0,
      } }),
      run(),
      run(),
    ]);
    expect(evaluation.passed).toBe(false);
    expect(evaluation.chainReady).toBe(true);
    expect(evaluation.ingest.timeoutCount).toBe(1);
    expect(evaluation.reasons).toContain('local_inference_timeout');
    expect(evaluation.reasons).toContain('ingest_degraded');
  });

  it('treats a wall time over the local budget as a timeout even without a warning', () => {
    const evaluation = evaluateRuns([
      run({ ingest: { wallMs: 60_000, extractor: 'local', degraded: false, warnings: [], recordCount: 1 } }),
      run(),
      run(),
    ], { localTimeoutMs: 30_000 });
    expect(evaluation.passed).toBe(false);
    expect(evaluation.ingest.timeoutCount).toBe(1);
    expect(evaluation.ingest.warningTimeoutCount).toBe(0);
    expect(evaluation.ingest.overBudgetCount).toBe(1);
    expect(evaluation.reasons).toContain('local_inference_timeout');
  });

  it('fails when the context deadline is exceeded', () => {
    const evaluation = evaluateRuns(
      [run({ context: { timingTotalMs: 1600, degraded: true, warnings: ['context_deadline_exceeded'] } })],
      { contextDeadlineMs: 1500 },
    );
    expect(evaluation.passed).toBe(false);
    expect(evaluation.context.deadlineExceededCount).toBe(1);
    expect(evaluation.reasons).toContain('context_deadline_exceeded');
  });

  it('does not treat a silent context as degraded', () => {
    const evaluation = evaluateRuns([
      run({ context: { blocks: 0, silenceReason: 'no_hits', degraded: false } }),
      run({ context: { blocks: 0, silenceReason: 'no_hits', degraded: false } }),
    ]);
    expect(evaluation.context.okCount).toBe(2);
    expect(evaluation.context.blockCount).toBe(0);
    expect(evaluation.context.degradedCount).toBe(0);
  });
});

describe('model-ladder recommendation', () => {
  const passed = { evaluation: { passed: true } };
  const failed = { evaluation: { passed: false } };

  it('prefers 8B when it passes', () => {
    const recommendation = recommendModel([
      { packId: 'qwen3-4b-instruct-q4_k_m', ...passed },
      { packId: 'qwen3-8b-instruct-q4_k_m', ...passed },
      { packId: 'qwen3-14b-instruct-q4_k_m', ...passed },
    ]);
    expect(recommendation.model).toBe('qwen3-8b-instruct-q4_k_m');
    expect(recommendation.source).toBe('local');
  });

  it('falls back to 4B when 8B fails', () => {
    const recommendation = recommendModel([
      { packId: 'qwen3-4b-instruct-q4_k_m', ...passed },
      { packId: 'qwen3-8b-instruct-q4_k_m', ...failed },
    ]);
    expect(recommendation.model).toBe('qwen3-4b-instruct-q4_k_m');
  });

  it('recommends heuristic when nothing passes', () => {
    const recommendation = recommendModel([
      { packId: 'qwen3-4b-instruct-q4_k_m', ...failed },
      { packId: 'qwen3-8b-instruct-q4_k_m', ...failed },
    ]);
    expect(recommendation.model).toBe('heuristic');
    expect(recommendation.source).toBe('heuristic');
  });
});

describe('fixed official task fixture', () => {
  it('contains backgrounds and questions only, never answers', async () => {
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
    expect(fixture.answer_included).toBe(false);
    expect(fixture.paper_name).toBe('2507.7811');
    expect(fixture.dataset).toMatchObject({
      name: 'ZexueHe/memoryarena',
      config: 'formal_reasoning_phys',
      split: 'test',
      revision: 'da1a37c8b19280e18627ca01cf368195a5e1d92e',
    });
    expect(fixture.subtasks.map((task) => task.index)).toEqual([0, 1, 2]);
    expect(fixture.subtasks[0].backgroundChars).toBe(5993);
    expect(fixture.subtasks[0].background_sha256).toBe(sha256(fixture.subtasks[0].background));
    for (const task of fixture.subtasks) {
      expect(task).not.toHaveProperty('answer');
      expect(task).not.toHaveProperty('answers');
      expect(task.question_sha256).toBe(sha256(task.question));
    }
  });
});
