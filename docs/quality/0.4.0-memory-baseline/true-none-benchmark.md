# W0-D · true-none benchmark 设计与四臂验收

- **基线**：`origin/main@ea6b3aa766deb7c8aaf63ddf673fa97229096397`
- **范围**：只写设计与验收；**不实现 adapter、benchmark、产品代码或测试**。
- **证据纪律**：当前 commit 没有 `bench/memoryarena/**`、`none-control`、`memory_context` 或官方 `eval.py` 实现。本文件不会把外部分支的历史运行当成本 commit 已核验事实。
- **静态核验**：四份 W0 文档中的代码路径/行号已做存在性与范围检查；本文件关键代码断言按源码静态阅读核验。**没有运行任何产品测试、bench 或官方 eval**。
- **2026-12-09 修订**：按 Chief 裁定的四臂定义重写第 4 节。`explicit` 改为“Agent 真实显式读取记忆”，不再是测试专用 always-speak selector；forced always-speak 如保留，只能作为独立诊断 `always-inject`，不属于四臂。全文“三臂”口径同步清理，验收表 N-06/N-07 等重排。

## 1. 当前代码能支持与不能支持的结论

### 1.1 为什么现有开关都不是 none

| 现有状态 | 实际语义 | 为什么不是 true-none | 当前代码依据 |
|---|---|---|---|
| light MCP / `memoryRuntime.enabled=false` | sidecar 通常不启动，自动宿主 ingest/recall 休眠；公共 MCP server/工具仍存在 | 模型或宿主仍可能显式使用 memory MCP；Hermes 内置 memory 等宿主记忆也不因此消失 | `packages/mcp/src/memory-runtime-effective.mjs:L4-L10,L77-L89`；`packages/mcp/src/config-schema.mjs:L590-L595`；29 工具 `packages/mcp/src/tools.mjs:L1-L7,L377-L384` |
| immersive planner `off` | 不跑新 planner，保留 0.3 baseline 候选、self/checkpoint 与注入 | 有 selected candidate 时仍 `speak/inject`；采集也继续 | `packages/memory-runtime/src/sidecar/effective.ts:L77-L92`；`recall.ts:L4133-L4145,L4608-L4632` |
| diagnostic `shadow` | planner 只给非 enforced advice，实际执行 baseline | baseline fragments 仍注入；仅记录 wouldAction/wouldDepth | `packages/memory-runtime/src/sidecar/recall.ts:L4383-L4399` |
| `trace=off` | 不持久化 trace、binding、持久 policy decision/outcome | `/context`、召回、注入、采集仍运行；部分进程内 lastDecision/streak 仍更新 | `recall.ts:L4697-L4736,L5388-L5403,L5512-L5522` |
| legacy `capture/rawCapture=false` | 旧字段只产生 ignored warning | 不能关闭权威采集路径 | `packages/memory-runtime/src/sidecar/ingest.ts:L917-L927`；`packages/memory-runtime/src/sidecar/config.ts:L526-L544` |
| 工具隐藏 | OpenCode/DSH 普通 agent 的部分 memory 工具被 mask | 只影响工具可见性，不关闭自动 `/context`；light 下又可能保留工具；Hermes provider 不做通用 MCP mask | `packages/opencode-plugin/index.js:L2486-L2505,L2931-L2939`；`packages/dsh-plugin/memory-runtime.js:L4467-L4509`；`integrations/hermes/mebular-memory/__init__.py:L3742-L3745` |
| 单次 planner `defer/silent` | 本轮不注入 memory fragments | self/checkpoint 可保留，下一轮仍可注入，存储/采集不受影响 | `packages/memory-runtime/src/sidecar/recall.ts:L4114-L4130,L5318-L5328` |

另外，30-query fixture 中的 `evidence.kind='none'` 只表示“没有支持答案的记录”，不是 no-memory system arm。`tests/memory/retrieval-quality/README.md:L27-L41`。

### 1.2 当前默认召回也不是一个可随意改名的 raw lexical arm

- sidecar 非空 query 同时调用 `/query` 与 `/search`；`search` 仍有 legacy graph expansion，不受 core query 的 `graphFusion` 开关控制。`packages/memory-runtime/src/sidecar/recall.ts:L3327-L3354`、`src/memory/MemoryService.ts:L1144-L1185,L1349-L1381`。
- lexical-only query 与 search 常缺 relevance/score，sidecar 使用 channel prior、keyword 和其他特征重新评分。`src/memory/MemoryService.ts:L1240-L1250,L1420-L1425`、`packages/memory-runtime/src/sidecar/recall.ts:L1328-L1372`。
- `0.35` 是 candidate final-score cutoff之一，不是唯一过滤，也不是 none 开关。`packages/memory-runtime/src/sidecar/recall.ts:L3642-L3771`。

因此 benchmark 不能把 `off + 当前 sidecar` 命名为“none”，也不能把仅关闭 query graph 命名为“end-to-end lexical-only”。

## 2. 先固定 none 的三个可观测属性

