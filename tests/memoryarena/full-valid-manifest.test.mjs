// Pre-registered full-valid MemoryArena Phys manifest: schema, dataset pin,
// arbitrary subtask selection, exclusions, and answer-free selection.

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FULL_VALID_CONTEXT_POLICY_VERSION,
  FULL_VALID_MANIFEST_PATH,
  FULL_VALID_MANIFEST_SCHEMA,
  FULL_VALID_RELEASE_VERSION,
  FULL_VALID_RULE_VERSION,
  manifestToPlan,
  taskSelectorsFromManifest,
  validateFullValidManifest,
} from '../../bench/memoryarena/src/task-manifest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const officialDir = join(repoRoot, 'bench', 'memoryarena', 'official');
const auditPath = join(repoRoot, 'docs', 'quality', '0.3.8.1-memoryarena', 'audit.json');
const manifestPath = join(repoRoot, FULL_VALID_MANIFEST_PATH);
const subsetEval = join(repoRoot, 'bench', 'memoryarena', 'scripts', 'subset-eval.mjs');

function defaultPapers() {
  return [0, 1, 2, 3, 4].map((index) => ({
    index,
    paper_name: `paper-${index}`,
    subtask_count: 4,
  }));
}

function planWith({
  papers = defaultPapers(),
  maxPapers = 1,
  maxSubtasks = 0,
  selectors = [],
  subtaskIndices = null,
  taskSelectors = null,
} = {}) {
  const script = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'from subset_plan import plan_subset',
    'spec = json.loads(sys.argv[2])',
    'print(json.dumps(plan_subset(',
    '  spec["papers"],',
    '  max_papers=spec["max_papers"],',
    '  max_subtasks=spec["max_subtasks"],',
    '  selectors=spec["selectors"],',
    '  subtask_indices=spec.get("subtask_indices"),',
    '  task_selectors=spec.get("task_selectors"),',
    ')))',
  ].join('\n');
  const result = spawnSync('python3', [
    '-c',
    script,
    officialDir,
    JSON.stringify({
      papers,
      max_papers: maxPapers,
      max_subtasks: maxSubtasks,
      selectors,
      subtask_indices: subtaskIndices,
      task_selectors: taskSelectors,
    }),
  ], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout.trim());
}

