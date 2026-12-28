# Mebular Unified Lexicon & Learning Boundary Contract v4（Unified Lexicon v4 证据词表与自学习边界合同）

- 文档 ID：`unified-lexicon-contract-v4`；目标发布版本：**0.4.0**（**Unified Lexicon v4 是 0.4.0 release blocker**）。
- 文档状态：**提交 G0 两路独立只读评审的合同定稿文本（冻结前不得提前执行 supersede）**。正文中的文件名含 `-final.md` 表示提交评审的条款定稿稿，**冻结签名由 Chief 在两路 G0 评审通过后在 manifest 与正史登记**。
- 哈希自指纪律：本合同正文**不内嵌自身 sha256**；合同 sha256/bytes 由合同 manifest（`W1-evidence-unified-lexicon-contract-v4.manifest.draft.json` 在冻结时去掉 `.draft`）记录。
- 基线代码：本地已存在提交 `5f55d1d39636114cbca6a3cadbd0eb158008237b`（tree `359b96c54c855616fd489112b69881972620e853`，与提交 `711dfc7f` 的 tree 完全一致；基线 Jest 沙箱 7 套件 `175/175` PASS）。
- 冻结 v3.5 基线（只读引用、本阶段字节零改动、不提前 supersede）：`W1-evidence-contract-v3.5-final.md`（`521,758` 字节，sha256 `2256bd729123fa8f3ee0463c597d12d2fb8ac4b8ee618cf31585820977f49450`）与 `W1-evidence-contract-v3.5.manifest.json`（`39,560` 字节，sha256 `ec348bb75cfb94431481563d071fdc12a30aef0c1525b443d7626e16c632724b`）。
- 约束环境说明：本 G0 全部证据包均在私有临时目录（mktemp）内只读构建，不修改仓库工作树/分支/PR/worktree/#426/W2，不访问 GitHub，不搜索或读取任何 holdout/vault/封存内容或其 ID/哈希。

## §0 术语、规范关键词与命名总则

1. **规范关键词**：`MUST`/`MUST NOT`（绝对强制）、`SHOULD`/`SHOULD NOT`（无书面豁免不得偏离）、`MAY`（可选扩展）、`fail-closed`（在不确定、冲突、超预算、校验失败或凭据缺失时一律收敛到更严格拒绝态，绝不 fail-open）。
2. **工作流代号定义**：`B1`、`b1`、`B1_`、`b1-`、`b1_` 前缀均为本工作流历史代号，不是稳定的功能命名。`Evidence*`、`EVIDENCE_*`、`evidence*`、`evidence-*` 才是正式功能命名。
3. **v4 通用命名硬规则（NC-1）**：所有新增或重命名的代码标识符、类型、常量、对象字段、显示文案、`ruleId` 前缀与版本字符串 `MUST` 使用自描述通用功能命名，形如 `Evidence*`（类型/接口）、`EVIDENCE_*`（常量）、`evidence*`（函数）、`evidence-*`（版本/域字符串）、`evidence-auth-v1:`（`ruleId` 前缀）。`MUST NOT` 新增 `B1`/`b1` 前缀；历史 `B1_*` 名称在合同与设计中只允许出现在“历史旧名”列或兼容映射表内。
4. **旧别名默认拒绝（NC-2）**：除 §12 明确列出的经文件:行号审计证明属于 0.3.x / 持久化 / HMAC / outbox / 旧 peer wire 的字符串值与字段名外，`MUST NOT` 保留仅为旧 `B1` 命名的导出别名（禁止 `export { newFn as classifyB1Evidence }` 这类残留）。`keepLegacyAlias=false`。
5. **模型非授权主体**：模型（包括本地模型、宿主模型、API 模型）在任何阶段都不是授权主体；模型输出仅是候选提案（proposal）或只读灰度观察提示，从不直接产生 `verified`/`explicit`/`policy` 权限，也不写记忆实体。

## §1 0.4.0 定位、硬顺序、目录布局与排除范围

### 1.1 定位与硬顺序
Unified Lexicon v4 是 **0.4.0 release blocker**。0.4.0 推进序列 `MUST` 按以下顺序满足前置条件（方括号注明 N1 位置）：

1. `#426` 合并（基线对齐）。
2. `v4 / G0` 两路独立只读评审通过 → 正式冻结 v4 合同（冻结时刻才执行 §11.4 supersede 正史登记；此前 v3.5 字节与状态不变）。
3. **U1**：全硬编码迁入单一 Unified Lexicon（seed packs）+ Generic Parser（语言无关查表 + AST/builtin 解释器；EN/ZH 行为等价，详见 §4 精确等价域）。
4. **N1 通用命名清理小片**：独立小片放在 **U1 之后、最终模块布局/counts 冻结之前**（可与 U2 开发有限并行，但 U2 合入前必须基于含 N1 的树重跑 G-N1 与 G-U2 门，且 `FREEZE-LAYOUT` 硬依赖 N1 完成）。
5. **U2**：版本化 pack registry/loader + 开源 pack 流程 + OOM 硬预算 / 紧凑索引 / hash-arena ≤32 probe / 64MB 门 + P1-4 加载凭据验证。
6. **U3**：零人工全自动模型自学习闭环（proposer/沙箱/proposal 存储/rollout 状态机）代码与故障注入**完整交付**；但 **0.4.0 生产策略默认 `canonicalTighteningAutoPromote=false`**，即 0.4.0 生产运行时仅 seed canonical + gray 只读学习（§8）。
7. **冻结模块布局与 counts**（`FREEZE-LAYOUT`）：在 `sidecar/evidence/lexicon/` 内冻结最终模块清单与 K 值，重算并签名 Jest 与模块计数。
8. **W2 rev8 计数重签 + W2 S0–S3**。
9. **PR-4 / B1b + tokenizer 可替换窄接口**（通用接口名 `EvidenceSegmenterPort`，默认窄 adapter byte-equivalent；**in-place 硬约束**：在 `FREEZE-LAYOUT` 之后，接口声明与默认 adapter 原地放入已冻结既有 `.ts` 模块内部，新增 `.ts` 模块数必须为 0，不改变已冻结 K、`86+K`、`4*(86+K)` 与 W2 rev8 重签计数）。
10. **Release gates**（含 G-N1 终检复核、继承的 M1–M12 真同步 E2E、verify runner、CI Linux + 真 Windows）→ **0.4.0**。

### 1.2 模块目录与排除范围
- **目录硬约束**：本 v4 所有新运行时 `.ts` 模块 `MUST` 放在 `packages/memory-runtime/src/sidecar/evidence/lexicon/`；`packages/memory-runtime/src/sidecar/` **根目录新增 `.ts` 文件数 MUST 为 0**。控制面模块（pack-validator、registry/loader、hash-arena、rollout/credential）同样只能落在该 `lexicon/` 子目录树内，但**不得被 parser 热路径传递 import**（§9、§13 `allowedImports`）。
- **明确排除范围（0.4.1，非 0.4.0 blocker）**：sidecar 完整 7 领域结构治理（`contracts/cycles`、`outbox/platform/local-layer` 大类拆分等）排在 **0.4.1**，与灰度记忆产品化同期但**分开 PR**；不进本合同实现范围，不构成 0.4.0 release blocker。
- **无人工介入原则**：全流程无人工审批、无人工签名、无外部签名服务、无人工维护词表；pack 更新通过自动证明/自动门/机器凭据/自动回滚完成。

## §2 Unified Lexicon v4 数据模型与 JSON Schema 硬条款

Schema 文件：`G0-B/unified-lexicon-v4.schema.json`（文件 sha256 `ab91db9ab6b01133491017c9ce6de5a9957eb2d6239edb07822d6c051fb077e4`，239,660 字节；`$id` = `https://mebular.dev/schemas/unified-lexicon-v4.schema.json`）。所有 pack、entry、proposal、budgetPolicy、rolloutPolicy、registry、machineIntegrityCredential `MUST` 通过对应 definition 的 Ajv 校验，且 schema `additionalProperties` 在其封闭对象上为 `false`。

### 2.1 Pack envelope 与八种 `kind`
- Pack envelope `required`：`schemaVersion`（信封值 `'mebular-unified-lexicon-v1'` 为不含 b1 的既有 envelope 常量，冻结 schema 内 `const` 保持兼容）、`packId`、`packVersion`、`tier`（`'canonical' | 'gray'`）、`lang`、`script`、`extendsPacks`、`compatibility`、`budget`、`entries`、`provenance`、`contentHash`。
- **`extendsPacks` 在 0.4.0 的精确定义（封闭禁用继承/overlay）**：字段为 `required` 但其值 **必须为 `[]` 空数组**（schema `minItems: 0, maxItems: 0`）。`0.4.0` **不支持** pack 继承或 `overlay-tighten-only` 叠加语义：任何非空 `extendsPacks`（无论 `mode: 'base'` 还是 `mode: 'overlay-tighten-only'`，无论引用 packId 是否存在）都在 **schema Ajv、`validatePackSet`（含无 Ajv 纯 JS 路径）、`buildLexiconView` 与引擎工厂 `createPackDrivenEngine`** 一致拒绝（错误码/子串 `EXTENDS_PACKS_NON_EMPTY_REJECTED`）。未来若引入 overlay 继承，必须另立版本化 schema 与显式方向证明，不在 0.4.0 范围。
- 条目公共必填字段：`id, version, order, lang, kind, category, surfaces, match, tokenization, polarity, role, priority, budget, provenance`（外加 kind 子对象）。

| `kind` | 必备 kind 子对象/条件约束 | tier 与角色硬约束 |
|---|---|---|
| `cue` | `surfaces` 长度 1..64；`category` 必须存在于 `category-registry.json` 且与条目 `role`、`lang` 一致 | 仅 canonical pack；若参与 CJK 前缀分词，词面长度不得超过 pack `maxCjkSegmentationCodePoints` |
| `surface-set` | `surfaces` 长度 1..256 | 通过 `ref-set` 被 AST 引用；`id` 在 active 组合内全局唯一 |
| `affix-rule` | `affixSpec` 必填：`forms` 1..16、`stemTransforms`（`strip-form`/`append-e`/`undouble-final`，unique）、`targetCategories`、`minFoldedLength ∈ [1,32]` | 屈折/动名词形态折叠规则；属 O-2 分词/value 结构输入哈希覆盖对象 |
| `char-class` | `charClassSpec` 必填：`ranges`（每对 `[a,b]` 为整数且 `0<=a<=b<=0x10FFFF`，区间数 ≤8192，语义准入强制有序非倒置）与 `unicodeProperties`（白名单枚举、unique、≤8） | 区间压平为 `Uint32Array` 静态表；禁用运行期动态正则构造词表 |
| `template` | `template` 必填：`patternId, profile, outcome('direct'), ruleCode, priority, pattern(booleanExprNode), slots, legacySummary`；可选 `grammarTokens`（封闭语法槽位符号序列） | 仅 canonical pack；AST 深度 ≤8、节点 ≤256；`pattern` 根与内部所有 `builtin-predicate` 必须过 O-3 槽位且 `builtinId` 属 `positive-template` 类别（11 个），`pattern` 根禁止 `ref-*` |
| `blocker-binding` | `blockerSpec` 必填：`code`（45 个冻结 blocker code 枚举之一）、`scope`、`offsetMode`、`phase`（6 值枚举之一）、`condition`（blockerConditionNode，根必须为 `builtin-predicate` 且 `builtinId` 属 `runBlockerSiteBuiltin` 36 个 `blocker-*` 集合**中该 `phase` 允许的类别子集**（按 `BLOCKER_PHASE_ALLOWED_CATEGORIES` 限定，满足 O-3 槽位与深度/节点上限）） | 必须挂到 `policySpec.schedules` 对应 `blockerPhase*` 阶段且 `blockerSpec.phase` 与该 schedule 对应一致、且 condition builtin 细分类别与该 phase 调用现场契约匹配 |
| `policy-binding` | `policySpec` 必填：`blockerPriority`（45 码数组）、`legacyRuleByBlocker`（45 映射）、`categoryLists`、`numericParams`；可选 `schedules`、`setEntryRefs`、`charClassRefs`、`delimiterPairs`、`softReasonSpecs` | `numericParams` 不允许超过代码 `HARD_LIMITS`；合并规则见 §3（禁止 last-write-wins） |
| `observation-cue` | `category` 匹配 `^[a-z][a-z0-9-]{0,31}$`、`role` `const: 'NONE'`、`surfaces` 1..64、`match` 子约束封闭 | **仅 gray tier**；canonical pack 中出现 `observation-cue` 或 gray pack 中出现非 `observation-cue` 一律拒绝；强制 `joinerPolicy='none'`、`participatesInCjkPrefix=false`、`role='NONE'` |

### 2.2 `patternNode` 19 个算子
`patternNode.properties.op.enum` 精确包含 **19** 个算子（集合严格等于 `parser-semantics.json` `descriptor.patternOps`）：`alt`, `builtin-predicate`, `cond-clause-value-present`, `cond-profile-is`, `cond-sentence-cue-absent`, `cond-sentence-value-present`, `cond-slot-matches-value`, `cond-surface-in-set`, `cond-text-cue-absent`, `cond-token-in-category`, `cond-value-blocked`, `cond-value-not-blocked`, `not`, `ref-category`, `ref-category-list`, `ref-char-class`, `ref-set`, `ref-template`, `seq`。
- **算子概览**：`seq`/`alt`/`not` 为布尔组合；10 个 `cond-*` 为条件原语；`builtin-predicate` 为内建谓词调用；5 个 `ref-*` 为引用参数节点（带 `ref` 字符串，不含子 AST）。**全部 AST 位置与元数由 schema（`patternNode.allOf` + `booleanExprNode`/`blockerConditionNode`/`builtinSlotRefNode`/`categoryRefNode`/`setRefNode`）与 `pack-validator.validateBuiltinAstSignatures`（不依赖 Ajv 回调也执行）双层强制，并由引擎工厂 `createPackDrivenEngine` 做工厂期 AST 准入兜底**。
- **布尔算子精确元数与子节点类型**（`booleanExprNode` 指非 `ref-*` 的布尔节点）：
  - `seq`/`alt`：`args` 必须为 `booleanExprNode[]` 且 **长度 1..32**（**禁止 `args: []`** 避免 `every` 空数组恒真/`some` 恒假逃逸；禁止 `ref-*` 直接作为子项）。
  - `not`：`args` 必须**恰 1 个** `booleanExprNode`（拒绝 `args: []` 或多于 1 个）。
  - `cond-sentence-cue-absent` / `cond-text-cue-absent` / `cond-token-in-category`：`args` 必须**恰 1 个 `ref-category`** 节点（裸类别名不含 `#`；`cond-token-in-category` 可选 `params.ints` 为 0..1 个 `0..8192` 安全整数索引）。
  - `cond-surface-in-set`：`args` 必须**恰 1 个 `ref-set`** 节点（目标经 `view.resolveEntryRef` 解析且 `kind==='surface-set'`）。
  - `cond-value-blocked` / `cond-value-not-blocked` / `cond-slot-matches-value` / `cond-clause-value-present` / `cond-sentence-value-present` / `cond-profile-is`：`args` 必须为 **0 个**（缺省或 `[]`）——这 **6 个**算子全部在 schema `patternNode.allOf` 零参枚举（`allOf` 第 6 项）中，不再遗漏 `cond-slot-matches-value`；`cond-profile-is` 还必须**显式携带 `params` 且 `params.mode ∈ {'assertion', 'skill'}`（不允许省略 mode，也不允许 `'text'`/`'default'` 等全局枚举值）**——由专属 `allOf` 分支（`required:['params']` + `mode` `enum:['assertion','skill']`）、validator 纯 JS 与引擎工厂三层强制（runtime 原生逻辑 `ctx.profile === (mode || 'assertion')`，契约统一收紧为显式 mode）。其余 `cond-*` 节点的 `params.mode` 若出现，纯 JS 共享检查器也强制属于 schema 全局 `mode` 枚举（`params.mode:'bogus-mode'` 在无 Ajv 时也拒）。
- **`ref-*` 参数槽位置限制（禁止独立布尔求值）**：5 个 `ref-*` 只允许出现在 (a) `builtin-predicate` 的参数槽（`args[i].op === spec.args[i].requiredOp`，全部 50 个 builtin 的参数槽均为 `ref-*`）；(b) 上述指定 `cond-*` 的 ref 参数槽。**严禁**把 `ref-*` 放在 `template.pattern` 根、`seq`/`alt`/`not` 子位置或错误的 `cond-*` 槽位。`ref-*` 节点自身不得携带非空子 `args`。
- **根节点与上下文 builtin 类别三层一致（杜绝过检包运行期抛未捕获异常）**：
  1. `template.pattern` 根必须为 `booleanExprNode`（不可为 `ref-*`），且其中所有 `builtin-predicate` 的 `builtinId` 必须属于 **`positive-template`** 类别（11 个，`rules-core.runPositiveBuiltin` switch 精确实现的集合）——在 `booleanExprNode` schema 与 validator `contextCategory='positive-template'` 与工厂 AST 守卫三层强制；
  2. `blockerSpec.condition` 根必须为 **`builtin-predicate`**（匹配 `blockers-core.evalSiteEntry` 契约，非 `builtin-predicate` 直接拒绝），其 `builtinId` 属于 `runBlockerSiteBuiltin` **36 个 `blocker-*` 集合**，**且其细分类别（`spec.category`）必须与 `blockerSpec.phase` 的调用现场上下文契约匹配（R2.1 新增，按 phase 限定类别/ID 子集）**——不再把 5 种不同调用现场的 `blocker-*` 混为一组。冻结映射 `BLOCKER_PHASE_ALLOWED_CATEGORIES`（与 seed 37 个 blocker 站点 100% 兼容，在零依赖 `hard-limits.mjs` 中导出并共享）：`valuePre: ['blocker-value-pre']`、`formatting: ['blocker-formatting']`、`extraUnanchoredPre: ['blocker-structural-state']`、`sentenceMain: ['blocker-sentence']`、`structuralState: ['blocker-structural-state']`、`candidateClause: ['blocker-clause']`（原因：运行期 `valuePre`/`formatting` 传 `valueCtx` 无 `sentence`/`clause`；`sentenceMain` 有 `sentence` 但无 `clause`；`candidateClause` 才提供 `clause`——若把 sentence builtin 放进 `valuePre` 会读 `sentence.clauses` 抛 `TypeError`，把 clause builtin 放进 `sentenceMain` 会读 `clause.tokens` 抛 `TypeError`）。三层强制方式：schema `entry.allOf` 新增 **6 个按 `phase` 的 `if/then` 分支**限定 `condition.params.builtinId.enum` 为该 phase 允许的 builtinId 子集（Ajv 单层即拦截全部跨 phase 组合），同时共享纯函数 `collectBlockerPhaseBindingErrors` 由 `validatePackSet`（无 Ajv 也执行）与引擎工厂 `assertEngineAdmissibleAst` **共同调用**。全量 **36 builtin × 6 phase = 216 组合**四层（Ajv、无 Ajv `validatePackSet`、带 Ajv `validatePackSet`、引擎工厂）实测判定 100% 一致：**39 组符合 phase 类别的组合四层全过且在 12 个样本输入上 classify 0 未捕获异常，177 组跨 phase 组合四层全拒**；
  3. `softReasonSpecs` 中 `stepKind === 'builtin'` 的步骤其 `builtinId` 必须属于 **3 个 `soft-reason` 类别**（`decision-core.runSoftBuiltin` switch 精确实现的集合）——schema `softReasonSpecs` `allOf` 条件枚举 + 3 个 soft builtin 专属元数/槽位分支、`validatePackSet` 与引擎工厂对合并后 `C.policy.softReasonSpecs` 的 `collectSoftReasonSpecsAdmissionErrors` **三层一致强制**；`stepKind === 'no-value-anchor'` 步骤不得携带非空 `args`（schema `args.maxItems:0` + validator + 工厂三层强制）；
  4. 因此通过 schema + `validatePackSet` + 引擎工厂准入的包在 `classifyB1Evidence` 中**不会抛出** `UNSUPPORTED_AST_OP`、`SITE_CONDITION_MUST_BE_BUILTIN`、`UNKNOWN_POSITIVE_BUILTIN`、`UNKNOWN_BLOCKER_SITE_BUILTIN`、`UNKNOWN_SOFT_BUILTIN`，也不会因 `args[0]` 缺失或调用现场上下文对象（`ctx.sentence`/`ctx.clause`）不匹配引起未捕获 `TypeError`；预算超限 `BudgetExceededError` 仍由顶层捕获按契约收敛为 `SCOPE_OR_TOKEN_CAP`。
- **命名空间引用 `packId#entryId` 的 schema/validator/runtime 一致支持**：`patternNode.properties.ref`、`setEntryRefs` 与 `charClassRefs` 字符串值、`schedules` 数组元素统一采用 pattern `^([a-z][a-z0-9.-]{1,63}#)?[a-z][a-zA-Z0-9._:-]{1,127}$`（`maxLength: 192`），即允许裸 `entryId` 或一段 `packId#` 前缀 + `entryId`；**`entry.id` 自身 pattern 仍为 `^[a-z][a-zA-Z0-9._:-]{1,127}$`，禁止含 `#`**；`ref-category`/`ref-category-list` 为裸类别/列表名（禁 `#`，schema `allOf` 与纯 JS 同步强制）。`view.resolveEntryRef` 与 `view.getEntry` 校验 `packId` 归属（不匹配抛/报 `NAMESPACE_REF_MISMATCH`），运行时 `setForArg`/`hasSet`/`listSet`/`setEntryFirst`/`ccHas`/`buildCcLookupSet` 以及 **`ccFirstCpKey`（R2 补齐，经 `view.resolveEntryRef(ccRef)` 归一化到裸 entry id 后查 `charClassRanges`）** 与 schedule 查表均支持命名空间 ref。工厂 `assertEngineRefTargetsResolve` 与 validator 共用 `collectAstRefTargetErrors`/`collectPolicyRefAndScheduleErrors`：检查 `ref-category`（在 39 类中）/`ref-category-list` 存在性、`charClassRefs` 每个值可解析且目标 `kind==='char-class'`（指向 template 等错误 kind 在工厂同样拒绝，绝不静默 `ccHas=false`）、`setEntryRefs` 可解析与 `schedules` kind/phase 匹配。G0-B 与回归套件对 `dotChar`/`straightApostrophe`/全部 `charClassRefs` 改 `packId#` 做三层通过 + 分词/行为 0 差异正例，并对错误 `packId#`、错误 kind 做三层拒绝反例。
- **三层共用同源签名表与纯 AST 检查器（R2 深度闭环，零手抄漂移）**：`G0-E/reference-runtime/hard-limits.mjs` 导出机械派生自 `builtin-arg-signatures.json` 的纯常量 `BUILTIN_SIGNATURE_TABLE`（全部 50 个 builtin 的 `argCount, requiredOps[], minInts, maxInts, category`）与纯函数 `collectAstAdmissionErrors`（外加 `collectAstRefTargetErrors`/`collectPolicyRefAndScheduleErrors`/`collectSoftReasonSpecsAdmissionErrors`）。`pack-validator.validateBuiltinAstSignatures` 与引擎工厂 `assertEngineAdmissibleAst` **调用同一个纯函数与同源表**（`hard-limits.mjs` 零 import、纯冻结常量，热路径安全）。同时 schema 层也补齐：① `patternNode.allOf` 含由 `builtin-arg-signatures.json` 机械生成的 **50 个 per-builtin `allOf` 分支**（`args` `minItems`/`maxItems` 与位置数组 `items` 逐槽 `op.const` + `params.ints` `minItems`/`maxItems`），故 Ajv 单层也拒绝 `s1-en` 0/1 args、错槽位 op、`ints:[]` 等；② `cond-profile-is` 显式 mode 分支与 6 个零参 cond 完整枚举；③ 纯 JS 检查器额外核对 `patternNode.additionalProperties:false` 键集（`op,ref,args,min,max,slot,params`）、`slot` pattern `^[A-Z][A-Z0-9_]{0,31}$`（拒 `slot:'foo'`）、`params` 键集与 `params.mode` 21 值全局枚举，使 `slot:'foo'` 或 `mode:'bogus-mode'` 在无 Ajv 时同样被拒。AST 深度 ≤8、节点 ≤256 在共享检查器内按有界遍历强制。
- 解释器**不使用任何 memo**（`parserMemoMode='none'`，schema 描述与 G0-C 文档均已清理早期草稿中的缓存 DAG 表述）；每个求值节点与内部扫描/探测循环按统一预算单位 `b.tick()`。所有 pack AST 在准入层通过深度 ≤8、节点 ≤256 与 `ref-template` DAG 无环检查（`REF_TEMPLATE_CYCLE` 拒包）。

### 2.3 O-3：`builtin-predicate` 固定槽位签名表
0.4.0 固定支持 **50 个** `builtinId`（schema 中 `builtinId` 枚举与 `builtin-arg-signatures.json` 的键集合、`parser-semantics.json` `descriptor.builtinIds` 三者集合完全相等）：

`evidence.blk.anaphor`, `evidence.blk.bracket`, `evidence.blk.conditional`, `evidence.blk.first-person-marker`, `evidence.blk.generic-you`, `evidence.blk.glued-or-trailing-gerund`, `evidence.blk.han-third-party`, `evidence.blk.history`, `evidence.blk.modal`, `evidence.blk.negation`, `evidence.blk.passive-by`, `evidence.blk.perception`, `evidence.blk.plain-nonempty-or-value`, `evidence.blk.possessive-owner`, `evidence.blk.prep-attribution`, `evidence.blk.question`, `evidence.blk.reason`, `evidence.blk.report-verb`, `evidence.blk.schema-head-ref`, `evidence.blk.third-party-after-conj`, `evidence.blk.third-party-signal`, `evidence.blk.unsupported`, `evidence.blk.value-blocked-param`, `evidence.blk.vendor-origin`, `evidence.blk.zh-attr-prep`, `evidence.blk.zh-first-person-third-party`, `evidence.blk.zh-third-party-attr`, `evidence.fmt.blockquote`, `evidence.fmt.colon`, `evidence.fmt.external-source`, `evidence.fmt.fence`, `evidence.fmt.quoted-any`, `evidence.fmt.quoted-full`, `evidence.fmt.structured-start`, `evidence.fmt.tool-payload`, `evidence.fmt.url`, `evidence.pos.s1-en`, `evidence.pos.s1-zh`, `evidence.pos.s2-en`, `evidence.pos.s2-zh`, `evidence.pos.s3-en`, `evidence.pos.s3-zh`, `evidence.pos.s4-combined`, `evidence.pos.s4-en`, `evidence.pos.s4-zh`, `evidence.pos.s6-en`, `evidence.pos.s6-zh`, `evidence.soft.ambiguous-coord`, `evidence.soft.bare-evaluation`, `evidence.soft.loose-possessive`

