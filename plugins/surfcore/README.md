# SurfCore（surfcore）—— QQ 桥接 × 合体插件

> SurfCore = 表层（QQ；贴吧预留）× 内核（统一人格卡、记忆卡、目的机制、扩展与平台接口）。
> 一个仓库、一个设置窗口、一套人格卡：QQ 桥接、记忆卡、目的机制、语音、token 额度，以及后续功能/平台的接入接口。


## 它合体了什么

- **原来 qq-mode-console 的 QQ 设置**：模式命名空间、ownerQQ、桥接控制。
- **QQ 桥接的全部常用参数**：DSH/SnowLuma 连接、白名单/黑名单（含按**人**拉黑的「QQ 黑名单」卡片）、一代/二代仿真、social/socialV2/chat/slang/webSearch、工具开关、表情、语音、群聊分层、**QQ 早安问候**、**上线补历史消息（默认开）**。
- **上线补历史消息（2026-10-24）**：桥接启动或 QQ 账号重新上线时，用 OneBot 历史接口补看离线期间错过的白名单会话，按 messageId + 时间水位去重后并入未读（`history=true`）；可在设置页关掉，默认勾选打开。
- **对话收尾判断（2026-10-24）**：每段对话有自然终点。设置页 QQ → 高级 →「对话收尾」可调开关/冷却/是否拒绝未答提问；模型通过 `qq_close_conversation` 结束一段对话（不发消息、留 summary/nextOpening、保持唤醒），不是潜水、不需要沉睡前观察。结束记录跨重启保留，下次唤醒带「上次收在哪」。
- **Token 防爆破**：单会话每天唤醒上限（群 20 / 私聊 10）、两次苏醒至少 2 分钟、每次醒来最多发 8 条；被 @/引用/叫到/拍一拍可越过 2 分钟间隔立即醒（每日次数/额度仍生效）；和鱼群守则同时生效（鱼群先拦、Token 后拦），不是替代。
- **每日 token 额度（2026-10-23）**：设置页 **Token 额度** 页，QQ / 其他 / SurfCore 总额分开管；金额（`¥8`）和 token 数（`8M`）两种单位可同时设，80% 弹窗每天只提醒第一次，100% 才停唤醒。
- **合体层**：统一人设卡、记忆卡（衰减卡 + 全量卡）、目的机制、语音、扩展/平台接口。

QQ 桥接仍然是原来那个 `src/bridge.js` 进程（不重写、不复制）；语音包是可独立安装的组件。本仓库已把桥接宿主、人设卡、记忆卡、语音链路和合体插件收进同一个根目录。

## 安装（本仓库环境）

```bash
# 在 DSH 里安装（需要 full access；首次可能要从镜像拉 pnpm 依赖）
plugin_manager install_bundle target="<你的仓库路径>\plugins\surfcore"
```

安装后重启 DSH（或让 HMR 生效），打开：

**设置 → SurfCore**

旧的 `qq-mode-console` bundle 已并入本插件，可停用/移除；本插件已经包含 `qq-mode` 命名空间。`surfcore` 已经内置两个 QQ preset（`qq-chat` / `qq-chat-v2`）和工具守卫，不再需要单独安装 `qq-agent-presets`。

## 启动：QQ 启动开关 + 一键启动

- **启动开关（2026-10-24 用户要求）**：QQ 页顶部「是否启动」，默认开。
  - 开 = DSH 加载插件时自动拉起 QQ 桥接，并纳入概览的「一键启动」；
  - 关 = 不自动启动、不被「一键启动」带上；**保存配置时会停掉正在运行的桥接**。
  - 唯一真相是 `~/.dsh/surfcore/config.json` 的 `platforms.start.qq`；旧的
    `bridge.autoStart` 会在读取时自动迁移，保存时镜像回去。
- **概览启动卡**：勾选要带上的组件（**QQ（含 SnowLuma）/ 语音 / 向量记忆**），点
  「一键启动 SurfCore」；「一键停止（全部）」按同一份勾选停；「加载 QQ 账号」会检测
  SnowLuma 里已登录的账号，省得手动找。
  - 启动 QQ 时，若 `snowluma.allowLaunch=true` 会打开本机已安装的 SnowLuma 窗口，仍需你完成 QQ 登录。
  - 「只打开 SnowLuma」/「关闭 SnowLuma」在概览的 SnowLuma 安装卡里。
  - 找不到启动脚本时，在 QQ → SnowLuma 里填「安装目录」或「启动脚本」。
