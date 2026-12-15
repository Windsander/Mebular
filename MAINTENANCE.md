# Mebular Wiki 维护说明

> 本文件是 `wiki` 分支上的维护源文档，与 [Wiki 维护指南](Maintenance-Guide) 配套，并作为官方 Wiki 的
> `MAINTENANCE` 页面发布。**不修改 main 的 `docs/`，不合并到 main。**

## 1. 页面清单与主要来源

| 页面文件 | 用途 | 主要核验来源 |
|---|---|---|
| `Home.md` | 入口、状态基线、阅读路线、全站边界 | 本文件、`docs/architecture/ARCHITECT.md`、各专题页 |
| `_Sidebar.md` | GitHub Wiki 导航 | 页面清单 |
| `_Footer.md` | 基线/更新时间脚注 | `Home.md` |
| `Architecture-Overview.md` | 定位/约束、五层分层、进程与组件、启动顺序、权威层级 | `docs/architecture/ARCHITECT.md`、`SURFACES.md`、`RUNTIME-COEXISTENCE.md`、`src/mebular.ts`、`packages/mcp/src/serve.mjs`、`packages/memory-runtime/src/sidecar/server.ts` |
| `Memory-Read-Write-Path.md` | 写/读路径、去重、生命周期、多事件语义 | `src/memory/MemoryService.ts`、`MemoryStore.ts`、`detail.ts`、`src/core/GraphStore.ts`、`src/eventlog/EventLog.ts`、`packages/mcp/src/memory-capability.mjs`、`packages/memory-runtime/src/sidecar/{ingest,recall,internal-objects}.ts`、W0 `invariants.md`、`docs/guides/MEMORY_RUNTIME_CN.md` |
| `GraphStore-and-EventLog.md` | 事件结构/签名/寻址、图模型、冲突规则、墓碑、保留 | `src/eventlog/EventLog.ts`、`src/types/event.ts`、`src/core/GraphStore.ts`、`src/sync/apply.ts`、`src/sync/grantPolicy.ts`、`src/sync/syncmgr/SyncManager.ts`、`src/storage/JsonFileStorage.ts` |
| `Storage-and-Recovery.md` | StorageAdapter/适配器、目录、启动恢复、AB/设计边界 | `src/storage/*`、`src/crypto/StorageCipher.ts`、`src/mebular.ts`、`SyncManager.ts`、sidecar `config/local-layer/main/start-lock/token`、`docs/design/0.3.2-stability-contract_CN.md`、W0、AB 分支可见树 |
| `Sync-and-P2P.md` | SyncManager、水位/快照、P2P/relay、Exchange、三类队列 | `src/sync/*`、`src/p2p/*`、`src/exchange/*`、`src/mebular.ts`、`docs/architecture/ARCHITECT.md`、`docs/limitations/LIMITATIONS_CN.md`、W0 `call-graph.md` |
| `Capability-Outbox-Sidecar.md` | capability API、幂等账本、sidecar 状态/本地层、C1/C1.1 outbox、CLI、L1/L2 | `packages/mcp/src/memory-capability.mjs`、`memory-runtime-token.mjs`、`memory-runtime-summary.mjs`、`memory-runtime-diagnostics.mjs`、`bin/mebular.mjs`、sidecar `local-layer/outbox-rotation/outbox-replayer/main/server/settlement/lifecycle-gate/start-lock/config/token`、`docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.2-stability-contract_CN.md`、W0 |
| `AB-C2-Status-and-L2-Boundary.md` | main/AB/设计/C2 状态矩阵、L2 边界、AB 清单、Phase 0.5 摘要、C2/D 计划、禁写清单、待核验项 | `origin/main@44ead0ae`、AB 分支 `feat/0.4-ab-idempotency-core@5cf2f280`、Phase 0.5 锁定设计追加稿（2026-12-15，未随仓库分发，sha256 `28f5d52766245e38e31f14c84907a55b2e7e1ca70606a6af0ab422deb76015e5`） |
| `Maintenance-Guide.md` | 面向 Wiki 读者的维护流程/预检/核验清单 | 本文件 |
| `MAINTENANCE.md` | 本文件：覆盖矩阵、详细流程、核验清单、待核验项 | 全站 |

