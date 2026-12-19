import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTurnTracker } from '../src/agent/turn-tracker.js';
import type { ChatMessage } from '../src/core/contracts.js';
import { makeConversationRef, parseConversationKey } from '../src/core/conversation.js';
import { classifyPlatformMessage } from '../src/input/normalize.js';
import { OwnerInteractions } from '../src/input/owner-interactions.js';
import { decodeMessage } from '../src/platform/onebot.js';
import { coalesceGroupMessages, GlobalScheduler } from '../src/scheduler/global.js';
import { containsSensitiveText, detectSensitiveCategory, sensitiveRejectionMessage } from '../src/sensitive.js';
import { waitUntil } from './wait.js';

describe('ConversationRef helpers', () => {
  it('parses and rejects conversation keys cleanly', () => {
    assert.deepEqual(parseConversationKey('private:10001'), {channel: 'qq', kind: 'private', peerId: '10001'});
    assert.deepEqual(parseConversationKey('group:20001'), {channel: 'qq', kind: 'group', peerId: '20001'});
    assert.equal(parseConversationKey('group:0123'), undefined);
    assert.equal(parseConversationKey('other:10001'), undefined);
  });
});

describe('decodeMessage & classifyPlatformMessage', () => {
  it('decodes string CQ codes, rich media segments, links, mentions, replies, and sender metadata', () => {
    const cqMsg = decodeMessage({
      post_type: 'message',
      message_type: 'group',
      group_id: 20001,
      user_id: 30001,
      self_id: 10002,
      message_id: 7788,
      time: 1733400000,
      sender: {card: '阿明', nickname: '明哥'},
      message: '[CQ:reply,id=6655][CQ:at,qq=10002]  看下这个 https://github.com/phlzy/Amadeus  [CQ:image,file=a.png,url=https://img.example/a.png]',
    });
    assert.deepEqual(cqMsg, {
      conversation: {channel: 'qq', kind: 'group', peerId: '20001'},
      conversationId: 'group:20001',
      senderId: '30001',
      senderName: '阿明',
      selfId: '10002',
      messageId: '7788',
      timestamp: 1733400000_000,
      mentioned: true,
      mentionedIds: ['10002'],
      replyTo: {messageId: '6655'},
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
      sender: {nickname: '路人乙'},
      message: [
        {type: 'reply', data: {id: 9988}},
        {type: 'at', data: {qq: '99999'}},
        {type: 'at', data: {qq: 'all'}},
        {type: 'record', data: {file: 'voice.amr'}},
        {type: 'file', data: {file: 'doc.pdf', name: 'doc.pdf', size: 1024}},
        {type: 'text', data: {text: '未点名机器人'}},
      ],
    });
    assert.equal(segMsg?.senderName, '路人乙');
    assert.equal(segMsg?.mentioned, false);
    assert.equal(segMsg?.atOther, true);
    assert.equal(segMsg?.mentionAll, true);
    assert.equal(segMsg?.replyTo?.messageId, '9988');
    assert.deepEqual(segMsg?.mentionedIds, ['99999']);
    assert.deepEqual(segMsg?.parts.map(p => p.type), ['audio', 'file', 'text']);
  });

  it('filters messages by owner, allowlist, blocklist, mention/self-reply, and non-text media rules', () => {
    const policy = {
      owner: '10001',
      ownerAllowed: true,
      blockedUsers: new Set(['40001']),
      groupAllowed: (id: string) => id === '20001',
    };
    const ownerConv = makeConversationRef('private', '10001');
    const blockedConv = makeConversationRef('private', '40001');
    const groupConv = makeConversationRef('group', '20001');

    assert.equal(classifyPlatformMessage({
      conversation: ownerConv, conversationId: 'private:10001', senderId: '10002', selfId: '10002',
      mentioned: false, parts: [{type: 'text', text: 'self'}], text: 'self',
    }, policy), undefined);

    assert.equal(classifyPlatformMessage({
      conversation: blockedConv, conversationId: 'private:40001', senderId: '40001', selfId: '10002',
      mentioned: false, parts: [{type: 'text', text: 'blocked'}], text: 'blocked',
    }, policy), undefined);

    // Owner image-only message should be accepted without leaking group-only fields
    const ownerImage = classifyPlatformMessage({
      conversation: ownerConv, conversationId: 'private:10001', senderId: '10001', selfId: '10002',
      mentioned: true, atOther: true, parts: [{type: 'image', source: {file: 'x.png'}}], text: '',
    }, policy);
    assert.equal(ownerImage?.kind, 'owner');
    assert.equal(ownerImage?.message.audience, 'owner');
    assert.equal(ownerImage?.message.parts[0]?.type, 'image');
    assert.equal(ownerImage?.message.mentioned, undefined);
    assert.equal(ownerImage?.message.atOther, undefined);

    const normalGroup = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', selfId: '10002',
      mentioned: false, parts: [{type: 'text', text: '普通群消息'}], text: '普通群消息',
    }, policy);
    assert.equal(normalGroup?.kind, 'group');
    assert.equal(normalGroup?.kind === 'group' ? normalGroup.direct : undefined, false);

    // @someone-else or quoting someone else without @self should NOT mark direct
    const otherTarget = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', selfId: '10002',
      mentioned: false, atOther: true,
      replyTo: {messageId: '9000', senderId: '30002', isSelf: false},
      parts: [{type: 'text', text: '你觉得呢'}], text: '你觉得呢',
    }, policy);
    assert.equal(otherTarget?.kind, 'group');
    assert.equal(otherTarget?.kind === 'group' ? otherTarget.direct : undefined, false);

    // Quoting bot's own message without @ should wake as direct and carry reply metadata
    const quotedBotResult = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', senderName: '阿明', selfId: '10002',
      mentioned: false,
      mentionedIds: ['10002', '99999'], mentionAll: true,
      replyTo: {messageId: '9001', senderId: '10002', excerpt: '我之前说过', isSelf: true},
      parts: [], text: '',
    }, policy);
    assert.equal(quotedBotResult?.kind, 'group');
    assert.equal(quotedBotResult?.kind === 'group' ? quotedBotResult.direct : undefined, true);
    const quotedBot = quotedBotResult?.message;
    assert.equal(quotedBot?.senderName, '阿明');
    assert.equal(quotedBot?.replyTo?.isSelf, true);
    assert.deepEqual(quotedBot?.mentionedIds, ['10002', '99999']);
    assert.equal(quotedBot?.mentionAll, true);
    assert.equal(quotedBot?.replyTo?.messageId, '9001');
    assert.deepEqual(quotedBot?.parts, [{type: 'text', text: '（群友回复了你）'}]);
    assert.equal(quotedBot?.text, '（群友回复了你）');

    // Image-only @mention keeps image parts and does not inject fallback text into message.text
    const imageMention = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', selfId: '10002',
      mentioned: true, parts: [{type: 'image', source: {file: 'cat.png'}}], text: '',
    }, policy);
    assert.equal(imageMention?.kind, 'group');
    assert.equal(imageMention?.kind === 'group' ? imageMention.direct : undefined, true);
    assert.deepEqual(imageMention?.message.parts, [{type: 'image', source: {file: 'cat.png'}}]);
    assert.equal(imageMention?.message.text, '');

    // Quoting a blocked user while @bot strips blocked user's senderName and excerpt
    const quotedBlocked = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', senderName: '阿明', selfId: '10002',
      mentioned: true,
      replyTo: {messageId: '8888', senderId: '40001', senderName: '黑名单人员', excerpt: '不该透出的原话', isSelf: false},
      parts: [{type: 'text', text: '看看这个'}], text: '看看这个',
    }, policy)?.message;
    assert.equal(quotedBlocked?.replyTo?.messageId, '8888');
    assert.equal(quotedBlocked?.replyTo?.senderName, undefined);
    assert.equal(quotedBlocked?.replyTo?.excerpt, undefined);
    assert.equal(quotedBlocked?.replyTo?.isSelf, false);

    const groupPingOnly = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '30001', selfId: '10002',
      mentioned: true, parts: [], text: '',
    }, policy)?.message;
    assert.deepEqual(groupPingOnly?.parts, [{type: 'text', text: '（群友 @ 了你）'}]);
    assert.equal(groupPingOnly?.text, '（群友 @ 了你）');

    const ownerMsgDefault = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '10001', senderName: '😅', selfId: '10002',
      mentioned: true, parts: [{type: 'text', text: '你好'}], text: '你好',
    }, policy);
    assert.equal(ownerMsgDefault?.kind === 'group' ? ownerMsgDefault.message.senderIsOwner : undefined, undefined);

    const ownerMsgMarked = classifyPlatformMessage({
      conversation: groupConv, conversationId: 'group:20001', senderId: '10001', senderName: '😅', selfId: '10002',
      mentioned: true, parts: [{type: 'text', text: '你好'}], text: '你好',
    }, policy, {markOwnerInGroup: true});
    assert.equal(ownerMsgMarked?.kind === 'group' ? ownerMsgMarked.message.senderIsOwner : undefined, true);
  });
});

