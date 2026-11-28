# 两套界面（插件设置页 + 浏览器控制台）

> 本文精读两个前端实现的源码，按「代码里真的有什么」写，不按文档/README 声称的写。
> 覆盖对象与读法约定：
>
> - **插件设置页**：[`plugins/surfcore/lib/client.js`](../../plugins/surfcore/lib/client.js)（6978 行，单文件 React/`createElement` 风格）——DSH「设置 → SurfCore」那个窗口。
> - **浏览器控制台**：[`public/console.html`](../../public/console.html)（5453 行 / 约 256 KB，内联 CSS + 内联 `<script>`，无构建）——桥接进程自己起的 `http://127.0.0.1:3100` 页面（默认端口见 `config.json` 的 `consolePort`，桥接侧回退 3100）。
> - **本地化文件**：[`plugins/surfcore/locale/zh.json`](../../plugins/surfcore/locale/zh.json)、[`plugins/surfcore/locale/en.json`](../../plugins/surfcore/locale/en.json)（各 6 行）。
>
> 引用格式统一为 `文件名:行号`（`client.js:1204` / `console.html:2760` / `bridge.js:4749`）。
> 少量行号来自后端 `src/bridge.js`，只在「鉴权 / 归属」这类必须看服务端才能定的结论上使用，并会标 `（桥接侧）`。
> 为遵守脱敏要求，代码里出现的 QQ 号/群号示例、本机绝对路径示例一律不复制，只标「示例值（已略）」。
> **最后核对**：2026-11-27（设置页标签与卡片口径按当前代码重新核对；控制台部分沿用 2026-10-26 的逐行梳理）。配套阅读：总纲 [ARCHITECTURE.md](ARCHITECTURE.md) · 边界 [BOUNDARIES.md](BOUNDARIES.md) · 索引 [../README.md](../README.md)。

---

## 一、插件设置页

### 0. 外壳与数据流（先立总图）

页面本体是 `SurfCoreSettings`（`client.js:6590`）。它不是一个「表单页」，而是**一个带草稿的配置编辑器 + 若干运行时操作台**拼在一个壳里：

- 壳：`qbw-app` → `qbw-head`（标题 + 版本徽标 + 一颗 QQ 状态点）→ `qbw-tabs`（10 个按钮，`client.js:6868-6870`）→ `qbw-body`（`max-height:min(68vh,760px)` 内部滚动）→ `qbw-foot`（保存条，`position:sticky`）。
- 数据流：`本组件 ⇄ /dsh-surfcore/api/*（同源 fetch）⇄ 两份原生配置`。
- 两份配置分别对应两个草稿 state：`qq`（`<surfcore>/config.json`，仓库根）、`unified`（`~/.dsh/surfcore/config.json`，合体配置）；读取入口统一在 `loadConfig()`（`client.js:6692-6703`），一次 `GET /config` 把两份都拿回来，并带回 `stamps`（保存冲突检测）。
- 挂载位置：`ctx.slots.register({name:"settings.section", id:"surfcore", order:7, label:() => "SurfCore"})`（`client.js:6956-6967`）。
- 样式：`CSS` 常量一次性注入 `<style id="surfcore/console.css">`（`client.js` 内的 `useStyleOnce`）。
- 头部右侧有「获取网盘资源（语音、向量记忆模型）」入口（`client.js:6866-6867`），弹窗里列夸克 / UC / 迅雷 / 百度四个网盘链接，可打开或复制。

### 1. 标签页总览

`TABS` 是**唯一**的标签定义（`client.js:6575-6587`），共 10 项。要点先说清：

1. **代码里没有 icon 字段**。`TABS` 每项只有 `[id, 标题]` 两个元素，渲染时只输出文字（`client.js:6868-6870`），没有图标、没有 `disabled`、没有权限位。
2. **代码里也没有「是否高级」标记**。判断一个标签页「高级不高级」只能看它是否把主体塞进了 `AdvancedSettings` 抽屉（`client.js:609`，本质是默认折叠的 `Section`）。
3. 「高级设置」抽屉是**每个标签页各一个**，不是全局一个；抽屉内部再用 `collapsible={false}` 的 `Section` 分组，避免「折叠套折叠」。

| # | id | 标题 | 图标 | 「高级设置」抽屉（折叠） | 抽屉内容概览 |
| --- | --- | --- | --- | --- | --- |
| 1 | `overview` | 概览 | 无 | 有（`client.js:2348`） | SnowLuma 安装、扩展与平台 |
| 2 | `characters` | 角色 | 无 | 有（`client.js:6106`） | 存档 / 回档 / 自动存档规则 |
| 3 | `purpose` | 目的 | 无 | **无**（页面主体用 `<details>` 折叠：目的卡 3 个 + 目的页 1 个） | — |
| 4 | `qq` | QQ | 无 | 有（`client.js:3559`） | 工具开关、群管理、DSH 注册修复、工具面、鱼群保护、对话收尾、早安问候、全部 QQ 参数 |
| 5 | `voice` | 语音 | 无 | **无** | — |
| 6 | `tokens` | Token 额度 | 无 | **无**（页面自带「保存额度」按钮） | — |
| 7 | `memory` | 记忆 | 无 | 有（`client.js:5576`） | 记忆卡规则 / 最近记忆 / 全量卡 / 注入预览 / 备份 |
| 8 | `extensions` | 扩展 | 无 | 有（`client.js:5723`） | 平台接入、扩展目录说明 |
| 9 | `advanced` | 全部参数 | 无 | **无**（本身即高级） | — |
| 10 | `diag` | 诊断 | 无 | 有（`client.js:5992`） | 备份 / 恢复 / 插件与桥接日志 |

标签与组件的绑定是一次 `if` 链，不是查表（`client.js:6843-6856`），新增标签要同时改 `TABS` 和 `renderTab()`。

### 2. 每个标签页的卡片与控件

下面逐页写，顺序与 TABS 一致。控件类型指的是 `Field` 支持的 kind：`switch / number / select / list / times / textarea / json / password / text`（`client.js:378-432`）；`list` 与 `times` 都走 `ListInput`（逗号分隔、本地保留原始文本、失焦规范化，`client.js:342-377`），`json` 走 `JsonCell`（解析失败只在控件下方显示红字，不阻断保存，`client.js:513-530`）。

> 行号说明：2026-11-27 重新核对过的段落使用当前行号；未重写的旧段落保留当年行号，可能与当前代码有偏移——定位时以组件名/函数名为准。

#### 2.1 概览 `overview`（`OverviewTab`，`client.js:1732-2480`）

| 卡片 | 内容 | 控件/只读 | 数据源与动作 |
| --- | --- | --- | --- |
| 顶部提醒（条件） | `LimitReportCard`（限流 / 超时 / 额度类闸门事件）+「今天叫不醒它：唤醒额度已用完」卡（每个会话 `n/上限` + 「去调高额度」） | 只读 + 按钮 | `GET /gate-events`、`POST /limit-mute`（`client.js:2025`、`client.js:2070-2084`） |
| info 条 | 「SurfCore 负责 QQ 桥接、角色人格、记忆卡、目的机制、语音；配置只有一份，不复制。」 | 只读文本 | `client.js:2085-2086` |
| **启动**（整行大卡） | QQ 启动开关状态；一键启动勾选项（QQ / 语音 / 向量记忆）+ 各自运行态；「隐藏启动后的命令行黑框」；语音分支（本地 / 云端）；向量模型下拉；`一键启动 SurfCore` / `一键停止（全部）` / `加载 QQ 账号` / `去 QQ 页改启动开关`；每个组件的最近失败原因；「一键启动成功后弹窗提示」 | 只读 + checkbox/radio/select + 按钮 | `overview.launch.*`、`unified.platforms.hideConsoles`、`unified.bridge.startupNotify`；`POST /bridge {action:"start-selected"\|"stop-selected"}`（`client.js:2099-2172`） |
| **QQ 桥接** | 状态点、端口、PID、模式、群白名单数量、私聊白名单数量；启动 / 重启 / 停止 | 只读 kv + 按钮 | `overview.bridge.*`、`overview.mode.*`；`POST /bridge {action:"start"\|"restart"\|"stop"}`（`client.js:2088-2098`） |
| **更新** | 状态点（可更新/最新/部分查不到）、上次检查时间、各组件一行状态；检查更新、插件体检、复制诊断、去下载新版、立即更新、查看详情；更新通道（main / dev）；GitHub 令牌（只读权限，已配置时只显示占位） | 只读 + 按钮 + radio/password | `overview.updates.*`；`POST /updates {action:"check"\|"apply"\|"dismiss"\|"set-channel"\|"set-token"\|"clear-token"}`（`client.js:2173-2335`） |
| **安全提醒**（有未确认事件时） | 最近 6 条闸门事件（级别/来源/影响）+「全部确认」「刷新」 | 只读 + 按钮 | `GET /gate-events`、`POST /gate-events {ids\|all}`（`client.js:2336-2347`） |
| 高级设置 → **SnowLuma 安装** | 当前安装目录、打开官方下载页、检测已安装的 SnowLuma、手动选择、只打开 / 关闭 SnowLuma；连接异常时的诊断 | 只读 + 按钮 | `snow.launcherPath`；`POST /bridge {action:"detect-snowluma"\|"start-snowluma"\|"stop-snowluma"}`（`client.js:2349-2366`） |
| 高级设置 → **扩展与平台** | 已启用扩展 `n/m`、平台列表（含「预留」标注）、「贴吧已预留接口」 | 只读 | `overview.extensions`、`overview.platforms`（`client.js:2367-2371`） |
| 底部动作条 | 刷新状态、立即备份配置 | 按钮 | `reload`；`POST /diagnostics {action:"backup"}`（`client.js:2372-2377`） |

注意：概览页的桥接/更新数据**不轮询**，只在首次挂载、手动「刷新状态」和保存后刷新；只有闸门事件每 15 秒拉一次（`client.js:1890-1894`）。所以页面开着不动，端口/PID 会一直是旧值。

#### 2.2 角色 `characters`（`CharactersTab` + `PersonaEditor`，`client.js:6001-6163` / `client.js:3618-3842`）

