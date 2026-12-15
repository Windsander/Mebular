# 同步与去中心化网络

> 状态基线：`origin/main@44ead0ae`。本页均为 **【main】已实现** 的同步/网络/交换结构；
> AB / Phase 0.5 / C2 对同步的增量在末尾标注。

## 1. 设计边界

- **本地优先 / 无中心 DB**：没有中心协调者或中心记忆库；每台设备持有一份图 + 事件日志。
- **远程面只有记忆通道**：跨设备通信统一走同步数据面，不提供通用远程 RPC；任务也是共享记忆里的 DAG，
  通过记忆事件同步。
- **供给 = 信任边界 ∩ 本机订阅 ∩ 对端订阅**：订阅是“阅读权 + 及时同步义务”，**不是域级 ACL**；
  信任边界内已准入设备可自行订阅任意域（结构性缓解是移出与 high 档首次订阅会签）。
- **greenfield**：无混版兼容层，所有设备同版本；未知事件类型只入日志不物化（前向兼容诊断信号）。
- **信任与安全边界**见 `docs/limitations/LIMITATIONS_CN.md`：`device_revoke` 是作者级否定、不连坐后代；
  `device_restore` 是信任重置，恢复前策略记录不复活；根密钥轮换/换锚未实现；逻辑 `agentId` 不是认证。

来源：`docs/architecture/ARCHITECT.md`、`docs/limitations/LIMITATIONS_CN.md`。

## 2. SyncManager 同步会话

### 2.1 线协议帧序（`src/sync/protocol.ts`）

一帧一条 JSON 消息，经 `SecureChannel` 传输；方向对称、避免死锁：

```mermaid
sequenceDiagram
  participant A as 发起方
  participant B as 响应方
  A->>B: sync-hello { direction?, subscribeAll, namespaces, namespaceClocks }
  B->>A: sync-hello { subscribeAll, namespaces, namespaceClocks }
  A->>B: sync-offer { events, snapshot? }
  B->>A: sync-ack { appliedEventIds, snapshotApplied? }
  B->>A: sync-offer { events }
  A->>B: sync-ack { appliedEventIds }
  A->>B: sync-done { finalVectorClock, stateFingerprints? }
  B->>A: sync-done { finalVectorClock, stateFingerprints? }
```

- 另有 `sync-nudge`（无业务载荷，请对端现在发起一次会话；常用于响应方通知发起方）与 `sync-error`
  （协议违例/验签失败/远端错误时中止会话）。
- `subscribeAll: true` 表示参与全部分区（忽略 `namespaces`）；`subscribeAll: false` + `namespaces: []`
  表示不订阅任何分区。**本地空订阅 `[]` = 参与全部**；wire 上用 `subscribeAll` 显式区分“全部”与“零”，
  不能把空数组误当“无订阅”。
- `stateFingerprints`（图/策略状态哈希）是只读收敛诊断字段，可选、旧端忽略；**不参与授权/水位/发送集合判定**。
- 会话在同一连接上串行（enqueue 队列），避免帧交错；单次失败不终止常驻响应循环（连接断开除外）。

### 2.2 供给裁剪与移出

`resolveOutgoingAllowList` / `filterEventsForAllow`：

- 先看对端是否在移出集合（`blocked`），被移出则不给任何用户数据（`__policy__` 仍放行）。
- 候选分区分两类：本机订阅（空 = 全部候选：本地已知域 ∪ 对端声明域）或显式清单；
  逐域判断对端是否订阅（有策略记录时记录权威，无记录回退 hello 声明；策略记录声明退订但 hello 自称订阅
  会被显式拒绝并发出 `sync-subscription-rejected` 诊断）。
- 策略命名空间 `__policy__` 始终放行（授权/吊销记录是签发者签名的元数据，不是用户数据；让已认证设备能
  bootstrap 授权视图，但写入/生效只认签发者）。
- **入站移出隔离**：`applyOffer` 先验签，再按当前移出集合隔离被移出作者署名的事件——不应用、不入库、不 ack。
  吊销是作者级，不连带其邀请的后代或链中其他设备。

