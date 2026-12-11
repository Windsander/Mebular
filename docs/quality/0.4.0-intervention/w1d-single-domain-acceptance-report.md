# W1-D 单 domain `/context` acceptance 报告（test-only）

**日期**：2026-12-09
**基线**：`0b7492d0`（W1-C partial harness；W1-A/B1/B2 已提交）
**范围**：只验证单 domain `/context` 读路径；真实 Mebular + MemoryService + capability HTTP + SettlementRuntime / SidecarServer。

```text
scope: internal-single-domain
official: false
evidence: single-domain-acceptance
quality: not evaluated
officialBenchmark: false
arms: single-domain-auto (baseline config)
diagnostic: auto tool-call counter + scripted memory_query (not the explicit arm)
blocked arm: explicit (requires real host/model session)
gate: none (candidate gate removed in W1-B2 removal; W1-D uses baseline config)
```

> **2026-12-11 更新（W1-B2 removal）**：candidate quality gate 已从产品代码移除；
> 本报告原始验收记录保留为历史，当前 W1-D harness 只使用 baseline 配置，不再有
> gate 配置/arm。原“默认行为不变”中的 gate 断言已改为“recall 配置不存在 gate 键”。

测试文件：`tests/acceptance/w1d-single-domain-acceptance.test.mjs`。
本报告只记录单 domain acceptance 原始证据；不启动四臂，不宣称 quality / official，
不把 scripted explicit 当作真实 explicit。

## 1. 验收项与实际证据

单次运行的 sample run（ID / trace / random fragment ID 均为运行期生成，不是 gold）：

| 验收项 | 实际证据 | 结果 |
| --- | --- | --- |
| **silent** | `POST /memory-runtime/v1/context`，query=`W1DQuiescent xylophonist frobnicate`，domain=`task:w1d-thread-alpha` | HTTP 200；fragments `[]`；blocks `[]`；`silenceReason=no_hits`；`degraded=false`；sidecar `contexts +1 / silent +1 / traceWrites +1`；trace `silenceReason=no_hits`、`injected=[]`、`candidates=[]` |
| **撤销：archive** | 撤销前同 query 真实注入 `archiveSeed`；`service.archive([id], true)` 后连续两轮 `/context` | 撤销前 selected 含 archiveSeed；撤销后两轮均 fragments `[]`、blocks `[]`、`silenceReason=no_hits`、trace `injected=[]`，无缓存复活 |
| **撤销：retire** | 撤销前真实注入 `retireSeed`；`service.retireRecords([id])` 后连续两轮 | 撤销前 selected 含 retireSeed；撤销后两轮均 `no_hits`、fragments/blocks `[]`、trace `injected=[]` |
| **撤销：delete** | 撤销前真实注入 `deleteSeed`；`service.delete([id])` 后连续两轮 | 撤销前 selected 含 deleteSeed；撤销后两轮均 `no_hits`、fragments/blocks `[]`、trace `injected=[]` |
| **确定性** | 同 fixture / query=`W1DAlpha aurora release build verbatim` / 同策略连续两次 `/context` | 两次选中 source 集合与顺序相同：mainSeed `0.8945`、supportSeed `0.8685`（relevance 均 `0.6667`）；block content 逐字相同；本次验证 run 的 canonicalHash 两次均 `13e67eeedc835a78926e61fe2a6e920c027a5eb6eb3f1e429b494bec4ccd4a84`；block content hash `5c251e1e...` / `d5816c64...` 两次相同；随机 fragment ID 两次不同且不进入 canonicalHash。注意：block content 含 fixture 记录时间戳，独立重跑会得到不同 hash；本项断言的是同一 fixture/同一 run 内稳定，不是跨 run 固定值 |
| **namespace 隔离** | thread A / `domains=[task:w1d-thread-alpha]`；fixture 在 `task:w1d-thread-beta` 有同 query 的 foreign seed + foreign detail | A 的 selected 只含 mainSeed/supportSeed，trace domains=`[task:w1d-thread-alpha]`，所有 candidate/block domain 均为 task A；A 的 body/trace 不含 foreign seed ID、`W1DBETASECRET`、`W1DBETADETAILSECRET`；A 的 quote 展开含 `W1DALPHADETAILSECRET` |
| **namespace 对照** | 同 query 在 thread B / `domains=[task:w1d-thread-beta]` | B 真实注入 foreignSeed，body 含 `W1DBETASECRET` 与 `W1DBETADETAILSECRET`，证明 A 的隔离不是「B 不存在/未索引」 |
| **跨域拒绝** | thread A 显式请求 `domains=[task:w1d-thread-beta]` | fragments `[]`、blocks `[]`、`silenceReason=domain_forbidden`、warning `domain_read_forbidden:task:w1d-thread-beta`、`degraded=false`、trace candidates/injected `[]` |
| **auto 显式调用 = 0** | test-only host 暴露 13 个真实 memory tools；普通 auto turn 只发真实 `/context` | host `/context` 请求 1；`/memory-runtime/v1/context` sidecar counter +1；host tool dispatcher calls `0`；host capability calls `0`；sidecar `contexts +1 / recalls +0`；auto block 含 main marker |
| **scripted diagnostic（非 explicit 臂）** | test-only dispatcher 调真实 `TOOL_SPECS.memory_query` handler 一次，`filters.namespace=[task:w1d-thread-alpha]` | dispatcherCallCount `1`；返回 mainSeed/supportSeed，不含 foreignSeed；sidecar request delta `0`；标记 `driver=scripted`、`agentAutonomy=scripted`、`qualityEvidence=false`、`isExplicitArm=false` |
| **默认行为不变** | `defaultSidecarConfig()` / `normalizeSidecarConfig({schema:1})` / armed sidecar config | 三者均不含已移除的 candidate gate 配置键；intervention mode `off`；model sourcePresent `false`；所有实际 run 不出现 gate warning/filteredReason |

