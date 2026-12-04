#!/usr/bin/env node
// Bounded, internal-only MemoryArena Phys evaluation.
//
// One real adapter/runtime, one official env server (the internal internal model judge),
// and the official `run_math` task loop + `eval.py` scoring code. The driver
// slices the official dataset to a small paper/subtask subset so a scoring path
// can be validated in minutes instead of a full multi-hour Phys run.
//
// Nothing here computes a score. The only score written to evidence is the
// verbatim `all_results.json` produced by the official `eval_and_print_result`.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertEvidenceHygiene,
  assertNoTokenEvidence,
  evidencePathLabel,
  redactSecrets,
  sanitizeEvidenceText,
  sanitizeEvidenceValue,
} from '../src/evidence.mjs';
import {
  INTERNAL_EVIDENCE_DIR,
  roleEnv,
  safeEndpointLabel,
  scopeEvidence,
  resolveSmokeConfig,
} from '../src/smoke-config.mjs';
import { run } from '../src/child-process.mjs';
import {
  ensureCompatPatch,
  ensureOfficialRepo,
  readAllResults,
  repoCommit,
  resolveMemoryArm,
  startAdapter,
  startBaselineAdapter,
  startRuntimeAdapter,
  waitForHttp,
} from '../src/official-harness.mjs';
import { readUnigateKey } from '../src/unigate-key.mjs';
import { resolveCandidateMode } from '../src/config.mjs';
import {
  baselineArmEvidence,
  defaultBaselineEvidenceDir,
  memoryArmSpec,
} from '../src/baseline-arms.mjs';
import {
  FULL_VALID_MANIFEST_PATH,
  FULL_VALID_RELEASE_VERSION,
  loadAndValidateFullValidManifest,
} from '../src/task-manifest.mjs';
import {
  appendTaskSelectionArgs,
  evaluateSubsetCompletion,
  parseSubtaskIndices,
  validateSubsetEvalArgs,
  validateTaskSelectors,
} from '../src/subset-cli.mjs';
import {
  DEFAULT_RELEASE_VERSION,
  validateReleaseVersion,
} from '../src/release-target.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const adapterRoot = resolve(here, '..');
const repoRoot = resolve(adapterRoot, '..', '..');
const subsetDriver = join(adapterRoot, 'official', 'subset_eval.py');
const compatPatch = join(adapterRoot, 'official', 'internal_compat.patch');
const exampleConfig = join(adapterRoot, 'official', 'phys_mebular.example.json');

function argValue(argv, name) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === name) return argv[index + 1];
    if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
  }
  return undefined;
}

function argValues(argv, name) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === name && argv[index + 1] !== undefined) values.push(argv[index + 1]);
    else if (token.startsWith(`${name}=`)) values.push(token.slice(name.length + 1));
  }
  return values;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}

