# 安装和配置

[回到首页](../README.md) · [查看所有原生工具](reference.md) · [验证](verification.md) · [部署](deployment.md)

## 1　准备

在项目目录运行 `node -v`、`pnpm -v` 和 `openssl version`。如果使用 nvm，先在当前 shell 选择 Node 26。运行 `pnpm install --frozen-lockfile --ignore-scripts` 安装依赖，然后用 `pnpm run setup` 编译项目并启动终端向导。

![以 QQ 为例，从登录账号到开启通知](setup.svg)

**第一次建议先做只读验证。** 可选 QQ、Telegram，或同时接入两者。以 QQ 为例，选择 stdio、只读、关闭 MCP Events 和 Mandatory Email。尚无平台账号时可选「暂不接入平台」，用 [空配置](../examples/empty.json) 测协议。空配置无需启动 daemon。

方向键选择，空格切换多选项，回车确认。普通文本项输入 `?` 查看说明。编辑已有的可选列表时，输入 `:clear` 清空原值。切换平台账号后请重新选择写权限，核对保留的读取、目标和邮件规则。令牌和密码可直接粘贴，向导用圆点遮蔽，密码中的空格会保留。输入 HTTP Bearer 时可按回车自动生成。已有凭证按回车保留。

保存前可在核对页返回修改任一模块，Ctrl+C 放弃未保存的修改。在等待 Microsoft 或 Google 登录时，Ctrl+C 只中止当次授权。选择「保存并检查连接」会先保存，再运行只读检查。检查失败可重试或单独修改出错的部分。已有配置可再次运行 `pnpm run setup`，确认进入修改模式。非交互输入仅允许新建配置。

| 文件 | 内容 |
| --- | --- |
| `imdot.json` | 平台、地址、账号、权限、通知规则及凭证引用 |
| `.env` | 粘贴或生成的凭证、Microsoft 或 Gmail 缓存加密密钥 |
| `.imdot/microsoft-*.enc` | 按应用和账号隔离的加密 MSAL 缓存 |
| `.imdot/gmail-*.enc` | 加密后的 Google 桌面凭据和授权缓存 |
| `.imdot/subscriptions-*.json` | 按平台和账号分隔的订阅条件、回调 URL、签名密钥及到期时间 |
| `.imdot/telegram-offset-*.json` | Telegram 轮询的确认位置与保存时间 |
| `.imdot/chatgpt-client.json` | 自定义客户端 ID、密钥、MCP 地址与注册回调，仅在 `oauth-client` 命令登记后创建 |
| `.imdot/authorization.sqlite` | 启用远程 OAuth 时的令牌摘要、授权关系和有效期 |
| `.imdot/notifications.sqlite` | 通知中心的会话偏好与到期时间，按平台和账号隔离，不存消息正文 |
| `.imdot/writes.sqlite` | 首次使用防重键时创建，只有按平台账号隔离的键摘要与到期时间，不存收件人、正文或回执 |

文件权限为 0600，私有目录 `.imdot` 为 0700。用 `-c /绝对路径/imdot.json` 可指定配置，以上文件均相对配置所在目录定位。同目录的配置共用 `.env` 和运行状态，多个独立实例请分目录。进程环境中的同名值优先，向导会保留 `.env` 中的其他设置。含多种引号和井号、无法直接引用的值，向导会在对应行加上 `# imdot:base64url` 标记并在读取时自动还原。请让 imdot 直接加载这份文件。停用功能不会删除已保存的凭证。切换或撤销账号时，请同时处理不再需要的凭证和授权。

### 手写配置和编辑器提示

使用 `node dist/cli.js schema > imdot.schema.json` 生成本地 JSON Schema。安装版使用 `imdot schema`。在 `imdot.json` 顶层加入 `"$schema": "./imdot.schema.json"` 后，兼容的编辑器可提示读取与写入动作名、事件类型和参数。该文件只供编辑器使用，imdot 不会访问其中的 URL。跨字段约束、账号要求以及网络和凭据检查仍以 `doctor` 为准。

## 2　配置平台

### QQ · SnowLuma

