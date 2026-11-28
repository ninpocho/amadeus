# CHANGELOG

本项目是基于 [Mieksido/surfcore](https://github.com/Mieksido/surfcore)（MIT）的公开 fork。
这里只记录 **fork 之后**的改动；上游历史见上游仓库。

## [0.8.9] — 2026-11-28

- 公开版基线：QQ 消息按来源分流——主人私聊走全权限会话，白名单群走只读/受限聊天，其余私聊丢弃。
- 移除 B站、桌宠、Minecraft 等上游扩展与全局运行模式；只保留 QQ 桥接 + DSH 插件。
- 文档收敛为单一当前文档集：删除上游历史、过时交接和旧模块文档；`AGENTS.md` 精简，不再要求通读历史档案。
