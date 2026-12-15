# GraphStore 与 EventLog

> 状态基线：`origin/main@44ead0ae`。本页描述 **【main】已实现** 的事件/图模型；AB/设计新增的事件类型与
> durable batch 语义在末尾单独标注。

## 1. 关系总览

```mermaid
flowchart TB
  Op["GraphStore 写操作\ncreate/update/delete/edge/tag/validity"] -->|1 append（内容寻址 + 签名）| Ev["EventLog"]
  Ev -->|putEvent| Store["StorageAdapter"]
  Op -->|2 写物化状态| Graph["图投影（node / edge）"]
  Graph -->|putNode / putEdge| Store
  Store --> Mem["进程内索引（读路径）"]
  Ev -.->|本地 append 发 event-appended| Sync["SyncManager push-on-write / 监控"]
  Ev -->|appendRemote + applyRemoteEvent| Remote["远端事件应用到物化图"]
```

- **事件日志是单一事实源**：写入先成为内容寻址、签名的 Ed25519 事件；图节点/边是事件流在当前设备的物化投影。
- **事件 ID 内容寻址**：`id = 'sha256:' + sha256(canonicalEventData(unsigned))`；同内容同 ID，重复接收/重放天然幂等。
- **节点不逐条签名**：`Node.signature` 为空串，真实性由事件级签名 + 内容寻址 ID 承载。
- **main 的写入次序是“先事件、后投影”**，两步不是同一存储事务（AB 的 durable batch 才把事件 + 投影 +
  epoch/meta 放入同一原子提交，见 [AB / C2 状态边界](AB-C2-Status-and-L2-Boundary)）。

来源：`src/eventlog/EventLog.ts`、`src/core/GraphStore.ts`、`src/sync/apply.ts`。

## 2. EventLog

### 2.1 事件结构

```ts
interface Event {
  id: string;                 // 'sha256:' + 规范化内容哈希
  type: EventType;            // node_created / node_updated / node_deleted / edge_* / tag_* / 策略事件 / ...
  timestamp: number;
  vectorClock: Record<string, number>;
  data: Record<string, unknown>;
  author: string;             // 设备 ID
  signature: string;          // Ed25519，base64；无签名者时为空
  namespace?: string;         // 记忆分区；参与新事件的规范化签名/寻址；缺失按 'default'
  authorCertificate?: DeviceCertificate;       // 不参与 ID/签名
  authorCertificateChain?: DeviceCertificate[]; // 不参与 ID/签名，用于中继/多跳信任链
}
```

- **规范化**：`canonicalize` 递归按键名排序，保证同内容同字节序列。`canonicalEventData` 固定字段集
  （`type`、`data`、`timestamp`、`vectorClock`、`author`，以及存在时的 `namespace`）；证书/链字段不参与
  内容寻址与签名。
- **签名与验签**：本地 `append` 在配置 `EventSigner` 时用设备 Ed25519 私钥对规范化数据签名；
  `EventLog.verifyEvent(event, devicePublicKey)` 同时验证内容寻址 ID 与签名，任一不符返回 `false`。
- **向量时钟**：`append` 自增本设备计数并写入 `vectorClock`；`EventLog.restore` 合并所有既有事件的时钟，
  重启后计数不回退；`appendRemote` 合入远端时钟。
- **本地 vs 远端追加**：
  - `append(...)`：本地写入，写 storage 后 `emit('event-appended', fullEvent)`，是 push-on-write 的信号源；
  - `appendRemote(event)`：同步应用路径，不签名、不改写内容；同 ID 去重并合并时钟，返回
    `'applied' | 'duplicate'`，不触发 `event-appended`，避免远端事件回弹风暴。
- **缺失集**：`missingEvents(remoteClock)` 按作者维度检查 `event.vectorClock[author] > remoteClock[author]`，
  按作者计数、时间戳、ID 排序保证确定性因果序；`SyncManager` 实际发送采用更细的 per-(peer, namespace, author)
  水位（见 [同步与去中心化网络](Sync-and-P2P)）。

### 2.2 事件类型

- 图/记忆基础事件：`node_created`、`node_updated`、`node_deleted`、`edge_created`、`edge_updated`、`edge_deleted`、
  `tag_added`、`tag_removed`（`isApplyableEventType` 对应可物化白名单）。
