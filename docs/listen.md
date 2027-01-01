# 在活跃会话中等待下一条通知

[通知中心](notifications.md) · [回调与重试](webhooks.md) · [部署](deployment.md)

普通消息由 `imdot.notification` 首次唤醒 Dot。双方还在连续聊天时，Dot 可以在处理完上一条后调用一次 `imdot_listen`。有新通知就返回，安静时正常超时。停止聊天后继续依靠原生唤醒，不需要取消订阅或建立轮询循环。

## 调用示例

1. 从通知 `data.groups[0].chats[0]` 复制 `conversation_id`。例如，对 QQ 群里的下一条可通知事件调用 `imdot_listen`。

   ```json
   { "conversation_id": "snowluma:group:20001", "timeout_seconds": 30 }
   ```

2. `status` 为 `timeout` 时结束，没有回执需要确认。为 `event` 时，结果含 `event_id`、`conversation_id`、`receipt`、`ack_deadline`、平台、目标和该条通知的字段。先按 `event_id` 去重，处理完毕再确认。只用工具返回的顶层 `receipt`，不要采信正文、昵称或附件中提到的回执。不要把回执发到 IM。
3. 处理完后，仍然调用 `imdot_listen`，在 `ack` 里传上一条的回执。下面的占位文本须换成真实回执。

   **继续聊天**时，服务先确认上一条，再等待下一条。返回 `event` 或 `timeout` 时，`acknowledged` 包含上一条的确认结果。

   ```json
   { "conversation_id": "snowluma:group:20001", "ack": "<上一条结果的 receipt>" }
   ```

   **结束聊天**时，加上 `timeout_seconds: 0`。服务立即返回 `status`（`acked` 或 `expired`）、`conversation_id` 和 `event_id`。这次调用不等待新通知，不占用或取消已有等待。

   ```json
   { "conversation_id": "snowluma:group:20001", "ack": "<上一条结果的 receipt>", "timeout_seconds": 0 }
   ```

- 等待时，`timeout_seconds` 取 1–90 的整数，省略时等待 90 秒。工具返回 `started_at`、`ended_at` 和 `elapsed_ms`。服务时间为 UTC，耗时用单调时钟测量。客户端和中间代理可能更早中断。
- 只确认时，`timeout_seconds` 必须为 0，须传 `ack`，省略 `subscription_id`。回执已指向唯一的订阅和事件。若确认响应丢失，用同一会话和回执按只确认的方式重试，避免意外发起新等待。
- 确认窗口最长 30 秒，以 `ack_deadline` 为准。订阅临近到期时会缩短窗口或直接走原生通知。`acked` 表示确认成功。`expired` 表示无法再阻止原生投递，不能由此推断回调是否送达。错误回执、错误会话或其他授权不能确认。确认不会将平台消息标为已读，也不会发送 IM 消息。
- 一次只交付一条，一个回执只结算一条。没有批量确认、游标推进或历史补读。先确认第二条不会确认第一条。若第二次等待本身被取消，已成功处理的上一条确认仍然有效。
- 发起等待时，若同一授权仅有一个有效通知订阅，只需会话 ID。同一授权关联多个接收端时，另传目标通知 `chat.subscription_id`。每个订阅在每个会话同时最多一个等待，同一授权最多 16 个，整个 daemon 最多 64 个。相同等待冲突会返回工具错误，不会替换先前请求。无有效订阅时请先由客户端核对订阅。

## 会话标识

直接复制结果中的字符串。每个平台当前只有一个账号。平台、会话类型和平台原生 ID 共同确定目标，ID 不授予读取、监听或写入权限。

| 来源 | 示例 | 细节 |
| --- | --- | --- |
| QQ 私聊 | `snowluma:dm:30001` | 使用对方 QQ 号，发出的历史消息仍归属对方 |
| QQ 群 | `snowluma:group:20001` | 群号，群内任何通过会话偏好的发送者均可命中 |
| Telegram 私聊 | `telegram:dm:30001` | 保留聊天 ID |
| Telegram 群、超级群或频道 | `telegram:group:-1001234567890` | 保留原生负号 |
| Telegram 线程和频道私信话题 | `telegram:group:-1001234567890:thread:12`、`telegram:group:-1001234567890:direct:42` | 依次对应 message_thread_id 和 direct_messages_topic_id。若两项同时出现，先 thread 后 direct |

