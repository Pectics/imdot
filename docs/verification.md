# 验证手册

[首页](../README.md) · [配置](setup.md) · [部署](deployment.md) · [工具和事件](reference.md)

## 无账号复现

以下命令从项目根目录执行。安装和审计需要包仓库网络，测试本身只用本机回环、合成 QQ 数据和临时测试证书。无需启动真实 SnowLuma、给邮箱授权或创建 ChatGPT 插件。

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

只验证两条通知主链可单独运行 `pnpm run smoke`。也可先 `pnpm run build`，再执行 `node --test test/native.test.mjs` 等单项。运行期间自动创建的测试目录位于项目根下，测试结束后清理。测试账号、地址、签名密钥和密码均为合成值。

| 用例 | 验证点 |
| --- | --- |
| [基础入口](../test/foundation.test.mjs) | 官方 MCP 客户端连接 stdio 与 Streamable HTTP，空配置、发现、鉴权、请求格式及大小限制 |
| [SnowLuma 工具](../test/native.test.mjs) | 通过 CLI 和正向 WS 核对全部 27 个工具的动作名和参数映射。覆盖乱序回执、运行时换号、断线重连、实时历史、写操作防重和错误边界 |
| [Microsoft 邮件](../test/microsoft.test.mjs) | 使用真实 MSAL 与模拟授权服务，覆盖设备码、浏览器回调及 PKCE、缓存加密与刷新、Graph 发件与错误隔离 |
| [通知集成](../test/integration.test.mjs) | 模拟 SMTP 直接 TLS 和 STARTTLS、HTTPS 签名挑战、订阅刷新与恢复、失败隔离、撤销、双路命中、压力、磁盘写入失败和数据留存边界 |
| [进程与本地通道](../test/ipc.test.mjs) | 常驻进程异常退出后恢复、同名文件保护、私有目录和符号链接检查 |
| [按配置启动](../test/start.test.mjs) | HTTP 和 QQ 一起启动、stdio 客户端接入、空服务、端口占用、重复启动和退出清理 |
| [向导](../test/wizard.test.mjs) | 凭证粘贴、.env 合并、纠错、取消、不覆盖已有配置、只读 doctor、私有文件权限 |
| [只读接入防护](../test/readonly.test.mjs) | 合成 WSS 端点，拒绝明文连接、无效证书和跳转，核验 Bearer 请求头和两个 MCP 客户端的动作白名单 |
| [协议规则](../test/units.test.mjs) | 消息段与 CQ 转义、精确筛选、URL 和 DNS 范围、签名轮换、TTL、挑战缓存 |

通知模拟通过测试进程专用的 [loopback-hook.mjs](../test/loopback-hook.mjs) 对合成 DNS 记录执行真实校验，再将测试域名接到回环 TLS 接收器。模拟端点验证原始字节上的 HMAC、事件 ID、订阅 ID 和密钥轮换。

### 手工检查 stdio

下面的初始化不需要登录。应当看到一条合法的 JSON-RPC 结果，`serverInfo.name` 为 `imdot`。客户端正常使用时请保持 stdin 开启，完成初始化后再调用工具。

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

**单独运行，默认测试不会触发。** 仅对自己有权访问的实例执行。令牌放在私有文件中，文件只含原始令牌。以下是占位地址，请替换为实际值。当前进程不读取现有 imdot.json，另建临时只读配置，禁用所有写权限、邮件和事件。只在 daemon 内按文件读取令牌，使用 Bearer 请求头，禁止跳转和明文降级。

```bash
IMDOT_LIVE_URL='wss://qq.example.invalid/ws' \
IMDOT_LIVE_TOKEN_FILE="$HOME/.config/imdot/snowluma.token" \
node scripts/verify-readonly.mjs
```

如果还没构建，可在上一步将 `node scripts/verify-readonly.mjs` 换成 `pnpm run verify:qq`。脚本由 CLI 启动 daemon，核验 `get_login_info` 和 `get_status`，再通过官方 MCP 客户端分别在 stdio、HTTP 上做 `tools/list` 和 `snowluma_get_status`。输出仅含阶段通过或脱敏错误，不打印 QQ 资料。失败后不要切换到明文或关闭 TLS 校验。

## 端到端验收

获得独立授权并准备专用测试目标后，可在 ChatGPT 插件页面扫描工具与事件。让 Dot 订阅一个明确的测试会话，观察回调挑战和 `status` 中的 `events.subscriptions`。用合成内容验证命中、未命中、取消，以及仅有邮件规则时的行为。分别核实邮件服务商接受、实际到达收件箱、webhook 2xx 和 Dot 处理结果。恢复只读权限并清理订阅。任何写操作结果不明时都不要自动重发。
