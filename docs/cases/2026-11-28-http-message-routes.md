# HTTP 消息读取与已读确认

控制台和 DSH 工具经公共 HTTP 入口访问 snapshot、unread、recent、mark-read。四条路由原来分别解析参数并重复检查会话令牌、模式和工具开关。现在由 `src/bridge/message-routes.ts` 集中处理，桥接在启动时传入读取和确认函数。已读确认还会更新唤醒配置，因此状态变更继续由拥有会话状态的桥接执行。

读取快照和控制台浏览都保留当前模型水位。模型分页读取未读或近期消息后，可以确认已经展示的连续消息。携带旧水位的确认会留下之后到达的消息。省略水位的旧调用仍可清空未读。沉睡前观察未完成时，确认接口返回原有的等待提示。

## 发布交接

影响 QQ 桥接的消息查询和已读确认接口，重启桥接加载。验证命令为 `npm run build:bridge`、`node scripts/test-token-economy.mjs`、`npm run test:regressions`、`npm run test:audit` 和 `node scripts/test-release-manifest.mjs`。快照新增本地 HTTP 回归，覆盖指定窗口读取及读取后越过模型水位的确认。QQ 和 DSH 使用测试替身。回滚时先撤销安装清单提交，再撤销本批路由提交。