## 2. 当前基线登记（每次更新先改这里，再同步 Home/_Footer）

| 项 | 当前值 |
|---|---|
| 更新日期 | 2026-12-15 |
| main 基线 | `origin/main` `44ead0ae76fe6236b3e15dfb13d48e63becfbfbe`（C1 #396、C1.1 #399、Cleanup #400） |
| AB 分支 | 本地分支 `feat/0.4-ab-idempotency-core` HEAD `5cf2f280`；未合并；复审修复中 |
| Phase 0.5 设计稿 | 锁定设计追加稿 2026-12-15，1377 行，双 PASS，sha256 `28f5d52766245e38e31f14c84907a55b2e7e1ca70606a6af0ab422deb76015e5`；取代旧 v7 冲突项；未实现；未随仓库分发 |
| C2 状态 | C2.1 / C2.2 / C2.3 / D 未实现 |
| GitHub Wiki 站点 | 已通过 `Mebular.wiki.git`（`master` 分支）发布；`wiki` 分支为内容源 |

> 若未来日期/基线变化，以实际 `git rev-parse origin/main`、`git rev-parse feat/0.4-ab-idempotency-core` 与设计稿
> 元数据为准；不要凭记忆沿用旧 SHA。

### 2.1 最近核验记录（2026-12-15 二次复核）

- 对照 `origin/main@44ead0ae` 源码逐页核验符号/常量/路由/默认值/行为，并对照 `docs/**`（含 W0 与稳定性契约）；
  AB 部分仅对照本地分支可见树 `feat/0.4-ab-idempotency-core@5cf2f280`；设计部分仅对照锁定设计追加稿摘要
  （未随仓库分发）。
- 二次复核修正项：Hermes 导入器与 `HermesAdapter` 的两条路径区分；初始快照只由发起方在非 `pull` 条件发送；
  outbox 同 ID 复入队已由 C1.1 `sameEnqueueDefinition` 加固（旧 W0 I-33 缺口不再成立）；AB 分支为本地分支
  （origin 无同名远端）；`internal_object_op` 在 AB 可见树已同时包含 `delete` 与 `reintent` 存储原语（自动触发仍缺）；
  outbox 恢复目录补充 `pending-replacements/`、`revive-intents/`、`reconcile/`；quiesce 仅放行绑定有效 arm 的
  readOnly C1 reader；MemoryService 当前 `relevanceKind` 归一化；同步 `pendingCount` 与水位口径区分。
- 本次未运行产品测试；测试存在/分支测试不等于本次通过。后续更新请继续按本文件 §5 清单逐项核验。

## 3. 源码变更 → Wiki 页面覆盖矩阵

### 3.1 运行时、领域与基础面（main）

