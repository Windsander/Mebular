# W0-B · 不变量清单

- **基线**：`origin/main@ea6b3aa766deb7c8aaf63ddf673fa97229096397`
- **性质**：这是“当前代码实际保证/实际缺口”清单，不把目标架构当成已成立不变量。
- **证据**：静态代码与测试审查；**本次未运行测试**。“有测试”不等于“本次通过”。
- **阅读规则**：标为 **缺口** 的条目表示目标口径与代码不一致；标为 **边界** 的条目表示当前只保证较弱语义。

## 1. 模式、采集与观测不变量

| ID | 语句 | 代码/文档依据 | 测试现状 | 违反风险 |
|---|---|---|---|---|
| I-01 | **当前产品没有可作为 true-none 的 intervention mode。** MCP 生命周期只有 `lightweight/immersive`；sidecar effective planner 只有 `off/heuristic/model`，另有 diagnostic `shadow`。 | `packages/mcp/src/memory-runtime-effective.mjs:L19,L33-L89`；`packages/memory-runtime/src/sidecar/effective.ts:L17-L21,L77-L132` | `packages/memory-runtime/tests/sidecar/effective-mode.test.ts:L41-L115` 静态覆盖 effective 推导；未找到 true-none arm | 把 `off`、light、candidate 空或工具隐藏命名为 none，会使对照组仍读、写或注入记忆 |
| I-02 | **immersive + planner `off` 是 0.3 baseline，不是关闭记忆。** source 缺失时仍有候选提取、过滤、self/checkpoint 和 baseline 注入；有 selected top candidate 时 decision 为 `speak`。 | source 推导 `packages/memory-runtime/src/sidecar/effective.ts:L77-L92`；候选路径 `recall.ts:L3078-L3105`；off 返回 `inject:selected` `recall.ts:L4133-L4145`；baseline `speak` `recall.ts:L4608-L4632` | `packages/memory-runtime/tests/sidecar/recall-http.test.ts:L888-L916` 明确断言 source missing 时 baseline fragments 注入；本次未运行 | 将默认配置当 no-memory，会造成实验组/对照组标签倒置 |
| I-03 | **diagnostic shadow 只让 planner advice 不 enforced；实际仍注入 baseline selected。** 显式用户否定是例外，实际 defer fragments，但 self/checkpoint 保留。 | `packages/memory-runtime/src/sidecar/recall.ts:L4114-L4130,L4383-L4399`；shadow 只能 diagnostic 且需 sourcePresent：`effective.ts:L119-L123` | `recall-http.test.ts:L918-L971` 覆盖旧 mode 不启用 shadow 与 diagnostic shadow；`L1017-L1059` 覆盖 negation | shadow 被当 none 时，模型仍看到 baseline 记忆；被当 enforced treatment 时又会误判 planner 效果 |
| I-04 | **`trace=off` 关的是持久 trace/attribution 与持久 policy decision/outcome，不是召回、采集或所有进程内状态。** | trace 默认 local：`packages/memory-runtime/src/sidecar/config.ts:L228-L245`；写 trace no-op：`recall.ts:L5512-L5522`；持久 policy guard：`recall.ts:L4706-L4736`；但 `noteIntervention` 仍更新 lastDecision/silentStreak：`recall.ts:L4697-L4704,L5388-L5403` | `recall-http.test.ts:L1645-L1758`、`outcome-binding.test.ts:L451-L460` 静态覆盖无 trace/binding；未找到“所有内存启发式状态冻结”的测试 | 把 trace off 当 none 或无策略状态变化，会同时混淆 prompt 与跨轮 heuristic 状态 |
| I-05 | **legacy `capture/rawCapture` 不再控制采集。** sidecar 请求和配置只给 `legacy_capture_ignored`；host 的旧 enabled/capture 字段也被忽略。权威 immersive 开关是 MCP `memoryRuntime.enabled`。 | `packages/memory-runtime/src/sidecar/ingest.ts:L917-L927`；`packages/memory-runtime/src/sidecar/config.ts:L526-L544`；MCP 默认及权威开关 `packages/mcp/src/config-schema.mjs:L590-L595`；OpenCode `packages/opencode-plugin/index.js:L944-L963`；DSH `packages/dsh-plugin/memory-runtime.js:L562-L592`；Hermes `integrations/hermes/mebular-memory/__init__.py:L1402-L1428` | `packages/memory-runtime/tests/sidecar/ingest.test.ts:L154-L162`、`tests/opencode-plugin/plugin.test.mjs:L1585-L1598`、`tests/dsh/memory-runtime.test.mjs:L417-L431`、`integrations/hermes/tests/test_mebular_hermes.py:L867-L879` | 以为 legacy capture=false 已停止写路径，导致隐私或 none 对照泄漏 |
| I-06 | **light/工具可见性与自动数据面是正交边界。** light 通常停 sidecar 自动 ingest/recall，但不删除公共 MCP 工具；immersive 下 OpenCode/DSH 才按 host 规则隐藏普通 agent memory 工具。 | `packages/mcp/src/tools.mjs:L1-L7,L377-L384`；OpenCode mask `packages/opencode-plugin/index.js:L2486-L2505,L2931-L2939`；DSH `packages/dsh-plugin/memory-runtime.js:L4467-L4509`；Hermes 不 mask 且 provider 零工具 `integrations/hermes/mebular-memory/__init__.py:L3742-L3745` | host 单测有 mask/light 分支；OpenCode light 测试主要断言无 HTTP，未找到其“工具明确保持”的直接断言 | 工具面不同成为 A/B confound；模型可显式查询记忆，使“自动注入为零”不等于“记忆影响为零” |

