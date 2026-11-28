# 插件宿主（plugins/surfcore）

> 范围：DSH 插件 **宿主侧**（Node/主进程）模块 + bundle 装配文件。
> 不含设置窗口前端 `lib/client.js`（4000+ 行，另文），也不含桥接进程本身（`src/bridge.js`）。
>
> **引用约定**：文中 `lib/xxx.js:12` 指 `plugins/surfcore/lib/xxx.js` 第 12 行；
> 其他路径（如 `src/memory-card.js`、`src/token-budget.js`）一律写仓库相对全路径。
> 行号基准是 2026-10-26 工作树，改代码后需重核。
> **最后核对**：2026-11-27（核心模块范围重核）。配套阅读：总纲 [ARCHITECTURE.md](ARCHITECTURE.md) · 边界 [BOUNDARIES.md](BOUNDARIES.md) · 索引 [../README.md](../README.md)。

---

## 0. 插件在 DSH 里的位置

### 0.1 一条 loader 行，一个 bundle

`plugins/surfcore/cordis.patch.yml` 定义了一个 bundle，只插入 **一条** 行：

| 行 id | name | 角色 |
| --- | --- | --- |
| `surfcore` | `surfcore`（包名） | 主插件：host 全部能力 + client 设置窗口 |

- 主行 id 必须与包名一致，否则设置页/插件详情找不到（`cordis.patch.yml:6`）。
- 原 host-only 设置包（只提供 DSH settings 命名空间、用于切换全局运行模式）已随运行模式整体删除，
  目录、bundle 行与 `exports` 入口都不再存在；现在只有 `surfcore` 一条行，`config` 是 `{}`（`cordis.patch.yml:6-7`）。

插件包元数据：`main` 指向 `./lib/index.js`，`exports` 暴露 `.`、`./client`、locale、icon 与
`qq-tool-restrict.mjs`（`plugins/surfcore/package.json:7-15`）；
`dsh.bundle.patch` 依次挂 `cordis.patch.yml` + 两个 preset patch（`:36-43`）；
`dsh.client` 声明 `platform: web`、`inject: []`（`:44-47`）。

### 0.2 宿主入口与注入的 ctx 服务

`lib/index.js` 导出三样：`name = 'surfcore'`（`:166`）、`inject = ['webServer',
'connection', 'sessionController']`（`:167`）、`apply(ctx)`（`:169`），以及默认导出对象（`:3645`）。
实际用到的宿主服务远多于 inject 声明，都是运行时 `ctx.get()` 或可选访问：

| 服务 | 用途 | 位置 |
| --- | --- | --- |
| `webServer.register` / `port` / `protocol` | 注册路由（返回 disposer）；拼当前 DSH 地址喂桥接 | `lib/index.js:579`、`:3426`、`:524-530` |
| `connection.requestRejection` | API 层再挡一次（DSH 自己的准入判据） | `lib/index.js:592-594` |
| `sessionController.list` | token 用量启动回填（没有 list 就只靠后续事件） | `lib/token-budget.js:284` |
| `ctx.on('session/event')` | 实时 token 计量 + 上下文遥测 | `lib/index.js:310-316` |
| `ctx.effect(fn)` / `ctx.get('subprocess')` | 注册卸载回调；用于拉起桥接子进程 | `lib/index.js:3614`、`:213` |

### 0.3 生命周期与 dispose

所有路由 disposer 收进同一个数组，`route()` 每注册一条就 push 一个（`lib/index.js:579`）。卸载清理写在一个
`ctx.effect` 里（`:3614-3627`），顺序是：

1. `updates.dispose()` 与桥接心跳等定时器清理（`:3615-3617`）
2. `sessionEventOff()` 解绑 `session/event`、`billing.dispose()`、`tokenBudget.dispose()` 落盘最后一份用量
   （`:3618-3620`）
3. `memoryCardTimer.stop()`、`vectorMemoryTimer.stop()`、清角色自动存档与桥接自愈定时器（`:3621-3624`）
4. `extensionHost.deactivateAll()` 后逐个执行路由 disposer（`:3625-3626`）

插件日志按 2MB 滚动、只保留一代 `.1`（`lib/index.js:91-103`），双写 `state/plugin.log`
与控制台。激活最后一行日志会打印 surfcore 根与隐私策略版本，全部经 `maskPath()` 脱敏（`:3630`）。

**两个刻意的设计**：

- 插件不碰任何工作区目录。2026-10-22 起「按标记删/移旧工作区」的逻辑整段删除，注释写明
  「清理旧目录一律由人工或脚本先备份再动」（`lib/index.js:176-180`）。
- 语音链路在激活末尾自检 8765/9880 两个端口，缺哪个就在日志里直说（`:3633-3642`）。

---

## 1. 装配顺序

`apply()` 是单线性流程，顺序本身承载语义（后面的东西依赖前面已就绪）。按执行次序：

### 1.1 基础设施（同步）

1. `ensureDirs()` 建好 `~/.dsh/surfcore`、`backups`、`memory`、桥接 `state` 四类目录，失败静默
   （`lib/index.js:170`；实现 `lib/paths.js:74-78`）。
2. 建平台注册表并给内置 `qq` 挂运行态探针（`lib/index.js:182-183`；`lib/platforms.js` 的 `setStatus`）。
3. 建 `ExtensionHost`，注入 `platforms`、`bridge`（status/start/stop/restart/call 五个闭包）与 `pluginLog`
   （`lib/index.js:184-194`）。bridge 的 start/restart 包了闭包，每次调用重新取一次 `currentDshUrl()`
   （`:188`、`:190`）——避免把启动瞬间的端口记死。
4. 声明可变状态：`memoryCardTimer`、`vectorMemoryTimer`、`characterTimer`（`:196-198`）。

### 1.2 服务创建（同步，但有内部懒启动）

| 服务 | 创建位置 | 备注 |
| --- | --- | --- |
| `tokenBudget` | `:203-209` | 注入 ctx / dshHome / qqStateDir / 读 QQ 配置闭包 |
| `gateEvents` | `:211` | 闸门事件中心（桥接写、插件展示/确认） |
| `billing` / `contextTelemetry` / `personaClassifier` / `updates` | `:216-305` | 账单、上下文遥测、人设分类、组件更新 |

紧接着注册 token 采集监听（`:308-320`）：包在 try/catch 里，注册失败只记日志，不让插件整体起不来。

### 1.3 启动期的一次性动作

1. **平台启动开关**（`:325-331`）：`platformStartState()` 每次现读 `unified.platforms.start`，缺省为开
   （`:326-328`）。
