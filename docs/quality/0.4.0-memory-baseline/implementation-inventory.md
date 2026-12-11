# W0-C · 代码 / 文档 / 测试差异清单

- **基线**：`origin/main@ea6b3aa766deb7c8aaf63ddf673fa97229096397`
- **审计方式**：静态只读审查；本次**未运行任何测试**，所以“测试缺失/有测试”均指当前仓库源码，不是新测试结果。
- **严重度**：**高** = 会改变 W1 对照、生命周期正确性或可靠性结论；**中** = 可观测性/局部契约错误或重要测试缺口；**低** = 文档/诊断精度问题。
- **W1 阻塞口径**：指在 W1 依赖该项作为基线、对照或正确性前提时必须先冻结/修复；不是替 Chief 宣布整个项目停止。

## 1. 强制盘点项

### C-01 · `history()` 是否过滤 retired episode

- **代码位置**：`src/memory/MemoryService.ts:L1534-L1568`；底层 `src/memory/MemoryStore.ts:L306-L339`；capability 投影 `packages/mcp/src/memory-capability.mjs:L5540-L5585`。
- **当前行为**：**不过滤 retired/lifecycle-inactive conversation episode**。`history()` 调 `listByType('episode')`，后者只默认排除 deleted/internal/archived；随后只筛 `episodeType=conversation`、domain/session/time/topic。`includeHistory` 没有被读取，capability 也不转发它。
- **文档口径**：`docs/limitations/LIMITATIONS.md:L77-L80` 的“superseded and retired records are excluded from default query/search/profile/skills reads”没有列 history，因此严格说未直接承诺 history；但 retire 的一般“默认不召回”表述容易被理解为包括 history。
- **测试现状**：`tests/memory/lifecycle.test.ts:L74-L108` 只验证 deleted episode 从 history 消失；`tests/memory/p1b2-lifecycle-closure.test.ts:L42-L258` 测 retired non-conversation episode 的 query/listRecords，不覆盖 `history()`。**缺 retired conversation + history 正/反例。**
- **严重度 / 阻塞 W1**：**高 / 是**（只要 W1 的 temporal/follow-up/history 通道或 retire 语义进入基线）。

### C-02 · archive 重复调用是否重复发事件

- **代码位置**：`src/memory/MemoryService.ts:L1634-L1680`；`src/core/GraphStore.ts:L79-L115`。
- **当前行为**：**会。** 没有 same-state guard；live non-internal 节点每次都会 `updateNode`。重复 `archive(true)` 刷新 `archivedAt` 并发新 `node_updated`；重复 `archive(false)` 即使本来无 archivedAt 也发新事件。capability 的 Idempotency-Key 在账本有效时可挡重放，但不改变 core 语义。
- **文档口径**：工具描述强调可逆/无损，没有声明 core same-state event idempotency；不得把 delete/retire 的幂等类推到 archive。
- **测试现状**：`tests/memory/lifecycle.test.ts:L110-L153` 和 `tests/mcp/memory-capability-write.test.mjs:L2003-L2036` 只走一次 archive + 一次 unarchive；没有同状态重复调用 event-count 断言。
- **严重度 / 阻塞 W1**：**中 / 条件阻塞**：W1 若审计事件数、重放、同步流量则阻塞；纯答案质量臂仍需记录该风险。

### C-03 · active fact 的 `validTo` 是否可延长

- **代码位置**：`src/memory/MemoryService.ts:L2451-L2477`；`src/memory/MemoryStore.ts:L351-L384`；`packages/mcp/src/memory-capability.mjs:L3522-L3550`。
- **当前行为**：**可以。** 只在 `currentValidTo <= Date.now()` 且新值更大时抛 `temporal_resurrection/conflict`。一个仍 active、finite `validTo` 的 fact 可改成更晚 finite 时间；GraphStore 不再检查 shrink-only。
- **文档口径**：core/store/capability 注释均称“只能结束/缩短”，与代码不一致。
- **测试现状**：`tests/mcp/memory-capability-write.test.mjs:L1933-L1977` 覆盖关闭 open fact、同值幂等、已结束后重开；**未测 active finite window 延长**。
- **严重度 / 阻塞 W1**：**高 / 是**（temporal/lifecycle ground truth 必须先定口径）。