建议把以下属性分开记录，不再只写一个模糊的 `none=true`：

| 属性 | 定义 | 必要证据 |
|---|---|---|
| **M0 · zero model-memory payload** | 最终模型请求中没有 memory-derived fact/episode/observation/detail/compact/checkpoint/self 内容；也没有上一轮遗留 memory block | 对**最终 outgoing model request**做结构化断言；memory slot 只能是预注册的 no-memory 表示 |
| **T0 · zero memory-tool access** | 本 arm 无可直接/间接读取或写入评测记忆的 MCP/宿主工具；memory 工具面为 0；非 memory 工具面与 treatment 相同 | 每轮 tool schema hash + tool-call audit；memory/tool 调用数必须为 0 |
| **S0 · zero retrievable memory state** | add/sync/archive 输入不形成可被本任务或后续任务检索的 Mebular 状态；无跨 task/session 泄漏 | 独立 state home；权威 readback 或等价 store audit 为 0；task 间无残留 |

**推荐术语**：

- `none-suppressed`：满足 M0 + T0，但为了控制物料而允许共享/克隆同一已建语料，**不满足 S0**。它适合测量“注入/介入”的因果效果。
- `none-independent`：满足 M0 + T0 + S0，是独立 bare-agent 对照。它适合测整个记忆系统的净效果。
- `fragments-only-defer`：只 suppress planner fragments，self/checkpoint 仍在。它不是上面任一 true-none，不得改名。

true-none 的四个禁止项必须同时成立，缺一不可：

1. **禁止自动注入**：不得调用 `/context`，也不得用 `/recall` fallback、自动 detail expand 或旧 projection/cache 把记忆送回请求。
2. **禁止显式读取**：不得暴露或调用 memory MCP 工具、capability `/query` / `/search` / `/graph`、`/recall/:id/expand` 等旁路。
3. **禁止 self/checkpoint/compact/detail**：最终 memory slot 不得含 self、checkpoint、compact、detail、历史摘要或上一轮遗留块。
4. **禁止历史状态污染**：不得从上一 task/session 继承 trace、prefetch、policy stats、checkpoint、memory cache 或可检索状态。

宿主原生记忆也必须受控：若目标是比较“Mebular 介入”，可冻结并在四臂一致保留；若目标是“无任何长期记忆”，则 none 与 treatment 的宿主原生 memory 都必须按预注册规则处理。OpenCode mask 并不会隐藏 OpenChamber 原生 memory 工具，Hermes 也明确保留其内置 memory，这些都不能被忽略。

## 3. 两种 none 实现设计（仅设计）

### 方案 A · benchmark adapter 层抑制 `/context`

#### A1. 适用目标

固定相同写入流、相同检索物料、相同候选与预算，只比较“模型是否实际收到记忆”。这是介入策略实验的优先方案。

#### A2. 行为边界

1. `none-suppressed`、`baseline-auto`、`candidate-auto`、`explicit` 使用同一 frozen corpus，或由同一 add stream 产生并在每臂开始时做内容/事件集等价校验；`none-independent` 单独使用不复用任何语料的独立 state。
2. none-suppressed 的 adapter 不调用 `/context`，也不得因 `/context` 缺席而 fallback 到 `/recall`；同时禁止 `/recall/:id/expand`、capability `/query` / `/search` / `/graph`、memory MCP 工具等旁路。
3. 最终 prompt 使用与其余 treatment 臂相同的模板和 renderer，只把 memory slot 设为预注册的 no-memory 表示。
4. 若实验只 suppress fragments 而保留 self/checkpoint，必须改名 `fragments-only-defer`；要满足 M0，则 self/checkpoint/compact/detail 全部不得进入 memory slot。
5. ingest 可继续，仅用于保持写流一致；必须在报告中明确“none-suppressed 不满足 S0”，并用 T0 + final-request audit 证明这些写入没有经旁路回到模型。
6. 对 DSH 还要清掉旧 source-tagged memory projection；对 OpenCode 要检查 request-only system parts；对 Hermes 要检查 prefetch cache 与已格式化 `<mebular_memory>` 文本。只看 `/context` 返回为空不够。

#### A3. 优点与限制

- **优点**：最能控制存储物料、检索配置、模型与任务顺序，直接回答“同一批记忆，注入/介入是否有益”。
- **限制**：不是独立无状态系统；若写路径、工具面或 self/checkpoint 没控制住，仍会有泄漏。

### 方案 B · 独立 none arm

#### B1. 行为边界

1. 不加载 Mebular host provider/plugin/companion，不启动或连接 sidecar，不挂载 memory MCP 工具；保留四臂共有的非 memory 工具。
2. 使用独立、全新的 state home；官方/内部 add 调用仍按同一任务流进入 adapter，但 none adapter 明确 no-op，不落可检索状态。
3. 禁止 host native memory 自动导入、镜像或上一轮 prefetch cache；若保留宿主原生记忆，则该 arm 只能声称“Mebular-independent”，不能声称“无任何记忆”。
4. 每个 task/paper/session 的状态清理规则与其余 treatment 臂对齐；none 不得因“无状态”而获得更短历史或不同 prompt 模板。
5. 最终 prompt 仍走同一 benchmark formatter；对官方 scorer 的兼容处理见第 6 节。

