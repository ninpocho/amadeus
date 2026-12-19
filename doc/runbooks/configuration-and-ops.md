# 配置、运维与排查手册

本文档说明 Amadeus 的完整配置字段、群聊与本地模型策略、SnowLuma 托管启动、升级迁移、非 Desktop profile 入口以及运行期数据与排障方式。

## 1. 配置文件（`config.json`）

数据目录解析优先级：
1. 若设置了环境变量 `AMADEUS_HOME`，使用 `$AMADEUS_HOME\config.json`；
2. 否则使用 `%USERPROFILE%\.dsh\amadeus\config.json`（设置 `DSH_HOME` 时为 `$DSH_HOME\amadeus\config.json`）。

完整模板见 [config.example.json](../../config.example.json)。

| 配置项 | 说明 |
| --- | --- |
| `ownerQQ` | 主人 QQ 号。只有该账号私聊可触发主人会话与交互审批。 |
| `allow.groups` / `allowAllWhenEmpty` | 允许响应的群号白名单。当 `allow.groups` 为空且 `allowAllWhenEmpty: true` 时放行未在 `deny.groups` 的群。 |
| `deny.users` / `deny.groups` / `deny.private` | 黑名单；命中后会直接丢弃对应用户、群或私聊消息。 |
| `ownerPrivateSandbox` / `ownerPrivatePreset` | 主人私聊沙箱权限（`read-only` / `workspace-write` / `danger-full-access`，默认 `danger-full-access`）及预设名（默认 `standard`）。 |
| `dsh.baseUrl` / `dsh.authToken` | 仅手工入口需要；Desktop 插件模式下由宿主自动通过 IPC 下发回环启动地址。 |
| `snowluma.*` | OneBot 网关地址（`wsUrl`、`httpUrl`、`accessToken`、`wsToken`）及随 Desktop 启动配置（`botQQ`、`installDir`、`webUiUrl`）。 |
| `media.imageMode` / `maxImageBytes` / `linkAllowlist` | 图片处理模式（`multimodal` / `fallback` / `off`）、单图上限（默认 5 MiB，最大 20 MiB）与群聊共用链接白名单。非 `off` 模式下，L1 被动缓冲会自动保留近期轻量图片引用以支持“先发图再 `@`”与“引用回复图片”。所有链接读取均启用 SSRF（含 IPv6 保留段与单标签主机名）与 DNS 解析校验。 |
| `chatting.*` | 群聊策略：`mode`（`mentionOnly` / `restrained` / `natural` / `lively`）、`passiveListen`、`markOwnerInGroup`、`groupModes` 按群覆盖、`aliases` 点名触发词、`interestPrototypes` 兴趣示例句、`quietHours` 静音时段、`directWindowMs`/`softWindowMs` 防抖窗口、`groupTtlMs`/`softTtlMs` 队列过期时间及 `proactive` 主动话题发起。详见[群聊策略与记忆指南](group-chatting.md)。 |
| `embedding.*` | 热路径 Embedding 服务地址、模型与可选 `managedProcess` 本地托管拉起配置（启用托管时须填写有效的 `executablePath` 与 `modelPath`）。 |
| `memory.*` | 长期情景记忆（L2）与群友印象卡（L3）参数（开关、向量维度、每群上限、检索 `topK` / `minScore`、名册人数上限等）。 |
| `coldPath.*` | 冷路径本地模型配置（批量提炼记忆、成员画像与主动话题 Hook）及可选 `managedProcess` 按需拉起/空闲回收配置。 |
| `agentPort` | 桥接群回复本地 HTTP 服务监听端口（回环 `127.0.0.1`），默认 `3100`。 |
| `queueLimit` | 每个会话在内存队列中保留的最大待处理消息数，默认 `20`；超出时淘汰该会话最早的一条。 |

> [!NOTE]
> `config.json` 采用按桥接生命周期的不可变快照模型。在 **设置 → Amadeus → 连接与策略** 中修改群聊与模型策略后，可直接点击「保存并重连桥接」使新配置生效；手工编辑 `config.json` 后可点击「重连桥接」或重启 DSH Desktop。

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
  3. 迁移脚本会无损保留 `cordis.patch.yml` 中的 `!!js` 表达式，复制配置与状态文件、备份旧补丁至 `~/.dsh/_backups/amadeus/desktop/` 并清理旧注册项。之后再在 Desktop 插件管理器安装 `build/amadeus-desktop-0.1.0.tgz`。
- **其他 profile 手工入口**：
  - 在仓库根目录运行 `npm run build` 和 `npm run setup:dsh -- <profile>`，重启 DSH 后执行 `npm start`。
  - 地址优先取 `DSH_WEB_URL`，其次取 `dsh.baseUrl`；令牌按顺序取 `DSH_LAUNCH_TOKEN`、地址中的 `token` 参数、以及 `dsh.authToken`。

## 4. 运行状态、超时预算与文件日志

- **持久化目录**：运行数据独立保存在数据目录（`$AMADEUS_HOME` 或 `$DSH_HOME/amadeus/`），不受插件安装/卸载影响：
  - `state/text-sessions.json`：QQ 会话与后端 `sessionId` 的映射（群聊记录自然日 `dayKey`）；
  - `state/active-turn.json`：主人私聊在收到提交回执前的暂存记录（桥接重启后先探测历史与队列，仅在未进入后端时沿用原请求 ID 补发一次）；
  - `state/desktop-startup.json`：随 Desktop 启动 SnowLuma 开关状态；
  - `state/persona/`：`last-good.json` 与 `sessions/*.json` 人格快照；
  - `state/chatting/` 与 `state/memory/`：各群 OCO 水位、L2 情景记忆、L3 成员印象卡、L4 主动话题 Hook；
  - `state/bridge.log` / `bridge.log.1`：桥接结构化日志（超过 512 KB 自动轮转）。
- **调度与超时预算**：
  - 同一桥接实例同一时间执行一个聊天回合；当前回合结束后优先执行等待中的主人私聊，其余会话按到达顺序执行。等待队列保存在内存，进程退出即清空。
  - 普通回合从出队开始计时：群聊最多 **2 分钟**，主人私聊最多 **15 分钟**；投递结果未知时先在 **30 秒**窗口内等待后端确认回合启动，确认启动后自动恢复完整回合预算。预算最后 **5 秒**用于核验历史记录并移除仍在排队的请求。
- **连接恢复与日志排查**：
  - DSH WebSocket 握手超时（10 秒）或连接断开时会自动重连，设置页显示「DSH 暂不可用」；SnowLuma 离线时自动指数退避重连。
  - 诊断日志同时输出到标准错误流和 `state/bridge.log`，仅包含固定 `event`、`operation`、`reason`、白名单安全 `code` 和 HTTP `status`（不记录 QQ 号、消息、图片或令牌）。

## 5. 验收与回滚

- **最小验收清单**：使用临时 `AMADEUS_HOME` / `DSH_HOME` 和合成账号，分别验证主人私聊收发与图文输入、主人审批/提问回答、两个授权群分别 `@` 回复、未授权群消息丢弃、重启用回既有会话；验证群工具只接受一次性凭据且出站文本不会泄露运行时密钥或本机敏感路径前缀。
- **故障回退**：配置与运行状态独立存放在 `$AMADEUS_HOME`（或 `$DSH_HOME/amadeus/`），可在 DSH Desktop 插件管理器中卸载并重新安装先前构建的 `.tgz` 包而不丢失本机数据；如执行过旧版迁移，可在 `~/.dsh/_backups/amadeus/desktop/` 找回备份。
