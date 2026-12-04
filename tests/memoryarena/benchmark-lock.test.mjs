// The frozen benchmark contract for 0.3.9.
//
// This test protects the benchmark from drifting with the semantic work. If a
// benchmark file changes, the lock must be updated intentionally and the
// baseline must be rerun.

import { describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const lockPath = join(repoRoot, 'bench', 'memoryarena', 'BENCHMARK_LOCK.json');

const REQUIRED_FILES = [
  'bench/memoryarena/bin/mebular-memoryarena-adapter.mjs',
  'bench/memoryarena/bin/mebular-memoryarena-runtime-adapter.mjs',
  'bench/memoryarena/fixtures/memoryarena-2507.7811.json',
  'bench/memoryarena/official/baseline_server.py',
  'bench/memoryarena/official/baseline_smoke.py',
  'bench/memoryarena/official/client_contract.py',
  'bench/memoryarena/official/fetch_phys_data.py',
  'bench/memoryarena/official/full_valid_manifest.py',
  'bench/memoryarena/official/internal_compat.patch',
  'bench/memoryarena/official/phys_mebular.example.json',
  'bench/memoryarena/official/probe.py',
  'bench/memoryarena/official/subset_eval.py',
  'bench/memoryarena/official/subset_plan.py',
  'bench/memoryarena/official/valid_audit.py',
  'bench/memoryarena/package.json',
  'bench/memoryarena/scripts/model-ladder-sweep.mjs',
  'bench/memoryarena/scripts/model-ladder.mjs',
  'bench/memoryarena/scripts/official-phys-smoke.mjs',
  'bench/memoryarena/scripts/release-bridge-smoke.mjs',
  'bench/memoryarena/scripts/runtime-bridge-smoke.mjs',
  'bench/memoryarena/scripts/subset-eval.mjs',
  'bench/memoryarena/scripts/synthetic-smoke.mjs',
  'bench/memoryarena/src/artifacts.mjs',
  'bench/memoryarena/src/baseline-arms.mjs',
  'bench/memoryarena/src/child-process.mjs',
  'bench/memoryarena/src/config.mjs',
  'bench/memoryarena/src/errors.mjs',
  'bench/memoryarena/src/evidence.mjs',
  'bench/memoryarena/src/mapping.mjs',
  'bench/memoryarena/src/mcp-stdio-client.mjs',
  'bench/memoryarena/src/model-ladder.mjs',
  'bench/memoryarena/src/official-harness.mjs',
  'bench/memoryarena/src/release-target.mjs',
  'bench/memoryarena/src/runtime-bridge.mjs',
  'bench/memoryarena/src/runtime-server.mjs',
  'bench/memoryarena/src/runtime.mjs',
  'bench/memoryarena/src/server.mjs',
  'bench/memoryarena/src/smoke-config.mjs',
  'bench/memoryarena/src/subset-cli.mjs',
  'bench/memoryarena/src/task-manifest.mjs',
  'bench/memoryarena/src/unigate-key.mjs',
  'docs/quality/0.3.8.1-memoryarena/audit.json',
  'docs/quality/0.3.8.1-memoryarena/minimal-manifest.json',
  'docs/quality/0.3.9-memoryarena/full-valid-manifest.json',
  'docs/quality/0.3.9-memoryarena/baseline-smoke/none-control.json',
  'docs/quality/0.3.9-memoryarena/baseline-smoke/bm25-official-rag.json',
].sort();

const DISCOVERY_ROOTS = [
  'bench/memoryarena/bin',
  'bench/memoryarena/fixtures',
  'bench/memoryarena/official',
  'bench/memoryarena/scripts',
  'bench/memoryarena/src',
];

async function discoverFiles(directory) {
  const found = [];
  for (const entry of await readdir(join(repoRoot, directory), { withFileTypes: true })) {
    const relativePath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__pycache__') found.push(...await discoverFiles(relativePath));
    } else if (!entry.name.endsWith('.pyc')) found.push(relativePath);
  }
  return found;
}

async function discoverBenchmarkFiles() {
  const found = [];
  for (const root of DISCOVERY_ROOTS) found.push(...await discoverFiles(root));
  found.push(
    'bench/memoryarena/package.json',
    'docs/quality/0.3.8.1-memoryarena/audit.json',
    'docs/quality/0.3.8.1-memoryarena/minimal-manifest.json',
    'docs/quality/0.3.9-memoryarena/full-valid-manifest.json',
    'docs/quality/0.3.9-memoryarena/baseline-smoke/none-control.json',
    'docs/quality/0.3.9-memoryarena/baseline-smoke/bm25-official-rag.json',
  );
  return found.sort();
}

async function sha256(path) {
  return createHash('sha256')
    .update(await readFile(join(repoRoot, path)))
    .digest('hex');
}

