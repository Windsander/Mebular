# 0.4 W1-B1a isolated auto-context smoke

状态：**PASS — worker evidence; independent review pending**
日期：2026-12-09
范围：仅证明 W1 0.3.9 runtime 能在隔离 host 中自动注入单条 fact；不是 B2/B3、四臂、quality、official 或 default-on。

## 结论

在隔离的 W1 0.3.9 runtime + OpenCode 2.4.6 host 中，正常自然语言 prompt 产生了真实 `/context` 注入，session 没有调用任何工具，直接回答出受控 fact。

```text
/context: 200
blocks:   1
fragments: 1
injected: 613 bytes / 166 tokens
trace:    hits=1, injected=1, decision=speak
session:  reasoning=1, text=1, tool=0
answer:   W1-039-MXFWJ5G1
```

## 为什么用隔离 host

live app 仍是 Mebular runtime **0.3.7**；不能用 0.3.8.x/0.3.9 替换 live host，也不能把 0.3.7 当 W1 证据。

测试使用：

```text
W1 worktree: /Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance
commit:      441caabb
version:     0.3.9
host:        OpenCode 2.4.6 (isolated)
runtime:     0.3.9 (isolated MEBULAR_HOME)
```

live 0.3.7 app/host 未被修改。

## 根因

live 0.3.7 的 keyword fallback 是整个字符串 substring 匹配，semantic 关闭；插件把自然语言整句发给 `/context` 时零命中。

W1 0.3.9 的 `packages/memory-runtime/src/sidecar/recall.ts` 有 topic fallback，隔离测试中 `coverage=0.7143`，命中并注入。

这不是 namespace / auth / context hook 问题。

## 证据

`docs/quality/0.4.0-intervention/evidence/w1b1a-auto-host-2026-12-09/`

| File | 内容 |
|---|---|
| `RECIPE.md` | 隔离 runtime / host / proxy / seed / session / cleanup 的完整启动与复现步骤 |
| `context-proxy.jsonl` | 真实 `/context` 请求与响应 |
| `runtime-trace.jsonl` | trace `hits` / `injected` / `decision` |
| `session.json` | session parts：reasoning 1 / text 1 / tool 0 |
| `seed.json` | 单条受控 fact |
| `mcp.log`, `opencode.log` | 隔离进程日志 |
| `SHA256SUMS` | 证据哈希 |

## 清理

- 受控 fact 已删除；
- 隔离 sidecar / MCP / OpenCode server / proxy 停止；
- 隔离 home / data / project 删除；
- 两个 checkout 保持 clean；
- live 0.3.7 未触碰。

## 非阻塞警告

trace 出现：

```text
detail_unavailable / detail_deleted
```

但 gist 仍注入，session 回答正确。它被记录为独立 detail-availability 问题，不作为 B1a 阻塞项，但 B2/B3 前应确认它不会影响更复杂的多事实 recall。

## 边界

```text
B1a isolated auto: PASS (worker; independent review pending)
B1 corrective:     PASS (host-specific explicit-assisted smoke)
B1a live 0.3.7:    FAILED / not used
B2/B3/four-arm:    not started
W1:                partial
quality / official / 300 / 10k / defaultOn: not approved
```

下一步：

1. 对 B1a 证据做独立复核；
2. 冻结 B2/B3 的任务集、judge、seeds/repeats、held-out；
3. 用 W1 0.3.9 隔离 runtime 跑 baseline-auto vs candidate-auto 配对。

live 0.3.7 不应被用来跑 B2/B3。