2. **管理员称呼投影**（`:336-365`）：启动补一次投影，有变化才写 `config.json`；桥接在跑则 1.5 秒后重启它。
3. **角色系统迁移**（`:369-388`、`:477`）：只在已有旧记忆时建第一个角色，否则 skipped（`lib/characters.js`）。
   迁移后写 `current-role.json` 指针，并在 1.5 秒后**重启一次桥接**让它读新角色目录（`:380-381`）。
4. **定时器**：记忆卡、向量记忆、会话权限队列、角色自动存档（见 §1.4）。
5. **异步收尾**（`:3595-3596`）：`activateExtensions()` 与 `maybeAutoStartBridge()` 在路由注册之后跑，
   不阻塞激活；组件更新自检随后启动（`:3601-3605`）。

### 1.4 定时器与后台任务

| 任务 | 首次延迟 | 周期 | 位置 |
| --- | --- | --- | --- |
| 记忆卡整理 | 8 秒 | 10 分钟 | `lib/index.js:482`；`lib/memory-card.js` 的 `startMemoryCardTimer` |
| 向量记忆 | 见服务实现 | 见服务实现 | `lib/index.js:484` |
| 会话权限队列 | 立即 | 5 秒 | `lib/index.js:487-495` |
| 角色自动存档 | 10 秒 | 6 小时 | `lib/index.js:508-511` |
| 桥接自愈 | 立即一次 | 2 分钟 | `lib/index.js:3596`、`:3610-3611` |

所有定时器都调了 `.unref?.()`，不吊住进程（`:495`、`:509-511`、`:3611`）。

### 1.5 路由注册（顺序即匹配顺序）

单个 `route(kind, pathname, handler)` 包了四层准入（`lib/index.js:579` 起）：

1. 非回环 Host → 403（判据 `lib/http-guard.js`）
2. 非 GET 且不同源 → 403（`lib/http-guard.js`）
3. 非 GET 且 `content-type` 不含 `application/json` → 415
4. `connection.requestRejection(req)` 返回非空 → 用它给的 code 结束（`:592-594`）

handler 抛错统一 500 + 日志。

注册顺序：`/dsh-surfcore/api` 前缀（`:3426` 起，内部再按 pathname 分派）→ `/dsh-surfcore/ext` 前缀（`:3556`）
→ `/dsh-surfcore/health` 精确路由（`:3583`）。

---

## 2. 配置模型

### 2.1 两份文件，没有第二份真相

`lib/store.js` 开头把设计原则写成四条：**不搬家**（QQ 仍读 `<surfcore>/config.json`）、跨域设置单独放
`~/.dsh/surfcore/config.json`、每次写入前备份 + 原子写、给 UI 的读值脱敏而保存时
`********` 表示保持原值（`lib/store.js:1-11`）。两份文件的路径常量集中在
`lib/paths.js:23`（合体层）与 `:49`–`:51`（QQ 配置、模板、桥接 state）。

### 2.2 DEFAULTS 的层级

| 层 | 常量 / 来源 | 覆盖范围 | 位置 |
| --- | --- | --- | --- |
| QQ 默认层 | `config.example.json`（**文件即默认值**） | QQ 全量 | `lib/store.js:266`、`:270-274` |
| 合体默认层 | `DEFAULT_UNIFIED`（代码内常量） | 跨域设置 | `lib/store.js:25-103` |
| 用户层 | 两份实际文件 | 各自 | `lib/store.js:272`、`:303` |

**`config.example.json` 作为默认层**是这里最反直觉的一处：`readQqConfig()` 先读模板当 base，
再用用户 `config.json` 深合并（`:270-274`）。好处是模板里每加一个字段，老用户下次读配置就
自动有默认值；代价是模板不只是文档，**它是运行期默认值来源**。`readUnified()` 则用代码常量
`DEFAULT_UNIFIED`（`:302-306`）。

`DEFAULT_UNIFIED` 顶层键：`version` / `qqbotRoot` / `bridge` / `persona` / `admin` / `memory` /
`alignment` / `memoryCard` / `vectorMemory` / `extensions` / `platforms` / `ui` / `updates`（`:25-103`）；
`memoryCard` import 自 `src/memory-card.js` 的 `DEFAULT_MEMORY_CARD_CONFIG` 并浅拷贝（`:72-75`），
`vectorMemory` 同理 import 自 `src/vector-memory.js`（`:77`）。

### 2.3 合并规则

`deepMerge(base, patch)`：对象递归、数组与标量直接替换、`clone()` 走 JSON 往返，
**拒绝原型污染键** `__proto__` / `prototype` / `constructor`（`lib/store.js:123`、`:112`）。
`setPath` 在写入时也会把中间节点补成对象（`:143`）。

`readUnified()` 有一处**每次读都重算**的字段（`:302-306`）：

```js
config = deepMerge(DEFAULT_UNIFIED, user);
config.platforms.start = platformStartsFrom(user);   // 注意传的是 raw user，不是合并结果
```

`platformStartsFrom()` 的优先级（`:288-300`）：
`platforms.start.qq` 显式布尔 > 旧 `bridge.autoStart` > 旧 `platforms.enabled` 数组
> 默认 `true`。注释解释了为什么旧数组不能压过 `bridge.autoStart`：数组一直只是元数据，
压过去会把老用户「QQ 自动启动开着」吞掉（`:279-286`）。

`readUnified()` 还回一个 `hasAdmin`：**用户文件里是否明确写过 `admin`**（`:310-313`）。
因为合并后 `admin` 永远存在（默认空串），只看合并值会把升级后的旧字段 `ownerQQ` 永久当成「没配置」。
所有用到 admin 的地方都先判 `hasAdmin` 再决定传不传 `admin`（`lib/index.js:720-722`、`lib/store.js` 的 `readAll`）。

### 2.4 脱敏规则与 `********` 语义

脱敏集合是 **4 条精确路径**（`lib/store.js:143-148`）：
`dsh.authToken`、`snowluma.accessToken`、`webSearch.apiKey`、`consoleToken`。

- 读：`redactForUi()` 递归，命中路径且值非空才替换成 `MASK`（`********`），空值保持空
  （`:505-516`）。**只对 path 精确匹配**，所以 `snowluma.httpUrl` 之类照常返回。
- 写：`restoreMaskedSecrets()` 递归，命中路径且值等于 `MASK` 时用旧值填回（`:519-531`）。
  值不是 `MASK` 时保留用户输入；空串表示用户明确要清空（注释 `:518`）。
- 保存链：`restoreMaskedSecrets` → `deepMerge(current, restored)` → `normalize*` →
  `backupFile` → `writeJsonAtomic`（`:553-560`、`:562-569`）。`saveUnified()` 不做 restore
  （合体层没有 SECRET_PATHS 里的键），只做深合并 + 版本号 + 平台开关 + 记忆卡归一
  （`:571-591`）。`redactForUi` 对数组按索引递归（`:506`），`restoreMaskedSecrets` 对数组
  直接 `clone`（`:528`）——数组里不会出现点路径，两者行为一致。

