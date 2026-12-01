// Exercise real bridge HTTP handlers and prompt delivery with isolated files,
// fixture-only QQ/DSH peers, and no production process or credentials.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'group:456';
const seqs = (messages) => Array.from(messages, (message) => message.seq);
let failures = 0;
let tests = 0;

async function test(name, run) {
  tests++;
  const exits = [];
  const h = await bridgeHarness({ onExit: code => exits.push(code), config: { socialV2: {
    wait: { minMs: 100, maxMs: 2000, minQuietAfterNewMs: 0 },
    proactive: { enabled: false },
  } } });
  await h.ensureSession(KEY);
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const request = (route, { body, token = st.agentToken, key = KEY, admin = false, query = '' } = {}) => new Promise((resolve, reject) => {
    const headers = { 'x-console-token': 'fixture-console-token' };
    if (!admin) headers['x-agent-token'] = token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: `${route.startsWith('/') ? route : `/api/socialV2/${route}`}?key=${encodeURIComponent(key)}${query}`,
      method: body === undefined ? 'GET' : 'POST', headers,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('fixture HTTP request timed out')));
    req.end(body === undefined ? undefined : JSON.stringify({ key, ...body }));
  });
  const append = (text, { key = KEY, id = `fixture-${h.getSocialV2State(key).lastUnreadSeq + 1}`, media = [], forwards = [] } = {}) => {
    h.appendSocialV2Message(key, 'fixture-person', text, text, false, false, id, media, '789', forwards);
    return h.getSocialV2State(key).lastUnreadSeq;
  };
  try { await run({ h, st, request, append, exits }); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.stack); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

function enableFastWake(h) {
  Object.assign(h.cfg.socialV2.wake, { maxWakePerMinute: 0, maxWakePerHour: 0, batchWindowMs: 25 });
  h.cfg.socialV2.context.wakeMessageLimit = 1;
}

function turnEvent(h, turn, type, reason = 'completed', key = KEY) {
  return h.handleDshEnvelope({ payload: {
    type: 'session/event', sessionId: h.state.sessions[key], event: { type, data: { turn, reason: { kind: reason } } },
  } });
}

async function waitFor(condition) {
  const deadline = Date.now() + 1800;
  while (!condition() && Date.now() < deadline) await delay(10);
  assert.ok(condition(), 'expected fixture progress before its deadline');
}

function promptSequences(prompt) {
  const packet = prompt.content[0].text.split('【本次消息】\n')[1].split('\n')[0];
  return seqs(JSON.parse(packet).messages);
}

await test('turn completion delivers the original suffix without new traffic or duplicate batches', async ({ h, st, append }) => {
  enableFastWake(h);
  append('first'); append('second'); append('third');
  await h.dispatchWakePrompt(KEY, 'question');
  assert.deepEqual(promptSequences(h.calls.prompts[0]), [1]);
  append('later arrival outside the continuation');
  for (let turn = 1; turn <= 3; turn++) {
    await waitFor(() => h.calls.prompts.length === turn);
    await turnEvent(h, turn, 'turn/start');
    await turnEvent(h, turn, 'turn/end');
  }
  assert.deepEqual(h.calls.prompts.map(promptSequences), [[1], [2], [3]]);
  assert.deepEqual(seqs(st.unread), [4]);
  assert.equal(st.pendingWakeTimer, null);
});

await test('early turn completion still continues after prompt acceptance', async ({ h, st, append }) => {
  enableFastWake(h);
  append('first'); append('second');
  const submit = h.api.sessions.prompt;
  h.api.sessions.prompt = async params => {
    const result = await submit(params);
    if (h.calls.prompts.length === 1) {
      await turnEvent(h, 1, 'turn/start');
      await turnEvent(h, 1, 'turn/end');
    }
    return result;
  };
  await h.dispatchWakePrompt(KEY, 'question');
  await waitFor(() => h.calls.prompts.length === 2);
  assert.deepEqual(h.calls.prompts.map(promptSequences), [[1], [2]]);
  assert.equal(st.unread.length, 0);
});

await test('active read cancels an already scheduled continuation', async ({ h, st, request, append }) => {
  enableFastWake(h);
  append('first'); append('read by the model');
  await h.dispatchWakePrompt(KEY, 'question');
  await turnEvent(h, 1, 'turn/start');
  await turnEvent(h, 1, 'turn/end');
  assert.ok(st.pendingWakeTimer);
  assert.deepEqual(seqs((await request('unread', { body: {} })).data.messages), [2]);
  await waitFor(() => st.pendingWakeTimer === null);
  assert.equal(h.calls.prompts.length, 1);
});

