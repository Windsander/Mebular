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
executable arms: baseline-auto, heuristic-must-speak
diagnostic: explicit-scripted (scripted driver; includes real zero-call turn)
blocked arm: explicit (requires real host/model session)
```

> **2026-12-11 更新（W1-B2 removal）**：candidate quality gate 已从产品代码移除；
> 本报告原始验收记录保留为历史。当前 harness 不再有 candidate-auto gate arm，
> 改为 heuristic-must-speak 回归臂；原 candidate-auto 行仅作历史记录保留。

## 1. 结论

- 本 harness 证明接线事实：test-host negative-control（`none-suppressed`）无自动 `/context`、无 memory tool 暴露/调用；baseline 真实注入；heuristic must_speak 在低分候选中仍进入 planner 并发言；explicit-scripted 的真实读取来自 capability HTTP，且在同一 test host 内观察到真实 zero-call turn。
- **`none-suppressed` 是 test-host negative-control / wiring，不是真实产品 none 路径。** 本 harness 没有真实 host/model session 证据；报告不声称产品 host 的 none-suppressed 行为。
- **不是四臂 benchmark**。真实 `explicit` 需要真实 host/model session，当前 blocked；`explicit-scripted` 只是诊断，不是 Agent 自主调用，也不提供质量收益证据。
- 没有运行官方 MemoryArena，没有修改产品默认、planner、gate 默认、`low_score` 或 domain/lifecycle/sync/outbox/wire。
- 默认 gate 配置面已移除；baseline 使用生产默认配置，heuristic-must-speak 只显式设置 `model.source=heuristic`。

## 2. 每个 arm 的实际证据

测试文件：`tests/acceptance/w1c-wiring-harness.test.mjs`。
单次运行示例（ID/时间为运行期生成，不作为 benchmark gold）：

| arm | 证据 | 结果 |
| --- | --- | --- |
| **none-suppressed（test-host negative-control / wiring）** | test-only `TestHostAdapter`：`autoRecall=false`；memory tools 从真实 `ALL_TOOL_SPECS` / `TOOL_SPECS` 按 `MEMORY_TOOL_NAMES` 过滤后暴露 0 个；sidecar HTTP 请求计数与 `runtime.recall.stats()` 前后对比 | `/context` 请求 0；`contexts` 0 → 0、`recalls` 0 → 0；dispatcher calls 0；blocks `[]`；真实 `buildContextBlock` 渲染为空 → slot `None`；memory-derived bytes 0 |
| **baseline-auto** | 真实 sidecar `/context`，`candidateQualityGate.enabled=false` | 2 个 fragments、2 个 injected blocks；selected final `0.7325` / `0.6769`；citations 2；trace 落盘；`silenceReason=null`，`degraded=false` |
| **candidate-auto（historical；gate 已于 2026-12-11 移除）** | 真实 sidecar `/context`，显式 `enabled=true`，`minFinal=0.8`，`graphOnlyMinFinal=0.85`（旧实现） | 历史记录：3 个候选全部被 gate 过滤，blocks 0，`silenceReason=quality_gate`，warning `candidate_quality_gate`；该配置面与行为现已移除 |
| **heuristic-must-speak** | 真实 sidecar `/context`，`model.source=heuristic`；query 显式回忆低分候选 | 低分候选无 gate 过滤（`filteredReason` 缺省、final 在 `[0.35,0.5)`）；trace decision `mustSpeak=true`、reason `must_speak:*`；真实注入该候选，`degraded=false` |
| **explicit-scripted** | 同一 test host：先执行真实 zero-call turn（memory tools 暴露 13 个，脚本 driver 决定不调用），再脚本调用真实 capability `/query` 与 `/search` | zero-call：dispatcher calls 0、`/context` 0、sidecar counters 无增量、slot `None`、memory-derived bytes 0；正调用：`/query` 返回 3 条 / 2,714 B；`/search` 返回 3 条 / 2,725 B；均包含 seed fact；sidecar `contexts` 无增量 |

补充：

- **none 的观测来自 test-host adapter，不是产品 host。** `availableMemoryTools` 从真实 `packages/mcp/src/tools.mjs` 的 `TOOL_SPECS` / `MEMORY_TOOL_NAMES` 计算并过滤；none host 暴露 0 个，显式 host 暴露 13 个，证明过滤不是手写空数组。
- **dispatcher 是真实审计数组。** test-only `ToolCallDispatcher` 直接调用 `TOOL_SPECS` 的真实 handler，并在每次调用时向 `calls` 追加记录；不使用手写 `[]` 常量。explicit 测试中另有一次 dispatcher 自检，真实记录到 `memory_query` 调用。
- **final slot 来自真实 renderer。** none 的 blocks 为 `[]`，用 `packages/opencode-plugin/index.js#buildContextBlock` 渲染为空文本，按预注册 no-memory 表示归一为 `None`；`memoryDerivedBytes` 由 block 数据计算，none 为 0。
- **无增量有双重证据。** sidecar `runtime.recall.stats()` 的 `contexts` / `recalls` 前后不变，且 sidecar HTTP `request` 计数没有 `/memory-runtime/v1/context` 增量；none turn 期间 host 自己的 HTTP 请求日志也为 0。
- **explicit-scripted 的 zero-call 是真实执行分支。** 同一 host 暴露 13 个真实 memory tools，脚本 driver 决定本 turn 不调用；记录到 dispatcher calls 0、`/context` 请求 0、sidecar counters 无增量、最终 slot `None`（renderer 从空 blocks 生成）。这是 test-host / scripted-driver 的 zero-call，不是真实 Agent 自主 zero-call。
- baseline 的 trace candidates 均为 eligible（无 `filteredReason`），selected/injected/citations 均来自真实 `/context` 响应与本地 trace。
- candidate 的配置 requested/effective 均记录在历史 evidence 中；当前 harness 已移除该配置面，baseline 与 heuristic arm 均不再包含 gate 键。
- heuristic-must-speak 证明：低分候选只受既有 `low_score=0.35` 下限约束；不会被已移除 gate 的 `minFinal` 提前清空，must_speak 硬规则仍能进入 planner。
- explicit-scripted 明确标注：`driver: scripted`、`agentAutonomy: scripted`、`qualityEvidence: false`。