## 2. domain / namespace / ACL 与“不知道”

| ID | 语句 | 代码/文档依据 | 测试现状 | 违反风险 |
|---|---|---|---|---|
| I-07 | **domain 是 namespace 的归一化视图，不是另一套层级。** 缺失/空白为 `default`。 | `src/core/namespace.ts:L14-L29` | namespace 测试覆盖归一化：`tests/memory/namespace-isolation.test.ts` | 把 domain 名称当作经过认证的 tenant/owner 会产生错误授权假设 |
| I-08 | **core namespace filter 不是 deny-by-default ACL：`undefined` 和 `[]` 都是“不过滤”。** capability 必须在调用 core 前把 resolved empty domains 变成空结果。 | core：`src/core/namespace.ts:L16-L24,L41-L48`；capability empty guards：`packages/mcp/src/memory-capability.mjs:L5415-L5425,L5493-L5495,L5558-L5560` | `tests/memory/namespace-isolation.test.ts:L136-L145` 明确空数组语义；capability 有 scope 测试 | 新调用方绕过 capability 或把空权限直接传给 core，可能从“无可读域”变成“读全部” |
| I-09 | **core 的 actor/reason 是审计字段，不是认证；capability 才执行 write/governance 矩阵。** Agent 写其他 agent/system 被拒，user 域需 explicit confirmation，task 域需 thread 匹配；agent governance/update 还检查 writer。 | `packages/mcp/src/memory-capability.mjs:L521-L594`；逻辑身份非认证边界：`docs/limitations/LIMITATIONS.md:L29-L35` | `tests/mcp/memory-capability-write.test.mjs:L1032-L1129,L1298-L1358` 静态覆盖部分矩阵 | 直接 core 调用可绕过 capability 权限；伪造 logical agentId 不能被当作密码学隔离 |
| I-10 | **同步订阅不提供 per-domain confidentiality。** 出向供给是设备 trust/blocked ∩ 本机订阅 ∩ 对端订阅，没有第三个“该对端被授权域”的 ACL。 | `src/sync/syncmgr/SyncManager.ts:L1404-L1467`；明确限制 `docs/limitations/LIMITATIONS.md:L3-L5` | `tests/sync/namespace-selective-sync.test.ts` 与 watermark 测试覆盖供给/回补，不证明恶意已入网设备的域隔离 | 把订阅 UI 当读权限，会让敏感域对可信边界内其他设备可见 |
| I-11 | **召回层应区分三种“不知道”：无证据 `no_hits`、无可读域 `domain_forbidden`、后端失败 `runtime_unavailable`；capability 缺失和 deadline 另有原因。** | sidecar：`packages/memory-runtime/src/sidecar/recall.ts:L2939-L2965,L3034-L3075`；另有 `deadline_exceeded` `L3025-L3031` | `packages/memory-runtime/tests/sidecar/recall.test.ts:L270-L287,L518-L571` 静态覆盖相关原因 | 折叠为空字符串会让“没查到”与“没权限/服务坏了”不可观测，并污染 abstention 指标 |
| I-12 | **上述三态不是 core 查询结果的完整保证。** core `query/search` 对 lexical/vector/graph 失败分别降级为空；空结果本身不区分无匹配、域过滤与所有通道不可用。 | `src/memory/MemoryService.ts:L1093-L1129,L1144-L1184,L1240-L1254,L1326-L1341` | failure-open 测试存在，但没有通用三态 result schema | 直接以 core empty 做 benchmark 的“正确拒答”会混入基础设施失败 |
| I-13 | **另一个同名但不同的三态在 canonical entity resolution：`none/ambiguous/unavailable`（成功时另有 unique）。** ambiguous/unavailable 不得退化成 create。 | union 与解析：`src/memory/MemoryService.ts:L176-L229,L244-L274`；capability 映射：`packages/mcp/src/memory-capability.mjs:L2977-L3058` | `tests/mcp/memory-capability-canonical-entity.test.mjs:L203-L502,L920-L1000` 覆盖 none/ambiguous/unavailable/default-off | 混淆这两组“三态”会错误描述实体写入或召回；默认关闭时还不能假设 canonical 防线生效 |

