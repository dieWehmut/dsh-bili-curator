# Changelog

本项目遵循语义化版本（SemVer）。

## 0.1.1 — 2026-12-07

### 修复

- **不再把生成时间冒充发布时间**：`src/report.mjs` 构造 digest 时，条目缺失发布时间不再回退到 `generatedAt`，改为 `undefined`；`src/delivery.mjs` 追加的「存疑复核」条目同样不再用 `generatedAt` 冒充。`publishedAt` 键本身保留，共享包 `dsh-digest-delivery` 0.2.0 会把缺失值渲染为「未知」。此前同一份报告里所有条目都会显示成同一个抓取时间。

### 安全

- **封面下载新增 SSRF 防护**：`src/cover.mjs` 在打开连接之前判定封面主机，拒绝环回、私网、链路本地/云元数据、CGNAT、组播与保留地址段，覆盖 IPv4 十进制/十六进制/八进制混淆与 IPv6 `::ffff:` 映射形式；主机名先做 DNS 解析并对全部返回记录逐一判定，任一命中即拒绝；`localhost`、`metadata.google.internal`、`*.internal`、`*.local` 等保留主机名直接拒绝。DNS 判定无条件执行，不因 `globalThis.fetch` 被替换而跳过。
- **重定向逐跳校验**：由 `redirect: 'follow'` 改为手动逐跳跟随，每跳重新判定主机，最多 `MAX_COVER_REDIRECTS = 3` 跳，跳向非 `http/https` 协议立即中止。
- 导出 `blockedAddress(host)` 与 `MAX_COVER_REDIRECTS` 供测试与调用方使用；`src/cli.mjs` 的 `run()` 新增 `lookup` 透传选项。

### 变更

- peerDependency `dsh-digest-delivery` 由 `^0.1.0` 升为 `^0.2.0`（0.x 下 `^0.1.0` 不含 0.2.0，而 0.1.x 的校验会直接拒绝 `publishedAt` 为 `undefined` 的条目）。
- `files` 增加 `CHANGELOG.md`，与其余仓库保持一致。

### 测试

- 新增 `test/cover-ssrf.test.mjs`（18 个测试）覆盖字面量私网与混淆形式、DNS 解析到私网、公私混合、重定向逐跳、跳数上限、非 http 协议、DNS 失败与 abort 语义。
- 新增回归测试 `missing publish time is never replaced by generatedAt`。
- `test/image.test.mjs` 注入固定 `coverLookup`（`cover.mock` 解析到公网地址），既有 7 条精确错误文案断言未放宽。
- 测试总数由 53 增至 72，全部通过。

## 0.1.0 — 2026-12-05

- 首个版本：把「刷 B 站」日报增量投递到 QQ 群，支持合并转发（text）、PDF 与 image（封面图）三种模式。