| 卡片 | 字段 | 控件 | 配置键 / API | 只读 | 折叠 |
| --- | --- | --- | --- | --- | --- |
| **角色人格**（`qbw-admin` 大卡） | 当前角色名 + epoch、记忆卡百分比 + 存档数、立即存档、更新自动存档、管理记忆卡、新建角色 | 只读 kv + 按钮 | `GET/POST /characters`（`action: snapshot/auto-snapshot`，`client.js:3566-3577`） | 只读展示 | 否 |
| **人格卡**（`PersonaEditor`） | 人格卡文件路径 | text | `unified.persona.file`（`client.js:2541-2549`） | 否 | 否 |
| 同上 | 人格卡正文（大 textarea，`qbw-textarea card` 360px 高） | textarea | 读 `GET /persona`，写 `POST /persona {text}`（`client.js:2520-2531`） | 否 | 否 |
| 同上 | 保存人格卡、重新读取 | 按钮 | 同上 | — | 否 |
| 同上 | 人格卡历史备份（文件名/体积/时间 + 恢复） | 按钮 | `POST /persona {action:"restore", name}`（`client.js:2532-2536`、`client.js:2557-2560`） | 否 | 是（`Section` 默认折叠） |
| **新建角色** | 角色名、人格卡 Markdown（文件选择或粘贴）、记忆卡 JSON、全量记忆 JSONL、创建并加载 / 只创建 | input/file/textarea/按钮 | `POST /characters {action:"create", name, personaText, memoryCard, fullRecords, load?}`（`client.js:3605-3641`） | 否 | 是（点「新建角色」展开） |
| **全部角色** | 每个角色：名字、是否当前、存档数、人格字数、全量记忆体积、更新时间；加载 / 删除 | 按钮 | `action:"load"` / `action:"delete"`（删除是归档到 `backups/deleted-character-*`，不是硬删，`client.js:3651-3654`） | 否 | 否（`defaultOpen`） |
| 高级 → **存档** | 槽位名、时间、原因、记忆体积；回档 | 按钮 | `action:"restore" {id, slot}`（`client.js:3655-3666`） | 否 | 是 |

#### 2.3 目的 `purpose`（`PurposeTab`，`client.js:2834-2904`；子卡见 `2705` / `2496` / `2785`）

| 卡片 | 字段 | 控件 | 配置键 / API | 只读 |
| --- | --- | --- | --- | --- |
| **主动找主人 · 目的机制**（`PurposeCard`，`client.js:1279-1484`） | 开/关徽标、今日 n/上限、上次结果、下次时间、上次目的、最近没出发原因、pending | 只读 + 「刷新状态」 | `GET /purpose/status`（`client.js:1288-1295`） | 只读 |
| 同上 `<details open>` **它是怎么想的 · 当前链路** | 素材/观察/目标假设/候选/今天 五个步进块；当前驱力前 5；目标假设前 3；最近情绪 | 只读 | `status.state.*`（`client.js:1368-1394`、`client.js:1420-1434`） | 只读 |
| 同上 节奏预设 | 保守 / 默认 / 活跃 —— 只改 `gapMinMs,gapMaxMs,dailyMax,quietStart,quietEnd,initialDelayMinMs` 六键，**不自动保存** | 按钮 | `client.js:1332-1342` | 否 |
| 同上 `<details open>` **节奏与安静** | 启用目的机制（switch）、两次之间至少/最多（分钟→ms）、启动后先等、每天最多几次、安静时段（两个 HH:MM 输入框）、你空闲多久才打扰 | switch / number / 两个 text | `purpose.enabled / gapMinMs / gapMaxMs / initialDelayMinMs / dailyMax / quietStart / quietEnd / idleThresholdMs`（`client.js:1442-1455`） | 否 |
| 同上 `<details>` **素材与目标** | 翻多久以内的 QQ 记忆（小时）、最多素材、最少素材、提示词最多几个方向 | number | `purpose.materialWindowHours / maxMaterials / minMaterials / maxCandidates`（`client.js:2674-2679`） | 否 |
| 同上 `<details>` **重试 / 上限 / 目标** | 失败重试间隔（分钟）、最多重试、提示词硬上限、找哪个 QQ（留空=ownerQQ） | number / text | `purpose.retryMs / maxAttempts / promptMaxChars / ownerUin`（`client.js:1465-1470`） | 否 |
| 同上 动作 | 预览这一轮（不发）、立即试一次（真发，二次确认文案） | 按钮 | `POST /purpose/preview {}`、`POST /purpose/run {force:true}`（`client.js:1297-1330`、`client.js:1472-1474`） | 否 |
| 同上 预览结果 | `<details>` 里只读 textarea 显示整段提示词 | textarea readOnly | `preview.prompt`（`client.js:1476-1478`） | 只读 |

#### 2.4 QQ `qq`（`QQTab`，`client.js:3477-3615`）

自上而下：平台启动卡 → 模型与思考强度 → 花费与换会话 → 管理员卡 → 白名单卡 → 黑名单卡 → 目的指路卡 → 高级设置抽屉。

**① 平台启动卡**（`PlatformStartCard`，`client.js:963-988`；挂载 `client.js:3529-3536`）

| 字段 | 控件 | 配置键 | 说明 |
| --- | --- | --- | --- |
| 是否启动 | switch | 读 `overview.platformStart.qq`，写 `unified.platforms.start.qq` | 开 = DSH 启动时自动拉起桥接、并纳入「一键启动」；关 = 不自动启动、也不参与一键启动（保存后会停掉当前桥接） |
| 当前状态 | 只读 | `running` prop | 「运行中 / 未运行；可点单平台启动或一键启动」 |

**② 模型与花费**（`ModelSettingsCard`，`client.js:3001-3285`；`CostCard`，`client.js:3393-3475`）

| 卡片 | 内容 | 控件 | API |
| --- | --- | --- | --- |
| 模型与思考强度 | 当前 provider/model、「跟随 DSH 默认」开关、模型下拉、推理强度（low/high/max）；改动会影响 DSH 全局默认 | select/switch | `GET /dsh/model`、`POST /dsh/model`（部分改动新建会话后才生效） |
| 花费与换会话 | 今日总花费/总 token、按会话列表（群/私聊）、每条花费与 token、「换一条新会话」（二次确认，旧会话归档、带交接摘要） | 只读 + 按钮 | `POST /bridge {action:"token-summary"\|"local-filter"\|"session-reset"}` |

**③ 管理员卡**（`AdminCard`，`client.js:701-783`；挂载 `client.js:3539`）

| 字段 | 控件 | 配置键 | 只读 | 备注 |
| --- | --- | --- | --- | --- |
| 管理员 QQ | input（`inputMode="numeric"`，onChange 里剔除非数字） | `unified.admin.qq` | 否 | 宿主保存时投影到 `qq.ownerQQ`（桥接只认这份旧格式） |
| 怎么称呼 TA | text | `unified.admin.displayName` | 否 | 留空就用 QQ 昵称 |
| 对管理员更温柔、绝不回嘴 | switch（开启/关闭前都有确认弹窗；关闭时可选择同时丢弃旧上下文） | `unified.admin.gentle` | 否 | 默认关闭；只影响 QQ 侧提示词 |
| 徽标 | 只读 | `configured/gentle` 推导 | 只读 | 「已设置/未设置」+「温柔 · 不回嘴 / 普通模式 · 只按人格卡」 |
| 告警 | 只读 | 管理员 QQ 不在 `allow.private` 时告警 | 只读 | 告警不阻断保存 |
| 动作 | 「管理操作记录（最近 50 条）」→ `AuditModal`；「保存管理员并重启桥接」→ `onSave` | 按钮 | — | QQ 侧改完必须重启桥接才生效 |

**④ 白名单卡**（`WhitelistCard`，`client.js:835-894`；挂载 `client.js:3540-3546`）

| 字段 | 控件 | 配置键 | 备注 |
| --- | --- | --- | --- |
| 群白名单 | `IdListEditor`（逗号/空格分隔，chips 可单个删，非 4–15 位数字的 chip 标红，`client.js:475-513`） | `qq.allow.groups`（`client.js:532-537`） | 空时提示「机器人不会在任何群响应」 |
| 私聊白名单 | 同上，管理员 chip 前加「管理员」并高亮 | `qq.allow.private`（`client.js:539-547`） | — |
| 白名单为空时全部放行（不推荐） | switch | `qq.allowAllWhenEmpty`（`client.js:1747`） | 打开时出现红框警告（`client.js:554-556`） |
| 管理员不在私聊白名单 | 一键「把管理员加进去」 | 写 `allow.private`（`client.js:548-553`） | 条件渲染 |
| 脚注 | 只读 | — | 「黑名单优先于白名单，在下面的卡里设」 |

**⑤ 黑名单卡**（`BlacklistCard`，`client.js:895-962`；挂载 `client.js:3547-3551`）

| 字段 | 配置键 | 控件 | 说明 |
| --- | --- | --- | --- |
| 拉黑的人 | `qq.deny.users` | `IdListEditor` | 任何群/私聊都不响应（`client.js:595-602`） |
| 拉黑的群 | `qq.deny.groups` | `IdListEditor` | 即使在该群白名单里也不响应（`client.js:603-611`） |
| 仅拦私聊 | `qq.deny.private` | `IdListEditor` | 群里照常回（`client.js:612-620`）；若有人只填在这里，出现警告 + 一键移到 `deny.users`（`client.js:621-626`） |
| 管理员在黑名单里 | — | 红框 + 「把管理员移出黑名单」（`client.js:627-632`） | 条件渲染 |
| 脚注 | — | — | 「只拦入站；不会删已记进记忆卡的内容」（`client.js:633-635`） |

**⑥ 目的机制指路卡**（`client.js:3552-3558`）：「已独立成「目的」栏目」+「去「目的」页设置」。这是刻意的去重。

**⑦ 高级设置抽屉**（`client.js:3559-3613`）

| 块 | 字段 | 控件 | 配置键 / API |
| --- | --- | --- | --- |
| 重启 QQ 桥接 | 一个按钮；`platforms.start.qq === false` 时禁用并给 title 提示 | 按钮 | `POST /bridge {action:"restart"}` |
| 19+ 组参数（`FieldGroups`） | 见下表 | 混合 | `QQ_FIELDS`（`client.js:1066-1327` 定义，`client.js:3482` 起组装分组）+ 动态追加组 |
| 群管理（`GroupPolicyArea` / `GroupPolicyPanel`） | 群分层（小群积极 / 大群收紧）：大群人数阈值、高活跃阈值、逐群 auto/小群/大群 覆盖；改完点弹窗「保存」 | number/select + 保存 | `GET/POST /group-policy`（桥接侧 `/api/socialV2/group-policy`） |
| DSH 注册修复（`DshRepairCard`） | DSH 升级后 QQ 会话没有 `qq_*` 工具（只能收不能发）时，重写 profile 的 MCP / bundle 注册；点完要完全退出并重开 DSH | input + 按钮 + 输出 | `POST /dsh/repair {profile}`（`client.js:531-557`） |
| 工具面（`ToolProfileArea`） | 工具面模式（full / balanced / compact）；切 balanced 隐藏旧读工具、改用快照 | select + 保存 | `socialV2.tools` / 工具面配置，改完需重启 DSH |
| 鱼群保护（`QqFishGuardStatusCard`，`client.js:2447-2494`） | 保护中的群数徽标、最近 30 次触发、今天次数；每条：群名、保护中/已结束、原因、剩余分钟、`n 条鱼 / n 条鱼消息`；底部规则摘要 | 只读 + 刷新 | `GET /fish-guard/qq`；数据落盘在 `social-v2.json` |
| 对话收尾判断（`ClosureCard`，`client.js:2850-2904`） | 开/关徽标、最近一次（key/时间/原因/收在/下次可以接/当前判断/软冷却/依据）、6 个开关与数值 | switch/number | `socialV2.closure.*`（`enabled, cooldownMs, requireNoOpenQuestion, promptInWake, maxSummaryChars, maxNextOpeningChars`）；状态读 `overview.bridge.closure` |
| 写入说明 | 「QQ 参数写入 `<surfcore>/config.json`。保存后需要重启桥接才会全部生效（桥接只在启动时读配置）。」 | 只读 | `client.js:3581-3583` |
| QQ 早安问候 | 启用、问候时间、要问候的 QQ、怎么称呼 TA；「立即试发」 | switch/text/text/text/按钮 | `greetings.enabled / morning.time / morning.uin / morning.name`（`client.js:3584-3613`）；试发 `POST /bridge {action:"greeting-test"}` |

