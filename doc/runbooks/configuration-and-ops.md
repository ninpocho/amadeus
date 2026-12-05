# 配置、运维与排查手册

本文档说明 Amadeus 的完整配置字段、SnowLuma 托管启动、升级迁移、非 Desktop profile 入口以及运行期数据与排障方式。

## 1. 配置文件（`config.json`）

默认路径为 `%USERPROFILE%\.dsh\amadeus\config.json`（设置 `DSH_HOME` 时改用 `$DSH_HOME\amadeus\config.json`）。完整模板见 [config.example.json](../../config.example.json)。

| 配置项 | 说明 |
| --- | --- |
| `ownerQQ` | 主人 QQ 号。只有该账号私聊可触发主人会话与交互审批。 |
| `allow.groups` / `allowAllWhenEmpty` | 允许响应 `@机器人` 的群号白名单。当 `allow.groups` 为空且 `allowAllWhenEmpty: true` 时放行未在 `deny.groups` 的群。 |
| `deny.users` / `deny.groups` / `deny.private` | 黑名单；命中后会直接丢弃对应用户、群或私聊消息。 |
| `ownerPrivateSandbox` / `ownerPrivatePreset` | 主人私聊沙箱权限（`read-only` / `workspace-write` / `danger-full-access`，默认 `danger-full-access`）及预设名（默认 `standard`）。 |
| `dsh.baseUrl` / `dsh.authToken` | 仅手工入口需要；Desktop 插件模式下由宿主自动通过 IPC 下发回环启动地址。 |
| `snowluma.*` | OneBot 网关地址（`wsUrl`、`httpUrl`、`accessToken`、`wsToken`）及随 Desktop 启动配置（`botQQ`、`installDir`、`webUiUrl`）。 |
| `media.imageMode` | 图片处理模式：`multimodal`（默认，校验魔数并直传原始 Base64 给 DSH）、`fallback`（走预留本地识图接口）、`off`（仅文本占位）。 |
| `media.maxImageBytes` | 单张图片最大字节上限，默认 `5242880`（5 MiB），上限 20 MiB。 |
| `media.linkAllowlist` | 群聊共用的链接域名白名单（如 `github.com`、`*.docs.org`）；主人私聊公网链接无需白名单全部放行，所有场景均禁止访问回环/内网地址。 |
| `agentPort` | 桥接群回复本地 HTTP 服务监听端口（回环 `127.0.0.1`），默认 `3100`。 |
| `queueLimit` | 每个会话在内存队列中保留的最大待处理消息数，默认 `20`；超出时淘汰该会话最早的一条。 |

> [!NOTE]
> `config.json` 采用按桥接生命周期的不可变快照模型：桥接启动时读取一次并由宿主会话校验共用。修改 `config.json` 后请重启 DSH Desktop 使新配置生效。

## 2. 随 DSH Desktop 自动启动 SnowLuma

1. 在 `config.json` 的 `snowluma` 中填写：
   - `botQQ`：机器人 QQ 号（必须与 `ownerQQ` 不同）；
   - `installDir`：本机已安装的 Windows 版 SnowLuma 目录；
   - `webUiUrl`：SnowLuma 控制台回环地址（默认 `http://127.0.0.1:5099`）。
2. 打开 **设置 → Amadeus**，点击「登录并保存 SnowLuma 凭据」并输入控制台密码。宿主验证通过后将密码存入当前 Windows 用户的凭据管理器，并自动移除 `config.json` 中遗留的 `snowluma.webUiPassword` 字段。
3. 开启「随 DSH 启动 SnowLuma」。此后登录机器人 QQ 再打开 DSH Desktop，适配器会按 SnowLuma 2.4.2 控制台接口匹配唯一进程并通过 OneBot HTTP `/get_login_info` 核对 `botQQ`。若控制台要求二次验证，请手动登录并连接机器人。
4. 运行中的 SnowLuma 实例会被复用；关闭开关会取消等待并停用自动启动。

## 3. 升级迁移与手工入口

- **从旧手工注册版升级**：
  1. 完全退出 DSH Desktop 并停止手工启动的桥接进程。
  2. 在旧仓库根目录运行：
     ```powershell
     npm run build
     npm run migrate:dsh
     ```
  3. 迁移脚本会复制配置与状态文件、保留原会话工作目录、将旧 profile 补丁备份至 `~/.dsh/_backups/amadeus/desktop/` 并清理旧注册项。之后再在 Desktop 插件管理器安装 `build/amadeus-desktop-0.1.0.tgz`。
- **其他 profile 手工入口**：
  - 在仓库根目录运行 `npm run build` 和 `npm run setup:dsh -- <profile>`，重启 DSH 后执行 `npm start`。
  - 地址优先取 `DSH_WEB_URL`，其次取 `dsh.baseUrl`；令牌按顺序取 `DSH_LAUNCH_TOKEN`、地址中的 `token` 参数、以及 `dsh.authToken`。

## 4. 运行状态、超时预算与文件日志

- **持久化目录**：bundle 运行数据独立保存在 `DSH_HOME/amadeus/`，不受插件安装/卸载影响：
  - `state/text-sessions.json`：QQ 会话与 DSH `sessionId` 的映射；
  - `state/active-turn.json`：主人私聊在收到提交回执前的暂存记录（桥接重启后沿用原请求 ID 最多补发一次，补发前清除记录）；
  - `state/desktop-startup.json`：随 Desktop 启动 SnowLuma 开关状态；
  - `state/persona/`：`last-good.json` 与 `sessions/*.json` 人格快照；
  - `state/bridge.log` / `bridge.log.1`：桥接结构化日志（超过 512 KB 自动轮转）。
- **调度与超时预算**：
  - 同一桥接实例同一时间执行一个聊天回合；当前回合结束后优先执行等待中的主人私聊，其余会话按到达顺序执行。等待队列保存在内存，进程退出即清空。
  - 普通回合从出队开始计时：群聊最多 **2 分钟**，主人私聊最多 **15 分钟**；重启补发及投递结果未知等待上限 **30 秒**。预算最后 **5 秒**用于核验 DSH 历史记录并移除仍在排队的请求。
- **连接恢复与日志排查**：
  - DSH WebSocket 握手超时（10 秒）或连接断开时会自动重连，设置页显示「DSH 暂不可用」；SnowLuma 离线时自动指数退避重连。
  - 诊断日志同时输出到标准错误流和 `state/bridge.log`，仅包含固定 `event`、`operation`、`reason`、白名单安全 `code` 和 HTTP `status`（不记录 QQ 号、消息、图片或令牌）。

## 5. 验收与回滚

- **最小验收清单**：使用临时 `DSH_HOME` 和合成账号，分别验证主人私聊收发与图文输入、主人审批/提问回答、两个授权群分别 `@` 回复、未 `@` 或未授权群消息丢弃、重启用回既有会话；验证群工具只接受一次性凭据且出站文本不会泄露运行时密钥或本机敏感路径前缀。
- **历史版本回退**：回退到上一个精简版可使用 `38d310e` 重新构建；恢复旧 bundle 可使用 `4edabd6` 及对应 profile 备份。
