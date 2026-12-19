# Amadeus 架构总览

Amadeus 在 Windows 本机把 QQ 文本与多模态媒体接入后端 Agent Harness（当前默认 DSH Desktop）。SnowLuma 提供 OneBot 收发接口，Amadeus 负责群聊注意力/记忆/策略调度与安全边界，后端 Harness 管理会话和工具。主人私聊与每个获准的群分别绑定独立会话（群会话按自然日轮换），桥接实例采用单并发模型一次执行一个回合。 [项目说明](../../README.md)

## 源码依赖

实线箭头指向被导入的运行时模块，虚线指向类型契约。图中展示主要依赖，同一职责的文件合并为一个节点。

```mermaid
flowchart TD
    Bridge["进程入口 bridge.ts"] --> App["应用组装 application.ts"]
    Bridge --> Ipc["IPC 契约 core/bridge-ipc.ts"]
    Bridge --> Log["日志与文件轮转 log.ts"]
    App --> Platform["QQ 接入 platform/onebot.ts"]
    Platform --> Codec["OneBot 编解码 platform/onebot-codec.ts"]
    App --> Coordinator["群聊协调 group/coordinator.ts"]
    App --> Admin["诊断与记忆管理 group/admin.ts"]
    App --> Media["媒体预处理与守卫 media/"]
    App --> Policy["受众策略 core/audience-policy.ts"]
    App --> Scheduler["全局调度 scheduler/global.ts"]
    App --> DshHarness["DSH 驱动组装 agent/dsh-harness.ts"]
    App --> Dispatcher["输出分发 output/dispatcher.ts"]
    App --> Replies["群回复端点 output/replies.ts"]
    App --> Config["配置与路径解析 config.ts"]
    Coordinator --> Input["输入分类 input/normalize.ts"]
    Coordinator --> Evaluator["唤醒评估与轨迹 group/wake-evaluator.ts"]
    Coordinator --> Oco["OCO 水位控制 group/oco.ts"]
    Coordinator --> Memory["记忆服务与冷路径 group/memory-service.ts"]
    Coordinator --> Proactive["主动话题发起 group/proactive-initiator.ts"]
    DshHarness --> Agent["回合协调 agent/dsh-agent.ts"]
    DshHarness --> Client["DSH 协议门面 agent/client.ts"]
    DshHarness --> Rpc["认证与 HTTP RPC agent/rpc-client.ts"]
    DshHarness --> Stream["WS 事件订阅 agent/event-stream.ts"]
    DshHarness --> Binding["会话绑定 agent/session-binding.ts"]
    DshHarness --> Discovery["宿主探测 agent/discovery.ts"]
    Agent --> Execution["回合执行与监听 agent/turn-execution.ts"]
    Execution --> Tracker["请求关联与去重 agent/turn-tracker.ts"]
    Binding --> Persona["人格与摘要 persona/"]
    Platform --> LinkGuard["SSRF 与 DNS 守卫 media/link-guard.ts"]
    Media --> LinkGuard
    Media --> Supervisor["本地模型托管 media/llama-supervisor.ts"]
    Dispatcher --> Markdown["文本转换 output/markdown.ts"]
    Replies --> Sensitive["敏感文本规则 sensitive.ts"]
    HostPlugin["插件总入口 dsh/plugin.mts"] --> HostBridge["DSH 启动插件 dsh/bridge.mts"]
    HostPlugin --> HostSession["DSH 宿主插件 dsh/session.mts"]
    HostBridge --> Ipc
    HostBridge --> SettingsApi["设置与管理 API dsh/settings-api.mts"]
    HostBridge --> Startup["SnowLuma 启动与凭据管理"]
    SettingsUi["设置页源码 dsh/settings/src/"] -.->|"build-settings-client.mjs"| SettingsBundle["dist/dsh/settings/client.js"]
    Mcp["MCP 入口 mcp-snowluma-safe.ts"] --> McpHandler["群回复处理 mcp-reply-tool.ts"]
    Platform -.-> Contracts["接口契约 core/contracts.ts"]
    DshHarness -.-> Contracts
    Agent -.-> Contracts
    Scheduler -.-> Contracts
    Dispatcher -.-> Contracts
    HostBridge -.-> HostTypes["宿主接口类型 dsh/host-types.mts"]
    HostSession -.-> HostTypes
```

