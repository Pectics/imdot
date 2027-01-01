# imdot ― Implementation Blueprint

*I'm Dot. Everywhere.*

A platform-native IM integration layer for ChatGPT Dots.

## 1. 项目定位

imdot 是一个面向 ChatGPT Dots 的 IM 接入层，旨在以尽可能低的配置门槛、尽可能小的平台能力损失，将外部 IM 平台接入已有的 Dot Agent。

imdot 不参与模型推理，不接管 Agent 的决策过程，不创建或维护额外的 Agent 实例。

整个项目围绕三个目标展开：

- Capability Fidelity ― 尽可能完整地保留各个平台的原生能力。
- Agent Autonomy ― 由 Agent 自主使用平台能力、管理事件订阅及决定交互行为。
- Owner Reachability ― 为用户提供独立于 Agent 主动订阅状态的通知途径。

## 2. 核心架构

### 2.1 IM Adapters

IM Adapter 负责对接具体 IM 平台、协议或实现，并将其原生能力转换为 Agent 可使用的 MCP Tools。

各 Adapter 应独立设计，充分体现平台自身的特性和差异性，不要求不同平台在接口、参数、数据结构或操作语义上相互兼容。

优先直接面向平台及具体实现进行适配，通用协议作为兼容性接入方案。即使某个平台实现兼容通用协议，也应尽可能保留其独有的扩展能力。

计划支持的接入对象包括但不限于：

- QQ Official API
- NapCat
- SnowLuma
- OneBot
- WeChat
- Lark / Feishu
- Discord
- Telegram
- DingTalk

不同 Adapter 可以复用通用工程代码，但不应为此牺牲平台能力的完整性。

### 2.2 MCP Server

MCP Server 是 imdot 向 Agent 暴露 IM 能力的主要入口。

支持 stdio 和 Streamable HTTP 两种传输方式。

根据用户实际配置的 IM Adapters 注册对应的 MCP Tools。未配置的平台不应向 Agent 暴露相关工具。

MCP Server 应支持独立重启，不影响 IM 连接及通知链路。

更进一步的 Progressive Disclosure 机制作为后续优化方向，不纳入初版的必要实现范围。

### 2.3 Notification Adapters

Notification Adapter 负责将通知投递至 ChatGPT 当前支持的 Native Communication Channels。

Email 是当前 Mandatory Notifications 的优先实现方向，通过所有者邮箱进行投递，并根据邮件服务商的能力处理发件副本。

Slack API 暂时只能作为依赖预先订阅的通知渠道，不能视为可靠的 Mandatory Notification Channel。

未来可随 ChatGPT 原生通信能力的发展增加新的 Adapter。

ChatGPT Web DM 保留为用户直接联系 Agent、处理异常情况的原生途径，不作为 imdot 的自动化接口。

### 2.4 Mandatory Notification Rules

Mandatory Notification Rules 由用户配置，用于决定哪些外部 IM 事件必须被尝试通知至 Dot。

该机制独立于 Agent 自身的事件订阅状态。

规则的具体表达方式、可用字段、事件类型和过滤粒度，在开发对应 IM Adapter 时根据平台实际能力决定，不提前规定跨平台统一的规则语言。

Mandatory 的含义是 imdot 必须执行相应的通知投递，而非保证 ChatGPT 服务端一定唤醒 Agent。

### 2.5 MCP Events

MCP Events 是提供给 Agent 自主管理的外部事件感知能力。

Agent 可以根据自身需要建立、调整或取消事件订阅。

精细任务可直接订阅 QQ、Telegram 的原生事件。每条订阅按平台原生条件独立匹配，保留平台身份和字段语义。

### 2.6 通知中心

日常提醒通过 [`imdot.notification`](docs/notifications.md) 统一订阅。所有者选择平台，Dot 订阅一次即可接收这些平台上所有会话的入站通知。新会话默认可达。Dot 通过 `imdot_get_notification_settings` 和 `imdot_set_notification_settings` 查询及调整会话免打扰。

各 IM Adapter 独立解释会话、提及、回复和优先级。每个通知中心订阅独立投递通过会话规则的入站事件，复用 MCP Events 的签名、挑战、授权与投递机制。首次唤醒后，活跃聊天可以按 `conversation_id` [获取会话通知](docs/listen.md)。等待确认时暂存同会话消息。回执按批结算，续听先取积压，未确认则恢复原生投递。通知回调按订阅合并 100 毫秒内的消息，完整请求超过 256 KiB 才拆包。

同一原生事件可以同时命中通知中心、细粒度订阅和 Mandatory 规则。三条路径独立排队。Dot 通过会话偏好和订阅条件控制前两条路径，所有者通过独立的强制邮件规则确保必要的投递尝试。

## 3. 数据与存储原则

imdot 默认不承担 IM 聊天记录的归档、镜像或同步职责。

聊天历史、联系人、会话、附件及其他平台数据应尽可能通过原生接口实时获取。

如果某个平台不具备某项能力，应忠实体现其限制，不通过本地模拟将其伪装为平台原生能力。

本地持久化主要用于用户配置、凭据、订阅信息以及必要的运行状态。

具体存储方案及临时数据的生命周期，根据实际实现需求决定。

## 4. 用户体验

开箱即用是 imdot 的重要产品目标。

用户需要自行申请相关 IM 平台的凭据并完成授权，imdot 应尽可能降低这一过程的复杂度。

初始安装与配置体验应包括：

- 交互式安装和配置向导。
- 平台及接入方式选择。
- 针对各个配置字段提供可折叠的说明和图文教程。
- 凭据校验、连接测试及明确的错误提示。
- MCP Server 与通知渠道的接入指引。

各个平台具有独立的配置需求，不强求统一的凭据申请或授权流程。

## 5. 技术方向

初版建议采用 TypeScript 和 Node.js，保持模块化、可扩展的项目结构。

优先考虑易开发、易维护、易部署的实现方案，避免引入当前规模下不必要的基础设施和抽象。

具体框架、数据库、包结构、Adapter 接口及内部通信方式，在开发过程中根据实际需要确定。

## 6. 初版实现路径

### Stage 1 ― Foundation
建立项目基础结构、配置机制和 Adapter 接入机制，完成 MCP Server 的基础实现。

### Stage 2 ― First IM Integration
选择一个具体 IM 实现作为首个 Adapter，打通从用户配置到 Agent 调用平台原生能力的完整链路。
以真实使用体验验证接口设计，不提前构建跨平台通用 IM 模型。

### Stage 3 ― Notifications
实现 Mandatory Notification Rules、Email Notification Adapter 及 Agent 自主管理的 MCP Events。
验证通知中心、细粒度订阅和强制邮件独立工作及同时命中的行为。

### Stage 4 ― Installation Experience
完善交互式安装、配置教程、连接测试及部署文档，使普通用户能够独立完成接入。

### Stage 5 ― Extensibility
接入更多平台，在实际适配过程中完善公共工程机制，并评估进一步的 Progressive Disclosure 等优化需求。

## 7. 非目标

imdot 不以实现以下功能为目标：

- 独立的 AI Agent 或模型推理框架。
- 跨平台统一 IM 协议。
- IM 聚合聊天客户端。
- 聊天记录归档系统。
- 替 Agent 决定何时回复、回复什么。
- 替 Agent 管理其自主事件订阅。

## 8. 实现约定

本蓝图用于明确项目的架构方向、模块职责与设计边界，而非完整的技术规格。

对于尚未经过实际开发验证的细节，不应为了满足蓝图而提前建立不必要的抽象。

在保证核心设计原则不变的前提下，允许根据实际平台能力、宿主限制及工程需求调整具体实现。
