// DSH QQ system prompt section、桥接投递和工具视图的离线回归。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createQqPersonaSection } from '../src/persona/dsh-section.js';
import { QQ_PERSONA_KEY_HEADER, QQ_PERSONA_SECTION } from '../src/persona/qq-session.js';

// 人格由 DSH system prompt section 注入；群聊唤醒和主人来信的 user prompt 不重复携带卡片正文。
// 测试只使用临时目录及夹具 DSH。
const group = 'group:456';
const ownerKey = 'private:123';
let activeCard;
let rejectPersonaWrite = false;
const layered = await bridgeHarness({
  config: { admin: { displayName: '测试主人称呼' } },
  savedState: { sessions: {}, groupPersonaSessions: { [group]: 'obsolete' } },
  files: {
    'fixtures/persona.md': '# 角色包\n角色包核心\n\n## 回复示例\n好呀 行吧',
    'dsh/surfcore/characters/fixture/memory/memory-card-prompt-qq-groups.json': { blocks: { [ownerKey]: '历史记忆探针' } },
  },
  globals: {
    activePersonaFile: () => activeCard,
    readPersonaScene: scene => `场景 ${scene}`,
    fs: {
      ...fs,
      renameSync(source, target) {
        if (rejectPersonaWrite && target.endsWith('sessions.json')
          && JSON.parse(fs.readFileSync(source, 'utf8')).sessions?.[group]) {
          throw Object.assign(new Error('fixture write failure'), { code: 'EIO' });
        }
        fs.renameSync(source, target);
      },
    },
  },
});
activeCard = path.join(layered.temp, 'fixtures', 'persona.md');
try {
  const purpose = await layered.runPurpose({ preview: true });
  assert.equal(purpose.ok, true);
  assert.doesNotMatch(purpose.prompt, /角色包核心/);
  const wake = layered.buildWakePromptV2(group, 'bootstrap');
  assert.doesNotMatch(wake, /角色包核心|场景 qq-group|场景 qq-private/);
  assert.match(layered.buildWakePromptV2(ownerKey, 'question'), /当前会话/);

  const stateDir = path.join(layered.temp, 'state');
  const createSection = () => createQqPersonaSection({
    root: layered.temp, stateDir,
    activePersonaFile: () => activeCard,
    readScene: scene => `场景 ${scene}`,
    getNickname: () => '',
    log() {},
  });
  let provider = createSection();
  let section;
  const systemPrompt = { section(value) { section = value; return () => {}; } };
  let dispose = provider.register(systemPrompt);
  const assemblyFor = (id, agentPreset) => ({ agent: { session: { id, header: { agentPreset } } } });
  const assembly = assemblyFor('fixture-1', 'qq-chat-v2');
  assert.equal(section.name, QQ_PERSONA_SECTION);
  assert.equal(section.text(assembly), '');
  let hostAvailable = true;
  let privateProbe;
  layered.api.doFetch = async (url, init) => {
    assert.equal(url.pathname, '/dsh-surfcore/health');
    const id = url.searchParams.get('personaSession');
    const key = new Headers(init.headers).get(QQ_PERSONA_KEY_HEADER);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'sessions.json'), 'utf8'));
    assert.equal(state.sessions[key], id);
    assert.equal('groupPersonaSessions' in state, false);
    if (key === ownerKey && privateProbe) await privateProbe();
    return hostAvailable ? Response.json(provider.health(id, key)) : new Response(null, { status: 503 });
  };
  const wakeGroup = () => layered.deliverPrompt(group, '', { wakeReason: 'bootstrap', vectorBlock: '' });
  rejectPersonaWrite = true;
  const unwritten = await wakeGroup();
  assert.equal(unwritten.queued, true);
  assert.equal(unwritten.code, 'persona.section-unavailable');
  assert.equal(layered.calls.prompts.length, 0, '映射写入失败时不提交唤醒');
  assert.equal(section.text(assembly), '');

  rejectPersonaWrite = false;
  await layered.flushQueue();
  assert.equal(layered.calls.prompts.length, 1);
  assert.doesNotMatch(layered.calls.prompts[0].content[0].text, /角色包核心|场景 qq-group/);
  assert.match(layered.calls.prompts[0].content[0].text, /【来源判断】/);
  const systemPersona = section.text(assembly);
  assert.equal(systemPersona.match(/角色包核心/g)?.length, 1);
  assert.match(systemPersona, /你是角色包/);
  assert.match(systemPersona, /好呀 行吧/);
  assert.match(systemPersona, /场景 qq-group/);
  assert.doesNotMatch(systemPersona, /场景 qq-private|测试主人称呼|你的主人是/);
  assert.equal(section.text(assemblyFor('fixture-1', 'standard')), '');
  assert.equal(section.text(assemblyFor('ordinary-dsh', 'standard')), '');

  await layered.resetOwnerSession(ownerKey);
  const ownerMessage = (id, message = '同一条私聊正文') => layered.handleIncoming(
    'private', 123, { user_id: 123, message_id: id, message }, layered.cfg,
  );
  hostAvailable = false;
  await ownerMessage(1);
  await ownerMessage(2);
  assert.equal(layered.calls.prompts.length, 1, '宿主不可用时保留两条私聊来信');
  assert.equal(layered.state.freshOwner, ownerKey);
  const privateSession = layered.state.sessions[ownerKey];
  const privateAssembly = assemblyFor(privateSession, 'standard');
  const privateSystem = section.text(privateAssembly);
  assert.equal(privateSystem.match(/角色包核心/g)?.length, 1);
  assert.match(privateSystem, /场景 qq-private/);
  assert.doesNotMatch(privateSystem, /场景 qq-group|历史记忆探针|测试主人称呼|你的主人是/);
  assert.equal(provider.health(privateSession, group).personaReady, false);
  hostAvailable = true;
  const probeStarted = Promise.withResolvers();
  const releaseProbe = Promise.withResolvers();
  privateProbe = () => {
    privateProbe = undefined;
    probeStarted.resolve();
    return releaseProbe.promise;
  };
  const draining = layered.flushQueue();
  await probeStarted.promise;
  const laterMessage = ownerMessage(3, '稍后到达的私聊');
  releaseProbe.resolve();
  await Promise.all([draining, laterMessage]);
  await layered.flushQueue();
  assert.equal(layered.calls.prompts.length, 4);
  const [firstOwner, secondOwner, thirdOwner] = layered.calls.prompts.slice(1).map(item => item.content[0].text);
  assert.doesNotMatch(firstOwner, /角色包核心|场景 qq-private|历史记忆探针/);
  assert.doesNotMatch(secondOwner, /角色包核心|场景 qq-private/);
  assert.match(secondOwner, /历史记忆探针/);
  assert.match(firstOwner, /同一条私聊正文/);
  assert.match(firstOwner, /【当前对话对象】[^\n]*测试主人称呼/);
  assert.match(secondOwner, /同一条私聊正文/);
  assert.match(thirdOwner, /稍后到达的私聊/);
  assert.doesNotMatch(thirdOwner, /角色包核心|场景 qq-private/);

  dispose();
  assert.deepEqual(provider.health('fixture-1', group), {});
  provider = createSection();
  dispose = provider.register(systemPrompt);
  assert.equal(section.text(assembly), systemPersona, '宿主重建 provider 后读取同一群聊人格');
  assert.equal(section.text(privateAssembly), privateSystem, '宿主重建 provider 后读取同一私聊人格');
  const stateFile = path.join(stateDir, 'sessions.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, sessions: { ...state.sessions, [ownerKey]: 'fixture-1' } }));
  assert.equal(section.text(assembly), '', '重复映射不注入');
  fs.writeFileSync(stateFile, JSON.stringify(state));

  const configFile = path.join(layered.temp, 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, socialV2: { engine: { mode: 'machine' } } }));
  fs.writeFileSync(stateFile, JSON.stringify({
    ...state, sessionPolicies: { ...state.sessionPolicies, [group]: JSON.stringify(['group', 'qq-chat']) },
  }));
  assert.equal(section.text(assemblyFor('fixture-1', 'qq-chat')), systemPersona);
  assert.equal(section.text(assembly), '', '机器模式仍核对实际预设');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, deny: { groups: [456] } }));
  assert.equal(section.text(assembly), '', '旧会话映射残留时仍检查群准入');
  fs.writeFileSync(configFile, JSON.stringify(config));
  layered.retireSession(group);
  assert.equal(section.text(assembly), '');
  assert.equal(provider.health('fixture-1', group).personaReady, false);
  fs.writeFileSync(configFile, JSON.stringify({ ...config, ownerQQ: 999 }));
  assert.equal(section.text(privateAssembly), '', '更换主人后旧私聊不得再注入');
  fs.writeFileSync(configFile, JSON.stringify(config));
  await layered.resetOwnerSession(ownerKey);
  assert.equal(section.text(privateAssembly), '', '重置后旧私聊会话不得再注入');
  dispose();
} finally {
  await layered.close();
}

console.log('✅ 唤醒、私聊投递与 DSH section 人格注入通过');