## 2. 原始证据字段

- **HTTP 请求**：每个 turn 都记录 sidecar inbound `total` 与 `byPath`；所有 turn 均为
  `POST /memory-runtime/v1/context` +1。auto turn 的 host `httpRequests` 只有一条
  `{ method: 'POST', path: '/context' }`。
- **sidecar counters**：每 turn 读取 `runtime.recall.stats()` 前后差值。所有 speak/silent
  turn 都是 `contexts +1`、`traceWrites +1`；silent/revoked 轮 `silent +1`；auto 轮
  `recalls +0`。
- **selected/injected/citations**：证据对象包含 `selected[].sourceIds/score.relevance/
  score.final/citations/detailText`、`trace.injected[].sourceId/citations`、
  `body.citations[].id`、`blockContentHashes`。
- **silenceReason**：silent=`no_hits`；跨域拒绝=`domain_forbidden`；archive/retire/delete
  撤销后=`no_hits`；speak 轮=`null`。
- **trace**：每轮 `tracePersisted=true`，读取 `sidecar.local.store.getTrace(traceId)`；
  evidence 记录 trace candidates（id/domain/score/filteredReason）、injected、silenceReason、
  degraded。
- **确定性 canonicalHash**：只对 source/score/block content/citation/injected 等稳定事实做
  stable sort + sha256；不包含随机 `fragment.id`，也不按 `fragment.id` 排序。
- **完整运行证据**：测试在最终用例输出 `W1D_EVIDENCE` JSON（config/fixture/每次 run/
  autoExplicit/scriptedDiagnostic/defaults）；本报告只摘录，不把它当 benchmark gold。

## 3. 未覆盖项与边界

- **真实 explicit 仍 blocked**：本文件没有真实 host/model session，不能证明 Agent 自主
  调用 memory tool、自主零调用或最终请求；`scriptedDiagnostic` 明确不是 explicit 臂。
- **不是四臂实验**：没有 baseline/candidate/other 的质量比较，没有官方 MemoryArena，
  没有 quality/official 结论。
- **单 domain**：每次 `/context` 只显式请求一个 task domain；不证明跨多个授权 domain
  的合并读取策略，也不证明 Other 域（0.2 namespace）的产品策略。
- **默认行为不变**来自 config/默认值/实际 warning 断言与 git diff（本步只新增 test 文件
  与报告）；没有修改 low_score、planner、domain policy、lifecycle、sync、outbox、wire。
- `detail_unavailable` warning 是 support seed 没有 detail 时的诚实提示，不是 degraded；
  `degraded=false` 已由断言覆盖。

## 4. 测试命令与结果

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js \
  tests/acceptance/w1d-single-domain-acceptance.test.mjs --runInBand
```

结果：**6 passed / 0 failed**（约 3.4s，单次本地运行；运行期 ID/trace 不作为 gold）。

## 5. 是否建议进入 W1-E

建议：**可以进入 W1-E 的单 domain 收口/文档整理**，但前提仍是：

1. 真实 explicit 臂继续 blocked，等待真实 host/model session；
2. W1-E 不得把本报告当作 quality/official/四臂证据；
3. 若要扩到 Other 域或多授权 domain，需要另立窄范围 acceptance，不沿用本报告的
   单 domain 结论。
