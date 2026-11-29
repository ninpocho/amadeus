// 记忆卡接线回归：检查桥接收发后的落盘结果，以及提示词、插件和控制台的接线。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const bridge = read('src/bridge.js');
const index = read('plugins/surfcore/lib/index.js');
const client = read('plugins/surfcore/lib/client.js');
const paths = read('plugins/surfcore/lib/paths.js');
const store = read('plugins/surfcore/lib/store.js');
const memoryCore = read('src/memory-card.js');
const memoryPlugin = read('plugins/surfcore/lib/memory-card.js');

// 1) 桥接提示词注入和容量告警端点。
assert.match(bridge, /const memoryCardText = memoryCardPromptBlock\(/, 'v2 唤醒提示没有注入记忆卡');
assert.match(bridge, /\/api\/memory-card\/notify/, '桥接缺少记忆卡容量告警端点');
assert.match(bridge, /memoryCard: memoryMode\(\) === 'vector' \? '' : memoryCardPromptBlock\(key\)/, 'qq_get_prompt 没有按模式返回记忆卡');

// 2) 记忆卡由插件维护。

// 3) 插件：定时维护 + 控制台 API + 生命周期清理。
assert.match(index, /startMemoryCardTimer\(\{ log: pluginLog, callBridge \}\)/, '插件没有启动记忆卡定时维护');
assert.match(index, /\/memory-card/, '插件缺少记忆卡 API 路由');
assert.match(index, /handleMemoryCard/, '插件缺少记忆卡处理器');
assert.match(index, /memoryCard: memoryCardStatusNow\(\)/, '概览没有记忆卡状态');
assert.match(index, /memoryCardTimer\?\.stop/, '插件销毁时没有停记忆卡定时器');

// 4) 控制台：容量条 / 弹窗 / 规则面板。
assert.match(client, /function MemoryCardPanel/, '控制台缺少记忆卡面板');
assert.match(client, /qbw-modal-backdrop/, '控制台缺少容量弹窗');
assert.match(client, /记忆卡快满了/, '弹窗文案缺失');
assert.match(client, /压缩到 80%/, '控制台缺少压缩按钮');

// 4b) 主人私聊读白名单群：核心过滤、运行时白名单、设置页开关必须同源。
assert.match(memoryCore, /privateReadsGroups/, '核心模块缺少主人私聊读群记忆开关');
assert.match(memoryCore, /群里的近况/, '核心模块缺少群近况小节');
assert.match(memoryCore, /ownerPrivateKey/, '核心模块缺少主人私聊身份边界');
assert.match(memoryCore, /privateDeniedGroups/, '核心模块缺少黑名单群排除');
assert.match(memoryPlugin, /memoryCardRuntimeSharing/, '插件缺少 QQ 白名单运行时注入');
assert.match(memoryPlugin, /ownerPrivateKey/, '插件缺少主人私聊 key');
assert.match(memoryPlugin, /privateAllowedGroups/, '插件缺少白名单群注入');
assert.match(client, /主人私聊可读群记忆/, '设置页缺少主人私聊读群记忆开关');
assert.match(client, /privateGroupLimit/, '设置页缺少群记忆条数上限');
assert.match(client, /privateGroupChars/, '设置页缺少群记忆字数上限');
assert.match(client, /privateGroupIds/, '设置页缺少可读群号过滤');

// 5) 路径与默认配置：QQ 注入块是文件契约，默认值与核心模块同源。
assert.match(paths, /MEMORY_CARD_PROMPT_QQ/, 'paths.js 缺少 QQ 注入块路径');
assert.match(paths, /MEMORY_CARD_FULL_JSONL/, 'paths.js 缺少全量卡 JSONL 路径');
assert.match(paths, /MEMORY_CARD_FULL_STATS/, 'paths.js 缺少全量卡 stats 路径');
assert.match(store, /DEFAULT_MEMORY_CARD_CONFIG/, '合体层默认配置没有引用记忆卡默认值');

// 5b) 全量卡只存档：桥接/调度器**不能**读它，否则「平时只加载衰减卡」就失效了。
assert.equal(bridge.includes('MEMORY_CARD_FULL'), false, '桥接不应读取全量卡');
assert.match(index, /\/memory-card\/full/, '插件缺少全量卡只读路由');
assert.match(index, /fullMemoryCardSnapshot/, '插件缺少全量卡快照');
assert.match(client, /function FullMemoryCardPanel/, '控制台缺少全量记忆卡面板');
assert.match(client, /当前提示词加载：/, '控制台没有明确标出当前加载的是哪张卡');
assert.match(client, /全量记忆卡（只存档）/, '控制台没有全量卡标识');
assert.match(client, /衰减卡字数上限/, '控制台没有衰减卡字数上限输入（用户可改）');
assert.match(client, /全量卡上限（GB）/, '控制台没有全量卡 GB 上限输入');
assert.match(client, /设为初次相遇/, '控制台没有“设为初次相遇”入口');
assert.match(client, /合并为一个事件/, '控制台没有“合并为一个事件”入口');
assert.match(client, /合并后置顶/, '控制台没有合并后置顶选项');
assert.match(index, /merge-memories/, '插件动作白名单没有 merge-memories');
assert.match(client, /初次相遇：/, '控制台没有显示当前初次相遇');
assert.match(index, /set-first-meet/, '插件动作白名单没有 set-first-meet');
assert.match(client, /最初/, '控制台没有「最初」说明/标记');

// 6) 桥接夹具：通过收发入口检查临时 inbox 和提示词。
const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
const harness = await bridgeHarness({
  config: { ownerQQ: 123, allow: { private: ['123'], groups: ['456'] }, deny: { users: ['777'] } },
});
try {
  const memoryDir = path.join(harness.temp, 'dsh', 'surfcore', 'memory');
  const inboxFile = path.join(memoryDir, 'memory-inbox.jsonl');
  const readInbox = () => fs.readFileSync(inboxFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(path.join(memoryDir, 'memory-card-prompt-qq.md'), '【测试记忆卡】主人第一次对角色说话，要永远记得。');
  assert.match(harness.memoryCardPromptBlock(), /测试记忆卡/, '桥接没有读到记忆卡注入块');
  const key = 'private:123';
  assert.match(harness.personaToolHint(key), /测试记忆卡/, '主人私聊工具提示没有拼上记忆卡');

  const textEvent = (userId, messageId, text) => ({
    user_id: userId,
    self_id: '999',
    message_id: messageId,
    sender: { nickname: '测试发送者' },
    message: [{ type: 'text', data: { text } }],
  });
  await harness.handleIncoming('private', '123', textEvent('123', 1, '今天想你了'), harness.cfg);
  const incoming = readInbox();
  assert.equal(incoming.length, 1, '主人私聊应写入一条记录');
  assert.partialDeepStrictEqual(incoming[0], {
    platform: 'qq', kind: 'private', conversationKey: key, senderId: '123',
    isOwner: true, isSelf: false, private: true, text: '今天想你了',
  });

  await harness.handleIncoming('private', '888', textEvent('888', 2, '这是一条未授权的私聊消息'), harness.cfg);
  assert.deepEqual(readInbox(), incoming, '未授权私聊不得写入记忆');
  await harness.handleIncoming('group', '456', {
    ...textEvent('777', 3, '主人，今天有一件值得记下的事'), group_id: '456',
  }, harness.cfg);
  assert.deepEqual(readInbox(), incoming, '被拉黑的群成员不得写入记忆');

  const reply = '测试她的回复 api_key=fixture-long-private-key';
  const sent = await harness.sendToQQ(key, reply, { remember: true });
  assert.equal(sent.ok, true);
  assert.equal(harness.calls.sent.at(-1).text, reply);
  const recent = harness.getSocialV2State(key).recentMessages.at(-1);
  assert.doesNotMatch(recent.text, /fixture-long-private-key/);
  const inbox = readInbox();
  assert.equal(inbox.length, 2, '回复应追加一条记录');
  assert.deepEqual(inbox[0], incoming[0]);
  assert.partialDeepStrictEqual(inbox[1], { platform: 'qq', kind: 'private', conversationKey: key, isSelf: true });
  assert.match(inbox[1].text, /测试她的回复/);
  assert.doesNotMatch(inbox[1].text, /fixture-long-private-key/);

  await harness.resetOwnerSession(key);
  const text = () => harness.calls.prompts.at(-1).content[0].text;
  const submit = harness.api.sessions.prompt;
  harness.api.sessions.prompt = async () => { throw new Error('offline'); };
  await assert.rejects(harness.deliverPrompt(key, '重试前', { ownerMessage: true }), /offline/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(harness.temp, 'state', 'sessions.json'))).freshOwner, key);
  harness.api.sessions.prompt = submit;
  await harness.deliverPrompt(key, '第一条', { ownerMessage: true });
  assert.doesNotMatch(text(), /测试记忆卡/);
  await harness.deliverPrompt(key, '第二条', { ownerMessage: true });
  assert.match(text(), /测试记忆卡/);
} finally {
  await harness.close();
}

console.log('memory-card wiring: OK');
