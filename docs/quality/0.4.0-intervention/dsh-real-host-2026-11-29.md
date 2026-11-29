# DSH real-host E2E evidence — 2026-11-29

**状态**：post-release real-host evidence；**不是** 0.3.7 的 6/20 intervention source matrix。
**日期**：2026-11-29
**机器**：macOS 26.6.2 arm64 · Apple M4 Max（16 CPU / 40 GPU）· 128 GiB
**工具链**：Node 26.7.0 · Chrome 158.0.8127.88 · pnpm 12.15.0
**DSH**：`@deepseek-ai/dsh@0.2.1-rc.2`（`tests/dsh/e2e/versions.json` 的 minimum）
**命令**：

```bash
PATH="<pnpm-12.15.0-bin>:$PATH" \
  node scripts/verify-dsh-e2e.mjs --dsh-version minimum
```

**结果**：**212 passed / 0 failed；9/9 scenarios 通过**。原始日志（已脱敏）见
[`dsh-real-host-2026-11-29.txt`](dsh-real-host-2026-11-29.txt)。

## 覆盖

| scenario | 结果 |
|---|---:|
| happy-path | 29 passed / 0 failed |
| managed-lifecycle | 29 / 0 |
| managed-reuse | 21 / 0 |
| managed-cli-missing | 23 / 0 |
| daemon-down-recovery | 38 / 0 |
| panel-false | 20 / 0 |
| custom-port | 17 / 0 |
| uninstall | 9 / 0 |
| security-headers | 17 / 0 |

覆盖到的真实路径：

- 真实 DSH CLI / Web / profile / plugin install；
- 唯一 Mebular sidebar、iframe、`/console/?embed=dsh`、Console 主容器；
- 29 个 `mcp__mebular__*` 工具注册，`ctx.tools.schemas()` / `ctx.tools.execute()` 真实调用 `memory_query`；
- Agent `ctx.systemPrompt.assemble()` 状态；
- managed/attached 生命周期、自带 child 回收、外部 daemon 复用；
- daemon-down/recovery、`panel:false`、自定义端口/发现；
- 卸载不误停外部 daemon；
- 普通 Console `DENY` / `?embed=dsh` 仅 loopback 放开、发现文档脱敏。

## 边界（重要）

- 这是 **DSH 宿主集成**证据，不是 **intervention source matrix** 的 heuristic/local/host/api/auto 格；
  0.3.7 的 6/20 计数**不因此改变**，也不把 0.3.7 说成 release-ready。
- 只验证了 DSH `0.2.1-rc.2`。`0.2.2-rc.1` 的安装在当前 npm registry 因
  `ETARGET @deepseek-ai/cordis@~4.1.0` 失败（外部依赖/registry 问题），不是本仓库代码失败；
  未用 fake 补 latest 格。
- 没有真实 host 模型；没有 WAN/NAT；没有真实用户数据；所有 home/profile/port 都是临时隔离的。
- 日志中的 token 已由 harness 脱敏为 `<redacted>`；本地路径已替换为 `<repo>` / `<home>` / `<tmp>`。

## 对 0.4.0 的意义

- DSH 宿主集成从 release readiness 里的 `blocked_external` 提升为 **minimum version real-host pass**。
- 仍缺：DSH latest、DSH intervention source 矩阵、真实宿主模型、WAN/NAT；这些继续按 `blocked_external` 记录。
- 复现命令、版本和结果都在本报告与日志中；没有把测试临时目录或真实用户 home 提交进仓库。