### 2.3 水位、ACK 与缺失判定

- **per-(peer, namespace, author) 分区水位**：缺失判定只在同一分区内比较
  `event.vectorClock[author] > watermark(peer, ns)[author]`；不用对端累积全局时钟，避免未授权分区被跳过
  后在扩权时误判“已同步”而永久漏发。
- **推进只靠证据**：`peerWatermarks` 只由对端 `sync-ack` 确认的事件 / 对端确认 `snapshotApplied` 的快照水位
  推进；对端 hello 自报只用于诊断 `reportedAhead` 或触发**向下修正**，绝不抬高本机已确认水位。
- **本机分区水位** = 本地事件按分区推导的作者自身计数 ∪ 快照推进的 `localSnapshotClocks`；显式重置分区会以
  空时钟上报触发对端向下修正并从 0 重发。
- **同步状态持久化**（`syncStatePath`，缺省由 storage 路径派生，v2 JSON）：
  - `peers[peerId] = string[]`（已确认事件 ID，排序确定）；
  - `peerWatermarks[peerId]`（per-(peer, ns) 水位）；
  - `localSnapshotClocks`；
  - 原子写 `tmp + rename`；读取时缺 `peers`/形状非法/JSON 损坏抛 `STORAGE_READ_FAILED`，不静默重置。

### 2.4 应用管线与快照

- **事件应用**（`applyOffer`）：已持有同 ID → `appendRemote` 仅合时钟并入 ack（幂等重复）；否则先
  `verifyEventTrust`（直连对端用对端公钥；中继/多跳要求事件带 `authorCertificate` 且证书链到用户主密钥）
  → 移出作者隔离 → `appendRemote` 入日志 → `applyRemoteEvent` 冲突感知物化（规则见
  [GraphStore 与 EventLog](GraphStore-and-EventLog)）。
- **初始快照**（`snapshotThreshold`）：
  - **发起方**在非 `pull` 且仅当对端自报分区水位**全部为空**、裁剪后缺失事件数达到阈值时，改发物化快照
    （nodes/edges + 仅允许分区的 `namespaceClocks` + `namespaces`）；策略事件仍随会话发出以 bootstrap 授权视图。
    响应方回供路径只发事件，不发快照。
  - 接收方是已认证对端时直接采纳物化实体（不逐事件验签）；先应用随行策略事件刷新吊销视图，再按
    移出集合过滤实体；采用保守 upsert（本地缺失或快照时钟严格更新才写，并发保留本地版本）；**不是完整冲突合并**。
  - 发送方只在收到 `snapshotApplied: true` 后才按快照分区水位推进对端水位，禁止乐观推进。
  - 快照不转移事件历史；初始同步后后续仍走增量事件。`applySnapshot` 物化写入后重新持久化 sync state。

### 2.5 自动同步机制

- **角色仲裁**：握手 `authenticated` 后，设备 ID 字典序小者发起会话、大者响应，避免双发死锁。
- **push-on-write**：core 默认关闭、MCP 常驻配置默认开启（`sync.pushOnWrite`）；本地 `event-appended`
  （仅本地 append 触发）触发定向推送，带节流/合并；响应方可通过 `sync-nudge` 请求对端发起会话。
- **anti-entropy**：周期兜底，core 默认关闭、MCP 常驻配置默认开启（`sync.antiEntropy.enabled`）；带退避与限频，
  可在推送/nudge 丢失时补同步。
- **收敛健康度**（`src/sync/convergence.ts`，可选启用）：观察会话/指纹/写入，比较共同授权域的状态指纹，
  提供只读诊断与告警；不参与授权、水位或内容裁决。`SyncManager.getBacklogDiagnostics` 对比
  `pendingById`（逐事件 ACK 视角）与 `missingByWatermark`（分区分水位视角），用于发现“有 ID 欠账、
  无水位欠账”的记账矛盾。

## 3. 三类“队列/待同步”不要混淆