| 变更区域 / 触发信号 | 代表文件/符号 | 需要同步更新的 Wiki 页面 | 检查要点 |
|---|---|---|---|
| 启动装配/生命周期 | `src/mebular.ts` `initialize()`、存储适配器选择、`EventLog.restore`、策略/同步/网络装配、回滚 | Architecture-Overview、Storage-and-Recovery、Sync-and-P2P、GraphStore-and-EventLog | 顺序、默认值、失败语义、默认轻量/网络关闭行为 |
| 存储接口/适配器 | `src/storage/{StorageAdapter,MemoryStorage,JsonFileStorage,SqliteStorage}.ts`、`StorageCipher.ts` | Storage-and-Recovery、Memory-Read-Write-Path、AB-C2-Status-and-L2-Boundary | 是否新增事务/durable batch/epoch/校验和/恢复；main 与 AB/设计边界不得混淆 |
| 事件日志 | `src/eventlog/EventLog.ts`、`src/types/event.ts` | GraphStore-and-EventLog、Memory-Read-Write-Path、Storage-and-Recovery、Sync-and-P2P | 内容寻址/签名字段、append vs appendRemote、事件类型、未知事件处理、时钟恢复 |
| 图/记忆模型与生命周期 | `src/core/GraphStore.ts`、`src/memory/{MemoryService,MemoryStore,detail,visibility,semantics,graphRetrieval,lexical,VectorIndex}.ts` | Memory-Read-Write-Path、GraphStore-and-EventLog、Capability-Outbox-Sidecar | 写入顺序（事件先于投影）、多事件语义、supersede/retire/archive/delete 规则、contentHash 去重、读过滤、详情/保留 |
| 同步应用/冲突 | `src/sync/apply.ts`、`src/sync/protocol.ts` | GraphStore-and-EventLog、Sync-and-P2P | 向量时钟/并发裁决/墓碑/标签 OR-set、未知事件、快照边界 |
| SyncManager | `src/sync/syncmgr/SyncManager.ts`、`PeerFrames.ts`、`convergence.ts`、`namespacePolicy.ts`、`grantPolicy.ts`、`trust.ts` | Sync-and-P2P、GraphStore-and-EventLog、Capability-Outbox-Sidecar（订阅/移出边界） | 帧序、供给裁剪、水位/ACK、快照条件、push-on-write/anti-entropy、sync-state 持久化与损坏行为、收敛诊断只读 |
| P2P/Relay/NAT/地址簿/认证 | `src/p2p/**`（`P2PNetwork.ts`、`connection/EndpointBook.ts`、`connection/RelayPolicy.ts`、`relay/RelayRole.ts`、`nat/NATTraversal.ts`、`handshake/AuthenticationHandshake.ts`、`secure/SecureChannelImpl.ts`、`transport/Libp2pProvider.ts`） | Sync-and-P2P、Architecture-Overview | 发现默认开关/白名单、relay auto/on/off 与白名单/预约上限、relay 不落图、证书链/委派、NAT 优先级、地址簿路径优先级 |
| Exchange/CMF | `src/exchange/**` | Sync-and-P2P、Memory-Read-Write-Path | CMF 版本/扩展保留/降级、适配器幂等键、导入落图路径 |
| Crypto/身份/存储加密 | `src/crypto/**`、`src/p2p/handshake/**` | Architecture-Overview、Storage-and-Recovery、Sync-and-P2P | 主密钥不离开根设备、证书链、`enc:v1:` 信封与缺密钥错误 |
| 策略/信任安全档 | `src/sync/grantPolicy.ts`、`src/sync/trust.ts` | Sync-and-P2P、GraphStore-and-EventLog（策略事件）、Home（边界摘要） | 移出作者级、恢复=信任重置、低/中/高门槛、无域级 ACL、事件类型名称 |
| 任务面/fleet | `packages/fleet/src/**`、`packages/mcp/src/task-tools.mjs` | Architecture-Overview、Home | 任务也是记忆 DAG、`causedBy` 禁环、共享记忆/同步；是否改变 29 工具计数 |

### 3.2 控制面与 capability

