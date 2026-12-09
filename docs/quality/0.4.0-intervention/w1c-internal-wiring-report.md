# W1-C 内部 acceptance / wiring harness 报告

**日期**：2026-12-09
**基线**：`354c935e`（W1-B2 opt-in candidate quality gate，已 PASS/commit）
**范围**：test-only 内部 wiring 验证；真实 Mebular + MemoryService + capability HTTP + SettlementRuntime / SidecarServer。

```text
scope: internal
official: false
evidence: wiring-conformance
quality: not evaluated
officialBenchmark: false
test-host negative-control: none-suppressed (wiring only; not product none)
executable arms: baseline-auto, candidate-auto
diagnostic: explicit-scripted (scripted driver; includes real zero-call turn)
blocked arm: explicit (requires real host/model session)
```

## 1. 结论

- 本 harness 证明接线事实：test-host negative-control（`none-suppressed`）无自动 `/context`、无 memory tool 暴露/调用；baseline 真实注入；candidate gate 显式开启后过滤/沉默可解释；explicit-scripted 的真实读取来自 capability HTTP，且在同一 test host 内观察到真实 zero-call turn。
- **`none-suppressed` 是 test-host negative-control / wiring，不是真实产品 none 路径。** 本 harness 没有真实 host/model session 证据；报告不声称产品 host 的 none-suppressed 行为。
- **不是四臂 benchmark**。真实 `explicit` 需要真实 host/model session，当前 blocked；`explicit-scripted` 只是诊断，不是 Agent 自主调用，也不提供质量收益证据。
- 没有运行官方 MemoryArena，没有修改产品默认、planner、gate 默认、`low_score` 或 domain/lifecycle/sync/outbox/wire。
- 默认 gate 仍为 `enabled=false`；harness 只在测试进程内给 candidate arm 传入显式配置。

## 2. 每个 arm 的实际证据

测试文件：`tests/acceptance/w1c-wiring-harness.test.mjs`。
单次运行示例（ID/时间为运行期生成，不作为 benchmark gold）：

| arm | 证据 | 结果 |
| --- | --- | --- |
| **none-suppressed（test-host negative-control / wiring）** | test-only `TestHostAdapter`：`autoRecall=false`；memory tools 从真实 `ALL_TOOL_SPECS` / `TOOL_SPECS` 按 `MEMORY_TOOL_NAMES` 过滤后暴露 0 个；sidecar HTTP 请求计数与 `runtime.recall.stats()` 前后对比 | `/context` 请求 0；`contexts` 0 → 0、`recalls` 0 → 0；dispatcher calls 0；blocks `[]`；真实 `buildContextBlock` 渲染为空 → slot `None`；memory-derived bytes 0 |
| **baseline-auto** | 真实 sidecar `/context`，`candidateQualityGate.enabled=false` | 2 个 fragments、2 个 injected blocks；selected final `0.7325` / `0.6769`；citations 2；trace 落盘；`silenceReason=null`，`degraded=false` |
| **candidate-auto** | 真实 sidecar `/context`，显式 `enabled=true`，`minFinal=0.8`，`graphOnlyMinFinal=0.85` | 3 个候选全部被 gate 过滤：`quality_gate_low_final`（seed `0.7325`）与 `quality_gate_graph_only`（`0.6069`、`0.6769`）；blocks 0；`silenceReason=quality_gate`；warning `candidate_quality_gate`；`degraded=false` |
| **explicit-scripted** | 同一 test host：先执行真实 zero-call turn（memory tools 暴露 13 个，脚本 driver 决定不调用），再脚本调用真实 capability `/query` 与 `/search` | zero-call：dispatcher calls 0、`/context` 0、sidecar counters 无增量、slot `None`、memory-derived bytes 0；正调用：`/query` 返回 3 条 / 2,714 B；`/search` 返回 3 条 / 2,725 B；均包含 seed fact；sidecar `contexts` 无增量 |

补充：