### C-04 · episode/observation 是否只能 new+retire；supersede 是否仅 fact

- **代码位置**：content guard `src/memory/MemoryService.ts:L2442-L2450`、`packages/mcp/src/memory-capability.mjs:L3465-L3475`；fact-only supersede `MemoryService.ts:L2539-L2574`、capability `memory-capability.mjs:L2737-L2756,L2791-L2797`。
- **当前行为**：supersede **仅 fact/preference**，replacement 也须 active fact。episode/observation 的整体 content 不可更新；**内容纠正**只能走新建 + retire（或另行 archive/delete），不能说它们“所有操作只有 new+retire”，因为 metadata/tag 更新、archive、delete 仍存在。
- **文档口径**：`src/memory/MemoryService.ts:L2442-L2449`、capability 注释和 `docs/design/0.3.9-retrieval-architecture_CN.md:L318-L326` 写“new episode/observation + supersede/retire”，其中 supersede 分支当前不存在。
- **测试现状**：`tests/memory/write-lifecycle.test.ts:L596-L624` 证明 content immutable 且 metadata/tags 可改；`p1b2-lifecycle-closure.test.ts:L123-L258` 证明非 fact retire；未找到 episode/observation supersede 必须失败的直接矩阵。
- **严重度 / 阻塞 W1**：**高 / 待决策后阻塞**：若 W1 需要非 fact lineage 必须先实现；若接受 new+retire，则先修文口径并加负例。

### C-05 · create / metadata / edge / supersede 是否多事件、非原子

- **代码位置**：create/tags `src/memory/MemoryStore.ts:L136-L195`；metadata/edge `src/memory/MemoryService.ts:L2377-L2419`；GraphStore 独立 event+put `src/core/GraphStore.ts:L59-L76,L99-L115,L228-L270,L343-L412`；storage API `src/storage/StorageAdapter.ts:L8-L29`。
- **当前行为**：**多事件、无跨步骤事务。** 新 structured record 通常 `node_created` + 每 tag 一事件 + contentHash metadata `node_updated` + 每 related edge 一事件。成功且全部 edge 接受时为 `2+T+R` 条图事件；contentHash 使最低通常为 2。supersede 的旧 fact metadata+validTo 同一条 update，但 `supersedes` edge 另写；capability 还先创建 new record。
- **文档口径**：`docs/design/0.3.9-retrieval-architecture_CN.md:L318-L326` 的“每条转移写单一审计事件/不能半个 SUPERSEDE”若覆盖整个逻辑转移，则与代码冲突；只有旧节点 metadata+validTo 是单 update。
- **测试现状**：`tests/memory/write-lifecycle.test.ts:L154-L221,L571-L594` 验证成功和 replay；`tests/mcp/memory-capability-write.test.mjs:L392-L436` 只证明 batch item 间 partial。**没有 intra-item create/tag/metadata/edge、validity/edge、event/put 的故障矩阵。**
- **严重度 / 阻塞 W1**：**高 / 是**（若 W1 给可靠性、恢复或事件原子性结论）。

### C-06 · core `MemoryService.query` 是否 lexical-only；`query/search` 是否漏写 relevance

