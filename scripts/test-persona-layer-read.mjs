// 人格主卡和场景文件从当前角色包读取。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-persona-layer-'));
const dshHome = path.join(root, 'dsh');
const charDir = path.join(dshHome, 'surfcore', 'characters', 'char-test');
fs.mkdirSync(charDir, { recursive: true });
fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ version: 1, id: 'char-test', name: '测试' }));
fs.writeFileSync(path.join(charDir, 'persona.md'), 'CORE_MARK\n');
fs.mkdirSync(path.join(charDir, 'persona.scenes'), { recursive: true });
fs.writeFileSync(path.join(charDir, 'persona.scenes', 'qq-group.md'), 'SCENE_MARK\n');
fs.writeFileSync(path.join(dshHome, 'surfcore', 'characters', 'current.json'), JSON.stringify({
  version: 1, id: 'char-test', name: '测试', epoch: 1, switchedAt: new Date().toISOString(),
}));
process.env.DSH_HOME = dshHome;

try {
  const mod = await import('../src/character-persona.js');
  assert.equal(fs.readFileSync(mod.activePersonaFile(), 'utf8'), 'CORE_MARK\n');
  assert.equal(mod.readPersonaScene('qq-group'), 'SCENE_MARK\n');
  assert.equal(mod.readPersonaScene('qq-private'), '');
  assert.equal(mod.readPersonaScene('unknown'), '');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('✅ 人格层读取测试通过');
