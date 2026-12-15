# AB / C2 状态边界与 L2 SQLite

> 本页专门防止“把在审/设计/计划写成已上线”。状态基线（2026-12-15）：
>
> - **【main】** `origin/main@44ead0ae`（C1 `#396`、C1.1 `#399`、Cleanup `#400`）
> - **【AB】** 本地分支 `feat/0.4-ab-idempotency-core`（截至基线 origin 无同名远端分支），HEAD `5cf2f280`，
>   从 `44ead0ae` 起步；**未合并**，仍处于复审修复中，以下 AB 内容来自当前可见树，最终形态可能变化
> - **【设计·未实现】** 锁定设计追加稿《Capability Idempotency L2 — Phase 0.5 Design Addendum》
>   （2026-12-15，1377 行，双 PASS，sha256 前缀 `28f5d527…`；未随仓库分发）
> - **【计划】** C2.1 / C2.2 / C2.3 / D 尚未实现

## 1. 状态矩阵

| 能力 / 模块 | main `44ead0ae` | AB 分支（在审/待合并） | Phase 0.5 锁定设计（未实现） | C2 计划（未实现） |
|---|---|---|---|---|
| 写授权 | 无 `WritePermit`；部署单写者 + `MemoryService` 进程内 namespace 写锁 | `src/storage/WritePermit.ts`：`WritePermit`/`WriteSession`/`StorageWriteCoordinator`；storage-wide writer lock `${storagePath}.writer.lock` | 显式 branded `WritePermit` + `WriteSession`，禁止隐式上下文/ALS；LCK-4 + LCK-4g safe-lock guard、5s 获取超时无队列、lease/heartbeat/epoch、分层看门狗（普通 30s/事务 10s，长任务 progressWatchdog） | C2.1 维护事务强制 `MaintenanceFence`（普通 API 与维护 API 类型分离），txn.commit 最后一步断言 |
| 存储格式 | JSONL **操作日志**（旧格式）+ `SqliteStorage` 单连接同步 `DatabaseSync` + 内存索引写穿透 | `jsonl-format.ts`：**JSONL v2** `batch` / `compact-chunk`（`v:2`、checksum、prev、byteLength、epoch、meta/tombstone ops）；`sqlite-boot-helper.mjs`、SQLite boot/read 契约、`startupRecovery.ts` | 只读 open/read 不写盘不截断；JSONL v2 精确校验/迁移/加密/多 chunk compact；SQLite 只读 inspect → 受监控 helper 子进程 WAL recovery/integrity → `BEGIN IMMEDIATE` 迁移 → 只读连接池/一致读；统一 safe-lock | FactIndex 用 `beginConsistentRead` 同快照 epoch 做一致性判定（不依赖进程内 epoch） |
| 事务/原子性 | 无跨实体事务；一次逻辑写可能多条事件/多步写入（partial 可见） | `StorageAdapter.commitDurableBatch` / `commitInternalObject`、durable author clock/vectorClock、`storageWriteEpoch`、read-through/consistent read、启动恢复 | 单逻辑写 ≤500 ops / ≤1MiB 恰好一个 durable batch（超限 413 零写）；applySnapshot/import 多批 + 稳定 operationId durable progress（TTL/容量/最终完成态，崩溃续跑不重复/不跳过）；`persistSyncState` 旁路不计入 epoch | C2.1 经 daemon IPC 提交条件写入，worker 不直接访问 storage |
| 幂等账本 / L2 | 本地 JSON 账本 `capability-idempotency.json`（24h/5000，脱敏响应缓存） | `IdempotencyL2.ts` 本机 SQLite 收据缓存 `capability-idempotency.sqlite`（schema/上限/无正文）；`IdempotencyIndex.ts` 内存 marker/opIndex；`internal_object_op` 存储原语（delete + reintent 数据校验/op record/SupersessionIndex 映射；自动触发仍属 C2.1 计划）；v2 条件提交 | L1 仅内存（8MiB/5000/24h）+ L2 SQLite（32MiB/5000/24h，仅收据元数据）+ **独立 durable capability-side barrier**（不是 L2）；旧 JSON 一次性迁移 `.migrated-v1` 后停读停写；AB-off graph-only 不建/不读写 L2 与 JSON，仅 L1；v2 header/legacy/bootstrap/AB-off/L1-only 语义 | C2.1 用 barrier/证据驱动 reconcile；C2.2 FactIndex 以 durable consistent read/epoch 校验，不落盘、不写 L2 |
| 条件提交 / 内部对象操作 | `internal-object` 写入内部对象；无 op record/marker 幂等 | `commitInternalObject`、graph 幂等 marker（节点 metadata `idempotency`）、opRecord 校验/查重；`internal_object_op` 的 `delete` + `reintent` 数据形状与校验（`src/storage/internal-objects.ts`、`StorageAdapter.ts`）；旧 key 被 reintent 映射后 409 `idempotency_superseded`；remote apply/duplicate 索引修复（以 AB 分支为准） | `internal_object_op` = `op:'delete' \| 'reintent'` discriminated union；reintent 新 root `generation:0` + `supersedes`，原子退休旧 lineage，绝不 generation 6；无 targets/不受 128 限制，同 scope 同 hash duplicate 零新 event/counter/投影/epoch，不同 hash 409；delete 按 targets 128 上限，超 129 → 413 零写；37d retention 不删 op event | C2.1 自动 re-intent/retire 旧 outbox lineage，只写 outbox + op record，不改记忆事实 |
| outbox 协议 / 维护 | C1/C1.1 lineage rotation/reader barrier/加固锁与恢复；公开 `memory-runtime outbox` 子命令已删除（#400），仅 status/doctor 只读摘要 | 继承 main C1.1 + 把 sidecar reclaim guard 迁到共享 safe-lock、回收协议加固（见 `sidecar/safe-lock.ts`、分支 diff） | 锁层次 LCK-1…LCK-11 严格偏序；C2.1 专用受监督 worker 子进程（daemon fork，私有 IPC，不能访问 storage/L2/FactIndex/marker/opIndex）；maintenance lease/gate、heartbeat、fence；无人工 CLI/HTTP/MCP mutation 入口；自动终态 `conflict_terminal` | C2.1 graph reconcile + 自动 re-intent/retire + 内部 maintenance coordinator；`reconcile.enabled=false` 仍 drain 已有 job/reintent；读取路径永不写 |
| FactIndex / `/facts/resolve` | **不存在** | **不存在** | —（Phase 0.5 只给契约，C2.2 实现） | 内存 FactIndex（非权威、可重建、不落盘、≤250k facts）；`POST /internal/memory/v1/facts/resolve` 只读；status `resolved\|multiple\|conflict\|missing\|deferred\|forbidden`；predicate cardinality registry（builtin/config，未知谓词保守按 multi）；预算与冲突保留全部 sides + provenance + warning |
| Planner | `InterventionPlannerQueue`（sidecar，concurrency=1/maxQueue=8/drop-oldest/high）；`fleet` 同步 `TaskPlanner` | 无 C2.3 改动 | — | C2.3 `MemoryReconcilePlanner`（bounded async，relation-only，默认关）与共享 `BoundedPlannerQueue`（reconcile concurrency=1/maxQueue=2/reject-new；总预算 ≤750ms 含排队 ≤250ms）；planner 永不写数据 |
| D（Electron/桌面） | 无 `--allow-l1-only` / native SQLite 探测 | 无 | D/Electron 原生 SQLite 探测与 AB+D 共享 release gate；L2 不可用 → L1-only 披露；桌面打包同版本 D | — |