### 2.5 原子写

`writeTextAtomic(file, text, { mode = 0o600 })`：`ensureDirs` → `mkdir -p` →
写 `<file>.<pid>.<ts>.tmp` → `chmod` → `rename` → 失败删 tmp 再抛（`lib/store.js:201-213`）；
`writeJsonAtomic` 只是 `JSON.stringify(value, null, 2) + '\n'` 再走同一条路（`:215-217`），
默认 mode 600 对配置与凭据文件都成立。

### 2.6 备份与保留策略

- 备份文件名 = `<安全label>-<ISO时间戳去冒号点><原扩展名>`，label 只保留字母数字下划线点横线
  与中文，其余替换成 `_`（`lib/store.js:223-225`）。**先备份再写**：每个 `save*` 都在写之前
  调 `backupFile`（`:557`、`:566`、`:588`）。
- 保留策略是**按来源分别保留 40 份**，不是全局 40 份（`:234-255`）。注释记录了原因：旧版全局
  40 份，而「一键全部备份」一次写 8 份，点 5 次就把 persona / config 的唯一历史副本挤掉了
  （`:236-237`）。分组依据是文件名里 `-YYYY-MM-DDTHH:MM:SS...` 之前的部分（正则 `:238`），
  不匹配的文件名会被当成独立来源。
- `listBackups(limit)` 按 mtime 倒序（`:257-270`），`/api/config` GET 带 20 条（`lib/index.js:616`）。

### 2.7 归一化与禁止键

保存前的收敛分两套（都是纯函数、可单测）：

- `normalizeQqConfig`（`:330-362`）：白名单/黑名单 id 列表（`allow.private/groups`、
  `deny.users/private/groups`）、`ownerQQ`、`consolePort`/`sendDelayMs`/`questionTimeoutMs` 夹取、
  `fishGuard`、`role.maxInjectChars`、`socialV2` 的媒体上限与工具开关。不认识的键**原样保留**（注释 `:329`）。
- `normalizeIdList`（`:317-320`）：接受数组或空白/逗号分隔字符串，只留 `^\d{4,15}$` 并去重；
  `finiteNumber`（`:322-327`）统一 clamp 与取整。

禁止键只有三个：`__proto__` / `prototype` / `constructor`，在 `deepMerge` 里静默跳过
（`lib/store.js:150`、`:165`）。这是唯一的「禁止键」机制，`normalize*` 不额外拦键名。

---

## 3. 设置页 API

前缀 `/dsh-surfcore/api`（`lib/index.js:102`）。所有端点共享 §1.5 的四层准入。
下表按域分组，只列动作名与作用，参数细节略。

### 3.1 概览与配置

| 端点 | 方法 | 作用 |
| --- | --- | --- |
| `/overview` | GET | 汇总面板：桥接、记忆卡、向量记忆、管理员、平台注册表、扩展、平台开关、更新、启动状态、SnowLuma 诊断、人设卡、当前角色、路径、文件信息（`:610-675`） |
| `/config` | GET | 两份配置的脱敏快照 + 路径摘要 + 最近 20 份备份 + 文件戳（`:679-689`） |
| `/config` | POST | 保存 `qq` / `unified` 任意子集；乐观并发戳；管理员投影；平台开关副作用；可选 `restartBridge` / `resetSessions`（`:690-842`） |
| `/logs` | GET | 插件日志 + 桥接日志尾部 |
| `/diagnostics` | GET/POST | 体检；`backup` 备份、`restore` 按前缀恢复（`:1636`） |
| `/platforms` | GET | 平台注册表全量运行态（`:3206`） |
| `/vector-memory` | GET/POST | 向量记忆状态、检索与重建（`:1184`） |
| `/embedding-packs` | GET/POST | 语义向量包（内置/云端）的安装与状态（`:1304`） |
| `/updates` | GET/POST | 组件更新检查与应用（`:3333`） |
| `/owner-audit` | GET | 主人消息审计（`:3180`） |
| `/privacy/explain` | GET/POST | 解释一段文本「会不会被搬运」，只回标签与计数 |

`/config` POST 是能力面最宽的一个端点，值得单独说明它的副作用：

1. **乐观并发**：请求带 `baseStamp` 时，若磁盘上的 `qq`/`unified` 文件戳变了就返回 409 `CONFIG_STALE`，
   拒绝整份回写（`:698-709`）。
2. **管理员投影**：`projectAdminSave()` 把管理员卡片对齐到 `qq.ownerQQ` + `qq.admin`，
   两边冲突时给 warning（`:711-729`）。
3. **保存即重算**：保存 `unified` 后立刻重渲染记忆卡；切了语音路由但目标端口没起会给 warning
   （`:759-777`）。
4. **平台启动开关副作用**：关 QQ → `stopBridge()`；开 QQ → `startBridge()`；`SURFCORE_SKIP_AUTOSTART=1`
   时整段跳过（`:793-809`）。
5. **`restartBridge` / `resetSessions`**：QQ 开关关着时**拒绝**执行重启，否则用户刚关的开关会被绕过
   （`:826-834`）。

—— 合起来的语义是：**保存配置 = 立刻改变运行态**，而不是等下一次重启。

### 3.2 角色与人设

| 端点 | 动作 | 作用 |
| --- | --- | --- |
| `/characters` GET | — | 无 `id` 回角色总览 + 迁移结果；有 `id` 回单个角色详情（`:737-746`） |
| `/characters` POST | `create` / `update` / `snapshot` / `auto-snapshot` / `migrate` / `delete` | 建角色（`load=true` 顺带整机切换，`:752-761`）、改名改人格卡（`:767-771`）、手动存档留 20 份（`:772-776`；`lib/characters.js:62-69`）、自动存档（每天一份 + 11 个年龄档，`:777-781`；`lib/characters.js:34-59`）、手动迁移（`:809-812`）、归档角色不硬删（`:813-817`） |
| | `load` / `restore` | 整机切换（等记忆卡/向量记忆空闲 → 停桥接会话 → 停桥接 → 拍切换前存档 → 换指针 → 归档运行时 → 整理记忆卡 → 按原状态重启，`lib/index.js:436-475`）；回档**当前角色**（拒非当前），同一套停/起编排 |
| `/persona` GET / POST | 保存 / `restore` | 读全文 + 字数 + mtime + 备份列表（`:826-838`）；保存要求 ≥50 字、≤64KB、过隐私闸门、写前备份、写后 touch 角色（`:853-868`）；从备份恢复前再备份一份（`:841-852`） |

### 3.3 记忆卡

