// 人格分层组合及 QQ 群聊唤醒、主人私聊和工具视图的离线回归。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createGroupPersonaSection } from '../src/persona/dsh-section.js';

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
let rejectPersonaWrite = false;
const layered = await bridgeHarness({
  files: {
    'fixtures/persona.md': '# 角色包\n角色包核心\n\n## 回复示例\n好呀 行吧',
    'roles/小测.md': '旧人格正文',
    'state/current-role.json': { role: '小测', mode: 'active' },
  },
  globals: {
    activePersonaFile: () => activeCard,
    readPersonaScene: scene => `场景 ${scene}`,
    fs: {
      ...fs,
      renameSync(source, target) {
        if (rejectPersonaWrite && target.endsWith('sessions.json')
          && JSON.parse(fs.readFileSync(source, 'utf8')).groupPersonaSessions?.[group]) {
          throw Object.assign(new Error('fixture write failure'), { code: 'EIO' });
        }
        fs.renameSync(source, target);
      },
    },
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
    const prompt = await response.json();
    assert.equal('stickers' in prompt, false);
    assert.ok(prompt.enabledTools.every(name => !name.includes('sticker')));
    assert.ok(prompt.enabledTools.includes('qq_get_message_images'));
    assert.ok(prompt.enabledTools.includes('qq_get_forward_msg'));
    assert.ok(!layered.calls.oneBotRequests.includes('fetch_custom_face_detail'));
    return prompt.role;
  };
  const role = await readPrompt();
  assert.match(role.hint, /角色包核心/);
  assert.match(role.hint, /好呀，行吧/);
  assert.match(role.hint, /场景 qq-group/);
  assert.doesNotMatch(role.hint, /旧人格正文|场景 qq-private/);

  const stateDir = path.join(layered.temp, 'state');
  const createSection = () => createGroupPersonaSection({
    root: layered.temp, stateDir,
    activePersonaFile: () => activeCard,
    readScene: scene => `场景 ${scene}`,
    getOwnerName: () => '',
    getNickname: () => '',
    log() {},
  });
  let provider = createSection();
  let section;
  const systemPrompt = { section(value) { section = value; return () => {}; } };
  let dispose = provider.register(systemPrompt);
  const assembly = { agent: { session: { id: 'fixture-1', header: { agentPreset: 'qq-chat-v2' } } } };
  assert.equal(section.text(assembly), '');
  let hostAvailable = true;
  layered.api.doFetch = async (url) => {
    assert.equal(url.pathname, '/dsh-surfcore/health');
    assert.equal(url.searchParams.get('groupPersonaSession'), 'fixture-1');
    assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'sessions.json'), 'utf8')).sessions[group], 'fixture-1');
    return hostAvailable
      ? Response.json(provider.health('fixture-1'))
      : new Response(null, { status: 503 });
  };
  const wakeGroup = () => layered.deliverPrompt(group, '', { wakeReason: 'bootstrap', vectorBlock: '' });
  rejectPersonaWrite = true;
  await wakeGroup();
  assert.match(layered.calls.prompts[0].content[0].text, /角色包核心/);
  assert.equal(section.text(assembly), '', '状态写入失败时由唤醒携带人格');

  rejectPersonaWrite = false;
  await wakeGroup();
  assert.doesNotMatch(layered.calls.prompts[1].content[0].text, /角色包核心/);
  assert.match(layered.calls.prompts[1].content[0].text, /【来源判断】/);
  const systemPersona = section.text(assembly);
  assert.equal(systemPersona.match(/角色包核心/g)?.length, 1);
  assert.match(systemPersona, /好呀，行吧/);
  assert.match((await readPrompt()).hint, /角色包核心/);
  assert.equal(section.text({ agent: { id: 'non-qq' } }), '');
  assert.equal(section.text({ agent: { session: { ...assembly.agent.session, header: { agentPreset: 'standard' } } } }), '');

  dispose();
  assert.deepEqual(provider.health('fixture-1'), {});
  provider = createSection();
  dispose = provider.register(systemPrompt);
  assert.equal(section.text(assembly), systemPersona, '宿主重建 provider 后读取同一会话的人格');
  hostAvailable = false;
  const queued = await wakeGroup();
  assert.equal(queued.queued, true);
  assert.equal(layered.calls.prompts.length, 2, '已切换的会话在宿主不可用时保留唤醒');
  hostAvailable = true;
  await layered.flushQueue();
  assert.equal(layered.calls.prompts.length, 3);
  assert.doesNotMatch(layered.calls.prompts[2].content[0].text, /角色包核心/);

  const stateFile = path.join(stateDir, 'sessions.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, sessions: { ...state.sessions, [ownerKey]: 'fixture-1' } }));
  assert.equal(section.text(assembly), '', '重复映射不注入');
  fs.writeFileSync(stateFile, JSON.stringify(state));

  const configFile = path.join(layered.temp, 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, deny: { groups: [456] } }));
  assert.equal(section.text(assembly), '', '旧会话映射残留时仍检查群准入');
  fs.writeFileSync(configFile, JSON.stringify(config));
  layered.retireSession(group);
  assert.equal(section.text(assembly), '');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).groupPersonaSessions[group], undefined);
  dispose();
} finally {
  await new Promise(resolve => server.close(resolve));
  await layered.close();
}

console.log('✅ 唤醒、私聊投递、工具视图与 DSH section 人格注入通过');
