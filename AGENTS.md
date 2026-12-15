# Amadeus
- 仓库维护 QQ 与 Agent Harness（当前默认 DSH，通过 `AgentHarness` 契约解耦）之间的桥接与群聊策略。启动、配置与验证步骤见 README.md。
- 开工前检查 `git status --porcelain`、`git worktree list` 和当前分支。每个工作树同一时间只允许一个写者。
- 群聊、主人私聊分别绑定独立会话。群聊只能通过受限 MCP 工具向本群回复文本；本机权限和审批仅属于主人私聊。
- 配置、会话记录、记忆与凭据属于本机数据（默认 `$DSH_HOME/amadeus` 或 `$AMADEUS_HOME`）。日志使用固定事件描述，避免记录 QQ 号、消息和令牌。
- 设置页前端源码位于 `dsh/settings/src/`，由 `npm run build` 组装输出至 `dist/dsh/settings/client.js`，不要直接编辑构建产物。
- 使用临时 `AMADEUS_HOME` / `DSH_HOME`、合成账号与本地模拟端点验证消息链路。连接真实 QQ、改动宿主权限、添加依赖、删除用户数据及发布前，与用户确认。