| 端点 | 动作 | 作用 |
| --- | --- | --- |
| `/memory-card` GET | — | 状态 + 全文 + 最近 80 条 + 初次相遇 + 备份列表（`:921-926`、`lib/memory-card.js:134-218`） |
| `/memory-card` POST | `maintain` | run 一次维护，可 `forceDecay`（`:929-934`） |
| | `compact` | 压缩到目标比例（默认 0.8，`:935-939`） |
| | `restore` | 从备份恢复并重渲染全部输出（`:940-945`） |
| | `notify-test` | 立刻走一次容量告警私聊（`:946-950`） |
| | `pin` / `forget` / `ack` / `add` / `set-first-meet` / `clear-first-meet` / `merge-memories` | 七种卡片操作（`:951-956`） |
| `/memory-card/full` GET | — | 全量卡只读快照，支持 `q` 关键词召回与 `limit`（1~200，`:961-966`） |

### 3.4 扩展、平台、桥接

| 端点 | 动作 | 作用 |
| --- | --- | --- |
| `/extensions` GET / POST | `toggle` / `config` / `reload` | 清单+平台+目录；启停（立即 activate/deactivate，`:1060`）、保存配置（`:1061`）、先停再启（`:1062-1067`）（`:1053-1056`） |
| `/bridge` GET / POST | `status` | 桥接状态（`:1635`、`:1638`） |
| | `start` / `stop` / `restart` | 启停重启；`start`/`restart` 在 QQ 开关关时 409（`:1639-1646`、`:1723-1731`） |
| | `start-qq` / `start-all` | 桥接 + 按需开 SnowLuma / 一键启动（含陈旧则重启 + 弹窗跟踪） |
| | `start-snowluma` / `detect-snowluma` | 打开本机已装 SnowLuma / 探测并回写路径 |
| | `greeting-test` / `purpose-status` / `purpose-preview` / `purpose-run` | 问候测试、目的机制三连 |

### 3.5 目的、语音、token

| 端点 | 方法 | 作用 |
| --- | --- | --- |
| `/purpose/status` | GET | 目的机制状态（桥接侧投递状态，`:1543-1591`） |
| `/purpose/preview` `/run` | POST | 预览 / 真跑一次目的回合（`:1592-1620`） |
| `/voice/*` | 任意 | 原样转发桥接 `/api/voice/*`，带控制台令牌（`:1434-1456`） |
| `/token-budget` | GET | 额度 + 当日两类用量（qq/other）+ total + 比例 + 当天唯一 80% 提醒 |
| `/token-budget` | POST | `limits` 整体保存 / `add` 快捷加额度 / `reset` 清空（`:2080-2096`） |

### 3.6 其他前缀

- `/dsh-surfcore/ext/<id>/<path>`：按 `extensionHost.routeFor(id, method, path)` 精确匹配，
  找不到 404（`:2139-2148`）。
- `/dsh-surfcore/health`：返回 `name` / `version` / `privacyPolicyVersion`（`:2166-2168`）。

---

## 4. 记忆卡宿主职责

### 4.1 与桥接的分工

| 谁 | 做什么 | 位置 |
| --- | --- | --- |
| QQ 桥接（独立进程） | 只做两件事：把事件 append 到 `memory-inbox.jsonl`；把 `memory-card-prompt-qq.md` 注入提示词 | `lib/memory-card.js:4-7` |
| 插件宿主（本模块） | 定时摄取 inbox，跑遗忘/压缩，写 `memory-card.json/.md` 与 prompt 文件（含按群拆分的 `memory-card-prompt-qq-groups.json`），80/90/100% 告警 | `:7-9` |

**只有本模块写卡**，单进程内用 promise 链串行化；桥接只 append（`:10`、`:56-60`）。
`memoryCardIdle()` 暴露给切角色流程，保证没有半截维护/压缩正在写旧角色的卡。
私聊读群记忆的运行时边界（白名单/黑名单/主人 QQ）在 `memoryCardRuntimeSharing()` 里现读，
不落进 unified config（`:38-54`）。

### 4.2 tick 与路径解析

`startMemoryCardTimer()`：启动 8 秒后一次，之后每 10 分钟一次；每日衰减由引擎自己按
`dailyHour` 判断，不需要第二个定时器；`SURFCORE_DISABLE_MEMORY_TIMER=1` 时返回 no-op
（`lib/memory-card.js:474-510`、`:479-481`）。

每次调用都重新解析路径（`pathsNow()`，`:32-34`），所以切角色后立即生效，不需要重启。读 inbox
时**同时读 `.1` 与当前文件**，再取最后 4000 行（`:81-92`）——注释记录：桥接在 1MB 时轮转，只读
当前文件会在「轮转恰好在两次整理之间」时永久丢掉那一段，而 `inboxSeen` 会去重，读多不会重复
入库。

### 4.3 一次维护做什么

 `runMemoryCardMaintenance()`（`:339-390`）全部串行执行：

1. `enabled === false`：把 prompt 文件与按群拆分的 blocks 清空再返回（`:341-350`）。原因很实在——桥接只认
   文件，留着旧文件等于「设置关了但提示词还在」。
2. 建目录，`loadMemoryCard()`；加载失败且文件存在 → 先备份成 `memory-card-corrupt`
   （`:352-356`），坏卡不能被静默覆盖。
3. 每天最多备份一次衰减卡（`forceDecay` 或跨天时备份，`:357-360`）；全量卡是 append-only
   JSONL，**不整份备份**，只在跨天时备份很小的 stats 文件（`:361-367`）。
4. 调引擎 `maintainMemoryCard({paths, config, inboxLines, now, forceDecay,
   fullPaths, fullConfig, runtimeSharing})`（`:368-377`），清空 prompt 缓存（`:378`），返回
   `changed / addedQq / addedPet / addedFull / status / fullStatus / card`
   （`:379-388`）。

### 4.4 容量告警

- 告警档位 = `memoryCardStatus().level` 与卡内 `alerts.level` 取大（`lib/memory-card.js:116`、
  `:183-184`）；`acknowledgedLevel` 是用户确认过的档位。
- `notifyOwnerIfNeeded()`（`:447-472`）也进同一条串行链：通知成功会写
  `alerts.lastNotified`，不能拿「通知前读到的旧卡」覆盖期间维护新增的记忆（`:448-449`）。
- 冷却由 `shouldNotifyOwner()` 判断（同档 12 小时一次，`:456`），关掉 `notifyOwner` 直接
  skipped（`:451`）。只走私聊：调桥接 `/api/memory-card/notify`，不发群（`:458-461`，注释
  `:446`）。提醒取走即落盘的 80% 标志在 `/api/token-budget`（不同机制，见 §5）。

### 4.5 备份、回滚与手动操作

- `compactMemoryCardNow()`：备份 → 先把要衰减掉的归档进全量卡 → 压缩到目标比例 → 保存输出文件
  + 全量卡（`:325-337`）。