> 注：`main` 的 `memory-runtime-summary.mjs` 已能只读汇总 `reconcile/` 与 `outbox/reintent*` 目录并显示未来式
> warning（Cleanup #400 的预留），但 **C2.1 自动 reconcile/re-intent 在 main 中并不存在**；不要从摘要字段推断功能已上线。

## 2. L2 SQLite：仅本机幂等缓存（不是记忆权威）

### 2.1 它是什么 / 不是什么

- **是什么**：AB/设计中用于 capability 写请求幂等的**本机 SQLite 收据元数据缓存**，路径位于
  `<home>/memory-runtime/capability-idempotency.sqlite`（0600，目录 0700，不在 graph/storage 同步目录内）。
  存放幂等 scope/namespace/request 哈希、结果种类/引用、node/revision、warning codes、时间戳与字节数。
- **不是什么**：
  - **不是记忆权威**：图 / 事件日志 / outbox 才是权威；L2 只是缓存，丢失/被驱逐后可依据 graph marker、
    `internal_object_op` op record、event log 恢复零新写语义；
  - **不存正文**：绝不存记忆正文、object 值、state、summary、detail、prompt、请求体；
  - **不参与同步/快照**：不随事件或快照传到其他设备；不参与图存储 compact/purge；
  - **不是 capability 提交状态 API**：幂等收据/重放优化，不证明某个对象当前存在或未被删除；
  - **不是 source of truth 的“SQLite 存储适配器”**：图存储的 `SqliteStorage`（nodes/edges/events）是另一层、
    是权威；L2 与它无关；
  - **不是 durable barrier**：能力侧结算屏障是独立数据库/目录（`<dataDir>/reconcile/capability-barriers.sqlite`
    等，设计），不随 L2 损坏/清空/淘汰而重置，也不占 L2 容量。

