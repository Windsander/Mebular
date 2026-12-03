# 0.3.8.1 WP3 — immersive runtime 本地模型阶梯与延迟/质量预检

状态：**blocked / heuristic only** （模型预检，不是 official MemoryArena 分数）。

日期：2026-12-03  
基线：`ac91bdb`（`openchamber/0381-runtime-bridge`）

## 1. 结论

- 推荐：**`heuristic`**（source=`heuristic`）。
- 理由：4B 的首次未缓存 local 抽取触发 30s 超时并回退 heuristic，后续 local 调用返回 0 条候选；8B/14B 未下载。没有任何模型包通过 local 抽取预算，0.3.8.1 最小运行应保留 heuristic，不降低产品超时。
- 没有任何模型包通过 local 抽取预算；`/context` 路径本身在 1500ms 内可响应。
- local 30s 超时：**出现**；1500ms context deadline：未出现；heuristic fallback：**出现**。
- 8B/14B 未下载：4B 在同一 fixed prompt 上已耗尽 30s×2 预算；8B/14B 参数量更大，CPU prompt processing 只会更慢，按阶梯门槛不下载。

## 2. 环境与任务

- 机器：darwin/x64，12 逻辑 CPU，32.00 GiB 内存；macOS 24.6.0；Node v26.8.1；load(1/5/15) 8.08 / 10.09 / 13.00。
- sidecar 本地线程数：4（产品默认值；未改代码默认）。
- 任务：MemoryArena `formal_reasoning_phys` / `test`，paper `2507.7811`，subtasks 0, 1, 2；只使用 background + question，**不使用 answer**。
- 固定文本：`bench/memoryarena/fixtures/memoryarena-2507.7811.json`；background 5993 字符，questions 65 / 56 / 86 字符。
- 产品预算（未修改）：local inference timeout 30000 ms；/context deadline 1500 ms。

## 3. 模型阶梯

| 模型 | 安装 | 激活 | local 抽取 | ingest p50 / p95 / max | context p50 / p95 / max | blocks / silent | 判定 |
|---|---|---|---|---|---|---|---|
| `qwen3-4b-instruct-q4_k_m` | copy_from_production_cache | yes | 2/3 | 2438 ms / 60408 ms / 60408 ms | 41 ms / 52 ms / 52 ms | 0 / 3 | fail (ingest_degraded, local_inference_timeout) |
| `qwen3-8b-instruct-q4_k_m` | n/a | no | not run | n/a / n/a / n/a | n/a / n/a / n/a | n/a | not attempted (ladder gate closed by previous model) |
| `qwen3-14b-instruct-q4_k_m` | n/a | no | not run | n/a / n/a / n/a | n/a / n/a / n/a | n/a | not attempted (ladder gate closed by previous model) |

> p50/p95 使用 nearest-rank；样本为同一 fixed task 的 3 次真实 ingest/context，不是 benchmark 分布。context 的 `silent`（0 blocks）是合法结果，只表示检索未命中。
>
> 注意：`qwen3-4b-instruct-q4_k_m` 的 p50 混合了首次冷启动超时（约 60s，30s×2 retry）与随后命中 llama-server prompt cache 的约 1s 调用；不要把 1s 当作冷启动抽取延迟。

## 4. 每个模型的真实结果

### `qwen3-4b-instruct-q4_k_m`

- 文件：2.33 GiB，sha256 `7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5`；安装方式 `copy_from_production_cache`，状态 `completed`。
- 激活：activated=true，active=`local`，耗时 17924 ms；warnings=none。
- ingest：local 2/3，completed 3，degraded 1，timeout 1，p50 2438 ms，p95 60408 ms，max 60408 ms。
- /context：responsive 3/3，blocks 0，silent 3，degraded 0，deadline 0，p50 41 ms，p95 52 ms，max 52 ms。
- 稳定 warnings：model_timeout, model_unavailable, no_extractable_memory。
- 非阻塞观察：context_returned_no_blocks。

### `qwen3-8b-instruct-q4_k_m`

未执行：ladder gate closed by previous model

### `qwen3-14b-instruct-q4_k_m`

未执行：ladder gate closed by previous model

## 5. 隔离证据

- 临时 benchmark cache：`<external-path>`（仓库外、生产 home 外；insideRepo=false，equalsProductionHome=false）。
- 临时 home：`<external-path>`；`MEBULAR_HOME` / `HOME` / `MEBULAR_CONFIG` 均指向该临时根。
- 临时 sidecar config：network=false，sync.autoSync=false，sync.pushOnWrite=false，semantic=false，memoryRuntime=true；model.source=`local`，pack=`qwen3-4b-instruct-q4_k_m`。
- 生产 `~/.mebular/store.jsonl`：size/mtime 未变；生产模型目录：未变。
- 仓库/证据中不包含 `.gguf`、engine 二进制、凭据、绝对路径；模型文件只存在于临时 cache，本次按显式 `--cache-root`/`--keep-cache` 保留在仓库外临时目录（证据不记录该路径）。

## 6. 非声明与边界

- 这是模型预检 smoke，不是 full benchmark；没有跑 official eval，不宣称 SR/PS 或任何分数。
- 只使用固定官方 task 的 background/question，不使用 answer，不使用 mock/fake judge，也不定制提示。
- 没有为 benchmark 修改任何产品 timeout、配置默认值、schema、同步或 prompt；超时/降级按真实结果记录。
- 本次运行主机负载约 10/12/14，未处于空闲状态；首次未缓存 local 尝试仍耗尽 30s×2 预算，说明不是边缘抖动或单一重试偶发。
- 30B-A3B 因 48 GiB 最低内存未下载；14B 仅在 8B 通过后作为可选质量对照执行。
- sidecar `/status` 的 `recommended` 只按硬件档位（本机 32 GiB → 14B）推荐，不含延迟预算；本次延迟预检表明该推荐不能直接用于 30s 本地抽取。
- 若未来允许更小的 host 单一 chunk 或更大的本地预算（均超出本次范围），必须重新预检；本次不据此宣称本地模型可用。
- 0.3.9 semantic/retrieval 工作不在本次范围内。

## 7. 复现

```bash
npm ci
npm run build
node bench/memoryarena/scripts/model-ladder.mjs
```

`--cache-root <dir>` 复用临时模型 cache；`--keep-cache` 保留 cache；`--models 4b,8b,14b` 只跑指定模型。