- `applyMemoryCardAction()`（`:340-407`）支持 7 个动作。关键约束：**忘记前先归档**（刚加进来
  还没被维护器扫到的记录也不能丢全量副本，`:343-345`、`:399`）；**置顶记忆不会被忘记**
  （过滤保留 `pinned`，一条都没删掉就回错误，`:356-357`）；`ack` 的 level 夹在 0~3（`:361`）。
- `restoreMemoryCardBackup()`（`:410-427`）：只接受 `memory-card-` 前缀且 basename 与入参完全
  相等（防路径穿越，`:412-413`），拒收全量卡备份（`:414`），恢复前再备份当前卡（`:418`）。
- 读注入块 `memoryCardPromptBlock(platform)` 走 mtime + size 缓存，避免每次唤醒重复读盘
  （`:430-444`）。

---

## 5. token 用量采集

### 5.1 为什么插件自己采

桥接只 follow QQ 会话，看不到黑话学习等旁路会话；用户要的是「QQ / 其他」两类
当日总量（`total` 由两者相加）；插件的 `ctx.on('session/event')` 能拿到**所有**已提交的 assistant usage，按事件
时间计价，天然区分高峰/空闲，比轮询投影更准更省（`lib/token-budget.js:1-9`）。

### 5.2 分类归属

`classify(header, summary)`（`:186-202`）按顺序判定：黑话学习会话 id → `other`（`:189-190`）；
有父会话 → 继承父分类（`:191-195`）；`agentPreset` 以 `qq-chat` 开头且标题含「黑话」→ `other`，
`qq-chat` 其余 → `qq`（`:196-199`）；在 `state/sessions.json` 的映射里 → `qq`（`:200`）。
其余返回 `null`，**不计入**（`:201`，注释 `:21`）。

父分类继承在回填时跑最多 4 轮，因为子会话可能比父会话晚出现。

### 5.3 事件计价

`ingestEvent(session, event)`（`:454-536`）：

- 回填期间事件进队列，回填结束再按 seq 去重入账（`:456-459`、`:436-438`）。**跨天归属按事件
  时间**：`eventDay < state.day` 的迟到事件直接丢弃（`:462-465`），`ensureDay(at)` 用事件时间
  滚天（`:465`）。
- 只认 `assistant/message` 与 `assistant/attempt` 且 `usageOfEvent` 有值（`:479-481`）；
  `seq <= lastSeq` 直接丢（`:490-493`），`turn/step` 缺失也丢（`:494-496`）。retry 轴：
  `llm/retry-started` 记 `{turn, step, retry}`，同 turn+step 的后续事件带该 retry 值，否则
  retry=0（`:467-478`、`:497-499`）。
- 键是 `turn|step|retry`；**同一键后到覆盖先到**：先扣掉上一笔再记这笔（`:507-523`），这样
  流式 `assistant/attempt` 之后到来的 `assistant/message` 不会双算；`entry.seen`（累计投影
  快照）同步调成 `seen + (新 - 旧)`（`:515-518`），保证热重载时 seen 不落后。模型来源优先
  事件里的 `data.message.source.model`，回退会话模型表、再回退默认模型（`:502-503`）；价格表
  30 秒缓存（`:162-166`）。

### 5.4 启动回填（bootstrap）

`bootstrap()`（`:271-442`）解决「插件启动前今天已经花掉的」：

1. `sessionController.list()` 拿全部会话；没有 list 就只靠后续事件（`:277-282`）。
2. 第一遍记元数据 + 能直接判断的分类（`:292-317`）；第二遍（最多 4 轮）把父分类传给子会话
   （`:318-333`）。
3. 逐个会话比对**累计投影** `tokenUsage` 与本地 `seen`：同一天热重载且 `hadState` → 只补
   `cumulative - seen` 增量（`:366-377`）；`seen > cumulative` → 投影还没反映新事件（或会话
   被重置），**不能** inspect 回填，直接以投影为新 seen（`:378-381`）；今天没活动或累计为 0
   → 只同步 seen（`:384-390`）；首次见到且今天有累计 → `inspect` 事件日志，用
   `sumUsageEvents()` 只算今天（`:392-419`）；inspect 失败 → 至少把累计当成 seen，今天从下
   一笔开始算，**不能把已花的钱算成 0**（`:420-426`）。
4. 完成标志 `bootstrapped = true`，清空队列并按 seq 补入，最后强制落盘（`:429-440`）；
   `ensureReady()` 失败后 30 秒内不重试，避免每个请求都打一次（`:444-451`）。

`hadState` 的判据（`:354`）尤其关键：空的 state（例如冒烟环境写过一份 `day=today` 的空文件）
不能把累计投影当成今天的花费，否则会把几天前就存在的旁路会话整段算进今天（`:351-353`）。

### 5.5 滚天与淘汰

`ensureDay(atMs)`（`:238-255`）：

- 同一天返回 false；**不允许把今天的账倒退成昨天**（`day < state.day` 直接 false，`:242`）。
- 换天时清零两类累计与会话日累计（`:244-247`）。
- 30 天没再见的会话从采集状态里淘汰；不删任何 DSH 数据，下次见到会重新回填（`:248-249`）。
- 清空 samples / retryAxis 并立刻落盘（`:251-253`）。

### 5.6 落盘与对外形状

- 状态文件写到 `~/.dsh/surfcore/` 下的三个文件（`BUDGET_FILES`，`:131-136`），原子写
  （tmp + rename，mode 600，`:569-575`），同时写一份「当日用量」供桥接/看板读
  （`:579-585`）。落盘去抖 800ms（`:589-596`），`dispose()` 强制落盘（`:741-747`）。
- `status()`：先等 `ensureReady`（带 5 秒超时），再滚天，再拼 `ratios` / `blocked` /
  `alert` / `alertedToday` / `alertRatio = 0.8` / `priceTable` 摘要（`:619-666`）。
  `block(scope)` 返回 `evaluateBudget` 结果 + 人话 message（`:668-680`），这是额度闸门
  的底层。
- `recordExternalUsage()`：不走 `session/event` 的直接模型回合（如人设分类）没有会话事件，必须补记否则看板漏账
  （`:682-709`）；分类默认 `other`。
- 额度三操作：`saveLimits` 先校验再写（`:711-718`）；`addLimit` 只收正数（`:720-730`）；
  `resetLimits` 全置 null 即不限（`:732-739`）。`validateLimitsInput` 要求字符串额度必须可
  解析，不能静默变「不限」（`:94-111`）。没配额度时兜底默认 ¥8，但用户**明确填 0** 表示
  不限，不能偷偷改回 8（`:78-91`）。

### 5.7 纯函数层

`lib/token-usage-pure.js` 把「形状归一化」与「事件日志折算今天」抽出来单独单测（`:1-6`）：