- **核心解耦与 Harness 边界**：[src/core/contracts.ts](../../src/core/contracts.ts) 定义 `MessageBase`、`PlatformMessage`、`GroupRunMeta`、`ChatMessage`、`PromptRoute`、`PlatformPort`、`AgentPort` 与 `AgentHarness` / `HarnessStatus` 契约，保持零运行时外部依赖并避免 `core -> group` 反向依赖。`application.ts` 仅面向 `AgentHarness` 编排，DSH 专属的发现、认证、RPC、WS 与会话绑定均收口在 [src/agent/dsh-harness.ts](../../src/agent/dsh-harness.ts)，便于未来接入其他 Harness（如 AGY、Codex 等）。
- **群聊注意力与记忆子系统**：[src/group/coordinator.ts](../../src/group/coordinator.ts) 编排 L1 被动缓冲（[passive-buffer.ts](../../src/group/passive-buffer.ts)，含近期轻量图片引用保留与召回）、防抖批处理（[batcher.ts](../../src/group/batcher.ts)）、提示词路由（[prompt-routing.ts](../../src/group/prompt-routing.ts)）、OCO 计费回滚与记忆/主动开场生命周期；软唤醒评估、Embedding 原型缓存、群话题 EMA 与诊断轨迹由 [src/group/wake-evaluator.ts](../../src/group/wake-evaluator.ts) 独立负责；[src/group/memory-service.ts](../../src/group/memory-service.ts) 与 `cold-path.ts`、`memory-store.ts`、`member-store.ts`、`proactive-store.ts` 负责 L2 情景记忆、L3 群友印象卡与 L4 主动话题 Hook。
- **控制面与设置页**：[src/bridge.ts](../../src/bridge.ts) 与 [dsh/bridge.mts](../../dsh/bridge.mts) 通过类型化 IPC 契约（[src/core/bridge-ipc.ts](../../src/core/bridge-ipc.ts)）同步状态并代理 `diagnostics.snapshot` / `memory.inspect` / `memory.mutate`（透传校验错误类型）；设置页源码拆分为 `dsh/settings/src/` 下 6 个模块，经 `scripts/build-settings-client.mjs` 组装为 `dist/dsh/settings/client.js`。
- **数据目录与配置**：[src/config.ts](../../src/config.ts) 优先支持 `AMADEUS_HOME`，未设置时回退到 `DSH_HOME/amadeus/`。`record.ts` 与 `atomic-file.ts` 作为底层共享基础设施。

## 消息流向

```mermaid
flowchart LR
    Incoming["SnowLuma OneBot WS"] --> Decode["OneBot 编解码 onebot-codec.ts"]
    Decode --> Coord["群聊协调 coordinator.ts"]
    Coord -->|"主人审批/提问"| Interact["OwnerInteractions"]
    Coord -->|"直呼 / 软唤醒 / 主动开场"| Queue["全局单并发调度 scheduler/global.ts"]
    Queue --> Run["应用 runChat"]
    Run --> Enrich["媒体预处理管线 media/"]
    Enrich --> Policy["受众策略 AudiencePolicy"]
    Policy --> Harness["AgentHarness (默认 DshAgent)"]
    Harness --> Backend["后端 Agent 执行回合"]
    Backend -->|"主人回合完成"| Owner["收集文本并转换 Markdown"]
    Backend -->|"群会话调用工具"| Mcp["MCP qq_send_message"]
    Mcp -->|"本机 POST /reply"| Reply["校验凭据与敏感拦截"]
    Owner --> Output["OutputDispatcher"]
    Reply --> Output
    Output --> Send["SnowLuma OneBot HTTP"]
```

