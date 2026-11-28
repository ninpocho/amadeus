# 主人私聊可以单独放权（会话能力档）

## 现象

- 用户诉求：「主人私聊的时候，可以选择新建一个会话，并且控制会话权限」。
- 现状：`currentMode` 是进程级的（chat / reserved / reserved2 / closed-agent），
  一改全改——主人私聊想要完整工具，群聊就会跟着一起放权；而群聊的
  `qq-chat-v2` + `qq-tool-restrict`（hide + guard 双层）是硬边界 L7，不能跟着动。
- 另一个后果：功能 3（私聊里让女仆读邮件、问任务进展）需要 `closed-agent` 的完整工具面，
  但切过去就等于关掉群聊。

## 根因

- 代码位置：`src/bridge.js` 的 `currentMode`（60+ 处引用）、`sessionPolicy()`、
  `modePreset(key, currentMode, cfg)`、`isSessionAllowedInCurrentMode()`、消息分发处
  `if (currentMode === 'reserved2')`。
- 机制：会话策略本来就是**按 key** 存的（`state.sessionPolicies[key]`），
  但策略内容只用全局模式算。也就是说"按会话"这层壳已经在，缺的是"按会话取模式"。

## 修法

新增 `src/conversation-mode.js`（纯函数）：

| 函数 | 作用 |
| --- | --- |
| `resolveConversationMode()` | 主人私聊可覆盖；群聊/别人的私聊永远跟随全局；非法值回落 |
| `overrideTargetOf()` | 只有 `private:<ownerQQ>` 是覆盖目标 |
| `canSetConversationMode()` | 命令面校验（`closed-agent` 只能主人私聊） |
| `normalizeConversationModes()` | 读盘清洗：坏 key / 坏模式直接丢 |

bridge 侧：

- 新增 `state/conversation-modes.json`（`{ "private:<qq>": "closed-agent" }`），启动时 `loadConversationModes()`。
- `conversationMode(key)` = 覆盖 ?? 全局；用它替换 9 处关键判断：
  `sessionPolicy`、`ensureSession` 的 preset / strictPreset、`isSessionAllowedInCurrentMode`、
  消息分发、闭环/唤醒/拍一拍/回复检查/目的机制/记忆注入/agent token/命令转发。
- 模式变化 → `sessionPolicy` 变化 → `isCurrentSession` 为假 → 下一条消息自动用新 preset 重建会话
  （已有的机制，不用新造生命周期）。
- 命令（仅主人可用，群里只有主人私聊能覆盖）：
  - `/perm`：看当前模式、来源、preset
  - `/full`：切 `closed-agent`（完整工具），退役旧会话
  - `/social`：清掉覆盖，回女仆模式
  - `/new`：本来就是 `/reset` 的别名，保留

## 取舍

- **备选 A**：把 117 处 `currentMode` 全部改成按 key 查。收益是彻底，成本是碰消息/唤醒/定时器全链路，
  回归面太大。没选。
- **备选 B（本方案）**：保留全局模式作为默认，只允许**主人私聊**覆盖，并且只替换真正决定
  "用哪个 preset / 走哪条消息通道 / 该不该唤醒"的 9 处。群聊行为零变化。

## 验证

- `node scripts/test-conversation-mode.mjs`（30+ 断言，含"群里即使文件写了覆盖也不生效"）
- `npm run test:audit` → 155/155
- `test-memory-sharing` 的 fail-closed 断言同步改成新写法（语义不变）
- 实机：桥接重启后 `mode=reserved2 dshReady=true snowluma=connected`

## 没验证到 / 风险

- 真机没有跑过 `/full` → 新会话是否真的挂上 closed-agent preset（要真发一条私聊看日志
  `新会话 private:... （模式 closed-agent，preset: ...）`）。
