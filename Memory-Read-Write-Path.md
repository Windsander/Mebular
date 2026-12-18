# 记忆读写路径
<!-- wiki-meta {"id":"Memory-Read-Write-Path","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/memory/MemoryService.ts","src/memory/MemoryStore.ts","src/core/GraphStore.ts","src/eventlog/EventLog.ts","src/storage/StorageAdapter.ts","src/memory/conflict-projection.ts"],"related":["GraphStore-and-EventLog","Storage-and-Recovery","Capability-API-and-Sidecar"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页描述 main 的记忆写入、读取与生命周期。AB 已合入，因此写面采用显式 `WritePermit` 和 durable batch；不能再沿用“事件与投影分两次独立落盘”的旧描述。

## 1. 写入总览

```mermaid
flowchart LR
  Entry["MCP / Console / capability / import"] --> Service["MemoryService"]
  Service --> Permit["显式 WritePermit"]
  Permit --> Locks["namespace 业务锁 + 去重/校验"]
  Locks --> Batch["事件规格 / GraphMutationBatch"]
  Batch --> Commit["commitDurableBatch"]
  Commit --> Events["内容寻址签名事件"]
  Commit --> Projection["节点/边物化投影"]
  Commit --> Meta["clock + storageWriteEpoch + marker"]
  Commit --> Notify["提交后 event-appended"]
  Notify --> Sync["后续同步，非本次提交证明"]
```

1. **入口归一**：公共 MCP、Console/Admin、capability、import 与 fleet 复用 `MemoryService` / `MemoryStore`。sidecar 只能经 capability 进入，不直接写图。
2. **显式授权**：`MemoryService.withPermit` 和底层写原语调用 `StorageWriteCoordinator.assertWriteLocked`；无 permit 或 permit 失效会失败关闭。
3. **业务校验与去重**：按排序后的 namespace 获取业务锁，校验类型、生命周期、关联目标和权限。`contentHash` 去重是 per-namespace、active-only，只覆盖带 hash 的新写记录；旧记录没有 hash 不会静默回填。索引按 durable `storageWriteEpoch` 校验并在需要时从一致读重建。
4. **构造一个逻辑批次**：主 `writeRecords` 路径直接构造事件规格和投影回调并调用 storage；更新、supersede、retire、archive、delete 及相应 detail 级联使用 `GraphMutationBatch` 汇总变更。两条路径都进入同一 adapter durable commit。
5. **原子 durable 提交**：adapter 在同一 `commitDurableBatch` 中分配作者计数/向量时钟、materialize 签名事件、生成图投影并更新存储元数据。单批上限为 500 ops / 1 MiB，超限整体拒绝，不在请求内静默分批。
6. **提交后副作用**：本地已提交事件通过唯一发射点逐个触发 `event-appended`；向量索引和同步是后续步骤，失败不能倒写成“图未提交”。

> 一条逻辑记忆可以产生 `node_created`、metadata 更新、tag 和 edge 等多条事件。当前保证的是这些事件与对应投影可在同一 durable batch 原子提交，而不是“一记忆一事件”。

## 2. 生命周期

```mermaid
stateDiagram-v2
  [*] --> Current
  Current --> Superseded: fact 被有效替代
  Current --> Retired: retire
  Current --> Archived: archive
  Archived --> Current: unarchive
  Current --> Deleted: delete / tombstone
  Archived --> Deleted: delete / tombstone
  Superseded --> Deleted: delete / tombstone
  Retired --> Deleted: delete / tombstone
  Deleted --> [*]
```

| 操作 | 写入语义 | 默认读取 |
|---|---|---|
| 新建 | active；fact 可有 `validFrom/validTo`，新写可带 `contentHash` | 过滤墓碑、内部对象、归档和 lifecycle inactive |
| supersede | 对有效 fact 缩短/结束 `validTo`，写 lifecycle metadata 和 `supersedes` 边；同批提交 | 旧项默认排除，`includeHistory` 或适用的 fact `asOf` 可回查 |
| retire | fact 结束/缩短 `validTo` 并写 retired metadata；其他可退休类型只改 metadata | 默认排除；非 fact 的 `asOf` 不回卷 lifecycle |
| archive / unarchive | 正交的 `metadata.archivedAt`，可逆，不等于墓碑 | 默认排除，`includeArchived` 可查 |
| delete | `deletedAt + validTo + node_deleted`；没有存活引用的关联 detail 可同批级联墓碑 | 默认排除，墓碑随同步传播，不是物理擦除 |
| detail | 受类型、保留期、配额、证据关联与域权限约束，经同一图/事件体系 | detail 与 record 分开授权/读取，缓存不是权威 |

`writeDetails` 先对全部 item 做形状、域、引用、保留期等初始校验，失败会 fail-fast、整请求失败。通过初始校验后，特定逐项配额失败或 duplicate 补齐 `recordIds` 超限等才可形成 `partial`；成功图变更仍合并到一个 mutation batch，不表示成功项之间是独立的非事务写入。

当前源码仍保留三项容易误判的生命周期边界：

- 尚未结束的 finite `validTo` fact 可以延长；只有已结束事实不能重新打开，不能把“只能缩短”写成无条件规则。
- `history()` 的 conversation episode 路径未按 retired lifecycle 做同样的过滤，不能用 fact 读面规则概括全部历史接口。
- core 层同状态重复 archive 会刷新 `archivedAt` 并写新事件；使用相同 capability idempotency key 的成功重放是另一层语义。

写入重放必须区分 capability 幂等、graph marker/opRecord 与 core `contentHash`：它们在不同层工作，不能任选一层就宣称端到端永久去重。结果未知时沿用同一幂等键并做权威回读，详见[Outbox 与恢复](Outbox-and-Recovery)。

## 3. 读取路径

```text
MCP / Admin / capability / sidecar
  → MemoryService.query / search / history / profile / skills / graph / detail
  → MemoryStore / GraphStore 的 durable read-through 物化视图
  → 词法 + 可选向量 + 有界图扩展
  → 权限、生命周期与 ConflictProjection 投影
```

- 公共读取不重放事件日志来回答查询；持久适配器通过 `ensureFreshView` 刷新物化视图，并非只在启动时读一次。需要冻结快照的派生索引另用 `beginConsistentRead`，并非所有查询都自动共享一个冻结视图。读取可更新内存索引或本地 cache，但不写图/事件/outbox。
- 默认排除墓碑、内部对象、归档和 inactive lifecycle；`includeArchived`、`includeHistory` 与 fact/preference 的 `asOf` 分别控制不同可见性，不能混用。
- 查询组合字段词法匹配、可选向量检索和图扩展；结果保留 provenance 与 `relevanceKind`（lexical/vector/rrf 等），单个信号失败可降级而不是伪造另一信号的成功。
- capability 在 core 之前解析逻辑 actor 和可读域；可读域为空时短路。core namespace filter 不是可替代 capability 的 deny-by-default ACL，`agentId` 也不是认证。
- C2.2 `ConflictProjection` 在读取时补充 per-domain 冲突组、sides、provenance 和 warnings。功能谓词冲突不自动选 winner；未获得完整可验证 sides 时要保守标记，而不是展示单侧为确定事实。

## 4. 只读事实解析

`POST /internal/memory/v1/facts/resolve` 使用有界 FactIndex 与一致读 epoch 复核，输出 `resolved | multiple | conflict | missing | deferred | forbidden` 等结果。索引过期、超限、权限不足或预算耗尽时不得给出无依据的确定结论。

该路由是只读 POST：不会写图、事件、outbox、L2 或 conflict job/marker。它也不是公共 MCP 新工具。具体预算与冲突语义见[Capability API 与 Sidecar](Capability-API-and-Sidecar)。

## 5. 边界提醒

- durable batch 不消除长任务分页：`applySnapshot` 当前使用分页 durable batch 和 progress/final marker；`MemoryService.import` 仍按适配器逐项写入，不能声称具备同样的 durable-progress 保证。
- 本地写入确认不证明远端已 ACK；同步由 [SyncManager](Sync-and-P2P) 后续完成。
- 普通删除是协作式墓碑传播；显式 namespace purge 是另一操作。详见[限制与安全](Limitations-and-Security)。

## 关联页面与核验来源

- [GraphStore 与 EventLog](GraphStore-and-EventLog) · [存储与恢复](Storage-and-Recovery) · [Capability API 与 Sidecar](Capability-API-and-Sidecar)
- `src/memory/MemoryService.ts`、`src/memory/MemoryStore.ts`、`src/memory/detail.ts`、`src/memory/visibility.ts`
- `src/core/GraphStore.ts`、`src/eventlog/EventLog.ts`、`src/storage/StorageAdapter.ts`
- `src/memory/conflict-projection.ts`
- `packages/mcp/src/memory-capability.mjs`、`packages/mcp/src/fact-index.mjs`、`packages/mcp/src/fact-resolve.mjs`
