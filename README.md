# imdot

*I'm Dot. Everywhere.*

让已有的 Dot 接入 QQ 与 Telegram。你可以指定强制邮件规则，让 Dot 管理[通知中心的免打扰设置](docs/notifications.md)，也可以使用原生 MCP Events。三条路径可同时命中。imdot 不运行模型、不创建 Agent，也不归档聊天记录。[项目蓝图](IMPLEMENTATION_BLUEPRINT.md)

![imdot 的平台连接、通知与 MCP 前端](docs/architecture.svg)

**客户端暂时不能订阅事件？** 用 `pnpm run setup` 在「核对配置」页选择「开启或关闭 Dot 自主通知」，同一邮箱可接收 QQ 和 Telegram 分组预览。默认关闭。开启后，所选平台全部入站会话默认通知，Dot 通过两个 MCP 工具调整免打扰。[开启步骤与权限](docs/notifications.md#开启和关闭)

**通知中心预览**　[正文预览](docs/notifications.md#单独开启通知中心正文预览)可以显示群名片、昵称和合并转发的前 4 条消息。邮件按会话正序排列，默认北京时间，每条保留消息 ID。[图片缩略图和视频封面](docs/notifications.md#图片缩略图和视频封面)需单独开启，并在常驻进程所在环境安装 FFmpeg。

## 已有配置，怎么启动？

```bash
pnpm run build
pnpm run doctor
pnpm start
```

保持终端打开，按 Ctrl+C 停止。配置了平台后，在另一终端执行 `pnpm run status --check`。看到 `ready: true` 表示配置的平台连接和本地投递组件已就绪。它不能证明邮件实际送达或 Dot 已经唤醒。

访问公网需要代理时，在启动环境设置 `HTTPS_PROXY` 即可。内网例外可用 `NO_PROXY` 指定。详见[出站代理](docs/deployment.md#出站代理)。

| 你想接入哪里 | 选择 | 下一步 |
| --- | --- | --- |
| 云端的 ChatGPT / Dot | [ChatGPT · 远程 OAuth](docs/chatgpt.md) | 用独立 HTTPS 域名代理本机端口，运行 `pnpm run doctor --remote`。在 ChatGPT 添加 `https://你的域名/mcp`，用 `pnpm run pair` 完成配对 |
| 本机 MCP 客户端 | [stdio](docs/deployment.md#stdio) | 让客户端运行 `node dist/cli.js mcp --transport stdio`，使用绝对路径 |
| 能提供 Bearer 的本机客户端 | [Streamable HTTP](docs/deployment.md#streamable-http) | 使用启动时打印的回环地址和独立 Bearer，默认端口 8787 |
| 长期运行 | [Docker Compose 或 systemd](docs/container.md) | 可合并启动，也可让 MCP 前端独立重启，保留平台连接和通知 |

stdio 和 Streamable HTTP 都支持 MCP `2026-07-28` 的 `server/discover` 和旧版 `initialize`。同一 HTTP 地址可以同时服务两代客户端。启用事件的平台会同时提供 ChatGPT 的事件能力声明与新版标准 Events 扩展，使用同一组订阅和签名回调。

**从旧版升级**　原有 v1 配置、订阅 ID、Microsoft 授权和 SMTP 设置继续可用。HTTP 默认校验 Bearer。ChatGPT 远程模式需单独选择，不能直接将本机 Bearer 填入 ChatGPT。省略 `snowluma.reads` 时保留原有 53 项基础读取权限。QQ 扩展读取需在向导核对页选择。Telegram 的读取默认值不变。新写操作默认关闭。[升级说明](docs/deployment.md#升级与回退)

**ChatGPT 经常要求重新连接？** 新配对默认[长期有效，直到撤销](docs/chatgpt.md#完成配对)，基础授权范围只需 `imdot`。旧授权保留原期限。若之前只有一小时授权，升级后从原插件重新配对一次即可。长期令牌不会自动过期，怀疑泄露时请运行 `pnpm run revoke` 撤销所有远程连接。

**ChatGPT 里 CIMD 显示不可用？** 先保持服务运行，在另一终端执行 `pnpm run doctor --remote --client-mode cimd`。确认公网发现成功后重新打开高级 OAuth 设置。imdot 支持 CIMD，DCR 显示不可用是正常的。只有客户端确实要求固定凭据时才需要[自定义客户端](docs/chatgpt.md#仅用户自定义-oauth-客户端可选)。

## 首次使用

Linux 或 macOS，Node.js 24.15+（24.x）或 26+，pnpm 12.29.0。合成测试还需要 OpenSSL 命令行。使用 nvm 的终端可先执行 `nvm use 26`。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

1. 选择 QQ、Telegram、两者，或暂时保持空服务。选择 MCP 接入方式。
2. 按[配置指南](docs/setup.md)粘贴平台令牌，核对账号。建议先只读。Telegram 长轮询会独占并消费更新，只在确实由 imdot 接手时开启。
3. 按需启用 MCP Events、所有者强制邮件和 Dot 自主通知。邮件可用 Microsoft、[Gmail](docs/gmail.md) 或 SMTP。向导将普通配置保存到 `imdot.json`，将凭证保存到同目录的 `.env`，权限均为 0600。
4. 保存并检查连接，运行 `pnpm start`。再次运行向导可修改任一模块。自定义配置路径时，各命令都传相同的 `-c /绝对路径/imdot.json`。

### 从本地安装包运行

源码目录的 `pnpm run bundle` 生成 `release/imdot-0.5.0.tgz`。已经拿到安装包时可跳过编译，用 Node 和 npm 安装到自己的目录。安装依赖需要访问包仓库。

```bash
npm install --prefix "$HOME/.local/imdot" --ignore-scripts ./release/imdot-0.5.0.tgz
export PATH="$HOME/.local/imdot/node_modules/.bin:$PATH"
imdot --version
imdot init
imdot start
```

建议在私有配置目录中运行。安装版使用 `imdot doctor`、`imdot status --check`、`imdot pair` 等命令。支持导入 ZIP 的 ChatGPT 环境还可[导出私有插件](docs/chatgpt.md#导出私有插件)。源码开发和 Docker 构建请使用完整仓库。

## 无账号验证

以下命令只使用本地示例和测试数据。第一条试算中，QQ 群消息命中所有者邮件规则，未命中样例订阅。第二条中，Telegram 话题回复同时命中两条路径。

```bash
pnpm run check
pnpm test
pnpm run match -c examples/notifications.json < examples/qq-event.json
pnpm run match -c examples/chatgpt.json < examples/telegram-event.json
pnpm run catalog -c examples/chatgpt.json
```

| 能力 | 原生工具 | 事件 |
| --- | --- | --- |
| [QQ · SnowLuma](docs/native.md) | 95 项读取、114 项写入可选。支持[处理好友申请、群管理、媒体、相册、空间与流式传输](docs/snowluma-actions.md) | [群聊与私聊](docs/reference.md)、[8 类原生通知](docs/notices.md)，包括撤回、戳一戳、进退群和表态 |
| [Telegram Bot API](docs/telegram.md) | 7 项读取、4 项写入。含聊天和成员查询、话题回复、表态、编辑和删除 | [4 类更新](docs/telegram-events.md)，覆盖消息、频道帖和各自的编辑 |

## 使用边界

- 一份配置属于一位所有者，可同时接入一个 QQ 账号和一个 Telegram 机器人。工具按配置注册，写入可按动作和目标收窄。没有通用动作透传、聊天镜像或替 Dot 决策的逻辑。平台内容始终视为不可信外部数据。
- [所有者邮件](docs/delivery.md)、[Dot 自主通知](docs/notifications.md)和[签名事件回调](docs/webhooks.md)独立排队和重试。待发内容只保留在内存，长期离线、队满或强制中断时可能丢失。没有本地事件回放。Telegram 只消费平台仍保留的更新。
- 写入时为同一意图提供相同的 `idempotency_key`。15 分钟内，跨前端复用回执，常驻进程重启后拒绝同键重发。结果未知时先在原平台核实。
- `pnpm run catalog --snowluma` 离线查看全部可选 QQ 工具和未接入项，不读取配置。`pnpm run catalog` 查看自己的授权目录。可参考[限定对象的申请处理示例](examples/qq-requests.json)。
- SnowLuma 按 [SDK 2.4.2 发布包](https://registry.npmjs.org/@snowluma%2fsdk/2.4.2) 核对，运行时直接使用正向 WebSocket。SDK 已停止支持，扩展动作受上游版本和账号权限影响。请自行核验第三方软件来源与使用许可。

[验证手册](docs/verification.md) · [协议与事件](docs/reference.md) · [部署与排查](docs/deployment.md) · [空服务](examples/empty.json) · [只读 QQ](examples/readonly.json) · [只读 Telegram](examples/telegram.json) · [双平台示例](examples/chatgpt.json)
