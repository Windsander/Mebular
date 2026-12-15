# Mebular 架构志

Mebular 是一套**本地优先的跨设备记忆与任务协作层**：不把记忆托管到中心服务，每台机器运行一个守护，
由守护持有身份、网络、同步与信任；Agent、fleet、控制台只是这个守护的客户端。

本 Wiki（`Mebular Wiki` 内容源）由「架构志」专精会话长期维护，目标是**持续梳理整体框架、核验事实、区分实现状态**。
它不是发布说明，也不替代仓库内的规范文档；发布版本与用户可见行为以仓库 `README_CN.md`、`CHANGELOG.md` 为准。

## 当前状态基线（2026-12-15）

| 轨道 | 位置 / 版本 | 状态 | 说明 |
|---|---|---|---|
| **main** | `origin/main` `44ead0ae` | ✅ 已合入 | 包含 C1（`#396`）、C1.1（`#399`）与 Cleanup（`#400`） |
| **AB** | 分支 `feat/0.4-ab-idempotency-core`，HEAD `5cf2f280` | 🧪 在审 / 待合并 | 从 `44ead0ae` 起步，工作区仍在复审修复中；**未合并到 main** |
| **Phase 0.5 设计** | 私有锁定设计追加稿（2026-12-15，1377 行，双 PASS，sha256 前缀 `28f5d527`） | 📐 已锁定 / **未实现** | AB/C2 的实现契约；取代旧设计稿冲突部分；不在仓库内 |
| **C2** | C2.1 / C2.2 / C2.3 / D | 🗓️ 计划 | 尚未实现；不要写成已上线能力 |

> 本 Wiki 的源内容存放在 `wiki` orphan 独立分支（类似 `site` / `bench`），**不合并到 main**。
> 当前**尚未发布/覆盖 GitHub Wiki 站点**，待 Chief/用户确认后再决定是否发布。

### 状态标记约定

全站统一使用以下标记，读者可据此判断一个能力“是否真的存在”：

- **【main】** 已在 `origin/main` 实现。
- **【AB】** 仅在 `feat/0.4-ab-idempotency-core` 分支实现，正在复审/修复，尚未合并，代码可能继续变化。
- **【设计·未实现】** 仅存在于 2026-12-15 锁定的 Phase 0.5 设计追加稿，尚未落地为代码。
- **【计划】** C2.1 / C2.2 / C2.3 / D 等后续实现计划，未实现。

## 阅读路线

**第一次了解 Mebular**

1. [架构总览](Architecture-Overview) — 分层、进程、组件职责与权威边界
2. [GraphStore 与 EventLog](GraphStore-and-EventLog) — 事件日志是单一事实源，图是物化视图
3. [记忆读写路径](Memory-Read-Write-Path) — 写入如何成为事件、读取如何召回、生命周期语义
4. [存储与恢复](Storage-and-Recovery) — JSONL / SQLite 适配器与重启恢复
5. [同步与去中心化网络](Sync-and-P2P) — 向量时钟、订阅水位、P2P / relay / exchange
6. [Capability 幂等、Outbox 与 Sidecar](Capability-Outbox-Sidecar) — 双进程边界、幂等与持久重放
7. [AB / C2 状态边界与 L2 SQLite](AB-C2-Status-and-L2-Boundary) — 未合并与未来能力边界、L2 缓存规则

**核对状态或准备更新 Wiki**

- [Wiki 维护指南](Maintenance-Guide) — 更新流程、隐私预检、核验清单
- [MAINTENANCE](MAINTENANCE) — 源码变更 → Wiki 页面覆盖矩阵与详细维护说明（分支内源文件）

## 页面索引

| 页面 | 内容 |
|---|---|
| [架构总览](Architecture-Overview) | 设计约束、五层运行时/交付分层、进程与组件、装配顺序、权威层级 |
| [记忆读写路径](Memory-Read-Write-Path) | 写入管线、读取/召回管线、幂等与去重、生命周期（supersede/retire/archive/delete）、事件化多步写入 |
| [GraphStore 与 EventLog](GraphStore-and-EventLog) | 事件结构/签名/内容寻址、图模型、冲突应用规则、墓碑与保留 |
| [存储与恢复](Storage-and-Recovery) | `StorageAdapter`、JSONL 操作日志、SQLite 适配器、启动恢复、数据目录、AB 的 v2 变更边界 |
| [同步与去中心化网络](Sync-and-P2P) | SyncManager 帧序与水位、信任/订阅、快照、P2P/relay/NAT、Exchange/CMF、三类“队列”辨析 |
| [Capability 幂等、Outbox 与 Sidecar](Capability-Outbox-Sidecar) | `/internal/memory/v1`、`/memory-runtime/v1`、capability 幂等账本、sidecar outbox C1/C1.1、生命周期与清理 |
| [AB / C2 状态边界与 L2 SQLite](AB-C2-Status-and-L2-Boundary) | main / AB / 设计 / C2 对照表、L2 仅本机缓存边界、AB 模块清单、Phase 0.5 锁定要点、待核验项 |
| [Wiki 维护指南](Maintenance-Guide) | 维护原则、更新流程、隐私预检与事实核验清单、发布门槛 |
| [MAINTENANCE](MAINTENANCE) | 维护矩阵源文件：源码区域 → 必须同步的页面、更新流程、核验清单、待核验项 |

