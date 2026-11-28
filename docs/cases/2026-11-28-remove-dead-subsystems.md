# 2026-11-28 清理死代码与冗余功能（四块）

> 用户原话：「现在帮我清理下面内容……简单来说就是清理死代码和冗余功能」。
> 一次任务分四刀：① `currentMode`/`/api/mode`/`state/mode.json`；② 旧社交引擎（chat/reserved）；③ 桌宠；④ `config.json` 的 `biliBridge`、`social` 段。
> 这份文档按刀记录；每一刀单独提交，可单独回滚。

## 现象

- 代码里同时存在两套「模式真相」：进程级 `currentMode`（chat / closed-agent / reserved / reserved2）与按会话推导的 `channelOfKey()`。通道化之后前者只剩旧调用点，后者才是路由依据。
- 一代社交引擎（`isSocialEnabled()` 只认 `reserved`）在通道化后永远不可达；它自带 `/api/social*` 控制台页、`cfg.social` 一整套配置、`social.states/recentMessages/pendingSummaries` 状态。
- 桌宠功能仍在（Electron 壳 + 4 个插件文件 + 328 处引用），用户已明确不用。
- `config.json` 还留着 `biliBridge`、`social` 两段：B站 代码早已清零，旧社交引擎也在本次删除。

## 环境

| 项 | 值 |
| --- | --- |
| 系统 / DSH 版本 | Windows / DSH 0.2.1-rc.5 |
| SurfCore 版本 | 0.8.9（分支 `feat/addressee`） |
| 安装方式 | git |

## 第一刀：一代社交引擎（本提交）

- 代码位置：`src/bridge.js`（约 12200–13400 区间里的旧状态机，但区间内还混着 purpose/问候/投递等**在用**代码，不能整段删）。
- 删除内容：
  - `isSocialEnabled` / `socialState` / `socialLoopTick` / `startSocialLoop` / `flushSummaries`
  - `isMustReplyText` / `appendRecentMessage` / `appendSummary` / `buildContextBlock`
  - `enterActive` / `leaveActive` / `cancelSocialTimers` / `cancelAllSocialTimers` / `cleanupSocialForModeChange`
  - `buildBatchPrompt` / `buildProbePrompt` / `buildActiveExitPrompt` / `triggerActiveDurationExit` / `buildProactivePrompt`
  - `scheduleSocialReply` / `planSocialTimeline` / `sendBurstToQQ`
  - `POST /api/social/state`、`GET/POST /api/social`、`POST /api/social/flush`
  - 消息入口里的 `if (isSocialEnabled()) { … }` 整支（约 80 行）、turn/end 里的同分支（约 48 行）、7 处退场状态复位
  - `social` 状态袋：只保留仍在用的 `silentTurns`（二代静默回合队列）；`exitingSessions`（退场）随旧引擎一起消失
- 保留（**共用，不能删**）：
  - `isDirectAddress` / `isDirectedAtAi`（记忆卡入库、鱼群保护、唤醒判定在用）
  - purpose 引擎（`runPurpose*`、`startPurposeLoop`）、问候（`fireMorningGreeting`）、`deliverPrompt*`、`processPromptQueue`
- 配置迁移：`cfg.social` 整段删除；仍在用的 `mustReplyKeywords` 上移为顶层键（记忆卡入库判定用）。`config.example.json` 同步。

### 完整逻辑

- **链路**：QQ 事件 → `handleIncoming` →（旧）`isSocialEnabled()` 分支按观望/活跃/试探/退场跑状态机 → `scheduleSocialReply` 定时投递 → turn/end 回调里再按状态决定是否分条发送。控制台「一代仿真」页读写 `/api/social*`，配置落 `config.json` 的 `social` 段。
- **机制**：通道化（`channelOfKey`）之后，发送路径先看 `conversationMode(key)`；`conversationMode()` 只会返回 `closed-agent` / `reserved2` / `chat`（=drop），**永远不会返回 `reserved`**。`isSocialEnabled()` 的第一项 `currentMode === 'reserved'` 因此恒假（除非用户把 DSH 设置改回 reserved，那属于第二刀要删的入口）。于是整支代码不可达，却仍占着入口判断、定时器与配置面。
- **爆炸半径**：1 个进程（QQ 桥接）× 1 个入口 + 1 个控制台页；**不碰用户数据**（`social.states` 只在内存，`config.json` 的 `social` 段本次不删，留给第四刀）；不花钱。静默风险低：删除的都是不可达分支。
- **取舍**：
  - A（选的）：只删确定不可达的旧引擎，保留 purpose/问候/投递与共用判定函数；配置里只有一个键迁移（`mustReplyKeywords`）。
  - B：把 12200–13400 整段删掉 —— 会把 purpose 引擎、每日问候、`deliverPrompt` 全删了，桥接直接不能工作。被否决。
