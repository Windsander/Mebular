# Capability 幂等、Outbox 与 Sidecar

> 状态基线：`origin/main@44ead0ae`。本页主体为 **【main】已实现** 的 MCP capability API、Memory Runtime sidecar
> 与 C1/C1.1 outbox 协议；L2 SQLite / WritePermit / 自动 reconcile 属于 AB 分支、设计或 C2 计划，
> 在末尾与 [AB / C2 状态边界页](AB-C2-Status-and-L2-Boundary) 说明。

## 1. 双进程边界与数据流

```mermaid
flowchart TB
  subgraph Hosts["宿主 / 适配器"]
    OC["OpenCode / OpenChamber 插件"]
    DSH["@mebular/dsh-plugin"]
    Hermes["Hermes MemoryProvider / companion"]
    MCPClient["其他 MCP 客户端"]
  end

  subgraph MCP["@mebular/mcp（MCP daemon runtime）"]
    Tools["29 个公共 MCP 工具\n/mcp · /admin/api/* · /console"]
    Cap["Memory Capability API\n/internal/memory/v1（loopback + capability token）"]
    Idem["幂等账本\ncapability-idempotency.json"]
    MS["MemoryService → GraphStore / EventLog / Sync"]
    Tools --> MS
    Cap --> Idem
    Cap --> MS
  end

  subgraph Sidecar["@mebular/memory-runtime（独立进程/包）"]
    API["/memory-runtime/v1\nversion/status/ingest/context/recall/\ncompact/checkpoints/self/traces/..."]
    Local["staging / traces / cache / outbox / policy / models / config"]
    Replayer["OutboxReplayer + BoundedOutbox"]
    API --> Local
    Replayer --> Local
  end

  OC --> API
  DSH --> API
  Hermes --> API
  MCPClient --> Tools
  API -->|仅在能力令牌有效时| Cap
  Replayer -->|稳定幂等键重放| Cap
```

关键事实（main）：

- **sidecar 是独立进程、独立包**（`mebular-memory-runtime serve`），默认 HTTP `127.0.0.1:7341`（占用时可回退临时端口）；
  discovery 文件固定为 `<home>/memory-runtime.json`；数据目录固定 `<home>/memory-runtime/`，不得写入
  `<home>/runtime/` 或 `<cloudRoot>/runtime/`（那是 MCP daemon 安装根）。
- **默认轻量 MCP**：`memoryRuntime.enabled=false` 时不启动 sidecar、不创建 sidecar 目录/端口、不下载模型；
  公共 MCP 工具面仍为 29 个。沉浸式为每台设备显式开启的可选项。
- **唯一图写入者**：sidecar 不 import `@mebular/core`、不打开 `GraphStore`/`EventLog`，不定义第二套存储或同步；
  所有持久对象经 `/internal/memory/v1` 进入 `MemoryService` → 图/事件 → 现有同步。
- **凭据边界**：MCP daemon 生成 capability token（`<home>/memory-runtime/capability-token`，0600，可被
  `MEBULAR_CAPABILITY_TOKEN` 覆盖；仅交给 sidecar 子进程/本机 sidecar 读取）；sidecar 每次启动生成 host token
  （`<dataDir>/host-token`，0600，随启动轮换）供宿主适配器访问 `/memory-runtime/v1`。discovery 文件只含
  `tokenFile` 引用、不含 token；浏览器拿不到 host token，Console 经 MCP 代理访问 sidecar。
- **discovery 新鲜度**：宿主统一规则心跳超 15 秒 stale、超 30 秒 dead；进程存活但 discovery 陈旧不算 ready。

来源：`docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.2-stability-contract_CN.md`、
`packages/memory-runtime/src/sidecar/{config,server,token,discovery}.ts`、
`packages/mcp/src/memory-runtime-token.mjs`、`packages/mcp/src/serve.mjs`。

## 2. Memory Capability API（`/internal/memory/v1`）

- 运行在 MCP daemon 内；**只允许本机回环 + capability token**（校验 loopback、Host/Origin 头，无 CORS/cookie），
  版本 `capabilityApiVersion=1`、`schemaVersion=1`；请求体上限 2 MiB；不是公共 MCP 工具，不新增工具。