| 名称 | 位置/形态 | 含义 | 是否权威 |
|---|---|---|---|
| **SyncManager pending / 水位** | 内存 + `syncStatePath` JSON | `getPendingEvents`/`pendingCount` 按 per-peer ACK 集合计算“本地有、对端未 ACK 的事件”；实际缺失集另按 per-(peer, namespace, author) 水位计算；二者共同用于断点续传/诊断 | 同步簿记，不是图事务；丢失/重置最多导致重发 |
| **sidecar outbox** | `<home>/memory-runtime/outbox/`（详见 [Capability 页](Capability-Outbox-Sidecar)） | 本地持久化的 **capability 写请求**重试队列（带稳定幂等键/lineage），不是图事件日志 | 本地过程协议，不是第二记忆权威 |
| **宿主 spool / buffer** | Hermes `$HERMES_HOME/mebular-memory/queue.jsonl`；OpenCode/DSH 进程内缓冲 | 宿主自身的 pending 操作；Hermes 持久有界，OpenCode/DSH 多为易失 | 不是已提交 Mebular 记忆；移交 sidecar/队列只表示 pending/queued |

## 4. P2P 网络层与内建 Relay

`P2PNode`（`src/p2p/P2PNetwork.ts`）串联五类组件：

1. **设备发现**（`DeviceDiscovery`，mDNS/bonjour）：库默认 `useDefaultBonjourFactory=false`（不产生多播副作用），
   app/MCP 显式启用；LAN 发现 `enabled=true`、`autoDial=true` 为默认策略，但发现到的未知对端若既不在地址簿
   也不在 `peerAllowlist`（如 `sync.peerWhitelist`）只忽略、绝不自动拨号。
2. **连接管理**（`ConnectionManager`）/ **传输**：抽象 `ConnectionProvider`（`InMemoryHub` 用于测试；
   真实网络由可选 `Libp2pProvider` 接入，配置 `network.libp2p` 时装配）。
3. **认证握手**（`AuthenticationHandshake`）：证书链 + challenge-response。
   - 设备证书由用户主密钥直签或由委派设备签发（`issuer` 委派证书，`MAX_CERT_CHAIN_HOPS = 4`）；
   - `auth-hello` 带证书/nonce，`auth-reply` 签名并回 nonce，`auth-final` 完成双向证明；
   - 认证成功后 peerId 规范化为 `sha256hex(对端证书公钥)`，保证两侧路由键一致；
   - 证书只证明设备属于用户，nonce 签名证明持有私钥，二者缺一不可。
4. **加密信道**（`SecureChannelImpl`）：同步帧经安全通道传输；libp2p 层可用 Noise/TLS 等传输加密。
5. **NAT 穿透**（`NATTraversal`，`src/p2p/nat/NATTraversal.ts`）：按“直接连接 → 打洞 → 中继”优先级；
   STUN 类探测与打洞信令是注入接口（测试/本地用内存实现，真实部署接入 STUN/TURN/信令）。

**地址簿**（`EndpointBook`）：每对端多地址 + 分类（`direct > lan > relay`）+ 来源（config/paired/learned）+
成败统计；`PathState` 记录当前路径；`__relay-seeds__` 保留键不是 peer；store 默认内存、app 可注入文件实现
（文档约定 `<home>/net/peers.json` 0600），network 关闭时全部 no-op、不 load/persist。

**内建 relay 角色**（`src/p2p/relay/RelayRole.ts`、`connection/RelayPolicy.ts`）：

- 不再有 `mebular relay` 命令；守护内建 relay 角色，模式 `auto | on | off`（缺省 `auto`）。
- `auto` 仅当检测到**对外可达监听地址**（非回环、非私网）或观察到**入站直连证据**（非 circuit）时提供中转，
  否则静默不提供；不设外部/公共种子 relay（默认空）。
