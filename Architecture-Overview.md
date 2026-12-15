# 架构总览

> 状态基线：`origin/main@44ead0ae`（2026-12-15）。本页除特别标注外均为 **【main】已实现** 的结构。
> AB 分支（`feat/0.4-ab-idempotency-core`）与 Phase 0.5 设计、C2 计划的改动见
> [AB / C2 状态边界与 L2 SQLite](AB-C2-Status-and-L2-Boundary)。

## 1. 定位与四条设计约束

Mebular 是**本地优先的跨设备记忆与任务协作层**：记忆和任务留在设备上，设备之间直接同步；
每台机器运行一个守护，由守护持有身份、网络、同步与信任，Agent / fleet / 控制台都是守护的客户端。

1. **一机一节点一守护**：同一份 home 只有一个活跃的 `mebular serve`；身份、网络、信任、策略由它统一持有，
   其他入口不复制内核逻辑。
2. **事件日志是单一事实源**：写入先成为内容寻址的签名事件，图、记忆、任务和审计都从事件派生；
   删除是墓碑，不是静默抹除。
3. **远程面只有记忆通道**：跨设备通信统一走同步数据面；任务本身也是记忆（DAG），不提供通用远程 RPC。
4. **greenfield 边界**：没有混版兼容层；所有设备必须同版本、同一套协议语义。

来源：`docs/architecture/ARCHITECT.md`。

## 2. 运行时分层

| 层 | 职责 | 代表实现 | 明确不负责 |
|---|---|---|---|
| **入口面** | 把用户或 Agent 的意图送进控制面 | 桌面 App、浏览器控制台、`mebular` / `fleet` CLI、MCP 客户端、宿主插件/适配器 | 不持有身份、不直接开存储、不自行同步 |
| **控制面** | 装配并守护唯一实例；暴露 HTTP / MCP / admin / console / join | `packages/mcp/src/serve.mjs`、`server.mjs`、`provision.mjs`、`admin.mjs` | 不实现记忆业务；业务一律委托领域面 |
| **领域面** | 记忆、图、事件、任务、同步、信任与策略 | `src/mebular.ts`、`src/memory/*`、`src/core/*`、`src/eventlog/*`、`src/sync/*`、`packages/fleet/src/*` | 不依赖具体 UI、不直接绑定某个传输 |
| **基础面** | 可替换的落盘、密码学、网络与系统能力 | `src/storage/*`、`src/crypto/*`、`src/p2p/*`、`src/exchange/*`、`packages/service/*` | 不决定产品语义；通过接口被领域面使用 |
| **交付面** | 包、桌面壳、Skill、文档与流水线 | npm 包（`@mebular/core` / `service` / `fleet` / `mcp` / `skill` / `memory-runtime` / `opencode-plugin` / `dsh-plugin`）、`apps/desktop`、`packages/skill`、`.github/workflows` | 不改变运行时协议；只负责分发和验证 |

补充说明（main）：

- 根包 `@mebular/core` 同时提供 `mebular` 与 `fleet` 两个 bin；`@mebular/memory-runtime` 是独立 sidecar 包，
  **不依赖 core**；`@mebular/dsh-plugin` 代码隔离在 `packages/dsh-plugin`，由独立 npm job 发布但版本随统一
  release train。
- `packages/console` 与 `apps/desktop` 是 private 工作包，不单独发布；Console 是原生 ES modules 单页应用，
  通过 `/admin/api/*` 读写，没有第二套业务实现。

来源：`docs/architecture/ARCHITECT.md`。

## 3. 进程、入口与职责边界

```mermaid
flowchart TB
  subgraph Entry["入口面"]
    Host["宿主 / Agent / MCP 客户端"]
    Console["浏览器 Console / 桌面 App"]
    CLI["mebular / fleet CLI"]
  end

  subgraph Daemon["MCP daemon runtime（mebular serve，唯一图写入者）"]
    Surfaces["/mcp（29 工具）· /admin/api/* · /console · /healthz"]
    Cap["Memory Capability API /internal/memory/v1"]
    Mem["MemoryService / MemoryStore"]
    Graph["GraphStore"]
    Event["EventLog"]
    Store["StorageAdapter（JSONL / SQLite / Memory）"]
    Sync["SyncManager + P2P / Relay / 信任策略"]
    Surfaces --> Mem
    Cap --> Mem
    Mem --> Graph
    Graph --> Event
    Graph --> Store
    Event --> Store
    Sync --> Event
    Sync --> Store
  end

  subgraph Sidecar["Memory Runtime sidecar（mebular-memory-runtime serve，独立进程/包）"]
    SidecarApi["/memory-runtime/v1/*"]
    Local["staging / traces / cache / outbox / models / config"]
    SidecarApi --> Local
  end

  Host -->|轻量：MCP| Surfaces
  Host -->|沉浸：宿主 API| SidecarApi
  Host --> Cap
  Console --> Surfaces
  CLI --> Daemon
  SidecarApi -->|仅通过 capability API 写入/读取图| Cap
```

