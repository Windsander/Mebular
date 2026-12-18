# Mebular 架构 Wiki
<!-- wiki-meta {"id":"_Sidebar","audience":["human","agent"],"status":"guide","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["docs/architecture/ARCHITECT.md"],"related":["Home","Status-and-Roadmap","Maintenance-Guide"]} -->
> 状态：导航指南 · 基线：`origin/main@adf0bddd` · 核验：2026-12-18

**入口**
- [Home](Home)
- [Agent 入口](Agent-Entry)
- [状态与路线图](Status-and-Roadmap)

**准则与安全**
- [准则与不变量](Principles-and-Invariants)
- [术语表](Glossary)
- [限制与安全](Limitations-and-Security)

**架构与数据路径**
- [架构总览](Architecture-Overview)
- [记忆读写路径](Memory-Read-Write-Path)
- [GraphStore 与 EventLog](GraphStore-and-EventLog)
- [存储与恢复](Storage-and-Recovery)
- [同步与去中心化网络](Sync-and-P2P)
- [Capability API 与 Sidecar](Capability-API-and-Sidecar)
- [Outbox 与恢复](Outbox-and-Recovery)

**索引与维护**
- [Diagrams](Diagrams)
- [Wiki 维护指南](Maintenance-Guide)
- [覆盖矩阵与维护说明](MAINTENANCE)

```mermaid
flowchart LR
  Home["Home"] --> Rules["准则"]
  Home --> Knowledge["知识页"]
  Home --> Status["状态 / 图索引"]
  Home --> Maintainer["维护"]
```

**旧链接**：[Capability/Outbox](Capability-Outbox-Sidecar) · [AB/C2 状态](AB-C2-Status-and-L2-Boundary)
