# 能力边界

| 消息来源 | 当前实现 |
| --- | --- |
| 主人私聊 | 由 `ownerQQ` 识别，进入直连会话。桥接为该会话排队设置 DSH 权限，默认请求 `danger-full-access`。主人私聊有单独的出站处理分支。 |
| QQ 群 | 来源分类后，桥接检查群黑名单和白名单。群名单为空时取 `allowAllWhenEmpty`，示例配置为 `false`。群聊使用受限的 QQ 预设。 |
| 其他私聊 | 来源分类为 `drop`，调度侧的 `isSessionAllowed` 会拒绝。入站侧的 `conversationMode` 却将它映射成 `chat`，`modeAllowed` 随后读取旧私聊白名单及空名单选项。因此“所有其他私聊一律在入口丢弃”只描述了设计意图。 |

群信息查询 `ensureGroupMeta` 发生在准入判断前，因此被拒绝的群也可能触发元数据查询。以上结论来自 [channel.js](../../src/channel.js) 和 [bridge.js](../../src/bridge.js) 的调用顺序。

SnowLuma 由使用者单独安装和登录。桥接、插件和 QQ MCP 工具在本机运行，模型及可选语音服务的数据去向取决于所配置的服务。账号凭据和状态文件的处理见[安全说明](../../SECURITY.md)。