`QQ_FIELDS` 的分组与键（全部写在 `<surfcore>/config.json`；强制只读的 `self.mid` / `self.name` 在 `client.js:3565` 判定）：

| 组 | 键（`F(path,label,hint,kind)` 的 path） |
| --- | --- |
| 连接与身份 | `dsh.baseUrl`、`dsh.provider`、`dsh.model`、`dsh.reasoningEffort`、`dsh.authToken`(password)、`dsh.allowRemote`(switch)、`agentPreset`、`workspaceTitle`、`sessionCwd` |
| SnowLuma | `snowluma.wsUrl`、`httpUrl`、`accessToken`(password)、`followDiscoveredEndpoint`(switch)、`silenceWarnMs`、`allowLaunch`(switch)、`launcherPath`、`launchScript`、`homeDir` |
| 控制台 | `consolePort`、`consoleToken`(password)、`ackMessage`、`sendDelayMs`、`questionTimeoutMs` |
| 安全通知 | `security.interceptNotify`(switch) |
| 人格与注入 | `role.maxInjectChars` |
| 二代仿真（reserved2，5 项） | `socialV2.enabled`、`autoReplyCheckMs`、`agentPreset`、`provideRecommendations`、`initialPromptMaxChars` |
| 鱼群判定关键词（QQ） | `fishGuard.namePrefixes/nameContains/nameSuffixes/groupNameSuffixes/fishIds/exemptNames/exemptIds`（全 list） |
| 鱼群保护（QQ，15 项） | `fishGuard.enabled`、`windowMs`、`cooldownMs`、`maxFish`、`maxConsecutiveFish`、`singleFishMaxConsecutive`、`maxFishMessages`、`maxFishRatio`、`minSample`、`minFishSendersForRatio`、`groupNestMaxFish`、`groupNestIds`、`bypassDirectAddress`、`blockSends` |
| Token 防爆破（6 项） | `socialV2.tokenGuard.enabled`、`maxWakesPerDay`、`privateMaxWakesPerDay`、`minWakeGapMs`、`directBypassGap`、`maxOutboundPerTurn` |
| 二代 · 唤醒与潜水（19 项） | `socialV2.wake.defaultMode`(select diving/active)、`preSleepWaitEnabled`、`preSleepWaitMs`、`recommendedDefaultInfinite`、`sleepMinMs`、`sleepMaxMs`、`recommendedSleepMinMs`、`recommendedSleepMaxMs`、`recommendedProbability`、`recommendedKeywords`(list)、`recommendedAtMention`、`recommendedNameMention`、`recommendedQuestion`、`recommendedPoke`、`batchWindowMs`、`maxWakePerMinute`、`maxWakePerHour`、`noActionLimit`、`maxWakeConfigReminders`、`recommendedHint`(textarea) |
| 二代 · 对话收尾判断（6 项） | `socialV2.closure.enabled`、`cooldownMs`、`requireNoOpenQuestion`、`promptInWake`、`maxSummaryChars`、`maxNextOpeningChars` |
| 二代 · 上线补历史（5 项） | `socialV2.history.enabled`、`limit`、`maxAgeMinutes`、`wake`、`includePrivate` |
| 二代 · 发送与节奏（14 项） | `socialV2.send.burstEnabled`、`burstMaxMessages`、`burstIntervalMinMs\|MaxMs`、`longGapProbability`、`longGapMinMs\|MaxMs`、`maxSendPerMinute`、`maxSendPerHour`、`maxMessageChars`、`maxGapMs`、`gapBaseMs`、`gapPerCharMs`、`recommendedHint`(textarea) |
| 二代 · 等待与上下文（12 项） | `socialV2.wait.defaultMs/minMs/maxMs/defaultQuietMs/minQuietAfterNewMs`、`context.recentLimit/unreadLimit/contextWindow/inlineWakeMessages/wakeMessageLimit/wakeRecentLimit/wakeMaxChars` |
| 二代 · 主动与反馈（10 项） | `socialV2.proactive.enabled/checkIntervalMinMs/checkIntervalMaxMs/idleThresholdMs/probability`、`feedback.maxLength/notifyOwnerOnError`、`media.maxBytes/maxPixels/maxCount` |
| 黑话学习（8 项） | `slang.enabled`、`extractMinMessages`、`extractCooldownMs`、`inferenceThresholds`(list)、`injectMax`、`learnerPreset`、`workspaceTitle`、`autoResearch` |
| 联网搜索（9 项） | `webSearch.provider`(select auto/deepseek/bing)、`apiKeyEnv`、`apiKey`(password)、`baseURL`、`model`、`maxUses`、`maxTokens`、`maxResults`、`timeoutMs` |
| 二代 · 工具开关（动态） | 由 `cfg.socialV2.tools` 的现有键生成，标签取 `TOOL_LABELS`（27 个中文名映射，`client.js:914-922`），写 `socialV2.tools.<key>`（`client.js:1693-1695`） |
| 表情包（9 项） | `socialV2.sticker.enabled/syncTtlMs/maxListCount/includeInPrompt/promptMaxStickers/collect.enabled/collect.maxPerMinute/collect.maxPerHour/collect.maxRemarkChars`（`client.js:1696-1706`） |
| 语音（11 项） | `socialV2.voice.enabled/dir/maxSeconds/maxBytes/maxPerMinute/maxPerHour/allowAbsolutePath/defaultVolume/loudness/ffmpegPath/autoReadback`（`client.js:1707-1719`） |

**补充**：QQ 页没有独立底部动作条；「重启 QQ 桥接」在高级设置抽屉第一行。

#### 2.5 语音 `voice`（`VoiceTab`，`client.js:4376-4947`）

| 块 | 内容 | 控件 | 端点 / 键 |
| --- | --- | --- | --- |
| 说明 | 「语音引擎不随插件分发，不装也能聊天」 | 只读 | `client.js:3064-3065` |
| **使用** | 单选「本地 / 云端」+ 启动/停止 + 系统状态 + 当前包名 | radio + 按钮 | `GET /voice/packs`、`POST /voice/packs/activate`、`/voice/packs/stop`（`client.js:2989-3018`） |
| **包卡**（每包一张） | 名称、体积、端口、安装进度/运行态、简介、pros/cons、计费说明、安装路径；安装/卸载按钮 | 按钮 | `POST /voice/packs/install`、`POST /voice/packs/remove`（`client.js:3020-3031`、`client.js:3039-3060`）；安装后 1.5 s 轮询进度，最多 240 次（`client.js:2989-3001`） |
| **云端包配置**（`CloudForm`，`client.js:2913-2964`） | 云端用量（模型/今日/本月/估算费用/剩余额度，**每 5 秒**刷新）、AppID、Access Key（password，已配置时 placeholder 显示打码值，留空=不改）、音色 ID、保存、测试连接、参考音频下载 | input/按钮 | `GET /voice/packs/cloud-stats?id=voice-cloud`（`client.js:2877`）、`GET/POST /voice/packs/cloud-config`、`POST /voice/packs/test`（`client.js:2919-2941`） |
| **触发规则** | 允许谁触发（仅主人/任何人/指定成员）、每分钟/每小时上限、允许 AI 主动发语音（默认关） | select/number/switch | `GET/POST /voice/rules`（`client.js:2982`、`client.js:3034-3037`、`client.js:3091-3108`） |

只读项：体积、端口、运行态、云端用量、`config.toml` 落盘说明（`client.js:2962-2963`）。此页**没有**高级设置抽屉。

#### 2.6 Token 额度 `tokens`（`TokenTab`，`client.js:6274-6385`）

| 块 | 字段 | 控件 | 键 / API |
| --- | --- | --- | --- |
| **省钱清单**（`SaveTokenEntry`，`client.js:3381-3391`） | 「打开省钱清单」→ `SaveTokenTipsModal`：哪些设置影响花费、在哪改、三档预设 | 按钮 + 弹窗 | 纯前端（读当前 `qq` / `unified` 草稿） |
| **按会话花费**（`CostCard`，`client.js:3393-3475`） | 今日总花费/总 token、每个会话一行（群/私聊、花费、token）、「换一条新会话」 | 只读 + 按钮 | `POST /bridge {action:"token-summary"\|"local-filter"\|"session-reset"}` |
| 顶部摘要 | 今日日期（「每天 00:00 重置」）、总花费、总 token、总额度已用比例；徽标：总额已达上限 / 今天已提醒过 / 价目表版本 / 数据源 | 只读 | `budget.day/usage.total/ratios.total/blocked.total/alertedToday/priceTable.version/source`（`client.js:6293-6308`） |
| **QQ / 其他花费** 两张卡 | 每张：今日花费 + token、人民币额度、token 额度、快捷加数 chips、清空、两条进度条 | `LimitField`（`client.js:6165-6200`）+ chips | `limits.qq/other.{cny,tokens}`（`BudgetScopeCard`，`client.js:6227-6273`） |
| **SurfCore 总额度** 卡 | 同上 + 快捷：设为 ¥8 / 设为 8M / = QQ+其他 之和 / 只留总额度 / 清空总额 | 同上 + 5 个 chip | `limits.total`；提示「总限额是额外天花板，分项谁先到按谁停」 |
| 脚注 + 保存 | 「金额与 token 是两套独立额度」「80% 弹窗每天只弹第一次」「保存后立即生效」+「保存额度」 | 按钮 | `onSave` → 主组件 `save(false)`；提交 `POST /token-budget {limits}`（`client.js:6767-6771`） |