补充：canonical entity resolution 默认由 `MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION=1` 开启，缺省关闭；这是实验功能，不是当前默认写路径不变量。`docs/limitations/LIMITATIONS.md:L73-L76`。

## 3. 记录与生命周期

| ID | 语句 | 代码/文档依据 | 测试现状 | 违反风险 |
|---|---|---|---|---|
| I-14 | **preference 是 fact + `preference` tag；新 observation 是 episode(`episodeType=observation`)，同时兼容 legacy fact-shaped observation。** | `src/memory/semantics.ts:L1-L8,L25-L40,L43-L78`；写入 `src/memory/MemoryService.ts:L2318-L2338` | write/lifecycle 测试覆盖新 observation 与 legacy 形状 | 按存储 `type` 单独推断语义会漏查 preference/observation 或错误更新 |
| I-15 | **fact 当前有效窗是 `validFrom <= asOf < validTo`；episode 的 validFrom/validTo 不参与同样的过期召回过滤。** | `src/memory/MemoryService.ts:L3274-L3283`；统一 lifecycle 可读性 `L3297-L3312` | `tests/memory/p1b2-lifecycle-closure.test.ts` 覆盖 fact/asOf 与非 fact 不回卷 | 把 episode 当 fact 过期，或把 `validTo` 当闭区间，会改变边界时刻召回 |
| I-16 | **SUPERSEDE 当前仅 fact/preference。** replacement 必须是 active fact；旧 fact 的 lifecycle metadata + validTo 一次 update，`supersedes` 边另写。 | core：`src/memory/MemoryService.ts:L2531-L2628`；capability 对 incoming kind、target kind、domain、triple 校验：`packages/mcp/src/memory-capability.mjs:L2737-L2872` | `tests/memory/write-lifecycle.test.ts:L154-L221,L571-L594` 覆盖成功与重放；未覆盖 update 与 edge 之间故障 | 对 episode/observation 调 supersede 会 skip/validation failure；若文档声称全类型 lineage，会制造错误修正策略 |
| I-17 | **episode/observation 的“new + retire”仅指内容纠正路径，不是所有可用操作。** 整体 content 不可改；可新建后 retire 旧项，也可 archive/delete；metadata/tags 仍可更新。supersede 不对它们开放。 | content guard：`src/memory/MemoryService.ts:L2442-L2450`；capability `packages/mcp/src/memory-capability.mjs:L3465-L3475`；retire `MemoryService.ts:L2631-L2704`；archive/delete `L1573-L1680` | `tests/memory/write-lifecycle.test.ts:L596-L624` 证明 content immutable、metadata/tag 可改；非 fact retire `tests/memory/p1b2-lifecycle-closure.test.ts:L123-L258` | 把“只能 new+retire”绝对化会漏掉 archive/delete；把文档的“supersede/retire”当代码事实则会调用不存在的能力 |
| I-18 | **RETIRE 对 fact 缩短 validTo 并写 metadata；对 episode/observation/skill/entity 仅写 metadata，保留 validTo/archive。** service-level 同状态重放跳过、无新事件。 | `src/memory/MemoryService.ts:L2631-L2704` | `tests/memory/p1b2-lifecycle-closure.test.ts:L195-L255` 断言每非 fact 一条 update、保留字段及 replay 无新事件 | 重放若重新写事件会放大同步；对非 fact 改 validTo 又会伪造其发生时间 |
| I-19 | **ARCHIVE 与 lifecycle 正交、可逆、默认不可见；但 core 同状态重复调用不幂等。** 每次 live non-internal 调用都 `updateNode`，重复 archive 刷新 archivedAt，重复 unarchive 也发 `node_updated`。 | archive 无 same-state guard：`src/memory/MemoryService.ts:L1634-L1680`；`updateNode` 总是 append：`src/core/GraphStore.ts:L79-L115`；正交定义 `src/memory/MemoryStore.ts:L65-L87` | 基本 archive/unarchive：`tests/memory/lifecycle.test.ts:L110-L153`；capability `tests/mcp/memory-capability-write.test.mjs:L2003-L2036`；**未找到同状态 replay event-count 断言** | 重试/重复用户操作产生额外图事件与时间漂移，污染事件基线、同步流量和审计 |
| I-20 | **DELETE 是 tombstone，不是物理抹除；默认召回排除并同步。service-level 已删项重放不重复删除/详情级联。** | `src/memory/MemoryService.ts:L1573-L1622`；GraphStore tombstone：`src/core/GraphStore.ts:L187-L218` | `tests/memory/lifecycle.test.ts:L74-L108` 覆盖 query/search/profile/skills/history/graph；write-lifecycle 覆盖幂等 | 绕过 service 直接 GraphStore delete 不享受同样 guard；把 delete 宣传为远程副本强制回收也超出语义 |
| I-21 | **缺口：默认 `history()` 不过滤 retired/lifecycle-inactive conversation episode，也不读取 `includeHistory`。** 它仅经 listByType 排除 deleted/internal/archived，再筛 conversation/domain/session/time/topic。 | `src/memory/MemoryService.ts:L1534-L1568`；`src/memory/MemoryStore.ts:L306-L339`；capability 也不转发 includeHistory：`packages/mcp/src/memory-capability.mjs:L5540-L5585` | `tests/memory/lifecycle.test.ts:L74-L108` 只测 deleted history；`p1b2-lifecycle-closure.test.ts:L42-L258` 的 retired episode 是 other 且走 query/listRecords，**没有 retired conversation history 测试** | retired 会话在 temporal/follow-up history 通道重新进入 sidecar，破坏 retire 的“默认不召回”口径 |
| I-22 | **缺口：active、尚未结束且 finite validTo 的 fact 可以延长 validTo。** 三层 guard 都只禁止 `currentValidTo <= now` 后的延长，没有执行注释所称“只能缩短”。 | core：`src/memory/MemoryService.ts:L2451-L2477`；store：`src/memory/MemoryStore.ts:L351-L384`；capability：`packages/mcp/src/memory-capability.mjs:L3522-L3550`；GraphStore 无 shrink-only 检查：`src/core/GraphStore.ts:L133-L185` | `tests/mcp/memory-capability-write.test.mjs:L1933-L1977` 覆盖关闭、同值重放、已结束后重开；**没有 still-active finite window 延长测试** | 当前有效事实可被无审计 supersede 地延长，temporal ground truth 与 NOOP/dedupe 边界漂移 |

