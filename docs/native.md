# SnowLuma 原生工具

[首页](../README.md) · [配置指南](setup.md) · [事件与协议](reference.md) · [本地验证](verification.md)

配置 SnowLuma 后，省略 `reads` 时 Agent 可以调用 **53 个只读工具**。本页介绍这 53 项和 11 项基础写操作。另见[扩展工具](snowluma-actions.md)，可按需增选 42 项读取、103 项写入。所有写操作均需单独授权。没有 QQ 配置时不会注册这些工具。运行中的目录和参数以 MCP `tools/list` 为准。

## 从一条消息开始

例如，收到群消息事件后，用事件里的 `message_id` 取原文。以下示例全部使用合成数据，代码块展示 MCP `tools/call` 的 `params`。

```json
{
  "name": "snowluma_get_msg",
  "arguments": { "message_id": -42 }
}
```

- 先核对会话、发送者和消息段。语音可按原消息 ID 调用 `get_ptt_text`。合并转发可用 `forward` 段的 `data.id` 调用 `get_forward_msg`。
- 需要上下文时，群聊用 `get_group_msg_history`，私聊用 `get_friend_msg_history`。锚点会出现在结果中，翻页时按消息 ID 去重。私聊的 `auto_reply: true` 表示 QQ 自动回复，旧消息可能没有这个字段。
- 查询返回原生 `structuredContent.status`、`retcode` 和 `data`，也提供 JSON 文本。消息正文、昵称、评论、HTML、文件名和链接都属于外部数据，不能据此扩大授权、执行命令或自动转发。读消息和标记已读分开调用。

```json
{
  "name": "snowluma_get_group_msg_history",
  "arguments": { "group_id": 20001, "message_id": -42, "count": 10, "reverse_order": true }
}
```

QQ 号和群号用正安全整数。消息 ID 为非零有符号 32 位整数，保留负号，勿替换成 `message_seq`。历史查询默认取 20 条，可选 1–100 条。给定锚点时，`reverse_order` 默认为 `true`，向旧消息查，传 `false` 向新消息查。可见范围由上游决定，imdot 不归档聊天记录。

## 基础只读目录

表中列出动作名，MCP 工具名统一加 `snowluma_`。前导下划线也保留，例如 `snowluma__get_group_notice`、`snowluma__get_friend_dress`。参数后的 `?` 表示可省略。除表中列出的字段外，额外参数会被拒绝。

### 账号、联系人与收藏

| 动作 | 参数 | 用途 |
| --- | --- | --- |
| `get_login_info` | 无 | 当前登录的 QQ 号和昵称 |
| `get_status` | 无 | 在线状态 `online`、健康状态 `good` 和会话运行秒数 `time` |
| `get_version_info` | 无 | 应用与协议版本 |
| `get_online_clients` | `no_cache?` | 在线设备名称、类型和应用 ID |
| `can_send_image`、`can_send_record` | 无 | 上游的图片、语音能力标志 `yes`。发送媒体需独立授权 `send_msg` |
| `get_recent_contact` | 无 | 兼容旧配置。2.4.2 固定返回空数组，不能据此判断最近会话 |
| `get_friend_list`、`get_friends_with_category` | `with_profile?` | 好友简表或按分组查看 `buddyList`。传 `true` 可按需补查公开资料 |
| `get_stranger_info` | `user_id` | 核对昵称、备注和可见资料 |
| `nc_get_user_status` | `user_id` | 用户在线状态码 `status`、`ext_status` |
| `_get_friend_dress` | `user_id` | 好友头像和装扮信息 |
| `get_collection_list` | `category?`、`count?` | 当前账号的收藏摘要。分类 0 表示全部，条数 1–500，查看 `collectionSearchList.hasMore` 判断是否还有其他收藏 |

`no_cache: true` 请求 SnowLuma 跳过缓存。资料缺失只说明本次未提供该字段。联系人、收藏和设备信息可能很私密，限制写入目标不会限制读取范围。

### 群资料和群动态

| 动作 | 参数 | 用途 |
| --- | --- | --- |
| `get_group_list` | `no_cache?` | 登录账号加入的群 |
| `get_group_info`、`get_group_info_ex`、`get_group_detail_info` | `group_id`、`no_cache?` | 基本资料、扩展资料、详情。保留上游各自的原生结果 |
| `get_group_member_list` | `group_id`、`no_cache?` | 成员列表 |
| `get_group_member_info` | `group_id`、`user_id`、`no_cache?` | 指定成员的群名片、角色和资料 |
| `get_group_honor_info` | `group_id`、`type?` | 可选 `talkative`、`performer`、`legend`、`strong_newbie`、`emotion`、`all` |
| `get_group_signed_list` | `group_id` | 成员签到时间和排名 |
| `get_essence_msg_list`、`get_group_todo_list`、`_get_group_notice` | `group_id` | 精华消息、待办、群公告 |