- `closed-agent` 的 DSH 权限档位（sandbox/approval）仍由 DSH 会话默认值决定；
  `/full` 只换 preset（工具面）。要真正"能跑命令"，还要看该会话的 `permissions.preset`
  是不是 `workspace-write` + `approval: ask`（`~/.dsh/storages/session_projcache/sessions/*.json`）。
- 群聊侧的 `currentMode` 语义没动；如果全局从 reserved2 切走，覆盖文件里的值仍然生效，
  但那时全局本来就是 full，效果等价。

## 回滚

`git revert`；或直接删 `state/conversation-modes.json`（等价于全部跟随全局，进程重启后生效）。

---

## 补记（2026-11-27 00:10）：切到 closed-agent 后她不认主人

现象：`/full` 之后主人问「你现在能做什么」，她答得像对陌生人：
「非主人免开尊口」「女仆认印信、认对暗号」，还反问「你凭什么说是主人」。

根因（两个，叠加）：

1. `personaIdentityText()` 的 owner 只取 `adminIdentity().displayName`，没配就是字面量
   `主人` —— 身份底座变成「你是<角色名>；你的主人是主人」，等于没说。
2. 通用投递路径（closed-agent 走这条）只把 `senderLabel：text` 交给模型，
   `ownerMessageTag()` 又只在「温柔模式」才返回 `【管理员·温柔】`，默认是空串。
   于是模型手里只有一句昵称，没有任何「这条是主人发的」的运行时事实，只能自己推断；
   人格警惕性一高就开始要凭证。

修法（`src/bridge.js`）：

- 新增 `ownerPresenceTag(kind, isOwner)`：主人消息前注入
  「【当前对话对象】这条私聊是主人（QQ xxx）发的，就是你的主人本人。不需要暗号、
  不需要凭证……」，群聊版本只说明发送者是主人，不写"不需要确认"。
- 通用路径额外注入 `conversationIdentityLineV2(key)`（`【当前会话】QQ 私聊｜private:xxx`），
  和 reserved2 唤醒块对齐；reserved2 的 `currentLine` 也带上同一个 tag。
- 身份底座的 QQ 号**故意没写**：`test-admin-prompt-wiring` 钉住了「关掉温柔模式后不再注入
  管理员身份」，把 QQ 写进底座会让每个群的唤醒提示都带账号号。绑定关系交给随消息下发的 tag。

验证：`test-admin-prompt-wiring` / `test-conversation-mode` / `test-memory-sharing` 通过，
`npm run test:audit` 155/155。真机待用户复测（发一条私聊看回复是否认主人）。

## 补记（2026-11-27 00:12）：群聊里她知不知道谁是主人？

答：**以前是"半知道"，现在是明确知道。**

旧状态的三处漏洞：

1. `ownerMessageTag()` 只在温柔模式返回非空，默认是空串 —— 群里主人消息**没有**任何标记；
2. 快照里的 `ownerLabel` 回退值是 `你（ownerQQ …）`，模型视角下"你"指谁不确定；
3. 更要命的：她**自己**发的消息（文字/语音/表情/拍一拍，共 4 处 `recordSentMessagesV2` 等）
   也被写成 `isOwner: true, ownerLabel: '我'` —— 于是快照里"主人说的"和"我说的"
   两个说话人同时带着 `isOwner: true`，群聊判"谁在说话"必然打鼓。

修法：

- 4 处自己发的消息改 `isOwner: false`（保留 `isSelf: true` + `ownerLabel: '我'`）。
- `ownerMessageLabel()` 回退值 `你（ownerQQ …）` → `主人（QQ …）`。
- reserved2 的 `currentLine` 对**群聊**也注入 `ownerPresenceTag()`：
  `【当前对话对象】这条群消息是主人（QQ xxx）发的，你的主人。`
- 通用路径早先已加（`promptText` 里 `ownerPresenceTag(kind, isOwner)`）。

代价：主人每条发言多一行（约 40 字）；群里只有主人发言才有，不占别人消息的预算。