| 变更区域 / 触发信号 | 代表文件/符号 | 需要同步更新的 Wiki 页面 | 检查要点 |
|---|---|---|---|
| MCP 工具面/守护 | `packages/mcp/src/{tools,serve,server,admin,service-facade}.mjs`、`packages/mcp/bin/mebular.mjs` | Architecture-Overview、Memory-Read-Write-Path、Capability-Outbox-Sidecar、Home | 29 工具（13+16）是否变、stdio 单写者约束、`/mcp` `/admin/api/*` `/console` 生命周期、`memory-runtime` CLI actions 是否仍只有 6 个 |
| Capability API | `packages/mcp/src/memory-capability.mjs` | Capability-Outbox-Sidecar、Memory-Read-Write-Path、AB-C2-Status-and-L2-Boundary | 路由集合（无 outbox/reconcile mutation）、鉴权/域/写权限矩阵、请求上限、响应信封、内部对象/detail 路径、幂等包裹范围 |
| Capability 幂等账本 | `memory-capability.mjs` 的 `withIdempotency` / `IDEMPOTENCY_*` / `sanitizeLedgerEntry` | Capability-Outbox-Sidecar、AB-C2-Status-and-L2-Boundary、Memory-Read-Write-Path | 键/哈希/单飞/TTL/上限/持久化/失败 warning/缓存响应数据范围；main JSON 与 AB L2 分开 |
| 运维摘要/诊断/凭据 | `packages/mcp/src/{memory-runtime-supervisor,memory-runtime-summary,memory-runtime-diagnostics,memory-runtime-token,memory-runtime-effective}.mjs` | Capability-Outbox-Sidecar、Architecture-Overview、AB-C2-Status-and-L2-Boundary | CLI 只读摘要、无 mutation 导出/提示、token 文件 0600 与覆盖变量、预热/摘要中的 reconcile 预留字段不代表 C2.1 已实现 |
| 入口/交付面/桌面/插件 | `packages/console/**`、`apps/desktop/**`、`packages/dsh-plugin/**`、`packages/opencode-plugin/**`、`integrations/hermes/**`、`packages/skill/**`、`packages/service/**` | Architecture-Overview、Capability-Outbox-Sidecar（宿主适配/关闭生命周期）、Sync-and-P2P（宿主 spool 说明） | 宿主只做入口壳/共享 runtime；轻量默认不启动 sidecar；宿主 spool/队列不是权威；relay 无外部种子；桌面 D 门禁为计划 |

### 3.3 sidecar、outbox 与本地数据

| 变更区域 / 触发信号 | 代表文件/符号 | 需要同步更新的 Wiki 页面 | 检查要点 |
|---|---|---|---|
| Sidecar HTTP/生命周期/发现 | `packages/memory-runtime/src/sidecar/{server,main,discovery,lifecycle-gate,settlement,start-lock,config,token}.ts` | Capability-Outbox-Sidecar、Architecture-Overview、Home | `/memory-runtime/v1` 路由集合、默认 127.0.0.1:7341/回退、discovery 15s/30s、host/capability token 边界、managed/attached/manual、draining/dormant、recoveryBlocked mcp+dormant+degraded、start.lock exit 7 |
| Sidecar 本地数据/清理 | `local-layer.ts`（本地部分）、`runtime/local-store.ts`、`config.ts` | Capability-Outbox-Sidecar、Storage-and-Recovery | staging/traces/cache/policy/outbox/dead 配额与 TTL、维护周期、依赖感知清理、删除不删图、无正文日志/trace |
| Outbox 协议 C1/C1.1 | `sidecar/{outbox-rotation,local-layer,outbox-replayer,settlement,main}.ts` | Capability-Outbox-Sidecar、AB-C2-Status-and-L2-Boundary（AB 迁移） | 目录布局、常量、可执行态、rotation/lineage/reclaim 锁与 liveness、reader 心跳/arm/quiesce 限制、replay lease、recoveryBlocked、recovery 顺序、无公开 CLI outbox |
| Ingest/召回/内部对象 | `sidecar/{ingest,recall,internal-objects,capability-client,candidates,heuristic,inference}.ts` | Capability-Outbox-Sidecar、Memory-Read-Write-Path | 状态词汇（accepted/pending/queued/committed/failed/dead/degraded）、202 语义、幂等键/bodyHash、checkpoint revision/lease、context 顺序/deadline、model.source 与 off 语义、detail 保留/证据关联 |
| 宿主适配器 | OpenCode/DSH/Hermes 插件与 provider/companion | Architecture-Overview、Capability-Outbox-Sidecar、Sync-and-P2P（spool） | 同步/异步边界、host spool 有界性、关闭后不再产生沉浸式工作、fail-open 不伪造 committed |

### 3.4 未合并/设计/计划轨道

