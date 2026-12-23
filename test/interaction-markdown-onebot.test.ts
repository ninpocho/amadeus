import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DshEventStream, type DshEvent } from '../src/agent/event-stream.js';
import { ownerRequest } from '../src/agent/interaction.js';
import type { PlatformMessage } from '../src/core/contracts.js';
import { OperationError } from '../src/failure.js';
import { mdToPlain, splitForQQ } from '../src/output/markdown.js';
import { OneBotPlatform } from '../src/platform/onebot.js';
import { waitUntil } from './wait.js';

describe('ownerRequest interaction adapter', () => {
  it('maps approval replies and question answers accurately', async () => {
    const responses: unknown[] = [];
    const approval = ownerRequest(
      {type: 'approval/requested', sessionId: 's1', clientId: 'c1', eventId: 'e1', toolName: 'bash', reason: 'run script'},
      async value => { responses.push(value); },
    );
    assert.equal(await approval.answer('等一下'), 'invalid');
    assert.equal(await approval.answer('  通过 \n'), 'answered');
    assert.equal(await approval.answer('  reject  '), 'answered');
    assert.deepEqual(responses, ['allowed-once', 'rejected']);

    const questionResponses: unknown[] = [];
    const question = ownerRequest(
      {
        type: 'question/requested',
        sessionId: 's1',
        clientId: 'c1',
        eventId: 'e2',
        questions: [
          {id: 'q1', question: '选择方式', options: [{label: 'Plan A'}, {label: 'Plan B'}], multiSelect: true},
          {id: 'q2', question: '备注'},
        ],
      },
      async value => { questionResponses.push(value); },
    );
    assert.equal(await question.answer('plan a'), 'answered');
    assert.deepEqual(questionResponses, [{
      answers: [
        {id: 'q1', selected: ['Plan A'], custom: '【回答者：主人】'},
        {id: 'q2', selected: [], custom: 'plan a\n【回答者：主人】'},
      ],
    }]);
  });
});

describe('mdToPlain & splitForQQ', () => {
  it('converts markdown structures into clean plain text', () => {
    const input = [
      '# 标题',
      '- **粗体** 和 `代码`',
      '1. [GitHub](https://github.com)',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const x = *not-italic*;',
      '```',
    ].join('\n');

    const plain = mdToPlain(input);
    assert.equal(plain, [
      '标题',
      '• 粗体 和 代码',
      '1. GitHub (https://github.com)',
      '',
      'A | B',
      '1 | 2',
      '',
      'const x = *not-italic*;',
    ].join('\n'));
  });

  it('splits long text along newline boundaries and avoids cutting surrogate pairs', () => {
    assert.deepEqual(splitForQQ('第一行\n第二行\n第三行', 5), ['第一行\n', '第二行\n', '第三行']);
    const emojiPair = '😀😀😀';
    const chunks = splitForQQ(emojiPair, 3);
    assert.equal(chunks.join(''), emojiPair);
    assert.equal(chunks[0]?.length, 2);
  });
});

describe('OneBotPlatform.send & bot account verification', () => {
  const gateway = {
    bot: '10002',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: 'snow-tok',
    wsToken: '',
  };

  it('escapes CQ tags, verifies botQQ, and distinguishes sent/failed/unknown receipts', async () => {
    let sentBody: Record<string, unknown> | undefined;
    let loginId = '10002';
    let sendResponse = new Response(JSON.stringify({status: 'ok', retcode: 0}), {status: 200});

    const platform = new OneBotPlatform(gateway, async (input, init) => {
      const url = String(input);
      if (url.endsWith('/get_login_info')) {
        return new Response(JSON.stringify({status: 'ok', retcode: 0, data: {user_id: Number(loginId)}}), {status: 200});
      }
      if (url.endsWith('/send_group_msg')) {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sendResponse;
      }
      return new Response(null, {status: 404});
    });

    const ok = await platform.send('group:20001', '小心 [CQ:at,qq=all]');
    assert.deepEqual(ok, {status: 'sent'});
    assert.deepEqual(sentBody, {
      group_id: 20001,
      message: [{type: 'text', data: {text: '小心 [CQ：at,qq=all]'}}],
    });

    sendResponse = new Response(JSON.stringify({status: 'failed', retcode: 100}), {status: 200});
    const rejected = await platform.send('group:20001', 'hi');
    assert.equal(rejected.status, 'failed');

    sendResponse = new Response('bad gateway', {status: 502});
    const unknown = await platform.send('group:20001', 'hi');
    assert.equal(unknown.status, 'unknown');

    loginId = '99999';
    const mismatch = await platform.send('group:20001', 'hi');
    assert.equal(mismatch.status, 'failed');
    if (mismatch.status === 'failed') {
      assert.ok(mismatch.error instanceof OperationError && mismatch.error.reason === 'permission_denied');
    }
  });
});

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: Array<{type: string; streamId: string; endpoint: string; payload: {args: Record<string, unknown>}}> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as FakeWebSocket['sent'][number]);
  }
  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }
  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  emitMessage(payload: unknown): void {
    this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(payload)}));
  }
}

