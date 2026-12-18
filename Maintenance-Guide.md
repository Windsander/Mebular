# Wiki 维护指南
<!-- wiki-meta {"id":"Maintenance-Guide","audience":["maintainer","agent","human"],"status":"guide","baseline":"adf0bddde99821da174fcfe700d09a53b429647c","verified":"2026-12-18","sources":["CONTRIBUTING.md","docs/architecture/ARCHITECT.md","SECURITY.md"],"related":["MAINTENANCE","Agent-Entry","Status-and-Roadmap","Diagrams"]} -->
> 状态：指南 · 内容基线：`origin/main@adf0bddd` · 核验：2026-12-18

本页说明如何维护架构 Wiki。完整页面清单、源码覆盖矩阵和已知文档差异见 [MAINTENANCE](MAINTENANCE)。

## 1. 内容与分支边界

- Wiki 内容源位于仓库 `wiki` orphan 分支，只保存根目录 Wiki 页面与维护 Markdown；不合并到 main，不在 main 新增 `docs/`，不改运行时代码。
- 执行者应从 `origin/wiki` 建独立工作分支；对 `origin/main` 只做 `git show`、`git grep`、`git ls-tree` 等只读核验。
- 提交、集成和官方发布是三个独立步骤。只有获授权的维护者才能更新 `origin/wiki` 或同步 `Mebular.wiki.git`；执行者不得自行 force push、开 PR 到 main 或发布官方 Wiki。
- Graphify 等额外图谱工具不属于当前流程；不要顺带安装依赖、修改 CI/hooks 或引入生成产物。

## 2. 更新顺序

```mermaid
flowchart LR
  Fetch["fetch 并记录 main SHA"] --> Audit["只读源码核验"]
  Audit --> Matrix["按覆盖矩阵选页"]
  Matrix --> Edit["编辑正文 / 图 / metadata"]
  Edit --> Check["链接 / JSON / 围栏 / 隐私 / diff"]
  Check --> Commit["提交独立 Wiki 分支"]
  Commit --> Review["维护者复核"]
  Review --> Publish["确认后同步官方 Wiki"]
```

1. **锁定基线**：`git fetch origin main wiki`，记录完整 `origin/main` 与 `origin/wiki` SHA。不要把旧本地产品分支当事实来源。
2. **只读核验**：同时核对符号、路径和实际接线。提交标题、测试文件、预留摘要或设计名都不能单独证明现状。
3. **影响分析**：按 [MAINTENANCE](MAINTENANCE) 的覆盖矩阵选择页面；状态变化先改 [Status-and-Roadmap](Status-and-Roadmap)，再改主题页。
4. **编辑**：保留既有 slug；新增页面同步 Home、_Sidebar、Diagrams 和页面清单。每页只讲本主题，不复制全站状态表。
5. **自检与提交**：完成本页清单，`git diff --check`，只 stage Wiki Markdown，在独立分支写清晰 commit。
6. **复核与发布**：报告基线、commit、页面清单、逐页来源、冲突和未核验项；由维护者决定集成与官方发布。

## 3. 每页统一规范

内容页（Home、准则层、知识层、状态与维护页）H1 后立即放置一行隐藏注释，JSON 必须可解析：

```text
<!-- wiki-meta {"id":"Page-Slug","audience":["human","agent"],"status":"main","baseline":"<full-sha>","verified":"YYYY-MM-DD","sources":["repo/relative/path"],"related":["Related-Page"]} -->
```

随后写人类可见状态行：

```text
> 状态：main 现状 · 内容基线：origin/main@<short-sha> · 核验：YYYY-MM-DD
```

规则：

- `status` 只使用 `main | mixed | design | planned | guide | maintainer`。
- `baseline` 使用完整 main SHA；`verified` 是实际核验日期。
- `sources` 使用仓库相对路径，不写本机路径、外部私有地址或无法核验的“当前分支”。
- `related` 和正文 Wiki 链接使用不带 `.md` 的 slug。
- 正文包含定位/边界、主题内容、至少一个 Mermaid 图、关联页面与核验来源。
- main 用实线；设计/计划用虚线并显式标注，必要时独立泳道。节点约 15 个以内。
- 旧 URL 用简短 landing stub 指向新页，不在 stub 复制正文或旧状态表。
- `_Sidebar.md` 与 `_Footer.md` 是 GitHub Wiki 的特殊导航页：保留隐藏 `wiki-meta` 与简洁导航/脚注，不放大段状态块或 Mermaid 图，避免在每个页面重复占用视觉空间。