- **生效与重启**：改的是桥接源码，需要重启 QQ 桥接进程才生效；控制台 HTML 刷新页面即生效。

## 验证（第一刀）

- `node --check src/bridge.js`、`node --check plugins/surfcore/lib/client.js`、`node --check scripts/test-console-ui.mjs`：通过。
- `node scripts/test-console-static.mjs`：全部通过（同时发现并修掉了删除时产生的重复 `section-voice` / `slangEntriesCache`）。
- `node scripts/audit-bridge-harness.mjs`：exit 0。
- 全量：`npm run test:audit` → 133/134，唯一失败 `test-console-static.mjs` 已修（见上），复跑通过。
- 没验证到的：真机 QQ 群聊（需要重启桥接并实际发消息）。

## 回滚

`git revert <本提交>` 即可；`config.json` 未动，无需数据回滚。

## 第二刀：全局运行模式（`currentMode` / `/api/mode` / `state/mode.json` / `qq-mode` 命名空间）

### 现象

- 桥接仍持有进程级 `currentMode`（chat / closed-agent / reserved / reserved2），由 DSH 设置 `qq-mode` 与本地 `state/mode.json` 双写驱动；每 5 秒轮询一次。通道化（`src/channel.js`）之后，这个值只用于旧判断，真正的路由由消息 key 推出。
- 控制台顶部四张模式卡、设置页「运行模式」下拉、插件 `/mode` 接口、`qq-mode` DSH 设置命名空间，都是围绕这个全局值建的第二套入口。

### 修法

- 桥接：删 `currentMode` / `lastMode` / `closedAgentPreset` 变量、`refreshMode()`（改为只读 DSH 默认 preset 的 `refreshDshPresetDefaults()`）、`/api/mode` 路由、`MODE_INPUT_ALIASES` / `VALID_MODES` / `normalizeModeInput`、DSH `qq-mode` 读取与 ownerQQ 覆盖、status 里的 `mode`/`closedAgentPreset` 字段、模式切换时的定时器清理分支。
- 剩余读取点全部改成按 key 推导：`conversationMode(key)`（内部仍是 `closed-agent` / `reserved2` / `chat` 三个历史标签，但**只由 key 推出**，不再有全局状态）。
- 一代 chat 模式专用代码随模式一起删：`recentChat` / `buildRecentChatBlock` / `recordRecentChat`、群聊生物钟 `presence` 与 `presenceState`、`checkProactiveAt` / `startProactiveScheduler`、`cfg.chat` 整段、`chimeInHint`、`pendingProactiveAt`。
- 插件：删 `handleMode` 与 `${API_PREFIX}/mode` 路由、`parseModeState`、overview 的 `mode` 块（改为 `access`）、设置页「运行模式」下拉；删 `qq-mode` host-only 包与 `lib/qq-mode.js`、`cordis.patch.yml` 条目、`package.json` 的 export/files 项。
- 控制台：删「运行模式」卡片、`modeRow` / `closedPreset`、`saveMode` / `refreshPresets`、`/api/mode` 契约与 fixture。
- 脚本：`setup-dsh.mjs` 不再写 `state/mode.json`；`test-mcp-safe` 固定按二代工具面断言；回归测试里用「把群移出白名单」代替原来的「切到 chat 模式」来验证等待期间的权限复检。

### 爆炸半径与取舍

- 爆炸半径：1 个进程 + 1 个设置页 + 1 个控制台页；**不改用户数据文件**（`state/mode.json` 留在磁盘上但不再被读；`config.json` 未动）。
- 取舍 A（选的）：模式 → 通道固定（主人私聊 = 全权限、白名单群 = 二代工具面、其余丢弃），设置页只保留管理员/白名单/参数。
- 取舍 B：保留模式切换、只删进程级变量 —— 但那样「模式」和「通道」仍是两套概念，正是用户要清掉的东西。
- 行为变化：不再能切到 `chat`（一代）/`reserved`；不再能从 DSH 设置页覆盖 ownerQQ（设置页「管理员」卡片仍写 `config.json`，是唯一入口）。

### 验证（第二刀）

- `node --check` 全部通过；`npm run test:audit` → 132/133（唯一失败是安装清单未重生成，本次提交前会重生成）。
- 修掉的真实回归：v2 接口外层守卫误改成「带 agent token 一律 403」（`token-economy` 30 条失败），已删除该过时守卫。
- 插件 `npm test` 通过（qq-mode 移除后无残留引用）。
- 没验证到的：真机 DSH 设置页（`qq-mode` 命名空间消失后 DSH 是否报未注册；预期不报）。

