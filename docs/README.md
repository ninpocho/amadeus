# SurfCore 文档

SurfCore 把 QQ 接入 DeepSeek Harness（DSH）：SnowLuma 收发 QQ 消息，本地桥接按来源分流，DSH 插件提供设置界面并配置 agent 会话。

> **文档政策**：`docs/` 只保留**当前有效**的说明。过时、错误、已被取代的内容直接删除，不归档、不建历史目录。
> 模块级文档（bridge 拆分后的模块说明）等重构完成后再按新结构重写；重构期间不维护半成品文档。

## 按任务找文档

| 要做的事 | 从这里开始 |
| --- | --- |
| 安装、配置账号/群、连 SnowLuma | [安装指南](guides/INSTALL.md) · [DSH 端安装](guides/DSH_SETUP.md) · [SnowLuma 排错](guides/SNOWLUMA_TROUBLESHOOT.md) |
| 让 DSH 自己装 | [交给 DSH 的安装说明](guides/AGENT-INSTALL-PROMPT.md) |
| 读懂一条消息怎么收发 | [架构与消息流](guides/ARCHITECTURE.md) |
| 查群聊压缩、主人私聊重置 | [QQ 会话生命周期](guides/SESSION-LIFECYCLE.md) |
| 核对私聊 / 群聊 / 本机工具权限 | [能力边界](guides/BOUNDARIES.md) · [安全基线](guides/SECURITY_BASELINE.md) · [权限清单](guides/PERMISSIONS.md) · [SECURITY.md](../SECURITY.md) |
| 角色、记忆、语音、目的机制 | [角色人格](guides/CHARACTER_PERSONA.md) · [记忆卡](guides/MEMORY_CARD.md) · [向量记忆](guides/VECTOR_MEMORY.md) · [Embedding 包](guides/EMBEDDING_PACKS.md) · [语音子系统](guides/SUBSYSTEM-VOICE.md) · [目的机制](guides/PURPOSE_OUTREACH.md) · [对话收尾](guides/CONVERSATION_CLOSURE.md) · [QQ 会话身份与内容来源需求规格](guides/CROSS_PLATFORM_IDENTITY.md) |
| 控制台、账单、Token | [控制台离线测试](guides/CONSOLE-UI-TESTING.md) · [Token 看板](guides/TOKEN_USAGE_CONSOLE.md) · [账单文件](guides/BILLING.md) |
| 维护代码 | [数据与配置](guides/DATA-AND-CONFIG.md) · [工具面与 preset](guides/AGENT-TOOLS-AND-PRESETS.md) · [版本管理](guides/VERSIONS.md) · [报错规范](guides/ERROR-REPORTING.md) · [已知坑](PITFALLS.md) · [目录地图](FOLDER_MAP.md) |
| 查最近的修复记录 | [案例目录](cases/README.md) · [控制台白名单保存](cases/2026-11-29-console-allowlist.md) · [人格主卡与场景](cases/2026-11-29-persona-core-scenes.md) |

## 写文档的规矩

1. 行为变了就改对应 guide；只写当前代码怎么做，不写“以前怎么做过”。
2. 修 bug / 加功能写一份 `docs/cases/YYYY-MM-DD-<slug>.md`（模板见 [`cases/_TEMPLATE.md`](cases/_TEMPLATE.md)），并在 [`cases/README.md`](cases/README.md) 登记。
3. 发现文档过时就**直接改或删**；不要保留“历史档案”章节。
