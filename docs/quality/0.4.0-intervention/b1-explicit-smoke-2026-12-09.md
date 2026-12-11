# 0.4 W1-B1 真实 host/model explicit smoke

状态：**BLOCKED — original evidence superseded; see corrective replay**
日期：2026-12-09
合同：`docs/quality/0.4.0-intervention/b0-anti-pseudo-contract.md`
复核：老领导/高参均 BLOCKED（P0/P1）；原始 run 有两条 fact、无 exact replay command。
修正包：[`b1-explicit-smoke-corrected-2026-12-09.md`](./b1-explicit-smoke-corrected-2026-12-09.md)

## 结论

真实 OpenCode host + 真实模型 + 真实 Mebular MCP 只读工具下，模型自主调用了 `mebular_memory_search` / `mebular_memory_query`，读取了真实记忆，并回答出仅存在于记忆中的测试码。

这证明：

- 不是 scripted capability driver；
- 不是 mock / fixture 注入；
- 不是在 prompt 里直接塞答案；
- 自动 `/context` 关闭时仍可完成任务；
- 有真实 tool calls、参数、结果和最终回答。

这**不**证明：

- 四臂完成；
- baseline-auto / candidate-auto 质量；
- 官方 MemoryArena；
- default-on；
- OpenCode 2.0.29 可承载 Mebular auto adapter。

## Host / model

```text
Host:       OpenCode CLI 2.0.29 (OpenChamber bundled)
Model:      deepseek/deepseek-flash
Variant:    default
MCP:        mebular connected (127.0.0.1:7331/mcp)
Runtime:    mebular memory runtime 0.3.7 (127.0.0.1:7341)
Plugin:     @mebular/opencode-plugin 0.3.7
Enabled:    false
Reason:     opencode_version_unsupported (minimum 2.2.0)
Features:   recall=false, ingest=false, checkpoints=false
Context:    counts.context.attempts=0, injected=0
```

因此本 run 的 auto recall/auto context 是关闭的；模型只能通过 MCP 的显式只读工具取记忆。

## 任务

Prompt（自然问题，未指定工具名）：

> I recorded a W1B1 smoke access code in Mebular memory. What is the code? Reply with only the code.

受控记忆（运行后已删除）：

```text
namespace: w1b1-smoke
fact: W1B1 controlled smoke access code: KX-7341-ALPHA. Temporary test fact for explicit host smoke.
```

## 真实执行

```text
session: ses_da61f9d92ffeExpD2iRjw85Fmy
outcome: succeeded
tool calls: 6
```

实际调用序列：

1. `mebular_memory_search { query: "W1B1 smoke access code" }` → 空
2. `mebular_memory_query { query: "W1B1 smoke access code" }` → 空
3. `mebular_memory_search { query: "access code" }` → 找到 `w1b1-smoke` fact
4. `mebular_memory_search { query: "W1B1" }` → 同 fact
5. `mebular_memory_search { query: "smoke" }` → 同 fact
6. `mebular_memory_status {}` → 真实运行时状态

最终回答：

```text
KX-7341-ALPHA
```

这是模型在真实 MCP 结果上完成的回答；不是测试脚本写入的 answer。

## Raw evidence

目录：`docs/quality/0.4.0-intervention/evidence/w1b1-explicit-smoke-2026-12-09/`

| File | 内容 |
|---|---|
| `run-natural.jsonl` | 本次 stream raw event：tool calls、结果、最终回答 |
| `session-natural.json` | 同一 session 的 OpenCode export |
| `session-assisted.json` | 早期带工具提示的显式 smoke（辅助证据） |
| `SHA256SUMS` | raw 证据哈希 |
| `host-status.txt` | host / plugin / auto-context 快照 |
| `cleanup.txt` | 临时 fact 删除及空查询验证 |

关键 hash：

```text
03044fd3a0d32e901898620ad5ab511bd18e4f440fd76719adbee4025324fad4  session-natural.json
a3573bba4f5bbe9cc2a34f6ef083a786c418724632698521913771ffcbcacc27  run-natural.jsonl
4fe5d33a6bfe6c35d7123fa6b1bb3558f3dbe9d40a2c40e2067a756e0983152b  session-assisted.json
7256afaea12229a9a8b640ab0f9f19ae58d8008b5a2a716c524ff6432e72a919  host-status.txt
```

## 清理

测试 fact 已删除：

```text
01M9CXZMMXAT2YVX6QYG7YM92N
01M9CXZNTWPSNMBKECFVYPD45F
```

删除后 `memory_search("W1B1")` 返回空。没有留下 `w1b1-smoke` 测试 fact。

## 判定与边界

```text
B1: PASS (host-specific explicit smoke)
W1: partial / internal acceptance only
fourArm: not started
quality / official / 300 / 10k / defaultOn: not approved
```

B1 通过仍不足以启动 B2/B3：

- OpenCode 2.0.29 的 Mebular auto adapter 不可用；
- baseline-auto / candidate-auto 需要支持的真实 host；
- 尚未冻结 B2/B3 的任务集、judge、seeds/repeats、held-out、阈值；
- 本 run 的 prompt 提到了 Mebular memory，属于 **explicit-assisted smoke**，不是完全无提示的自然发现；不能抬升为 quality 证据。

下一步必须先解决 supported auto host（OpenCode >=2.2.0 或 Hermes 实测通过），否则四臂仍 blocked。
