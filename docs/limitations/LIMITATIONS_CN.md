# 已知边界

## 订阅自主不提供域级保密

信任边界内、未被移出的任何设备都可以自行订阅任意记忆域并读取数据。不存在「A 能读 X、B 不能读 X」的域内 ACL。结构性缓解只有及时移出（`device_revoke`）与 high 档的首次订阅会签。不要在一台你怀疑已被窃的设备上继续参与敏感域。

## 移出是逐台动作，不连坐子树

`device_revoke` 是作者级否定。移出一台设备**不会**让其邀请的设备或后代失效。要断开另一台设备，请显式移出它。不存在证书链连坐。

## 恢复是信任重置

`device_restore` 恢复同一身份，但恢复之前署名的策略记录（订阅、移出、档位、批准、恢复码登记）不会复活（纪元 E-1）。被恢复设备必须重新订阅。恢复也不会恢复该设备在旧纪元发出的移出。

## 未实现删域

记忆域是全网共享公告、无主。没有「删除域」操作；本机「退出并交接」只在继任者 ack 后清理本机数据与水位。

## 根密钥失窃

主密钥轮换/换锚未实现。请离线备份用户主密钥；丢失或被盗时本版本没有产品内恢复路径。

## 安全档

- low/medium 不能阻止已准入的被窃设备自行订阅新域。
- high 档只覆盖设备**首次加入**；之后的订阅按设计永远自主。
- 动态码是本地「人到场」门槛，不是第二密码学因子。

## 逻辑 Agent 身份不是认证

`agentId`、`actor.type` 和声称的任务参与关系是用于分区和过滤的逻辑断言。它们不是已认证
主体、namespace ACL、多用户账号或密码学 Agent 隔离。持有 host token 或 capability token
的人可以在该信任边界内读取本地存储；修改断言的 `agentId` 不会创建新的已认证身份。

## Checkpoint 证据必须同域

Checkpoint 的 `recordIds`、`detailIds` 和 `state.references` 图 ID 会验证存在性、预期
类型、存活状态、同域以及（对 detail）未过期。跨域、悬空或类型错误的引用会让操作失败，
而不是提交悬空证据。外部 message ID 仍是宿主引用，不是图证明。这种严格性是有意设计；
不要为了把离线重放显示成 committed 而放宽它。

## v0.3.2 规模与模型证据

- 10k 全量在合并 SHA `c37e74b`（包含 `ca2193e`）上通过：10,000 records + 10,000
  details、0 条非种子 extras、200/200 读取，cleanup 无残留。1k/2k 计数审计同样以
  0 extras 通过，6/6 失败注入场景通过。延迟来自单台非空闲宿主，不是 SLA。原始
  10,023/10,000 失败仍保留在规模报告中作为历史证据。
- v0.3.2 真实模型 canary 已在 Qwen3-4B Q4_K_M / macOS x64 / test-only mirror 上通过：
  真实下载 2,497,280,256 bytes、官方 SHA-256 校验、llama.cpp b12017 启动，且
  extract/summarize/planQuery 均非 degraded。它不验证默认 HF transport、其他 pack/平台、
  模型质量或真实宿主 + 真实模型注入。见
  [0.3.2 真实模型 smoke 报告](../quality/0.3.2-model-smoke.md)。
- recall@k、遗漏率、误召回轮次率、多种子答案质量，以及真实宿主 + 真实模型的注入防护测试
  都不在 v0.3.2 证据集内。

## v0.3.9 检索与生命周期证据

- v0.3.9 已发布（tag `v0.3.9`），是内部检索/记忆物料补丁，**不是**官方 MemoryArena
  发布。没有官方 judge、没有 `bm25` / `none` baseline，也没有完整的 20 篇 / 701 tasks /
  4,850 subtasks 运行。不要把内部 smoke fixture 或此前的内部 `0.0` 当作官方分数或
  记忆收益。
- 内部检索 fixture 为 72 条合成记录 / 30 条查询，是 smoke/诊断基线
  （`scope: internal`、`official: false`），不是质量硬门禁；不构成统计显著性，也不
  证明 graph post-fusion 提升质量。
- canonical entity resolution 由
  `MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION=1` 显式开关控制，**默认关闭**。它是
  内部实验，不是受支持默认行为。record-level `MERGE` 与 observed-time 公共查询未实现。
- superseded / retired 记录默认不出现在 query/search/profile/skills 读面，需要
  `includeHistory` 才可见。`asOf` 是 fact/preference 的 valid-time 查询，不是
  observed-time 查询。contentHash 去重只对新写入生效；旧记录不做静默回填。
- namespace lifecycle 锁是进程内单写者协调；跨进程/多写者原子性、P1b-2-2 sync 语义
  与 P1b-2-3 provenance/source 语义仍延后。
- 0.3.9 没有 10k 规模或 300 并发客户端的宣称；手动 lifecycle probe 只是单进程、
  单写者证据。
- 随 0.3.9 发布的桌面安装包仍为 **unsigned**；公证、Windows Authenticode 与自动更新
  与 0.3.8 相同。

## 混合版本

greenfield 模型：没有兼容层、没有混跑窗口。所有设备必须同版本。旧授权事件类型会被忽略。

v0.3.2 升级/回滚演练只覆盖同一临时 home 的顺序 v0.3.0 → v0.3.2 → v0.3.0 路径；不验证
混版并发、双向协议兼容或 0.2.4 直升/降级路径。旧图数据可读只是数据保留说明，不代表
接受这些路径。
