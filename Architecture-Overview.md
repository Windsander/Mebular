# 架构总览
<!-- wiki-meta {"id":"Architecture-Overview","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["docs/architecture/ARCHITECT.md","src/mebular.ts","packages/mcp/src/serve.mjs","packages/memory-runtime/src/sidecar/config.ts","packages/mcp/src/reconcile-coordinator.mjs"],"related":["Principles-and-Invariants","Memory-Read-Write-Path","Storage-and-Recovery","Capability-API-and-Sidecar"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

Mebular 是本地优先的跨设备记忆与任务协作层。核心边界是：同一 home 由一个守护持有身份、信任、图存储和同步；宿主、sidecar 与维护 worker 都通过受控接口协作。

## 1. 分层与职责

| 层 | 职责 | 代表实现 | 明确不负责 |
|---|---|---|---|
| 入口面 | 接收用户/Agent 意图 | Desktop、Console、`mebular`/`fleet` CLI、MCP 客户端、宿主插件 | 不直接打开图存储，不复制同步或信任内核 |
| 控制面 | 装配唯一实例，提供 HTTP/MCP/admin/console/capability | `packages/mcp/src/serve.mjs`、`server.mjs`、`admin.mjs` | 不另写一套记忆业务 |
| 领域面 | 记忆、图、事件、任务、同步和策略 | `src/mebular.ts`、`src/memory/*`、`src/core/*`、`src/eventlog/*`、`src/sync/*`、`packages/fleet/src/*` | 不绑定具体 UI 或传输实现 |
| 基础面 | 持久化、密码学、网络和交换 | `src/storage/*`、`src/crypto/*`、`src/p2p/*`、`src/exchange/*` | 不决定产品权限与生命周期语义 |
| 独立 sidecar | 采集、召回、模型、staging/cache/outbox | `packages/memory-runtime/src/sidecar/*` | 不 import core 业务实现，不直接写图或同步 |
| 交付面 | 包、桌面壳、Skill 与发布流水线 | `packages/*`、`apps/desktop`、`.github/workflows` | 不改变运行时协议 |

根包提供 `mebular` 与 `fleet` 两个 bin；公共 MCP 面为 29 个工具（13 记忆 + 16 任务）。`memoryRuntime.enabled=false` 的轻量默认不启动 sidecar、不创建其目录或 token、不下载模型，公共 MCP 工具面不变。

## 2. 进程与写边界

```mermaid
flowchart TB
  subgraph Entries["入口"]
    Client["MCP / Console / CLI"]
    Host["宿主适配器"]
  end
  subgraph Daemon["MCP daemon：唯一图写入者"]
    Surfaces["公共 MCP / Admin"]
    Cap["Capability API"]
    Service["MemoryService"]
    Permit["StorageWriteCoordinator"]
    Graph["GraphStore + EventLog"]
    Store["StorageAdapter"]
    Sync["SyncManager"]
    Surfaces --> Service
    Cap --> Service
    Service --> Permit --> Graph --> Store
    Sync --> Graph
  end
  subgraph Sidecar["Memory Runtime sidecar"]
    HostApi["/memory-runtime/v1"]
    Outbox["staging / cache / outbox"]
    HostApi --> Outbox
  end
  subgraph Worker["C2.1 reconcile worker"]
    Coordinate["outbox / reconcile 编排"]
  end
  Client --> Surfaces
  Host --> HostApi
  HostApi -->|capability token| Cap
  Coordinate -->|私有 IPC| Cap
  Outbox -->|稳定幂等键重放| Cap
  Sync --> Peers["其他设备"]
```

- daemon 拥有 `MemoryService`、`GraphStore`、`EventLog`、`StorageAdapter` 和 `SyncManager`；sidecar 不直接访问这些对象。
- C2.1 worker 由 daemon fork 并受监督，只直接操作 outbox/reconcile 本地数据与维护锁。权威查询、barrier、条件提交和 sidecar 停启经 daemon 私有 IPC。
- 所有生产写原语要求显式 `WritePermit`；单逻辑 mutation 在一个 durable batch 内提交事件、投影与存储元数据。详见[记忆读写路径](Memory-Read-Write-Path)。
- 任务也是共享记忆中的 DAG，跨设备远程面仍是记忆事件同步，不是通用 RPC。

## 3. 启动与装配

```mermaid
sequenceDiagram
  participant S as Mebular.initialize
  participant T as StorageAdapter
  participant I as Identity
  participant E as EventLog
  participant R as StartupRecovery
  participant G as Graph / Sync / Network
  S->>T: createStorageCipher + open（只读 inspect/replay）
  S->>T: withBootWriteLock → migrateSchema
  S->>I: 加载或创建设备身份与证书链
  S->>E: restore（durable meta + 既有事件合并时钟）
  S->>T: 注入 author 与事件 materializer
  S->>R: 阶段1只读 scan/validate
  R->>T: 阶段2在写锁内幂等 apply repair plan
  S->>G: GraphStore → 策略 → SyncManager
  S->>G: 可选向量索引、EndpointBook / P2P / relay
```

初始化失败会向上返回结构化错误；SQLite 缺模块、存储密钥问题和恢复校验失败不能伪装成 ready。daemon 在 HTTP listen 成功后才异步启动已启用的 Memory Runtime 与 reconcile supervisor，不阻塞公共 MCP READY。

## 4. 核心组件

| 组件 | 位置 | 当前职责 |
|---|---|---|
| `Mebular` | `src/mebular.ts` | 组合根、启动恢复、身份、策略、同步、可选网络与 namespace 维护 |
| `MemoryService` | `src/memory/MemoryService.ts` | 类型化写入、去重、生命周期、查询/搜索、详情、导入与同步业务入口 |
| `GraphStore` | `src/core/GraphStore.ts` | 构造 mutation batch，将事件和图投影一次 durable 提交 |
| `EventLog` | `src/eventlog/EventLog.ts` | 内容寻址、签名、向量时钟、本地/远端事件 materialize 与提交后通知 |
| `StorageAdapter` | `src/storage/StorageAdapter.ts` | permit 写原语、durable batch、maintenance fence、一致读、meta、boot/compact/purge |
| `SyncManager` | `src/sync/syncmgr/SyncManager.ts` | 订阅裁剪、事件验签、冲突应用、水位/ACK、快照与自动同步 |
| Capability API | `packages/mcp/src/memory-capability.mjs` | 回环 + token 的内部读写面、L1/L2/图证据幂等、FactRuntime |
| Reconcile supervisor/worker | `packages/mcp/src/reconcile-*.mjs` | 自动维护编排、durable barrier、维护 fence 与 daemon IPC |
| P2PNode | `src/p2p/P2PNetwork.ts` | 发现、连接、认证握手、安全信道、NAT 与内建 relay |

## 5. 数据归属与权威层级

| 数据 | 逻辑位置 | 同步？ | 权威边界 |
|---|---|---|---|
| 事件、图节点/边 | `<storagePath>`，JSONL 或 SQLite | 事件按信任/订阅同步 | 已提交记忆与任务的历史和当前投影 |
| sidecar outbox 与 lineage | `<home>/memory-runtime/outbox/` | 否 | 本机待重试操作协议；不是第二记忆库 |
| staging / traces / cache / models | `<home>/memory-runtime/` | 否 | 本地过程数据或可重建缓存 |
| L1 / L2 幂等缓存 | 进程内存；`capability-idempotency.sqlite` | 否 | 重放优化，可丢，不证明当前对象状态 |
| capability barrier | `<home>/memory-runtime/reconcile/` | 否 | 本机维护屏障与证据元数据，独立于 L2 |
| `syncStatePath` | 由 storage 路径派生的 JSON 侧文件 | 否 | ACK/水位簿记，不是图事务或记忆正文 |
| 宿主 spool / buffer | 各宿主自有位置或进程内存 | 否 | 待移交副本，不是 committed 证明 |

## 关联页面与核验来源

- [准则与不变量](Principles-and-Invariants) · [存储与恢复](Storage-and-Recovery) · [Capability API 与 Sidecar](Capability-API-and-Sidecar) · [Outbox 与恢复](Outbox-and-Recovery)
- `docs/architecture/ARCHITECT.md`、`docs/architecture/SURFACES.md`、`docs/architecture/RUNTIME-COEXISTENCE.md`
- `src/mebular.ts`、`src/core/GraphStore.ts`、`src/eventlog/EventLog.ts`、`src/storage/StorageAdapter.ts`
- `packages/mcp/src/serve.mjs`、`packages/mcp/src/memory-capability.mjs`、`packages/mcp/src/reconcile-coordinator.mjs`
- `packages/memory-runtime/src/sidecar/config.ts`、`packages/memory-runtime/src/sidecar/server.ts`
