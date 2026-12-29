# Mandatory 邮件投递

所有者在 [配置向导](setup.md) 中选择一个发件服务商、Dot 地址和事件规则。QQ 与 Telegram 共用这条邮件通道。同一事件命中多条所属平台的规则只生成一封邮件。MCP Events 的订阅、撤销和回调结果不影响邮件投递。

**遇到结果未知，先查服务商记录，再决定是否补发。** SMTP 可能已经接收正文，Graph 也可能已经处理发件请求。imdot 不会在这时自动重发或切换服务商。

启用[自主通知](notifications.md)后，两条邮件路径共用发件账号，但分别排队。同一消息可以各发一封。下表中的并发上限和规则计数针对 Mandatory。自主通知的 `notifications.delivery` 按聚合后的邮件计数，并发上限为 1。

## 看懂运行状态

运行 `pnpm run status`，查看 `mandatory`。值为 `null` 表示未启用。计数从本次 daemon 启动开始累计。

| 字段 | 含义 |
| --- | --- |
| `available` | 发件通道已初始化且队列处于 `open` 时为 `true`。运行检查用它识别初始化失败或关停，服务商授权、队列是否已满及实际受理情况需另行核对 |
| `attempts` | 接收新任务期间命中的逻辑邮件数，含队满和服务不可用的情况。重试不重复计入 |
| `accepted` | SMTP 最终确认接收发往 Dot 的邮件、Graph 返回 HTTP 202 或 Gmail 返回 HTTP 200。实际到达收件箱和唤醒 Dot 仍需单独确认 |
| `pending` | 尚未结束的邮件总数，等于 `queued + waiting + inFlight` |
| `queued`、`waiting`、`inFlight` | 分别表示排队、等待退避或限流结束、正在取令牌或发件的数量 |
| `capacity`、`highWatermark` | 最多保留 256 封未完成邮件，以及本次运行中 `pending` 的峰值 |
| `concurrency`、`cooldownMs` | 最多同时处理 2 封，含占用处理位置的等待任务。后者是当前账号还需暂停发件的毫秒数 |
| `retries` | 实际开始的额外尝试次数。授权重试可能尚未发出邮件请求 |
| `failed` | 最终未能确认 Dot 邮件获受理的总数，包含下表五类 |
| `copyFailures` | Dot 已获受理，但 SMTP 所有者密送副本未获受理的次数。单独记录，不计入 `failed` |
| `problem`、`lastProblemAt`、`lastAcceptedAt` | 最近一次故障摘要、发生时间和最近一次成功受理时间。成功后仍保留上次故障，便于排查间歇性问题 |
| `state` | `open` 接收新任务，`draining` 只处理已接收任务，`closed` 已关闭 |

任意时刻都有 `attempts = accepted + failed + pending`。例如 12 封已受理、1 封结果未知、2 封仍在排队，则 `attempts` 为 15，`failed` 为 1，不需要再加一次 `unknown`。

| `failed` 的互斥分项 | 应对方式 |
| --- | --- |
| `rejected` | 已知未受理且不适合重试。核对凭据、收件人、服务商权限及 TLS，必要时运行 `pnpm run doctor` |
| `exhausted` | 重试次数用尽或服务商要求等待的时间超过预算。查看 `cooldownMs` 和服务商配额 |
| `unknown` | 无法确认是否受理。先核对 Microsoft 已发送邮件、SMTP 服务商投递记录或收件端。收到所有者密送副本不能证明 Dot 收到邮件 |
| `dropped` | 达到容量上限后丢弃的新通知。检查 `pending`、`highWatermark` 和服务商延迟，收窄过宽的通知规则 |
| `cancelled` | 关闭时仍在排队、退避或准备授权，尚未提交的邮件。检查进程退出原因和停止宽限时间 |

状态与投递日志不包含邮箱地址、凭据、事件正文、授权缓存路径或服务商原始错误。连续故障的日志限频，计数逐封更新。

## 哪些情况会重试

每封邮件先尝试一次，只有能确认未受理的短暂失败才最多再尝试两次，通常依次等待 1 秒、2 秒。新任务按入队顺序开始处理，完成顺序可能不同。邮件内容只在内存中等待，队满时保留已有任务。上述限制内置，无需改配置。

- **SMTP** 根据 [SMTP 回复码](https://datatracker.ietf.org/doc/html/rfc5321#section-4.2.1) 处理明确的 4xx 暂拒，包括正文发送后收到的 451。也可重试有明确阶段信息的连接暂时失败，例如建立连接被拒、等待问候超时。5xx、无效凭据或证书不重试。连接池关闭自动重新排队。发完正文后断线、普通套接字超时等无法确定结果时停止。
- **SMTP 密送** 按 Dot 的单独回执判断。Dot 被永久拒绝时，即便密送地址只被暂拒也不再发。Dot 被暂拒而密送已成功时，下次只发给 Dot。Dot 已获受理时，密送失败不会触发重发。
- **Microsoft Graph** 并发邮件共享同一次静默取令牌。取令牌期间的明确短暂网络故障或服务暂不可用可以重试。发出 [sendMail](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) 后，仅 [HTTP 429 限流](https://learn.microsoft.com/en-us/graph/throttling) 允许重试。401、403 等明确拒绝直接结束。HTTP 408、5xx、意外的成功码、连接中断或超时按结果未知处理。收到 202 后，即使清理响应体失败，仍视为已受理。
- **Gmail** 通过 Gmail API 发送纯文本 MIME。发件时仅明确的 429 和可识别的 403 限流按暂拒处理。连接中断、超时和服务端错误按结果未知处理。见 [Gmail 说明](gmail.md)。
- **账号限流** 取本地退避时间与 `Retry-After` 中较长者，支持秒数和 HTTP 日期，后续任务也暂停。剩余等待超过 60 秒时，不提前重试，尚未开始的排队任务和此时的新任务计入 `exhausted`。剩余等待降到 60 秒以内后，新任务可入队等候。已结束的任务不自动补发。

SMTP、Gmail 和 Graph 单次发件请求各设 60 秒中止信号，Microsoft 和 Gmail 静默授权另限 30 秒。手动 `test-mail` 只尝试一次，`doctor` 不发信。

## 停止和恢复

正常停止时，daemon 调用 `await email.drain(timeoutMs)`，停止接收新任务，等待已入队的邮件完成，当前宽限时间为 8 秒。到期后 `drain` 返回，由 `close()` 取消余下等待、中止请求并释放连接。已交给 SMTP 发送或已开始 Graph 发件而尚无回执的任务按结果未知计数。重复关闭不会重复计数，迟到的回执也不会引起再次投递。

进程重启会清空队列和计数。imdot 不把待发正文写入磁盘，不回放中断的邮件，也不对上游重复送来的独立事件做跨次去重。需要排查时，在停机前记录脱敏计数，并给进程留足正常停止时间。

## 本地验证

从项目根目录执行，测试使用临时目录、本地 TLS 服务器与合成的 Microsoft 授权和发件响应。

```bash
pnpm exec tsc -p tsconfig.json
node --test --test-timeout=45000 test/mail-*.test.mjs
```

[队列测试](../test/mail-queue.test.mjs) 覆盖容量、并发、退避及关停。[SMTP 测试](../test/mail-smtp.test.mjs) 验证连接池轮换、收件人拒绝及正文最终回执。[Graph 测试](../test/mail-graph.test.mjs) 覆盖多平台共用队列、授权刷新、限流和不明结果。[进程测试](../test/mail-daemon.test.mjs) 从命令行验证 `status --check`，以及收到 SIGTERM 后如何处理在途和排队邮件。
