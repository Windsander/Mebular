# W0-A · 真实调用图

- **基线**：`origin/main@ea6b3aa766deb7c8aaf63ddf673fa97229096397`
- **方法**：当前 commit 静态代码审查；文档只用于找差异，不作为代码事实来源。
- **测试口径**：下列“已有测试”表示仓库中存在相应测试/断言；**本次没有运行测试，也没有产生新的 PASS/FAIL**。
- **路径口径**：均为仓库相对路径，`Lx-Ly` 是当前基线行号。

## 1. 结论先行

1. 运行时事件路径不在 `packages/mcp/src/adapters/*.mjs`：这些文件主要做检测、安装、配置和验证。真正的数据面是 OpenCode 插件、DSH Cordis 插件、Hermes provider/companion → sidecar → capability/core。
2. 三个宿主都在人类回合的同步召回边界等待 `/context`；普通 ingest 大多不阻塞模型回合。Hermes `sync_turn` 虽不等待网络，却会同步完成本地 durable spool append。
3. 三个自动宿主路径都通过 `/context` 请求 self/checkpoint；未找到自动 `PUT /self/:agentId` 的正常宿主路径。sidecar 的独立 self GET/PUT API 仍存在。
4. detail 有两条路径：`/context` 内联展开，以及显式 `POST /recall/:traceId/expand`。后者不是这三个宿主的普通 session 事件，也没有成为 OpenCode 的注册模型工具。
5. OpenCode 与 DSH 没有 durable host ingest spool；Hermes 有 per-profile `queue.jsonl`。三者的 host queue/spool 又都不同于 sidecar outbox，也不同于图事件日志和 SyncManager 的 per-peer pending 集。
6. light MCP 不是“无记忆工具”：自动 sidecar 数据面通常休眠，但 29 个 MCP 工具面不因此删除。immersive 下 OpenCode/DSH 的普通 agent 才会按各自规则隐藏 memory 工具。
7. planner `off`、diagnostic `shadow`、`trace=off` 都不是 true-none；详见 `invariants.md` 与 `true-none-benchmark.md`。

## 2. 总体数据面

实线表示调用者等待该步骤；虚线表示后台任务、队列、timer 或 fire-and-forget。图只画正常主路径，重试与降级见后表。

```mermaid
flowchart TD
  subgraph OC[OpenCode / OpenChamber 共用插件]
    OCHook["ctx.session.hook('context')"]
    OCEvent["ctx.event.subscribe"]
    OCBuffer["进程内 session buffer"]
    OCCompact["session.compaction.ended"]
  end

  subgraph DSH[DSH Cordis 插件]
    DSHPre["agent/pre-step step=1"]
    DSHEvent["session/event"]
    DSHQueue["进程内 ingest/job queue"]
    DSHFold["compaction start/summary/replacement/end"]
  end

  subgraph Hermes[Hermes provider / companion]
    HPrefetch["prefetch"]
    HWarm["queue_prefetch"]
    HTurn["sync_turn / archive"]
    HSpool[("queue.jsonl")]
    HCompress["on_pre_compress"]
    HCompanion["companion pre_llm_call"]
  end

  subgraph Sidecar[Memory Runtime sidecar]
    Ctx["POST /context"]
    Recall["POST /recall（旧版 fallback）"]
    Ingest["POST /ingest"]
    CP["GET/PUT /checkpoints/:threadId"]
    Expand["POST /recall/:traceId/expand"]
    Outcome["POST /recall/:traceId/outcome"]
    SelfAPI["GET/PUT /self/:agentId（独立 API）"]
    Outbox[("persistent outbox")]
  end

  subgraph Capability[MCP capability / core]
    CQuery["/query + /search"]
    COther["history/profile/skills/compact"]
    CObj["/internal-object"]
    CWrite["/write + /detail"]
    CDetail["/detail reads"]
    CGraph["/graph（显式补充）"]
  end

  OCHook -->|"await; 默认 2000 ms transport timeout"| Ctx
  OCEvent -. "void handleEvent" .-> OCBuffer
  OCBuffer -. "后台 finalize" .-> Ingest
  OCCompact -. "后台事件任务；可先 ingest" .-> CP

  DSHPre -->|"await next(); await recall"| Ctx
  Ctx -. "仅 404/405" .-> Recall
  DSHEvent -. "只 enqueue" .-> DSHQueue
  DSHQueue -. "batch worker" .-> Ingest
  DSHFold -. "完整 fold 才入队" .-> CP

  HPrefetch -->|"cache miss 时阻塞 urllib"| Ctx
  HWarm -. "最多 4 个预热线程" .-> Ctx
  HTurn -->|"同步原子 append；不等网络"| HSpool
  HSpool -. "daemon worker" .-> Ingest
  HCompress -->|"archive bounded flush 后直接写"| CP
  HCompanion -->|"host model + HTTP 均在 hook 内等待"| Ingest

  Ctx --> COther
  Ctx --> CQuery
  Ctx --> CObj
  Ctx --> CDetail
  Ctx -. "entity + expand/quote 时" .-> CGraph
  Ingest --> CWrite
  Ingest --> CDetail
  Ingest -. "202/queued 时移交" .-> Outbox
  CP --> CObj
  CP -. "202/queued 时移交" .-> Outbox
  Outbox -. "稳定 Idempotency-Key replay" .-> CWrite
  Outbox -. "object replay" .-> CObj
  Expand --> CDetail

  OCHook -. "下一轮/idle 归因" .-> Outcome
  DSHPre -. "下一轮/turn end 归因" .-> Outcome
  HPrefetch -. "下一轮/sync_turn 归因" .-> Outcome
```