使用你有权接入的 SnowLuma 账号。在其网络设置中启用正向 WebSocket 服务，同时提供动作与事件，消息格式优先选数组。从该服务的设置核对地址、令牌和登录 QQ 号。配置页面、反向 WS、HTTP 动作端口不能替代正向 WS。部署在远端时，先确认入口允许 WebSocket Upgrade、保留 Authorization 头并能提供可信证书。不同版本和反向代理的路径可能不同。

<details>
<summary>平台、配置版本和地址 · version / snowluma.url</summary>

顶层 `version` 固定为 `1`。不配置 `snowluma` 就不注册 QQ 工具。正向 WS 常见本机示例为 `ws://127.0.0.1:3001/`。跨主机示例为 `wss://qq.example.invalid/ws`，请替换为实际服务地址。只在回环地址允许 `ws:`。URL 禁止用户名、密码、查询及片段，访问令牌只进入 `Authorization: Bearer` 请求头。不会自动跳转或回退到明文。

</details>

<details>
<summary>登录账号与超时 · selfId / timeoutMs</summary>

`selfId` 填登录该 SnowLuma 实例的正整数 QQ 号。它用于核对身份、排除自发消息、识别群内提及、隔离订阅。与希望接收私聊的目标 QQ 号无关。仅本地只读且未启用 QQ 平台事件、通知中心和强制邮件时可省略，此时连接首个账号后在进程内锁定。`timeoutMs` 默认 10000，范围 500–60000，适用于握手及每次动作。除身份和状态查询外，读取前先核对登录账号。每次写入前重新检查登录账号和在线状态，核验和写操作共用这一时限。核验失败不会执行写入。已提交后超时的写操作有可能已到达上游。

</details>

<details>
<summary>如何提供凭据 · tokenEnv / tokenFile</summary>

在向导中直接粘贴令牌，无需 `Bearer ` 前缀。向导默认把它保存为 `.env` 中的 `IMDOT_SNOWLUMA_TOKEN`。手工维护的 JSON 仍支持 `tokenEnv` 指定变量名，或 `tokenFile` 指定单行令牌文件的绝对路径，二者只能选一。令牌应由常驻进程和在线 doctor 读取，MCP 前端不需要它。

</details>

<details>
<summary>读取、写操作和目标 · reads / writes / writeTargets</summary>

省略 `snowluma.reads` 时保留 53 项基础读取工具。要添加扩展读取，在向导核对页进入「选择 QQ 只读工具」，按分类逐项勾选，或选「全部当前只读工具」保存本版 95 个名称。显式列表会替换默认值。显式指定 `reads: []` 关闭读取工具。即使关闭读取工具，启用的事件、邮件和写操作仍可独立工作。

`writes` 默认 `[]`。前四项按顺序为群聊、私聊、表态和撤回。另有拍一拍、已读、合并转发和收藏表情等独立权限。可加 `"writeTargets": {"groups":[20001],"users":[30001]}` 将写入限定到指定群和私聊。配置后空列表表示该类目标均不可写。省略整个 `writeTargets` 则对已授权动作不另限目标。设置会话限制后，账号级写入会隐藏。向导和 `doctor --offline` 会提示不生效的选择。详见[基础工具](native.md)及[扩展工具与权限](snowluma-actions.md)。更改后重启服务并刷新客户端工具目录。

</details>

### Telegram Bot API

选择 Telegram 后，粘贴 BotFather 签发的完整令牌。核对向导从令牌提取的机器人 ID，服务还会通过 `getMe` 验证。可选 `reads`、`writes` 和 `writeChatIds`，聊天 ID 须保留负号。

`polling` 和 `events` 默认关闭。使用 Telegram 强制邮件、通知中心或细粒度事件前，须确认不与其他消费者共用机器人，再启用独占长轮询。若已有 webhook，imdot 不会删除它。只用 Bot API 工具时保持关闭即可。[接入与排查](telegram.md) · [筛选字段](telegram-events.md)

## 3　MCP 和 Agent 管理的事件

云端接入请选「ChatGPT · 远程 OAuth」，填写专用 HTTPS 源地址 `mcp.publicOrigin`。完成反向代理后保持 `pnpm start` 运行，在另一终端用 `pnpm run doctor --remote --client-mode cimd` 验证路由，再按[配对指南](chatgpt.md)接入。启用后 HTTP 端口只接受 OAuth 访问令牌。本机使用 stdio 或独立 Bearer。