- 路由（main，`packages/mcp/src/memory-capability.mjs`）：
  - 读/控制：`GET /version`、`GET /status`、`GET /namespaces`、`POST /query` `/search` `/history` `/profile`
    `/skills` `/graph`；`GET/POST /sync`；
  - 写：`POST /write` `/update` `/retire` `/delete` `/archive` `/internal-object`；`/detail`（`op=write|get|list|delete`）；
  - `update`、`retire`、详情等具体输入/权限矩阵以模块校验逻辑为准。
- 约束：只调用 `MemoryService` / `Mebular` 公共方法；不直接 open 图文件、不 append 事件、不新增事件类型或
  同步协议；普通记录只经 `MemoryService`，只有内部对象（`compact` / `self_record` / `context_checkpoint`）与
  detail（`detail_record`）走受控内部对象写入；内部对象默认不返回、`graph` 不遍历内部对象；capability 不 import
  sidecar 业务实现。
- **域/权限**：capability 负责逻辑 actor/域解析与写/治理矩阵（agent 写其他 agent/system 拒绝、user 域需显式确认、
  task 域需 thread 匹配等）；core 的 namespace filter 不是 deny-by-default ACL，因此不能绕过 capability。
  再次强调：`agentId`/`actor.type` 是逻辑断言，不是密码学认证。
- **没有 outbox 路由**：main 的 capability 不暴露任何 outbox/reconcile mutation 路由；`/mcp` 仍为 29 工具。

## 3. Capability 幂等账本（main）

`withIdempotency` 包裹写端点与 `/sync`、`/detail` 写/删：

| 维度 | 行为（main） |
|---|---|
| 键来源 | `Idempotency-Key` 请求头优先，否则 body `requestId`；格式 `^[A-Za-z0-9._:-]{1,200}$`；都没有则不启用幂等缓存 |
| 组合键 | `tokenId \u0000 route \u0000 key`（同一 key 不跨 route/token 通用） |
| 请求哈希 | `sha256Hex(canonicalJson(payload))`；同键异体 → 409 `idempotency_conflict`；同进程在途同键单飞 |
| 命中 | 同键同体且未过期 → 返回缓存结果（`replayed: true`）+ 原 warnings/degraded |
| 缓存条件 | `write` / `detail:write` 仅在全量结果成功（无 partial/failed/malformed/缺项）时入账；否则不缓存，允许同键重试未确认项；已成功项仍由 clientItemId/contentHash 去重 |
| 保留 | TTL 24 小时、最多 5000 条、LRU（同键刷新队尾）；每 60s 维护 |
| 持久化 | `<home>/memory-runtime/capability-idempotency.json`（v1，目录 0700、文件 0600，tmp+rename 原子写）；写失败不失败请求，只追加 warning `idempotency_ledger_unavailable` |
| 隐私/权威 | 本地重放账本，**不是图、不是提交状态 API、不同步**；响应 `data` 经脱敏（敏感字段模式替换）后缓存，仍可能包含对象视图/字段；注意 `docs/design/0.3.2-stability-contract_CN.md` 明确披露其可能保留完整成功响应/对象视图，而 `docs/guides/MEMORY_RUNTIME_CN.md` 表述为“最小响应字段”，二者措辞不一致——以代码与稳定性披露为准 |
| 边界 | 账本不是事务；`saveLedger` best-effort；TTL/LRU 后不保证永久去重；archive 等非内容写不能仅依赖 contentHash 防重；仅本机单 capability 实例；多进程/账本损坏矩阵在 W0 记为验证缺口 |

补充防重层（不要混为一层）：

- **core contentHash**：`MemoryService.writeRecords` 按 namespace 进程内写锁 + active-only `contentHash` 索引，
  只对新写记录生效，旧记录不回填；单实例锁/缓存，不承诺多进程一致。
- **sidecar ingest 幂等**：`ingest.ts` 另有 `requestId`/bodyHash 幂等；同键异体 409，同键同体返回 cached/duplicate；
  请求成功入 outbox 后使用稳定 `requestId` 重放。