## 一句话架构

```text
宿主 / Agent / 控制台 / CLI / MCP 客户端
        │  公共 MCP(29 工具) / Admin / Console          │  宿主 API(/memory-runtime/v1)
        ▼                                                ▼
  MCP daemon runtime（唯一图写入者）  ◄── capability API ──  Memory Runtime sidecar（独立进程）
        │                              /internal/memory/v1         │
        ▼                                                          ▼
  MemoryService → GraphStore → EventLog → StorageAdapter     本机过程数据 staging /
        │                                                      cache / traces / outbox
        ▼
  SyncManager → P2P / 信任与订阅 → 其他设备
```

四条设计约束（详见 [架构总览](Architecture-Overview)）：**一机一节点一守护**；**事件日志是单一事实源**；
**远程面只有记忆通道**；**greenfield 边界（所有设备同版本，无混版兼容层）**。

## 全站都要守住的边界

- **权威是图 / 事件日志 / outbox 协议**，不是 sidecar 缓存、宿主 spool、同步水位文件，也不是 L2 幂等缓存。
- **sidecar 不写图**：所有持久记忆、详情、Compact、Checkpoint、SelfRecord 都通过 MCP capability API 进入
  `GraphStore` / `EventLog`，再随现有事件同步；sidecar 本地只保留 staging / traces / cache / outbox / 模型 / 配置。
- **main 没有 L2 SQLite**：main 的 capability 幂等账本是本地 JSON 账本（`capability-idempotency.json`，24h / 5000 条），
  不同步。**L2 SQLite 已有 AB 分支初版，Phase 0.5 设计锁定其最终边界**：仅本机幂等收据缓存，不存正文、不是权威、
  不参与同步。设计中的独立 durable capability-side barrier 不属于 L2 缓存，也未实现。
- **main 没有 JSONL v2、WritePermit、跨实体 durable batch 事务、graph marker / opRecord / `internal_object_op`、
  FactIndex、`/facts/resolve`、自动 reconcile/re-intent**；这些属于 AB 分支（部分）或 Phase 0.5 设计或 C2 计划，
  必须标注状态，不能写成现状。
- **删除不是物理擦除**：删除写墓碑并随事件同步；历史事件/节点版本、对端副本、outbox、宿主自有副本都可能保留内容。

## 核验来源（仓库相对路径）

本 Wiki 的 main 事实以 `origin/main@44ead0ae` 的代码为准，并与以下仓库文档交叉核对：

- `docs/architecture/ARCHITECT.md`、`docs/architecture/SURFACES.md`、`docs/architecture/RUNTIME-COEXISTENCE.md`
- `docs/guides/MEMORY_RUNTIME_CN.md`、`docs/design/0.3.2-stability-contract_CN.md`
- `docs/design/0.3.0-memory-runtime-contract-v2.md`、`docs/design/0.3.0-mcp-capability-api.md`、`docs/design/0.3.0-memory-runtime-sidecar.md`
- `docs/limitations/LIMITATIONS_CN.md`
- `docs/quality/0.4.0-memory-baseline/`（W0 调用图/不变量/基线；其基线 SHA 早于 `44ead0ae`，关键路径已按 main 复核并修正过时缺口）
- 源码：`src/**`、`packages/mcp/src/**`、`packages/memory-runtime/src/**`
- AB 分支可见树 `feat/0.4-ab-idempotency-core@5cf2f280`（仅用于标注“AB 在审”，不代表最终合并内容）
- 私有锁定设计追加稿 `Capability Idempotency L2 — Phase 0.5 Design Addendum`（2026-12-15；不在仓库）

> 发现文档与源码冲突时，以 **main 源码 + 最终锁定设计稿** 为准，并在 [MAINTENANCE](MAINTENANCE) 的“待核验项”中登记。
