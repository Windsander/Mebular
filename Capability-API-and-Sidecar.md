# Capability API 与 Sidecar
<!-- wiki-meta {"id":"Capability-API-and-Sidecar","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["packages/mcp/src/memory-capability.mjs","packages/mcp/src/fact-index.mjs","packages/mcp/src/fact-resolve.mjs","src/storage/IdempotencyL2.ts","packages/memory-runtime/src/sidecar/server.ts"],"related":["Architecture-Overview","Memory-Read-Write-Path","Outbox-and-Recovery","Limitations-and-Security"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页覆盖 daemon 内 Capability API、独立 Memory Runtime sidecar、分层幂等和 C2.2 只读事实面。outbox/reconcile 的磁盘状态机集中在[Outbox 与恢复](Outbox-and-Recovery)。

## 1. 双进程与认证边界

```mermaid
sequenceDiagram
  participant H as 宿主 / Agent
  participant S as Memory Runtime sidecar
  participant C as daemon Capability API
  participant M as MemoryService / durable storage
  H->>S: /memory-runtime/v1（host token）
  S->>C: /internal/memory/v1（loopback + capability token）
  C->>C: actor / domain / schema / idempotency 检查
  C->>M: 显式 permit + 业务调用
  M-->>C: 本地提交或只读结果
  C-->>S: 统一信封 + warnings / degraded
  S-->>H: accepted / pending / committed 等真实状态
```

- sidecar 是独立包和进程，默认 host 为 `127.0.0.1:7341`，端口占用可按实现回退；数据目录为 `<home>/memory-runtime/`，discovery 为 `<home>/memory-runtime.json`。
- `memoryRuntime.enabled=false` 时不启动 sidecar、不创建其目录/token、不下载模型；capability 返回 disabled，公共 MCP 29 工具不变。
- capability 仅允许 loopback、合法 Host/Origin 与 Bearer capability token，请求体上限 2 MiB；它不是公共 MCP 工具面，也不提供浏览器 CORS/cookie 会话。
- sidecar host API 只监听 loopback；除 `/health` 外要求 host token。discovery 只含 token 文件引用，心跳超过 15 秒 stale、30 秒 dead。
- 两类 token 都是本机接口边界，不是多用户身份或 Agent 密码学认证。

## 2. Capability 路由与职责

| 类别 | 路由（均位于 `/internal/memory/v1`） | 边界 |
|---|---|---|
| 版本/状态 | `GET /version`、`GET /status`、`GET /namespaces` | 状态不含 token；健康不等于同步完成 |
| 读取 | `POST /query`、`/search`、`/history`、`/profile`、`/skills`、`/graph` | capability 先解析 actor/域，内部对象默认隐藏 |
| 事实解析 | `POST /facts/resolve` | C2.2 只读 POST，不写任何权威或维护数据 |
| 普通写 | `POST /write`、`/update`、`/retire`、`/delete`、`/archive` | 经 MemoryService、显式 permit 与 durable batch |
| 受控对象 | `POST /internal-object`、`POST /detail` | Compact/SelfRecord/Checkpoint 与 detail 的专用校验和权限 |
| 同步 | `GET/POST /sync` | 查询状态或触发指定 peer 同步；不是 outbox 状态 API |

普通 MemoryRecord 仍经 `MemoryService` / `Mebular` 公共方法；受控内部对象和维护路径可直接调用 storage coordinator、`commitInternalObject` / `commitMaintenanceInternalObject` 及派生索引。capability 不 import sidecar 业务实现，sidecar 不直接打开图文件。公开 API 中没有 outbox/reconcile mutation 路由；C2.1 维护使用 daemon 私有 IPC。

`/facts/resolve` 由请求 dispatcher 明确接线；当前 `/version` 的 `features.readEndpoints` 数组尚未单列该路由。路由实现与版本广告是两个核验点，不能互相替代。

## 3. 分层幂等与重放

```mermaid
flowchart TB
  Req["同 route + token + key"] --> Sup["SupersessionIndex + 非 delete opIndex"]
  Sup -->|匹配 opRecord| Replay0["直接重放；异体则 409"]
  Sup --> Hash{"请求 canonical hash 相同？"}
  Hash -->|否| Conflict["409 idempotency_conflict"]
  Hash -->|是| L1["L1 内存命中？"]
  L1 -->|是| Replay1["返回重放结果"]
  L1 -->|否| L2["L2 receipt 命中？"]
  L2 -->|是| Evidence["加载 marker / opRecord / replay_meta 证据"]
  L2 -->|否| Graph["查询 graph marker"]
  Evidence --> Execute{"证据足够？"}
  Graph --> Execute
  Execute -->|否，结果未知| Authority["权威回读或同键重试，勿换新 key"]
  Execute -->|是| Commit["执行或重放"]
  Commit --> Receipt["成功后才写 L1 / L2 receipt"]
```

普通 keyed 路径按 **SupersessionIndex + 非 delete 的 opIndex 前置判定 → L1 → L2（必要时加载 marker/op 证据）→ graph marker → execute** 工作；成功提交后才写 receipt。delete 使用 namespace/keyHash 派生的 inner scope，并由 `handleDelete` / `commitInternalObject(opRecord)` 权威去重，不走图中的 outer opIndex 命中分支。图提交失败不能先写“成功”缓存。

| 层 | 当前形态 | 保留与边界 |
|---|---|---|
| L1 | daemon 进程内 Map | 5000 条 / 8 MiB / 24h；可含进程内重放视图，重启即失 |
| L2 | `<home>/memory-runtime/capability-idempotency.sqlite` | 5000 行 / 32 MiB / 24h；scope/namespace/request hash、结果引用、warnings 与最小 replay metadata |
| graph marker / opRecord | 节点 metadata 与 `internal_object_op` 事件派生证据 | 用于权威回读和零新写判定；不是可丢缓存的同义词 |
| core contentHash | MemoryService 的 active-only 内容去重 | 只覆盖带 hash 的新写，不替代 capability key 或 opRecord |

L2 非权威、可丢、不同步，不保存记忆正文、object/state/summary/detail 或完整请求体；`replay_meta` 只保留 allowlist 的状态、ID、计数、布尔值和 hash 等最小重放字段。旧 JSON 账本可经受控迁移进入 L2，之后不再以旧 JSON 作为双写权威。

默认模式尝试打开 L2；不可用时会降级 L1-only 并披露 warning。`graph-only` 和显式 L1-only 不创建/打开 L2，也不读写旧 JSON。它们主要减少**持久 receipt 与完整响应重放**能力；graph marker/opRecord 完整的 route 仍可跨重启零新写或对账，证据缺失或不完整时才需权威回读或受控执行。不能把所有非内部对象一概判为失去零新写保证，也不能把降级静默隐藏。

普通 AB-on 写路径还要求独立 capability barrier 健康，包括不带幂等 key 的写。发现同 scope active hold 时返回 `409 idempotency_reconcile_in_progress`；barrier 不可用时失败关闭。显式 graph-only/L1-only 是不同降级路径，不能据此宣称默认写面绕过了 barrier。

## 4. C2.2 FactIndex 与只读冲突面

- `FactIndex` 是 capability 进程内的 fact/preference 派生索引，最多 250k entries；从 `beginConsistentRead` 分页构建，只有 `end()` 证明一致且 epoch 未变才安装。它非权威、不落盘、不写 L2。
- `PredicateCardinalityRegistry` 区分 functional/multi/unknown；未登记谓词按 multi/保守冲突语义处理，配置冲突失败关闭。`cardinality_unknown` 在相应多值/冲突读取分支披露，并不是每次 resolved、missing 或 exact-object 调用都必然出现。
- `/facts/resolve` 有 keys、字段、records、bytes 和 deadline 预算，结果按确定性顺序返回；`conflict` 不选 winner，`deferred` 不伪装成 missing，`forbidden` 不泄露域外候选。其 zero-write 限定为 resolver/FactRuntime 的数据面；HTTP 共有的 enabled、loopback、Host/Origin 与 token 鉴权前置仍存在。
- `ConflictProjection` 将 per-domain 冲突组接入 core/capability 读面与 sidecar recall，保留 sides/provenance/warnings；缺侧或索引未核验时整组保守处理。
- fact conflict job/marker 由受监督维护路径处理；`/facts/resolve` 自身只报告本地已有 marker 状态，不创建它们。

## 5. Sidecar 职责与本地数据

sidecar 提供 `/memory-runtime/v1` 的 ingest、recall/context、compact、checkpoint、self、traces 和模型配置等宿主面，负责：

- staging、候选抽取、上下文组装、detail 证据和本地模型编排；
- 以稳定幂等键把持久对象写入 capability；
- 本地 outbox 重试、rotation/re-intent 恢复和 recall trace；
- managed/attached/manual 生命周期及 `immersive → draining → dormant` 门禁。

staging、trace、cache、policy 和 outbox 都是本机数据。清理它们不会删除已提交图对象；删除图对象也不会反向证明所有 staging/outbox/宿主副本已经物理清除。

## 关联页面与核验来源

- [架构总览](Architecture-Overview) · [记忆读写路径](Memory-Read-Write-Path) · [Outbox 与恢复](Outbox-and-Recovery)
- `packages/mcp/src/memory-capability.mjs`、`packages/mcp/src/memory-runtime-token.mjs`
- `packages/mcp/src/fact-index.mjs`、`packages/mcp/src/fact-runtime.mjs`、`packages/mcp/src/fact-resolve.mjs`、`packages/mcp/src/predicate-cardinality.mjs`
- `src/storage/IdempotencyL2.ts`、`src/storage/IdempotencyIndex.ts`、`src/memory/conflict-projection.ts`
- `packages/memory-runtime/src/sidecar/config.ts`、`server.ts`、`discovery.ts`、`token.ts`、`lifecycle-gate.ts`