- **SnowLuma2 本体不打包**：它是第三方专有运行时，EULA 不允许随仓库/安装包分发。这里只集成安装目录检测、一键打开和连接状态；安装、启动窗口与登录仍由使用者完成。
- **新用户安装**：下载 [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest) 的 `win-x64` 包 → 解压 → 到「概览 → SnowLuma 安装」点「检测已安装的 SnowLuma」（装在别处就点「手动选择」）；检测成功后「启动 QQ / 一键启动」会拉起 SnowLuma，完成 QQ 登录即可。
- **人格卡不绑定具体角色**：概览不再重复显示人格卡；人格卡路径和内容都在「角色」页直接改（`persona.file`，默认自动取当前角色或 `roles/<你的角色>.md`），角色包/快照也在同一页。

## 设置窗口

设置页共 **10 个标签**：

| 标签 | 内容 |
| --- | --- |
| **概览** | QQ 桥接状态、启动/停止、一键启动 SurfCore、更新检查；SnowLuma 安装和扩展平台收进「高级设置」 |
| **角色** | **角色 + 人格卡唯一入口**：当前角色（epoch）、记忆卡占用与存档数、人格卡路径 + 内容编辑 + 历史备份、全部角色、加载/新建/删除；存档/回档收进「高级设置」 |
| **目的** | **主动搭话独立栏目**（2026-10-25）：目的节奏 / 安静时段 / 素材 / 目标 / 预览 / 立即试一次 |
| **QQ** | **管理员**、**QQ 白名单（群 / 人）**、**QQ 黑名单（人 / 群 / 私聊）**、是否启动；主动机制指路卡 / 对话收尾 / 工具开关 / 早安问候 / 全部 QQ 参数收进「高级设置」 |
| **语音** | **语音开关**（总闸 + 「发语音」工具）、本地 / 云端语音包安装与启停、语音自检、下载链路（官方源 / 镜像） |
| **Token 额度** | 今日 QQ / 其他 / SurfCore 总额的实时用量与比例；每类可填人民币（`¥8` / `8元`）或 token 数（`8M` / `8000000`），可同时填；快捷 `+1/3/5/10 元`、`+20M/50M/100M/200M token`；总额一键「只留总额度」「= QQ+其他 之和」「设为 ¥8 / 8M」；80% 弹窗（每天只第一次） |
| **记忆** | **衰减记忆卡摘要**（当前加载哪张 / 容量条 / 80·90·100% 弹窗 / 一键压缩）、**全量卡面板**、**向量记忆**（独立存储与索引）；记忆卡规则 / 最近记忆 / 全量卡 / 预览 / 备份收进「高级设置」 |
| **扩展** | 功能扩展列表 + 启用/停用/重载；每个扩展的「配置 JSON」和平台接入收进「高级设置」 |
| **全部参数** | 两份配置的完整扁平树（上面没列出的键也能改）；默认折叠，按组展开 |
| **诊断** | 体检、路径、备份恢复、一键安装（SnowLuma 探测与配置）与安装进度、插件/桥接日志 |

## 目的栏目：主动搭话（2026-10-25）


目的机制从 QQ 页独立出来，成为「**目的**」栏目：

```
素材 → 驱动 / 目标假设 → 选择目的 → 发送 → 回执记账 → 排下一枪
```

- 走 QQ 私聊：桥接在她的 QQ 会话里调 `qq_send_private_message`；需要 `reserved2` 模式 + ownerQQ 是好友 + 白名单。
- 预览 / 立即试一次都用同一套逻辑渲染；节奏参数保存后要重启桥接才生效。
- 状态跟当前角色走（`purpose-outreach.json`），换角色不继承上一个角色的欲望。


## Token 额度（2026-10-23，按自然日）



设置页 **Token 额度** 是唯一的额度入口（QQ 页原来的「近 24h 花费上限」已迁走）：

| 额度 | 默认 | 管什么 |
| --- | --- | --- |
| QQ | **¥8**（沿用原上限） | 群聊 / 私聊唤醒；到 100% 后不再唤醒，消息留在未读 |
| 其他 | 不限 | 黑话学习 / 黑话研究等后台会话 |
| SurfCore 总额 | 不限 | QQ + 其他；到 100% 时一起停 |

