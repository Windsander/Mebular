# Chief Decision：U2 P1-4 本机凭据在 Windows NTFS 与 POSIX 上的 mode/uid 处理裁决

- 日期：2026-12-28
- 适用版本：0.4.0 U2（branch `feat/0.4-u2-pack-registry-loader`）
- 决定编号：CD-U2-WIN32-POSIX-MODE-20261228
- 状态：已采纳并实现

## 裁决正文

1. **POSIX 平台（`process.platform !== 'win32'`）严格按合同 §8.6 执行，不得弱化**：
   - key 文件必须存在且为 regular file、长度为 32 字节；
   - key 文件 `(stat.mode & 0o777) === 0o600`，否则 `INTEGRITY_KEY_MODE_NOT_0600`；
   - key 文件 `stat.uid === process.getuid()`，否则 `INTEGRITY_KEY_UID_MISMATCH`；
   - key 父目录必须存在且为目录，`(stat.mode & 0o777) === 0o700`，否则 `INTEGRITY_KEY_DIR_MODE_NOT_0700`；
   - key 父目录 `stat.uid === process.getuid()`，否则 `INTEGRITY_KEY_DIR_UID_MISMATCH`。
   - 任何偏离一律 fail-closed，不得降级或回退。
2. **Windows（`process.platform === 'win32'`）无 POSIX mode/uid 语义**：
   - 仅允许显式 win32 分支跳过上述 POSIX mode/uid 等值校验（NTFS 常见为 `0o666` 且 `process.getuid()` 不存在）；
   - 仍必须强制：key 文件存在、regular file、32 字节、`keyId = sha256(key).slice(0, 32)`、内置 Ajv 凭据 schema 校验、`HMAC-SHA256-LOCAL-0600-V1` HMAC 与 `timingSafeEqual`、七元组 `boundTupleHash`、必填 `recomputeProofHash` 与确定性结构证明重跑、跨包凭据复制拒绝、非内置 activation（含 activeGray）fail-closed、seed canonical-only 免 key；
   - 测试在 win32 上仅平台化跳过 POSIX mode/uid 断言（chmod 0644/0755 负例仅 POSIX 执行），不跳过 HMAC/Ajv/proof/tamper 测试。
3. **诚实威胁边界**：
   - POSIX 下 0600 key / 0700 key 目录 / uid 校验防同机其他用户读取或替换 key；
   - Windows 下 NTFS ACL（用户配置目录 ACL）承担等价访问控制，本凭据不宣称 Windows 上也执行 POSIX mode/uid 检查，也不宣称硬件/TPM 远程证明或来源认证；
   - 本凭据仍防：模型或不受信外部进程在未读取受保护 key 的情况下产出/覆盖本地 pack 后激活、跨包复制凭据、局部篡改绑定字段、权限位配置错误（POSIX）与结构证明过期复用。

## 实现与证据落点

- 代码：`packages/memory-runtime/src/sidecar/evidence/lexicon/integrity-credential.ts`
- 测试：`packages/memory-runtime/tests/sidecar/evidence-u2-pack-registry-loader.test.ts`
- 证据：`docs/design/0.4.0-unified-lexicon/u2/g-u2-5-credential-dco-mit-purity.json`、`credential-verification.json`、`u2-verification-summary.json`
- 非目标：不改变 `HMAC-SHA256-LOCAL-0600-V1` 算法/字段/七元组/域分隔符；不改变 POSIX 强校验；不引入新依赖或用户开关。
