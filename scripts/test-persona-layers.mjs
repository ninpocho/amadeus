import assert from 'node:assert/strict';
import { composePersonaPrompt, personaSceneFromKey } from '../src/persona/composition.js';

assert.equal(personaSceneFromKey('group:123'), 'qq-group');
assert.equal(personaSceneFromKey('private:123'), 'qq-private');
assert.equal(personaSceneFromKey(''), '');

const core = '## 性格\n通用人格\n\n## 长期设定\n共同正文';
const identity = '你是小咪，你的主人是雨雨。';
const group = composePersonaPrompt({ core, identity, scene: '群聊补充', sceneId: 'qq-group' });
assert.match(group, /你的主人是雨雨/);
assert.match(group, /通用人格[\s\S]+共同正文[\s\S]+群聊补充/);
const privatePrompt = composePersonaPrompt({ core, identity, scene: '私聊补充', sceneId: 'qq-private' });
assert.match(privatePrompt, /通用人格[\s\S]+共同正文[\s\S]+私聊补充/);

const scene = '场景'.repeat(40);
const bounded = composePersonaPrompt({ core: '核心'.repeat(10), identity, scene, maxChars: 64 });
assert.match(bounded, /核心核心核心核心核心核心核心核心核心核心/);
assert.ok(bounded.length <= 64);
assert.ok(!bounded.includes(scene));
assert.equal(composePersonaPrompt({ core: '只有主卡' }), '只有主卡');
console.log('✅ 人格主卡与场景组装通过');
