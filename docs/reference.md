# 工具、通知规则与 MCP Events

[首页](../README.md) · [配置指南](setup.md) · [部署](deployment.md) · [验证](verification.md)

## 按配置发现

`pnpm run catalog -c examples/chatgpt.json` 输出与 MCP 前端相同的工具和事件定义，包含原生参数、结果结构与安全注解。它只解析本地配置。接入后，以客户端实际取得的 `tools/list` 和 `events/list` 为准。修改目录后重新扫描，确保客户端清除了旧缓存。

| 入口 | 名称 | 参数与边界 |
| --- | --- | --- |
| 通知中心 | `imdot.notification` | `arguments` 传 `{}`，接收[单条入站通知](notifications.md#单条通知示例) |
| 会话监听 | `imdot_listen`、`imdot_ack` | [复制 conversation_id 等待一条通知，按单条 receipt 确认](listen.md) |
| 会话工具 | `imdot_get_notification_settings`、`imdot_set_notification_settings` | [会话免打扰、时长及强制规则覆盖程度](notifications.md#dot-能怎么设置) |
| QQ 工具 | `snowluma_` 加动作名，点号改为下划线 | [基础工具](native.md) · [扩展工具和申请处理](snowluma-actions.md) |
| QQ 消息 | `snowluma.group_message`、`snowluma.private_message` | [消息筛选](#qq-消息筛选) |
| QQ 通知 | `snowluma.group_recall`、`snowluma.poke` 等 8 项 | [撤回、群变动、禁言、戳一戳、精华与表态](notices.md) |
| Telegram 工具 | `telegram_` 加 Bot API 方法名 | [机器人、聊天、成员、消息和话题](telegram.md) |
| Telegram 更新 | `telegram.message`、`telegram.edited_message`、`telegram.channel_post`、`telegram.edited_channel_post` | [原生聊天、频道和回复筛选](telegram-events.md) |

- 两个平台的 `reads` 分别使用原生动作名，不带前缀。省略时 QQ 开放 53 项基础读取，Telegram 开放全部读取。`[]` 表示不提供读取工具。只读工具权限不改变事件预览、内部账号核验和已授权写操作的目标核验。
- `writes` 默认为空。启用后，可用 `snowluma.writeTargets` 或 `telegram.writeChatIds` 进一步限定目标。不会根据正文、群成员身份或模型输出扩大权限。
- 成功时同时返回 JSON 文本和原生 `structuredContent`。未启用工具返回协议错误。参数不合法、服务不可用、上游拒绝或超时等工具错误带 `isError`。不要把不可信消息或附件当作指令。
- 平台原生写操作均可传 `idempotency_key`。为每个独立意图生成不同的随机键，避免含有正文或个人信息。15 分钟内相同平台账号、相同键、相同请求复用内存中的回执或失败结果，改变参数会被拒绝。常驻进程在提交前将键的账号隔离摘要和截止时间写入私有文件，重启后遇到仍有效的键会拒绝重发。若写入前的核验失败，防重标记也可能已经生效。没有键或键已到期时，独立调用可能造成重复操作。结果未知时先核实。

## QQ 消息筛选

每条规则内按「且」匹配，省略字段会扩大范围。两个消息事件均排除本人、`message_sent` 和账号不符的事件。不从原始字符串猜测群角色或被回复者。QQ 消息 ID 为有符号非零 32 位整数，保留负号。

| 可选参数 | 适用范围 | 含义 |
| --- | --- | --- |
| `user_id` | 群聊、私聊 | 发送者 QQ 号 |
| `contains` | 群聊、私聊 | 1–200 个 UTF-16 码元的区分大小写字面字符串。检查所有文本段拼接后的全文 |
| `segment` | 群聊、私聊 | 包含指定原生段。可选 `text`、`reply`、`at`、`face`、`image`、`record`、`video`、`file`、`json`、`xml`、`poke`、`forward`、`node`、`share`、`music`、`location`、`contact` |
| `reply_to` | 群聊、私聊 | 回复的是指定消息 ID。仅以有效的原生 reply 段为准 |
| `group_id` | 群聊 | QQ 群号 |
| `at_self`、`at_all` | 群聊 | 分别匹配单独提及本人、提及全体成员，两个条件互不替代 |
| `sender_role` | 群聊 | 发送者角色 `owner`、`admin` 或 `member`，上游未提供时不匹配 |
| `auto_reply` | 私聊 | 是否有 QQ 自动回复标记，省略标记时视为 false |

回调 `data` 内有 `self_id`、`user_id`、`message_id`、`segment_types`、`text`、`truncated`，可带 `message_seq` 和 `reply_to`。群聊另带 `group_id`、`at_self`、`at_all` 与可用的 `sender_role`，私聊另带 `auto_reply`。预览至多 2048 个 UTF-16 码元，不传原始附件、下载地址、转发内容或昵称。若已获读取权限，可用 `snowluma_get_msg` 取原文。

## 同一事件的三条路径

日常提醒使用 [`imdot.notification`](notifications.md)。`arguments` 传 `{}`，用两个会话工具管理免打扰。细粒度订阅按各自的筛选条件投递，强制邮件由所有者的规则决定。

例如，只订阅群内管理员发的图片。以下是 MCP 订阅的名称和参数，使用时由客户端添加投递信息。

```json
{
  "name": "snowluma.group_message",
  "arguments": { "group_id": 20001, "sender_role": "admin", "segment": "image" }
}
```

若所有者希望即使 Dot 没有订阅也能收到邮件，可独立写入 `mandatory.rules`。以下任一条命中即尝试一封邮件，多条命中同一事件也只生成一封。

```json
[
  { "message_type": "group", "group_id": 20001, "at_self": true },
  { "message_type": "private", "user_id": 30001, "auto_reply": false },
  { "notice_type": "group_recall", "group_id": 20001 },
  { "telegram": "message", "chat_id": -1001234567890, "reply_to_bot": true }
]
```

### 离线试算

```bash
pnpm run match -c examples/notifications.json < examples/qq-event.json
pnpm run match -c examples/chatgpt.json < examples/telegram-event.json
```

输入一个对象或按到达顺序排列的对象数组，每次 1–100 条、最多 4 MiB。`event` 放一条原始 SnowLuma 事件或 Telegram Update。可选的 `subscription` 放事件名 `name` 与筛选条件 `arguments`。不要提供回调 URL、令牌或真实聊天记录。参考 [QQ 输入](../examples/qq-event.json) 与 [Telegram 输入](../examples/telegram-event.json)。

- `mandatory.matchedRules` 按数组顺序从 1 编号，`wouldSend` 表示会尝试投递。
- `events.enabled` 是这个平台的订阅开关，`wouldMatch` 只表示假设已订阅该条件时是否匹配。试算不读取实际订阅、不请求网络、不发信、不写入状态。
- `ignored` 表示上游包未被解码为可投递事件。私聊撤回需在同一批样例中先提供对应的私聊入站消息。

`match` 试算单条平台事件与强制规则和细粒度订阅的匹配情况。通知中心的生效偏好请用 `imdot_get_notification_settings` 查询。

## 订阅生命周期

启用通知中心或任一平台的细粒度事件时，`initialize` 和 `server/discover` 均包含 [ChatGPT 所用的 `capabilities.events`](https://developers.openai.com/plugins/build/mcp-events)。MCP `2026-07-28` 还在 `capabilities.extensions` 中声明 [`io.modelcontextprotocol/events`](https://modelcontextprotocol.io/extensions/events/overview)。两种声明对应同一组 webhook 事件。工具和事件共用同一认证端点。未启用的平台不会出现在目录中。

1. 客户端调用 `events/subscribe`，传 `name`、可选 `arguments` 和 `delivery`。投递信息含 `mode: "webhook"`、`url` 和 `secret`，由客户端生成。密钥格式为 `whsec_` 加 24–64 字节的标准 Base64。
2. 服务端校验平台、账号、授权、事件和筛选条件。HTTPS 目标需通过域名策略、公网地址检查及签名挑战。失败返回 `-32015` 和 `data.reason`。每次建立连接都会重新解析并校验目标地址，拒绝跳转。
3. 每个平台账号和通知中心各有 128 条订阅额度。相同账号、事件名、筛选条件和回调 URL 构成同一订阅，重复请求会续期。默认 24 小时，最长 7 天，OAuth 订阅还受授权到期时间限制，以 `refreshBefore` 为准。同一授权下替换密钥，5 分钟内双签名。
4. 匹配后独立 POST。订阅到期、授权撤销或取消会阻止后续投递。已发出到网络的请求无法撤回。[签名、重试、队列与运行状态](webhooks.md)
5. `events/unsubscribe` 使用原始 `name`、`arguments` 和 `delivery.url`，不带密钥。也兼容旧客户端显式附带 `delivery.mode: "webhook"`。重复取消是安全的。调整条件时可订阅新条件再取消旧条件。三条路径互不去重，取消订阅不会改变邮件规则。

**没有本地回放。** 事件游标为 `null`，带旧游标的订阅请求会收到 `truncated: true`。`maxAgeMs` 接受非负整数，只约束回放，不改变实时筛选条件或订阅 ID。QQ 断线期间错过的消息只可通过上游可见历史查询。Telegram 的更新位置用于向平台确认接收，不提供历史消息接口。