- **代码位置**：`src/memory/MemoryService.ts:L1035-L1305,L1307-L1425`；constructor 默认 `graphFusion=post-fusion` `L590-L601`。
- **当前行为**：
  - `query()` **不是 lexical-only**：有 lexical，存在 vector index 时加 vector，默认还做 graph expansion 并 post-fusion 追加 graph-only。直接构造 `graphFusion:'off'` 且无 vector 时可得到 lexical-only query，但正常 MCP server 没暴露该 constructor 开关。
  - lexical-only 分支 `L1240-L1244` **不把 LexicalHit.score 写入 relevance**；vector-only 写 raw similarity；多 list 写 normalized RRF；默认 graph-only 不写 relevance。
  - `search()` 先把 lexical hits 降为 nodes `L1326-L1337`，最终 `toMemory(node, undefined, ...)` `L1420-L1425`，所以 direct 和 graph-expanded search memories **都无 relevance**。
- **文档口径**：`docs/design/0.3.9-retrieval-architecture_CN.md:L118-L126` 对 query/search 通道基本符合代码，但 sidecar 固定 prior 的描述没完整揭示 score 缺省后的实际 max 公式。
- **测试现状**：`tests/memory/graph-retrieval.test.ts:L747-L832` 覆盖 graph post-fusion/rrf/off 和 graph-only 无 relevance；`tests/hermes/HermesMemoryProvider.test.ts:L89-L116` 接受 lexical relevance absent；没有真实 core→capability→sidecar score 矩阵。
- **严重度 / 阻塞 W1**：**高 / 是**（任何“lexical-only”“按 core relevance 排序”或分数消融结论）。

### C-07 · capability `recordView` 是否因此不输出 score；sidecar 是否回退固定 channelScore

- **代码位置**：`packages/mcp/src/memory-capability.mjs:L1483-L1528`；query/search 均 `withScore:true` `L5427-L5451,L5497-L5521`；sidecar 公式 `packages/memory-runtime/src/sidecar/recall.ts:L1328-L1372`。
- **当前行为**：`recordView` 只有 `typeof memory.relevance==='number'` 才输出 `score`，没有 lexical-score fallback。因此常见 semantic-off lexical query 和全部 search records 可无 score。sidecar 不是简单“score 缺失就固定为某值”，而是：
  - `relevance = max(record.score ?? 0, channelScore*0.9, keyword)`；
  - `/query` 与 `/search` 的 channelScore 都 0.72，对应 channel floor 0.648；
  - profile 0.80、skills 0.85、compact 0.70、topic fallback 0.65、显式 graph 0.55；最终 weighted score 还含 entity/time/task/owner/confidence/recency。
- **文档口径**：`docs/design/0.3.0-mcp-capability-api.md:L229-L261` 的 record view 示例易让读者以为 score 总存在；`0.3.9` 设计说固定 channelScore 取 max，但未完整说明还与 record.score/keyword 取 max 及按 prior 去重。
- **测试现状**：sidecar factory 默认给每条 record `score:0.9, why:'vector+keyword'`：`packages/memory-runtime/tests/sidecar/recall.test.ts:L28-L58`；fake capability 同样给分，掩盖生产缺分路径。真实 capability HTTP/parity 测试未形成 score/why 断言矩阵。
- **严重度 / 阻塞 W1**：**高 / 是**。固定 prior 不是恒定 final score，但 core rank/score 确实不能在常见路径原样传到 sidecar。

### C-08 · sidecar 是否同时调用 `/query` 与 `/search`；graphFusion 是否只作用于 query

- **代码位置**：`packages/memory-runtime/src/sidecar/recall.ts:L3305-L3355,L3422-L3474`；core query gate `src/memory/MemoryService.ts:L1144-L1185`；search graph `L1349-L1381`。
- **当前行为**：非空 query 会安排**两个独立 Promise**，再 `Promise.allSettled`；不是 query 失败才 search。core `graphFusion` 只包住 `query()` 的图扩展；`search()` 不检查该开关，直接命中后总会 legacy graph expand。sidecar 自己的显式 `/graph` 补充也不是该 constructor 开关控制。
- **文档口径**：`docs/design/0.3.9-retrieval-architecture_CN.md:L120-L126,L711-L714` 已部分正确记录 search legacy 行为；不能把 query 的 A5b/off 结论推广到整个 sidecar。
- **测试现状**：`tests/memory/graph-retrieval.test.ts:L816-L832` 明确要求 `graphFusion:'off'` 时 search 仍返回 graph neighbor；`packages/memory-runtime/tests/sidecar/recall.test.ts:L427-L452,L546-L572` 覆盖双通道和 query 失败 fallback。**无端到端 lexical-only 或 search graph re-entry 消融。**
- **严重度 / 阻塞 W1**：**高 / 是**。只关 query graph 不足以创建 lexical-only sidecar arm。