| 变更/文档 | 代表路径/来源 | 需要同步更新的 Wiki 页面 | 检查要点 |
|---|---|---|---|
| AB 分支进展（提交/合并/回退） | `feat/0.4-ab-idempotency-core`；`src/storage/{WritePermit,jsonl-format,IdempotencyL2,IdempotencyIndex,internal-objects,safe-lock,startupRecovery,canonical}.ts`、`sqlite-boot-helper.mjs`；`packages/memory-runtime/src/sidecar/safe-lock.ts`；`memory-capability.mjs` 集成 | AB-C2-Status-and-L2-Boundary、Storage-and-Recovery、Capability-Outbox-Sidecar、Memory-Read-Write-Path、Home | 未合并前保持 `【AB】`；合并后逐项复核并改为 `【main】`，删除分支专属过时说明；注意工作区复审修复可能改变行为/常量/错误码 |
| Phase 0.5 设计稿更新/定案 | 锁定设计追加稿（未随仓库分发）；sha256 当前 `28f5d527...` | AB-C2-Status-and-L2-Boundary、Capability-Outbox-Sidecar、Storage-and-Recovery、Memory-Read-Write-Path、Home | 先校验 sha256/行数/双 PASS；只写摘要与状态；不粘贴本地路径/全文；设计变更记录到待核验项 |
| C2.1/C2.2/C2.3 实现 | 未来模块（设计路径：`packages/mcp/src/reconcile-worker.mjs`、`fact-index.mjs`、`predicate-cardinality.mjs`、`memory-reconcile-planner` 等；当前**不存在**） | AB-C2-Status-and-L2-Boundary、Capability-Outbox-Sidecar、Memory-Read-Write-Path、Home、GraphStore-and-EventLog（若新增事件/概念） | 落地前保持 `【计划】`/`【设计·未实现】`；落地后更新状态矩阵、禁写清单、专用页面/段落与索引；不把设计路径写成现有符号 |
| D/Electron 发布门槛 | 锁定设计稿 §7.2/§D；无 main 代码 | AB-C2-Status-and-L2-Boundary、Home（状态行） | 区分计划与实现；L1-only 披露语义 |
| 仓库架构/设计文档 | `docs/architecture/{ARCHITECT,SURFACES,RUNTIME-COEXISTENCE}.md`、`docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.2-stability-contract_CN.md`、`docs/design/0.3.0-*`（历史契约）、`docs/limitations/LIMITATIONS_CN.md`、`docs/quality/0.4.0-memory-baseline/*` | 对应主题页、Home 核验来源 | 文档可能滞后/是历史设计：以 main 源码+锁定设计为准；W0 基线 `ea6b3aa` 早于 main，需复核；记录冲突 |

## 4. 更新流程（可执行）

1. **准备**
   - 确认当前分支为 `wiki` 且工作区干净；记录目标基线 `git rev-parse origin/main`、AB 分支 HEAD/是否合并、设计稿 sha256/行数。
   - 只读检查 main：`git show origin/main:<path>`、`git grep -n <pattern> origin/main -- <path>`；不要切分支/改 main/AB/其他分支。
2. **变更影响分析**
   - 用 §3 矩阵把源码变更映射到页面；同时检查 `Home.md` 状态基线、`_Sidebar.md` 导航、`_Footer.md` 脚注是否需改。
3. **编辑**
   - 中文为主、技术标识符保留英文；新增事实加仓库相对路径/符号引用；状态标记与正文一致。
   - 设计稿只摘要，不复制长段；不写本地绝对路径/用户名/凭据值/非公开 URL。
4. **核验**
   - 执行 §5 清单；未确认的内容写入 §7 待核验项或直接删除，不猜测。
5. **隐私预检**
   - 对新增/修改文件做扫描（见 §6）；人工复核是否含个人/环境信息。
6. **提交与推送**
   - `git add` 仅 Wiki/维护文件；commit message 说明基线/主题；`git push origin wiki`（不 force、不 PR 到 main）。
   - 需要发布官方 Wiki 时，按 §8 把页面同步到 `Mebular.wiki.git`（`master` 分支，普通 push，不 force）。
7. **汇报与发布门槛**
   - 向项目维护者汇报分支/commit/页面清单/核验来源/剩余风险；发布官方 Wiki 前必须获项目维护者确认。

