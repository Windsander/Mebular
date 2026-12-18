# 限制与安全
<!-- wiki-meta {"id":"Limitations-and-Security","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["docs/limitations/LIMITATIONS_CN.md","SEALING.md","SECURITY.md","src/sync/grantPolicy.ts","src/mebular.ts","packages/memory-runtime/src/sidecar/internal-objects.ts","docs/design/0.3.2-stability-contract_CN.md"],"related":["Principles-and-Invariants","Sync-and-P2P","Storage-and-Recovery"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页汇总架构读者最容易误判的安全边界。漏洞报告流程、支持范围与协调披露以仓库 `SECURITY.md` 为唯一入口；订阅与信任封板语义以 `SEALING.md` 为准。

## 1. 信任、订阅与身份

```mermaid
flowchart TB
  Device["设备证书链"] --> Handshake["认证握手"]
  Handshake --> Revoked{"已被移出？"}
  Revoked -->|是| Isolate["不供用户数据；新事件隔离"]
  Revoked -->|否| Supply["信任 ∩ 本机订阅 ∩ 对端订阅"]
  Supply --> Sync["同步记忆事件"]
  Agent["agentId / actor.type"] -.逻辑断言，非认证.-> Capability["Capability 域与权限检查"]
```

- **没有域级 ACL**：信任边界内、未被移出的设备可自行订阅任意记忆域。订阅不是“A 能读 X、B 不能读 X”的授权系统。
- **移出不连坐**：`device_revoke` 只否定指定设备作者，不自动使其邀请的后代失效。被移出设备仍可能完成握手，但不获得用户数据供给；其**未持有的新事件**会被隔离，不入库、不 ACK。当前 `applyOffer` 对已持有重复事件跳过移出复查，仍可能 ACK 并做 projection repair；这与 `SEALING.md` 的绝对“不 ack”表述存在实现/规范差异，已登记 [MAINTENANCE](MAINTENANCE)。
- **恢复是信任重置**：`device_restore` 后，恢复点之前的订阅、移出、档位、批准等策略记录不复活；设备需要重新订阅。
- **安全档不是域保密机制**：high 档会签只覆盖设备首次加入；之后的订阅仍自主。动态码是本地人到场门槛，不是第二密码学因子。
- **逻辑 Agent 身份不是认证**：`agentId`、`actor.type` 和任务参与关系用于分区/过滤，不构成多用户账号或密码学隔离。

## 2. 删除、保留与副本

| 场景 | 当前语义 | 不能推出的结论 |
|---|---|---|
| 普通记忆删除 | 写 `deletedAt` / `validTo` 和删除事件，墓碑参与同步 | 不是历史内容或所有副本的物理擦除 |
| 离线对端 | 重连后按事件/快照规则收敛 | 删除发生时不能保证对端立即擦除 |
| outbox / 宿主 spool | 可保留待重试请求及宿主自有副本，按各自生命周期清理 | 图墓碑不自动证明这些副本已清空 |
| 历史事件与快照 | 事件历史保留；快照可保留物化内容 | 不能把当前查询不可见当作内容不存在 |
| namespace handoff/purge | 显式本机维护可物理清理指定 namespace 数据与水位，保留 `__policy__` | 不是普通删除，也不是全网“删除域”或墓碑广播 |

L2 与 capability barrier 的设计用途不包含记忆正文，但这不会清除图、事件、outbox 或宿主副本。静态存储加密需要正确配置 `StorageCipher`；它不是默认对所有额外副本的擦除或密钥轮换承诺。

## 3. 可用性与一致性边界

- **greenfield**：没有混版兼容层；所有设备必须运行同版本、同一协议语义。未知事件类型可留日志但不物化，不等于完整向前/向后兼容。
- **根密钥轮换/换锚未实现**：主密钥丢失或被盗没有产品内恢复路径，需按公开安全文档备份和处置。
- **本地 committed ≠ 远端同步**：ACK、水位和同步状态是另一组证据；`/healthz` 成功也不证明业务初始化或同步完成。
- **初始快照是 fast-start 取舍**：它转移物化实体而非完整事件历史，保守 upsert 不是完整冲突合并；后续仍依赖增量事件。
- **派生索引会过期或降级**：FactIndex、内容哈希索引、向量索引和 recall cache 都不是权威；无法验证新鲜度时必须 deferred/降级，不能编造确定结论。
- **Checkpoint revision/lease 不是分布式锁**：它们提供乐观并发与协作窗口，不证明旧宿主已停止，也不构成跨设备强一致性或 Agent 认证。
- **单批原子不等于无限批次**：durable batch 有 500 ops / 1 MiB 上限；长任务分页提交，不应被描述成跨所有页的一次事务。

## 4. Token 与网络面

- capability API 要求 loopback、Host/Origin 约束和 capability token；sidecar host API 除健康检查外要求 host token。token 文件权限与发现文件最小化是本地边界，不是多用户身份系统。
- discovery 只引用 token 文件，不应包含 token 本身；进程存在但 discovery 陈旧不能视为 ready。
- relay 是守护内的纯传输角色，本身不落图或授权状态；NAT/relay 可用性不改变事件验签、移出和订阅裁剪。默认 circuit 限制可能拒绝同步流，显式 `relayUnlimited=true` 还会增加流量/连接滥用面。
- 远程模型、宿主日志和外部 provider 可能形成额外副本，其保留与擦除不由 Mebular 图墓碑统一保证。

## 5. 安全报告

不要通过公开 issue 或 Wiki 提交漏洞细节、真实凭据或用户数据。请按仓库 `SECURITY.md` 使用 GitHub Private Vulnerability Reporting，并提供可复现但已脱敏的信息。

## 关联页面与核验来源

- [准则与不变量](Principles-and-Invariants) · [同步与去中心化网络](Sync-and-P2P) · [Outbox 与恢复](Outbox-and-Recovery)
- `docs/limitations/LIMITATIONS_CN.md`
- `docs/design/0.3.2-stability-contract_CN.md`（Checkpoint revision/lease 边界）
- `SEALING.md`
- `SECURITY.md`
- `src/sync/grantPolicy.ts`、`src/sync/syncmgr/SyncManager.ts`、`src/mebular.ts`
- `packages/mcp/src/memory-capability.mjs`、`packages/memory-runtime/src/sidecar/discovery.ts`、`packages/memory-runtime/src/sidecar/internal-objects.ts`
