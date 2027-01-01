<h1 align="center">
  <img src="docs/imdot.svg" alt="imdot · I'm Dot. Everywhere." width="100%">
</h1>

<p align="center">
  <strong>让 Dot 在 QQ 和 Telegram 收发消息</strong><br>
  ChatGPT Dot 的自托管 MCP 服务
</p>

<p align="center">
  <a href="#快速开始"><strong>快速开始</strong></a> ·
  <a href="docs/chatgpt.md">连接 Dot</a> ·
  <a href="docs/notifications.md">通知中心</a> ·
  <a href="docs/reference.md">接口</a>
</p>

## 当群里有人 @ 你

> **你对 Dot 说**　这两小时，读书会只提醒直接 @ 我的消息，私聊照常。
>
> **读书会**　@你 时间改到周三了。

| &nbsp;路&nbsp;径&nbsp; | [这条 QQ 消息](examples/qq-event.json)的去向 |
| --- | --- |
| **通知** | Dot 订阅一次 [`imdot.notification`](docs/notifications.md)，同一回调在 100 毫秒内的消息合并投递。这条 @ 带有直接提及和优先标记。 |
| **任务** | 只订阅含「紧急」的群消息时，任务会跳过这条。可按 [QQ](docs/reference.md#qq-消息筛选) 或 [Telegram](docs/telegram-events.md) 的原生字段筛选。 |
| **邮件** | 如果你为读书会里的直接提及设了[强制邮件规则](docs/delivery.md)，即使 Dot 静音或取消订阅，imdot 也会尝试发信。 |

三条路径可同时命中。Dot 可凭消息 ID `-42` 查看已授权的 QQ 原文。你还可以开启[文字预览](docs/notifications.md#单独开启通知中心正文预览)和[媒体缩略图](docs/notifications.md#图片缩略图和视频封面)。

## 快速开始

使用 Linux 或 macOS、Node.js 24.15+（24.x）或 26+、pnpm 12.29.0。

```bash
git clone https://github.com/Pectics/imdot.git
cd imdot
pnpm install --frozen-lockfile --ignore-scripts
```

<details>
<summary><strong>先在本地试算</strong> · 只用上面的示例消息</summary>

```bash
pnpm run build
pnpm run match -c examples/chatgpt.json < examples/qq-event.json
pnpm run catalog -c examples/dot-notifications.json
```

`match` 按[样例配置](examples/chatgpt.json)试算，直接提及命中邮件规则（`mandatory.wouldSend` 为 `true`），关键词任务跳过（`events.wouldMatch` 为 `false`）。`catalog` 列出双平台共用的通知事件、两个偏好工具，以及兼顾等待和确认的 `imdot_listen`。整个过程只使用本地数据。

</details>

### 1. 接入账号

```bash
pnpm run setup
```

在[配置向导](docs/setup.md)中选择一个或两个平台，建议从只读开始。云端 Dot 选择「ChatGPT · 远程 OAuth」。

- **[QQ · SnowLuma](docs/native.md)**　准备正向 WebSocket 地址、登录 QQ 号和令牌。可选消息与历史查询、[好友申请、群管理和媒体操作](docs/snowluma-actions.md)，还支持[撤回、戳一戳等 8 类通知](docs/notices.md)。
- **[Telegram · Bot API](docs/telegram.md)**　使用 BotFather 签发的令牌。可查成员、回复话题、表态和编辑消息。**接收更新会独占长轮询**，请先确认机器人由 imdot 接管。

想接收消息，可在核对页选择「开启或关闭 Dot 自主通知」。所选平台的现有和新增会话默认可达。Dot 可用[会话工具](docs/notifications.md#dot-能怎么设置)设置限时免打扰，到期自动恢复。正文和图片预览默认关闭。

### 2. 启动并连接客户端

```bash
pnpm start
```

保持服务运行，另开终端执行 `pnpm run status --check`。`ready: true` 表示平台和本地组件已就绪。需要出站代理时，在启动环境设置 [`HTTPS_PROXY` 和 `NO_PROXY`](docs/deployment.md#出站代理)。

**[云端 ChatGPT / Dot](docs/chatgpt.md)**　用专用 HTTPS 域名反向代理本机端口，运行 `pnpm run doctor --remote`。在 ChatGPT 添加 `https://你的域名/mcp`，用 `pnpm run pair` 配对。

**本机客户端**　使用 [stdio](docs/deployment.md#stdio) 时，让客户端用绝对路径启动 `node dist/cli.js mcp --transport stdio` 并指定配置文件。[Streamable HTTP](docs/deployment.md#streamable-http) 使用回环地址和独立 Bearer 令牌。

### 3. 收到第一条通知

在支持 MCP Events 的客户端刷新工具和事件目录，订阅 `imdot.notification`，参数留空或传 `{}`。请用另一个获准的测试账号发来一条消息，核对 Dot 收到的[通知](docs/notifications.md#单条通知示例)里的平台、会话和消息 ID。

运行 `pnpm run status`，查看 `notifications.delivery` 下的 `subscriptions`（有效订阅）和 `accepted`（回调受理数）。是否唤醒 Dot 请在客户端确认。[查看订阅诊断](docs/webhooks.md#订阅诊断)

连续聊天时，Dot 可复制通知里的 `conversation_id`，[优先取积压并按批确认](docs/listen.md)。一次最多等 90 秒，未确认时由普通通知兜底。

## 你的权限和数据

每份配置属于一位所有者，最多接入一个 QQ 账号和一个 Telegram 机器人。imdot 连接你已有的 Dot，不运行模型，也不归档聊天记录。

- **限制写入范围。** 平台写入默认关闭。可按动作、QQ 群、好友或 Telegram 聊天授权。相同写入意图复用 `idempotency_key`，结果不明时先到原平台核实。消息、昵称和附件都按不可信的外部数据处理。
- **保护私有目录。** 向导将配置写入 `imdot.json`，凭证写入 `.env`。`.imdot/` 包含订阅密钥、授权及偏好。请妥善保管这三项。远程配对默认长期有效，`pnpm run revoke` 可撤销全部远程授权。
- **留意消息副本。** 普通队列保留在内存中，队满或强制停机可能丢失。监听命中及缓冲的通知会临时写入私有目录以便恢复，可能含已开启的预览。[签名回调](docs/webhooks.md)的接收方和邮箱服务商可能保留副本。强制邮件支持 Microsoft、[Gmail](docs/gmail.md) 和 SMTP。

## 部署与参考

[Docker 与 systemd](docs/container.md) · [部署与排查](docs/deployment.md) · [升级与回退](docs/deployment.md#升级与回退)

<details>
<summary><strong>已有配置或本地安装包</strong></summary>

已有源码和依赖时，依次运行 `pnpm run build`、`pnpm run doctor`、`pnpm start`。自定义配置路径时，请给 `doctor` 和 `start` 等命令加上 `-c /绝对路径/imdot.json`。升级已有通知中心请按[偏好导入和重新订阅说明](docs/notifications.md#升级已有配置)操作。

源码目录运行 `pnpm run bundle` 可生成本地安装包。已有安装包时，在自己的私有目录中安装并运行。

```bash
npm install --prefix "$HOME/.local/imdot" --ignore-scripts ./release/imdot-0.5.0.tgz
export PATH="$HOME/.local/imdot/node_modules/.bin:$PATH"
imdot --version
imdot init
imdot start
```

</details>

<details>
<summary><strong>协议、兼容性与验证</strong></summary>

- 支持 MCP `2026-07-28` 的 `server/discover` 和旧版 `initialize`。远程接入及事件能力取决于账号、工作区和客户端。[OAuth 与 CIMD](docs/chatgpt.md#优先使用-cimd) · [反复配对排查](docs/chatgpt.md#排查反复要求重新配对) · [导出私有插件](docs/chatgpt.md#导出私有插件)
- QQ 按 [SnowLuma SDK 2.4.2 发布包](https://registry.npmjs.org/@snowluma%2fsdk/2.4.2) 核对，运行时直连 WebSocket。SDK 已停止支持，部分动作取决于上游版本和账号权限。请核验第三方软件来源和使用许可。
- `pnpm run catalog --snowluma` 离线列出 QQ 可选工具。`pnpm run check` 和 `pnpm test` 用于本地验证。测试需要 OpenSSL，媒体解码测试需要 FFmpeg。[验证手册](docs/verification.md)

</details>

**配置示例**　[空服务](examples/empty.json) · [只读 QQ](examples/readonly.json) · [只读 Telegram](examples/telegram.json) · [双平台通知](examples/dot-notifications.json) · [远程接入](examples/chatgpt.json) · [申请处理](examples/qq-requests.json)

**关于项目**　[架构图](docs/architecture.svg) · [设计蓝图](IMPLEMENTATION_BLUEPRINT.md) · [PolyForm Shield 1.0.0](LICENSE)