## 5. 事实核验清单（每次更新逐项确认）

- [ ] 状态基线日期与 SHA 正确；AB 未合并事实未被弱化；设计稿未被写成已实现；C2/D 未被写成已上线。
- [ ] 页面所有 `【main】` 断言的符号、常量、默认值、路由、CLI actions、事件类型在 `origin/main` 存在。
- [ ] 页面所有 `【AB】` 断言确实仅来自 AB 分支可见树，并明确“在审/待合并”；未把分支测试写成通过证据。
- [ ] `StorageAdapter`/存储恢复描述与 main 源码一致：JSONL 旧操作日志、SQLite 单连接写穿透、末尾半行容忍规则、无跨实体事务/无 durable batch/无 JSONL v2；AB 的 v2 描述仅在边界标注中出现。
- [ ] 事件日志/GraphStore 顺序（先 append 再投影）、内容寻址/签名字段、墓碑与冲突规则正确；删除非物理擦除披露保留。
- [ ] MemoryService 生命周期与内容去重（per-namespace、active-only、新写、单实例锁）及 W0 已知缺口表述正确。
- [ ] Capability 路由集合、loopback+token 鉴权、幂等键/TTL/上限/缓存条件/main JSON 账本与 AB L2/设计 barrier 分开；L2 “不存正文/非权威/不同步/可丢”准确。
- [ ] sidecar 端点、发现/心跳、token 文件角色、生命周期/所有权模式、本地目录配额与 outbox C1/C1.1 常量/恢复/recoveryBlocked 与代码一致。
- [ ] `mebular memory-runtime` CLI actions 仍只有 6 个；无公开 outbox 子命令；summary 预留 reconcile 读数不代表 C2.1。
- [ ] 同步帧序、订阅语义、水位/ACK 证据、快照仅空对端/非逐事件验签/保守 upsert、反熵/收敛只读与源码一致。
- [ ] P2P 发现默认、relay 角色条件/白名单/预约上限/不落图、认证握手/证书链、地址簿与 NAT 优先级准确。
- [ ] Exchange/CMF 是交换投影不是权威、幂等导入键/旧格式双读、未知字段/类型降级准确。
- [ ] 文档与源码差异（如 ledger 缓存字段措辞）已记录, 不是静默折中。
- [ ] 隐私预检通过；未修改运行时代码/main/AB/其他分支/`docs/`；若需更新官方 Wiki 已按 §8 同步并验证渲染。
- [ ] 链接：`Home.md` 与 `_Sidebar.md` 指向的页面名与文件名一致（不含 `.md` 扩展的 Wiki 链接）。

## 6. 隐私预检（人工检查清单）

提交前逐项人工/脚本扫描 `wiki` 分支全部文件（不要只依赖自动工具）：

- 无本机绝对路径：用户主目录/系统临时目录/Windows 盘符/应用安装目录等具体前缀；占位符统一使用
  `<home>`、`<dataDir>`、`<storagePath>` 等；
- 无本机用户名、个人姓名/邮箱/主机名、非公开地址（内部 IP/内部域名/非公开仓库 URL）；
- 无真实凭据值：token、密钥、密码、证书私钥、会话 cookie、带凭据的 URL 等；技术概念
  “host token / capability token / 凭据文件”可保留，但不得出现真实值或示例值；
- 无未公开设计稿本地路径、无环境日志/诊断原文、无外部工具输出粘贴；
- 设计稿引用只用公开元信息（标题、日期、行数、双 PASS、sha256）；
- 使用 `git diff --cached --name-only` 核对只新增/修改 Wiki 与维护文件，未触碰运行时代码/main/AB/其他分支。

## 7. 待核验项 / 已知文档冲突（滚动更新）

