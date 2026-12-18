# 准则与不变量
<!-- wiki-meta {"id":"Principles-and-Invariants","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["docs/architecture/ARCHITECT.md","SEALING.md","src/storage/StorageAdapter.ts","src/storage/WritePermit.ts","src/core/GraphStore.ts","packages/mcp/src/reconcile-coordinator.mjs"],"related":["Agent-Entry","Architecture-Overview","Limitations-and-Security"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页只收 Mebular 特有的架构红线和推理规则。通用贡献、安全报告和封板规则分别见仓库 `CONTRIBUTING.md`、`SECURITY.md`、`SEALING.md`，这里不建立第二套流程。

## 1. 权威与职责边界

```mermaid
flowchart TB
  Entry["MCP / Console / CLI / 宿主"] --> Daemon["MCP daemon"]
  Sidecar["Memory Runtime sidecar"] -->|capability API| Daemon
  Worker["reconcile worker"] -->|私有 IPC| Daemon
  Daemon --> Permit["WritePermit / WriteSession"]
  Permit --> Batch["commitDurableBatch"]
  Batch --> Event["签名事件"]
  Batch --> Graph["图物化投影"]
  Sidecar --> Outbox["本机 outbox"]
  Daemon --> Sync["同步到其他设备"]
```

- **同一 home 只有一个活跃守护**：身份、信任、网络、图写入和同步由守护统一持有。
- **sidecar 不是第二内核**：它处理采集、召回、模型和本地重试，不 import core 业务实现，不打开 `GraphStore`、`EventLog` 或权威存储。
- **reconcile worker 不直接访问权威存储**：它编排 outbox/reconcile；查询、屏障和条件提交通过 daemon 私有 IPC 完成。
- **每类数据只在自己的权威域内作结论**：事件日志证明已提交历史，图表示当前物化状态，outbox 证明本机待重试意图；缓存、宿主 spool 和同步水位不能替代这些证据。

## 2. 写入与原子性

1. 生产写路径必须携带显式 `WritePermit`，由同一 `StorageWriteCoordinator` 验证；缺失、伪造、撤销或失锁的 permit 必须失败关闭，不能依赖隐式异步上下文授权。
2. `GraphStore` 的一个逻辑 mutation batch 在同一 `commitDurableBatch` 中提交事件、图投影和存储元数据；事件时钟成为实体时钟。不能再描述成“先独立写事件、再独立写投影”。
3. 单 durable batch 上限为 **500 ops / 1 MiB**；超限拒绝提交，不能在请求内静默拆成多个看似原子的批次。快照等长任务可显式分页并记录 durable progress；import 不能默认继承同一保证，更不能把整个长任务误称为单事务。
4. 一条逻辑记忆仍可对应多条事件；“事件与投影同批原子”不等于“一条记忆只有一条事件”。
5. 本地 committed 不等于远端已同步；`queued`、HTTP 202、进程健康和缓存命中也都不是 committed 证明。

## 3. 事件、删除与冲突

- 事件使用规范化内容寻址和 Ed25519 签名；节点本身不逐条签名，真实性由事件承载。
- 普通记忆删除写入墓碑并参与同步；它**不是**历史事件、离线对端、outbox 或宿主副本的物理擦除。显式 namespace handoff/purge 是另一类本机维护操作，不与普通删除混用。
- 新到且尚未持有的远端事件先经信任验证与移出检查，再按向量时钟和确定性冲突规则应用；已持有重复事件按当前实现的 duplicate/repair 分支单独判断。传输层的 LWW/删除优先与 C2.2 的语义事实冲突投影是两层问题，不得混为一谈。
- 自动 reconcile/re-intent 只处理 outbox、op record 与本地维护元数据；它不会自动退休、替代或删除记忆事实。语义冲突保留可见 sides/provenance/warnings，不能静默任选一个 winner。
- `/facts/resolve`、FactIndex 和 ConflictProjection 的读取契约是只读；不能为了“修复”读取结果而写图、事件、outbox、L2 或 conflict marker。

## 4. 安全与隐私红线

- `agentId`、`actor.type`、任务参与关系是逻辑断言，不是密码学身份、多用户账号或 namespace ACL。
- 订阅自主不提供域级保密；设备移出、恢复和安全档的准确语义以 [限制与安全](Limitations-and-Security) 及 `SEALING.md` 为准。
- L2 幂等缓存和 capability barrier 都是本机数据，不参与同步；二者都不是图存储，也不能保存记忆正文。L2 可丢，barrier 独立于 L2 生命周期。
- 文档和诊断不得写入真实 token、私钥、用户正文、本机绝对路径或非公开地址。技术文件名可以出现，真实值不可以。

## 5. 状态与证据纪律

| 标记 | 可作出的结论 | 必要证据 |
|---|---|---|
| main | 指定基线源码中已实现 | `origin/main` 的源码路径与符号 |
| 设计 | 契约方向，不代表现源码行为 | 设计元信息与摘要，且明确状态 |
| 计划 | 后续工作，不得当作现有能力 | 公开路线图或明确的待办边界 |
| 指南 | 维护/阅读流程，不是产品功能 | 本 Wiki 页面清单与维护规则 |

冲突时按**当前 main 源码 → 当前公开规范文档 → 历史设计与报告**核验；发现文档滞后要登记，不得静默选择更好读的一种说法。Wiki 编辑只证明源码/文档核验，不把测试文件存在写成测试已运行或通过。

## 关联页面与核验来源

- [Agent 入口](Agent-Entry) · [架构总览](Architecture-Overview) · [记忆读写路径](Memory-Read-Write-Path) · [限制与安全](Limitations-and-Security)
- `docs/architecture/ARCHITECT.md`、`SEALING.md`、`docs/limitations/LIMITATIONS_CN.md`
- `src/storage/StorageAdapter.ts`、`src/storage/WritePermit.ts`、`src/core/GraphStore.ts`、`src/eventlog/EventLog.ts`
- `packages/mcp/src/reconcile-coordinator.mjs`、`packages/mcp/src/fact-resolve.mjs`
