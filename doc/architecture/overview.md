# Amadeus 架构总览

Amadeus 在 Windows 本机把 QQ 文本交给 DSH 执行。SnowLuma 提供 OneBot 收发接口，DSH 管理会话和工具。主人私聊与每个获准的群分别绑定 DSH 会话，桥接实例一次执行一个回合。 [项目说明](../../README.md)

## 源码依赖

实线箭头指向被导入的运行时模块，虚线指向类型契约。图中展示主要依赖，同一职责的文件合并为一个节点。

```mermaid
flowchart TD
    Bridge["进程入口 bridge.ts"] --> App["应用组装 application.ts"]
    App --> Platform["QQ 接入 platform/onebot.ts"]
    App --> Input["输入处理 input/"]
    App --> Scheduler["全局调度 scheduler/global.ts"]
    App --> Agent["回合协调 agent/dsh-agent.ts"]
    App --> Dispatcher["输出分发 output/dispatcher.ts"]
    App --> Replies["群回复端点 output/replies.ts"]
    App --> Client["DSH 协议门面 agent/client.ts"]
    App --> Rpc["认证与 HTTP RPC agent/rpc-client.ts"]
    App --> Stream["事件订阅与轮询 agent/event-stream.ts"]
    App --> Binding["会话绑定 agent/session-binding.ts"]
    App --> Discovery["宿主探测 agent/discovery.ts"]
    App --> Storage["会话映射与活跃回合存储"]
    App --> Config["配置与访问策略 config.ts"]
    Agent --> Client
    Agent --> Execution["回合执行与截止时间"]
    Agent --> Storage
    Agent --> Events["事件解析与交互转换"]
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
    Storage --> Config
    Dispatcher --> Markdown["文本转换 output/markdown.ts"]
    Replies --> Sensitive["敏感文本规则 sensitive.ts"]
    HostBridge["DSH 启动插件 dsh/bridge.mts"] --> Discovery
    HostBridge --> Startup["启动设置、状态接口和 SnowLuma 启动适配器"]
    HostSession["DSH 宿主插件 dsh/session.mts"] --> Storage
    HostSession --> Config
    HostSession --> PersonaStore
    Mcp["MCP 进程 mcp-snowluma-safe.ts"] --> Config
    Platform -.-> Contracts["接口契约 core/contracts.ts"]
    Input -.-> Contracts
    Scheduler -.-> Contracts
    Agent -.-> Contracts
    Dispatcher -.-> Contracts
```

- 由 `application.ts` 创建适配器并注入回调。调度器只调用注入的 `run(message)`，输出分发只通过 `PlatformPort.send()` 发送。应用通过 `AgentPort.run()` 执行回合。接入、调度和适配器禁止反向导入应用入口。 [应用组装](../../src/application.ts) · [接口契约](../../src/core/contracts.ts)
- 应用持有 `PlatformPort.run()` 的运行期，并在退出时停止接收事件、关闭回复监听。`OneBotPlatform` 重试预期的连接故障，其余错误沿调用链交回进程入口。Desktop 通过 IPC 接收 OneBot 状态与桥接就绪状态。 [平台接入](../../src/platform/onebot.ts) · [进程入口](../../src/bridge.ts) · [Desktop 宿主](../../dsh/bridge.mts)
- `core/contracts.ts` 保持零运行时依赖，只定义跨层消息、端口、回合结果及交互类型。`record.ts` 是共享的纯判断函数，可作为依赖末端。 [接口契约](../../src/core/contracts.ts) · [对象判断](../../src/record.ts)
- `setup-dsh.mts` 在 DSH profile 注册会话确认插件、群预设及 MCP 工具服务。DSH 客户端通过 `/amadeus/session` 核验会话。DSH 通过标准输入输出调用 MCP 工具，MCP 进程通过 `/reply` 向桥接请求群回复。 [宿主安装](../../scripts/setup-dsh.mts) · [会话确认](../../dsh/session.mts) · [工具守卫](../../dsh/guard.mts) · [MCP 入口](../../src/mcp-snowluma-safe.ts)
- Desktop 插件管理器加载 bundle 的宿主入口、MCP 与群预设。插件详情和设置页共用同一客户端组件。宿主就绪后，插件用 DSH 的 `connection.authenticatedUrl()` 获取启动地址，通过 IPC 交给桥接。桥接按 DSH 协议交换会话 Cookie，宿主断开 IPC 时退出。配置和状态存放在 `DSH_HOME/amadeus/`。 [Bundle 补丁](../../dsh/cordis.patch.yml) · [宿主入口](../../dsh/plugin.mts) · [设置接口](../../dsh/settings-api.mts)