## 3. explicit 仍 blocked

真实 `explicit` 的定义是 Agent 在真实 host/model session 中自主选择调用只读 `memory_query` / `memory_search`，并记录每次真实 tool call、零调用轮和最终请求。当前 harness 没有真实 host/model session：

- 不能用脚本预调用 memory 冒充 Agent 自主读取；
- 不能把 `explicit-scripted` 计入四臂完成；
- 不能把脚本命中当作质量收益。

本 harness 的 zero-call 是 test-host / scripted-driver 分支，已真实执行并可审计；它不等同于真实 Agent 在 host/model session 中的零调用轮。真实 `explicit` 的零调用、每次 tool call 与最终请求仍需真实 host/model session 才能验证。

因此 `explicit` 继续标记 **blocked (requires real host/model session)**；`explicit-scripted` 只作为 wiring 诊断。

## 4. 默认行为不变

- candidate gate 配置面已从 `SidecarConfig` / `defaultSidecarConfig()` / `normalizeSidecarConfig()` 移除；旧配置键只产生 `legacy_candidate_gate_ignored` warning，不改变召回。
- baseline arm 使用生产默认配置；heuristic-must-speak 只显式设置 `model.source=heuristic`。
- 本步之后的 harness 变更只涉及测试与报告；产品移除见 W1-B2 removal 记录。

## 5. 测试命令与结果

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js \
  tests/acceptance/w1c-wiring-harness.test.mjs --runInBand
```

结果：**5 passed / 0 failed**（约 3s，单次本地运行）。

## 6. 边界与 W1-D 建议

- 本报告属于 `evidence: wiring-conformance`，不回答 quality / benchmark / 官方结果。
- `none-suppressed` 仅代表 test-host negative-control，不代表真实产品 none 路径；`heuristic-must-speak` 只验证硬规则下限，不是质量收益证据。
- 建议进入 W1-D 的前置条件：用真实 host/model session 实现并验证真实 `explicit`（只读工具、零调用、每次 call 审计、最终请求），再讨论四臂执行。W1-D 不应把本 harness 当成质量证据。
