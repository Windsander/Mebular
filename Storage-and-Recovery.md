# 存储与恢复

> 状态基线：`origin/main@44ead0ae`。本页先讲 **【main】已实现**；AB 分支的 JSONL v2 / SQLite boot /
> durable batch 与 Phase 0.5 设计统一放在末尾“未实现边界”，避免把 `JSONL v2` 误读成 main 现状。

## 1. `StorageAdapter` 接口（main）

`src/storage/StorageAdapter.ts` 定义统一接口（节点/边/事件 CRUD + `close`）：

```ts
interface StorageAdapter {
  putNode(node: Node): Promise<void>;
  getNode(id: string): Promise<Node | null>;
  deleteNode(id: string): Promise<void>;
  listNodes(filter?: NodeFilter): Promise<Node[]>;
  // putEdge / getEdge / deleteEdge / listEdges 同上
  // putEvent / getEvent / deleteEvent / listEvents 同上
  close(): Promise<void>;
}
```

- **没有跨 node/edge/event 的事务 API**；各写入原语独立执行。
- `MemoryStorage` 是内存 Map 基类；`JsonFileStorage`、`SqliteStorage` 继承它，采用“**先持久化、再更新内存索引**”
  的写穿透模型；打开时重放持久数据重建内存索引。三种适配器共享同一接口语义以便集成测试复用。
- 读取在 main 直接走进程内内存 Map；没有跨进程一致性协议或 durable read-through。单进程单守护部署假设下工作；
  多进程/多写者原子性在 main 明确 deferred（AB/设计处理，见后）。

## 2. 适配器对比（main）

| 适配器 | 持久化方式 | 打开/重放 | 写入 | 压缩/特殊行为 | 限制 |
|---|---|---|---|---|---|
| `MemoryStorage` | 无（纯内存） | 空或测试预置 | 更新 Map | 无持久化 | 进程退出即丢；测试/基类 |
| `JsonFileStorage` | 追加式 JSONL **操作日志**（每行一条 `putNode/deleteNode/putEdge/deleteEdge/putEvent/deleteEvent`；非 v2 batch 格式） | 逐行读取、`applyOp` 重放回内存；**容忍仅末尾一行**的崩溃半行并跳过；非末尾行损坏诚实抛 `STORAGE_READ_FAILED` 并给出行号 | 串行 `writeChain` → `appendFile` 后入内存 | `compact()` 把当前全部节点/边/事件写成 `put*` 行，先 `writeFile(tmp)` 再 `rename` 原子替换；**不丢事件**（未 ACK 事件不得裁剪） | 无 fsync/校验和/epoch；大文件全量重放；尾部半行容忍但不自动截断 |
| `SqliteStorage` | Node 内建 `node:sqlite` `DatabaseSync`（Node ≥ 22.5；Node 20 抛结构化 `STORAGE_SQLITE_NOT_AVAILABLE`） | 建表 `nodes/edges/events`（`id` 主键，payload TEXT），按 `rowid` 顺序重放；自动补 `namespace` 列与索引（旧库迁移） | `INSERT ... ON CONFLICT DO UPDATE` / `DELETE` 后入内存 | `namespace` 列 + 索引用于分区检索；事件另存 `timestamp` | 单连接同步 API；main 未配置 WAL / `synchronous` / 只读连接池 / boot helper；无现成 compact API |
| 静态加密（可选） | `StorageCipher`（`src/crypto/StorageCipher.ts`） | 读取时识别 `enc:v1:` 信封并解密；加密文件缺密钥/错密钥诚实报 `STORAGE_KEY_MISSING` | 每行/每个 payload 加密后落盘 | JSONL 与 SQLite 复用同一加密落点 | 加密不改变接口语义；需要正确配置存储密钥 |

`Mebular` 配置的 `storageAdapter` 缺省为 `'json'`；可选 `'sqlite'`。`storagePath` 由配置/home 决定。
事件、图节点/边存在同一个 storage 文件中；事件日志与离线同步所需事件因此天然持久化。

来源：`src/storage/StorageAdapter.ts`、`MemoryStorage.ts`、`JsonFileStorage.ts`、`SqliteStorage.ts`、
`src/crypto/StorageCipher.ts`、`src/mebular.ts`。

## 3. 数据目录（概念布局）

`<home>` 与 `<storagePath>` 是逻辑占位，不是具体机器路径：