- `CATEGORY_KEYS = ['qq','other']`（`:15`，`total` 由二者相加）；`emptyCategories` / `normalizeCategories`
  （`:20-33`）；`emptySession` / `normalizeSession`（`:35-64`）。
- `sumUsageEvents(events, {dayStart, fallbackModel, priceTable, defaultModel})`（`:74-134`）：
  - `model/selection` 与 `request/header` 事件更新当前模型（`:84-95`）；
  - `llm/retry-started` 更新 retry 轴（`:96-105`）；
  - 只收 `assistant/*` 且带 usage（`:106-115`）；
  - 同一 `turn|step|retry` 取 **seq 最大**的那条（`:116-123`）；
  - 最后按 `at >= dayStart` 过滤并计价（`:125-133`）。
- 时间边界 `localDayKey` / `localDayStart` 来自 `src/token-budget.js`（import `:45-63`），
  本地时区语义由引擎统一。

---

## 6. 扩展与平台接口

### 6.1 扩展包约定

目录 `extensions/<id>/`，含 `manifest.json` + 入口；**默认 disabled**，必须在设置窗口显式
打开——「代码执行权不能默认给」（`lib/extensions.js:4-6`）。

`normalizeManifest()`（`:27-44`）的校验与截断：

| 字段 | 规则 |
| --- | --- |
| `id` | 缺省取目录名；必须 `^[a-z][a-z0-9_-]{1,31}$`，否则整个 manifest 作废 |
| `name` / `version` / `description` / `author` | 分别 ≤60 / ≤20（缺省 `0.0.0`）/ ≤300 / ≤60 |
| `entry` | 缺省 `index.js` |
| `enabled` | **必须严格 `=== true`** 才算清单级启用 |
| `capabilities` / `platforms` | 数组，各 ≤20 / ≤10 项 |
| `requiresRestart` | 布尔 |
| `dir` | 由宿主按目录拼，不接受清单自带路径 |

启用判据是两级：状态文件里显式写过就用状态文件，否则看清单的 `enabled`
（`:86-90`）。状态文件是 `state/extensions.json`，写前备份（`:66-69`）。

### 6.2 激活与钩子能力

`activate(id)`（`:130-158`）：

1. 已在 `active` 表 → `{ok: true, already: true}`；找不到 manifest / 未启用 / 入口不存在 →
   各自明确错误。
2. `import(pathToFileURL(entry)?v=<uuid>)`——**每次带随机 query 破缓存**，所以 reload 真的
   重新加载模块（`:139`）。
3. `activate(api)`（也接受 `default.activate` 或 `default`）；抛错则按注册顺序**逆序回滚**
   已建的 disposer（`:150-153`）。成功后记 `{manifest, disposers, routes, module, api}`，
   记日志并发 `extension.activated`（`:154-157`）。
4. `deactivate()` 逆序执行 disposer、从表里删、发事件（`:160-168`）。

扩展拿到的 `api`（`:170-229`）：

| 面 | 能力 |
| --- | --- |
| `api.config.get/set` / `api.dataDir` | 自己的持久化配置（写 `extensions.json`）；数据目录 `~/.dsh/surfcore/extensions/<id>/` |
| `api.paths` | 插件根 / surfcore 根 / DSH 状态 / QQ 配置路径 |
| `api.platforms` / `registerPlatform` | 平台注册表；注册返回 disposer 并自动挂到停用链 |
| `api.registerRoute(method, path, handler)` | 挂到 `/dsh-surfcore/ext/<id>/<path>`，返回解除函数 |
| `api.on` / `api.emit` | 事件总线，自动挂到停用链 |
| `api.bridge` | 桥接任意控制台 API（status/start/stop/restart/call） |
| `api.qq.readConfig()` | 只读 QQ 配置（写走受控 API） |
| `api.crypto.randomUUID()` / `api.log(...)` | 生成 id；带扩展前缀的日志 |

`api.qq.readConfig()` 只读不写：扩展想改桥接配置必须走设置页 API，避免绕过白名单/脱敏。

事件分发的两路：`emit` 既调内部监听器，也逐个调已激活模块的 `onEvent(event, payload)`；
两处都 try/catch 单点失败不影响其他（`:117-128`）。

### 6.3 路由注册

主插件只做一次前缀注册，把 `<id>/<rest>` 拆出来，用 `routeFor(id, method, path)` 精确匹配
（`lib/index.js:2139-2148`；实现 `lib/extensions.js:250-256`）。没匹配到就 404 并说明
「扩展 x 没有注册 GET /y」。这层不做参数解析，交给扩展自己。

### 6.4 示例扩展

仓库内唯一的示例是 `enabled: false` 的 `extensions/sts2/manifest.json`（杀戮尖塔启动器预留，
能力 `actions` + `qq.command`，`platforms: ["qq"]`，只暴露一个状态路由，不会真的启动游戏）。
`extensions/README.md` 给出最小清单模板与宿主 API 表，与上面实现一致。

### 6.5 平台适配器

适配器模型（`lib/platforms.js:1-15`）：

```js
{ id, name, version, status: 'active'|'planned'|'disabled',
  capabilities: ['identity','memory.read','memory.write','prompt.block','actions'],
  status(), readMemory(), writeMemory(), promptBlock(ctx), actions, dispose() }
```

- 能力白名单常量 `PLATFORM_CAPABILITIES`（`:21-27`）；不在白名单里的能力被静默过滤
  （`:40-42`）。
- 内置两个：`qq`（active，能力 `identity/memory.read/prompt.block/actions`，无 write）与
  `tieba`（`planned`，UI 可见不可用）（`:29-32`）。
- `normalizeAdapter` 要求 id 为 2~24 位小写字母数字下划线（`:35-42`）。
- `register()` 拒覆盖内置平台，返回的 disposer 会调 adapter 的 `dispose` 并**恢复被顶替的
  上一个适配器**（`:69-82`）。
- `setStatus()` 只给内置平台挂运行态探针，不改身份与能力——主插件用它把 `bridgeStatus()`
  挂到 `qq` 上（`lib/index.js:182-183`）。
- `require()` 对非 active 平台直接抛（`:96-101`）。
- `statusAll()` 逐个等探针，探针抛错也收敛成 `{ok:false,error}`（`:115-131`）。
- `loadLocal()` 从 `platforms/<id>/manifest.json` 加载本地适配器，跳过 `enabled:false` 与
  `status:'planned'`（`:134-157`）。
- `dispose()` 遍历调每个 adapter 的 dispose 再清表（`:159-164`）。

---

## 7. 桥接进程管理

### 7.1 定位

合体插件**不重写桥接**：QQ 消息、SnowLuma 连接、会话映射仍由 `src/bridge.js` 负责
（被验证过的那一份），这里只做探活、读状态、启停重启、把错误翻译成人话
（`lib/bridge.js:1-7`）。

### 7.2 常量与探测