### 2.2 设计定案 schema 与上限

```sql
-- 设计追加稿 §2.5 定案（main 未实现；AB 可见树有对应初版 schema，未合并）
CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE idempotency_receipts (
  scope_hash     TEXT PRIMARY KEY,  -- 64 hex；canonical{v,scope:'capability-idempotency',tokenId,route,key}
  namespace_hash TEXT,              -- 64 hex；仅 hash，无内容；旧 receipt 可为 NULL
  request_hash   TEXT NOT NULL,     -- 64 hex；canonical body hash；不同 → 409 idempotency_conflict
  result_kind    TEXT NOT NULL,     -- 枚举 created|duplicate|deleted|retired|archived|internal_object|detail|op_record...
  result_ref     TEXT,              -- 仅 opaque ID/ref，禁止正文/摘要/state
  node_id        TEXT,
  revision       INTEGER,
  warnings       TEXT NOT NULL DEFAULT '[]', -- 仅 sanitized warning codes
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,  -- created_at + 24h
  bytes          INTEGER NOT NULL
);
```

- 硬上限：**32 MiB 文件 / 5000 行 / 24h**；过期/容量清理与 corrupted 隔离；`result_ref`/`warnings` 都有格式与长度
  白名单（只允许安全标识符/错误码，拒绝正文/路径/凭据）。
- **L1**：仅进程内热缓存（上限 8 MiB / 5000 条 / 24h，可丢），不读写磁盘 JSON 账本。
- **AB-on 迁移**：旧 `<home>/memory-runtime/capability-idempotency.json` 只读合法 v1 未过期条目（sanitize 后）
  一次性导入 L2 + 填 L1；成功后旧文件重命名 `.migrated-v1` 保留不删（不静默销毁），之后只读写 SQLite L2；
  导入失败保留旧文件 + warning，不阻塞 ready；**AB-on 不再 JSON 双读/双写**。
- **AB-off graph-only**（`MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL=graph-only`）：不创建/打开 L2，不读写旧 JSON，
  仅内存 L1；内部对象仍由 graph marker/op record 零新；非内部对象跨重启降级为 at-least-once 并披露
  `idempotency_l1_only` / warning（设计）。**L1-only**（D/native SQLite 不可用或 L2 打开失败）同样只用内存 L1，
  内部对象幂等仍可用，非内部跨重启暂停零新承诺；L2 损坏/满/重置不影响独立 barrier。
- **边界条件**：L2 缓存打开/迁移/损坏隔离属于可丢缓存维护，发生在 AB startup 阶段 1 权威只读 scan 成功之后；
  失败只 warning/降级 L1，不阻塞权威 ready，不改变权威 `storageWriteEpoch`；阶段 1 失败时 L2 也不发生迁移写。

### 2.3 AB 分支当前可见实现