#### B2. 优点与限制

- **优点**：M0/T0/S0 最清晰，可测整个 Mebular 系统净效果。
- **限制**：存储状态与 treatment 天然不同，这是实验定义而非 bug；不能同时声称它测量“同一语料下仅 planner 决策变化”。

### 方案选择门槛

| 研究问题 | 应比较的臂 | 不允许的替代 |
|---|---|---|
| 同一写流/语料下，自动注入是否优于不注入 | `none-suppressed` vs `baseline-auto` | 用 light/off 代替 none；让各臂积累不同语料却不做等价校验 |
| 候选变量（score/provenance/quality gate）是否改善自动臂 | `baseline-auto` vs `candidate-auto` | 同时改 host/model/prompt/budget；让 gate 泄漏到 baseline-auto |
| 整个记忆系统相对 bare agent 是否有净收益 | `none-independent` vs `baseline-auto` | 只关闭注入但仍允许工具/原生 memory；把候选为空叫 none |
| 自动注入 vs Agent 自主显式读取 | `baseline-auto` vs `explicit` | 用 forced always-speak 冒充 explicit；强制 Agent 调用 memory |
| 总是注入的上界诊断 | `always-inject`（独立诊断，不是四臂之一） | 把 always-inject 算成第四臂，或把它命名为 explicit |
| 只过滤 fragments、保留 self/checkpoint 的局部策略 | 另立 fragments-only 实验 | 把结果写成 true-none |

## 4. 四臂合约与独立诊断 `always-inject`

### 4.1 四臂定义

本基线只承认四个实验臂：`none`、`baseline-auto`、`candidate-auto`、`explicit`。历史文本中的“三臂”、把 `explicit` 写成测试专用 always-speak selector、或把 forced always-speak 当作第四臂，均作废。单独写 `auto` 有歧义；下文一律写 `baseline-auto` 或 `candidate-auto`。

`-auto` 指“自动注入臂”，**不表示** `model.source=auto`；source 按冻结配置记录。`baseline-auto` 的现有 `low_score=0.35` 是生产候选过滤，不是这里说的实验 quality gate；`candidate-auto` 的新增 gate 必须另立开关，不能把既有 0.35 冒充成 gate 实验。这里的 quality gate 指**候选层**的预注册打分/准入过滤（例如低于阈值不进入候选），不是 `/context` 的 turn gate，也不是 `low_score` 的同义词；阈值、特征和默认值必须在 W1 前预注册。`candidate-auto` 不改变 candidate source/transport（host/episode/none）、写入流或 extractor；这些若变化，就不是本臂。

| 臂 | 写入流 / 物料 | 自动 `/context` | 显式 memory tool | 候选 / 注入规则 | 最终 memory slot | 必须记录 |
|---|---|---|---|---|---|---|
| **none** | `none-independent`：add no-op、独立 state；`none-suppressed`：与 treatment 等价的 frozen corpus/克隆，ingest 可继续 | 否；不得用 `/recall` fallback | 否；schema 不暴露，T0 | 不检索、不注入；self/checkpoint/compact/detail/history 全部不得进入请求 | 预注册 no-memory 表示；memory bytes=0 | M0/T0/S0 子类型、corpus 等价、state readback、tool schema hash、tool calls=0、final request audit |
| **baseline-auto** | 与预注册 add stream 一致 | 是；冻结当前生产 `/context`：immersive 配置、source/planner、dual `/query`+`/search`、过滤/排序/预算、self/checkpoint | 否；按预注册 mask，防止显式旁路 | 生产候选与注入决策原样；新增实验 quality gate 关闭；现有 0.35 low_score 按生产保留；不得改 score/provenance | 实际 `/context` 输出经统一 renderer；允许 self/checkpoint；不得合成 | config/commit hash、`/context` req/resp、configured/resolved source、fallback、decision/applied、selected/injected IDs、bytes/tokens、trace/degraded |
| **candidate-auto** | 同 baseline-auto | 是；同一 host seam/路径/注入决策 | 否；同 baseline-auto mask | 只允许改变候选层变量：score 校准/归一化、provenance 字段、quality gate；新增 gate 若合入产品必须默认关闭，本臂显式开启并记录；query/search 通道、类型/域/生命周期过滤、dedupe/conflict、low_score、detail 可用性、预算、选择/动作全部固定 | 实际 `/context` 输出；除候选变量外不得有可见差异 | baseline-auto 全部证据 + gate 配置/版本/开关、每候选 score/provenance、gate 决策、候选前后 diff、其余配置未漂移证明 |
| **explicit** | 同一 add stream/frozen corpus；adapter 抑制自动 `/context` | 否；不得 `/recall` fallback、自动 expand、self/checkpoint/compact 注入 | 是；真实只读 `memory_query`/`memory_search`（可预注册扩展只读工具）；不暴露 write/admin；不得强制调用 | 无自动候选/注入；记忆只能来自本任务真实 tool call；零调用合法；不得用 forced selector 或合成候选 | 固定 no-memory 表示；记忆仅以真实 tool result 出现；`memory_context` 按预注册渲染实际返回或 `None`，不得含未返回内容 | tool schema hash、每次 call 的 name/args/query/time、返回 candidates/IDs/content/bytes、零调用轮、final request、无自动端点、无 forced selector |

