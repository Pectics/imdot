# 部署和客户端接入

[首页](../README.md) · [配置](setup.md) · [ChatGPT 配对](chatgpt.md) · [容器与 systemd](container.md) · [验证](verification.md)

先完成 `pnpm run setup`。默认在项目目录运行 `pnpm start`。修改源码后请先重新构建。使用其他目录的配置时，所有命令都加上同一个 `-c /绝对路径/imdot.json`。

## 进程边界

| 命令 | 责任 |
| --- | --- |
| `start` | 按配置启动 IM 连接、通知和 HTTP 前端。stdio 前端由客户端拉起 |
| `daemon` | 持有平台连接、执行原生工具、投递通知中心事件、细粒度事件和强制邮件。需要平台及已启用的通知凭据 |
| `mcp --transport stdio` | 在 stdin/stdout 处理协议，日志仅写 stderr。仅向同一可信系统用户开放 |
| `mcp --transport http` | 固定监听回环地址，使用本机 Bearer 或远程 OAuth，前端无需平台和邮箱令牌 |

每个配置目录一位所有者、一个 daemon。独立前端可同时使用 stdio 和 HTTP，通过配置旁的 `.imdot/daemon.sock` 与 daemon 通信。目录 0700，socket 及状态文件 0600。Unix socket 绝对路径不超过 100 字节。同一系统用户能访问本地接口，请勿与不受信任的插件、其他租户共用账户。空配置只有 MCP 前端，无需 daemon。

## 出站代理

imdot 启动时读取进程环境，默认直连。需要网关时，将下面的示例地址换成可信的 HTTP 或 HTTPS 代理。应用的授权请求、Telegram、Microsoft Graph、Gmail、远程 SnowLuma WSS、SMTP、QQ 媒体下载和 MCP Events 回调共用这组设置。

```bash
export HTTPS_PROXY=http://127.0.0.1:7890
export NO_PROXY=mail.example.org:587,.corp.example.org
pnpm run doctor
pnpm start
```

- HTTPS、WSS 和启用 TLS 的 SMTP 优先用 `HTTPS_PROXY`，缺省时使用 `HTTP_PROXY`。两者接受 `http://` 和 `https://` 地址。每个变量都兼容小写，同名变量以非空小写值优先。地址或协议无效时启动报错。代理连接失败时，请求失败，避免流量意外转为直连。
- `NO_PROXY` 按目标主机匹配，多个值用逗号隔开。域名及其子域可写 `.example.org`，只匹配子域可写 `*.example.org`。支持 IP、主机加端口、`[IPv6]:端口` 和全局直连 `*`。Unix socket、本机回环，以及使用单段主机名、私网 IP、`.local` 或 `.internal` 的平台和邮件连接直接访问。内网自定义域名请列入 `NO_PROXY`。
- 网关须允许目标端口的 CONNECT。Webhook 和 QQ 媒体还要求本机 DNS 返回全部为公网的地址，并允许向已校验的 IP 建立隧道。TLS 始终校验原目标身份。若 SMTP 端口被网关限制，可按网络策略将邮件主机和端口加入直连例外。
- Webhook 和 QQ 媒体的每次代理请求只解析一次目标域名。全部地址通过公网校验后，从 DNS 首选地址族开始交替尝试 IPv6 和 IPv4。每个非末位地址最多用 1.2 秒建立隧道并完成 TLS 握手，所有尝试共用原请求期限。只有连接阶段的临时网络故障才会触发地址切换。证书错误、代理拒绝或限流均停止切换。向源站发起 HTTP 请求后，即使未收到响应也不会换地址重发。Webhook 队列仍可能按原策略重试，接收端应按事件 ID 去重。
- 通过服务管理器将这些变量传入进程。配置目录内的 `.env` 由 imdot 按名称读取应用凭据，代理变量需在进程启动前导出。分开部署时，给 daemon 和 HTTP 前端传入相同的代理环境，修改后重启对应进程。含认证信息的代理地址属于凭据，应通过私有环境文件注入，并保护到网关的连接。

## 本机客户端

### stdio

在客户端配置 Node、入口和配置文件的绝对路径。用 `command -v node` 找到当前 Node。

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

选择本机 Streamable HTTP，客户端使用 `http://127.0.0.1:8787/mcp` 或实际端口。通过客户端的私密设置提供 `Authorization: Bearer <令牌>`。令牌来自 `mcp.bearerEnv` 指定的环境变量，默认 `IMDOT_MCP_TOKEN`，进程环境优先于配置同目录的 `.env`。

**云端 ChatGPT 请使用[远程 OAuth](chatgpt.md)**。启用 `mcp.publicOrigin` 后，HTTP 不再接受本机固定 Bearer。所有模式均保持本机回环监听，MCP 拒绝浏览器 Origin。只信任本机 Host 和显式配置的公开 Host。每个 POST 一条 JSON-RPC 消息，请求体上限 512 KiB。通知返回 202，GET 和 DELETE 不提供独立 SSE 流。MCP Events 使用出站 HTTPS 回调。

### 协议版本