describe('MemoryArena benchmark lock', () => {
  it('freezes the adapter, scoring driver and full-valid manifest hashes', async () => {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));

    expect(lock).toMatchObject({
      schema: 1,
      status: 'frozen',
      productVersion: '0.3.8',
      measurementStage: '0.3.9-prep',
      scope: 'internal',
      official: false,
      taskManifest: 'docs/quality/0.3.9-memoryarena/full-valid-manifest.json',
      minimalManifest: 'docs/quality/0.3.8.1-memoryarena/minimal-manifest.json',
      ruleVersion: '0.3.9-full-valid-v1',
      contextPolicyVersion: '0.3.9-paper-context-v1',
      requiredReleaseVersion: '0.3.9',
      releasePublished: false,
      contextCounts: { task_local: 18, paper_shared: 53 },
      counts: {
        papers: 20,
        tasks: 86,
        primary_valid: 71,
        valid_shared_context: 9,
        invalid_or_excluded: 6,
      },
    });

    expect(Object.keys(lock.files).sort()).toEqual(REQUIRED_FILES);
    for (const [path, expected] of Object.entries(lock.files)) {
      expect(await sha256(path)).toBe(expected);
    }
  });

  it('requires every benchmark-affecting file, not a hand-picked subset', async () => {
    const discovered = await discoverBenchmarkFiles();
    expect(discovered).toEqual(REQUIRED_FILES);
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    expect(Object.keys(lock.files).sort()).toEqual(discovered);
  });

  it('pins the advisor-fixed baseline semantics and official BM25 source', async () => {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    expect(lock.baselineArms['none-control']).toMatchObject({
      scope: 'internal',
      official: false,
      memorySystem: 'none',
      isOfficialBaseline: false,
      semantics: 'bare-agent-no-memory',
      officialSource: false,
      officialClient: {
        commit: '6cd9de14b71915e39ac742a20dc33785e14b6aab',
        path: 'memory/client.py',
        sha256: '9efc1c037c9b94d4b17e5d69c4ed80bd5ad7c7f982688b56903b7e0116d62bff',
      },
      wrapper: 'minimal',
      implementation: 'bench/memoryarena/official/baseline_server.py',
    });
    expect(lock.baselineArms['bm25-official-rag']).toMatchObject({
      scope: 'internal',
      official: false,
      memorySystem: 'bm25',
      officialSource: true,
      wrapper: 'minimal',
      implementation: 'bench/memoryarena/official/baseline_server.py',
      officialRepo: {
        commit: '6cd9de14b71915e39ac742a20dc33785e14b6aab',
        serverSha256: '9afd21b346ba4b70f1f6a504260f2e4cd4707d918a9040f95e2c31fd00e97211',
        ragSha256: '241c89a951ebd56d585b9e8ea3ccd261100f61da872a5472ebad415d4f3913f5',
      },
      parameters: {
        retrieval_method: 'bm25',
        max_tokens: 2048,
        top_k: 3,
        defaultsUsed: { max_tokens: true, top_k: true },
      },
    });
    for (const arm of Object.values(lock.baselineArms)) {
      expect(arm.taskManifestSha256).toBe(lock.files[lock.taskManifest]);
      expect(arm.implementationSha256).toBe(lock.files[arm.implementation]);
      expect(lock.files[arm.implementation]).toMatch(/^[a-f0-9]{64}$/);
      expect(lock.files[arm.smokeEvidence.path]).toMatch(/^[a-f0-9]{64}$/);
      expect(arm.officialClient).toMatchObject({
        commit: '6cd9de14b71915e39ac742a20dc33785e14b6aab',
        path: 'memory/client.py',
        sha256: '9efc1c037c9b94d4b17e5d69c4ed80bd5ad7c7f982688b56903b7e0116d62bff',
      });
      const smoke = JSON.parse(await readFile(join(repoRoot, arm.smokeEvidence.path), 'utf8'));
      expect(smoke.officialRepo.client).toMatchObject(arm.officialClient);
      expect(smoke.status).toBe('ok');
      expect(smoke.judgeRun).toBe(false);
      expect(smoke.smokeEvidence).toBeUndefined();
      expect(arm.smokeEvidence.dependencies).toMatchObject({
        python: '3.11.16',
        requests: '2.34.2',
        tiktoken: '0.14.0',
        rank_bm25: '0.2.2',
      });
      expect(arm.credentialsIncluded).toBe(false);
    }
  });

  it('points at the frozen full-valid manifest and keeps the minimal set pinned', async () => {
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    const manifest = JSON.parse(await readFile(join(repoRoot, lock.taskManifest), 'utf8'));
    const minimal = JSON.parse(await readFile(join(repoRoot, lock.minimalManifest), 'utf8'));

    expect(lock.taskManifest).toBe('docs/quality/0.3.9-memoryarena/full-valid-manifest.json');
    expect(manifest.schema).toBe('mebular.memoryarena.full_valid_manifest.v1');
    expect(manifest.rule.fixed_before_run).toBe(true);
    expect(manifest.counts).toEqual(lock.counts);
    expect(manifest.context_counts).toEqual(lock.contextCounts);
    expect(manifest.context_policy.version).toBe(lock.contextPolicyVersion);
    expect(manifest.release_target.version).toBe(lock.requiredReleaseVersion);
    expect(manifest.primary_valid).toHaveLength(71);
    expect(manifest.valid_shared_context).toHaveLength(9);
    expect(manifest.invalid_or_excluded).toHaveLength(6);
    expect(manifest.primary_valid).not.toContainEqual(
      expect.objectContaining({ paper_name: '0000.0001', subtask: 0 }),
    );
    const primaryKeys = new Set(manifest.primary_valid.map((entry) => `${entry.paper_name}:${entry.subtask}`));
    for (const entry of manifest.valid_shared_context) {
      expect(primaryKeys.has(`${entry.paper_name}:${entry.subtask}`)).toBe(false);
    }
    expect(minimal.selection).toMatchObject({
      paper_name: '2507.7811',
      subtask_ids: [0, 1, 2],
    });
    expect(lock.benchmarkVersion).toMatch(/^0\.3\.9-prep\./);
  });
});
