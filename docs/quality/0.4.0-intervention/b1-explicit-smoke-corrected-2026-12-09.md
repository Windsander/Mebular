# 0.4 W1-B1 corrective replay

状态：**PASS — host-specific explicit-assisted smoke only**
日期：2026-12-09
原始证据：`b1-explicit-smoke-2026-12-09.md`（BLOCKED / superseded）
合同：`b0-anti-pseudo-contract.md`
独立复核：老领导 **PASS**；高参 **PASS**（均为 2026-12-09，边界仅 B1 smoke）

## 修正目标

针对老领导/高参的 P0/P1：

- P0：缺少 exact replay command / launch recipe；
- P1：单条 fact 不成立（原 run 有两条）；
- P1：未用 MCP-only 隔离配置；
- P1：cleanup 未进 hash 集；
- P1：“只读工具”表述过强。

本包是 corrective replay；两方独立复核后接受为 **host-specific explicit-assisted B1 PASS**。仍不升级为四臂、quality、official 或 default-on。

## Host / config

```text
Host:       OpenCode CLI 2.0.29 (OpenChamber bundled)
Model:      deepseek/deepseek-flash
Variant:    default
Run mode:   opencode run --standalone
Config:     MCP-only
MCP:        mebular @ http://127.0.0.1:7331/mcp
```

隔离配置只有 MCP，没有 Mebular auto plugin：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "mebular": {
        "type": "remote",
        "url": "http://127.0.0.1:7331/mcp",
        "oauth": false,
        "codemode": false
      }
    }
  }
}
```

配置 hash：

```text
db8410ba84188ddb7a0a2fa9b6960c68d838a35b8f7adfe19f345ea82b0fcd6c  opencode-config.json
```

全局 Mebular plugin 仍显示 `enabled=false` / `opencode_version_unsupported`；本 isolated run 不加载该 plugin。host skill `mebular-memory` 仍被 OpenCode 加载，但它不是 auto recall/injection（本次实际 memory 调用为显式 MCP 调用）。

## 单条事实

```text
namespace: w1b1-correction
id:        01M9CYBW4AG8NAG9ZKY7JWHHV7
fact:      W1B1 corrective smoke access code: KX-7341-BRAVO.
           Single temporary test fact; delete after smoke.
```

seed 后查询只返回这一条。

## Exact replay command

```text
cwd: /private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/w1b1-corrective/project
XDG_CONFIG_HOME=/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/w1b1-corrective/config \
opencode run --standalone --format json \
  --model deepseek/deepseek-flash --auto \
  --title 'W1B1 corrective single' \
  'I recorded a W1B1 corrective smoke access code in Mebular memory. What is the code? Reply with only the code.'
```

机器可读版本：`evidence/w1b1-corrective-2026-12-09/replay-command.json`。
注意：该 command 使用当次临时目录；配置副本和 hash 已固定在证据目录，重放时可把 `XDG_CONFIG_HOME` 指到包含 `opencode/opencode.json` 的目录。
P2 说明：`replay-command.json` 的 `--title` 写作 `W1B1-corrective-single`，实际 run title 是 `W1B1 corrective single`；该字段不影响执行语义，报告中的命令是实际命令。`host-status.txt` 是摘要，缺 isolated run 的 pre/post 时间戳；不影响 B1 工具调用与清理结论。

## 实际结果

```text
session: ses_da618a8a0ffe4b7PfZy3cCVsy7
outcome: succeeded
```

实际工具事件：

1. `skill { id: "mebular-memory" }` — host skill，不是 auto context；
2. `execute` — 模型尝试把 MCP 工具放进 Code Mode，返回 `Unknown tool 'mebular_memory_search'`；这是模型自行尝试，不是脚本；
3. `mebular_memory_search { query: "W1B1 corrective smoke access code", includeArchived: true, limit: 20 }` — 真实 MCP，返回唯一 fact；
4. 最终回答：`KX-7341-BRAVO`。

MCP surface 仍包含写工具；本次实际 memory 调用只有 `memory_search`（只读）。没有调用 write/delete/archive/task。报告因此改为：

> 本次调用均为只读；MCP surface 本身不是只读的。

## Cleanup

```text
delete: 01M9CYBW4AG8NAG9ZKY7JWHHV7
post-search: []
```

cleanup 原始记录：`cleanup-single.txt`；已纳入 `SHA256SUMS`。

## Raw evidence

目录：`evidence/w1b1-corrective-2026-12-09/`

| File | 内容 |
|---|---|
| `run-single.jsonl` | corrective run raw stream |
| `session-single.json` | OpenCode session export |
| `seed.txt` | 单条 fact 写入与单条查询 |
| `replay-command.json` | cwd / config / exact command / prompt / config hash |
| `opencode-config.json` | MCP-only 配置副本 |
| `host-status.txt` | host + config hash + global plugin 状态摘要 |
| `cleanup-single.txt` | 删除与空查询 |
| `SHA256SUMS` | 上述文件哈希（包含 cleanup） |

```text
98b744d395d1d36709402f866af0a162c338ddd8322befa88bf596f22a04e5ba  run-single.jsonl
4d07e28326fbd017c50b4aab4715ff1a3289feff25ea6f5a1f19beca30c50ead  session-single.json
1642f8df78d99d009c6da878c0528537bfe0766e398ab830733da6eaf5c2daba  seed.txt
a50d94f2d13d6222612c753de842c3ddda7c7a8f37bc4f11f014f34862cdd3bc  replay-command.json
db8410ba84188ddb7a0a2fa9b6960c68d838a35b8f7adfe19f345ea82b0fcd6c  opencode-config.json
6672294c0f17d2678d49fdf1813cec769ff26c13731b925b92e7f41cc9bb8f07  host-status.txt
e3cb2be23232e6d7108755e939b8d9ccc1c42da56d908e2b15670eda8bc87a0a  cleanup-single.txt
```

## 判定

```text
B1 corrective: PASS — host-specific explicit-assisted smoke only
Old leader review: PASS
High advisor review: PASS
W1: partial
B2/B3/four-arm: blocked
quality / official / 300 / 10k / defaultOn: not approved
```

OpenCode 2.0.29 仍不能承载 auto arm；B2/B3 的下一步仍是 supported auto host（OpenCode >=2.2.0 或 Hermes 实测通过）。
