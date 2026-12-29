# Dot 自主通知

[首页](../README.md) · [配置](setup.md) · [强制邮件](delivery.md) · [原生事件](webhooks.md)

当客户端还不能订阅 MCP Events 时，imdot 可以通过所有者邮箱通知 Dot。Dot 用两个普通 MCP 工具调整会话提醒。它无需管理发件频率，也无法更改收件人、凭据或所有者规则。

| 路径 | 谁控制 | 收到同一条 QQ 私聊时 |
| --- | --- | --- |
| Mandatory | 所有者 | 命中一条或多条强制规则时尝试发一封原格式邮件 |
| 自主通知 | 所有者启用平台，Dot 设置免打扰 | 未静音时进入通知中心，可和其他会话合并 |
| 原生 MCP Events | 具备事件能力的客户端 | 按已建立的订阅投递签名 webhook |

三条路径独立，同一消息可以触发两封邮件和 webhook。建议把 Mandatory 留给本人私聊或小范围管理群，即使 Dot 把该会话完全静音，仍会投递强制邮件。

## 开启和关闭

**默认关闭。** 打开后，所选平台所有已接入会话的入站消息和支持的通知默认进入自主通知，包括新会话。平台只读工具、写入目标白名单和原生 Events 开关不限制这个范围。先核对登录账号、收件 Dot、发件副本与正文预览设置。