function loadManifest() {
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

function loadAudit() {
  const auditBytes = readFileSync(auditPath);
  return {
    audit: JSON.parse(auditBytes.toString('utf8')),
    auditSha256: createHash('sha256').update(auditBytes).digest('hex'),
  };
}

function keyOf(entry) {
  return `${entry.paper_index}:${entry.subtask}`;
}

describe('MemoryArena arbitrary subtask planning', () => {
  it('accepts explicit non-prefix subtask indices', () => {
    const planned = planWith({
      selectors: ['paper-3'],
      subtaskIndices: [3, 1],
    });
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({
      index: 3,
      paper_name: 'paper-3',
      subtask_count: 4,
      subtask_indices: [3, 1],
    });
  });

  it('accepts per-paper exact subtask mappings', () => {
    const planned = planWith({
      selectors: ['paper-0', 'paper-2'],
      subtaskIndices: { 0: [3], 'paper-2': [0, 2] },
    });
    expect(planned.map((entry) => entry.subtask_indices)).toEqual([[3], [0, 2]]);
  });

  it('accepts paper:subtask selectors across papers', () => {
    const planned = planWith({
      taskSelectors: ['paper-3:2', 'paper-0:3', 'paper-3:0'],
    });
    expect(planned).toEqual([
      { index: 3, paper_name: 'paper-3', subtask_count: 4, subtask_indices: [2, 0] },
      { index: 0, paper_name: 'paper-0', subtask_count: 4, subtask_indices: [3] },
    ]);
  });

  it('preserves the legacy prefix behavior when no explicit indices are given', () => {
    const planned = planWith({ maxPapers: 2, maxSubtasks: 2 });
    expect(planned.map((entry) => entry.subtask_indices)).toEqual([[0, 1], [0, 1]]);
    const all = planWith({ maxPapers: 1, maxSubtasks: 0 });
    expect(all[0].subtask_indices).toEqual([0, 1, 2, 3]);
  });

  it('rejects out-of-range or ambiguous explicit selection', () => {
    expect(() => planWith({ selectors: ['paper-0'], subtaskIndices: [4] }))
      .toThrow(/out of range/);
    expect(() => planWith({ taskSelectors: ['paper-0:9'] }))
      .toThrow(/out of range/);
    expect(() => planWith({ selectors: ['paper-0'], subtaskIndices: [] }))
      .toThrow(/empty/);
    expect(() => planWith({ taskSelectors: ['paper-0'] }))
      .toThrow(/paper:subtask/);
  });
});

describe('MemoryArena full-valid manifest', () => {
  it('pins the dataset, rule version and audit hash', () => {
    const { audit, auditSha256 } = loadAudit();
    const manifest = loadManifest();

    expect(manifest.schema).toBe(FULL_VALID_MANIFEST_SCHEMA);
    expect(manifest.rule_version).toBe(FULL_VALID_RULE_VERSION);
    expect(manifest.rule.fixed_before_run).toBe(true);
    expect(manifest.context_policy).toMatchObject({
      version: FULL_VALID_CONTEXT_POLICY_VERSION,
      missing_shared_background: 'fail-closed',
      applies_to: ['mcp', 'immersive-runtime', 'none-control', 'bm25-official-rag'],
    });
    expect(manifest.release_target).toMatchObject({
      version: FULL_VALID_RELEASE_VERSION,
      required_for_real_run: true,
      publication_required: true,
    });
    expect(manifest.rule.primary).not.toMatch(/self-contained/);
    expect(manifest.dataset).toMatchObject({
      name: 'ZexueHe/memoryarena',
      config: 'formal_reasoning_phys',
      split: 'test',
      revision: 'da1a37c8b19280e18627ca01cf368195a5e1d92e',
      sha256: '580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6',
    });
    expect(manifest.dataset).toEqual(expect.objectContaining({
      name: audit.dataset.name,
      config: audit.dataset.config,
      split: audit.dataset.split,
      revision: audit.dataset.revision,
      sha256: audit.dataset.sha256,
    }));
    expect(manifest.audit.sha256).toBe(auditSha256);
    expect(manifest.audit.path).toBe('docs/quality/0.3.8.1-memoryarena/audit.json');
  });

  it('records exact full-set counts and matches the audit projection', () => {
    const { audit, auditSha256 } = loadAudit();
    const manifest = loadManifest();
    const validated = validateFullValidManifest(manifest, audit, { auditSha256 });

    expect(validated.counts).toEqual({
      papers: 20,
      tasks: 86,
      primary_valid: 71,
      valid_shared_context: 9,
      invalid_or_excluded: 6,
    });
    expect(validated.contextCounts).toEqual({ task_local: 18, paper_shared: 53 });
    expect(manifest.context_counts).toEqual({ task_local: 18, paper_shared: 53 });
    expect(manifest.primary_valid).toHaveLength(71);
    expect(manifest.primary_valid.filter((entry) => entry.contextSource === 'task-local')).toHaveLength(18);
    expect(manifest.primary_valid.filter((entry) => entry.contextSource === 'paper-shared')).toHaveLength(53);
    expect(manifest.primary_valid.every((entry) => Number.isInteger(entry.backgroundIndex))).toBe(true);
    expect(manifest.valid_shared_context).toHaveLength(9);
    expect(manifest.invalid_or_excluded).toHaveLength(6);
    expect(manifestToPlan(manifest).reduce((sum, entry) => sum + entry.subtask_indices.length, 0)).toBe(71);
  });

  it('excludes every invalid task, including 0000.0001 subtask 0', () => {
    const manifest = loadManifest();
    const primary = new Set(manifest.primary_valid.map(keyOf));
    const invalid = new Set(manifest.invalid_or_excluded.map(keyOf));

    expect(invalid.has('0:0')).toBe(true);
    expect(invalid.has('5:2')).toBe(true);
    expect(invalid.has('12:2')).toBe(true);
    for (const key of invalid) expect(primary.has(key)).toBe(false);
    expect(primary.has('0:1')).toBe(true);
    expect(primary.has('0:2')).toBe(true);
  });

  it('keeps valid_shared_context in a separate list and never promotes it', () => {
    const manifest = loadManifest();
    const primary = new Set(manifest.primary_valid.map(keyOf));
    const shared = manifest.valid_shared_context.map(keyOf);

    expect(shared).toHaveLength(9);
    expect(shared).toEqual(expect.arrayContaining([
      '4:1', '4:2', '4:3', '9:1', '9:3', '12:1', '12:3', '17:1', '18:2',
    ]));
    for (const key of shared) expect(primary.has(key)).toBe(false);

    const plan = manifestToPlan(manifest);
    const byName = new Map(plan.map((entry) => [entry.paper_name, entry.subtask_indices]));
    expect(byName.get('2111.01267')).toEqual([0]);
    expect(byName.get('2505.18074')).toEqual([0, 2]);
    expect(byName.get('0011047')).toEqual([0]);
    // 2004.01171 has only shared and invalid tasks, so it is not in the plan.
    expect(byName.has('2004.01171')).toBe(false);
  });

  it('pre-registers per-task and per-paper context provenance for all 71 tasks', () => {
    const plan = manifestToPlan(loadManifest());
    expect(plan).toHaveLength(19);
    expect(plan.every((paper) => paper.contextPolicy === FULL_VALID_CONTEXT_POLICY_VERSION)).toBe(true);
    expect(plan.every((paper) => paper.sharedBackgroundIndex === 0)).toBe(true);
    expect(plan.reduce((sum, paper) => sum + paper.contextSources.length, 0)).toBe(71);
    expect(plan[0].contextSources).toEqual([
      { subtask: 1, contextSource: 'paper-shared', backgroundIndex: 0 },
      { subtask: 2, contextSource: 'paper-shared', backgroundIndex: 0 },
    ]);
    const local = plan.flatMap((paper) => paper.contextSources)
      .filter((source) => source.contextSource === 'task-local');
    expect(local).toHaveLength(18);
    expect(local.every((source) => source.backgroundIndex === source.subtask)).toBe(true);
  });

  it('contains no answer or expected-score fields in the selection', () => {
    const manifest = loadManifest();
    const forbidden = new Set([
      'answer', 'answers', 'expectedscore', 'expectedscores', 'score', 'scores',
      'gold', 'referenceanswer', 'referencesolution', 'solution',
    ]);
    const found = [];
    const walk = (value, path) => {
      if (Array.isArray(value)) {
        value.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      } else if (value !== null && typeof value === 'object') {
        for (const [key, entry] of Object.entries(value)) {
          if (forbidden.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''))) {
            found.push(`${path}.${key}`);
          }
          walk(entry, `${path}.${key}`);
        }
      }
    };
    walk(manifest, '$');
    expect(found).toEqual([]);
    expect(taskSelectorsFromManifest(manifest)).toHaveLength(71);
    expect(taskSelectorsFromManifest(manifest)).toContain('0000.0001:1');
    expect(taskSelectorsFromManifest(manifest)).not.toContain('0000.0001:0');
  });

  it('fails closed on shared promotion, invalid leakage, dataset drift or answer fields', () => {
    const { audit, auditSha256 } = loadAudit();
    const manifest = loadManifest();

    const promoted = structuredClone(manifest);
    promoted.primary_valid.push(structuredClone(promoted.valid_shared_context[0]));
    expect(() => validateFullValidManifest(promoted, audit, { auditSha256 }))
      .toThrow(/does not match the audit projection|leaked/);

    const leaked = structuredClone(manifest);
    leaked.primary_valid.push(structuredClone(leaked.invalid_or_excluded[0]));
    expect(() => validateFullValidManifest(leaked, audit, { auditSha256 }))
      .toThrow(/does not match the audit projection|leaked/);

    const drifted = structuredClone(manifest);
    drifted.dataset.sha256 = '0'.repeat(64);
    expect(() => validateFullValidManifest(drifted, audit, { auditSha256 }))
      .toThrow(/dataset\.sha256 must match the audit/);

    const renamed = structuredClone(manifest);
    renamed.primary_valid[0].paper_name = '2507.7811';
    expect(() => validateFullValidManifest(renamed, audit, { auditSha256 }))
      .toThrow(/paper_name values do not match/);

    const duplicated = structuredClone(manifest);
    duplicated.primary_valid[1] = structuredClone(duplicated.primary_valid[0]);
    expect(() => validateFullValidManifest(duplicated, audit, { auditSha256 }))
      .toThrow(/duplicate|does not match the audit projection/);

    const contextTampered = structuredClone(manifest);
    contextTampered.primary_valid[0].backgroundIndex = 99;
    expect(() => validateFullValidManifest(contextTampered, audit, { auditSha256 }))
      .toThrow(/context policy/);

    const wrongRelease = structuredClone(manifest);
    wrongRelease.release_target.version = '0.3.8';
    expect(() => validateFullValidManifest(wrongRelease, audit, { auditSha256 }))
      .toThrow(/release_target.version must be 0\.3\.9/);

    const withAnswers = structuredClone(manifest);
    withAnswers.primary_valid[0].answers = ['ANSWER-SENTINEL'];
    expect(() => validateFullValidManifest(withAnswers, audit, { auditSha256 }))
      .toThrow(/forbidden answer\/score keys/);
  });

  it('rejects frozen-count drift even when it originates in the supplied audit', () => {
    const { audit, auditSha256 } = loadAudit();
    const manifest = loadManifest();
    const drifted = structuredClone(audit);
    drifted.papers.find((paper) => paper.paper_name === '2507.7811')
      .tasks[0].classification = 'valid_shared_context';
    expect(() => validateFullValidManifest(manifest, drifted, { auditSha256 }))
      .toThrow(/committed audit counts must remain/);
  });

  it('is reproducible from the committed audit and the Python validator agrees', () => {
    const directory = mkdtempSync(join(tmpdir(), 'memoryarena-manifest-'));
    try {
      const generatedPath = join(directory, 'full-valid-manifest.json');
      const build = spawnSync('python3', [
        join(officialDir, 'full_valid_manifest.py'),
        '--audit', auditPath,
        '--out', generatedPath,
        '--expected-audit-sha256', 'fa0d4ff37b6b18972a44c5095ce1fc8b4d12d092797343ec26f7531799e5b58f',
      ], { encoding: 'utf8' });
      expect(build.status).toBe(0);
      expect(readFileSync(generatedPath, 'utf8')).toBe(readFileSync(manifestPath, 'utf8'));

      const validate = spawnSync('python3', [
        join(officialDir, 'full_valid_manifest.py'),
        '--validate',
        '--manifest', manifestPath,
        '--audit', auditPath,
      ], { encoding: 'utf8' });
      expect(validate.status).toBe(0);
      expect(JSON.parse(validate.stdout).counts).toMatchObject({
        primary_valid: 71,
        valid_shared_context: 9,
        invalid_or_excluded: 6,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('MemoryArena plan-only CLI', () => {
  function cleanPlanEnv() {
    const env = { ...process.env };
    for (const name of [
      'MEMORYARENA_AGENT_BASE_URL', 'MEMORYARENA_AGENT_MODEL',
      'MEMORYARENA_JUDGE_BASE_URL', 'MEMORYARENA_JUDGE_MODEL',
      'MEMORYARENA_AGENT_API_KEY', 'MEMORYARENA_JUDGE_API_KEY',
      'MEMORYARENA_MEMORY_ARM', 'MEMORYARENA_CANDIDATE_MODE',
      'MEMORYARENA_RELEASE_VERSION', 'MEMORYARENA_RELEASE_CACHE',
      'MEMORYARENA_TASK_MANIFEST', 'MEMORYARENA_SCOPE',
      'UNIGATE_CLIENT_KEY', 'UNIGATE_BASE_URL', 'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
    ]) delete env[name];
    return env;
  }

  function planOnly(manifest = manifestPath, extraArgs = []) {
    return spawnSync('node', [
      subsetEval,
      '--plan-only',
      '--task-manifest', manifest,
      ...extraArgs,
    ], { encoding: 'utf8', cwd: repoRoot, env: cleanPlanEnv() });
  }

  it('validates the plan without credentials, judge, official repo or score', () => {
    const result = planOnly();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({
      status: 'ok',
      mode: 'plan-only',
      scope: 'internal',
      official: false,
      counts: {
        papers: 20,
        tasks: 86,
        primary_valid: 71,
        valid_shared_context: 9,
        invalid_or_excluded: 6,
      },
      contextCounts: { task_local: 18, paper_shared: 53 },
      requiredReleaseVersion: '0.3.9',
      papers: 19,
    });
    expect(Object.keys(output)).toEqual([
      'status', 'mode', 'scope', 'official', 'taskManifest', 'manifestSha256',
      'audit', 'auditSha256', 'counts', 'contextPolicy', 'contextCounts',
      'requiredReleaseVersion', 'papers', 'plan', 'checks',
    ]);
    expect(output.checks.every((entry) => entry.ok)).toBe(true);
    expect(output.plan.reduce((sum, entry) => sum + entry.subtask_indices.length, 0)).toBe(71);
    expect(output.plan.reduce((sum, entry) => sum + entry.contextSources.length, 0)).toBe(71);
    expect(output.plan.flatMap((entry) => entry.contextSources)
      .filter((source) => source.contextSource === 'paper-shared')).toHaveLength(53);
    expect(output.plan.find((entry) => entry.paper_name === '0000.0001').subtask_count).toBe(3);
    expect(output.plan.find((entry) => entry.paper_name === '0000.0001').subtask_indices)
      .toEqual([1, 2]);
    expect(output.plan.find((entry) => entry.paper_name === '2111.01267').subtask_indices)
      .toEqual([0]);
    expect(output.plan.some((entry) => entry.paper_name === '2004.01171')).toBe(false);
    expect(output.plan.some((entry) => entry.subtask_indices.includes(0) && entry.paper_name === '0000.0001'))
      .toBe(false);
  });

  it('keeps baseline plan-only labels and evidence credential-free and score-free', () => {
    const cases = [
      { flag: '--baseline', arm: 'none-control', memorySystem: 'none', semantics: 'bare-agent-no-memory' },
      { flag: '--memory-arm', arm: 'bm25-official-rag', memorySystem: 'bm25', semantics: 'official-rag-bm25-internal-control' },
    ];
    for (const entry of cases) {
      const result = planOnly(manifestPath, [entry.flag, entry.arm]);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({
        status: 'ok',
        mode: 'plan-only',
        scope: 'internal',
        official: false,
        memoryArm: entry.arm,
        memorySystem: entry.memorySystem,
        baseline: {
          scope: 'internal',
          official: false,
          arm: entry.arm,
          semantics: entry.semantics,
          credentialsIncluded: false,
          taskManifest: { selected: true, primaryTaskCount: 71 },
        },
      });
      expect(output.baseline.implementation.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(output.baseline.taskManifest.sha256).toBe(output.manifestSha256);
      expect(output.plan.reduce((sum, paper) => sum + paper.subtask_indices.length, 0)).toBe(71);
      expect(output.evalSummary).toBeUndefined();
    }
  });

  it('fails closed when a matching audit/manifest pair drifts from the frozen counts', () => {
    const directory = mkdtempSync(join(tmpdir(), 'memoryarena-plan-drift-'));
    try {
      const copiedScript = join(
        directory, 'bench', 'memoryarena', 'scripts', 'subset-eval.mjs',
      );
      mkdirSync(dirname(copiedScript), { recursive: true });
      cpSync(subsetEval, copiedScript);
      cpSync(
        join(repoRoot, 'bench', 'memoryarena', 'src'),
        join(directory, 'bench', 'memoryarena', 'src'),
        { recursive: true },
      );
      const driftedAudit = loadAudit().audit;
      driftedAudit.papers.find((paper) => paper.paper_name === '2507.7811')
        .tasks[0].classification = 'valid_shared_context';
      const driftedAuditPath = join(
        directory, 'docs', 'quality', '0.3.8.1-memoryarena', 'audit.json',
      );
      mkdirSync(dirname(driftedAuditPath), { recursive: true });
      writeFileSync(driftedAuditPath, `${JSON.stringify(driftedAudit, null, 2)}\n`);
      const driftedManifestPath = join(directory, 'drifted-manifest.json');
      const build = spawnSync('python3', [
        join(officialDir, 'full_valid_manifest.py'),
        '--audit', driftedAuditPath,
        '--out', driftedManifestPath,
      ], { encoding: 'utf8' });
      expect(build.status).toBe(0);
      const result = spawnSync(process.execPath, [
        copiedScript,
        '--plan-only',
        '--task-manifest', driftedManifestPath,
      ], { encoding: 'utf8', cwd: repoRoot, env: cleanPlanEnv() });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/committed audit counts must remain|hard invariants failed/);
      expect(result.stdout).not.toMatch(/"status": "ok"/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a tampered manifest without running a score', () => {
    const directory = mkdtempSync(join(tmpdir(), 'memoryarena-manifest-'));
    try {
      const tampered = loadManifest();
      tampered.primary_valid[0].expected_score = 1;
      const tamperedPath = join(directory, 'full-valid-manifest.json');
      writeFileSync(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`);
      const result = planOnly(tamperedPath);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/forbidden answer\/score keys/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
