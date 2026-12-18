# 图示索引
<!-- wiki-meta {"id":"Diagrams","audience":["human","agent"],"status":"guide","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/mebular.ts","packages/mcp/src/serve.mjs"],"related":["Home","Architecture-Overview","Status-and-Roadmap"]} -->
> 状态：指南 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

全站图示使用 Mermaid 文本，便于审阅、diff 和 Agent 读取。图是导航与语义摘要，不替代源码；具体事实和核验路径以图所在页为准。

## 1. 图例与状态规则

```mermaid
flowchart LR
  A["main 组件"] -->|实线：当前调用/语义| B["main 结果"]
  C["计划组件（计划）"] -.->|虚线：后续方向| D["计划结果（计划）"]
```

- **实线**：指定 main 基线中的组件、数据流或当前维护流程。
- **虚线并显式标“计划”**：后续设计或计划；必要时放入独立 `subgraph`，不与 main 泳道混合。
- `flowchart` 用于结构/决策，`sequenceDiagram` 用于帧序/进程协作，`stateDiagram-v2` 用于生命周期。
- 每图控制在约 15 个节点内；跨页细节不反复复制，使用 Wiki 链接回到主题页。

## 2. 页面与图索引

| 页面 | 图类型 | 阅读目的 |
|---|---|---|
| [Home](Home) | flowchart | 人类、Agent、维护者共用的信息架构地图 |
| [准则与不变量](Principles-and-Invariants) | flowchart | daemon、sidecar、worker、permit 与权威数据边界 |
| [Agent 入口](Agent-Entry) | flowchart | 从任务到源码核验、冲突升级的执行顺序 |
| [术语表](Glossary) | flowchart | 已提交权威、本机过程数据与同步簿记的分类 |
| [限制与安全](Limitations-and-Security) | flowchart | 握手、移出、供给裁剪与逻辑 Agent 身份 |
| [架构总览](Architecture-Overview) | flowchart + sequenceDiagram | 进程/入口边界与启动装配顺序 |
| [记忆读写路径](Memory-Read-Write-Path) | flowchart + stateDiagram-v2 | durable 写入、读取与记忆生命周期 |
| [GraphStore 与 EventLog](GraphStore-and-EventLog) | flowchart | 事件物化、远端冲突决策和内部操作事件 |
| [存储与恢复](Storage-and-Recovery) | sequenceDiagram | JSONL/SQLite 打开、boot、启动恢复与一致读 |
| [同步与去中心化网络](Sync-and-P2P) | sequenceDiagram + flowchart | 同步帧、供给裁剪、P2P/relay 路径 |
| [Capability API 与 Sidecar](Capability-API-and-Sidecar) | sequenceDiagram + flowchart | 双进程调用与 L1/L2/graph 证据判定 |
| [Outbox 与恢复](Outbox-and-Recovery) | stateDiagram-v2 + sequenceDiagram | lineage/re-intent 状态和自动维护恢复 |
| [状态与路线图](Status-and-Roadmap) | flowchart | main 实线与 C2.3/D 计划虚线的分离 |
| [维护指南](Maintenance-Guide) | flowchart | 基线、编辑、自检、复核和发布顺序 |
| [MAINTENANCE](MAINTENANCE) | flowchart | 源码变化到页面覆盖矩阵的映射 |
| [Diagrams](Diagrams) | flowchart | main 实线与计划虚线的统一图例 |
| `_Sidebar.md` / `_Footer.md` | flowchart | 导航分组与“源码 → Wiki → 复核”关系 |
| 旧 slug landing stub | flowchart | 从旧 URL 到拆分后页面的导航 |

## 3. 审图清单

- [ ] 图中每个 main 节点都能在所引基线源码或当前 Wiki 维护流程中找到依据。
- [ ] 计划/设计节点使用虚线并标注，不用颜色作为唯一状态提示。
- [ ] 节点与边没有把“本地 queued”画成“远端 committed”。
- [ ] worker 到 storage 没有直连边；sidecar 到 GraphStore/EventLog 没有直连边。
- [ ] durable batch 被画成同一原子提交，而不是两个独立持久化步骤。
- [ ] Mermaid 围栏成对、类型受支持、链接指向无 `.md` 后缀的 Wiki slug。
- [ ] 发布后在 GitHub Wiki 做人工渲染检查；源码阶段分别记录文本结构与本地 SVG 渲染结果，不把本地结果冒充官方页面视觉验收。

## 核验来源

本索引不新增架构事实。各图的事实来源见目标页的 `wiki-meta.sources` 与“核验来源”；入口和装配交叉来源为 `src/mebular.ts`、`packages/mcp/src/serve.mjs`。