关键边界（main）：

- **唯一图写入者**：MCP daemon 拥有图、事件日志、同步与 capability API；sidecar 不 import core 业务实现，
  不打开 `GraphStore` / `EventLog`，不直接写存储。所有持久对象经 `/internal/memory/v1` 调用 `MemoryService`
  公共方法，写入现有图 + 签名事件，再由现有同步层带到其他设备。
- **默认轻量 MCP**：`memoryRuntime.enabled` 默认关闭时不启动 sidecar、不采集、不调用模型、不产生 sidecar 目录；
  公共 MCP 工具面始终是 **29 个**（13 记忆 + 16 任务），模式切换不改变工具契约。
- **sidecar 只做过程数据与编排**：采集、抽取、碎片化召回、上下文组装、Compact / Self / Checkpoint 编排、
  本地模型与 outbox 重试。`MemoryRecord` / `DetailRecord` / `Compact` / `SelfRecord` / `ContextCheckpoint`
  的权威副本都在图 + 事件日志里，随订阅同步。
- **共享 Runtime**：App 与 DSH Plugin 只是入口壳；本机 daemon、service、provider、`runtime/current.json`
  由 `@mebular/mcp` 的 Runtime Supervisor 管理（详见 `docs/architecture/RUNTIME-COEXISTENCE.md`）。

来源：`docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.0-memory-runtime-contract-v2.md`、
`packages/mcp/src/memory-capability.mjs`、`packages/memory-runtime/src/sidecar/server.ts`。

## 4. 核心组件职责

| 组件 | 位置 | 职责 | 边界 |
|---|---|---|---|
| `Mebular` | `src/mebular.ts` | 组合根与生命周期：打开存储、身份、EventLog、GraphStore、策略、SyncManager、可选向量索引与网络 | 不实现 HTTP/MCP/UI |
| `MemoryService` | `src/memory/MemoryService.ts` | 记忆业务入口：写入、更新、supersede/retire、删除/归档、详情、查询/搜索/画像/技能/历史/图、导入与同步 | 通过 `MemoryStore`/`GraphStore` 落图，不直接写存储；领域写锁仅在进程内 |
| `MemoryStore` | `src/memory/MemoryStore.ts` | `GraphStore` 之上的类型化记忆层：entity / fact / episode / skill / meta、校验、查询、词法/向量索引 | 不是独立存储，不绕过事件化写入 |
| `GraphStore` | `src/core/GraphStore.ts` | 节点/边/标签/遍历；每次变更先向 `EventLog.append`，再写物化投影 | 节点本身不逐条签名，真实性由事件承载 |
| `EventLog` | `src/eventlog/EventLog.ts` | 内容寻址、Ed25519 签名、向量时钟、本地/远端追加、验签、缺失集计算 | 本地 append 发 `event-appended`；appendRemote 不广播 |
| `StorageAdapter` | `src/storage/StorageAdapter.ts` | 节点/边/事件 CRUD + close；`MemoryStorage` 基类 + JSONL / SQLite 适配器 | main 没有跨 node/edge/event 的事务 API |
| `SyncManager` | `src/sync/syncmgr/SyncManager.ts` | 向量时钟增量同步、逐事件验签、冲突应用、订阅裁剪、水位/ACK 持久化、快照、anti-entropy | 不改变事件语义；远程面只有记忆通道 |
| `P2PNode` | `src/p2p/P2PNetwork.ts` | 发现 → 连接 → 认证握手 → 加密信道；集成地址簿、NAT 穿透、内建 relay 角色 | relay 角色不落记忆/授权状态 |
| `Memory Capability API` | `packages/mcp/src/memory-capability.mjs` | 本机内部 `/internal/memory/v1`：鉴权/域权限、幂等账本、读写/内部对象/详情/sync 信封 | 不 import sidecar 业务实现；不新增事件类型/同步协议 |
| Memory Runtime sidecar | `packages/memory-runtime/src/sidecar/*` | `/memory-runtime/v1`：ingest / recall / context / compact / checkpoint / self / traces / 模型配置；本地 outbox 重放 | 不写图、不建第二套记忆库；本地目录 `<home>/memory-runtime/` |
| 任务面 | `packages/fleet/src/*`、`packages/mcp/src/task-tools.mjs` | 任务 DAG（`causedBy`、禁环）、派发/认领/进度/结果、join/配额/安全；任务同样是共享记忆 | 不新增远程 RPC |