<details>
<summary>入口和鉴权 · mcp.transport / port / bearerEnv</summary>

`stdio` 前端由 MCP 客户端启动，标准输出只写协议消息，客户端配置使用绝对路径。

选 `Streamable HTTP` 后，`pnpm start` 会自动启动 HTTP 前端，固定监听 `127.0.0.1`，`port` 默认 8787。客户端使用启动时打印的地址，默认是 `http://127.0.0.1:8787/mcp`，请求带上 `Authorization: Bearer <令牌>`。`bearerEnv` 默认 `IMDOT_MCP_TOKEN`，使用独立的至少 32 个随机 ASCII 字符。不要复用 QQ 令牌或 SMTP 授权码。禁止通过公网端口转发裸露该服务。客户端配置示例见[部署手册](deployment.md)。

</details>

<details>
<summary>订阅开关和回调域名 · snowluma.events / callbackHosts</summary>

`snowluma.events` 默认 `true`。启用后允许已认证的客户端发现、创建、刷新和取消 QQ 消息和通知事件的订阅。`callbackHosts` 为可选非空域名数组，按完整主机名比较，向导用逗号分隔。知道接收端域名时建议填写。不填时，仅允许通过签名挑战、公网地址检查及 TLS 验证的 HTTPS 端点。每次投递都会重新检查地址，禁止跳转。`events: false` 停止处理这些订阅，已有订阅文件可能保留到下一次开启时检查过期时间。需要永久移除时先在客户端取消订阅。

</details>

### 通知中心