| 位置 | 内容 | 权威性 / 同步 |
|---|---|---|
| `<storagePath>` | 图（节点/边）+ 事件日志（JSONL 或 SQLite） | **权威**，随事件同步 |
| `syncStatePath`（缺省由 storage 路径派生，`*.sync-state.json`） | 已确认事件 ID 集合、per-(peer, namespace) 水位、快照推进的本机分区水位（v2 JSON） | 同步簿记侧文件，不同步；损坏抛 `STORAGE_READ_FAILED`，不静默重置 |
| `<home>/memory-runtime/` | sidecar `config.json`、`staging/`、`traces.jsonl`、`cache/`、`outbox/`、`models/`、`logs/`、`policy/`、token 文件等 | 本地过程数据，可重建/有界，非权威、不同步 |
| `<home>/memory-runtime.json` | sidecar discovery（URL、版本、pid、心跳、`tokenFile` 引用；不含 token 本身） | 本地发现文件，15s stale / 30s dead |
| `<home>/memory-runtime/capability-idempotency.json` | capability 幂等响应账本（main） | 本地重放账本，不同步，非图事务；24h / 5000 条 |
| `<home>/memory-runtime/capability-token` | MCP daemon → sidecar 的内部 capability 凭据（0600） | 本机凭据文件，不进入日志/status |
| `<home>/memory-runtime/host-token` | sidecar 每次启动生成/轮换的宿主 token（0600） | 本机凭据文件，浏览器不可见 |
| `<home>/net/peers.json`（入口注入时） | 端点簿候选（direct/lan/relay） | 网络提示缓存，不决定授权 |

具体路径解析以 `src/mebular.ts`、`packages/memory-runtime/src/sidecar/config.ts`、
`packages/mcp/src/memory-runtime-token.mjs`、`packages/memory-runtime/src/sidecar/token.ts` 为准。

## 4. 启动与恢复（main）

### 4.1 主存储恢复

1. **打开适配器并重放**：`JsonFileStorage.open` / `SqliteStorage.open` 读取并重建内存索引；
   `Mebular.initialize` 对打开失败原样上报结构化错误，不糊成 `INIT_FAILED`。
2. **身份**：加载/创建身份与证书链。
3. **`EventLog.restore`**：遍历 `storage.listEvents()` 合并所有事件向量时钟；重启后本机时钟/作者计数不回退。
4. **`GraphStore` 接线**：之后的写入以事件时钟为准。
5. **`SyncManager`**：懒加载 `syncStatePath`（首次同步/读取状态时）。文件缺失视为首次运行；
   JSON 损坏、缺 `peers`、形状非法一律抛 `StorageError(STORAGE_READ_FAILED)`，**不静默重置**水印/ACK。
6. **策略与网络**：`GraphNamespacePolicy` 从事件日志/策略视图恢复；启用网络时装配 P2P 与地址簿。

### 4.2 已知恢复边界（main）

- **JSONL 末尾半行**：只在崩溃半行写场景下跳过最后一条坏行（并 warn），但不自动重写/截断文件；
  非末尾行损坏立即报错，避免静默丢历史。中间的加密行/错密钥按 `StorageCipher` 诚实报错。
- **SQLite**：打开时 `CREATE TABLE IF NOT EXISTS` / 补列 / 建索引后按 rowid 重放；没有 WAL recovery 编排、
  只读 inspect 或 boot helper（AB/设计才引入）。缺 `node:sqlite` 时返回结构化不可用错误，可改回 JSON 适配器。
- **事件日志 vs 物化投影**：main 没有启动时扫描事件并修复缺失投影的机制。若进程在 `putEvent` 后、
  `putNode/putEdge` 前崩溃，事件日志可能领先物化图；需要后续同步/重放或人工恢复才能补齐。
- **`compact()`**：原子 temp+rename，但 main 未显式 fsync 目录/文件；compact 保留全部事件（注释约束）。
- **同步水位侧文件**：与图存储分离，损坏不静默清空；重置 peer 水位是显式修复路径，可能带来最多一次冗余重发。
- **sidecar 本地恢复是另一套**：`<home>/memory-runtime/outbox` 的 `BoundedOutbox` 启动恢复、reader 注册、
  `recoveryBlocked`、discovery 恢复与 `start.lock` 由 sidecar 自己负责（不写主存储），详见
  [Capability 幂等、Outbox 与 Sidecar](Capability-Outbox-Sidecar)。

## 5. 未实现边界：JSONL v2 / SQLite boot / durable batch

> 以下内容**不属于 main**。AB 分支在审、设计追加稿锁定；不要用于描述已发布行为。

### 5.1 【AB】分支（`feat/0.4-ab-idempotency-core`，HEAD `5cf2f280`）

可见新增/修改（仍在复审修复，可能变化）：

- **显式写授权与锁**：`src/storage/WritePermit.ts`（`WritePermit` / `WriteSession` / `StorageWriteCoordinator` /
  `MaintenanceFence` 类型）、`<storagePath>.writer.lock` + guard、lease/heartbeat/epoch、`STORAGE_BUSY` /
  `STORAGE_WRITE_LOCK_LOST` 等错误语义。
- **JSONL v2**：`src/storage/jsonl-format.ts` 定义 `BatchRecord` / `CompactChunkRecord`（`v: 2`、`kind: 'batch'`
  或 `'compact-chunk'`、`seq`、`epoch`、`prev`、`checksum`、`byteLength`、`ops`，支持 `meta`、`tombstone`），
  checksum/prev/epoch 链式校验与 compact 分块。
- **SQLite boot/read 契约**：`src/storage/sqlite-boot-helper.mjs`、`startupRecovery.ts`、`StorageAdapter` 的
  durable batch / internal commit / epoch / consistent read 接口；`IdempotencyL2.ts`、`IdempotencyIndex.ts`、
  `internal-objects.ts`、`safe-lock.ts`、`canonical.ts`。