function numberArg(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const argv = process.argv.slice(2);
try {
  validateSubsetEvalArgs(argv);
} catch (error) {
  console.error(String(error?.message ?? error));
  process.exit(2);
}
const planOnly = argv.includes('--plan-only');
const requestedScope = firstNonEmpty(argValue(argv, '--scope'), process.env.MEMORYARENA_SCOPE, 'internal').toLowerCase();
if (requestedScope !== 'internal') {
  console.error('subset-eval is internal-only: the official judge is unavailable, so it refuses to label a run official.');
  process.exit(2);
}

let memoryArm;
let armSpec;
let candidateMode;
let releaseVersion;
const requestedReleaseVersion = firstNonEmpty(
  argValue(argv, '--release-version'),
  process.env.MEMORYARENA_RELEASE_VERSION,
);
try {
  const cliArms = [
    argValue(argv, '--arm'),
    argValue(argv, '--memory-arm'),
    argValue(argv, '--baseline'),
  ].filter((value) => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());
  if (new Set(cliArms).size > 1) {
    throw new Error('Conflicting --arm/--memory-arm/--baseline values.');
  }
  const requestedArm = cliArms[0] ?? firstNonEmpty(process.env.MEMORYARENA_MEMORY_ARM);
  memoryArm = resolveMemoryArm(requestedArm);
  armSpec = memoryArmSpec(memoryArm);
  const requestedMemorySystem = firstNonEmpty(argValue(argv, '--memory-system'));
  if (requestedMemorySystem && requestedMemorySystem !== armSpec.memorySystem) {
    throw new Error(
      `--memory-system ${requestedMemorySystem} conflicts with --baseline ${memoryArm} `
      + `(expected ${armSpec.memorySystem}).`,
    );
  }
  candidateMode = resolveCandidateMode(
    firstNonEmpty(argValue(argv, '--candidate-mode'), process.env.MEMORYARENA_CANDIDATE_MODE),
  );
  releaseVersion = validateReleaseVersion(
    firstNonEmpty(requestedReleaseVersion, DEFAULT_RELEASE_VERSION),
  );
} catch (error) {
  console.error(String(error?.message ?? error));
  process.exit(2);
}
const memorySystem = armSpec.memorySystem;
const releaseCache = firstNonEmpty(
  argValue(argv, '--release-cache'),
  process.env.MEMORYARENA_RELEASE_CACHE,
) || null;
if (memoryArm !== 'immersive-runtime' && candidateMode !== 'none') {
  console.error('--candidate-mode is only available with --arm immersive-runtime.');
  process.exit(2);
}

const baseUrl = firstNonEmpty(
  argValue(argv, '--base-url'),
  process.env.MEMORYARENA_AGENT_BASE_URL,
  process.env.UNIGATE_BASE_URL,
);
const judgeBaseUrl = firstNonEmpty(
  argValue(argv, '--judge-base-url'),
  process.env.MEMORYARENA_JUDGE_BASE_URL,
  baseUrl,
);
const agentModel = firstNonEmpty(
  argValue(argv, '--model'),
  process.env.MEMORYARENA_AGENT_MODEL,
);
const judgeModel = firstNonEmpty(
  argValue(argv, '--judge-model'),
  process.env.MEMORYARENA_JUDGE_MODEL,
  agentModel,
);
const taskManifestArg = firstNonEmpty(
  argValue(argv, '--task-manifest'),
  process.env.MEMORYARENA_TASK_MANIFEST,
);
const taskManifestPath = taskManifestArg
  ? resolve(process.cwd(), taskManifestArg)
  : resolve(repoRoot, FULL_VALID_MANIFEST_PATH);
const committedAuditPath = resolve(
  repoRoot,
  'docs/quality/0.3.8.1-memoryarena/audit.json',
);
const paperSelectors = argValues(argv, '--paper');
let taskSelectors;
let subtaskIndices;
try {
  taskSelectors = validateTaskSelectors(argValues(argv, '--task'));
  subtaskIndices = parseSubtaskIndices(argValue(argv, '--subtasks'));
  if (planOnly && (taskSelectors.length > 0 || subtaskIndices !== null)) {
    throw new Error('--task/--subtasks require a real run; plan-only supports only the manifest plan');
  }
  if (taskManifestArg
    && (taskSelectors.length > 0 || subtaskIndices !== null || paperSelectors.length > 0)) {
    throw new Error(
      '--task-manifest cannot be combined with --task, --subtasks or --paper; '
      + 'the pre-registered primary set must run exactly',
    );
  }
  if (taskSelectors.length > 0 && subtaskIndices !== null) {
    throw new Error('--task and --subtasks are mutually exclusive');
  }
  if (!planOnly && taskManifestArg && !requestedReleaseVersion) {
    throw new Error(
      `Real full-valid runs require an explicit --release-version ${FULL_VALID_RELEASE_VERSION}; `
      + 'plan-only may omit it',
    );
  }
  if (!planOnly && taskManifestArg && releaseVersion !== FULL_VALID_RELEASE_VERSION) {
    throw new Error(
      `Full-valid release pin mismatch: expected ${FULL_VALID_RELEASE_VERSION}, got ${releaseVersion}`,
    );
  }
} catch (error) {
  console.error(String(error?.message ?? error));
  process.exit(2);
}

// Plan-only validates the committed full-valid manifest against the committed
// audit. It needs no model credentials, no official judge and no official repo,
// and it never runs a task or a score.
if (planOnly) {
  try {
    const validated = await loadAndValidateFullValidManifest(taskManifestPath, committedAuditPath);
    const baseline = await baselineArmEvidence(memoryArm, { taskManifestPath, repoRoot });
    const plannedKeys = validated.plan.flatMap((paper) => paper.subtask_indices.map(
      (subtask) => `${paper.index}:${subtask}`,
    ));
    const checks = [
      { name: 'manifest schema/version', ok: validated.manifest.schema === 'mebular.memoryarena.full_valid_manifest.v1' },
      { name: 'dataset pin matches committed audit', ok: validated.manifest.dataset.sha256 === validated.audit.dataset.sha256 },
      {
        name: 'primary set is exactly 71 distinct audit-valid tasks in 19 papers',
        ok: validated.counts.primary_valid === 71
          && validated.plan.length === 19
          && plannedKeys.length === 71
          && new Set(plannedKeys).size === 71,
      },
      { name: 'shared-context kept separate', ok: validated.counts.valid_shared_context === 9 },
      { name: 'invalid tasks excluded', ok: validated.counts.invalid_or_excluded === 6 },
      {
        name: 'paper context policy covers every primary task',
        ok: validated.contextCounts.task_local === 18
          && validated.contextCounts.paper_shared === 53
          && validated.plan.every((paper) => paper.contextSources.every(
            (source) => ['task-local', 'paper-shared'].includes(source.contextSource)
              && Number.isInteger(source.backgroundIndex),
          )),
      },
      { name: 'no answer/score fields in selection', ok: validated.forbiddenKeys.length === 0 },
    ];
    const failedChecks = checks.filter((entry) => !entry.ok);
    if (failedChecks.length > 0) {
      throw new Error(
        `plan-only hard invariants failed: ${failedChecks.map((entry) => entry.name).join(', ')}`,
      );
    }
    console.log(JSON.stringify({
      status: 'ok',
      mode: 'plan-only',
      scope: 'internal',
      official: false,
      ...(armSpec.baseline ? { memoryArm, memorySystem, baseline } : {}),
      taskManifest: evidencePathLabel(taskManifestPath, repoRoot),
      manifestSha256: validated.manifestSha256,
      audit: evidencePathLabel(committedAuditPath, repoRoot),
      auditSha256: validated.auditSha256,
      counts: validated.counts,
      contextPolicy: validated.manifest.context_policy,
      contextCounts: validated.contextCounts,
      requiredReleaseVersion: FULL_VALID_RELEASE_VERSION,
      papers: validated.plan.length,
      plan: validated.plan,
      checks,
    }, null, 2));
    process.exit(0);
  } catch (error) {
    console.error(`plan-only validation failed: ${String(error?.message ?? error)}`);
    process.exit(2);
  }
}

if (!baseUrl || !agentModel) {
  console.error(
    'Internal scope requires an explicit agent endpoint and model; no private endpoint/model default is provided. '
    + 'Set --base-url/--model or MEMORYARENA_AGENT_BASE_URL/MEMORYARENA_AGENT_MODEL.',
  );
  process.exit(2);
}

let fullValidManifest = null;
if (taskManifestArg) {
  try {
    fullValidManifest = await loadAndValidateFullValidManifest(taskManifestPath, committedAuditPath);
  } catch (error) {
    console.error(`task manifest validation failed: ${String(error?.message ?? error)}`);
    process.exit(2);
  }
}
const baselineEvidence = await baselineArmEvidence(memoryArm, {
  taskManifestPath,
  repoRoot,
  manifestSelected: fullValidManifest !== null,
});
const maxPapers = Math.trunc(numberArg(argValue(argv, '--max-papers'), 1));
const maxSubtasks = Math.trunc(numberArg(argValue(argv, '--max-subtasks'), 0));
const paperTimeoutSeconds = numberArg(argValue(argv, '--paper-timeout'), 900);
const overallTimeoutMs = numberArg(argValue(argv, '--timeout-ms'), 45 * 60_000);
const requestTimeoutSeconds = numberArg(argValue(argv, '--request-timeout'), 180);
const requestRetries = Math.trunc(numberArg(argValue(argv, '--request-retries'), 2));
const python = firstNonEmpty(process.env.MEMORYARENA_PYTHON, 'python3');
const defaultEvidenceDir = armSpec.baseline
  ? defaultBaselineEvidenceDir(memoryArm)
  : join(INTERNAL_EVIDENCE_DIR, 'subset-eval');
const evidenceDir = resolve(
  process.cwd(),
  firstNonEmpty(argValue(argv, '--evidence-dir'), defaultEvidenceDir),
);

const unigate = readUnigateKey({ env: process.env });
const agentKey = firstNonEmpty(
  process.env.MEMORYARENA_AGENT_API_KEY,
  process.env.OPENAI_API_KEY,
  unigate.key,
);
const judgeKey = firstNonEmpty(
  process.env.MEMORYARENA_JUDGE_API_KEY,
  process.env.OPENAI_API_KEY,
  unigate.key,
);
const secretValues = [agentKey, judgeKey].filter(Boolean);
const privateEndpoints = [...new Set([baseUrl, judgeBaseUrl].filter(Boolean))];
const privateModels = [...new Set([agentModel, judgeModel].filter(Boolean))];

function scrubPrivate(value) {
  if (typeof value === 'string') {
    if (privateEndpoints.includes(value)) return '<internal-endpoint>';
    if (privateModels.includes(value)) return '<internal-model>';
    let next = value;
    for (const endpoint of privateEndpoints) next = next.split(endpoint).join('<internal-endpoint>');
    for (const model of privateModels) next = next.split(model).join('<internal-model>');
    return next;
  }
  if (Array.isArray(value)) return value.map((entry) => scrubPrivate(entry));
  if (value !== null && typeof value === 'object') {
    const output = {};
    for (const [key, entry] of Object.entries(value)) output[key] = scrubPrivate(entry);
    return output;
  }
  return value;
}

const env = {
  ...process.env,
  MEMORYARENA_SCOPE: 'internal',
  MEMORYARENA_AGENT_BASE_URL: baseUrl,
  MEMORYARENA_AGENT_MODEL: agentModel,
  MEMORYARENA_JUDGE_BASE_URL: judgeBaseUrl,
  MEMORYARENA_JUDGE_MODEL: judgeModel,
  MEMORYARENA_AGENT_API_KEY: agentKey,
  MEMORYARENA_JUDGE_API_KEY: judgeKey,
};
const smoke = resolveSmokeConfig({
  argv: ['--scope', 'internal', '--evidence-dir', evidenceDir],
  env,
  repoRoot,
  cwd: process.cwd(),
});

const checks = [];
function check(name, ok, detail = undefined) {
  checks.push({ name, ok: ok === true, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail === undefined ? '' : `（${typeof detail === 'string' ? detail : JSON.stringify(detail)}）`}`);
  return ok;
}

/** Production store snapshot: the authoritative memory payload, not the home mtime. */
async function productionStoreSnapshot() {
  const store = join(homedir(), '.mebular', 'store.jsonl');
  try {
    const info = await stat(store);
    return { exists: true, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, size: null, mtimeMs: null };
    return { exists: null, error: error?.code ?? 'stat_failed' };
  }
}

function sameStoreSnapshot(left, right) {
  return left.exists === right.exists
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs;
}

/**
 * The runtime adapter records raw HTTP exchanges. Rewrite them through the same
 * evidence sanitizer/secret redactor before anything is committed.
 */
async function sanitizeRuntimeArtifacts(dir, { repoRoot, secretValues }) {
  if (!existsSync(dir)) return;
  for (const name of ['requests.jsonl', 'runtime-startup.json']) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    if (name.endsWith('.jsonl')) {
      const lines = (await readFile(path, 'utf8'))
        .split('\n')
        .filter((line) => line.trim().length > 0);
      const sanitized = lines.map((line) => JSON.stringify(
        sanitizeEvidenceValue(scrubPrivate(JSON.parse(line)), { repoRoot }),
      ));
      await writeFile(path, redactSecrets(`${sanitized.join('\n')}\n`, secretValues), 'utf8');
    } else {
      const parsed = JSON.parse(await readFile(path, 'utf8'));
      await writeFile(
        path,
        redactSecrets(
          `${JSON.stringify(sanitizeEvidenceValue(scrubPrivate(parsed), { repoRoot }), null, 2)}\n`,
          secretValues,
        ),
        'utf8',
      );
    }
  }
}

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  // Never carry a baseline log into another run, even when stderr is empty.
  await rm(join(evidenceDir, 'baseline-adapter.log'), { force: true });
  if (armSpec.baseline) {
    const priorEvidencePath = join(evidenceDir, 'subset-eval.json');
    if (existsSync(priorEvidencePath)) {
      const prior = JSON.parse(await readFile(priorEvidencePath, 'utf8'));
      if (prior.memoryArm !== memoryArm) {
        throw new Error(
          `evidence directory belongs to ${prior.memoryArm ?? 'an unlabeled/legacy arm'}; `
          + `use a separate --evidence-dir for ${memoryArm}`,
        );
      }
    }
  }
  const runRoot = await mkdtemp(join(tmpdir(), 'mebular-memoryarena-subset-'));
  const startedAt = new Date().toISOString();
  const result = {
    status: 'failed',
    kind: 'internal-phys-subset',
    ...scopeEvidence(smoke),
    startedAt,
    finishedAt: null,
    officialRepo: null,
    memorySystem,
    memoryArm,
    baseline: baselineEvidence,
    candidateMode,
    releaseTarget: armSpec.baseline ? null : {
      version: releaseVersion,
      cache: releaseCache ? '<release-cache>' : null,
    },
    subset: {
      maxPapers,
      maxSubtasks,
      paperSelectors,
      taskSelectors,
      subtaskIndices,
      paperTimeoutSeconds,
      taskManifest: fullValidManifest
        ? {
          path: evidencePathLabel(taskManifestPath, repoRoot),
          sha256: fullValidManifest.manifestSha256,
          auditSha256: fullValidManifest.auditSha256,
          ruleVersion: fullValidManifest.manifest.rule_version,
          counts: fullValidManifest.counts,
          contextPolicy: fullValidManifest.manifest.context_policy,
          contextCounts: fullValidManifest.contextCounts,
          releaseVersion,
        }
        : null,
    },
    compatPatch: null,
    manifestPath: null,
    evalSummaryPath: null,
    evalSummary: null,
    scoreSource: 'official env_systems/formal_reasoning_env/eval.py -> all_results.json',
    blockers: [],
    checks,
    evidenceDir,
  };

  let adapter = null;
  let envChild = null;
  const productionStoreBefore = await productionStoreSnapshot();
  try {
    console.log('MemoryArena internal subset evaluation');
    console.log('=====================================');
    console.log(`scope: internal (unofficial, not an official score)`);
    console.log(`memory arm: ${memoryArm}`);
    console.log(`candidate mode: ${candidateMode}`);
    if (memoryArm === 'immersive-runtime') {
      console.log(`release target: @mebular/*@${releaseVersion}${releaseCache ? ' (external cache)' : ' (temporary install)'}`);
    }
    console.log(`agent: ${smoke.agent.model} @ ${safeEndpointLabel(smoke.agent.baseUrl)}`);
    console.log(`judge: ${smoke.judge.model} @ ${safeEndpointLabel(smoke.judge.baseUrl)}`);
    console.log(`subset: max_papers=${maxPapers} max_subtasks=${maxSubtasks} paper=${paperSelectors.join(',') || '<first>'}`);
    console.log(`evidence: ${evidenceDir}`);

    if (!agentKey || !judgeKey) {
      result.status = 'blocked';
      result.blockers.push({
        code: 'model_credentials_missing',
        message: 'No UniGate/internal model key: set UNIGATE_CLIENT_KEY, MEMORYARENA_*_API_KEY, or ~/.config/unigate/client-key.txt',
      });
      check('model credentials present', false);
      return await finish(result, evidenceDir, secretValues, checks, repoRoot);
    }
    check('model credentials present', true, `${unigate.source ?? 'environment'}, never written to evidence`);

    const officialRepo = await ensureOfficialRepo(argValue(argv, '--repo'));
    const commit = await repoCommit(officialRepo);
    result.officialRepo = { path: '<external-repo>', commit };
    check('official MemoryArena repo available', true, commit ?? '<external-repo>');

    const patch = await ensureCompatPatch({ repo: officialRepo, patchPath: compatPatch });
    result.compatPatch = {
      path: 'bench/memoryarena/official/internal_compat.patch',
      sha256: patch.sha256,
      state: patch.state,
      scope: 'transport only: reasoning_effort=none, content=None, malformed tool_call, timeout/retry; no scoring code',
    };
    check('internal model compatibility patch applied', true, `${patch.state} ${patch.sha256.slice(0, 12)}`);

    if (armSpec.baseline) {
      adapter = await startBaselineAdapter({
        memoryArm,
        officialRepo,
        python,
      });
      const ready = adapter.ready;
      check('baseline lifecycle wrapper is ready on loopback',
        typeof ready.url === 'string' && ready.url.startsWith('http://127.0.0.1:'),
        safeEndpointLabel(ready.url));
      check('baseline wrapper hash matches implementation evidence',
        ready.implementation?.sha256 === baselineEvidence.implementation.sha256,
        ready.implementation?.sha256 ?? null);
      check('official MemoryClient transport is pinned and verified',
        ready.officialClient?.commit === baselineEvidence.officialClient.commit
        && ready.officialClient?.sha256 === baselineEvidence.officialClient.sha256,
        ready.officialClient ?? null);
      if (memoryArm === 'none-control') {
        check('none-control is the custom bare-agent no-memory control',
          ready.isOfficialBaseline === false
          && ready.semantics === 'bare-agent-no-memory'
          && ready.parameters?.wrap_user_prompt === 'identity'
          && ready.parameters?.add === 'no-retrievable-state'
          && ready.parameters?.historyAffectsFuturePrompts === false);
      } else {
        check('bm25-official-rag imports the pinned official RAGMemorySystem',
          ready.officialSource === true
          && ready.officialClass === 'memory/memory_systems/rag.py:RAGMemorySystem'
          && ready.officialRepo?.commit === baselineEvidence.officialRepo.commit
          && ready.officialRepo?.rag?.sha256 === baselineEvidence.officialRepo.rag.sha256,
          ready.officialRepo?.commit ?? null);
        check('bm25-official-rag preserves official max_tokens/top_k defaults',
          ready.parameters?.retrieval_method === 'bm25'
          && ready.parameters?.max_tokens === 2048
          && ready.parameters?.top_k === 3
          && ready.parameters?.defaultsUsed?.max_tokens === true
          && ready.parameters?.defaultsUsed?.top_k === true,
          ready.parameters ?? null);
      }
      result.baseline.runtime = {
        dependencies: ready.dependencies ?? null,
        officialClass: ready.officialClass ?? null,
        sourceVerification: ready.officialRepo?.sourceDiff ?? null,
      };
    } else if (memoryArm === 'immersive-runtime') {
      const runId = `immersive-${Date.now().toString(36)}`;
      adapter = await startRuntimeAdapter({
        evidenceDir,
        runRoot,
        runId,
        candidateMode,
        releaseVersion,
        releaseCache,
      });
      const ready = adapter.ready;
      check('runtime adapter reports the requested exact release version',
        ready.release?.version === releaseVersion, {
        requested: releaseVersion,
        reported: ready.release?.version ?? null,
      });
      check('installed release packages all match the requested version',
        ready.release?.packages !== undefined
        && Object.values(ready.release.packages).length > 0
        && Object.values(ready.release.packages).every((value) => value === releaseVersion),
        ready.release?.packages ?? null);
      check('release install recorded a lockfile hash',
        typeof ready.release?.lockfileHash === 'string'
        && /^[a-f0-9]{64}$/.test(ready.release.lockfileHash),
        ready.release?.lockfileHash ? `${ready.release.lockfileHash.slice(0, 12)}…` : null);
      check('runtime adapter emitted an HTTP URL from readiness',
        typeof ready.url === 'string' && ready.url.startsWith('http://'), safeEndpointLabel(ready.url));
      check('runtime adapter reports the requested candidate mode',
        (ready.candidateMode ?? 'none') === (candidateMode === 'none' ? 'none' : 'episode'),
        { requested: candidateMode, effective: ready.candidateMode });
      check('real `mebular serve` daemon reported by discovery',
        typeof ready.serve?.url === 'string' && Number(ready.serve?.port) > 0, ready.serve);
      check('real immersive sidecar ready from discovery',
        ready.sidecar?.state === 'ready'
        && ready.sidecar?.mode === 'immersive'
        && ready.sidecar?.capabilities?.ingest === true
        && ready.sidecar?.capabilities?.context === true, {
        state: ready.sidecar?.state,
        mode: ready.sidecar?.mode,
        capabilities: ready.sidecar?.capabilities,
      });
      check('runtime adapter runs on a run-scoped temp root',
        typeof ready.runDir === 'string'
        && resolve(ready.runDir).startsWith(resolve(runRoot)), {
        tempRoot: '<temp-root>',
        runDir: '<run-scoped-temp-home>',
      });

      const tempConfigPath = join(ready.runDir, 'mebular-home', 'config.json');
      const tempConfig = JSON.parse(await readFile(tempConfigPath, 'utf8'));
      check('temp home disables network, sync and semantic indexing',
        tempConfig.network?.enabled === false
        && tempConfig.sync?.autoSync === false
        && tempConfig.sync?.pushOnWrite === false
        && tempConfig.semantic?.enabled === false
        && tempConfig.memoryRuntime?.enabled === true, {
        networkEnabled: tempConfig.network?.enabled,
        syncAutoSync: tempConfig.sync?.autoSync,
        pushOnWrite: tempConfig.sync?.pushOnWrite,
        semanticEnabled: tempConfig.semantic?.enabled,
        memoryRuntimeEnabled: tempConfig.memoryRuntime?.enabled,
      });

      const healthResponse = await fetch(`${ready.url}/health`);
      const healthBody = await healthResponse.json().catch(() => null);
      check('GET /health 200 ready immersive runtime',
        healthResponse.status === 200
        && healthBody?.ok === true
        && healthBody?.runtime?.sidecar?.state === 'ready', {
        status: healthResponse.status,
        ok: healthBody?.ok,
        sidecarState: healthBody?.runtime?.sidecar?.state,
      });

      result.runtimeBridge = {
        transport: 'MemoryArena three endpoints -> installed `mebular serve` -> installed memory-runtime sidecar',
        release: {
          version: ready.release?.version ?? releaseVersion,
          packages: ready.release?.packages ?? null,
          lockfileHash: ready.release?.lockfileHash ?? null,
          installDir: '<release-install>',
        },
        adapterUrl: ready.url,
        runId: ready.runId,
        runDir: '<run-scoped-temp-home>',
        candidateMode: ready.candidateMode ?? candidateMode,
        serve: ready.serve,
        sidecar: {
          pid: ready.sidecar?.pid ?? null,
          parentPid: ready.sidecar?.parentPid ?? null,
          host: ready.sidecar?.host ?? null,
          port: ready.sidecar?.port ?? null,
          url: ready.sidecar?.url ?? null,
          healthUrl: ready.sidecar?.healthUrl ?? null,
          runtimeVersion: ready.sidecar?.runtimeVersion ?? null,
          apiVersion: ready.sidecar?.apiVersion ?? null,
          state: ready.sidecar?.state ?? null,
          mode: ready.sidecar?.mode ?? null,
          degraded: ready.sidecar?.degraded ?? null,
          capabilities: ready.sidecar?.capabilities ?? null,
        },
        health: {
          status: healthResponse.status,
          ok: healthBody?.ok ?? null,
          ready: healthBody?.runtime?.health?.ready ?? null,
          mode: healthBody?.runtime?.health?.mode ?? null,
        },
        startupEvidence: evidencePathLabel(join(adapter.artifactDir, 'runtime-startup.json'), repoRoot),
        requestEvidence: evidencePathLabel(join(adapter.artifactDir, 'requests.jsonl'), repoRoot),
        retrievalQuery: {
          maxChars: 2000,
          strategy: 'tail-preserving (keeps the official ### PROBLEM section)',
          note: 'The sidecar rejects /context queries over 2000 chars; the bridge bounds only the retrieval query, not the agent prompt.',
        },
      };
      result.isolation = {
        tempRoot: '<temp-root>',
        runtimeHome: '<temp-home>',
        networkEnabled: false,
        syncAutoSync: false,
        pushOnWrite: false,
        semanticEnabled: false,
        extractor: candidateMode === 'none' ? 'heuristic' : 'host',
        candidateMode,
        perUserThreads: true,
      };
    } else {
      adapter = await startAdapter({
        evidenceDir,
        runRoot,
        releaseVersion,
        releaseCache,
      });
      check('Mebular adapter ready', true, safeEndpointLabel(adapter.ready.url));
      check('MCP arm runs the requested exact release version',
        adapter.ready?.release?.version === releaseVersion, {
        requested: releaseVersion,
        reported: adapter.ready?.release?.version ?? null,
      });
    }

    const config = JSON.parse(await readFile(exampleConfig, 'utf8'));
    if (armSpec.baseline) {
      config.description = `MemoryArena Phys ${memoryArm} internal control (no official score)`;
    }
    const resultsDir = join(evidenceDir, 'results');
    await rm(resultsDir, { recursive: true, force: true });
    config.memory.base_url = adapter.ready.url;
    config.memory.memory_system_name = memorySystem;
    config.agent.base_url = smoke.agent.baseUrl;
    config.agent.model_name = smoke.agent.model;
    config.env.base_url = 'http://127.0.0.1:8001';
    config.env.env_config.base_url = smoke.judge.baseUrl;
    config.env.env_config.model_name = smoke.judge.model;
    config.task_specific.auto_eval_after_run = false;
    config.output.json_output_dir = resultsDir;
    // Keep the runnable config with absolute paths in the temporary work tree;
    // the committed copy is evidence-sanitized.
    const configPath = join(runRoot, 'phys_subset.json');
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await writeFile(
      join(evidenceDir, 'phys_subset.json'),
      `${JSON.stringify(sanitizeEvidenceValue(scrubPrivate(config), { repoRoot }), null, 2)}\n`,
      'utf8',
    );

    // The judge gets only the judge key; the task loop gets only the agent key.
    const judgeEnv = {
      ...roleEnv(smoke, 'judge', process.env),
      PYTHONPATH: officialRepo,
      MEMORYARENA_REQUEST_TIMEOUT_S: String(requestTimeoutSeconds),
      MEMORYARENA_REQUEST_RETRIES: String(requestRetries),
    };
    const envLog = join(evidenceDir, 'env-server.log');
    envChild = spawn(python, ['env/env_server.py'], {
      cwd: officialRepo,
      env: judgeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let envStdout = '';
    let envStderr = '';
    envChild.stdout.on('data', (chunk) => { envStdout += chunk.toString(); });
    envChild.stderr.on('data', (chunk) => { envStderr += chunk.toString(); });
    const up = await waitForHttp('http://127.0.0.1:8001/env/available', 60_000);
    if (!up) {
      await writeFile(
        envLog,
        redactSecrets(
          sanitizeEvidenceText(scrubPrivate(`${envStdout}\n${envStderr}`), { repoRoot }),
          secretValues,
        ),
        'utf8',
      );
      result.status = 'blocked';
      result.blockers.push({ code: 'environment_server_not_ready', message: 'official env_server.py did not become ready on 8001' });
      check('official env server ready', false);
      return await finish(result, evidenceDir, secretValues, checks, repoRoot);
    }
    check('official env server ready (internal judge)', true, safeEndpointLabel(smoke.judge.baseUrl));

    const agentEnv = {
      ...roleEnv(smoke, 'agent', process.env),
      PYTHONPATH: officialRepo,
      MEMORYARENA_REASONING_EFFORT: 'none',
      MEMORYARENA_REQUEST_TIMEOUT_S: String(requestTimeoutSeconds),
      MEMORYARENA_REQUEST_RETRIES: String(requestRetries),
    };
    const manifestPath = join(runRoot, 'subset-manifest.raw.json');
    const driverArgs = [
      subsetDriver,
      '--repo', officialRepo,
      '--config', configPath,
      '--max-papers', String(maxPapers),
      '--max-subtasks', String(maxSubtasks),
      '--timeout-seconds', String(paperTimeoutSeconds),
      '--memory-arm', memoryArm,
      '--release-version', releaseVersion,
      '--manifest', manifestPath,
    ];
    for (const selector of paperSelectors) driverArgs.push('--paper', selector);
    appendTaskSelectionArgs(driverArgs, { taskSelectors, subtaskIndices });
    if (fullValidManifest) {
      driverArgs.push('--task-manifest', taskManifestPath);
    }

    const runLog = join(evidenceDir, 'subset-eval.log');
    const driver = await run(python, driverArgs, {
      cwd: officialRepo,
      env: agentEnv,
      timeoutMs: overallTimeoutMs,
    });
    const driverTimedOut = driver.code === null && driver.signal === 'SIGKILL';
    await writeFile(
      runLog,
      redactSecrets(
        sanitizeEvidenceText(
          scrubPrivate(
            `# command\n${python} ${driverArgs.join(' ')}\n# exit ${driver.code} signal ${driver.signal}\n`
            + `# timedOut ${driverTimedOut}\n# stdout\n${driver.stdout}\n# stderr\n${driver.stderr}\n`,
          ),
          { repoRoot },
        ),
        secretValues,
      ),
      'utf8',
    );
    await writeFile(
      envLog,
      redactSecrets(
        sanitizeEvidenceText(scrubPrivate(`${envStdout}\n${envStderr}`), { repoRoot }),
        secretValues,
      ),
      'utf8',
    );
    if (armSpec.baseline && adapter.stderr().trim().length > 0) {
      await writeFile(
        join(evidenceDir, 'baseline-adapter.log'),
        redactSecrets(
          sanitizeEvidenceText(scrubPrivate(adapter.stderr()), { repoRoot }),
          secretValues,
        ),
        'utf8',
      );
    }
    check('subset driver exited 0', driver.code === 0, `exit=${driver.code}`);

    if (memoryArm === 'immersive-runtime') {
      await sanitizeRuntimeArtifacts(adapter.artifactDir, { repoRoot, secretValues });
      const runtimeStderr = adapter.stderr();
      if (runtimeStderr.trim().length > 0) {
        await writeFile(
          join(evidenceDir, 'runtime-adapter.log'),
          redactSecrets(
            sanitizeEvidenceText(scrubPrivate(runtimeStderr), { repoRoot }),
            secretValues,
          ),
          'utf8',
        );
      }
      const productionStoreAfter = await productionStoreSnapshot();
      const productionStoreUntouched = sameStoreSnapshot(productionStoreBefore, productionStoreAfter);
      result.isolation.productionStoreUntouched = productionStoreUntouched;
      result.isolation.productionStoreBefore = productionStoreBefore;
      result.isolation.productionStoreAfter = productionStoreAfter;
      check('production Mebular store was not written', productionStoreUntouched, {
        before: productionStoreBefore,
        after: productionStoreAfter,
      });
      const requestLog = join(adapter.artifactDir, 'requests.jsonl');
      const requestLines = existsSync(requestLog)
        ? (await readFile(requestLog, 'utf8')).split('\n').filter((line) => line.trim().length > 0)
        : [];
      const requestEntries = requestLines.map((line) => JSON.parse(line));
      check('runtime bridge recorded initialize/add/wrap requests',
        ['/memory/initialize', '/memory/add', '/memory/wrap_user_prompt']
          .every((path) => requestEntries.some((entry) => entry.path === path)), {
        requests: requestEntries.length,
        paths: [...new Set(requestEntries.map((entry) => entry.path))],
      });
      const addEntries = requestEntries.filter((entry) => entry.path === '/memory/add');
      const wrapEntries = requestEntries.filter((entry) => entry.path === '/memory/wrap_user_prompt');
      const storedCounts = addEntries.map((entry) => entry.response?.body?.response?.stored ?? 0);
      const blockCounts = wrapEntries.map((entry) => entry.bridge_calls?.[0]?.blocks ?? 0);
      const extractionKinds = [...new Set(addEntries.map(
        (entry) => entry.response?.body?.response?.extraction?.extractor ?? null,
      ))];
      result.memoryFlow = {
        addRequests: addEntries.length,
        wrapRequests: wrapEntries.length,
        storedCounts,
        blockCounts,
        extractionKinds,
      };
      if (candidateMode !== 'none') {
        check('host episode candidates stored as records',
          addEntries.length > 0 && storedCounts.every((count) => count > 0), {
          storedCounts,
          extractionKinds,
        });
        console.log(`  · context blocks per wrap: ${JSON.stringify(blockCounts)}`);
      }
    }

    let manifest = null;
    if (existsSync(manifestPath)) {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      result.manifestPath = join(evidenceDir, 'subset-manifest.json');
      result.subset.papers = manifest.subset?.papers ?? [];
      result.subset.completedPapers = manifest.completedPapers;
      result.subset.memorizedSubtasks = manifest.memorizedSubtasks;
      result.subset.durationSeconds = manifest.durationSeconds;
      result.subset.contextPolicy = manifest.subset?.context_policy ?? null;
      result.subset.contextCounts = manifest.subset?.context_counts ?? null;
      result.subset.resultSetComplete = manifest.resultSetComplete === true;
      result.driver = {
        status: manifest.status,
        releaseVersion: manifest.releaseVersion ?? null,
        evalDurationSeconds: manifest.evalDurationSeconds,
        failure: manifest.failure ?? null,
        papers: manifest.papers,
      };
      const safeManifest = sanitizeEvidenceValue(scrubPrivate(manifest), { repoRoot });
      await writeFile(
        join(evidenceDir, 'subset-manifest.json'),
        redactSecrets(`${JSON.stringify(safeManifest, null, 2)}\n`, secretValues),
        'utf8',
      );
      check('subset manifest recorded (paper/subtask ids)', true, `${manifest.subset?.papers?.length ?? 0} paper(s)`);
      if (fullValidManifest) {
        check('Python evidence pins the selected manifest and committed audit',
          manifest.subset?.task_manifest_sha256 === fullValidManifest.manifestSha256
          && manifest.subset?.audit_sha256 === fullValidManifest.auditSha256, {
          manifestSha256: fullValidManifest.manifestSha256,
          auditSha256: fullValidManifest.auditSha256,
        });
      }
    } else {
      check('subset manifest recorded (paper/subtask ids)', false, 'missing');
    }

    const completion = evaluateSubsetCompletion(driver.code, manifest);
    const subsetComplete = completion.complete;
    check('every planned paper completed with exact official result lines', subsetComplete, {
      planned: completion.planned,
      completed: completion.completed,
      resultSetComplete: completion.resultSetComplete,
    });

    // Never expose an eval summary from an error/timeout/skip/partial run, even
    // if a stale or partially written all_results.json happens to exist.
    const evalResult = subsetComplete
      ? await readAllResults(join(resultsDir, memorySystem))
      : null;
    if (evalResult) {
      result.evalSummary = evalResult.data;
      result.evalSummaryPath = evalResult.path;
      check('official eval produced all_results.json', true, `${Object.keys(evalResult.data).length} keys`);
    } else {
      check(
        'official eval produced all_results.json',
        false,
        subsetComplete ? 'missing' : 'withheld because the planned subset did not complete',
      );
    }

    if (subsetComplete && evalResult) {
      result.status = 'completed';
    } else {
      result.status = 'failed';
      result.failure = manifest?.failure
        ?? (driverTimedOut ? `subset driver exceeded ${overallTimeoutMs} ms` : 'subset driver did not complete official eval');
      if (driverTimedOut) {
        result.blockers.push({ code: 'subset_timeout', message: `subset driver exceeded ${overallTimeoutMs} ms` });
      }
    }

    result.finishedAt = new Date().toISOString();
    return await finish(result, evidenceDir, secretValues, checks, repoRoot);
  } catch (error) {
    result.status = 'failed';
    result.failure = String(error?.message ?? error);
    result.finishedAt = new Date().toISOString();
    console.error(`\nFAIL: ${result.failure}`);
    return await finish(result, evidenceDir, secretValues, checks, repoRoot);
  } finally {
    if (adapter) {
      adapter.child.kill('SIGTERM');
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => {
          adapter.child.kill('SIGKILL');
          resolvePromise();
        }, 10_000);
        adapter.child.once('exit', () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
    }
    if (envChild) envChild.kill('SIGTERM');
    await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function writeEvidence(result, evidenceDir, secretValues, repoRoot) {
  result.finishedAt ??= new Date().toISOString();
  result.evidenceDir = evidencePathLabel(evidenceDir, repoRoot);
  const hydrated = sanitizeEvidenceValue(scrubPrivate(result), { repoRoot });
  await writeFile(
    join(evidenceDir, 'subset-eval.json'),
    redactSecrets(`${JSON.stringify(hydrated, null, 2)}\n`, secretValues),
    'utf8',
  );
}

async function finish(result, evidenceDir, secretValues, checks, repoRoot) {
  result.checks = checks;
  await writeEvidence(result, evidenceDir, secretValues, repoRoot);
  try {
    const hygiene = await assertEvidenceHygiene(evidenceDir);
    console.log(`  ✓ evidence hygiene（${hygiene.files} files, no absolute local paths）`);
    const tokenHygiene = await assertNoTokenEvidence(evidenceDir);
    console.log(`  ✓ evidence token hygiene（${tokenHygiene.files} files, no credentials）`);
  } catch (error) {
    console.error(`\n✗ ${String(error?.message ?? error)}`);
    result.status = 'failed';
    result.failure = 'evidence_hygiene_failed';
    await writeEvidence(result, evidenceDir, secretValues, repoRoot);
    return 1;
  }
  const passed = checks.every((entry) => entry.ok) && result.status === 'completed';
  console.log(`\n${result.status.toUpperCase()}: ${result.failure ?? 'official eval written'}`);
  return passed ? 0 : 1;
}

const code = await main();
process.exit(code);
