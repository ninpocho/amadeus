# 群里「不是在跟她说话她以为在说」+ 跟另一只 bot 对捧

本文记录旧版指向判定。当前群聊采用[群聊参与策略](2026-11-28-group-participation.md)，合并与补发见[唤醒调度器](2026-11-28-wake-scheduler.md)。

## 现象

- 用户原话：「群聊的时候，感觉她比较容易和其他 ai 聊起来，然后同时停下来，不太像人」；
  「上下文的理解能力不太好，有时候不是在和她说话，她以为在和她说，有时候又不说了」。
- 复现（2026-11-26 群 <group-id> 实录）：
  - `18:32:44` 群友「<另一只bot的名字>推荐一下领袖选择」→ 她抢答，随后另一只 bot「<另一只bot>」也答，两边轮着说；
  - `18:44:43` 主人同时 @ 两只 bot，两人一起答，`18:45:33` 她收尾，之后两条都安静了；
  - `18:54:02`–`19:03:11` 主人连发 8 条，她一次都没醒。
- 影响面：只影响群聊参与度与观感；不丢数据、不花钱以外不可恢复。
  但每次误唤醒都是一整段上下文（当天 20 次唤醒 ≈ 2260 万 token）。

## 环境

| 项 | 值 |
| --- | --- |
| 系统 / DSH 版本 | Windows / DSH 0.2.2-rc.5（web 53326） |
| SurfCore 版本 | 0.8.9（`feat/addressee`） |
| 安装方式 | git 工作区 + junction |
| 其它相关版本 | SnowLuma 2.4.2，模式 `reserved2` |

## 根因

四条独立原因叠在一起，**不是模型上下文能力问题**：

1. **关键词撞名**（`config.json` 的 `socialV2.wake.recommendedKeywords` / `social.mustReplyKeywords`）：
   `<另一只bot的名字>` 既是她的唤醒词，也是群里另一只 bot 的名字。日志里 `keyword:<另一只bot的名字>` 触发 16 次，
   是全站最多的关键词唤醒。
2. **`question` 判定过宽**（`src/bridge.js` 的 `isDirectedAtAi`）：
   只要出现「你/您 + 吗/呢/？/比/强…」就算在问她，且**不看 @ 了谁、引用的是谁**。
3. **每日唤醒配额**（`tokenGuard.maxWakesPerDay=20`）：该群 18:44:43 正好用满，
   之后 `keyword` / `probability` 唤醒全被拦（`direct` 只认 @/名字/提问/拍一拍）。
4. **鱼群保护**（`fishGuard.singleFishMaxConsecutive=5` + `cooldownMs=10min`）：
   另一只 bot 连发 5 条（讲攻略时常见）就把整群静音 10 分钟。

`quoteTargetIsOther` 从来没被算过：`isQuoteTargetSelf()` 只回答"是不是引用我"，
"引用了别人"这个事实被丢掉，于是"明确在跟别人说话"没法成为否决条件。

## 完整逻辑

- **链路**：`SnowLuma(OneBot ws)` → `src/bridge.js` `handleIncoming` →（`reserved2` 分支）
  `appendSocialV2Message` 入库 → `evaluateWakeTriggerV2` 判要不要唤醒 →
  `wakeScheduler.schedule` → 投递 DSH → 模型决定发言。
  本 case 只改中间那一步：`evaluateWakeTriggerV2` + 它拿到的输入。
- **机制**：唤醒判定是"分层的宽松正则"，没有"这条消息指向谁"的概念。
  `at` 段只在 `atMention` 里用了一次；引用解析只产出 `quoteTargetIsSelf`。
  于是"别人之间的对话"和"另一只 bot 的独白"都只能靠字面猜。
- **爆炸半径**：1 个进程（bridge）× 2 个读者（唤醒判定 / 发送前鱼群闸）× 静默=3 → 6 分。
  不碰密钥、不花钱（少花），不写用户数据。
