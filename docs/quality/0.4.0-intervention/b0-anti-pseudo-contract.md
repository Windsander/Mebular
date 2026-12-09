# 0.4 W1-B0 Anti-pseudo 评测合同

状态：**B0 contract written; B1 corrective PASS (scoped); B2/B3 not frozen**
日期：2026-12-09
前置：W1-F 的 scoped internal PASS 只是 interim，不是完整 W1。用户选择 B，重新打开完整 W1。

**B1 original:** 真实 host/model/MCP 调用成立，但老领导/高参均 BLOCKED：原始 run 有两条临时 fact，且缺少 exact replay command；原报告标签已改为 BLOCKED。
**B1 corrective:** 单条 fact + `XDG_CONFIG_HOME` MCP-only 配置 + exact command/config hash 已执行；老领导与高参均 PASS，边界仅 host-specific explicit-assisted smoke。见 [`b1-explicit-smoke-corrected-2026-12-09.md`](./b1-explicit-smoke-corrected-2026-12-09.md)。
**B0 revision note:** 上述修正发生在 `dad329ac`，是对 B0 的修订，不是对旧 frozen 文案的追溯性通过。

## 1. 本阶段要回答什么

只回答一个问题：

> 在真实 host + 真实模型 + 真实只读记忆工具下，Agent 是否会为了任务需要而自主调用 `memory_query` / `memory_search`；并且 none / baseline-auto / candidate-auto / explicit 四臂能否产生可审计、可重放、非伪实现的证据？

B0 不产生 quality、official、300、10k 或 default-on 结论。

## 2. 当前 host 事实（先冻结，不掩盖）

| Host | 当前状态 | B0 判定 |
|---|---|---|
| OpenCode CLI 2.0.29（OpenChamber bundled） | Mebular MCP `mebular` connected；OpenCode plugin 0.3.7 `enabled=false`，原因 `opencode_version_unsupported`（min 2.2.0） | 可用于 **explicit-only / light MCP** 的真实 Agent smoke；不能证明 auto arm |
| Hermes 0.21.7 | Mebular memory provider active（recall/ingest 配置存在） | 可做后续 auto-host 候选；需先验证工具路径、mode 和 W1 代码装载 |
| DSH | 当前未发现可执行 host | 不作为 B1 依赖 |

**硬结论：** OpenCode 2.0.29 的 auto arm 不可用。B2/B3 的 baseline-auto / candidate-auto 不能在这个 host 上用“测试替身”补；必须换到支持版本或 Hermes，否则四臂不成立。

## 3. B1 的最小真实 explicit smoke

### 固定项

- Host：OpenCode CLI 2.0.29，MCP-only（不加载 Mebular auto plugin）。
- Model：`deepseek/deepseek-flash`，固定 variant；每次记录实际 model id。
- 工具：本次 memory 调用必须只读；真实 Mebular MCP 的 surface 可能包含写工具，报告必须明示；不把 CLI 脚本调用当作 Agent 调用。优先用只读 token 或 tool mask。
- 自动上下文：关闭 Mebular plugin recall/ingest；不得使用 `/context` 注入；使用显式 `XDG_CONFIG_HOME` 指向 MCP-only 配置。
- 记忆语料：独立 `w1b1-correction` namespace，单条临时 fact；运行后清理；seed 查询必须只返回这一条。
- 任务：单任务，问题不直接给出答案；Agent 必须自己判断是否需要记忆工具。
- 预算：单轮、有限 tool calls；超时/零调用都记录为失败，不改 prompt 重跑。
- 审计：保存最终请求、实际 tool calls、工具参数、工具结果、最终回答、耗时、model、host、版本、配置 hash、精确 replay command（cwd、XDG_CONFIG_HOME、`--standalone`、model、prompt、权限 flag）、前后状态。
- 清理：临时 fact 删除/归档；保留 raw 证据文件和清理记录，并把 cleanup 纳入 hash 集。

### B1 通过条件

同时满足才通过：

1. 真实模型在真实 OpenCode host 中运行；
2. 至少一次真实 `memory_query` 或 `memory_search` tool call；
3. 调用由模型自主发起，不是外部脚本伪造、fixture 特判或 expected-ID 查找；
4. 工具结果来自真实 Mebular MCP，不是 mock 响应；
5. 关闭自动 recall 后仍能回答；
6. 有完整 raw tool-call 审计、exact replay command、MCP-only 配置 hash 和 cleanup hash；
7. 不产生 quality/official/default-on 结论。

任一项不满足：**B1 blocked；B2/B3 不启动。**

## 4. 四臂定义（B2/B3 才执行）

| Arm | 定义 | 不得使用 |
|---|---|---|
| `none` | 无自动上下文、无显式记忆工具、无 self/checkpoint、无跨任务污染 | `off`/`shadow`/隐藏工具冒充 none |
| `baseline-auto` | 现有自动 recall/context，candidate gate off | 测试替身、fixture 注入 |
| `candidate-auto` | 同上，candidate quality gate on（仅内部实验配置） | 默认开启、产品默认变更 |
| `explicit` | 真实 host/model 自主调用只读 memory tools；无自动上下文 | scripted capability driver、prompt 伪造、expected-ID |

`explicit-scripted` 只能作为诊断，不是四臂之一。`always-inject` 不是 arm。

## 5. 禁止项

- 生产代码中的 mock / fake / stub / placeholder；
- fixture 特殊判断、expected-ID 查找、把测试结果直接注入；
- 把 test-host negative control 当作 product none；
- 把 scripted capability driver 当作 real explicit；
- 修改官方 eval、dataset、fixture、lock、scorer 或已发布 benchmark 结果；
- 看到 holdout 后调阈值/改 prompt；
- 没有配对 baseline/candidate 就宣称质量收益；
- 没有 frozen judge 就宣称 quality；
- 没有正式 judge/完整数据就宣称 official / 300 / 10k；
- 把 MCP 直连或隐藏工具当作隐私边界；
- 任何 default-on。

## 6. B2/B3 前置（尚未满足）

- [ ] 支持 Mebular auto adapter 的真实 host（OpenCode >=2.2.0 或 Hermes 验证通过）；
- [ ] W1 产品/benchmark commit 冻结，记录 commit hash；
- [ ] 固定任务集、prompt、judge、seeds、repeats、budget、阈值；
- [ ] held-out 与 dev 分离；
- [ ] none 隔离策略可审计；
- [ ] 真实 explicit 已通过 B1；
- [ ] 独立 host 重放与原始证据目录。

## 7. 结论边界

B0 通过不等于 W1 完成，也不等于四臂完成。
在 B1 通过前，W1 状态保持：

```text
W1: partial / internal acceptance only
fourArm: not started
explicit: blocked
quality / official / 300 / 10k / defaultOn: not approved
```
