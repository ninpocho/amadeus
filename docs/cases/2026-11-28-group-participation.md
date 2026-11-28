# 群聊参与策略

实时群消息进入未读后，桥接调用 `src/conversation-policy/group-participation.ts`。主人点名必回且免额度，唤醒黑名单成员只提供上下文，其他人点名在额度内必回。普通消息按同群最近五分钟的普通发言数抽取，第一条默认 20%，之后每条增加 5 个百分点。只有显式 @ 机器人算点名。历史消息、拍一拍和启动积压只提供上下文。

每群按本地自然日默认有十轮发言。成功发送后按唤醒回合记一次额度，清空窗口并从最后一次成功发送冷却三十分钟。群状态随 social-v2 状态保存。静默模式、暂停、通道准入和出站内容检查继续由桥接执行。

在 config.json 的 socialV2 下配置 groupParticipation。wakeBlacklist 是跨群使用的 QQ 号列表。groups 的键为群号字符串，概率字段以百分数填写。例如：

```json
{
  "dailyLimit": 10,
  "wakeBlacklist": ["10001"],
  "initialPercent": 20,
  "incrementPercent": 5,
  "groups": { "12345": { "initialPercent": 10, "incrementPercent": 2 } }
}
```

## 交接

重启 QQ 桥接读取配置。用 `node scripts/test-group-participation.mjs` 验证概率、黑名单、点名合并和发言结算。发布前核对完整审计、桥接回归及安装清单。回滚时撤销本阶段的清单和实现提交。
