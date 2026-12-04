// Advisor-fixed internal baseline controls: no-op semantics, official BM25
// construction, distinct labels, and credential-free source evidence.

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BASELINE_SERVER_ENTRY,
  OFFICIAL_MEMORYARENA,
  baselineArmEvidence,
  defaultBaselineEvidenceDir,
  memoryArmSpec,
  sha256File,
} from '../../bench/memoryarena/src/baseline-arms.mjs';
import {
  startBaselineAdapter,
} from '../../bench/memoryarena/src/official-harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const officialDir = join(repoRoot, 'bench', 'memoryarena', 'official');
const taskManifestPath = join(
  repoRoot, 'docs', 'quality', '0.3.9-memoryarena', 'full-valid-manifest.json',
);
const subsetEval = join(repoRoot, 'bench', 'memoryarena', 'scripts', 'subset-eval.mjs');

function python(script) {
  const result = spawnSync('python3', ['-c', script, officialDir, BASELINE_SERVER_ENTRY], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout.trim());
}

describe('MemoryArena none-control semantics', () => {
  it('cannot retrieve prior adds and returns prompts byte-for-byte unchanged', () => {
    const output = python([
      'import json, sys',
      'sys.path.insert(0, sys.argv[1])',
      'from baseline_server import NoneControl',
      'control = NoneControl()',
      'question = "Where does Bob live?\\nKeep  Unicode and spaces  "',
      'before = control.wrap_user_prompt(question)',
      'added = control.add_chunk("Bob lives in Boston; SECRET-HISTORY-MARKER")',
      'after = control.wrap_user_prompt(question)',
      'other = control.wrap_user_prompt("What changed?")',
      'print(json.dumps({',
      '  "before": before, "after": after, "other": other, "added": added,',
      '  "state": control.__dict__,',
      '}))',
    ].join('\n'));
    expect(output.before).toBe(output.after);
    expect(output.after).toBe('Where does Bob live?\nKeep  Unicode and spaces  ');
    expect(output.other).toBe('What changed?');
    expect(output.after).not.toContain('SECRET-HISTORY-MARKER');
    expect(output.after).not.toContain('<memory_context>');
    expect(output.added).toMatchObject({ stored: 0, record_ids: [], skipped: 'none_control' });
    expect(output.state).toEqual({});
  });

  it('serves the same no-op contract over the MemoryClient HTTP surface', async () => {
    const adapter = await startBaselineAdapter({ memoryArm: 'none-control', python: 'python3' });
    try {
      expect(adapter.ready).toMatchObject({
        arm: 'none-control',
        memorySystem: 'none',
        official: false,
        isOfficialBaseline: false,
        semantics: 'bare-agent-no-memory',
      });
      const post = async (path, body) => {
        const response = await fetch(`${adapter.ready.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      const identity = { user_id: 'none-http', memory_system_name: 'none' };
      await post('/memory/initialize', identity);
      const added = await post('/memory/add', { ...identity, chunk: 'PRIOR-ADD-MARKER' });
      const wrapped = await post('/memory/wrap_user_prompt', {
        ...identity,
        question: 'return this exact prompt',
      });
      expect(added.response.stored).toBe(0);
      expect(wrapped.prompt).toBe('return this exact prompt');
      expect(wrapped.prompt).not.toContain('PRIOR-ADD-MARKER');
    } finally {
      adapter.child.kill('SIGTERM');
      await once(adapter.child, 'exit');
    }
  });
  it('rejects spawn failures without leaving a baseline process behind', async () => {
    await expect(startBaselineAdapter({
      memoryArm: 'none-control',
      python: 'definitely-not-a-memoryarena-python-executable',
    })).rejects.toThrow(/ENOENT|spawn/);
  });
});

describe('MemoryArena bm25-official-rag construction', () => {
  it('passes only retrieval_method=bm25 and preserves constructor defaults', () => {
    const output = python([
      'import ast, json, sys',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'from baseline_server import create_official_bm25',
      'class FakeOfficialRAG:',
      '  def __init__(self, retrieval_method="bm25", max_tokens=111, top_k=222):',
      '    self.retrieval_method = retrieval_method',
      '    self.max_tokens = max_tokens',
      '    self.top_k = top_k',
      'system = create_official_bm25(FakeOfficialRAG)',
      'tree = ast.parse(Path(sys.argv[2]).read_text())',
      'factory = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "create_official_bm25")',
      'call = next(n for n in ast.walk(factory) if isinstance(n, ast.Call))',
      'print(json.dumps({',
      '  "system": system.__dict__,',
      '  "keywords": [kw.arg for kw in call.keywords],',
      '}))',
    ].join('\n'));
    expect(output.system).toEqual({ retrieval_method: 'bm25', max_tokens: 111, top_k: 222 });
    expect(output.keywords).toEqual(['retrieval_method']);
  });

  it('does not copy official chunking, ranking, tokenization, or prompt templates', () => {
    const wrapper = readFileSync(BASELINE_SERVER_ENTRY, 'utf8');
    expect(wrapper).toContain('rag_class(retrieval_method="bm25")');
    expect(wrapper).not.toContain('BM25Okapi');
    expect(wrapper).not.toContain('_bm25_retrieve');
    expect(wrapper).not.toContain('_split_chunk');
    expect(wrapper).not.toContain('<memory_context>');
    expect(wrapper).toContain(`OFFICIAL_CLIENT_SHA256 = "${OFFICIAL_MEMORYARENA.clientSha256}"`);
    expect(wrapper).toContain('verify_official_client(repo)');
  });
});

describe('MemoryArena baseline labels and evidence', () => {
  it('keeps baseline arms separate from Mebular/MCP/immersive arms', async () => {
    expect(memoryArmSpec('mcp')).toMatchObject({ memorySystem: 'mebular', baseline: false });
    expect(memoryArmSpec('immersive-runtime')).toMatchObject({ memorySystem: 'mebular', baseline: false });
    expect(memoryArmSpec('none-control')).toMatchObject({ memorySystem: 'none', baseline: true });
    expect(memoryArmSpec('bm25-official-rag')).toMatchObject({ memorySystem: 'bm25', baseline: true });
    expect(await baselineArmEvidence('mcp', { taskManifestPath, repoRoot })).toBeNull();

    const none = await baselineArmEvidence('none-control', { taskManifestPath, repoRoot });
    const bm25 = await baselineArmEvidence('bm25-official-rag', { taskManifestPath, repoRoot });
    expect(none).toMatchObject({
      scope: 'internal',
      official: false,
      arm: 'none-control',
      isOfficialBaseline: false,
      semantics: 'bare-agent-no-memory',
      officialSource: false,
      officialClient: {
        commit: OFFICIAL_MEMORYARENA.commit,
        sha256: OFFICIAL_MEMORYARENA.clientSha256,
      },
      credentialsIncluded: false,
      taskManifest: { selected: true, primaryTaskCount: 71 },
    });
    expect(bm25).toMatchObject({
      scope: 'internal',
      official: false,
      arm: 'bm25-official-rag',
      officialSource: true,
      wrapper: 'minimal',
      parameters: {
        retrieval_method: 'bm25',
        max_tokens: 2048,
        top_k: 3,
        defaultsUsed: { max_tokens: true, top_k: true },
      },
      officialRepo: {
        commit: OFFICIAL_MEMORYARENA.commit,
        rag: { sha256: OFFICIAL_MEMORYARENA.ragSha256 },
      },
      credentialsIncluded: false,
      taskManifest: { selected: true, primaryTaskCount: 71 },
    });
    expect(none.arm).not.toBe(bm25.arm);
    expect(none.memorySystem).not.toBe('mebular');
    expect(bm25.memorySystem).not.toBe('mebular');
    expect(none.implementation.sha256).toBe(await sha256File(BASELINE_SERVER_ENTRY));
    expect(bm25.implementation.sha256).toBe(await sha256File(BASELINE_SERVER_ENTRY));
    expect(none.taskManifest.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(none.dataset.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('does not claim the 71-task manifest when a legacy subset is selected', async () => {
    const evidence = await baselineArmEvidence('none-control', {
      taskManifestPath,
      repoRoot,
      manifestSelected: false,
    });
    expect(evidence.taskManifest).toEqual({ selected: false });
    expect(evidence.referenceTaskManifest).toMatchObject({
      primaryTaskCount: 71,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(evidence.dataset.pinSource).toBe('pre-registered-reference');
  });

  it('derives distinct default evidence directories for baseline arms', () => {
    const none = defaultBaselineEvidenceDir('none-control');
    const bm25 = defaultBaselineEvidenceDir('bm25-official-rag');
    expect(none).not.toBe(bm25);
    expect(none.endsWith(join('baseline-runs', 'none-control'))).toBe(true);
    expect(bm25.endsWith(join('baseline-runs', 'bm25-official-rag'))).toBe(true);
    expect(defaultBaselineEvidenceDir('mcp')).toBeNull();
  });

  it('rejects a foreign-arm evidence directory before starting a repo or model', () => {
    const directory = mkdtempSync(join(tmpdir(), 'memoryarena-foreign-evidence-'));
    try {
      writeFileSync(join(directory, 'subset-eval.json'), JSON.stringify({ memoryArm: 'none-control' }));
      const result = spawnSync(process.execPath, [
        subsetEval,
        '--baseline', 'bm25-official-rag',
        '--evidence-dir', directory,
        '--base-url', 'http://127.0.0.1:9',
        '--model', 'internal-test-model',
      ], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          MEMORYARENA_AGENT_API_KEY: 'test-agent-key',
          MEMORYARENA_JUDGE_API_KEY: 'test-judge-key',
        },
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/evidence directory belongs to none-control/);
      expect(result.stderr).not.toMatch(/official MemoryArena repo available/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