输入解析在 `parseBudgetInput()`：人民币接受 `¥ / ￥ / 元 / 块 / CNY` 与千分位；token 接受 `k/m/b/万/亿` 后缀。渲染回填在 `formatBudgetInput()`。初值 `GET /token-budget`，**每 30 秒**轮询一次，但轮询不会覆盖正在改的草稿（`client.js:6706-6710`）。

#### 2.7 记忆 `memory`（`MemoryTab`，`client.js:5360-5683`；`MemoryCardPanel`，`client.js:3844-4165`）

页面顶部先选「记忆方式」：叙事记忆（衰减卡 + 全量卡）/ 向量记忆（按当前消息检索）。切换只改「读哪一份」，两套存储都在继续写（`client.js:5494-5510`）。

| 块 | 字段 | 控件 | 键 / API |
| --- | --- | --- | --- |
| 顶部提示 | 当前加载「衰减记忆卡」；全量卡只存档不注入；QQ 注入文件路径 | 只读 | `status.loadedLabel`、`status.paths.promptQq`（`client.js:3958-3966`） |
| 容量卡 | 进度条 + 级别 chip +「字数/上限（百分比）」+ 五种清晰度计数 + 最初/锚点；`maxChars`（0=不限）、`warnChars`；立即整理、压缩到 80%、手动记一条、确认提醒 | number ×2 + 按钮 | `unified.memoryCard.maxChars/warnChars`；`POST /memory-card {action:"maintain"\|"compact"\|"ack"}` |
| 手动记一条 | 内容、重要度 1–100、scope（QQ / 共享） | textarea/number/select | `POST /memory-card {action:"add", text, importance, scope}`（`client.js:4008-4018`） |
| 记忆卡规则（`Section`） | 启用、全量卡上限（GB）、QQ 注入上限（字）、最近 N 天保持清楚、多少天后模糊 / 可遗忘、每日整理时间、满 100% 自动压缩、容量告警私聊管理员 | switch/number | 全部写 `unified.memoryCard.*`（`client.js:4077-4102`） |
| **记忆互通圈** | 主人私聊可读群记忆、可读群号、最多显示群记忆；默认隔离，同圈至少两个群，私聊记忆永不进群 | switch/input | `unified.memoryCard.sharing.privateReadsGroups / privateGroupIds / privateGroupLimit`（`client.js:4020-4045`） |
| 最近记忆 | 初次相遇（来源/日期/合并条数/预览）、多选操作（设为初次相遇 / 合并为一个事件 / 恢复自动）、合并标题 + 合并后置顶、每条：清晰度/平台（QQ / 共享）/群或私聊/合并/她自己说的/最初/重要度/置顶 + 置顶/忘记 | checkbox/number/按钮 | `POST /memory-card {action:"pin"\|"forget"\|"merge-memories"\|"set-first-meet"\|"clear-first-meet"}`（`client.js:4103-4151`） |
| QQ 注入预览 | `<pre>` 滚动，显示当前 QQ 注入文本与字数 | 只读 | `data.promptQq`、`status.promptChars.qq`（`client.js:4152-4155`） |
| 完整记忆卡 | `memory-card.md` 原文 | 只读 | `client.js:4156-4157` |
| 备份 | 文件、体积、时间、恢复（二次确认） | 按钮 | `POST /memory-card {action:"restore", name}`（`client.js:4158-4161`） |
| **全量记忆卡**（`FullMemoryCardPanel`，`client.js:4168-4236`） | 只存档说明、条数/体积/上限、软上限告警、损坏告警、搜索框 + 搜索/显示最近、条目列表（平台/重要度/匹配分）、原文预览 | input/按钮 | `GET /memory-card/full?q=&limit=40` |
| **向量记忆** | 启用向量存储、runtime/模型状态、重建索引、模型库列表/检索；两套存储独立 | switch/input/按钮 | `GET/POST /vector-memory`、`GET /embedding-packs`、`POST /embedding-packs/*`（`EmbeddingPackPanel`，`client.js:4948`） |

#### 2.8 扩展 `extensions`（`ExtensionsTab`，`client.js:5684-5747`）

- info 条：后续功能从扩展接（杀戮尖塔启动器 / 贴吧），扩展默认关闭，开启等于允许在本机执行代码（`client.js:5721-5722`）。
- 高级 → 平台接入卡：每个平台 `名称 + 已接入/预留 + 能力串 + id/内置或扩展`（`client.js:5723-5728`）。
- **功能扩展**：每个扩展一张卡：名称、状态徽标（运行中/已启用/关闭）、描述、`id · v版本 · 作者 · 能力`、路由；启用/停用、重载；`Section 配置 JSON（高级）` + 保存配置（`client.js:5732-5745`）。配置是**自由 JSON**，保存前 `JSON.parse` 失败只弹 toast。
- 端点：`GET/POST /extensions {action:"toggle"\|"config"\|"reload"}`。

#### 2.9 全部参数 `advanced`（`AdvancedTab`，`client.js:5748-5785`）

- 红框警告：「真正全部」的参数树，改完仍要按底部保存（`client.js:5767-5769`）。
- scope 选择：`QQ config.json` / `合体 unified config`（`client.js:5770-5773`），两个草稿各自独立。
- 参数来自 `flattenFields()`：把对象扁平化成 `path/label/kind/value`，`inferKind()` 按值类型推控件（boolean→switch、number→number、字符串数组→list、对象→json、>160 字字符串→textarea）。
- 分组键 = 路径前两段；查询只匹配 `label + 路径`；每组 `Section` 在搜索时或组数 <8 时默认展开（`client.js:5776`）。
- 每个字段的 hint 被强制改成完整路径（`client.js:5779`），所以这一页同时是「配置键字典」。

#### 2.10 诊断 `diag`（`DiagnosticsTab`，`client.js:5788-5999`）

| 块 | 内容 | 端点 |
| --- | --- | --- |
| 动作条 | 重新体检、备份全部配置 | `GET /diagnostics`、`POST /diagnostics {action:"backup"}`（`client.js:3467-3494`） |
| 体检卡 | 每条 `✓/✗ 名称` + 详情；整体徽标「通过/有项不可用」 | `diag.checks`（`client.js:3506-3508`、`client.js:3523-3525`） |
| 路径卡 | `diag.paths` 的键值 | `client.js:3509-3511`、`client.js:3526-3528` |
| 高级 → 日志 | 「读取日志」→ 插件日志 + 桥接日志两段 `<pre>` | `GET /logs?lines=160`（`client.js:3480-3486`） |
| 高级 → 备份 | 备份列表（名称/体积/时间/恢复，含 confirm） | 列表取 `GET /config` 的 `backups`（`client.js:3473-3476`）；恢复 `POST /diagnostics {action:"restore", name}`（`client.js:3495-3504`） |

#### 2.11 外壳、底部与全局弹窗

- 头部：标题 `SurfCore` + 版本徽标 `v…` + 一颗 QQ 状态点（`platformStart.qq` 关时显示「QQ 关」），点色由启动开关与桥接运行态共同决定（`client.js:6858-6867`）。副标题写明「一个窗口管 QQ 的桥接与参数、角色人格、记忆卡、目的机制、语音与扩展接口」。
- 底部（`client.js:6879-6885`）：「保存并生效」「仅保存（不重启）」「撤销改动」「重新读取」四个按钮；右侧 dirty 文案「● 有改动还没保存（改了不点保存 = 没生效）」或「已保存」；`toast` 文本也贴在右侧（4 秒后自清，`client.js:6619-6622`）。
- 加载态：两份配置任一为空时只渲染头 + 「正在读取配置…」+「重试」（`client.js:6832-6837`）。
- **token 80% 弹窗**（`client.js:6926-6937`）：「今天第一次也是唯一一次」，列出已达 80% 的分项/总额；按钮「去调高额度」「知道了」；点遮罩关闭。
- **记忆卡容量弹窗**（`client.js:6938-6949`）：80/90/100% 三档；按钮「立即压缩到 80%」「去记忆页看看」「2 小时后再提醒」「本次不再提醒」。触发靠**每 60 秒**拉一次 `/memory-card` 并比较 `level > acknowledgedLevel`（`client.js:6712-6732`），「2 小时后」靠 `memorySnoozeRef` 本地计时。
- **获取网盘资源弹窗**（`client.js:6887-6925`）：夸克 / UC / 迅雷 / 百度四个入口，可「打开」或「复制链接」；百度 / UC 未配置时按钮禁用。
- **更新 / 兼容 / 安全提醒 / 错误**等弹窗：`UpdatesModal`、`CompatModal`、`GateAlertModal`、`ErrorModal`（见 §4）。

### 3. 交互与状态

**3.1 草稿模型（核心）**

- 两份草稿 + 一份基线：`qq` / `unified` 是可变草稿，`saved` 是 `JSON.stringify({qq,unified})` 的快照字符串（`client.js:6701`）。
- `dirty` = 两份草稿的 JSON 与基线不等 **或** 额度草稿与服务端额度不等（`client.js:6738-6739`）。没有字段级 dirty，也没有逐字段校验；比较整串意味着键顺序/空白变化也会算「有改动」。
- 所有编辑都走 `setQqPath/setUnifiedPath`：`clone → setPath → setState`（`client.js:6734-6735`）。`setPath` 接受数组或 `"a.b"` 字符串并归一化（2026-10-24 的字符串按字符遍历 bug 记录在文件头部注释里）。
- 表单里混着几种「立即生效、绕开草稿」的控件：目的页预览/试一次，以及各类「立即同步/刷新」按钮。

**3.2 保存顺序与副作用**

`save(restartBridge)`（`client.js:6744-6801`）顺序固定：

1. 若额度脏：先 `POST /token-budget {limits}` 并回填（`client.js:6767-6771`）→ **额度先落盘**；后续配置保存若失败，额度已经生效（部分成功）。
2. `POST /config {qq, unified, restartBridge, resetSessions, baseStamp}`（`client.js:6774`）。
3. 服务端比对 `baseStamp`：配置在加载后被别处改过时返回 `409 CONFIG_STALE`，前端**不覆盖**，提示「请点「重新读取」后再改」（`client.js:6775-6784`）。
4. 用响应回填两份草稿并更新基线 + 版本戳；`notify` 汇总「已保存 / 桥接已重启 / 桥接重启失败 / 有提示」；`warnings` / `notes` 显示在 body 顶部（`client.js:6786-6799`）。
5. `loadOverview()` 刷新概览（`client.js:6799`）。

注意：**任一标签页点保存都会重写两份配置**（请求体带全部两份），所以「在 QQ 页改一个开关」也会把 unified 草稿整份提交（版本戳只防并发覆盖，不缩小写入范围）。

**3.3 轮询与定时器（插件侧）**

