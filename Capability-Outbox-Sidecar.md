# Capability、Outbox 与 Sidecar（页面导航）
<!-- wiki-meta {"id":"Capability-Outbox-Sidecar","audience":["human","agent"],"status":"guide","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["packages/mcp/src/memory-capability.mjs","packages/memory-runtime/src/sidecar/outbox/types.ts"],"related":["Capability-API-and-Sidecar","Outbox-and-Recovery"]} -->
> 状态：指南 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页保留旧 Wiki slug。原主题已按职责拆分，请转到：

- [Capability API 与 Sidecar](Capability-API-and-Sidecar)：双进程、内部路由、分层幂等、FactIndex 与只读事实解析。
- [Outbox 与恢复](Outbox-and-Recovery)：lineage、reader barrier、re-intent、durable barrier 和启动恢复。

```mermaid
flowchart LR
  Old["Capability-Outbox-Sidecar"] --> API["Capability-API-and-Sidecar"]
  Old --> Recovery["Outbox-and-Recovery"]
```

本 stub 不保留旧状态矩阵或重复正文；实现状态以[状态与路线图](Status-and-Roadmap)为准。

## 核验来源

- `packages/mcp/src/memory-capability.mjs`
- `packages/memory-runtime/src/sidecar/server.ts`
- `packages/memory-runtime/src/sidecar/outbox/types.ts`