- **outbox 同 ID 定义围栏（C1.1 main）**：`BoundedOutbox.enqueue` 在 mutation + lineage 锁内对同 ID 复入队校验
  `sameEnqueueDefinition`（比较 `id/requestId/endpoint/method/body` 的稳定 JSON）：同定义返回 `duplicate: true`；
  不同定义抛 `outbox_conflict`，处于 pending replacement / 已 replaced / 属于已有 lineage 等也抛 `outbox_conflict`。
  （旧 W0 基线 `ea6b3aa` 曾记录“同 ID 不比较 body”的缺口，C1.1 已加固；本 Wiki 以 main 源码为准。）

## 4. Sidecar 状态词汇与事务语义

| 术语 | 含义（main 契约） | 不表示 |
|---|---|---|
| accepted | 认证/模式/schema/准入通过，处理开始 | 已排队、已提交、已同步 |
| pending | 非最终工作仍需抽取/候选/capability 响应/冲突解决；用户可见 pending 应有持久恢复记录或有界失败出口 | 已提交 |
| queued | 操作已用稳定幂等键原子持久化到 sidecar outbox 或已披露宿主 spool（HTTP 202 只表示 pending/queued） | 图写入 |
| committed | capability 确认必需写入成功且对象已存在于本地图/事件日志；`duplicate` 只有解析为同一逻辑对象才计入 | 仅 staging/仅入队/进程健康/已同步 |
| failed / dead | failed=本次尝试终态且不再自动重试；dead=已持久化 outbox/spool 操作终态失败，保留有界诊断 | 新图对象/无限重试 |
| degraded | 结果伴随的健康属性（如缓存召回、heuristic 回退、部分结果） | 持久状态或成功/失败证明 |

- **outbox 入队成功 = queued；outbox 重放成功只有在 capability 确认后才 = committed**，随后移除活动项。
- HTTP 200 只表示传输成功；`extraction.status:'failed'` 即使 2xx 也是 failed，`'pending'` 是 pending；
  部分 record/detail 写入可 `partial`，不暗示原子回滚。
- 超时/部分写入等“可能已提交”是结果未知：必须使用同一幂等键重试/对账，不能签发新键或在无证据下宣称
  确定成功/未提交。202 及缓存幂等响应是历史结果，不是状态轮询 API。
- 检查点：`ContextCheckpoint` 是 `task:<threadId>` 或 `default` 中的图对象，本地 checkpoint 文件只是缓存；
  revision 单调、更新携带 `expectedRevision`（冲突 409 `revision_mismatch`，一次权威 GET 重试）、lease 60s
  协作窗口 + 服务端派生 `hostId`（过期可协作获取但不能证明旧宿主停止；revision/lease 是本地乐观并发 +
  跨同步副本的协作提示，不是强跨设备一致性或 agent 认证）；离线删除显式失败不排队；`expiresAt` 省略=0
  无权威过期，`retention.checkpointDays` 仅本地缓存 TTL。
- 关闭/休眠：`LifecycleGate` 有 `immersive → draining → dormant` 阶段；开始 drain 后新 ingest/staging/模型/
  capability 写与 outbox 入队被拒绝；已经发出的 capability 写若晚于门闩成功，记为含糊成功（不删 pending、
  禁用不得报 clean）；晚到旧 lease generation 成功在进程内持久记 ambiguous。managed/attached/manual 三种所有权
  模式：干净关闭后不产生新的沉浸式工作，**不冲刷 outbox**；attached/manual 不杀外部进程；显式 purge 才丢弃
  未沉降数据。

## 5. Sidecar 本地数据与 Outbox（C1 / C1.1，main）

### 5.1 本地目录与配额