`feat/0.4-ab-idempotency-core` 的 `src/storage/IdempotencyL2.ts` 已包含上述收据字段、5000 行 / 32 MiB / 24h 常量、
warning/ID sanitize、SQLite schema 与 `safe-lock` migration guard、旧 JSON 迁移结构（`LegacyLedgerMigrationEntry`）；
capability 层也已包含 L1 内存缓存（5000 条 / 8 MiB）与 `graph-only`/`l1-only` 分支。
但分支**未合并且在复审修复**，字段/行为/错误码以最终合并为准；**不要把 AB 当前实现细节当作已发布契约**。
AB 可见树还包含 `internal_object_op` 的 `delete` 与 `reintent` 两种数据形状、校验、op record 与
`SupersessionIndex` 映射（capability 对已 superseded 的旧 key 返回 409 `idempotency_superseded`），但**自动
触发 re-intent 的 outbox intent/coordinator 流程属于 C2.1 计划**，不要因为存储原语存在就认为自动 re-intent 已上线。
Phase 0.5 设计还补全了 L2 与独立 durable barrier 的容量预留、proof/nonce 消耗审计、清理/压缩协议、
barrierCorrupt 修复等更细契约，这些在 AB 可见树中尚未全部实现（例如 `capability-barriers.sqlite`、re-intent
barrier/proof 体系属于设计/后续实现）。因此：**main 只有 JSON 账本；AB 有 L2 初版与 op 存储原语；设计才是最终边界契约。**

## 3. AB 分支在审内容（可见树 `5cf2f280`，仅作状态记录）

提交序列（从 `44ead0ae` 起）：`a848d802`（共享 safe-lock 与 reclaim 迁移）→ `f9be1288`（AB durable engine：
WritePermit、JSONL v2、SQLite boot、L2、meta KV、recovery）→ `926814dc`（core 写面迁移到显式 permit 与 durable
batches）→ `c8693198`（capability 接入 AB 幂等/L2/marker/`internal_object_op` 存储原语；当前可见树同时含 `delete` 与 `reintent` 数据形状）→ `6ad6e0b4`（AB 测试）
→ `693b7d51`、`5cf2f280`（修复 writer serialization/read-through/delete cascade/sync scope/canonical entity
batch 等）。合计约 137 文件、+1.49 万/-1765 行（以分支 diff 为准）。

新增/关键模块：

- `src/storage/WritePermit.ts`、`canonical.ts`、`jsonl-format.ts`、`internal-objects.ts`
- `src/storage/IdempotencyL2.ts`、`IdempotencyIndex.ts`、`startupRecovery.ts`
- `src/storage/safe-lock.ts`、`src/storage/sqlite-boot-helper.mjs`、`scripts/copy-sqlite-helper.mjs`
- `packages/memory-runtime/src/sidecar/safe-lock.ts`（与 outbox reclaim 迁移）
- `packages/mcp/src/memory-capability.mjs` 集成、`src/storage/{StorageAdapter,JsonFileStorage,SqliteStorage,MemoryStorage}.ts` 扩展
- `src/core/GraphStore.ts`、`src/eventlog/EventLog.ts`、`src/memory/*`、`src/exchange/*`、`src/sync/syncmgr/SyncManager.ts`、
  `packages/fleet/src/store/*` 等写面/读面适配
- 测试：`tests/storage/ab-core.test.ts`、`ab-integration.test.ts`、`ab-multiprocess.test.ts`、`ab-persistence.test.ts`、
  `tests/mcp/memory-capability-ab.test.mjs` 等（**不代表本次已运行或通过**）

状态提醒：截至本 Wiki 更新，AB 分支**未合入 origin/main**；工作区还在复审修复，提交/测试/行为可能变动。
任何“AB 已完成”的说法在合并且复核前都不成立。

## 4. Phase 0.5 锁定设计要点（不复制长设计稿）

设计稿取代旧 v7 的冲突项，并补齐实现契约；核心“不可协商边界”：

1. **local-first / 去中心化同步**：无中心 DB，不新增同步权威。
2. **L2 SQLite 仅本机幂等元数据缓存**：不含正文/object/state/summary/detail/prompt/请求体；不参与同步/快照；
   非权威；丢失可恢复；独立 durable barrier 不算 L2。
3. **Graph / event log / outbox 是权威**；outbox 是内部协议，不提供公开 outbox 命名空间（含只读 CLI 子命令）或
   公开 mutation HTTP/MCP/break-glass；摘要并入 `memory-runtime status`/`doctor`；内部只读 debug API 仅供测试/内部。
4. **无静默破坏覆盖**：冲突保留双方；预算超限只截断/延迟并显式标记 `reconcile_pending` / `conflict_terminal`，
   不 drop/不覆盖/不 OOM；旧数据不因并发恢复被覆盖（definition/identity fence）。
