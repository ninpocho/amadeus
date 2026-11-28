/**
 * 「这条消息是不是冲我说的」——唤醒前的指向判定（纯函数，零 I/O）。
 *
 * 为什么单独抽出来（2026-11-26 用户反馈）：
 *   · 群里 A 对 B 说「你吃了吗」，她会醒——因为 question 触发用的是
 *     `isDirectedAtAi()` 里的「你/您 + 吗/呢/比/强」启发式，只看字面，不看指向；
 *   · 另一只 bot 说话也会叫醒她（关键词撞名 + 同一套判断），于是两只 AI 对着捧。
 *
 * 这里把「指向」和「语气」拆开：
 *   · resolveDirection() 只回答"这条是给谁的"：我 / 别人 / 没说给谁；
 *   · asksMeDirectly() 只回答"文本是不是在追着问我"。
 * 调用方（bridge.js 的 evaluateWakeTriggerV2）先看指向，再用语气收紧。
 *
 * 设计纪律：宁可漏一句，也不要抢别人的话。漏掉的由 probability 兜底。
 */

/** question 触发的三种档位。 */
export const QUESTION_MODES = Object.freeze(['strict', 'normal', 'off']);

export const DEFAULT_QUESTION_CONFIG = Object.freeze({
  // strict：先判指向，再要求"对话还挂在我身上"+ 明确的追问结构
  // normal：旧行为（isDirectedAtAi 的宽启发式）
  // off：question 完全不触发
  mode: 'strict',
  // 「对话还挂在她身上」的时间窗：她最后一次发言距现在多久算"还在聊"
  convWindowMs: 300_000,
  // @ 了别人 / 引用别人的话 → 不算在叫她
  respectOtherAddressee: true,
  // 发送者是另一只 bot（鱼名/fishIds），且没点她 → 不算在叫她
  ignorePeerBots: true,
});

const clampInt = (value, fallback, min, max) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/** 从 `socialV2.wake` 里收出 question 配置（扁平键，方便设置页逐项开关）。 */
export function normalizeQuestionConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    mode: QUESTION_MODES.includes(src.questionMode) ? src.questionMode : DEFAULT_QUESTION_CONFIG.mode,
    convWindowMs: clampInt(src.questionConvWindowMs, DEFAULT_QUESTION_CONFIG.convWindowMs, 30_000, 3_600_000),
    respectOtherAddressee: src.respectOtherAddressee !== false,
    ignorePeerBots: src.ignorePeerBots !== false,
  };
}

/**
 * 这条消息指向谁。
 *
 * 优先级（从硬到软）：
 *   1. @ 我 / 引用我        → me（点名必须应，压过一切）
 *   2. @ 别人               → other
 *   3. 引用的是别人的消息   → other
 *   4. 发送者是另一只 bot   → other（它没点我，就不是在跟我说话）
 *   5. 其余                 → open（没指向任何人）
 *
 * @param {object} o
 * @param {boolean} o.atSelf            消息里 @ 了机器人自己
 * @param {boolean} o.atOther           消息里 @ 了别人（不含 @all）
 * @param {boolean} o.quoteTargetIsSelf 引用的消息是机器人自己发的
 * @param {boolean} o.quoteTargetIsOther 引用的消息确认是别人发的（解析失败时传 false）
 * @param {boolean} o.senderIsFish      发送者被认成同类 bot
 * @returns {{to:'me'|'other'|'open', reason:string}}
 */
export function resolveDirection({
  atSelf = false,
  atOther = false,
  quoteTargetIsSelf = false,
  quoteTargetIsOther = false,
  senderIsFish = false,
} = {}) {
  if (atSelf) return { to: 'me', reason: 'at-self' };
  if (quoteTargetIsSelf) return { to: 'me', reason: 'quote-self' };
  if (atOther) return { to: 'other', reason: 'at-other' };
  if (quoteTargetIsOther) return { to: 'other', reason: 'quote-other' };
  if (senderIsFish) return { to: 'other', reason: 'peer-bot' };
  return { to: 'open', reason: 'open' };
}

