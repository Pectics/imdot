# 让 Dot 远程连接 imdot

[首页](../README.md) · [配置](setup.md) · [部署](deployment.md) · [事件](reference.md)

这条路径适合能添加自定义 MCP 服务器的单一可信所有者。ChatGPT 的账号、工作区和 Dot 可用能力仍由宿主决定。先确认自己的客户端能添加自定义 MCP 服务并选择 OAuth。参见 [ChatGPT 接入流程](https://developers.openai.com/plugins/deploy/connect-chatgpt) 和 [OpenAI 认证说明](https://developers.openai.com/plugins/build/auth)。

## 1　选择入口

**有专用域名**　运行 `pnpm run setup`，选择「ChatGPT · 远程 OAuth」。输入公开的 HTTPS 源地址，例如 `https://dot.example.com`。保留本地端口 8787。域名要由你控制，不要填写 `/mcp`、账号、查询或片段。

已有配置可在核对页选择「修改 MCP 接入方式」。手动配置时只需设置以下字段，其他平台和通知配置保留。远程 QQ 必须指定 `snowluma.selfId`。首次接入可以先只开少数读取权限。

```json
{
  "mcp": {
    "transport": "http",
    "port": 8787,
    "publicOrigin": "https://dot.example.com"
  }
}
```

**无公网入口**　若工作区支持 [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)，可在可信私有环境中将隧道指向 [stdio 命令](deployment.md#stdio)。隧道对端能以本机客户端的权限访问该配置，必须限制隧道使用者。不要把隧道的控制凭据写入 imdot 配置。这条路径取决于工作区隧道权限，无需继续下面的公网步骤。

## 2　配置反向代理

可使用[容器部署的 HTTPS 模式](container.md)，也可以让现有代理终止 TLS。原生部署时先用 `pnpm start` 启动服务。以下示例适用于与 imdot 同一网络命名空间的 Caddy，将域名替换为实际域名。

```caddyfile
dot.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

使用独立域名，保留请求方法、路径、查询串、Cookie、Origin、Authorization 和响应的 WWW-Authenticate、Set-Cookie、Location。代理须保留该域名的 Host 或重写为本机上游地址。服务不会从转发头推断授权域名。不要删除 Origin、把令牌写入 URL、记录授权请求正文或缓存 OAuth 响应。不要开启跳转到其他主机、额外的网页登录或浏览器挑战。

新版 ChatGPT 可以直接请求 `server/discover`。代理需原样转发 `MCP-Protocol-Version`、`Mcp-Method` 和 `Mcp-Name`。若出现 HTTP 400 和 `-32020`，请核对代理是否过滤了这些头，以及头与 JSON-RPC 请求是否一致。旧客户端继续在同一地址使用 `initialize`。[MCP HTTP 请求头约定](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

| 请求 | 核查点 |
| --- | --- |
| `POST /mcp` | 未授权返回 401 和发现地址，授权后支持 Streamable HTTP。MCP 拒绝带有浏览器 Origin 的请求 |
| `GET /.well-known/oauth-protected-resource/mcp` 或根级资源文档 | `resource` 为公开的完整 MCP URL |
| `GET /.well-known/oauth-authorization-server` | `issuer` 为 HTTPS 源地址，提供授权、令牌和撤销端点 |
| `GET /oauth/authorize`、`POST /oauth/consent` | 浏览器授权页、同源表单和一次性配对 |
| `POST /oauth/token`、`POST /oauth/revoke` | 客户端换取、轮换和撤销令牌 |

**保持服务运行**，在另一终端检查 CIMD。第一条命令检查本机能否访问 ChatGPT 的客户端文档，以及已配置的平台和邮件凭据。第二条通过公开域名检查 OAuth 发现、授权页和无效授权码拒绝。它不会发起配对，也不接触账号数据。

```bash
pnpm run doctor --client-mode cimd
pnpm run doctor --remote --client-mode cimd
```

若需经网关访问 ChatGPT，请先配置[出站代理](deployment.md#出站代理)，让检查命令与服务使用相同环境。签名回调还要求网关允许向已校验的公网 IP 建立 CONNECT 隧道。订阅时可从[挑战诊断](webhooks.md)核对回调连接阶段。

`doctor`、`doctor --remote` 和 `plugin` 共用 `--client-mode`。默认 `auto` 优先选择与当前域名匹配的本机自定义客户端。指定 `cimd` 可跳过备用凭据，指定 `provided` 则必须有匹配的客户端。离线检查不读取凭据，不能与 `provided` 同用。事件诊断只在加 `--remote` 时接受 `--client-mode`。

## 3　从 ChatGPT 发起连接

打开插件管理，选择「添加自定义 MCP 服务器」。填写名称 `imdot` 和完整地址 `https://dot.example.com/mcp`，选择 OAuth，展开高级设置，等自动发现完成。将示例中的域名换成自己的。

### 优先使用 CIMD

| 界面字段 | 填写或核对 |
| --- | --- |
| 注册方法 | 客户端标识符元数据文档（CIMD）。无需填写客户端 ID 或密钥 |
| 客户端元数据文档 | `https://chatgpt.com/oauth/client.json` |
| 回调 URL | `https://chatgpt.com/connector_platform_oauth_redirect`，使用界面自动给出的值 |
| 基础授权范围 | 填 `imdot`。默认长期有效，不需要 `offline_access` |
| 默认请求的权限范围 | 可保留自动发现的值。已有插件只申请 `imdot` 时可直接重新连接，无需删除重建 |
| 授权网址与 Token URL | `https://dot.example.com/oauth/authorize` 和 `https://dot.example.com/oauth/token` |
| 注册地址 | 留空，imdot 不提供 DCR |
| 授权服务器基础地址与资源 | `https://dot.example.com` 和 `https://dot.example.com/mcp` |
| PKCE / 令牌认证 / OIDC | 支持 S256，公共客户端认证为 `none`，OIDC 保持关闭 |

**如果端点全空、CIMD 和 DCR 都不可用**，先重新运行上面的公网检查。HTTP 502、503 或 504 时先检查 imdot 进程和代理上游，恢复后重新填写服务器地址或重开表单。只有 DCR 不可用时可直接继续。核对自己的域名和授权范围，创建私有插件并选择「继续连接」，然后[完成配对](#完成配对)。

遇到 [Cloudflare HTTP 525](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-525/) 时，按报错时间核对代理到源站的 TLS 握手、证书和日志。若使用托管隧道，请一并检查服务商状态。无需重置已配对的客户端。

### 仅「用户自定义 OAuth 客户端」可选

保持 `pnpm start` 运行，在另一终端执行 `pnpm run oauth-client`。安装版使用 `imdot oauth-client`。已有自定义客户端时会复用原凭据，正在运行的新版服务会直接识别。按下表填写 ChatGPT 表单。

| 字段 | 填写内容 |
| --- | --- |
| MCP 服务器地址 | `mcp.publicOrigin` 后加 `/mcp` |
| 注册方法 | 用户自定义 OAuth 客户端 |
| 客户端 ID | 命令显示的 `imdot_` 开头的 ID |
| 客户端密钥 | 在本机打开配置旁的 `.imdot/chatgpt-client.json`，复制 `client_secret` 的值，不含引号 |
| 令牌端点认证方法（如有） | `client_secret_basic`，也支持 `client_secret_post` |
| 授权与令牌端点（如需手填） | 在同一公开域名下分别使用 `/oauth/authorize` 和 `/oauth/token` |
| 作用域 | `imdot` |

核对返回地址。默认只匹配 `https://chatgpt.com/connector_platform_oauth_redirect`。如果管理页显示带专属 ID 的地址，执行 `pnpm run oauth-client --redirect-uri 'https://chatgpt.com/connector/oauth/实际ID'`，粘贴管理页的精确地址。运行 `pnpm run doctor --remote --client-mode provided` 检查自定义客户端授权页和缺少密钥时的拒绝响应。通过后重新连接并完成配对。不能把浏览器的配对码填入客户端密钥栏。

客户端密钥只放在本机 0600 文件和 ChatGPT 的专用凭据栏。生成命令、诊断和插件 ZIP 不显示密钥。切换域名或需要重置客户端时，执行 `pnpm run oauth-client --rotate`，并重新填写 ID 和密钥。更换客户端或回调将使原来的刷新令牌无法用于新客户端。要立即停用所有已签发的访问令牌和关联订阅，另行执行 `pnpm run revoke`。请妥善保存私有文件，不能转发到聊天。

### 完成配对

[查看配对页示例](consent.png)。页面会跟随系统切换浅色与深色。

1. 在打开的授权页核对地址栏域名，确认是刚才自己从 ChatGPT 发起的连接。授权期限默认选中「长期有效，直到撤销」。**长期令牌泄露后可一直被使用，直到撤销。** 临时测试可改选「仅 1 小时」。
2. 在项目终端运行 `pnpm run pair`。自定义配置时加 `-c /绝对路径/imdot.json`。核对终端显示的权限，把一次性配对码粘到**自己域名下的授权页**，确认期限后选择「允许连接」。不要把配对码贴进聊天或发给他人。
3. 配置了平台时运行 `pnpm run status --check`，检查 `ready` 和 `oauth.clients`。回到 ChatGPT，在新会话中选中 imdot。QQ 可用这句做只读验收，**“只调用一次 imdot 的 snowluma_get_status，返回 online、good 和 retcode。”** 再看 `calls.oauth.succeeded` 是否增加。空服务没有平台工具，可参考[只读配置](../examples/chatgpt.json)。
4. 检查工具及事件范围后，将插件提供给已有的 Dot。若需验证订阅，请使用专用测试会话，分别观察对应[回调队列](webhooks.md#排查未收到事件)的 `subscriptions` 和 `accepted`。

授权页有效期 10 分钟，终端配对码有效期 5 分钟，重新生成会替换旧码。授权码限一次使用，有效期 60 秒。不要接受来自聊天、邮件或第三方的授权链接。

### 检查事件订阅

在服务所在机器运行 [`pnpm run doctor --events`](webhooks.md#用-doctor-定位问题)。需要同时核对公网 OAuth 时可用 `pnpm run doctor --events --remote --client-mode cimd`，使用自定义客户端时换成 `provided`。本机请求元数据得到 HTTP 200、未授权访问 `/mcp` 得到 401，说明从这台机器能走通对应的发现步骤。ChatGPT 的入站路径需要从客户端发起请求，按时间核对反向代理日志和已鉴权的 HTTP 计数。

按 [OpenAI 的 MCP Events 指南](https://developers.openai.com/plugins/build/mcp-events#test-in-chatgpt)刷新插件工具，在有权使用 imdot 的云端会话或 Dot 中测试。使用 `pnpm start` 合并启动时，运行 `pnpm run status`，查看 `httpRequests` 下的 `events/list`、`events/subscribe`、`events/unsubscribe`。目录可能被缓存，HTTP 200 也可能包含协议错误。

订阅和取消分别看 `lastRpc.outcome`，用 `lastRpc.httpSeq` 在 [`subscriptionChanges.recent`](webhooks.md#订阅诊断) 中找到同一次请求。若订阅记录为 `created`，随后取消记录为 `removed` 且 `previousSubscribe` 指向该订阅的 `seq`，说明订阅已保存又被取消。若订阅返回 `error`，先看 `code`、`reason` 和 `challenge`。通过对应队列的 `subscriptions` 确认有有效订阅，再验证匹配的消息能否唤醒对话。

日常提醒订阅一次 [`imdot.notification`](notifications.md)，`arguments` 传 `{}`。核对 `notifications.delivery.subscriptions` 和 `notifications.delivery.accepted`。Dot 可通过两个偏好工具管理免打扰。连续聊天时可用 [imdot_listen](listen.md) 确认上一批并优先提取积压，结束时带上 `ack` 并设 `timeout_seconds: 0` 只做确认。专门任务仍使用 QQ、Telegram 细粒度事件。

启用、关闭通知中心或更改来源平台、正文、媒体权限时，远程授权范围会变化。请重新配对并刷新工具，核对和续订所需的事件。旧授权下的订阅会暂停。

## 4　确认授权边界

- 支持本机登记的自定义客户端和 ChatGPT 的稳定 [CIMD](https://chatgpt.com/oauth/client.json) 和回调 `https://chatgpt.com/connector_platform_oauth_redirect`。CIMD 模式会核对该文档。自定义模式独立验证客户端密钥，无需下载 CIMD。两种方式都校验登记的回调、S256 PKCE 和 `resource`，返回精确的 `iss`，并隔离授权码、刷新令牌与撤销操作。未实现 DCR。
- `imdot` 授予本配置中可见的工具和订阅权限。默认长期授权的访问令牌没有自动到期时间，[令牌响应](https://www.rfc-editor.org/rfc/rfc6749#section-5.1)省略 `expires_in` 和 `refresh_token`。客户端或工作区仍可要求重新认证。「仅 1 小时」签发限时访问令牌，到期后需要重新配对。
- 兼容已有的轮换模式。客户端同时请求 `imdot offline_access` 时，授权页额外提供「自动续期，最长 90 天」。选用此模式后访问令牌最长 1 小时，[刷新请求](https://www.rfc-editor.org/rfc/rfc6749#section-6)只申请 `imdot` 时，本次访问范围收窄，刷新令牌仍然轮换。订阅不受影响，90 天上限也不会顺延。重用旧刷新令牌会[撤销对应会话](https://www.rfc-editor.org/rfc/rfc9700#section-4.14.2)。
- 运行 `pnpm run status` 可查看 `oauth.sessions`（当前配置有效授权数）、`oauth.permanent`（长期授权数）、`oauth.renewable`（轮换模式授权数）和 `oauth.clients`（按 CIMD 和自定义客户端计数）。`oauth.firstExpiry` 与 `oauth.nextAccessExpiry` 只统计有限期限，均使用 UTC。
- `oauth.activeAccess` 为未过期的访问令牌数，`oauth.nextAccessExpiry` 为其中最早到期时间。空闲期间访问令牌过期时，可续期授权仍能保留。下次由 ChatGPT 发起调用后，检查 `oauth.refreshes` 是否增加。该值只统计当前有效授权的成功轮换，授权到期或撤销后对应计数也会移除。
- 备用客户端文件格式错误或权限不符合要求时，HTTP 前端停用自定义客户端注册，保留独立的 CIMD 流程。修复本机文件后即可重新使用自定义客户端。
- HTTP 前端重启后已发放的令牌仍可使用。正在填写的浏览器表单需要重开。变更公网域名、平台账号或平台权限后，需要重启并重新授权。只改本地端口或所有者邮件规则不会改变 OAuth 授权范围。
- `pnpm run revoke` 撤销当前配置目录下的**所有** OAuth 连接、待用配对码和未交换的授权码。切换回本机模式后也可以执行。关联的事件停止后续投递，平台事件及通知中心的 `suspended` 分别显示暂停的订阅数。已发往网络的请求无法撤回。所有者强制邮件和本机客户端订阅独立运行。
- 仅向可信所有者开放。不要把自己的账号做成共享服务。命令行、代理和客户端都不应记录凭据、请求体或包含授权参数的查询串。

### 排查反复要求重新配对

先运行 `pnpm run status`。`ready` 表示服务和已配置的平台就绪，远程授权需单独看 `oauth`。升级不会恢复已到期、被撤销或此前已转为临时的授权，这些连接需要重新配对一次。

| 观察结果 | 下一步 |
| --- | --- |
| `renewable > 0`、`activeAccess = 0` | 空闲时很常见。从 ChatGPT 调用一次只读工具，检查 `refreshes` 和 `calls.oauth.succeeded` 是否增加。 |
| `permanent > 0` | 已有长期授权。仅有长期连接时，`renewable` 和 `refreshes` 均为 0 属正常情况。 |
| `sessions > 0`、`permanent = renewable = 0` | 只有临时授权。若要长期使用，重新连接并选择「长期有效，直到撤销」。 |
| `sessions = 0`、`otherConfigSessions > 0` | 同一域名还有其他配置的授权。核对账号、工具权限和通知设置，为当前配置重新配对。 |
| `sessions = 0` | 查看下方的到期及撤销记录。若要恢复访问，在 ChatGPT 重新连接并核对授权期限。 |
| 公网请求失败 | 用 `pnpm run doctor --remote --client-mode cimd` 或 `provided` 单独检查代理和 TLS。该检查不使用现有授权。 |

`oauth.recent` 只显示当前配置近 7 天各类事件的最近时间（UTC）。多条连接共享统计，无法据此识别某个账号或请求。未发生的项目省略，旧版本没有历史记录。运行 `pnpm run revoke` 会同时清空这些时间。

- `issuedPermanent`、`issuedRenewable` 和 `issuedTemporary` 分别表示已签发长期、轮换和临时授权。
- `refreshedDefault`、`refreshedImdotOnly` 和 `refreshedWithOffline` 分别表示刷新时省略范围、只请求 `imdot` 和同时请求 `offline_access`。三者均已轮换刷新令牌。
- `expiredTemporary` 和 `expiredRenewable` 记录授权到期时间，在启动或每小时清理后可见。访问令牌单独过期不计入。
- `revokedByClient` 表示客户端撤销，`revokedOnReuse` 表示旧刷新令牌被重用。后者可能来自并发刷新、网络重试或凭据泄露，仅凭记录无法区分。请核实客户端和代理，避免对令牌端点做自动重试。

## 导出私有插件

如果你的环境支持从 ZIP 导入插件，可用下面的命令在本地生成连接清单。直接添加自定义 MCP 服务器时无需此步骤。安装版将 `pnpm run plugin` 换成 `imdot plugin`。

```bash
pnpm run plugin -c imdot.json --client-mode cimd --output imdot-plugin.zip
```

- 需要 `mcp.publicOrigin`。输出采用 [OpenAI 文档中的兼容格式](https://developers.openai.com/plugins/deploy/submission)，包含 `.codex-plugin/plugin.json` 和 `.mcp.json`。后者声明公开地址、OAuth 端点、客户端注册方法和 `imdot` 作用域。需要自定义客户端时将 `cimd` 换成 `provided`，导出包会包含客户端 ID，密钥需在 ChatGPT 单独填写。
- 文件权限 0600，已有文件不会被覆盖。版本、公开地址、客户端模式及 ID 相同时会生成相同的 ZIP，可用命令打印的 SHA-256 核对。不会打包账号、通知规则、令牌、助手指令或服务器程序。
- 导出不上传、注册或部署任何东西。ZIP 中含你的公开域名，仅供自己的私有环境使用。导入后仍需完成 OAuth 配对，能否导入由宿主权限决定。
