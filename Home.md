# Mebular 架构 Wiki
<!-- wiki-meta {"id":"Home","audience":["human","agent"],"status":"mixed","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["docs/architecture/ARCHITECT.md","ROADMAP_CN.md"],"related":["Architecture-Overview","Agent-Entry","Status-and-Roadmap"]} -->
> 状态：main 现状与计划分项 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

Mebular 是**本地优先的跨设备记忆与任务协作层**。每台设备由守护持有身份、存储、同步与信任；Agent、fleet、Console 和桌面入口复用同一内核，而不是各自维护一套记忆库。

> 当前横幅：AB（#401）、C2.1（#408）、C2.2（#409）已进入 main；C2.3 与 D 专项的剩余边界见[状态与路线图](Status-and-Roadmap)。源码合入状态与版本发布状态分开判断，发布版本以仓库 `CHANGELOG.md` 为准。

## 三条入口

### 人类读者：先建立整体模型

1. [架构总览](Architecture-Overview)：进程、分层、启动顺序与数据归属。
2. [准则与不变量](Principles-and-Invariants)：理解哪些边界不能绕过。
3. [记忆读写路径](Memory-Read-Write-Path) → [GraphStore 与 EventLog](GraphStore-and-EventLog) → [存储与恢复](Storage-and-Recovery)。
4. [同步与去中心化网络](Sync-and-P2P)、[Capability API 与 Sidecar](Capability-API-and-Sidecar)、[Outbox 与恢复](Outbox-and-Recovery)。
5. 用[术语表](Glossary)和[限制与安全](Limitations-and-Security)校准语义与威胁模型。

### Agent：先读执行契约

从 [Agent 入口](Agent-Entry)开始，按任务类型选择阅读顺序；用[准则与不变量](Principles-and-Invariants)约束写入与状态判断，用每页的 `wiki-meta` 和“核验来源”回到 `origin/main` 源码取证。不要把 Wiki 概述当作绕过源码核验的许可。

### 贡献者与维护者：先核对基线和影响面

- [状态与路线图](Status-and-Roadmap)：全站唯一的实现状态总表。
- [维护指南](Maintenance-Guide)：编辑、核验、隐私预检和发布流程。
- [MAINTENANCE](MAINTENANCE)：页面清单、源码变更覆盖矩阵与已知文档差异。
- [Diagrams](Diagrams)：全部 Mermaid 图的索引与阅读说明。

## 页面地图

```mermaid
flowchart TB
  Home["Home"] --> Rules["准则层"]
  Home --> Knowledge["知识层"]
  Home --> State["状态与索引"]
  Home --> Maintenance["维护层"]
  Rules --> R1["Principles / Agent / Glossary / Limitations"]
  Knowledge --> K1["Architecture / Memory / Graph / Storage"]
  Knowledge --> K2["Sync / Capability / Outbox"]
  State --> S1["Status-and-Roadmap"]
  State --> S2["Diagrams"]
  Maintenance --> M1["Maintenance-Guide / MAINTENANCE"]
```

图中只展示信息架构，不表示进程调用关系。

## 四条一句话边界

- **守护拥有图写入与同步**；sidecar 和宿主入口不直接打开图存储。
- **事件日志承载已提交历史，图是当前物化视图**；本地 outbox 只权威描述本机待重试操作。
- **普通记忆删除是协作式墓碑传播**，不是对历史事件、对端副本或宿主副本的物理擦除保证。
- **main、设计与计划分开书写**；状态总表以[状态与路线图](Status-and-Roadmap)为准。

## 核验来源

- `docs/architecture/ARCHITECT.md`
- `docs/architecture/SURFACES.md`
- `ROADMAP_CN.md`
- `CHANGELOG.md`
