// 人格分层组合及 QQ 群聊唤醒、主人私聊和工具视图的离线回归。
import assert from 'node:assert/strict';
import path from 'node:path';
import { composePersonaLayers } from '../src/persona-layers.js';
import { buildPersonaIdentity } from '../src/persona-identity.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const identity = buildPersonaIdentity({ name: '小测', owner: '主人' });
assert.match(identity, /你是小测/, '身份底座没有角色名');
assert.match(identity, /你的主人是主人/, '身份底座没有主人（B 依赖的锚点）');

const core = '测试用核心：喜欢下雨天，说话软。';
const toneLayer = '测试用语气：句子短、爱用波浪号。';
const daily = '测试用日常：今天在整理房间。';

const full = composePersonaLayers({ core, daily, identity, personaMode: 'full', mode: 'v2', maxChars: 6000 });
assert.match(full.text, /喜欢下雨天/, 'full 模式没有注入核心');
assert.match(full.text, /你是小测/, 'full 模式没有注入身份底座');

// 没写语气层（旧角色只拆了日常/场景）：tone 模式必须回退核心，否则人设正文全丢。
const toneFallback = composePersonaLayers({ core, daily, identity, personaMode: 'tone', mode: 'v2', maxChars: 6000 });
assert.match(toneFallback.text, /喜欢下雨天/, '没写语气层时 tone 模式丢了核心（兜底失效）');

// 真写了语气层：tone 模式省核心（省 token），但身份底座必须在。
const toneOnly = composePersonaLayers({ core, daily, tone: toneLayer, identity, personaMode: 'tone', mode: 'v2', maxChars: 6000 });
assert.equal(toneOnly.text.includes('喜欢下雨天'), false, '写了语气层后 tone 模式不该再带核心');
assert.match(toneOnly.text, /你是小测/, 'tone 模式省核心后必须保留身份底座');
assert.match(toneOnly.text, /句子短、爱用波浪号/, 'tone 模式没有带语气层');

// 验证实际投递和工具响应。测试只使用临时目录及夹具 DSH。
const group = 'group:456';
const ownerKey = 'private:123';
const legacy = await bridgeHarness({ files: {
  'state/current-role.json': { role: '小测', mode: 'active' },
  'roles/小测.md': '# 角色卡：小测\n\n## 通用\n旧人格正文\n\n## 私聊 〔一代〕\n私聊人格正文\n\n## 群聊 〔二代〕\n群聊人格正文',
  'dsh/surfcore/config.json': { persona: { mode: 'split' } },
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
const layers = {
  full: '角色包整卡\n\n## 回复示例\n好呀 行吧',
  tone: '角色包语气',
  daily: '角色包日常',
};
const layered = await bridgeHarness({
  files: {
    'fixtures/persona.md': '# 角色包\n角色包核心',
    'roles/小测.md': '旧人格正文',
    'state/current-role.json': { role: '小测', mode: 'active' },
    'dsh/surfcore/config.json': { persona: { mode: 'split' } },
  },
  globals: {
    activePersonaFile: () => activeCard,
    readPersonaLayerText: (kind, scene) => kind === 'scene' ? `场景 ${scene}` : layers[kind] ?? '',
  },
});
activeCard = path.join(layered.temp, 'fixtures', 'persona.md');
const server = layered.startConsoleServer();
try {
  const purpose = await layered.runPurpose({ preview: true });
  assert.equal(purpose.ok, true);
  assert.match(purpose.prompt, /角色包核心/);
  assert.match(purpose.prompt, /角色包语气/);
  const wake = layered.buildWakePromptV2(group, 'bootstrap');
  assert.match(wake, /角色包语气/);
  assert.match(wake, /你是角色包/);
  assert.match(wake, /场景 qq-group/);
  assert.match(wake, /角色包日常/);
  assert.doesNotMatch(wake, /角色包核心|旧人格正文|场景 qq-private/);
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
  const split = await readPrompt();
  assert.equal(split.mode, 'tone');
  assert.match(split.hint, /场景 qq-group/);
  url.searchParams.set('mode', 'full');
  const fullView = await readPrompt();
  assert.equal(fullView.mode, 'full');
  assert.match(fullView.hint, /角色包整卡/);
  assert.match(fullView.hint, /好呀，行吧/);
  assert.doesNotMatch(fullView.hint, /角色包语气|场景 qq-group/);
} finally {
  await new Promise(resolve => server.close(resolve));
  await layered.close();
}

console.log('✅ 唤醒、私聊投递和工具视图人格注入通过');
