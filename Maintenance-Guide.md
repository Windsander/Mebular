# Wiki 维护指南

本页面向后续接手“同步最新架构到 Wiki”的维护者。详细覆盖矩阵、核验命令与待核验项见
[MAINTENANCE](MAINTENANCE)（`MAINTENANCE.md`）。

## 1. 分支、交付与发布边界

- Wiki 源内容位于仓库 **`wiki` orphan 分支**（类似 `site` / `bench`），只存放 Wiki 页面与维护资料；
  **不合并到 main**，不新增/修改 main 的 `docs/`，不改运行时代码，不改 AB 或其他分支。
- 更新只提交并 push 到 `origin wiki`；**不要 force push、不要开 PR 到 main**。
- 官方 GitHub Wiki 站点由独立的 `Mebular.wiki.git` 仓库发布（默认分支 `master`）；`wiki` 分支是内容源。
  更新官方站点前需由项目维护者确认发布范围，并完成事实核验与隐私预检；不要 force push 覆盖站点历史。
- 完成后记录/汇报：基线 SHA、分支、commit、页面清单、核验来源、剩余风险/待核验项；遇到 blocked/超时/需决策
  先记录并通知项目维护者，不静默结束。

## 2. 状态原则（全站强制）

所有页面必须区分四类状态，禁止把未合并或计划中的能力写成已上线事实：

| 标记 | 含义 | 写作要求 |
|---|---|---|
| `【main】` | 已在 `origin/main` 实现 | 可描述为现状；需给源码/文档相对路径依据 |
| `【AB】` | 仅在 `feat/0.4-ab-idempotency-core`（当前 HEAD `5cf2f280`，在审修复、未合并） | 必须写“AB 在审/待合并”，不能写“已实现”；合并后复核再升级为 main |
| `【设计·未实现】` | 2026-12-15 锁定 Phase 0.5 设计追加稿（未随仓库分发） | 只记契约摘要/边界，不复制长稿；不写成本地路径；标注未实现 |
| `【计划】` | C2.1 / C2.2 / C2.3 / D 等后续计划 | 明确“尚未实现”；设计路径/模块名不得写成现有代码事实 |

事实优先级：**main 源码 + 最终锁定设计稿 > main 仓库文档 > 旧设计稿/历史报告**。
文档与源码冲突时以源码为准，并在 [MAINTENANCE](MAINTENANCE) “待核验项”登记，不凭空二选一。

## 3. 更新流程

1. **确认基线**：记录本次目标 `origin/main` SHA（当前 `44ead0ae`）、AB 分支 HEAD 与状态、设计稿版本/哈希；
   更新 `Home.md`、`_Footer.md`、`_Sidebar.md` 的基线信息（如有变化）。
2. **只读核验源码**：用 `git show <sha>:<path>` / `git grep <pattern> <sha> -- <path>` 核对符号、路径、路由、常量、
   CLI actions、事件类型与默认值；不要把分支工作区/旧文档行号当 main 事实。
3. **按矩阵改页面**：参考 [MAINTENANCE](MAINTENANCE) 覆盖矩阵；同步更新受影响页面的正文、状态标记、图与"核验来源"。
   新增/删除能力时同时更新 [Home](Home) 索引与 [_Sidebar](_Sidebar)。
4. **事实核验**：逐项勾选下方核验清单；任何未核实项写入待核验项，不猜测。
5. **隐私预检**（必须）：扫描全部新增/修改文件，确认无本机绝对路径、用户名、凭据/密钥值、非公开 URL；
   路径使用 `<home>` / `<dataDir>` / `<storagePath>` 占位；设计稿只引用标题/日期/哈希前缀，不粘贴本地路径。
6. **提交**：在 `wiki` 分支提交清晰 commit message（例如 `docs(wiki): sync architecture baseline 44ead0ae` /
   `docs(wiki): update C1/C1.1 outbox and sidecar boundaries`）；不 force、不改其他分支。
7. **Push**：`git push origin wiki`；如需发布官方 Wiki，再按 [MAINTENANCE](MAINTENANCE) §8 将页面同步到
   `Mebular.wiki.git`（普通 push，不 force）。
8. **完成报告**：向项目维护者记录/汇报基线、分支/commit、页面清单、核验来源、剩余风险与待核验项。

## 4. 发布前隐私预检

- 扫描空工作区/分支内容中是否出现：操作系统用户主目录/系统临时目录的绝对路径、Windows 盘符绝对路径、
  本机用户名、真实 token/密钥/密码值、非公开仓库或非公开服务 URL、内部临时文件路径。
- 注意：架构文档中不可避免地会讨论“host token / capability token / 凭据文件”等**技术概念与文件名**，这是允许的；
  禁止的是真实**值**、本机路径与可定位到个人的信息。
- 未公开设计稿只在页内引用标题、日期、行数、sha256 前缀（或完整 hash）与契约摘要；不出现其本地路径，不整段复制。
- 运行仓库隐私/边界测试时不得把环境输出、日志或诊断内容直接粘入页面。

## 5. 事实核验清单

- [ ] 页面上的每个状态标记与实际分支状态一致（main / AB / 设计 / C2 计划）。
- [ ] 所有源码引用为仓库相对路径 + 存在的符号/文件（对 `origin/main` 或明确标注的分支基线核验）。
- [ ] `Mebular.initialize` 装配顺序、适配器默认值、事件日志/GraphStore 写入顺序与 main 一致。
- [ ] `StorageAdapter` 当前 main 形态（JSONL 操作日志、SQLite 单连接写穿透、无跨实体事务）未被误写成 JSONL v2/durable batch。
- [ ] 公共 MCP 工具数仍为 29（13 记忆 + 16 任务）；`mebular memory-runtime` actions 仍只含
      `status|start|stop|restart|logs|doctor`，无公开 outbox 子命令。
