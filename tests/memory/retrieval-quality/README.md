# 0.3.9 retrieval quality smoke fixture

测试专用的 evidence-aware deterministic harness，对应设计文档 §8。只评价固定 records 上的 candidate retrieval/ranking，不评价 write/extraction、planner、最终拒答或端到端答案。

## v1、v2 与 legacy 的关系

- **v1 baseline 已撤回**：30 条结果全部看过，且 evidence/no-answer 指标存在语义缺陷；不得作为 P1a 对比基线。
- **v2 主 baseline**：`0.3.9-retrieval-smoke-v2`，72 条主 records、30 条主查询，顺序为 q001–q015 + q031–q045。
  - q001–q015：v1 dev，修订后继续作为 **dev**。
  - q031–q045：全新 `n01–n06` entities/topics/queries，作为 **new holdout**。
- **legacy regression**：v1 原 holdout q016–q030 和 36 条 `mem.h*` records 移入 `legacy.ts`，split 固定为 `legacy`。它单独运行、单独写 raw output，**不进入 v2 主指标或 committed baseline summary**。
- q018/q027/q028 保留原 ID 和修正后的 evidence 标注，但只属于 legacy；不能用这些已看过查询充当 untouched holdout。
- new holdout 首次运行后若被用于调整产品、参数或查询，也必须降级为 dev 并另建 holdout。

主 dev/new holdout 按 entity、topic group、template 和 namespace 隔离。主物料和 legacy 物料使用独立 namespace，并可独立加载。

## 防泄题与运行边界

- 全部 records 都是 synthetic；不读取 MemoryArena、benchmark answer，不按 task ID 分支。
- evidence IDs、split、group、evaluator 只存在于 `tests/memory/**`。loader 在测试物料物化前删除这些评测字段；产品 API 不接收 gold 或 fixture 路径。
- 固定结构化物料通过真实 `appendRemote` + `applyRemoteEvent` 路径加载，不评价 `writeRecords`。物理 `baseline-node-*` / `baseline-edge-*` 仅按加载顺序确定，不包含 gold fixture IDs；raw output 同时保留物理 IDs 和稳定 fixture IDs，提交版摘要只保留稳定 fixture IDs。
- `appendRemote` + `applyRemoteEvent` 在这里仅是测试物料物化路径，不评价签名、信任链或 `writeRecords`，不能据此声称完整 sync 验证。
- 不配置自定义向量索引，使用真实 `Mebular` + `MemoryService.query` 默认初始化路径。主测试还会比较两次独立 app/存储加载的完整稳定结果，防止随机 ULID/edge tie-break 改变 MRR。
- entity relation 的语义固定为 **seed record → shared entity → related target**，不是声称存在 seed→target 直接边。
- v2 至少一组 target 不重复 seed entity/predicate 的高权重文本；这避免完全无法区分 lexical/graph，但当前 harness 仍不是 graph 消融实验，不能把分数变化直接归因于 graph。

## Evidence 语义

不再使用扁平 `expectedMemoryIds` 混装 alternatives。每个 query 使用以下一种 evidence：

1. `answer + any-of`：任一 evidence group 充分即答案证据充分。group 内也可有多个 alternatives。
2. `answer + all-required`：每个 group 都至少满足一个 alternative 才充分。
3. `premise`：命中指定记录可支持否定错误前提/拒答，不表示回答出了用户询问的属性值。
4. `none`：没有可支持答案的记录。

一个 alternative 的 `allOf` 内所有 IDs 必须同时出现才满足该 alternative。因此：

- q012/q013/q028：current fact 或 decision 任一充分。
- legacy q027：current fact 单独充分；old fact + decision 共同构成另一条充分 alternative；decision 单独可以是 relevant evidence，但**不是 sufficient evidence**。
- q041：旧巡检 fact 和改期 decision 两个 groups 都是必需证据。
- q018 和 q033：negative/premise support，而不是“任何返回都算 false recall”。

## 指标定义（`evidence-hit-sufficient-v2`）

- **Hit@3**：answer queries 中，top 3 出现任一 relevant evidence 的比例（macro）。部分 allOf 证据也可 relevant。
- **MRR@10**：answer queries 第一条 relevant evidence 的倒数排名均值；未命中记 0。
- **SufficientEvidence@3 / @10**：answer queries 中完整 evidence expression 在 top 3/10 满足的比例（macro）。不使用 micro Recall 分母。
- **Precision@3**：top 3 relevant evidence 数 /（answer queries × 3），空槽仍计入分母。
- **exact fidelity**：exact 查询唯一 singleton evidence 是否位于 rank 1。
- **any-candidate rate**：no-answer queries 返回任意 candidate 的比例；只是 candidate 诊断。
- **unsupported-candidate rate / count**：no-answer queries 中，返回非 evidence 支持的 candidate。premise-support 命中不算 unsupported。
- **premiseSupport@3 / @10**：premise queries 中指定否定前提证据的命中率。
- **namespaceIsolationViolation**：对**全部 query rows**检查是否返回请求 namespace 之外的 record，并输出 rate/count/IDs。它不等于完整 ACL、安全或最终拒答证明。

没有 planner/context injection，因此不报告 final abstention accuracy；`rawCandidates` 和 `injectedIds` 不可观察，保持 `null`，`totalMatches` 和 selected IDs 如实记录。

## 默认运行（只写 ignored raw output）

```bash
RETRIEVAL_QUALITY_FIXTURE_COMMIT="$(git rev-parse HEAD)" \
  npm test -- tests/memory/retrieval-quality/retrieval-quality.test.ts --runInBand
```

默认输出：

```text
tests/memory/retrieval-quality/__results__/baseline.json
tests/memory/retrieval-quality/__results__/legacy-regression.json
```

可用 `RETRIEVAL_QUALITY_OUTPUT` 和 `RETRIEVAL_QUALITY_LEGACY_OUTPUT` 改路径。默认测试**不会**写入或覆盖 `baseline-summary.json`。

每查询固定 `limit=10`、`offset=0` 并执行两次；默认 `asOf=2025-06-15T12:00:00Z`，temporal 查询使用各自固定值。`Date.now()` 固定，节点/边/事件时间与 ID 也由固定加载顺序确定。结构/证据语义错误、单次或跨独立加载结果不确定、namespace 越域会非零退出；普通 miss 不设质量硬门禁。

## 显式生成提交版摘要

先提交 fixture/harness 代码，再以该 fixture commit 显式生成并单独提交摘要：

```bash
RETRIEVAL_QUALITY_GENERATE_SUMMARY=1 \
RETRIEVAL_QUALITY_FIXTURE_COMMIT="<fixture-code-commit>" \
  npm test -- tests/memory/retrieval-quality/retrieval-quality.test.ts --runInBand
```

只有 `RETRIEVAL_QUALITY_GENERATE_SUMMARY=1` 才写：

```text
tests/memory/retrieval-quality/baseline-summary.json
```

摘要包含 base/fixture commit、fixture/harness 版本和源文件 SHA-256、query order/limit/default asOf/vector 配置、指标定义版本、总/分类/逐 query 稳定 fixture-ID 结果，以及 `scope=internal`、`official=false`。fixture hash 只覆盖主 v2 `fixture.ts`；legacy 不属于主摘要。

30 条仅是 internal smoke/baseline，不是统计显著结论或 official MemoryArena 分数。当前 base 已包含 P0 `asOf` 修复；harness 只调用 `query`，无需兼容 P0 前的 `search` 行为。