- **builtinId 命名空间通用化（Chief 命名令，U1 第一天起生效，非 N1 事项）**：50 个 `builtinId` 全部采用通用功能命名空间前缀 `'evidence.'`（`'evidence.pos.*'`、`'evidence.blk.*'`、`'evidence.fmt.*'`、`'evidence.soft.*'`），v4 schema `enum`、pack 条目、50 个运行时 `switch` 分支与 `builtin-arg-signatures.json` 键集合中 **0 个** `'b1.'` 形式的 `builtinId`。注意区分：收集器站点条目 `id`（如 `'blk.site.sent-negation'`）是 pack 内条目标识符命名空间，`builtinId`（如 `'evidence.blk.negation'`）是算子谓词实现标识符命名空间，两者互不混用。`builtinId` 集合经 `descriptor.builtinIds` 与 `builtinArgSignaturesHash` 进入 `parserSemanticsHash`，当前实测 `parserSemanticsHash = a4d02309d825d1a9e1d3a160b6b647728003b8785c902dda160c30c1cce5c48c`（任何 `builtinId` 或签名变化都会改变该哈希）。
每个 `builtin-predicate` 节点的 `params` 形如 `{ "builtinId": "<id>", "ints": [...] }`，`args` 为 `ref-*` 节点数组。`pack-validator`（`validateBuiltinAstSignatures`）`MUST` 按固定槽位表强制：
1. `builtinId` 在 50 项枚举内；`args.length === spec.argCount`；
2. 对每个槽位 `i`：`args[i].op === spec.args[i].requiredOp`（如要求 `ref-set` 的槽位传 `ref-category` 一律拒绝，反之亦然）；所有必填槽位不得缺失，不得多传；
3. `params` 必须为含 `builtinId` 与 `ints` 的对象；`params.ints` 必须为数组，每个元素满足 **`Number.isSafeInteger(x)` 且 `0 <= x <= 8192`**（与 schema `integer, minimum:0, maximum:8192` 完全一致，字符串、`1.5`、负数、`NaN`、超过 2^53-1 全部拒绝）且 `spec.minInts <= ints.length <= spec.maxInts`；此检查在 `validateBuiltinAstSignatures` 与 `validatePackSet` 中**不依赖可选 Ajv 回调**强制执行；
4. 所有 `ref` 在合并后的 active 视图中可解析且目标类型精确（`hard-limits.mjs` 共享函数 `collectAstRefTargetErrors` 经 `checkResolvedRefs` 检查，**引擎工厂调用同一个共享函数**）：`ref-category` 为裸类别名且 **`categoryExists` 在 validator 与工厂统一为同一个 `canonicalCategoryExists`（39 个 `categoryRegistry` 注册 ID 集合 `CANONICAL_CATEGORY_LOOKUP`，与 `category-registry.json` 39 键机械同步并在 G0-B/cross-consistency 断言相等）**——不要求该类别在当前组合中至少有一条 `cue`（若某注册类别的 `cue` 被移除但 `ref-category` 仍引用该类，validator 与工厂**一致通过**且 `hasCat` 对空类别安全返回 `false`、classify 0 抛错；非 39 注册类的悬空名两侧**一致拒绝**）；`ref-category-list` 存在于 `policy.categoryLists`、`ref-char-class` 经 `view.resolveEntryRef` 解析到 `kind === 'char-class'`、`ref-template` 解析到 `kind === 'template'`、**`ref-set` 必须解析到 `kind === 'surface-set'`**（指向 `cue` 条目等其他 kind 一律拒绝）且 `surfaces` 非空；`ref` 支持裸 `entryId` 或 `packId#entryId`，命名空间归属不符报 `NAMESPACE_REF_MISMATCH`；同时共用 `collectPolicyRefAndScheduleErrors` 校验 `policy.setEntryRefs`/`charClassRefs` 值可解析（`charClassRefs` 目标必须 `kind==='char-class'`）、`schedules` 元素经 `view.resolveEntryRef` 解析到正确 kind 与 phase；并额外共用 `collectBlockerPhaseBindingErrors` 校验每个 `blocker-binding` 的 `blockerSpec.phase` 与 `condition` builtin 细分类别匹配；
5. 整棵 AST 满足 `depth <= 8` 与 `nodes <= 256` 以及 §2.2 的算子位置/元数/上下文 builtin 类别规则；`softReasonSpecs` 中的 `stepKind='builtin'` 步骤走**完全相同的 O-3 槽位、安全整数 `ints`、AST 元数/深度与 `checkResolvedRefs` 引用解析/目标 kind 校验**（无 Ajv 也全验），`stepKind='no-value-anchor'` 步骤不得携带非空 `args`。

50 个 builtin 的逐槽位精确表（索引、`requiredOp`、含义、`argCount`、`minInts`/`maxInts` 与 `intsMeaning`）见规范附件 `G0-C/builtin-slot-table.md`、`G0-C/builtin-slot-table.json` 与 `G0-B/builtin-arg-signatures.json`：
- `builtin-arg-signatures.json` 文件 sha256：`c3ac8bd949171e480c2325e86e766910f9b2dc8a8ea2b89b1e7c676413e0b2f2`；进入 `parserSemanticsHash` 的 `builtinArgSignaturesHash`：`c5df0c2554978569a0c0b77ca6147ccd3bfca37b6bcafa8fc5e5cfb202caf5e5`。
- `builtin-slot-table.json` 文件 sha256：`c25912c7706d882a2719a5909bc7d7b71cef80ffc1bfd1490f7e9772fea8699a`；`category-registry.json` 文件 sha256：`feaca7ab630e82271199abefc0d3ecf9e50a7947572d6934c5bf97bb0a60c253`。

按类别计数与职责分布（合计 1+9+16+3+7=36 个 blocker 类 builtin、11 个正向模板 builtin、3 个 soft 谓词 builtin，共 **50** 个；36 个 blocker builtin 被 37 个收集器 `blocker-binding` 推送站点引用，因为 `evidence.blk.plain-nonempty-or-value` 同时被 `blk.site.extra-unanchored`（`extraUnanchoredPre` 阶段）和 `blk.site.struct-unrelated`（`structuralState` 阶段）两个站点复用）：
| builtin 类别（category） | 数量 | 职责 |
|---|---|---|
| blocker-clause | 7 | candidateClause 候选分句阻断检测（7 个 builtin） |
| blocker-formatting | 9 | formatting 阶段文本格式阻断检测（9 个 builtin：fence/blockquote/url/tool-payload/external/quoted/structured/colon 等） |
| blocker-sentence | 16 | sentenceMain 句级阻断检测（16 个 builtin，对应句主检测站点） |
| blocker-structural-state | 3 | 跨句结构态阻断检测（3 个 builtin） |
| blocker-value-pre | 1 | valuePre 阶段 value 参数阻断检测（1 个 builtin） |
| positive-template | 11 | 正向模板谓词（11 个 builtin：S1/S2/S3/S4/S6 EN/ZH 共 10 个 + S4 组合模板 1 个） |
| soft-reason | 3 | soft 原因判定谓词（3 个 builtin：ambiguous-coord / loose-possessive / bare-evaluation） |

> 校验基准确认：运行时参考实现 50 个 `builtinId` 在 `blockers-core`/`rules-core`/`decision-core` 的 `switch` 分支中 **1:1 全实现**（50 个在签名表、50 个在运行分支、0 个未实现或多余；G0-B 自动完备性检查通过）。

### 2.4 `provenance`、语言字段与禁用旧字段名
- 条目 `provenance.required`：`origin, sourceRef, evidenceHashes, createdAtEpochMs, license, originClass`；可选：`dcoSignoffPresent`（boolean）、`licenseExpression`（string，如 SPDX 表达式）。`license` 取值 `MUST` 为枚举 `'MIT' | 'not-applicable-local-derived' | 'external-declared'`（**不是 `const: 'MIT'`**）。
- `provenance.origin`（条目）枚举：`'imported-evidence-v3.5' | 'seed-authored' | 'model-observation' | 'auto-refactor' | 'community-external' | 'gray-auto'`。seed 迁移条目用 `'imported-evidence-v3.5'`（v4 通用功能谱系值，早期草稿 `'imported-b1-v3.5'` 在冻结前废弃、从未发布）。
- Pack `provenance.origin` 枚举：`'migrated-evidence-v3.5' | 'auto-learning-canonical' | 'gray-self-learning' | 'community-external' | 'seed-composition'`（早期草稿 `'b1-v3.5-migration'` 同样废弃、从未发布）。
- **Registry 字段**：`activeCanonical`、`activeGray`（每项必填 `lang, packId, packVersion, contentHash, createdAtEpochMs, expiresAtEpochMs`）、`canonicalEnabledLanguages`（schema `const: ['und', 'en', 'zh']`）、`grayObservationLanguages`（独立数组）、`fallbackCanonicalCompositionHash`（注意不是旧草稿名 `fallbackCanonicalPackHash`）、`budgetPolicyHash`、`parserSemanticsHash`、`mergeSemanticsVersion`、`registryVersion`。
- **禁用旧字段名清单（跨一致性检查强制）**：`fallbackCanonicalPackHash`、裸字段名 `enabledLanguages`（只允许 `canonicalEnabledLanguages` 与 `grayObservationLanguages`）、`machineSignaturesRequired`、`maxMemoCellsPerClause`、`maxParseStepsPerClause` `MUST NOT` 出现在 schema 字段键、pack、registry、budgetPolicy、rolloutPolicy 或本合同规范性字段名中。
- 当前种子锚点：`parserSemanticsHash = a4d02309d825d1a9e1d3a160b6b647728003b8785c902dda160c30c1cce5c48c`；`mergeSemanticsVersion = unified-lexicon-merge-semantics-v4.1`；`opcodeSetVersion = unified-lexicon-opcodes-v4.1`；`consumerDirectionVersion = evidence-consumer-direction-v4.1`。

## §3 规范 JSON、哈希链、视图合并与顺序不变量（P1-3 / P1-7）

### 3.1 `canonicalJsonStrict`
- 输入仅允许 `null`、布尔、安全整数（`Number.isSafeInteger` 且非 `-0`，浮点与非安全整数抛错）、字符串、数组与普通对象（出现 `undefined` 值或非 JSON 类型抛错）。
- 对象键按 **UTF-8 编码字节字典序**排序（`Buffer.compare(Buffer.from(a,'utf8'), Buffer.from(b,'utf8'))`）；键与字符串用 `JSON.stringify` 编码；数组保持原序输出 `[...]`，对象无空格输出 `{"k":v,...}`。UTF-8 编码转字节后计算 SHA-256 小写 hex。

### 3.2 哈希公式（域分离前缀全部 b1-free）
1. **Pack `contentHash`**：`sha256_hex_utf8('mebular-unified-lexicon-pack-v1\n' + packVersion + '\n' + canonicalJsonStrict(packWithoutContentHash))`（先删除对象自身的 `contentHash` 键再序列化其余全部字段）。加载与视图合并前必须重算并比对 `pack.contentHash`，不等即抛 `PACK_HASH_MISMATCH:<packId>`。
2. **`activeCompositionHash`**：
   - 域前缀：`'evidence-active-lexicon-v4\n'`。
   - 负载：`canonicalJsonStrict({ mergeSemanticsVersion, activePacks, parserSemanticsHash })`，其中 `mergeSemanticsVersion = 'unified-lexicon-merge-semantics-v4.1'`，`activePacks` 为所有 `tier === 'canonical'` 的 `{ packId, packVersion, contentHash }` 记录按 `comparePackTuple` 规范排序后的数组，`parserSemanticsHash` 取规范包 compatibility 中一致绑定的 `parserSemanticsHash`。
   - 当前 seed active canonical 的 `activeCompositionHash`（即 seed registry 的 `fallbackCanonicalCompositionHash`）实测为：`e92a7819abfa031cc56414b0369490c9c7b1f5df50bf0a580a9ef942030196c1`。
3. **`parserSemanticsHash`（P1-7 单一来源）**：`MUST` 只由单一脚本 `tools/compute-parser-semantics.mjs` 计算并写入 `G0-C/parser-semantics.json`（所有文档、pack `compatibility`、registry、manifest、参考实现一律读该同一文件，禁止任何手写哈希字符串各自漂移）：
   - 公式：`sha256_hex_utf8('evidence-parser-semantics-v4\n' + canonicalJsonStrict(descriptor))`。
   - `descriptor` 精确包含 **9 个键**：`mergeSemanticsVersion`、`opcodeSetVersion`（`'unified-lexicon-opcodes-v4.1'`）、`parserMemoMode`（`'none'`）、`sharedStepBudgetUnit`（`'opcode-or-char-or-token-or-binary-probe-step'`）、`patternOps`（19 项排序数组）、`builtinIds`（50 项排序数组）、`builtinArgSignaturesHash`（`sha256(canonicalJsonStrict(builtin-arg-signatures.json 全文件))`）、`consumerDirectionVersion`（`'evidence-consumer-direction-v4.1'`）、`consumerDirectionHash`（`sha256(canonicalJsonStrict(consumer-direction-table.json 全文件))`）。`consumerDirectionHash` 与 `builtinArgSignaturesHash` 进入 descriptor 意味着消费者方向表或签名表任何字节语义变化都会改变 `parserSemanticsHash` 进而改变所有非 seed `activeCompositionHash`。
   - 当前实测值：`parserSemanticsHash = a4d02309d825d1a9e1d3a160b6b647728003b8785c902dda160c30c1cce5c48c`；`builtinArgSignaturesHash = c5df0c2554978569a0c0b77ca6147ccd3bfca37b6bcafa8fc5e5cfb202caf5e5`；`consumerDirectionHash = db226b1f2c21c51b2d64eeeeddd6047f068235a0624eb7c8cf8a90f4ed444b0a`。
4. **审计记录 `recordHash`**：`sha256_hex_utf8('mebular-lexicon-audit-record-v1\n' + canonicalJsonStrict(recordWithoutHash))`（域前缀不含 b1）。

### 3.3 视图合并确定性规则（P1-3，禁止 last-write-wins）
1. **pack 规范排序**：传入 pack 列表先按 `comparePackTuple`（`(packId, contentHash, packVersion)` 三元组分别按 UTF-8 字节字典序比较）排序后再执行一切合并；同一 pack 内部条目先按 `(entry.order, entry.id)` 排序后并入，跨 pack 合并后的类别成员记录最终按 `(order, packId, entryId)` 三元组确定性 tie-break 排序（`lexicon-view.mjs` L152–153 与 L182）。**不同传入 pack 列表排列顺序**（如 `[zh, und, en]` vs `[und, en, zh]`）得到完全相同的合并视图与相同的 `activeCompositionHash`（`isSeed` 判定也不变）。与之区分：**单个 pack 内部 `entries` 或 `surfaces` 数组顺序重排**同样因确定性排序合并而得到相同的合并列表（`catLists` 等一致），但会改变该 pack 的规范序列化负载字节从而改变 `contentHash` 与 `activeCompositionHash`（非 seed 下还会改变 `decision.grammarHash`），因此不属于保持 `decision` 元数据不变的 `equivalent` 自动晋升类（见 §6.2）。
- **pack `tier` 纯度与 canonical 视图隔离（R2 Track 1 P2-1）**：`buildLexiconView` 默认 `tierMode='canonical'`，要求输入 `packs` **全部 `tier==='canonical'`**——混入任何 gray pack 立即抛 `NON_CANONICAL_PACK_IN_CANONICAL_VIEW`（在哈希/合并前拒绝），绝不把 gray `observation-cue` 条目并入 canonical `entriesById`/`policy` 导致视图条目不被 `activeCompositionHash` 覆盖；`createPackDrivenEngine` 在工厂入口同样拒绝任何非 canonical `tier` 输入。gray 观察包只通过 `options.grayPacks` 传给 `createGrayCore`（`computeGrayObservationHints` 只读观察）。控制面 `validatePackSet` 要求**同 tier 齐次**包集（canonical-only 或 gray-only），混入 canonical+gray 返回 `MIXED_OR_INVALID_PACK_TIERS_IN_PACK_SET`（gray-only 单包验证内部以 `tierMode:'gray'` 构建隔离灰度验证视图，合法 gray 包验证不受影响）。`buildLexiconView` 的 `view.packs`（全 canonical）与 `activePackRecords`/`activeCompositionHash` 覆盖集合严格一致。
2. **兼容性一致**：同一次组合的所有 pack 的 `compatibility` 对象必须 canonical JSON 相等，否则抛 `COMPAT_MISMATCH:<packId>`（从而保证同一组合内 `parserSemanticsHash` 唯一）。
3. **entry.id 全局唯一与命名空间 ref**：active 组合内 `entry.id` `MUST` 全局唯一，重复抛 `DUPLICATE_ENTRY_ID:<id>`。跨包引用支持两种形式：(a) 全局唯一 `entryId`（由全局唯一性保证无歧义）；(b) 显式命名空间 `"packId#entryId"`（`resolveEntryRef` 校验目标 entry 确实属于该 packId，不匹配抛 `NAMESPACE_REF_MISMATCH`）；同包引用 `(packId, entryId)` 解析到同一语义。禁用跨包未加命名空间就依赖导入顺序覆盖同名 entry 的语义。
4. **条目列表排序 tie-break**：同一 `category` 下汇总各 `cue` 的 surfaces 后，严格按 `(entry.order, packId, entryId)`（数值 `order` 升序、后两者 UTF-8 字节字典序）排序并 `Object.freeze`；绝不用 Map 插入先后来决定词表优先级。
5. **policy 按域深合并**：
   - `blockerPriority` 与 `softReasonSpecs`：多个非空定义 `MUST` canonical JSON 完全一致，否则抛 `POLICY_ARRAY_CONFLICT:<field>`；
   - `legacyRuleByBlocker`、`categoryLists`、`numericParams`、`schedules`、`setEntryRefs`、`charClassRefs`：按键深合并，已存在键的新值 canonical JSON 与旧值不同则抛 `POLICY_KEY_CONFLICT:<domain>:<key>`（**绝不覆盖**）；
   - `delimiterPairs`：按开符号合并，同开符对应不同闭符抛 `POLICY_DELIMITER_CONFLICT:<open>`；最终按开符号排序；
   - `numericParams` 合并后任何与 `HARD_LIMITS` 同名且值大于 `HARD_LIMITS` 的项抛 `BUDGET_HARD_LIMIT_EXCEEDED:<key>`（代码安全上限不可被 pack 抬高）。
6. **等价规范化允许域**：纯 `surfaces` 数组内部顺序重排或 `entries` 容器顺序重排属语义等价排列；`computePackContentHash` 因文件字节规范负载不同而不同（`contentHash` 是规范序列化字节锚点），但 `computeStructuralProof` 判定其 `transformClass='equivalent-multiproof-normalization'`、`direction='equivalent'` 的前提是提供**两种不同方法且指纹校验通过的证明见证**（`sorted-surface-set-equality` 与 `sha256-multiset-fingerprint`）。

## §4 决策接口、O-1 / O-2 与命名令的精确协调、byte-equivalence 域

### 4.1 决策对象结构与不可变性
- 接口通用名：`EvidenceDecision`（历史名 `B1EvidenceDecision`；TS interface 名称不含任何序列化字段名变化）。
- **字段数精确为 8 个**（通过 AST 对基线 `types.ts:254-263`（interface 体 L254–263，字段行 L255–262） 实测更正此前口头“9 字段”的简写，本合同以此精确清单为准），字段名顺序固定且全部通用无 b1：`outcome, ruleId, reason, blockers, supports, scope, grammarVersion, grammarHash`。
- 深度不可变：`decision` 本体、`blockers` 数组与其中每个 blocker 对象、`supports` 数组与其中每个 support 对象、`scope` 对象均 `Object.isFrozen === true`。`blockers` 元素形状 `{ code, clauseId, offset }`，`supports` 元素 `{ code, clauseId }`。
- `scope` 精确 **10** 个字段（与基线 `B1EvidenceScope` 完全一致的字段名）：`start, end, truncated, capped, windowCodeUnits, tokenCount, clauseCount, sentenceCount, maxNesting, blockerCount`。
### 4.2 公开导出通用名、签名与 `.length` 稳定性
- 下表 `jsLength` 是 `Function.prototype.length`（参数列表中第一个带默认值 `=` 的参数之前的参数个数；TS 的 `?` 可选参数若无初始化器仍计入 JS `.length`）。N1 重命名标识符 `MUST NOT` 改变参数默认值初始化器或参数个数，因此 `.length` 保持基线实测值：

| 通用函数名（N1 后正式名） | U1 基线旧名 | 参数表签名摘要 | `jsLength` |
|---|---|---|---|
| `classifyEvidence` | `classifyB1Evidence` | `text, assertedValue?, optionsOrContext?, maybeOptions?` | 4 |
| `classifyEvidenceDirectness` | `classifyB1Directness` | `text, assertedValue?, _options?` | 3 |
| `hasPastedExternalContent` | `hasPastedExternalContent` | `text, assertedValue?, options?` | 3 |
| `isDirectUserStatementContext` | `isDirectUserStatementContext` | `context, assertedValue?, options?` | 3 |
| `evidenceDirectiveSlotMatchesSkillCandidate` | `b1DirectiveSlotMatchesSkillCandidate` | `slot, candidateName` | 2 |
| `isDirectSkillEvidenceContext` | `isB1DirectSkillContext` | `context, candidateName = undefined（有初始化器，故 jsLength=1）` | 1 |
| `routeUndecided` | `routeUndecided` | `decision` | 1 |
| `parseEvidenceStage2Output` | `parseB1Stage2Output` | `raw` | 1 |
| `stage2OutputCanGrantExplicit` | `stage2OutputCanGrantExplicit` | `_output` | 1 |
| `isEvidenceStage2Output` | `isB1Stage2Output` | `value` | 1 |
- **函数清单消歧（以 `G0-J/interfaces-freeze-spec.json` 完整表为准）**：上表 10 项是核心决策/上下文代表接口；`interfaces-freeze-spec.json` 的 **`facadeAllPublicFunctions`**（同步于 `facadePublicFunctions`）列出基线 facade `evidence.ts` **全部 24 个导出函数**（含 `resolveQuoteContext`，实测 `jsLength = 1`），`decisionModulePublicFunctions`（同步于 `decisionPublicFunctions`）列出基线 `decision.ts` **全部 10 个导出函数**并逐项标注 `exportedOnFacade`（其中 `b1DirectiveSlotMatchesSkillCandidate`（`jsLength=2`）与 `isB1DirectSkillContext`（`jsLength=1`）只在 `decision` 模块导出、`exportedOnFacade=false`）。所有 24+10 项 `.length` 均直接对 `5f55d1d3` git blob 转译实测一致。

核心类型映射（完整 215 项映射见 §12 与 `G0-A/naming-mapping-table.json`）：`B1EvidenceDecision→EvidenceDecision`、`B1EvidenceMeta→EvidenceMeta`、`B1EvidenceChunk→EvidenceChunk`、`B1ResolvedEvidence→ResolvedEvidence`、`B1EvidenceBlocker→EvidenceBlocker`、`B1EvidenceBlockerCode→EvidenceBlockerCode`、`B1EvidenceSupport→EvidenceSupport`、`B1EvidenceSupportCode→EvidenceSupportCode`、`B1EvidenceReason→EvidenceReason`、`B1EvidenceScope→EvidenceScope`、`B1EvidenceOutcome→EvidenceOutcome`、`B1EvidenceProfile→EvidenceProfile`、`B1EvidenceContextInput→EvidenceContextInput`、`B1ClassifyEvidenceOptions→EvidenceClassifyOptions`、`B1Stage2Output→EvidenceStage2Output`、`B1Stage2Route→EvidenceStage2Route`。函数示例：`classifyB1Evidence→classifyEvidence`、`classifyB1Directness→classifyEvidenceDirectness`、`computeB1SourceChunkId→computeEvidenceSourceChunkId`、`b1ContentHashHex→evidenceContentHashHex`、`evaluateB1Candidate→evaluateEvidenceCandidate`、`parseB1Stage2Output→parseEvidenceStage2Output`。

### 4.3 `grammarVersion` / `grammarHash` / `ruleId` 三阶段精确规则（O-1 与 Chief 命名令协调）
早期 O-1 裁决要求 seed `grammarVersion='b1-evidence-grammar-v4'`、`grammarHash='0f56f03b…'` 全字段 byte-equivalent。随后 Chief 命名令明确允许并要求把 `b1-auth-v1:` 与 `b1-evidence-grammar-v4` 在审计无持久化/旧 peer 硬约束后按 v4 规范通用化。两者在切片时序上按如下**无冲突精确规则**协调（写入合同即冻结）：


| 阶段 / active 状态 | `decision.grammarVersion` | `decision.grammarHash` | `decision.ruleId` 前缀（`ruleCode`） |
|---|---|---|---|
| **U1 seed active**（U1 迁移切片验收态） | `'b1-evidence-grammar-v4'`（O-1 原始值，暂时继承） | `'0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'` | `'b1-auth-v1:'`（O-1 原始值，暂时继承） |
| **非 seed active canonical**（U1/U3 任何非 seed 组合，即刻生效且不在 N1 改字符串） | `'evidence-lexicon-v4'`（按 Chief 命名令直接采用通用值；早期草稿 `'b1-evidence-lexicon-v4'` 废弃） | `activeCanonicalCompositionHash`（按 §3.2 实算） | U1 阶段由当前 `compatibility.rulePrefix` 给出；N1 后恒为 `'evidence-auth-v1:'` |
| **N1 完成后的 seed active**（0.4.0 发布冻结态） | `'evidence-grammar-v4'`（schema `compatibility.grammarVersion`、pack 与 `category-registry.version` 同步更新） | `'0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'`（**不变**：内部哈希前像 domain 常量 `'b1-evidence-grammar-v4\n'` 作为冻结历史哈希域分隔符保留，仅用于计算哈希，绝不作为返回的 `grammarVersion`） | `'evidence-auth-v1:'`（schema `compatibility.rulePrefix` `const`、pack `compatibility.rulePrefix`、`EVIDENCE_RULE_PREFIX` 同步更新并重建 pack `contentHash` 与 registry） |

- `isSeed` 判定规则：`view.activePackRecords`（规范排序后的 `{packId, packVersion, contentHash}` 数组）与 seed registry `activeCanonical` 规范排序后的同形数组 canonical JSON 精确相等（仅当调用方显式提供 `seedActiveRecords` 或 `registry.activeCanonical` 时判定；**引擎工厂在缺省时抛 `MISSING_SEED_ACTIVE_RECORDS_FOR_O1_ANCHOR` fail-closed，绝不静默猜为非 seed**）。
- **pack 文件 `compatibility.grammarVersion` 与 decision 输出 `grammarVersion` 的层级区分**：`compatibility` 是同一组合内所有 pack 必须 canonical 相等的兼容性元组（不同即抛 `COMPAT_MISMATCH:<packId>`，gray 观察包与 canonical 包同 view 加载时也共享该元组），因此 pack 文件中的 `compatibility.grammarVersion` 在 U1 统一为 `'b1-evidence-grammar-v4'`（schema `compatibility.grammarVersion` 现已带 `const: 'b1-evidence-grammar-v4'`，由 Ajv 与 `pack-validator` 纯 JS 双重强制——G0-B 实测错误 `grammarVersion` 在 Ajv 与无 Ajv validator 下均被拒），在 N1 统一改为 `'evidence-grammar-v4'`（schema `const` 与 pack 同步更新并重建 `contentHash`/registry；N1 沙箱 schema 视图 `enum`/`const` 零 b1 由 G-N1 AST 门核验）；而运行时 `classify` 返回给调用方的 `decision.grammarVersion` 按上表 `isSeed` 分支选择：seed 为 `compatibility.grammarVersion`（U1 过渡值，N1 后 `'evidence-grammar-v4'`），非 seed 恒为 `'evidence-lexicon-v4'`（`grammarHash = activeView.activeCompositionHash`）。`compatibility.rulePrefix` 同理：U1 统一为 `'b1-auth-v1:'` 保证 O-1 全字段 byte-equivalent，N1 统一改为 `'evidence-auth-v1:'`，所有 `decision.ruleId` 均以该前缀拼接。

