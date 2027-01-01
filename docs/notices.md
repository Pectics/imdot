# SnowLuma 原生通知

[首页](../README.md) · [工具与事件](reference.md) · [配置指南](setup.md) · [本机验证](verification.md)

已有的 `snowluma.group_message`、`snowluma.private_message` 只匹配消息，订阅 ID、续期、取消和正文筛选方式保持不变。[通知中心](notifications.md)按会话处理撤回、成员变动和戳一戳。需要针对特定条件处理时，可单独订阅下表中的事件，或将规则写入 `mandatory.rules`。两条路径独立运行。

## 只在群里有人戳我时通知

给 MCP 客户端的 `events/subscribe` 指定以下事件和参数。由客户端另行提供 [webhook 投递参数](reference.md#订阅生命周期)，取消时复用同一事件名、筛选条件和回调地址。

```json
{
  "name": "snowluma.poke",
  "arguments": { "group_id": 20001, "target_self": true }
}
```

如果希望 Dot 没有订阅时也能收到邮件，在已配置邮箱的 `mandatory.rules` 数组中加入第一条规则。第二条规则演示如何同时关注指定群的撤回。

```json
[
  { "notice_type": "notify", "sub_type": "poke", "group_id": 20001, "target_self": true },
  { "notice_type": "group_recall", "group_id": 20001 }
]
```

同一条规则内的条件必须全部满足。多条邮件规则命中同一次通知，只尝试投递一封邮件。即使关闭 `snowluma.events`，已配置的邮件规则仍可使用。两种方式均需将 `snowluma.selfId` 设为登录账号。

## 事件和筛选条件

表中筛选条件均可省略。MCP 将其放入 `arguments`，事件名决定类型。邮件规则在同一对象中写入原生 `notice_type` 和条件。戳一戳还需固定写入 `sub_type: "poke"`。QQ 号和群号使用正整数，消息 ID 使用非零的有符号 32 位整数，负号必须保留。

| MCP 事件名 | 邮件规则的 `notice_type` | 可选筛选条件 |
| --- | --- | --- |
| `snowluma.group_recall` | `group_recall` | `group_id`、`user_id`（原作者）、`operator_id`（撤回者）、`message_id` |
| `snowluma.friend_recall` | `friend_recall` | `user_id`（会话对方）、`message_id`，仅限已确认收到的私聊消息 |
| `snowluma.group_increase` | `group_increase` | `group_id`、`user_id`、`operator_id`、`sub_type`（`approve`、`invite`）、`invitor_id`、`invitor_status`（`known`、`unknown`） |
| `snowluma.group_decrease` | `group_decrease` | `group_id`、`user_id`、`operator_id`、`sub_type`（`leave`、`kick`、`kick_me`、`disband`） |
| `snowluma.group_ban` | `group_ban` | `group_id`、`user_id`、`operator_id`、`sub_type`（`ban`、`lift_ban`）、`duration`（禁言秒数，解除时为 0） |
| `snowluma.poke` | `notify`，必填 `sub_type: "poke"` | `scope`（`private`、`group`）、`group_id`、`user_id`、`target_id`、`target_self`（布尔值） |
| `snowluma.essence` | `essence` | `group_id`、`user_id`（原作者）、`operator_id`、`message_id`、`message_seq`、`sub_type`（`add`、`delete`） |
| `snowluma.group_msg_emoji_like` | `group_msg_emoji_like` | `group_id`、`user_id`、`operator_id`（两者均为表态者）、`message_id`、`message_seq`、`sub_type`（`add`、`remove`） |

### 如何判断发起者

- 群撤回、禁言、精华等操作通过 `operator_id` 判断发起者。本人执行的操作会被忽略。管理员撤回本人的群消息、将本人禁言或移出群（`kick_me`）仍可通知。
- 入群时 `user_id` 是新成员，`operator_id` 是操作者，`invitor_id` 是独立的邀请人。邀请人字段可缺省，值为 0 表示未知。不会用操作者推测邀请人。本人入群、本人邀请或本人审批均跳过。
- 群内戳一戳的 `user_id` 是发起者。私聊的 `user_id` 是会话对方，必须再核对 `sender_id`。私聊缺少发起者或由本人发起时忽略。只关注本人被戳时设置 `target_self: true`。
- 私聊撤回包只提供对方账号和消息 ID，无法单靠该包分辨哪一方撤回。imdot 用登录账号、对方账号和消息 ID 关联最近 10 分钟内实际收到的私聊，内存最多保留 2048 个标识。命中一次即移除，不存正文，不写磁盘。重启、断线期间漏收原消息、超时或容量淘汰都可能导致撤回通知缺失。

## 回调与隐私

回调沿用原有事件信封，`timestamp` 来自上游的 Unix 秒数。下例是群消息撤回后的 `data`，所有号码均为合成值。

```json
{
  "notice_type": "group_recall",
  "self_id": 10001,
  "group_id": 20001,
  "user_id": 30001,
  "operator_id": 40001,
  "message_id": -42
}
```

通知仅输出各事件白名单内的数字标识、枚举、时长和序号。戳一戳的 `scope` 和 `target_self` 是计算出的筛选条件，不写入回调。私聊戳一戳保留 `sender_id`。可选字段缺失时不会匹配指定该字段的规则。表态详情可按需调用 `snowluma_get_msg_emoji_likes`。

回调保留执行后续查询所需的完整数字 ID，请只订阅必要范围并使用可信接收端。邮件标题只说明事件，正文中的账号、群号与消息 ID 最多显示末三位，短号码全部隐藏。即使开启 `includeText`，通知邮件也不附原消息、昵称、戳一戳文案或图片地址。不转发请求事件、请求 `flag`、凭据、未识别的通知及原始数据包。

## 契约依据

按 [SnowLuma SDK 2.4.2 发布包](https://registry.npmjs.org/@snowluma%2fsdk/2.4.2) 的 `dist/types/events.d.ts` 和 `results.d.ts` 核对通知信封、入群字段及邀请人状态。SDK 的通用通知接口没有逐项列出所有载荷，其余字段依据发布包 `gitHead` 对应的 [OneBot 通知转换代码](https://git.fragrance.moe/Momoko-Ayase/SnowLuma/src/commit/f2ea3354f8bbe8672cbb4ae6a2b4e1fbeff44faf/packages/onebot/src/event-converter/to-notice.ts) 和 [私聊事件解码代码](https://git.fragrance.moe/Momoko-Ayase/SnowLuma/src/commit/f2ea3354f8bbe8672cbb4ae6a2b4e1fbeff44faf/packages/protocol/src/msg-push/decoders/event-0x210.ts) 核对。测试使用本地合成事件。实际推送范围取决于上游版本、账号权限及在线状态。
