# 存储与恢复
<!-- wiki-meta {"id":"Storage-and-Recovery","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/storage/StorageAdapter.ts","src/storage/JsonFileStorage.ts","src/storage/SqliteStorage.ts","src/storage/jsonl-format.ts","src/storage/startupRecovery.ts","src/mebular.ts","packages/mcp/src/memory-capability.mjs"],"related":["Architecture-Overview","GraphStore-and-EventLog","Outbox-and-Recovery"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

AB 已合入 main：存储接口包含显式写授权、JSONL v2、durable batch、SQLite boot、一致读和两阶段启动恢复。本页只描述这些当前实现，不再把它们标为分支或计划能力。

## 1. `StorageAdapter` 当前契约

| 能力 | 关键接口 / 常量 | 语义 |
|---|---|---|
| 写授权 | `WritePermit`、`WriteSession`、`StorageWriteCoordinator` | 所有写原语需要显式 permit；失锁、撤销或伪造失败关闭 |
| 原子提交 | `commitDurableBatch`、`commitInternalObject` | 事件、投影、opRecord 和 storage meta 同批提交 |
| 维护提交 | `commitMaintenanceBatch`、`commitMaintenanceInternalObject` | 除 permit 外还需独立 `MaintenanceFence`，与普通 API 类型分离 |
| 批次上限 | `MAX_DURABLE_BATCH_OPS=500`、`MAX_DURABLE_BATCH_BYTES=1 MiB` | 超限 `DURABLE_BATCH_TOO_LARGE`，不能静默拆分 |
| 一致读 | `ensureFreshView`、`beginConsistentRead`、`getCommittedWriteEpoch` | 冻结 epoch，结束时用独立当前视图检查一致性 |
| durable 元数据 | `authorCounter`、`vectorClock`、`storageWriteEpoch`、progress/request marker 等 | 支撑重启时钟、派生索引新鲜度和可续跑长任务 |
| 维护 | `migrateSchema`、`compact`、`purgeNamespace` | boot/压缩/显式本机清理都需授权，不等于普通记忆删除 |

`MemoryStorage` 提供共享 Map、过滤和 durable commit 逻辑；JSONL 与 SQLite 在其上实现持久化、read-through 和一致读。纯内存模式仍是易失适配器，不承担重启持久性。

## 2. 持久化适配器

| 适配器 | 当前格式与打开方式 | 写入与恢复 | 主要边界 |
|---|---|---|---|
| `JsonFileStorage` | JSONL v2 `batch` / `compact-chunk`，含 `seq`、`epoch`、`prev`、`checksum`、`byteLength`；兼容读取 legacy op | 普通 open/replay 只读稳定快照，尾部坏行只在内存视图忽略；取得写锁并验主后才修复尾部。batch 写入与 compact 使用 durable 文件协议 | 打开本身不创建/截断文件；不能把尾部容忍理解为自动静默修复 |
| `SqliteStorage` | 内建 `node:sqlite`；只读 inspect 区分 absent/empty/needs_boot_recovery/needs_migration/ready | boot 在 LCK-4 和 schema guard 下由受监控 helper 做 WAL recovery/integrity；写连接 WAL + FULL + `BEGIN IMMEDIATE`，独立只读连接/视图 | 缺少 `node:sqlite` 时结构化失败；需要 boot recovery 时不能伪装成普通 ready；`compact()` 不是 VACUUM 或物理压缩 |
| `MemoryStorage` | 进程内 Map，可注入测试/纯内存场景 | 实现统一 durable 语义但不提供磁盘持久性 | 进程退出即失，不能作为跨重启证据 |
| 可选静态加密 | `StorageCipher` 对落盘 payload/记录使用 `enc:v1:` 信封 | 缺密钥或错密钥如实报错 | 不改变事务、同步或额外副本的保留语义 |

## 3. 启动与恢复时序

```mermaid
sequenceDiagram
  participant M as Mebular.initialize
  participant A as Adapter
  participant B as Boot / Schema
  participant E as EventLog
  participant R as StartupRecovery
  participant V as ConsistentRead
  M->>A: open（只读 inspect / stable replay）
  M->>B: withBootWriteLock + migrateSchema
  B->>A: schema / SQLite helper 完成后返回
  M->>E: restore（合并 durable meta 与事件时钟）
  M->>R: runStartupRecovery
  R->>V: 阶段1：冻结 epoch，分页扫描 meta/events/nodes
  V-->>R: end() 一致且 epoch 未变
  R->>R: 校验并构造不可变 repair plan
  R->>A: 阶段2：LCK-4 + progressWatchdog 幂等 apply
  A-->>M: ready 或结构化失败
```

### 两阶段恢复的实际覆盖

- **阶段1零写**：检查 meta schema、作者计数、向量时钟、`storageWriteEpoch`、op purge filter、progress/request 形状；在单一 frozen view 中扫描并复核结束 epoch。错误时不得推进 epoch。
- **阶段2幂等 apply**：在写锁下应用 repair plan，可重入。
- 修复目标包括代码明确识别的内部对象投影差异、内部对象删除墓碑和 `internal_object_op delete` 目标。scan 会校验 op record/marker/supersession 并生成 repair plan 与统计；它不会安装或重建 capability 持有的 `OpIndex`、`IdempotencyMarkerIndex`、`SupersessionIndex`，实际派生索引由 capability 后续按 epoch 重建或增量维护。
- 这不是“对所有普通节点的任意历史事件—投影差异做全量通用修复”的承诺。判断某个恢复场景是否覆盖，必须对照 `scanStartupRepairPlan` 的具体分支。

## 4. 一致读与派生索引

`beginConsistentRead()` 返回 `frozenEpoch` 和只读视图；`end()` 返回当前 epoch 与 `consistent`。FactIndex、IdempotencyMarkerIndex、OpIndex 和 contentHash 索引使用这一契约判断快照是否可安装。

正确顺序是：**冻结读取 → 使用同一视图 → end 复核 → 才安装派生索引**。先读一个 epoch、再从另一个视图读内容，不能证明一致。派生索引失效时应重建或 deferred，不得用过期缓存给确定性答案。

## 5. 逻辑目录与不同 SQLite 用途

| 逻辑位置 | 内容 | 权威与同步 |
|---|---|---|
| `<storagePath>` | 权威节点/边/事件、storage meta | 图/事件权威；事件按策略同步 |
| `syncStatePath` | ACK 集合、peer/namespace 水位和快照簿记 | 本机同步侧文件，不参与图事务，不静默重置损坏状态 |
| `<home>/memory-runtime/outbox/` | sidecar 待重试请求、lineage、reader 和维护恢复记录 | 本机操作协议，不同步 |
| `<home>/memory-runtime/capability-idempotency.sqlite` | L2 幂等收据元数据 | 可丢缓存，不含记忆正文，不同步 |
| `<home>/memory-runtime/reconcile/capability-barriers.sqlite` | C2.1 durable barrier 与维护证据 | 本机维护数据，独立于 L2，不同步 |

图存储 `SqliteStorage`、L2 SQLite 和 barrier SQLite 是三个不同职责的数据库。删除其中一个缓存/维护文件的影响不能类推到另外两个。

## 6. 与 sidecar 恢复的分界

主存储恢复处理 durable graph/event/meta；sidecar 另有 `BoundedOutbox.init`、rotation/replacement/revival recovery、reader registry、`recoveryBlocked` 和 C2.1 worker 维护。两者通过 capability/daemon IPC 协作，sidecar 不直接运行主存储恢复。详见[Outbox 与恢复](Outbox-and-Recovery)。

## 关联页面与核验来源

- [架构总览](Architecture-Overview) · [GraphStore 与 EventLog](GraphStore-and-EventLog) · [Outbox 与恢复](Outbox-and-Recovery)
- `src/storage/StorageAdapter.ts`、`src/storage/WritePermit.ts`、`src/storage/MemoryStorage.ts`
- `src/storage/JsonFileStorage.ts`、`src/storage/jsonl-format.ts`
- `src/storage/SqliteStorage.ts`、`src/storage/sqlite-boot-helper.mjs`
- `src/storage/startupRecovery.ts`、`src/storage/IdempotencyIndex.ts`
- `src/mebular.ts`、`src/crypto/StorageCipher.ts`
- `packages/mcp/src/memory-capability.mjs`（`ensureIndexesCurrent`、`maintainIndexesAfterCommit`）