### C-09 · 默认 planner=off 是否仍 baseline 注入；low_score 0.35 是否唯一过滤

- **代码位置**：source presence `packages/memory-runtime/src/sidecar/config.ts:L228-L245,L602-L605`；effective `effective.ts:L77-L92`；off 注入 `recall.ts:L4133-L4145,L4608-L4632`；filters `recall.ts:L3642-L3771`。
- **当前行为**：默认 source missing → `off`，但 **仍注入通过既有流程选出的 baseline candidates**。`final < 0.35` 标 `low_score`，等于 0.35 通过；该数值过滤在 off/shadow/enforced planner 前都存在。**它不是唯一过滤**：此前还有 kind、archived/deleted/superseded、system/internal domain、空 gist、同 gist 去重；并列还有 quarantine、already_injected、stale；外层另有 gate、显式否定、conflict/novelty、budget/selection。
- **文档口径**：intervention 设计已写 off 不改旧注入，正确；若既有盘点把 off 或 low_score 描述为 none/raw top-k，则与代码冲突。
- **测试现状**：`packages/memory-runtime/tests/sidecar/recall-http.test.ts:L888-L916` 明确断言 baseline 注入；全仓 `*test*` 搜索未找到 `low_score`，所以**没有 below/exact 0.35、全 planner mode、全候选 low_score 的直接测试**。
- **严重度 / 阻塞 W1**：**高 / 是**（none/off 对照与 candidate funnel 必须冻结）。

### C-10 · 设计文档是否混有历史目标

- **当前行为/证据**：是，且同一文档经常同时含“代码事实、已落地、未来目标、旧状态”。代表例：
  1. `docs/design/0.4.0-intervention-policy.md:L5-L12` 仍写 target/unreleased、host evidence blocked；当前 README 已把 intervention 归为 v0.3.7 和 7/20 matrix：`README.md:L198-L207`。状态栏不是当前 release verdict。
  2. 同设计 `L204-L224,L314-L318` 写 model timeout 默认 500 ms；代码默认 1500 ms：`packages/memory-runtime/src/sidecar/config.ts:L274-L287`。
  3. 同设计英文 rollback `L333-L340` 正确说 legacy off 单独无效，但中文摘要 `L371-L375` 又写“回滚只需 mode=off”，内部矛盾。
  4. `docs/design/0.3.9-retrieval-architecture_CN.md:L120-L126` 一处仍写 canonical entity/alias 缺失，后文 `L692-L699` 又写 gated canonical 已落地；当前代码确有 default-off gated resolver。
  5. `0.3.9` 设计 `L683-L705` 明确把 MemoryArena 放独立 orphan 分支、A5c/P2/71-task/full run 分开；这些是边界/目标，不是本地实现或成绩。
- **测试现状**：文档检查不能保证“历史状态”与“当前代码事实”语义一致；本次没有修改这些设计文档。
- **严重度 / 阻塞 W1**：**中 / 不直接阻塞代码执行，但阻塞任何以其为证据源的 W1 报告**。W1 引用时必须逐条回核本清单。

## 2. 追加发现

### C-11 · `recordView.why` 不是可靠 provenance