**`explicit` 的真实性要求**：

- `explicit` 不是“always-speak selector”，也不是“adapter 替 Agent 先检索再注入”。它是 Agent 在本任务中通过真实 `memory_query` / `memory_search` 或真实显式只读端点自主读取记忆。
- 不得在 user prompt 中添加“请使用记忆”之类的强制指令，不得由 harness 预调用 memory，不得用 forced selector 合成 candidate；Agent 可以选择零调用。
- 零调用是合法观测，必须报告调用率；零调用轮不能声称记忆收益。
- 每次实际调用必须记录 tool name、参数/query、时间、返回 candidates/IDs/content/bytes 和错误；不得只记录“调用过”。
- 若使用真实显式端点而不是 MCP 工具，必须是同一 capability 的只读端点，并预注册其语义；不能用一个测试专用 transport 冒充真实读取。
- 当前真实工具名和 read scope 见 `packages/mcp/src/tools.mjs:L22-L41`；`memory_query` / `memory_search` 定义见 `L126-L210`。

**两个 auto 臂的诚实性要求**：`baseline-auto` / `candidate-auto` 必须保留 configured source、resolved source、fallbackReason、decision/applied 和每轮实际 planner；`model.source=auto` 可能消费 host/local/API plan 或回退 heuristic，若臂内实际 planner 混合，报告不得统称“本地模型 planner 已生效”。`candidate-auto` 还必须证明除候选层变量外没有第二个变量漂移。

### 4.2 四臂定义的最低可执行证据

下表是最低门槛，不是实现方案。每臂都必须独立回答“自动写入 / 自动 context / 显式 tool / 最终 slot / 原始证据”五个问题；缺一项即不能把该 run 标成该臂。

| 臂 | 自动写入 | 自动 `/context` | 允许显式 memory tool | 最终 memory slot 要求 | 必须记录的原始证据 |
|---|---|---|---|---|---|
| **none-independent** | 否；add 调用 no-op，独立 state home | 否 | 否；schema 不暴露，T0 | 预注册 no-memory 表示；0 memory bytes；无 self/checkpoint/compact/detail/history | add no-op audit、state readback=0、tool schema hash、tool calls=0、sidecar read calls=0、final request audit、task 间无残留 |
| **none-suppressed** | 是；只维持同一写流，或使用等价 frozen corpus | 否；无 `/context`、`/recall` fallback、自动 expand | 否；T0 | 预注册 no-memory 表示；0 memory bytes；无 self/checkpoint/compact/detail/history | corpus 等价校验、ingest 事件、final request audit、无 `/context`/`/recall`/expand、tool calls=0、M0/T0 证据 |
| **baseline-auto** | 是；预注册 add stream | 是；当前生产 `/context` 冻结 | 否；masked，防止显式旁路 | 实际 `/context` 输出经统一 renderer；无合成内容；self/checkpoint 按生产配置 | commit/config hash、`/context` req/resp、configured/resolved source、fallback、decision/applied、candidate/selected/injected IDs、bytes/tokens、trace/degraded、self/checkpoint |
| **candidate-auto** | 是；同 baseline-auto | 是；同 baseline-auto 的 host/path/action policy | 否；同 baseline-auto mask | 实际 `/context` 输出；只允许候选变量不同；gate 必须显式开启并记录 | baseline-auto 全部证据 + gate config/version/enabled、每候选 score/provenance、gate 决策、候选前后 diff、其余配置未漂移证明 |
| **explicit** | 是；同一 add stream/frozen corpus；adapter 只抑制自动 context | 否；无 `/context`/`/recall`/自动 expand | 是；真实只读 `memory_query`/`memory_search`；不强制调用 | 自动 memory slot 固定 no-memory；记忆仅经真实 tool result 出现；`memory_context` 渲染实际返回或 `None` | tool schema hash、每次 call（name/args/query/time）、返回 candidates/IDs/content/bytes、零调用轮、final request、无自动端点、无 forced selector、`memory_context` 来源 |

**当前 commit 的可执行性边界**：