- **none 的观测来自 test-host adapter，不是产品 host。** `availableMemoryTools` 从真实 `packages/mcp/src/tools.mjs` 的 `TOOL_SPECS` / `MEMORY_TOOL_NAMES` 计算并过滤；none host 暴露 0 个，显式 host 暴露 13 个，证明过滤不是手写空数组。
- **dispatcher 是真实审计数组。** test-only `ToolCallDispatcher` 直接调用 `TOOL_SPECS` 的真实 handler，并在每次调用时向 `calls` 追加记录；不使用手写 `[]` 常量。explicit 测试中另有一次 dispatcher 自检，真实记录到 `memory_query` 调用。
- **final slot 来自真实 renderer。** none 的 blocks 为 `[]`，用 `packages/opencode-plugin/index.js#buildContextBlock` 渲染为空文本，按预注册 no-memory 表示归一为 `None`；`memoryDerivedBytes` 由 block 数据计算，none 为 0。
- **无增量有双重证据。** sidecar `runtime.recall.stats()` 的 `contexts` / `recalls` 前后不变，且 sidecar HTTP `request` 计数没有 `/memory-runtime/v1/context` 增量；none turn 期间 host 自己的 HTTP 请求日志也为 0。
- **explicit-scripted 的 zero-call 是真实执行分支。** 同一 host 暴露 13 个真实 memory tools，脚本 driver 决定本 turn 不调用；记录到 dispatcher calls 0、`/context` 请求 0、sidecar counters 无增量、最终 slot `None`（renderer 从空 blocks 生成）。这是 test-host / scripted-driver 的 zero-call，不是真实 Agent 自主 zero-call。
- baseline 的 trace candidates 均为 eligible（无 `filteredReason`），selected/injected/citations 均来自真实 `/context` 响应与本地 trace。
- candidate 的配置 requested/effective 均记录在测试 evidence 中；`baseline` 同时保持 `enabled=false`，证明 gate 没有泄漏到 baseline 或默认配置。
- explicit-scripted 明确标注：`driver: scripted`、`agentAutonomy: scripted`、`qualityEvidence: false`。

## 3. explicit 仍 blocked

真实 `explicit` 的定义是 Agent 在真实 host/model session 中自主选择调用只读 `memory_query` / `memory_search`，并记录每次真实 tool call、零调用轮和最终请求。当前 harness 没有真实 host/model session：

- 不能用脚本预调用 memory 冒充 Agent 自主读取；
- 不能把 `explicit-scripted` 计入四臂完成；
- 不能把脚本命中当作质量收益。

本 harness 的 zero-call 是 test-host / scripted-driver 分支，已真实执行并可审计；它不等同于真实 Agent 在 host/model session 中的零调用轮。真实 `explicit` 的零调用、每次 tool call 与最终请求仍需真实 host/model session 才能验证。

因此 `explicit` 继续标记 **blocked (requires real host/model session)**；`explicit-scripted` 只作为 wiring 诊断。

## 4. 默认行为不变

- `defaultSidecarConfig().recall.candidateQualityGate` 仍为：
  `{ enabled: false, minFinal: 0.5, minConfidence: 0, graphOnlyMinFinal: 0.55 }`。
- `normalizeSidecarConfig({ schema: 1 })` 仍解析为 `enabled=false`。
- baseline arm 使用默认 gate；candidate arm 只在测试内显式开启。
- 产品代码未改；本步只新增 test harness 与本报告。

## 5. 测试命令与结果

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js \
  tests/acceptance/w1c-wiring-harness.test.mjs --runInBand
```

结果：**5 passed / 0 failed**（约 3s，单次本地运行）。

## 6. 边界与 W1-D 建议

- 本报告属于 `evidence: wiring-conformance`，不回答 quality / benchmark / 官方结果。
- `none-suppressed` 仅代表 test-host negative-control，不代表真实产品 none 路径；`candidate-auto` 的高阈值只是 wiring 观察参数，不是预注册质量实验阈值，也不代表 gate 的产品默认或效果。
- 建议进入 W1-D 的前置条件：用真实 host/model session 实现并验证真实 `explicit`（只读工具、零调用、每次 call 审计、最终请求），再讨论四臂执行。W1-D 不应把本 harness 当成质量证据。
