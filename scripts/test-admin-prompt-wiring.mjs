/** 管理员身份、主人标识和通用提示词接线回归。 */
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const h = await bridgeHarness({ config: { ownerQQ: '123', admin: { qq: '123', displayName: '主人', legacyMode: true } } });
try {
  const wake = h.buildWakePromptV2('group:456', 'question');
  assert.match(wake, /【来源判断】/);
  assert.match(wake, /合并转发 \/ 聊天记录 = QQ 聊天内容/);
  const roleHint = h.personaToolHint('group:456');
  assert.ok(roleHint.length > 0);
  assert.match(h.ownerMessageLabel(), /主人/);
} finally {
  await h.close();
}

console.log('admin prompt wiring tests OK');