### 生命周期最小状态表

| 操作 | fact/preference | episode/observation | 默认读 | 重放语义 |
|---|---|---|---|---|
| create/new | active；可有 valid window | 新建 episode/observation | 按 archive/lifecycle/valid-time | active contentHash/clientItemId 等分层去重 |
| supersede | 支持；旧项 inactive + 新到旧边 | 不支持 | 旧项默认排除；includeHistory 可回查；fact 可按 asOf 回卷 | 同 replacement 不移动原 validTo，可补缺失 edge |
| retire | metadata + validTo 缩短 | metadata-only | 默认排除；非 fact asOf 不回卷 | service-level 无新事件 |
| archive/unarchive | 正交 archivedAt | 同左 | archive 默认排除，includeArchived 可查 | **同状态也发新 update** |
| delete | tombstone | tombstone | 默认排除 | service-level 无重复删除/级联 |

## 4. 一条逻辑记忆是一组事件，不是单事件原子

| ID | 语句 | 代码/文档依据 | 测试现状 | 违反风险 |
|---|---|---|---|---|
| I-23 | **普通 structured create 的顺序是 node_created → 每个新 tag 的 tag_added → metadata/contentHash 的 node_updated → 每个 accepted relatedTo 的 edge_created → 本地向量索引。** | 类型化 create/tags：`src/memory/MemoryStore.ts:L136-L195`；metadata/edge：`src/memory/MemoryService.ts:L2377-L2401`；tag event：`src/core/GraphStore.ts:L343-L376`；edge event：`L228-L270` | 成功路径与重复写测试存在；未找到 create→tag→metadata→edge 每一步的故障注入 | 任一步失败可留下无 hash、缺 tag、缺边的部分逻辑记录；重试未必识别为同一 active 记录 |
| I-24 | **在 event log 开启、非 duplicate、全部 relatedTo 接受时，成功创建通常至少两条图事件；若 T 个新 tag、R 条 related edge，则图事件数为 `2 + T + R`。** “至少两条”来自 node_created 与必带 contentHash 的 metadata update。 | 同上，尤其 `src/memory/MemoryService.ts:L2377-L2387` | 未找到统一断言该通用公式；它是按当前控制流推导的静态事实，不是本次运行计数 | 把一条 memory ID 当作一条 event 做 watermark/审计/benchmark 会漏算实际事件集 |
| I-25 | **updateRecord 也可能是 content/metadata update + 多个 tag events + validTo update；capability validTo-only 也常先写 updatedBy metadata 再写 validity。** | `src/memory/MemoryService.ts:L2493-L2518`；capability plan/update `packages/mcp/src/memory-capability.mjs:L3512-L3569` | 有成功 update 测试；缺 intra-item 多步故障注入 | 调用方拿到失败时，前面步骤可能已可见并同步 |
| I-26 | **supersede 的“单事件”只覆盖旧 fact 的 lifecycle metadata + validTo；edge 是第二事件，capability 还会先创建 new record。** | `src/memory/MemoryService.ts:L2600-L2623,L2729-L2739`；capability create-then-supersede `packages/mcp/src/memory-capability.mjs:L3061-L3120,L3179-L3224` | `tests/memory/write-lifecycle.test.ts:L154-L221` 断言成功时一条 old-node update + 一边；**没有中间失败测试** | 可出现“旧项已 superseded 但无 edge”，或新项已建但 supersede 失败；与设计的“不能半个 SUPERSEDE”冲突 |
| I-27 | **StorageAdapter 没有跨 node/edge/event 的 transaction API；SQLite 这些 put 也是独立执行。GraphStore 通常先 append event，再 put materialized node/edge。** | `src/storage/StorageAdapter.ts:L8-L29`；`src/storage/SqliteStorage.ts:L185-L224`；GraphStore `src/core/GraphStore.ts:L59-L76,L99-L114,L255-L270` | capability 测试只覆盖 batch item 间 partial：`tests/mcp/memory-capability-write.test.mjs:L392-L436`；未覆盖 event append 后 storage put 失败 | 事件日志可能领先物化状态；不能用“图已收敛”替代崩溃恢复验证 |