await test('a rejected continuation is attempted once and leaves later queued messages intact', async ({ h, st, append }) => {
  enableFastWake(h);
  append('first'); append('rejected'); append('retained');
  const submit = h.api.sessions.prompt;
  h.api.sessions.prompt = async params => {
    const result = await submit(params);
    return h.calls.prompts.length === 1 ? result
      : { result: { ok: false, error: { code: 'FIXTURE_REJECT', message: 'fixture rejection' } } };
  };
  await h.dispatchWakePrompt(KEY, 'question');
  await turnEvent(h, 1, 'turn/start');
  await turnEvent(h, 1, 'turn/end');
  await waitFor(() => h.calls.prompts.length === 2 && !h.isConversationBusyV2(KEY, st));
  assert.deepEqual(h.calls.prompts.map(promptSequences), [[1], [2]]);
  assert.deepEqual(seqs(st.unread), [3]);
  assert.equal(st.pendingWakeTimer, null);
  assert.equal(st.queueContinuationTimer ?? null, null);
});

await test('normal shutdown stops ingress, drains FIFO and exits after the final turn', async ({ h, st, append, exits }) => {
  enableFastWake(h);
  append('first'); append('second'); append('third');
  await h.dispatchWakePrompt(KEY, 'question');
  await turnEvent(h, 1, 'turn/start');
  const closing = h.shutdown('SIGTERM fixture', 1250);
  assert.equal(h.shutdown('repeat signal fixture'), closing);
  await h.handleIncoming('group', '456', { user_id: '789', raw_message: 'late', message: [{ type: 'text', data: { text: 'late' } }] }, h.cfg);
  assert.equal(st.lastUnreadSeq, 3);
  await delay(60);
  assert.equal(h.calls.prompts.length, 1);
  await turnEvent(h, 1, 'turn/end');
  for (let turn = 2; turn <= 3; turn++) {
    await waitFor(() => h.calls.prompts.length === turn);
    assert.deepEqual(exits, []);
    await turnEvent(h, turn, 'turn/start');
    await turnEvent(h, turn, 'turn/end');
  }
  await closing;
  assert.deepEqual(h.calls.prompts.map(promptSequences), [[1], [2], [3]]);
  assert.deepEqual(exits, [0]);
  assert.equal(h.calls.closed.code, 1000);
  const saved = JSON.parse(await readFile(path.join(h.temp, 'state', 'social-v2.json'), 'utf8'));
  assert.deepEqual(seqs(saved.conversations[KEY].unread), []);
});

await test('shutdown deadline preserves an undelivered suffix without retrying a hung submission', async ({ h, st, append, exits }) => {
  enableFastWake(h);
  await h.ensureSession(KEY);
  append('first'); append('retained');
  let returnPrompt;
  h.api.sessions.prompt = (params) => {
    h.calls.prompts.push(params);
    return new Promise(resolve => { returnPrompt = resolve; });
  };
  await h.shutdown('timeout fixture', 125);
  assert.deepEqual(h.calls.prompts.map(promptSequences), [[1]]);
  assert.deepEqual(seqs(st.unread), [2]);
  assert.deepEqual(exits, [0]);
  returnPrompt({ result: { ok: true, value: {} } });
  await delay(60);
  assert.equal(h.calls.prompts.length, 1);
  const saved = JSON.parse(await readFile(path.join(h.temp, 'state', 'social-v2.json'), 'utf8'));
  assert.deepEqual(seqs(saved.conversations[KEY].unread), [2]);
});

await test('queue overflow evicts the oldest message and each conversation drains independently', async ({ h, st, request, append }) => {
  h.cfg.allow.groups.push('789');
  h.cfg.socialV2.context.unreadLimit = 3;
  for (let i = 1; i <= 4; i++) append(`message ${i}`);
  const other = h.getSocialV2State('group:789');
  append('another group', { key: 'group:789' });
  const response = await request('unread', { body: { limit: 2 } });
  assert.equal(response.status, 200);
  assert.deepEqual(seqs(response.data.messages), [2, 3]);
  assert.equal(response.data.unreadCount, 1);
  assert.deepEqual(seqs(st.unread), [4]);
  assert.deepEqual(seqs(other.unread), [1]);
});