**总图依据**：OpenCode `packages/opencode-plugin/index.js:L1928-L1937,L2810-L2924,L3170-L3209,L4429-L4503,L4615-L4645`；DSH `packages/dsh-plugin/memory-runtime.js:L2559-L2655,L3255-L3283,L3286-L3410,L4241-L4434`；Hermes `integrations/hermes/mebular-memory/__init__.py:L3626-L3729,L3767-L3846,L4145-L4256,L4544-L4646,L4817-L4951,L5051-L5092,L5547-L5569`；sidecar 路由 `packages/memory-runtime/src/sidecar/server.ts:L1468-L1491,L1584-L1669,L1689-L1801`。

## 3. `/context` 在 sidecar 内的真实顺序

```mermaid
sequenceDiagram
  participant H as Host adapter
  participant S as Sidecar RecallService
  participant O as Internal objects
  participant C as Capability/core

  H->>S: POST /context
  S->>S: gate / turn dedupe / domain resolution
  S->>O: loadSelf（context mode）
  S->>O: loadCheckpoint（context mode）
  par 候选通道
    S->>C: POST /query
  and
    S->>C: POST /search
  and 按条件
    S->>C: history / profile / skills
  end
  S->>C: compact list
  S->>S: normalize + channel prior + score + filters
  S->>S: off baseline 或 planner 决策
  S->>C: 按需 detail / graph expand
  S-->>H: blocks = self → checkpoint → compact/fragment
```

- self 与 checkpoint **依次**加载，不是并行；慢 self 会消耗共享 deadline，使 checkpoint/候选阶段无法启动。`packages/memory-runtime/src/sidecar/recall.ts:L2967-L3031`。
- 非空 query 会同时安排 `/query` 和 `/search`，再以 `Promise.allSettled` 汇总；两个 raw 通道均为空时才可能做 topic `/query` fallback。`packages/memory-runtime/src/sidecar/recall.ts:L3305-L3355,L3422-L3511`。
- 返回 block 顺序固定为 self、checkpoint、其余 block。`packages/memory-runtime/src/sidecar/recall.ts:L5318-L5328`。
- `/context` 绝对 deadline 默认 1500 ms、clamp 到 200–1500 ms；这与 OpenCode 插件自己的默认 2000 ms transport timeout 是两层不同预算。`packages/memory-runtime/src/sidecar/config.ts:L116-L125,L268-L272`、`packages/opencode-plugin/index.js:L142-L160`。
- planner 只过滤/展开 memory fragments；self/checkpoint 已先行加载。输入级显式否定可在所有模式 suppress fragments，但仍保留 self/checkpoint。`packages/memory-runtime/src/sidecar/recall.ts:L3111-L3115,L4114-L4130`。

## 4. OpenCode / OpenChamber

### 4.1 host seam 与调用

