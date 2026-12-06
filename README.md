# dsh-bili-curator

将「刷 B 站」的 `BILI_DUTY_HOME/out/YYYY-MM-DD.md` 增量投递到 QQ 群。默认完全保留旧版合并转发行为；可选 PDF 模式通过 `dsh-digest-delivery` 渲染并调用 OneBot `upload_group_file`。

- 版本：`0.1.0`
- Node.js：`>=22`
- 许可证：MIT
- 仓库：https://github.com/dieWehmut/dsh-bili-curator
- 不读取或修改「刷 B 站」生产状态，不自带 cron，不自动切换现有生产脚本。

## 使用

```sh
PATH=/opt/dsh/node/bin:$PATH npm test
PATH=/opt/dsh/node/bin:$PATH node bin/dsh-bili-curator.mjs --dry-run
PATH=/opt/dsh/node/bin:$PATH node bin/dsh-bili-curator.mjs
```

也提供等价的 `bili-group-report` bin 名称。

### 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BILI_DUTY_HOME` | `/root/.dsh/bili-duty` | 日报根目录，只读取 `out/本机日期.md` |
| `BILI_GROUP_STATE` | `/root/.dsh/state/bili-group-report/state.json` | 旧版 `{date,sent:[],lastSentAt}` 状态 |
| `BILI_GROUP_ID` | `1` | QQ 群号；占位默认值（非真实群号），部署时必须显式设置 |
| `BILI_ONEBOT_URL` | `http://127.0.0.1:3000` | OneBot HTTP 地址，支持 HTTP(S) |
| `BILI_ONEBOT_TOKEN` | 空 | 可选 OneBot Bearer token；也接受 `ONEBOT_ACCESS_TOKEN` |
| `BILI_GROUP_MAX` | `8` | 单次最多发送视频数 |
| `BILI_NODE_NAME` | `dieKluft` | text 转发节点昵称 |
| `BILI_NODE_UIN` | 空 | text 转发节点 QQ；留空时 `get_login_info` |
| `BILI_NODE_CHAR_LIMIT` | `1800` | text 单节点字符上限，沿用旧换行切分 |
| `BILI_GROUP_MODE` | `text` | `text` 或 `pdf` |
| `DSH_DIGEST_DELIVERY_MODULE` | `dsh-digest-delivery` | PDF 动态 import 的包名或 `file:///绝对路径.mjs` |
| `BILI_DELIVERY_RETRIES` | `2` | 本仓库唯一的重试层：仅对共享包在首个响应就拒绝的失败（如 OneBot 业务错误）追加的重试次数，上限 10；`0` 禁用重试。协议/数据类错误与共享包已重试过的传输失败不再叠加第二层 |
| `BILI_RETRY_DELAY_MS` | `200` | 首次重试等待毫秒数，后续按 2 倍确定性退避（无随机）；传给共享包时限制在 0..30000 |

`--dry-run`：不联网、不写状态。PDF dry-run 在本地调用 `renderCuratorPdf` 并验证其返回 Buffer，仍不上传；必要的临时输出仅位于系统临时目录并立即清理，绝不写 `BILI_GROUP_STATE`。

`--force`：忽略当日已发送 gate，但**成功后也不写状态**，与旧版一致。

退出码：`0` = 无日报/无新条目或成功；`1` = text 转发或 PDF 投递失败（含 OneBot 业务错误与显式不支持的动作）；`2` = 配置、解析、IO、OneBot 协议/数据类异常（非 JSON、缺 retcode、retcode 非整数、`status: 'async'`、`data` 为 null）或共享包加载/渲染异常。

## text（默认）

按行首 `### BV...` 解析，保留旧标题、三档档位、UP、链接、为什么值得、一句话和转发文本行为。链接始终按 BV 生成。多行推荐理由和一句话会完整保留。`## 存疑复核` 起为独立尾部，其中的 `### BV...` 不会进入去重或发送。