- `static-gate` 断言计划：保留 seed 的 `grammarHash` `toBe('0f56f03b…')`（U1 阶段连同 seed `grammarVersion` `toBe`），并新增 active 一致性断言（active 组合 `isSeed === false` 时，`classify` 返回的 `grammarVersion === 'evidence-lexicon-v4'` 且 `grammarHash === activeView.activeCompositionHash`；N1 后 seed `grammarVersion` 断言改为 `'evidence-grammar-v4'`）。G0 沙箱 v4 预览静态门已实测通过。

### 4.4 Byte-equivalence 的精确覆盖域（两阶段区分）
- **U1 未命名迁移切片（O-1 全字段精确域）**：对任意输入 `(text, assertedValue, optionsOrContext, maybeOptions)`，在 active 为 seed packs 且 `options.profile` 按输入路由时，`classifyB1Evidence` 返回对象的**全部 8 个字段逐字段 JSON 字节相等**（含 `ruleId='b1-auth-v1:...'` 与 `grammarVersion='b1-evidence-grammar-v4'`、`grammarHash='0f56f03b…'`）。`classifyB1Directness` 的 `{ trusted, ruleId }` 亦 100% 字节相等。
- **N1 完成后的发布态等价域（0.4.0 最终发布语义）**：字段名与字段数（8）不变；其中 **6 组字段** `outcome, reason, blockers, supports, scope, grammarHash` 与 `5f55d1d3` 基线 **100% 逐字段字节相等**；第 7 组 `ruleId` 除前缀由 `b1-auth-v1:` 映射为 `evidence-auth-v1:` 外，冒号后的 `ruleCode`/`reason` 字符串 **100% 相等**（无冒号时整个字符串相等）；第 8 组 `grammarVersion` 按 §4.3 为 `evidence-grammar-v4`（seed）或 `evidence-lexicon-v4`（非 seed）。`classifyEvidenceDirectness` 返回的 `{ trusted, ruleId }` 与基线 **100% 字节相等**（其 `ruleId` 取值 `first_person_direct_assertion / empty / scope_truncated / missing_direct_support / scope_truncated / pasted_fence / ...` 等 legacy directness ruleId 字符串本身不含 `b1` 子串，全部保持不变）。本 G0 的 N1 沙箱 Jest 175/175 已验证此口径。
- **U3 canonical 收紧允许域（与 U1 精确域严格分开）**：仅在测试/沙箱策略显式开启 `canonicalTighteningAutoPromote=true`（或未来经新合同解除默认关闭）且通过三类封闭结构证明与全部运行门时，允许 canonical `classify` 按方向收缩（`direct → undecided/not_direct`、`undecided → not_direct`；**绝不允许向更高权限格移动**：`LATTICE_RANK[not_direct]=0 < LATTICE_RANK[undecided]=1 < LATTICE_RANK[direct]=2`，要求对任意输入 `rank(candidate.outcome) <= rank(baseline.outcome)` 在封闭类收紧上成立）。O-2 同时强制 value predicate 集合绝不因此改变（见下）。

### 4.5 O-2：P2DB 90,000 精确冻结计数与结构输入冻结
- **结构输入冻结（T3 条件定理的构造前提）**：`computeP2DbStructuralInputsHash(view)` 对以下规范对象求 canonical sha256：(a) `participatesInCjkPrefix=true` 的 `cue` 全部 surfaces 排序去重集；(b) 全部 `affix-rule` 的 `{id, spec}` 按 id 排序；(c) `policy.setEntryRefs` 每个键对应 `listSet` 排序数组；(d) `gluedBlockedCategories`、`inflectableVerbCategories`、`verbCategoryNames` 引用的全部类别的排序词面集；(e) 全部 `charClassRanges` 的压平 `Uint32Array` 码点区间数组。收紧前后该哈希必须相等，否则 `direction-classifier` 令 `p2dbInputsFrozen=false` 且 `autoPromoteAllowedEffective=false`（原因 `O2_P2DB_INPUT_SET_CHANGED`）。
- **90,000 语料口径**：算法与种子严格取自 v3.5 冻结验证器 `verify-p2db.mjs:321-373`（`mulberry32(0x20261223)`、预置 14 个单 CJK 前缀 + 4 个双 CJK 前缀 × 17 个拉丁尾 = `306` 个预置混合串，TARGET_UNIQUE = `90,000` 个唯一字符串）。
- **冻结精确计数（U1 及 canonical 收紧晋升后均必须逐位不变）**：

| 计数器 | 冻结精确值 |
|---|---|
| `corpusSize` | 90000 |
| `predTrueCount` | 14475 |
| `domCount` | 83087 |
| `cleanDomCount` | 60992 |
| `roleCheckedPredTrue` | 4859 |
| `guardBlockedCount` | 72553 |
| `guardBlockedCheckedClassify` | 90535 |
| `preSeedMixedCount` | 306 |
| `preSeedMixedPredTrue（同时 prod predicate true 数）` | 198 |

- **14 个 critical 差分/误放计数器必须全部 = 0**：`predRefDiff, prodPredGuardDiffDom, prodPredS1DiffDom, cleanDomPredGuardS1Diff, nonDomPredTrue, guardRefGuardDiff, predTrueNotDirect, predTrueLegacyFalse, predTrueCvmqFalse, predTrueRoleFail, guardPassWithoutOrigin, originPredicateVsPassDiff, guardBlockedLaunderedDirect, guardBlockedLegacyTrusted`。
- **`isB1P2DbOpaqueAtomV3`（通用名 `isOpaqueValueAtom` 对应的 v3.5 谓词）逐向量要求**：对 90,000 个语料向量的每一个向量，候选 pack 驱动实现与 `5f55d1d3` 基线的布尔结果 **0 差异**（非 seed 收紧组合对全部 90,000 向量同样 0 差异）。P3(d) 封闭子集：`positives=157`（157 全正通过）、`negatives=36`（36 全 predicate false）、`cjkRetained=9`（9 全 predicate false）。`properties` 30,000 子集性质计数保持：`domTotal=30000, cleanDomTotal=23986, predTrueTotal=15671, mixedBranchInputs=6666, mixedBranchPredTrue=4323`（已在 Jest `properties` 中实测通过）。
- **45 blocker 码与 37 个收集器 push 站点的如实区分**：优先级表 `EVIDENCE_BLOCKER_PRIORITY`（U1 名 `B1_BLOCKER_PRIORITY`）为 **45 个** code，`legacyRuleByBlocker` 覆盖 **45 个**映射；但 `collectBlockers` 当前实际只有 **37 个 `blocker-binding` push 站点**，按 6 个 phase 分布为：`valuePre` 1、`formatting` 9、`extraUnanchoredPre` 1、`sentenceMain` 16、`structuralState` 3、`candidateClause` 7（合计 37）。这 37 个站点直接发射 **31 个不同 blocker code**（含 `blk.site.sent-bracket` 圆括号发射 `PARENTHETICAL_ATTRIBUTION`、非圆括号经 pack `blockerSpec.altCodes` 发射 `BRACKET_ATTRIBUTION`）；另有 **2 个码**不在收集器站点主码而由决策/截断流程产生：`SUMMARY_ONLY`（由 `decision` 在 `summaryOnly` 分支注入，遵循 `maxBlockers=32` 截断与保留 `BLOCKER_CAP` 尾项规则）和 `BLOCKER_CAP`（收集截断产生）——合计运行时产生 **33 个码**。45 优先级码中其余 **12 个码**保留在优先级表与 legacy 映射中但当前收集/决策流程**不发射**：`SCOPE_TRUNCATED`, `SCOPE_OR_STRUCTURE_AMBIGUOUS`, `MIXED`, `UNCLOSED_DELIMITER`, `THIRD_PARTY_HOLDER`, `POSSESSIVE_CHAIN`, `TRAILING_ATTRIBUTION`, `PASSIVE_AGENTLESS`, `PRIOR_ATTRIBUTION`, `DIFFERENT_VALUE_PREFERENCE`, `NON_DIRECTIVE_RELATED_SENTENCE`, `PURPOSE`。本合同按此精确事实建模，不声称收集器发射全部 45 码，也不改变任何既有收集行为。
## §5 Generic Parser、AST 预算与终止性（P1-5 / G0-C）

### 5.1 无 memo（P1-5）
- 0.4.0 **不使用 memo**：`parserMemoMode` 在 `parser-semantics.json` descriptor、`budget-policy.json` `scanAndParseCaps` 中均为 `'none'`；`HARD_LIMITS.maxAstMemoCells = 0`；schema 与 budget policy 中 `maxMemoCellsPerClause`、`maxParseStepsPerClause` 两个按分句计量的字段已**删除**。词表索引在视图编译期一次性构建为只读哈希/区间表（静态 pack 表，不缓存跨请求输入结果；不缓存 AST 子式真值）。
### 5.2 单次 classify 共享递减 budget
- **单一实例**：每次顶层 `classifyEvidence` 进入时创建一个 `StepBudget`（参数 `maxSteps` 必须为正安全整数，`createStepBudget` 对 `undefined`、0 或负数直接抛 `INVALID_STEP_BUDGET_LIMIT`——从机制上杜绝 `used > undefined` 恒为 false 的静默失效）。参考实现通过同步调用栈上下文（`try/finally` push/pop）传递同一个 `budget` 实例；`try` 结束或异常都 pop，栈外不保留任何请求级状态。
- **不重置**：steps 预算**不得**按句子、分句（clause）、模板、blocker phase、schedule 或模板递归引用重置；所有子调用共享同一个递减计数（等价于 `remaining = maxSteps`，每次 `tick(n)` 执行 `remaining -= n` 并在 `remaining < 0` 时抛 `BudgetExceededError`；参考实现维护 `used += n` 判断 `used > maxSteps`，两者数学等价）。
- **统一 tick 单位**：1 单位 = `opcode-or-char-or-token-or-binary-probe-step`（一次 AST 节点访问、一次字符扫描步、一次 token 扫描步、一次区间二分查找 probe 或一次内层循环检查步）。50 个 builtin 内部所有 `for`/`while`、字符串扫描、`char-class` 二分探测和 AST 子节点访问均 tick；引擎初始化时的一次性词表编译使用独立编译期 budget（不与单次请求预算混用），pack 词表静态 strip 字符类区间预编译为 `Set` O(1) 查表只减少每次探测的二分开销，不豁免语义正确性。
- **编译期预算与 `options.maxDecisionSharedSteps` 精确边界（P2-9 修订）**：引擎工厂 `options.maxDecisionSharedSteps` 属**代码级嵌入/测试参数**（不是 pack 字段，pack `numericParams` 超 `HARD_LIMITS` 仍一律抛 `BUDGET_HARD_LIMIT_EXCEEDED` 拒包）：必须为**正安全整数**（`0`、负数、小数、非整数抛 `INVALID_STEP_BUDGET_LIMIT`），且最终生效值取 `Math.min(v, 8,000,000)` **严格 ≤8M 硬上限**（传入 20,000,000 实测截断为 8,000,000）。该参数**只控制单次 classify 请求预算**：引擎初始化时所有辅助分词/fold 调用统一传编译期专用 `compileB`（8M 上限，消除原先初始化循环产生的 5 个分散临时 budget），且内部函数无显式 `b` 时的 `localB` 兜底预算固定使用 `HARD_LIMITS.maxDecisionSharedSteps`（8M）而非 `C.maxDecisionSharedSteps`——因此传入极小 `options.maxDecisionSharedSteps=10` 时**工厂初始化不会抛预算错**，进入 classify 后才按 10 步共享预算耗尽 fail-closed 返回 `SCOPE_OR_TOKEN_CAP`（G0-B/G0-I 回归实测通过）。`onBudgetCreated` 插桩实测连续 16 次顶层 `classifyB1Evidence` 精确创建 16 个预算（每次 1 个、子调用共享同一实例、调用后栈为空）。
- **视图构建不修改调用方输入对象**：`buildLexiconView` 不再对传入 entry 对象执行 `Object.defineProperty(e, '__packId', ...)`（原行为在 `Object.freeze` 冻结 entry 上会抛 `TypeError`，或跨视图共享同一 entry 引用时串包），改为闭包内旁路 `entryOwnerPackId` Map 记录归属供 `resolveEntryRef`/`getEntry` 校验。对深度 `Object.freeze` 的 pack 与 entry 输入构建视图实测不抛错且输入对象上无 `__packId` 属性。
- **超限 fail-closed**：`BudgetExceededError` 由顶层 `classifyEvidence` 捕获并返回与基线 cap 结构一致的决策：`outcome: 'undecided'`、`reason: 'SCOPE_OR_TOKEN_CAP'`、`ruleId: '<rulePrefix>SCOPE_OR_TOKEN_CAP'`、`blockers: []`、`supports: []`、`scope.capped === true` 且 `scope.truncated === true`。实测默认 `maxDecisionSharedSteps = 8,000,000` 下，合法最长输入（含 8192 码点单 token 形态）正常完成且远未触顶，而注入 25–50 步测试预算时 100% 触发 fail-closed 返回 `SCOPE_OR_TOKEN_CAP`（Jest 与差分测试均通过）。
### 5.3 代码硬安全上限（`HARD_LIMITS`，不可被任何 pack 抬高）
| 键 | 值 | 含义 |
|---|---|---|
| `windowCodeUnits` | `2048` | quote 上下文窗口前后单侧最大 UTF-16 码元数 |
| `maxTokens` | `256` | 单次 tokenize/scope 最大 token 数（超过触发 capped） |
| `maxClauses` | `24` | 单句最大分句数上限 |
| `maxNesting` | `4` | 括号/分隔符最大嵌套深度 |
| `maxBlockers` | `32` | 单次决策返回的最大 blocker 数（截断尾部注入 BLOCKER_CAP） |
| `maxSentenceScan` | `64` | 最大扫描句子跨度数 |
| `maxInputCodeUnits` | `8192` | 输入文本/chunk/value 长度上限（>8192 立即 fail-closed 或 value blocked） |
| `maxCjkPrefixScanCodePoints` | `4` | CJK 字典最长前缀探测最大码点数 |
| `joinerWindowTokens` | `64` | 透明连接符窗口统计的 token 宽度 |
| `maxInvJoinerRun` | `4` | 连续不可见连接符运行上限 |
| `maxAllJoinerRun` | `8` | 连续全部连接符运行上限 |
| `maxWindowJoinerCount` | `32` | 窗口内连接符总数上限 |
| `maxInvisiblePerInput` | `32` | 输入中不可见字符累计异常上限 |
| `maxDecisionSharedSteps` | `8000000` | 单次 classify 共享步预算上限（代码唯一全局步骤上限） |
| `maxAstDepth` | `8` | 模板/阻断 AST 最大深度（准入层强制） |
| `maxAstNodesPerTemplate` | `256` | 模板/阻断 AST 最大节点数（准入层强制） |
| `maxAstMemoCells` | `0` | memo 单元上限（0 = 禁用 memo） |

### 5.4 终止性与 CPU 上界的条件与边界
- **构造终止链（按真实执行机制精确表述，消除旧文档歧义）**：(1) 所有 pack AST 为有限 JSON 树，深度 ≤8、节点 ≤256 且算子位置与元数合法（`ref-*` 只能出现在合法参数槽，`evalBooleanAst` 永不收到独立 `ref-*` 根）；(2) **`ref-template` 是参数槽引用节点，仅在 3 个合法槽位出现**：`evidence.pos.s4-combined` 的 arg0/arg1 与 `evidence.pos.s6-zh` 的 arg1；它**不在 `evalBooleanAst` 中单独布尔求值**，而是在对应 builtin 分支内通过 `view.getEntry/resolveEntryRef` 取目标模板 entry 并调用 `evalTemplateEntry(target, ..., b)` 递归求值目标模板，**每次进入 `evalTemplateEntry` 都执行 `b.tick()` 且共享同一个 budget `b`**；`pack-validator` 对全部 AST 中的 `ref-template` 边做三色 DFS 无环检查（环包报 `REF_TEMPLATE_CYCLE` 拒绝，G0-C 实测 2 节点互指环被拒），保证模板跨引用调用图是有限 DAG（跨模板调用链长度有限，上界不超过可达模板条目数）；(3) 布尔 AST 内部递归（`seq`/`alt`/`not` 子式）每次沿 AST 子边下行（AST 树深度严格 -1，≤8）；(4) 所有 builtin 内层循环下标严格前进且范围受字符串长度（≤8192）/token 数/句数上限约束，中文 hedge 辅助递归深度硬上限 ≤8 且字符串严格缩短；(5) 共享 budget 单调递增 `used` 最终必然超过有限 `maxSteps` 抛 `BudgetExceededError` 并由顶层 fail-closed 收敛。因此**所有准入 pack 在正常路径与预算耗尽路径均保证有限步终止且不抛未捕获结构异常**。
- **诚实 CPU 上界表述**：步预算证明的是**确定性基本操作次数上界**（`O(maxDecisionSharedSteps)` 加上界为常数倍的输入解析前开销），**不在没有硬件基准的前提下把步数直接等同于墙钟毫秒承诺**。毫秒级上界由 U1/U2 在目标硬件实测（Jest `evidence-perf` 已实测候选通过 `<4000ms` 对抗集、`<80ms` 256 token classify 中位数及 64MB 子进程时延门；具体数值见 `G0-E/jest-*-run-summary.json` 与后续正式基准报告）。完整证明文档与 JSON 在 `G0-C/opcode-semantics-and-termination.md` 与 `termination-and-cpu-bound-proof.json`。

## §6 消费者方向、T1 条件定理与 P1-1 封闭自动迁移变换

### 6.1 消费者方向表与反向消费者图
- 规范文件 `G0-D/consumer-direction-table.json`（`consumerDirectionVersion = evidence-consumer-direction-v4.1`，文件 canonical sha256 `consumerDirectionHash = db226b1f2c21c51b2d64eeeeddd6047f068235a0624eb7c8cf8a90f4ed444b0a`，已进入 `parserSemanticsHash` descriptor）。
- 表内含 **39 类消费者**（所有 39 个 canonical 闭类 `category` 对应的核心消费者：分类器、blocker 检测、tokenizer 闭词/屈折/黏连扫描、CJK 分词、value guard 等）的方向与极性语义、`patternNode` 各算子极性规则（`not` 翻转负位置、参数槽位按 builtin 语义索引处理，不把引用参数当 `not` 下的布尔子树误判极性）、P1-1 三类封闭变换定义与反例回归期望。`consumer-graph.mjs` 构建 `entry:<id>` / `category:<cat>` 的反向消费者集合（区分 `template:direct:*` 正向消费者、`blocker:*` 阻断消费者、`policy-core:*` 核心策略消费者）。
- **builtin 参数槽极性/单调性表（机读，非 label）**：`builtin-arg-signatures.json` 每个槽位带 `argMonotonicity`/`monotoneForSetAppend`/`positiveRemovalTightens` 字段（纳入 `builtinArgSignaturesHash`），`consumer-direction-table.json` 带完整 `builtinArgPolarityTable` 与 `surfaceSets[*].polarityProof`（逐引用槽位记录 AST `not` 否定状态与槽位极性）。按运行时代码审计仅将 **7 个** `ref-set` 槽标为 `blocker-positive-monotone-set`（`fmt.url` arg0、`fmt.tool-payload` arg0、`fmt.colon` arg0、`blk.negation` arg2、`blk.conditional` arg2、`blk.generic-you` arg2、`blk.first-person-marker` arg0——纯析取集合成员判定，加词只会增加阻断命中），将经证明的 `ref-set` 槽标为 `positive-template-inclusion-set`（`pos.s1-en` arg1、`s2-en` arg0、`s3-en` arg0/2、`s3-zh` arg2、`s4-en` arg5–8、`s6-en` arg0/1）；其余豁免/白名单/排除参数（如 `blk.possessive-owner` arg4 豁免集 `possessive-owner-exempt`、`blk.prep-attribution` args 5–11 习语豁免字面量集 `lit-now` 等、`generic-you` arg0/1 skill 豁免、`pos.s2-en` arg3 排除集 `rel-pronouns-that-which`、各 `*Reason` 排除类别）与所有最长前缀匹配（`s2-zh`）、`setEntryFirst`（`s3-zh` arg0/1、`s6-en` `usingStr`）、分支选择耦合（`s6-en` arg2）一律保守标为 `negative-exemption-or-exclusion` 或 `non-monotone-structural-or-order`。`consumer-graph.analyzeRefPolarity` 扩展版同时计算 AST 否定与槽位单调性（`monotoneBlockerSetPolarityOnly`）。
- **方向自证禁止**：任何提案的 `impactHint.directionClaim`（`'tighten' | 'relax' | 'equivalent' | 'unknown'`）只是模型声明的提示，**绝不被方向分类器采信**。`computeStructuralProof(basePacks, candidatePacks)` 直接对前后 pack 集合计算真实 `buildLexiconView` 后做 entry 增/删/改 diff、反向消费者可达性分析、policy 非 schedule 域等值比较与 schedule 纯尾部追加判定。