| host 事件/入口 | 当前行为 | 同步/异步边界 | 代码依据 |
|---|---|---|---|
| 插件 start | 注册唯一的插件诊断工具 `mebular_status`；runtime active 时注册 context hook 和事件循环，否则继续 discovery poll | start 自身 await 注册/probe；poll 是 timer | `packages/opencode-plugin/index.js:L1834-L1860,L4665-L4692,L4869-L4881` |
| `ctx.session.hook('context')` | 提取最后 user turn，先归因上一轮，再 `/context`；body 带 `includeSelf/includeCheckpoint`、domain/budget/alreadyInjected | **宿主 hook 等待** ensureRuntime 和 `/context`；默认 transport timeout 2000 ms | `packages/opencode-plugin/index.js:L1928-L1937,L2810-L2859,L2927-L2943` |
| context 成功 | blocks/fragments/records 渲染为一个 request-only `event.system` text part；不写普通 session history | 在 hook 内完成 | `packages/opencode-plugin/index.js:L2508-L2547,L2884-L2924` |
| `ctx.event.subscribe` | 订阅 12 类 inbox/execution/idle/text/tool/compaction 事件 | 事件流内 `void handleEvent(event)`；Runtime I/O 不持有事件流/模型回合 | `packages/opencode-plugin/index.js:L43-L56,L4615-L4645` |
| assistant/tool/inbox/execution/idle | 进程内 buffer；succeeded/idle/failed/interrupted 读取近期 context 并 finalize；可选后台当前模型抽取后 `/ingest` | 各 background task 内会 await，但不阻塞宿主事件流 | `packages/opencode-plugin/index.js:L2963-L3108,L3170-L3209,L3305-L3340,L4546-L4588` |
| `session.compaction.ended` | 可先单独 ingest compaction summary，再构造 schema-2 或 summary-only checkpoint；GET revision + PUT，202 后轮询权威 GET | 后台事件任务；pending 轮询在内存中 | `packages/opencode-plugin/index.js:L4188-L4300,L4429-L4503`；pending/retry `L3975-L4092` |
| detail | `controller.expandDetail()` 校验本地 10 分钟 recall/fragment 后 `/expand` | 显式调用者等待；**不是自动 host event，不是注册工具** | `packages/opencode-plugin/index.js:L4392-L4426,L4665-L4679` |
| outcome | 下一 user turn 分 `missed/corrected/too_shallow/too_deep/reasked/accepted`；idle/succeeded 安排弱 `ignored` | `void track(...)` fire-and-forget；无 host spool/重试队列 | `packages/opencode-plugin/index.js:L2606-L2808,L4552-L4565` |

### 4.2 buffer、重试和撤销

- 普通 ingest 使用稳定 `requestId`/`Idempotency-Key`，网络/timeout/429/5xx 最多两次总尝试；穷尽后丢弃，无 durable requeue。`packages/opencode-plugin/index.js:L3170-L3209,L3204-L3293`。
- buffer、outcome、recall expand cache 和 checkpoint pending 都是进程内状态；dispose/hot revoke 会 abort/clear，而不是持久化 flush。`packages/opencode-plugin/index.js:L2326-L2360,L4694-L4729`。
- 默认 `outcomeIgnoredDelayMs=600000`，但实际 delay 还取 `outcomeWindowMs*75%`；默认 120 s 窗口使弱 `ignored` 约 90 s 后触发，不是 10 分钟。`packages/opencode-plugin/index.js:L167-L170,L2728-L2751`。

## 5. DSH

| host 事件/入口 | 当前行为 | 同步/异步边界 | 代码依据 |
|---|---|---|---|
| `agent/pre-step`, step 1 | 先刷新 tool restriction，await `next()`；仅 enter 且真实 human turn 做 `/context`；显式 404/405 才 `/recall` fallback | **pre-step 等待** `/context`，fallback 时再等待第二次 HTTP | `packages/dsh-plugin/memory-runtime.js:L2559-L2643,L3255-L3283` |
| context projection | source-tagged `mebular-memory` session surface 最多保留一个当前节点；no-hit/error 用空 projection 清掉旧投影；没有可管理 surface 就拒绝注入 | 在 pre-step 内完成 | `packages/dsh-plugin/memory-runtime.js:L938-L1009,L2644-L2655,L3262-L3283` |
| `session/event` | 只接收 live own events；user/assistant/tool 变 chunk；自身 injection、继承前缀、planner traffic 排除 | listener 只 enqueue，HTTP worker 异步 | `packages/dsh-plugin/memory-runtime.js:L1165-L1177,L1250-L1281,L4354-L4434` |
| ingest worker | `extractor:auto`，按 session 组 batch，稳定 request ID；默认 16/250 ms | 后台 worker | `packages/dsh-plugin/memory-runtime.js:L3286-L3410` |
| compaction | start → summary → `compact-checkpoint` replacement → end；缺 summary/replacement 或 error 不写 | 完整 fold 进独立 job queue；worker 做 GET/PUT/reconcile | `packages/dsh-plugin/memory-runtime.js:L4241-L4351`；worker `L3748-L4038` |
| 可选 maintenance | idle 时可由 DSH 当前模型生成 candidate-only `extractor:host` ingest | 异步；**默认 disabled**，此时 `agent/status` listener 不注册 | `packages/dsh-plugin/memory-runtime.js:L4651-L4788,L4791-L4840,L4862-L4867`；默认 `L128-L136` |
| detail | `adapter.expandRecall()` → `/expand`；sidecar 负责 domain/detail 读取 | 显式调用者等待；非普通 session event | `packages/dsh-plugin/memory-runtime.js:L3186-L3252,L5037-L5045` |
| outcome | 下一 human pre-step 归因；`turn/end` 可安排 `ignored` | fire-and-forget；无持久重试 | `packages/dsh-plugin/memory-runtime.js:L2584-L2587,L2861-L2971,L4407-L4414` |