- **代码**：`packages/mcp/src/memory-capability.mjs:L1503-L1505,L1522-L1527`。
- **当前行为**：有 relevance 就写 `why:'vector+keyword'`，无则 `'keyword'`；它不读取实际 retrieval provenance。因此 vector-only 可标 vector+keyword，graph-only/search graph 可标 keyword。
- **测试现状**：未找到真实 MCP `why` 的完整断言矩阵；sidecar fake 固定 why。
- **严重度 / W1**：**中 / 若按 why 做通道分析则阻塞**；应优先看 `retrievalProvenance` 和实际请求日志，而不是 why。

### C-12 · optional capability channel 的失败 warning 可错位

- **代码**：`packages/memory-runtime/src/sidecar/recall.ts:L3315-L3420,L3433-L3447`。
- **当前行为**：tasks 按条件 push，但 settled 结果用固定六名数组按 index 解释。history/profile/skills 缺席时，后续 compact 等结果可能被赋错 `name`，影响 `${name}_failed/degraded` 与部分 raw 计数；非空 query 时 query/search 是前两项，主双通道次序稳定。
- **测试现状**：有 query 失败/search fallback；未找到 optional-channel 全组合 warning label 或 search 反向失败矩阵。
- **严重度 / W1**：**中 / 不阻塞主功能，但若 W1 以 warning/channel count 解释漏斗则阻塞**。

### C-13 · generic cross-domain reference 与 strict 高层路径不一致

- **代码**：generic `src/memory/MemoryService.ts:L2404-L2419`、`src/core/GraphStore.ts:L228-L270`；strict capability `packages/mcp/src/memory-capability.mjs:L2737-L2872,L3883-L3901,L4142-L4216`。
- **当前行为**：generic relatedTo 只检查 target 存在/live/non-internal，不检查 domain；direct-core supersede 也没有 capability 的同域/triple 全检查。scoped query 会过滤越域邻居，但存储关系仍可越域。
- **文档口径**：`docs/limitations/LIMITATIONS.md:L37-L44` 的严格 same-domain 保证明确限定 checkpoint evidence，不能推广到所有 edge。
- **测试现状**：`tests/memory/graph-retrieval.test.ts:L396-L437` 实际创建 team-b → team-a relatedTo 并验证读隔离；这同时证明 generic cross-domain create 可行。
- **严重度 / W1**：**高 / ACL 或引用完整性 W1 阻塞；纯检索 smoke 可不阻塞但必须标注**。

### C-14 · host committed 指标与指南不一致

- **代码**：DSH `packages/dsh-plugin/memory-runtime.js:L3348-L3380`；Hermes `integrations/hermes/mebular-memory/__init__.py:L680-L718`。
- **当前行为**：两者都可仅凭 extraction completed 增 committed，不要求 nonzero confirmed record/detail；Hermes duplicate 也 committed。
- **文档口径**：`docs/integrations/DSH.md:L278-L291`、`docs/integrations/HERMES.md:L288-L296` 要求 completed + confirmed objects。
- **测试现状**：host 测试按当前代码分类；未找到跨 host 一致 committed 语义门禁。
- **严重度 / W1**：**中 / 若 W1 以 host committed 当真实物料量则阻塞**；否则先保留原始 extraction/record/detail 字段。

### C-15 · host timeout/spool 文档差异

- **当前行为**：OpenCode 默认 2000 ms 而非 OpenChamber 指南 800 ms；Hermes recall 默认 2.0 s 而非指南 1.5；Hermes spool 满拒绝新项而非 README 丢最旧。
- **代码/文档**：见 `call-graph.md` 第 10 节，代码分别位于 `packages/opencode-plugin/index.js:L155-L160`、`integrations/hermes/mebular-memory/__init__.py:L392-L410,L5051-L5074`。
- **测试现状**：默认 timeout 有 host 测试；本次未运行。
- **严重度 / W1**：**中 / 冻结实测配置时阻塞报告口径，不必阻塞功能 W1**。

## 3. 汇总矩阵

