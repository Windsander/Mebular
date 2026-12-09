# 0.4 W1-B1a isolated auto-context smoke (corrected)

状态：**PASS（corrected evidence；independent re-review pending）**
日期：2026-12-09
范围：仅验证 **隔离 W1 0.3.9 runtime + 隔离 OpenCode 2.4.6 host** 下的自动 lexical recall/injection。
边界：不改 live 0.3.7；不改产品代码；不 merge/push；不启动 B2/B3、四臂、quality、official、default-on。

## 结论

在隔离的 W1 0.3.9 runtime 中，正常自然语言 prompt 产生了真实 `/context` 注入；session 没有调用任何工具，直接回答出受控 fact。

```text
/context: 200
blocks:   1
fragments: 1
injected: 613 bytes / 166 tokens
trace:    hits=1, injected=1, decision=speak
session:  reasoning=1, text=1, tool=0
answer:   W1-039-MXFXTOO3
```

这是**隔离的自动 lexical recall/injection**证据。真实 OpenCode 请求产生的是普通 lexical query/search hits；trace 未显示额外的 fallback 路径。本报告只把结果描述为隔离的自动 lexical recall/injection，不声称 0.3.9 相对旧版本有 W1 特定提升。

## 隔离环境

```text
W1 worktree: /Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance
branch:      feat/0.4-read-governance
runtime source commit: 441caabb
evidence base:        c562ece8 (prior smoke); corrected evidence follows in this commit
version:     0.3.9
host:        OpenCode 2.4.6 (isolated)
runtime:     0.3.9 (isolated MEBULAR_HOME)
```

live app 仍是 0.3.7；live host 未被修改。

## 真实 `/context` 请求/响应

真实 OpenCode 请求（`context-real.json`；**没有 `domains` 字段**）：

```json
{
  "actor": { "type": "agent", "agentId": "opencode" },
  "agentId": "opencode",
  "turnId": "msg_25a2d187a001m2rLocNgAsntDg",
  "turnKind": "human",
  "query": "What is the W1B1 auto host smoke code? Reply with only the code.",
  "maxFragments": 3,
  "maxBytes": 8192,
  "tokenBudget": 2000,
  "limit": 8,
  "includeOtherAgents": false,
  "includeCheckpoint": true,
  "includeSelf": true,
  "threadId": "ses_da5d2e85affeG7ac4qDXfwhBU8"
}
```

响应（`context-real.json`）：

```json
{
  "status": 200,
  "blocks": 1,
  "fragments": 1,
  "silenceReason": null,
  "injected": [{ "bytes": 613, "tokens": 166 }]
}
```

runtime trace（`runtime-trace.jsonl`）：

```json
{
  "id": "tr_5345fea0df8a47f3b295b83a7ac3bdbe",
  "hits": [{ "id": "01M9D2T3TE9V7V6RWAC0S407CC", "score": 0.6215 }],
  "injected": [{ "bytes": 613, "tokens": 166 }],
  "silenceReason": null,
  "decision": { "action": "speak" }
}
```

session（`session.json` / `session-parts.json`）：

```text
session: ses_da5d2e85affeG7ac4qDXfwhBU8
parts:   reasoning=1, text=1, tool=0
answer:  W1-039-MXFXTOO3
```

模型 reasoning 明确写出 “The memory says: ‘The W1B1 auto host smoke code is W1-039-MXFXTOO3.’”。

## Cleanup（raw，不只是叙述）

受控 fact `01M9D2T3TE9V7V6RWAC0S407CC` 的完整生命周期均有 raw artifact：

| 阶段 | 文件 | 结果 |
|---|---|---|
| seed write | `seed-write.json` | `200`，`created:1`，id `01M9D2T3TE9V7V6RWAC0S407CC` |
| delete | `delete-response.json` | `200`，`deleted:["01M9D2T3TE9V7V6RWAC0S407CC"]` |
| post-delete query | `post-delete-query.json` | code query `total:0`；full-prompt query `total:0` |
| post-delete context | `post-delete-context.json` / `context-postdelete.json` | `blocks:0`，`silenceReason:"no_hits"` |
| active store | `store-active-after-cleanup.json` | `activeTestNodes:[]` |
| extra cleanup | `cleanup-extra.json` | `before:[]`，无额外节点 |

`post-delete-context.json` 里的 `domains:["default"]` 只用于**删除后隔离验证**，不是真实 OpenCode 请求；真实请求没有 `domains`（见 `context-real.json`）。

## 证据文件

目录：

`docs/quality/0.4.0-intervention/evidence/w1b1a-auto-host-2026-12-09/`

