# DSH 真实 host plan 两轮消费证据（2026-11-30）

**结论：PASS（host plan 消费）**。真实 DSH 0.2.2-rc.1 + `@mebular/dsh-plugin`
（`fix/dsh-host-plan-llm-idle`）+ 真实 Memory Runtime sidecar + 真实 MCP capability +
本地 Qwen3-4B，完成「上一轮生成 plan → 下一轮 60s TTL 内消费」。

本文只证明 **host plan 被下一轮消费并通过侧车校验**；本轮 `applied.action=silent`、
`injected=0`，因此**不是**新鲜记忆片段注入命中的证据。

## 修复前提

真实 DSH 上 host plan 原本不生成，原因和最小修复见：

- `packages/dsh-plugin/cordis.patch.yml`：mebular row 增加 `inject: [llm]`；
- `packages/dsh-plugin/memory-runtime.js`：`runHostPlan()` 前等待 `agent.whenIdle()`。

没有 fake plan、mock 模型或合成 sidecar 响应。

## 环境

| 项 | 值 |
|---|---|
| Host | DSH `0.2.2-rc.1`，`sdk-minimal` profile |
| 插件 | 本仓库 `@mebular/dsh-plugin`（临时 profile link，未发布） |
| Sidecar | `@mebular/memory-runtime` `0.3.7`，真实 sidecar + 真实 MCP capability |
| 模型 | `Qwen3-4B-Q4_K_M.gguf`，llama.cpp `b12017`，本地 loopback |
| 隔离 | 临时 `DSH_HOME` / `MEBULAR_HOME`，端口由 OS 分配；未触碰真实 `~/.mebular` |
| 时间 | 2026-11-30 |

## 复现命令

```bash
npm test -- --runInBand tests/dsh/manifest.test.mjs tests/dsh/memory-runtime.test.mjs
npm run verify:dsh-plugin
```

两轮运行使用本仓库 DSH 集成 harness 启动真实 sidecar/MCP capability，再用
`sdk-minimal` 的 JSON-RPC 连续提交两轮；两轮之间保持同一 session/thread。

## 两轮时间线

| 事件 | 值 |
|---|---|
| DSH session | `session-hostplan-close-2` |
| DSH thread | `dsh_session-hostplan-close-2` |
| 第一轮 `turn/end` | `2026-11-30T08:42:05.270Z` |
| 第二轮 `user/message` | `2026-11-30T08:42:40.362Z` |
| 间隔 | `35.09s`（< 60s TTL） |
| Planner prompt | 286 model tokens（transcript 149 chars，cap 400） |
| 主轮模型 prompt | 954 / 711 model tokens |

planner 在 60s TTL 内完成；第二轮消费时 plan 未过期。

## 两轮 meta

### 第一轮：无 plan，heuristic

```json
{
  "turnId": "763d1683-399a-4c80-a043-134658a07a03",
  "configuredSource": "host",
  "resolvedSource": "heuristic",
  "prefetched": false,
  "fallbackReason": "host_plan_missing",
  "blocks": 1,
  "applied": { "action": "speak", "depth": "gist", "fragments": 1 },
  "injected": 1
}
```

### 第一轮后生成

```json
{
  "planId": "hp_686f7f31f3fb49d28a552f5d3a572677",
  "action": "silent",
  "depth": "gist",
  "reasonCode": "no_candidates",
  "basedOnTurnId": "763d1683-399a-4c80-a043-134658a07a03",
  "transcriptChars": 149
}
```

### 第二轮：消费同一 plan

```json
{
  "turnId": "3de7ddfc-b386-4589-9a0b-8cb288cd9a8d",
  "configuredSource": "host",
  "resolvedSource": "host",
  "prefetched": true,
  "planId": "hp_686f7f31f3fb49d28a552f5d3a572677",
  "fallbackReason": null,
  "blocks": 0,
  "applied": {
    "action": "silent",
    "depth": "gist",
    "fragments": 0,
    "suppressed": ["mf_c6a64b72e55e40e79a5ea7f4dab4dd18"]
  },
  "injected": 0
}
```

侧车判定：`decision.reason=host_plan:no_candidates`、
`decision.policyVersion=host-plan:v1`。`fallbackReason` 缺失表示通过全部
scope/cue/candidate/TTL 校验，不是 fallback。

`outcome` 未在本轮窗口内发出；默认 `outcomeIgnoredDelayMs=600000`，属于预期延迟，
不是失败。

## TTL 与 anti-repeat 边界

- TTL：plan `expiresAt - createdAt <= 60s`；本轮第二轮在 35.09s 内到达，未过期。
- 单次消费：同一 `planId` 只允许消费一次。重放应返回
  `host_plan_replayed`（由 sidecar 的 host-plan 单测/hermetic 用例覆盖）；
  本两轮运行只消费一次，未额外制造重放。
- scope/cue/candidate：本轮 `resolvedSource=host`、`prefetched=true`，说明
  host/agent/thread/hostInstanceId、cue 与 top-1 候选均通过校验。
- 本轮 plan action 为 `silent`，侧车按 host plan 抑制注入；这是消费证据，
  不是「新鲜片段注入」证据。

## 证据边界

- 只记录 hash/枚举/结构字段；不记录 raw query、正文、token、key 或 Authorization。
- 运行使用临时 home；没有修改 release gate，也没有接入其他 host。
- 原始未脱敏日志保留在本次临时目录，不进入仓库。
