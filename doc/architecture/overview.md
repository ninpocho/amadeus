# Amadeus 架构总览

Amadeus 在 Windows 本机把 QQ 文本与多模态媒体交给 DSH 执行。SnowLuma 提供 OneBot 收发接口，DSH 管理会话和工具。主人私聊与每个获准的群分别绑定 DSH 会话，桥接实例采用单并发模型一次执行一个回合。 [项目说明](../../README.md)

## 源码依赖

实线箭头指向被导入的运行时模块，虚线指向类型契约。图中展示主要依赖，同一职责的文件合并为一个节点。

```mermaid
flowchart TD
    Bridge["进程入口 bridge.ts"] --> App["应用组装 application.ts"]
    Bridge --> Ipc["IPC 契约 core/bridge-ipc.ts"]
    Bridge --> Log["日志与文件轮转 log.ts"]
    App --> Platform["QQ 接入 platform/onebot.ts"]
    App --> Input["输入处理 input/"]
    App --> Media["媒体预处理与守卫 media/"]
    App --> Policy["受众策略 core/audience-policy.ts"]
    App --> Scheduler["全局调度 scheduler/global.ts"]
    App --> Agent["回合协调 agent/dsh-agent.ts"]
    App --> Dispatcher["输出分发 output/dispatcher.ts"]
    App --> Replies["群回复端点 output/replies.ts"]
    App --> Client["DSH 协议门面 agent/client.ts"]
    App --> Rpc["认证与 HTTP RPC agent/rpc-client.ts"]
    App --> Stream["WS 事件订阅 agent/event-stream.ts"]
    App --> Binding["会话绑定 agent/session-binding.ts"]
    App --> Discovery["宿主探测 agent/discovery.ts"]
    App --> Storage["会话映射与活跃回合存储"]
    App --> Config["配置与路径解析 config.ts"]
    Agent --> Client
    Agent --> Execution["回合执行与截止时间"]
    Agent --> Storage
    Agent --> Events["事件解析与交互转换"]
    Execution --> Policy
    Execution --> Storage
    Execution --> Tracker["请求关联与回合文本 agent/turn-tracker.ts"]
    Client --> Rpc
    Client --> Events
    Stream --> Rpc
    Stream --> Events
    Rpc --> Discovery
    Binding --> Config
    Binding --> PersonaStore["人格配置与会话快照 persona/storage.ts"]
    Binding --> PersonaPolicy["人格组装与历史摘录 persona/"]
    Platform --> Config
    Platform --> LinkGuard["链接安全校验 media/link-guard.ts"]
    Storage --> Atomic["原子文件写 atomic-file.ts"]
    Storage --> Config
    Config --> Atomic
    PersonaStore --> Atomic
    Dispatcher --> Markdown["文本转换 output/markdown.ts"]
    Replies --> Sensitive["敏感文本规则 sensitive.ts"]
    HostPlugin["插件总入口 dsh/plugin.mts"] --> HostBridge["DSH 启动插件 dsh/bridge.mts"]
    HostPlugin --> HostSession["DSH 宿主插件 dsh/session.mts"]
    HostBridge --> Ipc
    HostBridge --> Discovery
    HostBridge --> Startup["启动设置、状态接口和 SnowLuma 启动适配器"]
    HostSession --> Storage
    HostSession --> Config
    HostSession --> PersonaStore
    Mcp["MCP 入口 mcp-snowluma-safe.ts"] --> McpHandler["群回复处理 mcp-reply-tool.ts"]
    Mcp --> Config
    Platform -.-> Contracts["接口契约 core/contracts.ts"]
    Input -.-> Contracts
    Media -.-> Contracts
    Policy -.-> Contracts
    Scheduler -.-> Contracts
    Agent -.-> Contracts
    Dispatcher -.-> Contracts
    HostBridge -.-> HostTypes["宿主接口类型 dsh/host-types.mts"]
    HostSession -.-> HostTypes
```