- 策略事件：位于 `__policy__` 命名空间，例如 `namespace_subscription`、`namespace_declare`、`device_revoke`、
  `device_restore`、`namespace_handoff`、`cloud_name`、`device_name`、`security_tier`、`security_approval`、
  `security_recovery`（`src/sync/grantPolicy.ts`）。策略也是事件，可随同步引导授权视图；`__policy__` 事件
  在供给裁剪中始终放行，但写入/生效只认签发者（设备证书链到用户主密钥）。
- 其他内部/同步相关事件类型以 `src/types/event.ts` 的 `EventType`（含 `string`）与各模块为准；未知事件类型
  **只入日志不物化**（前向兼容），并计入收敛诊断 `unknownEventTypes`。
- **【AB】**分支新增 `internal_object_op` 事件（当前分支可见树包含 `op:'delete'` 与 `op:'reintent'` 两种数据形状/
  校验/op record 与 `SupersessionIndex` 映射）+ 幂等 marker / opRecord；**不属于 main**；自动触发 re-intent 的
  outbox/coordinator 流程仍属 **【计划】** C2.1。
- **【设计·未实现】**Phase 0.5 将 `internal_object_op` 定为 `op:'delete' | 'reintent'` discriminated union 并补齐
  自动触发/结算/屏障契约；`reintent` 无 targets、不受 128 限制，同 scope 同 hash 重试返回 duplicate 且零新
  event/counter/投影/epoch；事件日志不物理删除 op record（37d retention 只针对内部投影/tombstone），namespace
  purge 受 `opPurgeFilters` 保护。

## 3. GraphStore 与图模型

### 3.1 节点与边

- **五类记忆节点**（CMF/规范中的已知类型）：`entity`、`fact`、`episode`、`skill`、`meta`；另有
  `detail_record`、内部对象（Compact / SelfRecord / ContextCheckpoint 等，按 metadata/内部命名空间隐藏）
  与 `tombstone`。
- 节点字段（`src/types/node.ts`、`GraphStore.createNode`）：`id`（ULID）、`type`、`content`、`labels`、`tags`、
  `createdBy`、`createdAt`、`updatedAt`、`validFrom`、`validTo`、`namespace`、`vectorClock`/`clocks`、
  `deletedAt`、可选 `metadata`。
- 边：`source`、`target`、`relation`、`labels`、`namespace`（缺省继承源节点分区）、`validFrom`/`validTo`、
  `deletedAt` 等；图遍历 `GraphStore.traverse` 从起点 BFS，支持深度/边类型/方向/是否含删除/分区过滤与
  visited 防环。
- **删除是墓碑**：`deleteNode` / `deleteEdge` 写 `deletedAt`、`validTo`、`updatedAt` 并追加 `node_deleted` /
  `edge_deleted` 事件；节点内容仍保留在物化节点与历史事件中，**不是物理擦除**。
- **受控 validity 更新**：`GraphStore.updateNodeValidity` 是唯一允许修正 `validTo` 的入口，由 `MemoryService`
  负责校验 record 类型、时间窗、权限与墓碑拒绝；普通 `updateNode` 保持 `validFrom/validTo` 不变。

### 3.2 事件写入与实体时钟

- 每个写方法（`createNode` / `updateNode` / `updateNodeValidity` / `deleteNode` / `createEdge` / `updateEdge` /
  `deleteEdge` / `addTag` / `removeTag`）在配置 `eventLog` 时先 `eventLog.append(...)`，再用事件返回的
  `vectorClock` 覆盖实体时钟后 `putNode` / `putEdge`。
- 事件载荷是节点/边的快照拷贝，避免后续时钟覆盖突变已被内容寻址的事件内容。
- `addTag`/`removeTag` 幂等（已存在/不存在返回现有节点，不写事件）。
- **注意**：`GraphStore` 也保留基本操作；直接绕过 `MemoryService` 的图操作不会享受 `MemoryService` 的
  namespace 写锁、lifecycle guard 或 contentHash 去重。

### 3.3 远端事件应用与冲突规则（`src/sync/apply.ts`）

`applyRemoteEvent(storage, event)` 是 `(本地状态, 事件)` 的纯规则函数，目标是“同一事件流、任意接收顺序，
双端最终状态一致”：

1. **向量时钟占优（greater）**：直接应用；落后/相同（less/equal）→ stale/duplicate（不改变内容，只按规则推进时钟）。
2. **并发（concurrent）**：
   - **删除优先于更新**：并发删除不会被更新复活；
   - **带时间有效性的事实**：`validFrom` 较晚者胜（新事实作废旧事实）；
   - **其余 LWW**：`updatedAt` 较新者胜；平局按作者 ID 字典序大者胜（确定性）。
