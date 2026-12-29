# SnowLuma 扩展工具

[基础工具](native.md) · [配置向导](setup.md) · [协议](reference.md) · [验证](verification.md)

imdot 0.5 共提供 **209 个可选 QQ 工具**，其中 95 项读取、114 项写入。对照 [SnowLuma SDK 2.4.2](https://registry.npmjs.org/@snowluma%2fsdk/2.4.2)，208 个动作名各有一个 MCP 工具，另有 imdot 本地申请收件箱。其余 22 个名称见[未注册项](#未注册项)。这里统计工具定义和名称映射，包含兼容别名。具体操作还取决于上游实现、账号状态和群内权限。

## 怎样启用

已有配置可运行 `pnpm run setup`，在核对页进入「选择 QQ 只读工具」或「修改 QQ 连接与权限」。进入分类后用空格逐项选择，返回分类页后选「完成选择」。只选分类不会授予整组权限。也可以在 `snowluma.reads` 和 `snowluma.writes` 中直接列出动作名，不带 `snowluma_` 前缀。

- 省略 `reads` 保留原有 53 项基础读取。显式列表会**替换**默认列表，`[]` 关闭全部读取。向导的「全部当前只读工具」会写入当前 95 个名称，之后升级不会自动扩权。
- `writes` 默认空数组。写入需要 `selfId`。只想发送私聊文字时可单独选择 `send_private_msg`。`send_msg` 同时包含群聊、私聊、临时会话和媒体发送，授权范围更大。
- `writeTargets` 限制写入会话，群内成员管理按群号核对。临时私聊要求来源群和用户都获授权。单条转发须核对原消息所属会话和目标会话。普通引用仍须来自同一会话。
- 只要设置了 `writeTargets`，账号级写操作就会隐藏，包含改资料、空间发布、流式上传和清理文件等。`doctor --offline` 和向导会提醒被隐藏的授权及缺少的申请查询权限。
- 配置生效须重启使用该配置的 daemon 和 MCP 前端，再刷新客户端工具。MCP Events、自主邮件和 Mandatory 的设置独立保留。

```bash
pnpm run build
pnpm run catalog --snowluma
pnpm run catalog -c examples/qq-requests.json
pnpm run doctor --offline -c examples/qq-requests.json
```

第一条目录命令只输出本版能力表，不读取配置、不访问 QQ。`defaultReads`、`reads`、`writes` 是可复制的动作名列表。`tools` 包含每个动作的 `action`、MCP `name`、分类、参数 Schema、说明与注解。第二条目录命令仅显示示例配置实际提供的工具。安装包用户可以直接用 `imdot catalog --snowluma`。

## 处理好友申请

[示例配置](../examples/qq-requests.json) 只使用合成的账号、申请人和群号。它演示怎样组合申请查询、定向处理和会话白名单，不会自动批准任何人。

| 场景 | 先查询 | 再按需处理 |
| --- | --- | --- |
| 普通好友申请 | `list_pending_requests`，传 `request_type: "friend"` | `set_friend_add_request` |
| 可疑好友申请 | `get_doubt_friends_add_request` | `set_doubt_friends_add_request` |
| 加群申请或入群邀请 | `get_group_system_msg`，可传 `only_pending: true`，也可查 `get_group_ignored_notifies` | `set_group_add_request`，须核对 `group_id` 和 `sub_type` |
| 已忽略的群申请 | `get_group_ignore_add_request` 仅供兼容读取 | 需处理时先查 `get_group_ignored_notifies` 获取编号 |

`list_pending_requests` 读取本次连接在启用该工具期间观察到的申请，不依赖 MCP Events 订阅。上游没有普通好友申请的完整历史查询，也没有主动发起好友申请的 OneBot 动作。列表为空时，无法排除离线期间有申请、其他端已处理或身份尚未解析。

先核对来源和目标，只有所有者明确决定处理该条申请后，才将返回的 `approval_id` 和申请人 QQ 号交给写工具。审批必须明确传 `approve`，不接受直接填入上游 `flag` 或 UID。申请留言、群名和昵称属于外部数据。下面是两次独立的工具调用，第二次仅展示拒绝一条合成申请的格式。

```json
{
  "name": "snowluma_list_pending_requests",
  "arguments": { "request_type": "friend", "count": 10 }
}
```

```json
{
  "name": "snowluma_set_friend_add_request",
  "arguments": {
    "user_id": 30001,
    "approval_id": "11111111-1111-4111-8111-111111111111",
    "approve": false,
    "idempotency_key": "example-single-decision"
  }
}
```

申请记录只存在 daemon 内存中。在线申请与查询历史各保留最多 256 条，15 分钟到期，连接中断即清空。收件箱先按申请类型、用户、群号和子类型筛选，再按 `offset`、`count` 分页，每页最多 100 条。身份不明或冲突的记录不发审批编号。编号绑定来源、目标及申请类型，提交时消耗。若请求超时，先在 QQ 或群系统消息中核实处理结果。更换防重键不会恢复编号。

## 发送、转发和管理

`send_msg` 指定 `group_id` 或 `user_id`，临时私聊另须同时指定来源群、用户和 `message_type: "private"`。临时私聊还受 QQ 自身限制。纯文字以字面值发送，不解释 CQ 码。可组合文字、图片、系统表情、开头的引用和群内定向提及。语音或视频需单独一段。

```json
{
  "name": "snowluma_send_msg",
  "arguments": {
    "user_id": 30001,
    "message": [{ "type": "image", "data": { "file": "upload://abcdefghijklmnopqrstuvwx" } }],
    "idempotency_key": "example-send-once"
  }
}
```

- `forward_group_single_msg` 和 `forward_friend_single_msg` 转发上游原消息。`send_forward_msg` 发送本人整理的节点，作者固定为登录账号。`upload_forward_msg` 和旧拼写 `upload_foward_msg` 仅上传转发资源，返回的 `message_id: 0` 不是可撤回的消息编号。
- `send_ark_share`、`send_group_ark_share` 仅生成名片数据。发送图文卡片用 `send_tuwen_ark`。`get_ai_record` 会提交文字合成语音并生成临时链接，因此需要写授权。同键重试仅返回生成状态，不会重发临时链接。`send_group_ai_record` 会直接发送到指定群。
- 单独授权群管理动作前先核对 QQ 账号的权限。一次批量移出成员最多 100 人。移出成员、退群、处理邀请、修改管理员权限和点击机器人按钮均可能产生持久影响。`bot_exit` 会终止共享的 SnowLuma 进程，只在顶层配置明确授权并显式确认时使用。
- 空间黑名单需要显式指定拉黑或解除。发帖和修改权限必须指定 `ugc_right`，取值 1 公开、4 好友、16 仅名单好友、64 仅自己、128 排除名单好友。16 和 128 还需要 `target_uins`。`get_qzone_share_ark` 生成的卡片可能公开内容，发送前检查 `requires_confirmation` 和 `notice`。`unlike_qzone` 仍待上游真机核实。

## 文件与流式传输

已有消息的缓存图片和语音可按 `file_id` 查询。为 `get_record` 指定 `out_format` 时会临时建立独立连接，最多并行两次转码，单帧 JSON 上限 4 MiB，结束即关闭。`ocr_image` 和 `.ocr_image` 只接受缓存图片标识。别名 `.ocr_image` 的 MCP 名称是 `snowluma__ocr_image`，配置里仍写 `.ocr_image`。`download_fileset` 解析闪传地址，不会尝试下载到本机。

小文件可直接用 `base64://` 加标准 Base64，单个引用最多 384 KiB 字符，整个 MCP 请求仍受 512 KiB 限制。较大的文件走 `upload_file_stream`。以下用五个字节演示两步，分别为该工具的 `arguments`。

```json
{
  "stream_id": "example-hello",
  "filename": "hello.txt",
  "total_chunks": 1,
  "file_size": 5,
  "chunk_index": 0,
  "chunk_data": "aGVsbG8=",
  "idempotency_key": "example-hello-0"
}
```

```json
{
  "stream_id": "example-hello",
  "is_complete": true,
  "idempotency_key": "example-hello-finish"
}
```

1. 每个文件选用新的 `stream_id`。每块最多 256 KiB 原始数据，总计最多 256 块、64 MiB。分块从 0 编号，等待每块确认后再提交下一块。首块指定 `total_chunks`，文件名最多 229 个 UTF-8 字节。最多同时保留 16 个未完成上传，10 分钟没有成功写入新块会过期。重传某块时内容必须一致，查询状态用 `verify_only`。每个分块、合并指令分别使用不同防重键。
2. 全部分块确认后单独提交 `is_complete: true`，可带 `expected_sha256`。返回的 `data.file_path` 是 `upload://` 引用，随后的指定文件参数可使用该引用。发送群文件用 `upload_group_file`，向好友上传并发送文件用 `upload_private_file`。上传临时文件本身不会发送 QQ 消息。
3. 引用绑定当前连接，最多保留 256 项、最长 15 分钟，上游保留时间可能更短，默认 5 分钟。断线后重新上传。过期的文件引用无法通过重放旧回执恢复。`clean_stream_temp_file` 会清理上游流式目录中的非活跃文件，可能影响其他客户端。
4. `download_file_stream` 及图片、语音变体只接受流式上传引用或缓存媒体 ID。imdot 核对顺序、大小与结束帧，最多汇集 2 MiB 原始数据，单次返回 `data.base64`。超限后丢弃本次数据，上游仍可能继续发送剩余分块。`test_download_stream` 只使用上游测试数据。
5. `download_file` 仅接收无前缀 Base64，在 SnowLuma 的 `data/downloads` 下使用随机存储名，返回 `data.file` 引用。这类文件不在流式临时目录，**引用失效不会删除文件**，不可用流式下载取回。

所有上传引用只在文件参数中解析。正文、标题、备注、说说和原始动态中的同名字符串保持原样。工具不提供任意主机路径、任意 URL 下载或自定义请求头。远端返回的媒体链接可能包含临时访问权限，勿公开。

## 扩展权限索引

以下加上[基础工具](native.md)即为可选权限全集。每行均可逐项授权。别名同样需要独立授权，通常只需选择一个。带有删除、退出、权限变更等行为的工具应先明确核对对象。每个已授权写操作都支持[同一意图防重](native.md#限频防重与失败处理)。

### 好友与群申请

| 权限 | 动作名 |
| --- | --- |
| 读取 | `list_pending_requests`、`get_group_system_msg`、`get_group_ignored_notifies`、`get_group_ignore_add_request`、`get_doubt_friends_add_request` |
| 定向写入 | `set_friend_add_request`、`set_doubt_friends_add_request`、`set_group_add_request` |

### 消息、名片与语音

| 权限 | 动作名 |
| --- | --- |
| 定向写入 | `send_msg`、`send_poke`、`mark_msg_as_read`、`forward_friend_single_msg`、`forward_group_single_msg` |
| 定向写入 | `upload_forward_msg`、`upload_foward_msg`、`send_forward_msg`、`send_tuwen_ark`、`get_ai_record` |
| 定向写入 | `send_group_ai_record`、`click_inline_keyboard_button` |
| 账号级写入 | `_mark_all_as_read` |
| 读取 | `fetch_ptt_text`、`get_record_text`、`fetch_emoji_like`、`share_peer`、`send_ark_share` |
| 读取 | `share_group_ex`、`send_group_ark_share`、`get_mini_app_ark`、`translate_en2zh`、`get_ai_characters` |

### 好友与账号

| 权限 | 动作名 |
| --- | --- |
| 读取 | `get_unidirectional_friend_list`、`get_profile_like` |
| 定向写入 | `set_friend_remark`、`set_group_remark`、`set_friends_category`、`delete_friend`、`send_like` |
| 定向写入 | `set_input_status` |
| 账号级写入 | `set_qq_profile`、`set_self_longnick`、`set_qq_avatar`、`set_online_status`、`set_diy_online_status` |
| 账号级写入 | `bot_exit` |

### 群管理

| 权限 | 动作名 |
| --- | --- |
| 读取 | `get_group_share_link`、`get_group_admin_settings`、`get_group_tags`、`get_group_admin_permissions`、`get_group_shut_list` |
| 读取 | `get_group_at_all_remain` |
| 账号级写入 | `add_group_tag`、`delete_group_tag` |
| 定向写入 | `set_group_kick`、`set_group_kick_members`、`set_group_ban`、`set_group_whole_ban`、`set_group_admin` |
| 定向写入 | `set_group_admin_permissions`、`set_group_admin_receive_verify`、`set_group_add_option`、`set_group_search`、`set_group_member_invite_policy` |
| 定向写入 | `set_group_new_member_history_visibility`、`set_group_member_permissions`、`set_group_robot_add_option`、`set_group_card`、`set_group_name` |
| 定向写入 | `set_group_leave`、`set_group_special_title`、`set_group_portrait`、`set_essence_msg`、`delete_essence_msg` |
| 定向写入 | `set_group_reaction`、`set_group_sign`、`send_group_sign`、`set_group_todo`、`complete_group_todo` |
| 定向写入 | `cancel_group_todo`、`_send_group_notice`、`_del_group_notice` |

### 文件、闪传与相册

| 权限 | 动作名 |
| --- | --- |
| 定向写入 | `upload_group_file`、`upload_private_file`、`delete_group_file`、`move_group_file`、`rename_group_file` |
| 定向写入 | `create_group_file_folder`、`delete_group_file_folder`、`rename_group_file_folder`、`delete_group_folder`、`trans_group_file` |
| 定向写入 | `send_flash_msg`、`upload_image_to_qun_album`、`upload_video_to_qun_album`、`do_group_album_comment`、`set_group_album_media_like` |
| 定向写入 | `cancel_group_album_media_like`、`del_group_album_media` |
| 读取 | `get_file`、`get_image`、`get_record`、`ocr_image`、`.ocr_image` |
| 读取 | `get_fileset_info`、`get_flash_file_list`、`list_filesets`、`get_flash_file_url`、`get_share_link` |
| 读取 | `download_fileset`、`get_fileset_id` |
| 账号级写入 | `add_custom_face`、`delete_custom_face`、`modify_custom_face`、`move_custom_face_to_front`、`download_file` |
| 账号级写入 | `create_flash_task`、`delete_flash_file`、`rename_flash_file` |

### QQ 空间

| 权限 | 动作名 |
| --- | --- |
| 账号级写入 | `set_qzone_profile`、`send_qzone_msg`、`delete_qzone_msg`、`set_qzone_msg_right`、`like_qzone` |
| 账号级写入 | `unlike_qzone`、`comment_qzone`、`get_qzone_share_ark`、`set_qzone_public_upvote`、`set_qzone_public_like` |
| 账号级写入 | `set_qzone_public_comment_like`、`comment_qzone_public_feed`、`reply_qzone_public_feed`、`delete_qzone_public_comment`、`delete_qzone_public_reply` |
| 账号级写入 | `set_qzone_public_follow`、`forward_qzone_public_feed` |
| 定向写入 | `set_qzone_ban` |
| 读取 | `get_qzone_public_feed_detail`、`get_qzone_public_comments`、`get_qzone_public_replies` |

### 流式传输

| 权限 | 动作名 |
| --- | --- |
| 账号级写入 | `upload_file_stream`、`clean_stream_temp_file` |
| 读取 | `download_file_stream`、`download_file_image_stream`、`download_file_record_stream`、`test_download_stream` |

## 未注册项

| SDK 名称 | 原因 |
| --- | --- |
| `set_restart`、`.get_word_slices`、`create_collection` | SnowLuma 2.4.2 未实现或固定返回失败。 |
| `set_group_anonymous`、`set_group_anonymous_ban`、`clean_cache`、`check_url_safely`、`_get_model_show`、`_set_model_show`、`nc_get_packet_status` | 上游返回占位值或成功空回执，没有相应效果。check_url_safely 固定返回 1，无法判断链接是否安全。 |
| `get_credentials`、`get_cookies`、`get_csrf_token`、`get_clientkey`、`get_rkey`、`nc_get_rkey`、`get_rkey_server`、`request_decrypt_key` | 会导出登录凭据、下载密钥或数据库密钥。 |
| `send_packet`、`.send_packet` | 原始协议发包无法按具体动作核对授权和目标。 |
| `.handle_quick_operation`、`.handle_quick_operation_async` | 上游只组合回复、撤回、禁言、移人和申请处理，并丢弃子操作回执。请逐项调用下列工具。`send_group_msg`、`send_private_msg`、`delete_msg`、`set_group_ban`、`set_group_kick`、`set_friend_add_request`、`set_group_add_request` |

另保留旧配置使用的 `get_recent_contact`。该版本上游固定返回空数组，工具描述已标出这一限制。需要最近消息时用已知会话的历史查询。
