# 安装和配置

[回到首页](../README.md) · [查看所有原生工具](reference.md) · [验证](verification.md) · [部署](deployment.md)

## 1　准备

在项目目录运行 `node -v`、`pnpm -v` 和 `openssl version`。如果使用 nvm，先在当前 shell 选择 Node 26。运行 `pnpm install --frozen-lockfile --ignore-scripts` 安装依赖，然后用 `pnpm run setup` 编译项目并启动终端向导。

![从登录账号到开启通知的操作示意](setup.svg)

**第一次建议先做只读验证。** 选择 QQ、stdio、只读、关闭 MCP Events、关闭 Mandatory Email。尚无 QQ 服务时可选「暂不接入平台」，用 [空配置](../examples/empty.json) 测协议。空配置无需启动 daemon。

方向键选择，空格切换多选项，回车确认。普通文本项输入 `?` 查看说明。令牌和密码可直接粘贴，向导用圆点遮蔽，密码中的空格会保留。输入 HTTP Bearer 时可按回车自动生成。已有凭证按回车保留。

保存前可在核对页返回修改任一模块，Ctrl+C 放弃未保存的修改。在等待 Microsoft 登录时，Ctrl+C 只中止当次授权。选择「保存并检查连接」会先保存，再运行只读检查。检查失败可重试或单独修改出错的部分。已有配置可再次运行 `pnpm run setup`，确认进入修改模式。非交互输入仅允许新建配置。

| 文件 | 内容 |
| --- | --- |
| `imdot.json` | 平台、地址、账号、权限、通知规则及凭证引用 |
| `.env` | 粘贴或生成的凭证、Microsoft 缓存加密密钥 |
| `.imdot/microsoft-*.enc` | 按应用和账号隔离的加密 MSAL 缓存 |

文件权限为 0600，私有目录 `.imdot` 为 0700。用 `-c /绝对路径/imdot.json` 可指定配置，以上文件均相对配置所在目录定位。同目录的配置共用 `.env` 和运行状态，多个独立实例请分目录。进程环境中的同名值优先，向导会保留 `.env` 中的其他设置。含多种引号和井号、无法直接引用的值，向导会在对应行加上 `# imdot:base64url` 标记并在读取时自动还原。请让 imdot 直接加载这份文件。停用功能不会删除已保存的凭证。切换或撤销账号时，请同时处理不再需要的凭证和授权。

## 2　配置 SnowLuma

使用你有权接入的 SnowLuma 账号。在其网络设置中启用正向 WebSocket 服务，同时提供动作与事件，消息格式优先选数组。从该服务的设置核对地址、令牌和登录 QQ 号。配置页面、反向 WS、HTTP 动作端口不能替代正向 WS。部署在远端时，先确认入口允许 WebSocket Upgrade、保留 Authorization 头并能提供可信证书。不同版本和反向代理的路径可能不同。

<details>
<summary>平台、配置版本和地址 · version / snowluma.url</summary>

顶层 `version` 固定为 `1`。不配置 `snowluma` 就不注册 QQ 工具。正向 WS 常见本机示例为 `ws://127.0.0.1:3001/`。跨主机示例为 `wss://qq.example.invalid/ws`，请替换为实际服务地址。只在回环地址允许 `ws:`。URL 禁止用户名、密码、查询及片段，访问令牌只进入 `Authorization: Bearer` 请求头。不会自动跳转或回退到明文。

</details>

<details>
<summary>登录账号与超时 · selfId / timeoutMs</summary>

`selfId` 填登录该 SnowLuma 实例的正整数 QQ 号。它用于核对身份、排除自发消息、识别群内提及、隔离订阅。与希望接收私聊的目标 QQ 号无关。仅关闭所有写操作、事件和邮件的只读配置可省略，此时连接首个账号后在进程内锁定。`timeoutMs` 默认 10000，范围 500–60000，适用于握手及每次动作。每次写入前重新检查登录账号和在线状态，核验和写操作共用这一时限。核验失败不会执行写入。已提交后超时的写操作有可能已到达上游。

</details>