- **两种单位可同时填**：人民币（`¥8`、`8元`、`8.5`）和 token（`8M`、`8,000,000`、`2万`、`1.5亿`）。
  每个单位独立比较；两行都填时，先到 100% 的那条生效。
- **80% 只提醒一次/天**：分项或总额任一单位到 80%，设置页弹一次窗；**当天后续其他分项再到 80% 不再弹**。
  提醒在服务端取走时就落盘，DSH 重启 / 插件热重载不会重弹；页面保留「今天已提醒过」。
- **100% 才停**：QQ 桥接在下一次唤醒前读 `~/.dsh/surfcore/token-usage-daily.json`。
  额度保存后立即生效，不用重启。
- **数据来源**：插件监听 `session/event` 的 `assistant/message` usage，按事件时间实时累计；
  启动时用 `session/list` 的累计投影 + 当天活跃会话事件回填，热重载只补增量，不重复计费。
  用户自己的 `cordis` / `standard` 会话不计入 SurfCore。
- **文件**：`~/.dsh/surfcore/token-budget.json`（额度）、`token-alert.json`（当天已提醒）、
  `token-usage-daily.json`（实时快照，桥接读）、`token-usage-state.json`（采集状态，崩溃恢复）。
- 旧 `config.json` 的 `socialV2.tokenGuard.maxDailyCostCNY` 只在额度文件不存在时作为 QQ 默认值兜底；
  改额度请到设置页，不要两处各改一份。

## 管理员（QQ）

设置窗口 **QQ** 标签页最上面是「管理员」卡片：

- **管理员 QQ**：审批、管理命令、`closed-agent` 只放行这个 QQ；
- **怎么称呼 TA**（留空用 QQ 昵称）、**对管理员更温柔、绝不回嘴**（默认关，开启前会弹窗说明行为风险）。

这张卡改的是同一份身份：保存时由宿主（`lib/index.js` → `src/admin-identity.js`）同时写

| 文件 | 字段 | 谁读 |
| --- | --- | --- |
| `<仓库>/config.json` | `ownerQQ`（+ 一份 `admin` 投影） | QQ 桥接 |
| `~/.dsh/surfcore/config.json` | `admin`（唯一真相） | 设置窗口 / 合体层 |

升级后第一次打开时，合体层还没有 `admin`，会自动从旧的 `ownerQQ` 推导出来，**不需要重新填**。

温柔规则由提示词层硬注入，不依赖人格卡是否写了：QQ 的角色提示（每条消息）与二代唤醒打一条 compact 版。
关闭「更温柔」开关后只保留身份，不注入语气规则。

所有写操作都会自动备份到：

```
~/.dsh/surfcore/backups/
```

## 两份配置，不制造第二份真相

| 文件 | 谁读 | 说明 |
| --- | --- | --- |
| `<仓库根>/config.json` | QQ 桥接 | QQ 全部参数、目的 / 早安问候 / 鱼群保护；**保存后要重启桥接** |
| `~/.dsh/surfcore/config.json` | 合体层 | 角色与人设卡、记忆卡、语音、额度、扩展与平台接口、界面状态 |

设置窗口读配置时脱敏（`********`）；保存时 `********` 表示保持原值。`consoleToken`、`webSearch.apiKey` 等密钥永不回显。

## 记忆卡（角色的长期记忆）

角色卡管「她是谁」，记忆卡管「她记得什么」。现在有 **衰减卡 + 全量卡**：
**日常 QQ 只加载衰减卡**

