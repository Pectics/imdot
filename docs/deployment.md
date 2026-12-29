# 部署和客户端接入

[首页](../README.md) · [配置](setup.md) · [验证](verification.md) · [协议](reference.md)

在项目目录完成[账号配置](setup.md)后执行 `pnpm start`。选用 Streamable HTTP 时，同一个进程负责 QQ、通知和本机 MCP 端口。选用 stdio 时，前端由 MCP 客户端启动。

## 进程边界

| 进程 | 负责 | 所需凭据 |
| --- | --- | --- |
| `start` | 按配置运行 QQ、通知和 HTTP 前端 | QQ 与通知凭据，HTTP 模式还需 Bearer |
| `daemon` | 一个 QQ 长连接、原生动作、邮件和签名 webhook | SnowLuma 令牌，启用邮件时另需 Microsoft 授权缓存和密钥或 SMTP 凭据 |
| `mcp --transport stdio` | 由客户端启动，在 stdin/stdout 上运行 MCP | 与 daemon 同一受信任的操作系统用户，无需 QQ 或 SMTP 密钥 |
| `mcp --transport http` | 在 `127.0.0.1:端口/mcp` 提供 Streamable HTTP | 只需 HTTP Bearer |

一个配置目录，一个常驻进程，一个所有者。stdio 与 HTTP 前端可以同时运行。前端和 daemon 通过配置旁的 `.imdot/daemon.sock` 通信。目录权限 0700，socket 和订阅文件 0600。Unix socket 绝对路径不超过 100 字节。同一操作系统账户对本地接口具有完整访问权，不应与不受信任的用户、插件或租户共用。

## 本机客户端

在安装目录运行 `pnpm install --frozen-lockfile --ignore-scripts` 和 `pnpm run setup`。程序按需从配置同目录的 `.env` 查询凭证，进程环境优先。自定义配置路径时，给启动和状态命令传入同一份配置。

```bash
pnpm start -c "$PWD/imdot.json"
```

配置了 QQ 时，在另一终端执行 `pnpm run status -c "$PWD/imdot.json"`。HTTP 监听成功后可从 `mcp.url` 复制地址，QQ 在线状态见 `snowluma.state`。

### stdio

在向导中选择 stdio。为 MCP 客户端指定 Node、入口、配置文件的绝对路径。用 `command -v node` 找出实际 Node 位置。标准输入输出由客户端接管，禁止向 stdout 写启动横幅。

```json
{
  "mcpServers": {
    "imdot": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/imdot/dist/cli.js", "mcp",
        "--transport", "stdio", "-c", "/absolute/path/to/imdot/imdot.json"
      ]
    }
  }
}
```

### Streamable HTTP

在向导中选择 Streamable HTTP，运行 `pnpm start` 后直接使用终端显示的地址。HTTP 监听失败时，启动命令会释放本地 socket 并退出。

使用向导在 `.env` 中保存的 `IMDOT_MCP_TOKEN` 或进程环境中的覆盖值。选择 Streamable HTTP、URL `http://127.0.0.1:8787/mcp`，客户端传 `Authorization: Bearer <同一令牌>`。服务只接受本机 Host 和没有浏览器 Origin 的请求。使用官方 SDK 的无状态 JSON 响应模式，每个 POST 一条 JSON-RPC 消息，请求体上限 512 KiB。通知返回 202。GET/DELETE 返回 405，没有独立的长连接 SSE。MCP Events 使用出站 HTTPS 回调。[MCP 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

## 分开部署

如果需要在保持 QQ 在线时单独重启 HTTP 前端，可分别运行 `pnpm run daemon` 和 `pnpm run mcp --transport http`。每个命令在独立终端运行。也可用 Node 的 `--env-file` 分别指定凭证文件。HTTP 前端只需要 Bearer。

### Linux 常驻服务示例

[daemon 单元](../examples/systemd/imdot-daemon.service) 与 [HTTP 单元](../examples/systemd/imdot-mcp.service) 分开监督，没有相互绑定的停止或重启策略。示例假设项目位于 `%h/workspace/imdot`，Node 由 nvm 管理。先根据实际位置修改 PATH 和工作目录，再由所有者自行安装到用户级 systemd。示例不含密钥。

- 使用向导生成的 `.env` 时无需额外的环境文件。要单独注入，可在私有的 `~/.config/imdot/daemon.env` 放 QQ 令牌及 SMTP 授权码或 Microsoft 缓存密钥。
- 需要覆盖 HTTP Bearer 时，在 `~/.config/imdot/mcp.env` 放 `IMDOT_MCP_TOKEN`，该文件只给 HTTP 服务使用。两个环境文件权限都应为 0600。
- 将已检查过的 unit 文件放在用户的 `~/.config/systemd/user/` 后，运行 `systemctl --user daemon-reload`。先启动 `systemctl --user start imdot-daemon.service`，检查状态，再按需启动 `imdot-mcp.service`。使用 stdio 时只运行前者。是否开机启动、登出后保持运行由所有者或主机管理员决定。
- 前端重启可用 `systemctl --user restart imdot-mcp.service`。只改独立前端的端口和传输方式无需停止 QQ。QQ、权限、邮件规则、订阅访问策略变更需要重启 daemon 和前端，并在工具或事件目录改变时重新扫描。

## 升级、数据和故障

1. 在单独目录构建并测试新版本。保留上一个可运行版本和私有配置。订阅文件含回调地址和签名密钥，仅在确实需要迁移时加密保管。
2. 若只更新兼容的 MCP 前端，切换入口并重启它，检查 `tools/list` 和 `status`。变更常驻逻辑或配置时安排短暂停机，避免并行运行两个 QQ 连接。不要自动重发中断的写操作。
3. `status` 输出连接状态、匹配与投递计数、订阅数量和脱敏故障，计数随 daemon 重启清零。`accepted` 表示 Microsoft Graph 接受发件请求、SMTP 接受 Dot 地址或回调返回 2xx。连接断开后，daemon 将按 1–30 秒退避重连。
4. daemon 维护订阅信息及按需刷新的 Microsoft 授权缓存。订阅文件采用临时文件、同步和原子重命名。损坏或权限异常时保留文件、报告错误，邮件仍可运行。离线期间没有事件补发。服务商的消息保留与邮箱副本策略由各自平台决定。
5. 如果 `events.pendingRemovals` 大于零，说明已暂停投递的订阅仍待从磁盘移除。常驻进程每 30 秒重试清理。请先恢复磁盘空间和目录权限，重复取消订阅，确认该计数归零后再重启 daemon。强行重启可能加载磁盘中的旧订阅。
