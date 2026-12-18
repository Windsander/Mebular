# 状态与路线图
<!-- wiki-meta {"id":"Status-and-Roadmap","audience":["human","agent"],"status":"mixed","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["src/storage/StorageAdapter.ts","packages/mcp/src/reconcile-coordinator.mjs","packages/mcp/src/fact-index.mjs","packages/mcp/src/fact-resolve.mjs","ROADMAP_CN.md"],"related":["Architecture-Overview","Capability-API-and-Sidecar","Outbox-and-Recovery","Limitations-and-Security"]} -->
> 状态：main 现状与计划分项 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页是全站唯一的实现状态总表。其他页面只描述本主题并链接回来，不复制第二份状态矩阵。这里的“main”指源码基线，不等同于 release 或产品测试结论。

## 1. 当前基线

| 项 | 值 |
|---|---|
| 只读源码基线 | `origin/main` = `adf0bddde99821da174fcfe700d09a53b429647c` |
| Wiki 内容起点 | `origin/wiki` = `fe2d2e68e83c0c8caa8b11d50a1b12c17e25f0e2` |
| 核验日期 | 2026-12-18 |
| 证据方式 | `git show` / `git grep` / `git ls-tree` 只读源码与公开文档核验 |
| 不在本页推断 | 产品测试通过、发布完成、性能或质量 SLA |

## 2. main 已合入能力

| 工作包 / 合并点 | main 证据 | 当前可用架构结论 |
|---|---|---|
| C1 #396 `58cb9910` | sidecar outbox lineage、rotation、reader 类型与路径 | outbox 支持 lineage 轮换和 reader 协调 |
| C1.1 #399 `7e8bb00e` | outbox codec/mutations、锁与恢复 | 同 ID definition fence、reader 生命周期和恢复得到加固 |
| Cleanup #400 `44ead0ae` | `packages/mcp/bin/mebular.mjs` | `memory-runtime` 只保留 `status/start/stop/restart/logs/doctor`，无公开 outbox 子命令 |
| AB #401 `ebd72b0a` | `src/storage/WritePermit.ts`、`StorageAdapter.ts`、`jsonl-format.ts`、`startupRecovery.ts`、`IdempotencyL2.ts` | 显式写授权、durable batch、JSONL v2、SQLite boot/consistent read、两阶段启动恢复、L1/L2 与 graph marker/opRecord 已是 main |
| C2.1 #408 `f2f6ee10` | `packages/mcp/src/reconcile-{supervisor,worker,coordinator,barrier}.mjs`、sidecar `outbox/reintent.ts` | 受监督 worker、私有 IPC、maintenance fence、durable capability barrier、自动结算/re-intent 与本地 conflict terminal 已是 main |
| C2.2 #409 `adf0bddd` | `packages/mcp/src/fact-{index,runtime,resolve,reconcile-job}.mjs`、`predicate-cardinality.mjs`、`src/memory/conflict-projection.ts` | 有界 FactIndex、只读 `/facts/resolve`、cardinality registry、ConflictProjection 与 fact conflict job/marker 已是 main |

### 不变的行为边界

- C2.1/C2.2 不自动退休、替代或删除记忆事实；冲突通过 sides、provenance、warnings 和本地 marker 保持可见。
- `/facts/resolve` 只读，不写图、事件、outbox、L2 或 job/marker；FactIndex 非权威、可重建、不落盘。
- L2 与 barrier 都是本机 SQLite 数据，不参与同步；L2 可丢，barrier 独立，不与图存储 `SqliteStorage` 混同。
- durable batch 原子性不消除 500 ops / 1 MiB 上限，也不把长导入/快照变成单一全局事务。

## 3. 计划与后续边界

| 专项 | 基线核验结果 | 写作边界 |
|---|---|---|
| C2.3 reconcile planner | 在 `src/**`、`packages/**` 未检出 `MemoryReconcilePlanner` 或 `BoundedPlannerQueue` | 标为计划；现有 `InterventionPlannerQueue` 与 fleet `TaskPlanner` 是不同组件 |
| D / Electron + L2 门禁 | 在桌面与相关运行时代码未检出 `--allow-l1-only`、`better-sqlite3` 或 C2.3/D 专项符号 | 仅将原生 SQLite 可用性披露/共享发布门禁列为计划；Electron 桌面壳本身已存在 |
| 根密钥轮换与恢复 | `docs/limitations/LIMITATIONS_CN.md`、`ROADMAP_CN.md` 仍列为边界/探索 | 不承诺时间或实现形态 |
| 记忆域生命周期 | 普通删除与 handoff/purge 已存在；全网“删除域”仍属探索 | 不把本机清理写成全域删除 |
| 混合版本兼容 | greenfield 仍是当前约束，兼容性是探索主题 | 未知事件可入日志不等于混版支持 |

```mermaid
flowchart LR
  subgraph Main["main 现状（实线）"]
    C1["C1 / C1.1"] --> AB["AB #401"]
    AB --> C21["C2.1 #408"]
    C21 --> C22["C2.2 #409"]
  end
  subgraph Planned["计划（虚线，未在基线检出）"]
    C23["C2.3 planner（计划）"]
    D["D SQLite 门禁专项（计划）"]
  end
  C22 -.后续专项.-> C23
  C22 -.后续专项.-> D
```

实线只表示源码合入顺序；虚线节点是计划，不参与 main 能力描述。

## 4. 阅读与更新规则

1. 新能力先在本页登记基线、合并点和源码证据，再更新主题页。
2. “文件存在”不足以证明接线或默认启用；需要继续核对组合根、调用路径和配置。
3. “未检出”只覆盖列出的基线、路径和符号，不能扩张为对整个产品的否定。
4. 公开产品方向见 `ROADMAP_CN.md`；版本发布信息见 `CHANGELOG.md`。本页不复制发布日期或实时项目看板。

## 关联页面与核验来源

- [架构总览](Architecture-Overview) · [存储与恢复](Storage-and-Recovery) · [Capability API 与 Sidecar](Capability-API-and-Sidecar) · [Outbox 与恢复](Outbox-and-Recovery)
- `src/storage/{StorageAdapter,WritePermit,jsonl-format,startupRecovery,IdempotencyL2}.ts`
- `packages/mcp/src/{reconcile-supervisor,reconcile-worker,reconcile-coordinator,reconcile-barrier,fact-index,fact-runtime,fact-resolve,fact-reconcile-job,predicate-cardinality}.mjs`
- `src/memory/conflict-projection.ts`
- `packages/mcp/bin/mebular.mjs`
- `ROADMAP_CN.md`、`docs/limitations/LIMITATIONS_CN.md`
