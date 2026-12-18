# 术语表
<!-- wiki-meta {"id":"Glossary","audience":["human","agent"],"status":"mixed","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/storage/StorageAdapter.ts","src/storage/IdempotencyL2.ts","src/sync/protocol.ts","SEALING.md","packages/mcp/src/reconcile-barrier.mjs","packages/mcp/src/fact-reconcile-job.mjs"],"related":["Principles-and-Invariants","Capability-API-and-Sidecar","Outbox-and-Recovery"]} -->
> 状态：main 术语为主，计划术语另标 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

术语先按权威域分类，再记英文缩写。相似名字不代表同一存储、同一状态或同一安全边界。

```mermaid
flowchart TB
  subgraph Committed["已提交权威域"]
    Event["EventLog"] --> Graph["Graph 物化视图"]
  end
  subgraph Local["本机过程与维护"]
    Outbox["Outbox"] --> Reconcile["Reconcile / Re-intent"]
    L1["L1"] --> L2["L2"]
    Barrier["Capability barrier"]
  end
  subgraph Transport["同步簿记"]
    Clock["Vector clock"] --> Watermark["同步水位 / ACK"]
  end
  Graph --> Sync["SyncManager"]
  Outbox --> Capability["Capability API"]
  Capability --> Event
```

## 核心模型

| 术语 | 含义 | 易混点 |
|---|---|---|
| EventLog | 内容寻址、签名、带向量时钟的事件历史 | 不是当前查询视图；未知事件可入日志但不物化 |
| GraphStore | 节点/边的物化图与 mutation batch 入口 | 不是绕过 `MemoryService` 权限与生命周期的通用写口 |
| MemoryService | 记忆业务写入、生命周期、读取和导入入口 | namespace 锁不等于跨设备锁；写还需要 `WritePermit` |
| StorageAdapter | Memory/JSONL/SQLite 共用的持久化接口 | 与 L2 SQLite、barrier SQLite 是三种不同用途 |
| durable batch | 事件、投影和存储元数据的原子提交单元 | 单批 ≤500 ops / 1 MiB；一条逻辑记忆仍可有多条事件 |
| `storageWriteEpoch` | durable 写入代际，用于快照/派生索引新鲜度判定 | 不是同步水位，也不是业务 revision |
| `beginConsistentRead` | 冻结 epoch 的一致读视图，结束时复核一致性 | 不是永久只读快照或全局分布式事务 |

## Capability、sidecar 与 outbox

| 术语 | 含义 | 易混点 |
|---|---|---|
| Capability API | daemon 内 `/internal/memory/v1` 的回环 + token 内部 API | 不是公共 MCP 工具；`/facts/resolve` 是只读 POST |
| Memory Runtime sidecar | 独立进程/包，负责采集、召回、模型和本地重试 | 不直接写图；默认轻量模式不启动 |
| outbox | sidecar 本机持久化的 capability 写请求与 lineage | `queued` 不等于图 committed；不参与同步 |
| lineage / generation | 同一逻辑操作重试/替换的亲属链及轮换代际 | C2.1 re-intent 创建新 root，不用 generation 6 续链 |
| reconcileHold | 维护结算期间使旧 outbox 项不可执行的 fence | 不是记忆事实锁，也不是同步水位 |
| re-intent | 在权威回读证据后，以新 root 接替旧操作 lineage | 不自动修改、退休或删除记忆事实 |
| capability barrier | C2.1 独立 durable 维护屏障，存 IDs/hashes/enums/outcome | 不是 L2，不随 L2 清理，不含记忆正文 |
| accepted / pending / queued | 已受理 / 尚未终态 / 已持久排队 | 都不证明已提交或已同步 |
| committed | capability 已确认必需写入进入本地图/事件 | 不证明远端已 ACK，也不由 HTTP 200 单独推出 |
| ambiguous / possibleCommit | 超时等造成结果未知，可能已提交 | 必须同键重试或权威回读，不能换新键猜测 |

## 幂等与派生缓存