5. **沉浸式零人工/CLI**：每个 outbox/冲突状态自动推进或自动进入可见终态冲突；**读路径永远不写数据，planner 永不写数据**。
6. 不新增 `docs/`；公共 MR 做隐私 preflight；设计稿不随仓库分发。

关键实现契约（设计稿已锁定，未实现）：

- **显式授权**：彻底删除 AsyncLocalStorage 授权路径；统一 `WritePermit` + `WriteSession`；低级写原语无 permit
  fail closed；detached Promise/setTimeout 不携带隐式 permit。
- **锁层次与崩溃恢复**：LCK-1…LCK-11（sidecar `start.lock`、host/daemon 锁、C2.1 maintenance lease/guard、
  AB writer lock/guard、outbox mutation/lineage/reclaim、reader registry、AB startup recovery、reconcile job lease、
  planner queue）；严格获取偏序；AB 锁与 outbox 锁永不嵌套；sidecar 不 import core/GraphStore/EventLog；
  worker 不打开 storage/L2/FactIndex/marker/opIndex。
- **safe-lock 统一协议**：完整不可变 record 文件 + `symlink`/`link` 原子无覆盖发布 + 稳定 winner chain
  （首个 no-clobber winner）；禁止先建空目录/空文件补 owner 或普通 rename no-clobber；存活 holder（pid+startTime 匹配）
  永不因 lease 过期被抢；损坏/半记录隔离且 aside 恢复遇 EEXIST 不删除；symlink/link 均不可用 → fail-closed。
- **C2.1 maintenance 架构**：MCP daemon fork 专用受监督 `reconcile-worker` 子进程；worker 只做 outbox/reconcile
  编排（LCK-3/5/6 + reconcile 本地元数据），所有 capability 查询/结算/条件提交/L2 lookup 经 daemon 私有认证 IPC
  由 daemon 主进程持 LCK-4 执行；maintenance lease 90s/heartbeat 15s、gate 动态校验、旧 session 完整 fence；
  quiesce 由 daemon IPC 停 sidecar 后在 LCK-3 下进行，释放 LCK-3 后才启动/等待新 sidecar ready（避免死锁）。
- **re-intent 事务**：新 `lineageRootId` / `generation:0` / `parentId:null` + `supersedes` 关系 + 原子退休旧 lineage；
  不用 generation 6/rotation 表达；`ambiguous`/possibleCommit latch 存在期间禁止 re-intent，必须先经权威回读证明
  not committed 并清 latch；旧 active 变非可执行 pending 后进 `replaced/`（不设 `replacedBy` 合并两 root）；旧 dead
  留原位仅由新项/op record 指针引用；终态摘要是 ≤4KiB sanitized IDs/hashes/enums，raw intent 在摘要/审计持久化后删除。
- **验收硬规则**：关键路径必须真实 HTTP、真实文件系统（0600/0700）、真实 JSON/SQLite 适配器、真实多进程、
  真实 SIGKILL、故障注入（非公开 break-glass）；mock/fake 只允许外部模型/P2P/无关计时器；隐私 sentinel 扫描
  L2/reconcile/op record/事件无正文/状态/摘要/凭据/本地路径；性能 benchmark 必须无回归。
- **发布/灰度/回滚**：AB/C2.1/C2.2/C2.3 各自 feature gate；AB-off graph-only、L1-only 披露、AB+D 共享 release gate；
  回滚到 AB-only 前 C2.1 必须 drain 所有 job/reintent 到 quiescent；durable barrier 不得随 AB 回滚删除/清空；
  新事件 `internal_object_op` 旧码忽略；无混版兼容承诺。

## 5. C2 计划（未实现，勿写成现状）

### 5.1 C2.1 graph reconcile / 自动维护（计划）

- 目标：替代已删除的人工 outbox CLI 操作；outbox/冲突状态自动推进或进入可见 `conflict_terminal`；零人工验收
  （真实 daemon + supervisor + sidecar，通过故障注入触发 409/ambiguous，不执行任何 CLI，自动 reconcile/重启/
  清空 outbox）。
