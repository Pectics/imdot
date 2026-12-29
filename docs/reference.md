# SnowLuma 工具与事件

[首页](../README.md) · [配置](setup.md) · [验证](verification.md) · [部署](deployment.md)

## 原生工具目录

以实际 `tools/list` 返回的 JSON Schema 为准。下表列出动作名，调用时统一加 `snowluma_` 前缀。比如动作 `_get_group_notice` 对应工具 `snowluma__get_group_notice`，两个下划线都保留。表中的 `?` 表示可省略。所有查询都通过 SnowLuma 发送，不从 imdot 缓存补全。上游版本、登录状态、目标权限、在线历史窗口会影响结果。

| 只读动作 | 参数及用途 |
| --- | --- |
| `get_login_info`、`get_status`、`get_version_info` | 无参数。登录身份、会话状态、版本 |
| `get_recent_contact` | 无参数。最近联系人 |
| `get_friend_list` | `with_profile?`，可额外请求公开资料 |
| `get_stranger_info` | `user_id`，核对指定 QQ 身份 |
| `get_group_list` | `no_cache?` |
| `get_group_info`、`get_group_member_list` | `group_id`、`no_cache?` |
| `get_group_member_info` | `group_id`、`user_id`、`no_cache?` |
| `get_msg`、`get_msg_emoji_likes` | `message_id`，分别取回消息原文和表态 |
| `get_forward_msg` | `id`，合并转发资源 ID |
| `get_group_msg_history`、`get_friend_msg_history` | `group_id` 或 `user_id`，另可传 `message_id?`、`count?`、`reverse_order?` |
| `get_essence_msg_list`、`get_group_todo_list`、`_get_group_notice` | `group_id`，分别查询精华、待办和公告 |
| `get_group_root_files` | `group_id` |
| `get_group_files_by_folder` | `group_id`、`folder_id` |
| `get_group_file_url` | `group_id`、`file_id`、`busid?`，只返回上游链接 |
| `get_qzone_profile` | `target_uin?`，省略时为当前账号 |
| `get_qzone_msg_detail` | `tid`、`target_uin?`、`pos?`、`num?`，读取空间说说评论 |

