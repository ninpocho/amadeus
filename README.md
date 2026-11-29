# Amadeus

Amadeus 把 QQ 接入 DeepSeek Harness（DSH）。SnowLuma 收发 QQ 消息，本地桥接按来源分流，DSH 插件提供设置界面并配置 agent 会话。本项目基于 [Mieksido/surfcore](https://github.com/Mieksido/surfcore)，沿用 [MIT 许可](LICENSE)。[English](README.en.md)

为兼容已有安装，DSH 插件包名、数据目录和部分接口仍使用 `surfcore`。`dist/` 中的旧安装器和强制更新提示词属于上游历史产物，请使用下方安装指南安装 Amadeus。

| 项 | 值 |
| --- | --- |
| 版本 | `0.8.9` |
| 目标 DSH | `0.2.1-rc.2` 或更新 |

## 使用

在 Windows 上准备 Node.js 22.13 或更新版本、DSH 和已登录 QQ 的 SnowLuma，然后按[安装指南](docs/manuals/INSTALL.md)配置。主人私聊可以使用本机工具；群聊使用 QQ 预设，按唤醒规则参与对话。群名单和权限细节见[能力边界](docs/standards/BOUNDARIES.md)。

## 语音

AI 发语音默认关闭；在设置页「语音」与工具开关里打开后，模型可通过 `qq_send_voice`、`qq_list_voices` 使用语音。语音引擎是可选安装包，见[语音子系统](docs/work/SUBSYSTEM-VOICE.md)。

## 维护

从[架构与消息流](docs/architecture/ARCHITECTURE.md)开始阅读代码。配置样例在 [config.example.json](config.example.json)，本机令牌与聊天数据的处理见 [SECURITY.md](SECURITY.md)。离线审计使用 `npm run test:audit`，协议或桥接改动另跑 `npm run test:regressions`。角色、记忆、语音和排障资料见[文档索引](docs/README.md)。
