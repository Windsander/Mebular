# Outbox 与恢复
<!-- wiki-meta {"id":"Outbox-and-Recovery","audience":["human","agent"],"status":"main","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["packages/memory-runtime/src/sidecar/outbox/types.ts","packages/memory-runtime/src/sidecar/outbox/reintent.ts","packages/memory-runtime/src/sidecar/outbox/reconcile-hold.ts","packages/memory-runtime/src/sidecar/outbox/readers.ts","packages/memory-runtime/src/sidecar/outbox-replayer.ts","packages/mcp/src/reconcile-coordinator.mjs","packages/mcp/src/reconcile-barrier.mjs"],"related":["Capability-API-and-Sidecar","Storage-and-Recovery","Status-and-Roadmap"]} -->
> 状态：main 现状 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

outbox 是 sidecar 本机持久化的 capability 写请求协议。它权威描述“本机还要重试什么”，不是第二记忆库，也不参与 P2P 同步。C1/C1.1 与 C2.1 均已合入 main，因此本页同时覆盖 lineage/reader 恢复和自动 reconcile/re-intent。

## 1. 状态词汇与提交证据

| 状态/属性 | 含义 | 不能推出 |
|---|---|---|
| accepted | 请求通过认证、模式和 schema 准入 | 已排队或已提交 |
| pending | 仍有抽取、候选、capability 或对账工作未完成 | 已提交或必然最终成功 |
| queued | 请求以稳定幂等键持久化到 outbox（或明确披露的宿主 spool） | 图写入或远端同步 |
| committed | capability 确认必需写入已进入本地图/事件 | 对端已 ACK 或当前对象永不被删 |
| failed / dead | 本次尝试失败 / 持久化操作进入有界终态 | 无限重试或自动证明未提交 |
| degraded | 缓存、回退或部分能力等健康属性 | 独立的提交状态 |
| ambiguous / possibleCommit | 超时等使结果未知，可能已提交 | 可以换新 key 再写或可以直接宣告失败 |

HTTP 202 只表示 pending/queued；HTTP 200 只表示传输成功。结果未知时沿用同一幂等键，通过 graph marker、opRecord、一致读和 capability 证据对账。

## 2. Lineage、rotation 与 reader barrier

活动项、replaced、dead、pending replacement、revive intent 和 reconcile 记录位于 `<home>/memory-runtime/outbox/` 的各自子目录。核心规则包括：

- 同 ID 复入队比较完整 enqueue definition（ID/requestId/endpoint/method/body）；同定义返回 duplicate，不同定义返回 `outbox_conflict`。
- 只有缺省/`active` 状态可执行；`replaced`、`dead`、`pending` 以及带执行 fence 的项不能被普通 reader 重放。
- `parentId`、`replacedBy`、`lineageRootId` 和 generation 形成亲属闭包；恢复要归一化 lineage 并保证单一可执行 leaf。
- C1 rotation 的 generation 上限为 5；C2.1 re-intent 是另一语义，创建 `generation:0` 的新 root，而不是 generation 6。
- reader 心跳默认每 15 秒更新、lease 为 60 秒；rotation/quiesce 需要可执行/非只读 reader 停止或失去资格，并取得 maintenance/mutation 互斥证据；绑定当前有效 arm 的只读 C1 external reader 及其对应锁可放行。
- mutation、lineage、reclaim 和 reader registry 各有协调作用；liveness 依据 PID + processStartTime，存活持有者不能仅因 lease 到期被抢占。

## 3. C2.1 re-intent 状态机

```mermaid
stateDiagram-v2
  state "old-retired" as old_retired
  state "ab-committed" as ab_committed
  state "new-active" as new_active
  state "authority_committed（done/summary）" as authority_committed
  state "completed（done/summary）" as completed
  [*] --> prepared: 证据允许派生新操作
  prepared --> authority_committed: 旧 key 已 committed（不发布新 root）
  prepared --> old_retired: 旧 key 未 committed，退休旧 lineage
  old_retired --> authority_committed: S2 发现旧 key 已 committed（不发布新 root）
  old_retired --> ab_committed: internal_object_op reintent 提交
  ab_committed --> new_active: S3 发布新 root generation 0
  new_active --> completed: S4 写 completed done 并清理
  prepared --> rolled_back: 仅 ordinary initial / 无最终 hold 的启动回滚
  prepared --> conflict_terminal: 非可恢复证据的终态冲突
  authority_committed --> [*]
  completed --> [*]
  rolled_back --> [*]
  conflict_terminal --> [*]
```

`authority_committed` 是发现**旧 key 已 committed** 时的替代终态：done/summary 的 `outcome` 与 `status` 均为 `authority_committed`，不发布新的 active root；它可从 `prepared` 或 `old-retired` 进入。`new-active` 是 S3 新 root 发布成功后的状态，随后 S4 写出 `outcome/status = completed` 的 done、执行 protected/raw 清理并结束，**不会再转为 `authority_committed`**。两条路径的 job 都可最终记为 `outcome: completed`，但 done/summary 的语义不同。

图中 `old-retired`、`ab-committed`、`new-active` 使用 raw intent 的源码状态字面值；`completed` 是 S4 done outcome，`authority_committed` 是旧 key 已提交时的替代 done/终态语义。`old-retired` 和 `ab-committed` 属于可恢复证据，不能被画成 `rolled_back` 或 `conflict_terminal`；启动回滚只处理 `prepared`、无 `settlementHold` 且处于 initial S0 的 ordinary intent。

图中的 `ab-committed` 指 `internal_object_op(reintent)` 的 durable 提交，不是自动修改记忆事实。新操作通过 `supersedes` 指向旧 lineage；旧项被 fence/退休，新项成为独立 root。原始 intent 可能携带重放所需请求体；终态摘要则只保留脱敏 IDs、hashes、enums 和时间等，摘要/审计持久化后按实现删除 raw intent。

## 4. 自动维护与恢复时序

```mermaid
sequenceDiagram
  participant S as ReconcileSupervisor
  participant W as reconcile worker
  participant D as daemon / capability
  participant O as outbox / reconcile files
  participant B as durable barrier + storage
  S->>W: fork + 私有 token/proofKey + watchdog
  W->>W: 获取 maintenance lease / gate / fence
  W->>D: 经私有 IPC 预检与 quiesce sidecar
  W->>O: 扫描 ambiguous / hold / dead / intent / fact conflict
  W->>D: 请求权威回读或维护提交
  D->>B: 一致读、barrier、fenced durable commit
  B-->>D: committed / not_committed / conflict 证据
  D-->>W: 授权证据与 proof
  W->>O: settle、re-intent、terminal marker 或可重试 blocked
  W->>D: 释放 gate，按状态恢复 sidecar
```

关键边界：

- worker 不打开 `StorageAdapter`，不读写 L2/FactIndex/marker/opIndex；这些能力由 daemon 主进程通过私有 IPC 提供。只有存在 outbox/reconcile 工作或 barrier 修复需要时才 quiesce sidecar，空 tick 不为此周期性停止它。
- durable capability barrier 独立于 L2，存维护屏障和 proof 元数据，不含记忆正文；有效屏障只能由授权证据释放，不能因普通 tick 到期自动消失。
- C2.1/C2.2 不自动退休、替代或删除记忆事实。无法安全处理时保留 `conflict_terminal`、fact conflict marker 和可见 warnings，由正常显式写 API 消解。
- `reconcile.enabled` 不是本基线配置契约；supervisor 由 daemon 在 manageMemoryRuntime 且 `memoryRuntime.enabled=true` 时启动。不能把模块存在扩展成轻量模式也运行 worker。

## 5. Sidecar `recoveryBlocked`

sidecar 启动先执行 outbox init/recovery，再注册 reader 和激活 replayer。若 rotation/lineage 锁冲突、维护活动或恢复不能安全完成：

1. 设置 `recoveryBlocked`，以 mcp + dormant + degraded 等保守状态暴露；
2. 保留 status/discovery 所需的受控可读面，但不注册 reader、不取 replay lease、不发 capability 重放、不执行 outbox 写；
3. 后台恢复需要重新完成 capability 探测、blocked recovery、drain、reader 准备和 ready 原子切换；
4. 恢复成功前，清理也要保护仍被 replay/reconcile 引用的 staging、dead 和 intent 证据。

这与主存储 `runStartupRecovery` 是两套恢复域：一个处理本机请求协议，另一个处理图/事件/meta。二者不能互相代替。

## 6. 公开运维面

`mebular memory-runtime` 的公开 actions 只有 `status | start | stop | restart | logs | doctor`。没有公开 outbox/reconcile mutation CLI、HTTP 或 MCP 路由；status/doctor 的计数和 warning 是只读摘要，不应被当作手工 mutation 入口。

## 关联页面与核验来源

- [Capability API 与 Sidecar](Capability-API-and-Sidecar) · [存储与恢复](Storage-and-Recovery) · [状态与路线图](Status-and-Roadmap)
- `packages/memory-runtime/src/sidecar/outbox/types.ts`、`codec.ts`、`mutations.ts`、`readers.ts`、`reintent.ts`、`reconcile-hold.ts`
- `packages/memory-runtime/src/sidecar/outbox-replayer.ts`、`local-layer.ts`、`runtime/startup.ts`
- `packages/mcp/src/reconcile-supervisor.mjs`、`reconcile-worker.mjs`、`reconcile-coordinator.mjs`、`reconcile-barrier.mjs`
- `packages/mcp/src/fact-reconcile-job.mjs`、`packages/mcp/bin/mebular.mjs`