| 能力 | 说明 |
| --- | --- |
| 一张衰减卡 + 平台模块 | QQ 聊天和主人的互动都进 `~/.dsh/surfcore/memory/memory-card.json`；渲染时按「初次相遇 / 和主人 / QQ 与群里的记忆 / 正在模糊的事」分区 |
| 像人一样记 | 第一次和主人说话 → 永久锚点；最近 7 天至少「清楚」；不重要的事每天降一档（清晰→清楚→模糊→只剩印象→遗忘），一次一档 |
| 重要度规则 | 主人私聊 +42、主人在群里 +32、直接对她说 +8、情绪浓度 +0~24、第一次 +30、约定 +16、道歉/和好 +14、关于自己 +5（`src/memory-card.js`） |
| 「最初」 | **独立于重要度**：只算主人互动，从首次互动起 30 天；前 10 天 90% / 中 10 天 55% / 后 10 天 30% / 30 天后 3%（确定性 hash）；最初记忆最差保持清楚 |
| 初次相遇 | 默认自动取最早一条主人互动；控制台可勾选一条指定，或勾选多条合并成一个事件；可恢复自动；**永远排列表最顶** |
| 合并事件 | 任意勾选 ≥2 条记忆 → 合并为一个事件（可填标题、默认置顶）；原记录进全量卡；不改变初次相遇 |
| 置顶排序 | 列表 **初次相遇 > 置顶 > 重要度/时间**；置顶的合并事件不会被未置顶的 100 分记忆压下去 |
| QQ 出站也记 | 桥接也记她自己的出站发言；插件把回复并进最近主人记录（`botReply`），无对应主人时才单独记 `qq-self` |
| 容量告警 | `maxChars` 默认 0（不限制字数），可在容量条下方直接改；正数只是软上限，0=无上限。无上限时按 `warnChars`（默认 60000）计算 80% / 90% / 100% 告警，只提醒、不自动删；正数上限满 100% 才自动压到 90%；可选私聊管理员 |
| 压缩 | 只压「不重要 → 老 → 已模糊」的记录，**不动置顶和主人重要记忆**；压缩前自动备份 |
| 全量存档 | 衰减/压缩/遗忘**之前**追加到 `memory-card-full.jsonl`（append-only；10GB 级不整份读改写）；全部 `clarity=vivid`，只增不删；`fullMaxBytes` 默认 10GB（0=不限），超过只告警 |
| 全量存储 | `memory-card-full.jsonl` + `memory-card-full-stats.json`；md 只在档案 ≤5MB 时生成，避免复制 10GB |
| 明确加载哪张 | 控制台「记忆」页顶部写死「当前提示词加载：衰减记忆卡」；全量面板标注「未加载到提示词」 |
| 隐私 | QQ 记录 `scope=qq`，手动/系统记录 `scope=shared`；密码/token/手机号/证件号/链接入库前脱敏；时政/娱乐圈只留本地 |

文件（都在 `~/.dsh/surfcore/memory/`）：

| 文件 | 谁写 | 谁读 |
| --- | --- | --- |
| `memory-card.json` | 插件宿主（唯一写者） | 控制台 / 维护器 |
| `memory-card.md` | 插件宿主 | 人看 / 容量计算 |
| `memory-card-prompt-qq.md` | 插件宿主 | QQ 桥接（每条消息，mtime 缓存） |
| `memory-card-full.jsonl` | 插件宿主（只 append） | 全量面板 / 召回 API（**不生成 prompt**） |
| `memory-card-full-stats.json` | 插件宿主 | 容量 / 条数（按字节算，不扫全档案） |
| `memory-card-full.md` | 插件宿主 | 人看 / 导出（档案 ≤5MB 时生成） |
| `memory-card-full.json` | 旧版 | 首次维护迁移后改名 `.legacy-*`，保留回滚 |
| `memory-inbox.jsonl` | QQ 桥接（只追加，1MB 轮转） | 插件维护器（摄取后按 hash 去重） |

向量记忆是另一套独立存储（`memory.mode=vector` 时生效），有自己的 `vector-memory.jsonl` 与索引，不写 prompt 文件；
「记忆」页可以安装 / 管理向量模型、一键整理或重建索引。

控制台 API：
- `GET/POST /dsh-surfcore/api/memory-card`（`maintain` / `compact` / `pin` / `forget` / `ack` / `add` / `restore` / `set-first-meet` / `clear-first-meet`）；
- `GET /dsh-surfcore/api/memory-card/full?q=&limit=`（全量卡状态 / 全文预览 / 关键词召回，只读）。

完整规则、评分表、配置项与验证步骤见 [`docs/guides/MEMORY_CARD.md`](../../docs/guides/MEMORY_CARD.md)。

## QQ 早安问候

> ⚠️ **前置条件：小肥鱼要和问候对象「互为 QQ 好友」。** QQ 对陌生人/单向好友的私聊会直接拒绝
> （OneBot `result=16 请先添加对方为好友`），桥接发前会查机器人这边的好友列表并私聊提示；
> 请确保对方也加了小肥鱼，别只单向添加。

