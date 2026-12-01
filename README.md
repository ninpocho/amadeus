# Amadeus

Windows 本地的 QQ 文本桥接。SnowLuma 负责收发，DSH 运行会话。主人私聊可以使用现有 DSH 本机工具并在 QQ 回答提问、批准或拒绝操作。获准的群只在明确 @ 机器人时唤醒，每群独立会话，每次点名可向原群回复一条文本。

## 安装与启动

1. 准备 Node.js 22.13+、DSH 和已登录的 SnowLuma，打开 OneBot WebSocket 与 HTTP 接口。
2. 在仓库根目录运行 `npm ci --include=dev`。安装过程会编译 TypeScript 到 `build/`。首次安装将 `config.example.json` 复制为 `config.json`。升级时沿用原文件。设置 `ownerQQ`、`allow.groups`、SnowLuma 地址与令牌。WS 使用独立令牌时填写 `snowluma.wsToken`。
3. 停止旧桥接，关闭旧 surfcore 插件的自动启动。使用已有的干净 DSH profile，或先通过 DSH 管理入口停用旧 surfcore bundle，并从该 profile 移除旧的三个 QQ / 搜索 MCP 注册项。保留原配置和聊天记录。
4. 运行 `npm run setup:dsh -- desktop`，将 desktop 替换为实际 profile 名。脚本修改该 profile 的 `cordis.patch.yml` 并备份原文件到 `~/.dsh/_backups/amadeus/<profile>/`。本次升级和移动仓库后均需重新注册，使宿主加载 `build/` 中的插件和 MCP 入口，然后重启 DSH。
5. 提供当前 DSH 签发的启动令牌，桥接按顺序读取 `DSH_LAUNCH_TOKEN`、DSH 地址中的 `token` 查询参数、`dsh.authToken`。运行 `npm start`。地址优先取 `DSH_WEB_URL`，其次取 `dsh.baseUrl`，Windows 可探测运行中的本机 DSH。令牌或配置变更后重启桥接。旧配置的 `consolePort` 仍可指定桥接监听端口。

桥接源码位于 `src/`，DSH 插件位于 `dsh/`，安装脚本位于 `scripts/`。修改后运行 `npm run typecheck` 和 `npm run build`，再重启受影响的进程。

## 数据与回滚

桥接写入 `state/text-sessions.json`。首次启动可接回唯一且权限匹配的旧主人会话。旧群的历史留在 DSH，新群会话使用文本专用预设。安装旧版时停止新桥接，恢复原 profile patch、启用原 bundle，使用 Git 版本 `4edabd6` 的代码启动。

## 验收

用合成账号和临时 profile 验证主人私聊收发、审批、两个群分别 @、未点名及未授权消息丢弃、重启复用会话。群工具只接受一次性凭据和文本，目标由桥接确定。群预设缺失或宿主无法确认会话身份时，桥接报告投递失败。

基于 surfcore，许可证见 [LICENSE](LICENSE)。
