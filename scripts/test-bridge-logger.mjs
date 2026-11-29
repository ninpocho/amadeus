import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { createBridgeLogger, createCappedLogger, localClock, TokenRedactor } from '../src/bridge/logger.js';
import { SENSITIVE_RE, SECRET_TOKEN_RE } from '../src/sensitive.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-logger-'));
const bridgeFile = path.join(dir, 'bridge.log');
const activityFile = path.join(dir, 'activity.log');
const cappedFile = path.join(dir, 'capped.log');

try {
  fs.writeFileSync(cappedFile, 'first\n');
  const append = createCappedLogger(cappedFile, 2);
  append('second\n');
  assert.equal(fs.readFileSync(cappedFile, 'utf8'), 'first\nsecond\n');
  for (const line of ['third', 'fourth', 'fifth', 'sixth']) append(line + '\n');
  assert.equal(fs.readFileSync(cappedFile + '.1', 'utf8'), 'fourth\nfifth\nsixth\n');
  assert.equal(fs.existsSync(cappedFile), false);
  const reports = [];
  const appendWithReport = createCappedLogger(cappedFile, 1, message => reports.push(message));
  const rename = mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('fixture locked destination'), { code: 'EPERM' });
  });
  try {
    appendWithReport('first\n');
    appendWithReport('second\n');
    appendWithReport('third\n');
    assert.equal(fs.readFileSync(cappedFile, 'utf8'), 'first\nsecond\nthird\n');
    assert.equal(rename.mock.callCount(), 1);
    assert.equal(reports.length, 1);
    assert.match(reports[0], /rotate capped\.log failed \(EPERM\)/);
  } finally {
    rename.mock.restore();
  }
  assert.equal(localClock(new Date(2026, 10, 29, 7, 8, 9).getTime()), '07:08:09');

  const redactor = new TokenRedactor(SENSITIVE_RE, SECRET_TOKEN_RE);
  redactor.remember('group:456', 'fixture-first');
  redactor.remember('group:456', 'fixture-previous');
  redactor.remember('group:456', 'fixture-current');
  assert.deepEqual(redactor.currentTokens(), ['fixture-current']);
  assert.equal(redactor.containsKnownToken('fixture-first'), false);
  assert.equal(redactor.containsKnownToken('fixture-previous'), true);
  assert.equal(new TokenRedactor(SENSITIVE_RE, SECRET_TOKEN_RE).containsKnownToken('fixture-current'), false);

  const output = [];
  const logger = createBridgeLogger({
    bridgeFile, activityFile, redactor,
    stdout(line) { output.push(line); throw new Error('fixture closed pipe'); },
  });
  const fakeSecret = 'ghp_' + 'z'.repeat(25);
  const details = `fixture-previous fixture-current ${fakeSecret} C:/fixture-private\nnext`;
  logger.log(details);
  logger.appendActivity(details);
  assert.equal(fs.readFileSync(bridgeFile, 'utf8'), output[0] + '\n');
  for (const file of [bridgeFile, activityFile]) {
    const body = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(body, /fixture-previous|fixture-current|ghp_|fixture-private/);
    assert.match(body, /\*\*\* \*\*\* \*{8} \*{8} next\n$/);
  }
  assert.equal(redactor.redactKnownTokensOnly('C:/fixture-private fixture-current'), 'C:/fixture-private ***');
  assert.equal(logger.logThrottled('fixture', 60_000, 'shown'), true);
  assert.equal(logger.logThrottled('fixture', 60_000, 'suppressed'), false);
  assert.equal(output.length, 2);
  logger.log('x'.repeat(1001));
  assert.match(output[2], /x{1000}…\[截断\]$/);
  redactor.forget('group:456');
  assert.equal(redactor.containsKnownToken('fixture-previous fixture-current'), false);
  redactor.remember('group:789', 'fixture-after-forget');
  redactor.clear();
  assert.deepEqual(redactor.currentTokens(), []);
  assert.equal(redactor.containsKnownToken('fixture-after-forget'), false);
} finally {
  for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
  fs.rmdirSync(dir);
}

console.log('Bridge logger, rotation, and redaction passed');
