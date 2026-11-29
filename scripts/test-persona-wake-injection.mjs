// 人格分层组合及 QQ 群聊唤醒、主人私聊和工具视图的离线回归。
import assert from 'node:assert/strict';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

// 验证实际投递和工具响应。测试只使用临时目录及夹具 DSH。
const group = 'group:456';
const ownerKey = 'private:123';
const legacy = await bridgeHarness({ files: {
  'state/current-role.json': { role: '小测', mode: 'active' },
  'roles/小测.md': '# 角色卡：小测\n\n## 通用\n旧人格正文\n\n## 私聊 〔一代〕\n私聊人格正文\n\n## 群聊 〔二代〕\n群聊人格正文',
  'dsh/surfcore/memory/memory-card-prompt-qq-groups.json': { blocks: { [group]: '旧长期记忆', [ownerKey]: '旧长期记忆' } },
} });
try {
  const prompt = legacy.buildWakePromptV2(group, 'bootstrap');
  assert.match(prompt, /旧人格正文/);
  assert.match(prompt, /群聊人格正文/);
  assert.doesNotMatch(prompt, /私聊人格正文/);
  assert.equal(prompt.split('旧长期记忆').length - 1, 1);

  await legacy.resetOwnerSession(ownerKey);
  for (const messageId of [1, 2]) {
    await legacy.handleIncoming('private', 123, { user_id: 123, message_id: messageId, message: '本轮消息' }, legacy.cfg);
  }
  assert.equal(legacy.calls.prompts.length, 2);
  const [first, second] = legacy.calls.prompts.map(prompt => prompt.content[0].text);
  assert.match(first, /私聊人格正文/);
  assert.doesNotMatch(first, /群聊人格正文|旧长期记忆/);
  assert.match(second, /旧长期记忆/);
} finally {
  await legacy.close();
}

let activeCard;
const layered = await bridgeHarness({
  files: {
    'fixtures/persona.md': '# 角色包\n角色包核心\n\n## 回复示例\n好呀 行吧',
    'roles/小测.md': '旧人格正文',
    'state/current-role.json': { role: '小测', mode: 'active' },
  },
  globals: {
    activePersonaFile: () => activeCard,
    readPersonaScene: scene => `场景 ${scene}`,
  },
});
activeCard = path.join(layered.temp, 'fixtures', 'persona.md');
const server = layered.startConsoleServer();
try {
  const purpose = await layered.runPurpose({ preview: true });
  assert.equal(purpose.ok, true);
  assert.match(purpose.prompt, /角色包核心/);
  const wake = layered.buildWakePromptV2(group, 'bootstrap');
  assert.match(wake, /角色包核心/);
  assert.match(wake, /你是角色包/);
  assert.match(wake, /场景 qq-group/);
  assert.doesNotMatch(wake, /旧人格正文|场景 qq-private/);
  const privateHint = layered.currentRoleHint(ownerKey);
  assert.match(privateHint, /场景 qq-private/);
  assert.doesNotMatch(privateHint, /场景 qq-group/);

  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const url = new URL('/api/socialV2/prompt', `http://127.0.0.1:${server.address().port}`);
  url.searchParams.set('key', group);
  const headers = { 'x-console-token': 'fixture-console-token' };
  const readPrompt = async () => {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).role;
  };
  const role = await readPrompt();
  assert.match(role.hint, /角色包核心/);
  assert.match(role.hint, /好呀，行吧/);
  assert.match(role.hint, /场景 qq-group/);
  assert.doesNotMatch(role.hint, /旧人格正文|场景 qq-private/);
} finally {
  await new Promise(resolve => server.close(resolve));
  await layered.close();
}

console.log('✅ 唤醒、私聊投递和工具视图人格注入通过');
