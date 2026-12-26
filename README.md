# imdot

*I'm Dot. Everywhere.*

用已有的 Dot 操作 QQ，让所有者指定的邮件通知和 Dot 自主订阅的事件可以独立到达。初版只接入 **SnowLuma 正向 WebSocket**，不运行模型，不创建 Agent，不保存聊天记录。原始规格见 [IMPLEMENTATION_BLUEPRINT.md](IMPLEMENTATION_BLUEPRINT.md)。

![imdot 的进程与投递路径](docs/architecture.svg)

## 已配置好账号，怎么启动？

完成 `pnpm run setup` 后，在项目根目录运行一条命令。

```bash
pnpm start
```

保持终端打开，按 Ctrl+C 停止。修改源码后先执行 `pnpm run build`。

| setup 中选择的接入方式 | `pnpm start` 会启动 | 客户端怎么接入 |
| --- | --- | --- |
| [Streamable HTTP](docs/deployment.md#streamable-http) | QQ、通知和 HTTP 服务 | 使用终端打印的 MCP 地址和配置好的 Bearer 令牌 |
| [stdio](docs/deployment.md#stdio) | QQ 和通知 | 由本机 MCP 客户端运行 `node dist/cli.js mcp` |

配置了 QQ 时，可在另一终端执行 `pnpm run status`。`snowluma.state` 为 `ready` 表示 QQ 在线。HTTP 模式下还能查看 `mcp.state` 和实际监听地址 `mcp.url`。

暂未接入 QQ 时，HTTP 模式可直接用 `pnpm start` 测试空服务。stdio 模式直接由客户端启动。

## 安装和本机测试

Linux 或 macOS，Node.js 24.15+（24.x）或 26+，pnpm 12.29.0。合成测试还用到 OpenSSL 命令行。Pectron 上验证过 Node.js 26.15.0、pnpm 12.29.0 和 Linux。已有 nvm 的终端可先执行 `nvm use 26`。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
pnpm test
node dist/cli.js doctor --offline -c examples/empty.json
```

`pnpm test` 会先编译，再从真实命令行入口启动本地模拟服务。它不会使用你的 QQ、SMTP 或 ChatGPT 账号。只跑通知主链可执行 `pnpm run smoke`。

## 接入自己的账号

1. 在 SnowLuma 上启用正向 WebSocket，确认账号、URL 和 Bearer 的来源。远端必须使用 WSS。
2. 执行 `pnpm run setup`，直接粘贴 SnowLuma 令牌。HTTP Bearer 可自动生成。向导把普通设置写入 `imdot.json`，凭证写入同目录的 `.env`，两者权限均为 0600。再次运行可单独修改某一部分。
3. 需要独立邮件时，选择 [Microsoft](docs/setup.md#outlook)，通过本机浏览器或设备码登录授权。imdot 已内置应用 ID，无需自行注册。其他邮箱可选 SMTP 并粘贴授权码。Gmail 暂未开放。运行 `pnpm run doctor` 检查连接和授权，不会发信。
4. 按上方步骤启动和检查服务。每个命令都接受 `-c /绝对路径/imdot.json`。

| 需要做什么 | 从这里开始 |
| --- | --- |
| 安装、凭据、规则、错误排查 | [图文配置指南](docs/setup.md) |
| 查看可用动作、原生参数、事件和限制 | [SnowLuma 工具与事件](docs/reference.md) |
| 用本地模拟或获准的真实账号核验 | [验证手册](docs/verification.md) |
| 接入 MCP 客户端、管理常驻进程及升级 | [部署手册](docs/deployment.md) |
| 先试配置 | [空服务](examples/empty.json) · [只读 QQ](examples/readonly.json) · [QQ + 两条通知](examples/notifications.json) |

## 能力和边界

- 有 QQ 配置时公开 23 个只读工具，包括联系人、群成员、实时历史、合并转发、群文件、群公告、精华、待办、表态及 QQ 空间。发群消息、发私聊、表态、撤回需要逐项开启。没有通用的任意动作入口。
- 一个配置目录只运行一个 QQ 常驻进程。需要独立重启 HTTP 前端时，可按[分开部署](docs/deployment.md#分开部署)运行 `daemon` 和 `mcp`。
- Mandatory Email 通过所有者的 Microsoft Graph 或 SMTP 账号发往 Dot。MCP Events 提供 `events/list`、`events/subscribe`、`events/unsubscribe` 和签名 HTTPS 回调。一个事件可同时触发二者。邮件服务商接受或回调返回 2xx 都不能保证 Dot 被唤醒。
- 这是单所有者、单 QQ 账号的私有服务。只向可信客户端开放，QQ 内容均视为外部数据。保持凭据、订阅文件和日志私有。没有聊天数据库、历史补采、伪造平台能力或多所有者托管。
- 目前的集成基线是 [SnowLuma SDK 2.4.2 发布包](https://registry.npmjs.org/@snowluma%2fsdk/2.4.2) 中的动作和事件定义，以及获准的最小实机验证。该 SDK 已标为停止支持，imdot 直接用 `ws` 连接已运行的服务。请自行确认第三方软件来源、平台条款和使用权限。其他平台等待实际需求。
