# QQ 文本回复的审计与补发

HTTP 入口迁移后，请从 [http.ts](../../src/bridge/http.ts) 阅读调用者识别、请求体限制和方法/路径匹配。[text-routes.ts](../../src/bridge/text-routes.ts) 在五条 POST 路由旁声明允许的调用方式，处理参数和 HTTP 响应。bridge.js 中的 sendToolText 接收已解析的命令和凭据，负责目标授权、额度和发送结果结算。未迁移的端点继续使用原处理函数。

本阶段交接：重启 QQ 桥接后生效。运行 npm run test:regressions，通过本地 HTTP 检查目标绑定、部分成功时的额度和状态接口。回滚本阶段代码及对应安装清单即可恢复上一版路由。

自动回复、控制台文本发送和五条文本工具路由共用发送逻辑。维护时从 bridge/text-routes.ts 的参数解析读起，随后看 bridge/qq-send.ts 的整批审计与发送顺序，最后看 bridge/onebot-client.ts 的一次 HTTP 请求。以上模块均在 src 下。bridge.js 提供会话权限、记忆和限额的运行时状态。

整批内容通过审计后才发送第一条。有效会话令牌和控制台令牌触发整批拦截。主人私聊的其他敏感文本可原样发送，审计和记忆使用脱敏副本。无法逐条安全脱敏的跨消息片段以星号记录。

每条消息首次失败或回执未知时等待 7 秒。再次发送前核对会话与权限。第二次仍未确认或发送资格撤销时结束该批，后续条目标记为未尝试。未知回执可能对应实际已发送的消息，因此占用一次额度，只有确认成功的消息写入记忆。操作结果按原消息顺序返回。启动时报告旧 outbox 的条数，留给操作者核对原文件。

交接时重启 QQ 桥接并重新加载 SnowLuma MCP 工具进程。运行 npm run build:bridge、npm run test:regressions、npm run test:audit 和 node scripts/test-release-manifest.mjs 验证。模拟网关覆盖重试、撤权与记忆脱敏。回滚时一起恢复本次代码和安装清单，恢复旧版本前先核对旧 outbox 中可能重新补发的内容。
