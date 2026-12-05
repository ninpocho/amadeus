# Amadeus

Windows 本地的 QQ 文本桥接。SnowLuma 负责收发，DSH 运行会话。主人私聊可以使用现有 DSH 本机工具并在 QQ 回答提问、批准或拒绝操作。获准的群只在明确 @ 机器人时唤醒，每群独立会话，每次点名可向原群回复一条文本。

## 运行时结构

平台接入（`src/platform/`）连接 SnowLuma 并解析 OneBot 消息（文本、图片、语音、文件与链接）。输入处理（`src/input/`）决定消息是否进入会话，并将主人对审批和提问的回答交回当前回合。媒体管线（`src/media/`）校验图片格式（魔数识别、原始 Base64）及链接白名单/SSRF 边界，并预留本地识图、语音识别、网页与文件读取接口。调度（`src/scheduler/`）为每个会话维护 FIFO 队列。Agent 适配器（`src/agent/`）管理 DSH 会话、事件订阅和回合完成。输出（`src/output/`）负责文本转换、群回复凭据和平台回执。`src/application.ts` 组装各层。

一个桥接实例同时执行一个聊天回合。当前回合结束后优先取主人私聊，其余消息按到达顺序执行。每个会话最多保留 `queueLimit` 条等待消息，默认 20。队列满时淘汰本会话最早的一条。等待队列保存在内存，重启后清空。

## 安装与启动

1. 准备 Windows 版 DSH Desktop 0.2.2-rc.5 或更新版本，以及启用了 OneBot HTTP 和 WebSocket 的 SnowLuma。从源码打包时，准备 Node.js 22.13+，在仓库根目录运行 `npm ci --include=dev` 和 `npm pack --pack-destination build`。
2. 首次安装时，将 `config.example.json` 复制到 `%USERPROFILE%\.dsh\amadeus\config.json`，使用自定义 `DSH_HOME` 时改用其下的 `amadeus` 目录。填写 `ownerQQ`、`allow.groups` 和 SnowLuma 地址。HTTP 令牌填入 `snowluma.accessToken`，WebSocket 有独立令牌时填入 `snowluma.wsToken`。
3. 从手工注册版升级时，完全退出 Desktop 并停止手动启动的桥接。在旧仓库根目录运行 `npm run build` 和 `npm run migrate:dsh`。迁移会复制配置与状态文件，保留会话工作目录，并备份旧 profile 补丁到 `~/.dsh/_backups/amadeus/desktop/`，然后移除旧 Amadeus 注册项。
4. 打开 DSH Desktop，在 **插件 → 添加插件** 选择本地包，安装 `build/amadeus-desktop-0.1.0.tgz`。在 **插件 → 已安装 → amadeus-desktop** 查看用法和人格配置路径，在 **设置 → Amadeus** 查看连接状态及管理 SnowLuma。

Desktop 启用 bundle 后会自动启动桥接。修改文件配置后可重启 Desktop。可通过 `agentPort` 指定桥接监听端口，默认 `3100`。`media` 字段可配置 `imageMode`（`multimodal` / `fallback` / `off`，默认 `multimodal`）、`maxImageBytes`（默认 5 MiB）与群聊共用的 `linkAllowlist`（主人私聊公网链接默认放行）。

DSH 的 WebSocket 握手超过 10 秒或连接中断时，桥接会自动重连；Amadeus 设置页会显示 DSH 暂不可用。连接恢复后继续处理等待消息。

SnowLuma 暂时离线时，桥接会自动重连。Amadeus 设置页显示 OneBot 连接状态，OneBot 已连接且 DSH 可以调度时显示「已就绪」。OneBot 连接循环异常退出时，桥接关闭回复端口并退出。

其他 profile 可使用手工入口。在源码目录运行 `npm run build` 和 `npm run setup:dsh -- <profile>`，重启 DSH 后运行 `npm start`。地址优先取 `DSH_WEB_URL`，其次取 `dsh.baseUrl`。令牌按顺序取 `DSH_LAUNCH_TOKEN`、地址中的 `token` 和 `dsh.authToken`。

### 随 Desktop 启动 SnowLuma

在本机 `config.json` 的 `snowluma` 里填写 `botQQ`（机器人账号）、`installDir`（已安装的 Windows 版 SnowLuma 目录）和 `webUiUrl`（控制台回环地址，默认 `http://127.0.0.1:5099`）。机器人与主人使用不同账号。

打开 **设置 → Amadeus**，选择「登录并保存 SnowLuma 凭据」，输入控制台密码。宿主验证登录后，把密码存入当前 Windows 用户的凭据管理器。保存成功后会移除当前配置里的旧 `snowluma.webUiPassword` 字段。