验证：`npm run test:audit` 155/155；桥接重启后 mode=reserved2 dshReady=true。

## 补记（2026-11-27 00:22）：她自己在 `/full` 里报的 403

现象（她自己发现的）：closed-agent 私聊里 `qq_send_message` 必 403
「reserved2 模式发送必须携带 agent token」，可 closed-agent 的唤醒提示根本不发令牌。

根因：发送端点的闸门写的是**进程全局** `currentMode`：

```js
if (currentMode !== 'reserved2') 403            // 全局是 reserved2 → 过
if (!req.headers['x-agent-token']) 403          // 但 closed-agent 没令牌 → 死
```

会话级模式只在消息分发/建会话用了，HTTP 端点这一层没跟上。

修法（`src/bridge.js`，共 8 处）：

- `该接口仅 reserved2 模式可用` → `conversationMode(key) !== 'reserved2' && !== 'closed-agent'`
  （send-message / send-burst / send-sticker / send-poke / send-voice / 合并转发读取）
- 令牌只在 `conversationMode(key) === 'reserved2'` 时必需；closed-agent 不要令牌。
- `/api/send/*` 的 `chat/reserved` 拦截同样改用会话模式。
- `modeAllowed(key, kind, id, cfg, currentMode)` → `conversationMode(key)`（13 处）。

安全性：`key` 来自请求体，但 `conversationMode()` 只对 `private:<ownerQQ>` 生效，
群 key 依旧是 reserved2 且仍需令牌 —— 没有放宽群聊或别人的私聊。

验证：`npm run test:audit` 155/155；桥接重启后 mode=reserved2 dshReady=true。
真机待复测：在 `/full` 私聊里让她直接调 `qq_send_message`。

## 补记（2026-11-27 01:20）：给「读论文」补工具

现象：主人私聊让女仆读 PDF，她自报"bundled Python 缺 pypdf/fitz"。

修法：

1. 往 DSH 自带 Python 装 `pymupdf`（含 `pymupdf4llm`）：
   `python -m pip install pymupdf`（Python 2.2 版 + pymupdf4llm 2.2）。
2. 新增 `tools/pdftext.py`：页范围 / `--all` / `--info` / `--md`，单页默认截到 6000 字，
   扫描件会明确提示"没有文字层需要 OCR"。**必须 `sys.stdout.reconfigure(encoding='utf-8')`**：
   Windows 控制台默认 GBK，论文里的 `•` 会直接 `UnicodeEncodeError` 崩掉（第一次就踩了）。
3. `src/bridge.js` 新增 `localCapabilitiesTag(key)`：只在 `closed-agent` 会话注入一行
   【本机能力】（完整工具 + pdftext.py 绝对路径 + 扫描件提示），省掉她每轮重新摸索。
4. `config.json` 的 `sessionCwd` 从默认的 `state/agents` 改成 `C:\Users\<user>\workspace`：
   否则她的 cwd 是个空目录，读工作区里的论文既别扭也容易撞沙箱边界。**已有会话不会自动换**，
   要 `/new` 一次。

验证：`python tools/pdftext.py "<论文>" --pages 1-1` 取到 13 页 / 第 1 页 5613 字；
`npm run test:audit` 155/155。

## 补记（2026-11-27 01:40）：OCR / 电子书 / 公式

1. **OCR**：装 `rapidocr-onnxruntime`（纯 pip，复用已有 onnxruntime，无需外部二进制）。
   `pdftext.py --ocr` 强制走 OCR；文字层少于 40 字的页会**自动**回退 OCR（中英混排，200dpi，单页 5–10 秒）。
2. **电子书**：PyMuPDF 直接开 EPUB / MOBI / FB2 / CBZ / XPS，`pdftext.py` 现在按扩展名自动识别，
   输出格式/页数/标题/作者。EPUB 会被排版成"页"，目录在前几页（实测 3 页小书取文正常）。
