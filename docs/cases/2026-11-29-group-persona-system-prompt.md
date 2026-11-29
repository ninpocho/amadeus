# QQ 人格统一接入 DSH system prompt

## 现象与原因

桥接曾在群聊唤醒和主人私聊来信中重复提交人格正文。新会话由 DSH 先创建，桥接随后才拿到会话 ID 并建立 QQ 映射，因此 DSH 需要在组装提示词时查询映射。

## 实现

SurfCore 在 DSH 宿主注册一个 section，组装时按当前 agent 的会话 ID 查找唯一映射。群聊核对准入和预设，私聊核对当前主人和会话策略。两条通道共用主卡渲染，私聊可通过 `persona.scenes/qq-private.md` 补充内容。桥接仍在每轮提供记忆、管理员规则、语音状态和消息上下文。工具查询使用相同的人格渲染。[角色人格](../work/CHARACTER_PERSONA.md)

桥接先保存会话映射，再向本机宿主确认 section 就绪。映射写入或就绪检查失败时，群聊唤醒和主人私聊来信进入重试队列，主动联系等内部调用收到投递失败。更新或回滚时成对替换 QQ 桥接与 SurfCore 插件，并重启桥接和 DSH。

## 验证

运行 `npm run build:bridge` 和 `node scripts/test-persona-wake-injection.mjs`。夹具覆盖首轮映射落盘、写入失败重试、机器模式预设、私聊补投顺序、重置后的记忆边界、重复映射、撤权和工具查询。真实 DSH 桌面环境中，用群聊和主人私聊分别检查首轮、重启和压缩后的 system 节点与 user 消息，并用普通 DSH 会话验证隔离。