**队列事实**：默认 ingest queue 256、满时 drop-oldest；初始请求后最多两次 retry，最终失败明确 drop。checkpoint queue 默认 32，也 drop-oldest 并标 `queue_overflow`。两者均无 durable host spool。`packages/dsh-plugin/memory-runtime.js:L79-L137,L1622-L1735,L1738-L1841,L3394-L3406`。

**listener 耦合**：`session/event` 只在 ingest 或 checkpoints 至少一个开启时注册。因此两者都关时，`assistant/message`/`turn/end` 的 host-plan 与 `turn/end` ignored 调度也不存在；下一 human turn 的 outcome 归因仍可由 pre-step 发生。`packages/dsh-plugin/memory-runtime.js:L4407-L4414,L4852-L4867`。

## 6. Hermes

| host seam | 当前行为 | 同步/异步边界 | 代码依据 |
|---|---|---|---|
| provider registration/initialize | manager 注册一个 provider；initialize 绑定 profile、discovery/token，打开 per-profile spool，client 存在时启动 worker | 初始化做本地 I/O；worker 后台运行 | `integrations/hermes/mebular-memory/__init__.py:L3626-L3729,L5916-L5924` |
| `prefetch` | 先归因上一轮；cache miss 调 `/context`，404/405/501 类不支持才 `/recall` | **同步阻塞 urllib**；默认每次 2.0 s，auth refresh/fallback 可增加请求 | `integrations/hermes/mebular-memory/__init__.py:L3767-L3799,L4145-L4256`；默认 `L392-L410` |
| `queue_prefetch` | 最多四个 daemon/context 线程暖 cache；不写真实 turn outcome | 异步；前台等待已有 warmup 最多约 0.4 s | `integrations/hermes/mebular-memory/__init__.py:L3801-L3846,L4273-L4287` |
| `sync_turn` | 选最新 turn、5 秒重复去重、稳定 payload，然后 `_enqueue` | **网络异步、磁盘同步**：返回前做 spool append | `integrations/hermes/mebular-memory/__init__.py:L4544-L4623,L5051-L5092`；atomic spool `L2577-L2655` |
| `on_pre_compress` | archive ingest + bounded flush；随后直接 checkpoint PUT；冲突可 GET + 一次 retry | **不是纯异步**：flush 和直接 checkpoint 可阻塞；异常吞掉并返回空串 | `integrations/hermes/mebular-memory/__init__.py:L4625-L4646,L4754-L4873` |
| session end/switch/shutdown | end 做 archive + bounded flush，不默认 checkpoint；switch flush/rebind；shutdown 约 3 s bounded drain | 显式 bounded wait | `integrations/hermes/mebular-memory/__init__.py:L4648-L4748` |
| companion `pre_llm_call` | 可选；用已完成 history 调 host model，candidate-only `chunks:[]`、`extractor:host` `/ingest` | **完全同步 hot path**；失败丢弃，不进 provider spool | `integrations/hermes/mebular-companion/__init__.py:L1076-L1163` |
| companion `post_llm_call` | 后台生成下轮 host plan；provider 读取/删除/校验后附到 `/context` | 异步生成，plan 文件不是 ingest spool | `integrations/hermes/mebular-companion/__init__.py:L1014-L1070,L1218-L1227`；消费 `integrations/hermes/mebular-memory/__init__.py:L4042-L4143` |
| detail | `expand_detail()` → `/expand` | 同步显式调用；无本地 raw read | `integrations/hermes/mebular-memory/__init__.py:L4500-L4538` |
| outcome | 下一前台 prefetch 归因；sync_turn 安排 delayed ignored | daemon/context thread；主 outcome helper 无通用 auth-refresh retry | `integrations/hermes/mebular-memory/__init__.py:L3875-L4025,L4565-L4567` |