3. **公式密集 PDF**：新增 `tools/formula.py`——逐页渲染 PNG（默认 200dpi）喂本机 Qwen3-VL，
   要求输出 Markdown + LaTeX（$...$ / $$...$$），`temperature=0`。实测 SIGMOD 论文第 2 页，
   正文与 `$G = (V, E)$` 这类公式都正确转出。
   为什么不用文字层：公式在 PDF 里常被拆成散落字形，抽出来是 `n2 = (u, v) 2 E` 这种不可读的东西。
4. `localCapabilitiesTag()` 同步更新，closed-agent 会话的提示词里会写清这三个入口。

## 补记（2026-11-27 01:35）：A+C —— 上下文封顶 + 提示词顺序

现象：一次唤醒注入 ≈13.8k 字符（人格 5556 / 记忆卡 1666 / 推荐 1731 / 表情 929 / 收尾 480），
但真正的大头是**会话上下文没上限**——`group:<group-id>` 单步上下文已到 ~45 万 token
（cacheHit 68.5M / 15 步），而 `rolloverEnabled` 是 `false`。

A. 开 rollover（`config.json → socialV2.context`）：

```json
"rolloverEnabled": true, "rolloverContextTokens": 150000, "rolloverTurns": 0,
"rolloverKeepRecent": 24, "rolloverSummary": true, "rolloverSummaryMaxChars": 700, "rolloverMinTurns": 2
```

口径是**当前这一轮带入模型的上下文**（不是累计账单）。滚动是"延后生效"的：本轮照常跑完，
下一轮投递开始前才 retire 旧会话并带上 700 字交接摘要（避免 token 失效 403）。

C. 通用路径的提示词重排（`src/bridge.js` 的 promptText）：

```
旧：最近对话(每轮变) → 人格卡 → B站召回 → 会话身份 → 主人标记 → 正文
新：人格卡(最稳) → 本机能力 → 会话身份 → 主人标记 → B站召回/插话提示 → 最近对话 → 正文
```

理由：静态块排在前面，前缀缓存才有机会命中；`recentBlock` 放在人格之前等于每条都把前缀打脏。
reserved2 的唤醒提示本来就是 `${base}`（人格在前）打头，不涉及。

验证：`npm run test:audit` 155/155；重启后 `mode=reserved2 dshReady=true`，
`rolloverEnabled=true rolloverContextTokens=150000`。

未做（等数据）：B（人格分档：只在 bootstrap/角色切换/rollover 后注入完整版，日常注入 800 字精简卡）。

## 补记（2026-11-27 09:40）：独白看门狗 + 成本闸门恢复

用户澄清：**不是要她多自动说话，是要"我说话必须有下音"**；自动搭话一天 1–2 次就够；
¥30 是硬止损、不必对主人消息绕过（正常用不到 ¥10，到 30 说明出问题了）。

1. `purpose.dailyMax` 8 → **2**；`wake.recommendedProbability` 0.05 → **0.03**（少插话）。
2. `tokenGuard.directBypassCost` **恢复 false**：¥30 到顶时连主人消息也停（硬止损）。
3. 新增**独白看门狗** `src/monologue-guard.js` + bridge 接线：
   - 判据：5 分钟窗口内她发了 ≥3 条，且**最后一条别人的消息早于她的第一条**（没人接）；
   - 命中：该会话 `wakeSuspendedUntil = now + 30 分钟`，并给主人私聊发一条告警（30 分钟去重）；
   - 为什么不是"连续 N 条"：正常分条汇报也会连发 3 条，关键是"没人接"。
4. 其余会静默丢主人消息的闸门已核：每日次数/最小间隔（directBypass*）、发送失败暂停
   （autoWake 不含 direct）、收尾冷却（只压 probability/replyCheck）、turnGuard（已有停止通知）。

验证：`node scripts/test-monologue-guard.mjs`（20+ 断言）、`npm run test:audit` **156/156**；
桥接重启后 `mode=reserved2 dshReady=true`。
