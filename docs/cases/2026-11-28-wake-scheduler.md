# 唤醒调度器

群聊参与策略给出唤醒原因后，桥接调用 `wakeScheduler.schedule`。调度器按会话合并候选原因，每个原因记住最近一次触发它的消息序号。窗口结束时，在仍未读的候选中选择优先级最高的一项交给 `dispatchWakePrompt`。投递队列携带这个序号，离线恢复时也会复查。暂停、会话准入、普通发言冷却与额度仍在实际投递路径检查。

DSH 正忙时暂存候选。回合结束调用 `wakeScheduler.onTurnEnd`，一次处理所有暂存项。过去只处理队首，且把任何更新的未读消息都算作旧点名仍有效，可能遗留待处理项或重复回应。现在消息触发检查自己的序号，潜水到期和回复检查按各自的定时器语义恢复。

## 发布交接

重启 QQ 桥接加载调度器。群聊入站和 DSH 回合结束共用此模块。运行 `npm run build:bridge`、`node scripts/test-group-participation.mjs`、`npm run test:regressions`、`npm run test:audit` 和 `node scripts/test-release-manifest.mjs`。模拟后端验证同群概率唤醒升级为主人点名只投递一次、已读点名跳过、仍未读的点名补一次。回滚时依次撤销清单与实现提交。