| # | 项目 | 当前处理 | 后续触发条件 |
|---|---|---|---|
| 1 | AB 分支 HEAD `5cf2f280` 工作区仍在复审修复，提交/行为可能变动；截至基线 origin 无同名远端分支 | Wiki 标记 `【AB】在审/待合并`；只记录可见树模块/状态 | AB 合并或产生新 HEAD 后逐页复核并更新矩阵/状态 |
| 2 | Phase 0.5 锁定设计稿未随仓库分发且含 AB/C2 未实现契约（barrier、proof/nonce、reintent 事务/自动触发、worker、FactIndex、planner 等） | 只摘要边界/要点，标注 `【设计·未实现】`；不复制全文/路径 | AB/C2 各阶段落地时逐项对照实现与设计，记录差距 |
| 3 | W0 基线 `ea6b3aa` 早于 main `44ead0ae`（C1/C1.1/#400）；部分 W0 缺口已变化（如 outbox 同 ID 异体已被 C1.1 definition fence 修复） | 本 Wiki 主要路径按 main 源码重新核对；W0 的缺口/边界仅作交叉证据，涉及 C1/C1.1/#400 的结论按 main 修正（outbox 同 ID 定义围栏已更新） | 每次 main 大改后重跑/复核 W0 相关不变量，必要时标注“旧基线” |
| 4 | `docs/guides/MEMORY_RUNTIME_CN.md` 称幂等账本“最小响应字段”；`docs/design/0.3.2-stability-contract_CN.md` 披露可能保留完整响应/对象视图 | 按 main 代码（脱敏缓存响应的 `data`，24h/5000，本地不同步）并同时引用稳定性披露 | AB L2 迁移后更新披露：L2 仅收据元数据；旧 JSON 只一次性迁移 |
| 5 | main `memory-runtime-summary.mjs` 已读 `reconcile/`、`outbox/reintent*` 并给出未来式自动维护 warning，但 C2.1 未实现 | Wiki 明确“预留只读投影不等于实现”；禁止据摘要宣称自动维护 | C2.1 落地后重写摘要/C2 状态与页面 |
| 6 | 事件→投影崩溃窗口（先 append 后 put）在 main 无启动修复；AB 有 startup recovery 初版、设计有两阶段 scan/apply | Wiki 在读写路径/存储恢复页记为 main 限制、AB/设计为未实现边界 | AB 合并后复核恢复实际语义与测试证据 |
| 7 | `docs/architecture/ARCHITECT.md` 属稳定架构文档但可能随 release 更新（如交付面包发布细节） | 采用其分层/约束，不记录发布数字；发布状态以 README/CHANGELOG 为准 | ARCHITECT.md 改动时同步 Overview/Home 来源 |
| 8 | GitHub Wiki 已初始化并发布到 `Mebular.wiki.git`（`master` 分支） | `wiki` 分支为内容源；官方 Wiki 页面由同步流程更新 | 每次更新 `wiki` 分支后按 §8 同步官方 Wiki，并做隐私预检/链接检查 |
| 9 | 本 Wiki 维护未运行产品测试 | 不声称测试通过；只引用源码/文档存在性 | 若任务要求实测，应在 main/AB 对应分支独立执行并记录证据，不混入 Wiki 分支代码 |

## 8. 同步到 GitHub Wiki（官方站点更新流程）

1. 项目维护者确认发布范围与版本（首次发布已完成；后续更新保持确认流程）；
2. 在 `wiki` 分支完成最终事实核验 + 隐私预检，确认 `Home.md`/`_Sidebar.md`/`_Footer.md` 基线一致；
3. 克隆/更新 `Mebular.wiki.git`（默认分支 `master`，独立于 main 仓库）；将 `wiki` 分支根目录下的
   `*.md` 页面（含 `_Sidebar.md`/`_Footer.md`）同步到 wiki 仓库根目录，保留其历史；
4. 检查站内链接（Wiki 链接不带 `.md` 扩展）、Mermaid/代码块渲染与移动端宽度；
5. 以说明来源分支与基线的 commit 提交并普通 `push`（不 force）；发布后把 commit/基线记录到本文件 §2，
   并验证 `https://github.com/Windsander/Mebular/wiki` 页面可访问。