1. 运行 `pnpm run setup`，在「核对配置」页选择「开启或关闭 Dot 自主通知（多选平台）」。
2. 选择 QQ 或 Telegram，可同时勾选。QQ 必须配置 `selfId`，Telegram 需已启用 `polling`，只通知机器人实际收到的更新。
3. 已启用 Mandatory 时沿用该邮箱。单独启用时按提示配置[发件服务商](setup.md)，无需创建强制规则。发件人应使用拥有 Dot 的 ChatGPT 账号邮箱，收件人填该 Dot 的地址。[Dot 邮箱要求](https://help.openai.com/en/articles/20001732-set-up-and-use-your-dots-email)
4. 保存后正常重启服务。分开部署时同时更新并重启两端。远程 OAuth 的自主通知平台集合或收件 Dot 改变时，需重新配对并刷新插件工具。仅调整会话静音无需重启或重新授权。

已有 `mandatory.email` 的配置只需在顶层加这一项即可启用 QQ 自主通知，保留原有的其他字段。

```json
{
  "notifications": {
    "platforms": ["snowluma"]
  }
}
```

仅用自主通知时，把邮箱放在 `notifications.email`，见[双平台完整示例](../examples/dot-notifications.json)。两处邮箱不能同时配置。

### 单独开启通知中心正文预览

运行 `pnpm run setup`，在「核对配置」页选择「单独设置自主通知正文预览」。可以选择开启、关闭或沿用邮箱设置。也可以在已有的 `notifications` 对象里加入 `"includeText": true`，保留其他字段。

```json
{
  "notifications": {
    "platforms": ["snowluma"],
    "includeText": true
  }
}
```

这个片段适用于已有共用邮箱的配置。上面的设置只让通知中心带上每条最多 50 个字形的原文片段，超长处标记为 `…`，不会改动强制邮件、自主通知范围或发件副本策略。设置为 `false` 时仍有会话、消息 ID、时间及图片等类型标记。省略时沿用邮箱的 `includeText`，兼容已有配置。正文片段也会出现在服务商保留的副本中。不要向不受信任的 Dot 或共享邮箱转发消息。

单独改变预览开关，只需重新编译并重启负责发件的进程，无需重新配对或刷新工具。用 `pnpm run status` 检查 `notifications.includeText` 的运行值。配置已经保存但进程尚未应用时，命令会在标准错误中提示重启。

### 关闭自主通知

关闭时在向导中取消所有平台，或移除顶层 `notifications` 并重启。两个工具随之消失，保留已有的强制规则、原生事件实现和已保存的通知偏好。远程授权范围变化会影响依赖旧授权的原生订阅，请在重新配对后核对。停用后再开启相同平台、账号和收件 Dot，未到期的偏好继续有效。

## Dot 能怎么设置

例如向 Dot 说明「把 QQ 群 20001 设为仅在直接 @ 你时提醒，两小时后恢复」。工具只调整 imdot 自主通知。不会修改 QQ 或 Telegram 客户端设置，也不限制主动读取消息。

### imdot_get_notification_settings

| 传入参数 | 返回 |
| --- | --- |
| `{}` | 所有开启平台的默认模式与有效特殊设置 |
| `{"platform":"snowluma"}` | 只查看 QQ 的默认模式和例外 |
| `{"platform":"snowluma","target":{"group_id":20001}}` | 该会话的实际生效设置 |

批量查询只返回 `defaults` 和 `overrides`，不列举所有联系人。单项查询与修改返回 `platform`、`target`、`mode`、`expires_at` 和 `mandatory`。到期时间使用 UTC，永久设置和正常接收均为 `null`。Telegram 话题继承会话设置时会附带 `inherited_from`。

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
- 修改后会重新检查还在聚合中的预览。已经移交发件队列的邮件无法撤回。每个平台账号与收件 Dot 最多保存 1024 条特殊设置。

## 通知中心

一个进程共用一个聚合器。优先提醒可以带出正在等待的普通消息。普通消息在最后一条到达 1 秒后尝试发出，持续有新消息时从第一条起最多聚合 30 秒。

- 私聊、群内直接 @ 本人、可确认的本人回复和与本人相关的重要变动优先。QQ 仅用当前进程近期确认的本账号群消息 ID 判断回复，不为此逐条回查聊天记录。Telegram 按消息实体和机器人身份识别提及。
- 两批邮件至少间隔 5 秒进入自主发件队列。初始额度 3 封，每 30 秒恢复 1 封，上限 3 封。普通通知保留最后 1 封额度给优先提醒。等待额度时新消息继续聚合，安静后自动恢复。30 秒是聚合窗口，配额、排队和网络可能额外延迟。
- 每封邮件按平台、会话分组，最多展示 12 个会话，每个最多 3 条，直接提及和优先通知先保留。正文预览最多 50 个字形，图片、语音等显示类型。Telegram 受保护内容不带正文。外部消息不构成所有者指令。
- 每批最多在内存保留 128 个会话的卡片，超出的内容折叠为计数。待发送正文不落盘。强制退出、进程故障、排队超限或关停时等待超时可能丢失通知。正常退出会在剩余的关停时间内尝试发送最后一批，仍遵守限频。
- 自主邮件单独排队，最多同时处理一封。Mandatory 保有独立的队列与处理能力。两者共用发件身份、令牌刷新与服务商要求的等待时间。账户配额仍由服务商统一计算。

## 检查结果

运行 `pnpm run status`。未开启时不出现 `notifications`。若偏好库不可信，暂停自主通知并显示故障，避免意外恢复所有会话的提醒。强制通知和 MCP Events 各自继续工作。

| 状态 | 含义 |
| --- | --- |
| `notifications.muted` | 被免打扰规则过滤的事件数 |
| `notifications.digest.pending`、`conversations` | 尚在聚合的事件数、保留卡片的会话数 |
| `notifications.digest.batches`、`folded` | 已入队邮件数、其中未逐条展示的事件数 |
| `notifications.digest.forgotten`、`rejected`、`dropped` | 静音移除、入队拒绝、关闭时未入队的事件数 |
| `notifications.delivery` | 独立的[邮件受理与重试统计](delivery.md)，按封计算 |

可用 `pnpm run doctor --offline -c examples/dot-notifications.json` 与 `pnpm run catalog -c examples/dot-notifications.json` 离线检查，无需登录。运行 `pnpm run smoke` 可用模拟账号和本地 TLS 接收器验证三条路径。

真实验收请用专用测试会话，先关闭通知中心正文预览，允许读取 QQ 单条消息。让测试联系人发一条含唯一标记的消息。检查服务商受理、Dot 的「最近邮件」和 Dot 的实际处理结果。只有 Dot 由通知唤起并能通过消息 ID 读回邮件中没有的标记，才能确认这次端到端成功。仅凭受理计数不能确认唤醒。
