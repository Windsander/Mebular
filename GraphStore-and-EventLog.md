# GraphStore 与 EventLog
<!-- wiki-meta {"id":"GraphStore-and-EventLog","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/eventlog/EventLog.ts","src/core/GraphStore.ts","src/types/event.ts","src/sync/apply.ts","src/storage/internal-objects.ts"],"related":["Memory-Read-Write-Path","Sync-and-P2P","Storage-and-Recovery"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

事件日志承载已提交历史，GraphStore 维护节点/边物化投影。AB 合入后，本地事件与投影在同一 durable batch 中提交；远端事件也与冲突结果、时钟和 epoch 同批提交。

## 1. 本地与远端物化

```mermaid
flowchart TB
  Local["MemoryService 写路径 / GraphMutationBatch"] --> Materialize["EventLog materialize"]
  Materialize --> Event["内容寻址 + Ed25519 签名"]
  Event --> Commit["commitDurableBatch"]
  Commit --> Log["事件历史"]
  Commit --> Graph["节点/边投影"]
  Commit --> Meta["作者时钟 + epoch"]
  Commit --> Emit["提交后 event-appended"]
  Remote["已验信远端事件"] --> Apply["applyRemoteEvent 冲突规则"]
  Apply --> Commit
  Internal["internal_object_op"] --> Validate["校验 op data"]
  Validate --> Exact["仅存 exact event，不物化普通节点"]
  Exact --> Commit
```

- 本地事件由 adapter 在 durable batch 内分配作者计数和向量时钟，EventLog 的 materializer 计算内容 ID 与签名；GraphStore 用对应事件时钟生成投影。
- `event-appended` 在本地提交成功后按事件逐个发出；远端 append/apply 不通过本地 push 通知造成回弹。
- `internal_object_op` 已是 main 的可应用事件类型，支持 `delete | reintent` 数据形状与校验。远端应用只保存 exact event，不直接物化普通节点/边；派生索引和启动恢复负责解释它。

## 2. EventLog 契约

### 内容、签名与时钟

事件的规范化签名/寻址字段为 `type`、`data`、`timestamp`、`vectorClock`、`author`，以及存在时的 `namespace`。ID 形如 `sha256:<canonical unsigned event hash>`；配置签名者时使用设备 Ed25519 私钥签名。

- `authorCertificate` 与 `authorCertificateChain` 用于中继/多跳信任验证，不参与事件 ID 或签名内容。
- 节点/边本身不逐条签名，真实性由事件签名和内容寻址承载。
- `EventLog.restore` 合并 durable author clock 与全部既有事件的向量时钟；重启后作者计数不能回退。
- `appendRemote` 保存远端 exact event、按 ID 去重并合并时钟，不重签或改写远端内容。
- `verifyEvent` 同时核对内容 ID 与 Ed25519 签名；同步层对**新到且尚未持有**的事件还要验证设备信任与当前移出状态，不能只验数学签名。已持有重复事件按内容寻址去重，当前实现跳过这两项复查。

### 事件类型

可物化白名单包括 `node_created`、`node_updated`、`node_deleted`、`edge_created`、`edge_updated`、`edge_deleted`、`tag_added`、`tag_removed` 和 `internal_object_op`。策略事件位于 `__policy__`，用于订阅、声明、移出、恢复等授权视图。未知类型可保存到日志并计入诊断，但不物化为图状态；这不构成混版兼容承诺。

## 3. GraphStore 与删除

- 常见记忆类型为 `entity`、`fact`、`episode`、`skill`、`meta`，另有 `detail_record`、Compact/SelfRecord/ContextCheckpoint 等内部对象与 `tombstone`。
- `createNode/updateNode/updateNodeValidity/deleteNode/createEdge/.../addTag` 都要求 permit，并可被组合到一个 mutation batch。直接使用 GraphStore 不会自动获得 MemoryService 的域权限、生命周期或 contentHash 语义。
- 普通节点/边删除写 `deletedAt`、`validTo`、`updatedAt` 和删除事件；目标缺失时，远端删除也可补墓碑以抵抗乱序复活。
- `updateNodeValidity` 是受控有效期入口；普通 `updateNode` 不提供任意重写有效时间的捷径。
- 图遍历是有界 BFS，支持深度、关系、方向、namespace 与是否含删除等过滤。

## 4. 远端冲突决策

```mermaid
flowchart TB
  Event["远端事件"] --> Known{"同事件 ID 已存在？"}
  Known -->|是| Duplicate["免验签/移出复查；duplicate + projection repair，可 ACK"]
  Known -->|否| Trust{"新 ID：验签与当前移出检查通过？"}
  Trust -->|否| Reject["新事件拒绝 / 隔离，不 ACK"]
  Trust -->|是| Type{"事件类型"}
  Type -->|internal_object_op| Op["校验并保存 exact event"]
  Type -->|未知| Unknown["保存日志，不物化，stale/诊断"]
  Type -->|图事件| Clock{"与本地向量时钟比较"}
  Clock -->|greater| Apply["应用远端投影"]
  Clock -->|less / equal| Stale["stale / duplicate，不覆盖内容"]
  Clock -->|concurrent| Resolve["删除优先 → 较晚 validFrom → updatedAt / createdBy tie-break"]
  Resolve --> Apply
  Duplicate --> Batch["恰好一个 durable batch"]
  Op --> Batch
  Unknown --> Batch
  Apply --> Batch
  Stale --> Batch
```

补充规则：

- 并发删除优先于更新，防止更新复活墓碑。
- 带有效性时间的版本先比较较晚 `validFrom`；其余按 `updatedAt`，平局按实体 `createdBy` 字典序做确定性 tie-break。
- 标签按 OR-set 风格处理，并发 add/remove 时增优先；实体时钟始终合并推进。
- 每次 `applyRemoteEvent` 将 exact event、最终投影（或空投影）和存储元数据放入一个 durable batch。
- 当前 `applyOffer` 对未持有新事件执行移出隔离；已持有重复事件可 ACK 并做 projection repair，即使作者后来被移出。这与 `SEALING.md` 的绝对“不 ack”表述存在实现/规范差异，详见 [MAINTENANCE](MAINTENANCE)。

> 这套规则解决的是**传输/物化收敛**。C2.2 ConflictProjection 处理的是同一域内 functional fact 的语义多值冲突；LWW 已选出物化版本并不授权读取层隐藏其他冲突 sides。

## 5. 快照与恢复的关系

初始快照可转移物化 nodes/edges 和 namespace clocks，但不转移完整事件历史；接收方保守 upsert，发送方只在 `snapshotApplied` 后推进水位。它不是完整冲突合并，详见[同步与去中心化网络](Sync-and-P2P)。

启动时的两阶段 scan/apply 会校验 storage meta、op record，并修复代码明确覆盖的内部对象投影/墓碑和 delete target；不能把它泛化为“任意历史图分歧都会自动修复”。详见[存储与恢复](Storage-and-Recovery)。

## 关联页面与核验来源

- [记忆读写路径](Memory-Read-Write-Path) · [同步与去中心化网络](Sync-and-P2P) · [存储与恢复](Storage-and-Recovery)
- `src/eventlog/EventLog.ts`、`src/types/event.ts`、`src/core/GraphStore.ts`
- `src/sync/apply.ts`、`src/sync/grantPolicy.ts`、`src/sync/syncmgr/SyncManager.ts`
- `src/storage/internal-objects.ts`、`src/storage/IdempotencyIndex.ts`、`src/storage/startupRecovery.ts`
- `src/memory/conflict-projection.ts`