- 配置：`greetings.enabled` / `greetings.morning.time` / `greetings.morning.uin` / `greetings.morning.name`
- 只在 DSH 在线时发；用统一人设卡的口吻，随机主题，不 @ 人；
- **错过会补**：到点后 3 小时内补发（桥接在 08:00:00 重启也不会丢）；DSH 掉线/投递失败每 10 分钟重试，不越过补发窗口；
  每天是否已发记在 `state/greetings.json`，重启不重复发；
- **reserved2 必须真调发送工具**：那个模式下纯文本不会自动转发，提示词会让她调 `qq_send_private_message`（带会话令牌）；
- 设置页「QQ → QQ 早安问候」可改时间、QQ、称呼，并「立即试发」（失败会显示具体原因，不再是"已投递"）；
- 试发走桥接新接口 `POST /api/greeting/test`，会从磁盘重读配置（所以先点保存）。

## 鱼群保护（默认开）

> 目的：同一批同类 bot 被拉进同一个群时，不要集体刷屏。
> 设置页：**QQ → 鱼群保护（QQ）**，可以单独关。

### QQ 群

- **识别**：默认**包含「肥鱼」**（位置不限，如「肥鱼观察员」）、以 `fish` 结尾、或**最后一个字是「鱼」**；
  设置页有「**鱼群判定关键词（QQ）**」组，**默认展开**，分别配**开头词 / 中间包含词 / 结尾词**（任一命中即算鱼，例如开头 `DSH`、中间 `吃白饭`、结尾 `助手`）。`fishIds` 可额外认定，`exemptNames`/`exemptIds` 可豁免人类。
  2026-10-23 用户定：宁可极小概率把真人认成鱼，也别漏掉同类 bot；群名判断仍只用「肥鱼 / fish」，不跟着放宽。
- **触发**（默认）：
  - 最近 10 分钟有 ≥5 条**不同的**鱼在说话；
  - 或最近连续 5 条普通消息都来自鱼；
  - 或最近 ≥8 条消息里鱼消息占比 ≥60%（补充规则）。
- **动作**：本鱼在接下来 10 分钟内不主动参与群聊；期间不唤醒、`qq_send_*` 硬拦。
  **例外**：被直接 @ / 引用 / 管理员点名时可以回一句（可关）；私聊完全不受影响。
- **鱼窝群**：群名包含「肥鱼 / fish」时，把“不同鱼”阈值从 5 收紧到 3（不会把群里的真人算成鱼）。
- **触发记录**：设置页 **QQ → 顶部「QQ 鱼群保护 · 最近触发」** 直接显示最近 30 次触发（哪个群、什么原因、鱼数量/占比、保护到什么时候）。
  记录写在 `state/social-v2.json` 的 `fishGuardLog`，桥接重启后保留；当前冷却用 `fishGuard`，结束后留一条 `lastFishGuard` 用于诊断。

### 已知边界（建议一起看）

- 鱼名识别：默认识别「包含肥鱼 / 以 fish 结尾 / 最后一个字是鱼」；设置页可加**开头词、中间包含词、结尾词**，任一命中即算；
  改个名仍可能绕过，这是“防误伤”和“防绕过”之间的取舍。需要更强时可填 `fishIds` 白名单，或调整识别词。
- 人多、消息量大的群，`recentMessages` 只保留最近 100 条，10 分钟窗口可能被截断；必要时把 `context.recentLimit` 调大。

## 扩展接口（后续功能）

`extensions/<id>/manifest.json + index.js`，默认关闭，显式启用后才加载。`activate(api)` 可用：

- `api.id` / `api.manifest` / `api.log(...)`
- `api.config.get()` / `api.config.set(v)`（扩展自己的持久化配置）、`api.dataDir`、`api.paths`
- `api.platforms` / `api.registerPlatform(adapter)` —— 接贴吧等新平台
- `api.bridge` —— QQ 桥接状态/启停/重启/任意控制台 API
- `api.qq.readConfig()` —— 只读 QQ 配置（写请走设置窗口的受控 API）
- `api.registerRoute(method, path, handler)` —— 挂到 `/dsh-surfcore/ext/<id>/...`（仅本机回环）
- `api.on(event, fn)` / `api.emit(...)`
- `api.crypto.randomUUID()`

内置示例（默认关闭）：

- `extensions/sts2/` —— 杀戮尖塔启动器（空壳，演示路由/配置）

详见 [`extensions/README.md`](extensions/README.md)。

