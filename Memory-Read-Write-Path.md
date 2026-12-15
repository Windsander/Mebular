# 记忆读写路径

> 状态基线：`origin/main@44ead0ae`。除标注外，写面/读面均为 **【main】已实现**。
> AB 分支的显式 `WritePermit`、durable batch 原子事务与启动恢复见
> [AB / C2 状态边界与 L2 SQLite](AB-C2-Status-and-L2-Boundary)；这里不把它们写成现状。

## 1. 总览

```mermaid
flowchart LR
  subgraph Write["写路径"]
    WEntry["MCP / Console / capability / import / fleet"] --> MS["MemoryService"]
    MS --> MSLock["namespace 写锁 + contentHash 去重 / 幂等"]
    MSLock --> MSStore["MemoryStore 类型化写入"]
    MSStore --> GS["GraphStore"]
    GS -->|1 先 append| EL["EventLog（签名事件）"]
    EL --> St["StorageAdapter: putEvent"]
    GS -->|2 再写物化投影| St2["StorageAdapter: putNode / putEdge"]
    GS --> VIdx["向量索引（派生缓存，可选）"]
    EL -.->|本地 event-appended| Push["push-on-write / 收敛观察"]
  end

  subgraph Read["读路径"]
    REntry["MCP / Console / capability / sidecar"] --> RS["MemoryService.query / search / ..."]
    RS --> MStore["MemoryStore / GraphStore 读物化状态"]
    MStore --> Store["StorageAdapter 内存索引"]
    RS --> Lex["词法通道"]
    RS --> Vec["向量通道（可选）"]
    RS --> GraphR["图扩展/遍历"]
  end
```

## 2. 写入路径

### 2.1 入口与人机边界

- **公共 MCP 工具**（29 个，13 记忆 + 16 任务）与 Console/Admin 经 MCP daemon 调用 `MemoryService`。
- **Memory Capability API**（`/internal/memory/v1`）供 sidecar 与内部对象使用，只调用 `MemoryService` /
  `Mebular` 公共方法，不直接打开图文件、不 append 事件、不新增事件类型或同步协议。
- **导入/Exchange**（`MemoryService.import`）经内置适配器注册表（`kv-json`、`markdown-doc`）投影为 CMF 后再写入图；
  exchange 模块另提供 Obsidian / 日志 / JSON memo / Hermes 等适配器，均不建立第二套权威存储。
- **sidecar 写入**必须经 capability，sidecar 本地 staging/outbox 只是过程数据。

### 2.2 核心写管线（main）

1. **业务入口**：`MemoryService.write` / `writeRecords` / `updateRecord` / `supersedeRecords` / `retireRecords` /
   `delete` / `archive` / `writeDetails` / `import` 等。
2. **幂等与去重**：
   - capability 层的 `Idempotency-Key`/`requestId` 账本与单飞（见 [Capability 页](Capability-Outbox-Sidecar)）；
   - `MemoryService` 的 `contentHash` 去重：**per-namespace、active-only、仅新写记录**，在同进程
     `MemoryService` 实例内按 namespace 串行；旧记录没有 `contentHash` 不回填、不参与去重。
3. **类型化写入**：`MemoryStore` 校验类型/字段后调用 `GraphStore.createNode` / `updateNode` /
   `updateNodeValidity` / `deleteNode` / `createEdge` / `addTag` 等。
4. **事件先于投影**：`GraphStore` 的每次变更先调用 `EventLog.append(...)`（自增本设备时钟、内容寻址 ID、
   配置签名者后 Ed25519 签名、写入 storage），再调用 `storage.putNode/putEdge` 更新物化图。
   `GraphStore` 用事件返回的 `vectorClock` 覆写实体时钟，保证实体时钟以事件时钟为准。
5. **派生更新**：向量索引标记/增量更新；`EventLog` 本地 append 触发 `event-appended`（用于 push-on-write、
   收敛观察等）；`appendRemote` 不触发该事件，避免远端回弹风暴。
6. **同步**：事件由 `SyncManager` 在后续同步会话中以增量/快照方式带到其他设备；本地提交不等于远端已同步。

### 2.3 一条逻辑记忆可能是多条事件（重要）

main **没有跨 node/edge/event 的存储事务**；`StorageAdapter` 原语各自独立执行。普通 structured create 的
典型顺序是：

```text
node_created →（每个新 tag）tag_added → node_updated（metadata/contentHash）→（accepted relatedTo）edge_created
```