- 只对本机已配对/已授权（地址簿 paired/config）的对端提供中转；`RelayPolicy` 支持允许/拒绝名单、
  预约上限（默认 128，0=不限）、预约 TTL、禁止出站 circuit 等；白名单为空时是受上限约束的开放模式，
  但内建动态角色在不可达时仍拒绝预约。
- relay 角色是纯传输角色：**不落任何记忆/授权状态，无图事件、无策略写入**；角色变化可通过回调用于地址广播。

## 5. Exchange / CMF：离开 Mebular 的交换投影

- **CMF v1**（`src/exchange/cmf.ts`）是 Canonical Memory Format，是**图模型的交换投影，不是第二权威**；
  图是唯一权威模型。版本协商：不支持的高版本诚实抛 `CMF_VERSION_UNSUPPORTED`；未知字段收入 `extensions`
  保留袋并原样写回；未知节点类型降级 `other` 并记 `originalType`，再导出还原。
- **适配器框架**（`src/exchange/adapter.ts`）：`MemoryAdapter` 负责“异构源 → CMF 投影”，框架统一做
  幂等去重键 + `importCmfToMemory` 落图。去重键形如 `import:<adapter>:<sha256(adapter + origin + 节点指纹)>`
  作为节点 label 随图同步；读取侧兼容旧 `import:<sha256>` 格式（双读不迁移）。
- **适配器**：内置注册表 `createBuiltinAdapterRegistry()` 只注册 `kv-json`、`markdown-doc`（`MemoryService.import`
  使用这一注册表）；exchange 模块另提供 `ObsidianVaultAdapter`、`LogJournalAdapter`、`JsonMemoAdapter`、
  `HermesAdapter` 等（可经 `AdapterRegistry` 组合）。Hermes 还有独立的既有导入器
  `src/hermes/import/HermesImporter.ts`（直接经 `MemoryStore` 写入，复用同一 `import:<source>:<digest>` 幂等键与
  旧格式双读），与 `HermesAdapter` 的 CMF 投影分工不同；两者都不建立第二存储。
- Exchange（离线/异构导入导出）与同步（事件增量）是两条独立通道；导入产生的事件仍进入图/事件日志并参与同步。

## 6. AB / 设计 / C2 对同步的增量（未进入 main）

- **【AB】** `feat/0.4-ab-idempotency-core` 调整写面与 SyncManager 的 durable batch/读契约接线（可见 diff 涉及
  `SyncManager`、`Exchange`、`HermesImporter`、`JsonFileStorage` 等），具体行为以合并后的 main 为准；
  未改变同步线协议事件类型枚举的公开契约。
- **【设计·未实现】** `persistSyncState` 仍是旁路文件、不参与 `storageWriteEpoch` 与 durable progress 原子性；
  applySnapshot/import 的分批 progress 与 watermark 存入 storage meta（稳定 operationId、final-only 完成态、
  崩溃续跑不重复/不跳过）；`internal_object_op` 为可同步事件但默认排除 `__internal__`（显式 opt-in 才同步
  reintent，purge `__internal__` 403 零写）；跨域/部分订阅的时钟与 purge filter 使用统一 `eventScopeNamespaces`
  口径；快照/applyOffer/push-on-write 均用同一有效 scope 计算。
- **【计划】** C2.2 冲突 job/marker 是本地元数据、不同步；`/facts/resolve` 只读，不增加同步协议。

## 7. 核验来源

`src/sync/protocol.ts`、`src/sync/syncmgr/SyncManager.ts`、`src/sync/apply.ts`、`src/sync/convergence.ts`、
`src/sync/grantPolicy.ts`、`src/sync/namespacePolicy.ts`、`src/p2p/{P2PNetwork,connection/EndpointBook,connection/RelayPolicy,relay/RelayRole,nat/NATTraversal,handshake/AuthenticationHandshake}.ts`、
`src/exchange/{cmf,adapter,builtin-adapters}.ts`、`src/mebular.ts`、`docs/architecture/ARCHITECT.md`、
`docs/limitations/LIMITATIONS_CN.md`、`docs/quality/0.4.0-memory-baseline/`（W0 调用图/不变量）。
