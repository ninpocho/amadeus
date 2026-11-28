# 架构与消息流

| 组件 | 职责与代码入口 |
| --- | --- |
| SnowLuma | 外部 QQ 运行时，通过 OneBot 提供事件和发送动作。[连接配置](../../src/snowluma-conn.js) |
| SurfCore 桥接进程 | `npm start` 启动桥接。QQ 事件回调、会话映射、唤醒、HTTP 路由、出站检查都在[桥接入口](../../src/bridge.js)。 |
| DSH 宿主和插件 | DSH 执行 agent 回合，插件提供设置并应用会话权限。[DSH 客户端](../../src/dsh-client.js) · [插件注册](../../plugins/surfcore/cordis.patch.yml) |
| QQ MCP 工具 | DSH 通过 stdio 调用工具。群聊 agent 的发送工具把请求交给桥接，再由桥接调用 SnowLuma。[工具实现](../../src/mcp-snowluma-safe.js) |

## 跟一条群消息

1. 在桥接入口搜 `onGroupMessage`。回调排除账号自己的消息，把群号和事件交给 `handleIncoming`。
2. `handleIncoming` 生成会话键，检查准入和发言人，再解析消息段。群号决定会话归属，发言人和引用信息用于理解消息。
3. 群聊唤醒后，`ensureSession` 取得或创建 DSH 会话，桥接提交 prompt。DSH 通过事件流报告回合进展。
4. agent 调用发送工具时，桥接检查目标并请求 SnowLuma 发送。DSH 回合结束和 QQ 发送回执分别来自两个进程，排查重复或漏发时应分别核对。

## 维护时容易混淆的边界

当前桥接仍有自动轮换和通用会话重置路径。下一阶段将群聊上下文压缩交给 DSH，主人私聊重置后从空白回合开始。契约、迁移入口与验收见[QQ 会话生命周期](SESSION-LIFECYCLE.md)。

- `group` 表示消息来自群。这个分类本身不会检查群白名单。主人私聊与群聊沿用的内部模式名分别是 `closed-agent` 和 `reserved2`。[来源分类](../../src/channel.js) · [准入边界](BOUNDARIES.md)
- 桥接把待应用的会话权限写进 `session-permissions.json`，插件定时读取并更新 DSH。两端都会改写同一份 JSON；如果读写交错，旧快照可能覆盖刚加入的请求。排查权限时需要同时看桥接写入和宿主应用两个步骤。[插件队列](../../plugins/surfcore/lib/session-permission-queue.js)
- `enqueueForRetry` 以提示文本判断是否已在重试队列中。两条内容相同、实际独立的消息可能只留下一个待重试项。[桥接实现](../../src/bridge.js)
