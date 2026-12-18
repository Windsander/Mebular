# Mebular Wiki 维护说明
<!-- wiki-meta {"id":"MAINTENANCE","audience":["maintainer","agent"],"status":"maintainer","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["docs/architecture/ARCHITECT.md","CONTRIBUTING.md","src/storage/StorageAdapter.ts","packages/mcp/src/memory-capability.mjs","src/sync/syncmgr/SyncManager.ts","packages/memory-runtime/src/sidecar/outbox/reintent.ts","packages/mcp/src/fact-resolve.mjs","src/memory/MemoryStore.ts"],"related":["Maintenance-Guide","Status-and-Roadmap","Diagrams"]} -->
> 状态：维护文档 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本文件是 Wiki 分支的维护源文档，与[维护指南](Maintenance-Guide)配套。它记录页面归属、基线、源码覆盖矩阵、已知文档差异和官方同步流程，不修改 main 的 `docs/`。

## 1. 当前基线登记

| 项 | 当前值 |
|---|---|
| 核验日期 | 2026-12-18 |
| main 基线 | `adf0bddde99821da174fcfe700d09a53b429647c` |
| Wiki 重构起点 | `fe2d2e68e83c0c8caa8b11d50a1b12c17e25f0e2` |
| main 已合入工作包 | AB #401 `ebd72b0a`、C2.1 #408 `f2f6ee10`、C2.2 #409 `adf0bddd` |
| 计划边界 | C2.3 专项 planner；D 的原生 SQLite/L2 发布门禁专项 |
| 证据方式 | 只读源码/公开文档核验；未运行产品测试；官方 Wiki 发布后已检查页面 HTTP/HTML 渲染 |
| 文档自检 | 20/20 页面元数据/链接/围栏/隐私模式检查通过；24/24 内容页 Mermaid 本地 SVG 渲染通过（导航页不设图）；官方 20/20 页面 HTTP 200 与 24/24 原生 Mermaid 容器检查通过（移动端视觉未逐屏复核） |
| 发布归属 | `wiki` 分支为内容源；`Mebular.wiki.git`（`master`）已发布：`5f76a24e449217e3b7406e261f7177e1751a03b5`（来源 `wiki-refactor-2026-12-18@0baa5c8768b953d3777b9e54423f1937efa6ae48`，随后续记录同步更新） |

## 2. 页面清单与主要来源

| 页面文件 | 用途 | 主要核验来源 |
|---|---|---|
| `Home.md` | 三入口、状态横幅、页面地图 | `docs/architecture/ARCHITECT.md`、`ROADMAP_CN.md` |
| `_Sidebar.md` | 分组导航（无图、无状态块） | 本页面清单 |
| `_Footer.md` | 基线与发布口径脚注（无图、无状态块） | `Home.md` |
| `Principles-and-Invariants.md` | 权威、写入、删除、状态红线 | `SEALING.md`、`src/storage/StorageAdapter.ts`、`src/core/GraphStore.ts` |
| `Agent-Entry.md` | Agent 阅读顺序、核验模板、禁止事项 | `CONTRIBUTING.md`、`SECURITY.md` |
| `Glossary.md` | 术语与易混概念 | `src/storage/*`、`src/sync/*`、`packages/mcp/src/fact-*.mjs` |
| `Limitations-and-Security.md` | 信任、订阅、删除、副本与安全报告 | `docs/limitations/LIMITATIONS_CN.md`、`SEALING.md`、`SECURITY.md` |
| `Architecture-Overview.md` | 分层、进程、启动、数据归属 | `src/mebular.ts`、`packages/mcp/src/serve.mjs` |
| `Memory-Read-Write-Path.md` | durable 写路径、读路径、生命周期 | `src/memory/MemoryService.ts`、`src/core/GraphStore.ts` |
| `GraphStore-and-EventLog.md` | 事件、图、远端冲突、内部操作事件 | `src/eventlog/EventLog.ts`、`src/sync/apply.ts` |
| `Storage-and-Recovery.md` | 适配器、JSONL v2、SQLite boot、一致读、恢复 | `src/storage/*`、`src/mebular.ts` |
| `Sync-and-P2P.md` | 帧、裁剪、水位、快照、P2P、CMF | `src/sync/*`、`src/p2p/*`、`src/exchange/*` |
| `Capability-API-and-Sidecar.md` | 内部 API、sidecar、L1/L2、FactIndex/resolve | `packages/mcp/src/memory-capability.mjs`、`fact-*.mjs`、`src/storage/IdempotencyL2.ts` |
| `Outbox-and-Recovery.md` | lineage、reader、re-intent、barrier、recoveryBlocked | `packages/memory-runtime/src/sidecar/outbox/*`、`packages/mcp/src/reconcile-*.mjs` |
| `Status-and-Roadmap.md` | 唯一状态总表与计划边界 | 各 main 组合根、`ROADMAP_CN.md` |
| `Diagrams.md` | Mermaid 图例、索引和审图清单 | 各主题页来源 |
| `Capability-Outbox-Sidecar.md` | 旧 slug landing stub | 新 Capability/Outbox 页面 |
| `AB-C2-Status-and-L2-Boundary.md` | 旧 slug landing stub | 新 Status/Storage/Capability 页面 |
| `Maintenance-Guide.md` | 编辑、核验、预检和发布门槛 | 本文件与 `CONTRIBUTING.md` |
| `MAINTENANCE.md` | 本文件 | 全站 |

## 3. 源码变化 → 页面覆盖矩阵

```mermaid
flowchart LR
  Change["main 源码变化"] --> Matrix["覆盖矩阵"]
  Matrix --> Domain["主题页"]
  Matrix --> Status["Status-and-Roadmap"]
  Matrix --> Nav["Home / Sidebar / Diagrams"]
  Domain --> Verify["逐页源码与链接核验"]
  Status --> Verify
  Nav --> Verify
```

| 变更区域 / 触发信号 | 必须检查的页面 | 核验重点 |
|---|---|---|
| `src/mebular.ts` initialize、boot、网络、purge | Architecture、Storage、Sync、Limitations、Status | boot/migrate/materializer/recovery 顺序；purge 与 tombstone 区别 |
| `src/storage/WritePermit.ts`、`StorageAdapter.ts`、`MemoryStorage.ts` | Principles、Memory、Storage、Graph、Capability、Status | permit、durable batch、500 ops/1 MiB、maintenance fence、meta/epoch |
| `JsonFileStorage.ts`、`jsonl-format.ts` | Storage、Graph、Status | v2/legacy prefix、tail、checksum、fsync、compact chunk、一致读 |
| `SqliteStorage.ts`、`sqlite-boot-helper.mjs` | Storage、Status、Limitations | inspect、helper、WAL/FULL、read pool、compact 非 VACUUM、node:sqlite 可用性 |
| `startupRecovery.ts`、`IdempotencyIndex.ts` | Storage、Graph、Capability、Outbox | 两阶段范围只覆盖显式内部对象/delete targets，索引 frozen/end 复核 |
| `src/eventlog/*`、`src/core/GraphStore.ts` | Graph、Memory、Architecture、Sync | 同事务事件+投影、post-commit emit、createdBy tie-break、internal_object_op |
| `src/memory/MemoryService.ts`、`MemoryStore.ts`、`detail.ts` | Memory、Graph、Capability、Limitations | writeRecords 直接 commit；生命周期；detail partial；import 无通用 durable progress |
| `src/memory/conflict-projection.ts`、`envelope.ts` | Memory、Graph、Capability、Glossary | 传输 LWW 与语义冲突分离；legacy envelope；权限过滤 |
| `src/sync/**` | Sync、Graph、Storage、Limitations | 帧、订阅、水位、快照 progress、applyRemoteEvent 单批、sync-state 侧文件 |
| `src/p2p/**`、`src/crypto/**` | Sync、Architecture、Limitations | 认证、relay/NAT、存储加密、根密钥边界 |
| `src/exchange/**`、`src/hermes/**` | Sync、Memory、Architecture | CMF 是投影；import 逐项写；宿主 spool 非 committed |
| `packages/mcp/src/memory-capability.mjs` | Capability、Memory、Outbox、Status、Limitations | 实际 dispatcher、L1/L2/barrier、权限、maintenance 私有通道 |
| `packages/mcp/src/fact-*.mjs`、`predicate-cardinality.mjs`、`conflict-projection.mjs` | Capability、Memory、Glossary、Status | FactIndex frozen/end；resolve zero-write；后台 job/marker 是独立写路径；plannerCalls=0 |
| `packages/mcp/src/reconcile-*.mjs` | Outbox、Capability、Architecture、Status | worker 无 storage 直连；IPC、lease/fence、barrier/proof、终态非冲突已解 |
| `packages/memory-runtime/src/sidecar/outbox/**` | Outbox、Storage、Glossary | definition fence、lineage、reader、reintent 新 root、raw intent 可含请求体；旧 key 已 committed → authority_committed 与 S3 新 root → completed 是两条不同终态；old-retired/ab-committed 可恢复，禁止画成 rolled_back/conflict_terminal |
| sidecar `server/config/discovery/runtime/**` | Capability、Outbox、Architecture、Limitations | enabled 默认、token、15s/30s、recoveryBlocked、managed/attached/manual |
| `packages/mcp/bin/mebular.mjs`、summary/diagnostics | Capability、Outbox、Status | 仅六个公开 action；只读摘要不是公共 mutation 面 |
| `packages/fleet/**`、Console/Desktop/宿主适配器 | Architecture、Sync、Glossary、Status | 任务 DAG、TaskPlanner 非 C2.3、桌面存在不等于 D 专项完成 |
| `ROADMAP*`、`CHANGELOG*`、`SEALING*`、`LIMITATIONS*`、`SECURITY*` | Home、Status、Limitations、Maintenance | release 与 main 分离；规范与源码冲突登记 |
| Wiki slug/图/导航变化 | Home、_Sidebar、_Footer、Diagrams、两个 stub、本文件 | 无 `.md` 站内链接；页面清单一致；计划图虚线 |

## 4. 编辑与提交记录要求

每次更新至少记录：

1. 实际完整 `origin/main` SHA、Wiki 起点、执行分支和 commit。
2. 变更页面清单；逐页列出 `wiki-meta.sources` 与实际查看的符号。
3. main/设计/计划状态变化及其组合根证据。
4. 源码与文档冲突、未核验项、隐私扫描和文本结构检查结果。
5. 产品测试、官方发布和线上渲染若未执行，明确保留为后续事项。

提交只包含根目录 Wiki Markdown。授权维护者集成到 `wiki` 分支时不 force、不 PR 到 main；执行分支与官方发布 commit 分开记录。

## 5. 已知源码/文档差异与当前处理

| 项目 | 基线发现 | 当前处理 / 后续触发 |
|---|---|---|
| capability 文件头与幂等顺序注释 | 顶部注释未完整列出 `retire`、`facts/resolve`，保留“不新增事件类型”的旧措辞；“固定顺序”注释还把 graph marker/opRecord 一概放在 L2 后，未覆盖非 delete opIndex 前置分支 | 以实际 dispatcher、`withIdempotency`、`src/types/event.ts`、`src/sync/apply.ts` 为准；delete 单记 inner scope，代码注释更新后继续复核 |
| `/version` 广告 | `features.readEndpoints` 未单列已接线的 `/facts/resolve` | Wiki 以 dispatcher 证明路由，同时披露广告数组未列出；若 API 广告变更，更新 Capability |
| SyncManager 注释与有效 scope | 文件头仍可见旧 append/apply 描述；实现已直接 `applyRemoteEvent` 且重复事件也做 projection/index repair。`eventScopeNamespaces` 覆盖主要发送/水位路径，但 `hasPendingForPeer` 等仍看原始 namespace | 以方法实现为准；不得宣称 push 触发链全部统一，文件头修正后继续复核 |
| SEALING 移出语义与重复分支 | `SEALING.md` 写被移出作者“不入库/不 ack”；`applyOffer` 对未持有新事件执行该隔离，但已持有重复事件会跳过验签/移出复查，可 ACK 并做 projection repair | Sync/Graph/Limitations 已明确两条路径；作为上游实现/规范差异待决策，不把绝对保证写成当前实现事实 |
| re-intent 文件头与 raw body | `outbox/reintent.ts` 文件头称“不保存正文副本”，但 raw intent 的 `old.oldSnapshot.body` 与 `new.body` 可含重放请求体 | Wiki 仅将终态摘要描述为 sanitized；raw intent 保留正文的理由与副本边界需在上游注释中澄清 |
| 快照与水位原子性 | 快照构造用 consistent read，物化分批有 durable progress；sync-state 水位另存旁路文件，progress watermark 当前为 null | 不写成物化与水位同一原子批；实现变化时同步 Sync/Storage |
| `docs/guides/MEMORY_RUNTIME_CN.md` 等历史 ledger 描述 | 旧 JSON/“最小响应字段”表述不能覆盖当前 L1+SQLite L2、graph marker/opRecord、replay_meta 与 barrier | 以 `memory-capability.mjs`、`IdempotencyL2.ts` 为准；公开规范更新前保留本登记 |
| `docs/limitations/LIMITATIONS_CN.md` 的旧 v0.3.9 段 | “跨进程/多写者原子性延后”不能描述 AB 后的全部存储能力；同文档的订阅、根密钥、greenfield 等边界仍有效 | 只按当前源码修正写面，不抛弃整份限制文档；规范按版本重新整理后复核 |
| validTo 源码注释与实现 | `MemoryService.updateRecord/updateRecords`、`MemoryStore.updateFactValidity` 注释称“只能缩短”，实际只禁止重新打开已结束事实，未结束 finite validTo 可延长 | Memory 页按实现描述；注释修正前保留本差异，不把“只能缩短”当无条件规则 |
| W0/历史质量报告 | 基线早于 AB/C2，部分缺口已修复，部分 lifecycle 边界仍存在 | 只作历史交叉证据；当前结论必须重查 main，不把报告测试写成执行者实测 |
| import 与长任务 | `applySnapshot` 有分页 durable progress；`MemoryService.import` 仍逐项写，没有通用 import progress | Memory/Storage 明确区分；import 实现变化时更新 |
| 启动恢复 | 有两阶段恢复，但不是普通 MemoryRecord/任意边的通用事件重放修复 | 不泛化恢复承诺；`scanStartupRepairPlan` 扩展时更新 |
| C2.3 名称 | `scripts/check-architecture.mjs` 可有预留 guard；实际实现未接入，fact job 为 `allowPlanner:false`，resolver 为 `plannerCalls=0` | 继续标计划；不得与 InterventionPlannerQueue/TaskPlanner 混同 |
| D 专项 | 通用 L1-only 和桌面 core-load/package smoke 存在；专用 native SQLite ABI/AB+D gate 未检出 | 只将专项列计划，不否定桌面或通用降级；Electron 兼容性需独立证据 |
| 设计追加材料 | AB/C2 已有代码，旧设计中的独立 gate、`reconcile.enabled` 等不能覆盖 main | 只引用元信息/摘要；当前以 `memoryRuntime.enabled` 和内部 idempotency mode 的实际接线为准 |
| predicate unknown warning | `predicate-cardinality.mjs` 文件头可理解为 unknown 一律“按 multi + warning”；resolver 主要在 multiple/相关冲突分支添加 `cardinality_unknown`，resolved/missing/exact-object 不统一添加 | Capability 改为按分支披露；若产品契约要求全路径 warning，需上游另行对齐 |

## 6. 未核验项与剩余风险

- 本次只做源码/文档事实核验和 Markdown 文本自检，不运行或宣称运行产品测试。
- C2.3/D 的“未检出”仅限登记路径、符号与基线；Electron 运行时对静态 `node:sqlite` barrier import 的兼容性仍需专项验证。
- 内容页 24/24 Mermaid 已完成本地 SVG 渲染（导航页 `_Sidebar`/`_Footer` 已精简为无图导航/脚注）；导出图片的视觉读取在当前环境不可用。官方发布 `5f76a24e449217e3b7406e261f7177e1751a03b5` 后，20/20 页面返回 `200`，24/24 原生 Mermaid 容器齐全；Outbox 新版状态名、reader 例外、Sidebar/Footer 与浏览器 Mermaid frames 已核验。移动端逐屏视觉未人工复核，后续改版继续检查。
- `/version` 广告与 capability 文件头注释属于上游源码内部不一致；Wiki 已披露，不能用文档修改代替上游修正。
- `SEALING.md` 的绝对移出语义与 `applyOffer` 已持有重复事件分支存在实现/规范差异；Wiki 只记录当前行为，需上游决定后续对齐方式。
- 跨多次 durable commit、跨 outbox/barrier/主库没有单一全局原子事务；维护状态机依赖可恢复步骤，不应被图示误读为跨库事务。

## 7. 同步 `Mebular.wiki.git`（仅授权维护者）

1. 确认发布范围、内容源 commit、main 基线和复核结果；工作区必须干净。
2. 在独立目录更新 `Mebular.wiki.git` 的 `master`，将 Wiki 分支根目录 `*.md`（含 `_Sidebar.md`、`_Footer.md`）同步到其根目录，保留仓库历史。
3. 检查所有站内链接无 `.md`、无断链，wiki-meta JSON 可解析，代码围栏成对，隐私扫描干净，`git diff --check` 通过。
4. 用注明内容源 commit 与 main 基线的清晰 commit 提交，普通 push，不 force。
5. 发布后逐页检查 HTTP 可访问性、Home 三入口、Sidebar 分组、Footer、旧 slug stub 和全部 Mermaid；记录官方 Wiki commit 与渲染验收结果到本文件。
6. 若渲染或链接失败，停止后续发布并修复内容源；不要在官方仓库单独制造与内容源分叉的修补。

## 核验来源

- `docs/architecture/ARCHITECT.md`、`docs/limitations/LIMITATIONS_CN.md`
- `CONTRIBUTING.md`、`SEALING.md`、`SECURITY.md`、`ROADMAP_CN.md`
- `src/storage/StorageAdapter.ts`、`src/mebular.ts`
- `packages/mcp/src/memory-capability.mjs`、`packages/mcp/src/reconcile-coordinator.mjs`