| 函数 | 行为 |
| --- | --- |
| `consolePort()` / `consoleBase()` | 读 `config.json` 的 `consolePort`（缺省 3100）并拼回环地址（`:18-25`） |
| `consoleToken()` | 先读配置的 `consoleToken`，否则读 `state/console-token`，都没有返回空（`:27-32`） |
| `portOpen(port, host, timeout=900)` | TCP connect 探活（`:34-43`） |
| `lockPid()` / `pidAlive(pid)` | 读 `state/bridge.lock` 的整数 pid；`process.kill(pid, 0)` 判活，`EPERM` 也算活着（`:45-58`） |

`callBridge(path, {method, body, timeoutMs})`（`:60-90`）有一处刻意的补偿：**写操作即使没有
参数也发 `{}`**，否则 content-type 缺失会被桥接 415「请求必须是 application/json」拒掉，
调用方只看到一句莫名其妙的失败（注释记录「立即分享一次」就这么哑过一次，`:62-67`）。
带 `x-console-token`，AbortController 控超时，返回 `{ok, status, data}`，JSON 解析失败退化成
`{raw: 前 500 字}`（`:81-84`）。

### 7.3 状态映射与陈旧判定

`status()`（`:92-118`）分三种结果：

1. 端口不通 → `{ok:false, running:false, port, pid:null, lockPid, hint}`（`:95-104`）。
2. 端口通但 `/api/status` 失败 → `{ok:false, running:true, httpStatus, error, hint}`，
   hint 直指 `consoleToken` 不一致（`:106-116`）。
3. 成功 → `mapStatusPayload()`。

`mapStatusPayload()`（`:131-158`）是单独抽出来的纯映射，理由只有一条：**可回归**。漏一个
字段不会报错，只会让调用方判据恒为 `undefined`——`dshReady` 就这么漏过一次，导致启动完成
弹窗永远等满 180 秒再误报「DSH 还没连上」（`:120-143`）。所以 `dshReady`,
`root`, `dshBaseUrl`, `dsh`, `snowluma`, `sessions`, `closure` 都原样透出（桥接已不再报告运行模式，
`mode` 字段固定为空）。

「陈旧」的判定在主插件里，`bridgeStaleReason(status)`（`lib/index.js:463-474`）三条：

1. `status.root` 与当前解析的 `QQBOT_ROOT` 不一致 → 「还在旧目录」。
2. 桥接没有 `dshBaseUrl` → 「旧版本，无法报告 DSH 地址」。
3. `dshBaseUrl` 与当前 DSH 地址（去尾斜杠）不同 → 「还连着旧 DSH」。

### 7.4 启动

`start({dshWebUrl})`（`:168-196`）：

- 端口已通 → `{ok:true, already:true}`。
- **直接 spawn 真正的 `node.exe`**，不经过 `cmd` / `start.bat`：Windows 11 默认终端会把
  `start.bat` 里的 node 控制台托管成 WindowsTerminal 窗口，即使 `windowsHide` 也照样弹一个
  标题为「node src/bridge.js」的黑框（`:172-176`）。手动双击 `start.bat` 仍保留（可见日志 +
  崩溃循环）。
- 解析到的可执行文件 basename 必须匹配 `node(.exe)`，否则直接报「找不到真正的 node.exe」
  （`:177-180`）。
- `detached + stdio:'ignore' + windowsHide`，`unref()`，写 supervisor 日志（`:181-189`）。
- 轮询 24 × 500ms（12 秒）等端口（`:191-195`）；超时返回错误并指向 supervisor 日志。

### 7.5 停止与重启

`stop()`（`:198-246`）：

- 端口不通且无锁 → `already`（`:199`）。Windows：跑 `scripts/stop-qq-bot.ps1`（`:200-214`），
  **失败兜底**是按 `bridge.lock` 里的 pid 直接结束进程再等最多 3 秒确认（`:216-234`）——注释
  记了真实事故：脚本 UTF-8 无 BOM 被 Windows PowerShell 5.1 当 ANSI 读，整脚本解析失败，每次
  都「停止脚本跑完了，但端口仍在监听」（`:218-220`）。非 Windows：按锁 pid 结束，最多等 4 秒
  （`:237-245`）。

`restart()`：`stop()` 成功 → 800ms → `start()`（`:248-254`）。这个 800ms 不是随手写的：
端口释放与锁文件清理需要时间窗。

### 7.6 2 分钟自愈

主插件里的 `maybeAutoStartBridge()`（`lib/index.js:479-506`）由两个入口触发：激活时一次
（`:2179`）与 2 分钟一次的定时器（`:2181`）。顺序是：`bridgeRepairBusy` 互斥（`:482-483`）→
`SURFCORE_SKIP_AUTOSTART=1` 直接返回（`:485`）→ QQ 启动开关关着直接返回（`:487`）→ 桥接在跑
则判陈旧、陈旧就 restart（`:489-496`）→ 桥接没跑则 start（`:498-500`）。`start-all` 复用同一
判据：陈旧则重启、否则启动（`:1680-1685`）。

### 7.7 启动完成弹窗

`watchStartupCompletion()`（`:1344-1428`）给「一键启动」一个可见结果：

- 开关 `bridge.startupNotify !== false` 且至少一边要启（`:1349-1350`）；最多等 180 秒，
  每 2 秒轮询（注释解释鉴权握手可能比 90 秒慢，`:1351-1353`、`:1375-1388`）。
- QQ 就绪判据严：`running && ok !== false && dshReady === true && snowluma.connected &&
  snowluma.accountOnline`（`:1354-1358`）；超时前再补查 1.5 秒，避免把「还在连」误报成
  「DSH 未连接」（`:1389-1401`）。
- 成功/失败各弹一个置顶窗口；弹窗用 wscript + VBScript，UTF-16LE + BOM 写临时文件，中文不
  乱码，120 秒后删临时文件（`:1317-1342`）。失败文案区分「桥接没跑 / 桥接还连着旧端口 /
  鉴权等待中」并附 SnowLuma 诊断 hint（`:1406-1420`）。

---

## 8. 边界与失败模式

### 8.1 HTTP 边界

| 层 | 判据 | 位置 |
| --- | --- | --- |
| 回环 | **Host 请求头**是 `127.0.0.1` / `localhost` / `[::1]` / `::1` | `lib/http-guard.js:45-55` |
| 同源 | 有 Origin 就必须与 Host 一致；没 Origin 视为通过（非浏览器） | `lib/http-guard.js:63-72` |
| 内容类型 | 写操作必须 `application/json` | `lib/index.js:516-519` |
| DSH 准入 | `connection.requestRejection(req)` | `lib/index.js:521-529` |
| 请求体 | 设置页 512KB，超限直接断开连接 | `lib/http-guard.js:23-35` |