- [ ] Capability 账本（main JSON）与 AB L2（SQLite）/设计 L2+barrier 的描述分开；L2“不存正文、非权威、不同步、可丢”边界一致。
- [ ] outbox C1/C1.1 常量/锁/恢复/reader barrier 与 sidecar `recoveryBlocked` 行为与 main 代码一致；未把 C2.1 自动 reconcile 写成现状。
- [ ] 同步：帧序、订阅裁剪、水位/ACK、快照 fast-start 取舍、trust/revoke 语义与 `SyncManager`/`protocol` 一致。
- [ ] 删除是墓碑、不是物理擦除；历史事件/额外本地副本披露与实际一致。
- [ ] 文档与源码冲突已登记待核验项，没有隐藏或编造。
- [ ] 隐私预检通过（无本机绝对路径/用户名/真实凭据/非公开 URL），且未触碰 main/AB/其他分支与运行时代码。
- [ ] `Home.md`、`_Sidebar.md`、`_Footer.md` 的基线/链接在页面改名后同步更新。

## 6. 维护矩阵速览（完整表见 MAINTENANCE）

| 源码/设计区域 | 主要受影响页面 |
|---|---|
| `src/storage/**`（StorageAdapter/JSONL/SQLite/WritePermit/L2/startupRecovery/safe-lock/开启恢复） | Storage-and-Recovery、Memory-Read-Write-Path、AB-C2-Status-and-L2-Boundary、Home |
| `src/eventlog/EventLog.ts`、`src/core/GraphStore.ts`、`src/sync/apply.ts` | GraphStore-and-EventLog、Memory-Read-Write-Path、Storage-and-Recovery、Sync-and-P2P |
| `src/memory/**`（MemoryService/MemoryStore/detail/检索） | Memory-Read-Write-Path、GraphStore-and-EventLog、Capability-Outbox-Sidecar |
| `src/mebular.ts`（initialize/装配/策略/网络） | Architecture-Overview、Storage-and-Recovery、Sync-and-P2P |
| `src/sync/**`、`src/p2p/**`、`src/exchange/**`、`src/crypto/**` | Sync-and-P2P、GraphStore-and-EventLog、Architecture-Overview |
| `packages/mcp/**`（capability、serve、tools、CLI、summary/diagnostics） | Capability-Outbox-Sidecar、Memory-Read-Write-Path、AB-C2-Status-and-L2-Boundary、Home |
| `packages/memory-runtime/src/sidecar/**`（local-layer/outbox-rotation/replayer/main/server/settlement/lifecycle-gate/start-lock/ingest/recall/internal-objects/config） | Capability-Outbox-Sidecar、Architecture-Overview、Memory-Read-Write-Path、Storage-and-Recovery |
| 宿主/入口/交付面（`packages/console`、`apps/desktop`、`packages/dsh-plugin`、`packages/opencode-plugin`、`packages/skill`、`packages/fleet`、`packages/service`、Hermes 集成） | Architecture-Overview、Capability-Outbox-Sidecar（宿主边界）；交付层变化通常只改 Overview |
| AB 分支 `feat/0.4-ab-idempotency-core` | AB-C2-Status-and-L2-Boundary、Storage-and-Recovery、Capability-Outbox-Sidecar、Memory-Read-Write-Path、Home（合并后升级状态） |
| Phase 0.5 锁定设计追加稿（未随仓库分发） | AB-C2-Status-and-L2-Boundary、Capability-Outbox-Sidecar、Storage-and-Recovery、Memory-Read-Write-Path、Home |
| `docs/architecture/*`、`docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.2-stability-contract_CN.md`、`docs/limitations/LIMITATIONS_CN.md`、`docs/quality/0.4.0-memory-baseline/*` | 对应主题页 + Home 核验来源（同时注意旧基线/措辞冲突） |
| C2 实现落地（未来 `fact-index.mjs`、`predicate-cardinality.mjs`、reconcile worker 等） | AB-C2-Status-and-L2-Boundary、Capability-Outbox-Sidecar、Memory-Read-Write-Path、Home（把 `【计划】` 按实际状态更新） |

## 7. 常见坑

- **把 AB 当 main**：AB 分支包含 JSONL v2、WritePermit、L2 初版、`internal_object_op` 存储原语（delete/reintent
  数据形状与校验），但未合并、仍在修复；main 只有旧 JSONL 操作日志 + JSON 幂等账本 + C1/C1.1 outbox 协议。
  合并前任何 AB 细节都只是“在审”；自动触发 re-intent 仍属 C2.1 计划。
- **把 Cleanup #400 的“删除 outbox CLI”当作“C2.1 自动维护已上线”**：#400 只删公开 CLI 子命令并保留只读摘要/内部
  协议；自动 reconcile/re-intent 仍是 C2.1 计划。summary wrapper 的 reconcile 计数/未来式 warning 是预留读取。
- **把 L2 与图存储 SQLite 混为一谈**：`SqliteStorage` 是权威图/事件适配器；L2 `capability-idempotency.sqlite` 是
  本机幂等收据缓存，不存正文、不同步、不是权威；durable barrier 又是独立存储。
- **把 `docs/guides` 的“最小字段”当账本事实**：main 代码缓存脱敏后的响应 `data`，稳定性契约明确可能保留完整
  响应/对象视图；AB/设计 L2 才收紧为收据元数据。更新时要同步披露。
- **复述设计稿全文或本地路径**：只写摘要、边界和影响；不粘贴长契约/本地路径/内部文件名。
- **把测试存在当测试通过**：W0/分支测试只作源码存在性证据；本 Wiki 维护工作不声称运行过测试。