| ID | 一句话事实 | 严重度 | W1 判定 |
|---|---|---|---|
| C-01 | retired conversation 可漏入 history | 高 | 阻塞 lifecycle/temporal 基线 |
| C-02 | archive 同状态重放仍发事件 | 中 | 事件/同步审计时阻塞 |
| C-03 | active finite validTo 可延长 | 高 | 阻塞 temporal 合约 |
| C-04 | 非 fact supersede 不存在 | 高 | 需先定 lineage 合约 |
| C-05 | 逻辑写是多事件、非原子 | 高 | 阻塞原子性/恢复保证 |
| C-06 | query 非 lexical-only；lexical/search relevance 可缺 | 高 | 阻塞检索消融标签 |
| C-07 | score 常缺；sidecar 用 prior+keyword+score max | 高 | 阻塞 score 解释 |
| C-08 | sidecar 双通道；search 不受 graphFusion 控制 | 高 | 阻塞 lexical-only end-to-end |
| C-09 | off 仍注入；0.35 非唯一过滤且无直接测试 | 高 | 阻塞 none/baseline 对照 |
| C-10 | 设计文档混历史状态/目标 | 中 | 报告引用前必须复核 |
| C-11 | why 可不符合真实通道 | 中 | 通道分析时阻塞 |
| C-12 | optional channel warning 可错位 | 中 | 漏斗诊断时阻塞 |
| C-13 | generic edge 可跨域 | 高 | ACL/引用完整性时阻塞 |
| C-14 | committed 口径与指南不同 | 中 | 物料量统计时阻塞 |
| C-15 | host timeout/spool 文档过时 | 中 | 配置/报告冻结时处理 |

## 4. 冲突 / 待决策

1. **W1 baseline 名称**：是接受“当前默认 = dual query+search、query lexical+graph、可选 vector、sidecar 二次评分”，还是要求新 lexical-only arm？W0 不替 W1 选择。
2. **none 口径**：是 fragments-only defer、suppress 所有 `/context` blocks，还是完全独立 bare agent？这三种 none 口径的存储、self/checkpoint、工具面不同；四臂主分析见 `true-none-benchmark.md` 第 4 节。
3. **validTo**：执行注释中的 shrink-only，还是把 active extension 合法化并定义审计/幂等？当前只记代码事实。
4. **非 fact 修正**：接受 new+retire 并修文，还是实现 episode/observation supersede？当前不能称已支持。
5. **SUPERSEDE 原子单位**：只承诺旧节点 metadata+validTo，还是要求 new record + old lifecycle + edge 整体可恢复？当前设计措辞和实现范围不同。
6. **score 合约**：要传 lexical score、传 RRF rank score、显式 provenance，还是保留 channel-prior rerank？在决定前不能把 sidecar final score 当 core relevance。
7. **low_score**：0.35 是否保留为固定兼容门槛、是否需按 arm 配置，是实验设计决策；W0 只确认它不是唯一 filter。
8. **历史设计文档**：不建议 W0 大规模“修齐”目标文档；应先给 W1 指定本目录为当前事实基线，再决定哪些文档标 historical/superseded。
9. **committed**：是 extraction-completed 指标，还是 settled-object 指标？不可在 W0 静默改统计口径。
10. **300**：图噪声边与并发客户端是两个口径；任何高参盘点若合写，需要拆开后再审。

## 5. 未验证项

- 所有测试均为静态盘点，**没有本次运行结果**。
- 没有通过故障注入验证部分 event/物化状态的真实可恢复性。
- 没有真实 core → capability → sidecar 的 lexical-only/vector-only/RRF/search/graph-only score 端到端矩阵。
- 没有真实 OpenChamber Desktop、真实 Hermes 进程或真实模型质量新证据。
- 外部分支上的 MemoryArena、71-task、none-control 或 300-concurrent 结果没有作为本 commit 证据；详见 `true-none-benchmark.md`。