| 位置 | 周期 | 内容 |
| --- | --- | --- |
| 额度 | 30 s | `GET /token-budget`（`client.js:6707-6710`） |
| 记忆卡容量 | 60 s | `GET /memory-card`，用于弹窗判定（`client.js:6712-6732`） |
| 安全提醒 | 15 s | `GET /gate-events`（概览页，`client.js:1890-1894`） |
| 云端语音用量 | 5 s | `GET /voice/packs/cloud-stats` |
| 语音包安装 | 1.5 s ×240 | `GET /voice/packs` |
| 概览/其余页面 | **不轮询** | 只有首次挂载与手动刷新（`client.js:6704`、`loadOverview`） |

**3.4 提示与错误**

- 顶层 `err` 放在 body 顶部红字（`client.js:6871-6872`），不自动消失；`toast` 4 秒消失（`client.js:6619-6622`）。
- 卡片内自成体系的提示：`qbw-ok / qbw-err / qbw-warnbox / qbw-dangerbox / qbw-infobox`，例如更新结果、体检结果、保存告警。
- 危险动作一律 `confirm`：删除角色、忘记记忆、恢复备份、换新会话、立即试一次、关闭温柔模式时丢弃上下文。
- 旧宿主兼容提示是「文案级」的：`/dsh/model` 未注册时会提示「宿主插件还是旧代码：重启 DSH 或升级 SurfCore」（`client.js:3146`）。

**3.5 脱敏与只读**

- `password` 类控件只显示「已设置（保持 ******** 不变）」占位，不回显真值；云端 Access Key 回显的是服务端给的打码值。
- 强制只读：`self.mid` / `self.name`（`client.js:3565`）、全量卡与注入预览（纯展示）。
- 但「全部参数」页会把 `dsh.authToken`、`snowluma.accessToken`、`consoleToken`、`webSearch.apiKey` 等 password 键以同样控件暴露，只是值不回显、可覆盖。

**3.6 保存/重启提示的措辞差异（容易误会）**

- QQ 侧统一说「保存后需要重启桥接才全部生效」（`client.js:3581-3583`）。
- 人格卡/记忆卡说「保存即生效」。
- 目的页提示「节奏参数要重启桥接」（`client.js:2695-2699`）。
- 底部两个保存按钮的语义：`保存并生效` = 写盘 + 重启 QQ 桥接（QQ 启动开关关闭时禁用）；`仅保存（不重启）` = 只写文件，QQ 侧下次重启桥接才生效（`client.js:6880-6881`）。

### 4. 组件清单（内部函数组件）

| 组件 | 用途 | 复用位置 |
| --- | --- | --- |
| `Row` | 标签 + 提示 + 右侧控件的行布局 | 几乎所有卡片（`client.js:331`） |
| `ListInput` | 逗号分隔列表输入，保留原始文本、失焦规范化 | `Field` 的 list/times（`client.js:342`） |
| `Field` | 按 `kind` 渲染 9 种控件 | `FieldGroups`、QQ 早安问候、全部参数（`client.js:378`） |
| `FieldGroups` | 按组渲染 `Section` + 字段 | QQ 页（`client.js:433`） |
| `JsonCell` | JSON 文本框 + 解析错误提示 | `Field(kind:"json")`（`client.js:513`） |
| `Section` | 可折叠分组（`collapsible=false` 时强制展开） | 全局（`client.js:593`） |
| `AdvancedSettings` | 默认折叠的「高级设置」抽屉 | 6 个标签页：概览/角色/QQ/记忆/扩展/诊断（`client.js:609`） |
| `StatusDot` | 三色状态点 | 头部、概览卡（`client.js:613`） |
| `Btn` | 按钮（`kind` 决定 `qbw-btn2/3/danger`） | 全局（`client.js:617`） |
| `AdminCard` | 管理员 QQ 身份卡（QQ/称呼/温柔/审计） | QQ 页（`client.js:701`） |
| `AuditModal` | 管理操作记录（最近 50 条） | 管理员卡（`client.js:626`） |
| `IdListEditor` | ID 列表 + chips + 单删 + 格式标红 | 白名单、黑名单、同步范围（`client.js:795`） |
| `WhitelistCard` | 群/私聊白名单 + 全放行开关 | QQ 页（`client.js:835`） |
| `BlacklistCard` | 人/群/私聊三档黑名单 | QQ 页（`client.js:895`） |
| `PlatformStartCard` | 平台启动开关 + 未保存提示 | QQ 页（`client.js:963`） |
| `DshRepairCard` | DSH 注册（MCP / bundle）修复 | QQ 高级（`client.js:531`） |
| `UpdatesModal` / `CompatModal` / `GateAlertModal` / `ErrorModal` | 更新详情 / 插件体检 / 安全提醒 / 统一错误弹窗 | 概览页（`client.js:1400`/`1602`/`1658`/`1713`） |
| `LimitReportCard` | 「今天叫不醒它」唤醒额度卡 | 概览页（`client.js:1696`） |
| `OverviewTab` | 概览 | `overview`（`client.js:1732`） |
| `QqFishGuardStatusCard` | QQ 鱼群最近触发 | QQ 高级（`client.js:2447`） |
| `PurposeCard` | 目的机制设置/状态/预览 | 目的页（`client.js:2496`） |
| `PurposeTab` | 目的页外壳 | `purpose`（`client.js:2834`） |
| `ClosureCard` | 对话收尾判断 | QQ 高级（`client.js:2850`） |
| `ToolProfileArea` / `GroupPolicyArea` / `GroupPolicyPanel` | 工具面 / 群管理（群分层） | QQ 高级（`client.js:2906`/`2915`/`2929`） |
| `ModelSettingsCard` | DSH 模型与思考强度 | QQ 页（`client.js:3001`） |
| `SaveTokenTipsModal` / `SaveTokenEntry` | 省钱清单弹窗 / 入口 | Token 额度页（`client.js:3286`/`3381`） |
| `CostCard` | 按会话 token 花费 + 换新会话 | QQ 页、Token 额度页（`client.js:3393`） |
| `QQTab` | QQ 页 | `qq`（`client.js:3477`） |
| `PersonaEditor` | 人格卡编辑（分层/场景）+ 备份恢复 | 角色页（`client.js:3618`） |
| `MemoryCardPanel` | 衰减记忆卡三视图 | 记忆页 summary/details（`client.js:3844`） |
| `FullMemoryCardPanel` | 全量记忆卡检索 | 记忆高级（`client.js:4168`） |
| `CloudStats` / `CloudForm` | 云端语音用量 / 密钥表单 | 语音页（`client.js:4237`/`4280`） |
| `VoiceTab` | 语音页 | `voice`（`client.js:4376`） |
| `EmbeddingPackPanel` | 向量记忆模型包管理 | 记忆页（`client.js:4948`） |
| `MemoryTab` | 记忆页外壳 + 记忆方式 / 互通圈 | `memory`（`client.js:5360`） |
| `ExtensionsTab` | 扩展管理 | `extensions`（`client.js:5684`） |
| `AdvancedTab` | 全部参数树 | `advanced`（`client.js:5748`） |
| `DiagnosticsTab` | 诊断/备份/日志 | `diag`（`client.js:5788`） |
| `CharactersTab` | 角色包管理 + 人格卡 | `characters`（`client.js:6001`） |
| `LimitField` / `BudgetChips` / `BudgetMeter` / `BudgetScopeCard` | 额度输入 / 快捷加数 / 进度条 / 分项卡 | Token 额度页（`client.js:6165`/`6201`/`6212`/`6227`） |
| `TokenTab` | Token 额度页 | `tokens`（`client.js:6274`） |
| `SurfCoreSettings` | 总壳（head/tabs/body/foot + 三个弹窗 + 保存逻辑） | 设置页唯一入口（`client.js:6590`） |

非组件但被多处复用的工具：`api()`（`client.js:196-215`）、`useStyleOnce()`（`client.js:217-227`）、`fmtTime/fmtBytes`（`client.js:229-238`）、`parseIdListText`（`client.js:469-471`）、`parseBudgetInput/formatBudgetInput`（`client.js:3680-3706`）。

## 二、浏览器控制台

页面由桥接进程直接返回：`GET /` → `readFileSync(ROOT/public/console.html)`（`bridge.js:4020`）。没有构建、没有外部 JS/CSS，全部内联（`console.html:21-1758` 是 `<style>`，`console.html:2744-5414` 是唯一的 `<script>`）。

### 1. 导航与页面

侧栏是三段式：品牌 → `nav-label` 分组（工作空间 / 聊天行为 / 管理）→ `#mainNav` 里 **9 个按钮**（`console.html:1754-1774`）。每个按钮只有 `data-view`，没有路由组件；切换页面 = 给所有 `[data-page]` 元素设 `hidden`（`console.html:4342`）。

| 顺序 | 按钮（图标） | `data-view` | 页面 key | 该页可见的 section |
| --- | --- | --- | --- | --- |
| 1 | 运行总览 ◫ | `overview` | `overview` | `#overviewSummary`（`1779`）、`#section-activity`（`1794`）、`#section-silent`（`2428`）、`#section-dsh`（`2436`） |
| 2 | 会话与审批 ☷ + 计数 | `sessions` | `sessions` | `#section-sessions`（`1786`）、`#section-pending`（`1790`） |
| 3 | 人格与角色 ◉ | `persona` | `persona` | `#section-persona`（`1798`） |
| 4 | 二代仿真 ◈（V2） | `social-v2` | `social-v2` | `#section-social-v2`（`1950`） |
| 5 | 黑话词库 ▤ | `slang` | `slang` | `#section-slang`（`2277`） |
| 6 | 令牌与花费 ◧ | `usage` | `usage` | `#section-usage`（`2535`） |
| 7 | 访问与安全 ⊙ | `access` | `access` | `#section-whitelist`（`2410`）、`#section-security`（`2453`）、`#section-token`（`2479`） |
| 8 | 调试与运维 ⌘ | `operations` | `operations` | `#section-test-send`（`2489`）、`#section-maintenance`（`2506`）、`#section-notify`（`2518`） |
| 9 | 工具参考 ⓘ | `reference` | `reference` | `#section-reference`（`2393`） |

> 2026-10-26 起「语音」导航入口已删；2026-11-27 起**旧群聊行为页（一代社交）与总览的模式卡一并删除**，控制台不再有任何「运行模式」入口。
> `#section-voice` 区块仍保留（页内 JS 绑在它的元素上），但没有 `data-page` 且自带 `hidden`，永远不会显示。

页面注册表是 `consolePages` 一个对象，共 **9 项**（`console.html:4320-4330`），每项三句话：面包屑标题 / `h1` 主标题 / 副标题——这也是切页时唯一被改的文案（`console.html:4349-4352`）。

其他与导航有关的约定：

