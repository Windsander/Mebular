# W1-F · 内部完结审计

**日期**：2026-12-09
**审计人**：Chief（独立重放 + 全量矩阵 + 文档/提交核对）
**签字口径**：scoped internal audit PASS；不是完整四臂/质量/official 完成。

```text
W1-F: scoped internal audit PASS
W1: partial / internal acceptance complete
fourArm: incomplete / blocked
explicit: blocked
quality / official / defaultOn: not approved
```

## 1. 提交链

W0 事实基线：

```text
23a9c710 docs(0.4): record W0 memory baseline and true-none contract
```

W1 分支 `feat/0.4-read-governance`：

```text
8ee93bee feat(memory): propagate lexical relevance and provenance (W1-A)
4249b0ff feat(memory-runtime): merge query/search retrieval provenance (W1-B1)
354c935e feat(memory-runtime): add opt-in candidate quality gate (W1-B2)
0b7492d0 test(acceptance): add W1-C internal wiring harness (partial)
8a8e25c0 test(acceptance): add W1-D single-domain acceptance
13c05cd8 docs(quality): consolidate W1 internal acceptance evidence
```

W1-E 文档已在 `13c05cd8` 中提交。当前审计只新增本文档。

## 2. 测试矩阵

### 主工作树

```text
tests/acceptance
packages/memory-runtime/tests/sidecar
tests/mcp/memory-capability-http.test.mjs
tests/memory/lexical-integration.test.ts
tests/hermes/HermesMemoryProvider.test.ts
--runInBand

50 suites / 714 tests passed
```

### 独立重放

从 `13c05cd8` 创建独立 detached worktree，只使用干净源码 + 共享依赖目录；先 `npm run build` 生成被 gitignore 的 dist，再运行：

```text
tests/acceptance
6 suites / 23 tests passed
```

结论：W1-C/W1-D 及 W1-A/B acceptance 可在非作者 worktree 重放；验收依赖为真实 core/capability HTTP/sidecar HTTP，不是 mock。

## 3. 无 mock / 无伪实现审计

- 生产路径未发现 mock provider、fake MemoryService/GraphStore、fixture 特判或 expected-ID 查表；
- `mock/fake/stub/placeholder` 搜索命中仅为配置 UI placeholder、注释或既有非 W1 文档；
- W1-C/W1-D 的 test host/adapter 明确标为 test-only，不作为产品 host 证据；
- `explicit-scripted` 明确 `driver: scripted` / `agentAutonomy: scripted` / `qualityEvidence: false`，不算真实 explicit；
- 未修改官方 eval、fixture、lock，也未事后重写 result。

## 4. 公共契约与默认行为

- 公共 MCP 工具清单/参数未改；`packages/mcp/src/tools.mjs` 不在 W1 diff；
- `score`/`why`/`relevanceKind`/`retrievalChannels` 语义已写入 `docs/design/0.4.0-memory-score-contract.md`，均为可选展示/事实字段；
- `candidateQualityGate` 默认 `enabled=false`；W1-D/W1-C baseline 均保持 off；
- `low_score=0.35`、planner、domain policy、lifecycle、sync、outbox、graph/event/task wire 未改；
- 未扩自动捕获，未引入 default-on；
- 0.3.9 保持冻结。

## 5. 已证明的内部范围

- 词法 relevance/provenance 从 core 到 capability/sidecar 的事实传播；
- query/search 同 ID 事实合并，不改变默认 final/selection；
- candidate gate 默认关闭，显式开启时可解释过滤；
- none 的 test-host negative-control、baseline/candidate 的真实 sidecar HTTP、explicit-scripted 的真实 capability HTTP；
- 单 task domain 的 silent、撤销、同 run 确定性、namespace/detail/trace 隔离、auto 显式工具调用 0。

## 6. 未完成 / blocked

- 真实 `explicit`：真实 host/model session 自主调用 memory tools，仍 blocked；
- four-arm benchmark / quality 收益 / held-out / judge 冻结；
- 产品级 none（当前只是 test-host negative-control）；
- official judge / leaderboard / MemoryArena 701/4,850；
- 300 same-domain / 10k；
- 跨进程/跨重启确定性；
- 撤销后的 `/detail`、detail cache/outbox、Other/多授权 domain；
- canonical default-on、MERGE、observed-time、A5c。

## 7. 审计命令与限制

```bash
# 主矩阵
node --experimental-vm-modules node_modules/jest/bin/jest.js \
  tests/acceptance packages/memory-runtime/tests/sidecar \
  tests/mcp/memory-capability-http.test.mjs \
  tests/memory/lexical-integration.test.ts \
  tests/hermes/HermesMemoryProvider.test.ts --runInBand

# 独立源码 worktree
npm run build
node --experimental-vm-modules node_modules/jest/bin/jest.js \
  tests/acceptance --runInBand

# 生产 mock/fake/fixture/expected-ID 扫描
rg -n "\b(mock|fake|stub|placeholder)\b|expected[-_ ]?ids?|fixture" \
  src packages/mcp/src packages/memory-runtime/src \
  --glob '!**/tests/**' --glob '!**/dist/**'

git diff --check
```

限制：

- 独立重放使用干净源码 worktree，但共享主 checkout 的 `node_modules`，并重新执行 `npm run build` 生成 gitignored dist；不是 `npm ci` 的全新依赖安装。
- 生产扫描命中仅为注释、配置 placeholder 或既有非 W1 文档；没有生产 mock/fake provider、fixture 特判或 expected-ID 查表。
- `fragment.id` 随机，确定性只声明同 fixture/run 内稳定；跨进程/重启不声明。

## 8. 审计结论

**FAIL 项：无。**
**BLOCKED 项：真实 explicit、产品 none、四臂/质量/official、300/10k。**

本轮可以签字确认：

> 已声明的 W0/W1 内部范围真实完成，测试可在独立 worktree 重放，未发现生产 mock/伪实现，默认行为未被开启。

但不能签字确认：

> 完整四臂、Agent 自主 explicit、质量收益、official/MemoryArena、300/10k 或 default-on 已完成。

W1-E/F 的内部收口完成；W2/W3 不因本轮审计解锁。