消息 ID 为**有符号、非零 32 位整数**。历史查询使用消息 ID 作为锚点，保留负号。`count` 默认为 20，imdot 接受 1–100。有锚点时 `reverse_order: true` 含锚点向旧查询，`false` 向新查询。私聊和群聊的可见范围由上游决定。QQ 号和群号用正整数。示例使用合成 ID。

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "snowluma_get_group_msg_history",
    "arguments": { "group_id": 20001, "message_id": -42, "count": 10, "reverse_order": true }
  }
}
```

成功响应将原生 `status`、`retcode`、`data` 放在 `structuredContent`，同时提供 JSON 文本。消息、成员、附件等数据保留上游给出的扩展字段。未启用的工具返回协议错误。参数不合法、权限不足、上游拒绝、超时等会产生带 `isError` 的结果。远端错误原文可能携带凭据或聊天内容，因此只传回本地错误类别和可用的返回码。收到 QQ 内容时始终按不可信数据处理。

### 需要所有者显式启用的写操作

| 动作 | 参数 |
| --- | --- |
| `send_private_msg` | `user_id`、`message`、`idempotency_key?` |
| `send_group_msg` | `group_id`、`message`、`idempotency_key?` |
| `set_msg_emoji_like` | `message_id`、`emoji_id`（数字字符串）、`set`（布尔值） |
| `delete_msg` | `message_id`，按上游权限和时限尝试撤回 |

`message` 可以是文本，也可以是原生段数组。字符串通过 `auto_escape: true` 作为字面文本发送。数组支持 `text`、`face`、置于首段的 `reply`，群聊还可 `at` 指定 QQ 号。下面只展示参数形状，不执行发送。

```json
{
  "group_id": 20001,
  "message": [
    { "type": "reply", "data": { "id": "-42" } },
    { "type": "at", "data": { "qq": "30001" } },
    { "type": "text", "data": { "text": "示例文字" } }
  ],
  "idempotency_key": "sample-intent-001"
}
```

写入前会对同一连接再调用 `get_login_info` 和 `get_status`。账号与 `selfId` 不同、会话离线或核验失败时，imdot 不会提交写操作。核验与写入是分开的上游请求，使用期间不要切换已登录账号。

同一个发送意图可传稳定的 `idempotency_key`。常驻进程在 15 分钟内复用相同请求的回执或失败结果，同键不同参数会被拒绝。防重信息只在内存中，跨 daemon 重启不生效。没有提供防重键的两次调用是两个独立请求。断线、超时和回执异常时先用原生接口核实，imdot 不重放写操作。

为限制可调用范围，当前不提供任意动作透传、读取平台凭据、本地文件上传、任意 URL 附件、群管理或 @全体成员。收到的其他原生消息段仍可通过 `get_msg` 原样读取。

## MCP Events

使用基于 `initialize` 的 [ChatGPT MCP Events 协议](https://developers.openai.com/plugins/build/mcp-events)。在已配置并启用事件的账号上，初始化结果包含 `capabilities.events`。事件与工具走同一认证端点，`events/list` 返回两个事件的定义、筛选和载荷 Schema。没有订阅管理伪工具、轮询收件箱或本地历史回放。

| 事件名 | 可选订阅参数 |
| --- | --- |
| `snowluma.group_message` | `group_id`、`user_id`、`at_self`、`contains` |
| `snowluma.private_message` | `user_id`、`auto_reply`、`contains` |

过滤器按「且」匹配，省略字段会扩大范围。建议明确指定群或发送者。两类事件都排除本人发出的消息和 `message_sent`。`data` 包含 `self_id`、`user_id`、`message_id`、可选的 `message_seq`、`text` 预览和 `truncated`，群消息还含 `group_id` 和 `at_self`，私聊含 `auto_reply`。`contains` 检查完整文本段，事件预览限制在 2048 个 UTF-16 码元，原文按需调用 `snowluma_get_msg`。没有文本段时预览可为空。

### 订阅生命周期

1. 客户端调用 `events/subscribe`，传 `name`、`arguments` 和 `delivery`。`delivery` 含 `mode: "webhook"`、`url` 和 `secret`。密钥格式为 `whsec_` 加 24–64 字节的标准 Base64。回调 URL 和密钥由客户端生成，不要手工粘到日志或聊天里。
2. 常驻进程核对已登录账号、事件和过滤器，对 URL 做 HTTPS、主机及公网地址检查。通过签名的一次性挑战验证回调。成功验证按账号和 URL 缓存 5 分钟，失败返回 `-32015` 和 `data.reason`。每次建立 HTTPS 连接都会重新解析地址，遇到私有或保留地址、重定向即拒绝。
3. 登录账号、回调地址、事件名和按键名排序的参数决定唯一订阅 ID。重复订阅将刷新原订阅。省略 `ttlMs` 或请求 `null` 时授予 24 小时，最长 7 天，实际截止时间见 `refreshBefore`。替换密钥后 5 分钟内使用新旧密钥双签名。每个账号最多 128 条订阅。
4. 匹配的每个事件独立 POST，带 `webhook-id`、`webhook-timestamp`、`webhook-signature` 和 `X-MCP-Subscription-Id`。采用 Standard Webhooks HMAC-SHA256，签名覆盖原始请求体。`eventId` 在重试间不变，每次重新签名。单次限 10 秒，最多尝试三次，间隔 1、2 秒。408、429、5xx 和暂时性网络失败可重试。410 停用失效订阅，413 不重试。最多 8 个并发、1024 个等待项，溢出计入失败。待投递内容只在内存。
5. 调整条件时客户端可以用新条件订阅并用旧条件取消。`events/unsubscribe` 提交原始 `name`、`arguments` 和 `delivery`（仅 `mode`、`url`）。重复取消返回空结果，已取消或到期的订阅停止后续投递和重试。已发出到网络的请求无法撤回。
6. 所有者邮件规则始终只由本地配置决定。Agent 的订阅不会更改它们。两者同时命中时会有两份投递。

**没有历史回放。** `cursor` 返回 `null`，带有旧游标的请求会收到 `truncated: true`。常驻进程离线期间或内存任务被中断时可能错过消息。恢复后按业务需要通过上游工具实时查询。

## 实现依据

实现按 [SnowLuma SDK 2.4.2](https://registry.npmjs.org/@snowluma%2fsdk/2.4.2) 发布包的 `dist/types/actions.d.ts`、`params.d.ts`、`events.d.ts`、`results.d.ts` 和 `MESSAGING.md` 核对。SnowLuma 特有的历史锚点、群待办、QQ 空间等能力没有被改造成抽象的跨平台接口。首版评估了 [NapCatQQ](https://github.com/NapNeko/NapCatQQ)，当前主分支缺少可核对的完整实现，因此选择有可查动作定义和已授权可用实例的 SnowLuma。SDK 本身已停止支持，运行时使用独立的 WebSocket 客户端。请按实际服务版本确认扩展动作。