- **顺序排版**：`#section-silent`、`#section-activity` 用 CSS `order` 重排（`console.html:673-700`），因为它们和别的卡片共享 `overview` 页。
- **深链接**：切页写 `history.pushState(…#page)`（`console.html:4612`），监听 `hashchange`（`console.html:4624-4627`），首屏用当前 hash 初始化（`console.html:5199`）。
- **两个「链接式」入口**：概览底部「管理访问范围 →」和指标卡本身都能跳页（`console.html:1797-1798`、`console.html:2714`），靠 `data-view` + 冒泡委托（`console.html:4621-4623`）。
- **顶栏**：状态徽标 `#statusText`、主题按钮 `#themeToggle`、刷新按钮 `#refreshConsole`（`console.html:1786`）；刷新不是整页 reload，而是 `Promise.allSettled([refresh, refreshSessions, refreshPending, refreshSocialStatus, refreshV2Activity])` 后弹 toast（`console.html:4667-4672`）。

### 2. 每个页面的功能与对应端点

| 页面 | 功能块 | 端点 | 行号 |
| --- | --- | --- | --- |
| 全站 | 状态轮询（角色/活动日志/社交状态） | `GET /api/status` | `2831` |
| 总览 | 静默开关（静默时群友消息不投递） | `POST /api/role-mode {mode:"silent"\|"active"}` | `2559-2565`、`3258-3259` |
| 总览 | DSH 模型与思考强度（下一句生效，写入全局默认） | `GET /api/dsh/model`、`POST /api/dsh/effort` | `2567-2578`、`3053-3082`、`3248-3257` |
| 会话 | 会话映射表 + 单条「清除上下文」 | `GET /api/sessions`、`POST /api/session/reset {key}` | `3095-3116` |
| 会话 | 挂起审批 / 提问列表（只读） | `GET /api/pending` | `3118-3135` |
| 人格 | 人格列表、载入编辑、新建/改名/删除/副本 | `GET /api/roles`、`/api/roles/content?name=`、`/create`、`/update`、`/rename`、`/delete` | `2937-3003`、`3152-3196` |
| 人格 | 切换 / 清除当前人格 | `POST /api/role` | `3147-3151` |
| 人格 | 注入上限（1000–20000） | `POST /api/roles/limit {maxInjectChars}` | `3237-3245` |
| 人格 | 仿真提示词：读 / 存 / 还原备份（`qq-chat` / `qq-chat-v2` 各一份） | `GET/POST /api/preset/sim-prompt`、`POST …/restore` | `3024-3050`、`3210-3234` |
| 二代仿真 | 参数读取与保存（15 个折叠组 + 工具开关） | `GET/POST /api/socialV2/config` | `3369-3558` |
| 二代仿真 | 暂停 / 恢复 / 重置 / 立即唤醒 | `GET/POST /api/socialV2/activity`、`/reset`、`/wake {key,reason}` | `3996-4030` |
| 二代仿真 | 会话状态 / 全部会话状态 / 唤醒状态格式化 | `GET /api/socialV2/state?key=`、`/states` | `3560-3565`、`3778-3843`、`4031-4034` |
| 二代仿真 | 工具调用日志（表格，单元格点击展开全 JSON） | `GET /api/socialV2/tool-log?limit=200`、`POST …/tool-log/clear` | `3646-3680`、`4047-4059` |
| 二代仿真 | AI 反馈：加载 / 清空 | `GET /api/socialV2/feedback`、`POST …/feedback-clear` | `4035-4046` |
| 二代仿真 | 轻量记忆：加载 / 清空全部 / 单条清空 / 编辑 / 删除 | `GET /api/socialV2/memory?key=`、`/memory-clear`、`/memory-update`、`/memory-remove` | `3682-3776` |
| 二代仿真 | 初始提示词：按 key 加载/保存/删除，空 key 时列出全部 | `GET/POST /api/socialV2/initial-prompt` | `3846-3936` |
| 二代仿真 | 上线补历史「立即检查一次」 | `POST /api/socialV2/history-catchup {force:true}` | `3966-3993` |
| 二代仿真 | 语音库列表 / 试发（走与 AI 相同的校验与限流） | `GET /api/voice/list?probe=1`、`POST /api/voice/send {target,file,dryRun}` | `3308-3337`、`3339-3366` |
| 二代仿真 | 白名单会话快速选择（把 key 填进 4 个输入框） | `GET /api/status` 的 `allowGroups/allowPrivate` | `3938-3962` |
| 语音 | 语音包安装/启动/停止/试听/卸载、云端配置与测试、触发规则 | `GET/POST /api/voice/packs*`、`/api/voice/rules` | `5231-5411`（页面不可达，见 §四.1） |
| 黑话 | 三态列表 + 搜索 + 分页条数 + 全选 + 批量确认/拒绝/删除/恢复/研究 | `GET /api/slang`、`POST /api/slang/research`、`/batch-confirm`、`/batch-reject`、`/batch-delete`、`PATCH /api/slang/<id>` | `4238-4441` |
| 黑话 | 单条确认/编辑（弹窗）、拒绝、恢复、删除 | `POST /api/slang/<id>/confirm`、`PATCH/DELETE /api/slang/<id>` | `4324-4463` |
| 黑话 | 手动添加、立即提取、研究全部、参数保存 | `POST /api/slang`、`/extract`、`/config` | `4465-4518` |
| 访问与安全 | 白名单/黑名单/管理员保存 | `GET/POST /api/whitelist` | `3084-3093`、`3260-3269` |
| 访问与安全 | 安全拦截通知 + `state/` 权限状态与「重新检测」 | `GET/POST /api/security {interceptNotify\|rehardenStateDir}` | `4520-4550` |
| 访问与安全 | 控制台令牌：保存 / 生成随机 | `POST /api/console/token {token}` | `4552-4574` |
| 调试与运维 | 测试发送（群/私聊） | `POST /api/test-send {kind,id,message}` | `3270-3278` |
| 调试与运维 | 重启桥接 / 清空 QQ 聊天工作区 | `POST /api/restart`、`POST /api/workspace/reset` | `3279-3290` |
| 调试与运维 | 后台控制端引导（投递一条提醒给指定会话的 agent） | `POST /api/console/notify-ai {key,message}` | `3291-3300` |
| 令牌与花费 | 汇总卡 + 按会话表 + 价目表 + 逐轮 + 最近流水 + 清空账本 | `GET /api/tokens/summary?limit=200`、`/turns?key=&limit=200`、`/recent?limit=40`、`POST /api/tokens/reset` | `5113-5197` |
| 令牌与花费 | 消耗走势（手写 SVG，可切 24/72/168/720 小时与 cost/token 轴） | `GET /api/tokens/series?hours=` | `4808-4928` |
| 工具参考 | 纯静态 MCP 工具表（无接口） | — | `2524-2540` |

端点约定（看代码总结出来的，不是文档承诺）：

- 全部 JSON；除黑话单条用 `PATCH` / `DELETE` 外，其余只用 `GET` / `POST`（`console.html:4297`、`console.html:4304`、`console.html:4449`）。
- 失败约定是 `{ok:false,error}`；`api()` 本身**不检查 `ok`**，HTTP 200 + `ok:false` 也算「请求到达」，所以每个调用点都要自己判一次（`console.html:2755-2774` 对比 `console.html:3267-3268`）。
- 前缀统一 `/api/`，无版本号；命名有两种风格：小写连字符（`/api/test-send`、`/api/console/notify-ai`、`/api/workspace/reset`）与驼峰（`/api/socialV2/*`，唯一一组）。
- 有 2 个端点 GET 同时承担「读配置 + 读列表」：`/api/whitelist`（`console.html:3086`）、`/api/slang`（`console.html:4315`、`console.html:4491` 各取一部分）。
- 少数端点把参数放 query 而不是 body：`/api/roles/content?name=`、`/api/socialV2/state?key=`、`/api/socialV2/initial-prompt?key=`、`/api/tokens/turns?key=&limit=`。

### 3. 鉴权与令牌输入流程

1. **入口带 token**：桥接启用鉴权后，根路径会重定向到带 `?token=` 的地址；页面第一段脚本把它存进 `localStorage.consoleToken`，并用 `history.replaceState` 把 token 从地址栏抹掉（`console.html:2745-2753`）。
2. **每次请求带 token**：`api()` 统一加 `x-console-token` 头（`console.html:2755-2759`）。
3. **401 交互**：收到 401 时 `prompt()` 让用户粘贴令牌，最多重试 2 次；仍失败则清掉本地令牌并抛 `未授权`（`console.html:2760-2772`）。注意 `prompt()` 被取消（返回空）也会清令牌并直接失败。
4. **改令牌**：访问与安全页底部「控制台访问令牌」——password 输入框 + 保存令牌 / 生成随机令牌（`console.html:2605-2613`）。前端校验「至少 16 位」（`console.html:4556-4559`），保存成功后把新值写回 `localStorage` 让当前页继续可用（`console.html:4568-4569`）；「显示令牌」按钮是后来插入的（`console.html:4765-4774`），页面 HTML 里没有这个按钮。
5. **失败观感**：401 会触发顶部横幅「访问令牌无效或已取消输入。请使用启动日志中的控制台链接重新打开。」（`console.html:4664`），并把 DSH/SnowLuma 指标置为「未知 / 过期」（`console.html:4653-4662`）。

服务端侧（桥接侧）对应实现：

- 令牌来源：`config.consoleToken`，非法/为空则回退到自动生成并持久化到 `state/console-token`；**为空时拒绝以无鉴权方式启动控制台 API**（`bridge.js:3731-3745`）。
- 校验：每个请求都要 `x-console-token` 头**或** `?token=` 查询参数，不匹配则 401（浏览器导航请求回一段 HTML 提示，XHR 回 JSON `{ok:false,error:"未授权：请提供控制台访问令牌"}`，`bridge.js:3872-3889`）。
- 免鉴权例外：`/favicon.ico`、`/apple-touch-icon.png` 直接 204，避免 DevTools 刷 401 噪音（`bridge.js:3850-3853`）。
- 无令牌的「智能体调用」默认拒绝，只对 `/api/status` 放行一个最小对象（`bridge.js:3919`、`bridge.js:3985`）。
- 令牌更换：`POST /api/console/token` 会同时改内存与 `state/console-token`（`bridge.js:4907-4911`）。
- 特例：云端语音「参考音频下载」把令牌拼在 query 上开新窗口（`console.html:5406-5408`），因为 `<a>` 无法带头。

### 4. 前端约定

