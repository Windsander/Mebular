# 同步与去中心化网络
<!-- wiki-meta {"id":"Sync-and-P2P","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/sync/protocol.ts","src/sync/syncmgr/SyncManager.ts","src/sync/apply.ts","src/p2p/P2PNetwork.ts","src/exchange/cmf.ts","SEALING.md"],"related":["GraphStore-and-EventLog","Limitations-and-Security","Outbox-and-Recovery"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

Mebular 没有中心记忆库或通用远程 RPC。每台设备持有图与事件历史，SyncManager 在认证、移出和订阅裁剪后交换记忆事件；任务 DAG 也经同一数据面同步。

## 1. 同步帧序

一帧一条 JSON 消息，经安全通道传输；同一连接上的会话串行，避免帧交错。

```mermaid
sequenceDiagram
  participant A as 发起方
  participant B as 响应方
  A->>B: sync-hello（方向、订阅、namespaceClocks）
  B->>A: sync-hello（订阅、namespaceClocks）
  A->>B: sync-offer（events，满足条件时 snapshot）
  B->>A: sync-ack（appliedEventIds / snapshotApplied）
  B->>A: sync-offer（events）
  A->>B: sync-ack（appliedEventIds）
  A->>B: sync-done（finalVectorClock / 可选诊断）
  B->>A: sync-done（finalVectorClock / 可选诊断）
```

- `sync-nudge` 请求对端发起一轮会话；`sync-error` 报告协议、验签或远端错误。
- `subscribeAll` 在 wire 上显式区分“全部”和“零订阅”。本地空订阅配置的默认含义不能直接套到 wire 空数组。
- 可选状态指纹用于只读收敛诊断，不参与授权、水位或发送集合判定。
- 本地和远端写入都通过 permit 与 durable batch；事件、冲突投影和存储元数据原子提交。协议帧序本身不因此变成通用事务协议。

## 2. 供给裁剪与入站信任

```mermaid
flowchart LR
  Peer["认证对端"] --> Blocked{"对端已移出？"}
  Blocked -->|是| PolicyOnly["仅策略引导信息；不供用户数据"]
  Blocked -->|否| Local["本机订阅"]
  Local --> Remote["对端订阅"]
  Remote --> Candidates["候选 namespace 事件"]
  Candidates --> Held{"事件 ID 已持有？"}
  Held -->|是| Duplicate["duplicate / projection repair（可 ACK）"]
  Held -->|否| Trust["verifyEventTrust 验签"]
  Trust --> Revoked{"作者当前已移出？"}
  Revoked -->|是| Reject["新事件拒绝入库 / 不 ACK"]
  Revoked -->|否| Apply["applyRemoteEvent：exact event + 投影同批"]
  Trust -->|验签失败| Reject
  Apply --> Ack["ACK 已接受事件"]
  Duplicate --> Ack
```

供给是**信任边界 ∩ 本机订阅 ∩ 对端订阅**：

- 被移出对端不获得用户数据；`__policy__` 仍可放行以引导授权视图，但写入/生效只认可信签发者。
- 策略记录与 hello 声明冲突时以策略记录为准，不能用 hello 自称重新订阅来绕过已声明退订。
- 对**未持有**的入站新事件，先验证签名与设备信任，再检查当前移出集合；被移出作者的新事件不应用、不入库、不 ACK。当前实现对已持有重复事件走另一分支：跳过重新验签和移出检查，仍可能 ACK 并做 duplicate/projection repair。该重复分支与 `SEALING.md` 的绝对“不 ack”表述存在差异，已登记 [MAINTENANCE](MAINTENANCE)，不能省略。
- `device_revoke` 是作者级否定，不连坐后代。订阅自主不提供域级 ACL；`peerWhitelist` 只是本地连接/自动拨号准入过滤，不是域授权。详见[限制与安全](Limitations-and-Security)。

### 内部操作事件的有效 scope

ACK 推进、本机水位、候选域、供给过滤、缺失计算和快照时钟使用 `eventScopeNamespaces`：普通事件取自身 namespace；re-intent 取 `__internal__` 并要求显式 opt-in；delete op 取经过 `opPurgeFilters` 裁剪的 targets namespaces。多 scope 事件必须全部允许，不能命中一个域就整体放行。

这条统一并不覆盖所有触发/诊断链：`hasPendingForPeer`、`localKnownNamespaces` 和 `appliedNamespaces` 仍使用原始 `event.namespace`。因此不能宣称 push-on-write 全链路都已按有效 scope 归一。

## 3. 水位、ACK 与缺失判定

- 实际 offer 发送集合采用 **per-(peer, namespace, author)** 水位：同一 namespace 内，事件自身作者计数高于该对端水位才进入候选，再做供给裁剪。这样不会因其他未授权分区的时钟而永久跳过事件；`getPendingEvents` 的 ID 欠账不与之取并集。
- 对端 `sync-ack` 接受的事件和 `snapshotApplied:true` 是推进证据。hello 自报时钟用于诊断或向下修正，不能乐观抬高已确认水位。
- `syncStatePath` 持久化已确认事件 ID、peer 水位和本地快照时钟。写入经 coordinator 授权与 owner 校验，使用临时文件、文件/目录 fsync、rename 和 0600 权限；损坏或形状非法报 `STORAGE_READ_FAILED`，不静默清空。它仍是旁路簿记，不计入 `storageWriteEpoch`。
- `pendingById`（逐事件 ACK 视角）与 `missingByWatermark`（分区水位视角）是两种诊断口径，不能把一个为零当作另一个也为零。
- 重置 peer 水位可能带来冗余重发，但不应被描述成图数据回滚。

## 4. 应用与初始快照

`applyOffer` 的典型应用顺序为：

1. 同 ID 已存在：因内容寻址可免重复验签，但仍执行 projection/index repair；不是只调用 `appendRemote` 合并时钟。**此分支当前不会重新检查移出集合，并可能 ACK 已持有事件。**
2. 新 ID：先验证签名与作者信任，再检查移出集合；被移出作者的新事件直接跳过，不入库、不 ACK。
3. 在写锁内调用 `applyRemoteEvent`，按向量时钟、删除优先、有效时间和 LWW/tie-break 规则计算投影；exact event、投影和 meta 在同一个 durable batch 提交，不再分成独立 append/apply 两次持久化。
4. 新事件只 ACK 实际接受的项目；被隔离或验签失败的新事件不能 ACK。已持有重复事件的 ACK/repair 语义按第 1 项单独理解。

初始快照是 fast-start 路径：发起方在非 pull、`hello.namespaceClocks` 中**所有分区都没有作者计数**（空对象也算空）且裁剪后缺失规模达到阈值时，可发送物化 nodes/edges 与允许的 namespace clocks；任一已报非空分区都会阻止快照，即使它不在当前 allowlist。策略事件仍用于授权视图引导。构造端使用 `beginConsistentRead` 并复核结束 epoch，避免拼接新旧状态。

- 响应方回供路径只发事件，不发快照。
- 接收方对已认证对端的快照做保守 upsert，并先应用策略与移出过滤；它不逐事件重放完整历史，也不是完整冲突合并。当前实现使用确定性 snapshot operationId、分页 durable batch 和 progress/final marker 支持恢复。
- 发送方只有收到 `snapshotApplied:true` 才推进相应水位；后续仍走增量事件。物化批次与 sync-state 水位持久化是不同步骤，progress 的 watermark 当前为 null，不能画成“物化和水位同一原子批”。

## 5. 自动同步

- 认证握手后按设备 ID 确定性仲裁发起方，避免双发死锁。
- `push-on-write` 由本地已提交 `event-appended` 触发定向推送，带节流/合并；core 与 MCP 常驻的默认配置可以不同，以实际入口配置为准。
- anti-entropy 周期兜底，带退避和限频，用于推送/nudge 丢失后的补同步。
- 可选收敛健康度只观察会话、状态指纹和欠账，不裁决内容或授权。

## 6. 三类 pending 不要混淆

| 名称 | 证明什么 | 不证明什么 |
|---|---|---|
| SyncManager pending / 水位 | 对端尚未 ACK 或按水位仍缺失的事件 | 不是 sidecar 请求，也不是图事务状态 |
| sidecar outbox | 本机持久化的 capability 写请求与 lineage | 不是已同步事件，入队不等于 committed |
| 宿主 spool / buffer | 宿主待移交给 sidecar / Mebular 的副本；Hermes 可有持久 spool，OpenCode/DSH 主要是有界内存 buffer | 不是图写入或 capability 确认 |
| Fleet spool | fleet 本地任务传输及 `.processed` 消费副本 | 不是 Memory Runtime outbox；已消费不等于物理擦除 |

## 7. P2P、NAT 与 relay

`P2PNode` 组合发现、连接、认证握手、安全信道、NAT 和地址簿：

1. **发现与准入**：LAN/mDNS 由入口显式启用；未知发现对端不在地址簿或 allowlist 时不自动拨号。
2. **认证握手**：设备证书链锚定用户主密钥，`auth-hello → auth-reply → auth-final → auth-ok`（或 auth-error）证明私钥持有；认证后使用规范化的对端公钥哈希作为 peer ID。被移出设备仍可能握手，不能据此推断可供数据。
3. **安全信道**：`SecureChannelImpl` 使用签名绑定的临时 X25519、AES-256-GCM、epoch/counter 与密钥轮换；`getSessionKey()` 只返回指纹。当前 libp2p provider 接线为 TCP + Noise + yamux，帧上限 4 MiB。
4. **路径选择**：地址簿对 direct/lan/relay 候选及成败排序。生产 NAT 使用 AutoNAT + DCUtR，可选依赖缺失时打洞软降级；`NATTraversal` 是可注入抽象，不是独立 STUN/TURN 服务已经部署的证明。
5. **内建 relay**：`auto | on | off`，auto 只在具备对外可达证据时接受预约；只服务符合条件的已配对/授权对端并受预约策略限制。默认 `relayUnlimited=false` 且应用 circuit 默认限制，显式放开任意协议需同时评估流量/连接滥用风险。

relay 是守护内的纯传输角色，本身不写图、事件或授权状态；这不等于宿主守护没有图状态。relay 可达不等于对端可信或已订阅。

## 8. Exchange / CMF

CMF 是图模型的交换投影，不是第二权威。适配器把外部来源转换为 CMF，再以稳定 import 键写入图和事件；不支持的高版本报错，未知字段进入 extensions 保留，未知节点类型可降级并保留 originalType。

内置 `MemoryService.import` 注册表与 exchange 模块提供的其他适配器是不同组合入口；导入产生的事件仍参与正常同步。Exchange 的离线导入/导出与 SyncManager 的在线增量同步不能互相替代。

## 关联页面与核验来源

- [GraphStore 与 EventLog](GraphStore-and-EventLog) · [限制与安全](Limitations-and-Security) · [Outbox 与恢复](Outbox-and-Recovery)
- `src/sync/protocol.ts`、`src/sync/syncmgr/SyncManager.ts`、`src/sync/apply.ts`
- `src/sync/grantPolicy.ts`、`src/sync/namespacePolicy.ts`、`src/sync/convergence.ts`
- `src/p2p/P2PNetwork.ts`、`src/p2p/handshake/AuthenticationHandshake.ts`、`src/p2p/connection/EndpointBook.ts`、`src/p2p/relay/RelayRole.ts`
- `src/p2p/secure/SecureChannelImpl.ts`、`src/p2p/transport/Libp2pProvider.ts`、`src/p2p/nat/NATTraversal.ts`
- `src/storage/IdempotencyIndex.ts`
- `src/exchange/cmf.ts`、`src/exchange/adapter.ts`、`src/exchange/builtin-adapters.ts`
- `integrations/hermes/mebular-memory/__init__.py`、`packages/fleet/src/transport/spool.ts`
- `SEALING.md`、`docs/limitations/LIMITATIONS_CN.md`
