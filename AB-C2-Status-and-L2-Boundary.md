# AB / C2 状态与 L2 边界（页面导航）
<!-- wiki-meta {"id":"AB-C2-Status-and-L2-Boundary","audience":["human","agent"],"status":"guide","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/storage/IdempotencyL2.ts","packages/mcp/src/reconcile-barrier.mjs","packages/mcp/src/fact-index.mjs"],"related":["Status-and-Roadmap","Capability-API-and-Sidecar","Storage-and-Recovery"]} -->
> 状态：指南 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页保留旧 Wiki slug。AB、C2.1 和 C2.2 已进入 main，旧的“未合并/计划”矩阵已退役为[状态与路线图](Status-and-Roadmap)中的当前状态总表。

```mermaid
flowchart LR
  Old["AB-C2-Status-and-L2-Boundary"] --> Status["Status-and-Roadmap"]
  Status --> Capability["Capability-API-and-Sidecar"]
  Status --> Storage["Storage-and-Recovery"]
  Status --> Outbox["Outbox-and-Recovery"]
```

按主题继续阅读：

- L1/L2、graph marker/opRecord 与事实读取：[Capability API 与 Sidecar](Capability-API-and-Sidecar)。
- JSONL v2、WritePermit、SQLite boot 和两阶段恢复：[存储与恢复](Storage-and-Recovery)。
- durable barrier、自动 reconcile/re-intent：[Outbox 与恢复](Outbox-and-Recovery)。

## 核验来源

- `src/storage/IdempotencyL2.ts`
- `src/storage/StorageAdapter.ts`
- `packages/mcp/src/reconcile-barrier.mjs`
- `packages/mcp/src/fact-index.mjs`
