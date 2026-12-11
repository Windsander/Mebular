VERDICT: PASS

**审查目标：`81a0d3a53f941debba6dd4ba2d43b64774f5b97c`（parent `ec91368c3ed3041db7cbfae43ac685e31d96f30b`）。**

**本 verdict 取代针对 pre-fix `f0012894` 的 BLOCKED 版本（其文件 SHA-256 为 `f80af951fbc47518e8ad183153b37f08bf7026d7ebc292f997de0f8c5431d0f5`）。唯一 P1 已由本提交关闭。**

- **P0：无。**
- **P1：无。**
- 本验收只判断既定 candidateQualityGate 移除及后续注释修复的实现、回归与证据，不重新讨论移除决策，不构成质量声明。

## 1. P1 修复的 commit-fixed 核验

`81a0d3a5` 是单 parent 提交；`f0012894` 是其 ancestor。`ec91368c..81a0d3a5` 仅修改 `packages/memory-runtime/src/sidecar/recall.ts`，numstat 为 **1 insertion / 1 deletion**，完整变化只有：

```diff
- * candidate quality gate 与默认公式共用同一事实来源。
+ * 默认公式与输出事实共用同一来源。
```

`scoringFactsOf` 函数体及所有 executable logic 未改，没有其它产品、配置、测试、文档或协议变化。`git diff --check ec91368c..81a0d3a5` 退出码 0。

对固定 `81a0d3a5` tree 分别搜索自然语言 `candidate quality gate` 和精确模式 `candidateQualityGate|quality_gate|candidate_quality_gate`，`src packages` 均为 0 matches。原 `recall.ts:1491` P1 因此闭合。`legacy_candidate_gate_ignored` 仍仅存在于预期的配置兼容代码/测试中，不匹配上述功能模式，不会重新启用 gate。

## 2. 整体移除结论的继承证据

原 W1-B2 `354c935e` 保留在历史；`f0012894` 的既定 10 文件移除已由本审查完整验收。除此前一处注释残留外，功能与兼容性证据均为 PASS，而 `81a0d3a5` 只改该注释，因此这些证据继续适用于最终产品树：

- gate 类型、默认值、normalization、实现、调用、`quality_gate` silence 与 `candidate_quality_gate` warning 均删除。
- 旧 camelCase/snake_case 配置只产生 `legacy_candidate_gate_ignored`，不 throw、不进入 normalized config、不重新启用过滤。
- enforced planner 获得完整 otherwise-eligible window；`low_score=0.35` 保留。
- W1-C 真实 core → capability HTTP → sidecar `/context` 回归证明 `[0.35,0.5)` 候选未过滤、`mustSpeak=true` 且同一 source 最终 injected。
- W1-A/B1 相关测试通过；public MCP 无 surface diff，surface parity 11/11；planner/domain/lifecycle/sync/outbox 无非预期改动。
- B3/B4 evidence、frozen 与历史结论未被 removal/fix 修改，本审查未运行 B3/B4。

## 3. 本次独立测试与静态检查

针对 `81a0d3a5` 的 comment-only 修复，本轮独立执行：

- `git diff --check ec91368c..81a0d3a5`：退出码 0。
- `npx eslint packages/memory-runtime/src/sidecar/recall.ts`：退出码 0，0 errors / 0 warnings。
- `npm run check:cleanliness`：退出码 0，0 errors / 0 warnings，orphans=0。
- `npm run check:docs`：退出码 0，7/7 PASS。
- config + recall Jest（`--runInBand --no-cache --silent`）：退出码 0，**2 suites / 71 tests passed**，8.532s。

当前 HEAD `52a6228e` 是 `81a0d3a5` 之后的 review/record 文档提交；`81a0d3a5..HEAD` 不含产品变化，因此在当前 HEAD 执行的产品测试和搜索与 `81a0d3a5` 产品树一致。

此前已在 `f0012894` 独立重跑指定 W1-F 矩阵 **50 suites / 709 tests**、W1-C **5**、W1-D **6**、build 和 surface parity。由于 `81a0d3a5` 只有一行注释变化，本轮未无必要重跑这些全矩阵、W1-C/W1-D、build 或全仓测试/lint；上述继承关系是本 PASS 的明确证据边界，不伪称为在 `81a0d3a5` 重新取得的全量运行结果。

## 4. 工作树与质量边界

本轮只看到 old-leader review 被外部过程修改；本高参未读取、采纳、修改或删除它。本次仅更新 `w1b2-removal-review-high-advisor.md`，由 Chief 后续提交；不声称其它文件或整个 Git 工作树 clean。本审查未修改产品代码，未 commit、push、创建 PR 或 merge。

B4 仍为 internal、non-official、one-run-per-arm、**NO SIGNAL / underpowered**。移除 gate 和清理注释不证明质量收益、无害、等效或 default-on；official、真实 explicit host/model、多授权/Other domain 和外部多版本 MCP 客户端兼容边界不变。

**最终结论：`81a0d3a5` 精确关闭唯一 P1，最终 candidateQualityGate 移除的实现、兼容性、回归与证据链通过；P0/P1 无，PASS。**