- 两个 none 口径：产品没有 true-none mode；只能由 benchmark adapter/宿主抑制实现。当前 commit 没有 `bench/**`，因此“设计可审计、运行未验证”。
- `baseline-auto`：当前生产 `/context` 存在；仍需 benchmark adapter 固定 add stream 和保存原始请求证据。
- `candidate-auto`：当前 commit 未找到 candidate quality-gate / score / provenance 的实验配置或 arm-owned harness；该臂需要 W1/W0-E 实现或单独 adapter，当前**不能执行**。
- `explicit`：真实 `memory_query` / `memory_search` 工具存在，但“关闭自动 `/context` + 只暴露只读 memory 工具 + 记录真实调用”的 benchmark harness 不在当前 commit，当前**不能执行**。
- 因此 W0-D 只给合同与验收，不得声称四臂已跑通；任何“四臂通过”的结论都必须等对应 run artifact。
- 若 W0-E 的门槛是“四臂已可执行”，当前状态是 **blocked**：缺的不是文档定义，而是 candidate-auto 的 arm 配置与 explicit 的 benchmark harness。若门槛是“设计与验收合同完成”，可进入 review，但必须把 candidate-auto/explicit 标为未实现，不能写成通过。

### 4.3 独立诊断 `always-inject`（不属于四臂）

若需要“总是注入”的上界诊断，只能命名为 `always-inject`，并作为独立诊断报告：

- 复用 `baseline-auto` 的 frozen corpus、候选集、排序、eligible filters（含预注册的 0.35）、detail 可用性和预算。
- forced always-speak selector 只在有 eligible candidate 时按固定 depth/预算注入；无候选时不得编造 memory block。
- 记录 forced 规则版本、eligible/selected/injected IDs、跳过的唯一允许原因（无候选/预算/详情不可用）。
- 不得把 `always-inject` 叫 `explicit`，不得把它算成四臂之一，也不得用它替代 `explicit` 的“Agent 自主读取”结论。0.4.0 设计文档把 answer quality 写成“no-memory / always-inject / policy”，这里的 `always-inject` 同样是独立诊断名，不是四臂臂名。`docs/design/0.4.0-intervention-policy.md:L303`。

## 5. 同模型 / 同 prompt / 同 judge 的冻结协议

### 5.1 代码与任务

- 冻结产品 commit、benchmark commit、lockfile、sidecar/capability 包版本、host adapter 版本、官方 benchmark commit、兼容 patch hash、dataset revision/hash 和 task manifest。
- 任务选择不得读取 answer、expected score、模型表现或 post-hoc difficulty；dev/holdout 分开。
- 四臂任务集合、task/paper 顺序、每任务 add 流、背景材料、最大步数、超时/重试策略一致。
- 四臂各自独立 state，或 suppressed 实验使用经等价校验的克隆；禁止上一臂的 trace、prefetch、policy stats、checkpoint 或 memory cache 泄漏到下一臂。

### 5.2 agent model

- 固定实际 provider、model name **与可获得的 revision/snapshot**、endpoint、system prompt、temperature、top-p、max tokens、reasoning effort、工具列表和 transport patch。
- 四臂的非 memory 工具必须相同。memory 工具面按臂预注册：`none` 与两个 auto 臂不暴露直接 memory MCP 工具（none 是 T0，auto 是防止显式旁路）；`explicit` 只暴露真实只读 `memory_query`/`memory_search`（及预注册的只读扩展），不暴露 write/admin。每臂记录 tool schema hash；不得把工具面差异伪装成无差异。OpenCode/DSH 生产默认 `hideMemoryTools=true` 且 `includeSelf/includeCheckpoint=true`（`packages/opencode-plugin/index.js:L152-L162,L1034-L1044`；`packages/dsh-plugin/memory-runtime.js:L83,L2601-L2602`），baseline-auto 必须冻结这些实际值，而不是假定。
- 若 `baseline-auto` 坚持完全生产原样而生产配置暴露 memory 工具，则该差异必须单独记录，不能把“自动 context”与“显式工具读取”混成一个 auto 结论。
- 记录每次实际请求，而不是只记录配置文件；模型 fallback、retry、提供商路由变化必须显式进入结果。

### 5.3 prompt

“同 prompt”定义为：**同一模板、同一背景、同一问题、同一非 memory 指令和工具说明，只有预注册 memory slot 可不同**。有记忆与无记忆的完整请求不可能也不应伪称字节完全相同。

验收时对最终请求做规范化：

- `none` / `baseline-auto` / `candidate-auto`：移除唯一 memory slot 后，prompt bytes/hash 应一致；不得让 none 使用裸 user text、auto 却多一套 system instruction。
- `explicit`：除了 memory slot，还必须移除 memory 工具定义、memory tool call 消息和 tool result 消息，再比较其余 prompt bytes/hash；非 memory 工具 schema 必须相同。`explicit` 必然比另外三臂多出只读 memory 工具，不能声称“工具面完全相同”，只能声称“非 memory 工具面相同 + memory 工具面已预注册并记录”。
- renderer、User 前缀、no-memory 表示、token/byte budget、truncation 规则和 `explicit` 的 tool-result 渲染规则必须版本化。

### 5.4 judge