开启「随 DSH 启动 SnowLuma」。以后登录机器人 QQ 后打开 DSH Desktop，等待页面显示 OneBot 已连接。适配器按 SnowLuma 2.4.2 的控制台接口匹配唯一机器人进程，并通过 OneBot HTTP 核对账号。控制台要求二次验证时，请手动登录控制台并连接机器人。密码改变后，可以通过「更新 SnowLuma 凭据」重新保存。

运行中的 SnowLuma 会被复用。关闭开关会取消本次等待并停用后续自动启动，SnowLuma 进程由用户在控制台管理。

桥接源码位于 `src/`，DSH 插件位于 `dsh/`，安装脚本位于 `scripts/`，编译产物输出到 `dist/`（`.tgz` 打包输出到 `build/`）。修改后运行 `npm run typecheck`、`npm run build` 与 `npm test`，再重启受影响的进程。

### QQ 人格与场景

启用插件后，Amadeus 会在首次启动时生成 `DSH_HOME/amadeus/persona.json`、角色底座示例 `persona/amadeus.md`，以及私聊和群场景示例 `persona/private.md` 和 `persona/group.md`。插件详情里的「补齐示例文件」会创建缺失的内置示例，已有文件会保留。默认配置路径为 `%USERPROFILE%\.dsh\amadeus\persona.json`，插件详情显示当前使用的路径。直接编辑 `amadeus.md` 即可试用，需要启用场景时按以下示例分配。

```json
{
  "base": "persona/amadeus.md",
  "owner": "persona/private.md",
  "groups": {
    "20001": "persona/group.md",
    "20002": "persona/group.md"
  }
}
```

`base` 是全部 QQ 会话共用的角色底座，`owner` 是主人私聊的场景，`groups` 按群号匹配场景。路径可用本机绝对路径，或相对 `persona.json` 的路径。文件使用 UTF-8 Markdown，角色底座最多 6000 字符，场景最多 600 字符且需包含正文。各字段可省略，留空配置可写成 `{}`。未分配的群使用默认公开场合提示，群的准入由 `config.json` 管理。

修改配置或 Markdown 后，Amadeus 在下次来信时读取文件。仅当该会话组装出的提示词有变化时才换会话，新会话使用固定快照，旧会话可在 DSH 查看。配置或引用文件有误时沿用上一次有效配置，可在 **设置 → Amadeus** 查看提示。

换会话时会尝试摘录同一会话近期的最多四段文本，随触发切换的普通消息交给新会话。群聊只摘录桥接提交的入站消息，主人私聊也可摘录角色的文本回复。历史不可用时直接继续处理收到的消息。

## 数据与回滚

bundle 的数据位于 `DSH_HOME/amadeus/`，包安装和卸载独立于该目录。桥接在 `state/text-sessions.json` 保存会话映射，主人私聊在收到提交回执前会将本轮文本和请求标识暂存在 `state/active-turn.json`。桥接重启后沿用原会话和请求 ID 最多补发一次，补发前清除暂存记录。群聊只在收到时提交，内存等待队列随进程退出而清空。

普通回合从出队开始计时，群聊最多 2 分钟，主人私聊最多 15 分钟。重启补发和在线投递结果未知时，等待上限为 30 秒。预算内最后 5 秒用于核验 DSH 历史及移除仍在排队的匹配请求。到期后继续调度等待消息。旧请求可能仍在 DSH 执行，同一会话的新请求由 DSH 排队。

上一次有效的人格保存在 `state/persona/last-good.json`，各 DSH 会话的人格快照保存在 `state/persona/sessions/`。

诊断日志同时写入标准错误流和 `DSH_HOME/amadeus/state/bridge.log`（超过 512 KB 自动轮转至 `bridge.log.1`），使用固定的事件、操作、原因码、安全错误 `code` 与 HTTP `status`，不记录 QQ 号、消息和令牌。Desktop 会记录主动关闭、子进程的退出码或终止信号。排查时可以按 `event` 与 `reason` 搜索，例如 `bridge_start_failed` 和 `invalid_json`。

首次启动可接回唯一且权限匹配的旧主人会话。旧群的历史留在 DSH，新群会话使用文本专用预设。回退到上一个精简版可使用 `38d310e` 重新构建。恢复旧 bundle 时使用 `4edabd6` 和对应的 profile 备份。

## 验收

用合成账号和临时 profile 验证主人私聊收发、审批、两个群分别 @、未点名及未授权消息丢弃、重启复用会话。群工具只接受一次性凭据和文本，目标由桥接确定。群预设缺失或宿主无法确认会话身份时，桥接报告投递失败。

## 许可证与致谢

Amadeus 独立维护，采用 MIT 许可。感谢 Surfcore 提供的实现和经验。 [Surfcore](https://github.com/Mieksido/surfcore) · [MIT 许可与历史版权声明](LICENSE)

DSH、SnowLuma 及 npm 依赖各自适用其许可。Amadeus 使用 Node.js 的 WebSocket 和 HTTP 客户端与独立运行的 SnowLuma 的 OneBot 接口通信。
