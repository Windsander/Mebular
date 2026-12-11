VERDICT: BLOCKED

**审查目标：`f0012894b1d189d62f5ef6f9b8b5d64578181bd8`（parent `643f1dc7bec53f3fee3f56b64cd0f39f900f869d`）。**

**本 verdict 取代此前 PASS（旧文件 SHA256 `f079d70e47ce45f230c40417223f6e5cf01f081b8b64f84cdf619eaf39074519`）；迟到的 commit-fixed 源码核查发现明确 P1。**

- **P0：无。**
- **P1：1 项。**
- 本验收只判断既定“保留 W1-B2 历史、在后续提交彻底移除 candidateQualityGate”决策的实现、回归和证据完整性，不重新讨论移除决策，也不构成任何记忆质量声明。

## P1-1 — 产品源码自然语言残留（BLOCKING）

迟到的 commit-fixed 源码核查执行：

```bash
git show f0012894:packages/memory-runtime/src/sidecar/recall.ts | rg -n 'candidate quality gate|candidateQualityGate|quality_gate|candidate_quality_gate'
```

在固定 `f0012894` 树命中：

```text
1491: * candidate quality gate 与默认公式共用同一事实来源。
```

这是 `scoringFactsOf` 上方仍把 gate 写成当前消费者的陈旧产品注释，不属于 docs/evidence/history，违反验收项 1。它不是功能重新启用，但修复并复核前整体 **BLOCKED**。

另一审查者的 W1-C/W1-D 证据缺口已由本审查的独立真实链路测试闭合，不是 P1。

## 1. 变更范围与历史

独立 Git 核验：`HEAD=f0012894`、parent=`643f1dc7`；`git merge-base --is-ancestor 354c935e f0012894` 退出码 0，原 W1-B2 提交仍在历史；`origin/main...HEAD` 为 `0 38`，分支 ahead 38、behind 0。

`git diff --name-status 643f1dc7..f0012894` 恰好为预期的 10 个文件：score contract、removal record、W1-C/W1-D 报告，`config.ts`、`recall.ts`，两份 sidecar 测试及 W1-C/W1-D acceptance。统计为 283 insertions / 648 deletions；无 lock、public MCP、B3/B4 evidence 或额外产品文件。`git diff --check 643f1dc7..f0012894` 通过。本审查未 commit、push、创建 PR 或 merge。

## 2. 产品残留与 legacy 配置兼容

实际执行：

```bash
rg -n 'candidateQualityGate|quality_gate|candidate_quality_gate' src packages tests --glob '!**/dist/**'
```

退出码 1，无命中；build 后相关 `dist` 复查也无命中。该结果仅覆盖上述精确功能字符串；自然语言产品注释仍有残留，见 **P1-1**。除该源码注释外，剩余 gate 字样只在文档、历史证据或历史记录语境中，不代表功能重新启用。

`config.ts` 已删除 gate 类型、默认值和 normalization。`collectConfigDeprecations` 用 `/^candidate.?quality.?gate$/i` 识别 `recall` 下 camelCase/snake_case 等旧键，只加入 `legacy_candidate_gate_ignored`；不会把旧值复制回 normalized config、不会 throw、不会重新启用过滤。配置测试用动态拼接旧键验证 enabled=true 及非对象 snake_case 旧值均被忽略且只告警；这种写法避免在测试正文重新声明已移除的现行配置契约，不是残留产品引用。

## 3. Planner 与低分候选行为

`recall.ts` 中 `applyCandidateQualityGate` 的实现和调用、`quality_gate` silence 分支及 `candidate_quality_gate` warning 均完整删除。当前路径为 `buildCandidates → eligible → rank/select → decideIntervention`（`recall.ts:3285-3322`）；enforced heuristic/model 的 planner 获得完整 otherwise-eligible window，不存在 gate 导致的提前返回。剩余 `eligible.length===0` 分支只处理既有过滤原因。

既有 `final < 0.35 → low_score` 保留在 `recall.ts:4008-4010`。conflict 分组与 planner/action 实现没有本提交引入的改动；删除前置 gate 后，[0.35,0.5) 候选不再被额外屏蔽，既有 conflict 测试继续通过。新增低分行为专项针对 must_speak，并非另加一个同形态的低分 conflict 专项；此证据边界不影响对删除路径的判断。