- [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 在单次请求中携带版本及客户端信息。客户端可先用 `server/discover` 发现工具和事件能力，也可直接调用已知工具。保留 `MCP-Protocol-Version`、`Mcp-Method` 以及工具调用的 `Mcp-Name`。请求头与正文不一致返回 HTTP 400、`-32020`。发现与工具列表只允许私有缓存，当前新鲜期为零。
- [MCP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 等旧客户端继续走 `initialize`，HTTP 使用单个 JSON 响应。两代客户端共用地址、权限和 daemon，HTTP 逐请求认证，不依赖前端会话。stdio 按首个协商结果固定连接版本。
- 升级到 0.3.0 时请同时更新并重启 daemon 和 MCP 前端，以支持新版事件取消格式。保持原配置及 `.imdot` 时无需仅为协议升级重新配对。

## 分开部署

在两个独立的终端中分别运行 `pnpm run daemon` 和 `pnpm run mcp --transport http`。为了在前端鉴权配置故障时仍保持平台和邮件工作，建议分开部署。独立 daemon 遇到损坏的 OAuth 授权库会报告未就绪并停发关联订阅，仍可处理本机工具及所有者邮件。合并启动时 HTTP 初始化失败会让启动命令退出。可使用 [systemd 用户服务](container.md#systemd-用户服务) 分开监督。只改本地 HTTP 端口或在本机两种传输之间切换时，可单独重启前端。要变更公开域名、平台账号、权限、回调策略和邮件规则，需重启 daemon 和前端。配置不一致时本机请求会被拒绝。客户端还需重新扫描工具和事件。

## 就绪与停机

插件里看不到事件、缺少订阅入口或回调验证失败时，在服务所在机器运行 `pnpm run doctor --events`（安装版 `imdot doctor --events`）。它会检查本机事件目录和 JSON Schema，读取已有的授权、订阅、回调与投递记录，并给出[分阶段排查建议](webhooks.md#用-doctor-定位问题)。只想检查本机目录时加 `--offline`。

`pnpm run status` 从 daemon 读取脱敏 JSON。单独的 HTTP 前端不出现在 daemon 的 `mcp` 状态中。可以用 `pnpm run status --check` 获取同样的 JSON，并在未就绪时得到非零退出码。

- `ready` 要求已配置的平台连接全部就绪、已启用的事件服务已加载且没有待持久删除的订阅、已配置的邮件组件可接收任务。某个平台离线时，其他平台可继续工作。此检查不验证外部邮件送达、订阅是否匹配或远端 HTTPS 的可达性。
- `snowluma.state` 和 `telegram.state` 分别显示连接状态。QQ 断开后按 1–30 秒退避重连。Telegram 遇到 429 时尊重上游等待时间，遇到已注册 webhook 时暂停轮询并定期复查。
- 通知中心看 `notifications.delivery` 和 [`notifications.listen`](listen.md)。启用通知中心时，监听恢复库无法打开会导致就绪检查失败。细粒度事件在单平台时看 `events`，双平台时看 `events.snowluma` 与 `events.telegram`。强制邮件看 `mandatory`。详细计数见[事件](webhooks.md)与[邮件](delivery.md)。
- `calls` 只统计到达 daemon 的工具请求，包括已复用的回执。可查看 `succeeded`、`failed`、`pending`、并发峰值 `highWatermark` 和最近耗时 `lastDurationMs`。其中 `calls.oauth` 单独统计通过有效 OAuth 授权执行的成功和失败次数，方便区分远程调用与本机测试。计数随 daemon 重启归零，不保存工具名、参数或结果。
- 正常 SIGINT / SIGTERM 会先停止接收新工具请求，给在途工具最多 5 秒返回回执，再给邮件和回调最多 8 秒并行排空。保留 socket 直到投递组件关闭。强制停止可能丢失内存任务。已在途的写请求、邮件或回调可能已生效，结果不明时请先查上游。

## 升级与回退

启用通知中心时，先阅读[会话监听的部署和回退步骤](listen.md#升级与验证)，尤其要留意新订阅的实例标识及未确认记录。升级时检查启动环境中已有的代理变量。保留需要的网关地址和直连例外，原有 `imdot.json` 可直接使用。请确认网关支持签名回调所需的 IP 隧道，并核对远程 WSS 与 SMTP 的出站路线。

启用[长期 OAuth 授权](chatgpt.md#完成配对)时，请同时升级常驻进程、HTTP 前端和用于配对的 CLI。新版本读取旧授权时保留原有效期。旧版不识别长期授权，混用旧版进程或回退时可能将它清理，之后需重新配对。

1. 在独立的源码目录运行 `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run check`、`pnpm test`。保留上一版源码、锁文件和原始私有配置。不要将真实凭据复制到测试目录。
2. 用新 CLI 对原始配置运行 `doctor --offline` 和 `catalog`。v1 旧配置可直接加载。已启用通知中心时，请先阅读[偏好导入和重新订阅步骤](notifications.md#升级已有配置)。从 0.4 升级到 0.5 时，省略 `snowluma.reads` 仍提供 53 项基础读取。需要[扩展读取](snowluma-actions.md)时在向导核对页添加，显式列表保持不变。所有写操作仍逐项授权。先确认每个[回调队列](webhooks.md#排查未收到事件)的 `pendingRemovals` 为零，再停止旧服务。
3. 停机后将 `imdot.json`、`.env`、`.imdot/` 作为同一私有备份加密保管，跳过临时 socket。订阅文件含筛选条件、回调地址和密钥。授权缓存与密钥都须保护。保持旧服务停止，先启动新 daemon，再启动对应版本的 MCP 前端，或仅用 `start` 合并启动。
4. 用 `status --check` 和客户端只读查询验证。如曾临时关闭 HTTP 鉴权，请在启用新版本前更换本地 Bearer，复核旧订阅及平台授权。不要沿用无认证的反向代理入口。
5. 回退前先停机，使用旧代码、旧配置和匹配的状态格式。不要用旧备份恢复已经撤销的授权或订阅。升级后若已发生新操作，应核实 Telegram 更新位置、未确认的写请求与邮件受理情况，避免重复处理。
