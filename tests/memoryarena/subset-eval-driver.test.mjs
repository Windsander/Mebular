// Synthetic, bounded integration tests for subset_eval.py. These tests use a
// tiny local dataset and official-harness doubles; they run no MemoryArena
// benchmark tasks, no model/judge, and produce no official score.

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendTaskSelectionArgs,
  evaluateSubsetCompletion,
  parseSubtaskIndices,
  validateSubsetEvalArgs,
  validateTaskSelectors,
} from '../../bench/memoryarena/src/subset-cli.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const driver = join(repoRoot, 'bench', 'memoryarena', 'official', 'subset_eval.py');
const subsetEval = join(repoRoot, 'bench', 'memoryarena', 'scripts', 'subset-eval.mjs');
const fullValidManifest = join(
  repoRoot, 'docs', 'quality', '0.3.9-memoryarena', 'full-valid-manifest.json',
);

const RUN_MATH = `
import json
import os
import time


def _get_json_output_dir(cfg):
    return os.path.join(cfg["output"]["json_output_dir"], cfg["memory"]["memory_system_name"])


def _get_paper_result_file(cfg, paper_name):
    return os.path.join(_get_json_output_dir(cfg), paper_name, "result.jsonl")


def run_task_with_memory_and_env(cfg, tasks, paper_key):
    output = cfg["output"]["json_output_dir"]
    os.makedirs(output, exist_ok=True)
    with open(os.path.join(output, "tasks-" + paper_key + ".json"), "w", encoding="utf-8") as handle:
        json.dump({"paper_key": paper_key, "tasks": tasks}, handle)
    behavior = cfg.get("test_behavior", {}).get(paper_key, {})
    if behavior.get("sleepSeconds"):
        time.sleep(float(behavior["sleepSeconds"]))
    if behavior.get("error"):
        raise RuntimeError("synthetic paper failure")
    if behavior.get("skipped"):
        return []
    result_path = _get_paper_result_file(cfg, paper_key)
    os.makedirs(os.path.dirname(result_path), exist_ok=True)
    lines = behavior.get("resultLines", len(tasks))
    with open(result_path, "w", encoding="utf-8") as handle:
        for index in range(lines):
            handle.write(json.dumps({"synthetic_result": index}) + "\\n")
    return [{"synthetic_log": True} for _ in tasks]
`;

const DATASETS = `
import json
import os


def load_dataset(name, config, split):
    with open(os.environ["MEMORYARENA_SYNTHETIC_DATASET"], "r", encoding="utf-8") as handle:
        return json.load(handle)
`;

const EVAL = `
import json
import os
from run_math import _get_json_output_dir


def eval_and_print_result(cfg, logger):
    output = _get_json_output_dir(cfg)
    os.makedirs(output, exist_ok=True)
    scanned = []
    for root, directories, files in os.walk(output):
        directories.sort()
        for name in sorted(files):
            if name.startswith("result.jsonl"):
                scanned.append(os.path.relpath(os.path.join(root, name), output))
    with open(os.path.join(output, "eval-called.json"), "w", encoding="utf-8") as handle:
        json.dump({"called": True, "scannedResults": scanned}, handle)
    behavior = cfg.get("test_eval_behavior")
    if behavior == "error":
        raise RuntimeError("synthetic eval failure")
    if behavior == "missing":
        return
    if behavior == "malformed":
        with open(os.path.join(output, "all_results.json"), "w", encoding="utf-8") as handle:
            handle.write("{not-json")
        return
    with open(os.path.join(output, "all_results.json"), "w", encoding="utf-8") as handle:
        json.dump({"synthetic_eval_only": True, "overall_average_passrate": 0.123}, handle)
`;

function syntheticDataset() {
  return [
    {
      paper_name: 'paper-a',
      questions: ['A0', 'A1', 'A2'],
      answers: ['a0', 'a1', 'a2'],
      backgrounds: ['SHARED-A', '', 'LOCAL-A-2'],
    },
    {
      paper_name: 'paper-b',
      questions: ['B0', 'B1'],
      answers: ['b0', 'b1'],
      backgrounds: ['SHARED-B', ''],
    },
  ];
}