await test('history, context snapshots and details leave the queue untouched', async ({ st, request, append }) => {
  append('first'); append('second');
  const snapshot = await request('snapshot', { query: '&include=unread&unreadLimit=1' });
  assert.equal(snapshot.status, 200);
  assert.deepEqual(seqs(snapshot.data.unread.items), [1]);
  assert.equal(snapshot.data.unread.truncated, true);
  assert.equal(snapshot.data.recent, undefined);
  assert.deepEqual(seqs((await request('recent')).data.messages), [1, 2]);
  assert.equal((await request('message-detail', { query: '&messageId=1' })).status, 200);
  assert.deepEqual(seqs(st.unread), [1, 2]);
});

await test('wake, active read, and wait each take the next prefix once', async ({ h, st, request, append }) => {
  h.cfg.socialV2.context.wakeMessageLimit = 2;
  h.cfg.socialV2.wait.maxBatchMessages = 2;
  h.cfg.socialV2.wait.maxBatchChars = 500;
  for (let i = 1; i <= 6; i++) append('x'.repeat(190) + i);
  await h.dispatchWakePrompt(KEY, 'question');
  const prompt = h.calls.prompts[0].content[0].text;
  assert.match(prompt, /【本次消息】/);
  const batch = JSON.parse(prompt.split('【本次消息】\n')[1].split('\n')[0]);
  assert.deepEqual(seqs(batch.messages), [1, 2]);
  assert.equal(batch.unreadCount, 4);
  assert.deepEqual(seqs((await request('unread', { body: { limit: 100 } })).data.messages), [3, 4]);
  append('new arrival');
  const waited = await request('wait', { body: { timeoutMs: 100 } });
  assert.deepEqual(seqs(waited.data.newMessages), [5, 6]);
  assert.equal(waited.data.unreadCount, 1);
  assert.deepEqual(seqs(st.unread), [7]);
});

await test('character budget stops the batch at the first message that will not fit', async ({ h, st, request, append }) => {
  h.cfg.socialV2.context.wakeMaxChars = 500;
  h.cfg.socialV2.wait.maxBatchChars = 500;
  for (let i = 1; i <= 5; i++) append('x'.repeat(195) + i);
  append('short');
  assert.deepEqual(seqs(h.consumeWakeBatchV2(KEY).messages), [1, 2]);
  assert.deepEqual(seqs((await request('unread', { body: {} })).data.messages), [3, 4]);
  assert.deepEqual(seqs((await request('wait', { body: { timeoutMs: 100 } })).data.newMessages), [5, 6]);
  assert.equal(st.unread.length, 0);
});

await test('concurrent active consumers get disjoint consecutive batches', async ({ st, request, append }) => {
  for (let i = 1; i <= 3; i++) append(`message ${i}`);
  const both = await Promise.all([request('unread', { body: { limit: 1 } }), request('unread', { body: { limit: 1 } })]);
  assert.deepEqual(both.flatMap(result => seqs(result.data.messages)).sort((a, b) => a - b), [1, 2]);
  assert.deepEqual(seqs(st.unread), [3]);
});

await test('restoring persisted conversation state keeps only the unconsumed suffix', async ({ h, request, append }) => {
  append('consumed'); append('still queued');
  assert.deepEqual(seqs((await request('unread', { body: { limit: 1 } })).data.messages), [1]);
  const saved = JSON.parse(await readFile(path.join(h.temp, 'state', 'social-v2.json'), 'utf8'));
  const restored = await bridgeHarness({ files: { 'state/social-v2.json': saved } });
  try {
    const st = restored.getSocialV2State(KEY);
    assert.deepEqual(seqs(st.unread), [2]);
    assert.deepEqual(seqs(st.recentMessages), [1, 2]);
    restored.appendSocialV2Message(KEY, 'fixture-person', 'after restart', 'after restart');
    assert.deepEqual(seqs(st.unread), [2, 3]);
  } finally {
    await restored.close();
  }
});

await test('retired API, invalid limits and unauthorized calls cannot drain the queue', async ({ h, st, request, append }) => {
  append('protected message');
  for (const limit of [null, '1', 0, -1, 1.5, 101]) {
    assert.equal((await request('unread', { body: { limit } })).status, 400);
  }
  assert.equal((await request('mark-read', { body: {} })).status, 403);
  assert.equal((await request('unread')).status, 403);
  const otherToken = h.getSocialV2State('private:123').agentToken;
  assert.equal((await request('unread', { body: {}, token: otherToken })).status, 403);
  h.cfg.socialV2.tools.getUnread = false;
  assert.equal((await request('unread', { body: {} })).status, 403);
  assert.equal((await request('wait', { body: {} })).status, 403);
  assert.equal(h.consumeWakeBatchV2(KEY), null);
  assert.deepEqual(seqs(st.unread), [1]);
});