| 数据 | 位置（`<home>/memory-runtime/` 下） | 默认配额/保留 | 权威性 |
|---|---|---|---|
| staging 未沉降 chunk | `staging/` | 24h / 256 MiB，0700/0600；沉降后有界清理 | 非权威，未沉降 |
| RecallTrace | `traces.jsonl` | 7 天 / 2000 条；不含正文/提示词/凭据；`trace=off` 关闭持久 trace/归因/策略学习 | 本地诊断 |
| 详情/对象缓存 | `cache/`、`cache/details/` | 详情缓存 30 天 / 256 MiB / 5000 条；可重建、可 stale、墓碑/更新失效 | 非权威 |
| 介入策略状态 | `policy/state.json` | 仅本机聚合计数与 `(agentId, domain)` 键，无 query/正文/prompt | 本地策略统计 |
| outbox 活动队列 | `outbox/` | 1000 项 / 16 MiB；满返回 503 `outbox_full`，不静默丢旧项；最长排队 30 天，dead 保留 30 天 | 本地重试协议 |
| outbox lineage/审计 | `outbox/replaced/`、`dead/`、`readers/`、`locks/`、`pending-replacements/`、`revive-intents/`、`reconcile/` 等 | 见 5.2 | 本地协议 |
| 模型/配置/日志 | `models/`、`config.json`、`logs/` | 配置按 schema 校验；日志脱敏截断 | 本地 |

- 维护周期：sidecar 存活且空闲时约每 60s 运行本地维护（也在启动/写入时触发），清理感知依赖：若活动 outbox
  操作仍需要 staging 证据，先让该操作在截止时间显式 failed/dead 或先完成它，再删证据，不提交“声称完整却
  缺 Detail”的 ingest。
- 本地清理**不会**删除图对象；删除整个 `<home>/memory-runtime/` 不会删除已沉降记忆。

### 5.2 C1 / C1.1 Outbox 协议结构

C1（`#396`）引入 lineage rotation 与 reader barrier；C1.1（`#399`）加固 outbox lineage、锁协议与 reader 生命周期。
main 保留内部协议与内部方法，但**清理了公开 outbox CLI 面**。

磁盘布局（`packages/memory-runtime/src/sidecar/outbox-rotation.ts` 定义数据形状/常量，`local-layer.ts` 实现）：

```text
<dataDir>/outbox/
  <id>.json                     活动根；旧 reader 只执行 state 缺省或 active 的叶子
  replaced/<id>.json            已退休父项；永不重放，保留 lineage 审计
  dead/<id>.json                永久失败/保留期到期项（带脱敏 failure/可能提交标记）
  readers/<instanceId>.json     C1 reader 心跳（每代 reader_<uuid>_g<gen>）
  locks/lineage/<hash>.json     lineage 锁
  pending-replacements/<id>.json  replacement 恢复中间态
  revive-intents/<id>.json      dead/完成项 revival/reenqueue 的恢复 intent
  reconcile/<id>.json           replay finalize 标记等恢复元数据
  rotation.armed                operator/外部控制器确认 reader 停止后的 TTL 窗口
  rotation.lock                 mutation lock
  rotation.reclaim              stale lock 回收 guard
```

关键常量与语义（main 代码）：

- `OUTBOX_MAX_QUEUE_MS = 30d`、`OUTBOX_DEAD_RETENTION_DAYS = 30`、`OUTBOX_REPLAY_LEASE_MS = 60s`、
  `OUTBOX_READER_HEARTBEAT_MS = 15s`、`OUTBOX_READER_LEASE_MS = 60s`、`OUTBOX_ROTATION_ARM_TTL_MS = 10min`、
  `OUTBOX_ROTATION_LOCK_LEASE_MS = 30s`、`OUTBOX_MAX_GENERATION = 5`、`OUTBOX_FAILURE_HISTORY_MAX = 20`。
- **可执行态**：`isExecutableOutboxState` 只认 `undefined | 'active'`；`replaced`/`dead`/`pending` 都不可重放。
- **lineage 归一化**：成员沿 `parentId` / `replacedBy` / `meta.replacementOf` / `lineageRootId` 闭包；
  `generation` 有上限 5；rotation 携带 `accepted` 的 durability intent（未经过 lease 检查的 intent 不会被
  recovery 误执行），parent 退休到 `replaced/`，child 在原 lineage；replacement/revival/reenqueue intent
  由 recovery 幂等收口；`enforceSingleExecutableLeaf` 保证同一 lineage 只有一个可执行叶子。
