# MCP Events 的 webhook 投递

Dot 通过 `events/list` 发现事件，用 `events/subscribe` 订阅。imdot 为每条命中的订阅分别安排签名 HTTPS POST。每次请求含一个事件，通知中心可在事件内[合并多条消息](notifications.md#合并投递与重试)。同一事件可以命中多条订阅，也可同时触发[所有者邮件](delivery.md)。回调故障、订阅取消和 OAuth 授权撤销都不会关闭邮件通道。

日常提醒可订阅 [`imdot.notification`](notifications.md)，传空对象并通过通知工具调整会话偏好。细粒度筛选字段见 [SnowLuma 消息](reference.md)、[QQ 通知](notices.md)和 [Telegram 事件](telegram-events.md)。回调地址和签名密钥由客户端提供，请勿将它们粘贴到聊天、工单或日志中。

## 创建、续期与取消

1. 提交事件名 `name`、筛选条件 `arguments` 和 `delivery`。后者包含 `mode: "webhook"`、`url` 及 `secret`。密钥格式为 `whsec_` 加上 24–64 字节密钥的标准 Base64 编码。细粒度事件需对应账号在线。通知中心需要至少一个已选账号在线，只接收已核验的在线来源。
2. imdot 检查 HTTPS、配置的 `callbackHosts`、公网地址和 TLS 证书。配置了主机名单时须完整匹配主机名。通知中心回调需满足所有选中平台的名单。每次连接都检查目标地址，DNS 混有私网或保留地址时整次拒绝，不跟随重定向。经[出站代理](deployment.md#出站代理)时，CONNECT 使用本次校验过的公网 IP 和端口，隧道内保留原始 Host、TLS SNI 和证书身份校验。
3. 接收端先验证签名。收到 `type` 为 `verification` 的 JSON 时，以 2xx 返回带相同 `challenge` 字符串的 JSON 对象，响应体不超过 4096 字节。同一平台账号、回调地址和授权可共享正在进行的挑战，验证成功后缓存 5 分钟。验证失败时检查错误码 `-32015` 的 `data.reason`。
4. 同一平台账号、事件名、回调地址和相同条件对应同一订阅 ID。重复订阅可续期，默认 24 小时，最长 7 天，另受 OAuth 授权本身的剩余期限约束。长期 OAuth 授权下仍需在 `refreshBefore` 前刷新事件订阅。轮换模式按整个授权期限计算，不受单枚访问令牌的一小时限制。每个平台账号和通知中心各自最多保留 128 条订阅，挂起的订阅也占用名额。
5. 取消时向 `events/unsubscribe` 提交原事件名和条件，`delivery` 只需原始 `url`，兼容旧客户端发送的 `mode: "webhook"`。不要再附带签名密钥。可重复取消。取消会终止该订阅未完成的验证与刷新、移除排队及退避任务，并请求中止在途投递。已经送达的请求无法撤回。更换筛选条件或地址时，请另外取消旧订阅。

OAuth 订阅只额外保存授权记录 ID。daemon 在订阅验证前后、匹配事件和每次尝试发送前检查授权。授权失效或暂时无法读取时，记录保留至到期或取消，期间跳过的事件不会补发。重新授权后可用同一订阅参数刷新。切换授权会隔离验证缓存、旧队列和旧签名密钥。原有未绑定 OAuth 的订阅仍按原方式运行。

## 接收和重试

- 检查 `webhook-timestamp` 的时间偏差，以 `webhook-id` 去重。校验签名时按顺序拼接 `webhook-id`、点号、秒级时间戳、点号和**原始请求体字节**。用去掉 `whsec_` 前缀并解码后的密钥计算 HMAC-SHA256，与 `webhook-signature` 中的 `v1,<Base64>` 常量时间比较。先验证再解析 JSON，重新序列化可能改变签名。
- `X-MCP-Subscription-Id` 标识订阅。事件正文含 `eventId`、`name`、`timestamp`、`data` 和 `cursor: null`。重试保持原始正文及事件 ID，每次更新签名时间并重新签名。同一授权下变更密钥，5 分钟内新旧签名以空格分隔，新签名在前。
- 接收端在轮换窗口内应同时保留新旧密钥，以便核验轮换前已经发出的请求。只有在途请求都不再有效后再移除旧密钥。
- 单次请求限 10 秒，覆盖 DNS、TLS 和挑战响应读取。请求体上限 256 KiB。投递返回 2xx 即视为接收端受理，无法据此确认 Dot 已处理。超时后接收端也可能已受理，重复请求应安全返回成功。

| 结果 | 后续处理 |
| --- | --- |
| HTTP 408、425、429、5xx，连接失败或超时 | 最多再试两次，分别退避 1 秒和 2 秒，再进入调度。拥塞时实际间隔可能更长 |
| HTTP 410、413 | [仅结束本次投递](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx#webhook-event-delivery)，不会删除订阅，其他事件继续投递 |
| 其他非 2xx、跳转、地址被拦截、请求过大 | 本次投递失败，不自动重试 |

每个平台账号和通知中心各有独立的内存队列。不同订阅轮流获得发送机会，总并发上限为 8，同一回调地址最多占 4 个。退避中的任务释放并发位。待发送和退避合计上限 1024，另有最多 8 个在途请求。满载时，如果新任务所属订阅的积压明显较少，会从积压最多的订阅中丢弃一个等待项，否则丢弃新任务。两种情况均计入 `dropped` 和 `failed`。并发和重试可能改变到达顺序。

## 用 doctor 定位问题

保持服务运行，另开终端执行 `imdot doctor --events`。源码版用 `pnpm run doctor --events`。自定义配置加上与服务相同的 `-c /绝对路径/imdot.json`。先看标有 `✗` 的步骤，再看 `·` 后的观察范围和建议。

| 命令 | 检查范围 |
| --- | --- |
| `imdot doctor --events --offline` | 按本机配置在内存中运行两代 MCP 发现和 `events/list`，编译每个事件的 `inputSchema`、`payloadSchema`，核对通知中心的回调主机交集 |
| `imdot doctor --events` | 加查本机常驻进程的只读 `status`。用原有私有 socket 校验目录、权限和配置指纹。不会读取凭据文件、重连平台、轮询更新、写入订阅或发出回调 |
| `imdot doctor --events --remote` | 再从这台机器执行[公网 OAuth 检查](chatgpt.md#检查事件订阅)，包括授权页和无效授权码拒绝。可选 `--client-mode cimd` 跳过本机自定义客户端文件。公网检查使用执行命令的代理环境 |
| `imdot status \| imdot doctor --events --status-stdin` | 仅分析管道传入的状态 JSON（上限 512 KiB），不加载配置。升级期间若新旧版本的配置指纹不同，管道左侧用与运行服务匹配的 CLI 和配置，右侧用新版 CLI。快照反映采集时刻的状态 |

命令出现明确故障、最近一次操作失败、输入无效或无法读取所需状态时返回 1。没有失败项时返回 0。尚未订阅、历史已清空或客户端侧尚待确认的项目会给出提示。退出码只适用于所检查的步骤。

| 现象 | 先看哪里 |
| --- | --- |
| 插件里缺少事件或提示 schema invalid | 看本机目录数量、两代 `capabilities.events` 和 2020-12 编译结果。确认运行前端已部署同一版本，再从插件重新扫描 |
| OAuth 探测通过，入站计数没有变化 | 从 ChatGPT 刷新并调用一次只读工具，按时间检查公网 DNS、TLS、代理路由、访问策略和鉴权。只有已鉴权的请求才进入计数。独立前端与 stdio 需另外查看前端记录 |
| 有事件列表，缺少订阅入口 | 在有权访问插件的云端会话或 Dot 中明确请求监控某个事件。核对工作区的插件和事件任务权限，观察 `events/subscribe`。仅凭服务端计数无法判断某个账号的界面或权限 |
| 订阅返回 HTTP 200 但失败 | 看 JSON-RPC 结果。若是 `-32015`，按同一次 `httpSeq` 的 `challenge` 排查。直连 `tcp` 超时先核对常驻进程的出口、`HTTPS_PROXY` 和 `NO_PROXY`。代理 `proxy_connect` 失败查 CONNECT 权限。目标 `tls` 失败时核对系统 DNS、证书链、主机名和时钟。保持地址与证书校验开启 |
| 挑战通过，仍未收到消息 | 查是否有 `created` 或 `renewed`，再查关联的 `removed` 和当前有效订阅数。按平台核对新入站、筛选条件、通知偏好和受理数变化。2xx 只表示回调接收端受理，任务是否触发要在客户端确认 |

本机检查使用当前 CLI 的 MCP 处理逻辑，不启动监听端口，也不增加在线服务的请求计数。按 [MCP 的 JSON Schema 规则](https://modelcontextprotocol.io/specification/2026-07-28/basic#json-schema-usage)，省略根 `$schema` 时默认使用 2020-12。显式指定 Draft-07 需要接收端支持该方言。诊断用 Ajv 的 2020-12 实现编译本机事件目录，不下载远程引用。10 个 QQ 事件对应 20 份 schema。客户端的可用条件和验证步骤见 [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events#test-in-chatgpt)。

启用[会话监听](listen.md)时，诊断还会显示正在等待、待确认、未结算、已确认和兜底入队的数量。监听期间的单条确认不会计入普通 webhook 受理数。检查本身不会接收或确认通知，也不显示会话、回执或消息内容。旧版状态快照没有这些字段时仍可分析。

## 订阅诊断

在服务所在机器运行 `pnpm run status`。合并启动时，`httpRequests` 分别记录 `initialize`、`server/discover`、`events/list`、`events/subscribe` 和 `events/unsubscribe` 最近一次完成的已鉴权 HTTP 请求。旧版状态可能缺少发现请求的 `lastRpc`。`lastStatus` 是 HTTP 状态码，`lastRpc.outcome` 从实际返回的 JSON-RPC 响应读取，取值为 `success`、`error` 或 `unknown`（没有可识别的响应）。HTTP 200 仍可能有 `lastRpc.code` 和 `lastRpc.reason`。

`subscriptionChanges` 汇总常驻进程收到的变更，`platform` 为 `imdot` 时对应通知中心，其余为 `snowluma` 或 `telegram`。诊断适用于合并启动、独立前端和 stdio。`subscribe` 和 `unsubscribe` 分别统计进行中的 `pending`、成功的 `succeeded` 和失败的 `failed`。`recent` 按完成顺序保留最近 16 条，`at` 为完成时间，`durationMs` 为处理耗时。合并启动时用 `httpSeq` 关联同一次 HTTP 请求。SDK 在分派前拒绝请求时，只有 HTTP 记录。

| 观察结果 | 含义 |
| --- | --- |
| `outcome: "success"`，`effect` 为 `created` 或 `renewed` | 新订阅或续期已写盘。仅挑战通过还无法确认保存成功 |
| 取消的 `effect` 为 `removed` | 已删除持久化记录。`previousSubscribe` 指向同一授权下最近一次成功订阅或续期的 `seq`。重启后恢复的记录可能没有这个序号 |
| 取消的 `effect` 为 `not_found` 或 `cancelled_pending` | 前者没有匹配项，重复取消仍返回成功。后者中止了尚未写盘的变更 |
| `outcome: "error"`，`effect` 为 `unchanged` 或 `removal_pending` | 前者没有提交本次变更。后者已停发，删除尚未写盘，需检查对应队列的 `pendingRemovals` |
| `code` 为 `-32602` | 看 `reason` 区分事件名、筛选条件、投递参数、签名密钥格式、其他选项及未启用的平台 |
| `code` 为 `-32015` | 对照 `reason` 和 `challenge`，定位 URL 校验、地址策略、连接、超时或挑战应答问题 |
| `reason` 为 `grant_inactive`、`platform_offline`、`store_unavailable`、`store_limit` 或 `store_write_failed` | 分别检查授权、平台连接、订阅文件可读性、账号及容量限制、目录权限及剩余空间 |

`challenge.outcome` 为 `not_started` 时尚未进入回调验证，取消请求为 `not_required`。验证成功分为新挑战 `passed`、共享在途挑战 `shared` 和复用验证缓存 `cached`。其余结果为 `failed`、`timeout`、`cancelled` 或并发已满的 `busy`。

失败时，`challenge.phase` 表示最后观察到的阶段。先看域名解析及地址检查 `dns`，再看所用路线。

- 直连时，`tcp` 表示正在连接回调目标。
- 通过网关时，`proxy_tcp` 表示连接代理，`proxy_tls` 表示校验 HTTPS 代理的 TLS，`proxy_connect` 表示等待 CONNECT 应答。遇到 `reason: "proxy_rejected"`，检查网关认证、IP 隧道及目标端口权限。网关超时仍记为 `timeout`。

后续阶段依次为目标 TLS 握手 `tls`、发送请求并等待响应头 `request`、读取响应 `response`、核对挑战值 `challenge`。目标 TLS 握手失败时，`challenge.route` 可标记 `direct`（直连）或 `proxy`（已通过 CONNECT）。无法进一步定位的传输问题标为 `transport`。收到回调响应后可查看 `challenge.status`，以及 `detail` 中的 `http_status`、`body_too_large`、`invalid_json` 或 `mismatch`。这些字段描述服务端观察到的阶段，无法单独判定远端任务服务失败的原因。

序号、计数和历史随常驻进程重启清零。每种操作按成功和失败分别限频，5 秒内最多向 stderr 写一条摘要。诊断仅供本机所有者查看，不随 MCP 响应返回。摘要不含订阅 ID、回调地址、授权标识、签名密钥、请求和响应正文、用户参数或原始异常。

## 排查未收到事件

执行 `pnpm run status`。通知中心查看 `notifications.delivery`。细粒度事件只配置一个平台时查看 `events`，同时配置两个平台时分别查看 `events.snowluma` 和 `events.telegram`。先确认平台连接正常，再查看以下字段。计数自本次 daemon 启动起累计。

| 字段 | 如何判断 |
| --- | --- |
| `subscriptions`、`suspended`、`blocked` | 分别为有效、授权不可用和恢复时被当前地址策略拦截的订阅数。检查授权、域名名单和订阅有效期 |
| `pendingRemovals` | 已停发但尚未持久删除。恢复磁盘空间和目录权限，重复取消或等待每 30 秒的清理。**确认归零再重启**，否则可能重新加载磁盘中的旧记录 |
| `pending` | 等于 `queued + waiting + inFlight`，依次为排队、退避、在途。持续积压时检查回调延迟并收窄筛选范围 |
| `capacity`、`concurrency`、`highWatermark` | 等待上限、总并发上限和 `pending` 峰值。峰值包含在途请求 |
| `attempts`、`retries`、`timeouts` | 事件实际尝试总次数，其中重试和超时分别计数。验证挑战单独处理 |
| `accepted`、`failed` | 2xx 受理和最终失败的投递数。失败含队满丢弃 `dropped` 和用尽重试 `exhausted` |
| `skipped` | 因授权、策略、到期、取消或关闭等跳过的数量，包含取消的等待项 `cancelled` 与中止的在途请求 `aborted`。在途请求的对端结果可能未知 |
| `problem`、`lastFailure` | 当前故障摘要和最近一次投递失败的时间、分类及可用的 HTTP 状态码。后续成功可清除投递故障摘要，最近失败仍可查询 |
| `state` | `open` 接收新任务，`draining` 只处理已接收的任务，`closed` 已关闭 |

投递日志限频，状态和错误摘要不显示回调地址、签名密钥、授权记录 ID、平台账号、正文或远端原始异常。排查时可保留计数与故障分类。

## 停止和恢复

daemon 正常停止时调用 `drain(timeoutMs)`，拒绝新事件与订阅变更，中止未完成的订阅验证，等待已接收的投递及重试。当前宽限时间为 8 秒。队列清空或宽限期结束后返回，随后由 `close()` 清除等待项并中止剩余请求。

每个平台账号的订阅单独保存在私有目录 `.imdot` 下，包含筛选条件、回调地址及密钥，文件权限应为 0600。启动时核对文件所有者、权限、记录结构、平台、账号和订阅 ID，清理过期记录及过期轮换密钥。文件损坏或权限不安全时保留原文件并报告错误，其他通道独立运行。待发送正文、退避队列和聊天历史不会写入订阅文件。进程重启后恢复订阅，普通内存队列不回放。由 [imdot_listen](listen.md) 暂缓的通知与积压另有私有恢复记录，未结算时重新核对原订阅并尝试投递。

## 本地验证

使用合成订阅、可控时钟和本地 TLS 接收器，无需真实账号。命令从项目根目录运行。

```bash
pnpm exec tsc -p tsconfig.json
node --test --test-timeout=45000 test/webhook*.test.mjs test/integration.test.mjs
```