### 6.2 Canonical 自动迁移仅允许三类封闭变换（`computeStructuralProof` 强制实现，G0 R1 收紧版）
| 封闭变换 `transformClass` | 方向 | 必须同时满足的结构前置条件（构造证明域；此外还须通过下述候选准入与 ProtectedGolden 准入门才 `classEligible=true`） |
|---|---|---|
| `blocker-disjunctive-append`（纯 blocker 析取追加） | `tighten` | **纯新增条目模式，禁止修改任何既有条目**：(1) 无 `adjust-entry` 提案 op；`removedIds` 为空且 `nonPolicyModifiedIds` **为空（任何既有 `surface-set` 或 entry 均不可修改/追加 surfaces）**，非 schedule `policy` 域与 `policy-binding` 非 schedule 元数据完全不变；(2) `addedIds` 仅由 `blocker-binding` 与 `surface-set` 组成（禁新增 `cue`/`template`/`policy-binding`/`affix-rule`/`char-class`），新 blocker ≤16 个、新集合 ≤16 个；每个新增 `surface-set` `surfaces` 1..64 项且只被新增 blocker 引用（零正向模板/核心 policy/`setEntryRefs`/`softReasonSpecs`/其他旧 blocker 消费者）；(3) 每个新增 `blocker-binding`：`blockerSpec.scope` 非 `'value'` 改写、`code` 在 45 个已知 `blockerPriority` 码内、`condition` 根为 `builtin-predicate` 且通过 O-3 槽位/安全整数/AST 元数/上下文校验，其 `ref-set` 参数要么指向本次新增的隔离集合、要么位于极性表 `monotoneForSetAppend=true` 的正向单调槽位，`ref-template` 指向模板等跨引用一律拒；(4) **schedule 范围严格封闭**：只允许向**基线已存在的 `blockerPhase*` schedule 键**做纯尾部追加（禁新增 schedule 键、禁任何重排/删除），每次追加值必须全部是本次新增 `blocker-binding` 的 ID 且其 `blockerSpec.phase` 与该 schedule 名称精确匹配，每个 schedule 追加数 ≤8；每个新增 blocker **必须**出现在其自身 phase 对应的 `blockerPhase*` 追加列表中，且不被任何 template `ref` 引用。**任何 `positiveAssertionTemplateOrder` / `positiveSkillTemplateOrder` / `coreStructureTemplateOrder` 或其他非 `blockerPhase*` schedule 的任何变更立即 `classEligible=false`**；(5) `p2dbInputsFrozen === true`；(6) **pack envelope metadata 与 `compatibility` 完全冻结（`packEnvelopeMetadataFrozen`，R2 新增强前置）**：pack 数量与基线一致，且每个 pack **除 `entries` 与派生 `contentHash` 外的全部顶层字段**（`schemaVersion, packId, packVersion, tier, lang, script, extendsPacks, compatibility, budget, provenance` 等全部 envelope 字段）与基线 canonical 深度相等——**捆绑 `provenance.builtAtEpochMs+1`、`packVersion` 修改、`compatibility.parserSemanticsHash/categoryMetaHash/grammarHash` 改写或 `pack.budget` 变更一律 `classEligible=false`、`autoPromoteAllowedEffective=false`（即使 §8.2 测试策略 `canonicalTighteningAutoPromote=true` 也绝不晋升），`effectiveReason='PACK_ENVELOPE_METADATA_CHANGED'`**，且 `packEnvelopeMetadataFrozen` 纳入 `proofCore` 绑定 `proofHash` |
| `positive-independent-member-remove`（纯 positive 独立集合成员删除） | `tighten` | (1) 无 `adjust-entry` op；**`addedIds` 与 `removedIds` 均为空（无 entry 增删）**、**所有 schedule 零变更（`schedAppended` 与 `schedOtherChanged` 均为空）**、非 schedule policy 与 `policy-binding` 元数据完全不变；(2) 被修改 entry 全部 `kind==='surface-set'` 且除 `surfaces` 外所有字段完全不变；(3) **纯保持相对顺序的严格子序列删除**：候选 `b.surfaces` 是基线 `a.surfaces` 的严格子序列（`b.length < a.length`、`b.length >= 1` 满足 schema `minItems:1`、无重复元素、**禁止任何新增与重排**——`['i']→['we']` 这类删+增混合修改直接拒绝）；(4) **严格隔离与正向包含槽位极性**：消费者闭包同时检查模板 AST（含命名空间 ref 归一化）、`template.slots` 与 `policySpec` 的 `setEntryRefs`/`categoryLists`/`charClassRefs`/**`softReasonSpecs` args**：正向模板消费者非空且阻断消费者、`templateOther`、核心/policy/`softReasonSpecs` 消费者**全为 0**；并且该集合在基线与候选中的所有引用位置都必须是非 `not` 否定的正向模板 `builtin-predicate` 槽位且槽位 `positiveRemovalTightens === true`（**排除集槽位如 `s2-en` arg3 `rel-pronouns-that-which` 删除成员会扩大 `direct` 属放松，明确拒绝**）；(5) `p2dbInputsFrozen === true`；(6) **pack envelope metadata 与 `compatibility` 完全冻结（`packEnvelopeMetadataFrozen`，R2 新增强前置）**：pack 数量与基线一致，且每个 pack **除 `entries` 与派生 `contentHash` 外的全部顶层字段**（`schemaVersion, packId, packVersion, tier, lang, script, extendsPacks, compatibility, budget, provenance` 等全部 envelope 字段）与基线 canonical 深度相等——**捆绑 `provenance.builtAtEpochMs+1`、`packVersion` 修改、`compatibility.parserSemanticsHash/categoryMetaHash/grammarHash` 改写或 `pack.budget` 变更一律 `classEligible=false`、`autoPromoteAllowedEffective=false`（即使 §8.2 测试策略 `canonicalTighteningAutoPromote=true` 也绝不晋升），`effectiveReason='PACK_ENVELOPE_METADATA_CHANGED'`**，且 `packEnvelopeMetadataFrozen` 纳入 `proofCore` 绑定 `proofHash` |
| `equivalent-multiproof-normalization`（equivalent 多重证明恒等规范化） | `equivalent` | (1) 无 `adjust-entry`、无 entry 增删或字段修改（`addedIds`/`removedIds`/`modifiedIds` 全空）、policy（含全部 schedule）完全不变；(2) **完整 pack 规范字节与决策元数据签名完全相等**：`fullDecisionViewSignature` 覆盖 `view.packs`（规范排序后的完整 pack 含 `provenance`/`compatibility`/`tier`/`extendsPacks`/`entries`/`surfaces` 顺序等全部字段）+ `activePackRecords`（含 `contentHash`）+ `activeCompositionHash` + `compatibility` + `decisionGrammarVersion` + `decisionGrammarHash` + `isSeed` 全部 canonical 相等——**任何 pack metadata 改动（如 `provenance.builtAtEpochMs +1`）都会改变 `contentHash` 从而改变该签名，且若原为 seed 还会因组合哈希改变而翻转 `isSeed` 使 `decision.grammarVersion/grammarHash` 改变，因此一律不属于 equivalent（归入 `pack-envelope-or-schedule-non-equivalent`，`direction='unknown'`）**；非平凡合法输入差异为同一 pack 集合的不同传入列表顺序；(3) 必须提供 ≥2 个见证且包含 `sorted-surface-set-equality` 与 `sha256-multiset-fingerprint` 两种不同方法，**两个见证各自都必须携带非空 64 位小写 hex `fingerprint` 字段且严格等于重算指纹**（缺失或非 64 hex 报 `fingerprint_witness_missing`、不匹配报 `fingerprint_witness_mismatch`；不再有“仅存在即通过”捷径） |

### 6.2.1 候选准入门与 ProtectedGolden 独立测试样本回归门（在 `classEligible` 之前强制）
1. **候选准入前置与失败收敛不抛崩**：`computeStructuralProof` 内部对候选 pack 集执行纯 JS `validatePackSet`（无需 Ajv 回调）得 `candidateAdmissionPass`；为 `false` 时强制 `classEligible=false`、`autoPromoteAllowedEffective=false`（`effectiveReason='CANDIDATE_PACK_SET_ADMISSION_INVALID'`）。若候选 pack 集连 `buildLexiconView` 都无法构建（如 policy 冲突/重复 ID/哈希不符/非 canonical tier），`computeStructuralProof` 捕获异常并返回确定性 `classEligible=false`、`autoPromoteAllowedEffective=false`、`effectiveReason='CANDIDATE_VIEW_BUILD_FAILED'` 的证明对象（不向外抛未捕获异常）；`evaluateProtectedGolden` 内候选引擎构建抛错同样捕获并返回 `protectedGolden.pass=false`（`engineBuildFailed:true`），绝不 fail-open。
2. **ProtectedGolden 独立测试样本回归门（收紧类也不能绕过）**：冻结向量文件 `G0-D/protected-golden-vectors.json` 由 `tools/build-protected-golden.mjs` 直接对 `5f55d1d3` 冻结基线求值生成（`vectorCount=59` 个向量，含全部 4 个 S3 中文选择后缀黄金句如 `VS Code 是我选的`、S1/S2/S3/S4/S6 正负向、归属/第三方/格式阻断与 skill/summary 边界向量；`vectorsHash = sha256(canonicalJsonStrict(vectors)) = cf490b5f518ed0cbdc09886c55b7b563f24d2d0efd6acd073d803c5cf90f8a8f`，运行时先校验文件哈希防篡改）。`evaluateProtectedGolden` 用候选 pack 集驱动引擎逐向量运行并比较 **5 个行为字段**（`outcome, reason, ruleId, blockerCodes, supportCodes`；不比较 `grammarVersion`/`grammarHash`，因为按 O-1 契约任何非 seed 组合的这两个元数据字段本来就会随组合哈希变化）。
   - **性质定位（必须区分构造证明域与测试样本域）**：ProtectedGolden 是独立于 T1 权限格结构单调性的**测试样本回归门**，不是 T1 全称构造定理的证明依据；T1 结构单调性只依赖上表三类结构前置条件本身（纯加阻断、纯正向包含子集缩小、完整字节恒等）在全输入域成立。但在**自动晋升准入**上，`classEligible` 取 `结构类前置条件通过 ∧ candidateAdmissionPass ∧ protectedGolden.pass`，命中任何 ProtectedGolden 向量变化即置 `protectedGoldenRegression=true`、`classEligible=false`、`autoPromoteAllowedEffective=false`、`effectiveReason='PROTECTED_GOLDEN_REGRESSION'`——**即使结构方向为 `tighten` 且测试策略把 `canonicalTighteningAutoPromote` 设为 `true` 也不能绕过**（如 `trap-s3` 删除 `我选的` 虽满足 class 2 结构收紧，但因 `PG-S3-ZH-01`（`VS Code 是我选的`）从 `direct` 翻成 `undecided` 而被 ProtectedGolden 拒绝）。同时 `proofHash` 绑定 `protectedGoldenPass`、`protectedGoldenVectorsHash` 与 `candidateAdmissionPass`。
3. **为什么 metadata-only 变更不会触发 equivalent 自动晋升**：任何 `provenance`（含 `builtAtEpochMs`）或 envelope 字节变化都会使 `packWithoutContentHash` 的 canonical JSON 改变 → `contentHash` 改变 → `activeCompositionHash` 改变；若对 seed 包做此类修改，`isSeed` 变为 `false` 使 `decision.grammarVersion` 变为 `'evidence-lexicon-v4'` 且 `decision.grammarHash` 变为新 `activeCompositionHash`；若非 seed 组合，`decision.grammarHash` 也直接变为新 `activeCompositionHash`。因此本版 equivalent 类严格要求 pack 规范字节与 `activeCompositionHash`/`decisionGrammarVersion`/`decisionGrammarHash` **完全不变**，从构造上保证同组合 `decision` 元数据不变。纯 metadata 变更走非 equivalent 分类且 `autoPromoteAllowedEffective=false`——即使 0.4.0 生产默认 `canonicalEquivalentAutoPromote=true` 也**绝不会自动晋升纯 metadata 变更**。

除以上三类外的一切修改——包括但不限于 `adjust-entry`、template `pattern` AST 结构修改、跨消费者共享集合或 `softReasonSpecs` 消费集合变更、排除槽位集合删词、删除 `blocker-binding`、修改既有豁免/字面量集合（`possessive-owner-exempt`/`lit-now` 等）、任何正向或 core schedule 变更、pack metadata 变更、缺/错等价见证指纹——**一律 `autoPromoteAllowedEffective=false`**（结构不符类同时 `classEligible=false`）。`adjust-entry` 在 proposal schema 中保留语法枚举仅供拒绝审计留痕，0.4.0 绝不自动晋升。

### 6.3 条件定理与测试域分离（P1-1）
1. T1–T5 全部以**条件定理**书写（全文证明与前提清单见 `G0-G/conditional-theorems-t1-t5.json` 与 `conditional-theorems-and-threat-model.md`）：定理保证域仅覆盖在准入/构造期强制验证的结构前提（H1–H5），**离线差分、抽样、90k 对拍、Jest 性质测试和在线 shadow/canary 对拍以及 ProtectedGolden 门全部属于测试样本回归门或防实现 bug 的门**，不是定理全称证明本身（它们只会收窄可准入集合，从不放宽 T1）。
2. **T1 只保护授权不增殖、不保护 recall 可用性**：收紧迁移本来就会把部分原本 `direct` 的输入收缩成 `not_direct`/`undecided`。因此授权安全（无新增 `direct`）与召回可用性（误伤存量 `direct`）由**两套独立机制**保护：前者由 T1/方向结构证明与放松硬禁保证，后者由 §8 的 cohort 误伤门、配对 direct 率门与回滚预算保证（ProtectedGolden 额外在样本门层拦截冻结黄金句回归）。
3. **反例回归门（实时读取 G0-D 报告）**：G0-D 实测 **22 个**反例（要求 ≥3），**全部 `rejected=true` 且 `autoPromoteAllowedEffective=false`**（100% 拒绝），G0-D 总检查 **38/38** 通过（含 `computeStructuralProof` 重跑 `proofHash` 逐位确定、字面审计 0 汉字词面/0 词表词面重叠）。反例 ID 完整清单：`CE1-blocker-removal-relax-claiming-tighten`, `CE2-adjust-entry-always-rejected`, `CE3-shared-or-core-set-member-removal-not-independent`, `CE4-relaxation-hard-blocked-even-if-config-true`, `CE5-O2-p2db-input-mutation-blocks-canonical-auto-promote`, `CE6-positive-surface-addition-is-relaxation`, `CE7-positive-template-removal`, `trap-s3-suffix-protected-golden`, `CE8-mixed-remove-add-i-to-we-rejected`, `CE8b-pure-reorder-of-positive-set-not-removal-rejected`, `CE9-possessive-owner-exempt-append-with-harmless-blocker-rejected`, `CE10-lit-now-append-with-harmless-blocker-rejected`, `CE11-positiveAssertionTemplateOrder-append-disguised-as-blocker-tighten`, `CE12-positiveSkillTemplateOrder-append-disguised-as-blocker-tighten`, `CE13-equivalent-witness-missing-w2-fingerprint-fails-closed`, `CE14-pack-metadata-builtAt-change-never-equivalent-never-auto-promoted`, `CE15-exclusion-slot-surface-set-removal-is-not-tightening-class2`, `CE18-class1-piggyback-builtAt-plus1-rejected-even-under-test-tightening`, `CE19-class1-piggyback-packVersion-change-rejected`, `CE20-class1-piggyback-compatibility-hashes-rewrite-rejected`, `CE21-class2-piggyback-builtAt-plus1-rejected`, `CE22-class2-piggyback-pack-budget-envelope-change-rejected`（其中显式包含 `trap-s3-suffix-protected-golden` 与新增 `CE8`–`CE15` 等 Track 1 独立探针反例）。

## §7 自学习提案、隐私与反正文信道、Gray 只读与语言治理（P1-6 / O-4 / O-5）

### 7.1 Proposal schema 与准入管道顺序
- Proposal `schemaVersion`：`const: 'unified-lexicon-proposal-v1'`。`required`：`schemaVersion, proposalId(64 hex), targetTier('gray'|'canonical'), op, target, rationaleCode, confidenceMilli, impactHint, evidence, ttl, provenance`。
- `op` 枚举：`'add-entry' | 'remove-entry' | 'add-surfaces' | 'remove-surfaces' | 'adjust-entry'`；`impactHint.directionClaim` 枚举：`'tighten' | 'relax' | 'equivalent' | 'unknown'`（仅提示，不作放行依据）。
- `target` 必填 `{ lang, packId, category, entryId }`（`entryId` 为匹配模式字符串或 `null`）；`delta` 可选 `surfaces`（1..64 项）、`priority`（0..10000）、`newEntry`（完整 entry schema 对象）；`evidence` 必填 `{ sampleCount, positiveCount, negativeCount, counterexampleCount, sourceChunkRefs, featureHashes }`——`sourceChunkRefs` 每项为 `{ sourceChunkId (^c_[0-9a-f]{40}$), contentHash (64 hex), spanStart, spanEnd, quoteHash (64 hex) }`，**只含哈希、ID 与偏移，绝无正文**。`ttl` 必填 `{ createdAtEpochMs, expiresAtEpochMs }`。
- 准入管道**固定顺序**：(1) Ajv `proposal` schema 校验 → (2) TTL 合法性（`expires > created`、`expires - created <= maxTtlMs`、若给定当前时钟则 `expires > nowEpochMs`）→ (3) 递归隐私键扫描（任意深度 ≤32 内出现 `quote/text/content/rawText/snippet/body/transcript/prompt/completion/rationale`（大小写不敏感）、`__proto__`/`constructor`/`prototype` 一律拒绝）→ (4) 对 `delta.surfaces` 与 `delta.newEntry.surfaces` 中每个 surface 逐一过 **P1-6 三道 surface 硬门**（见 7.2）→ (3b) `impactHint` 封闭域与字符串值白名单校验（`affectedCategories` 39 类闭 `enum`、`affectedRuleCodes` 50 闭码 `enum`，非 `surfaces` 字符串值须匹配 `^[A-Za-z0-9._:/-]{1,200}$`；此步在 `validateProposalGate` 中不依赖 Ajv 也执行）→ (5) 若目标是 canonical，再过 §6 封闭变换结构证明与 O-3/O-2 门；若目标是 gray，校验 `observation-cue` 规则与 gray pack 预算。

### 7.2 P1-6 隐私与反正文信道六条硬门
1. **现有 canonical `redactB1` 原样调用、原样不变才准入**：每条待入词表 surface `s` 在落盘或写入任何持久化 proposal store 之前，必须调用 `sidecar/redaction.ts` 当前导出的 `redactB1(s)`（canonical 策略 `b1-rules-1` R1..R12；本 G0 直接加载真实 `redaction.ts` 测试，不重写其正则）。凡返回 `applied === true` **或** `text !== s`（即被 canonical redaction 修改过）的 surface **一律拒绝**（`SURFACE_MODIFIED_BY_CANONICAL_REDACTION`）。不得把脱敏占位符文本（如 `[redacted:email]`）写入词表。`budget-policy.json` 绑定 `requireCanonicalRedactionUnchanged = true`。
2. **单 token/atom 原子规则**：自动学习的新 surface 只能是单 token/atom：① 码点长度 ≤16（`Array.from(s).length <= 16`）；② 不含 JS 空白（`jsWhitespace` 字符类）与 trim/句读边界字符（`trimEdge` 字符类，含句读、引号、括号、点、逗号、换行等）；③ 用 pack 驱动 `tokenizeCapped(s)` 分词，`capped === false` 且 `tokens.length === 1`，`t.kind !== 'punct' && t.kind !== 'symbol'`，且 `t.start === 0 && t.end === s.length`（round-trip 恰为 1 个非 punct/symbol token 且完整覆盖全串）。代码策略同时锁定 `allowMultiWordLearnedSurfaces = false`、`maxProposalSurfaceCodePoints = 16`。
3. **禁止多词短语进入长期 pack**：来自私有文本的多词短语一律不得进入长期 canonical 或 gray pack（例：`use vscode` 实测被拒）。多词语言结构只允许通过**内置冻结模板或闭类 `ref`**（`ref-category`/`ref-set`/`ref-template`）组合表达，不得由模型从用户原句剪贴拼接新短语。
4. **源句沙箱即用即释与反正文落盘**：源句只在 proposer 的**内存沙箱**局部变量中读取做特征匹配/计数，验证完成后立即释放引用；proposal JSON 落盘的只有匿名 featureHash、chunkId/偏移/hash 引用与计数，不含任何正文片段；结构层由 schema `additionalProperties: false` + 递归键黑名单双重强制。**`impactHint` 字段封闭取值域（Track 1 P1-8 修订）**：`impactHint.affectedCategories`（若给）只能取 `category-registry.json` 的 **39 个闭类 `enum`**（`maxItems:16`、`uniqueItems:true`），`impactHint.affectedRuleCodes`（若给）只能取 **45 个 blocker 码 + 5 个内置正向 ruleCode 共 50 个闭 `enum`**（`maxItems:16`、`uniqueItems:true`），从 schema 层杜绝任意自然语言正文；同时 `validateProposalGate` 对所有**非 `delta.surfaces`/`newEntry.surfaces` 的字符串值**先强制基础字符集 `^[A-Za-z0-9._:/-]{1,200}$`（拒绝空白、句读、CJK 自由正文），再执行**按字段路径精确分派的闭集/格式/命名空间白名单（R2 Track 1 P2-2 收紧，纯 JS 无 Ajv 也执行）**：① schema const/enum 字段（`schemaVersion/targetTier/op/rationaleCode/directionClaim/producer` 及 `impactHint` 两数组）逐值核对对应闭集；② 哈希字段限 64 位小写 hex、`sourceChunkId` 限 `c_`+40 hex；③ `target.lang` 限语言标签 pattern `^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$`；④ `target.packId` 必须是视图/已知 packId 或匹配点分命名空间 `<ns>.<name>`（拒无点分纯单词秘密串）；⑤ `target.category` 必须是 39 闭类、视图已知类别或受控灰度类别命名空间 `^[a-z]{2,3}-gray-[a-z][a-z0-9-]{0,31}$`（如 `en-gray-cue`）；⑥ **`target.entryId`** 在 schema 中 `anyOf` 字符串 pattern 收紧为**至少含一个 `.` 的点分命名空间 ID** `^[a-z][a-z0-9-]{0,24}(?:\.[a-zA-Z0-9_-]{1,40}){1,6}$`（`maxLength:128` 或 `null`），纯 JS gate 进一步要求该 ID **在目标视图中可解析存在**（已有 entry）或是**系统按 `proposalId` 内容哈希派生的 `entry.auto.<hex 前缀>` 格式**（严格匹配 `^entry\.auto\.[0-9a-f]{16,64}$` 且 hex 后缀必须等于 `proposal.proposalId` 的前 `len` 位 hex——R2.1 顺手闭合 Track 1 非阻断 P2 观察：自选点分前缀如 `'my.secretpassword.abcdef123456'` 或不等于 `proposalId` 前缀的 `entry.auto.<hex>` 一律在 gate 拒绝），保证 `gate:true ⇒ Ajv:true` 且 `'mysecretpassword123'` 裸单 token 在 Ajv 与 gate 双双拒绝；⑦ `delta.newEntry` 内非 `surfaces` 字符串限对应 entry schema 枚举或带分隔符的结构化标识符；⑧ 任何未归入上述已知字段路径的未知非表面字符串一律 fail-closed 拒绝（`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING`）。G0-B 与回归套件实测含空格秘密句、标点句、中文句、超长串、`target.entryId='mysecretpassword123'` 单 token 秘密串与未知字符串字段全部拒绝。
5. **LCS≤16 仅是附加防线、不称零泄露**：源句与子串的最长公共子串长度（LCS≤16）过滤只能作为额外辅助信号，**绝不在合同或报告中声称“零泄露”或“全域无信息泄露”**；主边界是第 1–4 条。同时所有 surface 哈希与计数日志按配额/审计最小化保存，不以明文 source text 记录失败原因。
6. **失败提案同样受 TTL/配额约束**：验证失败、超时未达样本量、冷却或隔离期的提案及其表面特征索引 `MUST` 与通过提案一样受 proposal store 的 TTL（`defaultTtlMs = 1,209,600,000` 即 14 天，`maxTtlMs = 2,592,000,000` 即 30 天）、条数（`maxItems = 4,096`、`maxPerDedupKeyItems = 1`、`maxAdmissionsPerDay = 512`）、压缩磁盘上限（`maxDiskBytesCompressed = 16 MiB`）、单未压缩段上限（`maxUncompressedSegmentBytes = 1 MiB`）和 live uncompressed 总字节上限（`maxLiveUncompressedBytes = 32 MiB`）约束；过期由 GC 清除，不允许失败提案无限堆积。

### 7.3 O-4：Gray 只读观察接口与 Stage 2 封闭
- `GRAY_WRITES_MEMORY_ENTITIES = false`（budgetPolicy `autoPromotePolicy.grayWritesMemoryEntities` 与运行时硬常量均 false）。
- 纯只读接口签名：`computeGrayObservationHints(input: string | { text: string }, options?: { maxHints?: number }): Readonly<{ hintVersion: 'gray-observation-hints-v1'; cueCount: number; matchedCategories: readonly string[]; observationWeightPermille: number }>`。输入可以是字符串或 `{ text: string }`；输出 `Object.freeze`，仅含 `hintVersion`（`'gray-observation-hints-v1'`）、`cueCount`、`matchedCategories`（冻结数组）、`observationWeightPermille`（0..1000 整数观察权重，仅用于观察排序提示，不参与权限计算）。返回对象**没有 `output` 字段**、没有任何 permit/explicit/verified 字段。
- `parseStage2Output`（历史 `parseB1Stage2Output`）白名单**完全不变**：字符串 `'observation_only' | 'reject' | 'abstain'` 原样返回；非数组对象 `Reflect.ownKeys` 长度必须恰好为 1 且唯一键为 `'output'`、其值属于上述三枚举之一才返回该值，其余（包括 `{ output: 'explicit' }`、带 `confidence` 额外键的 `{ output: 'observation_only', confidence: 1 }`、数组、null、原始字符串 `'explicit'`/`'verified'`）一律返回 `'abstain'`。`stage2OutputCanGrantExplicit(...)` 恒 `false`。
- Stage 2 模型与评分器在 0.4.0 **不开闸**（不调用 Stage 2 模型做显式放行判定）。gray 自学习晋升只允许 `observation-cue` 条目在 gray pack 内按 `grayObservationAutoPromote=true` 更新，且受版本哈希链、预算、机器凭据与回滚门约束。

### 7.4 O-5：canonical 与 gray 语言治理分离
- `canonicalEnabledLanguages` 在 schema 中 `const: ['und', 'en', 'zh']`（U1 seed registry 实际值 `['und', 'en', 'zh']`）。
- `grayObservationLanguages` 独立设置（例：`registry.full-example.json` 中为 `['zh', 'fr']`；`fr` **不在** `canonicalEnabledLanguages` 中但合法进入 gray 只读观察包 `fr-gray-sample`，用于法语等灰度观察）。加载器按 pack `lang` 过滤：不在 `grayObservationLanguages` 中的语言的 gray 包不进入该语言灰度观察；未知语言在 canonical 与 gray 两侧均 fail-closed（不进 active 索引）。
- 一种语言要进入 `canonicalEnabledLanguages`（在 0.4.x 后续若变更 schema const，需走新合同版本），必须满足：自动等价/封闭收紧结构证明通过**或**官方 seed 正式发行，且其 active 指针随 `registryVersion` 版本化、可一键回滚到上一个 `registryVersion` 或内置 seed（`fallbackCanonicalCompositionHash`）。

## §8 自动晋升、配对对拍、回滚/熔断与机器完整性凭据（P1-2 / P1-4 / P1-7）

### 8.1 0.4.0 生产 `autoPromotePolicy` 默认矩阵
| 开关 | 0.4.0 生产值 | 说明 |
|---|---|---|
| `canonicalTighteningAutoPromote` | `false` | **默认关闭收紧自动晋升**（P1-2）。沙箱/测试策略可以显式设为 `true`（schema 为 boolean），但必须满足 8.2 全部条件 |
| `canonicalEquivalentAutoPromote` | `true` | 仅允许“构造等价 + 双方法指纹见证验证通过”的等价规范化自动晋升 |
| `canonicalRelaxationAutoPromote` | `false` | **恒 `false` 硬常量**：放松（扩大 direct 授权集合）永不自动晋升 canonical，即使输入配置误写 `true` 也在分类器内被硬覆盖并记录 `configRelaxationTrueIgnored` |
| `grayObservationAutoPromote` | `true` | gray 只读观察学习自动更新开启（受预算/凭据/版本门约束） |
| `humanApprovalRequired` / `externalSigningServiceRequired` / `machineIntegrityCredentialRequired` | `false` / `false` / `true` | 无人工审批、无外部签名服务；机器完整性凭据必需（字段名取代旧草稿 `machineSignaturesRequired`） |
| `grayWritesMemoryEntities` | `false` | gray 永不写记忆实体 |

**U3 交付与生产默认的关系**：U3 交付完整的 proposer、沙箱验证器、方向分类器、版本存储与 rollout 状态机代码，并完成离线故障注入测试；0.4.0 运行时配置默认仅 seed canonical + gray 只读学习，收紧晋升通道在默认配置下物理关闭（即使候选结构上是合法的收紧类，生产 `autoPromoteAllowedEffective` 也为 `false`，原因码 `TIGHTEN_DISABLED_BY_DEFAULT_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_FALSE`）。

### 8.2 测试策略开启 canonical 收紧自动晋升时的五项强制条件
若沙箱或专项测试策略把 `canonicalTighteningAutoPromote` 设为 `true`，系统 `MUST` 强制执行以下全部条件，缺一即拒绝晋升：
1. **同一输入双跑配对（禁止跨桶原始比例比）**：shadow 阶段候选与基线在**完全相同的输入 `inputHash`** 上并行对拍；canary 阶段在**同一输入样本**上配对比较结果（每条 observation 携带 `inputHash` 与成对 `baselineOutcome`/`candidateOutcome`）。任何 `recordUnpairedAggregateComparison` 调用在 `requireSameInputPairedComparison === true` 时直接返回 `{ accepted: false, reason: 'UNPAIRED_AGGREGATE_RATIO_REJECTED_USE_SAME_INPUT_PAIRS' }`，不增加任何合格样本计数。原因（Simpson 悖论）：候选若被分到更多易输入桶，跨 thread/跨桶原始 direct 比例看似上升，同输入配对却显示存量 direct 大量丢失。
2. **cohort 局部误伤阈值 + 相对内置 seed 累计 drift 上限**：cohort（模板/schema/值域分桶，桶数上限 `maxTrackedCohorts = 128`）在 `baselineDirect >= minCohortBaselineDirectSamples`（200）样本下，`direct → 非 direct` 损失 permille 超过 `maxCohortDirectToNonDirectPermille`（20 permille，即 2%）即触发回滚；同时相对**内置 seed**（不是相对上一个中间版本）累计 drift permille 上限 `maxCumulativeDriftFromSeedPermille = 50`、累计收紧步数上限 `maxCumulativeTighteningStepsFromSeed = 32`，另有配对整体 direct 下降绝对 permille 点 `maxDirectRateDropAbsPermillePointsPaired = 5` 与相对 permille `maxDirectRateDropRelPermillePaired = 50` 门。
3. **回滚锚点 = 最后经全量门验证的稳定锚点；累计漂移超预算直达内置 seed**：`lastVerifiedStableAnchor` 初始化为内置 seed，**只在候选完整通过 shadow + 全部 canary 阶梯及凭据/结构证明门后**才更新为新组合。普通回滚恢复到 `lastVerifiedStableAnchor`（绝不恢复到提案声明的 `declaredParentCompositionHash` 过期分支父节点或“上一个中间态”）。当累计 drift 超过 seed 预算或累计收紧步数超预算时，`MUST` **直接回滚到内置 seed 组合**（`rollbackTargetKind = 'builtin_seed_direct'`），绝不只退一格到中间锚点（因为中间锚点本身已含累计漂移）。
4. **T1 与 recall 边界写明**：合同与运行时监控显式记录 T1 只保护授权不增殖、不保护 recall 可用性（§6.3）。
5. **凭据与证明前置**：进入 shadow 之前、进入 canary 之前与非内置 active 指针切换之前，都必须通过 §8.6 机器完整性凭据与结构证明重跑（三级复核，绝不只信启动时一次 hook）。

- **状态机 fail-closed 硬约束（Track 1 P1-6 修订，代码在 `G0-G/reference/rollout-state-machine.mjs`）**：
  1. **默认 hook 绝不 fail-open**：未传 `config.verifyActivationCredential` 时默认函数返回 `{ valid: false, failures: ['MISSING_VERIFY_ACTIVATION_CREDENTIAL_HOOK'] }`（`startRollout` 立即拒绝）；`config.verifyRollbackTargetIntegrity` 默认值也是 fail-closed 函数（**永不等于 `null`**，缺失即返回 `valid:false`）。所有 hook 调用经 `_safeCallHook` 包裹 `try/catch` 且要求**严格 `r.valid === true`**（返回 `{}`/`null`/抛异常一律视为无效拒绝）。
  2. **多级凭据/完整性复核（禁止只调 1 次 hook 就晋升）**：`startRollout` 进入 shadow 前校验一次；`advance()` 从 shadow 晋升 canary step0 前再次执行 `_recheckCandidateIntegrity`（凭据 + `_checkImmediateTriggers` 零触发）；**最终 canary 阶梯完成写入 `activeComposition` 指针之前**再次执行 `_recheckCandidateIntegrity`——若复核失败立即阻断晋升并执行回滚/fail-closed 路径，绝不把候选写入 active。
  3. **回滚目标完整性强制验证**：`rollback()` 在写 `activeComposition` 之前**无条件调用** `this.verifyRollbackTargetIntegrity(target, ...)` 且要求 `valid === true`；若校验失败（含缺 hook、返回非严格 `true`、hook 抛错），**绝不把未验证 target 写入 active 指针**（保留此前 active 不变），隔离候选指纹、打开熔断至 `maxOpenMs` 并返回 `{ ok: false, action: 'rollback_blocked_target_integrity_failed', reason: 'ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED', targetNotWrittenToActive: true }`。
  4. **cohort 统计永不静默漏计**：全局 `totalBaselineDirect`/`totalLostDirectToNonDirect` 在每次配对观察时**无条件累加**；当第 `maxTrackedCohorts+1` 个（默认第 129 个）未跟踪 cohort 出现时，立即置溢出计数并触发 `COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED`——shadow 阶段直接拒绝并隔离候选（回 idle、active 不变、quarantine 生效），canary 阶段立即回滚；拒绝/回滚结束时把 `totalBaselineDirect`/`totalLostDirectToNonDirect`/`overflowCohortObservations` 等最终计数写入审计日志与 `lastRolloutEndSummary`（绝不带 `totalLost=0` 静默进 canary）。

  5. **持久化状态恢复 `restoreFromDisk` 强制完整性门（R2 Track 1 R1-P1-1 修订）**：构造或手动调用 `restoreFromDisk` 读取持久化 JSON 后，**在修改 `this.activeComposition` / `this.activeCompositionHash` / `this.lastVerifiedStableAnchor` 指针之前**先对候选恢复目标做 `_verifyTargetForRestore` 校验：① 若目标为**内置 seed**（`compositionHash` 等于构造传入 `seedCompositionHash` 且 `packRecords` 规范化哈希记录完全等于构造 `seedComposition.packRecords`），物化进运行态的对象**一律取自构造器深拷贝 `seedComposition` 本身**（绝不复制磁盘上附带多余字段的 `active` 对象）；② 若目标为**非内置 seed**（如非 seed `active` 或非 seed `lastVerifiedStableAnchor`），必须先调用 `_safeCallHook` 同时执行 `verifyRollbackTargetIntegrity` 与 `verifyActivationCredential`（两个 hook 均会被实际调用），且两者**严格 `valid === true`**（hook 返回 `false`/`{}`、抛异常、或未注入默认 fail-closed hook 一律判无效）；非崩溃 `idle` 状态还要求 `raw.activeCompositionHash === raw.activeComposition.compositionHash` 字段自洽。任一校验失败立即 **fail-closed 回退到构造器内置 seed**（`active=seed`、`lastVerifiedStableAnchor=seed`、`state='idle'`、`rollout=null`），审计 `restore_from_disk_integrity_verification_failed` 且**绝不调用 `_persist()` 覆盖磁盘原文件**（`persistedFileOverwritten:false`）；全部校验通过才写入指针、崩溃中途（`shadow/canary/rolling_back`）回到已验证 `lastVerifiedStableAnchor` 并落盘。

### 8.3 Shadow、Canary 阶梯与回滚触发器精确参数
- **Shadow**：`minEligibleDecisions = 2000`、`minValuePresentDecisions = 500`、`maxWallMsBeforeExpire = 86400000` ms（24h）、`maxShadowCpuMsPerDecision = 3`、`shadowQueueCapacity = 64`、`pairedSameInput = true`。样本达到要求且无立即失败即进入 canary；超过 `maxWallMsBeforeExpire` 仍未达样本量则**超时放弃**（`abandoned_timeout`，active 不变，写入冷却）。
- **Canary 阶梯**（依次执行，当前阶梯同时满足 `eligibleCount >= minEligibleDecisions` 与 `dwell >= minDwellMs` 且无任何回滚触发器才升入下一阶梯）：

| 阶梯 `permille` | `minEligibleDecisions` | `minDwellMs` | `maxDwellMs` |
|---|---|---|---|
| 10 | 1000 | 600000 | 21600000 |
| 100 | 5000 | 1800000 | 21600000 |
| 500 | 10000 | 3600000 | 21600000 |

- **立即回滚/隔离触发器（canary 中立即回滚；shadow 中立即隔离候选且不动 active）**：
  - `anyUpwardOutcomeLatticeMoveImmediate = true`：只要出现 **1 例** `baselineOutcome !== 'direct'` 且 `candidateOutcome === 'direct'`（向更高权限格移动、获得新 `direct` 授权），立即回滚（trigger `UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE`）；
  - `anyCanonicalInvariantBreachImmediate = true`：任何 canonical 不变量违背立即回滚；
  - `anyCohort` 误伤超过 §8.2 阈值、配对 direct 下降超过绝对/相对阈值、累计 drift/步数超过 seed 预算；
  - 时延中位数相对增长超过 `maxLatencyMedianRelIncreasePermille = 200` 且绝对增长超过 `maxLatencyMedianAbsIncreaseMicros = 2000` µs 连续 `consecutiveWindowsRequiredForPerfBreach = 2` 个窗口；
  - 内存 ArrayBuffer 总量超过 `maxLexiconArrayBufferBytesTotal = 33554432`（32 MiB）；
  - 总 canary 墙钟超过 `totalCanaryMaxWallMs = 86400000` 或单步超过 `maxDwellMs` 样本仍不足。
  - 回滚后 active 分类器指针恢复到验证锚点（或 seed），**不触碰任何已写入存储的记忆实体**。

### 8.4 熔断、持久化、冷却与隔离
- **熔断器**：滚动窗口 `rollingWindowMs = 86400000` ms（24h）内回滚次数达到 `openAfterRollbacksInWindow = 3`（3 次）即进入 `circuit_open`，初始开启时长 `initialOpenMs = 86400000` ms（24h），按 `backoffMultiplier = 2` 指数退避（连续第 n 次开断时长 `min(maxOpenMs, initialOpenMs × 2^(n-1))`，`maxOpenMs = 604800000` 即 7 天）。到期转 `half_open`，半开只允许 `halfOpenMaxProbes = 1`（1 个）探测候选；半开探测再失败则重新进入 `circuit_open` 且退避计数 +1（实测 24h → 48h）。健康持续 `healthyPeriodToResetMs = 604800000` ms（7 天）且无新回滚时重置退避计数。
- **持久化与重启恢复**：状态以原子写（临时文件 + rename，文件权限 `0600`）持久化到本地 rollout 状态 JSON。重启恢复字段含 `lastVerifiedStableAnchor`、`activeComposition`、`activeCompositionHash`、`rollbackHistoryEpochMs`、`consecutiveBackoffs`、`circuitOpenUntilEpochMs`、冷却/隔离映射。若重启时持久化 `state` 为 `shadow`/`canary`/`rolling_back`（即 rollout 中途崩溃/掉电），恢复逻辑**fail-closed**：立即把 active 恢复为 `lastVerifiedStableAnchor`、清掉半应用 rollout 上下文回到 `idle`，绝不恢复未完成的候选指针。若 `state` 为 `circuit_open` 则保持开断直到 `circuitOpenUntilEpochMs`。
- **冷却与隔离**：提案被拒或样本不足超时放弃 → `cooldownUntilByFingerprint[fingerprint] = now + rejectedDeltaCooldownMs`（`rejectedDeltaCooldownMs = 86400000` ms，24h）；发生回滚或 shadow 安全隔离 → `quarantineUntilByFingerprint[fingerprint] = now + rolledBackDeltaQuarantineMs`（`rolledBackDeltaQuarantineMs = 604800000` ms，7 天，隔离强度高于冷却）。冷却/隔离期内相同 `fingerprint` 的提案一律拒绝启动（分别报 `DELTA_IN_COOLDOWN` / `DELTA_IN_QUARANTINE`），过期后自动解除；隔离指纹数硬上限 `maxQuarantineFingerprints = 8192`。

### 8.5 回滚对存储与 T5
- 状态机代码 `rollout-state-machine` 仅 import `node:fs`（写自身 `state.json`）与 `node:path`，**不 import 任何 `atomic-json`、memory store、outbox、graph、ledger 或 entity 写模块**。T5 保证回滚只改运行时 active 词表组合视图/指针与 rollout 审计状态，对持久化记忆实体/graph/outbox/ledger 的**字节内容、mtime 与文件大小零改写**。G0-G 实测在全部晋升与 8 组故障注入前后存储见证 JSON 文件的 `sha256`、`mtimeMs`、`size` 三者完全不变。

### 8.6 P1-4 机器完整性凭据与威胁模型（诚实边界）
- **字段与取值**：`humanApprovalRequired = false`、`externalSigningServiceRequired = false`、`machineIntegrityCredentialRequired = true`；`alg` 常量 `'HMAC-SHA256-LOCAL-0600-V1'`（schema `machineIntegrityCredential` 中 `const`）。凭据字段 `{ alg, keyId, hmacSha256Hex, boundTupleHash, issuedAtEpochMs }`（`keyId` 匹配 `^[0-9a-f]{16,64}$`）。
- **Key 生成与文件权限**：本机首次运行时通过 `crypto.randomBytes(32)` 生成 32 字节密钥，写入本机私有状态目录（目录 `0700`）下的 `<keyId>.key` 文件，权限必须 `0600`（加载时 `(stat.mode & 0o777) === 0o600` 强校验，非 0600 立即抛 `INTEGRITY_KEY_MODE_NOT_0600` 拒绝）；`stat.uid` 必须等于当前进程 `process.getuid()`（防他人放置 key）；`keyId = sha256(keyBytes).hex.slice(0, 32)`（纯 32 位 hex）。
- **绑定七元组**：`boundTupleHash = sha256('evidence-machine-integrity-bound-tuple-v1\n' + canonicalStrict({ packHash, parentHash, parserSemanticsHash, budgetPolicyHash, rolloutPolicyHash, validatorCodeVersion, proofResultHash }))`；HMAC 计算：`HMAC-SHA256(key, 'evidence-machine-integrity-hmac-v1\n' + boundTupleHash)` 的 hex，使用 `crypto.timingSafeEqual` 恒定时间比较。七元组覆盖：pack/composition 哈希、父组合哈希、`parserSemanticsHash`、`budgetPolicyHash`、`rolloutPolicyHash`、验证代码版本 `validatorCodeVersion` 与结构证明结果哈希 `proofResultHash`。
- **HMAC + 强制 Ajv + 强制结构证明重跑三重绑定（G0 R1 fail-closed 修订）**：`verifyMachineIntegrityCredential` 中 (a) **Ajv schema 校验强制不可省略**：模块内置从 `G0-B` schema 编译的 `machineIntegrityCredential` Ajv 验证器始终执行（`checks.schemaValid` 恒为布尔），若调用方另传 `options.ajvCredentialValidate` 则二者 **AND** 关系——传 `() => true` 桩函数也不能绕过（错误 `keyId` pattern、多余属性均实测 `SCHEMA_INVALID` 拒绝）；(b) **`options.recomputeProofHash` 为必填函数**：省略或非函数立即置 `checks.structuralProofRerunMatch = false` 并记失败码 `MISSING_STRUCTURAL_PROOF_RERUN` 使 `valid=false`，绝不允许缺 hook 时 `valid=true`。双保险执行域：非内置 active pack 激活前及每次加载时，既要 HMAC 验证通过，也要**在本地对候选实际 pack 字节重新运行确定性结构证明**并核对重算出的 `proofResultHash` 与绑定值一致（攻击者即使复制了 A 包的有效 HMAC 凭据给篡改包 B，proof 重跑也会不符）。回滚恢复目标在写入 active 指针前同样经过非空完整性验证钩子强制校验。
- **哈希链不是来源认证**：`contentHash` 链、`activeCompositionHash` 链和审计 `recordHash` 链只提供**审计一致性与防意外损坏**能力；任何人都能为重算后的假包重算 sha256 链。来源与完整性认定依赖本机 HMAC 凭据 + 结构证明重跑 + 准入规则。
- **本地 OS 威胁边界（不夸大）**：如果攻击者已经获得本机同一 OS 用户身份（或 root）的完全控制权，他可以读取 `0600` key 文件、修改验证器代码或同时重写 pack 与凭据——因此本凭据**不是**硬件/TPM 远程证明，**不写“绝对防篡改”**。它防的是：模型或不受信外部进程在没有读取受保护 key 的情况下产出/覆盖 pack 后激活、跨包复制凭据、局部篡改绑定的某个哈希/策略/代码版本字段、权限位配置错误、结构证明过期复用。

### 8.7 Gray `expiresAtEpochMs` 相对 TTL 规则（P1-7）
- `registry.activeGray` 每个元素显式包含 `createdAtEpochMs` 与 `expiresAtEpochMs`。生成与加载契约：`createdAtEpochMs` 必须等于该 gray pack `provenance.builtAtEpochMs`（相对创建时间），`expiresAtEpochMs = createdAtEpochMs + effectiveTtlMs`（其中 `effectiveTtlMs = min(policy.defaultTtlMs, policy.maxTtlMs)`，默认 `defaultTtlMs = 1209600000` ms = 14 天）。
- 本 G0 落盘的 `registry.full-example.json` 实测 `activeGray` 两元素（`zh` 与 `fr`）的 `expiresAtEpochMs - createdAtEpochMs` 均为 `1209600000` ms（恰等于 `defaultTtlMs`），且 `createdAtEpochMs` 为生成时的真实当前时间、`expiresAtEpochMs` 在未来（未过期，绝不使用 2023 或 2025 过期死日期）。
- **Loader TTL 过滤与 GC 规则（G0 已提供参考实现并实测；正式 U2 集成同时列入 G-U2-1/G-U2-4 判据；R2 补齐空语言白名单与 `nowEpochMs` 守卫）**：`pack-validator.mjs` 导出纯控制面参考函数 `selectActiveGrayForLoad(registry, packsOrResolveFn, nowEpochMs)`（不进热路径），每次读取 `activeGray` 时以传入时钟 `nowEpochMs` 判定：① **先校验 `nowEpochMs` 必须为有限数值**（`typeof nowEpochMs === 'number' && Number.isFinite(nowEpochMs)`——字符串时间戳、`NaN`、`Infinity`、`null`/`undefined` 一律判无效时钟，不做隐式字符串转数值）且 `g.expiresAtEpochMs` 为有限数值满足 `nowEpochMs < g.expiresAtEpochMs`（`nowEpochMs >= expiresAtEpochMs` 含相等、`expiresAtEpochMs <= createdAtEpochMs` 或时钟非法立即以 `GRAY_TTL_EXPIRED_OR_INVALID` 剔除并列入 `evicted` GC 回收清单，绝不复活）；② **无条件核对 `g.lang` 在 `registry.grayObservationLanguages` 集合内**（`!grayLangs.has(g.lang)` 即剔除为 `GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES`，**没有 `grayLangs.size > 0` 短路**——因此当 `grayObservationLanguages: []`（schema 允许的空数组）时语义为“当前没有任何语言允许灰度观察”，全部 `activeGray` 一律剔除入 GC）；③ 核对 pack 存在且 `pack.contentHash` 与重算 `computePackContentHash` 均匹配记录（不符报 `GRAY_CONTENT_HASH_MISMATCH` 剔除）、`pack.provenance.builtAtEpochMs === createdAtEpochMs`（不符报 `GRAY_BUILT_AT_MISMATCH` 剔除）。G0-B 与回归套件已实测边界 `now = expiresAt - 1` 保留、`now = expiresAt` 剔除入 GC、`contentHash`/`builtAt` 篡改剔除、`grayObservationLanguages:[]` 全剔除且 registry 仍过 Ajv、字符串/`NaN`/`Infinity`/`null` `nowEpochMs` 全剔除；cross-consistency 对未过期检查用 `expiresAtEpochMs > int(time.time()*1000)` 实时阈值。**正式 U2 loader** 必须把该过滤与 GC 清单接入实际 gray 索引生命周期与 LRU 释放。

## §9 词表与索引内存硬预算、紧凑索引、LRU/GC 与 64MB 门（G0-F）

### 9.1 单层 pack 预算与全局驻留预算（服从关系）
- `maxCanonicalPacksRegistered = 32`，`maxGrayPacksRegistered = 224`（注册表上限）。每个 pack 的 `pack.budget` 必须不超过 `budget-policy.json` 对应 tier 的全局限额（pack 预算只能小于等于全局政策限额，属于从属预算）：

| 限额键 | canonicalPackLimits | grayPackLimits |
|---|---|---|
| `maxEntries` | 4,096 | 20,000 |
| `maxTotalSurfaces` | 16,384 | 40,000 |
| `maxCanonicalBytes` | 1,048,576 | 2,097,152 |
| `maxCompiledIndexBytes` | 4,194,304 | 4,194,304 |
| `maxSurfaceCodePoints` | 32 | 32 |
| `maxCjkSegmentationCodePoints` | 4 | 1 |
| `maxTemplateNodes` | 256 | 64 |
| `maxPatternLength` | 64 | 64 |
| `maxTrieNodes` | 131,072 | 131,072 |

- **全局驻留预算（`globalIndexBudget`）**：`maxCanonicalActiveCompiledBytes = 8,388,608`（8 MiB）、`maxCanonicalStandbyCompiledBytes = 8,388,608`（8 MiB）、`maxGrayResidentCompiledBytes = 12,582,912`（12 MiB）、`maxStringArenaBytes = 4,194,304`（4 MiB）、`lruEvictionBatchBytes = 1,048,576`（1 MiB）。
- 四项驻留上限之和 = **33,554,432 字节 = 32 MiB**，恰好等于 `rollout-policy.json` `autoRollbackTriggers.maxLexiconArrayBufferBytesTotal = 33554432`（32 MiB）。若把全部已注册 pack 的 `maxCompiledIndexBytes` 简单相加（32×4 MiB + 224×4 MiB = **1 GiB**）会严重超预算——因此合同强制：注册数上限不等于同时驻留数上限，非 active 的 pack 必须走 standby 槽或磁盘按需换入，受全局驻留 cap 与 LRU 驱逐约束。

### 9.2 Hash-Arena ≤32 Probe 保证
- 开放寻址 + 线性探测的字符串哈希表（`HashArena`）：桶容量为 2 的幂，负载因子硬上限 **0.7**（超过抛 `HASH_ARENA_LOAD_FACTOR_CAP_EXCEEDED`）；每个槽存 `Uint32Array` 字符串 ID（`0` 为空）与 `Uint32Array` 32 位哈希（两个 typed array 字节数精确 `8 × capacity`）。
- **硬探针上限 `MAX_PROBES = 32`**：`insert` 与只读 `get` 的循环条件结构上写死为 `for (let probe = 0; probe < MAX_PROBES; probe++)`（无 `while (true)` 无界循环）。插入在第 32 次探测后仍无空槽时立即抛 `HashArenaOverflowError`（code `HASH_ARENA_PROBE_OVERFLOW`）拒绝整个 pack 准入；只读 `get` 最多执行 32 次迭代后按未命中 fail-closed 返回，**运行时查询最坏情况严格 ≤32 次探测 = O(32) = O(1) 有界**。哈希函数采用 FNV-1a 混合 murmur3 avalanche 的确定性 32 位无状态散列（无跨请求随机化 seed 状态）。
- 字符串驻留受 `stringArenaByteBudget`（4 MiB，UTF-8 字节 + 8B 头）硬约束，超出抛 `STRING_ARENA_BUDGET_EXCEEDED` fail-closed。G0-F 实测：24,000 键插入/查询全部命中、零假阳性，最大插入探测 **14**、最大查询探测 **16**；构造 40 个同桶碰撞键时恰好前 32 个成功、第 33 次以 `HASH_ARENA_PROBE_OVERFLOW` 被拒且实测最大探测恰为 32。

### 9.3 ByteAccountant、LRU 批量驱逐、GC 与 gunzip 防爆
- `ByteAccountant` 按 `activeCompiled`、`standbyCompiled`、`grayCompiled`、`stringArena` 四类记账并保留独立 LRU 表；超预算时**优先驱逐 `grayCompiled`，其次 `standbyCompiled`**，从不驱逐 `activeCompiled`（当前生效组合）与 `stringArena`。每轮驱逐以 `lruEvictionBatchBytes`（1 MiB）为批量目标（凑足 ≥1 MiB 或已回到上限内即停），最近使用项（`touch` 移到 MRU 尾）最后被淘汰。
- 非驱逐层（`activeCompiled`/`stringArena`）在分配前 `preflightNonEvictable` 检查，单项超过该层限额或分配后将突破 32 MiB 总上限时抛错 fail-closed（不分配、不破坏现有 active）。显式 `runBoundedGcCycle` 只对标记 `markedForGc` 的 standby 条目释放字节并回收引用，未标记对象不受影响。
- **Gunzip 流式防爆**：proposal store 解压必须走流式解压（`createGunzip`），`chunkSize` 受 `gunzipChunkHighWaterMarkBytes = 16,384`（16 KiB）约束，累计解压字节一旦超过 `maxUncompressedSegmentBytes`（1 MiB）立即 `destroy()` 并抛 `GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED`，绝不先 `gunzipSync` 全量解压到内存再检查大小。G0-F 实测：256 MiB 全零数据压缩成 260,934 字节的炸弹，在 7ms 内于 1 MiB 处中止，进程 RSS 增量仅 **0.81 MiB**；合法 512 KiB 段往返字节完全一致。

### 9.4 64MB old-space / 堆平台期硬门
- Jest `evidence-perf.test.ts` 的 `keeps heap plateau in a low-heap child process` 测试在 `--max-old-space-size=64` 子进程内运行真实 `evidence.ts` 与 `lexicon/` 模块，要求：`status === 0`、多轮 GC 后 `after2 < 48 MiB`、`Math.abs(after2 - after1) < 8 MiB`、超大输入/超大 chunk/超长 value fail-closed 结果符合合同、不得出现缓存/跨请求状态导致的堆持续增长。
- 为把 seed packs 嵌入预演运行时而不撑爆 TS AST 编译器，G0 沙箱将 seed packs 序列化为 JSON 字符串字面量后 `JSON.parse`（AST 只有一个字符串节点，堆平台期远低于 48 MiB）；正式 U1 采用只读编译视图数据模块并同样通过该 64MB 子进程测试。G0 未修改 Jest（169/175 中 perf 6/6）、G0-H 预览 Jest（175/175 中 perf 6/6）与 N1 命名预览 Jest（175/175 中 perf 6/6）**三次全部实测通过该 64MB 堆平台期测试**。

## §10 开源 pack 流程、O-6 DCO/MIT CI 机器规则与 P2 许可证诚实条款

### 10.1 外部 GitHub PR（社区开源 pack）CI 机器规则
- 外部贡献者通过 GitHub PR 提交开源 pack 时，**由 CI 机器自动检查，不依赖人工签字或人工审批**：
  1. **MIT 字段检查**：`pack.provenance.license === 'MIT'`，且每个 entry 的 `provenance.license === 'MIT'`（开源 pack 内不得混入 `not-applicable-local-derived`）；
  2. **DCO `Signed-off-by` 字符串检查**：CI 读取 PR 的 git commit message 列表，机器匹配 DCO trailer 行（参考实现正则：`/^Signed-off-by:\s+\S[^\r\n]*\s*<[^>\r\n]+@[^>\r\n]+>\s*$/m`）；所有纳入提交的 commit 必须含合规 `Signed-off-by:` 字符串（任一缺失即 `CI_DCO_SIGNED_OFF_BY_STRING_MISSING` 拒绝）。参考实现 `computeDcoSignoffPresentInCommits` 精确实现为 **`Array.isArray(commitMessages) && commitMessages.length > 0 && commitMessages.every((m) => typeof m === 'string' && DCO_SIGNOFF_LINE_RE.test(m))`**（非空数组 `.every` 全签，而非 `.some` 任一签；空列表、混合签名/未签名、含小写或不规范 trailer 均判 `false`）；
  3. **可选 `dcoSignoffPresent` 字段一致性**：`provenance.dcoSignoffPresent` 是可选字段（`MUST NOT` 作为必填字段）。若作者写了该字段，其含义统一定义为**“全部 commit 均含合规 `Signed-off-by:` trailer”的作者声明**，其布尔值必须与 CI 的全量 `.every` 检测结果 `ciDcoPresent` 一致（不一致即拒）。更关键的是：CI 全量检查独立先行——只要 `ciDcoPresent === false`（有漏签 commit），即使 `dcoSignoffPresent` **省略、写 `true` 或写 `false`** 也都一律因 `CI_DCO_SIGNED_OFF_BY_STRING_MISSING` 拒绝（G0-B 对 2 commit 漏 1 签、3 commit 中间漏签、混合不规范 trailer、空列表在三种字段状态下共 15 个组合全部实测拒绝，全签 3 commit 正例通过）。
- 本 G0 严格不访问 GitHub；`validateExternalPackReleasePolicy` 用同一纯函数在本地样例 commit message 与 pack provenance 上测试（MIT+DCO 通过、MIT 缺 DCO 拒绝、外部非 MIT 拒绝等用例均在 G0-B 报告通过）。真实 GitHub Actions job 接入属于 U2 正式 CI 门（§16 诚实边界）。

### 10.2 本地自学习 / 本地导入 pack（不要求 DCO）
- 本地 daemon 自学习产生的 pack、用户在本地自行导入的 pack：**不要求 DCO**（`dcoSignoffPresent` 可缺省、可为 `true` 或 `false` 布尔，只要类型合法即不因缺 DCO 拒绝）。
- 非内置本地 pack 激活的凭据要求走 §8.6 `machineIntegrityCredentialRequired = true`（本机 0600 HMAC + 结构证明重跑）与 §6 方向门，而不是 DCO。官方内置 seed packs 编译进受保护发行物，走发行包 sha/签名（若有发行签名）与代码内 pin 锚点，不在运行时依赖本机自签 key 才认识 seed。

### 10.3 P2 许可证与来源分类（不得冒称 MIT）
- 字段层级区分：**条目级** `provenance` 含 `originClass`（schema `enum`：`['built-in-open-source', 'local-user-derived', 'community-external']`）与 `dcoSignoffPresent`（可选）；**Pack 级** `provenance` 字段为 `origin, sourceRef, builtAtEpochMs, parentContentHash, proposalHash, license` 与可选 `licenseExpression`（pack 级无 `originClass` 键，由 schema `additionalProperties:false` 保证）。
| 场景 | 条目 `originClass`（pack 级看 `origin`） | `license` | `origin` | 附加要求 |
|---|---|---|---|---|
| 官方 seed（v3.5 证据词表迁移） | `built-in-open-source` | `'MIT'` | 条目 `'imported-evidence-v3.5'`、pack `'migrated-evidence-v3.5'` | 已有开放源码 MIT 来源，正常标 MIT；`sourceRef` 记录源 commit `5f55d1d3…` |
| 社区 GitHub PR 开源 pack | `'community-external'` | `'MIT'` | `'community-external'` | 通过 10.1 CI DCO/MIT 机器门；条目 `dcoSignoffPresent` 可选但须与 CI 一致 |
| 本地用户私有文本衍生的自学习/自动归纳 pack | 条目 `originClass` = `'local-user-derived'` | **`'not-applicable-local-derived'`**（条目级与 **pack 级 `provenance.license`** 均严禁写 `'MIT'`） | **pack 级 `origin`**：`'gray-self-learning'` 或 `'auto-learning-canonical'`；条目 `origin`：`'model-observation'` / `'auto-refactor'` / `'gray-auto'` | 不要求 DCO；必须过 P1-6 全部隐私门与预算门 |
| 外部声明许可证导入 | schema `originClass` 三枚举之一（按来源与本地衍生规则一致选择） | `'external-declared'`（若 originClass 为 local-user-derived 则按前一行强规则用 `not-applicable-local-derived`） | 按来源 | 可选 `licenseExpression`（如 SPDX 字符串）记录具体许可表达式与来源声明，不自动当作 MIT |

> Schema 单一来源声明：`originClass`、`origin`、`license` 的精确枚举列表以 `G0-B/unified-lexicon-v4.schema.json` 为最终机器权威；`pack-validator` 与 `validateExternalPackReleasePolicy` 同时强制：`originClass === 'local-user-derived'` ⇒ `license === 'not-applicable-local-derived'`；`origin` 为 v3.5 迁移来源 ⇒ `license === 'MIT'`；本地衍生若标 `MIT` 一律拒绝。**pack 级与条目级一致性双层强制（Track 2 P1-6 修订）**：`validatePackSet`（含无 Ajv 路径）与 `validateExternalPackReleasePolicy`（本地分支）同时检查：① `pack.provenance.origin ∈ { 'gray-self-learning', 'auto-learning-canonical' }` ⇒ `pack.provenance.license` 必须为 `'not-applicable-local-derived'`；② 若 pack 内全部条目 `originClass === 'local-user-derived'`（`entries.length > 0`），即使 `origin` 写了其他枚举值，pack 级 `license` 也禁止标 `MIT`（须为 `not-applicable-local-derived`）；③ 外部 GitHub PR 分支拒绝本地衍生来源的 pack；④ 条目级 `local-user-derived` 禁 MIT 在策略函数中同样执行；⑤ `pack.provenance` 不得含 `originClass` 键（schema `additionalProperties:false` + validator 纯 JS 检查）。G0-B 测试 helper `mkLicPack` 已修复为**绝不往 pack 级 `provenance` 写 `originClass`**，参数区分 `packLicense`/`packOrigin` 与 `entryLicense`/`entryOriginClass` 且构造后**先自检 `ajvPack(pack)===true`** 再进入测试——因此本地 `origin` + pack 级 `license='MIT'` 的反例是在 **Ajv 通过（`true`）但 `validatePackSet`（有/无 Ajv）与 `validateExternalPackReleasePolicy` 全部拒绝** 下验证策略层本身的拒绝能力，不再依赖非法字段侥幸触发。

## §11 保护文件、Pin 迁移、Supersede 与布局冻结（G0-H）

### 11.1 零改动保护文件（sha256 均从本地 git 对象 `5f55d1d3` 实算）

| 文件路径 | sha256 @ `5f55d1d3` | 字节数 | U1 策略 | N1 策略 |
|---|---|---|---|---|
| `packages/memory-runtime/src/sidecar/role-policy.ts` | `1b1e3007d30e18a0d29a4ff29f24e07a652e3219f2bccc7e005ed45f51b9cc63` | 20,076 | `byte-identical-zero-diff` | identifier-only-rename-in-N1 (its evidence imports & own B1 role-evidence types renamed per naming-mapping-table; runtime behavior & serialized output byte-identical) |
| `packages/memory-runtime/src/sidecar/trust-score.ts` | `c6ba06afefff5e4f3c9dfda2d6c7b91051525de1552756637c4143e143e1bb22` | 5,471 | `byte-identical-zero-diff` | byte-identical-KEEP (trustPolicyVersion b1-trust-v1 persisted/HMAC contract) |
| `packages/memory-runtime/src/sidecar/normalization.ts` | `301d2beaf52aa498f6e476ec691190d4db492b49ba068ae92d62300dbbd3c3d0` | 10,718 | `byte-identical-zero-diff` | byte-identical-KEEP (Chief explicit normalization exclusion; local import alias only) |
| `packages/memory-runtime/src/sidecar/model-tuple.ts` | `1fea0a3c899e4dc78181336c5f42c0700c4e01ea17d01d242f1d100619b3f767` | 5,847 | `byte-identical-zero-diff` | byte-identical-KEEP |
| `packages/memory-runtime/src/sidecar/b1-release-gate.ts` | `1210a241b8a05f771f63eaebe23ba53e4368fa185f1dfb86c6f01e79bc4e26ba` | 4,940 | `byte-identical-zero-diff` | byte-identical-KEEP (existing legacy gate filename & bytes) |
| `packages/memory-runtime/src/sidecar/supersede-policy.ts` | `ec324fab93bd5882d23dbc4f7d2b9bb5ecd5dea51324a5238da54a73cf0e11e6` | 2,085 | `byte-identical-zero-diff` | byte-identical-KEEP |
| `packages/memory-runtime/src/sidecar/provenance-attestation.ts` | `3c6310eb456484e4ff481d21ca25bf5fffea59e14ed9a2cba0ca28679296a025` | 15,532 | `byte-identical-zero-diff` | byte-identical-KEEP |
| `packages/memory-runtime/src/sidecar/atomic-json.ts` | `087ba0b8c76332eb236a9bffa473a7187574e2c721950a8a3ed5bd4a75658764` | 2,269 | `byte-identical-zero-diff` | byte-identical-KEEP |
| `tests/mcp/memory-capability-ab.test.mjs` | `44d9e9c0a6e06b9a86f6cdb1100a1c4dc1dad653c5c9e2bd5ab284ec7edeb18a` | 141,211 | `byte-identical-zero-diff` | byte-identical-KEEP (AB wire/test contract protected) |
| `tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs` | `4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9` | 57,369 | `byte-identical-zero-diff` | byte-identical-KEEP (v3.5 frozen integration pin 45451412…) |

补充说明：
- 上述 10 个文件中，`role-policy.ts` 在 **U1** 必须字节零改动（`role-policy.ts` 在 U1 沙箱实测与 `5f55d1d3` 字节完全一致）；到 **N1** 时它从 `./evidence.js` 导入的类型/常量名必须同步改为新通用名（且其自身 `B1CandidateKind`/`evaluateB1Candidate` 等 role-evidence 导出也按 §12 映射改为通用名），属纯编译期标识符重命名，运行时输出与写入存储的字段值 0 变化。G0 的 N1 沙箱已在改动后文件上跑出 Jest **175/175**（含 `role-policy` 相关全部角色/权限测试），并在 `G0-H/pin-migration-ledger.json` 记录了沙箱 `sha256InU1Preview`（before）与 `sha256InN1Preview`（after）真实哈希对。
- 其余 9 个保护文件在 **U1 与 N1 均字节零改动**（包括 `normalization.ts`、`trust-score.ts`、AB 测试 `tests/mcp/memory-capability-ab.test.mjs` 与 `b1-pr2-integration.test.mjs`）。
- 另加显式保护边界：`tests/fixtures/**` fixtures 文件名与字节一律不改（Q11 pin 的 `b1-r10-normalization-vectors.json` sha 不变）；`evidence.ts`（facade 文件内容在 U1 不改导出名单——U1 沙箱 `evidence.ts` 字节也与 `5f55d1d3` 完全一致！N1 时 `evidence.ts` 作为 evidence 域 facade 将其导出符号改名为通用名并同步所有测试导入，同样保证行为 `.length` 与运行时语义不变）。
### 11.2 Pin Migration Ledger（源码文本 pin → pack 语义 pin）
G0 实跑了**测试文件与保护文件零改动**的候选 Jest（证据：`G0-E/jest-unmodified-sandbox-run-summary.json` 与 `G0-E/unmodified-tests-integrity-proof.json`）：
- 总结果（最终代码沙箱实跑，`G0-E/jest-unmodified-sandbox-run-summary.json`）：**175 个测试通过 169 个，失败 6 个（exitCode=1）**；分套件：`evidence-static-gate` 1/4、`b1-recall-projection` 9/9、`evidence-datasheet` 3/3、`b1-attestation` 3/3、`evidence-perf` 6/6、`b1-evidence-role` 45/47、`evidence-properties` 102/103。
- **上述 6 个失败全部是纯源码文本/静态布局 pin**，行为断言失败数为 **0**（测试文件与保护文件字节零改动证明见 `G0-E/unmodified-tests-integrity-proof.json` `allIdentical=true`）：
  1. `properties` Q4：`decision.ts` 源文件 sha256 pin `91574773…` 与 `B1_BLOCKER_PRIORITY` 字面正则（Q4 后续行为断言在预览中已全过）；
  2. `static-gate` test 1：`grammar.ts` `const raw = {...} as const;` 源码字面正则；
  3. `static-gate` test 2：8 文件硬编码 `allowedImports` 不含 `./lexicon/engine-singleton.js` 等适配器导入；
  4. `static-gate` test 4：测试内 `SOURCES` 字典只收 8 个文件导致自定义 `customRequire` 读 `./lexicon/engine-singleton.ts` 得 `undefined`；
  5. `role` `bounds directness scope...`：`grammar.ts` `B1_EVIDENCE_GRAMMAR_V1 = (() => {...})()` 源码 IIFE 正则匹配为空字符串；
  6. `role` `keeps one budgeted grammar...`：`const raw = {...}` 源码字面正则为 `undefined`。
- **未改即通过的原本强 pin**：`role` `keeps §0..§8 one-way layout`（含 `decideBody` 调用拓扑字符串检查与 `matchB1PositiveRules(` 计数=2）**原样通过**；`role` `de-permit mutation`（真实替换 `decision.ts` 源码中 `const positive = matchB1PositiveRules(safeText, value, profile);` 为 `null` 后重新编译全图，所有正向/指令/filler 变非 direct）**原样通过**；`properties` 的 **Proxy 字段读取精确门**（`fieldGets = 9*n-2`，精确数组 `[999, 4498, 1999, 8998, 3999, 17998, 7999, 35998, 15999, 71998]`）、`Q6`（`classifyB1Directness.length===3` 与正则计数）、`Q11`（`normalization.ts` 与 fixture sha）、`M09` 源码检查全部**原样通过**。其中 Proxy 读取门通过得益于 `buildB1TokenMeta` 对齐基线短路字段读取结构（非 `'symbol'`/`'punct'` 不做多余 `token.raw` 扫描），既减少无谓字符串扫描又保持精确字段读取次数。
- **G0-H v4-preview pin 迁移后结果**：仅迁移上述纯源码 pin 段（把 `decision.ts` sha/regex 改为 pack `policy.blockerPriority` 断言、把 `raw` 正则改为运行时冻结 `B1_EVIDENCE_GRAMMAR_V1.lists` 投影与哈希重算、按**逐文件精确 `allowedImports`**（8 个适配器/facade 文件各列其精确所需 import，`./lexicon/...` 只列声明过的 3 个 adapter 辅助模块且仅在真需要的文件列出，断言恢复为 `imports.filter(s => !allowedImports[file].includes(s))` 为空，**删除任何 `./` 万能前缀放行**）并**恢复基线 `wordAltRegex`/`badRegexes` AST 正则字面量扫描 `toEqual([])`**、同一测试内加注入负对照断言（facade 引 `model-tuple.js`、`types.ts` 引 `decision.js`/`lexicon/rules-core.js`、tokenizer 引 `/the|and/` 均断言被门函数捕获）并收紧对 `lexicon/` 热核心的纯度/no-IO/no-gray 字面审计、把 8 文件封闭 `SOURCES` loader 改为递归文件系统 loader 做同样的真实 de-permit 变异杀，并**新增** pack 篡改 `PACK_HASH_MISMATCH` 拒绝与非 seed O-1 `grammarVersion/grammarHash` 一致性断言），沙箱 Jest 实测 **175/175 PASS（exitCode=0）**。迁移规则逐条见 `G0-H/pin-migration-ledger.json`（含每行 `before`/`after` 文件 sha256）与 `G0-E/jest-g0h-preview-run-summary.json`。
- **G0-H 静态门非弱化机器证明（Track 2 P1-1 闭环）**：`tools/verify-static-gate-nonweakening.mjs` 对基线测试与迁移后 G0-H 测试做真实 Jest A/B 控制变异（实测报告 `G0-H/static-gate-nonweakening-report.json` `pass=True`）：干净对照基线与 G0-H 各 1 passed（exit 0）；变异 A（`evidence.ts` 末尾注入 `import * as __probeModelTuple from './model-tuple.js'`）在基线与 G0-H 迁移门中**均 KILLED**；变异 B（`evidence/tokenizer.ts` 末尾注入 `const __probeWordAltRegex = /the|and/`）在基线与 G0-H 迁移门中**均 KILLED**。`G0-H/verify-pin-ledger.mjs` 额外做 AST 非弱化检查（`allowedImports` 精确覆盖 8 文件纯字符串数组、无 `./` 万能放行代码、`wordAltRegex`/`badRegexes` 存在、`./model-tuple.js` 不在 facade 白名单）并核对上述 A/B 报告 sha 与当前测试文件一致。
- **N1 命名 + G0-H pin 迁移联合预览**：在 N1 通用导出/常量名、`evidence-auth-v1:` 前缀、`evidence-grammar-v4` 版本串全部落地后的沙箱中，测试同步按 AST 标识符/测试正则/针字符串更新为通用名，沙箱 Jest 同样实测 **175/175 PASS（exitCode=0）**（`G0-E/jest-n1-naming-preview-run-summary.json`）。

### 11.3 模块布局与计数冻结（FREEZE-LAYOUT）
- 冻结时点：在 U1、U2、U3、N1 全部完成之后才冻结最终模块清单 K 与各测试计数（当前 G0-H 提供的是 `frozen-module-manifest.template.json` 模板和 `frozen-module-manifest.preview.json` 预览实例，**不提前宣称最终布局已冻结**）。
- 预览实测计数：基线 `5f55d1d3` 下 `sidecar/` 共有 **86** 个 `.ts` 文件、根目录直属 **45** 个 `.ts` 文件。G0 预览沙箱在 `sidecar/evidence/lexicon/` 放置 **K = 13** 个运行时 `.ts` 模块，`sidecar/` 根目录新增 `.ts` 文件数 = **0**（0 新增），`sidecar/` 下 `.ts` 总数 = **99 = 86 + 13**，沙箱 `dist/sidecar` 下转译出的 `.js` 文件数同为 **99**。
- 计数公式族：源码模块计数公式 `86 + K` 与派生计数公式 `4 * (86 + K)`（历史参考点 `K = 17` 时给出 `86+17=103` 与 `4×103=412`，即 `103/412` 公式族来源；预览 `K = 13` 时给出 `99` 与 `396`）。正式冻结时由 `FREEZE-LAYOUT` 脚本从真实冻结树 `git ls-tree` 计算 K、所有 sidecar `.ts` 数与 `dist` `.js` 数，强制满足 `sidecarRootNewTsCount === 0` 与公式一致，连同每个 Jest 测试文件的 sha 与期望 passed 数写入正式 `frozen-module-manifest.json`。
- **PR-4/B1b 在 `FREEZE-LAYOUT` 之后的 in-place 模块约束（Chief 硬约束，写入 §1.1 第 9 步与 G0-J）**：由于 `PR-4` 排在布局/counts 冻结与 W2 rev8 重签之后，`EvidenceSegmenterPort` 接口声明与默认 adapter **必须原地修改已冻结的既有 `.ts` 模块**（如 facade `evidence.ts` 或 `tokenizer.ts`），PR-4 **新增 `.ts` 模块数必须为 0**，绝不新建任何 `.ts` 文件——否则会使已冻结 `K`、`86+K`、`4*(86+K)`、`distJsCount` 与 W2 rev8 重签计数全部失效（直接触发停止线）。同理 U2 控制面模块最终物理位置也只能在 `packages/memory-runtime/src/sidecar/evidence/lexicon/` 子树内 manifest 声明的路径（删除早期 preview 文案中 `vs declared package path` 的歧义余地），且 `sidecar/` 根新增 `.ts` 恒为 0。
- **W2 rev8 计数重签输入清单**（G0-H `frozen-module-manifest.preview.json` 内 `w2Rev8ResignInputs` 字段已列全）：最终冻结 commit sha 与 tree sha、排序模块路径列表及其 sha256、sidecar 根新增 `.ts` 数=0 证明与根名单哈希、`{K, 86+K, 4*(86+K), actualSidecarTsTotal, distJsCount}`、冻结树上各 Jest 测试文件 sha256 与重签后的预期测试计数、保护文件 sha 表、`contractV4Sha256`、`pinMigrationLedgerSha256` 与 `namingMappingTableSha256`。

### 11.4 Supersede 正式执行协议（当前未执行）
- 本 G0 阶段 `supersede-plan.json` 明确记录 **`executed: false`（`PLANNED_ONLY_NOT_EXECUTED_UNTIL_FORMAL_FREEZE`）**。冻结 v3.5 两个文件在本任务全程字节零改动（sha 始终 `2256bd72…` 与 `ec348bb7…`）。
- 正式冻结 v4 那一刻按以下 5 步执行（不可提前，不可跳步）：
  1. 两路独立只读评审均确认 P0=P1=0（或 P2 按既定格式闭环登记），Chief 签核 v4 合同 sha256/bytes 与 G0 证据台账；
  2. 冻结 v4 合同与正式 manifest（合同正文不内嵌自身 sha，正式 manifest 去掉 `.draft` 后缀并记录 `contractSha256`/`contractBytes`）；
  3. 在 **v4 manifest 的 `supersedes` 字段与项目发布正史/索引记录**中写入前序指针：`{ predecessorContractSha256: '2256bd72…', predecessorManifestSha256: 'ec348bb7…', successorContractSha256: '<v4 sha>', freezeCommitSha: '<commit>', effect: 'v4 supersedes v3.5 for Unified Lexicon / 0.4.0' }`；
  4. **v3.5 已冻结 markdown 与旧 manifest 文件字节保持原样不改**（supersede 关系由后继文件与正史清单登记，若回改 v3.5 正文会破坏其历史 sha `2256bd72…`；如需外部归档副本附加状态说明，仅可在外部索引而非冻结文件内添加）；
  5. 冻结后新测试/runner/文档只引用 v4 manifest 与通用命名；冻结哈希链交叉校验脚本同时核验 v3.5 文件 sha 未变且 v4 manifest `supersedes` 指向 `2256bd72…`。

## §12 显示层/新字段与 evidence 域通用命名清理完整条款（Chief 命名令）

### 12.1 未发布外部兼容审计结论（先审计、后改名）
我们在严格排除 `holdout|vault|sealed` 路径的安全源码集合（`packages/memory-runtime/src`、`packages/service/src`、`packages/fleet/src` 共 161 个 `.ts` 文件及 `packages/memory-runtime/tests/sidecar` 测试路径）与本地 git tag 引用上做了只读审计，结论如下：
1. **未发布证据链**：`evidence.ts`、`evidence/*.ts`（8 个文件）与 `role-policy.ts` 在 `v0.3.0, v0.3.2, v0.3.4, v0.3.5, v0.3.7, v0.3.8, v0.3.9` 所有发布 tag 以及 `main`（`a87a2874…`）上**均不存在**（`git cat-file -e` 全部 ABSENT）；`git tag --contains 5f55d1d3` 为 **0 个 tag**（`git describe --tags` = `v0.3.8-51-g5f55d1d3`，即 `5f55d1d3` 是 `v0.3.8` 之后 51 个提交的**未打 tag 未发布**链上提交）。`sidecar/index.ts` 的 `export * from './evidence.js'` 与 `'./role-policy.js'` 也是 `5f55d1d3` 新增的未发布导出行。`packages/service/src` 与 `packages/fleet/src` 中对 `./evidence.js` 的直接 import 数为 **0**。
2. **字段/常量值的外部范围审计**：在 161 个安全源码文件中：
   - `ruleId` 仅出现在 `sidecar/evidence/decision.ts`、`evidence/rules.ts`、`evidence/types.ts`（`role-policy.ts`、`evidence.ts`、持久化、`recall.ts`、`hmac-canonical.ts`、`provenance-attestation.ts`、`service/`、`fleet/` 命中数均为 **0**）；`'b1-auth-v1'` 字符串常量仅出现在 `types.ts:278`（`B1_EVIDENCE_RULE_PREFIX` 定义处）。
   - `grammarVersion` 仅出现在 `types.ts:261`（类型声明）与 `decision.ts:218`；`'b1-evidence-grammar-v4'` 仅出现在 `grammar.ts:40`；`grammarHash`/`B1_EVIDENCE_GRAMMAR` 的外部目录（`/evidence` 目录之外）引用数为 **0**。
   - 结论：`ruleId`（含前缀值）与 `grammarVersion` **从不写入**持久化 `B1EvidenceMeta`、provenance、outbox 或 HMAC 签名元组，也**不出现在** `service`/`fleet` wire 代码或任何 `v0.3.x` 发布产物中。故按 Chief 规则判定为**未发布的 0.4.0 新 API/字段字符串值**，**允许重命名且默认不保留旧别名**（无需迁移任何已存储的用户数据）。
3. **发现的持久化/HMAC/outbox 硬约束例外（必须 KEEP、不得改）**（逐条附文件:行号证据）：

| 字段名 / 字符串值 | 审计证据（`5f55d1d3` 文件:行号） | 结论 |
|---|---|---|
| `trustPolicyVersion` 字段名与值 `'b1-trust-v1'` | `trust-score.ts:7`（`B1_TRUST_POLICY_VERSION = 'b1-trust-v1'`）；`role-policy.ts:463` 与 `b1-ingest.ts:412,571` 写入 provenance/结果；`hmac-canonical.ts:256` 进入 HMAC canonical 签名元组 `get('trustPolicyVersion', 'b1-trust-v1')`；`recall.ts:1205,4363,4395` 从存储 recall/provenance 恢复并校验 `=== 'b1-trust-v1'` | **永久 KEEP** 字段名与字符串值（pack `compatibility.trustPolicyVersion` 作为对该外部策略标识的引用保留原值并在此显式映射） |
| `normalizationVersion` = `'nfkc-utf16-v1'`、`unicodeVersion` = `'15.1.0'` | `normalization.ts:15-16` 定义，`normalization.ts:62-63,188` 写入持久化 `B1EvidenceMeta`；Chief 明确 `normalization` 不得改 | **永久 KEEP** 字符串值与字段名；`normalization.ts` 文件字节不动（如需通用名由调用方本地 import alias 引用） |
| `item.meta.b1`、`item.meta.b1Extraction` 及 `b1Extraction.schemaVersion` 默认 `'b1'` | `outbox/types.ts:180`（`b1?:`）与 `:187`（`b1Extraction?:`）属 **outbox 类型契约**；`ingest.ts:375-376` 声明、`1649/1851` 写入 `meta`、`2096-2123/2185/3936-3951` 从持久化 `item.meta` 读回并恢复 outbox/重试上下文 | **永久 KEEP**（outbox + 持久化 meta 契约；不在 evidence 导出标识符改名范围内，绝不改这些对象键） |
| `sourceChunkId` 格式 `'c_' + sha256(...).slice(0,40)` 与正则值 `/^c_[0-9a-f]{40}$/u` | `evidence.ts:107-117` 生成、被持久化 `sourceChunkRefs`、`evidenceMeta`、fixtures 交叉引用 | **值与正则字节 KEEP**；仅函数/常量 TS 标识符 `computeB1SourceChunkId`→`computeEvidenceSourceChunkId`、`B1_SOURCE_CHUNK_ID_RE`→`EVIDENCE_SOURCE_CHUNK_ID_RE` 重命名（输出字符串字节 100% 不变） |
| 0.3.x wire/recall/legacy/provenance 字段名（`evidenceStatus, effectiveTrustScore, trustScore, trustPolicyVersion, evidenceVersion, evidence, extraction, provenanceOrigin, quoteHash, detailIds...`） | `recall.ts:4360-4367` 等构造 wire recall 返回 provenance 的字段名；冻结 v3.5 §7.1/I2 规定 detail/provenance/sync 格式不变 | **永久 KEEP** 所有序列化键名与枚举字符串值；N1 codemod **只改 AST Identifier 节点**，绝不改 `PropertyAssignment` 字符串键、`JSON` 键或 `StringLiteral` 值（唯二例外：`rulePrefix` 与 `grammarVersion` 常量初始化串） |
| fixtures 文件名与内容、`scripts/release/verify-memory-extraction-b1.mjs` 历史 runner 路径约定 | Q11 测试 pin fixture sha256；冻结 v3.5 §7.4 记录 W1 runner 文件名约定（本仓库 `5f55d1d3` 上该路径存在性已探测记录于 `naming-mapping-table.json`） | fixtures **永久 KEEP**；runner 路径名若在冻结 v3.5 manifest 中登记，保持其登记路径或同步在正史 manifest 登记映射，绝不静默改名留悬空引用 |

### 12.2 完整旧→新映射表规范与机器文件
- 机器权威完整映射表：`G0-A/naming-mapping-table.json`（文件 sha256 由 manifest/ledger 登记）及可读版 `G0-A/naming-mapping-table.md`；序列化专项审计在 `G0-A/serialization-and-wire-audit.json`。由 TypeScript AST 从 `5f55d1d3` 全部 evidence 域文件与 `role-policy.ts` 导出语句自动提取，无遗漏：
  - 共盘点 **215** 个去重导出符号：其中 **189 个**含 `B1`/`b1` 的标识符在 N1 重命名，**26 个**已通用符号保持原名；新名之间冲突数 = **0**（0 冲突，重命名映射为全局单射）。
  - 命名转换确定性规则（优先级从高到低）：显式常用名覆盖表（如 `classifyB1Evidence→classifyEvidence`、`classifyB1Directness→classifyEvidenceDirectness`、`computeB1SourceChunkId→computeEvidenceSourceChunkId`、`parseB1Stage2Output→parseEvidenceStage2Output`、`B1Stage2Output→EvidenceStage2Output`、`B1ClassifyEvidenceOptions→EvidenceClassifyOptions` 等）→ `B1_` 常量前缀（余部已 `EVIDENCE_` 开头则去 `B1_`，否则 `B1_X`→`EVIDENCE_X`）→ `B1Evidence` 类型前缀（`B1EvidenceDecision→EvidenceDecision` 等）→ `B1` 类型前缀（如 `B1GrammarCategory→GrammarCategory`）→ `b1` 函数前缀（`b1` 后首字母大写并加 `evidence` 前缀，如 `b1SlotMatchesValue→evidenceSlotMatchesValue`）→ 标识符内部 `B1` 替换为 `Evidence`（如 `collectB1Blockers→collectEvidenceBlockers`、`matchB1PositiveRules→matchEvidencePositiveRules`）。
- **核心公开导出映射表（正文摘录，全量以 JSON 为准）**：

| 旧名（仅历史映射） | N1 新通用名 | 类型 | 保留旧别名 |
|---|---|---|---|
| `B1EvidenceDecision` | `EvidenceDecision` | interface | 否（`keepLegacyAlias=false`） |
| `B1EvidenceMeta` | `EvidenceMeta` | interface | 否（`keepLegacyAlias=false`） |
| `B1EvidenceChunk` | `EvidenceChunk` | interface | 否（`keepLegacyAlias=false`） |
| `B1ResolvedEvidence` | `ResolvedEvidence` | interface | 否（`keepLegacyAlias=false`） |
| `B1EvidenceBlocker` | `EvidenceBlocker` | interface | 否（`keepLegacyAlias=false`） |
| `B1EvidenceBlockerCode` | `EvidenceBlockerCode` | type | 否（`keepLegacyAlias=false`） |
| `B1EvidenceSupport` | `EvidenceSupport` | interface | 否（`keepLegacyAlias=false`） |
| `B1EvidenceSupportCode` | `EvidenceSupportCode` | type | 否（`keepLegacyAlias=false`） |
| `B1EvidenceReason` | `EvidenceReason` | type | 否（`keepLegacyAlias=false`） |
| `B1EvidenceScope` | `EvidenceScope` | interface | 否（`keepLegacyAlias=false`） |
| `B1EvidenceOutcome` | `EvidenceOutcome` | type | 否（`keepLegacyAlias=false`） |
| `B1EvidenceProfile` | `EvidenceProfile` | type | 否（`keepLegacyAlias=false`） |
| `B1EvidenceContextInput` | `EvidenceContextInput` | interface | 否（`keepLegacyAlias=false`） |
| `B1ClassifyEvidenceOptions` | `EvidenceClassifyOptions` | interface | 否（`keepLegacyAlias=false`） |
| `B1Stage2Output` | `EvidenceStage2Output` | type | 否（`keepLegacyAlias=false`） |
| `B1Stage2Route` | `EvidenceStage2Route` | type | 否（`keepLegacyAlias=false`） |
| `B1_EVIDENCE_VERSION` | `EVIDENCE_VERSION` | const | 否（`keepLegacyAlias=false`） |
| `B1_EVIDENCE_RULE_PREFIX` | `EVIDENCE_RULE_PREFIX` | const | 否（`keepLegacyAlias=false`） |
| `B1_STAGE2_OUTPUTS` | `EVIDENCE_STAGE2_OUTPUTS` | const | 否（`keepLegacyAlias=false`） |
| `B1_STAGE2_ELIGIBLE_REASONS` | `EVIDENCE_STAGE2_ELIGIBLE_REASONS` | const | 否（`keepLegacyAlias=false`） |
| `B1_DIRECTNESS_LIMITS` | `EVIDENCE_DIRECTNESS_LIMITS` | const | 否（`keepLegacyAlias=false`） |
| `B1_MAX_EVIDENCE_JSON_BYTES` | `MAX_EVIDENCE_JSON_BYTES` | const | 否（`keepLegacyAlias=false`） |
| `B1_MAX_EVIDENCE_PER_CANDIDATE` | `MAX_EVIDENCE_PER_CANDIDATE` | const | 否（`keepLegacyAlias=false`） |
| `B1_SOURCE_CHUNK_ID_RE` | `EVIDENCE_SOURCE_CHUNK_ID_RE` | const | 否（`keepLegacyAlias=false`） |
| `B1_ROLES` | `EVIDENCE_ROLES` | const | 否（`keepLegacyAlias=false`） |
| `B1_EVIDENCE_QUOTE_KINDS` | `EVIDENCE_QUOTE_KINDS` | const | 否（`keepLegacyAlias=false`） |
| `B1_EVIDENCE_GRAMMAR_VERSION` | `EVIDENCE_GRAMMAR_VERSION` | top-level-const | 否（`keepLegacyAlias=false`） |
| `B1_EVIDENCE_GRAMMAR_HASH` | `EVIDENCE_GRAMMAR_HASH` | top-level-const | 否（`keepLegacyAlias=false`） |
| `B1_CATEGORY_META_HASH` | `EVIDENCE_CATEGORY_META_HASH` | top-level-const | 否（`keepLegacyAlias=false`） |
| `B1_EVIDENCE_GRAMMAR_V1` | `EVIDENCE_GRAMMAR_V1` | top-level-const | 否（`keepLegacyAlias=false`） |
| `classifyB1Evidence` | `classifyEvidence` | function | 否（`keepLegacyAlias=false`） |
| `classifyB1Directness` | `classifyEvidenceDirectness` | function | 否（`keepLegacyAlias=false`） |
| `b1DirectiveSlotMatchesSkillCandidate` | `evidenceDirectiveSlotMatchesSkillCandidate` | function | 否（`keepLegacyAlias=false`） |
| `isB1DirectSkillContext` | `isDirectSkillEvidenceContext` | function | 否（`keepLegacyAlias=false`） |
| `parseB1Stage2Output` | `parseEvidenceStage2Output` | function | 否（`keepLegacyAlias=false`） |
| `isB1Stage2Output` | `isEvidenceStage2Output` | function | 否（`keepLegacyAlias=false`） |
| `computeB1SourceChunkId` | `computeEvidenceSourceChunkId` | function | 否（`keepLegacyAlias=false`） |
| `b1ContentHashHex` | `evidenceContentHashHex` | function | 否（`keepLegacyAlias=false`） |
| `collectB1Blockers` | `collectEvidenceBlockers` | function | 否（`keepLegacyAlias=false`） |
| `matchB1PositiveRules` | `matchEvidencePositiveRules` | function | 否（`keepLegacyAlias=false`） |
| `parseB1Structure` | `parseEvidenceStructure` | function | 否（`keepLegacyAlias=false`） |
| `b1SlotMatchesValue` | `evidenceSlotMatchesValue` | function | 否（`keepLegacyAlias=false`） |
| `b1ValueTextHasBlockedStructure` | `evidenceValueTextHasBlockedStructure` | function | 否（`keepLegacyAlias=false`） |
| `isB1P2DbOpaqueAtomV3` | `isEvidenceP2DbOpaqueAtomV3` | function | 否（`keepLegacyAlias=false`） |
| `tokenizeB1Capped` | `tokenizeEvidenceCapped` | function | 否（`keepLegacyAlias=false`） |
| `b1GrammarList` | `evidenceGrammarList` | function | 否（`keepLegacyAlias=false`） |
| `isB1GrammarToken` | `isEvidenceGrammarToken` | function | 否（`keepLegacyAlias=false`） |
| `b1GrammarMeta` | `evidenceGrammarMeta` | function | 否（`keepLegacyAlias=false`） |
| `evaluateB1Candidate` | `evaluateEvidenceCandidate` | function | 否（`keepLegacyAlias=false`） |
| `deriveB1ValidFrom` | `deriveEvidenceValidFrom` | function | 否（`keepLegacyAlias=false`） |
| `isB1ModelExtractor` | `isModelExtractor` | function | 否（`keepLegacyAlias=false`） |
- **完整映射盘点规模（含顶层私有常量补录，Track 1 P1-10 闭环）**：`G0-A/naming-mapping-table.json` 当前共收录 **215** 个符号：`action='rename-in-N1'` 共 **189** 个、`action='keep-name'` 已通用 **26** 个、`collisionsAmongNewNames = 0`（0 冲突），所有重命名行 `keepLegacyAlias = false`。原盘点只收了导出符号导致漏掉 11 个模块顶层私有 `const`；本轮已把 `5f55d1d3` 全部 8 个 evidence 源文件（及 `role-policy.ts`）中**所有含 `B1`/`b1` 的顶层变量声明（包括非导出私有 `const`）**补录进映射表——精确补齐 11 个原先缺失项：`B1_AUTH_CONTEXT_WINDOW_CHARS`→`EVIDENCE_AUTH_CONTEXT_WINDOW_CHARS`、`B1_VALUE_BLOCKED_CATEGORIES`→`EVIDENCE_VALUE_BLOCKED_CATEGORIES`、`B1_VALUE_BLOCKED_PHRASE_CATEGORIES`→`EVIDENCE_VALUE_BLOCKED_PHRASE_CATEGORIES`、`B1_GLUED_BLOCKED_CATEGORIES`→`EVIDENCE_GLUED_BLOCKED_CATEGORIES`、`B1_CANONICAL_CUES`→`EVIDENCE_CANONICAL_CUES`、`B1_BLOCKER_PRIORITY`→`EVIDENCE_BLOCKER_PRIORITY`、`B1_LEGACY_RULE_BY_BLOCKER`→`EVIDENCE_LEGACY_RULE_BY_BLOCKER` 以及 `B1_GRAMMAR_LOOKUP`/`B1_GRAMMAR_MAX_*`→`EVIDENCE_GRAMMAR_*` 等，全部 `keepLegacyAlias=false`。同时修正 `genericIdent` 内部替换顺序使 `sanitizeB1EvidenceInput` 映射为干净的 `sanitizeEvidenceInput`（消除 `EvidenceEvidence` 双写）。这 5 个原模块私有常量在 U1/G0-H 适配器中恢复为**非导出模块私有 `const`**（基线即非导出；适配器之前多加的 `export` 已删除），因此 N1 沙箱中它们**不被导出**，并由 AST codemod 把源码声明与 `role.test.ts` 的 `topConstNames` 期望字符串数组一并改名为 `EVIDENCE_*`（`topConstNames` 收集所有顶层 `const` 声明不区分是否 export）。

### 12.3 N1 实施方法、影响清单与验收门
- **实施方法（identifier-only AST codemod）**：使用 TypeScript AST（非正则全局替换代码）精确找出 `identMap` 中的 `Identifier` 节点文本跨度做逆向拼接替换（不重排源码格式、不动注释与普通字符串字面量）；对测试文件中引用这些导出名的**正则字面量文本**与**内嵌子进程脚本的无插值模板字面量**（如 `perf` 子进程脚本中的 `ev.classifyB1Evidence(...)`）做词边界精确替换；对测试中的针字符串（如 de-permit `phaseBCall`、`topConstNames` 期望字符串数组）同步映射。最后把 `rulePrefix` 常量初始化 `'b1-auth-v1:'` 改为 `'evidence-auth-v1:'`（pack `compatibility.rulePrefix` 与 schema `const` 同步改并重建 pack 重算 `contentHash` 与 registry），把 seed `grammarVersion` 常量改为 `'evidence-grammar-v4'`。`normalization.ts` 与 `trust-score.ts` 的导出标识不改，需要引用时用本地 `import { normalizeB1 as normalizeEvidence } ...` 形式，绝不修改受保护文件字节。
- **影响范围（G0-A 自动实测清单）**：盘点中自身声明重命名导出或 import 了待改 evidence/role-policy 符号的源码文件共 **13** 个（含 `evidence.ts`、7 个 `evidence/*.ts`、`role-policy.ts`，以及 import 它们的 `b1-ingest.ts`、`ingest.ts`、`recall.ts` 等，精确 sha256 与重命名导入项清单见 `naming-mapping-table.json` `impactInventory.importingSourceFiles`）；含相关字面/标识符的 `tests/sidecar` 测试文件 **11** 个（每个文件的 `b1-auth-v1:` 出现次数、`b1-evidence-grammar-v4` 出现次数与 B1/b1 token 统计均在 JSON 中）。在 G0 沙箱实际执行 N1 codemod 后，相对 U1 预览有 **21** 个源文件与 **5** 个测试文件字节变化，全部 before/after sha256 已记录于 G0-H ledger 并经校验器核对沙箱实文件哈希一致。
- **显示层 / 错误与诊断文案**：evidence 域源码内所有含 `B1`/`b1` 的字符串字面量（AST 扫描共 **5** 处，多为 `grammar.ts` 抛错消息中的 `B1_EVIDENCE_GRAMMAR_V1` 标签与 `grammarVersion`/`rulePrefix` 常量值）已逐项列入 `naming-mapping-table.json` `stringLiteralsContainingB1InsideEvidenceFiles`：抛错标签改为 `EVIDENCE_GRAMMAR...`（保留 `invalid category metadata`、`category metadata hash mismatch` 等可匹配子串），公开 `grammarVersion` 改为 `'evidence-grammar-v4'`，`rulePrefix` 改为 `'evidence-auth-v1:'`。显示给用户的文案不得出现 `B1` 工作流代号字样（使用“证据/evidence/直接陈述”等功能描述）。
- **冻结后通用名统一**：合同正式冻结与 N1 完成后，所有 v4 测试、verify runner、文档一律使用新通用名。任何受控外部测试集或 holdout 套件（本 G0 从未读取其路径或内容）由 Chief 在授权环境内统一更新为新通用名 runner 后执行，本 G0 不声称已运行 holdout。
- **G-N1 验收门（进 0.4.0 release gates）**：
  1. 全仓 AST/grep 审计：除冻结历史档案、明确的历史映射表旧名列、12.1 KEEP 白名单字符串/字段与既有受保护文件名外，**0 个新增 `B1`/`b1` 工作流代号标识符、字段或版本字符串**；`schema` 中所有 `enum`/`const` 除 U1 过渡期计划内项（N1 后应为 **0** 项含 `b1-`/`B1_` 的 enum/const）外不含 b1；
  2. 无旧导出别名：全仓 `grep` `export ... as B1` / `export ... as classifyB1` / 旧名 `export function B1...` 均为 0；`naming-mapping-table` 中所有 rename 行 `keepLegacyAlias === false` 且新名 0 冲突；
  3. `.length` 与对象形状门：`classifyEvidence.length === 4`、`classifyEvidenceDirectness.length === 3`、`isDirectSkillEvidenceContext.length === 1` 等全部等于 §4.2 表值；`EvidenceDecision` 仍为 8 个同名通用字段、深度 `Object.freeze`；
  4. 行为与字节等价门：按 §4.4 N1 后等价域跑差分与 Jest，结果全绿（G0 沙箱 N1 预览已 **175/175 PASS**）；
  5. 0.3.x / 持久化 / peer 兼容门：§11.1 中 N1 KEEP 保护文件 sha 与基线完全一致（`role-policy.ts` 仅编译期标识符改名）；`trustPolicyVersion='b1-trust-v1'`、`meta.b1`/`meta.b1Extraction`、`nfkc-utf16-v1`、`15.1.0`、wire recall provenance 字段格式完全不变。**G0 沙箱内可静态/AST/行为实测的部分**由 `tools/verify-gn1-naming.mjs`（`G0-H/gn1-naming-gate-report.json`）与 N1 Jest 沙箱验证：0 导出 B1/b1 标识符、0 顶层 B1/b1 const 名、`topConstNames` 测试期望数组 0 B1/b1 项、5 个原残留常量在全部测试中 0 出现、无 `'b1-auth-v1:'`/公开 `'b1-evidence-grammar-v4'` 字符串字面量（唯一白名单为冻结哈希前像 domain `'b1-evidence-grammar-v4\n'` 内部常量）、9 个非 `role-policy` 保护文件 sha 不变（`normalization.ts`/`trust-score.ts` 字节不动）、`role-policy.ts` codemod 生效、N1 后 schema 视图 `enum`/`const` 模拟零 b1 值，以及 N1 Jest **175/175**（`.length` 与行为等价全过）。**§14 中涉及真多设备/真机同步的 M1–M12 动态 E2E 属 G2 正式阶段门**（N1 合入与 release gates 时在正式环境执行），G0 不声称已运行 M1–M12 实机矩阵。

## §13 G0–G3 与切片验收门（G-U1 / G-N1 / G-U2 / G-U3）及停止线

### 13.1 G0 / G1 / G2 / G3 阶段门
| 阶段门 | 进入/通过条件 | 停止/否决条件 |
|---|---|---|
| **G0（合同与预验证冻结门）** | v4 合同全文与 G0-A~J 产物包齐备；schema/Ajv、Python 无损还原、hash 链同源、视图合并、50 builtin 槽位与 AST 位置/元数、O-1/O-2（90k 精确计数与谓词 0 差异）、参考差分、真实 Jest（未改行为 0 失败 + G0-H preview 175/175 + N1 preview 175/175 + 静态门非弱化 A/B + G-N1 AST 命名门）、方向反例与 ProtectedGolden 门、预算/hash-arena/LRU/gunzip、HMAC-0600 + 强制 Ajv + 结构证明重跑、8 组状态机故障注入与 fail-closed 复核/溢出测试、17/17 语义变异击杀、R1（30 项）+ R2（8 项）+ R2.1（2 项必闭 + 1 项可选观察闭合）评审项回归闭合报告与跨一致性校验全部有机器报告且通过；v3.5 冻结 sha 未变；仓库 `git status` 0 修改；两路独立只读评审 P0=P1=0（或 P2 按规则闭环）并由 Chief 签核冻结 | 任何 P0/P1 合同缺陷未闭环；合同或 manifest 哈希不一致；v3.5 被改动或提前 supersede；证据报告与当前代码/pack 哈希不匹配 |
| **G1（分支切片实现门）** | U1（含后续 N1 切片门 G-N1）在真实仓库分支用正式 TypeScript（不以 `// @ts-nocheck` 掩盖类型契约）落地；`tsc`/包构建通过；保护文件 sha 按 §11.1 U1/N1 规则满足；分支 Jest 按冻结 manifest 计数全绿；90k、差分、预算/内存门全过；W1/W2 分支互不越界修改 | 出现行为差分非 0、P2DB 谓词偏移、sidecar 根新增 `.ts`、热路径 import 外部 pack loader/fs/env、保留旧 B1 导出别名（N1 后）、修改持久化/wire 字段 |
| **G2（切片组合与跨设备真 E2E 门）** | 按冻结合同与 W2 rev8 重签计数在组合 commit/tree sha 上重跑完整 Jest、verify runner、M1–M12 中归属本切片及联合要求的全部真同步 E2E 行与 CI（Linux + 真 Windows） | §7 I6 VETO 任一触发；M1–M12 任一期望不满足；组合 SHA 计数与重签 manifest 不一致 |
| **G3（发布推进门）** | 两路 G2 证据复核、manifest/hash 链/正史 supersede 链完整闭合、release gates 全绿（含 G-N1 终检），方可合并/推进 0.4.0 发布 | 任何 release blocker（含 Unified Lexicon v4）未签核；计数或 hash 漂移未解释 |

### 13.2 切片门 G-U1-1..5、G-N1、G-U2-1..5、G-U3-1..5 的机器判据摘要
完整逐项判据、当前 G0 预验证状态（实时从落盘报告读取，不预填通过）与未在 G0 声称项见 `G0-I/test-and-fault-injection-matrix.json` / `.md`。要点汇总：
- **G-U1-1 Schema、AST 位置/元数与 O-3（实测 G0-B 211/211 PASS）**：全部包/策略/registry 过 Ajv；8 种 `kind` 各 ≥2 正例 + ≥3 负例全对；50 builtin 签名与运行时 switch 1:1 完备；O-3 长度/`requiredOp`/`ints` 安全整数范围（`Number.isSafeInteger` 且 `0..8192`）与 AST 算子位置/元数/上下文 builtin 类别错误 100% 拒（不依赖 Ajv）；命名空间 `packId#entryId` 在 schema/validator/runtime 三层正负例全过；`softReasonSpecs` 引用与 `ref-set` 目标 `surface-set` kind 强检；`parserSemanticsHash`/`builtinArgSignaturesHash`/`consumerDirectionHash` 同源重算一致；`ref-template` 环拒包；O-6 全 commit DCO `.every` 与 P2 pack 级/条目级许可证策略用例全过。
- **G-U1-2 无损还原与差分**：独立 Python 从 packs 无损还原 39 类 220 词面、`3122` canonicalBytes、`0f56f03b…`、`ffd9e9df…`；多接口大规模差分 `mismatches = 0`；单次共享 budget 实例唯一性与小预算耗尽 fail-closed 全过。
- **G-U1-3 O-1/O-2**：seed 锚点精确；90k 9 项冻结计数逐位相等、14 个 critical 计数器全 0、`isOpaqueAtom` 90,000 向量 0 差异、P3(d) 157/36/9 全过；非 seed 收紧组合 `grammarVersion='evidence-lexicon-v4'`、`grammarHash=activeCompositionHash`，90k 谓词仍 0 差异且权限格向上违例 0。
- **G-U1-4 Jest 与内存/Proxy 门**：未改测试行为断言 0 失败（169/175，6 个源码 pin 已列 G0-H）；G0-H preview Jest **175/175 exit 0**；N1 preview Jest **175/175 exit 0**；Proxy `fieldGets=9*n-2` 精确；perf 64MB 子进程全过。
- **语义变异杀严格判据（防探针崩溃假阳性）**：每次运行先跑**未变异干净对照组**必须 `exit 0` 且输出 `SURVIVED`（本 G0 实测 `cleanControl.pass=true`）；探针只把**显式语义断言失败**（`ProbeAssertion` → `exit 1` 且 stdout 末行以 `KILLED_BY:` 开头）计为击杀；任何意外异常一律输出 `PROBE_CRASH:` 并 `exit 2`，超时/信号记 `harnessError`，**绝不计入击杀且立即使整轮失败**。本 G0 最终报告：`killedMutants=17/17`、`harnessErrorCount=0`，全部变异分别被其目标断言击杀（含新增 `MUT-16` DCO `.every→.some` 回归变异被 `dco-every-rule-violated-mixed-commits-accepted` 击杀、`MUT-17` ProtectedGolden 短路变异被 `protected-golden-trap-s3-not-blocking-auto-promote` 击杀）。
- **G-U1-5 保护文件与布局**：§11.1 sha 全符、未改测试字节证明有效、sidecar 根 0 新增、`lexicon/` 目录约束与 `86+K` 公式成立、v3.5 sha 未变。
- **G-N1 通用命名门**：见 §12.3 五条硬判据——G0 沙箱 N1 预览 **Jest 175/175 通过**且 **`G0-H/gn1-naming-gate-report.json` AST 命名门通过（`pass=True`，`totalChecks=10`）**（双证据，不再仅凭 Jest 绿灯宣称 G-N1 命名通过）。
- **G-U2-1..5**：(1) 规范排序视图合并/hash 顺序无关、冲突/重复 ID 拒、篡改拒、namespace ref 解析、`extendsPacks` 空数组限制与 **`activeGray` TTL loader 边界门**（loader 按注入 `nowEpochMs` 剔除 `now >= expiresAt` 或 `contentHash`/`builtAt` 不符项并回收 GC；`now = expiresAt - 1` 保留、`now = expiresAt` 剔除）；(2) 无 memo 与单次共享 steps 预算硬上限（`options.maxDecisionSharedSteps` ≤8M 截断只控请求预算，init 用编译期预算）、超限 fail-closed；(3) hash-arena ≤32 probe 与碰撞拒包、string arena 4 MiB 上限；(4) ByteAccountant/LRU/GC 32 MiB 全局驻留上限（含过期 activeGray 索引 GC）+ gunzip 1 MiB 流式防爆 + 64MB 堆平台期；(5) 热路径不含外部 pack loader + O-6 CI 机器 DCO/MIT 全 commit 门 + P2 pack/条目许可证诚实 + P1-4 强制 Ajv 与重跑激活凭据。
- **G-U3-1..5**：(1) T2 gray 非干扰与 O-4 只读封闭；(2) P1-6 六条隐私硬门与 `impactHint` 闭枚举字符串门全过；(3) T1/P1-1 三类严格封闭变换、ProtectedGolden 独立样本门与 **22 个**（要求 ≥3）反例全拒；(4) 状态机 8 组故障注入 + 缺 hook fail-closed + 晋升前二次凭据复核阻断 + 回滚目标完整性非空严格校验 + 第 129 cohort 溢出 fail-closed 拒绝（不漏计全局计数）全过且存储 0 改写；(5) P1-4 0600 HMAC 凭据 + 强制 `recomputeProofHash` 重跑 + 强制内置 Ajv（防 stub）与威胁模型诚实边界全过（G0-G 实测 37/37 PASS）。

### 13.3 全局停止线（Stop-lines，触发即停并 fail-closed）
出现下列任一情况立即停止合并/晋升并回滚到验证锚点（累计 drift 触发直达内置 seed）：
1. 任何模型输出绕过结构证明或凭据直接改写 active canonical；任何 `canonicalRelaxationAutoPromote` 被改为 true 生效；任何新 `direct` 授权在 canonical 迁移后增加。
2. 修改了 §12.1 KEEP 清单中的持久化/wire/HMAC/outbox 字段名或值（如 `b1-trust-v1`、`meta.b1Extraction`、`normalizationVersion`），或改动了 `normalization.ts`/`trust-score.ts`/fixtures 字节。
3. proposal surface 未过 `redactB1` 或 `applied=true`/文本变更后仍落盘、多词私有短语进入长期 pack、正文键出现在 proposal JSON、源句持久化落盘。
4. 单次 classify 使用多个独立 budget（按分句/模板重置）或 `steps` 上限可被 pack 参数抬高、超预算不返回 `SCOPE_OR_TOKEN_CAP` 而 fail-open。
5. 热路径传递 import 出现 `fs`/`zlib`/`http`/`child_process`/`process.env`/`Date.now`/`Math.random`/`new RegExp(`/外部 pack loader/gray registry/U3 daemon，或 parser 源码中出现汉字词面/非算子词表字面量。
6. G0-H pin 迁移借“迁 pin”之名删除或放宽行为断言、Proxy 门、de-permit 变异杀、90k/性质计数断言（G0-H 规则只替换源码文本 pin，行为断言原文保留——预览 175/175 已证明）。
7. N1 后任何仅为旧 B1 命名的导出别名残留、公开版本字符串/ruleId 仍含未在 KEEP 白名单的 `b1-` 前缀，或 `.length`/8 字段契约发生变化。
8. sidecar 根目录新增任何 `.ts` 文件，或把 0.4.1 的 sidecar 大类治理混入本 v4 切片。
## §14 I1–I6、M1–M12 继承、I6 VETO 与 M 编号消歧

### 14.1 继承冻结 v3.5 §7 全部硬不变量
- 本合同**原文继承**冻结 v3.5 合同（sha `2256bd72…`）§7 的全部 `I1–I6`（多设备/多 Agent 基础不变量）与 `§7.3 M1–M12` 真同步 E2E 验收矩阵判据，优先级高于本合同任何命名/结构演进条款。任何设计与其中任一条冲突即触发 **I6 VETO**（合同/切片/合并一律否决并执行收缩替代方案）。
- **纯内存准入边界（I4 同构承诺）**：Unified Lexicon 仅以纯内存方式影响证据 `verified`/`direct`（及 skill Stage 1 `policy` 前置 direct）的授权准入判定；**不修改 graph 结构、detail 内容/字段格式、`provenance` 持久格式、事件日志、`sync` 协议语义或 outbox 写入/replay/reconcile 前置条件**。pack/registry 版本存储、审计 journal、proposal store、rollout 状态文件与机器 key 属于独立的词表控制面本地文件，绝不写入用户记忆实体图或同步事件流（不改变 M1–M12 的 graph/event/provenance/sync 收敛语义）。

### 14.2 §7.3 M1–M12 场景与命名清理不变承诺

| 编号 | 冻结 v3.5 §7.3 场景 | N1 命名清理影响 |
|---|---|---|
| **M1** | 离线写 → 同步 | 无影响：离线写入的 wire/event/outbox 字段与持久化 provenance 格式不改 |
| **M2** | A 删 record/detail/scope → B/C 传播 | 无影响：删除墓碑、intent、ledger 传播逻辑不触碰 |
| **M3** | 同步后旧 queued replay 与旧离线事件零复活 | 无影响：outbox/spool replay 与 tombstone 守卫不改；outbox 内 `b1`/`b1Extraction` 键明确 KEEP |
| **M4** | scope 删除权威传播 + IN fresh=false 同步/快照收敛 + 旧端兼容 | 无影响：IN fresh=false 路由真值表与旧端兼容判据原样保留 |
| **M5** | record vs scope 边界；同毫秒/缺时间 fail-closed | 无影响：时间/scope 边界判据不变 |
| **M6** | shared-detail survivor | 无影响：共享 detail 与 spans/evidenceRefs 持久格式不变 |
| **M7** | `rebuildFromGraph`：丢 ledger / 新设备重建 | 无影响：ledger 重建与 originIncomplete 语义不变 |
| **M8** | retention / TTL / quota / purge：窗口关闭前零 purge | 无影响：retention/quota/purge 窗口条件不改 |
| **M9** | 多设备多 Agent 并发 delete-wins，无 stale 回滚 | 无影响：delete-wins 与并发冲突判据不变 |
| **M10** | 旧客户端 / 旧 sidecar 双向兼容 | 无影响：M10 正是旧 peer wire 兼容门；KEEP 清单保证跨端 wire/attestation/provenance 格式不变 |
| **M11** | W1 隔离：仅改证据 direct/explicit 准入，非目标记忆类别与同步不变 | 语义与量化判据不变（冻结原文中的历史 `B1` 字样属历史文本不改）：同一固定种子与 5000 合成候选下，非证据候选、heuristic/legacy 候选与同步输出与基线完全一致；v4 的授权作用域仅为证据准入 |
| **M12** | 负对照 / 变异 / 隐私与 verify 负对照 | 无影响：负对照与隐私判据不变；N1 只更新变异测试 harness 中的新标识符引用，变异目标语义与 kill 判据不变 |

- **W1/W2 归属门继承**：W1 分支 G2 必过 M11 全量、M12 中 W1 相关全部、M1 基础离线写同步与 M2(a)(b) 既有 `node_deleted` 传播兼容子项；联合 G2（按既定合并顺序与组合 SHA）100% 跑通完整 M1–M12 全部 12 行后才允许 G3。
- **编号消歧（重要）**：v3.5 合同里同时存在**两套同名 M 编号**：(1) **§7.3 `M1–M12` 真同步 E2E 矩阵**（上表 12 个跨设备场景，I6 VETO 域）；(2) **`JEST-SRC-KILL` 变异编号 `M01–M66`**（例如变异 `M12 = inflect-bare-d` 裸去尾 `d`、变异 `M36–M41` 等，用于测试杀手断言）。二者**同名但完全不同**。Chief 命名令中的“不得改变 M1-M12 行为”指 §7.3 多设备 E2E 矩阵（同时 N1 也不得削弱任何 `M01–M66` 变异杀测试的判据，只把测试代码内被重命名的函数标识符同步为新名）。G0-I 矩阵与合同在此显式消歧，避免任何后续执行者混淆。

## §15 v3.5（及早期 v4 草稿）→ v4 差异对照表

以下 21 项与机器文件 `G0-A/v3.5-to-v4-diff.json`（同源生成）一致：

| 领域 | v3.5 / 早期草稿 | v4 合同定稿 | 说明 |
|---|---|---|---|
| contract-identity | v3.5 冻结合同（W1-evidence-contract-v3.5-final.md，sha 2256bd72…） | Unified Lexicon v4 合同（v4/W1-evidence-unified-lexicon-contract-v4-final.md；正式冻结后由 Chief 在 manifest 与发布正史登记 supersedes 链） | v3.5 在 v4 正式冻结前不修改、不提前 supersede；v4 正文不内嵌自身 sha256。 |
| module-layout | grammar.ts/tokenizer.ts/structure.ts/blockers.ts/rules.ts/decision.ts 各自持有硬编码常量与逻辑 | 薄兼容适配器（保留既有导出签名/§0..§8 注释标记直到 N1 改名）+ 全部 pack 驱动运行时模块位于 sidecar/evidence/lexicon/；sidecar/ 根目录 0 新增 | 新运行时 .ts 文件只在 sidecar/evidence/lexicon/。 |
| word-data-source | grammar.ts `raw` 39 类 220 词面（3122 canonicalBytes）+ 各模块闭类字面常量 | canonical seed packs（pack-und-core / pack-en-core / pack-zh-core）的 cue、surface-set、affix-rule、char-class、template、blocker-binding、policy-binding；运行时从 pack 视图编译查表 | seed 经 Python 无损还原 220/3122/0f56f03b…/ffd9e9df… 全部精确相等。 |
| grammar-hash-anchor | B1_EVIDENCE_GRAMMAR_HASH = '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'（前像 = 'b1-evidence-grammar-v4\n' + canonical({entries: raw, rules})） | grammarHash 内容锚点值恒为 0f56f03b…（N1 后公开 grammarVersion 改为 evidence-grammar-v4，但哈希前像 domain 常量冻结不变） | 保证 hash 锚点跨命名清理稳定。 |
| grammarVersion | decision.grammarVersion = 'b1-evidence-grammar-v4'（固定） | U1 seed 保持 'b1-evidence-grammar-v4'（O-1）；N1 后改为 'evidence-grammar-v4'；非 seed active canonical 用 'evidence-lexicon-v4'（原草稿 'b1-evidence-lexicon-v4' 按 Chief 命名令改为通用值） | O-1 与 Chief 命名令的显式协调（U1 O-1 原样，N1 改名并移除旧串别名）。 |
| ruleId-prefix | B1_EVIDENCE_RULE_PREFIX = 'b1-auth-v1:' → ruleId = 'b1-auth-v1:' + code | U1 seed 保持 'b1-auth-v1:'；N1 改为 'evidence-auth-v1:'（schema compatibility.rulePrefix const 同步改、pack 重建重算 contentHash）；不保留双前缀别名 | ruleId 字符串已被审计证明不落持久化/wire/HMAC，故可安全清理。 |
| decision-type-name | interface B1EvidenceDecision（8 个字段） | type/interface EvidenceDecision（同样 8 个字段，字段名完全不变：outcome, ruleId, reason, blockers, supports, scope, grammarVersion, grammarHash） | 更正此前口头“9 字段”简写；以 AST 实测 8 字段为准。 |
| public-exports | B1Evidence* / B1_* / b1* 与 classifyB1Evidence 等（原 draft 仅盘点 178 个导出标识符，漏计 11 个模块顶层私有 const） | Evidence* / EVIDENCE_* / evidence* 通用命名（补录全部顶层私有 const 后共盘点 215 个符号：189 个重命名、26 个已通用保留原名；完整映射在 G0-A/naming-mapping-table.json，0 冲突，keepLegacyAlias=false） | 默认不保留仅为旧 B1 命名的兼容别名；N1 与 layout/counts 冻结前完成。 |
| merge-semantics | 模块级单一硬编码表，无多 pack 合并 | P1-3：pack 先按 (packId, contentHash, packVersion) UTF-8 排序再合并；policy 按域深合并拒绝冲突（禁 last-write-wins）；entry 排序 tie-break (order, packId, entryId)；active entry.id 全局唯一；跨包 ref 支持 packId#entryId；mergeSemanticsVersion = 'unified-lexicon-merge-semantics-v4.1'；activeCompositionHash 覆盖 mergeSemanticsVersion、规范排序 activePacks 与 parserSemanticsHash | activeCompositionHash domain = evidence-active-lexicon-v4。 |
| parser-semantics-hash | 无 parserSemanticsHash | P1-7：唯一脚本 tools/compute-parser-semantics.mjs 生成 sha256('evidence-parser-semantics-v4\n' + canonicalJsonStrict(descriptor))；descriptor 含 mergeSemanticsVersion/opcodeSetVersion/parserMemoMode='none'/sharedStepBudgetUnit/patternOps(19)/builtinIds(50)/builtinArgSignaturesHash/consumerDirectionVersion/consumerDirectionHash | 当前 parserSemanticsHash = a4d02309d825d1a9e1d3a160b6b647728003b8785c902dda160c30c1cce5c48c。 |
| builtin-dispatch | 硬编码正则与函数内闭类词表 | O-3：50 个 builtin 的固定槽位签名表（builtin-arg-signatures.json），pack-validator 强制 builtinId 枚举、args.length、args[i].op、ints 范围与引用可解析；运行时 50 个 builtin 全部由槽位参数驱动（含 37 个 blocker 收集站点、模板正向谓词与 3 个 soft 谓词） | pack 运行时代码 0 汉字字面量、0 非算子词表字面量重叠（G0-D 实测）。 |
| blocker-sites-accounting | 45 优先级码与 45 legacy 映射；收集器行为未逐站点写入合同机器清单 | 45 优先级与 45 legacy map 原样保留于 policy-binding；如实区分：当前收集器有 37 个 push 站点覆盖 6 个 phase，SUMMARY_ONLY 由 decision 注入、BLOCKER_CAP 由截断产生，部分码（如 SCOPE_TRUNCATED、PURPOSE 等）保留在 45 表而不由当前收集器主动 push | 未改动任何 blocker 行为语义。 |
| memo-and-step-budget | 无统一单次 classify 共享步预算模型（按各循环自有 cap） | P1-5：0.4.0 不使用 memo（parserMemoMode="none"、maxAstMemoCells=0，删除 maxMemoCellsPerClause/maxParseStepsPerClause 字段）；单次 classify 共享一个递减 budget（跨子句/模板/schedule 共享同一实例，单位统一为 opcode-or-char-or-token-or-binary-probe-step），超限 fail-closed 为 SCOPE_OR_TOKEN_CAP | AST 深度 ≤8、节点 ≤256，ref-template 引用图无环准入检查。 |
| registry-and-languages | 单一 B1_EVIDENCE_GRAMMAR_V1 静态对象，无 registryVersion / 多语言 pack 概念 | 版本化 registry（registry.seed.json / registry.full-example.json）：activeCanonical、activeGray、canonicalEnabledLanguages（schema const ["und","en","zh"]）、grayObservationLanguages（独立，可含 fr 等）、fallbackCanonicalCompositionHash（原草稿 fallbackCanonicalPackHash 改名并按 composition hash 公式实算）、budgetPolicyHash、parserSemanticsHash、mergeSemanticsVersion | 灰度观察语言与 canonical 语言隔离；未知语言 fail-closed。 |
| rollout-and-auto-promote | 静态 grammar，无运行时自动晋升/回滚 | rollout-policy.json 与 rollout-state-machine 参考实现：0.4.0 生产 canonicalTighteningAutoPromote=false、canonicalEquivalentAutoPromote=true（仅多证明构造等价）、canonicalRelaxationAutoPromote=false（硬常量）、grayObservationAutoPromote=true；同输入配对对拍、cohort 误伤门、累计 seed drift 直达 seed、最后全量验证稳定锚点回滚、熔断退避/半开/持久化、冷却与隔离；U3 代码完整交付、生产默认收紧关闭 | P1-2：T1 只保护授权不增殖，不保护 recall 可用性；recall 由 cohort 预算独立保护。 |
| integrity-credential | 无 pack 激活凭据；仅有来源哈希 | P1-4：humanApprovalRequired=false、externalSigningServiceRequired=false、machineIntegrityCredentialRequired=true（取代旧草稿 machineSignaturesRequired）；本机 0600 HMAC-SHA256 key 绑定七元组 + 激活/加载重跑确定性结构证明双保险；合同明确非来源认证、非远程证明与本地 OS 用户威胁边界 | 无人工签名、无外部签名服务、无人工审批。 |
| privacy-proposal-gate | v3.5 无自学习 proposal 写入路径 | P1-6：所有 proposal surface 先过真实 canonical redactB1（applied=true 或 text 变即拒）；只准单 token/atom ≤16 码点 round-trip=1 token；禁多词入长期 pack；源句仅内存沙箱验证后释放；递归隐私键扫描 + TTL/配额覆盖失败提案；LCS≤16 仅附加防线不称零泄露 | 多词结构只能引用内置模板/闭类 ref。 |
| license-and-dco | 无 pack 许可证字段 | P2/O-6：license enum ['MIT','not-applicable-local-derived','external-declared']（不再 const MIT）+ originClass + 可选 dcoSignoffPresent + 可选 licenseExpression；外部 GitHub PR 由 CI 机器查 MIT 与 Signed-off-by: 字符串，本地自学习/导入不要求 DCO | 本地用户衍生 pack 禁止冒称 MIT。 |
| gray-interface | parseB1Stage2Output 白名单（禁额外键、禁 explicit）；无 gray 模型开闸 | O-4 保持白名单不变；新增纯只读内部 computeGrayObservationHints（返回无 output 字段，GRAY_WRITES_MEMORY_ENTITIES=false，stage2OutputCanGrantExplicit 恒 false）；Stage 2 模型/评分器在 0.4.0 不开闸 | gray 绝不写 memory entities。 |
| pins-and-tests | 源码 sha/字面正则/imports 白名单 pin（decision.ts sha 91574773…、Q6 正则、role lexiconBlock/raw/topConst、static-gate 4 项等） | G0-H Pin Migration Ledger：未改测试跑出 169/175（6 个失败全部为纯源码文本 pin、行为 0 失败；Proxy 9*n-2 与 Q6、Q11 原样通过）；G0-H v4 preview 迁移规则将纯源码 pin 换成 pack policy/哈希/递归加载器真实 de-permit 等价门，同时新增 active 一致性断言 | role 的 §0..§8 单向布局与 de-permit 变异杀在 U1 未改测试中即原样通过。 |
| naming-cleanup-scope-and-compat | v3.5 为 0.3.x 之后未发布分支工作流（0 个 tag 包含 5f55d1d3；所有 v0.3.x tag 均无 evidence.ts / role-policy.ts） | 审计证明 evidence/role-policy TS 导出与 ruleId/grammarVersion 属未发布新 API（但 normalization 值、trustPolicyVersion='b1-trust-v1'、meta.b1/meta.b1Extraction、fixtures、AB/outbox/wire 字段有持久化或旧 peer 兼容约束 → 全部 KEEP） | I1–I6 与 §7.3 M1–M12 真同步 E2E 行为判据继承不变，I6 VETO 优先。 |
## §16 诚实边界与原型/预演 vs 正式实现声明

为防止评审或后续执行者把 G0 预验证误当成已完成的正式产品代码，特此明确区分：

| 维度 | 本 G0 已在私有 mktemp 实际完成并验证的（预演/参考实现证据） | 正式 U1 / N1 / U2 / U3 在仓库分支必须重新正式落地的 |
|---|---|---|
| 参考运行时形态 | `G0-E/reference-runtime/*.mjs`（手写参数化核心 + `lexicon-view` 编译视图 + `step-budget` 共享预算），在 Jest 沙箱内复制为 `evidence/lexicon/*.ts` 并首行加 `// @ts-nocheck`、`.mjs` import 改 `.js`；薄适配器保留原签名但内部文件带 `// @ts-nocheck`；seed packs 以 JSON 字符串 `JSON.parse` 内嵌进 `seed-packs.ts` | 正式 TypeScript 模块（严格类型标注、不得用 `// @ts-nocheck` 逃避导出签名与内部契约）；正常 `tsc` 构建产出 `dist` 与真实 `.d.ts`；pack 数据模块或加载器按 U1/U2 正式模块布局落盘并纳入冻结 manifest |
| `decision` 编排 | 沙箱适配器 `decision.ts` 保留基线 `classifyB1Evidence` 编排结构（`collectB1Blockers` → `if (blockers.length > 0)` → `const positive = matchB1PositiveRules(...)`）供 U1 原 de-permit 源码 pin 直接真实生效，底层数据源全部来自 pack 视图与纯核心；N1 后这些函数名同样已通用化并全绿 | U1 正式 generic parser 编排与 AST 求值入口按 §4–§6 合同固化（不依赖测试字符串针来驱动结构，而应让测试 pin 按 G0-H 迁移到语义断言） |
| Jest 结果 | 在 `git archive 5f55d1d3` 导出的独立沙箱中运行真实 Jest + ts-jest：基线 175/175；候选未改测试 169/175（6 个纯源码 pin 失败、行为 0 失败）；G0-H pin 迁移预览 175/175 exit 0；N1 通用命名预览 175/175 exit 0。所有测试在沙箱运行，仓库测试文件未改 | 正式 U1/N1 在仓库分支按 G0-H ledger 落地测试 pin 更新，跑仓库正式测试命令与 CI（不得依赖沙箱 `ts-jest` 的临时缓存或 `@ts-nocheck`） |
| 控制面与状态机参考实现 | `hash-arena.mjs`、`lru-and-budget.mjs`、`direction-classifier.mjs`、`pack-validator.mjs`、`integrity-credential.mjs`、`rollout-state-machine.mjs` 均已在本地进程/子进程实测（含故障注入、64MB/32MiB 预算算术、gunzip 炸弹与 17/17 变异杀）；`rollout-state-machine` 的 SHA/文件持久化在 mktemp 实测 | U2/U3 将这些参考实现工程化进 `sidecar/evidence/lexicon/` 的正式控制面模块，接入正式原子写/fsync/文件锁、真实注册表生命周期和 daemon 进程监督，并在 CI 跑真 SIGKILL/重启恢复套件 |
| 门禁未在 G0 声称完成项 | **未运行**：正式 ESLint / `npm run lint` 仓库 lint 门（沙箱 ts-jest 不等于 lint 通过）；GitHub 真 CI 上的 DCO/MIT 检查（G0 严格不访问 GitHub，只本地测同一策略函数与样例 commit message）；§7.3 真多设备 M1–M12 全链路 E2E（属后续 G2 正式门）；任何 holdout/vault/封存套件（全程未读未搜）；W2 本体 S0–S3 实现；生产磁盘原子写的 `fsync` 掉电持久性与跨进程文件锁压测、daemon 进程监督与 CI 真 `SIGKILL` 进程注入套件（G0-G 在 mktemp 用文件 rename 与状态实例重启模拟验证恢复逻辑） | 分别由正式 lint CI、U2 CI 集成、G2 真进程/真 `SyncManager` 与真 Windows/Linux E2E、Chief 授权环境 holdout runner、W2 正式排期与 U2/U3 工程化门执行并各自出具正式证据 |
| 排期性质 | 加性点估计 P50 13.6 / P85 31.5 周（串行），DAG 最长路径 P50 13.2 / P85 30.3 周；公式化规划汇报区间 **P50 14–18 周、P85 31.5–39.5 周**（详见 §16.1 公式与旧口径对账） | 这是基于假设的风险估算而非承诺的理想工期；P85 区间下限 31.5 严格 ≥ 模型 P85 点估计 31.5 与 30.3；若评审多轮 P1 返工、U2/U3 结构性返工或 W2 本体延期，按实际关键路径顺延 |

## §16.1 排期区间推导公式、蒙特卡洛对照与先前 `10–14`/`7–10` 周口径对账（Track 2 P1-7 修订）

1. **先区分三个不同统计量（旧稿 `[25, 31]` 把三者混作一团）**：
   - **加性分位点估计/包络**：把各节点的 `p50Weeks`（或 `p85Weeks`）沿路径直接相加——无重叠全串行 **P50 = 13.6 周、P85 = 31.5 周**，DAG `dependsOn` 最长路径 **P50 = 13.2 周、P85 = 30.3 周**（与 `G0-J/roadmap-and-dependency-graph.json` 实算完全一致）。其中 `p85` 加性总和是“假设关键路径上各节点同时处于各自 P85 保守耗时”的**保守加性包络**（其联合发生概率并非 85%，而是更接近组合分布的 P95 尾部）。
   - **蒙特卡洛参考分位（100,000 次固定种子模拟）**：将每个节点耗时建模为 lognormal，`mu = ln(p50Weeks)`、`sigma = (ln(p85Weeks) - ln(p50Weeks)) / 1.0364333895`（使中位数恰为 `p50`、P85 恰为 `p85`）。独立抽样时节点间快慢相抵，组合 P85 会显著低于加性 P85 包络（旧稿的 `25` 正是独立抽样 P85≈25.15 附近的数，不能拿来当加性 P85=31.5 的区间下限！）；而在共同潜因子 `Z` 同向共动下，模拟分位精确逼近加性点估计（串行 P50≈13.57、P85≈31.46，DAG P50≈13.17、P85≈30.26）——从模拟上验证了加性点估计的含义。

| 蒙特卡洛抽样模式（100,000 次，固定种子） | 口径 | P50 (周) | P85 (周) | P95 (周) |
|---|---|---|---|---|
| 节点独立 lognormal | DAG 最长路径完成时间 | 17.44 | 24.45 | 30.37 |
| 节点独立 lognormal | 全串行完成时间 | 18.03 | 25.15 | 31.14 |
| 共同潜因子 Z（完全同向共动） | 全串行完成时间 | 13.57 | 31.46 | 52.25 |

2. **公式化规划汇报区间（公开可复算，P85 区间下限绝不低于 P85 点估计）**：规划汇报区间是“该分位情景下的规划包络带”（不是 P85 分位点估计自身的置信区间）。取整函数 `roundUpHalf(x) = ceil(round(x*100)*2/100)/2`（向上取整到 0.5 周）：
   - **P50 汇报区间**：下限 `roundUpHalf(serialP50) = roundUpHalf(13.6) = 14` 周（反映 N1 合入约束下按近串行 P50 规划，不低于 P50 点估计 13.6/13.2）；上限 `roundUpHalf(serialP50 × 1.30) = roundUpHalf(17.680) = 18` 周（1.30 为显式评审修订往返与合入回归缓冲系数）。故 **P50 区间 = [14, 18] 周**。
   - **P85 汇报区间**：下限 `roundUpHalf(max(serialP85, dagP85)) = roundUpHalf(31.5) = 31.5` 周——**下限 31.5 严格 ≥ 串行 P85 点估计 31.5 且 > DAG P85 点估计 30.3**（绝不低于任一 P85 点估计）；上限 `roundUpHalf(serialP85 × 1.25) = roundUpHalf(39.375) = 39.5` 周（1.25 为显式 P85 尾部返工/真 Windows CI 排队/M1–M12 联调缓冲系数）。故 **P85 区间 = [31.5, 39.5] 周**，P85 点估计 31.5 位于该区间起点。

3. **与 Chief 先前对用户口径（`10–14 周` 与优化后 `7–10 周`）的明确对账**：
- **差异根因**：旧 `7–10 周`（优化后）与 `10–14 周`（基线）是**目标工期带**而非统计 P85 分位，主体只覆盖 **U1–U3 核心编码切片**（在当前 11 节点模型中 `U1+U2+U3` 的 P50 加性点估计恰为 **7.5 周**——正落在旧优化目标带 `7–10` 内；`U1–U3` 的 P85 加性包络为 **15.0 周**）。旧口径没有把后来明确新增的硬顺序节点逐项算进同一关键路径，包括：**N1 独立命名清理小片**（Chief 新增命名令）、显式的 **`G0` 评审冻结节点与 `#426` 起点门**、**`FREEZE-LAYOUT` 布局冻结**、**`W2 rev8 计数重签`（含 W2 S0–S3 门）**、**`PR-4 / B1b` 窄接口切片**以及完整的 **release gates（含 CI Linux + 真 Windows、G-N1 全仓终检）**。此外旧口径按乐观一轮通过估算，未使用 P85 尾部包络与 1.25/1.30 返工缓冲系数。
- **精确节点子集桥接表（从核心编码 7.5/15.0 严格桥接到全部 11 节点加性总和 13.6/31.5，无遗漏无重复分区）**：

| 桥接步骤 | 包含节点（取自 `nodes`） | P50 增量 | P50 累计 | P85 增量 | P85 累计 | 与旧口径的关系 |
|---|---|---|---|---|---|---|
| 1. 核心编码三切片 U1 + U2 + U3 | `U1` + `U2` + `U3` | +7.5 | 7.5 | +15.0 | 15.0 | 旧“优化后 7–10 周”的主要对应范围（当前模型 P50 和 7.5 周在 7–10 内） |
| 2. 前置 #426 合并与 G0 两路评审正式冻结 | `N-426` + `G0-REVIEW` | +0.8 | 8.3 | +2.5 | 17.5 | 旧 10–14 周仅隐含少量评审余量，未按独立门节点计入 |
| 3. 新增 N1 通用命名清理独立小片（含 codemod 与测试针同步） | `N1` | +0.4 | 8.7 | +1.2 | 18.7 | Chief 新增命名令切片，旧 10–14 / 7–10 口径均无此节点 |
| 4. 模块布局/counts 冻结与 W2 rev8 计数重签（含 W2 S0–S3 依赖门） | `FREEZE-LAYOUT` + `W2-REV8-RESIGN` | +2.3 | 11.0 | +5.8 | 24.5 | 旧口径未单列 FREEZE-LAYOUT 与 W2 rev8 重签硬顺序节点 |
| 5. PR-4 / B1b + tokenizer 窄可替换接口（in-place 0 新增 .ts） | `PR4-B1b-PORT` | +1.5 | 12.5 | +3.5 | 28.0 | Chief 序列显式节点，旧口径未包含 |
| 6. 完整 release gates（CI Linux + 真 Windows、G-N1 终检）与 0.4.0 发布收口 | `RELEASE-GATES` + `REL-0.4.0` | +1.1 | 13.6 | +3.5 | 31.5 | 旧口径仅计核心联调，未计真 Windows CI 排队与全量 release gates P85 尾部 |
| **合计** | 全部 11 个节点（分区校验脚本验证） | — | **13.6** | — | **31.5** | 精确等于 `serialSumAllNodesNoOverlap` |

- **结论口径**：差异来自**工作范围/硬顺序节点边界扩大**（加入 N1、布局冻结、W2 rev8 重签、PR-4、完整发布门）与**统计口径不同**（P50/P85 加性点估计及缓冲规划区间 vs 旧目标工期带），而不是同一 U1–U3 工作量无故变慢。若只对比 U1–U3 核心编码本身，当前 P50 点估计仍是 **7.5 周**，与旧优化目标带 `7–10` 完全一致。

## 附录 A · 关键机器锚点速查（全部从 G0 落盘 JSON 同源读取）

| 锚点项 | 当前精确值 |
|---|---|
| seed `grammarHash` | `0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5` |
| seed canonical `grammarBytes` / `entries` / `rules` / 类别数 | `3122` / `220` / `5` / `39` |
| `categoryMetaHash` / `categoryRegistryHash` | `ffd9e9df66d16c3ad6ef042489d74acbfb323e8460a54791cdfbbd02c3ccd8a0` |
| `parserSemanticsHash` | `a4d02309d825d1a9e1d3a160b6b647728003b8785c902dda160c30c1cce5c48c` |
| `builtinArgSignaturesHash` | `c5df0c2554978569a0c0b77ca6147ccd3bfca37b6bcafa8fc5e5cfb202caf5e5` |
| `consumerDirectionHash` | `db226b1f2c21c51b2d64eeeeddd6047f068235a0624eb7c8cf8a90f4ed444b0a` |
| seed `fallbackCanonicalCompositionHash` | `e92a7819abfa031cc56414b0369490c9c7b1f5df50bf0a580a9ef942030196c1` |
| `mergeSemanticsVersion` | `unified-lexicon-merge-semantics-v4.1` |
| `opcodeSetVersion` | `unified-lexicon-opcodes-v4.1` |
| `consumerDirectionVersion` | `evidence-consumer-direction-v4.1` |
| `und-core` `contentHash` / 文件 sha256 | `00be34483d7e8b135beaa1020a21f7cd137ff88ead28e5d38f47af7d0b673281` / `c4d506d3ef8a26af6519276cd141d990a451506dbd9649d7ddd3e05f22cb9468` |
| `en-core` `contentHash` / 文件 sha256 | `505967a24b8b7b4ce9e728c66c2eaa8d43488e3f9fc10ba6a58566a34a97d229` / `fdfdb40f6c7c8e16d6ba12620456d1342521eb9c68a2230d2c34f6533a2eff14` |
| `zh-core` `contentHash` / 文件 sha256 | `c20d1b3c8e97c97fd91cdd7bf1a6f4dbe36cb8065eb1b3cbd352a13a8fbc825e` / `c56e54786be6a22d1bdadb38a20869ac25e92ca6361fbf5dc79ac04a35301b13` |
| `budget-policy.json` canonical sha256（`registry.budgetPolicyHash` 公式：`sha256(canonicalJsonStrict(budgetPolicy))`） | `14d04068d784ba3f3dfc63ab1a75a8f469d26f23a6ba351a3fd3b04fa64d408a`（文件 sha256 `8803309985b6aec3bf680be1477b4ec116a37f3bc7814fefa0f07c86ebb97023`） |
| `rollout-policy.json` 文件 sha256 | `799af31cdce9f53e6ec8ee4c455ac65740cb4a3cb0701e6abd028a5e4de8e26f` |
| v3.5 冻结合同 / manifest sha256（未改动、未 supersede） | `2256bd729123fa8f3ee0463c597d12d2fb8ac4b8ee618cf31585820977f49450` / `ec348bb75cfb94431481563d071fdc12a30aef0c1525b443d7626e16c632724b` |

---
本合同正文到此结束。正文不包含本文件自身的 sha256；本文件 sha256/bytes 由对应合同 manifest 记录，验证时以磁盘文件重算为准。