- 由 `application.ts` 解析路径并组装适配器，支持通过 `ApplicationOverrides` 注入自定义路径、配置、平台桩、媒体处理器与 Agent 工厂。调度器只调用注入的 `run(message)`，输出分发只通过 `PlatformPort.send()` 发送。接入、调度和适配器禁止反向导入应用入口。 [应用组装](../../src/application.ts) · [接口契约](../../src/core/contracts.ts) · [会话标识](../../src/core/conversation.ts)
- 应用持有 `PlatformPort.run()` 的运行期，并在退出时停止接收事件、关闭回复监听。`OneBotPlatform` 重试预期的连接故障，其余错误沿调用链交回进程入口。Desktop 通过类型化 IPC 契约接收 OneBot 状态与桥接就绪状态。 [平台接入](../../src/platform/onebot.ts) · [进程入口](../../src/bridge.ts) · [Desktop 宿主](../../dsh/bridge.mts) · [IPC 契约](../../src/core/bridge-ipc.ts)
- `core/contracts.ts` 与 `core/conversation.ts` 保持零运行时外部依赖；`record.ts` 与 `atomic-file.ts` 作为底层共享基础设施。 [接口契约](../../src/core/contracts.ts) · [原子文件写](../../src/atomic-file.ts) · [对象判断](../../src/record.ts)
- `setup-dsh.mts` 在 DSH profile 注册会话确认插件、群预设及 MCP 工具服务。DSH 客户端通过 `/amadeus/session` 核验会话。DSH 通过标准输入输出调用 MCP 工具，MCP 进程通过 `/reply` 向桥接请求群回复。 [宿主安装](../../scripts/setup-dsh.mts) · [会话确认](../../dsh/session.mts) · [工具守卫](../../dsh/guard.mts) · [MCP 入口](../../src/mcp-snowluma-safe.ts)
- Desktop 插件管理器加载 bundle 的宿主入口、MCP 与群预设。插件详情和设置页共用同一客户端组件。宿主就绪后，`dsh/plugin.mts` 协调共享的启动期 `config.json` 不可变快照，`dsh/bridge.mts` 获取启动地址并通过 IPC 交给桥接。桥接按 DSH 协议交换会话 Cookie，宿主断开 IPC 时退出。配置和状态存放在 `DSH_HOME/amadeus/`。 [Bundle 补丁](../../dsh/cordis.patch.yml) · [宿主入口](../../dsh/plugin.mts) · [设置接口](../../dsh/settings-api.mts)

## 消息流向

```mermaid
flowchart LR
    Incoming["SnowLuma OneBot WS"] --> Decode["OneBot 结构化解码"]
    Decode --> Accept["输入过滤"]
    Accept -->|"新的聊天消息"| Queue["全局单并发调度"]
    Queue --> Run["应用 runChat"]
    Run --> Enrich["媒体预处理管线 media/"]
    Enrich --> Policy["受众策略 AudiencePolicy"]
    Policy --> Agent["DshAgent"]
    Agent --> Client["DshClient"]
    Client --> Dsh["DSH 执行回合"]
    Dsh -->|"主人回合完成"| Owner["收集文本并转换 Markdown"]
    Dsh -->|"群会话调用工具"| Mcp["MCP qq_send_message"]
    Mcp -->|"本机 POST /reply"| Reply["校验凭据与敏感拦截"]
    Owner --> Output["OutputDispatcher"]
    Reply --> Output
    Output --> Send["SnowLuma OneBot HTTP"]
```

输入策略允许主人私聊（文本及非文本媒体）和获准群的显式点名。主人对当前提问或审批的回答经 `OwnerInteractions` 交回 DSH，绕过聊天队列。队列按会话先进先出，当前回合结束后优先执行等待中的主人私聊。 [输入过滤](../../src/input/normalize.ts) · [主人交互](../../src/input/owner-interactions.ts) · [调度](../../src/scheduler/global.ts)

媒体预处理在消息出队后执行：图片通过魔数校验编码为纯 Base64（或走预留本地识图回调），语音与文件走预留处理器或降级文本占位，群链接按共享白名单及防 SSRF 校验放行读取。群工具只接收一次性凭据和文本，由受众策略签发并回收；回复服务拦截运行时密钥、回复凭据、高置信度令牌与本机敏感路径前缀并返回明确拒绝类别。 [媒体管线](../../src/media/pipeline.ts) · [图片编码](../../src/media/image.ts) · [链接守卫](../../src/media/link-guard.ts) · [受众策略](../../src/core/audience-policy.ts) · [群回复端点](../../src/output/replies.ts) · [敏感文本规则](../../src/sensitive.ts)

回合执行模块暂存尚未确认提交的主人私聊，恢复时先清除记录，再沿用原请求 ID 最多补发一次。补发和在线投递结果未知共用 30 秒等待上限。回合预算覆盖会话绑定、提交、事件等待和最后的核验。 [活跃回合存储](../../src/agent/active-turn.ts) · [回合执行](../../src/agent/turn-execution.ts) · [会话绑定](../../src/agent/session-binding.ts) · [回合跟踪](../../src/agent/turn-tracker.ts)

## 直接 I/O 边界

直接磁盘和网络 I/O 限于下表中的入口与适配器。所有状态写入按单写者边界并通过 `writeAtomicFile` 原子替换。