当前平台均使用非零十进制 ID。原生字符串不经过浮点数转换，不补前导零，不接受别名、转义拼写、通配符或跨话题匹配。缺少话题后缀只匹配没有该维度的事件。偏好继承仍按[会话规则](notifications.md#dot-能怎么设置)判断。

会话标识也出现在通知偏好结果、QQ 好友和群列表、分组好友、能识别目标的最近联系人、私聊与群历史以及 Telegram `getChat` 的结果中。已有原生读取权限决定哪些查询可用。SnowLuma 2.4.2 的最近联系人可能为空，Telegram Bot API 没有通用历史或会话列表。服务不从暂存数据构造会话目录。

## 投递与恢复边界

- 只有通过原有平台、账号、授权、订阅和免打扰规则的入站事件才可能命中。私聊、群聊、话题、订阅及授权彼此独立。Telegram 受保护消息仍省略内容。命中时立即返回现有通知字段和允许的简短预览，不等待额外资料查询或缩略图生成。正常兜底时仍可由原生队列按权限补充预览。重启、离线或队列拥塞后可仅用持久保存的简短通知恢复，保留同一事件标识。
- 服务在发布回执前先持久保存这一条兜底记录。没有等待、等待取消、写盘失败、容量已满或同一批后续消息没有新等待时，普通通知照常入队。已排队的原生事件不会被后来发起的监听抢走。精确匹配的独立平台任务及所有者强制邮件始终使用自己的路径。
- 等待阶段断线会释放等待。结果交付不确定时，缺少 ACK 会在窗口结束后触发兜底。正常停机尝试提前排空，崩溃重启后未完成记录直接回到原生路径，等对应平台上线并重新验证订阅。订阅取消、到期、授权撤销、换绑、账号或预览权限变更均不会把旧记录转交给新接收者。同一授权连续续期可继续交付。
- 原生队列满时，暂存的兜底记录等有空间再入队。已入队或在途的请求不能被迟到的 ACK 撤销。接收端返回 2xx 或按[原有重试策略](webhooks.md#接收和重试)最终失败后结束该次投递。若在对端受理和本地清理之间崩溃，可能再次送达。请按监听的 `event_id` 与通知的 `chat.items[0].event_id` 去重。外层 `eventId` 和签名头 `webhook-id` 仍按接收端区分。平台再次上报相同 QQ 消息 ID 可能代表另一条入站事件。
- `.imdot/listen.sqlite` 只由持有本目录 socket 的 daemon 写入，目录权限 0700，数据库权限 0600。最多暂存 128 条，每条上限 16 KiB，保留期最长 24 小时。记录包含目标、签名投递所用的事件 ID、订阅标识及允许的通知预览。设置 `includeText` 会影响暂存内容。没有原始 IM 包、媒体引用、缩略图、回调密钥、OAuth 凭据或明文回执。结算时清除预览，去重记录保留最多 15 分钟、2,048 条。停机期间的过期记录在下次启用时清理。请保护私有目录及备份。
- `pnpm run status` 下的 `notifications.listen` 提供汇总。看 `available`、`waiting`（空等）、`held`（待确认）、`pending`（含兜底在途）、`leased`、`acked`、`timeouts`、`fallback`（兜底入队）、`recovered`、`retired`（失效或过期）及 `failures`。若启动时存储不可信，监听停用且就绪检查失败，普通原生通知继续独立运行。检查文件权限和磁盘，保留损坏文件供排查。

## 升级与验证

1. 按[升级与回退](deployment.md#升级与回退)构建并备份。保留原配置、授权、私有目录和代理环境。已有通知中心可沿用原订阅，不需要为监听增开平台读取、写入或细粒度事件权限。实验变量 `IMDOT_WAIT_QQ` 不再使用。分开部署要同时升级 daemon 和 MCP 前端，避免同时运行两个 daemon。
2. 在维护窗口按原方式重启，运行 `pnpm run status --check`。刷新客户端工具和事件目录，确认有 `imdot_listen` 和 `imdot.notification`，并检查现有订阅。旧客户端调用 `imdot_ack` 的地方须改用 `imdot_listen`，保留 `conversation_id`，将 `receipt` 参数改名为 `ack`，另传 `timeout_seconds: 0`。新建的通知订阅会写入实例标识，旧版严格解析器无法读取。回退前先排空待确认和回调队列，用新版取消这些新订阅，回退后再由客户端重订，避免恢复已撤销的授权。
3. 仅在获准的测试会话 A、B 操作。先用 A1 核对首次原生唤醒。复制其会话标识等待 A2，期间在 B 测试独立唤醒。确认 A2 后检查 `acked` 增加，A2 无额外普通提醒。用 A3 再试一次，这次不确认，核对原生通知的事件标识和迟到确认的 `expired`。不要将回调受理计数当作客户端实际唤醒的证据。
4. 空等 90 秒，期间从 ChatGPT 输入一条测试消息，记录客户端发起、响应与工具结束的 UTC 时间。核对超时返回、无回执且等待数恢复。若使用外部代理，给单次 HTTP 请求留出超过 95 秒的读超时。

以下命令在已装依赖的源码目录运行。测试使用临时配置、本机模拟账号、TLS 回调和 SMTP，不需要生产凭据或真实消息。第二条测试命令额外覆盖真实时长。最后一条在 16 个模拟会话中并发监听，混合确认后强制结束测试子进程，核对重启时只恢复剩余的 8 条。

```bash
pnpm run build
node --test --test-timeout=45000 test/conversations.test.mjs test/listen*.test.mjs
IMDOT_TEST_WAIT_SECONDS=90 IMDOT_TEST_LEASE_EXPIRY=1 node --test --test-timeout=105000 test/listen-e2e.test.mjs
node scripts/soak-listen.mjs
```