### 6.1 Hermes spool 与 sidecar outbox 的移交

- spool 默认 100 项、共享 16 MiB、30 天或更早 operation deadline；满时**拒绝新项**，不是 drop-oldest。`integrations/hermes/mebular-memory/__init__.py:L116-L135,L2577-L2655,L5051-L5074`。
- 默认 `sync_max_attempts=12`，backoff 0.5 s 指数到 30 s，Retry-After 上限 300 s；permanent error 进 dead，mode mismatch 暂停 admission/replay但保留已持久化 pending。`integrations/hermes/mebular-memory/__init__.py:L5124-L5140,L5397-L5527`。
- ingest committed/duplicate 或明确 queued/outbox handoff 会删除 host item；handoff **不等于图已提交**。checkpoint 202/pending 同样移交并删除 host copy，不保留 OpenCode/DSH 式 host polling entry。`integrations/hermes/mebular-memory/__init__.py:L5297-L5387,L4875-L4890,L4937-L4951`。

## 7. self、detail、outcome 的边界

### self

- OpenCode/DSH/Hermes 分别在 `/context` body 请求 self：OpenCode 可配置且默认 true，DSH/Hermes 正常路径硬编码 true。`packages/opencode-plugin/index.js:L161-L162,L2839-L2854`、`packages/dsh-plugin/memory-runtime.js:L2595-L2611`、`integrations/hermes/mebular-memory/__init__.py:L4168-L4181`。
- 未找到三个自动 host 事件路径中的 `PUT /self`；OpenCode `requestIsWrite` 能识别 `/self/` 只是通用分类，不是调用证据。OpenCode/DSH 测试也有 zero `/self/` 断言：`tests/opencode-plugin/plugin.test.mjs:L4235-L4250`、`tests/dsh/memory-runtime.test.mjs:L4015-L4025`。
- 独立 sidecar `GET/PUT /self/:agentId` 存在，SelfRecord 写经 capability internal-object，可能 202/outbox pending。`packages/memory-runtime/src/sidecar/server.ts:L1634-L1669`、`packages/memory-runtime/src/sidecar/internal-objects.ts:L2004-L2091,L2116-L2152`。

### detail

- host 不直接调用 capability `/detail`，而由 sidecar 做 trace/agent/thread/fragment scope 校验后读取。expand 不可用时可以 HTTP 200 + `detail:null` + `degraded:true`。`packages/memory-runtime/src/sidecar/recall.ts:L2063-L2194`、`packages/memory-runtime/src/sidecar/server.ts:L1749-L1823`。
- 另有治理 `GET /details/:id`，不是上述 host adapter 的正常路径。`packages/memory-runtime/src/sidecar/server.ts:L1804-L1823`。
- 仓库内找到 expand 方法和测试，未找到生产 UI/工具调用者；外部宿主是否调用属于**未验证**。

### outcome

- 新 host outcome 需要匹配 trace/agent/thread/turn/host 的 binding token；有效结果更新本地 trace/outcome history 与 policy 统计。新 token 请求拒绝 `note`；legacy tokenless `note` 可兼容接收但忽略、不持久化。`packages/memory-runtime/src/sidecar/recall.ts:L1787-L1800,L1844-L1908,L1923-L2037`。
- `trace=off` 或 deadline 导致 trace 未持久化时没有可用 trace/binding，宿主不保存 outcome context。DSH 明确如此：`packages/dsh-plugin/memory-runtime.js:L2821-L2853`；OpenCode 同样要求 traceId：`packages/opencode-plugin/index.js:L2610-L2626`。
- outcome 是 attribution/policy 路径，不是记忆图事件，也不保证跨设备同步。

## 8. spool / outbox / retry 分层

