# 用 Gmail 向 Dot 发送通知

需要一个已开通 Gmail 的 Google 账号、你自己下载的**桌面应用客户端 JSON**，以及一台能打开系统浏览器的 Linux 或 macOS 电脑。首次授权时，浏览器和运行向导的终端要在同一台电脑上。完成后，常驻进程可在后台刷新授权。

imdot 只请求 `openid`、`email` 和 `https://www.googleapis.com/auth/gmail.send`。前两项用于核对 Google 账号和已验证邮箱，最后一项用于发信。imdot 不读取邮件、联系人、标签或草稿，不要求 Gmail 密码。参见 Google 的 [OpenID Connect 身份说明](https://developers.google.com/identity/openid-connect/openid-connect) 和 [Gmail 权限表](https://developers.google.com/workspace/gmail/api/auth/scopes)。

## 准备自己的 Google 客户端

1. 在 [Google Cloud 控制台](https://console.cloud.google.com/) 选择自己的项目，建议为 imdot 单独使用一个项目。为这个项目[启用 Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com)。
2. 打开 **Google Auth Platform**，按[同意屏幕配置指南](https://developers.google.com/workspace/guides/configure-oauth-consent)填写应用名称、支持邮箱和受众。在 **Data Access** 确认上述权限，控制台也可能将 `email` 显示为 `userinfo.email`。如果受众是 **External** 且处于 **Testing**，在 **Audience → Test users** 加入实际发件账号。Workspace 用户还需遵守组织的应用访问策略。
3. 在 **Clients → Create client** 选择 **Desktop app（桌面应用）**，创建后下载 JSON。请把文件保存在仓库之外的私有目录，建议权限为 `0600`。具体入口见 [Gmail 桌面客户端指南](https://developers.google.com/workspace/gmail/api/quickstart/nodejs#authorize_credentials_for_a_desktop_application)。只需准备客户端，无需运行指南中的读信示例。

**测试模式会影响长期运行。** Google 对外部测试应用签发的、包含 Gmail 发信权限的刷新令牌通常在 **7 天**后过期。长期使用前请核对项目的发布状态、受众和验证要求。`gmail.send` 属于敏感权限。详见 [Google 刷新令牌有效期说明](https://developers.google.com/identity/protocols/oauth2#expiration) 和 [OAuth 应用政策](https://developers.google.com/identity/protocols/oauth2/policies)。

## 在向导中授权

1. 在项目根目录运行 `pnpm run setup`。配置需要通知的 IM 平台，启用所有者指定的邮件通知，选择 **Gmail · Google OAuth**。已有配置可进入修改模式更换发件服务商。
2. 输入下载文件的**本机路径**，建议使用绝对路径。请勿粘贴 JSON、密钥或令牌。向导只读取普通文件中 `installed.client_id` 和 `installed.client_secret`，忽略文件中的所有端点及回调地址。Web 客户端和服务账号文件不能用于此流程。
3. 在本机浏览器核对应用名称和账号，同意发信授权。向导通过 [Google 桌面 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) 打开系统浏览器，用 PKCE S256 和一次性 `state` 校验回调。仅在 `127.0.0.1` 的随机端口等待，最长 5 分钟。无需公开端口或配置公网域名。按 Ctrl+C 可取消本次登录并返回服务商选择。
4. 浏览器提示返回后，在终端核对已授权的所有者邮箱。输入 Dot 的收件地址，选择是否附带外部消息正文预览，设置规则并保存。默认关闭正文预览。更换账号或修改配置后请重启常驻进程。

| 要检查的内容 | 在项目根目录运行 | 预期结果 |
| --- | --- | --- |
| 离线检查配置 | `node dist/cli.js doctor --offline` | 不读凭据，不联网 |
| 核对已保存的授权 | `pnpm run doctor` | 必要时刷新令牌，通过 Google UserInfo 核对账号和邮箱，同时检查已配置的平台，不发信 |
| 明确发送一封测试邮件 | `node dist/cli.js test-mail` | 向配置中的 Dot 提交一次。请再核对 Gmail 已发送邮件及 Dot 收件端 |

使用自定义配置时在命令后加 `-c /绝对路径/imdot.json`。身份检查通过只能证明授权和账号核验可用。Gmail 服务是否已开通、API 是否启用、组织是否允许发件以及实际投递结果，都需要在发信时确认。

## 配置和凭据

`imdot.json` 中的 `mandatory.email` 只包含以下字段。示例使用合成地址，单独复制这段配置无法获得授权。

```json
{
  "provider": "gmail",
  "clientId": "12345-synthetic.apps.googleusercontent.com",
  "owner": "owner@example.invalid",
  "dot": "dot@example.invalid",
  "includeText": false,
  "sentCopy": "provider"
}
```

- 客户端密钥、访问令牌、刷新令牌、有效期和账号标识只写入配置旁的 `.imdot/gmail-<摘要>.enc`。缓存用 AES-256-GCM 加密，并绑定客户端 ID 和所有者邮箱。刷新后重新核对已验证邮箱和 Google 账号标识，避免账号变更后继续发件。
- 缓存目录权限为 `0700`，缓存文件权限为 `0600`。向导生成的 32 字节随机密钥以 `IMDOT_GMAIL_CACHE_KEY` 保存在同目录的私有 `.env` 中，进程同名环境变量优先。能同时读取密钥和缓存的人可以使用授权。请保护配置目录和备份，不要提交原始 JSON、`.env` 或 `.imdot`。
- 保存后，运行时无需原始下载文件。要换账号、换客户端或恢复丢失的缓存，请在向导中重新授权，不要直接修改 `owner` 或 `clientId`。要停止授权，先停用相应邮件通知，再按 [Google 账号帮助](https://support.google.com/accounts/answer/13533235) 移除该应用的访问权限。imdot 的 `revoke` 命令管理远程 MCP 连接，不会撤销 Google 授权。

## 发件与排障

imdot 通过 [Gmail messages.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send) 提交 [Base64URL 编码的 MIME 纯文本邮件](https://developers.google.com/workspace/gmail/api/guides/sending)，发件人和唯一收件人来自配置。Gmail [自动添加已发送标签](https://developers.google.com/workspace/gmail/api/guides/labels)，因此 `sentCopy` 固定为 `provider`，不会密送给自己。HTTP 200 表示 Gmail 已受理，收件和 Dot 唤醒仍需另行确认。

| 现象 | 处理方式 |
| --- | --- |
| 浏览器没打开或回调超时 | 检查本机图形会话、默认浏览器和回环连接。Linux 使用 `xdg-open`，macOS 使用 `open`。请在本机重试，勿转发授权链接或回调地址 |
| 拒绝授权、没有刷新令牌、401 或授权失效 | 核对测试用户、组织策略、权限、客户端和密钥。撤销授权、测试令牌过期或更改 Google 密码都可能需要重新运行向导 |
| TLS 或重定向错误 | 检查网络、代理和证书信任链。Google API 请求使用固定 HTTPS 地址，禁止跟随重定向。请保持 TLS 证书校验开启 |
| HTTP 403 | 检查 Gmail API、发信权限、配额或域管理员策略。仅当 Google 明确报告 `rateLimitExceeded` 或 `userRateLimitExceeded` 时按限流处理 |
| HTTP 429 或上述两类 403 | 通知队列遵守 `Retry-After` 的秒数或 HTTP 日期，同账号的后续通知也暂停。等待超过 60 秒会结束本次投递 |
| 已提交后超时、断线、HTTP 408、5xx 或意外状态 | 结果未知，队列不会自动重发。先核对已发送邮件和 Dot 收件端，避免重复 |

换取令牌和身份核验共限 30 秒，单次 Gmail 发件请求限 60 秒。并发邮件共享令牌刷新。提交前遇到明确的临时网络或授权服务故障时可退避重试。完整计数和重试预算见[邮件投递说明](delivery.md)，服务商错误见 [Gmail API 错误指南](https://developers.google.com/workspace/gmail/api/guides/handle-errors)。

## 本地合成验收

```bash
pnpm exec tsc -p tsconfig.json
node --test --test-timeout=45000 test/gmail*.test.mjs
```

测试使用临时目录、合成客户端、本机回环 HTTP 和模拟 Google 响应。CLI 测试拦截浏览器启动，分别运行向导、离线检查、重开后的在线检查及手动测试邮件，断言只有最后一步提交一封模拟邮件。测试不打开真实浏览器、不需要账号、不连接 Google。