3. **墓碑补写**：目标缺失时删除事件也落墓碑（`type:'tombstone'`），防止乱序到达的创建事件复活数据。
4. **标签 OR-set**：并发对同一标签的 add/remove 采用“增优先”，删除方重发即可生效；时钟始终合并推进不回退；
   删除优先同样阻止给墓碑补标签。
5. **未知事件类型**：`default` 分支返回 `stale`，不阻塞同步也不物化；`SyncManager` 统计 `unknownEventTypes`。

同步应用管线（`SyncManager.applyOffer`）顺序：已存在同 ID → `appendRemote` 仅合时钟并确认（不重复验签）→
不存在时先 `verifyEventTrust`（直连对端公钥或用户主密钥证书链）→ 被移出作者的事件隔离（不入库不 ack）→
`appendRemote` 入日志 → `applyRemoteEvent` 物化。详见 [同步与去中心化网络](Sync-and-P2P)。

### 3.4 快照与事件的差异

`SyncManager.applySnapshot` 是快速启动路径：发起方在满足阈值与非 `pull` 条件、且对端自报分区水位为空时发送物化
快照（nodes/edges + namespaceClocks；响应方回供不发快照）；接收方直接采纳物化实体（不逐事件验签），只做保守
upsert（本地缺失或快照时钟严格更新才写），并由 `snapshotApplied` 确认后才推进水位；事件历史不随快照转移。
这是 fast-start 的明确取舍，不是完整冲突合并。详见 [同步与去中心化网络](Sync-and-P2P)。

## 4. 保留与压缩约束

- `JsonFileStorage.compact()` 把当前节点/边/事件全量重写（原子 temp+rename），**不丢事件**。注释明确：
  将来若引入自动事件裁剪，必须排除“尚未被所有已授权对端 ACK 的事件”（见 `SyncManager.getPendingEvents`
  与保留约束测试），否则对端会永久缺失记忆。
- 墓碑、历史节点版本与事件内容都保留；`docs/design/0.3.2-stability-contract_CN.md` 明确披露“图删除不是物理
  内容擦除”，额外副本还包括对端快照、outbox/dead 正文、宿主副本与 capability 幂等账本。

## 5. AB / 设计 / C2 边界

- **【AB】**（`feat/0.4-ab-idempotency-core`，未合并）：`internal_object_op`（delete/reintent 数据形状、校验、op record、
  `SupersessionIndex` 映射）、幂等 marker/opRecord 索引（`IdempotencyMarkerIndex`、`OpIndex`）、
  `StorageAdapter.commitDurableBatch` 原子提交事件+投影+epoch/meta、`commitInternalObject` 条件提交、启动两阶段
  恢复；`EventLog` 跨进程/交错写入需在 LCK-4 下从 durable meta 重算作者计数与 vector clock，避免重复 counter/
  回退（见分支 `src/storage/startupRecovery.ts`、`IdempotencyIndex.ts`）。
- **【设计·未实现】**Phase 0.5 定案：`internal_object_op` 的 `delete | reintent` 完整事务/自动触发契约；
  reintent intent（含 barrier/proof/证据）、37d retention、remote `internal_object_op` apply / duplicate 索引修复
  与 purge filter；GraphStore/MemoryService 单逻辑写在 ≤500 ops / ≤1MiB 的 durable batch 中原子提交，否则 413 零写；
  `emitLocalsCommitted` 每本地事件恰好一次触发（失败/回滚/duplicate 不触发）。
- **【计划】**C2.1 自动 reconcile/re-intent 只操作 outbox + op record，**不自动修改/退休/覆盖任何记忆事实**；
  冲突保留双方 + 本地 conflict marker + `conflict_terminal`。

## 6. 核验来源

`src/eventlog/EventLog.ts`、`src/types/event.ts`、`src/core/GraphStore.ts`、`src/sync/apply.ts`、
`src/sync/grantPolicy.ts`、`src/sync/syncmgr/SyncManager.ts`、`src/storage/JsonFileStorage.ts`、
`packages/mcp/src/memory-capability.mjs`、`tests/sync/retention-constraint.test.ts`、
`docs/quality/0.4.0-memory-baseline/invariants.md`、AB 分支可见树 `feat/0.4-ab-idempotency-core@5cf2f280`。
