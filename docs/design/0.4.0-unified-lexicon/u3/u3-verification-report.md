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
| G-U3-2 P1-6 六隐私门 + impactHint/字符串闭集 | `g-u3-2-privacy-six-gates-impact-hint.json` | 15/15 通过 |
| G-U3-3 T1 三类封闭变换 + ProtectedGolden 59/59 + 22 反例 | `g-u3-3-t1-closed-transforms-22-counterexamples-protected-golden.json` | 13/13 检查通过；22/22 反例 rejected 且 autoPromoteAllowedEffective=false；ProtectedGolden 59/59 |
| G-U3-4 Proposal Store + 状态机 8 组故障注入 + 129 cohort + restore + T5 零改写 | `g-u3-4-rollout-state-machine-fault-injection-storage.json` | 25/25 通过 |
| G-U3-5 P1-4 0600 HMAC + 强制 Ajv + 必填 recomputeProofHash + 跨包复制拒 | `g-u3-5-p1-4-credential-0600-hmac-ajv-proof-rerun.json` | 14/14 通过 |
| 布局/保护边界/热路径纯度 | `layout-verification.json` | 6/6 通过 |
| 差分 13/13 零回归 | `differential-verification.json` | 13/13 通过（U1/N1/U2 13 个正式差分脚本全部 exit 0 且报告 pass） |
| Jest（含 U3 新增） | `jest-verification-summary.json` | 260/260 通过（existing 175 + verify-runner 11 + integration 27 + U2 20 + U3 27） |
| verify runner repo + clean archive | `verify-memory-extraction-manifest.json` / `clean-archive-verification.json` | exit 0，dirty=false，111 source / 444 dist files，static gate 4/4 |

### 关键诚实边界

- T1 只保护授权不增殖（`direct` 不新增），不保护 recall 可用性；recall 误伤由 cohort/配对 direct 率/回滚预算独立保护；ProtectedGolden 是独立测试样本回归门，不是 T1 全称证明。
- LCS≤16 仅为辅助信号，不声称“零泄露/全域无信息泄露”；主边界是 `redactB1` 原样不变、单 token/atom、禁多词短语、沙箱即用即释与仅 hash 落盘。
- P1-4 凭据为本地 0600 HMAC 机器完整性凭据，不是 TPM/硬件/远程证明，也不构成来源认证；同 OS 用户/root 完全控制不在防御范围；哈希链仅提供审计一致性与防意外损坏。
- U3 未开启 Stage 2 explicit gate、未接真实模型、未改 4 冻结 docs / 4 fixtures / 10 保护文件 / KEEP 字符串 / 0.3.x wire/outbox/AB / `B1_CAPABILITY_RELEASE_GATE=false` / package pins / ci.yml；未动 holdout/vault/GitHub 凭据；未开 PR/merge。
