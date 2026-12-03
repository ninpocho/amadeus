# Amadeus

Windows 本地的 QQ 文本桥接。SnowLuma 负责收发，DSH 运行会话。主人私聊可以使用现有 DSH 本机工具并在 QQ 回答提问、批准或拒绝操作。获准的群只在明确 @ 机器人时唤醒，每群独立会话，每次点名可向原群回复一条文本。

## 运行时结构

平台接入（`src/platform/`）连接 SnowLuma 并解析 OneBot 消息。输入处理（`src/input/`）决定消息是否进入会话，并将主人对审批和提问的回答交回当前回合。调度（`src/scheduler/`）为每个会话维护 FIFO 队列。Agent 适配器（`src/agent/`）管理 DSH 会话、事件订阅和回合完成。输出（`src/output/`）负责文本转换、群回复凭据和平台回执。`src/application.ts` 组装各层。

一个桥接实例同时执行一个聊天回合。当前回合结束后优先取主人私聊，其余消息按到达顺序执行。每个会话最多保留 `queueLimit` 条等待消息，默认 20。队列满时淘汰本会话最早的一条。等待队列保存在内存，重启后清空。

## 安装与启动

1. 准备 Node.js 22.13+、DSH 和已登录的 SnowLuma，打开 OneBot WebSocket 与 HTTP 接口。
2. 在仓库根目录运行 `npm ci --include=dev`。安装过程会编译 TypeScript 到 `build/`。首次安装将 `config.example.json` 复制为 `config.json`。升级时沿用原文件。设置 `ownerQQ`、`allow.groups` 和 SnowLuma 地址。HTTP 令牌填入 `snowluma.accessToken`，WebSocket 令牌填入 `snowluma.wsToken`，两个端点使用同一令牌时也要分别填写。
3. 从旧版迁移时，先停止旧桥接。使用干净的 DSH profile，或在原 profile 中停用旧桥接插件并移除旧的 QQ 和搜索 MCP 注册项。保留原配置和聊天记录。
4. Desktop 用户先停止手动启动的桥接，再运行 `npm run setup:dsh -- desktop` 并完全重启 DSH Desktop。Desktop 会使用当次启动的回环地址和 DSH 签发的凭据自动启动桥接。修改桥接配置后重启 Desktop。
5. 使用其他 profile 时，运行 `npm run setup:dsh -- <profile>` 并重启 DSH。手动运行 `npm start` 时，桥接按顺序读取 `DSH_LAUNCH_TOKEN`、DSH 地址中的 `token` 查询参数、`dsh.authToken`。地址优先取 `DSH_WEB_URL`，其次取 `dsh.baseUrl`，Windows 可探测运行中的本机 DSH。令牌或配置变更后重启桥接。

安装脚本更新选定 profile 的 `cordis.patch.yml`，并将原补丁备份到 `~/.dsh/_backups/amadeus/<profile>/`。升级和移动仓库后重新注册，使宿主加载 `build/` 中的入口。旧配置的 `consolePort` 仍可指定桥接监听端口。

### 随 Desktop 启动 SnowLuma

在本机 `config.json` 的 `snowluma` 里填写 `botQQ`（机器人账号）、`installDir`（已安装的 Windows 版 SnowLuma 目录）、`webUiUrl`（控制台回环地址，默认 `http://127.0.0.1:5099`）和 `webUiPassword`（控制台登录密码）。机器人与主人使用不同账号。已有安装运行 `npm run build` 和 `npm run setup:dsh -- desktop` 后完全重启 Desktop。

打开 **设置 → Amadeus**，开启「随 DSH 启动 SnowLuma」。开关默认关闭，启用后立即尝试连接并记住选择。以后登录机器人 QQ 后打开 DSH Desktop，等待页面显示 OneBot 已连接。适配器按 SnowLuma 2.4.2 的控制台接口匹配唯一机器人进程，并通过 OneBot HTTP 核对账号。控制台要求二次验证时，请手动登录控制台并连接机器人。完成首次改密或协议确认后，可以在 Amadeus 设置页重试。

运行中的 SnowLuma 会被复用。关闭开关会取消本次等待并停用后续自动启动，SnowLuma 进程由用户在控制台管理。控制台密码保存在本机配置，页面状态仅显示连接结果。

桥接源码位于 `src/`，DSH 插件位于 `dsh/`，安装脚本位于 `scripts/`。修改后运行 `npm run typecheck` 和 `npm run build`，再重启受影响的进程。

## 数据与回滚

桥接在 `state/text-sessions.json` 保存会话映射，在 `state/active-turn.json` 保存执行中的回合标识。重启时优先等待该回合结束，宿主快照也可确认已知回合的结束状态。如果宿主无法确认上一回合是否执行或已结束，后续消息会继续排队。确认 DSH 中该回合已结束后，可停止桥接，将 `active-turn.json` 移至本机备份目录，再启动桥接。

首次启动可接回唯一且权限匹配的旧主人会话。旧群的历史留在 DSH，新群会话使用文本专用预设。回退到上一个精简版可使用 `38d310e` 重新构建。恢复旧 bundle 时使用 `4edabd6` 和对应的 profile 备份。

## 验收

用合成账号和临时 profile 验证主人私聊收发、审批、两个群分别 @、未点名及未授权消息丢弃、重启复用会话。群工具只接受一次性凭据和文本，目标由桥接确定。群预设缺失或宿主无法确认会话身份时，桥接报告投递失败。

## 许可证与致谢

Amadeus 独立维护，采用 MIT 许可。感谢 Surfcore 提供的实现和经验。 [Surfcore](https://github.com/Mieksido/surfcore) · [MIT 许可与历史版权声明](LICENSE)

DSH、SnowLuma 及 npm 依赖各自适用其许可。Amadeus 使用 Node.js 的 WebSocket 和 HTTP 客户端与独立运行的 SnowLuma 的 OneBot 接口通信。