- **硬约束**：C2.1 **永不自动 retire/supersede/修改任何记忆事实**；冲突保留双方 + 本地 conflict marker +
  terminal conflict；仅正常显式写 API 消解冲突（用户/Agent 正常写 supersede/retire/delete）。
- 机制：daemon fork 受监督 worker；维护租约/门闩；outbox leaf 加 `reconcileHold` 非可执行 fence；
  capability 侧安装独立 durable barrier + 清 receipt（同 key 写 409 `idempotency_reconcile_in_progress`）；
  daemon 权威回读证据确认 committed/not_committed；维护专用 `settleReconcileHold` 结算或同事务转 re-intent prepare；
  proof/HMAC/单次 nonce 消耗；崩溃/换 epoch 通过 adopt/installIntentBound 重绑；`conflict_terminal` sanitized 摘要
  + 冲突 marker，sidecar 只读摘要解除 blocked；保护被 re-intent/冲突引用的 old dead 不被 30d cleanup 提前删除。
- main 现状：**没有** coordinator worker、maintenance lease、reconcile job、re-intent、自动冲突 marker。

### 5.2 C2.2 FactIndex / `/facts/resolve` / 冲突读取（计划）

- **FactIndex**：capability 进程内存模块（`packages/mcp/src/fact-index.mjs`，设计路径，未存在），从图派生
  fact/preference 索引，非权威、不持久化到任何磁盘（不存 L2）、不参与同步；仅内存结构上限 250k facts；
  以 `storageWriteEpoch`/durable consistent read 的 epoch 判定新鲜度，重建不阻塞写，过期/超限/失败返回 `deferred`，
  绝不以旧索引返回确定性结论。
- **`/facts/resolve`**：只读 POST，零写（不写图/事件/outbox/L2/本地 job/marker 文件）；不新增公共 MCP 工具；
  keys 1..64（>64 413）、字段 ≤1024 bytes、maxRecords 256、maxBytes 256KiB、deadline 20..1000ms 默认 200ms；
  status 严格为 `resolved | multiple | conflict | missing | deferred | forbidden`；functional 谓词多值 →
  `conflict` 禁自动选 winner；`multiple` 不选 winner；冲突候选展示上限 16 + `truncated`/`candidateCount`/
  `reconcilePending`；超出预算的后续 keys 整体 `deferred` 不 partial key。
- **cardinality registry**：builtin 只登记明确单值常用谓词；config 可覆盖同 scope，domain 更具体优先；
  未知 predicate 保守按 `multi` + warning `cardinality_unknown`；config 同 scope 冲突才 fail-closed。
- **job / 冲突**：paged reconcile job（≤100 candidate IDs/页、≤256 records、≤64KiB 扫描、单页 200ms、maxAttempts 8、
  pages 200、TTL 24h、lease 30s/heartbeat 10s、fencingToken、本地 job ≤4KiB、conflict marker ≤1KiB，无正文）；
  读路径在预算/分页/权限下显示全部 sides + provenance + warnings，forbidden 域不扩出，不把 conflict 静默降级单值。

### 5.3 C2.3 MemoryReconcilePlanner（计划）

- `MemoryReconcilePlanner`：bounded async、**relation-only**、默认关闭；只接收不可变 relation-only 输入，输出经校验/
  fallback；**永不写数据、不持有文件锁/存储锁**。
- 共享 `BoundedPlannerQueue`：按 lane 实例化；reconcile lane concurrency=1、maxQueue=2、reject-new、排队/执行 deadline；
  总预算 ≤750ms（含排队 ≤250ms，执行用剩余预算）；超时/overflow/invalid 确定性 fallback，不阻塞写入。
- 现有 `InterventionPlannerQueue`（sidecar）与 fleet 同步 `TaskPlanner` 保持兼容；planner gate 关闭/开启均为零人工。

### 5.4 D（计划）

- Electron/桌面 runtime 的 native SQLite 探测（`--allow-l1-only`、better-sqlite3 ABI probe 等）与 AB+D 共享 release
  gate；L2 不可用时进入 L1-only 并披露 header/warning/status；发布必须 AB+D probe 通过，否则披露 L1-only。
  当前 main 无相关实现，属于规划项。

## 6. “不要写成现状”清单