## 回滚（第二刀）

`git revert <第二刀提交>`；`state/mode.json` 与 DSH 的 `qq-mode` 设置会变成无人读取的残留，不影响启动。

## 第三刀：桌宠（surfpet / pet）整体下线

### 现象

- 桌宠是一套独立的 Electron 小应用 + 插件内 4 个服务（`pet.js` 34KB、`pet-chat.js` 37KB、`pet-purpose.js` 25KB、`pet-api.js` 9KB），并把这些能力织进桥接与记忆卡：目的机制有「QQ / 桌宠双载体」、记忆卡有 `scope='pet'`、人格分层有 `pet` 场景、一键启动有 `pet` 项、设置页有整页桌宠 UI。
- 用户已明确不再使用桌宠。

### 修法

- **插件侧**：移走 `lib/pet*.js` 4 个服务、`docs/PET.md` 与截图、7 个 `test-pet-*.mjs`；删 `handlePet` 与 `/pet/*`、`/dsh-surfcore/pet-api` 路由、`petHostTimer`、`surfpet` 更新组件、启动器里的桌宠项、`PetTab`/`PurposeCarrierCard`/`PetChatTestCard`、`purpose.carrier` 分支；保存配置时顺手清掉旧字段 `purpose.carrier/petModality/petFallbackToQQ`。
- **桥接（src）**：删目的载体派生（`purposeCarrierNow`）与桌宠专注模式（`petFocusEnabled` / `pet/logs` 文件）；记忆卡允许的 platform/scope 收成 `qq`/`shared`；人格场景收成 `qq-group`/`qq-private`；向量记忆去掉 pet 分支与平台过滤。
- **旧数据兼容（刻意保留的唯一引用）**：`src/memory-card.js` 的 `normalizeRecord` 把旧 `platform/scope='pet'` 记录并入 QQ 私聊（`platform='qq'`、`scope='qq'`、`conversationKey=''`），避免历史私下对话被当成共享记忆漏进群聊块；`test-memory-card.mjs` 有对应回归。现有 `state/`、`~/.dsh/surfcore/pet/`、`memory-card` JSON 不被删除。
- **文档**：`docs/guides/SUBSYSTEM-PET.md` 等现行文档全部去 pet（详见该次提交）；历史档案（HANDOFF/PITFALLS/ROADMAP/cases）只加“已下线”声明，不改正文。

### 爆炸半径与取舍

- 爆炸半径：插件宿主（设置页/一键启动/更新） + 桥接（目的/记忆/人格） + 文档；**不删用户数据**（`~/.dsh/surfcore/pet/`、`state/social-v2.json` 里的旧字段保留）。
- 取舍 A（选的）：整体下线，旧 pet 记忆并入 QQ 私聊（隐私上最安全，也不丢内容）。
- 取舍 B：只停用、保留代码 —— 用户要求清零，且双载体/双场景让后续每次改目的与记忆都要考虑两条路，收益为负。
- 行为变化：目的机制只剩 QQ 载体；设置页少一个「桌宠」页（10 个标签）；一键启动/停止没有桌宠项；人格分层不再有 pet 场景。

### 验证（第三刀）

- `node --check` 所有改过的 js/mjs；插件 `npm test` 23 个脚本全绿（166 项断言）。
- `plugins/surfcore` 内 `桌宠|surfpet|pet-api|pet-chat|pet-purpose` 扫描 = 0；现行文档扫描 = 0（历史档案除外）。
- 全量 `npm run test:audit`：见下（提交前 132/133，唯一失败是待重生成的安装清单）。

## 第四刀：`config.json` 残留段

- 本机 `config.json`（gitignored，不进仓库）删掉 `biliBridge`、`social` 两段，以及 `purpose.biliWindowDays`（B站 下线后已无用）。
- 备份：`~/.dsh/_quarantine/dead-code-20261128/config.json.before`。
- `state/mode.json` 一并移到同一个隔离目录（新代码不再读取；旧的值是 `reserved2`，可由将来需要时手工恢复）。
- 生效：重启 QQ 桥接后生效；DSH 的 `qq-mode` 设置项在下次启动后不再被读取。

## 回滚（第三、四刀）

`git revert <第三刀提交>` 恢复代码；桌宠文件在 `~/.dsh/_quarantine/dead-code-20261128/plugin-pet*/`，Move 回原路径即可；`config.json` 用 `config.json.before` 覆盖回。


