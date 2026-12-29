# Unified Lexicon U3 (0.4.0) 自学习闭环实现与验证报告

- Branch: `feat/0.4-u3-self-learning-loop`
- Base: `origin/main` = `a6db6bc3171b376a6bdf84ea7b5d7877aa17809d` (U2 PR #429 merge)
- Scope: G-U3-1..5 自学习闭环（方向结构证明 / ProtectedGolden / P1-6 隐私六门 / Proposal Store / O-4 gray 只读与 Stage2 封闭 / O-5 语言治理 / rollout 状态机与故障注入 / P1-4 机器完整性凭据复用）
- Production defaults (0.4.0): `canonicalTighteningAutoPromote=false`, `canonicalEquivalentAutoPromote=true`, `canonicalRelaxationAutoPromote=false`（硬常量，配置 true 记录 `configRelaxationTrueIgnored` 后忽略）, `grayObservationAutoPromote=true`, `humanApprovalRequired=false`, `externalSigningServiceRequired=false`, `machineIntegrityCredentialRequired=true`, `grayWritesMemoryEntities=false`; Stage 2 explicit gate 恒 false；0.4.0 不接真实模型。

## 1. 模块布局（U3 临时 K=25，不宣称 FREEZE-LAYOUT）

所有新增运行时 `.ts` 均位于 `packages/memory-runtime/src/sidecar/evidence/lexicon/`，sidecar 根新增 `.ts` = 0。

U3 新增 7 个模块（在 U2 K=18 基础上）：

1. `direction-classifier.ts` — `computeStructuralProof`、三类封闭变换、消费者方向/极性表、O-2 P2DB 结构输入哈希、双方法等价见证指纹校验、ProtectedGolden 59 向量独立门（运行时校验 `cf490b5f…` 向量哈希）。
2. `proposal-gate.ts` — proposal schema（Ajv + 纯 JS 全量执行）、固定准入顺序、递归隐私键黑名单（深度≤32）、`redactB1` 原样不变硬门、单 token/atom 硬门、多词短语拒绝、`impactHint` 39 类/50 规则码闭集、点分命名空间/`entry.auto.<proposalId前缀>` 白名单、持久化净化。
3. `proposal-store.ts` — 控制面本地持久化 store（gzip 分段，单段未压缩 ≤1 MiB，live ≤32 MiB，压缩磁盘 ≤16 MiB；读路径复用 U2 `gunzipBounded` 流式 16 KiB chunk，禁 `gunzipSync`；原子 temp+rename 0600/0700；TTL/GC/maxItems/maxPerDedupKeyItems=1/maxAdmissionsPerDay=512；失败/冷却/隔离提案同等约束；无源句正文/原始 surface，仅 hash/引用/计数）。
4. `rollout-state-machine.ts` — 仅 import `node:fs` 与 `node:path`（只写自身 state.json）；shadow → canary 10/100/500 → active；三级凭据+proof 复核；回滚前无条件目标完整性验证；129 cohort 溢出 fail-closed 且全局计数不漏计；8 组立即触发器；熔断退避/half-open 1 probe/7 天健康重置；冷却 24h/隔离 7d/上限 8192；`restoreFromDisk` 完整性门；T5 存储零改写。
5. `gray-governance.ts` — `GRAY_WRITES_MEMORY_ENTITIES=false`、纯只读 frozen `computeGrayObservationHints`（仅 4 字段，无 output/permit/explicit/verified）、Stage 2 白名单与 explicit 恒 false、gray 语言白名单 fail-closed。
6. `self-learning-proposer.ts` — 内存沙箱 proposer（源句仅局部变量即用即释，proposal JSON 仅 hash/引用/计数；LCS≤16 仅辅助信号不声称零泄露）、offline deterministic adapter（0.4.0 不接真实模型）、gray observation-cue 版本哈希链更新（不写 MemoryRecord/Detail/graph/outbox）。
7. `self-learning-daemon.ts` — proposer/沙箱/daemon 控制面编排、默认策略矩阵、P1-4 凭据/回滚目标校验 hook 复用（强制内置 Ajv + 必填 `recomputeProofHash` + 结构证明重跑）。

临时计数：K=25，`86+K=111` 个 sidecar `.ts`，`4*(86+K)=444` 个 emitted dist 文件；最终布局冻结仍留待后续 FREEZE-LAYOUT。

## 2. G-U3 证据摘要

所有 JSON 证据由 `node scripts/evidence/u3-verify-self-learning.mjs` 从真实构建 `dist` 运行生成；Jest/差分/verify manifest/clean-archive 由独立脚本生成，计数以最终树为准（见 `u3-verification-summary.json`）。

| 门 | 报告 | 结果 |
|---|---|---|
| G-U3-1 T2 gray 非干扰 / O-4 封闭 / O-5 语言治理 | `g-u3-1-t2-gray-noninterference-o4.json` | 14/14 通过 |
| G-U3-2 P1-6 六隐私门 + impactHint/字符串闭集 + Track B P1-4/P1-5/P2-1 负例 + Track A P2-1 枚举/AST/表面 minItems 对等 | `g-u3-2-privacy-six-gates-impact-hint.json` | 22/22 通过 |
| G-U3-3 T1 三类封闭变换 + ProtectedGolden 59/59 + 22 反例 + Track A P2-4 默认显式双见证 | `g-u3-3-t1-closed-transforms-22-counterexamples-protected-golden.json` | 13/13 检查通过；22/22 反例 rejected 且 autoPromoteAllowedEffective=false；ProtectedGolden 59/59 |
| G-U3-4 Proposal Store + 状态机 8 组故障注入 + 129 cohort + restore + T5 零改写 + Track B 负例 + Track A P1-3 真实 HMAC restore + delta P2-2/P2-3 | `g-u3-4-rollout-state-machine-fault-injection-storage.json` | 35/35 通过 |
| G-U3-5 P1-4 0600 HMAC + 强制 Ajv + 必填 recomputeProofHash + 跨包复制拒 | `g-u3-5-p1-4-credential-0600-hmac-ajv-proof-rerun.json` | 14/14 通过 |
| 布局/保护边界/热路径纯度 + 诚实 N1 台账 71/71 校验 | `layout-verification.json` | 7/7 通过 |
| 差分 13/13 零回归 | `differential-verification.json` | 13/13 通过（fresh 真实执行：exit 0、generatedAt 新鲜、13/13 reportSha 与当前文件一致） |
| Jest（含 U3 新增） | `jest-verification-summary.json` | 272/272 通过（existing 175 + verify-runner 11 + integration 27 + U2 20 + U3 39） |
| verify runner repo + clean archive | `verify-memory-extraction-manifest.json` / `clean-archive-verification.json` | exit 0，dirty=false，111 source / 444 dist files，static gate 4/4 |

### Track B 评审 P1/P2 修复（追加 commit）

- P1-1：`npm run lint` exit 0（原 21 errors 全部清理，无规则禁用/掩盖）。
- P1-2：`u3-verify-differential.mjs` 每次运行前删除旧 u2 报告，要求子进程严格 `status===0`（timeout/signal/null 一律 fail）、`generatedAt >= 本次启动时间`、13/13 script exitCode=0 且 `reportSha256` 与当前报告文件逐一匹配；`u3-build-evidence-summary.mjs` 同步强制校验 freshness 与 13 份 sha。
- P1-3：`sanitizeProposalForPersistence` 改为严格白名单重建（closed enum/hash/计数/引用；`provenance.modelDigest` 仅存 sha256 安全形式；`delta` 只存 surfaceHashes/surfaceCount/newEntryHash，不存 newEntry/surface 原文；modelAdapter 的 impactHint 也先按闭集过滤）；失败提案落盘扫描无秘密正文/surface。
- P1-4：`requireCanonicalRedactionUnchanged`、`allowMultiWordLearnedSurfaces`、`requireMachineIntegrityCredentialOnNonBuiltin` 等硬门不可配置关闭；`resolveHardenedProposalLimits` 合并 full budgetPolicy 后调用 `validateBudgetPolicy`（Ajv+纯JS），并对 TTL/配额/段大小等硬钳制；`validateBudgetPolicy` 增加 proposalStoreLimits 硬上限校验（允许更严、拒绝弱化）；store/gate/applyGray 共用并 fail-closed。
- P1-5：canonical proposal 缺 base/candidate packs 时 gate 报 `CANONICAL_STRUCTURAL_PROOF_REQUIRED`；store 不再信任 caller `gateResult`/`skipGate`，始终自行重跑 gate，缺 packs/证明一律拒绝（rejected，不 admitted）。
- P1-6：状态机 `normalizeCandidate` 强制顶层 `compositionHash === composition.compositionHash`，校验 packRecords 形状与 seed 身份绑定，拒绝 `CANDIDATE_COMPOSITION_HASH_MISMATCH` / `CANDIDATE_SEED_COMPOSITION_BINDING_MISMATCH`；晋升 active/anchor 写入经 hook 验证的同一 `ctx.candidateHash` 并断言内层一致。
- P2-1：纯 JS `validateEntryPure` 增加 newEntry 嵌套对象 exact-key 校验，字符串白名单按 newEntry 路径分派；`ajv:false` 拒绝 `match.nested` 等未知嵌套字段，gate⇒Ajv 对等。
- P2-2：状态机构造器仅接受与合同精确默认等价的 `rolloutPolicy`（含 schema/policyVersion/all sections 全字段），任何弱化/额外键抛 `ROLLOUT_POLICY_INVALID`。
- P2-3：daemon 始终传 `grayObservationLanguages`（缺省空 allowlist fail-closed）；gray 分支缺 `baseGrayPack` 返回 `GRAY_BASE_PACK_REQUIRED` 且不写 admitted/stored 伪成功。

### Track A 评审 P1-3 + P2 修复（同一追加分支）

- P1-3（restore 完整性）：`RolloutStateMachine.materializeVerifiedTarget` 非 seed 分支不再拷贝磁盘 `packRecords`/`grammarVersion`/`grammarHash`：要求官方 hooks 返回经验证 packs 推导的 `verifiedComposition`，磁盘 target 的 `packRecords` canonical 形态与 grammar 字段必须与验证结果完全一致，否则 fail-closed 回退构造器 seed 且不写盘；seed hash 字符串 + 伪造 packRecords 直接 `SEED_COMPOSITION_BINDING_MISMATCH`。`createP14ActivationHook` 从 `candidatePacks` 重算 canonical `activeCompositionHash`（规范排序 + parserSemanticsHash + mergeSemanticsVersion）并绑定 `context.candidateComposition.packRecords` 与 hash；`createP14RollbackTargetHook` 从 `targetPacks` 重算并绑定 target packRecords/hash，`allowSeedExemption` 仅在同时具备 seed hash 与 config seed packs/records 证据且 target 记录严格等于 seed 记录时生效（不再单独信任 `targetKind`/hash 字符串，缺失证据或伪造记录 fail-closed）。`restoreFromDisk` 成功路径如实报告 `persistedFileOverwritten`（crash 恢复写盘为 true；非 crash 恢复不重写磁盘为 false），失败路径始终零写盘；真实 0600/0700 key + 真实 HMAC + 官方 hooks 零桩负例覆盖非 seed packRecords/grammar 篡改、crash anchor 篡改与 seed hash 伪造绕过，断言 disk sha/mtime/size 不变。
- P2-1：纯 JS `validateEntryPure` 补齐 entry polarity/role/kind、match mode/normalization/boundary/joinerPolicy/maxTokenSpan、tokenization strategy/glueClass、provenance 闭枚举、categoryBindings 及嵌套对象 exact-key/边界校验，`ajv:false` 与 Ajv 对等。
- P2-2：`ProposalStore.safeFailureReason` 不再保留任意自由字符串，仅存储固定 `PROPOSAL_GATE_REJECTED:<sha256前16>`；`skipGate:true` 仅允许显式 rejected/cooldown/quarantined 终态，绝不产出 admitted，`recordRejected` 任意 reason 落盘经磁盘扫描无原文。
- P2-3：`u1-verify-static-gate-nonweakening.mjs` 改为与共享的授权 U3-migrated 测试 pin `AUTHORIZED_MIGRATED_STATIC_GATE_TEST_SHA256=5a36ff8f…`（`u1-verify-lib.mjs`，与 `u1-verify-protected-and-layout.mjs` 同源）比对 `staticGateTestFileSha256MatchesAuthorizedPin` 并纳入 pass；不读取可写 N1 台账作为自证；fresh differential 13/13 重新生成全部报告并刷新内嵌 reportSha。
- P2-4：`computeStructuralProof` 的等价类 `requireExplicitWitnesses` 默认严格 true：未显式提供 ≥2 种方法且各自 64hex fingerprint 校验通过即拒 `fingerprint_witness_missing`；正例与证据均显式提供双见证，CE13 反例继续 fail-closed。

### Track A delta P1-1 + P2 修复（追加 commit）

- P1-1（N1 历史证据恢复）：`docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json` 与 `n1-verification-summary.json` 恢复为诚实 N1 版本（base `a6db6bc3` 的 71 项 `changedFiles`、`u2Refresh`、`nonGoalBoundaries`、原 N1 `evidenceCommitSemantics` code `f5ef8af6…` / verifyManifest `24d1f12e…`、clean-archive commit `f5ef8af6…`）；U3 计数仅写入新增 `u3Refresh` 子对象（K=25/111/444）。71/71 项 `sha256AfterN1` 与 N1 tip `ca48adbe4a2a6682ba98ed07ca053c680389cdb7` 对应 git blob sha 精确匹配，并在 `layout-verification.json` 记录台账/摘要 sha 与 71/71 校验结果。
- 静态门 pin：`u1-verify-static-gate-nonweakening.mjs` 不再读取 N1 台账；改为与 `u1-verify-lib.mjs` 导出的共享授权 migrated pin `5a36ff8f…` 比对（与 `u1-verify-protected-and-layout.mjs` 同源），字段 `staticGateTestFileSha256MatchesAuthorizedPin` 纳入 pass；在恢复后的诚实 N1 台账上 fresh 运行 exit 0 / A/B 6/6 / MatchesAuthorizedPin=true。
- P2-1（delta 残余）：`validateEntryPure` 补 `newEntry.surfaces minItems>=1`，`blockerSpec.condition` 与 `template.pattern` 递归 AST 纯校验（op 闭枚举、required args/params、params exact-key、ref/ints/flags/min/max/slot 类型与枚举、未知字段拒绝），`ajv:false` 与 Ajv 对等。
- P2-2（纵深硬化）：`materializeVerifiedTarget` 在任一 hook 的 `verifiedComposition` 抽取失败（failures 非空）即 fail-closed，不再因另一侧成功而返回 ok；`resolveSeedEvidence` 的 `seedPackRecords` 分支要求规范化 records 严格等于内置 seed records 且 `computeActiveCompositionHashFromRecords(records, parserSemanticsHash, MERGE_SEMANTICS_VERSION)===seedHash`，错配 fail-closed。
- P2-3（连续性）：已验证组合将 HMAC 绑定的 `parentHash` 持久化于 `activeComposition`/`lastVerifiedStableAnchor` 的 `declaredParentCompositionHash`，`restoreFromDisk` 将其传入官方 activation/rollback hooks（`targetDeclaredParentCompositionHash` 优先），非空 `parentHash` 凭据晋升后重启恢复成功；旧无 parent 字段状态保持兼容；补真实 HMAC 晋升→重启恢复测试。
- Track B P2-4：`requireExplicitWitnesses:false` 兼容 opt-out 保留（默认严格 true，仅显式关闭时启用旧自动见证路径），记录为 accepted non-blocking。

- Windows CI：U3 测试/证据中的 POSIX 0600/0700 mode 等值断言按 Chief 裁决 CD-U2-WIN32-POSIX-MODE-20261228 平台化（仅 `process.platform !== 'win32'` 断言 mode bits；win32 保留文件存在、无 tmp 残留、原子写内容、隐私净化、state 字段、keyId/32B/HMAC/loader、T5 witness 零改写等全部其它断言）；生产运行时 POSIX mode 校验逻辑未改动。

### 关键诚实边界

- T1 只保护授权不增殖（`direct` 不新增），不保护 recall 可用性；recall 误伤由 cohort/配对 direct 率/回滚预算独立保护；ProtectedGolden 是独立测试样本回归门，不是 T1 全称证明。
- LCS≤16 仅为辅助信号，不声称“零泄露/全域无信息泄露”；主边界是 `redactB1` 原样不变、单 token/atom、禁多词短语、沙箱即用即释与仅 hash 落盘。
- P1-4 凭据为本地 0600 HMAC 机器完整性凭据，不是 TPM/硬件/远程证明，也不构成来源认证；同 OS 用户/root 完全控制不在防御范围；哈希链仅提供审计一致性与防意外损坏。
- U3 未开启 Stage 2 explicit gate、未接真实模型、未改 4 冻结 docs / 4 fixtures / 10 保护文件 / KEEP 字符串 / 0.3.x wire/outbox/AB / `B1_CAPABILITY_RELEASE_GATE=false` / package pins / ci.yml；未动 holdout/vault/GitHub 凭据；未开 PR/merge。