## 5. 幂等、outbox、订阅、watermark 与引用

| ID | 语句 | 代码/文档依据 | 测试现状 | 违反风险 |
|---|---|---|---|---|
| I-28 | **core contentHash 去重是 per-namespace、active-only、新写记录；无 contentHash 的历史记录不回填。写锁与缓存仅单 MemoryService 实例。** | `src/memory/MemoryService.ts:L630-L657,L660-L736,L798-L897` | write-lifecycle 覆盖同实例并发/NOOP；不证明多进程 | 多进程同写或直接图写可绕过单实例协调；旧数据可能重复 |
| I-29 | **capability `Idempotency-Key` 是 `(tokenId, route, key)` + canonical body hash；同体 replay、异体 409、在途 single-flight。TTL 24 h、5000 条；partial/failed/malformed write 不入账本。** | 常量 `packages/mcp/src/memory-capability.mjs:L96-L101`；实现 `L2603-L2733` | `tests/mcp/memory-capability-write.test.mjs:L248-L314,L478-L717` 覆盖 replay/conflict/in-flight/partial 等 | 键跨 route/token 不通用；TTL/LRU 后不能当永久去重；重启/写盘失败边界不能省略 |
| I-30 | **capability ledger 持久化是 best-effort，不等于图事务。** save 失败只追加 warning；archive 等非内容写也不能笼统依赖 contentHash 防重。 | `packages/mcp/src/memory-capability.mjs:L2305-L2379,L2716-L2723` | 未找到 ledger save failure、corrupt restart、TTL/LRU、token rotation、多进程完整矩阵 | 重启后 archive 等操作可能重发事件；warning 中“仍可依赖内容 hash”不是所有 route 的通用保证 |
| I-31 | **sidecar ingest 另有 requestId/bodyHash 幂等：同键异体 409，同键同体返回 cached + duplicate。** | `packages/memory-runtime/src/sidecar/ingest.ts:L890-L915` | ingest/outbox 测试有 replay；本次未运行 | 只看 host spool 删除或 capability 200，不能替代这层冲突检测 |
| I-32 | **sidecar outbox 是 capability operation 的持久重放队列，不是图事件日志。** 默认 1000/16 MiB，满时拒绝新写；replay 用稳定 requestId、无 client retry loop，成功还需 settlement。 | `packages/memory-runtime/src/sidecar/local-layer.ts:L413-L443,L519-L579`；`outbox-replayer.ts:L221-L325,L342-L489` | `local-layer.test.ts`、`outbox-replayer.test.ts`、`replay-permanent.test.ts` 静态覆盖较多 restart/lease/dead/partial | capability 可已提交而本地 finalization 仍 unknown/pending；把 outbox 项当一条图 event 会误判 |
| I-33 | **generic outbox 同 ID dedupe 不比较 endpoint/method/body。** 未过期同 ID 直接 duplicate；因此真正不变量是“调用者必须保证 stable ID ⇒ stable definition”，不是通用冲突检测。 | `packages/memory-runtime/src/sidecar/local-layer.ts:L519-L555`；record request ID 派生 `packages/memory-runtime/src/sidecar/ingest.ts:L3176-L3214` | 未找到 generic same-ID/different-body 冲突矩阵 | 错误复用 ID 会把不同 operation 静默当 duplicate；不可把 capability 的 bodyHash 保护投射到 generic outbox |
| I-34 | **namespace subscription 是声明与维持义务，不是域 tombstone。** `active=false` 退订不清数据；setSubscriptions 只写 diff，直接 subscribe/unsubscribe 即使派生状态不变也会 append policy event。 | `src/mebular.ts:L702-L791` | `tests/fleet/subscription.test.ts:L78-L87` 的 repeat subscribe 只检查 subscriber set，未检查 event count | 重复订阅操作可放大 `__policy__` 事件；退订不能被当删除或机密回收 |
| I-35 | **本地空订阅与 wire 空清单语义不同。** local `[]` = 参与全部；wire 只有 `subscribeAll=false,namespaces=[]` 才表示不订阅任何域；allow-list 的 `[]` 表示拒绝。 | `src/core/namespace.ts:L50-L98`；`src/sync/syncmgr/SyncManager.ts:L1369-L1380` | `tests/sync/namespace-watermarks.test.ts:L191-L220` 静态覆盖 | 序列化时丢掉 subscribeAll 会把“全部”与“零”翻转 |
| I-36 | **同步 watermark 是 per `(peer, namespace, author)`，只取作者自身 counter。** 只由 ACKed events 和 ACKed snapshot 向上推进；hello 自报绝不抬高，只能诊断或在重入恢复时向下修正。 | ACK：`src/sync/syncmgr/SyncManager.ts:L643-L691`；hello：`L1308-L1367`；missing：`L1469-L1488` | `tests/sync/namespace-watermarks.test.ts:L312-L414,L415-L565,L580-L719` 静态覆盖扩退订、ACK、自报、快照 | 用累积 vector clock 或乐观发送推进会把未授权/未收到域误判已同步，形成永久漏发 |
| I-37 | **清理 peer watermark 是认可修复路径：最多冗余重发，不动 per-event ACK；不是业务数据删除。** | `src/mebular.ts:L693-L700`；`src/sync/syncmgr/SyncManager.ts:L693-L708` | watermark persistence/reset 测试存在 | 把 reset 当删除会误解运维；反过来不同步清理可能持续漏发 |
| I-38 | **same-domain reference 只在部分高层路径严格成立。** capability supersedes、detail recordIds、compact sources、checkpoint evidence 做严格校验；generic relatedTo 与 direct-core supersede 不做完整 same-domain 检查。 | strict：`packages/mcp/src/memory-capability.mjs:L2737-L2872,L3883-L3901,L4142-L4216`、`src/memory/MemoryService.ts:L2851-L2887`；generic：`MemoryService.ts:L2404-L2419`、`src/core/GraphStore.ts:L228-L270` | strict 测试：`tests/mcp/memory-capability-write.test.mjs:L1836-L1931,L2825-L2934`、`memory-capability-detail.test.mjs:L660-L778`；`tests/memory/graph-retrieval.test.ts:L396-L437` 实际创建跨域 relatedTo 再验证读过滤 | 存储中可存在跨域/dangling 关系；读过滤能降低泄漏但不等于引用完整性 |
| I-39 | **snapshot 只按 edge 自身 namespace 裁剪，不重新校验两个 endpoint domain。** | `src/sync/syncmgr/SyncManager.ts:L1687-L1710` | 未找到跨域 edge snapshot 的 dangling-reference 测试 | 允许域的边可指向未随快照发送的目标，接收端留下悬空引用 |