await test('an in-flight wait rechecks token, permissions, and state before consuming', async ({ h, request, append }) => {
  await h.ensureSession(KEY);
  const cases = [
    [() => { h.socialV2.paused = true; }, () => { h.socialV2.paused = false; }],
    [() => { h.cfg.socialV2.enabled = false; }, () => { h.cfg.socialV2.enabled = true; }],
    [() => { h.cfg.socialV2.tools.waitMessages = false; }, () => { h.cfg.socialV2.tools.waitMessages = true; }],
    [() => { h.cfg.allow.groups = []; }, () => { h.cfg.allow.groups = ['456']; }],
    [() => h.retireSession(KEY), () => {}],
    [() => h.socialV2.conversations.delete(KEY), () => {}],
  ];
  for (const [revoke, restore] of cases) {
    await h.ensureSession(KEY);
    const waiting = request('wait', { token: h.getSocialV2State(KEY).agentToken, body: { purpose: 'reply', timeoutMs: 800, quietMs: 500 } });
    const timer = setTimeout(revoke, 40);
    try {
      assert.equal((await waiting).status, 403);
    } finally {
      clearTimeout(timer);
      restore();
    }
  }
  append('new session message');
  assert.deepEqual(seqs(h.getSocialV2State(KEY).unread), [1]);
});

await test('an offline or disabled wake leaves the batch queued until actual delivery', async ({ h, st, append }) => {
  h.setReady(false);
  append('first queued message');
  await h.dispatchWakePrompt(KEY, 'question');
  assert.deepEqual(seqs(st.unread), [1]);
  assert.equal(h.calls.prompts.length, 0);
  append('arrived while offline');
  h.setReady(true);
  await h.flushQueue();
  assert.match(h.calls.prompts[0].content[0].text, /arrived while offline/);
  assert.equal(st.unread.length, 0);
  h.cfg.socialV2.context.inlineWakeMessages = false;
  append('inline disabled');
  assert.equal(h.consumeWakeBatchV2(KEY), null);
  assert.deepEqual(seqs(st.unread), [3]);
});

await test('a failed delivery drops only its batch and never the arrival during delivery', async ({ h, st, request, append }) => {
  append('attempted delivery');
  h.api.sessions.prompt = async (input) => {
    h.calls.prompts.push(input);
    append('new arrival during delivery');
    return { result: { ok: false, error: { code: 'FIXTURE_REJECT', message: 'fixture rejection' } } };
  };
  await h.dispatchWakePrompt(KEY, 'question');
  assert.match(h.calls.prompts[0].content[0].text, /attempted delivery/);
  assert.deepEqual(seqs(st.unread), [2]);
  assert.deepEqual(seqs((await request('unread', { body: {} })).data.messages), [2]);
});

await test('compact wake handles resolve even after the original message leaves both buffers', async ({ h, st, request, append }) => {
  h.cfg.socialV2.context.recentLimit = 1;
  append('image', { id: '900719925474099312345', media: [{ kind: 'image', file: 'fixture-kept-image' }] });
  append('newer text');
  const batch = h.consumeWakeBatchV2(KEY);
  assert.equal(batch.messages[0].messageId, '900719925474099312345');
  assert.equal(batch.messages[0].media[0].index, 1);
  assert.equal(batch.messages[0].media[0].file, undefined);
  assert.deepEqual(seqs(st.recentMessages), [2]);
  assert.equal(st.unread.length, 0);
  assert.equal((await request('message-detail', { query: '&messageId=1' })).data.info.messageId, '900719925474099312345');
  for (const messageId of ['1', '900719925474099312345']) {
    const result = await request('/api/images/message', { query: `&messageId=${messageId}` });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.images.length, 1);
  }
});

await test('message detail reports truncation instead of passing a preview off as the full text', async ({ h, st, request, append }) => {
  append('短消息');
  const short = await request('message-detail', { query: '&messageId=1' });
  assert.equal(short.status, 200);
  assert.equal(short.data.info.textTruncated, false, 'a short message is not truncated');
  // Bridge storage keeps a 200-character head/tail preview; the detail view shows the
  // same preview and must say so rather than implying it holds the whole message.
  append('长'.repeat(400));
  const long = await request('message-detail', { query: '&messageId=2' });
  assert.equal(long.status, 200);
  assert.equal(long.data.info.text.length, 200);
  assert.equal(long.data.info.textTruncated, true, 'a capped preview must be reported as truncated');
});

console.log(`\nToken economy bridge regressions: ${tests - failures}/${tests} passed.`);
if (failures) process.exitCode = 1;