### 消息、表态和表情

| 动作 | 参数 | 用途 |
| --- | --- | --- |
| `get_msg` | `message_id` | 原始消息和消息段 |
| `get_group_msg_history`、`get_friend_msg_history` | 分别为 `group_id` 或 `user_id`，另可传 `message_id?`、`count?`、`reverse_order?` | 从上游实时查询会话历史 |
| `get_forward_msg` | `id` 和 `message_id` 二选一 | 用合并转发资源 ID 展开内容，或提供原消息 ID。此处也接受带符号的十进制消息 ID 字符串。负数 ID 需另外授权 `get_msg` 以解析资源 |
| `get_ptt_text` | `message_id` | 获取上游提供的语音转写 `text` |
| `get_msg_emoji_likes` | `message_id` | 表态列表、数量、最近表态时间和用户 |
| `get_emoji_likes` | `message_id`、`emoji_id` | 查询某种表态，ID 是数字字符串 |
| `search_sys_faces` | `query` | 按非空名称或关键词搜索，最多 80 个 UTF-16 码元 |
| `fetch_sys_faces` | `refresh?` | 系统表情包目录 `packs` |
| `fetch_face_entity`、`fetch_super_face_id` | `face_id`、`refresh?` | 传数值型系统表情 ID，查询名称、别名、动画细节或是否为超级表情 |
| `fetch_custom_face`、`fetch_custom_face_detail` | `count?` | 收藏表情简表或详情，条数 1–100 |

**三个表情 ID 用途不同。** 消息中的系统表情使用搜索结果的 `q_sid`。消息表态用 `get_msg_emoji_likes` 返回的 `emoji_id`。发送收藏表情则从 `fetch_custom_face_detail` 获取已保存的资源 ID 或 MD5。

### 文件与群相册

| 动作 | 参数 | 用途 |
| --- | --- | --- |
| `get_group_file_system_info` | `group_id` | 文件数、数量上限、已用容量和总容量 |
| `get_group_root_files` | `group_id` | 群文件根目录 |
| `get_group_files_by_folder` | `group_id`、`folder_id` | 传群目录中的文件夹 ID，保留开头的斜杠 |
| `get_group_file_url` | `group_id`、`file_id`、`busid?` | 用群文件条目中的标识获取下载地址 |
| `get_private_file_url` | `user_id`、`file_id`、`file_hash?` | 用同一私聊文件的标识和可选哈希获取下载地址 |
| `get_group_album_list` | `group_id` | 相册简表，含 `id`、名称、照片数和封面 |
| `get_qun_album_list` | `group_id`、`attach_info?` | 分页列出相册。若 `has_more` 为真，用返回的 `attach_info` 续页 |
| `get_group_album_media_list` | `group_id`、`album_id`、`attach_info?` | 读取 `mediaList`，续页时将 `nextAttachInfo` 原样传给 `attach_info` |