| 模块 | 允许直接执行的磁盘 I/O | 允许直接执行的网络 I/O |
| --- | --- | --- |
| [应用组装](../../src/application.ts) | 创建会话工作目录 | 启动群回复服务的回环监听 |
| [配置](../../src/config.ts) | 读取本机 JSON 配置，清除遗留 `webUiPassword` 字段 | 禁止 |
| [日志](../../src/log.ts) | `bridge.ts` 启用后追加并轮转 `state/bridge.log` | 禁止 |
| [会话映射](../../src/agent/session-registry.ts)、[活跃回合存储](../../src/agent/active-turn.ts) | 由桥接进程原子读写各自的状态文件；会话映射可迁移旧 `sessions.json` | 禁止 |
| [OneBot 适配器](../../src/platform/onebot.ts) | 读取 OneBot 接口返回的本地媒体缓存路径 | 通过 SnowLuma WebSocket 收消息，通过 OneBot HTTP 发消息与拉取媒体（含安全校验后的 302 重定向） |
| [DSH RPC](../../src/agent/rpc-client.ts)、[事件订阅](../../src/agent/event-stream.ts)、[宿主探测](../../src/agent/discovery.ts) | 禁止 | RPC 客户端负责本机 DSH 的鉴权和 HTTP RPC；事件订阅通过 `/api/remote.mux` WebSocket 订阅会话与 `$events`；宿主探测负责回环 HTTP 探测与 Windows 进程端口枚举 |
| [群回复端点](../../src/output/replies.ts)、[MCP 入口](../../src/mcp-snowluma-safe.ts) | 禁止。MCP 通过配置模块取端口 | 回复端点处理回环 `POST /reply`。MCP 通过标准输入输出接收工具调用并向该端点请求发送 |
| [Desktop 启动插件](../../dsh/bridge.mts) | 禁止 | 禁止。通过宿主服务取得启动地址，通过父子进程 IPC 交接 |
| [启动设置](../../dsh/startup-settings.mts)、[设置接口](../../dsh/settings-api.mts) | 启动设置由宿主进程原子读写 `desktop-startup.json` | 设置接口处理 DSH 同源请求 |
| [SnowLuma 启动适配器](../../dsh/snowluma.mts) | 校验用户配置的已安装入口 | 调用本机 SnowLuma 控制台和 OneBot 接口，可启动已安装的进程 |
| [DSH 会话确认插件](../../dsh/session.mts) | 只读配置快照、会话映射与会话人格快照 | 在 DSH 宿主上注册 `POST /amadeus/session`，核验会话并配置主人私聊权限 |
| [人格设置](../../src/persona/settings.ts)、[人格存储](../../src/persona/storage.ts) | 读取本机 JSON 和 Markdown，生成示例文件，原子保存 `last-good.json` 与会话快照 | 禁止 |
| [DSH 安装脚本](../../scripts/setup-dsh.mts)、[迁移脚本](../../scripts/migrate-dsh.mts) | 安装或迁移阶段原子读写 profile 补丁及备份 | 禁止 |

## 必须保持纯函数的逻辑

以下逻辑以显式输入决定返回值。禁止修改调用方传入的数据或共享状态，也禁止访问磁盘、网络、环境变量、系统时钟、随机源及日志。

| 职责 | 纯函数范围 |
| --- | --- |
| QQ 解码、会话标识与准入 | `decodeMessage()`、`acceptMessage()`、`makeConversationRef()`、`parseConversationKey()`。 [OneBot 解码](../../src/platform/onebot.ts) · [输入过滤](../../src/input/normalize.ts) · [会话标识](../../src/core/conversation.ts) |
| 配置与地址判断 | `validId()`、`presetFor()`、`isLoopbackBaseUrl()`、`isPublicHttpUrl()`、`isDomainAllowed()`、`canReadLink()`。 [配置](../../src/config.ts) · [宿主探测](../../src/agent/discovery.ts) · [链接守卫](../../src/media/link-guard.ts) |
| 文本、图片与敏感判断 | `mdToPlain()`、`splitForQQ()`、`detectImageMediaType()`、`encodeDshImage()`、`detectSensitiveCategory()`、`isRecord()`、`hasCode()`。 [文本转换](../../src/output/markdown.ts) · [图片编码](../../src/media/image.ts) · [敏感文本规则](../../src/sensitive.ts) · [对象判断](../../src/record.ts) |
| DSH 事件解析、IPC 与交互转换 | `sessionFrame()`、`sessionSnapshot()`、`waterfall()`、`parseBridgeStatus()`、`ownerRequest()`。 [事件解析](../../src/agent/events.ts) · [IPC 契约](../../src/core/bridge-ipc.ts) · [交互转换](../../src/agent/interaction.ts) |
| 调度排序与策略 | `precedes()`、`createAudiencePolicies()`。 [调度](../../src/scheduler/global.ts) · [受众策略](../../src/core/audience-policy.ts) |
| 人格和历史摘录 | `composePersona()`、`summarizeHandoff()`、`attachHandoff()`、`attachHandoffContent()`。 [场景组装](../../src/persona/profile.ts) · [历史摘录](../../src/persona/handoff.ts) |
