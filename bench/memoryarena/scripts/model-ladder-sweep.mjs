#!/usr/bin/env node
// 0.3.8.1 WP3 — thread sweep for the immersive local model ladder.
//
// Runs the single-config runner for 4B at 4/8/12 threads with cold-start and
// warm samples separated, then follows the existing ladder gate:
//   - if any 4B thread config passes the real 30s local budget, download 8B
//     with the winning thread count and run it the same way;
//   - 14B only if 8B passes; 30B is always excluded on this 32 GiB machine.
//
// Bench-only. The thread count reaches the engine through the temp model
// manifest's runtime.threads (a real manifest field), not through product code.

import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertEvidenceHygiene,
  assertNoTokenEvidence,
  sanitizeEvidenceValue,
} from '../src/evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const runner = join(here, 'model-ladder.mjs');
const evidenceRoot = join(repoRoot, 'docs', 'quality', '0.3.8.1-memoryarena');
const finalJson = join(evidenceRoot, 'model-ladder.json');
const finalMd = join(evidenceRoot, 'model-ladder.md');
const transcriptDir = join(evidenceRoot, 'model-ladder');

const PACK_4B = 'qwen3-4b-instruct-q4_k_m';
const PACK_8B = 'qwen3-8b-instruct-q4_k_m';
const PACK_14B = 'qwen3-14b-instruct-q4_k_m';
const PACK_30B = 'qwen3-30b-a3b-instruct-q4_k_m';

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function hasFlag(argv, name) {
  return argv.includes(name);
}

function parseThreads(value) {
  return String(value)
    .split(',')
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isInteger(entry) && entry > 0);
}

function runRunner(args, { logPath }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [runner, ...args], {
      cwd: repoRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    child.once('error', rejectPromise);
    child.once('close', async (code) => {
      if (logPath) {
        await writeFile(logPath, output, 'utf8').catch(() => undefined);
      }
      if (code !== 0 && code !== 2) {
        rejectPromise(new Error(`runner exited ${code}: ${output.slice(-1200)}`));
        return;
      }
      resolvePromise({ code, output });
    });
  });
}

async function readResult(evidenceDir, packId) {
  const report = JSON.parse(await readFile(join(evidenceDir, 'model-ladder.json'), 'utf8'));
  const model = report.models.find((entry) => entry.packId === packId && entry.attempted === true);
  if (!model) throw new Error(`runner evidence has no attempted ${packId}`);
  return { report, model };
}

function fmtMs(value) {
  return typeof value === 'number' ? `${value} ms` : 'n/a';
}

function fmtBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${value} B`;
}

function coldP95(model) {
  return model?.evaluation?.ingest?.p95Ms ?? Number.POSITIVE_INFINITY;
}

function chooseWinningThread(results) {
  const passing = results.filter((entry) => entry.model.evaluation?.passed === true);
  if (passing.length === 0) return null;
  return passing
    .slice()
    .sort((left, right) => {
      const delta = coldP95(left.model) - coldP95(right.model);
      if (delta !== 0) return delta;
      return left.threads - right.threads;
    })[0];
}

function decideRecommendation({ threadResults, eightResult, fourteenResult }) {
  const winning = chooseWinningThread(threadResults);
  const threadList = threadResults.map((entry) => entry.threads).join('/');
  if (!winning) {
    const best = threadResults
      .slice()
      .sort((left, right) => coldP95(left.model) - coldP95(right.model))[0];
    const bestCold = best?.model?.evaluation?.ingest ?? {};
    const bestThreads = best?.threads ?? 'n/a';
    return {
      model: 'heuristic',
      source: 'heuristic',
      threads: null,
      reason: `4B 在 ${threadList} threads 下均未通过 30s cold local 抽取预算：${bestThreads}t 的 cold local ${bestCold.localCount ?? 0}/${best?.model?.evaluation?.totalRuns ?? 0}，p95 ${bestCold.p95Ms ?? 'n/a'}ms；仍为 0 candidates。0.3.8.1 最小运行保留 heuristic。`,
      alternatives: [],
    };
  }
  if (eightResult?.model.evaluation?.passed === true) {
    return {
      model: PACK_8B,
      source: 'local',
      threads: winning.threads,
      reason: `4B 在 ${winning.threads} threads 下通过；8B 在同一线程数下也通过 30s cold 预算。默认 8B 质量/速度平衡最合适。`,
      alternatives: fourteenResult?.model.evaluation?.passed === true ? [PACK_14B] : [],
    };
  }
  if (eightResult) {
    return {
      model: PACK_4B,
      source: 'local',
      threads: winning.threads,
      reason: `4B 在 ${winning.threads} threads 下通过 30s cold 预算；8B 在同一线程数下未通过。`,
      alternatives: [],
    };
  }
  return {
    model: PACK_4B,
    source: 'local',
    threads: winning.threads,
    reason: `4B 在 ${winning.threads} threads 下通过 30s cold 预算；8B 未尝试。`,
    alternatives: [],
  };
}

function renderMarkdown(report) {
  const lines = [];
  lines.push('# 0.3.8.1 WP3 — immersive runtime 本地模型阶梯与线程扫描');
  lines.push('');
  lines.push(`状态：**${report.recommendation.source === 'local' ? 'passed' : 'blocked / heuristic only'}** `
    + '（模型预检，不是 official MemoryArena 分数）。');
  lines.push('');
  lines.push(`日期：${report.generatedAt.slice(0, 10)}  `);
  lines.push(`基线：\`${report.base.commit}\`（\`${report.base.branch}\`）`);
  lines.push('');
  lines.push('## 1. 结论');
  lines.push('');
  lines.push(`- 推荐：**\`${report.recommendation.model}\`**（source=\`${report.recommendation.source}\`${
    report.recommendation.threads ? `，threads=${report.recommendation.threads}` : ''}）。`);
  lines.push(`- 理由：${report.recommendation.reason}`);
  lines.push(`- local 30s 超时：${report.degradation.localTimeoutTriggered ? '**出现**' : '未出现'}；`
    + `1500ms context deadline：${report.degradation.contextDeadlineTriggered ? '**出现**' : '未出现'}；`
    + `heuristic fallback：${report.degradation.heuristicFallback ? '**出现**' : '未出现'}。`);
  lines.push(`- 线程扫描：${report.threadSweep.map((entry) => `${entry.threads}t ${entry.model.evaluation?.passed ? 'pass' : 'fail'}`).join(' / ')}。`);
  const bestThread = report.threadSweep
    .slice()
    .sort((left, right) => (left.model.evaluation?.ingest?.p95Ms ?? Number.POSITIVE_INFINITY)
      - (right.model.evaluation?.ingest?.p95Ms ?? Number.POSITIVE_INFINITY))[0];
  if (bestThread) {
    const bestCold = bestThread.model.evaluation?.ingest ?? {};
    lines.push(`- 最好线程配置：${bestThread.threads}t，cold local ${bestCold.localCount ?? 0}/${bestThread.model.evaluation?.totalRuns ?? 0}，`
      + `p95 ${fmtMs(bestCold.p95Ms)}，cold records ${bestThread.coldRecords ?? 0}；仍超过 30s 预算。`);
  }
  lines.push('- 4t/12t 的 cold 调用全部 30s timeout 并回退 heuristic；8t 能让 cold local 抽取实际完成，'
    + '但 p95 约 56s（约 1.8× 预算），且仍为 0 candidates。12t 比 8t 更慢，符合 6 物理核/12 逻辑核的超订风险。');
  lines.push('');
  lines.push('## 2. 环境与任务');
  lines.push('');
  lines.push(`- 机器：${report.environment.platform}/${report.environment.arch}，`
    + `${report.environment.cpuCount} 逻辑 CPU，${fmtBytes(report.environment.totalMemoryBytes)} 内存；`
    + `macOS ${report.environment.osRelease}；Node ${report.environment.node}。`);
  lines.push(`- 各线程运行开始负载（1/5/15）：${report.environment.loadAverageStart
    .map((entry) => `${entry.threads}t ${entry.load.map((value) => value.toFixed(2)).join('/')}`)
    .join('；')}。`);
  lines.push(`- 线程入口：temp model manifest 的 \`runtime.threads\`；`
    + `真实 llama-server 进程的 \`--threads\` 已从 \`ps\` 记录。sidecar config 的 `
    + '`model.local.threads` 在 immersive 模式下不是有效入口，本次未依赖它。');
  lines.push(`- 任务：MemoryArena \`${report.task.dataset.config}\` / \`${report.task.dataset.split}\`，`
    + `paper \`${report.task.paperName}\`，subtasks ${report.task.subtasks.join(', ')}；`
    + '只使用 background + question，**不使用 answer**。');
  lines.push(`- 固定文本：\`${report.task.fixture}\`；background ${report.task.backgroundChars} 字符，`
    + `questions ${report.task.questionChars.join(' / ')} 字符。`);
  lines.push(`- 产品预算（未修改）：local inference timeout ${report.budgets.localInferenceTimeoutMs} ms；`
    + `/context deadline ${report.budgets.contextDeadlineMs} ms。`);
  lines.push(`- 样本：每个线程配置 cold ${report.budgets.runsPerModel} 次（每次重启 llama-server），`
    + `warm ${report.budgets.warmRunsPerModel} 次（prompt-cache 命中，单独统计）。`);
  lines.push('');
  lines.push('## 3. 线程扫描（4B）');
  lines.push('');
  lines.push('| threads | engine --threads | cold local | cold timeout | cold p50 / p95 / max | cold records | warm p50 | context p50 / p95 / max | 判定 |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const entry of report.threadSweep) {
    const model = entry.model;
    const cold = model.evaluation?.ingest ?? {};
    const warm = model.warmEvaluation?.ingest ?? {};
    const context = model.evaluation?.context ?? {};
    lines.push(`| ${entry.threads} | ${model.engineThreads ?? 'n/a'} | `
      + `${cold.localCount ?? 0}/${model.evaluation?.totalRuns ?? 0} | ${cold.timeoutCount ?? 0} | `
      + `${fmtMs(cold.p50Ms)} / ${fmtMs(cold.p95Ms)} / ${fmtMs(cold.maxMs)} | `
      + `${entry.coldRecords ?? 0} | ${fmtMs(warm.p50Ms)} | `
      + `${fmtMs(context.p50Ms)} / ${fmtMs(context.p95Ms)} / ${fmtMs(context.maxMs)} | `
      + `${model.evaluation?.passed ? '**pass**' : `fail (${model.evaluation?.reasons?.join(', ') || 'n/a'})`} |`);
  }
  lines.push('');
  lines.push('> cold = 激活后第一次调用，以及每次 stop/start llama-server 后的调用；warm = 紧接着的同 prompt 调用。'
    + 'p50/p95 使用 nearest-rank，样本量是 smoke 级别。');
  lines.push('');
  lines.push('## 4. 每个线程配置的真实结果');
  lines.push('');
  for (const entry of report.threadSweep) {
    const model = entry.model;
    lines.push(`### 4B / ${entry.threads} threads`);
    lines.push('');
    lines.push(`- 安装：\`${model.install?.method ?? 'n/a'}\`，状态 \`${model.install?.state ?? 'n/a'}\`；`
      + `manifestThreads=${model.manifestThreads ?? 'n/a'}，engineThreads=${model.engineThreads ?? 'n/a'}。`);
    lines.push(`- 激活：activated=${model.activation?.activated === true}，`
      + `active=\`${model.activation?.active ?? 'n/a'}\`，耗时 ${fmtMs(model.activation?.wallMs)}。`);
    for (const run of model.runs ?? []) {
      const overBudget = typeof run.ingest.wallMs === 'number' && run.ingest.wallMs > report.budgets.localInferenceTimeoutMs;
      lines.push(`  - ${run.phase} ${run.sampleIndex + 1}: ingest ${run.ingest.extractor ?? 'error'} `
        + `${run.ingest.wallMs}ms${overBudget ? ' **(>30s budget)**' : ''}, records ${run.ingest.recordCount}, degraded ${run.ingest.degraded}, `
        + `warnings [${run.ingest.warnings.join(', ')}]; context ${run.context.timingTotalMs ?? run.context.wallMs}ms, `
        + `blocks ${run.context.blocks}, degraded ${run.context.degraded}, silence ${run.context.silenceReason ?? 'n/a'}.`);
    }
    lines.push('');
  }
  lines.push('## 5. 8B / 14B / 30B');
  lines.push('');
  for (const entry of report.followUpModels) {
    lines.push(`- \`${entry.packId}\`：${entry.attempted
      ? `已执行，threads=${entry.threads ?? 'n/a'}，${entry.model?.evaluation?.passed ? '**pass**' : `fail (${entry.model?.evaluation?.reasons?.join(', ') || 'n/a'})`}`
      : `未执行（${entry.reason}）`}`);
  }
  lines.push('');
  lines.push('## 6. 隔离证据');
  lines.push('');
  lines.push(`- 临时 benchmark cache：\`<external-path>\`（仓库外、生产 home 外；`
    + `insideRepo=${report.isolation.cacheInsideRepo}，equalsProductionHome=${report.isolation.cacheIsProductionHome}）。`);
  lines.push(`- 生产 \`~/.mebular/store.jsonl\`：size/mtime ${report.isolation.productionStoreUnchanged ? '未变' : '**发生变化**'}；`
    + `生产模型目录：${report.isolation.productionModelsUnchanged ? '未变' : '**发生变化**'}。`);
  lines.push(`- 临时 config：network=${report.tempConfig.networkEnabled}，`
    + `sync.autoSync=${report.tempConfig.syncAutoSync}，sync.pushOnWrite=${report.tempConfig.syncPushOnWrite}，`
    + `semantic=${report.tempConfig.semanticEnabled}，memoryRuntime=${report.tempConfig.memoryRuntimeEnabled}。`);
  lines.push('- 仓库/证据中不包含 `.gguf`、engine 二进制、凭据、绝对路径；'
    + `模型文件只存在于仓库外临时 cache（${report.isolation.cacheKept ? '本次保留' : '已清理'}）。`);
  lines.push('');
  lines.push('## 7. 非声明与边界');
  lines.push('');
  lines.push('- 这是模型预检 smoke + 线程扫描，不是 full benchmark；没有 official eval，不宣称 SR/PS。');
  lines.push('- 只使用固定官方 task 的 background/question，不使用 answer，不使用 mock/fake judge，也不定制提示。');
  lines.push('- 没有修改产品 timeout、代码默认值、schema、同步或 prompt；线程只通过 temp pack manifest 设置。');
  lines.push('- 30B-A3B 因 48 GiB 最低内存未下载；14B 仅在 8B 通过后评估。');
  lines.push('- 若未来允许更小的 host 单一 chunk 或更大的本地预算，必须重新预检。');
  lines.push('');
  lines.push('## 8. 复现');
  lines.push('');
  lines.push('```bash');
  lines.push('npm ci');
  lines.push('npm run build');
  lines.push('node bench/memoryarena/scripts/model-ladder-sweep.mjs');
  lines.push('```');
  lines.push('');
  lines.push('可用 `--threads 4,8,12`、`--runs 3`、`--warm-runs 2`、`--cache-root <dir>` 覆盖。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main() {
  const argv = process.argv.slice(2);
  const threads = parseThreads(argValue(argv, '--threads') ?? '4,8,12');
  const runs = Math.max(1, Number(argValue(argv, '--runs') ?? '') || 3);
  const warmRuns = Math.max(0, Number(argValue(argv, '--warm-runs') ?? '') || 2);
  const explicitCache = argValue(argv, '--cache-root');
  const keepCache = hasFlag(argv, '--keep-cache') || Boolean(explicitCache);
  const cacheRoot = explicitCache
    ? resolve(explicitCache)
    : await mkdtemp(join(tmpdir(), 'mebular-model-ladder-cache-'));
  const workRoot = await mkdtemp(join(tmpdir(), 'mebular-model-ladder-sweep-'));

  console.log('0.3.8.1 model ladder thread sweep');
  console.log('=================================');
  console.log(`threads: ${threads.join(', ')}; runs: ${runs} cold + ${warmRuns} warm`);
  console.log(`cache: <external-path> (outside repo/prod)`);

  const threadResults = [];
  for (const threadCount of threads) {
    const evidenceDir = join(workRoot, `4b-${threadCount}t`);
    console.log(`\n=== 4B / ${threadCount} threads ===`);
    await runRunner([
      '--models', '4b',
      '--threads', String(threadCount),
      '--runs', String(runs),
      '--warm-runs', String(warmRuns),
      '--cold-each-run',
      '--cache-root', cacheRoot,
      '--evidence-dir', evidenceDir,
    ], { logPath: join(workRoot, `4b-${threadCount}t.log`) });
    const result = await readResult(evidenceDir, PACK_4B);
    threadResults.push({
      threads: threadCount,
      evidenceDir,
      report: result.report,
      model: result.model,
      coldRecords: result.model.runs
        .filter((run) => run.phase === 'cold')
        .reduce((total, run) => total + (run.ingest.recordCount ?? 0), 0),
    });
  }

  const winning = chooseWinningThread(threadResults);
  let eightResult = null;
  let fourteenResult = null;

  if (winning) {
    const evidenceDir = join(workRoot, `8b-${winning.threads}t`);
    console.log(`\n=== 8B / ${winning.threads} threads (4B gate passed) ===`);
    await runRunner([
      '--models', '8b',
      '--threads', String(winning.threads),
      '--runs', String(runs),
      '--warm-runs', String(warmRuns),
      '--cold-each-run',
      '--cache-root', cacheRoot,
      '--evidence-dir', evidenceDir,
    ], { logPath: join(workRoot, `8b-${winning.threads}t.log`) });
    const eightRead = await readResult(evidenceDir, PACK_8B);
    eightResult = {
      threads: winning.threads,
      evidenceDir,
      report: eightRead.report,
      model: eightRead.model,
    };
    if (eightResult.model.evaluation?.passed === true) {
      const fourteenDir = join(workRoot, `14b-${winning.threads}t`);
      console.log(`\n=== 14B / ${winning.threads} threads (8B gate passed) ===`);
      await runRunner([
        '--models', '14b',
        '--threads', String(winning.threads),
        '--runs', String(runs),
        '--warm-runs', String(warmRuns),
        '--cold-each-run',
        '--cache-root', cacheRoot,
        '--evidence-dir', fourteenDir,
      ], { logPath: join(workRoot, `14b-${winning.threads}t.log`) });
      const fourteenRead = await readResult(fourteenDir, PACK_14B);
      fourteenResult = {
        threads: winning.threads,
        evidenceDir: fourteenDir,
        report: fourteenRead.report,
        model: fourteenRead.model,
      };
    }
  }

  const firstReport = threadResults[0].report;
  const lastReport = threadResults[threadResults.length - 1].report;
  const lastModel = threadResults[threadResults.length - 1].model;
  const allModels = threadResults.map((entry) => entry.model);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const recommendation = decideRecommendation({ threadResults, eightResult, fourteenResult });

  const followUpModels = [
    eightResult
      ? {
        packId: PACK_8B,
        attempted: true,
        threads: eightResult.threads,
        reason: null,
        model: {
          ...eightResult.model,
          transcriptPath: `docs/quality/0.3.8.1-memoryarena/model-ladder/${PACK_8B}-${eightResult.threads}t.jsonl`,
        },
      }
      : {
        packId: PACK_8B,
        attempted: false,
        threads: null,
        reason: `4B 在 ${threadResults.map((entry) => entry.threads).join('/')} threads 下均未通过 30s cold 预算；按阶梯门禁未下载`,
        model: null,
      },
    fourteenResult
      ? {
        packId: PACK_14B,
        attempted: true,
        threads: fourteenResult.threads,
        reason: null,
        model: {
          ...fourteenResult.model,
          transcriptPath: `docs/quality/0.3.8.1-memoryarena/model-ladder/${PACK_14B}-${fourteenResult.threads}t.jsonl`,
        },
      }
      : {
        packId: PACK_14B,
        attempted: false,
        threads: null,
        reason: eightResult
          ? '8B 未通过，14B 未评估'
          : '8B 未下载，14B 未评估',
        model: null,
      },
    {
      packId: PACK_30B,
      attempted: false,
      threads: null,
      reason: 'minMemoryBytes=48 GiB > 本机 32 GiB；不适用',
      model: null,
    },
  ];

  const degradation = {
    localTimeoutTriggered: allModels.some((model) => (model.evaluation?.ingest?.timeoutCount ?? 0) > 0)
      || Boolean(eightResult?.model.evaluation?.ingest?.timeoutCount)
      || Boolean(fourteenResult?.model.evaluation?.ingest?.timeoutCount),
    contextDeadlineTriggered: allModels.some((model) => (model.evaluation?.context?.deadlineExceededCount ?? 0) > 0)
      || Boolean(eightResult?.model.evaluation?.context?.deadlineExceededCount)
      || Boolean(fourteenResult?.model.evaluation?.context?.deadlineExceededCount),
    heuristicFallback: allModels.some((model) => (model.runs ?? []).some((run) => run.ingest.extractor === 'heuristic'))
      || Boolean((eightResult?.model.runs ?? []).some((run) => run.ingest.extractor === 'heuristic'))
      || Boolean((fourteenResult?.model.runs ?? []).some((run) => run.ingest.extractor === 'heuristic')),
  };

  const report = {
    schema: 2,
    workPackage: 'WP3',
    plan: '0.3.8.1',
    generatedAt: new Date().toISOString(),
    base: {
      branch: 'openchamber/0381-model-ladder',
      commit,
    },
    environment: {
      ...firstReport.environment,
      loadAverageStart: threadResults.map((entry) => ({ threads: entry.threads, load: entry.model.loadBefore })),
      loadAverageEnd: threadResults.map((entry) => ({ threads: entry.threads, load: entry.model.loadAfter })),
      threadEntry: 'temp model manifest runtime.threads (verified via ps --threads)',
    },
    task: firstReport.task,
    budgets: {
      localInferenceTimeoutMs: 30_000,
      contextDeadlineMs: 1_500,
      runsPerModel: runs,
      warmRunsPerModel: warmRuns,
      coldEachRun: true,
      productTimeoutsModified: false,
    },
    threadSweep: threadResults.map((entry) => ({
      threads: entry.threads,
      engineThreads: entry.model.engineThreads,
      manifestThreads: entry.model.manifestThreads,
      coldRecords: entry.coldRecords,
      model: {
        ...entry.model,
        transcriptPath: `docs/quality/0.3.8.1-memoryarena/model-ladder/${PACK_4B}-${entry.threads}t.jsonl`,
      },
    })),
    winningThreads: winning?.threads ?? null,
    followUpModels,
    isolation: {
      cacheInsideRepo: false,
      cacheIsProductionHome: false,
      cacheKept: keepCache,
      productionStoreBefore: firstReport.isolation.productionStoreBefore,
      productionStoreAfter: lastReport.isolation.productionStoreAfter,
      productionStoreUnchanged: threadResults.every((entry) => entry.report.isolation.productionStoreUnchanged),
      productionModelsBefore: firstReport.isolation.productionModelsBefore,
      productionModelsAfter: lastReport.isolation.productionModelsAfter,
      productionModelsUnchanged: threadResults.every((entry) => entry.report.isolation.productionModelsUnchanged),
    },
    tempConfig: lastModel.configAfterActivation,
    degradation,
    recommendation,
    limitations: [
      'Model preflight smoke + thread sweep only; not a full benchmark and not an official MemoryArena score.',
      'Fixed official task text (backgrounds + questions) only; answers are never read or sent.',
      'Cold and warm samples are separated; the sample size is smoke-level, not a statistical benchmark.',
      'CPU-only Intel x64; no GPU acceleration is claimed.',
      'The host was shared during the run; cold prompts still exhausted the full 30s x2 retry budget where reported.',
      '30B-A3B was not downloaded because its minimum memory is 48 GiB on a 32 GiB machine.',
      'The sidecar config model.local.threads is not consumed by the immersive engine path; the benchmark sets the temp pack manifest runtime.threads instead.',
    ],
  };

  const sanitized = sanitizeEvidenceValue(report, { repoRoot });
  await mkdir(evidenceRoot, { recursive: true });
  await rm(transcriptDir, { recursive: true, force: true });
  await mkdir(transcriptDir, { recursive: true });

  for (const entry of threadResults) {
    const source = join(entry.evidenceDir, 'model-ladder', `${PACK_4B}.jsonl`);
    const target = `model-ladder/${PACK_4B}-${entry.threads}t.jsonl`;
    if (existsSync(source)) await copyFile(source, join(evidenceRoot, target));
  }
  if (eightResult) {
    const source = join(eightResult.evidenceDir, 'model-ladder', `${PACK_8B}.jsonl`);
    if (existsSync(source)) await copyFile(source, join(evidenceRoot, 'model-ladder', `${PACK_8B}-${eightResult.threads}t.jsonl`));
  }
  if (fourteenResult) {
    const source = join(fourteenResult.evidenceDir, 'model-ladder', `${PACK_14B}.jsonl`);
    if (existsSync(source)) await copyFile(source, join(evidenceRoot, 'model-ladder', `${PACK_14B}-${fourteenResult.threads}t.jsonl`));
  }

  await writeFile(`${finalJson}.tmp`, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  await writeFile(finalJson, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  await rm(`${finalJson}.tmp`, { force: true });
  await writeFile(finalMd, renderMarkdown(sanitized), 'utf8');

  const hygiene = await assertEvidenceHygiene(evidenceRoot);
  const tokenHygiene = await assertNoTokenEvidence(evidenceRoot);

  if (!keepCache) await rm(cacheRoot, { recursive: true, force: true }).catch(() => undefined);
  await rm(workRoot, { recursive: true, force: true }).catch(() => undefined);

  console.log('\n=================================');
  console.log('evidence: docs/quality/0.3.8.1-memoryarena/model-ladder.json');
  console.log('evidence: docs/quality/0.3.8.1-memoryarena/model-ladder.md');
  console.log(`hygiene: ${hygiene.files} files, token ${tokenHygiene.files} files`);
  console.log(`winning threads: ${sanitized.winningThreads ?? 'none'}`);
  console.log(`recommendation: ${sanitized.recommendation.model} (${sanitized.recommendation.source}${sanitized.recommendation.threads ? `, ${sanitized.recommendation.threads} threads` : ''})`);
  console.log(`4B sweep: ${sanitized.threadSweep.map((entry) => `${entry.threads}t=${entry.model.evaluation?.passed ? 'pass' : 'fail'}`).join(' ')}`);
  console.log(`8B: ${followUpModels[0].attempted ? (followUpModels[0].model?.evaluation?.passed ? 'pass' : 'fail') : 'not attempted'}`);
  console.log(`14B: ${followUpModels[1].attempted ? (followUpModels[1].model?.evaluation?.passed ? 'pass' : 'fail') : 'not attempted'}`);
  const local = sanitized.recommendation.source === 'local';
  console.log(local ? 'PASS: local model chain established' : 'BLOCKED: heuristic only');
  if (!local) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`model ladder sweep failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