| File | 内容 |
|---|---|
| `context-real.json` | 真实 OpenCode `/context` 请求/响应（无 `domains`） |
| `context-proxy.jsonl` | 代理捕获的完整 JSONL（含真实请求与删除后验证） |
| `runtime-trace.jsonl` | 真实 session trace（hits/injected/decision） |
| `session.json`, `session-parts.json` | session 回答与 parts；tool=0 |
| `seed-request.json`, `seed-write.json` | 单条 fact 的写入请求与 raw 响应 |
| `delete-response.json` | raw 删除响应 |
| `post-delete-query.json` | 删除后 code/full-prompt 查询均 0 |
| `post-delete-context.json`, `context-postdelete.json` | 删除后 `/context` 0 blocks / no_hits |
| `store-active-after-cleanup.json`, `cleanup-extra.json` | 删除后 active test nodes 为空 |
| `runtime-discovery.json`, `host-status.txt` | 0.3.9 runtime discovery / health |
| `proxy.mjs` | 实际使用的 logging proxy 实现 |
| `launch-mebular.sh`, `launch-opencode.sh`, `replay.sh` | 字面启动/复现命令 |
| `seed.mjs`, `run-session.mjs`, `cleanup.mjs` | 实际执行脚本 |
| `opencode.json`, `mebular-config.json` | 隔离 host / runtime 配置 |
| `w1-core-loader.mjs` | 共享 node_modules 下的 `@mebular/core` 0.3.9 解析 workaround |
| `SHA256SUMS` | 所有证据文件的 SHA256 |

## 启动/复现（字面）

完整命令在 `replay.sh` 和 `RECIPE.md`；核心步骤如下：

```sh
# 0) build W1 checkout
(cd "$P" && npm run build)

# 1) isolated Mebular daemon/runtime
MEBULAR_HOME="$ROOT/mebular" \
  node --experimental-loader="$ROOT/bin/w1-core-loader.mjs" \
  "$P/packages/mcp/bin/mebular.mjs" serve --port 18331

# 2) logging proxy in front of the sidecar (this run: sidecar 7342)
TARGET_PORT=7342 LISTEN_PORT=18342 \
  LOG_PATH="$ROOT/evidence/context-proxy.jsonl" node "$ROOT/bin/proxy.mjs"

# 3) isolated OpenCode 2.4.6 host
HOME="$ROOT/home" XDG_DATA_HOME="$ROOT/data" XDG_CONFIG_HOME="$ROOT/config" \
  OPENCODE_CONFIG="$ROOT/config/opencode.json" MEBULAR_HOME="$ROOT/mebular" \
  node /Applications/OpenChamber.app/Contents/Resources/opencode-server/serve.mjs \
  serve --hostname=127.0.0.1 --port=58321

# 4) seed one fact, run one natural-language session, clean up
node "$ROOT/bin/seed.mjs" "$ROOT"
node "$ROOT/bin/run-session.mjs" "$ROOT"
node "$ROOT/bin/cleanup.mjs" "$ROOT"
```

## 边界：gist/summary，不是 verbatim detail

trace 中的：

```text
detail_unavailable
detail_deleted
```

表示本次自动注入是 **gist/summary recall**；不表示 verbatim detail 恢复成功。B1a 只证明自动 lexical recall/injection，不证明 detail retrieval、时效、冲突或复杂多事实 recall。

## 状态

```text
B1a isolated auto lexical recall/injection: PASS (corrected; independent re-review pending)
B1a live 0.3.7:                            FAILED / not used
B1a W1-specific improvement claim:         NOT CLAIMED
B1 corrective (explicit-assisted):         PASS (host-specific, separate)
B2/B3/four-arm/quality/official/defaultOn:  not started
W1:                                        partial
```

## 剩余 gap

1. 独立复核本次 corrected package；本报告是 worker 结果，不是 reviewer 结论。
2. 本测试不是 0.3.9 vs 0.3.7 的对照，也不是 W1 特定提升证明；只证明隔离 W1 0.3.9 host 的自动 lexical recall/injection。
3. `detail_unavailable/detail_deleted` 仍是独立 detail-availability 观察项；B2/B3 前应确认它不会影响更复杂的多事实 recall。
4. 由于 W1 worktree 的 `node_modules` 软链到 live repo，复现需要 `w1-core-loader.mjs` 把 `@mebular/core` 指到 W1 0.3.9 `dist`；干净的 0.3.9 安装不需要该 workaround。
5. live 0.3.7 仍未通过自然语言 B1a；本包不改变 live host，也不把隔离 PASS 外推为 live PASS。