| 术语 | 含义 | 易混点 |
|---|---|---|
| L1 | capability 进程内幂等热缓存 | 重启即失；L1-only 会显式披露降级 |
| L2 | 本机 `capability-idempotency.sqlite` 收据元数据缓存 | 非权威、可丢、不同步；不是图存储，不含记忆正文 |
| graph marker / opRecord | 从图节点 metadata 或 `internal_object_op` 事件恢复的幂等证据 | 与可丢 L1/L2 不同，可用于权威对账 |
| `internal_object_op` | main 中 `delete` 或 `reintent` 的内部操作事件 | 存在事件不等于允许自动改事实；remote apply 不物化普通节点 |
| FactIndex | 从一致读快照重建的 capability 内存 fact/preference 索引 | 非权威、不落盘、不写 L2；过期/超限不能给确定结论 |
| ConflictProjection | 读取时按域保留事实冲突 sides/provenance/warnings 的投影 | 不等于传输层 LWW；功能冲突不自动选 winner |
| `conflict_terminal` | 自动维护无法安全推进时留下的可见本地终态/marker | 不代表冲突已解决、已选 winner 或事实已退休 |
| predicate cardinality | 谓词是 functional、multi 或 unknown 的本地注册语义 | unknown 保守按 multi，不擅自当单值 |

## 同步与信任

| 术语 | 含义 | 易混点 |
|---|---|---|
| vector clock | 按作者计数表达因果关系的时钟 | 不是物理时间，也不直接等于对端已 ACK |
| 同步水位 | per-(peer, namespace, author) 的已确认供给进度 | 只能由 ACK/快照应用证据推进；hello 自报不能抬高 |
| 订阅 | 阅读意愿与及时同步义务 | 不是域级 ACL；空本地配置与 wire 空数组语义要看 `subscribeAll` |
| `device_revoke` | 对指定设备作者的移出/否定 | 不连坐其邀请的后代；握手成功不等于可供数据 |
| `device_restore` | 恢复身份但重置既有信任历史 | 恢复前策略记录不复活，需要重新订阅 |
| 宿主 spool / buffer | 宿主自己保存的待移交请求副本 | 不是 Mebular committed，也不是 sidecar outbox |
| CMF | Canonical Memory Format 的交换投影 | 不是第二权威存储；导入后仍产生图事件 |

## 状态与历史标签

- **main**：当前指定 `origin/main` 基线中的实现。
- **AB**：0.4 durable storage / capability idempotency 工作包的历史标签；#401 已合入 main，不再表示一个独立的“未合并轨道”。
- **C1 / C1.1**：outbox lineage、rotation、reader barrier 与锁/恢复加固工作包；#396、#399 已合入。
- **C2.1 / C2.2**：自动 reconcile/re-intent 与 FactIndex/冲突读取工作包；#408、#409 已合入。
- **C2.3（计划）**：`MemoryReconcilePlanner`、共享 `BoundedPlannerQueue` 等专项名称在本基线未检出；不要与现有 `InterventionPlannerQueue` 或 fleet `TaskPlanner` 混同。
- **D 专项（计划）**：这里仅指桌面/L2 原生 SQLite 可用性与发布门禁的后续专项，不否定当前 Electron 桌面壳的存在。

## 核验来源

- `src/storage/StorageAdapter.ts`、`src/storage/IdempotencyL2.ts`、`src/storage/IdempotencyIndex.ts`
- `src/sync/protocol.ts`、`src/sync/syncmgr/SyncManager.ts`、`src/memory/conflict-projection.ts`
- `packages/mcp/src/fact-index.mjs`、`packages/mcp/src/fact-resolve.mjs`、`packages/mcp/src/fact-reconcile-job.mjs`、`packages/mcp/src/reconcile-barrier.mjs`
- `packages/memory-runtime/src/sidecar/outbox/types.ts`、`packages/memory-runtime/src/sidecar/outbox/reintent.ts`
- `SEALING.md`、`docs/limitations/LIMITATIONS_CN.md`
