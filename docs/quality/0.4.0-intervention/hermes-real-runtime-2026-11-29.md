# Hermes real plugin + real sidecar evidence — 2026-11-29

**状态**：real MemoryProvider plugin + real Memory Runtime sidecar + real capability/graph；
**不启动真实 Hermes gateway，也不运行 LLM**。不是 0.3.7 的 6/20 intervention source matrix。
**日期**：2026-11-29
**机器**：macOS 26.6.2 arm64 · Apple M4 Max（16 CPU / 40 GPU）· 128 GiB
**命令**：

```bash
node tests/integration/host-e2e/hermes-real-runtime.mjs
```

**结果**：**57 passed / 0 failed**。原始日志（已脱敏）见
[`hermes-real-runtime-2026-11-29.txt`](hermes-real-runtime-2026-11-29.txt)。

## 覆盖

- 真实 `integrations/hermes/mebular-memory` Provider 文件（不是 stub 复制品）；
- 真实 sidecar discovery（`/memory-runtime/v1`、host-token tokenFile、无 token 明文）；
- `initialize` / `prefetch` / `sync_turn` / `on_pre_compress` / session switch / `shutdown`；
- prefetch 命中 seed 记忆、第二次仍可用；
- sync_turn flush、checkpoint 提交、session switch 后 s2 flush、shutdown 队列清空；
- 真实 capability API + GraphStore 沉降 Hermes Detail（域内共享）；
- 压缩前归档的用户证据进入 Detail（C03 关联）；
- sidecar `/status` 鉴权、outbox 清空、capability 详情含域/citation；
- 故障/边界：200 failed、detail partial、202 queued、offline recovery、401/429 bounded dead、
  mode mismatch sleep/replay、checkpoint 202/200 无 revision 不提交；
- 敏感值/ token/ bearer 不落 Hermes profile、不落 detail/checkpoint、不落日志。

## 边界（重要）

- 这是 **Provider 文件 + sidecar + graph** 的真实集成证据；**没有启动真实 Hermes gateway 或真实 LLM**，
  也没有跑真实 `hermes chat`。Provider 的 `agent.memory_provider` 基类在无法 import 真实 Hermes
  包时由 harness stub 提供；因此不能替代“真实 Hermes 进程”发布门禁。
- 故障阶段的 shim/negative 结果按日志中的 `[shim]` / `[negative]` 标签区分；真实路径标 `[real]`。
- 0.3.7 的 6/20 intervention matrix 不因本报告改变；Hermes 的 heuristic/local/host/api/auto
  真实宿主格仍未完成。
- 所有 home/profile/port 都是临时隔离的；未使用真实用户数据；日志中的 token/password 已脱敏。

## 对 0.4.0 的意义

- Hermes 从“只有 package/unit 证据”提升为 **真实 Provider 文件 + 真实 sidecar + 真实 graph** 证据；
  比 package smoke 强，但仍不是完整 Hermes 进程 E2E。
- 下一步若要把 Hermes 格从 `blocked_external` 提升，需要在隔离 profile 中启动真实 Hermes
  gateway/非交互会话，或由宿主 owner 提供可复现的真实运行。
