VERDICT: BLOCKED

**审查目标仅为 `9fe37ec46ecb1c42d6c96b0fa08fd6bd359d6c37`。**
- **attempt-2 执行有效性：PASS。**
- **primary 配对统计与 frozen-rule `NO SIGNAL`：PASS。**
- **原提交的证据包/报告整体签收：BLOCKED。** 后续 `f7b8d698`、`6b63668a` 及其他修正不在本次验收范围内，不能倒签原提交 PASS。

## 已通过的执行与统计核验

两臂均为既有真实 MemoryArena 任务，19/19 papers、71/71 tasks、22/22 checks 通过；任务、query、ground truth 与顺序一致。未发现 synthetic items、B2/B3 fixtures、expected-ID/answer lookup、事后阈值调参或 default-on。attempt-1 candidate 确为基础设施中止，partial 数据未进入主分析；attempt-2 双臂 fresh rerun，transport retry 与 attribution 检查同等应用。

从原始逐任务结果独立复算：baseline 44/71、candidate 42/71；both-pass 36、both-fail 21、candidate-only 6、baseline-only 8；delta = -2/71 = -0.0281690141；exact two-sided McNemar p = 0.79052734375（报告值 0.7905273438）。依冻结规则，**NO SIGNAL 正确**。负向点估计不是 negative signal，更不证明等效、无效应或无害。

Candidate 有 7/71 gate-warning wraps，baseline 为 0/71，足以证明 gate 实际启用。两臂 production store before/after 相同，live 0.3.7 未被实验写入或切换。结果提交中的 analyzer/finalizer 后改未改变 pairing、pass/fail、discordants、McNemar 或 signal rule。

## 剩余 P0 / P1

**P0：无。**

**P1-1 — clean archive 不自包含。** 对 `9fe37ec4` 的干净 `git archive` 复算：`SHA256SUMS` 列 116 项，但 archive 仅有 104 个 listed payload 文件（不计 manifest 自身），缺 12 个日志：attempt-1/attempt-2 两臂各自的 `env-server.log`、`runtime-adapter.log`、`subset-eval.log`。现存文件 `mismatch=0`、`unlisted=0`，原始结果和主统计证据仍在，因此这不推翻执行或 NO SIGNAL，但阻塞证据包直接验收。

**P1-2 — 质量推断明显低功效，原主结果披露不够直接。** 每臂一次、无 repeats、只有 14 个 discordant pairs，未预设 MDE、目标功效或 run-level 方差设计；任务还是既有 internal set，而非 fresh unseen holdout。Attempt-1/2 baseline 的 official summary 从 8/19 变为 11/19，task-micro 从 41/71 变为 44/71。两次运行不是受控重复，不能把差异全归因于 judge，也不能据此估计稳定方差；但它足以说明单次快照的不稳定性风险。“within noise”缺少重复实验或方差估计支撑，应改为“效应未被统计解析，精度与跨运行稳定性未知”。

**是：在任何质量收益、无害、等效/非劣或 default-on 声明前，必须先做看结果前预注册、具有功效的 repeated-run 实验。** 应预先固定 primary endpoint、重复数、MDE/功效、run 与 paper cluster 分析、agent/judge 配置、transport failure 规则及独立 holdout；无害/非劣还需预设可接受界值。不能用“不显著”替代这些证据。本审查不启动该实验。

## 必须保留的精确边界与描述修正

- `overall_average_passrate` 的官方 `eval.py` 定义是每篇 paper 最后一个已选 subtask 的 `is_correct` 所形成的 paper-success 均值，不是通常理解的“每篇全部任务通过率宏平均”。它只作 descriptive；primary NO SIGNAL 完全来自 71-task pairing，不受该说明问题影响。
- 应写“7 个 gate-warning wraps”，不要暗示 7 个都完全静默；其中只有 1 个完全 `quality_gate` silent/zero-block。这不改变 gate-active 结论。
- Judge 是 internal deepseek-flash、temperature 1，经官方 env server/eval.py；agent 为同模型家族、temperature 0。它不是 official leaderboard judge。
- 本结果仅是 internal、non-official、one-run-per-arm snapshot。不证明 official MemoryArena/leaderboard 表现、一般记忆质量、gate benefit/harm、default-on safety、300/10k 或 none/explicit effects。

**最小下一步：先修正并重新打包证据及上述边界，再做独立复核；不要启动 B2b、事后调参或把 NO SIGNAL 升级为质量结论。**