- **主题**：`<head>` 里先跑一段内联脚本，在样式表之前决定 `data-theme`，避免首屏闪一下浅色（`console.html:8-20`）；浅色变量在 `:root`（`console.html:22-105`），深色在 `[data-theme="dark"]` 整段覆盖（`console.html:1337-1412`）；切换按钮逻辑在 `console.html:5206-5229`：写 `localStorage` 的 `qq-console-theme`，没存过就跟随系统 `prefers-color-scheme` 并监听变化；`aria-pressed` / `aria-label` / `title` 同步更新（`console.html:5213-5221`）。
- **布局**：固定 234px 侧栏 + `margin-left` 主区（`console.html:183-194`、`console.html:302-305`）；两个断点 1180px / 760px（`console.html:1044-1323`，760px 以下侧栏变成横向滚动导航、`#mainNav` 隐藏图标与计数）；装饰性光斑 `.bg-decor` 固定层 + 内容层 `z-index:1`（`console.html:1414-1458`）；`prefers-reduced-motion` 关掉所有动画（`console.html:1324-1331`、`console.html:1706-1721`）。
- **搜索**：索引在页面加载时一次性建好——每个 section 的 `h2` + 每个 `details>summary` + 每个 `input/textarea/select`（`console.html:4700-4708`）；匹配串是「页面标题 + 条目文本 + 控件 id」（`console.html:4714`），最多 12 条；点击后：切页 → 逐层展开祖先 `details` → 若是黑话分页则先切 tab → `scrollIntoView` + `focus` + 2 秒高亮（`console.html:4721-4733`）。键盘：`Esc` 关闭，`↓/Enter` 把焦点移进结果（`console.html:4740-4743`）；点空白处关闭（`console.html:4744`）。**按钮文字、表格内容、`<option>` 文本不在索引里**。
- **键盘与无障碍**：`skip-link`（`console.html:1762`、`console.html:4628-4632`）；加载时给所有没标签的控件自动补 `aria-label`，成对的 min/max 输入还会加「（下限）/（上限）」（`console.html:4675-4690`）；主要动作按钮统一加 `.primary`（`console.html:4692-4693`）；消息元素加 `role="status"`（`console.html:4694`）；黑话弹窗用 `MutationObserver` 管理焦点进出 + `Tab` 循环 + `Esc` 关闭（`console.html:4748-4764`）。
- **提示**：全局 toast 固定底部居中、4.2 秒消失（`console.html:4591-4597`、`console.html:997-1010`）；连接类错误走 `#connectionAlert` 横幅（`console.html:4653-4666`）；表单级反馈统一是 `.meta.ok` / `.meta.err` 行内文本；破坏性操作一律 `confirm`，失败用 `alert`（如 `console.html:3109-3113`、`console.html:4288-4292`）。
- **轮询**：核心 5 个刷新函数每 **3 秒**一次（`console.html:5202`）；用量看板另有一条 3 秒定时器，但只在当前页是 `usage` 时执行（`console.html:5204`）；语音库**不**进轮询，只在首次进二代页或点「刷新语音库」时探测（`console.html:4614-4615`、`console.html:3308-3309`）；轮询时刻意跳过正在编辑的控件（`console.html:2839`、`console.html:4061`、`console.html:4987-4988`）。
- **图表与安全**：控制台 CSP 是 `default-src 'self'`，所以不引图表库，走势图用 `createElementNS` 手写 SVG（注释 `console.html:4775-4788`）；所有外部数据插值都要过 `esc()`（`console.html:2775`），语音库文件名甚至专门写了注释说明「放一个恶意文件名即可注入」（`console.html:3325-3331`），价目表单价的覆盖值也走 `esc()`（`console.html:5100-5102`）。

## 三、两套界面的分工与重叠

先给结论：**两套界面写的是同一批配置文件，但覆盖的「面」不同**——设置页是「配置 + 内容管理」，控制台是「运行时观测 + 应急操作 + 黑话/人格/用量」。重叠区集中在「白/黑名单、二代参数、人格文件、语音包、重启」。

| 能力 | 插件设置页 | 浏览器控制台 | 权威 / 冲突 |
| --- | --- | --- | --- |
| 群/私聊白名单 | `allow.groups` / `allow.private` + 全放行开关 + 管理员一键加入（`client.js:515-565`） | 两个逗号分隔输入框（`console.html:2541-2558`），提交时**不校验格式**、只 `Number()` 过滤（`console.html:3261`） | 同一份 `config.allow`。控制台缺 `allowAllWhenEmpty`；设置页缺「保存后立即生效」的原子提示 |
| 黑名单 | 三档：`deny.users` / `deny.groups` / `deny.private`（`client.js:575-636`） | 只有群与私聊两档（`console.html:2550-2553`） | 桥接对 `deny.users` 做了「请求没带就保留原值」的保护（`bridge.js:4749-4755`），所以控制台保存不会抹掉人的黑名单；**但**控制台读失败时输入框为空（`console.html:3092` 的 `catch {}`），此时保存会清空群/私聊两份名单 |
| 管理员 | 独立卡片：管理员 QQ + 称呼 + 温柔开关 + 操作记录（`client.js:701-783`） | 一个 `ownerQQ` 输入框（`console.html:2547-2549`） | 控制台保存空值 = 清除管理员并 fail-closed（`bridge.js:4756-4765`）；设置页信息更全（含称呼与温柔模式） |
| 二代参数 | 10 组：唤醒/收尾/历史/发送/等待/上下文/主动/反馈/表情/语音/工具/媒体（`client.js:759-877`、`client.js:1693-1719`） | 15 个折叠组（`console.html:1950-2407`，保存逻辑 `3458-3558`） | 重叠 9 组；设置页独有 `closure`（对话收尾）、`tokenGuard`（防爆破）、`media`、`initialPromptMaxChars`；控制台独有工具开关 UI、逐会话初始提示词、轻量记忆、唤醒状态、工具日志、AI 反馈、暂停/重置/立即唤醒 |
| 语音包 | 安装/启停/云端密钥/试听/触发规则（`client.js:2966-3109`） | 同样一套（`console.html:2002-2079`、`5231-5411`）+ 二代页里的调试面板（`console.html:2138-2157`） | 能力重复度最高；控制台那页**实际打不开**（§四.1），所以运行态权威在设置页 + 二代页调试面板 |
| 人格提示词 | 编辑当前角色全文 + 历史备份（`client.js:2515-2561`） | 列表/新建/改名/删除/副本 + 注入上限 + **仿真提示词**（`console.html:2827-3234`） | 同一批 `roles/*.md`；控制台多了「仿真提示词」（预设源文件 → DSH preset 目录）与按代分小节；设置页多了备份恢复与「人格卡跟着角色走」的绑定 |
| 记忆卡 | 衰减卡 / 全量卡 / 记忆互通圈 / 注入预览（`client.js:5360-5683`） | **完全没有** | 权威在设置页 |
| 黑话 | 只有「黑话学习」参数组（`client.js:891-900`） | 完整词库：候选/确认/拒绝、批量、深度研究、参数（`console.html:2408-2523`、`4174-4518`） | 词条权威在控制台；参数两边同键（`slang.*`），都可写 |
| Token | 额度上限（`client.js:3823-3944`） | 用量/花费看板 + 清空账本（`console.html:2661-2712`） | 不同维度、不冲突；命名容易混（控制台还有「控制台访问令牌」） |
| 重启 | 概览启动/重启/停止 + 底部「保存并重启」+ QQ 页「重启 QQ 桥接」（`client.js:1154-1157`、`client.js:4289`、`client.js:1817-1821`） | 「桥接控制」一个按钮（`console.html:2632-2642`） | 语义相同（`/bridge restart` vs `/api/restart`），三处入口 |
| 目的 / 角色 / 记忆卡 | 全部在设置页 | 无 | 权威在设置页 |
| 模型与思考强度 | QQ 参数 `dsh.model` / `dsh.reasoningEffort`（`client.js:695-696`） | 独立卡片，且会写 DSH **全局**默认（`console.html:2567-2578`、`console.html:3075-3077`） | 同名概念、不同层：控制台改全局、设置页改 QQ 会话参数；调完一处会让人觉得另一处「没生效」 |

**同键双写清单**（这些键在两边都有输入框，改前先确认另一处不会被顺手覆盖）：

- `allow.groups` / `allow.private`：`client.js:532-547` ↔ `console.html:3263`。
- `deny.groups` / `deny.private`：`client.js:603-619` ↔ `console.html:3264`（`deny.users` 只有设置页，`client.js:595-601`）。
- `ownerQQ`：设置页经 `unified.admin.qq` 投影（`client.js:392-395`）↔ 控制台直接写（`console.html:3265`）。
- `socialV2.*`：`client.js:759-877` ↔ `console.html:3458-3552`（控制台按 15 个分组整体提交；表单里没有的子键不会出现在 body 里，是否保留取决于后端合并策略，改前先看 `saveV2Config` 的 body 形状）。
- `slang.*`：`client.js:891-900` ↔ `console.html:4503-4513`。
- `roles/<name>.md`：`client.js:2524-2531` ↔ `console.html:3163-3164`（同一个文件，后写者覆盖）。
- 语音包目录与 `voice/rules`：`client.js:3020-3037` ↔ `console.html:5310-5398`。

**一句话权威表**：配置内容（白/黑名单、参数）→ 两处都能写，以最后保存者为准；内容资产（人格卡、记忆卡、角色包）→ 设置页；黑话词库、运行观测、会话/审批、用量、应急重启 → 控制台。

## 四、边界与已知问题

1. **控制台的「语音」页打不开（代码级 bug，2026-10-26 已修）**：`#section-voice` 声明 `data-page="voice"`（`console.html:2002`），导航按钮也是 `data-view="voice"`，但 `consolePages` 没有 `voice` 键（`console.html:4577-4588`），而 `setConsolePage()` 对未知 page 直接回退到 `overview`（`console.html:4599`）。结果是点「语音」落到运行总览，`#section-voice` 永远 `hidden`。
   **修法（已采用）**：删掉导航按钮，并把区块改成**没有 `data-page`、自带 `hidden`**——
   这样 `data-view` 与 `data-page` 仍然一一对应（9/9，控制台静态契约测试要求），
   区块也永远不会被 `setConsolePage` 显示出来。
   ⚠️ 区块本身**保留没删**：页内还有 JS 绑在它的元素上（`vpLoad()` 等），删区块会连带坏掉控制台初始化。
