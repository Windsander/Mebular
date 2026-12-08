# 0.3.9 retrieval quality smoke fixture

测试专用的确定性 baseline harness，对应设计文档 §8。它只评价固定 records 上的 candidate retrieval/ranking，不评价 write/extraction、planner 或端到端答案。

## 边界

- **72 条完全 synthetic records**：fact / preference / episode / entity / skill，固定顺序、固定有效时间和固定 namespace。
- **30 条预注册查询**：15 dev + 15 holdout。每个 split 均为 exact 3、paraphrase 2、entity relation 2、temporal 2、conflict 2、no-answer 2、ACL/namespace 2。
- dev/holdout 按 entity、topic group、查询 template 和 namespace 隔离；同一事实的 paraphrase 不跨 split。
- fixture、expected IDs、split、evaluator 和结果只存在于 `tests/memory/**`。loader 在调用 `MemoryService.writeRecords` 前删除 fixture ID/split/group；expected IDs 从不进入产品读写 API。
- 不读取 MemoryArena，不读取 benchmark/answer，不按 task ID 分支，不做 test-only candidate injection。
- 真实节点 ULID 由正常 `writeRecords` 生成。稳定 fixture ID 仅在离线 evaluator 中映射为 ULID，因此结果同时保留 `topFixtureIds` 与物理 `topIds` 便于跨 commit 对比。
- 不配置自定义向量索引；使用当前默认初始化的真实 `Mebular` + `MemoryService.query` 路径。

## 运行

在仓库根目录：

```bash
RETRIEVAL_QUALITY_COMMIT="$(git rev-parse HEAD)" \
  npm test -- tests/memory/retrieval-quality/retrieval-quality.test.ts --runInBand
```

默认写入（已忽略，不提交）：

```text
tests/memory/retrieval-quality/__results__/baseline.json
```

可用 `RETRIEVAL_QUALITY_OUTPUT` 指定另一个 JSON 路径。Jest 进程在 fixture 结构错误、查询异常、重复查询顺序不确定或 ACL 泄漏时非零退出；普通召回 miss **不会**导致失败，因为 0.3.9 不设质量硬门禁。

当前 base 已包含 P0 `asOf` 修复，harness 只调用 `query`，不需要兼容 P0 前的 `search` 行为。若需历史对照，应在另一个独立 worktree 的所需 commit 上运行同一命令并设置不同输出路径；不要为跑 baseline checkout/rebase 主分支。

## 固定配置与输出

- query order：q001–q030；dev 在前，holdout 在后。
- 每查询执行两次并要求 top IDs 与 `totalMatches` 一致。
- `limit=10`、`offset=0`；默认 `asOf=2025-06-15T12:00:00Z`，temporal 查询使用各自预注册的固定 `asOf`。
- `Date.now()` 在测试中固定，避免写入时间成为非确定性来源。
- 每查询输出 top/expected/relevant/missed IDs、top-3 false positives、hit、MRR 所需 rank、no-answer false recall、ACL leak 和 provenance sources。
- `funnel.rawCandidates=null`：当前 API 不暴露 eligibility 前的 raw hits；记录可观察的 `totalMatches`、selected IDs。没有经过 planner，因此 `injectedIds=null`，不伪造漏斗阶段。

## 指标口径

- **Recall@3**：可回答查询中，top 3 命中的 expected IDs 数 / 全部 expected IDs 数（micro）。
- **MRR@10**：可回答查询的第一条 relevant 倒数排名均值；top 10 未命中记 0（macro）。
- **Precision@3**：top 3 relevant 数 /（可回答查询数 × 3）。空结果仍占三个槽位。
- **exact fidelity**：exact 查询的唯一预注册 gold 位于 rank 1 的比例。
- **no-answer false recall**：no-answer 查询返回任意 memory 的比例；ACL 查询单独报告。
- **ACL leak**：受限/错误 namespace 查询返回任何域外 record 的比例，同时输出 query 数和 fixture IDs；要求为 0。

`summary`、`bySplit`、`byCategory` 都写入 JSON。30 条只是 internal smoke/baseline：`scope=internal`、`official=false`，不能声称统计显著或 official MemoryArena 分数。holdout 若被用于调整产品、参数或查询，应降级为 dev 并另建 holdout。
