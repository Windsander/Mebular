# Hermes real host plan — 2026-11-30

**状态**：真实 Hermes v0.21.7 + 真实 Mebular sidecar + 真实本地 Qwen3-4B
的两轮 host-plan 消费已通过。临时 `HERMES_HOME` / `MEBULAR_HOME`，未使用
真实用户 home，未使用 fake/mock。

## 结论

- `resolvedSource=host`
- `prefetched=true`
- `planId=hp_eca2af75f60c4c53f964271debd1ac81`
- `fallbackReason=null`
- `blocks=2`，`applied=speak/gist`，`injected=2`，共 **187 tokens**
- `policyVersion=host-plan:v1`

turn 2 的 trace 决策为 `host_plan:user_requested_detail`，无 fallback warning，
plan 文件被单次消费删除。

## 三个修复

1. **版本读取**（`b7e6537`）
   Hermes 0.21.x 的 `PluginContext` 不暴露
   `ctx.version` / `ctx.app.version` / `ctx.hermes_version`。companion 改为从
   真实运行中的 Hermes 读取版本：
   `hermes_cli.plugins_manifest.running_hermes_version()`，并以
   `hermes_cli.version_info.get_version_info().base_version` 兜底。
   `>=0.21.6` 与 `isolation=in_process` 门禁保持不变；未知版本仍 fail closed。

2. **host-plan 专用预算**（`dfd5cc6`）
   planner 在 turn 结束后后台运行，不在 `/context` 热路径；60s TTL 从 plan
   写入后才开始。因此 host-plan 使用独立的 `host_plan_timeout`，clamp
   **90–120s**；其它 `ctx.llm` auxiliary 调用仍保持 `llm_timeout` ≤ **25s**。

3. **Qwen thinking 关闭**（`b4e34e4`）
   真实定位发现 prefill 不是瓶颈（571 tokens 约 21.5s，26.5 tok/s）；瓶颈是
   Qwen3 默认 thinking 模式下的生成速度（约 0.16–0.47 tok/s）。companion 仅在
   宿主模型名包含 `qwen` 时给 host-plan instructions 追加 `/no_think`；其它
   模型和其它 `ctx.llm` 调用不受影响。

## 真实两轮

| | turn 1 | turn 2 |
|---|---|---|
| wall | 22.9 s | 95.6 s |
| input / output | 1028 / 3 | 2475 / 6 |
| cache read | 636 | 1660 |
| stopReason | `end_turn` | `end_turn` |

Plan 字段摘要：

```json
{
  "planId": "hp_eca2af75f60c4c53f964271debd1ac81",
  "action": "speak",
  "depth": "gist",
  "confidence": 0.9,
  "reasonCode": "user_requested_detail",
  "plannerKind": "host-model",
  "configuredSource": "host",
  "createdAt": 1796040055184,
  "expiresAt": 1796040115184
}
```

## TTL

Plan 被观察到时：

- age **218 ms**
- TTL 剩余 **59,782 ms**

turn 2 立即发送，plan 在该窗口内被消费。

## outcome

**outcome 未持久化**（本 trace 为 `null`）。本记录不声称 host-plan outcome；
只记录 plan 生成、TTL 内消费、`blocks=2` 与 187 tokens 注入。turn 本身以
`end_turn` 结束。

## 测试

```text
python3 -m unittest discover -s integrations/hermes/tests
Ran 114 tests in 25.325s
OK
```

## 脱敏说明

本文件不含 token、key、Authorization、raw query、真实用户 home 路径或
模型权重路径；仅保留稳定枚举、计数、时间与 planId。
