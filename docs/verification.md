# 验证手册

[首页](../README.md) · [配置](setup.md) · [部署](deployment.md) · [工具和事件](reference.md)

## 无账号复现

以下命令从项目根目录执行。安装和审计需要包仓库网络，测试本身只用本机回环、合成平台数据和临时测试证书。无需启动真实 SnowLuma、给邮箱授权或创建 ChatGPT 插件。

```bash
node -v
pnpm -v
openssl version
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
pnpm run format:check
pnpm test
pnpm audit
```

安装 FFmpeg 后还会验证图片转码、视频首段与末尾索引、通知中心事件中的 JPEG 和预览隔离。缺少 `ffmpeg` 时，依赖实际转码的测试会跳过。

只验证三条通知路径可单独运行 `pnpm run smoke`。也可先 `pnpm run build`，再执行 `node --test test/native.test.mjs` 等单项。运行期间自动创建的测试目录位于项目根或系统临时目录下，测试结束后清理。测试账号、地址、签名密钥和密码均为合成值。

验证 [MCP Events 诊断](webhooks.md#用-doctor-定位问题)时，以下两条命令都可在构建后直接运行。第一条应通过两代发现并编译双平台共 28 份 schema。第二条有意返回 1，模拟 HTTP 200 内的 JSON-RPC `-32015`，应定位到直连 `tcp` 超时并提示检查服务代理环境。

```bash
pnpm run doctor --events --offline -c examples/chatgpt.json
node dist/cli.js doctor --events --status-stdin < test/fixtures/events-status.json
```

| 用例 | 验证点 |
| --- | --- |
| [基础入口](../test/foundation.test.mjs) | 官方 MCP 客户端连接 stdio 与 Streamable HTTP，空配置、发现、鉴权、请求格式及大小限制 |
| [新版 MCP](../test/modern-client.test.mjs) | 用 v2 SDK 固定 `2026-07-28`，核对两种传输的发现与工具调用、事件扩展、签名事件和取消后的订阅计数 |
| [官方 webhook 接收器](../test/modern-webhook.test.mjs) | 新版 SDK 验证 imdot 的签名挑战、事件及密钥轮换，拒绝签名错误、订阅未绑定和正文改动 |
| [出站代理](../test/proxy.test.mjs) | 本地 HTTP 与 HTTPS 网关验证环境变量优先级、直连例外、CONNECT 地址、两端 TLS、签名挑战与投递、超时诊断、媒体及客户端选路 |
| [QQ 扩展目录](../test/snowluma-catalog.test.mjs) | 核对 SDK 230 个动作名的集合和分类，逐项验证 MCP 输入、独立授权和未接入项。用[隔离的双前端测试](../test/snowluma-e2e.test.mjs)验证申请、防重、临时引用、流式分帧、断线与账号核验 |
| [SnowLuma 工具](../test/native.test.mjs) | 配合[互动测试](../test/native-interactions.test.mjs)，通过 CLI 和正向 WS 核对原有 64 项工具的动作名和参数映射。覆盖乱序回执、运行时换号、断线重连、实时历史、写操作防重和错误边界 |
| [Microsoft 邮件](../test/microsoft.test.mjs) | 使用真实 MSAL 与模拟授权服务，覆盖设备码、浏览器回调及 PKCE、缓存加密与刷新、Graph 发件与错误隔离 |
| [自主通知](../test/notification-e2e.test.mjs) | 两代 MCP、OAuth 校验、跨平台逐条投递、静音与恢复、重启、三路同时命中及故障隔离。另有[逐条入队与容量边界](../test/notification-delivery.test.mjs)与[订阅并发、续期和重试](../test/notification-subscriptions.test.mjs)测试 |
| [聊天预览](../test/notification-cards.test.mjs) | 合并转发前四行、外层 ID、转义、[媒体下载和发件](../test/notification-media.test.mjs)、[图片和视频解码](../test/notification-thumbnail.test.mjs) |
| [通知集成](../test/integration.test.mjs) | 模拟 SMTP 直接 TLS 和 STARTTLS、HTTPS 签名挑战、订阅刷新与恢复、失败隔离、撤销、双路命中、压力、磁盘写入失败和数据留存边界 |
| [进程与本地通道](../test/ipc.test.mjs) | 常驻进程异常退出后恢复、同名文件保护、私有目录和符号链接检查 |
| [按配置启动](../test/start.test.mjs) | HTTP 和 QQ 一起启动、stdio 客户端接入、空服务、端口占用、重复启动和退出清理 |
| [向导](../test/wizard.test.mjs) | 凭证粘贴、.env 合并、纠错、取消、不覆盖已有配置、只读 doctor、私有文件权限 |
| [只读接入防护](../test/readonly.test.mjs) | 合成 WSS 端点，拒绝明文连接、无效证书和跳转，核验 Bearer 请求头和两个 MCP 客户端的动作白名单 |
| [配置结构](../test/config-catalog.test.mjs) | 所有工具、事件和样例配置的 JSON Schema，嵌套错误提示与敏感值保护 |
| [插件导出](../test/plugin.test.mjs) | 验证 ZIP 内容、OAuth 地址、文件权限、重复输出与已有文件保护 |
| [ChatGPT OAuth](../test/oauth.test.mjs) | 官方 SDK 发现、PKCE、TLS 代理、同源配对、轮换与撤销。合成戳一戳事件同时检验订阅恢复、撤销后 Graph 独立投递及重新配对时签名隔离 |
| [MCP Events 诊断](../test/events-doctor.test.mjs) | 复现 Draft-07 根声明、发现与订阅的 JSON-RPC 错误、回调各阶段、状态兼容与脱敏。通过[本地 OAuth 服务](../test/acceptance-auth.test.mjs)核验诊断前后的订阅记录和请求数 |
| [客户端选择](../test/doctor-options.test.mjs) | 区分 CIMD 和自定义回调，检查代理故障、作用域、续期能力及不可读的备用凭据 |
| [授权写入](../test/oauth-roundtrip.test.mjs) | 官方 MCP SDK 经独立前端和常驻进程写入合成 QQ，续期重试只产生一条消息，拒绝越界目标及撤销后的操作 |
| [双平台集成](../test/platforms.test.mjs) | QQ 与 Telegram 同号并行、同一回调、独立订阅、邮件合并、轮询位置、重启恢复和部分离线 |
| [Gmail 向导](../test/gmail-cli.test.mjs) | 本机合成浏览器回调、跨进程认证、缓存、续期、发件与取消 |
| [权限与目标](../test/permissions.test.mjs) | 读取名单、账号切换、写入前核准会话、CQ 和消息段一致性 |
| [写入防重](../test/idempotency.test.mjs) | 回执到达前强制停止 daemon，重启后验证同键请求不重发，检查持久文件内容 |
| [规则试算](../test/match.test.mjs) | 使用[样例](reference.md#离线试算)离线检查双路匹配，不输出敏感内容 |
| [队列与关闭](../test/webhook-shutdown.test.mjs) | [邮件队列](../test/mail-queue.test.mjs)与[回调队列](../test/webhook-queue.test.mjs)的背压、重试、公平性与关闭 |
| [协议规则](../test/units.test.mjs) | 消息段与 CQ 转义、精确筛选、URL 和 DNS 范围、签名轮换、TTL、挑战缓存 |

通知模拟通过测试进程专用的 [loopback-hook.mjs](../test/loopback-hook.mjs) 对合成 DNS 记录执行真实校验，再将测试域名接到回环 TLS 接收器。模拟端点验证原始字节上的 HMAC、事件 ID、订阅 ID 和密钥轮换。

### 无凭据的容器验收

安装 Docker 后在源码目录运行。验证脚本只使用已构建的本地镜像，禁用对外网络，使用只读根文件系统和一次性内存盘。它以镜像默认用户检查运行权限、空服务的 OAuth 发现、健康检查、CIMD 导出和正常停机。首次构建仍需下载基础镜像及依赖。

```bash
docker build -t imdot:local .
sh scripts/verify-container.sh imdot:local
```

### 负载与恢复

`pnpm run soak` 使用独立的本机 WebSocket、SMTP、HTTPS 接收端和 CLI 子进程。默认分 10 轮，每轮发送 100 条合成事件和 16 个并发 MCP 查询。每轮一半采用旧版请求，一半使用固定 `2026-07-28` 的官方客户端，前端重启时复用客户端。可用环境变量调整为 1–500 轮。测试只连接自己创建的回环端点，无法指定真实账号或目标。

```bash
IMDOT_SOAK_ROUNDS=120 pnpm run soak
```

每轮确认双路队列清空、邮件正文和回调消息 ID 集合一致，逐个核验签名及查询回执。每 8 轮重建上游连接，每 10 轮单独重启 HTTP 前端，最后检查私有状态未包含合成正文。报告含完成数量、连接次数和本机查询耗时的第 95 百分位。它衡量这台机器上有节奏的合成负载，实际平台的配额与延迟另计。

### 手工检查 stdio

新版客户端可在首条请求中直接发现服务。确认 `supportedVersions` 包含 `2026-07-28`，`resultType` 为 `complete`。

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"probe","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}' |
  node dist/cli.js mcp --transport stdio -c examples/empty.json
```

下面的旧版初始化不需要登录。应当看到一条合法的 JSON-RPC 结果，`serverInfo.name` 为 `imdot`。客户端正常使用时请保持 stdin 开启，完成初始化后再调用工具。

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' |
  node dist/cli.js mcp --transport stdio -c examples/empty.json
```

### 手工检查 HTTP

空配置也可通过 HTTP 启动。以下命令使用本机临时 Bearer，既不查询 QQ 也不联系通知服务。先确认本机 8787 端口空闲。

```bash
(
  set -e
  export IMDOT_MCP_TOKEN="$(openssl rand -hex 32)"
  node dist/cli.js mcp --transport http -c examples/empty.json &
  pid=$!
  trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
  node --input-type=module <<'JS'
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { setTimeout as delay } from "node:timers/promises";
const url = new URL("http://127.0.0.1:8787/mcp");
for (let i = 0; i < 40; i++) {
  if (await fetch(url).then(r => r.status === 401, () => false)) break;
  await delay(100);
}
const client = new Client({ name: "local-probe", version: "1" });
try {
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: "Bearer " + process.env.IMDOT_MCP_TOKEN } }
  }));
  console.log((await client.listTools()).tools.length);
} finally { await client.close(); }
JS
)
```

正常输出为 `0`。命令在子 shell 内运行，退出时关闭临时 HTTP 进程。若只想自动选择空闲端口，使用 `node --test test/foundation.test.mjs`。

## 已授权的真实 QQ 只读回归

**单独运行，默认测试不会触发。** 仅对自己有权访问的实例执行。已有 WSS 配置并指定 `selfId` 时，使用下列命令。它只从原配置获取 QQ 地址、账号及令牌，建立临时只读实例，关闭所有写操作、邮件和事件。不要与只能接受一个连接的客户端同时运行。

```bash
pnpm run verify:qq -c imdot.json
```

也可不指定配置路径，使用两项单独的环境变量。令牌放在私有文件中，文件只含原始令牌。以下是占位地址，请替换为实际值。使用此方式时不读取现有 imdot.json，另建临时只读配置，禁用所有写权限、邮件和事件。只在 daemon 内按文件读取令牌，使用 Bearer 请求头，禁止跳转和明文降级。

```bash
IMDOT_LIVE_URL='wss://qq.example.invalid/ws' \
IMDOT_LIVE_TOKEN_FILE="$HOME/.config/imdot/snowluma.token" \
node scripts/verify-readonly.mjs
```

如果还没构建，可在上一步将 `node scripts/verify-readonly.mjs` 换成 `pnpm run verify:qq`。脚本由 CLI 启动 daemon，核验 `get_login_info` 和 `get_status`，再让官方 v1、v2 客户端分别在 stdio、HTTP 上做 `tools/list` 和 `snowluma_get_status`。v2 固定协议版本，意外回退会让检查失败。输出仅含阶段通过或脱敏错误，不打印 QQ 资料。失败后不要切换到明文或关闭 TLS 校验。

## 端到端验收

### 只读验收 ChatGPT 连接

1. 按[接入指南](chatgpt.md)完成授权。执行 `pnpm run status --check` 记录 `startedAt`、`oauth.clients`、`oauth.refreshes` 和 `calls.oauth.succeeded`。确认常驻进程和平台都已就绪。
2. 在 ChatGPT 的新会话中选择 imdot，要求只调用一次 `snowluma_get_status`。检查返回结果中的 `online`、`good` 和 `retcode`。再次查看状态，同一进程的 `calls.oauth.succeeded` 应增长。仅发现工具或直接运行本机测试不会增加此项。
3. 如果是分进程部署，等没有待处理的请求后单独重启 MCP 前端，再从 ChatGPT 做一次查询。核对 `startedAt` 和 `snowluma.connections` 没有变化，查询成功且未要求重新配对。
4. 默认长期授权下，确认 `oauth.permanent` 大于零。一小时后再次从 ChatGPT 做一次只读查询，检查 `calls.oauth.succeeded` 增长。只有这一条授权时，`oauth.refreshes` 应保持 0，`firstExpiry` 和 `nextAccessExpiry` 均不出现。
5. 若明确选用轮换模式，确认 `oauth.renewable` 大于零，记录 `oauth.firstExpiry` 和 `oauth.nextAccessExpiry`。连续跨过两次访问令牌到期时间，每次都从 ChatGPT 做一次只读查询。成功次数与 `oauth.refreshes` 应增长，`nextAccessExpiry` 后移，首次授权的到期时间保持不变。客户端可能提前刷新。

若出现重新配对提示，检查 [`oauth.recent` 和授权状态](chatgpt.md#排查反复要求重新配对)。不要修改系统时间、手工改授权库或导出令牌。多会话时上述数值是汇总值。

### 通知与写入

获得独立授权并准备专用测试目标后，可在 ChatGPT 插件页面扫描工具与事件。扫描只能确认目录可见。若目标 Dot 支持原生订阅，请观察回调挑战和 [`status` 中的有效订阅数](webhooks.md#排查未收到事件)。

- [通知中心](notifications.md#检查结果)订阅 `imdot.notification`，查看 `notifications.delivery.subscriptions`。用专用测试账号验证连续消息、静音、恢复和取消，留意所有选中平台的会话默认可达。
- 测试细粒度事件时，请在订阅参数中限定测试会话。单平台查看 `events.subscriptions`，双平台分别查看 `events.snowluma.subscriptions` 和 `events.telegram.subscriptions`。

用合成内容验证命中、未命中、取消，以及仅有邮件规则时的行为。分别核实邮件服务商接受、实际到达收件箱、webhook 2xx 和 Dot 处理结果。恢复只读权限并清理订阅。任何写操作结果不明时都不要自动重发。