为什么用 Host 而不是对端地址：DNS rebinding 场景下页面把外部域名解析到 127.0.0.1 时，对端
地址就是回环，只有 Host 还能认出真实来源；浏览器无法伪造 Host（`lib/http-guard.js:37-44`）。
`safeEqual()` 有一条「失败关闭」：空令牌永不通过，因为 `timingSafeEqual` 对两个空 buffer 返回
true，那样「还没生成令牌」就会被当成「令牌正确」（`:78-80`）。`isLoopbackReq()` 里还有一段
修好的坑：IPv6 字面量在 Host 里是 `[::1]:8080`，`split(':')[0]` 只能拿到 `[`，于是 `[::1]` /
`::1` 分支成了永远走不到的死代码（`:48-53`）——2026-10-26 审计时单测第一次跑出来的洞。

### 8.2 隐私边界

- 闸门是**确定性正则**，不交给模型判断：「模型可以撒谎，正则不会」（`lib/privacy.js:12`）。
- 三类规则：密钥/令牌、PII（身份证/银行卡/住址/真名/精确位置是 severe）、联系方式，外加一条
  `PRIVATE_TOPIC` 关键词（`lib/privacy.js:18-48`）。单条文本：severe 且 `dropUnsafeLines` → 整条丢弃，
  否则逐类替换 + 可选数字打码（`:135-151`）。
- 文件级：`assertSafeOutput()` 有任何 severe 命中就抛 `PRIVACY_BLOCKED`，拒绝落盘（`lib/privacy.js:140`）。
  当前仓库内**没有调用方**——它是给「生成物落盘」预留的闸门，接新链路时要显式调用。
- 链接：`sanitizeUrl()` 把**所有** `http(s)` 链接替换成 `[链接已隐藏]`（`:156-159`），不再按域名放行。
- 现行调用点只有两处：人设卡扫描（`lib/characters.js:118`、`:148`）与设置页 `/privacy/explain`
  （`lib/index.js:1122`）。

### 8.3 配置与文件边界

- 原子写 + 写前备份 + 按来源保留 40 份（§2.5/§2.6）；凭据文件 `chmod 0o600`
  （`lib/store.js:206-207`；手写 cookie 时也显式 chmod，`lib/index.js:2001`）。
- 备份恢复只接受 basename 且必须命中前缀白名单（`lib/index.js:1116-1130`；
  `lib/memory-card.js:412-414`）；日志尾部读取有上限——插件日志 512KB、桥接日志按行数
  （`lib/index.js:116-127`、`:2051-2056`；`lib/bridge.js:260-272`）。

### 8.4 已知失败模式与处置

| 失败 | 处置 | 位置 |
| --- | --- | --- |
| 配置保存撞并发 | 409 `CONFIG_STALE`，提示「重新读取」而不是覆盖别人 | `lib/index.js:698-709` |
| 桥接停止脚本失效 | 按 lock pid 兜底结束 | `lib/bridge.js` 的 `stop()` |
| 桥接陈旧（端口/目录变了） | 2 分钟自愈重启 | `lib/index.js:533-544`、`:3610` |
| 记忆卡 JSON 损坏 | 先备份成 `memory-card-corrupt` 再重建 | `lib/memory-card.js:352-356` |
| 扩展激活抛错 | 逆序回滚已注册 disposer | `lib/extensions.js` |
| token 回填 inspect 失败 | seen 对齐累计，今天从下一笔算 | `lib/token-budget.js` |
| token 回填整体失败 / 角色迁移失败 | 30 秒内不重试；迁移失败继续用旧布局不下线 | `lib/token-budget.js`；`lib/index.js:384-387` |

### 8.5 结构性风险（阅读时注意）

- `/api/overview` 返回的 `paths` 来自 `pathSummary()`，**未脱敏**（`lib/index.js:669`、`lib/store.js:444`）。
  它只对本机回环开放，但任何本机进程都能读到实际目录结构。
- `bridge.autoStart` 仍在保存时被镜像写入（`lib/store.js:437-438`），只是不再被读取——属于为
  「降级回旧版」保留的兼容面，不是活配置。
- 扩展的 `registerRoute` 只校验 handler 是函数，不校验路径形状（`lib/extensions.js:192-202`），
  路径规范化交给主前缀分发（`lib/index.js:3556-3560`）。

---

## 9. 未覆盖 / 不确定 ⚠️

1. **前端未覆盖**：`lib/client.js`（设置窗口 UI，4000+ 行）不在本文范围，本文所有「设置
   页会怎样」都只从 API 契约反推。
2. **被依赖的核心引擎未逐行**：`src/character-persona.js`、`src/memory-card.js`（引擎）、
   `src/token-budget.js`（额度评估）、`src/model-prices.js`、`src/admin-identity.js`、
   `src/self-identity.js`、`src/token-ledger.js`。只读了 import 面与少量默认值（如
   `DEFAULT_MEMORY_CARD_CONFIG` 的容量字段），**衰减/遗忘/压缩的具体算法、`evaluateBudget`
   的命中语义、价目表版本**均未核。
3. **未运行任何东西**：本文是静态阅读结论，没有起 DSH、没有跑
   `plugins/surfcore/scripts/test-*.mjs`。第 8 节的失败模式来自代码里的 try/catch 与注释，
   不等于实际观测。
4. **DSH 版本相关的接口契约未验证**：`sessionController.list`、`connection.requestRejection`、
   `settings.describe/update`、`webServer.register({kind:'prefix'|'exact'})` 的语义都按
   当前代码用法描述，未对照 DSH 0.2.x 的实现确认边界（例如 `requestRejection` 返回
   `undefined` / `false` / code 三种情况的差异，代码只做了「非空即拒」）。
5. **旧设置命名空间推导规则**（原 host-only 包）只在已删除的 `lib/` 设置包注释里，未实测 DSH 推导细节；
   该命名空间与包已随运行模式整体删除。**spawn 细节未实测**：`lib/bridge.js` 关于 Windows 11
   默认终端弹黑框的结论、`lib/index.js` 的 `start` 调用都是注释里的实测记录，未复现。
6. **`pruneBackups` 的分组边界**：正则 `^(.*)-(\d{4}-\d{2}-\d{2}T[^-]+)$`
   （`lib/store.js:189-250`）依赖文件名的时间戳格式；手工放进 `backups/` 的异形文件名会被当成
   独立来源各自保留 40 份。此边界未测。
7. **SnowLuma 探测路径**：`findSnowLumaInstall()` 会枚举用户主目录下若干常见目录名。
   本文未列这些目录名以避免写死本机布局，行为描述为「按配置 + 环境变量 + 常见安装位置探测」，
   具体清单以代码为准。
8. **行号漂移**：本工作树仍在修改中，重跑后建议用 `grep -n` 复核本文引用。
