# SurfCore 文档

SurfCore 把 QQ 接入 DeepSeek Harness（DSH）：SnowLuma 收发 QQ 消息，本地桥接按来源分流，DSH 插件提供设置界面并配置 agent 会话。

> **文档政策**：`docs/` 只保留**当前有效**的说明。过时、错误、已被取代的内容直接删除，不归档、不建历史目录。
> 模块级文档（bridge 拆分后的模块说明）等重构完成后再按新结构重写；重构期间不维护半成品文档。

## 文档分类

- `manuals/`：安装、配置、排错和维护操作。
- `architecture/`：系统行为、数据与接口参考；模块文档待重构完成后按新结构重写。
- `standards/`：权限、安全及工程约束。
- `work/`：待核实的功能设计、缺陷、方案和实施进度；闭环后删除或整理为稳定文档。现有文档按主要用途归类，内容尚需逐篇核实。

## 按任务找文档

| 要做的事 | 从这里开始 |
| --- | --- |
| 安装、配置账号/群、连 SnowLuma | [安装指南](manuals/INSTALL.md) · [DSH 端安装](manuals/DSH_SETUP.md) · [SnowLuma 排错](manuals/SNOWLUMA_TROUBLESHOOT.md) |
| 让 DSH 自己装 | [交给 DSH 的安装说明](manuals/AGENT-INSTALL-PROMPT.md) |
| 读懂一条消息怎么收发 | [架构与消息流](architecture/ARCHITECTURE.md) |
| 查群聊压缩、主人私聊重置 | [QQ 会话生命周期](architecture/SESSION-LIFECYCLE.md) |
| 核对私聊 / 群聊 / 本机工具权限 | [能力边界](standards/BOUNDARIES.md) · [安全基线](standards/SECURITY_BASELINE.md) · [权限清单](standards/PERMISSIONS.md) · [SECURITY.md](../SECURITY.md) |
| 角色、记忆、语音、目的机制 | [角色人格](work/CHARACTER_PERSONA.md) · [记忆卡](work/MEMORY_CARD.md) · [向量记忆](work/VECTOR_MEMORY.md) · [Embedding 包](work/EMBEDDING_PACKS.md) · [语音子系统](work/SUBSYSTEM-VOICE.md) · [目的机制](work/PURPOSE_OUTREACH.md) · [对话收尾](work/CONVERSATION_CLOSURE.md) · [QQ 会话身份与内容来源需求规格](work/CROSS_PLATFORM_IDENTITY.md) |
| 控制台、账单、Token | [控制台离线测试](manuals/CONSOLE-UI-TESTING.md) · [Token 看板](architecture/TOKEN_USAGE_CONSOLE.md) · [账单文件](architecture/BILLING.md) |
| 维护代码 | [数据与配置](architecture/DATA-AND-CONFIG.md) · [工具面与 preset](work/AGENT-TOOLS-AND-PRESETS.md) · [版本管理](manuals/VERSIONS.md) · [隐私检查](manuals/PRIVACY.md) · [报错规范](standards/ERROR-REPORTING.md) · [已知坑](PITFALLS.md) · [目录地图](FOLDER_MAP.md) |
| 查最近的修复记录 | [案例目录](cases/README.md) · [控制台白名单保存](cases/2026-11-29-console-allowlist.md) · [人格主卡与场景](cases/2026-11-29-persona-core-scenes.md) · [QQ 人格统一接入 DSH](cases/2026-11-29-group-persona-system-prompt.md) · [退役 QQ 收藏表情库](cases/2026-11-29-retire-sticker-library.md) · [Windows 桥接启动竞争](cases/2026-11-29-windows-bridge-lock.md) |

## 写文档的规矩

1. 行为变了就更新对应文档；只写当前代码怎么做，不写“以前怎么做过”。
2. 修 bug / 加功能写一份 `docs/cases/YYYY-MM-DD-<slug>.md`（模板见 [`cases/_TEMPLATE.md`](cases/_TEMPLATE.md)），并在 [`cases/README.md`](cases/README.md) 登记。
3. 发现文档过时就**直接改或删**；不要保留“历史档案”章节。
