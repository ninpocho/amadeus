/** 管理员身份、主人标识和通用提示词接线回归。 */
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const group = 'group:456';
const ownerPrivate = 'private:10001';
const harness = await bridgeHarness({
  config: { ownerQQ: '10001', admin: { qq: '10001', displayName: '测试称呼' } },
  files: {
    'state/current-role.json': { role: '小测', mode: 'active' },
    'roles/小测.md': '# 小测\n\n保留这段群聊人格正文。',
  },
});
try {
  const wake = harness.buildWakePromptV2(group, 'question');
  assert.match(wake, /【来源判断】/);
  assert.match(wake, /合并转发 \/ 聊天记录 = QQ 聊天内容/);
  assert.match(harness.personaToolHint(group), /保留这段群聊人格正文/);
  assert.match(harness.ownerMessageLabel(), /测试称呼/);

  await harness.handleIncoming('group', 456, { user_id: 777, message_id: 1, message: '/status' }, harness.cfg);
  assert.match(harness.calls.sent.at(-1)?.text ?? '', /管理命令仅管理员可用/);
  await harness.handleIncoming('group', 456, { user_id: 10001, message_id: 2, message: '/status' }, harness.cfg);
  assert.match(harness.calls.sent.at(-1)?.text ?? '', /角色 小测/);

  const oldSession = await harness.ensureSession(ownerPrivate);
  await harness.handleIncoming('private', 10001, { user_id: 10001, message_id: 3, message: '/reset' }, harness.cfg);
  assert.match(harness.calls.sent.at(-1)?.text ?? '', /已重置私聊/);
  assert.equal(harness.state.sessions[ownerPrivate], undefined);
  assert.ok(harness.calls.cancelled.includes(oldSession));
} finally {
  await harness.close();
}

console.log('admin prompt wiring tests OK');