- **调度与合并**：主人对当前提问或审批的回答经 `OwnerInteractions` 直接交回后端，绕过聊天队列。调度器按会话 FIFO 执行，优先处理等待中的主人私聊；同群等待中的多条消息自动按 TTL 裁剪并合并，通过 `mergeGroupMeta()` 统一收口 `groupMeta`（`ttlMs`、`promptRoute`、`memoryContext`、`memberRoster`、`batchMessageIds`、`batchPassiveSeqs`、`softWakeChargeIds` 等）并按行去重。 [调度](../../src/scheduler/global.ts)
- **媒体与安全守卫**：L1 被动缓冲保留近期轻量图片引用（剥离内存字节），在引用回复或同发送者短窗口连发时最多自动召回 9 张图并复用统一媒体管线；图片通过魔数校验编码为纯 Base64（或走本地识图回调）；链接读取同时执行语法层 SSRF 拦截（含 IPv4/IPv6 全保留段与单标签主机名）与异步 DNS 解析校验（防 DNS Rebinding）。群回复凭据一次性签发并回收，回复端点拦截密钥、凭据、高置信度令牌与敏感路径前缀。 [被动缓冲](../../src/group/passive-buffer.ts) · [媒体管线](../../src/media/pipeline.ts) · [链接守卫](../../src/media/link-guard.ts) · [群回复端点](../../src/output/replies.ts)
- **回合执行与恢复**：未确认提交的主人私聊暂存在 `active-turn.json`；重启恢复时先探测后端历史与队列，避免重复提交，若确需补发则使用完整主人预算。在线投递遇到 `UncertainSubmission` 时采用两阶段等待（先确认启动，确认后保留完整回合预算）。所有等待均响应外层关闭 `AbortSignal`。 [回合执行](../../src/agent/turn-execution.ts) · [回合监听](../../src/agent/turn-watch.ts) · [回合跟踪](../../src/agent/turn-tracker.ts)

## 直接 I/O 边界

直接磁盘和网络 I/O 限于下表中的入口与适配器。所有状态写入按单写者边界并通过 `writeAtomicFile` 原子替换。

| 模块 | 允许直接执行的磁盘 I/O | 允许直接执行的网络 I/O |
| --- | --- | --- |
| [应用组装](../../src/application.ts) | 创建会话工作目录 | 启动群回复服务的回环监听 |
| [配置](../../src/config.ts)、[策略配置](../../src/config-settings.ts) | 原子读写本机 JSON 配置，清除遗留 `webUiPassword` 字段 | 禁止 |
| [日志](../../src/log.ts) | `bridge.ts` 启用后追加并轮转 `state/bridge.log` | 禁止 |
| [会话映射](../../src/agent/session-registry.ts)、[活跃回合存储](../../src/agent/active-turn.ts) | 由桥接进程原子读写各自的状态文件 | 禁止 |
| [群聊状态与记忆存储](../../src/group/) | `oco.ts`、`memory-store.ts`、`member-store.ts`、`proactive-store.ts` 原子读写 `state/` 下对应 JSON | 禁止 |
| [本地模型客户端与托管](../../src/media/embedding.ts)、[本地 VLM](../../src/media/local-vlm.ts)、[托管守护](../../src/media/llama-supervisor.ts) | 校验并拉起用户配置的本地 `llama-server` 可执行文件 | 调用配置的 OpenAI 兼容本地/远端 HTTP 接口 |
| [OneBot 适配器](../../src/platform/onebot.ts) | 读取 OneBot 接口返回的本地媒体缓存路径 | 通过 SnowLuma WebSocket 收消息，通过 OneBot HTTP 发消息与拉取媒体（含安全校验后的 302 重定向） |
| [DSH RPC](../../src/agent/rpc-client.ts)、[事件订阅](../../src/agent/event-stream.ts)、[宿主探测](../../src/agent/discovery.ts) | 禁止 | 本机 DSH 鉴权、HTTP RPC、`/api/remote.mux` WebSocket 订阅与严格特征校验的回环探测 |
| [群回复端点](../../src/output/replies.ts)、[MCP 入口](../../src/mcp-snowluma-safe.ts) | 禁止。MCP 通过配置模块取端口 | 回复端点处理回环 `POST /reply`。MCP 通过 stdio 接收工具调用并请求发送 |
| [Desktop 启动插件](../../dsh/bridge.mts) | 禁止 | 通过宿主服务取得启动地址，经父子进程 IPC 交接与控制转发 |
| [启动设置](../../dsh/startup-settings.mts)、[设置接口](../../dsh/settings-api.mts) | 宿主进程原子读写 `desktop-startup.json` | 设置接口处理 DSH 同源 + CSRF 请求 |
| [SnowLuma 启动与凭据](../../dsh/snowluma.mts)、[凭据管理](../../dsh/windows-credentials.mts) | 校验用户配置的已安装入口；调用 Windows 凭据管理器 | 调用本机 SnowLuma 控制台和 OneBot 接口 |
| [DSH 会话确认插件](../../dsh/session.mts) | 只读配置快照、会话映射与会话人格快照 | 在 DSH 宿主上注册 `POST /amadeus/session` |
| [人格设置](../../src/persona/settings.ts)、[人格存储](../../src/persona/storage.ts) | 仅限数据目录内的受限大小 UTF-8 读取（含 `realpath` 校验），原子保存 `last-good.json` 与会话快照 | 禁止 |
| [DSH 安装与迁移脚本](../../scripts/setup-dsh.mts)、[迁移脚本](../../scripts/migrate-dsh.mts) | 安装或迁移阶段使用 `cordis-yaml.ts` 无损读写 profile 补丁及备份 | 禁止 |