## 4. 状态与证据纪律

| 状态 | 写作方式 | 禁止 |
|---|---|---|
| main | 写指定基线的源码行为，附路径/符号 | 用 release、分支名或测试存在替代源码证据 |
| 设计 | 只写元信息与必要摘要，明确不是当前实现 | 复制全文、把设计路径写成已存在模块 |
| 计划 | 写清范围和未核验边界 | 把局部未完成扩张成整个子系统不存在 |
| 指南/维护 | 描述阅读、维护、发布流程 | 把流程步骤写成产品运行时能力 |

事实优先级为：**当前 main 源码 → 当前公开规范文档 → 历史设计/报告**。发现冲突时按 main 修正 Wiki，并在 MAINTENANCE 登记；不能静默调和，也不能把 Wiki 编辑写成产品测试。

“未检出”必须带基线、路径和符号范围。例如 C2.3 的专项 planner 未检出，不代表 sidecar intervention planner 或 fleet TaskPlanner 不存在。

## 5. 自检清单

### 内容与来源

- [ ] 所有 main 事实已核对 `origin/main` 的符号、路径与组合根/调用路径。
- [ ] AB、C2.1、C2.2 不再被描述为未合并或计划；C2.3/D 只保留准确、有限的计划边界。
- [ ] `WritePermit`、durable batch、JSONL v2、SQLite boot、L2、barrier、FactIndex 与 `/facts/resolve` 的表述不与旧基线混合。
- [ ] 普通删除 tombstone 与 namespace purge、本地 committed 与远端 ACK、L2 与图 SQLite/barrier 均区分清楚。
- [ ] 没有“测试文件存在所以测试通过”或“源码合入等于已发布”的表述。

### 结构与渲染文本

- [ ] 目标页面全部存在；旧 slug stub 可点击；Home/_Sidebar/_Footer 链接有效且不带 `.md`。
- [ ] 每页恰好一个可解析 `wiki-meta`，字段合法、ID 与文件名一致、baseline 全站一致；`_Sidebar`/`_Footer` 保持简洁导航/脚注。
- [ ] Mermaid/其他代码围栏成对；图类型为 flowchart、sequenceDiagram 或 stateDiagram-v2。
- [ ] 计划节点用虚线并标注；sidecar/worker 没有直接连到权威 storage 的错误边。
- [ ] Home 保持入口页而非另一份状态长表；Diagrams 索引覆盖新增/改名的图。

### 隐私与差异

- [ ] 无本机绝对路径、用户名、真实凭据、个人环境日志或非公开 URL；逻辑路径统一用 `<home>`、`<dataDir>`、`<storagePath>`。
- [ ] 未公开设计材料只引用元信息与摘要，不复制全文。
- [ ] `git diff --check` 通过；`git status` 只显示预期 Wiki Markdown；没有 CI/hooks/依赖或产品代码变化。
- [ ] 产品测试与官方 GitHub Wiki 渲染未执行时，报告明确列为待办，不声称完成。

## 6. 官方 Wiki 发布门槛

只有维护者确认内容、基线和发布范围后才执行 [MAINTENANCE](MAINTENANCE) 的同步流程。发布前必须再次完成隐私预检和站内链接检查；发布后逐页检查 HTTP 可访问性、Mermaid、Home、Sidebar 与 Footer，并记录官方 Wiki commit。普通 push，不 force。

## 关联页面与核验来源

- [MAINTENANCE](MAINTENANCE) · [Agent 入口](Agent-Entry) · [状态与路线图](Status-and-Roadmap) · [Diagrams](Diagrams)
- `CONTRIBUTING.md`
- `docs/architecture/ARCHITECT.md`
- `SECURITY.md`