describe('DshEventStream WebSocket lifecycle', () => {
  it('retries handshake timeouts, subscribes sessions, translates waterfall, and emits session/missing', async () => {
    const sockets: FakeWebSocket[] = [];
    let invalidated = 0;
    const stream = new DshEventStream(
      'http://127.0.0.1:8080',
      {
        async authenticate() { return 'dsh=cookie'; },
        invalidate() { invalidated++; },
      },
      {
        handshakeTimeoutMs: 25,
        reconnectDelayMs: 10,
        createSocket() {
          const ws = new FakeWebSocket();
          sockets.push(ws);
          if (sockets.length === 2) {
            queueMicrotask(() => ws.emitOpen());
          }
          return ws as unknown as WebSocket;
        },
      },
    );

    stream.follow('sess-1');
    const events: DshEvent[] = [];
    const connections: boolean[] = [];
    const controller = new AbortController();

    const listenPromise = stream.listen(
      event => { events.push(event); },
      connected => { connections.push(connected); },
      controller.signal,
    );

    try {
      // Wait for first socket handshake timeout + second socket open
      await waitUntil(() => sockets.length === 2 && sockets[1]!.sent.some(m => m.endpoint === '$events'));
      assert.ok(invalidated >= 1);
      assert.deepEqual(connections, [false, true]);

      const ws = sockets[1]!;
      const followOpen = ws.sent.find(m => m.endpoint === 'session/follow');
      const globalOpen = ws.sent.find(m => m.endpoint === '$events');
      assert.ok(followOpen);
      assert.ok(globalOpen);

      ws.emitMessage({type: 'item', streamId: globalOpen.streamId, value: {type: 'ready', clientId: 'cid-1'}});
      ws.emitMessage({
        type: 'item',
        streamId: globalOpen.streamId,
        value: {
          type: 'waterfall',
          event: 'approval/request',
          eventId: 'evt-1',
          agentId: 'sess-1',
          request: {toolName: 'bash'},
        },
      });
      ws.emitMessage({
        type: 'item',
        streamId: followOpen.streamId,
        value: {type: 'event', event: {type: 'turn/start', seq: 1, data: {turn: 1}}},
      });
      ws.emitMessage({
        type: 'error',
        streamId: followOpen.streamId,
        error: {code: 'session/not-found'},
      });

      await waitUntil(() => events.length >= 3);
      assert.deepEqual(events.map(e => e.type), ['approval/requested', 'session/event', 'session/missing']);

      // Follow another session and then forget it: should send a close frame for that streamId.
      stream.follow('sess-2');
      await waitUntil(() => ws.sent.some(m =>
        m.type === 'open' && m.endpoint === 'session/follow' &&
        (m.payload as {args?: {request?: {address?: {sessionId?: string}}}} | undefined)?.args?.request?.address?.sessionId === 'sess-2',
      ));
      const follow2 = ws.sent.find(m =>
        m.type === 'open' && m.endpoint === 'session/follow' &&
        (m.payload as {args?: {request?: {address?: {sessionId?: string}}}} | undefined)?.args?.request?.address?.sessionId === 'sess-2',
      )!;
      stream.forget('sess-2');
      assert.ok(ws.sent.some(m => m.type === 'close' && m.streamId === follow2.streamId));
    } finally {
      controller.abort();
      await listenPromise.catch(() => {});
    }
  });
});

class FakeOneBotSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = FakeOneBotSocket.OPEN;
  binaryType = 'arraybuffer';
  close(): void { this.readyState = FakeOneBotSocket.CLOSED; }
  emitOpen(): void { this.dispatchEvent(new Event('open')); }
  emitRaw(payload: unknown): void {
    this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(payload)}));
  }
}