## 6. “300 same-domain”的证据边界

| ID | 语句 | 代码/文档依据 | 测试现状 | 违反风险 |
|---|---|---|---|---|
| I-40 | **若“300 same-domain”指图检索噪声边：当前有一个静态测试夹具，在 default namespace 建 300 条 `conflicts_with` 噪声边，之后仍应找到合法 current neighbor。** | `tests/memory/graph-retrieval.test.ts:L555-L587` | 测试源码存在；**本次未运行，不能写成 W0 新 PASS** | 把测试设计当实测结果，或省略 namespace/边类型，会夸大结论 |
| I-41 | **300 条能被越过不代表无限扫描。** raw edge cap 是 512，page 128；deleted/非白名单/ACL-ineligible 也消耗 raw budget。另有 accepted 96/entity、256/query 预算。 | `src/memory/graphRetrieval.ts:L25-L46,L314-L379` | `tests/memory/graph-retrieval.test.ts:L589-L620` 用 `MAX_GRAPH_RAW_EDGES+1` 断言 truncated=true 且邻居缺失 | 超过 raw cap 后合法记忆可被省略；只报告 accepted budget 会隐藏截断 |
| I-42 | **namespace filter 下推到 raw listEdges，因此 out-of-scope 边不占该 raw budget；same-domain 噪声会占。** | `src/memory/graphRetrieval.ts:L321-L374` | 上述 300 与 raw-cap 测试是同域证据；跨域测试主要验证读隔离 | 用跨域噪声结果推断同域性能/完整性不成立 |
| I-43 | **若“300 same-domain”指 300 concurrent clients/writes：当前 commit 明确不作该 claim。** 不能把 300-edge 测试、10k entity batch 或 300000 ms timeout 改名成 300 并发证据。 | `CHANGELOG.md:L135-L137`；`docs/limitations/LIMITATIONS.md:L81-L85`；`docs/quality/0.3.9-retrieval/0.3.9-release-readiness.md:L150-L160` | 当前 commit 未找到 300-concurrent 结果 artifact；本审计也未跑并发 | 严重夸大扩展性与多写者保证；多写者原子性仍明确 deferred |

