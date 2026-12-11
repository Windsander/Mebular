# W1-E · 内部单域证据收口

**日期**：2026-12-09
**范围**：W0 事实基线 + W1-A/B/C/D 内部接线与单域验收
**状态**：internal evidence consolidation；不是四臂 benchmark、不是质量结论、不是 official 结果。

```text
scope: internal-w1
official: false
evidence: internal-acceptance
quality: not evaluated
officialBenchmark: false
fourArm: incomplete / blocked
explicit: blocked (requires real host/model session)
defaultOn: false
```

## 1. 提交基线

W0 事实基线（独立分支）：

```text
23a9c710 docs(0.4): record W0 memory baseline and true-none contract
branch: docs/0.4-memory-baseline
```

W1 内部验收链：

```text
8ee93bee feat(memory): propagate lexical relevance and provenance (W1-A)
4249b0ff feat(memory-runtime): merge query/search retrieval provenance (W1-B1)
354c935e feat(memory-runtime): add opt-in candidate quality gate (W1-B2)
0b7492d0 test(acceptance): add W1-C internal wiring harness (partial)
8a8e25c0 test(acceptance): add W1-D single-domain acceptance
```

## 2. 已完成的内部证据

### W1-A：score/provenance 事实传播

- core lexical-only query/search 产生相对词法 relevance；graph-only 不补 relevance；
- capability 保留 score/retrievalProvenance；
- sidecar 默认 relevance/final/selection 不变；新字段只作事实；
- graph-only selected 不因另一路 lexical 得到顶层 `lexicalRelevance`；
- 公共字段语义写入 `docs/design/0.4.0-memory-score-contract.md`。

### W1-B1：query/search 合并

- 同 ID 保留选中通道内容/评分快照；
- `sources`/`reasons`/`expanded`/`retrievalChannels` 作为事实合并；
- union 不反转默认 `lexicalOnlyScore` 或抬高 graph-only；
- 真实 sidecar `/context` HTTP e2e 通过。

### W1-B2：候选质量门

- `candidateQualityGate` 默认 `enabled=false`；
- 只有实验配置显式开启才过滤候选；
- 只写 `filteredReason`，不改默认分/排序/planner；
- graph-only 按 selected scoring 快照判定；
- gate 实际质量效果未评估，不得当 default-on 依据。

### W1-C：内部 wiring harness

- `none-suppressed`：test-host negative-control；真实 tool registry 过滤后 memory tools = 0；无 `/context`/tool/query；final slot 由真实 `buildContextBlock` 从空 blocks 渲染；
- `baseline-auto`：真实 `/context`，gate off，真实 fragments/blocks/trace；
- `candidate-auto`：真实 `/context`，仅测试内显式开启 gate；过滤/沉默可解释；
- `explicit-scripted`：真实 capability `/query` + `/search`，标注 scripted diagnostic；zero-call 是真实执行分支；
- 真实 `explicit` 仍 blocked。

### W1-D：单 domain 验收

- silent：`no_hits`，无 fragments/blocks，degraded=false；
- archive/retire/delete：撤销前可注入，撤销后连续轮不注入，无缓存复活；
- 确定性：同 fixture/query/策略内 source 集合、final/relevance、block hash 稳定；fragment.id 随机不进入 canonicalHash；
- namespace：thread A 与 thread B 隔离；A 显式请求 B 返回 `domain_forbidden`；B 对照可注入；
- auto 轮显式 memory tool 调用 = 0；scripted 诊断不计入真实 explicit；
- 默认 gate off / intervention off。

## 3. 证据边界

本轮**没有**完成：

- 真实 `explicit`（真实 host/model session 自主调用 memory tools）；
- four-arm benchmark；
- quality / 答案质量 / MemoryArena 统计收益；
- official judge / leaderboard / 701-task / 4,850-subtask；
- 300 same-domain / 10k 规模验收；
- default-on、canonical default-on、MERGE、observed-time、A5c；
- 跨进程/跨重启确定性；
- 撤销后的 `/detail`、detail cache/outbox 旁路、Other 域或多授权 domain 合并；
- 产品级 none（W1-C 的 none 只是 test-host negative-control）。

## 4. 无 mock / 伪实现边界

- 生产路径未加入 mock provider、fake MemoryService/GraphStore、fixture 特判、expected-ID 查表；
- W1-C/W1-D 的 test host/adapter 是 test-only，报告明确不代表产品 host；
- `explicit-scripted` 是 diagnostic，不是 Agent 自主调用；
- candidate gate 高阈值只用于 wiring，不是质量实验阈值；
- 没有把 official eval/fixture/lock 改动或事后修分。

## 5. W1-E 决定

- W1-A/B/C/D 的内部证据可以收口；
- W1-C 只能保持 partial wiring；真实 explicit 继续 blocked；
- 可以进入 W1-F 的内部完结审计（无 mock/真实 E2E/整体视角），但 W1-F 不能把本轮标成四臂/质量/official 完成；
- W2/W3、default-on、canonical default-on、MERGE/observed/A5c 继续不发。

## 6. 后续前置

若要进入真实四臂/质量阶段，必须先补：

1. 真实 host/model explicit session：真实 tool calls、zero-call、最终请求审计；
2. candidate-auto 预注册阈值与 baseline-auto paired 对照；
3. held-out 证据、重复运行、judge 冻结；
4. W1-D 的 detail/outbox/Other 域边界（如要扩域）；
5. 300/10k 独立验收（如要宣称规模）。
