# Telegram 消息与频道事件

先启用 `telegram.polling`。所有者可以用 `mandatory.rules` 配置强制邮件，在 [`notifications.platforms`](notifications.md) 中加入 `telegram` 以提供通知中心摘要。订阅下表中的精细事件还需启用 `telegram.events`。三条路径可同时处理一条更新。

事件只覆盖机器人实际收到的 [Bot API Update](https://core.telegram.org/bots/api#update)。群内能收到哪些消息受机器人权限和 [Privacy Mode](https://core.telegram.org/bots/features#privacy-mode) 影响。排查漏报时，先核对机器人的群或频道成员身份、群隐私模式和接入端的更新类型，再检查筛选条件。

| `mandatory.rules` 中的 `telegram` | MCP 事件名 | 适用范围 |
| --- | --- | --- |
| `message` | `telegram.message` | 私聊、普通群、超级群的新消息 |
| `edited_message` | `telegram.edited_message` | 上述会话中的消息编辑 |
| `channel_post` | `telegram.channel_post` | 频道新帖 |
| `edited_channel_post` | `telegram.edited_channel_post` | 频道帖编辑 |

新消息和编辑分别匹配。若两种都要，请分别配置。Telegram 也可能因正文以外的字段变化发来编辑更新，imdot 只检查新版本，不保存旧版本做比对。

## 规则示例

以下是 `mandatory.rules` 的数组示例。三条规则分别关注某位用户的私聊、指定话题内回复机器人的照片，以及说明中包含“改期”的频道视频编辑。请替换示例数字。

```json
[
  { "telegram": "message", "chat_type": "private", "from_id": 6000000002 },
  {
    "telegram": "message",
    "chat_id": -1001234567890,
    "message_thread_id": 9,
    "reply_to_bot": true,
    "content_type": "photo"
  },
  {
    "telegram": "edited_channel_post",
    "chat_id": -1001234567891,
    "content_type": "video",
    "contains": "改期"
  }
]
```

MCP 的 `events/subscribe` 和 `events/unsubscribe` 通过 `name` 区分事件。`arguments` 只放筛选条件，省略等同于 `{}`。以下片段展示第二条规则对应的两个字段，投递参数见[订阅与回调说明](reference.md#订阅生命周期)。

```json
{
  "name": "telegram.message",
  "arguments": {
    "chat_id": -1001234567890,
    "message_thread_id": 9,
    "reply_to_bot": true,
    "content_type": "photo"
  }
}
```

## 筛选条件

同一条规则中，所有指定条件都必须满足。省略字段表示不限，`false` 是明确条件。只接受下表中的扁平字段，ID 使用 JSON 整数并保留负号。按 [Bot API 类型约定](https://core.telegram.org/bots/api#available-types)，普通消息和线程 ID 使用正的 32 位有符号整数，会话、用户和频道私信话题 ID 可达 52 位。建议用 `chat_id` 限定范围，尤其是按话题 ID 或消息 ID 筛选时。字段来源见 Telegram 的 [Chat](https://core.telegram.org/bots/api#chat) 和 [Message](https://core.telegram.org/bots/api#message)。

| 字段 | 含义 |
| --- | --- |
| `chat_id`、`chat_type` | 当前会话的 `chat.id` 和 `chat.type`。消息可选 `private`、`group`、`supergroup`，频道帖只接受 `channel`。 |
| `from_id`、`sender_chat_id` | 用户身份取 `from.id`。有 `sender_chat` 时只取其 ID，避免把匿名管理员或自动转发的兼容占位用户当作作者。频道帖可能缺少发送者。 |
| `contains` | 1–200 个 UTF-16 码元，区分大小写的字面子串。检查完整的 `text` 或媒体 `caption`，不检查引用、文件名、投票问题等内嵌内容。 |
| `content_type`、`has_media` | 按下文的具体内容类型或是否包含媒体筛选。带说明的照片仍是 `photo`。 |
| `is_reply` | 是否带 `reply_to_message`、`external_reply`、`reply_to_story` 或 `quote`。 |
| `reply_to_message_id` | 只取同一会话的 `reply_to_message.message_id`，不借用外部回复的 ID。 |
| `reply_to_bot` | 仅在 `reply_to_message.from.id` 为当前机器人且原消息没有 `sender_chat` 时为真。为假也包括无法确认作者的情况。 |
| `message_thread_id`、`is_topic_message` | 仅消息和消息编辑可用。前者检查私聊或超级群中的线程 ID，后者检查原生话题标记。二者分别判断。 |
| `direct_messages_topic_id` | 仅消息和消息编辑可用。取[频道私信话题](https://core.telegram.org/bots/api#directmessagestopic)的 `direct_messages_topic.topic_id`，与普通话题分开。 |
| `is_automatic_forward` | 仅消息和消息编辑可用。频道帖自动转入关联讨论群时为真。可用 `false` 排除这些转发。 |

`has_media: true` 对应 `animation`、`audio`、`document`、`live_photo`、`paid_media`、`photo`、`sticker`、`story`、`video`、`video_note` 和 `voice`。其余可选类型是 `text`、`rich_message`、`widget`、`checklist`、`contact`、`dice`、`game`、`poll`、`venue`、`location` 和 `other`。服务消息及尚未细分的内容归为 `other`。兼容字段同时存在时，动画优先于文件，实况照片优先于照片，地点优先于坐标。相册逐条匹配。

## 投递内容与隐私

- `timestamp` 是 UTC 时间。新消息取 `date`，编辑优先取 `edit_date`，缺少时回落到 `date`。回调 `data` 包含 `bot_id`、`update_id`、`message_id`、原始 Unix 秒数 `date` 和可选的 `edit_date`，以及上表中除 `contains` 外的识别信息和标记。无对应 ID 时省略该字段。
- `data.text` 提供正文或媒体说明预览，最多 2048 个 UTF-16 码元，避免截断代理对。超长时 `truncated` 为真。若 `has_protected_content` 为真，预览留空，`contains` 不匹配，邮件也不带正文。
- 邮件默认仅含时间、类型、会话和消息等标识。`mandatory.email.includeText: true` 会加入标为不可信数据的预览。该开关仅控制邮件。回调中的 ID 和用户输入仍可能含有隐私信息，只应交给可信接收端。
- 不透传原始更新、姓名、用户名、群名、签名、引用原文、联系人、位置、文件 ID、按钮数据或支付凭据。消息正文中用户自行输入的信息不会自动脱敏。事件解析与匹配不联网、不写盘。
- 丢弃 `from.id` 或 `sender_business_bot.id` 等于当前机器人的消息和编辑。匿名频道帖可能只有频道身份，无法据此判断实际操作者。跳过 `message_id: 0` 的临时或待发送消息、结构异常的更新，以及回调查询、商业账号消息等未列出的更新类型。