- **锁与互斥**：
  - `rotation.lock` 是 mutation lock（跨进程串行 rotation/enqueue 等）；
  - `locks/lineage/<sha256(root)>.json` 是 lineage lock（同一 lineage 串行；多锁按字典序获取）；
  - 锁记录含 `owner/pid/processStartTime/leaseUntil/...`，liveness 按 **pid + processStartTime**：
    活进程（身份匹配）不因 lease 过期被抢锁，只有 pid 死或 startTime 不符才可回收；
  - stale 回收经 `rotation.reclaim` guard（C1.1 加固；**AB 分支**将其迁到共享 safe-lock 协议，main 仍是
    `acquireReclaimGuard`/rename-aside 模式）。
- **reader barrier / rotation**：
  - `OutboxReplayer` 每代注册 `reader_<uuid>_g<gen>` 心跳；`armRotation` 要求显式 `readersStopped` 确认、
    无活跃 reader、且 sidecar `start.lock`/host 锁无存活 pid；
  - `quiesceReadersAndArmRotation` 是 **external-controller primitive**（C1.1）：不得在持有 reader 心跳/
    start.lock/host lock 的 sidecar 进程内调用；要求 `readerFloor === 'C1'`；检测到 self reader/self lock 返回
    `external_controller_required`/`self_lock_active`；pre-C1 reader（version 非 C1）或无法归属的存活启动锁
    绝不自动 arm；只有绑定到当前有效 arm 的 readOnly C1 external reader（不执行 outbox）及其锁可放行，
    stale/未绑定 arm 的 readOnly 心跳视为 active；有界等待活跃 reader 消失且最后检查/写 arm 在同一
    rotation 临界区；失败返回 `rotation_blocked_reader_upgrade` 等 blocked 状态；
  - `acquireReplayLease` 只取 lineage 锁，若发现 rotation arm 激活或 mutation lock 被占用立即 `blocked` 并释放，
    **绝不持 lineage 等 mutation**；`withActiveLineageItem` 遇锁冲突 fallback；replay lease 60s；
  - `completeReplay` / `markCommitted` / `markNeedsFinalize` / `deadLetter*` 等均在 lineage 锁内校验，
    受 `recoveryBlocked` 门禁。
- **启动恢复与 `recoveryBlocked`**：
  - sidecar 启动 `BoundedOutbox.init()` → `recoverRotations`（normalize → rotation/replacement/revival/re-enqueue
    recovery → `enforceSingleExecutableLeaf`）；持有 mutation lock、按需 lineage lock；若被并发 mutation/
    lineage 占用 → 置 `recoveryBlocked=true`（非锁错误等启动失败则结构化退出，如存储不可用 exit 6）；
  - `recoveryBlocked=true` 时 sidecar 以 **mcp + dormant + degraded** 启动：仍持有 `start.lock`、status 可读，
    但**不注册 reader、不取 replay lease、不重放、不执行 outbox 写**，业务写 409/503；heartbeat 重试
    `finishStartupRecovery`（需要 re-probe capability、retryBlockedRecovery、有界 drain、prepared replayer、
    stage ready discovery、activate、原子提交 ready 后再恢复 immersive）；
  - `start.lock` 单 sidecar 实例：`wx` 获取、4 次 takeover、第二实例 exit 7（`already_running`/`lock_conflict`）；
    `recoveryBlocked` 时仍持锁但以 dormant/degraded 暴露；
  - 恢复成功后清除 `recoveryBlocked`，重放器才可注册 reader/activate；sidecar 正常 stop 时可被后续 start
    重新激活（drain → resume）。

### 5.3 公开 CLI 面（Cleanup #400，main）

- `mebular memory-runtime` 的 actions **只有** `status | start | stop | restart | logs | doctor`。
- **公开 `memory-runtime outbox` 子命令命名空间已全部删除**（含只读 list/show/rotation status 与全部
  mutation 子命令）；`memory-runtime-diagnostics.mjs` 只保留内部/测试用只读 inspect 导出，不提供 mutation
  入口；`memory-runtime-summary.mjs` 是只读摘要 wrapper，供 status/doctor/logs 调用，不提示任何操作命令。
