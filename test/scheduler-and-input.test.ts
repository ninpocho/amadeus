import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTurnTracker } from '../src/agent/turn-tracker.js';
import type { ChatMessage } from '../src/core/contracts.js';
import { makeConversationRef, parseConversationKey } from '../src/core/conversation.js';
import { acceptMessage } from '../src/input/normalize.js';
import { OwnerInteractions } from '../src/input/owner-interactions.js';
import { decodeMessage } from '../src/platform/onebot.js';
import { GlobalScheduler } from '../src/scheduler/global.js';
import { containsSensitiveText, detectSensitiveCategory, sensitiveRejectionMessage } from '../src/sensitive.js';

describe('ConversationRef helpers', () => {
  it('parses and rejects conversation keys cleanly', () => {
    assert.deepEqual(parseConversationKey('private:10001'), {channel: 'qq', kind: 'private', peerId: '10001'});
    assert.deepEqual(parseConversationKey('group:20001'), {channel: 'qq', kind: 'group', peerId: '20001'});
    assert.equal(parseConversationKey('group:0123'), undefined);
    assert.equal(parseConversationKey('other:10001'), undefined);
  });
});

describe('decodeMessage & acceptMessage', () => {
  it('decodes string CQ codes, rich media segments, links, and @self mentions', () => {
    const cqMsg = decodeMessage({
      post_type: 'message',
      message_type: 'group',
      group_id: 20001,
      user_id: 30001,
      self_id: 10002,
      message: '[CQ:at,qq=10002]  看下这个 https://github.com/phlzy/Amadeus  [CQ:image,file=a.png,url=https://img.example/a.png]',
    });
    assert.deepEqual(cqMsg, {
      conversation: {channel: 'qq', kind: 'group', peerId: '20001'},
      conversationId: 'group:20001',
      senderId: '30001',
      selfId: '10002',
      mentioned: true,
      parts: [
        {type: 'text', text: '看下这个 https://github.com/phlzy/Amadeus'},
        {type: 'link', url: 'https://github.com/phlzy/Amadeus'},
        {type: 'image', source: {file: 'a.png', url: 'https://img.example/a.png'}, name: 'a.png'},
      ],
      text: '看下这个 https://github.com/phlzy/Amadeus',
    });

    const segMsg = decodeMessage({
      post_type: 'message',
      message_type: 'group',
      group_id: 20001,
      user_id: 30001,
      self_id: 10002,
      message: [
        {type: 'at', data: {qq: '99999'}},
        {type: 'record', data: {file: 'voice.amr'}},
        {type: 'file', data: {file: 'doc.pdf', name: 'doc.pdf', size: 1024}},
        {type: 'text', data: {text: '未点名机器人'}},
      ],
    });
    assert.equal(segMsg?.mentioned, false);
    assert.deepEqual(segMsg?.parts.map(p => p.type), ['audio', 'file', 'text']);
  });

  it('filters messages by owner, allowlist, blocklist, mention, and non-text media rules', () => {
    const policy = {
      owner: '10001',
      ownerAllowed: true,
      blockedUsers: new Set(['40001']),
      groupAllowed: (id: string) => id === '20001',
    };
    const ownerConv = makeConversationRef('private', '10001');
    const blockedConv = makeConversationRef('private', '40001');
    const groupConv = makeConversationRef('group', '20001');

    assert.equal(acceptMessage({
      conversation: ownerConv, conversationId: 'private:10001', senderId: '10002', selfId: '10002',
      mentioned: false, parts: [{type: 'text', text: 'self'}], text: 'self',
    }, policy), undefined);

    assert.equal(acceptMessage({
      conversation: blockedConv, conversationId: 'private:40001', senderId: '40001', selfId: '10002',
      mentioned: false, parts: [{type: 'text', text: 'blocked'}], text: 'blocked',
    }, policy), undefined);

    // Owner image-only message should be accepted
    const ownerImage = acceptMessage({
      conversation: ownerConv, conversationId: 'private:10001', senderId: '10001', selfId: '10002',
      mentioned: false, parts: [{type: 'image', source: {file: 'x.png'}}], text: '',
    }, policy);
    assert.equal(ownerImage?.audience, 'owner');
    assert.equal(ownerImage?.parts[0]?.type, 'image');

    assert.equal(acceptMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', selfId: '10002',
      mentioned: false, parts: [{type: 'text', text: '普通群消息'}], text: '普通群消息',
    }, policy), undefined);

    const groupPingOnly = acceptMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', selfId: '10002',
      mentioned: true, parts: [], text: '',
    }, policy);
    assert.deepEqual(groupPingOnly?.parts, [{type: 'text', text: '（群友 @ 了你）'}]);
  });
});

describe('GlobalScheduler', () => {
  it('prioritizes owner messages, enforces FIFO per conversation, and drops oldest when full', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstTurnDone = new Promise<void>(resolve => { releaseFirst = resolve; });

    const scheduler = new GlobalScheduler(2, async (msg: ChatMessage) => {
      order.push(`${msg.conversationId}:${msg.text}`);
      if (order.length === 1) await firstTurnDone;
    });
    scheduler.setAvailable(true);

    const gConv = makeConversationRef('group', '20001');
    const oConv = makeConversationRef('private', '10001');
    const makeGroup = (text: string): ChatMessage => ({
      conversation: gConv, conversationId: 'group:20001', audience: 'group', parts: [{type: 'text', text}], text,
    });
    const makeOwner = (text: string): ChatMessage => ({
      conversation: oConv, conversationId: 'private:10001', audience: 'owner', parts: [{type: 'text', text}], text,
    });

    scheduler.enqueue(makeGroup('g1'));
    scheduler.enqueue(makeGroup('g2-dropped'));
    scheduler.enqueue(makeGroup('g3'));
    scheduler.enqueue(makeGroup('g4'));
    scheduler.enqueue(makeOwner('o1'));

    releaseFirst();
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.deepEqual(order, [
      'group:20001:g1',
      'private:10001:o1',
      'group:20001:g3',
      'group:20001:g4',
    ]);
  });
});