- **共享 safe-lock**：`src/storage/safe-lock.ts` 与 sidecar `packages/memory-runtime/src/sidecar/safe-lock.ts`；
  回收 guard 迁移到完整不可变 record + 原子发布/稳定 winner 协议。
- **能力层集成**：`packages/mcp/src/memory-capability.mjs` 接入 AB 幂等/L2/marker/`internal_object_op`（可见树含
  delete 与 reintent 数据形状/校验；自动触发仍属 C2.1 计划），以及生产写面迁移到 permit 与测试适配。

### 5.2 【设计·未实现】Phase 0.5 锁定要点（与存储/恢复相关）

- **只读 open/read**：普通 open/replay 只读，不写盘、不执行 DDL/PRAGMA WAL、不创建空库、不截断 JSONL 尾部半行
  （只在内存视图忽略）；尾部修复只在取得 LCK-4 + `verifyOwner` 后写前进行。
- **JSONL v2 精确契约**：`batch` / `compact-chunk` 的 `checksum`/`prev`/`byteLength`/`epoch` 校验；
  legacy → v2 → compact（单/多 chunk）→ append 兼容；加密行整行 `enc:v1:`，校验对 canonical 明文计算；
  compact 崩溃保留旧完整文件；单 chunk compact `baseEpoch` 规则。
- **SQLite boot**：只读 inspect 报告 `needs_boot_recovery`/热 WAL/缺 `-shm` 时转 boot 写路径；在 LCK-4 +
  `<storagePath>.schema.guard` 下由**受监控 helper 子进程**（独立 SQLite 连接/PID/IPC）执行 WAL recovery +
  `integrity_check`，父进程保持心跳/进度续租；helper 超时 kill/重试、损坏分类、不可用 fail-closed。
  迁移后在 `BEGIN IMMEDIATE` 内 DDL/meta/user_version，刷新只读连接池/视图。
- **统一 durable batch 事务引擎**：`commitDurableBatch` / `commitInternalObject` 单事务原子提交事件 + 投影 +
  opRecord + meta entries（`storageWriteEpoch` +1、author clock、progress/request marker 等）；单批硬上限
  ≤500 ops / ≤1MiB，超限 413 零写；applySnapshot/import 允许分页分批 + 稳定 operationId 的 durable progress，
  final-only 完成 mark；`persistSyncState` 旁路文件**不**计入 `storageWriteEpoch`。
- **storage meta KV**：SQLite `meta(key,value)` / JSONL `meta.entries` / Memory Map；键含 `authorCounter`、
  `vectorClock`、`storageWriteEpoch`、`schema{formatVersion:2,engine,logicalVersion:1}`、`opPurgeFilters`、
  `progress:*`、`request:*`；总量 ≤512KiB、compact final meta 完整快照、满/超限 fail-closed 零写不丢数据。
- **启动两阶段恢复**：阶段 1 权威只读严格扫描/校验构建 repair plan（任一错误零写、epoch 不变）；
  阶段 2 在 LCK-4 + progressWatchdog 下幂等 apply（投影重建、tombstone 补齐、duplicate repair、op purge 过滤）。
- **safe-lock**：完整不可变 record 文件 + symlink/link 原子无覆盖发布 + 稳定 winner chain；存活 holder
  （pid+startTime 匹配）永不因 lease 过期被抢；损坏/半记录隔离，aside 恢复遇 EEXIST 不删除；不支持时 fail-closed。
- **锁层次**：LCK-1…LCK-11 严格偏序（maintenance lease/worker、start.lock、AB writer lock、outbox
  mutation/lineage/reclaim、reader registry、startup recovery、reconcile job lease、planner queue）；
  AB 锁与 outbox 锁不嵌套，C2.1 worker 不直接访问 storage。

### 5.3 【计划】C2 与 D

- **C2.2**：内存 FactIndex 从 durable consistent read 派生、非权威不落盘；`/facts/resolve` 只读；
  paged reconcile job 的 cursor/lease 本地元数据（不含记忆正文）。
- **D（Electron/桌面发布门槛）**：原生 SQLite 探测/`--allow-l1-only` 与 AB+D 共享 release gate 属于计划/设计，
  main 尚无相关实现。

## 6. 核验来源

`src/storage/{StorageAdapter,MemoryStorage,JsonFileStorage,SqliteStorage}.ts`、`src/crypto/StorageCipher.ts`、
`src/mebular.ts`、`src/eventlog/EventLog.ts`、`src/core/GraphStore.ts`、`src/sync/syncmgr/SyncManager.ts`、
`packages/memory-runtime/src/sidecar/{config,local-layer,outbox-rotation,main,start-lock}.ts`、
`packages/mcp/src/{memory-capability,memory-runtime-token}.mjs`、
`docs/quality/0.4.0-memory-baseline/invariants.md`（W0）、`docs/design/0.3.2-stability-contract_CN.md`；
AB 分支可见树 `feat/0.4-ab-idempotency-core@5cf2f280`；Phase 0.5 锁定设计追加稿（2026-12-15，未随仓库分发）。