| 层 | 是否持久化 | 满队列 | 重试/终态 | 不能推出的结论 |
|---|---|---|---|---|
| OpenCode host buffer/pending | 否 | 进程内有界 | ingest 两次总尝试；checkpoint 有界内存轮询 | 200/202 不等于跨重启可靠；shutdown 不保证 flush |
| DSH host queues | 否 | ingest 256、checkpoint 32，drop-oldest | ingest 初次 + 2 retry；失败 drop；checkpoint 有界 reconcile | queue accept 不等于 capability commit |
| Hermes host spool | 是，`queue.jsonl` | 默认 100/16 MiB，拒绝新项 | 默认 12 次；dead；mode block 保留 pending | queued handoff 不等于图 commit |
| sidecar outbox | 是，每 operation JSON | 默认 1000/16 MiB，`outbox_full` 拒绝新写 | 默认 5 s timer、20 项/run；单次 capability attempt；lease + backoff + dead/deadline | outbox 删除前还需权威 settlement；不是图事务 |
| graph event log / SyncManager pending | 是（图事件/同步状态） | 另一套协议边界 | per-peer ACK/watermark 驱动 | 与 host spool、sidecar outbox 不能互相替代 |

Sidecar 依据：`packages/memory-runtime/src/sidecar/local-layer.ts:L413-L443,L519-L579`、`packages/memory-runtime/src/sidecar/outbox-replayer.ts:L221-L325,L342-L489`。outbox replay 以原 `requestId` 作 `Idempotency-Key`，且 `retries:0`；成功响应后还要 `onSettled` 权威确认，不能仅凭 HTTP 2xx 删除。

## 9. light MCP 与 immersive；工具隐藏范围

共享 MCP server 始终是 29 个工具（13 memory + 16 task），immersive 不替换该 server。`packages/mcp/src/tools.mjs:L1-L7,L37-L54,L377-L384`。

| 宿主 | light MCP | immersive 工具处理 | 重要边界 |
|---|---|---|---|
| OpenCode/OpenChamber | 无显式 URL 且无 active discovery 时，不发起正常 sidecar 数据面请求；保留 MCP 工具 | 对普通 agent 当前 `event.tools` 中匹配前缀者做 `delete`；默认 `mebular_`；governance agent 例外 | 不隐藏 OpenChamber 原生 memory 工具；native-memory regex 只用于 ingest 排除。`packages/opencode-plugin/index.js:L2480-L2505,L2931-L2939,L2999-L3015` |
| DSH | runtime inactive 时 lifting deny list；MCP mount 与 sidecar 独立 | `tools.restrict({deny})` 只针对发现的 `mcp__mebular__memory_*`；task 工具和 allowlist 保留，memory preset  exempt | light 下普通 MCP 工具仍在。`packages/dsh-plugin/memory-runtime.js:L4437-L4509,L4525-L4582` |
| Hermes | 无 active discovery 时 provider 无 client/不自动 HTTP；已有 spool 不擦除 | provider `get_tool_schemas()` 返回空；**不 mask 另行配置的 MCP 工具** | 内置 `MEMORY.md`/`USER.md` 不镜像。`integrations/hermes/mebular-memory/__init__.py:L3731-L3761` |

**显式 URL caveat**：把“light 零 HTTP”当绝对命题不安全。DSH `staticUrl` 可绕过本地 discovery gate；OpenCode 显式 URL 仍 probe `/status`；旧 URL 打到休眠 sidecar 时，非诊断路由会收到 409 `mode_mismatch`。`packages/dsh-plugin/memory-runtime.js:L2043-L2060`、`packages/opencode-plugin/index.js:L2362-L2448`、`packages/memory-runtime/src/sidecar/server.ts:L1229-L1234`。

因此，**工具隐藏不是隐私/评测 none 边界**：light 可能仍能显式调用 MCP memory 工具；immersive 的自动注入与工具可见性又是两个不同变量。

## 10. 文档/代码差异（当前代码为准）

