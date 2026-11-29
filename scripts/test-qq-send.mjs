import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { deliverQQBatch } from '../src/bridge/qq-send.js';

const sent = { status: 'sent', messageId: 100 };
const failed = { status: 'failed', error: 'rejected' };
const unknown = { status: 'unknown', error: 'timeout' };
for (const [attempts, expected] of [
  [[sent, failed, failed], ['sent', 'failed', 'unattempted']],
  [[sent, unknown, failed], ['sent', 'unknown', 'unattempted']],
  [[sent, unknown, sent, sent], ['sent', 'sent', 'sent']],
]) {
  const indices = [];
  const delays = [];
  const results = await deliverQQBatch({ count: 3, delays: [], check() {},
    attempt: async index => { indices.push(index); return attempts[indices.length - 1]; },
    sleep: async ms => { delays.push(ms); }
  });
  assert.deepEqual(results.map(item => item.status), expected);
  assert.deepEqual(indices, expected[2] === 'sent' ? [0, 1, 1, 2] : [0, 1, 1]);
  assert.deepEqual(delays, [7000]);
}

for (const key of ['group:456', 'private:123']) {
  const wait = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let calls = 0;
  const h = await bridgeHarness({ globals: {
    fetch: async () => { calls++; return { ok: false, json: async () => ({ status: 'failed', retcode: 1 }) }; },
    setTimeout(fn, ms) {
      if (ms !== 7000) return setTimeout(fn, ms);
      wait.resolve();
      resume.promise.then(fn);
    }
  } });
  try {
    await h.ensureSession(key);
    const token = h.getSocialV2State(key).agentToken;
    const denied = await h.sendTextBatch(key, ['first', token.slice(0, 16), token.slice(16)]);
    assert.equal(denied.code, 'send.audit');
    assert.equal(calls, 0);
    if (key.startsWith('group')) {
      h.retireSession(key);
      assert.throws(() => h.assertOutboundAuditOk(key, `audio-${token}.wav`), /文件名疑似包含敏感信息/);
      await h.ensureSession(key);
    }
    const pending = h.sendTextBatch(key, ['first', 'second']);
    await wait.promise;
    if (key.startsWith('private')) await h.resetOwnerSession(key);
    else h.cfg.allow.groups = [];
    resume.resolve();
    const result = await pending;
    assert.deepEqual(Array.from(result.results, item => item.status), ['cancelled', 'unattempted']);
    assert.equal(calls, 1);
  } finally { await h.close(); }
}
console.log('QQ 文本审计、补发、撤权与批量结算通过');