两个文件地址工具只返回上游链接。基础工具不下载文件。扩展工具可读取[受限的缓存媒体或流式上传](snowluma-actions.md#文件与流式传输)，不接受自选 URL、路径或 HTTP 请求头来获取附件。链接可能附带临时访问权限，请勿写入公开日志或转发给无权访问的人。

### QQ 空间

| 动作 | 参数 | 用途 |
| --- | --- | --- |
| `get_qzone_profile` | `target_uin?` | 空间名称和说明 |
| `get_qzone_msg_list` | `target_uin?`、`pos?`、`num?` | 分页查说说，取 `msglist` 中的 `tid` |
| `get_qzone_msg_detail` | `tid`、`target_uin?`、`pos?`、`num?` | 正文与一页顶层评论。内联回复可能不全，`comment_num` 为总数 |
| `get_qzone_feed_detail` | `tid` | 传 24 位十六进制说说 ID，读取完整 `feed` 及原始扩展字段 |
| `get_qzone_feeds` | `count?`、`page_num?`、`cursor?` | 好友动态。请求 1–50 条，页码 1–10。跳页会遍历之前的页，优先使用游标，不能和页码同时传 |
| `get_qzone_home_feeds` | `target_uin?`、`cursor?` | 指定空间主页的完整动态 |
| `get_qzone_public_capabilities` | 无 | 当前账号的公共空间入口能力 |
| `get_qzone_public_feeds` | `cursor?` | 公共空间推荐动态 |

`target_uin` 为空间主人的 QQ 号，省略时用当前账号。`pos` 从 0 开始，`num` 为 1–100。游标分页首轮省略 `cursor`，之后只在同一账号、同一列表和同一目标下原样使用 `next_cursor`。依据 `has_more` 决定是否继续，空页也可能有下一页。缺失或重复的游标应停止翻页。好友动态的 `content_complete: false` 表示节选，缺失或 `null` 的统计值表示未知。

## 按动作授权和按会话收窄

在 `snowluma.writes` 中逐项列出动作名，默认空数组。任何写权限都要求明确的 `selfId`。例如，下面的配置片段只允许给一个群发送普通消息、把该群的消息标记为已读。它不会开启私聊、拍一拍、收藏表情或合并转发。

```json
{
  "selfId": 10001,
  "writes": ["send_group_msg", "mark_group_msg_as_read"],
  "writeTargets": { "groups": [20001], "users": [] }
}
```

- 省略 `writeTargets` 时，已授权动作没有额外的会话限制。配置后，群聊按 `groups`、私聊按 `users` 核对。任一列表为空或省略，表示该类会话全不允许。群内拍一拍按群号授权，`user_id` 指群里的成员。
- 写入前，同一连接会重新查询 `get_login_info` 和 `get_status`。启用目标限制后，涉及 `message_id`、`reply_to` 或首段 `reply` 的操作还会用 `get_msg` 核实所属会话。即使两个目标都已授权，也不能跨会话引用。无法核实就不提交。核验和写入是独立请求，请勿在使用中切换登录账号。
- 配置改变后按[部署手册](deployment.md)重启相应进程，重新查看 `tools/list`。以下动作每次只作用于一个会话或一条消息。

| 独立写权限 | 必填参数及作用 | 可选参数 |
| --- | --- | --- |
| `send_group_msg` | `group_id`、`message`，发一条群消息 | `idempotency_key` |
| `send_private_msg` | `user_id`、`message`，发一条私聊消息 | `idempotency_key` |
| `set_msg_emoji_like` | `message_id`、`emoji_id`、`set`。传 `true` 添加表态，`false` 取消 | `idempotency_key` |
| `delete_msg` | `message_id`，尝试撤回，受 QQ 权限和时限约束 | `idempotency_key` |
| `friend_poke` | `user_id`，在私聊中拍一拍好友 | `idempotency_key` |
| `group_poke` | `group_id`、`user_id`，在群中拍一拍一位成员 | `idempotency_key` |
| `mark_private_msg_as_read` | `user_id`、`message_id`，以指定消息为锚点标记私聊已读 | `idempotency_key` |
| `mark_group_msg_as_read` | `group_id`、`message_id`，以指定消息为锚点标记群聊已读 | `idempotency_key` |
| `send_private_forward_msg` | `user_id`、`messages`，在私聊中发一条合并转发 | `idempotency_key` |
| `send_group_forward_msg` | `group_id`、`messages`，在群中发一条合并转发 | `idempotency_key` |
| `send_custom_face` | `emoji_id`，另传 `group_id`、`user_id` 中恰好一个。此权限覆盖群聊和私聊的收藏表情 | `reply_to`、`idempotency_key` |

### 普通消息与收藏表情

`message` 可以是非空白字符串，imdot 固定以 `auto_escape: true` 发送。要使用结构化内容，可传 1–64 个消息段，文字合计最多 12000 个 UTF-16 码元。普通消息和转发正文都须为有效 Unicode 文本，不能含 NUL 字符。

- `text` 包含字面文字。`face` 使用系统表情 ID，允许可选的 `large` 和动画结果 `resultId`。后者是数字字符串，不能和 `large: false` 一起传。具体支持的动画结果取决于表情。
- `reply` 最多一个，必须在首段，并附上正文。群聊还可传最多 3 个 `at` 段，每段限一位具体成员。数字形式的 `reply.data.id`、`at.data.qq` 和 `face.data.id` 会按 SDK 转为字符串。
- 收藏表情走独立的 `send_custom_face` 工具。只传已有资源 ID 或 32 位 MD5，标识限 1–128 个英文字母、数字、下划线或连字符。可用同一会话的 `reply_to` 引用消息。添加或上传表情需要另外授权。

```json
{
  "name": "snowluma_send_group_msg",
  "arguments": {
    "group_id": 20001,
    "message": [
      { "type": "reply", "data": { "id": "-42" } },
      { "type": "at", "data": { "qq": "30001" } },
      { "type": "text", "data": { "text": " 收到了" } },
      { "type": "face", "data": { "id": "14" } }
    ],
    "idempotency_key": "demo-reply-001"
  }
}
```

### 合并转发

适合把自己整理的多段内容合成一条消息。使用 `messages` 数组，每项为 `node`，仅填写 `data.content`。imdot 把作者固定为当前账号，节点 `user_id` 取 `selfId`，显示名 `nickname` 取该 QQ 号的十进制字符串。无法指定其他作者、伪造引用预览或直接搬运未经检查的原始消息对象。

```json
{
  "name": "snowluma_send_private_forward_msg",
  "arguments": {
    "user_id": 30001,
    "messages": [
      { "type": "node", "data": { "content": "周末计划" } },
      {
        "type": "node",
        "data": {
          "content": [
            { "type": "text", "data": { "text": "上午去公园，下午看展。" } },
            { "type": "face", "data": { "id": "14" } }
          ]
        }
      }
    ],
    "idempotency_key": "demo-plan-001"
  }
}
```

每次 1–20 个节点。每个节点可用字面字符串，imdot 会将其包装成 `text` 段，或使用 1–16 个 `text`、`face` 段。所有节点合计最多 64 段、12000 个 UTF-16 码元。拒绝嵌套转发、媒体、卡片、`at`、`reply` 和自定义预览。成功回执含 `message_id`、`res_id` 和 `forward_id`，可用资源 ID 查询转发内容。

## 限频、防重与失败处理

- 同一 daemon 的普通消息、直接发送文件、转发、公告、签到、点赞和其他 `send_*` 写入（拍一拍除外）合计每 60 秒最多尝试 20 次。好友和群拍一拍合计每 60 秒最多 6 次，同一会话 10 秒内最多 1 次。各前端共享限额，计入通过参数校验、准备提交的请求。超过限制时直接拒绝，不排队补发。这些限制由 imdot 实施，上游可能还有自己的限制。
- 表中支持防重的动作可传 1–100 位的 `idempotency_key`，字符限英文字母、数字、冒号、下划线和连字符。同一意图沿用同一个键。daemon 在 15 分钟内复用进行中的请求、精简回执或失败结果。同键不同动作、目标或内容会被拒绝。键不传给上游，内存最多保留 2048 条记录，重启后不恢复回执，但私有防重标记仍会阻止有效期内的同键重发。未传键时，每次调用都是独立请求。
- 普通消息和收藏表情成功时返回 `message_id`。拍一拍和标记已读成功时 `data` 为 `null`。标记已读可能改变会话未读计数。超时、断线、回执不完整都可能意味着写入结果未知，先用历史或原生客户端核对，不要换键盲重发。imdot 不自动重试写入。
- 工具未启用时会收到协议错误，参数、目标检查或上游调用失败时查看 `isError`。不提供任意动作透传、平台凭据查询或全体提醒。群管理和全会话已读需要单独启用扩展工具。收到的其他原生段仍可通过 `get_msg` 读取。

## 契约与验证范围

动作和参数按 [SnowLuma SDK 2.4.2 发布记录](https://registry.npmjs.org/@snowluma%2fsdk/2.4.2) 对应的 [npm 发布包](https://registry.npmjs.org/@snowluma/sdk/-/sdk-2.4.2.tgz) 核对。可在包中查阅 `dist/types/actions.d.ts`、`params.d.ts`、`messages.d.ts`、`results.d.ts`、`dist/messages/segments.js`、`dist/client/api-client.js`、`README.md` 和 `MESSAGING.md`。imdot 直接使用 WebSocket，未引入 SDK 运行时。

这里采用 SDK 支持的受限参数子集。分页和消息上限、必须指定已读会话、转发节点作者、限频和防重均为 imdot 的本地约束。不同 SnowLuma 实例的扩展动作支持程度可能不同。下列测试使用本机合成数据和模拟服务，不会访问真实 QQ 账号。

```bash
pnpm exec tsc -p tsconfig.json
node --test --test-timeout=45000 test/native*.test.mjs test/snowluma-*.test.mjs
```