`MemoryService.writeDetails` 也逐项落库，批次可能 `partial`，不是整体事务。因此：

- 一条逻辑记忆 ID 可能对应多条事件；同步、审计和基准不能假设“一个 ID = 一条事件”。
- 进程在事件已写、投影未写之间崩溃时，可能留下“事件日志领先于物化图”的窗口；**main 没有启动时事件→投影
  自动对账修复**（W0 记录的缺口；AB 的 startup recovery 设计补上这一类恢复）。
- 同步/导入会通过事件重放或投影应用收敛；墓碑与冲突规则见 [GraphStore 与 EventLog](GraphStore-and-EventLog)。
- 多进程/多写者原子性在 main 明确推迟；实际部署以“同一 home 只有一个活跃 MCP daemon”作为单写者边界，
  `MemoryService` 的 namespace 写锁只覆盖当前实例。

### 2.4 生命周期语义摘要（main）

| 操作 | fact / preference | episode / observation / skill / entity | 默认读可见 | 幂等/重放要点 |
|---|---|---|---|---|
| 新建 | active，可有 `validFrom`/`validTo`；带 `contentHash` | 新建；observation 是 episode(`episodeType=observation`)，兼容 legacy fact 形状 | 按归档/lifecycle/有效时间过滤 | contentHash / clientItemId 等分层去重；旧数据不回填 |
| supersede | 支持：旧 fact metadata lifecycle + `validTo` 一次 update，另写 `supersedes` 边；新 fact 先创建 | **仅 fact/preference**；其他类型不支持 supersede | 旧项默认排除，可 `includeHistory`；fact 可按 `asOf` 回卷 | 同 replacement 不移动原 `validTo`；可补缺失 edge；新记录与边不是单事务 |
| retire | 缩短 `validTo` + 写 metadata | 仅写 metadata，不改 `validTo`/归档 | 默认不召回；非 fact `asOf` 不回卷 lifecycle | service-level 同状态重放跳过、无新事件 |
| archive / unarchive | 正交 `metadata.archivedAt`，可逆无损 | 同左 | 默认排除，`includeArchived` 可查 | main 同状态重复 archive 也会刷新 `archivedAt` 并写 `node_updated`（W0 缺口） |
| delete | 墓碑：`deletedAt` + `validTo` + `node_deleted` 事件；级联无其他存活引用的 detail 墓碑 | 同左 | 默认排除；墓碑同步传播 | 已删项重放不重复删除；墓碑保留内容，不是物理擦除 |
| detail | 通过 `/detail` 写 `detail_record` 到同一图 + 事件日志，按 retentionClass 过期/治理；删除 record 级联无引用 detail | 同左 | 受域权限/保留期/trace 约束 | 记录与 detail 分开写入，可 `partial`；过期/配额不删除关联 record |

补充（main 的已知边界，来自 W0 与源码）：

- `validFrom` / `validTo` 对 fact 按 `validFrom <= asOf < validTo` 生效；episode 的 valid 时间不参与同样的过期召回。
- 当前 active、尚未结束的 finite `validTo` fact 在代码层可被延长（W0 记为缺口，待决策/修正）。
- `history()` 目前未过滤 retired lifecycle 的 conversation episode（W0 记为缺口）。
- 归档的重复调用不是幂等；这会在重试时产生额外事件与时间漂移。
- 删除是协作式墓碑传播：离线对端可能保留到重连，不是远程擦除保证。

## 3. 读取路径

### 3.1 公共读取

```text
MCP 工具 / Admin / capability 读端点
  → MemoryService.query / search / listRecords / profile / skills / history / graph / getDetail ...
  → MemoryStore / GraphStore.listNodes / listEdges
  → StorageAdapter 的进程内物化索引（main 由适配器打开时重放构建、写入时同步维护）
```

- **读的是物化图状态，不重放事件日志**；事件日志负责来源、审计、签名与同步。读路径不写图/事件/outbox。
- **默认过滤**：排除 `deletedAt` 墓碑、内部对象（`isInternalNode`，如 `metadata.internal` / `__*` /
  Compact / Self / Checkpoint 等）、默认排除归档（`includeArchived` 可查）、默认排除 lifecycle inactive
  （superseded/retired；`includeHistory` 可回查）；`asOf` 只回卷 fact/preference 的有效时间。
