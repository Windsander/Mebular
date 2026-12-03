// Read-only MemoryArena Phys validity audit: reference resolution, empty
// background handling, and the frozen minimal-set rule.

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const script = join(repoRoot, 'bench', 'memoryarena', 'official', 'valid_audit.py');

function task({ background = '', question = '' } = {}) {
  return { background, question };
}

function paper(name, tasks) {
  return {
    paper_name: name,
    questions: tasks.map((entry) => entry.question),
    backgrounds: tasks.map((entry) => entry.background),
    // Answers must never influence the audit; fill them with a sentinel.
    answers: tasks.map(() => 'ANSWER-SENTINEL-DO-NOT-USE'),
  };
}

function writeDataset(directory, papers) {
  const dataPath = join(directory, 'data.jsonl');
  writeFileSync(dataPath, `${papers.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return dataPath;
}

function runAudit(directory, papers) {
  const dataPath = writeDataset(directory, papers);
  const auditPath = join(directory, 'audit.json');
  const manifestPath = join(directory, 'minimal-manifest.json');
  const result = spawnSync('python3', [
    script,
    '--data', dataPath,
    '--out-audit', auditPath,
    '--out-manifest', manifestPath,
    '--dataset-revision', 'test-revision',
    '--dataset-split', 'test',
  ], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  const auditBytes = readFileSync(auditPath);
  return {
    audit: JSON.parse(auditBytes.toString('utf8')),
    auditBytes,
    manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
  };
}

function withTemp(fn) {
  const directory = mkdtempSync(join(tmpdir(), 'memoryarena-valid-audit-'));
  try {
    return fn(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const VALID_PAPER = paper('paper-valid', [
  task({
    background: '\\begin{equation} a=b \\label{eq:a}\\end{equation} \\begin{equation} c=d \\label{eq:b}\\end{equation}',
    question: 'Use \\eqref{eq:a} and \\eqref{eq:a} with \\eqref{eq:b}.',
  }),
  task(), // empty background, no references: dataset design, still valid
  task(), // empty background, no references
  task({ question: 'An extra subtask outside the pre-registered prefix.' }),
]);

const SHARED_PAPER = paper('paper-shared', [
  task({
    background: '\\label{eq:shared} x=y',
    question: 'What is x? \\label{eq:question}',
  }),
  task({ question: 'Use \\eqref{eq:shared}.' }), // shared paper background only
  task({ question: 'Use \\eqref{eq:question}.' }), // defined in another question
]);

describe('MemoryArena Phys validity audit', () => {
  it('parses refs/labels, handles empty backgrounds, and classifies shared context', () =>
    withTemp((directory) => {
      const { audit } = runAudit(directory, [VALID_PAPER, SHARED_PAPER]);
      const valid = audit.papers[0];
      const shared = audit.papers[1];

      expect(valid.tasks[0]).toMatchObject({
        refs: ['eq:a', 'eq:b'],
        labels: ['eq:a', 'eq:b'],
        missing_refs: [],
        background_empty: false,
        classification: 'valid',
      });
      // Empty background is recorded but is not an automatic failure.
      expect(valid.tasks[1]).toMatchObject({
        refs: [],
        missing_refs: [],
        background_empty: true,
        classification: 'valid',
      });
      expect(valid.empty_background_subtasks).toEqual([1, 2, 3]);

      // Present in the paper's shared background.
      expect(shared.tasks[1]).toMatchObject({
        refs: ['eq:shared'],
        missing_refs: ['eq:shared'],
        missing_refs_paper_backgrounds: [],
        classification: 'valid_shared_context',
      });
      // Defined only in another subtask's question, not in any background.
      expect(shared.tasks[2]).toMatchObject({
        refs: ['eq:question'],
        missing_refs: ['eq:question'],
        missing_refs_paper_backgrounds: ['eq:question'],
        classification: 'valid_shared_context',
      });
      expect(audit.summary).toMatchObject({
        paper_count: 2,
        task_count: 7,
        background_empty_tasks: 5,
      });
    }));

  it('marks a reference that no label in the paper defines as invalid', () =>
    withTemp((directory) => {
      const broken = paper('paper-broken', [
        task({ question: 'Derive from \\eqref{eq:norm}.' }),
        task(),
        task(),
      ]);
      const { audit } = runAudit(directory, [broken]);

      expect(audit.papers[0].tasks[0]).toMatchObject({
        refs: ['eq:norm'],
        missing_refs: ['eq:norm'],
        missing_refs_paper_text: ['eq:norm'],
        classification: 'invalid',
      });
      expect(audit.summary).toMatchObject({
        invalid_tasks: 1,
        valid_tasks: 2,
      });
      expect(audit.summary.invalid_task_list).toEqual([
        {
          paper_index: 0,
          paper_name: 'paper-broken',
          subtask: 0,
          missing_refs: ['eq:norm'],
        },
      ]);
      expect(audit.summary.labels_missing_across_all_backgrounds).toEqual([
        { label: 'eq:norm', papers: ['paper-broken'] },
      ]);
    }));

  it('selects the first eligible paper and freezes the first three subtasks', () =>
    withTemp((directory) => {
      const short = paper('paper-short', [task(), task()]);
      const broken = paper('paper-broken', [
        task({ question: '\\eqref{eq:missing}' }),
        task(),
        task(),
      ]);
      const { audit, auditBytes, manifest } = runAudit(directory, [
        short,
        broken,
        VALID_PAPER,
        SHARED_PAPER,
      ]);

      expect(manifest).toMatchObject({
        status: 'selected',
        blocked: false,
        dataset: { revision: 'test-revision', paper_count: 4 },
        rule_version: '0.3.8.1-wp4-v1',
      });
      expect(manifest.selection).toMatchObject({
        paper_index: 2,
        paper_name: 'paper-valid',
        subtask_ids: [0, 1, 2],
      });
      expect(manifest.audit.sha256).toBe(createHash('sha256').update(auditBytes).digest('hex'));
      expect(manifest.known_invalid).toEqual([
        expect.objectContaining({
          paper_name: 'paper-broken',
          missing_refs: ['eq:missing'],
          must_not_be_used_as_success_set: true,
        }),
      ]);
      // The short paper is skipped before its task classifications matter.
      expect(manifest.considered.map((entry) => entry.paper_name)).toEqual([
        'paper-short',
        'paper-broken',
        'paper-valid',
      ]);
      expect(audit.summary.paper_count).toBe(4);
    }));

  it('reports blocked instead of forcing a minimal set', () =>
    withTemp((directory) => {
      const short = paper('paper-short', [task(), task()]);
      const broken = paper('paper-broken', [
        task({ question: '\\eqref{eq:missing}' }),
        task(),
        task(),
      ]);
      const { manifest } = runAudit(directory, [short, broken]);

      expect(manifest).toMatchObject({ status: 'blocked', blocked: true, selection: null });
      expect(manifest.considered).toHaveLength(2);
      expect(manifest.considered.every((entry) => entry.eligible === false)).toBe(true);
    }));

  it('is deterministic for the same input', () =>
    withTemp((directory) => {
      const first = runAudit(directory, [VALID_PAPER]);
      const second = runAudit(directory, [VALID_PAPER]);
      expect(second.auditBytes.equals(first.auditBytes)).toBe(true);
      expect(second.manifest.audit.sha256).toBe(first.manifest.audit.sha256);
    }));

  it('keeps the committed 0.3.8.1 artifacts internally consistent', () => {
    const qualityDir = join(repoRoot, 'docs', 'quality', '0.3.8.1-memoryarena');
    const auditBytes = readFileSync(join(qualityDir, 'audit.json'));
    const audit = JSON.parse(auditBytes.toString('utf8'));
    const manifest = JSON.parse(readFileSync(join(qualityDir, 'minimal-manifest.json'), 'utf8'));

    expect(manifest.dataset).toMatchObject({
      name: 'ZexueHe/memoryarena',
      config: 'formal_reasoning_phys',
      split: 'test',
      revision: 'da1a37c8b19280e18627ca01cf368195a5e1d92e',
      sha256: '580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6',
    });
    expect(manifest.audit.sha256).toBe(createHash('sha256').update(auditBytes).digest('hex'));
    expect(manifest.selection).toMatchObject({
      paper_name: '2507.7811',
      subtask_ids: [0, 1, 2],
    });
    expect(audit.summary).toMatchObject({
      paper_count: 20,
      task_count: 86,
      valid_tasks: 71,
      valid_shared_context_tasks: 9,
      invalid_tasks: 6,
      background_empty_tasks: 66,
    });
    const zero = audit.papers.find((entry) => entry.paper_name === '0000.0001');
    expect(zero.tasks[0]).toMatchObject({
      subtask: 0,
      classification: 'invalid',
      missing_refs: ['eq:norm'],
      missing_refs_paper_text: ['eq:norm'],
    });
    expect(manifest.known_invalid).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          paper_name: '0000.0001',
          missing_refs: ['eq:norm'],
          must_not_be_used_as_success_set: true,
        }),
      ]),
    );
  });
});