## 5. 启动与装配顺序（main）

`Mebular.initialize()`（`src/mebular.ts`）按以下顺序装配，部分初始化失败会回滚已打开资源：

1. **静态加密密钥**：按配置创建 `StorageCipher`（未配置则为 `null`）。
2. **存储适配器**：`storageAdapter` 缺省为 `'json'`；可选 `'sqlite'`。打开时重放既有数据重建内存索引；
   SQLite 不可用时抛结构化 `STORAGE_SQLITE_NOT_AVAILABLE`，不伪装成功。
3. **身份**：加载或创建设备身份与证书链。
4. **事件日志**：`EventLog.restore(storage, deviceId, { signer, certificateChain })` 从既有事件合并向量时钟，
   重启后计数器不回退。
5. **图存储**：构造 `GraphStore({ storage, author, eventLog })`，图与记忆的写入自动化进事件日志。
6. **策略与同步**：装配 `GraphNamespacePolicy` 与 `SyncManager`（订阅、可信/移出、快照阈值、push-on-write、
   anti-entropy、`syncStatePath` 水位文件、可选收敛健康度指纹）。
7. **可选向量索引与网络**：语义向量索引可选依赖，缺包降级；启用网络时装配 `EndpointBook` / libp2p
   provider / `P2PNode` / relay 角色，再 `sync.attachToNode(node)`。
8. 标记初始化完成；`packages/mcp/src/serve.mjs` 负责 daemon 单实例、HTTP 面、Console 与内嵌 capability API。

> 【AB】分支将在写面引入 `WritePermit` / `WriteSession` / `StorageWriteCoordinator`、storage-wide writer lock、
> JSONL v2 durable batch、SQLite boot/read 契约、L2 缓存与启动恢复；这些**尚未**进入 main。详见
> [AB / C2 状态边界与 L2 SQLite](AB-C2-Status-and-L2-Boundary)。

## 6. 权威层级与数据归属

| 数据 | 归属 / 位置 | 是否同步 | 权威性 |
|---|---|---|---|
| 图节点/边（记忆、任务、策略、内部对象、详情） | 图 + 事件日志（`<storagePath>`） | 是（按订阅/信任裁剪） | **权威**（事件日志为单一事实源） |
| 事件日志（签名、向量时钟、墓碑、策略事件） | `EventLog` + `StorageAdapter` | 是 | **权威** |
| outbox 协议（sidecar 本地重试队列及其 lineage） | `<home>/memory-runtime/outbox/` | 否 | 本地过程协议，**不是**第二记忆权威 |
| sidecar staging / traces / cache / models / config | `<home>/memory-runtime/` | 否 | 本地过程数据，可重建，不是权威 |
| 宿主 spool / buffer | Hermes `queue.jsonl`；OpenCode/DSH 进程内缓冲 | 否 | 宿主自身 pending 副本，不是图提交证明 |
| capability 幂等账本（main JSON） | `<home>/memory-runtime/capability-idempotency.json` | 否 | 本地重放缓存，不是图 / 不是提交状态 API |
| L2 幂等缓存 + durable barrier（AB/设计） | AB 分支 L2 / 设计独立 barrier DB | 否 | **仅本机幂等收据/元数据缓存**，非权威、不存正文、可丢；详见专页 |
| 同步 ACK 集合与分区水位 | `syncStatePath`（`*.sync-state.json`） | 否 | 同步簿记侧文件，不是图事务 |
| 端点簿 | 由入口/应用注入（如 `<home>/net/peers.json`） | 否 | 网络提示与路径缓存，不决定授权 |

## 7. 延伸阅读

- 记忆写入/读取与生命周期：[记忆读写路径](Memory-Read-Write-Path)
- 事件与图模型：[GraphStore 与 EventLog](GraphStore-and-EventLog)
- 存储与重启恢复：[存储与恢复](Storage-and-Recovery)
- 同步、信任与网络：[同步与去中心化网络](Sync-and-P2P)
- 双进程与幂等/outbox：[Capability 幂等、Outbox 与 Sidecar](Capability-Outbox-Sidecar)
- 未合并与未来状态：[AB / C2 状态边界与 L2 SQLite](AB-C2-Status-and-L2-Boundary)

来源：`docs/architecture/ARCHITECT.md`、`docs/architecture/SURFACES.md`、`src/mebular.ts`、
`src/core/GraphStore.ts`、`src/eventlog/EventLog.ts`、`src/storage/*`、`src/sync/syncmgr/SyncManager.ts`、
`packages/mcp/src/memory-capability.mjs`、`packages/memory-runtime/src/sidecar/*`。
