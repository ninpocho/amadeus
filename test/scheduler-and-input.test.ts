import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTurnTracker } from '../src/agent/turn-tracker.js';
import type { ChatMessage } from '../src/core/contracts.js';
import { acceptMessage } from '../src/input/normalize.js';
import { OwnerInteractions } from '../src/input/owner-interactions.js';
import { decodeMessage } from '../src/platform/onebot.js';
import { GlobalScheduler } from '../src/scheduler/global.js';
import { containsSensitiveText } from '../src/sensitive.js';

describe('decodeMessage & acceptMessage', () => {
  it('decodes string CQ codes and array segments, detecting @self mentions', () => {
    const cqMsg = decodeMessage({
      post_type: 'message',
      message_type: 'group',
      group_id: 20001,
      user_id: 30001,
      self_id: 10002,
      message: '[CQ:at,qq=10002]  你好  [CQ:face,id=1]',
    });
    assert.deepEqual(cqMsg, {
      kind: 'group',
      senderId: '30001',
      selfId: '10002',
      conversationId: 'group:20001',
      mentioned: true,
      text: '你好',
    });

    const segMsg = decodeMessage({
      post_type: 'message',
      message_type: 'group',
      group_id: 20001,
      user_id: 30001,
      self_id: 10002,
      message: [
        {type: 'at', data: {qq: '99999'}},
        {type: 'text', data: {text: '未点名机器人'}},
      ],
    });
    assert.equal(segMsg?.mentioned, false);
  });

  it('filters messages by owner, allowlist, blocklist, and mention rules', () => {
    const policy = {
      owner: '10001',
      ownerAllowed: true,
      blockedUsers: new Set(['40001']),
      groupAllowed: (id: string) => id === '20001',
    };

    assert.equal(acceptMessage({
      kind: 'private', conversationId: 'private:10001', senderId: '10002', selfId: '10002', mentioned: false, text: 'self',
    }, policy), undefined);

    assert.equal(acceptMessage({
      kind: 'private', conversationId: 'private:40001', senderId: '40001', selfId: '10002', mentioned: false, text: 'blocked',
    }, policy), undefined);

    assert.deepEqual(acceptMessage({
      kind: 'private', conversationId: 'private:10001', senderId: '10001', selfId: '10002', mentioned: false, text: '在吗',
    }, policy), {
      conversationId: 'private:10001', audience: 'owner', text: '在吗',
    });

    assert.equal(acceptMessage({
      kind: 'group', conversationId: 'group:20001', senderId: '30001', selfId: '10002', mentioned: false, text: '普通群消息',
    }, policy), undefined);

    assert.deepEqual(acceptMessage({
      kind: 'group', conversationId: 'group:20001', senderId: '30001', selfId: '10002', mentioned: true, text: '',
    }, policy), {
      conversationId: 'group:20001', audience: 'group', text: '（群友 @ 了你）',
    });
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

    scheduler.enqueue({conversationId: 'group:20001', audience: 'group', text: 'g1'});
    scheduler.enqueue({conversationId: 'group:20001', audience: 'group', text: 'g2-dropped'});
    scheduler.enqueue({conversationId: 'group:20001', audience: 'group', text: 'g3'});
    scheduler.enqueue({conversationId: 'group:20001', audience: 'group', text: 'g4'});
    scheduler.enqueue({conversationId: 'private:10001', audience: 'owner', text: 'o1'});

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

  it('detects known secrets and sensitive patterns', () => {
    assert.equal(containsSensitiveText('包含 my-secret-token 的文本', ['my-secret-token']), true);
    assert.equal(containsSensitiveText('普通群聊回复', ['my-secret-token']), false);
  });
});
