// Advisor-fixed baseline arm labels and evidence for internal MemoryArena controls.
// These arms are not Mebular/MCP/immersive arms and never denote official scores.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evidencePathLabel } from './evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const ADAPTER_ROOT = resolve(here, '..');
export const REPO_ROOT = resolve(ADAPTER_ROOT, '..', '..');
export const BASELINE_SERVER_ENTRY = resolve(ADAPTER_ROOT, 'official', 'baseline_server.py');
export const BASELINE_SERVER_PATH = 'bench/memoryarena/official/baseline_server.py';
export const DEFAULT_TASK_MANIFEST_PATH = 'docs/quality/0.3.9-memoryarena/full-valid-manifest.json';

export const OFFICIAL_MEMORYARENA = Object.freeze({
  repository: 'https://github.com/ZexueHe/MemoryArena.git',
  commit: '6cd9de14b71915e39ac742a20dc33785e14b6aab',
  serverPath: 'memory/server.py',
  serverSha256: '9afd21b346ba4b70f1f6a504260f2e4cd4707d918a9040f95e2c31fd00e97211',
  ragPath: 'memory/memory_systems/rag.py',
  ragSha256: '241c89a951ebd56d585b9e8ea3ccd261100f61da872a5472ebad415d4f3913f5',
  clientPath: 'memory/client.py',
  clientSha256: '9efc1c037c9b94d4b17e5d69c4ed80bd5ad7c7f982688b56903b7e0116d62bff',
});

export const MEMORY_ARM_SPECS = Object.freeze({
  mcp: Object.freeze({ memorySystem: 'mebular', baseline: false, baselineName: null }),
  'immersive-runtime': Object.freeze({ memorySystem: 'mebular', baseline: false, baselineName: null }),
  'none-control': Object.freeze({ memorySystem: 'none', baseline: true, baselineName: 'none' }),
  'bm25-official-rag': Object.freeze({ memorySystem: 'bm25', baseline: true, baselineName: 'bm25' }),
});

export function memoryArmSpec(arm) {
  const spec = MEMORY_ARM_SPECS[arm];
  if (!spec) throw new Error(`No MemoryArena arm descriptor for "${arm}"`);
  return spec;
}

export function defaultBaselineEvidenceDir(arm) {
  const spec = memoryArmSpec(arm);
  if (!spec.baseline) return null;
  return resolve(REPO_ROOT, 'docs', 'quality', '0.3.9-memoryarena', 'baseline-runs', arm);
}

export async function sha256File(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

/**
 * Static, credential-free provenance attached to plan-only and real-run evidence.
 * Runtime dependency versions and instance checks are added by the lifecycle wrapper.
 */
export async function baselineArmEvidence(arm, {
  taskManifestPath,
  repoRoot = REPO_ROOT,
  manifestSelected = true,
}) {
  const spec = memoryArmSpec(arm);
  if (!spec.baseline) return null;

  const [wrapperSha256, manifestBytes] = await Promise.all([
    sha256File(BASELINE_SERVER_ENTRY),
    readFile(taskManifestPath),
  ]);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const manifestReference = {
    path: evidencePathLabel(taskManifestPath, repoRoot),
    sha256: createHash('sha256').update(manifestBytes).digest('hex'),
    ruleVersion: manifest.rule_version,
    primaryTaskCount: manifest.counts.primary_valid,
  };
  const common = {
    scope: 'internal',
    official: false,
    arm,
    label: arm,
    memorySystem: spec.memorySystem,
    isOfficialBaseline: false,
    wrapper: 'minimal',
    implementation: {
      path: BASELINE_SERVER_PATH,
      sha256: wrapperSha256,
      diff: 'standalone wrapper; pinned official memory server/RAG/client files unchanged',
    },
    officialClient: {
      commit: OFFICIAL_MEMORYARENA.commit,
      path: OFFICIAL_MEMORYARENA.clientPath,
      sha256: OFFICIAL_MEMORYARENA.clientSha256,
    },
    dataset: {
      name: manifest.dataset.name,
      config: manifest.dataset.config,
      split: manifest.dataset.split,
      revision: manifest.dataset.revision,
      sha256: manifest.dataset.sha256,
      pinSource: manifestSelected ? 'selected-task-manifest' : 'pre-registered-reference',
    },
    ...(manifestSelected
      ? { taskManifest: { selected: true, ...manifestReference } }
      : {
        taskManifest: { selected: false },
        referenceTaskManifest: manifestReference,
      }),
    credentialsIncluded: false,
    scoreStatus: 'internal-control-only-no-official-score',
  };

  if (arm === 'none-control') {
    return {
      ...common,
      semantics: 'bare-agent-no-memory',
      officialSource: false,
      parameters: {
        initialize: 'success',
        add: 'no-retrievable-state',
        wrap_user_prompt: 'identity',
        memoryContextWrapper: false,
        historyAffectsFuturePrompts: false,
      },
    };
  }

  return {
    ...common,
    semantics: 'official-rag-bm25-internal-control',
    officialSource: true,
    officialRepo: {
      repository: OFFICIAL_MEMORYARENA.repository,
      commit: OFFICIAL_MEMORYARENA.commit,
      server: {
        path: OFFICIAL_MEMORYARENA.serverPath,
        sha256: OFFICIAL_MEMORYARENA.serverSha256,
      },
      rag: {
        path: OFFICIAL_MEMORYARENA.ragPath,
        sha256: OFFICIAL_MEMORYARENA.ragSha256,
        class: 'RAGMemorySystem',
      },
    },
    parameters: {
      retrieval_method: 'bm25',
      max_tokens: 2048,
      top_k: 3,
      defaultsUsed: { max_tokens: true, top_k: true },
      chunking: 'official-unmodified',
      tokenization: 'official-unmodified',
      ranking: 'official-unmodified',
      promptTemplate: 'official-unmodified',
    },
  };
}