- ❌ “main 使用 JSONL v2 / checksums / durable batch 事务” → 只在 **AB**（v2）与 **设计** 中。
- ❌ “main 有 WritePermit / storage-wide writer lock / 跨实体原子写” → 只在 **AB**（需复审）/设计。
- ❌ “main 有 L2 SQLite 幂等缓存” → main 只有 JSON 账本；AB 有 L2 初版；最终 schema/barrier 在 **设计**。
- ❌ “main 会自动处理 outbox 409/ambiguous/re-intent/冲突” → 属于 **C2.1 计划**；main 只是删除了公开 outbox CLI，
  并保留 C1/C1.1 内部 outbox 重放/rotation/recovery 协议与只读摘要。
- ❌ “有 `/facts/resolve` / FactIndex / predicate cardinality / conflict marker / terminal conflict 读取” → **C2.2 计划**。
- ❌ “有 MemoryReconcilePlanner / 共享 BoundedPlannerQueue” → **C2.3 计划**。
- ❌ “main 有 durable capability barrier / proof consumption / safe-lock 统一迁移” → **设计**（safe-lock 共享模块在
  AB 可见树有初版，仍需合并后复核）。
- ❌ “删除是物理擦除 / 跨设备已同步即本地 committed” → 都不成立；删除是墓碑，提交以本地图/capability 确认为准。

## 7. 待核验项（交给后续维护）

1. **AB 分支最终差异**：HEAD/提交在复审修复中可能变化；合并后需逐页核对 AB 实际落地范围（尤其 `internal_object_op`
   delete/reintent 存储原语与 SupersessionIndex、L2 迁移/上限、safe-lock 迁移、sync/exchange 适配、测试结果），
   并更新状态标记；C2.1 自动 re-intent 触发仍需等 coordinator 实现。
2. **设计稿与 AB 实现的差距**：Phase 0.5 追加稿含大量 AB/C2 尚未实现的细化契约（barrier、proof/nonce、reintent
   union、maintenance worker、FactIndex、planner 等）；不得把设计条款当实现。设计稿未随仓库分发；
   Wiki 只记摘要与哈希前缀，不复制全文/本地路径。
3. **W0 基线旧于 main**：`docs/quality/0.4.0-memory-baseline/` 基于 `ea6b3aa`，早于 C1/C1.1/#400；其中关于
   outbox/CLI/边界测试的部分结论需在后续维护时按 main 新 SHA 复核（本 Wiki 已按 main 代码核对主要路径，但
   未运行测试）。
4. **文档措辞冲突**：`docs/guides/MEMORY_RUNTIME_CN.md` 称 capability 幂等账本“最小响应字段”，而
   `docs/design/0.3.2-stability-contract_CN.md` 披露其可能保留完整成功响应/对象视图；main 代码实际缓存经脱敏的
   `data`。已在 [Capability 页](Capability-Outbox-Sidecar) 按代码+稳定性披露表述；后续若 AB 迁移 L2，需要同步
   更新隐私披露。
5. **main 预留字段 vs 功能**：`memory-runtime-summary.mjs` 对 `reconcile/`、`outbox/reintent*` 的只读计数与
   “自动维护将…” warning 是 #400 预留，不代表实现；若未来 C2.1 落地，需重写此说明并核对摘要行为。
6. **GitHub Wiki 同步**：`wiki` 分支为内容源，官方 Wiki 站点由 `Mebular.wiki.git` 发布；后续更新需先更新 `wiki`
   分支、完成事实核验与隐私预检，再由维护者确认并同步到 `Mebular.wiki.git`。

## 8. 核验来源

- main：`origin/main@44ead0ae` 源码与 `docs/**`（见各页“核验来源”）；`git log --oneline 44ead0ae..feat/0.4-ab-idempotency-core`
- AB 可见树：`feat/0.4-ab-idempotency-core@5cf2f280`（`src/storage/*`、`packages/memory-runtime/src/sidecar/safe-lock.ts`、
  `packages/mcp/src/memory-capability.mjs` 等；仅用于状态标注，不代表最终合并结果）
- 锁定设计稿（未随仓库分发）：《Capability Idempotency L2 — Phase 0.5 Design Addendum》（2026-12-15，1377 行，
  双 PASS，sha256 `28f5d52766245e38e31f14c84907a55b2e7e1ca70606a6af0ab422deb76015e5`）