describe('GlobalScheduler', () => {
  it('prioritizes owner messages, enforces FIFO per conversation, and drops oldest when full', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstTurnDone = new Promise<void>(resolve => { releaseFirst = resolve; });

    const scheduler = new GlobalScheduler(
      2,
      async (msg: ChatMessage) => {
        order.push(`${msg.conversationId}:${msg.text}`);
        if (order.length === 1) await firstTurnDone;
      },
      {coalesceGroup: false},
    );
    scheduler.setAvailable(true);

    const makeGroup = (text: string): ChatMessage => ({
      conversationId: 'group:20001', audience: 'group', parts: [{type: 'text', text}], text,
    });
    const makeOwner = (text: string): ChatMessage => ({
      conversationId: 'private:10001', audience: 'owner', parts: [{type: 'text', text}], text,
    });

    scheduler.enqueue(makeGroup('g1'));
    scheduler.enqueue(makeGroup('g2-dropped'));
    scheduler.enqueue(makeGroup('g3'));
    scheduler.enqueue(makeGroup('g4'));
    scheduler.enqueue(makeOwner('o1'));

    releaseFirst();
    await waitUntil(() => order.length === 4);

    assert.deepEqual(order, [
      'group:20001:g1',
      'private:10001:o1',
      'group:20001:g3',
      'group:20001:g4',
    ]);
  });

  it('expires stale group messages by TTL while preserving owner messages and coalescing same-group bursts', async () => {
    let clock = 1_000_000;
    const executed: ChatMessage[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const scheduler = new GlobalScheduler(
      10,
      async msg => {
        executed.push(msg);
        if (executed.length === 1) await firstGate;
      },
      {groupTtlMs: 180_000, coalesceGroup: true, now: () => clock},
    );
    scheduler.setAvailable(true);

    // Start one active owner turn to block the single worker
    scheduler.enqueue({
      conversationId: 'private:10001', audience: 'owner',
      parts: [{type: 'text', text: 'first-owner'}], text: 'first-owner',
    });

    // Old group message at t=1_000_000 (will expire when clock advances +200s)
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      senderName: '路人', parts: [{type: 'text', text: 'stale-msg'}], text: 'stale-msg',
    });

    // Owner message at t=1_000_000 must NOT expire even after +200s
    scheduler.enqueue({
      conversationId: 'private:10001', audience: 'owner',
      parts: [{type: 'text', text: 'second-owner'}], text: 'second-owner',
    });

    clock += 190_000; // Now stale-msg is 190s old (> 180s TTL)
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      senderName: '阿明', mentionedIds: ['10002'],
      replyTo: {messageId: '9001', senderId: '10002', excerpt: '我刚才的回复', isSelf: true},
      parts: [{type: 'text', text: 'fresh-1'}], text: 'fresh-1',
    });
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      senderName: '小红', mentionedIds: ['30001'], mentionAll: true,
      replyTo: {messageId: '9002'},
      parts: [{type: 'image', source: {file: 'pic.png'}, name: 'pic.png'}], text: '',
    });

    releaseFirst();
    await waitUntil(() => executed.length === 3);

    assert.equal(executed[1]?.text, 'second-owner');
    const mergedGroup = executed[2]!;
    assert.equal(mergedGroup.conversationId, 'group:20001');
    assert.equal(mergedGroup.text.includes('stale-msg'), false);
    assert.ok(mergedGroup.text.includes('[阿明（回复 我: "我刚才的回复"）] fresh-1'));
    assert.ok(mergedGroup.text.includes('[小红]'));
    assert.deepEqual(mergedGroup.mentionedIds, ['10002', '30001']);
    assert.equal(mergedGroup.mentionAll, true);
    assert.equal(mergedGroup.replyTo?.messageId, '9002');
    assert.equal(mergedGroup.parts.some(p => p.type === 'image'), true);

    // Single @mention message without senderName still preserves @我 marker in header
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      mentioned: true, parts: [{type: 'text', text: '全新升级了'}], text: '全新升级了',
    });
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      senderName: '😅', senderIsOwner: true, mentioned: true,
      parts: [{type: 'text', text: '全新升级了'}], text: '全新升级了',
    });
    await waitUntil(() => executed.length === 5);
    assert.equal(executed[3]?.text, '[群友 @我] 全新升级了');
    assert.equal(executed[4]?.text, '[😅 (主人) @我] 全新升级了');
  });

  it('preserves and deduplicates earlier memoryContext and memberRoster when coalescing group messages', () => {
    const merged = coalesceGroupMessages([
      {
        conversationId: 'group:20001',
        audience: 'group',
        senderName: '阿明',
        groupMeta: {
          memoryContext: '- 阿明喜欢 TypeScript\n- 群里最近在聊显卡',
          memberRoster: '- 阿明：前端开发',
        },
        parts: [{type: 'text', text: '第一条'}],
        text: '第一条',
      },
      {
        conversationId: 'group:20001',
        audience: 'group',
        senderName: '小红',
        groupMeta: {
          memoryContext: '- 群里最近在聊显卡\n- 小红刚买了新键盘',
        },
        parts: [{type: 'text', text: '第二条'}],
        text: '第二条',
      },
      {
        conversationId: 'group:20001',
        audience: 'group',
        senderName: '阿明',
        parts: [{type: 'text', text: '补充一句'}],
        text: '补充一句',
      },
    ]);

    assert.equal(
      merged.groupMeta?.memoryContext,
      '- 阿明喜欢 TypeScript\n- 群里最近在聊显卡\n- 小红刚买了新键盘',
    );
    assert.equal(merged.groupMeta?.memberRoster, '- 阿明：前端开发');
  });

  it('prunes expired shorter-TTL soft wakes sitting behind a still-valid direct message and preserves all charge IDs', async () => {
    let clock = 1_000_000;
    const executed: ChatMessage[] = [];
    const expired: ChatMessage[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const scheduler = new GlobalScheduler(
      10,
      async msg => {
        executed.push(msg);
        if (executed.length === 1) await firstGate;
      },
      {
        groupTtlMs: 180_000,
        coalesceGroup: true,
        now: () => clock,
        onGroupExpired: msg => { expired.push(msg); },
      },
    );
    scheduler.setAvailable(true);

    scheduler.enqueue({
      conversationId: 'private:10001', audience: 'owner',
      parts: [{type: 'text', text: 'owner-block'}], text: 'owner-block',
    });

    // Direct message (180s TTL) at head, followed by soft message (55s TTL)
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      groupMeta: {ttlMs: 180_000, promptRoute: 'direct'}, parts: [{type: 'text', text: 'direct-180s'}], text: 'direct-180s',
    });
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      groupMeta: {ttlMs: 55_000, promptRoute: 'interest', softWakeChargeIds: ['chg-expired']},
      parts: [{type: 'text', text: 'soft-55s'}], text: 'soft-55s',
    });
    // Fresh soft message enqueued at +60s will still be valid at +70s
    clock += 60_000;
    scheduler.enqueue({
      conversationId: 'group:20001', audience: 'group',
      groupMeta: {ttlMs: 55_000, promptRoute: 'interest', softWakeChargeIds: ['chg-fresh']},
      parts: [{type: 'text', text: 'soft-fresh'}], text: 'soft-fresh',
    });

    clock += 10_000; // Now t = 1_070_000: direct-180s age 70s (valid), soft-55s age 70s (expired!), soft-fresh age 10s (valid)
    releaseFirst();
    await waitUntil(() => executed.length === 2);

    assert.deepEqual(expired.map(m => m.text), ['soft-55s']);
    assert.deepEqual(expired[0]?.groupMeta?.softWakeChargeIds, ['chg-expired']);
    assert.ok(executed[1]?.text.includes('direct-180s'));
    assert.ok(executed[1]?.text.includes('soft-fresh'));
    assert.equal(executed[1]?.text.includes('soft-55s'), false);
    assert.deepEqual(executed[1]?.groupMeta?.softWakeChargeIds, ['chg-fresh']);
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
    await waitUntil(() => prompts.length === 2);
    assert.equal(controls.consume('通过'), true);
    await waitUntil(() => prompts.length === 3);
    assert.equal(controls.consume('好的'), true);
    await waitUntil(() => answers.length === 2);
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

  it('deduplicates overlapping assistant/message events by seq across snapshot and live frames', () => {
    const tracker = createTurnTracker('req-seq');
    tracker.observe({
      type: 'session/snapshot',
      sessionId: 'sess-1',
      records: [
        {type: 'turn/start', seq: 1, data: {turn: 3}},
        {type: 'user/message', seq: 2, data: {turn: 3, source: {kind: 'user', rpcId: 'req-seq'}}},
        {type: 'assistant/message', seq: 3, data: {turn: 3, message: {content: [{type: 'text', text: '第一段'}]}}},
      ],
    });
    // Live frame replays seq: 3 (overlap with snapshot) -> must be ignored
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'assistant/message', seq: 3, data: {turn: 3, message: {content: [{type: 'text', text: '第一段'}]}}},
    });
    // New live frame seq: 4 -> appended once
    tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'assistant/message', seq: 4, data: {turn: 3, message: {content: [{type: 'text', text: '第二段'}]}}},
    });
    const ended = tracker.observe({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'turn/end', seq: 5, data: {turn: 3, reason: {kind: 'completed'}}},
    });
    assert.deepEqual(ended, {text: '第一段第二段', reason: 'completed'});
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