- `status`/`doctor` 输出 outbox active/dead/replaced/pending/revivalPending/ambiguous/normalization、
  reconcile 摘要、warnings 等只读信息，以及脱敏日志/磁盘/本地计数。
- **注意**：summary wrapper 已预置读取 `reconcile/jobs`、`reconcile/conflicts`、`outbox/reintent*`、
  `reconcile/protected` 目录并给出“自动维护将…”类 warning，这是为后续兼容预留的只读投影，**不代表 C2.1
  自动 reconcile 已实现**；main 没有自动 re-intent/自动解决冲突。
- 没有公开 outbox/reconcile mutation HTTP/MCP 路由，也没有新的公开 break-glass。

## 6. L1 / L2 与幂等缓存边界（按状态区分）

| 轨道 | 形态 | 说明 |
|---|---|---|
| **【main】** | JSON 账本 `capability-idempotency.json`（v1） | 24h / 5000 条；缓存脱敏后的响应 `data`（可能含对象视图）；本地、不同步、非图事务；写失败降级 warning；`docs/guides` 与稳定性契约对其“最小字段/完整响应视图”表述有差异，已在维护项登记 |
| **【AB】**（分支可见） | `src/storage/IdempotencyL2.ts`：本机 SQLite 幂等元数据缓存 `capability-idempotency.sqlite` | 只存 `scope_hash/namespace_hash/request_hash/result_kind/result_ref/node_id/revision/warnings/timestamps/bytes`；上限 5000 行 / 32 MiB / 24h；可丢、非权威、不同步、**不存正文/object/state/summary/detail/请求体**；旧 JSON 一次性迁移；丢失后由 graph marker / op record / event log 恢复零新写语义；AB-off graph-only 不打开 L2（仅内存 L1） |
| **【设计·未实现】** | L1 进程内热缓存（8 MiB / 5000 / 24h，不读写 JSON）+ L2 SQLite cache + 独立 durable capability-side barrier DB | AB-on 只读写 SQLite L2（+L1），旧 JSON 迁移后重命名 `.migrated-v1` 并停读停写；AB-off 不建/不读/不写 L2 与旧 JSON；L2 损坏/驱逐/丢失不影响权威，健康路径由 graph marker/`internal_object_op`/event log 恢复零新写；barrier 独立于 L2 缓存（不随 L2 重置/淘汰），存 IDs/hashes/enums/outcome，**无记忆正文**；详见专页 |

**请先区分两个 SQLite 名字**：

- `SqliteStorage`（`src/storage/SqliteStorage.ts`）是 **图/事件存储适配器**的可选实现之一，保存权威节点/边/事件
  （随同步事件传播），与 JSONL 操作日志并列；
- L2 SQLite（`capability-idempotency.sqlite`）是 **本机幂等收据缓存**，只在 `memory-runtime` 目录，不是记忆权威、
  不存正文、不同步、可丢；两者不是同一层，不可混淆。

## 7. 核验来源

`packages/mcp/src/memory-capability.mjs`、`packages/mcp/src/{serve,memory-runtime-token,memory-runtime-summary,memory-runtime-diagnostics}.mjs`、
`packages/mcp/bin/mebular.mjs`、`packages/memory-runtime/src/sidecar/{local-layer,outbox-rotation,outbox-replayer,main,server,settlement,lifecycle-gate,start-lock,ingest,internal-objects,config,token}.ts`、
`docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.2-stability-contract_CN.md`、
`docs/design/0.3.0-memory-runtime-contract-v2.md`、`docs/design/0.3.0-mcp-capability-api.md`、
`docs/quality/0.4.0-memory-baseline/invariants.md`（W0）、AB 分支可见树 `feat/0.4-ab-idempotency-core@5cf2f280`、
私有 Phase 0.5 锁定设计追加稿（2026-12-15）。
