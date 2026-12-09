# W1 B1 independent review record

日期：2026-12-09
审阅对象：`b1-explicit-smoke-corrected-2026-12-09.md` / `evidence/w1b1-corrective-2026-12-09/`
提交：`dad329ac`（corrective evidence）

## 结论

```text
老领导：PASS — host-specific explicit-assisted smoke only
高参：  PASS — host-specific, explicit-assisted B1 smoke only
```

两方均确认：

- 真实 OpenCode 2.0.29 + `deepseek/deepseek-flash` + 真实 Mebular MCP；
- 单条 fact，seed 一条、cleanup 一条、清理后为空；
- `XDG_CONFIG_HOME` MCP-only 配置，config hash 一致；
- exact replay command / cwd / prompt 已保存；
- cleanup 在 `SHA256SUMS` 内；
- 实际 memory 调用为只读 `memory_search`；报告已明确 MCP surface 仍含写工具；
- 模型曾有一次失败 `execute` 尝试，已披露，不构成伪造；
- 没有 auto plugin / `/context` 注入；
- 没有 quality / official / 300 / 10k / default-on 结论。

## 剩余 P2

- `replay-command.json` 的 `--title` 与 actual run title 有 cosmetic 不一致；报告中的命令是实际命令。
- `host-status.txt` 是摘要，缺 isolated run 的 pre/post 时间戳；不影响核心结论。
- `run-single.jsonl` 无 user prompt / final step_finish；完整 prompt 在 `session-single.json`。

P2 不影响 B1 PASS 的真实性。

## 边界

```text
B1: PASS (host-specific explicit-assisted smoke only)
W1: partial
B2/B3/four-arm: blocked
quality / official / 300 / 10k / defaultOn: not approved
```

OpenCode 2.0.29 仍不满足 auto adapter 的 >=2.2.0 要求。下一步是 supported auto host（OpenCode >=2.2.0 或 Hermes 实测通过），不是继续扩大 B1 smoke 的结论。
