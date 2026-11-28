// 唤醒指向判定：@别人 / 引用别人 / 另一只 bot 说话 都不算在叫她；
// question 改成 strict：先看指向，再要求"对话还挂在她身上"。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  asksMeDirectly,
  normalizeQuestionConfig,
  recentTurnOf,
  resolveDirection,
} from '../src/addressee.js';

// ── resolveDirection ─────────────────────────────────────────────────────────
assert.deepEqual(resolveDirection({}), { to: 'open', reason: 'open' });
assert.deepEqual(resolveDirection({ atSelf: true }), { to: 'me', reason: 'at-self' });
assert.deepEqual(resolveDirection({ quoteTargetIsSelf: true }), { to: 'me', reason: 'quote-self' });
// @ 她 + @ 别人 → 仍然算在叫她（点名必须应）
assert.deepEqual(resolveDirection({ atSelf: true, atOther: true }), { to: 'me', reason: 'at-self' });
assert.deepEqual(resolveDirection({ atOther: true }), { to: 'other', reason: 'at-other' });
assert.deepEqual(resolveDirection({ quoteTargetIsOther: true }), { to: 'other', reason: 'quote-other' });
assert.deepEqual(resolveDirection({ senderIsFish: true }), { to: 'other', reason: 'peer-bot' });
// 另一只 bot @ 了她 → 还是叫她
assert.deepEqual(resolveDirection({ atSelf: true, senderIsFish: true }), { to: 'me', reason: 'at-self' });

// ── recentTurnOf ─────────────────────────────────────────────────────────────
const now = 1_000_000_000;
assert.equal(recentTurnOf({ recentMessages: [], now }).recentSelfTurn, false);
assert.equal(recentTurnOf({ recentMessages: [], now }).adjacent, false);

const twoAfter = recentTurnOf({
  recentMessages: [
    { sender: 'a', time: now - 90_000 },
    { isSelf: true, sender: '我', time: now - 60_000 },
    { sender: 'b', time: now - 50_000 },
    { sender: 'c', time: now - 40_000 },
  ],
  now,
  windowMs: 300_000,
});
assert.equal(twoAfter.recentSelfTurn, true, '1 分钟前说过话 → 对话还在她身上');
assert.equal(twoAfter.adjacent, true, '她之后只有 2 条别人的消息 → 仍算相邻');
assert.equal(twoAfter.messagesSinceSelf, 2);

const threeAfter = recentTurnOf({
  recentMessages: [
    { isSelf: true, time: now - 60_000 },
    { sender: 'b', time: now - 50_000 },
    { sender: 'c', time: now - 40_000 },
    { sender: 'd', time: now - 30_000 },
  ],
  now,
  windowMs: 300_000,
});
assert.equal(threeAfter.adjacent, false, '她之后已有 3 条别人的消息 → 话题可能跑了');

const stale = recentTurnOf({
  recentMessages: [{ isSelf: true, time: now - 600_000 }, { sender: 'b', time: now - 10_000 }],
  now,
  windowMs: 300_000,
});
assert.equal(stale.recentSelfTurn, false, '10 分钟前说过话 → 超出 5 分钟窗口');

// ── asksMeDirectly ───────────────────────────────────────────────────────────
// 核心回归：A 对 B 说"你吃了吗"，没有上下文 → 不叫醒
assert.equal(asksMeDirectly('你吃了吗', {}), false);
assert.equal(asksMeDirectly('你吃了吗', { adjacent: true }), true, '刚跟她聊过，第二人称疑问算问她');
assert.equal(asksMeDirectly('你呢', {}), false, '没有人跟她说过话，"你呢"可能是问别人');
assert.equal(asksMeDirectly('那你呢', { recentSelfTurn: true }), true);
assert.equal(asksMeDirectly('你觉得呢', { recentSelfTurn: true }), true);
assert.equal(asksMeDirectly('你觉得呢', {}), false, '没上下文时"你觉得呢"不抢话');
assert.equal(asksMeDirectly('人呢', { recentSelfTurn: true }), true);
assert.equal(asksMeDirectly('回我', { adjacent: true }), true);

// AI 称呼 + 疑问/比较：不需要上下文（这就是在问 AI）
assert.equal(asksMeDirectly('DeepSeek 行不行', {}), true);
assert.equal(asksMeDirectly('小鲸鱼水平怎么样', {}), true);
// 刻意移除的泛词：肥鱼 / 鲸鱼 / ai / 模型 / 机器人 / ds
assert.equal(asksMeDirectly('大肥鱼怎么样', {}), false, '肥鱼是另一只 bot 的名字');
assert.equal(asksMeDirectly('这个模型怎么样', {}), false, '泛技术词不触发');
assert.equal(asksMeDirectly('你是什么模型', {}), false);
assert.equal(asksMeDirectly('', {}), false);
assert.equal(asksMeDirectly('今天吃什么', { recentSelfTurn: true }), false, '没有第二人称');

// ── 配置归一化 ───────────────────────────────────────────────────────────────
assert.deepEqual(normalizeQuestionConfig({}), {
  mode: 'strict',
  convWindowMs: 300_000,
  respectOtherAddressee: true,
  ignorePeerBots: true,
});
assert.equal(normalizeQuestionConfig({ questionMode: 'normal' }).mode, 'normal');
assert.equal(normalizeQuestionConfig({ questionMode: 'off' }).mode, 'off');
assert.equal(normalizeQuestionConfig({ questionMode: '乱写' }).mode, 'strict', '非法档位回落 strict');
assert.equal(normalizeQuestionConfig({ questionConvWindowMs: 10 }).convWindowMs, 30_000, '窗口下限 30 秒');
assert.equal(normalizeQuestionConfig({ questionConvWindowMs: 9_999_999 }).convWindowMs, 3_600_000, '窗口上限 1 小时');
assert.equal(normalizeQuestionConfig({ respectOtherAddressee: false }).respectOtherAddressee, false);
assert.equal(normalizeQuestionConfig({ ignorePeerBots: false }).ignorePeerBots, false);

// ── bridge 接线（防止只改模块不接线）────────────────────────────────────────
const bridge = fs.readFileSync(path.resolve('src/bridge.js'), 'utf8');
assert.ok(bridge.includes("from './addressee.js'"), 'bridge 必须 import addressee');
assert.ok(bridge.includes('resolveDirection({'), 'bridge 必须调用 resolveDirection');
assert.ok(bridge.includes('normalizeQuestionConfig(cfg.socialV2?.wake'), 'question 配置必须从 socialV2.wake 读');
assert.ok(bridge.includes('asksMeDirectly(plainContent, turn)'), 'strict 必须走 asksMeDirectly');
assert.ok(bridge.includes('quoteTargetOf(event.message'), '必须解析引用目标（自己/别人）');
assert.ok(bridge.includes('quoteTargetIsOther: quoteTarget.isOther'), '引用别人要传给唤醒判定');
assert.ok(bridge.includes('senderIsFish,'), '另一只 bot 的标记要传给唤醒判定');
assert.ok(!bridge.includes("if (!large && tr.question && isDirectedAtAi(plainContent)) return 'question';"),
  '旧的宽启发式必须删掉');
assert.ok(bridge.includes("questionCfg.ignorePeerBots && direction.reason === 'peer-bot'"),
  'peer-bot 一票否决必须在 anyMessage 之前');

console.log('✅ 唤醒指向判定（addressee）通过');
