# 0.3.8.1 WP3 — immersive runtime 本地模型阶梯与线程扫描

状态：**blocked / heuristic only** （模型预检，不是 official MemoryArena 分数）。

日期：2026-12-03  
基线：`53065880d8bf917b0988f16ab7526d6a6c70516d`（`openchamber/0381-model-ladder`）

## 1. 结论

- 推荐：**`heuristic`**（source=`heuristic`）。
- 理由：4B 在 4/8/12 threads 下均未通过 30s cold local 抽取预算：8t 的 cold local 3/3，p95 56389ms；仍为 0 candidates。0.3.8.1 最小运行保留 heuristic。
- local 30s 超时：**出现**；1500ms context deadline：未出现；heuristic fallback：**出现**。
- 线程扫描：4t fail / 8t fail / 12t fail。
- 最好线程配置：8t，cold local 3/3，p95 56389 ms，cold records 0；仍超过 30s 预算。
- 4t/12t 的 cold 调用全部 30s timeout 并回退 heuristic；8t 能让 cold local 抽取实际完成，但 p95 约 56s（约 1.8× 预算），且仍为 0 candidates。12t 比 8t 更慢，符合 6 物理核/12 逻辑核的超订风险。

## 2. 环境与任务

- 机器：darwin/x64，12 逻辑 CPU，32.00 GiB 内存；macOS 24.6.0；Node v26.8.1。
- 各线程运行开始负载（1/5/15）：4t 8.33/9.64/10.23；8t 7.34/8.22/9.42；12t 14.85/9.87/9.44。
- 线程入口：temp model manifest 的 `runtime.threads`；真实 llama-server 进程的 `--threads` 已从 `ps` 记录。sidecar config 的 `model.local.threads` 在 immersive 模式下不是有效入口，本次未依赖它。
- 任务：MemoryArena `formal_reasoning_phys` / `test`，paper `2507.7811`，subtasks 0, 1, 2；只使用 background + question，**不使用 answer**。
- 固定文本：`bench/memoryarena/fixtures/memoryarena-2507.7811.json`；background 5993 字符，questions 65 / 56 / 86 字符。
- 产品预算（未修改）：local inference timeout 30000 ms；/context deadline 1500 ms。
- 样本：每个线程配置 cold 3 次（每次重启 llama-server），warm 2 次（prompt-cache 命中，单独统计）。

## 3. 线程扫描（4B）

| threads | engine --threads | cold local | cold timeout | cold p50 / p95 / max | cold records | warm p50 | context p50 / p95 / max | 判定 |
|---|---|---|---|---|---|---|---|---|
| 4 | 4 | 0/3 | 3 | 60386 ms / 60405 ms / 60405 ms | 0 | 1242 ms | 35 ms / 39 ms / 39 ms | fail (local_extraction_never_succeeded, ingest_degraded, local_inference_timeout) |
| 8 | 8 | 3/3 | 3 | 56205 ms / 56389 ms / 56389 ms | 0 | 1073 ms | 37 ms / 38 ms / 38 ms | fail (local_inference_timeout) |
| 12 | 12 | 0/3 | 3 | 60388 ms / 60396 ms / 60396 ms | 0 | 7626 ms | 29 ms / 40 ms / 40 ms | fail (local_extraction_never_succeeded, ingest_degraded, local_inference_timeout) |

> cold = 激活后第一次调用，以及每次 stop/start llama-server 后的调用；warm = 紧接着的同 prompt 调用。p50/p95 使用 nearest-rank，样本量是 smoke 级别。

## 4. 每个线程配置的真实结果

### 4B / 4 threads

- 安装：`copy_from_production_cache`，状态 `completed`；manifestThreads=4，engineThreads=4。
- 激活：activated=true，active=`local`，耗时 17776 ms。
  - cold 1: ingest heuristic 60405ms **(>30s budget)**, records 0, degraded true, warnings [model_timeout, model_unavailable, no_extractable_memory]; context 39ms, blocks 0, degraded false, silence no_hits.
  - cold 2: ingest heuristic 60379ms **(>30s budget)**, records 0, degraded true, warnings [model_timeout, model_unavailable, no_extractable_memory]; context 35ms, blocks 0, degraded false, silence no_hits.
  - cold 3: ingest heuristic 60386ms **(>30s budget)**, records 0, degraded true, warnings [model_timeout, model_unavailable, no_extractable_memory]; context 16ms, blocks 0, degraded false, silence no_hits.
  - warm 1: ingest local 9913ms, records 0, degraded false, warnings [no_extractable_memory]; context 16ms, blocks 0, degraded false, silence no_hits.
  - warm 2: ingest local 1242ms, records 0, degraded false, warnings [no_extractable_memory]; context 16ms, blocks 0, degraded false, silence no_hits.