/**
 * 对话是否还挂在她身上。
 *
 * @param {object} o
 * @param {Array<{isSelf?:boolean, time?:number, at?:number}>} o.recentMessages
 * @param {number} o.now
 * @param {number} o.windowMs
 * @returns {{recentSelfTurn:boolean, adjacent:boolean, messagesSinceSelf:number, selfTurnAgoMs:number}}
 */
export function recentTurnOf({ recentMessages = [], now = Date.now(), windowMs = DEFAULT_QUESTION_CONFIG.convWindowMs } = {}) {
  const list = Array.isArray(recentMessages) ? recentMessages : [];
  let lastSelf = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.isSelf) { lastSelf = i; break; }
  }
  if (lastSelf < 0) {
    return { recentSelfTurn: false, adjacent: false, messagesSinceSelf: Infinity, selfTurnAgoMs: Infinity };
  }
  const at = Number(list[lastSelf].time ?? list[lastSelf].at ?? 0);
  const messagesSinceSelf = list.slice(lastSelf + 1).filter((m) => m && !m.isSelf).length;
  const selfTurnAgoMs = at > 0 ? Math.max(0, now - at) : Infinity;
  return {
    recentSelfTurn: selfTurnAgoMs <= Number(windowMs || 0),
    // 她说完之后最多再出现两条别人的消息，话题才算还没跑掉
    adjacent: messagesSinceSelf <= 2,
    messagesSinceSelf,
    selfTurnAgoMs,
  };
}

// 只有真正指向 AI 的称呼才算（刻意不含：ai / 模型 / 机器人 / 肥鱼 / 鲸鱼 / ds）。
// 原因：这些词在技术群和另一个 bot 的名字里天天出现，配合问号就会误触发。
const AI_MENTION = /deepseek|claude|chatgpt|gpt|小鲸鱼|d指导|d老师|d师傅|深度求索|人工智障/;
const CHALLENGE = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/;
const QUESTION = /[?？吗呢吧]|怎么|为什么|哪|谁/;

// 「追着问她」的结构。注意：普通第二人称疑问（你吃了吗）不算——
// 那需要 recentSelfTurn / adjacent 两个条件同时为真才可能落进来。
const ASK_ME_PATTERNS = [
  /你呢|那你呢|你怎么看|你说呢|你觉得呢|你倒是|问你呢|你来说/,
  /人呢|回我|说话啊|理我|别装死|在不在|装死/,
  /^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/,
  /(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/,
  /(你|您)[^。！!？?]{0,24}[？?]\s*$/,
  /(你|您)[^。！!？?]{0,24}(吗|呢|嘛)\s*[。！!…～~]*$/,
];

/**
 * 文本是不是在"追着问她"。
 *
 * 两段式：
 *   1. 提到 AI 称呼 + 疑问/比较 → 直接算（"DeepSeek 行不行" 这种就是在问它）；
 *   2. 其余必须"对话还挂在她身上"（她刚说过话 / 她之后只有 ≤2 条别人的消息），
 *      并且命中 ASK_ME_PATTERNS（你呢 / 你怎么看 / 人呢 / 你是AI吗 / 你…？）。
 *
 * @param {string} text
 * @param {{recentSelfTurn?:boolean, adjacent?:boolean}} turn
 * @returns {boolean}
 */
export function asksMeDirectly(text, { recentSelfTurn = false, adjacent = false } = {}) {
  const t = String(text ?? '').toLowerCase().trim();
  if (!t) return false;
  if (AI_MENTION.test(t) && (QUESTION.test(t) || CHALLENGE.test(t))) return true;
  if (!recentSelfTurn && !adjacent) return false;
  return ASK_ME_PATTERNS.some((re) => re.test(t));
}