- **召回组合**：`query` 组合词法匹配、可选向量检索与图扩展，对命中保留 provenance（来源与原因）；
  任一通道失败只降级该信号，不向上抛错（W0 指出空结果本身不区分“无匹配/无权限/通道全失败”，
  这一三态区分主要在 sidecar 召回层处理）。`query` 在词法-only / RRF 融合 / 向量路径分别显式标注
  `relevanceKind: 'lexical' | 'rrf' | 'vector'`；词法-only 按窗口内最高分归一化，`search` 的词法直接命中
  标注 `lexical`；原始分数保留在 `provenance.reasons`，纯图扩展不伪造 relevance。
- **权限与域**：capability 在调用 core 前做 actor/域解析与写/治理权限检查，可读域为空时短路返回空结果
  （core 的 namespace filter 对 `undefined`/`[]` 不做 deny-by-default 过滤，不能绕过 capability 直接依赖 core 做 ACL）。
  `agentId` / `actor.type` 是逻辑断言，不是密码学主体认证。
- **详情读取**：`getDetail` / `listDetails` 受域权限、证据关联、保留期与配额检查；无法关联/过期/已删除/
  未订阅会如实报告可用性，不伪造内容。删除 MemoryRecord 时仅级联墓碑没有其他存活引用的 detail。

### 3.2 sidecar 召回（沉浸式）

- 宿主适配器（OpenCode/OpenChamber 插件、DSH 插件、Hermes provider/companion）在人类轮次调用
  `POST /memory-runtime/v1/context`（或旧版 `/recall` fallback）；sidecar 通过 capability `/query`、`/search`、
  必要时 `history/profile/skills/compact` 读取图，再按预算拼装上下文。
- 固定顺序：**self → checkpoint → compact/fragment**；`/context` 有单一绝对 deadline（默认 1500ms，
  clamp 200–1500ms），超预算返回 `degraded`/原因，不阻塞宿主。`model.source` 缺失时是 0.3 baseline `off`
  （仍可注入 baseline 片段），不是“关闭记忆”；详见 `docs/guides/MEMORY_RUNTIME_CN.md`。
- 召回缓存/详情缓存只在本地，可能标记 `stale=true`，不能把缓存/未沉降 staging/pending checkpoint 当作
  已提交权威；需要权威确认时回读 capability。

## 4. 与 AB 分支 / 设计的差异（均未进入 main）

- **【AB】**显式 `WritePermit` + `WriteSession`（禁止隐式上下文/ALS 授权）、storage-wide writer lock
  （`${storagePath}.writer.lock` + guard）、`commitDurableBatch` 事务引擎、`commitInternalObject` 条件提交、
  graph marker / opRecord、`internal_object_op`（可见树含 `delete` 与 `reintent` 数据形状/校验/op record；
  自动触发仍属 C2.1 计划）、启动恢复对账、读侧 `ensureFreshView`/`beginConsistentRead` 与 `storageWriteEpoch`。
  见分支 `feat/0.4-ab-idempotency-core`。
- **【设计·未实现】**Phase 0.5 追加稿进一步定案：无 ALS、显式 branded `WritePermit`、单逻辑写 ≤500 ops / ≤1MiB
  恰好一个 durable batch（超限 413 零写）、>128 targets 413、`internal_object_op` 为
  `op:'delete' | 'reintent'` discriminated union（reintent 不产生旧 generation 6，而是新 root `generation:0`
  + `supersedes` 原子退休旧 lineage）、启动两阶段 scan/apply、只读 open 不截断/不建库、safe-lock 协议、
  commit 前完整 fence 校验与 C2.1 自动 reconcile/intent/barrier。详见专页。
- **【计划】**C2.2 的 `/facts/resolve` 是只读 POST，不写图/outbox；冲突读取保留全部 sides + provenance/warning；
  C2.3 planner 永不写数据。

## 5. 核验来源

`src/memory/MemoryService.ts`、`src/memory/MemoryStore.ts`、`src/memory/detail.ts`、`src/memory/visibility.ts`、
`src/core/GraphStore.ts`、`src/eventlog/EventLog.ts`、`src/storage/StorageAdapter.ts`、
`src/sync/apply.ts`、`packages/mcp/src/memory-capability.mjs`、
`packages/memory-runtime/src/sidecar/{ingest,recall,internal-objects,server}.ts`、
`docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.2-stability-contract_CN.md`、
`docs/quality/0.4.0-memory-baseline/invariants.md`（W0，基线 `ea6b3aa`，已在 main 上复核主要结论）。
