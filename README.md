# Amadeus

Windows 本地的 QQ 与 DSH 文本/图片桥接插件（**Amadeus**）。SnowLuma 负责 OneBot 收发，DSH 运行会话与工具：

- **主人私聊**：可使用 DSH 本机工具，并在 QQ 内直接回答提问、批准或拒绝工具操作，支持文字与图片输入。
- **授权群聊**：仅在白名单群明确 `@机器人` 时唤醒；每群独立会话，通过受限 MCP 工具向原群回复一条纯文本。

## 快速安装

1. **准备环境与打包**
   - 准备 Windows 版 DSH Desktop `0.2.2-rc.5` 或更新版本、已启用 OneBot HTTP 和 WebSocket 的 SnowLuma，以及 Node.js `22.13+`。
   - 在仓库根目录执行：
     ```powershell
     npm ci --include=dev
     npm pack --pack-destination build
     ```
2. **创建配置文件**
   - 将 [config.example.json](config.example.json) 复制到 `%USERPROFILE%\.dsh\amadeus\config.json`（使用自定义 `DSH_HOME` 时放到 `$DSH_HOME\amadeus\config.json`）。
   - 至少填写 `ownerQQ`、`allow.groups` 以及 `snowluma` 的 `wsUrl`、`httpUrl`、`accessToken`（WebSocket 若有独立令牌则填 `snowluma.wsToken`）。
3. **安装并启用插件**
   - 打开 DSH Desktop，在 **插件 → 添加插件** 中选择本地包 `build/amadeus-desktop-0.1.0.tgz` 安装并启用。
   - 启用后在 **插件 → 已安装 → Amadeus** 查看用法和人格配置路径，在 **设置 → Amadeus** 调整策略与管理 SnowLuma，或点击主界面左上角 **Amadeus** 图标打开控制台。

## 常用开发命令

```powershell
npm run typecheck   # TypeScript 类型检查
npm run build       # 清理并编译到 dist/
npm test            # 运行全部单元测试（node:test）
```

## 文档导航

- **配置与运维手册**：[doc/runbooks/configuration-and-ops.md](doc/runbooks/configuration-and-ops.md)（完整配置项、随 Desktop 启动 SnowLuma、旧版升级迁移、非 Desktop 入口、日志排查与验收）
- **人格与场景指南**：[doc/runbooks/persona-and-scenes.md](doc/runbooks/persona-and-scenes.md)（`persona.json`、Markdown 角色底座与群/私聊场景、换会话摘要机制）
- **架构总览**：[doc/architecture/overview.md](doc/architecture/overview.md)（模块依赖、消息流向、直接 I/O 边界与纯函数约束）
- **DSH 协议笔记**：[doc/protocols/dsh-0.2.md](doc/protocols/dsh-0.2.md)（DSH `0.2.2-rc.5+` 实测协议约定与兼容边界）

## 许可证与致谢

Amadeus 独立维护，采用 MIT 许可。感谢 Surfcore 提供的实现和经验。[Surfcore](https://github.com/Mieksido/surfcore) · [MIT 许可与历史版权声明](LICENSE)

DSH、SnowLuma 及 npm 依赖各自适用其许可。Amadeus 使用 Node.js 的 WebSocket 和 HTTP 客户端与独立运行的 SnowLuma 的 OneBot 接口通信。