## 7. 冲突 / 待决策（不在 W0 擅自统一）

1. **validTo 目标口径冲突**：注释与设计称“只能结束/缩短”，代码允许 active finite window 延长。需 Chief/W1 决定：修代码执行 shrink-only，还是正式允许带审计的 active extension；在此之前基线只能记为缺口。
2. **episode/observation lineage 冲突**：core 注释 `src/memory/MemoryService.ts:L2442-L2449`、CHANGELOG 与 `docs/design/0.3.9-retrieval-architecture_CN.md:L318-L326` 提到 new + supersede/retire；代码只支持 fact supersede。需决定文档改为 new+retire，或未来新增非 fact lineage。
3. **SUPERSEDE 原子性冲突**：设计称“不能产生半个 SUPERSEDE”，当前只保证 metadata+validTo 同 update，edge/new-record 不在事务内。需决定“半个”的狭义定义，或补事务/可恢复协议与故障测试。
4. **trace off 文案冲突**：`docs/guides/MEMORY_RUNTIME.md` 的“disables attribution and learning”若理解为所有学习状态都冻结，比代码宽；持久学习关掉，但进程内 lastDecision/streak 仍变。
5. **300 术语冲突**：必须分别写“300 same-domain raw noise edges”和“300 concurrent clients”；W0 不把两者合并。
6. **权限模型待决策**：若 W1 需要 tenant ACL，当前 logical actor + autonomous subscription 不满足；若只测 namespace filter，则必须明确它不是安全边界。
7. **多进程/故障原子性**：当前仓库限制已声明 deferred。W1 若要把它转成正向保证，需要另立实现与故障注入工作，不能只加文档断言。

## 8. 总体验证缺口

- 本次没有执行测试、故障注入、真实掉电、多进程写或跨设备同步。
- 以下关键缺口没有直接回归测试：retired conversation 经 `history()`；重复 archive/unarchive 的 event count；active finite `validTo` 延长；create/tag/metadata/edge 与 supersede metadata/edge 的中间失败。
- capability ledger 的写盘失败、损坏重启、TTL/LRU、token rotation、多进程访问未形成完整证据矩阵。
- generic outbox 的同 ID 异体、多进程 sidecar 文件访问和真实 power-loss durability 未验证。
- 跨域 generic edge 经 snapshot 后的 dangling reference 未验证。
