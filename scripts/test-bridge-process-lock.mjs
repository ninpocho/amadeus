import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProcessLock } from '../src/bridge/process-lock.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-process-lock-'));
const file = path.join(dir, 'bridge.lock');
const port = 43100;
const dead = () => { throw Object.assign(new Error('fixture missing PID'), { code: 'ESRCH' }); };

try {
  const lock = createProcessLock({ file, port });
  assert.deepEqual(lock.acquire(), { ok: true });
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  const contender = createProcessLock({
    file, port, checkPid: pid => assert.equal(pid, process.pid),
    probePort: number => { assert.equal(number, port); return true; },
  });
  assert.deepEqual(contender.acquire(), { ok: false, kind: 'occupied', pid: process.pid });
  contender.release();
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  lock.release();
  assert.equal(fs.existsSync(file), false);

  fs.writeFileSync(file, '1');
  const recovery = createProcessLock({ file, port, checkPid: dead });
  assert.deepEqual(recovery.acquire(), { ok: true, recovered: true });
  recovery.release();

  fs.mkdirSync(file);
  assert.equal(createProcessLock({ file, port }).acquire().kind, 'io');
  fs.rmdirSync(file);
} finally {
  if (fs.existsSync(file) && fs.statSync(file).isFile()) fs.unlinkSync(file);
  fs.rmdirSync(dir);
}

console.log('Bridge process lock passed');
