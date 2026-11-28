# DSH 回合收尾与通道命名

QQ 桥接收到匹配的 `turn/end` 后，由 `turn-tracker.ts` 交出文本、结束原因和发送工具回执，`turn-completion.ts` 决定如何收尾。先记目的回执，后台摘要回合到此结束。普通回合先通知唤醒调度器，再处理输出。模型主动输出 `[SILENT]` 也会通知调度器。发送工具已经成功时跳过自动转发。普通群聊文本只记内部活动，主人私聊文本通过静默检查后发送。错误按通道记录或通知主人，中止事件向会话报告停止。

旧代码把一代仿真称为 `reserved`，二代称为 `reserved2`。提交 `884bf19` 将路由改为按消息来源判断。业务判断现在使用 `group`、`owner-private`、`drop`。直接改写已存会话指纹会触发会话退役，因此在指纹和兼容提示词入口保留旧值，省去数据迁移。

## 发布交接

影响 QQ 桥接。重启 QQ 桥接后生效。验证命令为 `npm run build:bridge`、`npm run test:regressions`、`npm run test:audit`、`node scripts/test-release-manifest.mjs`。回归测试模拟 DSH 回执和 QQ 输出。回滚时依次撤销本阶段的清单和实现提交。
