# Amadeus

本地 QQ 桥接与群聊代理插件，通过 SnowLuma（OneBot）将 QQ 接入后端 Agent Harness（当前默认 DSH Desktop）。

当前默认适配 Windows（DSH Desktop 插件与 SnowLuma 托管启动依赖 Windows；核心桥接基于标准 Node.js 与 OneBot 接口）。

## 核心特性

- **主人私聊**：支持文字与图片输入，可使用本机工具，并在 QQ 内直接完成审批与提问交互。
- **授权群聊**：支持多档位发言策略、群聊记忆与成员印象、主动发起话题，以及近期群聊图片上下文召回（先发图再 `@` 或引用图片）；每群独立会话且仅允许通过受限工具回复纯文本。
- **本机可控**：内置 DSH Desktop 设置页与诊断控制台，支持托管启动 SnowLuma，配置与记忆数据全部保存在本机。

## 快速开始

**前置条件**：Windows · DSH Desktop `0.2.2-rc.5+`（兼容 `0.3.0`） · Node.js `22.13+` · 已启用 OneBot HTTP/WS 的 SnowLuma

1. **构建插件包**
   ```powershell
   npm ci --include=dev
   npm pack --pack-destination build
   ```
2. **创建配置**
   将 [config.example.json](config.example.json) 复制为 `%USERPROFILE%\.dsh\amadeus\config.json`，填写 `ownerQQ`、`allow.groups` 与 `snowluma` 连接信息（完整字段与自定义目录见[配置与运维手册](doc/runbooks/configuration-and-ops.md)）。
3. **安装启用**
   在 DSH Desktop 中进入 **插件 → 添加插件**，选择 `build/amadeus-desktop-0.1.0.tgz` 安装并启用；随后可在 **设置 → Amadeus** 或左上角控制台管理策略与运行状态。

## 文档

| 文档 | 内容 |
| --- | --- |
| [配置与运维手册](doc/runbooks/configuration-and-ops.md) | 完整配置项、SnowLuma 托管启动、升级迁移、日志与排障 |
| [群聊策略与记忆指南](doc/runbooks/group-chatting.md) | 四档位发言模式、OCO 控频、L1–L4 记忆分层、图片召回与主动话题 |
| [人格与场景指南](doc/runbooks/persona-and-scenes.md) | `persona.json` 配置、角色底座与私聊/群聊场景、换会话摘要 |
| [架构总览](doc/architecture/overview.md) | 模块依赖、`AgentHarness` 契约、群聊注意力与 I/O 边界 |
| [DSH 协议笔记](doc/protocols/dsh-0.2.md) | DSH `0.2.2+` / `0.3.0` 实测接口约定与兼容边界 |

## 开发

```powershell
npm run typecheck   # 类型检查
npm run build       # 构建 dist/ 与设置页脚本
npm test            # 运行单元测试
```

## 许可证

MIT License · 详见 [LICENSE](LICENSE)。