| 文档口径 | 当前代码事实 | 严重度/备注 |
|---|---|---|
| OpenChamber 指南两处写默认 recall timeout 800 ms：`docs/integrations/OPENCHAMBER.md:L165-L170,L254-L258` | 插件默认 2000 ms：`packages/opencode-plugin/index.js:L155-L160`；包 README 也写 2000：`packages/opencode-plugin/README.md:L131-L134` | 中；影响延迟预算与 benchmark 配置 |
| Hermes 指南写 `recall_timeout=1.5`：`docs/integrations/HERMES.md:L218-L230` | 默认 2.0：`integrations/hermes/mebular-memory/__init__.py:L392-L410` | 中 |
| Hermes provider README 写满队列“丢最旧”：`integrations/hermes/mebular-memory/README.md:L166-L173` | `_SpoolFull` 后拒绝新 ingest：`integrations/hermes/mebular-memory/__init__.py:L5051-L5074` | 高；可靠性口径相反 |
| 同 README 把 mode/auth 等笼统写成不可重试并从 spool 删除：`L170-L173` | mode block 保留 pending；auth 在 `sync_max_attempts` 内有界重试；permanent 进 dead：`integrations/hermes/mebular-memory/__init__.py:L5457-L5527` | 高 |
| 同 README 写 checkpoint 失败/lease conflict 留 pending 后重试：`L162-L164` | 初始 lease conflict 属 non-retryable 分类时直接失败；queued replay conflict 可 dead，并非统一 pending：`__init__.py:L364-L390,L4892-L4906,L5496-L5508` | 中 |
| DSH/Hermes 指南称 committed 必须 completed + confirmed record/detail writes：`docs/integrations/DSH.md:L278-L291`、`docs/integrations/HERMES.md:L288-L296` | DSH 对 `extraction.status=completed` 即增 committed：`packages/dsh-plugin/memory-runtime.js:L3348-L3380`；Hermes completed/duplicate 也可 committed：`integrations/hermes/mebular-memory/__init__.py:L680-L718` | 中；指标口径需修正或重命名 |
| OpenCode README 最后写 idle ignored 默认 10 分钟：`packages/opencode-plugin/README.md:L185-L192`；介入设计写“at least 10 minutes”：`docs/design/0.4.0-intervention-policy.md:L267-L284` | 实际取 min(配置, 75% outcome window)，默认约 90 秒：`packages/opencode-plugin/index.js:L2728-L2751` | 中 |
| OpenCode README 写归因只保存 hashes/entities/topics 且无 token：`packages/opencode-plugin/README.md:L182-L191` | 还在内存保存 opaque bindingToken、trace/turn ID、action/depth/timer；不持久化不等于不保存：`packages/opencode-plugin/index.js:L2610-L2645` | 低/隐私描述不精确 |

## 11. 已有静态测试覆盖与证据边界

| 区域 | 当前仓库测试位置 | 本次结论边界 |
|---|---|---|
| OpenCode | `tests/opencode-plugin/plugin.test.mjs`：context/outcome/ingest、light、expand、checkpoint、tool coexistence、zero self | 未运行；OpenCode process 证据不自动等于 OpenChamber Desktop 证据 |
| DSH | `tests/dsh/memory-runtime.test.mjs`、`tests/dsh/memory-runtime-e2e.test.mjs` | 未运行；real Cordis + fake Runtime 不等于真实模型质量 |
| Hermes | `integrations/hermes/tests/test_mebular_hermes.py` | 未运行；provider 测试不自动等于真实 Hermes 进程端到端 |
| sidecar | `packages/memory-runtime/tests/sidecar/recall-http.test.ts`、`objects-http.test.ts`、`outbox-replayer.test.ts`、`replay-permanent.test.ts`、`outcome-binding.test.ts` | 未运行；大量 fake capability 测试不能证明真实 core 分数传播 |
| real-host harness | `tests/integration/host-e2e/opencode-real-runtime.mjs`、`dsh-real-runtime.mjs`、`hermes-real-runtime.mjs` | 本次未执行；Hermes harness 的 host 驱动边界需与生产进程区分 |

## 12. 未验证 / 待决策

- **未验证**：本轮未执行任何 host、sidecar 或 real-model 测试；没有新时延、可靠性或质量结果。
- **未验证**：OpenChamber Desktop 的真实生产事件序列；共用 OpenCode 插件代码不能替代 Desktop 实测。
- **未验证**：三个 expose 的 detail expand 方法是否被仓库外 UI/宿主实际调用。
- **未验证**：Hermes companion 动态注册 `post_llm_call` 在所有受支持 loader 上是否都被接受；manifest 与动态 hook 的加载行为不能仅由本仓库定论。
- **待决策**：committed 指标究竟应表示“extraction completed”还是“至少一个 record/detail 权威对象已确认”。本文只记录代码事实，不擅自改名或改口径。
- **待决策**：light MCP 是否允许显式 memory 工具参与所谓 none 对照。若用于 benchmark，必须另设工具面控制，不能沿用产品名直接推断。