2. **两类 401 互不相通**：控制台 `/api/*` 要 `x-console-token` / `?token=`（`bridge.js:3872-3889`）；设置页 `/dsh-surfcore/api/*` 要 DSH 会话，非 DSH 客户端会被 `connection.requestRejection` 拦成 401（`index.js:2151` 注释）。拿控制台令牌去调设置页 API（或反之）一定失败。
3. **设置页保存的爆炸半径**：任一标签页点「保存」都会把两份配置整份 POST（`client.js:6774`）；「全部参数」页能改任意键（包括各类 token 键），没有按页隔离。并发保护只到「加载时版本戳」这一层（`baseStamp`，冲突返回 409 让用户重新读取），不是字段级合并——两个窗口同时编辑，后保存者要么被拒、要么整份覆盖。
4. **额度先落盘、配置后落盘**：`save()` 先提交 `/token-budget` 再提交 `/config`（`client.js:6767-6774`），第二步失败时额度已生效，界面只显示一条错误。
5. **JSON 字段静默失败**：`JsonCell` 解析失败只显示红字，父组件保留上一次合法值，用户仍可点保存（`client.js:347-362`）；扩展配置的 `JSON.parse` 失败只弹 toast（`client.js:3376-3384`）。
6. **控制台白名单保存的「空表单覆盖」**：`refreshWhitelist()` 把异常吞掉（`console.html:3092`），GET 失败时输入框保持空；此时点「保存白名单」会提交空数组（`console.html:3260-3269`），等于清空白/黑名单，且 `ownerQQ` 也被清成空 → fail-closed。
7. **控制台不再提供模式切换**：运行模式已整体删除，总览页没有模式卡，桥接也不再写穿 DSH 设置；通道由消息 key 推导（主人私聊 / 白名单群 / 丢弃），不存在「切模式被回滚」。
8. **只在某些通道/平台出现的控件**：
   - `chat.*` / `social.*` 配置组与对应的设置页/控制台区块已随旧社交引擎删除；群聊行为现在只有 `socialV2.*`（白名单群通道）。
   - 通道固定后设置页没有模式下拉，控制台也没有模式卡；`simulation` 别名一并删除。
   - 云端语音表单只在装了 `voice-cloud` 时出现（`client.js:3089`、`console.html:5251-5253`）。
   - `state/` 权限告警只在 Windows 未提权时出现，并给出可复制的命令（`console.html:2589-2596`、`console.html:4523-4532`）。
   - 旧宿主兼容分支：`/dsh/model` 未注册时给出「宿主插件还是旧代码：重启 DSH 或升级 SurfCore」的降级文案（`client.js:3146`）。
9. **纯只读展示（不能改）**：设置页的概览 kv、唤醒额度卡、鱼群触发记录、云端用量、QQ 注入预览、全量记忆卡、体检与路径、`self.mid/name`；控制台的会话表、挂起列表、工具参考表、工具日志/记忆/唤醒状态（只提供清空与有限编辑）。
10. **深色主题下的硬编码颜色**：`PurposeCard` 用的是固定浅色（`#e3e6ee`、`#fafbff`、`#6aa9ff` 等，`client.js:1370`），在 DSH 深色主题里会显得突兀；语音页也用了 `#fff` / `#e66` / `#67c23a`（`client.js:2896-2908`、`client.js:3077-3078`）。控制台没有这个问题（全走 CSS 变量）。
11. **控制台的残余转义缺口**：语音库文件名已转义（`console.html:3325-3331`），但 `vpCard()` 直接拼 `p.name`、`about.summary/pros/cons`（`console.html:5260-5296`）。这些字段目前来自服务端常量，属残余风险而非可利用路径。
12. **控制台搜索覆盖面有限**：只索引 section 标题、`details>summary`、表单控件（`console.html:4700-4708`）；按钮文案、表格内容、`<option>` 文本搜不到，所以搜「Token 防爆破」「下一班」多半没结果。
13. **设置页 dirty 判定过粗**：整串 `JSON.stringify` 比较（`client.js:4170`），服务端回写只要键序或数字格式有差异就会一直显示「有改动还没保存」；没有字段级回滚。
14. **安装/探测类操作没有超时提示**：语音包安装轮询上限 240 × 1.5 s ≈ 6 分钟，超时后**静默停止**、界面仍显示安装中（`client.js:2989-2991`）。
15. **控制台 3 秒重绘黑话页**：每次 `refreshSlang()` 都重建表格与事件监听（`console.html:4238-4310`、`console.html:5202`），词条多时是明显性能点，也会打断正在进行的多选（`slangSelected` 是 Set，选中态保留，但滚动位置会跳）。
16. **插件侧没有本地化**：`locale/zh.json` / `en.json` 只有 `meta.title` 与 `meta.description` 两句（`zh.json:2-5`），标签页标题、导航名（`client.js:4077`、`client.js:4330`）和全部 UI 文案都是硬编码中文；控制台同样零 i18n。

17. **两套界面的叫法不统一（会误导排查）**：同一个东西在不同地方叫不同名字——限流/花费那块，设置页叫「Token 额度」、控制台叫「令牌与花费」（且控制台另有「控制台访问令牌」）；桥接内部历史标签是 `closed-agent` / `reserved2` / `chat`，控制台显示「二代仿真」，而代码里真正的路由概念是 `owner-private` / `group` / `drop` 三种**通道**；控制台的「会话映射」「工具参考」在设置页完全没有对应页，而设置页的「目的」「角色」「Token 额度」在控制台也没有入口（`client.js:6575-6587` ↔ `console.html:4320-4330`）。报障时先对齐叫法，否则容易两边各改一半。

## 五、未覆盖与复核建议

**已覆盖**：本次（2026-11-27）重新核对了设置页外壳、`TABS` 的 10 个标签、以及受影响的卡片与配置入口；控制台部分沿用 2026-10-26 的逐行梳理（当时 `console.html` 为 5416 行，当前 5453 行，差异主要是后续追加的逻辑）。`client.js` 当前 6978 行，早期逐行结论中未涉及本次改动范围的部分没有重新逐行复核。

**未覆盖 / 未验证**：

- 没有启动桥接或 DSH，**所有行为判断都来自代码路径，不是实测**（包括 401、空表单覆盖）。
- 没有逐条核对 `/dsh-surfcore/api/*` 每个 handler 的字段语义（例如 `/purpose/*` 的载体路由、`/characters` 的存档槽规则），只以客户端调用点与返回字段名为准。
- 没有覆盖 DSH 侧 `settings.section` 的宿主渲染行为（`order:7` 的实际排序、`label()` 何时被调用）。

**复核建议（按收益排序）**：

1. 用 `npm run preview:console` 离线预览：侧栏现在**没有**「语音」入口（2026-10-26 已删）。
   控制台的语音包/试发面板停在 `#section-voice` 里、永不显示；要恢复整页需同时把区块的 `data-page="voice"`、
   `consolePages.voice`、导航按钮一起加回来，并重新验证页内脚本。
2. 给设置页保存加 `version`/ETag（后端 `/config` 返回 revision，`POST` 带上），消除多窗口静默覆盖。
3. 把单位换算与默认值收敛到单一常量表（ms 为唯一存储单位，控制台只在渲染层换算），避免 90 秒 → 2 分钟这类丢精度。
4. 控制台白名单页加「读取失败禁用保存」，或保存前先 GET 一次做 diff，避免空表单清库。
5. 把本文 §三 的表当变更检查单：任何新增配置键，先决定归属（设置页 / 控制台 / 两者），再决定谁权威，并在表里加一行。




## 附录、配置键 → 界面入口（反查表）

用户问「这个键在哪改」时用这张表；同一键出现在两处时会标出（冲突判断见 §三）。

| 配置键（组） | 所在文件 | 设置页入口 | 备注 |
| --- | --- | --- | --- |
| `dsh.baseUrl/provider/model/reasoningEffort/authToken/allowRemote`、`agentPreset`、`workspaceTitle`、`sessionCwd` | QQ `config.json` | QQ 高级「连接与身份」（`client.js:692-704`） | 通道固定，没有运行模式 select |
| `snowluma.*` | QQ | QQ 高级「SnowLuma」（`client.js:705-715`） | `allowLaunch` 默认关 |
| `consolePort`、`consoleToken` | QQ | QQ 高级「控制台」（`client.js:716-722`）；控制台访问页另有一套令牌 UI（`console.html:2605-2613`） | 两处写的是同一个键 |
| `allow.groups/private`、`allowAllWhenEmpty`、`deny.users/groups/private` | QQ | QQ 页三张卡（`client.js:515-636`）；控制台访问页（`console.html:2541-2558`） | 控制台没有 `deny.users` 与 `allowAllWhenEmpty` |
| `ownerQQ` | QQ | 由 `unified.admin.qq` 投影（`client.js:392-395`）；控制台直接输入（`console.html:2547-2549`） | 控制台清空 = fail-closed |
| `socialV2.*`（含 wake/send/wait/proactive/context/history/feedback） | QQ | QQ 高级多组（`client.js:759-877`）；控制台二代页（`console.html:2081-2407`） | 重叠 9 组 |
| `socialV2.tools.*` | QQ | QQ 高级动态「二代 · 工具开关」（`client.js:1693-1695`）；控制台工具开关（`console.html:2101-2133`） | 同一份工具面 |
| `socialV2.closure.*` | QQ | QQ 高级「对话收尾判断」卡（`client.js:1634-1686`） | 控制台没有 |
| `socialV2.tokenGuard.*` | QQ | QQ 高级「Token 防爆破」（`client.js:791-798`） | 控制台没有 |
| `socialV2.sticker.*` | QQ | QQ 高级「表情包」（`client.js:1696-1706`）；控制台「表情包参数」（`console.html:2269-2295`） | — |
| `socialV2.voice.*` | QQ | QQ 高级「语音」（`client.js:1707-1719`）；控制台「语音库与语音发送（调试）」（`console.html:2138-2157`） | 控制台只做调试/试发 |
| `fishGuard.*`（QQ 侧：`fishIds/exemptIds/groupNestIds` 等） | QQ | QQ 高级「鱼群判定关键词 / 鱼群保护」（`QQ_FIELDS`，`client.js:1066`）+ QQ 触发卡（`client.js:2447`） | 触发卡只读 |
| `slang.*` | QQ | QQ 高级「黑话学习」；控制台「黑话系统参数」（`console.html:2492-2522`） | 词条本身只在控制台 |
| `webSearch.*` | QQ | QQ 高级「联网搜索」 | — |
| `greetings.*` | QQ | QQ 高级「QQ 早安问候」（`client.js:3584-3613`） | 需要互为好友 |
| `admin`、`platforms.start.qq`、`platforms.hideConsoles`、`bridge.startupNotify`、`persona.file`、`memoryCard.*`（含 `sharing.*`） | `unified` | 分别在管理员卡 / 平台启动卡 / 概览启动卡 / 角色页 / 记忆页 | `persona.file` 是旧入口；角色系统接管后角色包在 `~/.dsh/surfcore/characters/` |
| Token 预算 `limits.qq/other/total.{cny,tokens}` | 桥接侧额度账本 | Token 额度页（`client.js:6274-6385`） | 只用于花费/token 额度，与评论条数额度无关 |

