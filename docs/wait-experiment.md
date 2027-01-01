# QQ 单次等待实验

仅供 pec 和根 Dot 评估 ChatGPT 单次工具调用的等待时间及并发唤醒。首次唤醒继续用原生 MCP Events。Dot 已意识到正在持续聊天时，可选择等一次。没有后台监听任务、自动续等或补读历史。

## 临时启用与恢复

1. 先在实验工作树构建 `pnpm run build`。保留正在运行版本的启动方式、配置绝对路径和环境。使用同一份配置、私有状态目录及 OAuth 授权。不要复制凭据、并开第二个 daemon、重配订阅或为测试放宽通知偏好。
2. 由操作者选定一个有权限的测试会话。仅在实验服务进程的环境中设 `IMDOT_WAIT_QQ=private:34567` 或 `IMDOT_WAIT_QQ=group:23456`，数字替换为对应的 **对方 QQ 号或群号**。只读取进程环境，不读取项目 .env 中的这个开关。关闭是默认状态。
3. 经授权安排重启，切换启动程序到本分支构建的 dist/cli.js。合并进程的前台示例如下。若由服务管理器托管，通过原管理器切换。分离部署需同时更新 daemon 和 HTTP MCP 前端及其环境。

   ```sh
   IMDOT_WAIT_QQ=private:34567 node dist/cli.js start -c /绝对路径/imdot.json
   ```

4. 核对 `node dist/cli.js status -c /绝对路径/imdot.json` 的在线状态及 notifications.delivery。ChatGPT 侧刷新原连接的工具和事件目录，确认 tools/list 出现 `imdot_experiment_wait_qq`。现有插件清单仅指向原 MCP 地址。若看不到工具，先核对运行版本、进程环境、目录缓存和 notifications.platforms 是否包含 snowluma。若工具报无有效订阅，检查当前授权的 imdot.notification 订阅，停止该轮。
5. 结束后移除环境变量，恢复原启动程序、重启并刷新目录。确认实验工具消失，原通知正常。此文档不执行任何生产操作。

## 观察边界

- 参数为 `{"target":{"user_id":34567},"timeout_seconds":15}` 或 `{"target":{"group_id":23456},"timeout_seconds":15}`。超时必填，1–180 整秒。每个授权最多一条等待，全局最多八条。仅实验 IPC 期限放宽到 185 秒。
- 等待从 daemon 注册时开始，只观察该会话通过现有通知策略的下一条入站消息。群内任何成员都可能命中。静音、未满足提及条件、自己发出、平台 notice 及其他会话不会命中。授权和订阅必须持续有效，取消后重建不能接管旧请求。预览遵循 includeText 和 50 字形限制，属于外部不可信数据。
- 返回 status 为 message 或 timeout，含 UTC 起止、单调时长 elapsed_ms 和随机 request_id。message 另含平台时间 timestamp、message_id、sender_id 及可选预览。服务日志按 wait-qq 和 request_id 关联 start、message、timeout、abort、inactive 或 shutdown。无正文或目标。HTTP 断连传至 daemon 后释放等待，代理仍保持连接时可能继续等到期限。
- 实验只记该会话最近 1024 个通过策略的发送者、平台时间和消息 ID 组合，重启清空。只在等待期间返回首条，后续及两轮间隙的消息仍靠原通知。原生投递、重试、邮件全部独立。Dot 对两条路径按平台、同一账号、会话、sender_id、timestamp 与 message_id 去重，只处理一次，不自动回复。同秒、同发送者且同 ID 的不同入站包无法在实验路径区分，原生事件仍分别投递。

## ChatGPT 端逐轮实测

用无敏感内容的唯一编号。每轮先确认上一轮服务日志已结束。所有时间记为完整 UTC ISO 8601，保留毫秒，缺失项记未知。每轮只调用一次，禁止循环续等。

1. 对照组先不调用工具。由 pec 在目标会话发 A0，确认原生事件唤醒根 Dot，核对 target 和消息 ID。再测一次其他会话 B0 的正常唤醒。
2. 空闲时间依次选 5、15、30、60、90、120、180 秒，期间不向 A 发消息。首次提前中断后停止递增，在最长成功与最短失败之间取中点复核。全部成功只说明本次链路至少支持 180 秒。若新消息意外命中，该轮不能用于测上限。
3. 选已成功的时长，看到 start 后约 3 秒由 pec 发 A1。核对返回时延、ID 和原生通知 ID，检查是否重复处理。平台 timestamp 精度可能只有秒，另记发送端时间。
4. 分开测三轮。等 A 时分别向同一 ChatGPT 线程、另一个 ChatGPT 线程发送测试提示，或在已授权的另一 IM 会话发 B1。要求 Dot 仅在 ChatGPT 记录编号和收到时间。观察是等待中响应、取消等待、排队至结束还是丢失。B1 不应成为 A 的工具结果。必要时在期限内用 A2 结束等待。
5. 对齐客户端、反向代理和服务时间。若服务仍记 timeout 而界面提前报错，分别报告两个时间。abort 只能证明连接断开。webhook accepted 仅证明回调受理，是否唤醒以 Dot 实际处理时间为准。未经排除代理超时，结论限定在当前端到端链路。

|轮次与秒数|ChatGPT 发起 UTC|request_id 与服务 start UTC|测试消息发送 UTC|回调受理 UTC|Dot 处理 UTC|服务结束 UTC 与原因|界面结束 UTC 与结果|重复或排队|
|---|---|---|---|---|---|---|---|---|
|A0 对照|||||||||

## 本地复现

Node 26.15.0，模拟 SnowLuma、TLS webhook、SMTP 和 OAuth，启动真实 CLI，通过 HTTP /mcp 调用。长等待可把 65 换成 1–180，测试运行器期限需留出启动时间。

```sh
pnpm run build
IMDOT_TEST_WAIT_SECONDS=65 node --test --test-timeout=200000 --test-name-pattern='QQ wait experiment' test/notification-e2e.test.mjs
```

### Pectron 本地记录（UTC）

以下均为回环地址上的 HTTP 观测，未通过生产代理或 ChatGPT。16 秒与 65 秒由测试客户端调用 tools/call，命中轮用现代 MCP SDK。时间字段取自测试日志，属于单次观测。

|请求|HTTP 发起|daemon 开始|daemon 结束|HTTP 收到|结果|
|---|---|---|---|---|---|
|7dd86a80-f781-409d-89c4-819c999b2090|2027-01-01T03:23:06.510Z|2027-01-01T03:23:06.538Z|2027-01-01T03:23:22.539Z|2027-01-01T03:23:22.547Z|timeout，16001 ms|
|85c74af5-e71e-4d64-b0c4-54863ae0aebb|2027-01-01T03:24:31.998Z|2027-01-01T03:24:32.028Z|2027-01-01T03:25:37.030Z|2027-01-01T03:25:37.047Z|timeout，65002 ms|

命中轮在 2027-01-01T03:25:38.230Z 开始等待。2027-01-01T03:25:38.316Z 已确认另一工具调用、两条 webhook 路径和本地强制邮件完成，随即注入目标消息。daemon 于 2027-01-01T03:25:38.331Z 结束，客户端于 2027-01-01T03:25:38.341Z 收到，从注入到收到约 25 ms。目标消息仍独立投递。