W1-C 的 `heuristic-must-speak` 回归通过真实 core → capability HTTP → sidecar `/context` 链路验证：

- effective planner 为 heuristic；
- 目标候选 `filteredReason===undefined` 且 `0.35 <= final < 0.5`；
- decision 为 `action='speak'`、`mustSpeak=true`、reason 匹配 `must_speak`；
- 同一 source ID 出现在 `trace.injected`，fragments/blocks 非空且 `silenceReason=null`。

这形成“候选未被过滤 → planner must_speak → 实际注入”的完整行为链，而非只检查配置常量。未直接 spy planner 参数对象，但不构成 P1。

## 4. W1-A/B1、public surface 与其它子系统

本提交没有修改 core lexical、public MCP registry/server/schema、intervention planner、domain/lifecycle/sync/outbox 实现。50-suite 矩阵中的 W1-A lexical、W1-B provenance、sidecar strict-consumer、capability HTTP、lexical integration 与 Hermes provider 测试均通过。

`npm run check:surface-parity` 独立通过 11/11：memory tools 13、task tools 16、unified registry 29，无 orphan 或名称冲突。因此未发现 public MCP 工具名、参数或 wire 协议变化。W1-C 保留 none/baseline/explicit-scripted，candidate arm 改为 must_speak 回归；W1-D 保留 silent、namespace 隔离、确定性、撤销、自动零显式工具调用及 scripted diagnostic 六项验收。

## 5. 独立测试与静态检查

本轮不是转述 Chief 数字，而是独立重跑：

- config + recall：退出码 0，**2 suites / 71 tests passed**。
- W1-C：退出码 0，**1 suite / 5 tests passed**。
- W1-D：退出码 0，**1 suite / 6 tests passed**。
- 指定 W1-F 矩阵：退出码 0，**50 suites / 709 tests passed**，221.709s，与 Chief 报告一致。
- `npm run build`：退出码 0，architecture、core、memory-runtime、service、fleet 全通过。
- 六个变更代码/测试文件的定向 ESLint：退出码 0，0 errors / 0 warnings。
- `npm run check:docs`：退出码 0，7/7 PASS。
- `npm run check:cleanliness`：退出码 0，0 errors / 0 warnings。
- `npm run check:surface-parity`：退出码 0，11/11 PASS。

测试只有非致命 `ts-jest TS151002` 与 VM Modules experimental warning。50/709 是指定矩阵，不是全仓 `npm test`；lint 是六文件定向 lint，不外推为全仓 lint。未找到 Chief 原始独立日志，但上述计数均已由本审查独立复现。

## 6. B3/B4 与文档证据边界

10 文件 diff 不含任何 B3/B4 evidence、frozen 或 review 文件；针对这些路径的 diff 为空。B4 tracked evidence 最后修改仍在 parent，而非 removal commit。本审查没有运行 B3/B4。Git 可证明本提交未引入新 B4 run/evidence，但不能绝对证明其他目录或外部进程从未启动过 B4。

Score contract 保留 W1-A lexical 与 W1-B1 provenance 语义及 `low_score=0.35`。Removal record 明确 `quality claim: none`；W1-C/W1-D 仍是 internal、quality not evaluated。B4 历史结论保持 internal、non-official、one-run-per-arm、**NO SIGNAL / underpowered**，没有把移除 gate 写成质量提升、无害、等效或 default-on 证据。

## 7. Cleanliness 与最终边界

审查期间 tracked working diff 和 staged diff 均为空，cleanliness 脚本通过；工作树已有一个未跟踪的 `w1b2-removal-review-old-leader.md`，本高参未读取、采纳、修改或删除它。因此不能声称审查前 Git 工作树完全无未跟踪文件。本次只新增 `w1b2-removal-review-high-advisor.md`，由 Chief 后续提交。

**最终结论：功能删除、planner/legacy 兼容与测试 PASS，但整体 BLOCKED；P0 无，P1 为 `recall.ts:1491` 的产品自然语言注释残留。需在产品提交中清理该注释并重新复核。** 该结论仅限结构、兼容性和测试有效性；真实 explicit host/model session、多授权/Other domain、外部多版本 MCP 客户端兼容及任何质量收益仍不在本次证明范围内。B4 的 NO SIGNAL/underpowered 与 official/default-on 限制不变。
