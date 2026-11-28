import assert from 'node:assert/strict';
import { groupMessageWake, newGroupActivity, noteGroupSpeech } from '../src/conversation-policy/group-participation.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const now = new Date(2026, 10, 28, 12).getTime();
const state = newGroupActivity();
const config = { wakeBlacklist: ['99'], groups: { '88': { initialPercent: 0, incrementPercent: 100 } } };
const decide = (sender, at = false, time = now, group = '77') =>
  groupMessageWake(group, sender, sender === '1', at, state, config, time, () => 0.22);
assert.equal(decide('99', true), null);
assert.equal(decide('2'), null);
assert.equal(decide('3'), 'probability');
assert.equal(decide('3', false, now + 300_000), null);
assert.equal(decide('3', false, now + 600_000, '88'), null);
assert.equal(decide('2', false, now + 600_000, '88'), 'probability');
for (let i = 0; i < 9; i++) noteGroupSpeech(state, now, true);
assert.equal(decide('3'), null);
assert.equal(decide('3', true), 'atMention');
noteGroupSpeech(state, now, true);
assert.equal(decide('3', true), null);
assert.equal(decide('1', true), 'ownerMention');
assert.equal(decide('3', true, now + 86_400_000), 'atMention');

const h = await bridgeHarness({ config: { socialV2: { groupParticipation: { ...config, initialPercent: 100 } } } });
try {
  const event = { user_id: 99, self_id: 17, group_id: 456, message_id: 1,
    message: [{ type: 'at', data: { qq: 17 } }] };
  await h.handleIncoming('group', 456, event, h.cfg);
  const st = h.getSocialV2State('group:456');
  assert.equal(st.unread.length, 1);
  assert.equal(st.pendingWakeTimer, null);
  await h.handleIncoming('group', 456, { ...event, user_id: 42, message_id: 4, message: '普通消息' }, h.cfg);
  assert.equal(st.pendingWakeReason, 'probability');
  await h.handleIncoming('group', 456, { ...event, user_id: 42, message_id: 2 }, h.cfg);
  assert.equal(st.pendingWakeReason, 'atMention');
  await h.handleIncoming('group', 456, { ...event, user_id: h.cfg.ownerQQ, message_id: 3 }, h.cfg);
  assert.equal(st.pendingWakeReason, 'ownerMention');
  // 走真实的合并计时器，验证最终 DSH prompt，而非只看暂存的原因。
  const deadline = Date.now() + 8000;
  while (!h.calls.prompts.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(st.lastWakeReason, 'ownerMention');
  await h.deliverPrompt('group:456', '', { wakeReason: 'atMention' });
  h.recordSentMessagesV2('group:456', ['one', 'two']);
  h.recordSentMessagesV2('group:456', ['three']);
  assert.equal(st.groupActivity.rounds, 1);
  await h.deliverPrompt('group:456', '', { wakeReason: 'ownerMention' });
  h.recordSentMessagesV2('group:456', ['owner reply']);
  assert.equal(st.groupActivity.rounds, 1);
  assert.ok(st.groupActivity.cooldownUntil > Date.now());
} finally { await h.close(); }
const limited = await bridgeHarness({ globals: {
  readBudget: () => ({ total: { tokens: 10 } }),
  readDailyUsage: (_dir, day) => ({ day, at: Date.now(), qq: { tokens: 10 }, total: { tokens: 10 } }),
} });
try {
  const key = 'group:456';
  const member = await limited.deliverPrompt(key, '', { wakeReason: 'atMention' });
  assert.equal(member.skipped, true);
  assert.equal(limited.calls.prompts.length, 0);
  await limited.deliverPrompt(key, '', { wakeReason: 'ownerMention' });
  assert.equal(limited.calls.prompts.length, 1);
  assert.equal(limited.calls.sent.length, 0);
} finally { await limited.close(); }
console.log('群聊参与策略通过');
