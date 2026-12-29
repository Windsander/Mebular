# 0.4.0 Unified Lexicon — FREEZE-LAYOUT（最终模块布局与计数冻结）

- 状态：**FORMAL_FROZEN_LAYOUT**（`status: final-frozen-layout-v1`，`freezeDate: 2026-12-29`）
- 合同依据：`docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md` §1.1 第 7–9 步、§11.3、§13 G2/G3、§16（sha256 `9878b3ad…`，字节未改）。
- 正式布局权威：`docs/design/0.4.0-unified-lexicon/freeze-layout/frozen-module-manifest.json`
  - `manifestSha256` = `e706d39f418721490a0578cfc5e680627d4325b89181159c2eb73854722a6d4d`（自排除规范哈希：对 manifest 去掉 `manifestSha256` 与 `w2Rev8ResignInputs` 后 canonicalJsonStrict 求 sha256，无自指矛盾）。
  - 文件字节 sha256（含派生 W2 投影）由 `freeze-layout-verification.json`、`w2-rev8-resign-inputs.json` 与 verify runner pin 记录。
- 历史输入：`scripts/evidence/frozen-module-manifest.preview.json` 仅保留为 U3/pre-freeze 历史输入（temporary K=25），**不再作为最终布局权威**。历史 U1/U2/U3 报告中的 temporary 描述保留不篡改；正式冻结一致性由本目录验证证据说明。

## 1. 冻结树与提交自指语义（runtime code tree vs evidence commit）

- 运行时冻结树：`finalFrozenBaseCommitSha = frozenRuntimeCommitSha = 74d09bc7917e5aa86a1c01aae56782c8f65e1791`（origin/main = U3 PR #430 merge main），`gitTreeSha = frozenRuntimeTreeSha = 16406bed283286c311e04d8c60c6ba330c39af3a`。
- FREEZE-LAYOUT 不修改任何运行时/测试业务逻辑，不新增运行时 `.ts`；只在冻结树之上增加 manifest/scripts/docs/whitelist/evidence。因此正式证据提交（evidence commit）是冻结运行时树之后的一个非运行时提交，**无法在 manifest 内嵌入自己的 commit SHA**。
- `evidenceCommitSemantics` 明确：W2 rev8 重签应引用 Chief `session.send` 报告的最终 FREEZE-LAYOUT 证据 commit/tree，同时校验 runtime/test 切片相对 `frozenRuntimeTreeSha` 字节未变、K/111/444/root 45 不变。`freeze-layout-verify.mjs` 在仓库历史可用时从 git 对象强制验证该切片零差异；clean archive（无历史对象）由 verify runner 的 manifest 文件 sha pin 与文件树哈希校验兜底。

## 2. 冻结结果（真实冻结树实测）

| 项 | 值 |
|---|---|
| K（`packages/memory-runtime/src/sidecar/evidence/lexicon/*.ts`） | **25** |
| frozen sidecar `.ts` 总数 | **111 = 86 + K** |
| emitted dist sidecar 文件总数（js + d.ts + d.ts.map + js.map） | **444 = 4 × (86 + K)** |
| dist `.js` / 源码 `.ts` | **111 / 111** |
| sidecar 根目录 `.ts` 数 / 新增 | **45 / 0**（与 `5f55d1d3` 基线相同） |
| 公式族历史检查点 | K=13→99/396；K=17→103/412；K=18→104/416；最终 K=25→**111/444** |
| 证据计数 Jest 套件 / 测试 | **15 套件 / 272 tests（175+20+39+11+27，0 failed/pending/todo）** |
| 全仓 Jest 测试文件 sha 覆盖 | 443 个 `**/tests/**/*.test.{ts,mjs}` 文件 sha256（超出 15 套件范围的套件不签计数） |
| 10 保护文件 / ledger | sha 逐一匹配，ledger `82e6c047…`；`role-policy` `29cf26ad…`、integration `3fa9bf2b…`（反向投影 `45451412…`） |
| 保护文件组合 root | `b6a8564e68da65dda116e1d7309c7dbbdf78729ff6086c2604ced8e34b2c7e32` |
| 4 冻结 docs / 4 fixtures / package+lock+ci pins | 全部字节未变 |
| `contractV4Sha256` | `9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8`（188,621 bytes） |
| N1 诚实迁移台账 | `docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json` sha `e29d9642…`；71/71 `sha256AfterN1` 与 N1 tip `ca48adbe…` git blob 精确匹配；`u2Refresh`/`u3Refresh` 与历史 `evidenceCommitSemantics` 保留 |
| `namingMappingTableSha256` | `32d95a704a1aa5ed6da6c72db54c6f2c344d0d03e58146ebbadc6ac654ec38c6`（215 符号/189 重命名/26 保留/0 冲突） |
| N1 受保护 manifest | `scripts/evidence/n1-protected-manifest.mjs` sha `f4cbdd57…` 未改 |
| 外部 G0-H pin 迁移台账摘要 | 冻结合同 manifest 记录 `7ca04a98…`（G0 归档非仓库文件；仓库内 N1 完成态台账见上） |

Jest 计数口径：15 个被证据计数的套件在干净树上真实运行（`--runInBand --json`，原始 JSON 留在仓库外），按 Jest `assertionResults` 的 executed 计数（passed+failed+pending+todo）逐套件冻结；全部通过且 0 failed/pending/todo；跨平台（Linux/macOS/Windows）testMatch 与测试源码一致，POSIX mode 断言按 `CD-U2-WIN32-POSIX-MODE-20261228` 平台化但测试数不变。逐套件计数与 sha 见 manifest `jestCounts` / `perJestSuiteFileSha256AtFrozenTree` / `expectedJestCounts`。

## 3. W2 rev8 重签输入

- `frozen-module-manifest.json.w2Rev8ResignInputs` 为实际值包（8 项输入全部填实值，无占位描述）。
- `w2-rev8-resign-inputs.json` 为同源派生文件，额外记录 manifest 文件字节 sha256，便于 W2 直接引用。

## 4. 复现与验证

```bash
# 生成（需先 npm run build；Jest 计数来自干净运行 raw json 或 --run-jest）
node scripts/evidence/freeze-layout.mjs --jest-json /path/to/jest-15.json
# 独立验证（从 git 对象/真实树重算 manifest 全部哈希/计数/路径/保护文件/N1 71/71/合同 sha）
node scripts/evidence/freeze-layout-verify.mjs
```

验证输出：`docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-verification.json`（含与 U3 布局/计数一致证明及历史 temporary 描述保留检查）。

## 5. 冻结后 in-place 硬约束（PR-4 / B1b）

FREEZE-LAYOUT 之后新增运行时 `.ts` 模块数必须为 **0**：`EvidenceSegmenterPort` 接口与默认窄 adapter 必须原地放入已冻结既有 `.ts` 模块内部；不得改变 K=25、`86+K=111`、`4*(86+K)=444`、sidecar root 45 与 sidecarRootNewTsFilesCount=0。任何新增运行时 `.ts` 都会触发 verify runner / `freeze-layout-verify.mjs` 停止线。
