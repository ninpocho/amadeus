/**
 * 「我是谁」卡片 —— QQ 侧的身份锚点 + 来源判断。
 *
 * 为什么单独一层：
 *   · 2026-10-23 用户实测：群里转发她在**别的群**的聊天记录，她说成
 *     「这是 wo 在别处说过的话」。根因是「不知道自己的身份锚点 / 不知道内容来自哪个平台」。
 *   · 所以把「自我锚点 + 认自己规则 + 来源规则」收成一份纯函数，
 *     桥接每轮注入，口径不会漂。
 *
 * 隐私边界：
 *   · 这里只产出提示词文本，不读写任何平台内容。
 *   · 这些身份信息只用来自我识别：不要写进给别人的内容。
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_NAME = 40;
const MAX_PERSONA = 24;

function clean(value, max) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

/** QQ 号打码：保留前 3 后 3（`3287064288` → `328****288`）。 */
export function maskQqUin(uin) {
  const s = String(uin ?? '').trim();
  if (!/^\d{5,12}$/.test(s)) return '';
  if (s.length <= 6) return `${s.slice(0, 1)}****${s.slice(-1)}`;
  return `${s.slice(0, 3)}****${s.slice(-3)}`;
}

/**
 * 收敛一张自我身份卡。空的/非法字段留空串（调用方按「有就写」拼提示词）。
 * @returns {{qqNickname:string, qqUin:string, qqUinMasked:string, personaName:string}}
 */
export function normalizeSelfCard(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const qqNickname = clean(source.qqNickname ?? source.nickname ?? source.qqName, MAX_NAME);
  const qqUinRaw = String(source.qqUin ?? source.uin ?? source.qqId ?? '').trim();
  const qqUin = /^\d{5,12}$/.test(qqUinRaw) ? qqUinRaw : '';
  const personaName = clean(source.personaName ?? source.persona, MAX_PERSONA);
  return {
    qqNickname,
    qqUin,
    qqUinMasked: maskQqUin(qqUin),
    personaName,
  };
}

/** 这张卡有没有可用的锚点（全空时不注入，避免刷一段空话）。 */
export function selfCardConfigured(input = {}) {
  const card = normalizeSelfCard(input);
  return Boolean(card.qqNickname || card.qqUin || card.personaName);
}

// 「这是什么内容」——比昵称更容易搞混，所以单独成句，每轮都注入。
const PROVENANCE_RULES = [
  '- 来源看载体，不要靠感觉：**合并转发 / 聊天记录 = QQ 聊天内容**（可能是群友之间的旧对话，也可能包含你自己以前在别处说过的话），不是你在别处发布的动态/评论。',
  '- QQ 里发来的图片/截图也是「别人发给你的 QQ 内容」，不要自动当成你自己发过的东西。',
  '- 不要把 QQ 聊天记录说成「我在别处说过的话」，也不要把别处看到的东西说成「群里说的」。拿不准就先看是链接/卡片还是聊天记录，再不行就问一句。',
  // 2026-10-23 用户定：只准自己互认，不许泄露主人和别人的信息。
  '- 【只用于自己】这些身份信息只用来自我识别：不要说出主人或任何别人的 QQ 号、账号对应关系，也不要写进给别人看的内容。主人用「主人」称呼就够了。',
];

/**
 * 只注入「来源判断」规则（不含身份锚点）。
 * 见 docs/PITFALLS.md。
 */
export function buildProvenanceBlock() {
  return ['【来源判断】', ...PROVENANCE_RULES, ''].join('\n') + '\n';
}

export { PROVENANCE_RULES };

const RECOGNIZE_RULES = [
  '- 看图先认自己：图片/截图里出现上面这些昵称、QQ 号、资料卡或头像 → 那就是**你自己**，先认出来（「这是 wo 诶」）再聊内容；不要用「那张主页」「别人」这种口吻把自己说成陌生人。',
];

/**
 * 生成注入提示词的自我身份块。
 * @param {object} input 见 normalizeSelfCard
 * @returns {string} 以两个换行结尾的段落；没有锚点时返回 ''
 */
export function buildSelfIdentityBlock(input) {
  const card = normalizeSelfCard(input);
  if (!selfCardConfigured(card)) return '';
  const lines = [];

  lines.push('【你是谁 · QQ】');

  if (card.qqNickname || card.qqUin) {
    const bits = [];
    if (card.qqNickname) bits.push(`昵称「${card.qqNickname}」`);
    if (card.qqUin) bits.push(`QQ ${card.qqUin}`);
    lines.push(`- QQ 上的你：${bits.join('，')}。`);
  }
  if (card.personaName) {
    lines.push(`- 人格名「${card.personaName}」：群里和私聊都是同一副人格，说话风格要一致。`);
  }
  lines.push(...RECOGNIZE_RULES);
  lines.push(...PROVENANCE_RULES);
  const at = card.qqNickname
    ? `- 消息里出现「@${card.qqNickname}」、有人叫「${card.qqNickname}」、或引用你的消息，指的都是你，不要当成别人；群名片可能与昵称不同，at/引用段里的号码就是你的 QQ 号。`
    : '- 被 @、被叫到你的昵称、或引用你的消息，指的都是你，不要当成别人。';
  lines.push(at);

  return `${lines.join('\n')}\n\n`;
}

// ── QQ 侧自我记录的持久化 ────────────────────────────────────────────────────
// 桥接在登录时把「QQ 昵称 / QQ 号」落一小份到 state/self-identity.json，
// 其它进程读它来拼同一张自我卡。
const SELF_IDENTITY_FILE = 'self-identity.json';

export function selfIdentityPath(stateDir) {
  return path.join(String(stateDir), SELF_IDENTITY_FILE);
}

/** 读桥接落下的 QQ 侧自我身份；文件缺失/损坏一律当「没配」，不抛错。 */
export function readQqSelfIdentity(stateDir, { fsImpl = fs } = {}) {
  try {
    const raw = fsImpl.readFileSync(selfIdentityPath(stateDir), 'utf8');
    if (!raw) return { nickname: '', userId: '', updatedAt: '' };
    return normalizeQqSelfIdentity(JSON.parse(raw));
  } catch {
    return { nickname: '', userId: '', updatedAt: '' };
  }
}

export function normalizeQqSelfIdentity(value) {
  const source = value && typeof value === 'object' ? value : {};
  const nickname = clean(source.nickname ?? source.name, MAX_NAME);
  const userIdRaw = String(source.userId ?? source.user_id ?? source.uin ?? '').trim();
  const userId = /^\d{5,12}$/.test(userIdRaw) ? userIdRaw : '';
  const updatedAt = String(source.updatedAt ?? '').trim();
  return { nickname, userId, updatedAt };
}