每个视频构造一个或多个 `{type:'node',data:{name,uin,content}}`，先调用 `send_group_forward_msg`；仅当响应明确表示动作不支持（HTTP 404/405/501 或 `retcode 1404`）时才回退到 `send_forward_msg`，其余失败一律 fail-closed，不回退、不重试。成功判定要求同步 `status: 'ok'`（若存在）、整数 `retcode === 0` 且 `data` 非 null。text/PDF 共用同一重试配置：每类错误只由一层重试，本仓库只重试共享包首次即拒绝的失败，退避为确定性 2 倍、无随机；协议/数据类错误、共享包已重试过的传输失败、缺包、渲染和配置错误都不重试。仅成功后原子写状态；跨日重置 `sent`，重复运行不发送已发 BV。

## PDF 与共享包契约

安装/提供 `dsh-digest-delivery`，要求导出：

- `formatDigestText(digest)`
- `renderPdfBuffer(digest) -> Buffer`（优先）；或 `createDigestPdf(digest, { outputPath, fontPath? }) -> Buffer`（后备）
- `deliverDigest(digest, options)`

本包生成 `digest={title,source,generatedAt,items:[{title,source,publishedAt,summary,url}],review}`。其中 `review` 原样保留存疑复核尾部。投递调用：

```js
await deliverDigest(digest, {
  mode: 'pdf', endpoint, token, groupId,
  pdf: renderedBuffer,
  maxAttempts: 3, retryDelayMs, // 共享包自身的传输重试预算（唯一一层）
});
```

共享包可生成 PDF，也接受调用方传入的 `options.pdf=Buffer`、`filename/fontPath/timeoutMs` 扩展并负责上传（OneBot `file` 使用 `base64://` 前缀，调用方传入 `allowRemote: false` 禁止远程资源）。本调用方先渲染 PDF（保留“存疑复核”尾部），再以 `options.pdf: Buffer` 交给共享包，确保不重复渲染、不重复上传。PDF 不是转发 node，投递链中只使用 `upload_group_file`。缺包或缺导出时退出码为 2（本地渲染/上传失败按投递失败为 1），并提示安装共享包或配置 `DSH_DIGEST_DELIVERY_MODULE=file:///...`。本调用方显式传入 `maxAttempts: 3` 与限制在 0..30000 的 `retryDelayMs`，由共享包承担传输层重试；共享包已重试过的失败（`details.attempts > 1`）本仓库不再叠加第二层。协议/数据类错误（`INVALID_JSON`、`INVALID_ONEBOT_RESPONSE`、`INVALID_RETCODE`、`ONEBOT_ASYNC_PENDING`、`INVALID_ONEBOT_DATA`）与不可重试的 HTTP 状态一律不重试，退出码为 2。中文渲染由共享包及字体配置负责；本仓库 mock 验证中文 UTF-16BE 字节进入上传 PDF。

## 生产切换（仅说明，当前不要修改 cron）

现有生产 `/etc/cron.d/bili-group-report` 仍应指向旧脚本。本包安装和测试不会改变它。需要切换时，先备份 crontab 和状态文件，使用**同一套** `BILI_DUTY_HOME/BILI_GROUP_STATE`，先执行 dry-run，再在受控窗口将 cron 命令替换为新 CLI 的绝对路径。text 示例（Node 路径按实际部署调整）：

```cron
*/5 * * * * root /opt/dsh/node/bin/node /opt/dsh-bili-curator/bin/dsh-bili-curator.mjs >>/var/log/bili-group-report.log 2>&1
```

PDF 切换需额外在 cron 环境中配置 `BILI_GROUP_MODE=pdf` 和可用的共享包；绝对 `DSH_DIGEST_DELIVERY_MODULE=file:///...` 可避免 cron 的模块解析差异。观察一次成功后确认状态只含预期 BV。回滚只需恢复原 cron 命令；本包沿用旧状态文件，无需迁移。

## 开发与发布

测试不访问真实 OneBot，不写生产状态；使用进程内/子进程 HTTP 假传输覆盖 text/pdf、失败与重试、跨日、force、长文本、中文 PDF 与 dry-run。CI 在 Node 22/24 运行测试和打包检查。推送 `v*` tag 后 release workflow 创建 GitHub Release 并附 `npm pack` 生成的 tarball；不自动推送 git tag。

```sh
PATH=/opt/dsh/node/bin:$PATH npm ci
PATH=/opt/dsh/node/bin:$PATH npm test
PATH=/opt/dsh/node/bin:$PATH npm pack --dry-run
```