- 固定 judge provider/model/revision、judge prompt、temperature、backend、transport patch、答案提取规则和 scorer commit。
- 先冻结四臂 answers，再统一 judging；judge 不得写 memory、改变 retrieval、影响后续 prompt。
- 尽可能 arm-blind；保留每题原始 answer 与 judge 输出，不能仅保留 aggregate。
- 内部模型 judge 即使走官方 scorer，也仍应标 `scope:internal`、`official:false`；“官方评分脚本”不等于“官方 judge/leaderboard 结果”。

### 5.5 重复与统计

- 单次逐臂运行只能作 descriptive smoke，尤其在 model/judge temperature 非零时不能作因果结论。
- 预注册重复次数/seeds、primary metric、task/paper cluster、配对效应与非劣界；尽量 paired、randomized/interleaved arm order。
- 任何根据 holdout 结果调参的行为都把该 holdout 降级为 dev，并另建 holdout。

## 6. `none-control` 的 `memory_context=null` 修复原则

> 本节是**未来 adapter 的设计约束**。当前 commit 的产品代码/测试中搜索不到 `none-control`、`memory_context` 或官方 `eval.py` 实现（文档/CHANGELOG/ROADMAP 的提及不算实现），所以历史 71 行 null、具体 exception/stack 和官方代码行号均为**本基线未验证**，不能写成当前代码事实。

### 6.1 不可突破的原则

1. **不修改官方 `eval.py`**；同样不得私改官方 environment、judge prompt、task loop 或 scoring formula 来让 none 通过。
2. 兼容修复只能发生在**benchmark-owned adapter / provider / prompt formatter**：在请求和结果进入官方路径前，就产生符合官方输入合约的表示。
3. 所有提交 official eval 的 result row，`memory_context` 必须是**非 null 字符串**。none 无内容或 explicit 零调用时使用预注册、固定的字符串 `None`（或官方明确接受的等价空上下文字符串），不能使用 JSON `null`。
4. 若官方路径靠 `<memory_context>` envelope 提取上下文字符串，则 adapter 必须在每次 scored action 中稳定提供该 envelope；不能只修一部分失败行。
5. 不得在运行后编辑 `result.jsonl` 把 null 批量改成字符串；不得用自写 SR/PS 代替官方 `all_results.json` 后仍称 official score。
6. 保存官方 subtree 的 commit 与 hash，验收时证明无本地 patch；只读取/复制官方 scorer 生成的 summary，并记录 artifact hash。

### 6.2 一个明确标注的格式示例

以下只是**设计示例，不是当前仓库代码或已运行结果**：

```text
<memory_context>
None
</memory_context>
User: <同一任务问题>
```

`baseline-auto` / `candidate-auto` 必须使用同一外层模板，只替换 memory slot 内容。`explicit` 的自动 memory slot 固定为同一 no-memory 表示；真实 tool result 另行记录，`memory_context` 只能渲染实际返回的 candidates 或 `None`，不能把 forced selector 的结果塞进这个字段。这样 scorer 看到的是字符串上下文，而不是缺失字段或 null。

### 6.3 bare-prompt identity 与可评分性的取舍

- 若研究要求 none 的 user prompt **逐字不变、完全无 envelope**，而固定的官方路径确实无法为这种结果评分，则应保留它为 unscored diagnostic，或推动 upstream 修复后 pin 一个新官方 revision。
- 不得为了得到分数，一边加 envelope/改变 prompt，一边仍宣称它是 byte-identical bare-prompt none。
- `none-enveloped` 与 `none-identity-unscored` 可以并存，但必须分名、分 artifact、分结论。
- `explicit` 也必须有可评分的 `memory_context` 字符串：零调用时用固定 `None`，有调用时只渲染真实返回的 candidates；不得用自动 selector 生成内容，也不得把“Agent 没调用”改写成“注入了但没答好”。

## 7. 71-task internal 与 30-query smoke 的证据边界

### 7.1 71-task internal

**当前 commit 可核验的只有边界声明，不是运行结果**：

- `docs/design/0.3.9-retrieval-architecture_CN.md:L683-L690` 明确禁止把 `bench/memoryarena/**` 混入产品路径，说明 benchmark 在独立 orphan 分支。
- 同文档 `L692-L705` 只要求“71-task Phys 子集与 701/4,850 全量口径分开”。
- `README.md:L188-L205` 说明完整 20-paper/701-task/4,850-subtask run 未包含，benchmark harness/evidence 在独立分支；其中描述的既有内部运行是更早的一篇/三 subtasks，不是当前 commit 的 71-task 结果。
- 当前 worktree 没有 `bench/**`；产品代码/测试中搜索不到 `none-control`、`memory_context` 或官方 `eval.py` 实现（文档/CHANGELOG/ROADMAP 的提及不算实现）。因此 71-task 的完成行数、臂定义、模型、judge、分数、null 行数和失败原因全部标记为**未验证**。

即使未来把外部分支 artifact 作为独立输入提交，也必须遵守：

