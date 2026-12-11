# B4 high-advisor final sign-off

日期：2026-12-11
范围：`431e7819157a064ea09fd4aa730f48aac1b3dbb9` 的 docs/evidence-only residual-variance fix。
独立归档校验：`shasum -a 256 -c SHA256SUMS` exit 0。

---

VERDICT: PASS

**验收范围仅为新提交 `431e7819157a064ea09fd4aa730f48aac1b3dbb9`；不倒签 `9fe37ec4` 或 `2f6b7c68`，它们的历史 BLOCKED 判定保持不变。**

## 剩余 P0 / P1

- **P0：无。**
- **P1：无。** 上一轮唯一的 residual-variance P1 已关闭。

## 核验结论

- `2f6b7c68..431e7819` 仅修改 6 个 docs/evidence 文件；未改动 `all_results.json`、`result.jsonl`、`subset-eval.json`、产品代码或 live 配置。
- 无依据的“judge/model variance comparable or larger than the effect”推断已删除。当前仅保留观察到的 attempt 差值，并明确：这不是 controlled variance estimate；agent 运行波动、judge 采样与运维差异的贡献未知；estimate precision 与 cross-run stability 未知。README、FREEZE-MANIFEST、provenance 与 post-run note 口径一致。
- Clean archive 核验通过：106 个 tracked files（含 manifest）、105 项 SHA256SUMS，missing/mismatch/unlisted 均为 0，无 `.log`。
- Primary 结果未变：baseline 44/71、candidate 42/71，四格 36/21/6/8，delta = -2/71，exact McNemar p = 0.7905273438，**NO SIGNAL**。
- Gate 证据与表述未变：candidate 7/71 warnings，其中 1 个完全 `quality_gate` silent，另 6 个仍注入 1–3 blocks；baseline 0/71。
- Future-quality-claim 要求及三份归档 review 均保持不变；高参原 review 哈希仍匹配。

## 精确边界

本 PASS 只签收 **431e 修复版的执行证据、归档一致性、统计计算与披露边界**。结果仍是 **internal、non-official、one-run-per-arm、underpowered、NO SIGNAL**。

它不证明质量收益、无害、neutral/等效/非劣、official/leaderboard 表现、300/10k、default-on safety 或 none/explicit effects，也不自动完成 W1 或解锁后续实验。任何质量声明仍须先满足已写入的预注册、有功效 repeated-run 要求；official 与 default-on 另需各自治理和验证。

本次未重跑实验、未改评分、未启动 B2b 或调参，live 0.3.7 保持不变。