## 平台接入（贴吧预留）

`lib/platforms.js` 是平台适配器注册表。内置 `qq`（`active`），`tieba` 以 `planned` 占位；设置页可见但不可用。

新平台需要实现：

```js
{
  id: 'tieba', name: '贴吧', version: '1.0.0', status: 'active',
  capabilities: ['identity', 'memory.read', 'memory.write', 'prompt.block'],
  async status() {},
  async readMemory(ctx) {},
  async writeMemory(ctx) {},
  promptBlock(ctx) {}
}
```

通过 `api.registerPlatform(adapter)` 注册，或放到 `platforms/<id>/` 由 `PlatformRegistry.loadLocal()` 加载。设置窗口与其余主流程不需要改。

详见 [`platforms/README.md`](platforms/README.md)。

## 人设卡（只有一张）

- 文件：`<你的仓库路径>/roles/<你的角色>.md`（换成你自己的角色卡即可）
- QQ 桥接每条消息注入（含 QQ 号称呼表，仅在 QQ 侧）
- 目的机制 / 记忆卡都读同一份当前角色：角色包里的 `persona.md` 优先，其次 `persona.file`

## 运维

```bash
# 插件回归（不启停桥接，不写真实配置）
cd plugins/surfcore
npm test

# 打开真实设置页截图（需要本机 Edge；会启动 headless Edge）
npm run ui:shot
npm run ui:tabs

# 设置页可编辑性验收：逐个标签页把非只读控件真实改一遍（只改本地状态，不保存）
npm run ui:audit
```

桥接：设置页概览/QQ 页可启动/重启/停止；也可以继续用 仓库根目录的 `start.bat` / `restart.bat`。

## 目录

```
plugins/surfcore/
  package.json / cordis.patch.yml / icon.svg / locale/
  lib/
    index.js       宿主：路由、配置、桥接控制、扩展、诊断
    client.js      设置窗口（React，无构建）
    store.js       两份配置 + 备份 + 脱敏
    characters.js  角色包 / 人格卡 / 存档与回档
    persona.js     当前人设卡解析（角色优先，其次 persona.file）
    persona-classify.js 人设卡分层拆分（核心 / 语气 / 日常 / 场景）
    memory-card.js 记忆卡维护器（唯一写卡者：摄取/遗忘/压缩/告警/渲染）
    vector-memory.js 向量记忆维护器（独立存储 + 召回）
    voice-health.js 语音配置体检
    token-budget.js 每日 token 额度与用量采集
    token-usage-pure.js 用量形状 / 事件折叠（纯函数）
    extensions.js  扩展宿主
    platforms.js   平台适配器注册表（贴吧预留）
    qq-fish-guard.js QQ 鱼群触发记录整理（social-v2 → 设置页表格）
    bridge.js      QQ 桥接探活/启停/控制台调用
    qq-mode.js     qq-mode 命名空间 Config（re-export）
    snowluma-install.js SnowLuma 安装位置识别
    updates.js     组件更新检查 / 应用
    doctor.js      体检判定（纯函数）
    compat.js      插件冲突体检（只读）
    http-guard.js  本地 HTTP 接口护栏（回环 / 同源 / 响应头）
  extensions/      sts2 示例 + README
  platforms/       tieba 预留清单 + README
  presets/         qq-chat / qq-chat-v2 预设
  qq-mode/         qq-mode 命名空间（host-only 包）
  persona/         预留（当前人格卡路径由当前角色 / persona.file 决定）
  runtime/         Embedding runtime 启动/停止脚本
  scripts/         回归测试 / UI 截图 / 可编辑性审计
  docs/            设置窗口截图
```

## 已知边界

- QQ 配置修改后，桥接必须重启才生效（桥接只在启动时读 `config.json`）；额度保存后立即生效。
- 扩展默认关闭；开启等于执行本地代码，只打开信得过的。
- 贴吧只是接口预留，尚未接入真实平台；微博明确不做（2026-10-23 已移除占位）。
- 两个 QQ preset（`qq-chat` / `qq-chat-v2`）和工具守卫已经内置在同一个 `surfcore` bundle 里，不再拆成第二个 bundle。
- 语音包不随插件分发，需要自己安装；语音还要在「语音」页把总闸和「发语音」工具都打开，并**完全退出 DSH 再打开**（工具列表在进程启动时固定）。