1. 71-task subset ≠ full benchmark；只能按 manifest 称内部子集。
2. 官方 scorer 路径 ≠ 官方 judge/leaderboard；内部 model/judge 必须保持 internal 标签。
3. 单臂单次结果不能证明 memory benefit；none-control 若 official eval 失败，则该臂没有可比较 official score，不能用任务完成率代替。
4. 必须把 generation completion、scoring completion、zero-leak acceptance 分开；71/71 answers 生成不代表 eval 成功。
5. 引用时附外部 commit、artifact hash、manifest、实际模型/judge、prompt template 和运行次数；W0 不补写任何未在当前 commit 核验的数值。

### 7.2 30-query smoke

当前 commit 有明确的本地证据，但边界很窄：

- 72 条 synthetic records、30 queries，15 dev + 15 new holdout；只评固定 records 上的 candidate retrieval/ranking。`tests/memory/retrieval-quality/README.md:L1-L15`。
- 不评价 write/extraction、planner、最终拒答、模型答案或 judge；没有 planner/context injection，`rawCandidates` 与 `injectedIds` 不可观察。`README.md:L1-L3,L43-L55`。
- 所有记录 synthetic，不读 MemoryArena answer；`none` evidence 是 no-answer 标签，不是 none arm。`README.md:L17-L25,L27-L41`。
- committed `baseline-summary.json` 标记 `scope:internal`、`official:false`、`recordCount:72`、`queryCount:30`，并绑定 `baseCommit=d608e5e...` 与另一个 fixture commit，**不是 ea6b3aa 上的新运行**。`tests/memory/retrieval-quality/baseline-summary.json:L1-L21`。
- summary notes 明确拒绝统计显著性/official claim，并说明 planner injection 不可观察。`baseline-summary.json:L2397-L2405`；设计也说明一条 holdout 翻转约 6.7pp、30 条不能作稳定门禁。`docs/design/0.3.9-retrieval-architecture_CN.md:L546-L562`。

所以 30-query smoke 可用于回归 retrieval ranking 和检查 no-answer evidence 语义，**不能替代** 四臂的最终模型请求、答案质量或 judge 对照。

## 8. 验收清单

### 8.1 arm 语义

| ID | 验收 | 通过条件 |
|---|---|---|
| N-01 | none 类型预注册 | 明确是 `none-suppressed` 或 `none-independent`，列出 M0/T0/S0；不得只写 off/shadow/light |
| N-02 | final-request zero leak | 每个 none 最终模型请求都无 memory-derived block/detail/self/checkpoint/history；旧 projection/cache 也已清理 |
| N-03 | 工具面与旁路受控 | 四臂非 memory 工具一致；`none` memory tool/schema 与调用为 0；两个 auto 臂 mask 直接 memory 工具；`explicit` 只暴露真实只读 memory 工具；每臂 tool schema hash 已记录 |
| N-04 | independent state 为零 | none-independent 的 add 无可检索落库，跨 task/session 无状态残留；有权威 audit |
| N-05 | suppressed corpus 等价 | none-suppressed 与 baseline-auto/candidate-auto/explicit 的 frozen corpus/等价克隆通过内容、domain、lifecycle 与 evidence 校验 |

### 8.2 auto / candidate / explicit 诚实性

| ID | 验收 | 通过条件 |
|---|---|---|
| N-06 | 两个 auto 臂来源可追踪 | 每轮 configured/resolved source、fallback、decision/applied 完整；fallback 不冒充 model hit；baseline-auto 与 candidate-auto 分别记录 |
| N-07 | candidate-auto 单变量隔离 | 只有 score/provenance/quality-gate 候选变量不同；gate 默认关闭，只有该臂显式开启并记录 config/version；query/search 通道、过滤、dedupe、low_score、detail、budget、action policy 无漂移 |
| N-08 | explicit 真实性 | 无自动 `/context`/`/recall`/expand；只有真实 `memory_query`/`memory_search` 或真实只读端点调用；零调用合法；每次调用与返回 candidates 完整记录；无 forced selector、无合成候选、无强制调用 |
| N-09 | 注入可审计 | 每轮 raw/eligible/selected/injected IDs、detail expansion、memory bytes/tokens、degraded/truncated 可回放；explicit 记录 tool result 进入请求的路径 |

### 8.3 公平性与 scorer

| ID | 验收 | 通过条件 |
|---|---|---|
| N-10 | prompt/model 等价 | 删除 memory slot；explicit 还要删除 memory 工具定义、tool call 和 tool result；剩余 prompt hash/bytes 一致；非 memory tools 相同；agent model/revision/参数相同 |
| N-11 | judge 等价且隔离 | judge 配置和 prompt hash 相同；answers 先冻结，judge 不改状态；内部 judge 不称官方 judge |
| N-12 | null 修复在 adapter | 所有 scored rows 的 `memory_context` 为非 null string；官方 `eval.py`/environment/judge/scoring 零修改；无 post-hoc JSONL 重写 |
| N-13 | 完整性与分数来源 | 所有预注册 task 有且仅有预期 result rows，official eval 正常完成；summary 由官方脚本生成并记录 hash，否则该 arm 标 unscored/failed |
| N-14 | 统计与标签 | 预注册 repeats/clusters/metric；单次只报 descriptive；71 subset、30 smoke、full benchmark 严格分开 |
| N-15 | 可复现 provenance | commit/lock/dataset/manifest/prompt/model/judge/adapter/config/artifact hashes 完整，state 隔离与运行顺序可重建 |

