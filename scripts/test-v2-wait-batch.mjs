import assert from 'node:assert/strict';
import { takeMessageBatch } from '../src/v2-wait.js';

const message = (seq, text, extra = {}) => ({ seq, text, plain: text, ...extra });
const seqs = messages => messages.map(item => item.seq);

{
  const queue = [message(1, 'aa'), message(2, 'bbb'), message(3, 'c', { isOwner: true })];
  assert.deepEqual(seqs(takeMessageBatch(queue, { maxMessages: 3, maxChars: 4 })), [1]);
  assert.deepEqual(seqs(queue), [2, 3]);
  assert.deepEqual(seqs(takeMessageBatch(queue, { maxMessages: 1, maxChars: 4 })), [2]);
  assert.deepEqual(seqs(queue), [3]);
}

{
  const oversized = message(1, 'a🙂b', { messageId: 'original', tail: 'tail' });
  const queue = [oversized, message(2, 'small')];
  const batch = takeMessageBatch(queue, { maxMessages: 3, maxChars: 2 });
  assert.deepEqual(batch, [{ ...oversized, text: 'a', plain: 'a', tail: 't' }]);
  assert.equal(oversized.text, 'a🙂b');
  assert.deepEqual(seqs(queue), [2]);
}

console.log('✅ wait 积压批量测试通过');
