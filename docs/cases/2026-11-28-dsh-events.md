# DSH 事件分发与断线恢复

QQ 桥接用 `dsh-event-stream.ts` 顺序读取 DSH 事件，交给 `dsh-event-handler.ts` 分发。把整段循环平移会保留原有的异常边界：单个会话处理失败，所有会话的临时状态都被清空。现在失败记录在控制台活动和桥接日志中，同一连接继续处理下一帧。流正常关闭或读取中断后，桥接清理回合、摘要静默名额和唤醒及等待租约，按原有间隔重连。DSH 客户端负责重新订阅。

快照里的模型用量和在途回合分别恢复。实时事件先记账，映射到 QQ 的回合沿用工具记录、回合保护与收尾流程。提问和审批共用会话归属检查。黑话学习通过 `learner-turns.ts` 管理自己的收集器、等待者和退役过程。

## 发布交接

影响 QQ 桥接进程。重启桥接后生效。使用 `npm run build:bridge`、`npm run test:regressions`、`npm run test:audit` 和 `node scripts/test-release-manifest.mjs` 验证。模拟事件覆盖单帧失败、断线清理、在途恢复与历史回复去重。回滚时依次撤销本阶段清单与实现提交。