在核对配置页选择「开启或关闭 Dot 自主通知」，勾选可接收入站消息的平台。保存并重启后，Dot 订阅一次 `imdot.notification` 即可接收来自各会话的单条通知，并能通过工具管理免打扰。回调地址需要符合所有选中平台的 `callbackHosts` 限制。只开通知中心时也可在配置文件中设置 `snowluma.callbackHosts` 或 `telegram.callbackHosts`。详见[配置、升级和订阅](notifications.md#开启和关闭)。

## 4　Mandatory Email

所有者可使用 `mandatory.rules` 指定必须尝试通知的事件，并用 `mandatory.email` 配置发信。即使 Dot 静音会话或取消订阅，imdot 仍会为每条命中的入站事件尝试发信。

在 Dot 的通信设置中核对收件地址和所有者身份要求。选定发件服务商后填写 Dot 收件邮箱、正文预览偏好和规则。每次只使用所选服务商。仅确认没有受理的短暂失败允许有限重试，结果未知时不重发。详见[投递规则](delivery.md)。

<a id="outlook"></a>

### Microsoft Outlook、Hotmail 和 Microsoft 365

imdot 已内置 Microsoft 应用 ID。使用个人 Outlook 账号可以直接登录，无需注册应用、配置环境变量或填写客户端密钥。

1. 在「发件服务商」选择 Microsoft。已有配置从「配置邮件或重新授权」进入。
2. 在本机选择打开浏览器。SSH、无桌面主机可选择设备码，在手机或电脑上打开终端显示的微软网址，输入本次登录的一次性代码。请核对应用和账号后授权。组织账号可能需要管理员批准或禁用设备码，遇到这种情况可尝试本机浏览器。
3. 核对终端显示的登录邮箱。imdot 通过 [Microsoft Graph](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) 使用当前账号发信并保留已发送副本。无需填写 SMTP 主机或邮箱密码。令牌由 MSAL 自动刷新，授权撤销后可重新运行 setup 登录，保留原有通知规则。

**自部署可选**。如需使用自有应用，可选择「使用自己的 Microsoft 应用」并粘贴客户端 ID，或在首次授权前通过 `IMDOT_MICROSOFT_CLIENT_ID` 指定。已有授权会继续使用原应用。切换时选「使用 imdot 默认应用」或输入其他应用 ID，然后重新登录。

<details>
<summary>项目维护者或自部署者如何注册 Microsoft 应用</summary>

1. 登录 [Microsoft Entra 管理中心](https://entra.microsoft.com/)，切换到你有应用注册权限的目录。个人 Outlook 用户可以登录 imdot，但注册应用的维护者需要[可用的 Entra 目录](https://learn.microsoft.com/zh-cn/entra/identity-platform/quickstart-create-new-tenant)。
2. 进入「Entra ID → 应用注册 → 新建注册」。名称填 `imdot`，选择「任何 Entra ID 租户 + 个人 Microsoft 帐户」，重定向 URI 先留空，点击「注册」。[注册说明](https://learn.microsoft.com/zh-cn/entra/identity-platform/quickstart-register-app)
3. 进入「身份验证 → 添加平台 → 移动和桌面应用程序」，添加自定义重定向 URI `http://localhost`，不指定端口，点击「配置」。再在「身份验证」的设置中启用「允许公共客户端流」并保存，以支持设备码登录。[桌面应用配置](https://learn.microsoft.com/zh-cn/entra/identity-platform/scenario-desktop-app-configuration)
4. 进入「API 权限 → 添加权限 → Microsoft Graph → 委托权限」，搜索并勾选 [`Mail.Send`](https://learn.microsoft.com/zh-cn/graph/api/user-sendmail?view=graph-rest-1.0)，点击「添加权限」。imdot 会在登录时申请身份信息和 `offline_access`。无需应用程序发件权限、邮箱读取权限或客户端密钥。
5. 回到「概述」，复制「应用程序（客户端）ID」，在向导中选择「使用自己的 Microsoft 应用」后粘贴即可。首次授权后，配置保存 `provider: "microsoft"`、`clientId`、`accountId` 和发件邮箱。

授权缓存使用 AES-256-GCM 加密，默认自动生成 `IMDOT_MICROSOFT_CACHE_KEY`。同机持有密钥与缓存的用户可以使用该授权，请一并保护两者。也可单独通过进程环境提供这个密钥，使用 32 个随机字节的无填充 base64url 编码。

</details>

### Gmail

选择「Gmail · Google OAuth」，输入你从 Google Cloud 下载的桌面应用客户端 JSON 路径，使用本机浏览器登录授权。无需邮箱密码。仅请求发信和核实账号所需的权限。[申请、登录和长期授权说明](gmail.md)

### 其他邮箱

选择「其他邮箱 · SMTP」后，按服务商要求填写主机、加密方式及登录名，直接粘贴密码或授权码。旧版未填写 `provider` 的配置按 `smtp` 解析。示例见 [notifications.json](../examples/notifications.json)。

<details>
<summary>规则 · mandatory.rules</summary>

至少一条，最多 128 条。每条内部按「且」匹配，多条之间按「或」匹配，同一事件命中多条也只尝试一封邮件。

- `message_type: "group"` 可带 `group_id`、`user_id`、`at_self` 和 `contains`。建议指定群并设 `at_self: true`。不带群号会覆盖所有群。
- `message_type: "private"` 可带 `user_id`、`auto_reply` 和 `contains`。`auto_reply` 只看上游标记。遗漏标记时视为没有标记，不能据此识别所有自动回复。
- QQ 消息还可按原生段类型、回复目标、群内角色和 @全体成员筛选。[消息规则](reference.md#qq-消息筛选) · [QQ 通知规则](notices.md)
- Telegram 使用独立的 `telegram` 字段指定更新类型。[Telegram 规则](telegram-events.md) · [离线试算](reference.md#离线试算)
- QQ 消息的 `user_id` 是发送者 QQ 号。`contains` 是 1–200 个 UTF-16 码元的区分大小写字面字符串，只检查文本段。提及由原生 at 段或 CQ 提及识别，`@全体成员` 不算单独提及本人。自发回流不触发任一路径。

</details>

<details>
<summary>服务商、登录和收件人 · host / port / tls / owner / username / passwordEnv / dot</summary>

`host` 只填 SMTP 主机名，`port` 填端口。按服务商选择 `implicit`（通常 465，直接 TLS）或 `starttls`（通常 587，强制 STARTTLS）。两者均校验服务器证书。`owner` 是所有者发件邮箱，SMTP 登录名 `username` 默认与之相同。`passwordEnv` 默认 `IMDOT_SMTP_PASSWORD`，指向服务商的授权码或专用密码环境变量。此选项仅支持 SMTP 密码认证。`dot` 是独立的 Dot 收件邮箱。`doctor` 仅验证网络、TLS、认证，不测试收件人是否接受、是否进垃圾箱或 Dot 是否响应。[Nodemailer SMTP 文档](https://nodemailer.com/smtp)

</details>

<details>
<summary>发件副本和正文 · sentCopy / includeText</summary>

`provider` 为默认值，保留服务商自己的行为。SMTP 本身不提供管理已发送文件夹的统一方式。若服务商不自动留副本且需要自留，可选 `bcc-owner`，额外密送一份到所有者收件箱。这不会创建或删除「已发送」中的邮件。密送失败与主收件人分开计数。邮件队列最多并行处理两封。单次发件请求限 60 秒，明确的暂拒最多额外重试两次。

`mandatory.email.includeText` 默认为 `false`，开启后强制邮件的正文预览最多 2048 个 UTF-16 码元。邮箱服务商和接收端可能保留内容。通知中心的[正文预览](notifications.md#单独开启通知中心正文预览)和[缩略图](notifications.md#图片缩略图和视频封面)分别由 `notifications.includeText` 和 `notifications.includeMedia` 控制，两项默认关闭。

</details>

## 5　检查和启动

向导保存后可直接运行。离线检查只读 JSON，在线检查按配置验证平台在线状态、HTTP Bearer 格式或 ChatGPT 元数据、邮件服务授权。Microsoft 和 Gmail 可按需刷新加密缓存。这两种检查都不会发信。

```bash
node dist/cli.js doctor --offline
node dist/cli.js doctor
```

如果需要实际验证投递，可手动执行 `node dist/cli.js test-mail`。该命令会向配置的 Dot 地址发送一封固定内容的测试邮件，不含 QQ 消息。服务商接受请求后还需在收件端确认。

运行 `pnpm start`，按[部署手册](deployment.md)连接 MCP 客户端。配置了平台时，另开终端执行 `pnpm run status --check` 检查。`snowluma.state` 和 `telegram.state` 显示各自的连接状态，随服务启动的 HTTP 前端会报告 `mcp.state` 和 `mcp.url`。按 Ctrl+C 一起停止。不要把实际配置、环境变量、URL 查询串、回调密钥或账号信息贴进问题报告。

| 现象 | 下一步 |
| --- | --- |
| `ECONNRESET` | 连接被重置。运行 `pnpm run doctor` 重试，持续失败时检查网络和 WebSocket 服务。 |
| HTTP 401/403 或握手失败 | 核对正向 WS 路径、Bearer、代理转发和 TLS。核对本机 Bearer 或远程 OAuth 模式，MCP 端点不接收浏览器 Origin。 |
| 本机端口已被占用 | 检查是否已启动 HTTP 前端，或在向导中更换端口后重新运行 `pnpm start`。 |
| QQ 未就绪 | 查看 `status` 中的 `snowluma.problem`，核对登录账号、在线状态和服务端动作权限。 |
| 订阅失败 `-32015` | 检查回调域名限制、公开 DNS、证书及挑战响应。不能指向本机、私网或跳转。 |
| 提示配置不一致 | 确认前端和 daemon 使用同一份平台及通知设置。改动后按[部署顺序](deployment.md)重启。 |
| Microsoft 登录或续期失败 | 核对应用 ID 和公共客户端设置，重新进入邮件配置登录。组织策略可能限制设备码或发件授权。 |
| Telegram 409 | 检查 webhook 和其他轮询进程，避免抢占机器人的更新队列。 |
| Google 登录或续期失败 | 核对桌面客户端、发件范围与外部测试模式有效期，按 [Gmail 说明](gmail.md)重新授权。 |
| SMTP 连接失败 | 检查授权码、发件地址、端口和 TLS 模式。服务商要求 OAuth 时不要改为明文。 |
| 私有目录权限异常 | 确认 `.imdot` 归当前用户所有且为 0700，订阅文件应为 0600。读取失败时不会覆盖原文件。 |