<details>
<summary>如何提供凭据 · tokenEnv / tokenFile</summary>

在向导中直接粘贴令牌，无需 `Bearer ` 前缀。向导默认把它保存为 `.env` 中的 `IMDOT_SNOWLUMA_TOKEN`。手工维护的 JSON 仍支持 `tokenEnv` 指定变量名，或 `tokenFile` 指定单行令牌文件的绝对路径，二者只能选一。令牌应由常驻进程和在线 doctor 读取，MCP 前端不需要它。

</details>

<details>
<summary>写操作 · writes</summary>

默认 `[]`。向导中的 1、2、3、4 分别对应 `send_group_msg`、`send_private_msg`、`set_msg_emoji_like`、`delete_msg`。可以使用 `2,3` 仅开启私聊和表态。配置作用于账号可访问的所有相应目标。当前版本没有按群、按好友限制写权限的机制。只需要阅读时保持只读。配置更改后先重启 daemon，再重启 MCP 前端并让客户端重新扫描。

</details>

## 3　MCP 和 Agent 管理的事件

<details>
<summary>入口和鉴权 · mcp.transport / port / bearerEnv</summary>

`stdio` 前端由 MCP 客户端启动，标准输出只写协议消息，客户端配置使用绝对路径。

选 `Streamable HTTP` 后，`pnpm start` 会自动启动 HTTP 前端，固定监听 `127.0.0.1`，`port` 默认 8787。客户端使用启动时打印的地址，默认是 `http://127.0.0.1:8787/mcp`，请求带上 `Authorization: Bearer <令牌>`。`bearerEnv` 默认 `IMDOT_MCP_TOKEN`，使用独立的至少 32 个随机 ASCII 字符。不要复用 QQ 令牌或 SMTP 授权码。禁止通过公网端口转发裸露该服务。客户端配置示例见[部署手册](deployment.md)。

</details>

<details>
<summary>订阅开关和回调域名 · snowluma.events / callbackHosts</summary>

`events` 默认 `true`。启用后允许已认证的客户端发现、创建、刷新和取消 QQ 消息事件的订阅。`callbackHosts` 为可选非空域名数组，按完整主机名比较，向导用逗号分隔。知道接收端域名时建议填写。不填时，仅允许通过签名挑战、公网地址检查及 TLS 验证的 HTTPS 端点。每次投递都会重新检查地址，禁止跳转。`events: false` 停止处理这些订阅，已有订阅文件可能保留到下一次开启时检查过期时间。需要永久移除时先在客户端取消订阅。

</details>

## 4　Mandatory Email

在 Dot 的通信设置中核对收件地址和所有者身份要求。选定发件服务商后填写 Dot 收件邮箱、正文预览偏好和规则。每次只使用所选服务商，发件失败不会自动切换服务商或重发。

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

### 其他邮箱

Gmail 当前只在列表中占位，未实现 Google OAuth。选择「其他邮箱 · SMTP」后，按服务商要求填写主机、加密方式及登录名，直接粘贴密码或授权码。旧版未填写 `provider` 的配置按 `smtp` 解析。示例见 [notifications.json](../examples/notifications.json)。

<details>
<summary>规则 · mandatory.rules</summary>

至少一条，最多 128 条。每条内部按「且」匹配，多条之间按「或」匹配，同一事件命中多条也只尝试一封邮件。

- `message_type: "group"` 可带 `group_id`、`user_id`、`at_self` 和 `contains`。建议指定群并设 `at_self: true`。不带群号会覆盖所有群。
- `message_type: "private"` 可带 `user_id`、`auto_reply` 和 `contains`。`auto_reply` 只看上游标记。遗漏标记时视为没有标记，不能据此识别所有自动回复。
- `user_id` 是发送者 QQ 号。`contains` 是 1–200 个 UTF-16 码元的区分大小写字面字符串，只检查文本段。提及由原生 at 段或 CQ 提及识别，`@全体成员` 不算单独提及本人。自发回流不触发任一路径。

</details>

<details>
<summary>服务商、登录和收件人 · host / port / tls / owner / username / passwordEnv / dot</summary>