## 消息流向

```mermaid
flowchart LR
    Incoming["SnowLuma OneBot WS"] --> Decode["OneBot 解码"]
    Decode --> Accept["输入过滤"]
    Accept -->|"新的聊天消息"| Queue["全局调度"]
    Queue --> Run["应用 runChat"]
    Run --> Agent["DshAgent"]
    Agent --> Client["DshClient"]
    Client --> Dsh["DSH 执行回合"]
    Dsh -->|"主人回合完成"| Owner["收集文本并转换 Markdown"]
    Dsh -->|"群会话调用工具"| Mcp["MCP qq_send_message"]
    Mcp -->|"本机 POST /reply"| Reply["校验并消耗群回复凭据"]
    Owner --> Output["OutputDispatcher"]
    Reply --> Output
    Output --> Send["SnowLuma OneBot HTTP"]
```

输入策略允许主人私聊和获准群的显式点名。主人对当前提问或审批的回答经 `OwnerInteractions` 交回 DSH，绕过聊天队列。队列按会话先进先出，当前回合结束后优先执行等待中的主人私聊。 [输入过滤](../../src/input/normalize.ts) · [主人交互](../../src/input/owner-interactions.ts) · [调度](../../src/scheduler/global.ts)

群工具只接收一次性凭据和文本，桥接根据凭据中绑定的会话确定原群。回合执行模块暂存尚未确认提交的主人私聊，恢复时先清除记录，再沿用原请求 ID 最多补发一次。补发和在线投递结果未知共用 30 秒等待上限。 [群回复端点](../../src/output/replies.ts) · [活跃回合存储](../../src/agent/active-turn.ts) · [回合执行](../../src/agent/turn-execution.ts)

回合预算覆盖会话绑定、提交、事件等待和最后的核验。实时事件与历史快照共用请求关联逻辑。宿主队列移除使用匹配的请求 ID 定位稳定条目，超时后桥接撤销本轮的群回复凭据和待处理交互。 [会话绑定](../../src/agent/session-binding.ts) · [回合跟踪](../../src/agent/turn-tracker.ts) · [应用组装](../../src/application.ts)

## 直接 I/O 边界

直接磁盘和网络 I/O 限于下表中的入口与适配器。表中的权限按职责限定，通过注入的端口发起操作时，由端口实现执行直接 I/O。

| 模块 | 允许直接执行的磁盘 I/O | 允许直接执行的网络 I/O |
| --- | --- | --- |
| [应用组装](../../src/application.ts) | 创建会话工作目录 | 启动群回复服务的回环监听 |
| [配置](../../src/config.ts) | 读取本机 JSON 配置，并为持久化模块提供 JSON 读取函数 | 禁止 |
| [会话映射](../../src/agent/session-registry.ts)、[活跃回合存储](../../src/agent/active-turn.ts) | 读取和原子替换各自的状态文件。会话映射可读取旧映射并创建状态目录，活跃回合存储可清除已结束的记录 | 禁止 |
| [OneBot 适配器](../../src/platform/onebot.ts) | 禁止 | 通过 SnowLuma WebSocket 接收消息，通过 OneBot HTTP 发送文本并读取回执 |
| [DSH RPC](../../src/agent/rpc-client.ts)、[事件订阅](../../src/agent/event-stream.ts)、[宿主探测](../../src/agent/discovery.ts) | 禁止 | RPC 客户端负责本机 DSH 的鉴权和 HTTP RPC，事件订阅负责 WebSocket 及轮询。宿主探测负责回环 HTTP 探测，可调用 Windows 命令枚举端口和进程 |
| [群回复端点](../../src/output/replies.ts)、[MCP 入口](../../src/mcp-snowluma-safe.ts) | 禁止。MCP 通过配置模块取端口 | 回复端点处理回环 `POST /reply`。MCP 通过标准输入输出接收工具调用，并向该端点发送回环 HTTP 请求 |
| [Desktop 启动插件](../../dsh/bridge.mts) | 禁止 | 禁止。通过宿主服务取得启动地址，通过父子进程 IPC 交接 |
| [启动设置](../../dsh/startup-settings.mts)、[设置接口](../../dsh/settings-api.mts) | 启动设置读写本机开关 | 设置接口处理 DSH 同源请求 |
| [SnowLuma 启动适配器](../../dsh/snowluma.mts) | 校验用户配置的已安装入口 | 调用本机 SnowLuma 控制台和 OneBot 接口，可启动已安装的进程 |
| [DSH 会话确认插件](../../dsh/session.mts) | 禁止直接读写，通过配置和会话映射模块读取本机数据 | 在 DSH 宿主上注册并响应 `POST /amadeus/session`，通过宿主 API 核验会话及配置主人私聊权限 |
| [人格设置](../../src/persona/settings.ts)、[人格存储](../../src/persona/storage.ts) | 读取本机 JSON 和 Markdown，生成示例文件。桥接保存有效配置与会话快照。DSH 按会话读取快照 | 禁止 |
| [DSH 安装脚本](../../scripts/setup-dsh.mts) | 安装阶段读写选定 profile 的补丁及备份 | 禁止 |