## 必须保持纯函数的逻辑

以下逻辑以显式输入决定返回值。禁止修改调用方传入的数据或共享状态，也禁止访问磁盘、网络、环境变量、系统时钟、随机源及日志。

| 职责 | 纯函数范围 |
| --- | --- |
| QQ 解码、会话标识与准入 | `decodeMessage()`、`decodeMessageBody()`、`classifyPlatformMessage()`、`makeConversationRef()`、`parseConversationKey()`。 [OneBot 编解码](../../src/platform/onebot-codec.ts) · [输入过滤](../../src/input/normalize.ts) · [会话标识](../../src/core/conversation.ts) |
| 配置与地址判断 | `validId()`、`presetFor()`、`isLoopbackBaseUrl()`、`isPrivateIp()`、`isPublicHttpUrl()`、`isDomainAllowed()`、`canReadLink()`。 [配置](../../src/config.ts) · [宿主探测](../../src/agent/discovery.ts) · [链接守卫](../../src/media/link-guard.ts) |
| 文本、图片与敏感判断 | `mdToPlain()`、`splitForQQ()`、`detectImageMediaType()`、`encodeDshImage()`、`detectSensitiveCategory()`、`isRecord()`、`hasCode()`。 [文本转换](../../src/output/markdown.ts) · [图片编码](../../src/media/image.ts) · [敏感文本规则](../../src/sensitive.ts) · [对象判断](../../src/record.ts) |
| 群聊特征与守卫 | `extractWakeFeatures()`、`scoreWakeFeatures()`、`isJunkMessage()`、`isSpamOrCommand()`、`isQuietHours()`、`isFishBurst()`、`resolveEffectiveMode()`。 [特征打分](../../src/group/features.ts) · [群聊守卫](../../src/group/guards.ts) · [OCO](../../src/group/oco.ts) |
| DSH 事件解析、IPC 与交互转换 | `sessionFrame()`、`sessionSnapshot()`、`waterfall()`、`parseBridgeStatus()`、`parseBridgeControlRequest()`、`parseBridgeControlResponse()`、`ownerRequest()`。 [事件解析](../../src/agent/events.ts) · [IPC 契约](../../src/core/bridge-ipc.ts) · [交互转换](../../src/agent/interaction.ts) |
| 调度合并与策略 | `coalesceGroupMessages()`、`createAudiencePolicies()`。 [调度](../../src/scheduler/global.ts) · [受众策略](../../src/core/audience-policy.ts) |
| 人格和历史摘录 | `composePersona()`、`summarizeHandoff()`、`attachHandoff()`、`attachHandoffContent()`。 [场景组装](../../src/persona/profile.ts) · [历史摘录](../../src/persona/handoff.ts) |