function createHarness(dataset = syntheticDataset()) {
  const root = mkdtempSync(join(tmpdir(), 'memoryarena-driver-'));
  const repo = join(root, 'official');
  mkdirSync(join(repo, 'env', 'env_systems', 'formal_reasoning_env'), { recursive: true });
  writeFileSync(join(repo, 'run_math.py'), RUN_MATH);
  writeFileSync(join(repo, 'datasets.py'), DATASETS);
  writeFileSync(join(repo, 'env', 'env_systems', 'formal_reasoning_env', 'eval.py'), EVAL);
  const datasetPath = join(root, 'dataset.json');
  writeFileSync(datasetPath, JSON.stringify(dataset));
  const configPath = join(root, 'config.json');
  const config = {
    task_specific: {
      dataset: {
        hf_dataset: 'synthetic/phys',
        hf_config: 'synthetic',
        hf_split: 'test',
      },
    },
    memory: { memory_system_name: 'mebular' },
    agent: { model_name: 'synthetic-agent', backend: 'synthetic' },
    env: { env_config: { model_name: 'synthetic-judge', backend: 'synthetic' } },
    output: { json_output_dir: join(root, 'results') },
    test_behavior: {},
    test_eval_behavior: null,
  };
  writeFileSync(configPath, JSON.stringify(config));
  return {
    root,
    repo,
    configPath,
    config,
    datasetPath,
    output: config.output.json_output_dir,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function runDriver(harness, args, { arm = 'mcp', behavior = {}, evalBehavior = null } = {}) {
  harness.config.memory.memory_system_name = arm === 'none-control'
    ? 'none'
    : arm === 'bm25-official-rag' ? 'bm25' : 'mebular';
  harness.config.test_behavior = behavior;
  harness.config.test_eval_behavior = evalBehavior;
  writeFileSync(harness.configPath, JSON.stringify(harness.config));
  const manifestPath = join(harness.root, 'subset-manifest.json');
  const result = spawnSync('python3', [
    driver,
    '--repo', harness.repo,
    '--config', harness.configPath,
    '--memory-arm', arm,
    '--manifest', manifestPath,
    ...args,
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      MEMORYARENA_SYNTHETIC_DATASET: harness.datasetPath,
    },
  });
  return {
    result,
    manifestPath,
    manifest: existsSync(manifestPath)
      ? JSON.parse(readFileSync(manifestPath, 'utf8'))
      : null,
  };
}

function cleanNodeEnv() {
  const env = { ...process.env };
  for (const name of [
    'MEMORYARENA_AGENT_BASE_URL', 'MEMORYARENA_AGENT_MODEL',
    'MEMORYARENA_JUDGE_BASE_URL', 'MEMORYARENA_JUDGE_MODEL',
    'MEMORYARENA_AGENT_API_KEY', 'MEMORYARENA_JUDGE_API_KEY',
    'MEMORYARENA_MEMORY_ARM', 'MEMORYARENA_CANDIDATE_MODE',
    'MEMORYARENA_RELEASE_VERSION', 'MEMORYARENA_RELEASE_CACHE',
    'MEMORYARENA_TASK_MANIFEST', 'MEMORYARENA_SCOPE',
    'UNIGATE_CLIENT_KEY', 'UNIGATE_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  ]) delete env[name];
  return env;
}

describe('subset driver paper-context policy', () => {
  it('uses identical task-local/paper-shared context for every memory arm', () => {
    for (const arm of ['mcp', 'immersive-runtime', 'none-control', 'bm25-official-rag']) {
      const harness = createHarness();
      try {
        const { result, manifest } = runDriver(
          harness,
          ['--paper', 'paper-a', '--subtasks', '0,1,2'],
          { arm },
        );
        expect(result.status).toBe(0);
        const capture = JSON.parse(readFileSync(
          join(harness.output, `tasks-${'paper-a'}.json`), 'utf8',
        ));
        expect(capture.tasks.map((task) => task[2])).toEqual([
          'SHARED-A', 'SHARED-A', 'LOCAL-A-2',
        ]);
        expect(manifest).toMatchObject({
          status: 'completed',
          resultSetComplete: true,
          memoryArm: arm,
          subset: {
            context_policy: '0.3.9-paper-context-v1',
            context_counts: { task_local: 2, paper_shared: 1 },
          },
        });
        expect(manifest.papers[0].contextSources).toEqual([
          { subtask: 0, contextSource: 'task-local', backgroundIndex: 0 },
          { subtask: 1, contextSource: 'paper-shared', backgroundIndex: 0 },
          { subtask: 2, contextSource: 'task-local', backgroundIndex: 2 },
        ]);
      } finally {
        harness.cleanup();
      }
    }
  });

  it('fails closed when an empty task has no official shared background', () => {
    const dataset = syntheticDataset();
    dataset[0].backgrounds = ['', '', ''];
    const harness = createHarness(dataset);
    try {
      const methodOutput = join(harness.output, 'mebular');
      mkdirSync(join(methodOutput, 'unplanned-paper'), { recursive: true });
      writeFileSync(join(methodOutput, 'unplanned-paper', 'result.jsonl'), '{}\n');
      writeFileSync(join(methodOutput, 'all_results.json'), '{"stale":true}\n');
      writeFileSync(join(harness.root, 'subset-manifest.json'), JSON.stringify({
        status: 'completed', evalSummary: { stale: true },
      }));
      const { result, manifest } = runDriver(harness, [
        '--paper', 'paper-a', '--subtasks', '1',
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/no official non-empty shared background/);
      expect(manifest).toMatchObject({
        status: 'failed',
        resultSetComplete: false,
        evalSummary: null,
        evalSummaryPath: null,
      });
      expect(manifest.failure).toMatch(/no official non-empty shared background/);
      expect(existsSync(join(methodOutput, 'all_results.json'))).toBe(false);
      expect(existsSync(join(methodOutput, 'unplanned-paper', 'result.jsonl'))).toBe(false);
      expect(existsSync(join(harness.output, 'tasks-paper-a.json'))).toBe(false);
    } finally {
      harness.cleanup();
    }
  });
});

describe('subset driver all-or-nothing completion', () => {
  it('fails the whole run and skips eval when any planned paper errors', () => {
    const harness = createHarness();
    try {
      const { result, manifest } = runDriver(harness, [
        '--paper', 'paper-a', '--paper', 'paper-b', '--subtasks', '0',
      ], { behavior: { 'paper-b': { error: true } } });
      expect(result.status).toBe(2);
      expect(manifest).toMatchObject({
        status: 'failed',
        resultSetComplete: false,
        completedPapers: 1,
        evalSummary: null,
        evalSummaryPath: null,
      });
      expect(manifest.failure).toMatch(/incomplete subset; official eval not run/);
      expect(manifest.papers.map((paper) => paper.status)).toEqual(['completed', 'error']);
      expect(manifest.papers.map((paper) => paper.resultLines)).toEqual([1, 0]);
      expect(existsSync(join(harness.output, 'mebular', 'eval-called.json'))).toBe(false);
      expect(existsSync(join(harness.output, 'mebular', 'all_results.json'))).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it('marks a result-line mismatch partial and never exposes an eval summary', () => {
    const harness = createHarness();
    try {
      const { result, manifest } = runDriver(harness, [
        '--paper', 'paper-a', '--subtasks', '0,1',
      ], { behavior: { 'paper-a': { resultLines: 1 } } });
      expect(result.status).toBe(2);
      expect(manifest.status).toBe('failed');
      expect(manifest.resultSetComplete).toBe(false);
      expect(manifest.completedPapers).toBe(0);
      expect(manifest.papers[0]).toMatchObject({
        status: 'partial',
        resultLines: 1,
        subtask_count: 2,
      });
      expect(manifest.papers[0].error).toMatch(/expected 2, got 1/);
      expect(manifest.evalSummary).toBeNull();
      expect(existsSync(join(harness.output, 'mebular', 'eval-called.json'))).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it('treats a skipped paper as a failed run even when another paper completed', () => {
    const harness = createHarness();
    try {
      const { result, manifest } = runDriver(harness, [
        '--paper', 'paper-a', '--paper', 'paper-b', '--subtasks', '0',
      ], { behavior: { 'paper-b': { skipped: true } } });
      expect(result.status).toBe(2);
      expect(manifest.papers.map((paper) => paper.status)).toEqual(['completed', 'skipped']);
      expect(manifest.resultSetComplete).toBe(false);
      expect(existsSync(join(harness.output, 'mebular', 'eval-called.json'))).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it('fails the whole run on a per-paper timeout', () => {
    const harness = createHarness();
    try {
      const { result, manifest } = runDriver(harness, [
        '--paper', 'paper-a', '--paper', 'paper-b', '--subtasks', '0',
        '--timeout-seconds', '0.05',
      ], { behavior: { 'paper-b': { sleepSeconds: 1 } } });
      expect(result.status).toBe(2);
      expect(manifest.papers.map((paper) => paper.status)).toEqual(['completed', 'timeout']);
      expect(manifest.resultSetComplete).toBe(false);
      expect(existsSync(join(harness.output, 'mebular', 'eval-called.json'))).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  for (const behavior of ['error', 'missing', 'malformed']) {
    it(`fails closed when official eval ${behavior === 'error' ? 'throws' : behavior === 'missing' ? 'writes no summary' : 'writes malformed JSON'}`, () => {
      const harness = createHarness();
      try {
        const { result, manifest } = runDriver(harness, [
          '--paper', 'paper-a', '--subtasks', '0',
        ], { evalBehavior: behavior });
        expect(result.status).toBe(3);
        expect(manifest).toMatchObject({
          status: 'failed',
          resultSetComplete: false,
          evalSummary: null,
          evalSummaryPath: null,
        });
        expect(existsSync(join(harness.output, 'mebular', 'all_results.json'))).toBe(false);
      } finally {
        harness.cleanup();
      }
    });
  }
});

describe('direct Python output isolation', () => {
  it('removes stale planned and unplanned results before official eval scans the method directory', () => {
    const harness = createHarness();
    try {
      const methodOutput = join(harness.output, 'mebular');
      mkdirSync(join(methodOutput, 'paper-a'), { recursive: true });
      mkdirSync(join(methodOutput, 'unplanned-excluded-paper'), { recursive: true });
      writeFileSync(join(methodOutput, 'paper-a', 'result.jsonl'), '{"stale":true}\n');
      writeFileSync(join(methodOutput, 'unplanned-excluded-paper', 'result.jsonl'), '{"stale":true}\n');
      writeFileSync(join(methodOutput, 'all_results.json'), '{"stale":true}\n');
      const { result, manifest } = runDriver(harness, [
        '--paper', 'paper-a', '--subtasks', '0',
      ]);
      expect(result.status).toBe(0);
      expect(manifest.evalSummary).toEqual({
        synthetic_eval_only: true,
        overall_average_passrate: 0.123,
      });
      const evalMarker = JSON.parse(readFileSync(
        join(methodOutput, 'eval-called.json'), 'utf8',
      ));
      expect(evalMarker.scannedResults).toEqual([join('paper-a', 'result.jsonl')]);
      expect(existsSync(join(
        methodOutput, 'unplanned-excluded-paper', 'result.jsonl',
      ))).toBe(false);
    } finally {
      harness.cleanup();
    }
  });
});

describe('full-valid direct Python release and manifest guards', () => {
  it('requires explicit 0.3.9 and rejects the former 0.3.8 default before running tasks', () => {
    for (const args of [
      [],
      ['--release-version', '0.3.8'],
    ]) {
      const harness = createHarness();
      try {
        const methodOutput = join(harness.output, 'mebular');
        mkdirSync(methodOutput, { recursive: true });
        writeFileSync(join(methodOutput, 'all_results.json'), '{"stale":true}\n');
        writeFileSync(join(harness.root, 'subset-manifest.json'), JSON.stringify({
          status: 'completed', evalSummary: { stale: true },
        }));
        const { result, manifest } = runDriver(harness, [
          '--task-manifest', fullValidManifest,
          ...args,
        ]);
        expect(result.status).toBe(2);
        expect(result.stderr).toMatch(args.length === 0
          ? /explicit --release-version 0\.3\.9/
          : /release pin mismatch: expected 0\.3\.9, got 0\.3\.8/);
        expect(manifest).toMatchObject({
          status: 'failed', resultSetComplete: false, evalSummary: null,
        });
        expect(existsSync(join(methodOutput, 'all_results.json'))).toBe(false);
        expect(existsSync(join(harness.output, 'tasks-paper-a.json'))).toBe(false);
      } finally {
        harness.cleanup();
      }
    }
  });

  it('validates answer/score fields and committed audit counts before planning', () => {
    const original = JSON.parse(readFileSync(fullValidManifest, 'utf8'));
    for (const mutate of [
      (manifest) => { manifest.primary_valid[0].answers = ['forbidden']; },
      (manifest) => { manifest.counts.primary_valid = 70; },
      (manifest) => { manifest.primary_valid[0].paper_name = '2507.7811'; },
      (manifest) => { manifest.primary_valid[0].contextSource = 'task-local'; },
    ]) {
      const harness = createHarness();
      try {
        const manifest = structuredClone(original);
        mutate(manifest);
        const path = join(harness.root, 'tampered-manifest.json');
        writeFileSync(path, JSON.stringify(manifest));
        const { result } = runDriver(harness, [
          '--task-manifest', path,
          '--plan-only',
        ]);
        expect(result.status).toBe(2);
        expect(result.stderr).toMatch(/task manifest validation failed/);
        expect(existsSync(join(harness.output, 'tasks-paper-a.json'))).toBe(false);
      } finally {
        harness.cleanup();
      }
    }
  });
});

describe('subset-eval Node CLI validation and forwarding', () => {
  it('parses explicit task/subtask selectors and forwards them to Python', () => {
    const taskSelectors = validateTaskSelectors(['paper-a:2,paper-b:1', 'paper-a:0']);
    const subtaskIndices = parseSubtaskIndices('3, 1,0');
    expect(subtaskIndices).toEqual([3, 1, 0]);
    const args = [];
    appendTaskSelectionArgs(args, { taskSelectors });
    expect(args).toEqual([
      '--task', 'paper-a:2,paper-b:1', '--task', 'paper-a:0',
    ]);
    expect(appendTaskSelectionArgs([], { subtaskIndices })).toEqual([
      '--subtasks', '3,1,0',
    ]);
    expect(() => validateTaskSelectors(['paper-a'])).toThrow(/paper:subtask/);
    expect(() => validateTaskSelectors(['paper-a:-1'])).toThrow(/non-negative integer/);
    expect(() => parseSubtaskIndices('0,,2')).toThrow(/at least one/);
  });

  it('rejects unknown flags, missing values and duplicate singleton flags', () => {
    expect(() => validateSubsetEvalArgs(['--unknown-flag', 'x'])).toThrow(/Unknown CLI flag/);
    expect(() => validateSubsetEvalArgs(['--model'])).toThrow(/Missing value/);
    expect(() => validateSubsetEvalArgs(['--model', 'a', '--model', 'b'])).toThrow(/Duplicate/);
    expect(validateSubsetEvalArgs([
      '--task', 'paper-a:1', '--task=paper-a:2', '--paper', 'paper-a', '--plan-only',
    ])).toBe(true);
  });

  it('withholds Node eval evidence unless every planned result is complete', () => {
    const manifest = {
      status: 'completed',
      resultSetComplete: true,
      evalSummary: { stale_or_partial: true },
      subset: { papers: [
        { paper_name: 'paper-a', subtask_indices: [0, 1] },
        { paper_name: 'paper-b', subtask_indices: [0] },
      ] },
      papers: [
        { status: 'completed', subtask_indices: [0, 1], resultLines: 2 },
        { status: 'completed', subtask_indices: [0], resultLines: 1 },
      ],
    };
    expect(evaluateSubsetCompletion(0, manifest).complete).toBe(true);
    expect(evaluateSubsetCompletion(null, manifest).complete).toBe(false);
    for (const mutate of [
      (value) => { value.papers[0].resultLines = 1; },
      (value) => { value.papers[1].status = 'timeout'; },
      (value) => { value.papers.pop(); },
      (value) => { value.resultSetComplete = false; },
      (value) => { value.status = 'failed'; },
    ]) {
      const candidate = structuredClone(manifest);
      mutate(candidate);
      expect(evaluateSubsetCompletion(0, candidate).complete).toBe(false);
    }
  });

  it('fails closed on unknown flags and missing/incorrect real-run release pins', () => {
    const cases = [
      {
        args: ['--plan-only', '--task-manifest', fullValidManifest, '--unknown-flag'],
        expected: /Unknown CLI flag: --unknown-flag/,
      },
      {
        args: ['--task-manifest', fullValidManifest],
        expected: /explicit --release-version 0\.3\.9/,
      },
      {
        args: ['--task-manifest', fullValidManifest, '--release-version', '0.3.8'],
        expected: /release pin mismatch: expected 0\.3\.9, got 0\.3\.8/,
      },
    ];
    for (const entry of cases) {
      const result = spawnSync(process.execPath, [subsetEval, ...entry.args], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: cleanNodeEnv(),
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(entry.expected);
      expect(result.stdout).not.toMatch(/MemoryArena internal subset evaluation/);
    }
  });
});