describe('OneBotPlatform reply attribution cache & get_msg fallback', () => {
  it('resolves quoteTargetIsSelf from sent IDs and quoteTargetIsOther via cache and get_msg fallback', async () => {
    const gateway = {
      bot: '10002',
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      accessToken: 'snow-tok',
      wsToken: '',
    };
    let getMsgCalls = 0;
    let ws!: FakeOneBotSocket;
    const received: PlatformMessage[] = [];
    const controller = new AbortController();

    const platform = new OneBotPlatform(
      gateway,
      async (input, init) => {
        const url = String(input);
        if (url.endsWith('/get_login_info')) {
          return new Response(JSON.stringify({status: 'ok', retcode: 0, data: {user_id: 10002}}), {status: 200});
        }
        if (url.endsWith('/send_group_msg')) {
          return new Response(JSON.stringify({status: 'ok', retcode: 0, data: {message_id: 9001}}), {status: 200});
        }
        if (url.endsWith('/get_msg')) {
          getMsgCalls++;
          const req = JSON.parse(String(init?.body)) as {message_id: number};
          if (req.message_id === 7001) {
            return new Response(JSON.stringify({
              status: 'ok',
              retcode: 0,
              data: {
                sender: {user_id: 30002, card: '老王'},
                message: '历史消息内容[CQ:image,file=hist.png,url=https://img.example/hist.png]',
              },
            }), {status: 200});
          }
          return new Response(null, {status: 404});
        }
        return new Response(null, {status: 404});
      },
      () => {
        ws = new FakeOneBotSocket();
        queueMicrotask(() => ws.emitOpen());
        return ws as unknown as WebSocket;
      },
    );

    const runPromise = platform.run({
      receive(msg) { received.push(msg); },
      report() {},
      signal: controller.signal,
    });

    try {
      await waitUntil(() => ws !== undefined);
      assert.deepEqual(await platform.send('group:20001', '我之前的回复'), {status: 'sent'});

      // 1. Reply to bot's own sent message -> cache hit, no get_msg needed
      ws.emitRaw({
        post_type: 'message',
        message_type: 'group',
        group_id: 20001,
        user_id: 30001,
        self_id: 10002,
        message_id: 9002,
        sender: {card: '阿明'},
        message: '[CQ:reply,id=9001]那然后呢',
      });
      // 2. Reply to incoming message we just cached -> cache hit
      ws.emitRaw({
        post_type: 'message',
        message_type: 'group',
        group_id: 20001,
        user_id: 30002,
        self_id: 10002,
        message_id: 9003,
        sender: {nickname: '小红'},
        message: '[CQ:reply,id=9002]我也想知道',
      });
      // 3. Reply to uncached historical message -> resolved via get_msg fallback
      ws.emitRaw({
        post_type: 'message',
        message_type: 'group',
        group_id: 20001,
        user_id: 30001,
        self_id: 10002,
        message_id: 9004,
        message: '[CQ:reply,id=7001]补充一下',
      });

      await waitUntil(() => received.length === 3);
      assert.equal(getMsgCalls, 1);

      assert.equal(received[0]?.replyTo?.isSelf, true);
      assert.equal(received[0]?.replyTo?.excerpt, '我之前的回复');

      assert.equal(received[1]?.replyTo?.isSelf, false);
      assert.equal(received[1]?.replyTo?.senderName, '阿明');

      assert.equal(received[2]?.replyTo?.isSelf, false);
      assert.equal(received[2]?.replyTo?.senderName, '老王');
      assert.equal(received[2]?.replyTo?.excerpt, '历史消息内容');
      assert.deepEqual(received[2]?.replyTo?.imageParts, [
        {type: 'image', source: {file: 'hist.png', url: 'https://img.example/hist.png'}, name: 'hist.png'},
      ]);
    } finally {
      controller.abort();
      await runPromise.catch(() => {});
    }
  });

  it('does not block owner private approvals behind slow group get_msg reply lookups', async () => {
    const gateway = {
      bot: '10002',
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      accessToken: 'snow-tok',
      wsToken: '',
    };
    let ws!: FakeOneBotSocket;
    let releaseSlowGetMsg!: () => void;
    const slowGetMsgStarted = Promise.withResolvers<void>();
    const slowGetMsgGate = new Promise<void>(resolve => { releaseSlowGetMsg = resolve; });
    const received: PlatformMessage[] = [];
    const controller = new AbortController();

    const platform = new OneBotPlatform(
      gateway,
      async input => {
        if (String(input).endsWith('/get_msg')) {
          slowGetMsgStarted.resolve();
          await slowGetMsgGate;
          return new Response(JSON.stringify({
            status: 'ok', retcode: 0,
            data: {sender: {user_id: 30002, card: '群友B'}, message: '慢查询原消息'},
          }), {status: 200});
        }
        return new Response(null, {status: 404});
      },
      () => {
        ws = new FakeOneBotSocket();
        queueMicrotask(() => ws.emitOpen());
        return ws as unknown as WebSocket;
      },
    );

    const runPromise = platform.run({
      receive(msg) { received.push(msg); },
      report() {},
      signal: controller.signal,
    });

    try {
      await waitUntil(() => ws !== undefined);

      // Slow uncached group reply arrives first, plus a second message in the same group
      ws.emitRaw({
        post_type: 'message',
        message_type: 'group',
        group_id: 20001,
        user_id: 30001,
        self_id: 10002,
        message_id: 9101,
        message: '[CQ:reply,id=7777][CQ:at,qq=10002] 第一条慢引用',
      });
      ws.emitRaw({
        post_type: 'message',
        message_type: 'group',
        group_id: 20001,
        user_id: 30001,
        self_id: 10002,
        message_id: 9102,
        message: '[CQ:at,qq=10002] 同群后续消息',
      });
      await slowGetMsgStarted.promise;

      // Owner private approval arrives while group get_msg is still blocked -> delivered immediately!
      ws.emitRaw({
        post_type: 'message',
        message_type: 'private',
        user_id: 10001,
        self_id: 10002,
        message_id: 9103,
        message: '通过',
      });

      assert.equal(received.length, 1);
      assert.equal(received[0]?.conversationId, 'private:10001');
      assert.equal(received[0]?.text, '通过');

      releaseSlowGetMsg();
      await waitUntil(() => received.length === 3);
      assert.equal(received[1]?.messageId, '9101');
      assert.equal(received[2]?.messageId, '9102');
    } finally {
      releaseSlowGetMsg?.();
      controller.abort();
      await runPromise.catch(() => {});
    }
  });
});
