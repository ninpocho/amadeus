# 群聊策略、记忆与主动话题指南

本文说明 Amadeus 在授权群聊中的唤醒决策、频率控制、四层记忆体系、近期图片召回以及主动话题发起（Proactive Hook）的工作原理与调参建议。

## 1. 触发路径与四档位模式

群消息经入站过滤后，分为两条唤醒路径：

- **直呼唤醒（`direct`）**：命中 `@机器人`、引用回复机器人的消息，或文本命中 `chatting.aliases` 中的别名。直呼不受软唤醒频率阈值限制，且享有更长的队列 TTL（`chatting.groupTtlMs`，默认 180 秒）。
- **软唤醒（`chorus` / `question` / `continuity` / `interest`）**：当 `chatting.passiveListen: true` 且模式非 `mentionOnly` 时，群内非直呼消息会先进入 `GroupBatcher` 短暂防抖合并，再由 `SoftWakeEvaluator` 进行 9 维特征打分与 OCO 阈值判定。软唤醒使用较短的队列 TTL（`chatting.softTtlMs`，默认 55 秒），投递失败时不向群内发送错误提示。

| 模式 (`chatting.mode`) | 目标软唤醒速率 | 基础阈值 | 适用场景 |
| --- | --- | --- | --- |
| `mentionOnly` | 0 次/小时 | 1.00（关闭软唤醒） | 仅在 `@`、回复机器人或叫别名时回应，最安静 |
| `restrained` | 1.5 次/小时 | 0.62 | 潜水克制，只在高相关或明确接话时偶尔插一句 |
| `natural` | 3.5 次/小时 | 0.50 | 日常自然群友节奏（推荐配合 Embedding 使用） |
| `lively` | 6.0 次/小时 | 0.40 | 活跃群聊氛围，更容易接梗或参与讨论 |

> [!TIP]
> 可通过 `chatting.groupModes` 按群号单独覆盖模式；当某群 10 分钟内消息量达到 `largeGroupMessageThreshold`（默认 60 条）时，`lively` 会自动平滑降级为 `natural`，防止高活跃大群刷屏。

## 2. OCO 自适应控频与入站拦截

- **入站硬拦截**：在评估软唤醒前，静音时段（`chatting.quietHours`）、`@他人`、引用回复他人、空文本/灌水/斜杠命令以及刷屏爆发会直接拦截，不消耗模型或配额。
- **OCO 水位（`lambda`）**：每群独立持久化在 `state/chatting/groups/<groupId>.json`。每次软唤醒先预扣水位并签发凭证；若该消息在队列中过期、或与后续直呼合并，水位会自动回滚，避免误扣。
- **收尾冷却**：若机器人在群里发言后的短窗口内收到告别/收尾信号（如“晚安”“行吧”），会触发 15 分钟冷却，避免强行续聊。

## 3. 四层记忆体系（L1–L4）

| 层级 | 模块与存储 | 作用与生命周期 |
| --- | --- | --- |
| **L1 被动前情缓冲** | `PassiveGroupBuffer`（纯内存） | 每群保留最近 40 条 / 20 分钟内的群聊上下文与轻量图片引用，重启即清空；真正开跑前剔除本批次已包含消息，拼装为 `【最近群聊前情】`。 |
| **L2 情景记忆** | `memory-store.ts`（`state/memory/`） | 由冷路径定期提炼群内事件、共识与梗（带语义向量），唤醒时按余弦相似度与 `topK` / `minScore` 检索并注入 `【相关群聊记忆】`。 |
| **L3 群友印象卡** | `member-store.ts`（`state/memory/`） | 延迟建档（默认发言满 `memberLazyMinMessages: 5` 条后），记录群友匿名编号、印象观察与亲密度，唤醒时按在场人员拼装 `【在场群友印象】`（上限 `maxRosterMembers`）。 |
| **L4 主动话题 Hook** | `proactive-store.ts`（`state/memory/`） | 由冷路径提取的后续回访点（`callback` / `lore`）与微话题，在满足群冷场与频控条件时驱动主动开场。 |

## 4. L1 近期群聊图片召回

当群友先单独发图片（不 `@`）、随后再补充文字提问，或他人引用回复之前的图片并 `@机器人` 时，L1 被动缓冲会保留轻量图片引用（仅保留 `url` / `file` / `fileId`，剥离内存二进制）并在唤醒时按以下优先级自动附带（单次上限 **9 张图**，按时间正序）：

1. **强命中（引用回复 + `get_msg` 穿透）**：`replyTo.messageId` 优先匹配 L1 中带图消息；若原消息已滑出 L1（或来自重启前），则自动穿透使用 OneBot `get_msg` 解析出的 `replyTo.imageParts`（批次合并时也会保留前序消息的引用目标；黑名单用户的引用图片会被剥离）。
2. **中命中（同发送者连发）**：当前消息自身未带图时，在 90 秒窗口且间隔不超过 10 条其他消息的范围内，附带同一发送者刚发的图片。
3. **弱命中（群内他人刚发图 + 图片指代词）**：若前两条均未命中且当前消息自身未带图，当文本包含明确图片指代词（如“上面那张图 / 这图 / 截图 / 表情包”等）时，在 60 秒短窗口内最多附带群里最近 2 张图。

护栏说明：
- 仅在 `media.imageMode !== 'off'` 且非 `proactive` 路由时生效；
- 附带图片复用标准 `enrichMessage` 管线，多模态直传与本地 VLM 识图均兼容；拉取失败时自动降级，不打断本轮正常回复；
- 提示词中会注入 `【附带近期群聊图片】` 说明来源与顺序，且在会话交接摘要时自动剥离。

## 5. 主动话题发起（`chatting.proactive`）

开启 `chatting.proactive.enabled: true` 后，系统会定期巡检授权群聊，仅在同时满足以下条件时尝试发起一次简短开场：

- 群内空闲时长落在 `[minIdleMs, maxIdleMs]` 区间，且在 `activeWithinMs` 内有足够近期活跃度（`minRecentMessages`）；
- 未处于静音时段、无待处理的主人私聊、未超过每群每日上限（`dailyMaxPerGroup`）与最小间隔（`minGapMs`）；
- 未处于冷场退避期（若主动开场后 `silenceObserveMs` 内无人接话，自动进入 `silenceBackoffMs` 退避，默认 48 小时）。

为避免“刚有人说话机器人又蹦出过时开场”，主动回合在**队列出队前**和**实际发送前**会两次检查 `proactiveSnapshotAt`；一旦期间群内出现新消息，本次主动开场会立即静默取消。

## 6. 常用调参建议

- **只想要稳定 `@` 回复 + 记住近期群聊前情与图片**：保持 `chatting.mode: "mentionOnly"`、`chatting.passiveListen: true` 即可，无需开启 Embedding 或冷路径。
- **想让机器人自然插话**：开启 `embedding.enabled: true`（可配本地托管 `llama-server`），将 `chatting.mode` 设为 `restrained` 或 `natural`，并在 `chatting.interestPrototypes` 中填 3–8 句该群常聊的话题示例。
- **想启用长期记忆、群友印象与主动开场**：额外开启 `coldPath.enabled: true`（配置本地或兼容 OpenAI `/chat/completions` 接口）与 `memory.enabled: true`，并按需开启 `chatting.proactive.enabled: true`。
- **想让机器人在群里认出主人**：设置 `chatting.markOwnerInGroup: true`，群消息头与 L1 前情会自动标注 `(主人)`（仅依据真实 `ownerQQ` 判定，不受群名片伪造影响）。
