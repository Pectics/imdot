# Telegram Bot API

imdot 使用机器人身份连接 Telegram。默认可查机器人、聊天资料和成员信息。发送、表态、编辑、删除和接收更新都要单独开启。工具没有通用聊天历史、会话列表或任意方法入口，也不会把接收到的更新保存成聊天记录。

## 从只读开始

已有令牌时，可运行 `pnpm run setup`，选择“Telegram · Bot API”，粘贴令牌，写操作留空并关闭长轮询。向导会从令牌中提取机器人 ID。也可以手动配置。

1. 在 [@BotFather](https://t.me/BotFather) 使用 `/newbot` 创建机器人，或使用已有且获准接入的机器人。按[官方说明](https://core.telegram.org/bots/features#botfather)保管令牌。请勿把令牌粘贴到浏览器地址栏、聊天、命令行参数或配置 JSON。
2. 在 `imdot.json` 同目录的私有 `.env` 中设置 `IMDOT_TELEGRAM_TOKEN`，也可通过同名进程环境变量提供。进程环境优先。设置 `telegram.botId` 为机器人的数字 ID，通常可从令牌冒号前的数字取得。最终以 [getMe](https://core.telegram.org/bots/api#getme) 返回的 `id` 和 `is_bot` 核验身份。
3. 下例是完整的只读配置。已有其他平台时只需合并 `telegram` 字段。请替换示例数字。

```json
{
  "version": 1,
  "telegram": { "botId": 7000123456 }
}
```

从源码构建后可在项目目录运行以下命令。所有命令都可加 `-c /绝对路径/imdot.json`。

```bash
node dist/cli.js doctor --offline
node dist/cli.js catalog
node dist/cli.js doctor
node dist/cli.js start
```

前两条只检查配置和列出能力。在线检查会核验机器人身份，配置了轮询时还会查询 webhook 状态，不读取更新或发送消息。启动后可另开终端运行 `node dist/cli.js status`，查看 `telegram.state` 是否为 `ready`。修改配置或轮换令牌后重启常驻进程。

## 只读工具

工具名区分大小写。成功结果为 `{ "ok": true, "result": ... }`，保留 Bot API 的原生结果结构。聊天标题、置顶消息等内容可能来自其他用户，请按不可信数据处理。

| MCP 工具 | 参数与范围 |
| --- | --- |
| [`telegram_getMe`](https://core.telegram.org/bots/api#getme) | 无参数。当前机器人身份和能力。 |
| [`telegram_getChat`](https://core.telegram.org/bots/api#getchat) | `chat_id`。实时聊天资料，可从返回的 `result.id` 确认数字 ID。 |
| [`telegram_getChatAdministrators`](https://core.telegram.org/bots/api#getchatadministrators) | `chat_id`、可选 `return_bots`。查询管理员。 |
| [`telegram_getChatMemberCount`](https://core.telegram.org/bots/api#getchatmembercount) | `chat_id`。查询成员数。 |
| [`telegram_getChatMember`](https://core.telegram.org/bots/api#getchatmember) | `chat_id`、`user_id`。查询其他用户时，只有机器人是管理员才保证可用。 |
| [`telegram_getUserProfilePhotos`](https://core.telegram.org/bots/api#getuserprofilephotos) | `user_id`、可选 `offset` 和 `limit`（1–100）。仅提供头像文件信息。 |
| [`telegram_getMyCommands`](https://core.telegram.org/bots/api#getmycommands) | 可选两位小写 `language_code`。查询默认作用域内的命令。 |

只读聊天查询可用数字 ID 或公开超级群、频道的 `@username`。群和频道的数字 ID 常为负数，请保留负号。查询受机器人的可见范围和权限限制。

## 按动作和目标授权写入

下面的 `telegram` 配置仅允许在一个指定聊天发送文本和表态。省略 `writes` 等同于 `[]`。`writeChatIds` 可列出 1–256 个聊天 ID，省略时已授权的动作可以作用于机器人有权操作的任何聊天。白名单只限制写入，不限制只读查询或事件。

```json
{
  "botId": 7000123456,
  "tokenEnv": "IMDOT_TELEGRAM_TOKEN",
  "writes": ["sendMessage", "setMessageReaction"],
  "writeChatIds": [-1001234567890]
}
```

写入只接受非零数字 `chat_id`。所有可用权限都独立配置，工具名为 `telegram_` 加下表中的方法名。

| `writes` 值 | 参数与影响 |
| --- | --- |
| [`sendMessage`](https://core.telegram.org/bots/api#sendmessage) | `chat_id`、`text`。可用 `reply_parameters.message_id` 回复同一聊天的消息。论坛用 `message_thread_id`，频道私信用 `direct_messages_topic_id`，二选一。可选 `disable_notification` 和 `protect_content`。 |
| [`setMessageReaction`](https://core.telegram.org/bots/api#setmessagereaction) | `chat_id`、`message_id`、`reaction`。例如 `[{"type":"emoji","emoji":"👍"}]` 或已获准的自定义表情 `[{"type":"custom_emoji","custom_emoji_id":"123456789"}]`。传 `[]` 撤销表态。可选 `is_big`。 |
| [`editMessageText`](https://core.telegram.org/bots/api#editmessagetext) | `chat_id`、`message_id`、`text`。编辑普通聊天消息，不支持内联消息 ID。 |
| [`deleteMessage`](https://core.telegram.org/bots/api#deletemessage) | `chat_id`、`message_id`。通常须在发送后 48 小时内删除，部分服务消息不可删。有相应权限时也能删除他人消息，请谨慎授权。 |

发送和编辑均接受 1–4096 个字符的纯文本，可指定 `link_preview_options.is_disabled`。不接受跨聊天引用、代商业账号操作、付费广播或付费表态。下面是一次话题内回复的 MCP 调用参数。

```json
{
  "name": "telegram_sendMessage",
  "arguments": {
    "chat_id": -1001234567890,
    "message_thread_id": 9,
    "reply_parameters": { "message_id": 50 },
    "text": "收到，明天见。",
    "idempotency_key": "reply-50-01"
  }
}
```

### 回执与防重

- 每次写入前都会重新核验机器人身份。核验失败时操作未提交。发送和编辑需要返回匹配聊天的有效消息 ID，编辑还需匹配原消息 ID。表态和删除需要 `result: true`。
- 四个动作均可附带 `idempotency_key`，建议每个独立意图使用一个新键。可用 1–100 个英文字母、数字、下划线、冒号或连字符。键不会传给 Telegram。同一常驻进程在 15 分钟内对同键同参只提交一次，重复调用只返回必要的标识或原失败结果。同键换动作、参数或目标会被拒绝。
- 进程仅缓存摘要和最小回执，最多 2048 条。重启后回执丢失，私有防重标记仍阻止 15 分钟内的同键重发。没有提供键或键已到期时不防重。重启 MCP 前端不影响仍在运行的常驻进程。
- 写操作不会自动重放。看到“结果未知”时，先在 Telegram 核实。网络中断、服务端异常、停止进程或回执无效都可能发生在平台已经执行写入之后。群迁移也不会触发自动改投。

## 显式启用长轮询

确定由 imdot 独占机器人的更新队列后，再开启 `polling`。即便没有订阅或邮件规则，开启轮询也会消费更新。只需读写工具时应保持关闭。

```json
{
  "botId": 7000123456,
  "polling": true,
  "events": true,
  "callbackHosts": ["hooks.example.org"]
}
```

`events` 默认 `false`，仅在 `polling: true` 时可以启用[细粒度事件](telegram-events.md)。同一轮询连接还可用于[通知中心](notifications.md)和[强制邮件](delivery.md)。`callbackHosts` 同时限制平台事件和纳入此机器人的通知中心回调。

- Telegram 的 webhook 与 [getUpdates](https://core.telegram.org/bots/api#getupdates) 互斥。启动和重连前会用 [getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo) 检查。若已有 webhook，imdot 保留它并暂停轮询。切换接收方式前请自行确认原服务已停用，保留待处理更新。
- 第一次从最早未确认的更新开始，不使用负偏移，不清空队列，不改 `allowed_updates`。若以前的服务限制过更新类型，Telegram 会沿用该设置。群消息可见性还受[隐私模式](https://core.telegram.org/bots/features#privacy-mode)影响。
- 逐条交给事件处理代码后，先把下一次的 `offset` 原子写入 `.imdot/telegram-offset-<botId>.json`，再向 Telegram 确认。目录为 0700，文件为 0600，仅含机器人 ID、下一位置和保存时间。文件异常时暂停轮询并保留原文件。请勿在运行中编辑或删除它。
- 正常重启从已保存的位置继续。[Telegram 最多保留 24 小时的待处理更新，空闲一周后新编号可能随机变化](https://core.telegram.org/bots/api#getting-updates)。因此超过 48 小时的旧位置不再发送，改从平台仍保留的最早更新开始。
- 更新已分发但写盘失败时，当前进程先重试保存位置。若在保存成功前崩溃，重启仍可能重复分发。确认更新只表示已经移交本地处理，不代表邮件或回调已送达。
- 遇到 429 时遵守 [retry_after](https://core.telegram.org/bots/api#responseparameters)。409 时检查是否另有进程轮询或已有 webhook。网络或服务端错误会退避重连。停止服务会取消进行中的轮询和重连计时器。

## 凭据与排查

[Bot API 请求](https://core.telegram.org/bots/api#making-requests)的路径含令牌。适配器只向 `https://api.telegram.org` 发送 HTTPS POST，请求不跟随重定向。不会向工具公开请求地址、上游错误描述或 webhook URL。请关闭会记录完整请求路径的网络调试或代理日志。怀疑令牌泄露时，立即通过 BotFather 更换，并同步更新本地凭据。

如果 `telegram.state` 为 `offline`，先查看 `telegram.problem`。身份不符时核对 `botId`、`tokenEnv` 和进程环境，遇到 403 时核对机器人在目标聊天的权限。请勿在排查时直接调用 `getUpdates`，以免与运行中的进程争用更新。