### 4B / 8 threads

- 安装：`copy_from_production_cache`，状态 `completed`；manifestThreads=8，engineThreads=8。
- 激活：activated=true，active=`local`，耗时 129145 ms。
  - cold 1: ingest local 55483ms **(>30s budget)**, records 0, degraded false, warnings [no_extractable_memory]; context 38ms, blocks 0, degraded false, silence no_hits.
  - cold 2: ingest local 56389ms **(>30s budget)**, records 0, degraded false, warnings [no_extractable_memory]; context 37ms, blocks 0, degraded false, silence no_hits.
  - cold 3: ingest local 56205ms **(>30s budget)**, records 0, degraded false, warnings [no_extractable_memory]; context 17ms, blocks 0, degraded false, silence no_hits.
  - warm 1: ingest local 1073ms, records 0, degraded false, warnings [no_extractable_memory]; context 16ms, blocks 0, degraded false, silence no_hits.
  - warm 2: ingest local 1135ms, records 0, degraded false, warnings [no_extractable_memory]; context 25ms, blocks 0, degraded false, silence no_hits.

### 4B / 12 threads

- 安装：`copy_from_production_cache`，状态 `completed`；manifestThreads=12，engineThreads=12。
- 激活：activated=true，active=`local`，耗时 18022 ms。
  - cold 1: ingest heuristic 60396ms **(>30s budget)**, records 0, degraded true, warnings [model_timeout, model_unavailable, no_extractable_memory]; context 40ms, blocks 0, degraded false, silence no_hits.
  - cold 2: ingest heuristic 60384ms **(>30s budget)**, records 0, degraded true, warnings [model_timeout, model_unavailable, no_extractable_memory]; context 29ms, blocks 0, degraded false, silence no_hits.
  - cold 3: ingest heuristic 60388ms **(>30s budget)**, records 0, degraded true, warnings [model_timeout, model_unavailable, no_extractable_memory]; context 19ms, blocks 0, degraded false, silence no_hits.
  - warm 1: ingest local 7626ms, records 0, degraded false, warnings [no_extractable_memory]; context 13ms, blocks 0, degraded false, silence no_hits.
  - warm 2: ingest local 7760ms, records 0, degraded false, warnings [no_extractable_memory]; context 32ms, blocks 0, degraded false, silence no_hits.

## 5. 8B / 14B / 30B

- `qwen3-8b-instruct-q4_k_m`：未执行（4B 在 4/8/12 threads 下均未通过 30s cold 预算；按阶梯门禁未下载）
- `qwen3-14b-instruct-q4_k_m`：未执行（8B 未下载，14B 未评估）
- `qwen3-30b-a3b-instruct-q4_k_m`：未执行（minMemoryBytes=48 GiB > 本机 32 GiB；不适用）

## 6. 隔离证据

- 临时 benchmark cache：`<external-path>`（仓库外、生产 home 外；insideRepo=false，equalsProductionHome=false）。
- 生产 `~/.mebular/store.jsonl`：size/mtime 未变；生产模型目录：未变。
- 临时 config：network=false，sync.autoSync=false，sync.pushOnWrite=false，semantic=false，memoryRuntime=true。
- 仓库/证据中不包含 `.gguf`、engine 二进制、凭据、绝对路径；模型文件只存在于仓库外临时 cache（本次保留）。

## 7. 非声明与边界

- 这是模型预检 smoke + 线程扫描，不是 full benchmark；没有 official eval，不宣称 SR/PS。
- 只使用固定官方 task 的 background/question，不使用 answer，不使用 mock/fake judge，也不定制提示。
- 没有修改产品 timeout、代码默认值、schema、同步或 prompt；线程只通过 temp pack manifest 设置。
- 30B-A3B 因 48 GiB 最低内存未下载；14B 仅在 8B 通过后评估。
- 若未来允许更小的 host 单一 chunk 或更大的本地预算，必须重新预检。

## 8. 复现

```bash
npm ci
npm run build
node bench/memoryarena/scripts/model-ladder-sweep.mjs
```

可用 `--threads 4,8,12`、`--runs 3`、`--warm-runs 2`、`--cache-root <dir>` 覆盖。