describe('OwnerInteractions', () => {
  it('prompts sequentially, retries invalid replies, and clears pending state', async () => {
    const prompts: string[] = [];
    const answers: string[] = [];
    const controls = new OwnerInteractions(async text => { prompts.push(text); });

    controls.offer({
      id: 'evt-1',
      prompt: '批准操作？',
      async answer(text) {
        if (text !== '通过') return 'invalid';
        answers.push(text);
        return 'answered';
      },
    });
    controls.offer({
      id: 'evt-2',
      prompt: '第二个问题？',
      async answer(text) {
        answers.push(text);
        return 'answered';
      },
    });

    assert.equal(controls.consume('随便说一句'), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(controls.consume('通过'), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(controls.consume('好的'), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(controls.consume('无挂起交互'), false);

    assert.deepEqual(answers, ['通过', '好的']);
    assert.deepEqual(prompts, ['批准操作？', '请回复“通过”或“拒绝”。', '第二个问题？']);
  });
});

describe('createTurnTracker & sensitive check', () => {
  it('tracks matched turn lifecycle and collects assistant text', () => {
    const tracker = createTurnTracker('req-1');
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'turn/start', data: {turn: 7}},
    });
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'user/message', data: {source: {kind: 'user', rpcId: 'req-1'}}},
    });
    assert.equal(tracker.started, true);

    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {
        type: 'assistant/message',
        data: {turn: 7, message: {content: [{type: 'text', text: '第一段'}, {type: 'text', text: '第二段'}]}},
      },
    });
    const ended = tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'turn/end', data: {turn: 7, reason: {kind: 'completed'}}},
    });
    assert.deepEqual(ended, {text: '第一段第二段', reason: 'completed'});
  });

  it('tracks agent/inbox/spliced index shifts and resets partial text on snapshot replay', () => {
    const tracker = createTurnTracker('req-splice');
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'turn/start', data: {turn: 9}},
    });
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          start: 0,
          removedCount: 0,
          inserted: [{source: {kind: 'user', rpcId: 'other'}}, {source: {kind: 'user', rpcId: 'req-splice'}}],
        },
      },
    });
    // Insert 1 item before our queued item (index 1 -> 2)
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          start: 0,
          removedCount: 0,
          inserted: [{source: {kind: 'user', rpcId: 'earlier'}}],
        },
      },
    });
    assert.equal(tracker.started, false);

    // Splice consumes index 2 without outcome -> starts turn 9
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'agent/inbox/spliced', data: {target: 'next-turn', start: 2, removedCount: 1, inserted: []}},
    });
    assert.equal(tracker.started, true);

    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'assistant/message', data: {turn: 9, message: {content: [{type: 'text', text: '重复片段'}]}}},
    });
    // Snapshot replay for the same turn should reset previous text instead of duplicating it
    const ended = tracker.observe({
      type: 'session/snapshot',
      sessionId: 'sess-1',
      records: [
        {type: 'turn/start', data: {turn: 9}},
        {type: 'assistant/message', data: {turn: 9, message: {content: [{type: 'text', text: '重复片段'}]}}},
        {type: 'turn/end', data: {turn: 9, reason: {kind: 'completed'}}},
      ],
    });
    assert.deepEqual(ended, {text: '重复片段', reason: 'completed'});
  });

  it('detects known secrets, tokens, tickets, and targeted host paths without blocking generic technical text', () => {
    const sensitivePaths = ['C:\\Users\\Alice', 'D:\\repo\\Amadeus'];
    assert.equal(detectSensitiveCategory('包含 my-secret-token 的文本', {knownSecrets: ['my-secret-token']}), 'known_secret');
    assert.equal(detectSensitiveCategory('凭据是 ama_' + 'a'.repeat(48)), 'reply_ticket');
    assert.equal(detectSensitiveCategory('密钥 sk-' + 'x'.repeat(24)), 'token_pattern');
    assert.equal(detectSensitiveCategory('目录在 C:\\Users\\Alice\\.dsh\\config.json', {sensitivePaths}), 'local_path');
    assert.equal(detectSensitiveCategory('目录在 C:/Users/Alice/.dsh/config.json', {sensitivePaths}), 'local_path');

    // Generic paths and conversational credential discussions are allowed
    assert.equal(detectSensitiveCategory('Nginx 配置在 /etc/nginx/nginx.conf', {sensitivePaths}), undefined);
    assert.equal(detectSensitiveCategory('Node 装在 C:\\Program Files\\nodejs', {sensitivePaths}), undefined);
    assert.equal(detectSensitiveCategory('示例里 token = abc123，密码是测试值', {sensitivePaths}), undefined);
    assert.equal(detectSensitiveCategory('目录在 C:\\Users\\Alice2\\notes', {sensitivePaths}), undefined);

    assert.equal(containsSensitiveText('包含 my-secret-token 的文本', ['my-secret-token']), true);
    assert.equal(containsSensitiveText('普通群聊回复', ['my-secret-token']), false);
    assert.ok(sensitiveRejectionMessage('local_path').includes('本机环境路径'));
  });
});
