/**
 * 自我识别 / 来源判断的回归（2026-10-23 用户提的 5 件事里的 1/3/4）。
 *
 * 为什么单独钉：
 *   · 实测①：群里转发她在**别的群**的聊天记录，她说成「这是 wo 在别处说过的话」；
 *   · 实测②：她只知道自己叫「小咪」，完全不知道 QQ 上自己的昵称/号码 → 自己的
 *     资料卡截图递过来只会当陌生人；
 *   · 这两类错误**都不会报错**，只会在聊天里丢人，所以必须有用例。
 *
 * 纯函数测试，不连任何平台。
 * 运行：node scripts/test-self-identity.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildProvenanceBlock,
  buildSelfIdentityBlock,
  maskQqUin,
  normalizeSelfCard,
  readQqSelfIdentity,
  selfCardConfigured,
  selfIdentityPath,
} from '../src/self-identity.js';

const pass = (name) => console.log('PASS', name);
let failures = 0;
function test(name, run) {
  try { run(); pass(name); }
  catch (error) { failures++; console.error('FAIL', name, error.message); }
}

const CARD = {
  qqNickname: '卡哇伊的小肥鱼',
  qqUin: 3287064288,
  personaName: '小咪',
};

// ── 打码 / 收敛 ─────────────────────────────────────────────────────────────
test('QQ 号打码：只拿到 328****288', () => {
  assert.equal(maskQqUin('3287064288'), '328****288');
  assert.equal(maskQqUin('123456'), '1****6');
  assert.equal(maskQqUin('abc'), '');
  assert.equal(maskQqUin(''), '');
});

test('数字类型的 QQ 号也能收进卡里；非法值留空', () => {
  const card = normalizeSelfCard(CARD);
  assert.equal(card.qqUin, '3287064288');
  assert.equal(card.qqUinMasked, '328****288');
  assert.equal(normalizeSelfCard({ qqUin: '12' }).qqUin, '', '太短的不是 QQ 号');
  assert.equal(normalizeSelfCard({ qqNickname: 'a\nb' }).qqNickname, 'a b', '换行压成空格');
  assert.equal(normalizeSelfCard({ qqNickname: 'x'.repeat(80) }).qqNickname.length, 40);
});

test('空卡不注入，避免刷一段空话', () => {
  assert.equal(buildSelfIdentityBlock({}), '');
  assert.equal(buildSelfIdentityBlock(null), '');
  assert.equal(selfCardConfigured({}), false);
  assert.equal(selfCardConfigured({ qqNickname: '只有昵称' }), true);
});

// ── 自我卡：认自己的资料卡 ───────────────────────────────────────────────────
test('自我卡：QQ 锚点 + @ 规则', () => {
  const block = buildSelfIdentityBlock(CARD);
  assert.match(block, /【你是谁 · QQ】/);
  assert.match(block, /QQ 3287064288/);
  assert.match(block, /昵称「卡哇伊的小肥鱼」/);
  assert.match(block, /@卡哇伊的小肥鱼/);
  assert.match(block, /人格名「小咪」/);
  assert.match(block, /看图先认自己/);
});

// ── 来源判断（这次真正修的问题）──────────────────────────────────────────────
test('来源块：合并转发 = QQ 聊天记录，不是别处的内容', () => {
  const block = buildProvenanceBlock();
  assert.match(block, /【来源判断】/);
  assert.match(block, /合并转发/);
  assert.match(block, /不是你在别处发布的动态\/评论/);
  assert.match(block, /说成「我在别处说过的话」/);
  assert.match(block, /截图/, 'QQ 里发来的截图也要归到 QQ');
});

test('自我卡带上来源规则', () => {
  const block = buildSelfIdentityBlock(CARD);
  assert.match(block, /合并转发 \/ 聊天记录 = QQ 聊天内容/);
});

// 2026-10-23 用户定：只准自己互认，不许泄露主人和别人的信息。
test('写明「身份信息只用于自己，不许外传主人/别人」', () => {
  const block = buildSelfIdentityBlock(CARD);
  assert.match(block, /【只用于自己】/);
  assert.match(block, /不要说出主人或任何别人的 QQ 号/);
  assert.match(buildProvenanceBlock(), /【只用于自己】/, '每轮注入的来源块也要带外传禁令');
});

// ── 持久化：桥接写、其他进程读 ───────────────────────────────────────────────
test('self-identity.json 读写：缺文件/坏文件都当「没配」，不抛错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-identity-'));
  try {
    assert.deepEqual(readQqSelfIdentity(dir), { nickname: '', userId: '', updatedAt: '' }, '缺文件');
    fs.writeFileSync(selfIdentityPath(dir), JSON.stringify({ nickname: '卡哇伊的小肥鱼', userId: '3287064288', updatedAt: '2026-10-23T00:00:00.000Z' }));
    const read = readQqSelfIdentity(dir);
    assert.equal(read.nickname, '卡哇伊的小肥鱼');
    assert.equal(read.userId, '3287064288');
    fs.writeFileSync(selfIdentityPath(dir), '{坏 json');
    assert.equal(readQqSelfIdentity(dir).nickname, '', '坏文件不能炸唤醒');
    fs.writeFileSync(selfIdentityPath(dir), JSON.stringify({ nickname: 'x', userId: 'abc' }));
    assert.equal(readQqSelfIdentity(dir).userId, '', '非法 QQ 号要丢弃');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (failures) process.exitCode = 1;
console.log(failures ? `\n${failures} 项失败` : '\nself-identity tests OK');