`bridge.ts` 负责进程启动与退出。运行边界通过 `log.ts` 输出固定事件、操作和原因码。错误包装在进程内保留原始异常作为 `cause`，日志只使用预定义字段，避免写入 QQ 号、消息内容或令牌。 [进程入口](../../src/bridge.ts) · [日志](../../src/log.ts) · [仓库约定](../../AGENTS.md)

## 必须保持纯函数的逻辑

以下逻辑以显式输入决定返回值。禁止修改调用方传入的数据或共享状态，也禁止访问磁盘、网络、环境变量、系统时钟、随机源及日志。输入解析失败通过返回值报告，由调用它的边界决定如何记录。

| 职责 | 纯函数范围 |
| --- | --- |
| QQ 解码与准入 | `decodeMessage()`、`acceptMessage()`。准入依赖传入的名单策略。 [OneBot 解码](../../src/platform/onebot.ts) · [输入过滤](../../src/input/normalize.ts) |
| 配置与地址判断 | `validId()`、`presetFor()`、`isLoopbackBaseUrl()`。配置以实参传入，地址判断只检验字符串。 [配置](../../src/config.ts) · [宿主探测](../../src/agent/discovery.ts) |
| 文本与基础判断 | `mdToPlain()`、`splitForQQ()`、`isRecord()`、`hasCode()`。应用敏感文本规则时，每次匹配应独立于前一次匹配。 [文本转换](../../src/output/markdown.ts) · [对象判断](../../src/record.ts) · [敏感文本规则](../../src/sensitive.ts) |
| DSH 事件解析与交互转换 | `sessionFrame()`、`waterfall()`、`polledFrame()` 及审批、提问的文案和回答值转换。实际提交回答由 `ownerRequest()` 返回的 `answer()` 通过注入的 `respond` 执行。 [事件解析](../../src/agent/events.ts) · [交互转换](../../src/agent/interaction.ts) |
| 调度排序 | `precedes()` 只比较消息类型和入队序号。 [调度](../../src/scheduler/global.ts) |
| 人格和历史摘录 | `composePersona()` 选择场景并组装人格，`summarizeHandoff()` 从历史事件提取有界文本，`attachHandoff()` 将摘录拼到触发切换的普通消息。 [场景组装](../../src/persona/profile.ts) · [历史摘录](../../src/persona/handoff.ts) |

`events.ts` 通过返回值报告无效输入，`DshEventStream` 在连接边界记录无效 WebSocket 帧。 [事件解析](../../src/agent/events.ts) · [事件订阅](../../src/agent/event-stream.ts)

`GlobalScheduler`、`OwnerInteractions`、`DshAgent` 和 `createTurnTracker()` 都持有运行状态。它们可更新自己的队列、回合或交互状态，直接磁盘和网络 I/O 仍由对应适配器执行。`OutputDispatcher` 通过 `PlatformPort` 转交发送请求，群工具守卫由 DSH 注入工具接口完成注册，其判断回调只检查工具名。 [调度](../../src/scheduler/global.ts) · [主人交互](../../src/input/owner-interactions.ts) · [回合协调](../../src/agent/dsh-agent.ts) · [回合跟踪](../../src/agent/turn-tracker.ts) · [输出分发](../../src/output/dispatcher.ts) · [工具守卫](../../dsh/guard.mts)
