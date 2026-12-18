# Agent 入口
<!-- wiki-meta {"id":"Agent-Entry","audience":["agent","human"],"status":"guide","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["docs/architecture/ARCHITECT.md","CONTRIBUTING.md","SECURITY.md"],"related":["Principles-and-Invariants","Glossary","Maintenance-Guide"]} -->
> 状态：指南 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页给 Agent 一套可重复的阅读与核验顺序。Wiki 是源码的导航，不是独立事实源；任何影响代码、数据或状态判断的动作都要回到指定基线核验。

## 1. 先读执行顺序

```mermaid
flowchart LR
  Task["识别任务"] --> Meta["读 wiki-meta"]
  Meta --> Principles["读不变量"]
  Principles --> Topic["读主题页"]
  Topic --> Source["git show / git grep 核验"]
  Source --> Decision{"证据一致？"}
  Decision -->|是| Act["在授权边界内执行"]
  Decision -->|否| Register["登记冲突并升级"]
```

1. 读[准则与不变量](Principles-and-Invariants)，确定权限、写入、删除和状态红线。
2. 读目标页 H1 下的 `wiki-meta`：确认 `baseline`、`verified`、`status`、`sources` 和 `related`。
3. 按任务类型读主题页，再用源码路径和符号做只读核验。
4. 证据不足就缩小结论；文档冲突就记录到 [MAINTENANCE](MAINTENANCE)，不要猜测或编造测试证据。

## 2. 按任务选择页面

| 任务 | 阅读顺序 |
|---|---|
| 修改记忆写入或生命周期 | Principles-and-Invariants → Memory-Read-Write-Path → GraphStore-and-EventLog → Storage-and-Recovery |
| 修改事件、冲突或同步 | GraphStore-and-EventLog → Sync-and-P2P → Storage-and-Recovery → Limitations-and-Security |
| 修改 capability 或 sidecar | Capability-API-and-Sidecar → Outbox-and-Recovery → Memory-Read-Write-Path |
| 修改 durable storage、启动或恢复 | Storage-and-Recovery → Memory-Read-Write-Path → GraphStore-and-EventLog |
| 修改订阅、设备信任或安全边界 | Limitations-and-Security → Sync-and-P2P → Principles-and-Invariants |
| 判断某能力是否存在 | Status-and-Roadmap → 对应主题页 → `origin/main` 符号核验 |
| 更新 Wiki | Maintenance-Guide → MAINTENANCE → 受影响主题页与导航 |

## 3. 元数据读取契约

每页 H1 后都有一行隐藏 HTML 注释，形态如下；解析时取 `wiki-meta` 后的完整 JSON，不要把人类可见状态行当 JSON。

```json
{
  "id": "Page-Slug",
  "audience": ["human", "agent"],
  "status": "main",
  "baseline": "adf0bddde99821da174fcfe700d09a53b429647c",
  "verified": "2026-12-18",
  "sources": ["src/mebular.ts"],
  "related": ["Architecture-Overview"]
}
```

- `status=main|mixed`：页面含 main 事实；`mixed` 还含明确分隔的设计/计划内容。
- `status=design|planned`：不能据此推断实现存在。
- `status=guide|maintainer`：流程或维护资料，不是运行时契约。
- `baseline` 是源码核验点，不是发布版本号。基线过期时先刷新，不沿用旧结论。

## 4. 只读源码核验模板

```bash
git fetch origin main
git rev-parse origin/main
git show origin/main:src/storage/StorageAdapter.ts
git grep -n 'commitDurableBatch' origin/main -- 'src/**' 'packages/**'
git grep -n 'MemoryReconcilePlanner\|BoundedPlannerQueue' origin/main -- 'src/**' 'packages/**'
```

使用规则：

- 路径与符号必须同时核对；只有分支名、提交标题、测试文件名或摘要字段不足以证明行为。
- “未检出”只能限定为“在该基线、这些路径和这些符号下未检出”，不能扩展成对整个产品的否定。
- 旧分支和历史报告只用于追溯，不覆盖当前 main。设计稿只引用元信息与摘要，不复制全文。

## 5. 禁止事项与冲突升级

- 不把设计、计划、旧 AB 分支或本地工作树写成 main 现状。
- 不声称运行过实际未运行的产品测试，不把测试存在当通过证据。
- 不用 Wiki 编辑任务修改产品代码、main 或其他产品分支；不在 Wiki 分支新增运行时 `docs/`。
- 不写真实凭据、本机绝对路径、个人环境信息或非公开 URL。
- 不绕过 `WritePermit`、capability 或守护边界直接写图；不把逻辑 Agent ID 当认证。
- 遇到冲突时记录：实际 SHA、页面、冲突表述、双方源码/文档路径、已核验范围和剩余风险，再交给维护者决策。

## 6. 最小完成报告

```text
基线：<完整 origin/main SHA>
范围：<页面/符号/路径>
证据：<源码与公开文档相对路径>
结论：<main / 设计 / 计划 / 无法确认>
风险：<未核验项、文档差异、渲染或发布待办>
```

## 核验来源

- `docs/architecture/ARCHITECT.md`
- `CONTRIBUTING.md`
- `SECURITY.md`
- `SEALING.md`
