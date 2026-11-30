# OpenCode real-host-model two-round E2E — 2026-11-30

**状态**：真实 host model 证据；证明 `model.source=host` 两轮在真实宿主模型下命中。
**不是** fake provider / 合成 plan 的管道证据。
**日期**：2026-11-30
**基线**：`a87a28745cd8ff902575402670b76141a8b11a1c`（detached worktree `host-real-opencode`）
**机器**：macOS 15.7.9 x86_64 · 12 CPU · 32 GiB
**工具链**：Node 26.8.1 · OpenCode v2.4.1

## 结论

**PASS（23 / 23 checks，exit 0）**。真实 OpenCode `serve` + `run`、真实
`@mebular/opencode-plugin`、真实 daemon / capability / Memory Runtime sidecar，以及
**真实宿主模型** Qwen3-4B 走通：

1. 第一轮 `/context` 无 host plan，按 heuristic 响应；
2. 插件在 turn 结束后通过宿主 `session.generate` 调用**同一个真实宿主模型**生成
   session prior；
3. 第二轮在 60s TTL 内把真实 plan 发回 sidecar，sidecar 校验/消费并注入新鲜片段；
4. outcome 归因落到真实 trace。

## 环境与模型

| 项 | 值 |
|---|---|
| OpenCode | `opencode v2.4.1` |
| 插件 | `packages/opencode-plugin`（仓库工作树） |
| Memory Runtime | 真实 sidecar，临时 `MEBULAR_HOME`，`model.source=host` |
| Host model | `Qwen3-4B-Q4_K_M.gguf` |
| Model SHA-256 | `7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5` |
| 推理引擎 | llama.cpp `b12017`（`llama-server` 0.8.0-dev） |
| Plan 预算 / TTL | `hostPlanTimeoutMs=30000` / `60000` |
| Sidecar deadline | `context.deadlineMs=1500` |

OpenCode provider 指向本地 OpenAI-compatible llama-server；模型/引擎读取自本机
cache，未下载、未提交。所有 `HOME` / `XDG_*` / `MEBULAR_HOME` / 项目目录均为临时
隔离目录，未读写用户真实 `~/.mebular` 或 OpenCode 配置。

## 两轮 meta

真实 sidecar 返回值（`interventionMeta` / trace / `/context` 请求体）：

| 字段 | 第一轮 | 第二轮 |
|---|---|---|
| `configuredSource` | `host` | `host` |
| `resolvedSource` | `heuristic` | **`host`** |
| `prefetched` | `false` | **`true`** |
| `fallbackReason` | `host_plan_missing` | *(absent)* |
| `planId` | — | `hp_b6acecaeb320439f818a01f8f7abeee3` |
| `planScope` | — | `session` |
| `cueMatched` / `cueJaccard` | — | `true` / `0.6579` |
| `policyVersion` | `heuristic:57334e4c` | **`host-plan:v1`** |
| `applied` | `speak` / `gist` / `1` | **`speak` / `gist` / `1`** |
| `injected` | `01M8NT4Q7E3V32JBMZEPP07X63`（298 tokens） | **`01M8NT4Q76V1D2H906J2G6YBBA`（144 tokens，首轮未注入）** |
| `outcome` | — | `reasked` / `source=host` / `confidence=0.65` |

真实宿主模型对插件 `HOST_PLAN_PROMPT` 的输出（原始 plan JSON）：

```json
{"action":"speak","depth":"detail","confidence":0.9,"reasonCode":"user_requested_detail"}
```

该 plan JSON 由 llama-server 实际生成，不是脚本合成，也不是 fake provider 返回。

## 时延与 TTL

| 指标 | 实测 |
|---|---:|
| Host plan 生成 | **25,814 ms**（`25,814 < 30,000`，未触发 planner timeout） |
| Plan 创建 → 第二轮消费 | **1,930 ms** |
| 消费时剩余 TTL | **58,070 ms** |
| `/context` 第一轮 / 第二轮 | 84 ms / 53 ms |

## 负向对照

同一 session 的新 cue：

- `policyVersion=heuristic:57334e4c`；
- `applied=silent`，无注入；
- 未复用上一轮 host plan。

这证明 host plan 是 cue 绑定的 session prior，不是“每轮都 speak”的假阳性。

## 方法边界

- 两个 **透明 pass-through** HTTP 代理只记录证据：一个在 OpenCode provider 与
  llama-server 之间，一个在插件与 sidecar 之间；不重写请求/响应，不注入 plan。
- llama-server 通过 `taskpolicy -a` 启动，避免背景 QoS 导致首次 graph 分配吃满
  30s 预算；这是运行环境调优，不改变模型或插件语义。
- 本机 OpenCode 2.4.1 事件顺序下，插件 finalize 时 planner transcript 只含 user
  turn（assistant 文本晚于 finalize 到达）；plan 仍是真实模型对真实插件 prompt 的
  输出。
- 模型请求 `depth=detail`，但第二轮新鲜候选无 detail 展开，sidecar 按既有规则降级
  为 `gist`（`degraded=true`）；`action`、来源、plan 消费与新鲜注入均成立。
- 证据包（`result.json`、`traces.jsonl`、两个代理 JSONL、llama/OpenCode 日志）保存在
  本机临时证据目录，未提交；本报告不包含 token、key、seed 正文或 raw query。
- 临时进程已停止，临时运行目录已清理；工作树 `git status --porcelain` 为空。

## 对 0.4.0 的意义

这是 OpenCode **host 两轮 + 真实 host model** 的证据，可把该格从
`RH+RS+FM`（fake model 管道）提升为 `R-RSM`（real host + real sidecar + real model）。
它不改变 API、DSH、Hermes、OpenChamber Desktop 的 `blocked_external` 状态，也不改变
0.3.7 的 6/20 总计数；矩阵更新另行进行。
