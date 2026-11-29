import assert from 'node:assert/strict';
import { composePersonaPrompt, personaSceneFromKey } from '../src/persona/composition.js';

assert.equal(personaSceneFromKey('group:123'), 'qq-group');
assert.equal(personaSceneFromKey('private:123'), 'qq-private');
assert.equal(personaSceneFromKey(''), '');

const core = '通用人格\n\n## 私聊 〔一代〕\n私聊正文\n\n## 群聊 〔二代〕\n群聊正文';
const identity = '你是小咪，你的主人是雨雨。';
const group = composePersonaPrompt({ core, identity, scene: '群聊补充', sceneId: 'qq-group', mode: 'v2' });
assert.match(group, /你的主人是雨雨/);
assert.match(group, /通用人格[\s\S]+群聊正文[\s\S]+群聊补充/);
assert.doesNotMatch(group, /私聊正文|〔二代〕/);
const privatePrompt = composePersonaPrompt({ core, identity, scene: '私聊补充', sceneId: 'qq-private', mode: 'v1' });
assert.match(privatePrompt, /通用人格[\s\S]+私聊正文[\s\S]+私聊补充/);
assert.doesNotMatch(privatePrompt, /群聊正文|〔一代〕/);

const scene = '场景'.repeat(40);
const bounded = composePersonaPrompt({ core: '核心'.repeat(10), identity, scene, maxChars: 64 });
assert.match(bounded, /核心核心核心核心核心核心核心核心核心核心/);
assert.ok(bounded.length <= 64);
assert.ok(!bounded.includes(scene));
assert.equal(composePersonaPrompt({ core: '只有主卡' }), '只有主卡');
console.log('✅ 人格主卡与场景组装通过');
