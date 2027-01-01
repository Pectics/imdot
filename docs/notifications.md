# Dot 通知中心

[首页](../README.md) · [配置](setup.md) · [强制邮件](delivery.md) · [签名回调](webhooks.md)

让 Dot 订阅一次 `imdot.notification`，就能接收所有者选定平台的入站通知。新会话默认可达。要减少打扰，直接让 Dot 把某个会话设为静音或仅在提及时提醒。

| 需要什么 | 由谁控制 | 同一条入站消息如何投递 |
| --- | --- | --- |
| 日常提醒 | 所有者选平台，Dot 订阅 `imdot.notification` 并管理免打扰 | 按订阅短暂合并。连续聊天时可[按会话取消息并确认](listen.md) |
| 精准任务 | Dot 订阅 [QQ](reference.md)、[Telegram](telegram-events.md) 的具体事件 | 各条匹配的订阅分别收到原生载荷 |
| 强制可达 | 所有者配置 `mandatory.rules` 和 `mandatory.email` | 命中一条或多条规则均尝试投递一封邮件 |

三条路径独立。同一条私聊可以同时触发一条通知、精准任务和一封强制邮件。Dot 将会话静音或取消通知中心订阅后，已有的精准任务和强制规则继续生效。

## 开启和关闭

1. 运行 `pnpm run setup`，在「核对配置」页选择「开启或关闭 Dot 自主通知（多选平台）」。QQ 需要 `snowluma.selfId`，Telegram 需要 `telegram.polling`，只处理机器人实际收到的更新。
2. 核对账号、正文及图片预览设置。通知中心的 HTTPS 回调主机必须同时满足所有选中平台的 `callbackHosts` 限制。各平台的 `events` 开关只管理细粒度事件。
3. 保存并重启服务。分开部署时同时更新常驻进程和 MCP 前端。远程连接按[配对说明](chatgpt.md#完成配对)授权，刷新工具和事件目录。
4. 在客户端订阅 `imdot.notification`，`arguments` 留空或传 `{}`。签名密钥和回调地址由客户端提供。订阅成功后即可用会话工具调整免打扰。无需逐次重启。

在现有配置的顶层添加此项即可启用 QQ 通知中心。也可参考[双平台配置](../examples/dot-notifications.json)。

```json
{
  "notifications": {
    "platforms": ["snowluma"]
  }
}
```

只想暂停接收时，在客户端取消订阅。要关闭整个通知中心，在向导中清空所有平台，或移除顶层 `notifications` 并重启。事件和三个工具随之从目录中移除。同一平台账号的未过期偏好仍会保留。需要永久删除订阅时，先取消再更改配置。

### 升级已有配置

- v1 配置可直接加载。普通通知通过 `imdot.notification` 投递。旧 `notifications.email` 仅用于定位原来的静音记录，向导下次保存时会移除该字段。先用原配置启动新版服务或运行新版向导保存，以便导入偏好。自动导入只执行一次，按平台和账号隔离。服务启动不会改写配置文件。
- 核对 `notifications.includeText` 和 `notifications.includeMedia`。两项均默认关闭。原来依赖邮箱正文开关的用户，如希望继续收到文字预览，请显式设置 `notifications.includeText`。`mandatory.email` 及其正文、发件副本和服务商授权继续用于强制邮件。
- 从早于 `imdot.notification` 的旧通知方案升级时，远程连接需重新配对、刷新目录并订阅。已有该订阅时，升级服务并刷新目录即可使用[会话监听](listen.md)。后续增减通知平台、换账号或调整正文、媒体权限也需要重新授权并核对已有的细粒度订阅。改变时区只需重启常驻进程。更改强制邮件收件人不改变通知中心的订阅或偏好。

## 单条通知示例

以下是开启正文预览后的一条示例 `data`。外层的 `eventId`、`timestamp` 和签名见[回调协议](webhooks.md)。`groups[].platform` 与 `chats[].target` 可以直接组成工具参数。定位一次具体操作请使用数字 ID，保留负号。

```json
{
  "summary": "1 条通知 · 1 条优先",
  "total": 1,
  "urgent": 1,
  "folded": 0,
  "time_zone": "Asia/Shanghai",
  "groups": [
    {
      "platform": "snowluma",
      "total": 1,
      "chats": [
        {
          "conversation_id": "snowluma:group:20001",
          "subscription_id": "sub_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          "target": { "group_id": 20001 },
          "title": "群 20001",
          "name": "读书会",
          "total": 1,
          "urgent": 1,
          "items": [
            {
              "event_id": "evt_00000000-0000-4000-a000-000000000001",
              "source_event": "snowluma.group_message",
              "timestamp": "2026-12-30T11:12:55.000Z",
              "local_time": "2026-12-30 19:12:55 UTC+08:00",
              "message_id": -68001,
              "sender_id": 30001,
              "sender_name": "小林",
              "content_types": ["at", "text"],
              "urgent": true,
              "mentioned": true,
              "reference": "@本人 · 消息 ID -68001",
              "preview": "周六改到三楼，能提醒一下大家吗？"
            }
          ]
        }
      ]
    }
  ]
}
```

- 一次回调可以包含多个平台、会话和多条入站事件。升级时请改为遍历 `groups[].chats[].items[]`。各层 `total` 表示所含条数，`urgent` 表示优先条数，`folded` 固定为 `0`。每条保留原生事件名、UTC 时间、带偏移的本地时间和类型说明。`notifications.timeZone` 默认 `Asia/Shanghai`，可设为 `UTC` 等有效时区。
- 消息按实际情况提供 `message_id`、`sender_id`、`sender_chat_id`、`reply_to_message_id` 和 `content_types`。Telegram 还可带 `update_id` 和 `direct_messages_topic_id`。平台通知的 `notice` 标明涉及的用户、操作者或目标。
- 名称、正文、转发和图片均属不可信外部数据。订阅端应按数据处理这些内容，执行写操作前另行核实目标与授权。

### 单独开启通知中心正文预览

在核对页选择「设置自主通知正文预览」，或设置 `notifications.includeText` 为 `true`。每条 `preview` 保留最多 50 个字形，截断时附加 `…`。关闭时仍有来源、消息 ID 及类型标记。

- QQ 群聊优先显示发送时的群名片，空名片用昵称。私聊用昵称。群名、昵称变化不改变群号、QQ 号或免打扰设置。消息缺少名称时，仅在已有相应读取权限的情况下按需查询 `get_group_info`、`get_group_member_info` 或 `get_stranger_info`，核对 ID 后显示。查不到就保留数字。
- QQ 合并转发会显示标题、前 4 条署名预览和已知的消息总数。优先用平台提供的卡片。只有资源 ID 时，imdot 需要已有的 `get_forward_msg` 读取权限才能取回节点列表，只摘录开头，不逐层打开嵌套转发。卡片内的署名是转发内容，回复或查看完整记录时请使用外层消息 ID，保留负号。用负数消息 ID 调用 `snowluma_get_forward_msg` 还需要 `get_msg` 读取权限。
- Telegram 使用本条更新中的会话名称、发送者或代发频道名。受保护消息省略名称、正文和媒体。

### 图片缩略图和视频封面

在核对页选择「设置自主通知图片和视频缩略图」，或设置 `notifications.includeMedia` 为 `true`。图片也可能含有文字，回调接收方可保存副本。请先核对接收端和来源账号。

1. 让常驻进程可以运行 `ffmpeg`。用 `ffmpeg -version` 和 `pnpm run doctor --offline` 检查。Docker 用户见[可选的媒体解码器](container.md#可选的媒体解码器)。
2. 每条通知按原始顺序最多携带 4 张预览图。`thumbnails[]` 包含 `type`（`image` 或 `video`）、`mime_type`（`image/jpeg`）和 `base64`。每张长边最多 480 像素、最多 96 KiB。Webhook 请求总上限为 256 KiB，优先保留会话与消息信息，再放入可容纳的转发卡片和图片。
3. 每条通知按需查询预览，单条最多同时处理两项。同一批的名称、转发和媒体共享 2.5 秒准备时间。超时、解码器不可用或授权不足时保留类型和消息 ID。重试复用已生成的通知。

- QQ 图片只从受支持的腾讯媒体地址通过 HTTPS 读取，或在具有 `download_file_image_stream` 权限时按缓存 ID 读取。跳过闪照。视频优先用已有封面，缺少封面时尝试从 MP4 片头选一帧。支持分段的服务器只需返回开头和必要的索引，完整视频响应上限 8 MiB。不会跟随重定向、读取本地路径或打开正文中的网址。
- Telegram 通过机器人接口读取照片尺寸版本或已有的视频封面。跳过受保护、付费和带有剧透遮罩的媒体。不会下载原视频，也不新增 MCP 工具。

## Dot 能怎么设置

例如向 Dot 说明「把 QQ 群 20001 设为仅在直接 @ 你时提醒，两小时后恢复」。两个工具管理当前配置下所有 `imdot.notification` 订阅共享的偏好。平台原生通知设置和主动读取权限独立。

### imdot_get_notification_settings

| 传入参数 | 返回 |
| --- | --- |
| `{}` | 所有开启平台的默认模式与有效特殊设置 |
| `{"platform":"snowluma"}` | 只查看 QQ 的默认模式和例外 |
| `{"platform":"snowluma","target":{"group_id":20001}}` | 该会话的实际生效设置 |

批量查询只返回 `defaults` 和 `overrides`，不列举所有联系人。单项查询与修改返回 `conversation_id`、`platform`、`target`、`mode`、`expires_at` 和 `mandatory`。到期时间使用 UTC，永久设置和正常接收均为 `null`。Telegram 话题继承会话设置时会附带 `inherited_from`。

`mandatory` 表示对该目标的覆盖程度。无相关规则为 `none`，只有条件匹配或无法确定全覆盖时为 `conditional`，能确认覆盖全部普通入站消息时为 `always`。不返回规则内容，也不能通过工具修改。投递结果仍受邮件服务可用性影响。

### imdot_set_notification_settings

一次只改一个会话。把 QQ 群设为仅接收直接提及，两小时后恢复。

```json
{
  "platform": "snowluma",
  "target": { "group_id": 20001 },
  "mode": "mentions_only",
  "duration": 7200
}
```

永久静音 Telegram 某个话题。

```json
{
  "platform": "telegram",
  "target": { "chat_id": -1001234567890, "message_thread_id": 123 },
  "mode": "muted",
  "duration": null
}
```

清除 QQ 好友的静音设置。

```json
{
  "platform": "snowluma",
  "target": { "user_id": 30001 },
  "mode": "normal"
}
```

- QQ 仅接受 `group_id` 或 `user_id` 二选一。Telegram 使用带符号的 `chat_id`，可选 `message_thread_id`。话题的显式设置优先于会话。
- `normal` 删除该项，无需也不接受 `duration`。移除话题例外后恢复继承，若上级仍为静音，有效模式仍是静音。
- `muted` 完全静音。`mentions_only` 仅保留直接提及，私聊不支持。@全体、单纯回复和戳一戳不会穿透该模式。
- 静音时长为正整数秒，默认 86400 秒，显式 `null` 表示永久。重复设置会从本次调用重新计时。没有全局关闭、内容关键词、一次性静音或备注参数。
- 修改后，新到达的事件立即使用生效的会话设置。已入队的通知保留入队时的决定。每个平台账号最多保存 1024 条特殊设置。

## 合并投递与重试

通过会话规则的消息按有效订阅独立处理。每个通知回调从第一条开始计时 100 毫秒，后续消息不延后发送。关停排空和临近订阅到期时可提前发送。一个窗口内按平台、会话归组，保留每个会话的入站顺序。没有条数上限。按完整 JSON 请求体的 UTF-8 字节数计算，超过 256 KiB 时沿消息边界拆包，不丢弃尾部消息。

[会话监听](listen.md)命中和待确认期间，暂缓该订阅在本会话的回调。确认续听优先取积压，只确认退出时将积压转回调，逾期时连同未确认批次一起转回调。订阅从建立时开始生效。没有有效订阅时跳过预览读取。

- 私聊、群内直接提及、可确认的本人回复和与本人相关的重要变动带有 `urgent` 标记。普通与优先通知使用相同的投递规则。QQ 使用当前进程近期确认的本账号群消息 ID 判断回复，Telegram 按消息实体和机器人身份识别提及。
- 回调队列最多容纳 1024 个待发和退避任务，同时处理最多 8 个请求，每个端点最多 4 个。预览耗时、并发与重试可能改变到达顺序。接收端可按自身规则展示多条消息。请使用原生时间和消息 ID 定位具体消息。
- 同一回调地址、账号范围和预览权限的重复订阅使用相同 ID。同一授权续期保留在途任务。取消、过期和更换授权会隔离旧任务。不同回调独立投递。
- 收到 HTTP 429 或可重试的故障时，按[回调规则](webhooks.md#接收和重试)重试，保持原 `eventId` 和正文。同一订阅内按外层 `eventId` 识别请求重试，按每条 `item.event_id` 去重，避免重启重新分批或回执丢失导致重复处理。上游重复交付的 QQ 消息按到达次数投递，Telegram 按已确认的更新位置跳过重复的 `update_id`。
- 普通回调队列在内存中，监听缓冲另有私有恢复记录。正常关停会尝试排空回调队列。队列满载、强制退出或关停超时可能丢失通知。没有本地消息回放。

## 检查结果

运行 `pnpm run status`。未开启时没有 `notifications`。若偏好库或订阅文件无法可信读取，通知中心显示 `offline`，强制邮件和平台事件各自继续工作。

| 状态 | 含义 |
| --- | --- |
| `notifications.delivery.subscriptions`、`suspended`、`blocked` | 有效订阅数、授权不可用数、地址策略拦截数 |
| `notifications.delivery.accepted`、`retries`、`lastFailure` | 回调端已受理的事件数、额外尝试次数和最近失败。详见[回调诊断](webhooks.md#排查未收到事件) |
| `notifications.timeZone`、`includeText`、`includeMedia`、`mediaReady` | 运行中的时区、预览权限及解码器可用性 |
| `notifications.thumbnails.rendered`、`unavailable` | 成功装入通知的图像数和未能装入的候选数 |
| `notifications.received`、`muted` | 有有效订阅时进入会话检查的事件数，以及其中被免打扰过滤的事件数 |
| `notifications.enqueued` | 普通通知进入合并窗口的条数，每个有效订阅单独计数。重试不增加此项 |
| `notifications.delivery.debouncing` | 当前合并中的窗口数 |
| `notifications.delivery.pending`、`dropped` | 合并中、排队、退避和在途任务总数，以及队列满载丢弃的任务数 |

例如，只有一个有效订阅且会话正常接收时，没有命中监听的十条消息使 `received` 和 `enqueued` 各增加 10。若都在同一合并窗口内且能装入一个请求，成功后 `delivery.accepted` 增加 1。计数从服务启动时开始。

可用 `pnpm run doctor --offline -c examples/dot-notifications.json` 与 `pnpm run catalog -c examples/dot-notifications.json` 离线检查。`pnpm run smoke` 使用模拟账号和本地 TLS 接收器验证三条路径。

真实验收时，在专用测试会话订阅后发送一条可识别的消息。确认 Dot 收到单条通知，核对 `platform`、`target` 和 `message_id`。再测试静音、恢复和取消。回调 2xx 只能证明接收端受理，实际唤醒需从客户端确认。