## 9. 必须保留的失败产物

- none arm 若出现任何 memory payload、工具旁路或 state 泄漏，应保留 failing request/audit 并令该 run **无效**，不能只删除该轮后继续汇总。
- `candidate-auto` 若出现候选层以外的变量漂移，或 gate 在 baseline-auto/产品默认中泄漏开启，应保留配置 diff、candidate diff 和 gate 决策，并令该 run **无效**。
- `explicit` 若出现自动 `/context`、`/recall`、自动 expand、forced selector 或合成 memory block，应保留请求/tool audit 并令该 run **无效**。零调用不是失败，但必须作为零调用轮报告；tool error、超时、返回空结果也是结果的一部分。
- `always-inject` 是独立诊断；无候选、预算不足、详情不可用等跳过原因必须保留，不能为了让上界好看而删除。
- official eval 因 null 或其他原因失败时，保留原 `result.jsonl`、stderr、manifest 和“无 score”状态；修复后用新 run ID 重跑，不能覆盖失败证据。
- auto 的 fallback、无候选轮、context deadline、outbox pending 和 memory truncation 都是结果的一部分，不得为了“干净对照”静默过滤。

## 10. 未验证项与冲突 / 待决策

### 未验证

1. 当前 commit 的 71-task harness、运行 manifest、result rows、official eval 输出与任何分数。
2. `none-control` 历史实现、71 个 `memory_context=null` 的具体 artifact、官方 exception 及其代码行号。
3. 官方 MemoryArena 当前/external revision 的实际源码行为；本文件只给“不改官方、adapter 输出非 null string”的兼容原则。
4. 四臂的最终模型请求抑制方案尚未实现或实测；DSH 持久 projection、Hermes native memory、OpenChamber native memory 都需专项审计。
5. 本次没有运行 30-query smoke；只核验其 fixture/summary 与声明边界。
6. 没有真实模型、真实 judge、重复运行或统计功效新证据。
7. 当前 commit 没有 `candidate-auto` 所需的 candidate quality-gate / score / provenance 实验配置或 arm-owned harness；该臂的存在性、默认关闭和单变量隔离均未在运行中验证。
8. 当前 commit 没有 `explicit` 所需的“关闭自动 `/context` + 只读 memory 工具暴露 + 原始 tool call 审计”benchmark harness；`memory_query`/`memory_search` 工具本身存在，但真实 Agent 调用率、工具暴露方式和 `memory_context` 渲染未验证。
9. 四份文档的代码引用只做了静态存在性/行号范围检查；关键行为按源码阅读核验，**没有运行任何产品测试、bench 或官方 eval**。

### 冲突 / 待决策

1. **Chief 需选研究问题**：同一语料的介入效果（none-suppressed vs baseline-auto）、整个系统净收益（none-independent vs baseline-auto）、候选变量效果（baseline-auto vs candidate-auto），还是自动注入 vs 显式读取（baseline-auto vs explicit）。不能一份报告混用。
2. **none 是否含 self/checkpoint**：若保留，只能叫 fragments-only；若称 M0 true-none，必须一并 suppress。
3. **bare identity 与 scoreable envelope**：若二者在固定官方 revision 上不能同时满足，需选择 unscored identity diagnostic 或 upstream 新版本；不得私改官方 scorer。
4. **explicit 的读取规则**：只暴露 `memory_query`/`memory_search`，还是允许 `memory_history`/`memory_graph` 等只读扩展；是否允许真实只读端点；零调用轮如何计入主指标；`memory_context` 如何由实际返回渲染。必须预注册，不能用 forced selector 代替。
5. **两个 auto 臂的实际来源**：是否允许 host/local/API 混合，还是固定只有一种 resolved source；若允许混合，必须按 source 分层报告。baseline-auto 与 candidate-auto 分别记录。
6. **宿主原生 memory**：四臂统一保留只能支持 Mebular 增量结论；要声称“无记忆”则必须另禁用并验证。
7. **既有高参/盘点若称 off、shadow、trace off 或工具隐藏为 none**：与当前代码冲突。本基线不跟随该口径，需 Chief 明确裁决后再改实验标签。
8. **candidate-auto 是否保留为四臂之一**：当前 commit 无 gate/score/provenance 实验配置。若 W1 前不实现，则主分析只能降级为 `none`（两种口径）+ `baseline-auto` + `explicit`，并明确改名；不能把未实现臂写成通过。
9. **explicit 的工具面差异**：`explicit` 必然多出只读 memory 工具，不能声称与 auto 工具面字节相同；需确认验收采用“非 memory 工具相同 + memory 工具面预注册记录”的口径。