- **取舍**：
  - A（参数）：删关键词 + 提额度。治不了"A 对 B 说'你吃了吗'"这种字面误判。
  - B（代码，本方案）：先判指向再判语气，`question` 改 strict。
    代价是少数"没点名但其实在问她"会漏，由 `probability` 兜底。选 B，因为误判的根源在"缺指向"。
- **生效与重启**：`config.json` 只在启动时读（`loadConfig()` 单次调用）→ 改配置要重启 bridge；
  `state/social-v2.json` 的 `wakeConfig` 是她每次睡前自己写的，**bridge 运行时改会被覆盖**，
  必须先停 bridge 再改。

## 修法

- 新增 `src/addressee.js`（纯函数，可单测）：
  - `resolveDirection()`：`@我`/`引用我` → `me`；`@别人` / `引用别人` / `另一只 bot` → `other`；其余 `open`。
  - `recentTurnOf()`：她 5 分钟内说过话（`recentSelfTurn`），且她之后只有 ≤2 条别人的消息（`adjacent`）。
  - `asksMeDirectly()`：泛词（`ai`/`模型`/`机器人`/`肥鱼`/`鲸鱼`/`ds`）不再触发；
    AI 称呼 + 疑问/比较仍需在问；其余要求"对话还挂在她身上"+ 明确的追问结构（你呢/你怎么看/人呢/你是AI吗/你…？）。
- `src/bridge.js`：
  - `quoteTargetOf()` 取代 `isQuoteTargetSelf()`，同时给出 `isSelf` / `isOther` / `resolved`
    （解析失败一律当未知，**不能**因为"没解析出来"就噎掉她）。
  - `evaluateWakeTriggerV2()` 增加 `ctx.senderIsFish` / `ctx.quoteTargetIsOther`；
    一票否决放在 `anyMessage` / keyword / probability **之前**。
  - `question` 三档：`strict`（默认）/ `normal`（旧行为）/ `off`。
- 新旋钮（`config.example.json` 同步）：`questionMode`、`questionConvWindowMs`、
  `respectOtherAddressee`、`ignorePeerBots`。
- `scripts/audit-bridge-harness.mjs`：补注册 `addressee` / `vision-caption` 导出。
  harness 是"剥 import + 注入全局"，漏注册就是 `ReferenceError`——上一版 vision 提交踩过。
- 回滚：`git revert` 本 commit；或把 `questionMode` 设 `normal` + `respectOtherAddressee=false`
  + `ignorePeerBots=false`，行为回到改前（不用回滚二进制）。

## 验证

- 自动化：`node scripts/test-addressee.mjs`（40+ 断言，含接线钉子）、`npm run test:audit`
  → 153/154、`npm run test:regressions` → 全部通过
  （余下那条 `test-audit-setup-guards` 是既有环境问题，见「遗留」）。
- 失败路径断言：非法 `questionMode` 回落 `strict`；`convWindowMs` 收敛到 30s~1h；
  旧宽启发式那一行必须**不存在**（`assert.ok(!bridge.includes(...))`）。
- 集成（真实 QQ，2026-11-26 20:57）：主人 `@<角色名> 帮我选个文明` → `20:57:44 工具统一发送 2/2 条`，
  `21:00:29` 正常收尾。说明改动没破坏点名唤醒路径。
- 没验证到：另一只 bot 说话时不唤醒（需要那只 bot 在场且没 @ 她；今晚没出现该场景）。

## 遗留 / 后续

- `test-audit-setup-guards.mjs` 在本次检查前就失败：`start.bat` 在工作区里是 **LF**，
  而测试要求 CRLF。属 Git 换行归一化的既有环境问题（HEAD 里同样是 LF），本次不动。
  真要修：把 `start.bat` 转成 CRLF 重新提交（注意会改变 release manifest 的 blob）。
- `test-release-manifest.mjs` 要求干净工作树（`--verify-ref HEAD`），提交后应恢复。
- 另一只 bot 的"名字里带鱼"依赖 `fishGuard.nameContains/nameSuffixes`；
  如果以后换一只不叫"鱼"的 bot，需要往 `fishGuard.fishIds` 加 QQ 号，否则 `senderIsFish` 认不出来。