`host` 只填 SMTP 主机名，`port` 填端口。按服务商选择 `implicit`（通常 465，直接 TLS）或 `starttls`（通常 587，强制 STARTTLS）。两者均校验服务器证书。`owner` 是所有者发件邮箱，SMTP 登录名 `username` 默认与之相同。`passwordEnv` 默认 `IMDOT_SMTP_PASSWORD`，指向服务商的授权码或专用密码环境变量。此选项仅支持 SMTP 密码认证。`dot` 是独立的 Dot 收件邮箱。`doctor` 仅验证网络、TLS、认证，不测试收件人是否接受、是否进垃圾箱或 Dot 是否响应。[Nodemailer SMTP 文档](https://nodemailer.com/smtp)

</details>

<details>
<summary>发件副本和正文 · sentCopy / includeText</summary>

`provider` 为默认值，保留服务商自己的行为。SMTP 本身不提供管理已发送文件夹的统一方式。若服务商不自动留副本且需要自留，可选 `bcc-owner`，额外密送一份到所有者收件箱。这不会创建或删除「已发送」中的邮件。密送失败与主收件人分开计数。每个匹配事件会尝试投递一次，SMTP 连接池最多并行发送两封，每封请求设有 60 秒的中止信号。超时或失败后不会自动重发。

`includeText` 默认 `false`，邮件只带会话、时间、发送者和消息 ID。设为 `true` 时额外包含最多 2048 个 UTF-16 码元的文本预览。邮箱服务商及接收端会按自己的策略保留内容。MCP Events 通过另一条路径传输自己的预览，此字段不改变其行为。

</details>

## 5　检查和启动

向导保存后可直接运行。离线检查只读 JSON，在线检查按配置验证 QQ 在线状态、HTTP Bearer 格式和邮件服务授权。Microsoft 使用缓存中的有效授权或尝试续期。这两种检查都不会发信。

```bash
node dist/cli.js doctor --offline
node dist/cli.js doctor
```

如果需要实际验证投递，可手动执行 `node dist/cli.js test-mail`。该命令会向配置的 Dot 地址发送一封固定内容的测试邮件，不含 QQ 消息。服务商接受请求后还需在收件端确认。

运行 `pnpm start`，按[部署手册](deployment.md)连接 MCP 客户端。配置了 QQ 时，另开终端执行 `pnpm run status` 检查。`snowluma.state` 显示 QQ 连接状态，随服务启动的 HTTP 前端会报告 `mcp.state` 和 `mcp.url`。按 Ctrl+C 一起停止。不要把实际配置、环境变量、URL 查询串、回调密钥或账号信息贴进问题报告。

| 现象 | 下一步 |
| --- | --- |
| `ECONNRESET` | 连接被重置。运行 `pnpm run doctor` 重试，持续失败时检查网络和 WebSocket 服务。 |
| HTTP 401/403 或握手失败 | 核对正向 WS 路径、Bearer、代理转发和 TLS。MCP HTTP 也要求独立 Bearer，不接收浏览器 Origin。 |
| 本机端口已被占用 | 检查是否已启动 HTTP 前端，或在向导中更换端口后重新运行 `pnpm start`。 |
| QQ 未就绪 | 查看 `status` 中的 `snowluma.problem`，核对登录账号、在线状态和服务端动作权限。 |
| 订阅失败 `-32015` | 检查回调域名限制、公开 DNS、证书及挑战响应。不能指向本机、私网或跳转。 |
| 提示配置不一致 | 确认前端和 daemon 使用同一份平台及通知设置。改动后按[部署顺序](deployment.md)重启。 |
| Microsoft 登录或续期失败 | 核对应用 ID 和公共客户端设置，重新进入邮件配置登录。组织策略可能限制设备码或发件授权。 |
| SMTP 连接失败 | 检查授权码、发件地址、端口和 TLS 模式。服务商要求 OAuth 时不要改为明文。 |
| 私有目录权限异常 | 确认 `.imdot` 归当前用户所有且为 0700，订阅文件应为 0600。读取失败时不会覆盖原文件。 |
