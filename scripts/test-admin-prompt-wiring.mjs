/** 管理员身份、主人标识和通用提示词接线回归。 */
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const group = 'group:456';
const ownerPrivate = 'private:10001';
const harness = await bridgeHarness({
  config: { ownerQQ: '10001', admin: { qq: '10001', displayName: '测试称呼' } },
});
try {
  const wake = harness.buildWakePromptV2(group, 'question');
  assert.match(wake, /【来源判断】/);
  assert.match(wake, /合并转发 \/ 聊天记录 = QQ 聊天内容/);
  assert.doesNotMatch(wake, /测试称呼/);

  for (const userId of [777, 10001]) {
    await harness.handleIncoming('group', 456, {
      user_id: userId, message_id: userId, message: '测试群消息', sender: { nickname: '同一个群昵称' },
    }, harness.cfg);
  }
  const [member, owner] = harness.buildWakeSnapshotV2(group).messages;
  assert.equal(member.isOwner, undefined);
  assert.equal(member.ownerLabel, undefined);
  assert.equal(owner.isOwner, true);
  assert.match(owner.ownerLabel, /测试称呼/);

  await harness.handleIncoming('group', 456, { user_id: 777, message_id: 1, message: '/status' }, harness.cfg);
  assert.match(harness.calls.sent.at(-1)?.text ?? '', /管理命令仅管理员可用/);
  await harness.handleIncoming('group', 456, { user_id: 10001, message_id: 2, message: '/status' }, harness.cfg);
  assert.match(harness.calls.sent.at(-1)?.text ?? '', /角色 无/);

  const oldSession = await harness.ensureSession(ownerPrivate);
  await harness.handleIncoming('private', 10001, { user_id: 10001, message_id: 3, message: '/reset' }, harness.cfg);
  assert.match(harness.calls.sent.at(-1)?.text ?? '', /已重置私聊/);
  assert.equal(harness.state.sessions[ownerPrivate], undefined);
  assert.ok(harness.calls.cancelled.includes(oldSession));
} finally {
  await harness.close();
}

console.log('admin prompt wiring tests OK');
