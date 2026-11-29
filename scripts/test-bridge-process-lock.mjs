import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { consolePortInUse, createProcessLock } from '../src/bridge/process-lock.js';

if (['--child', '--abandon-recovery', '--abandon-publication'].includes(process.argv[2])) {
  const file = process.argv[3];
  if (process.argv[2] === '--abandon-recovery') {
    const unlink = fs.unlinkSync;
    fs.unlinkSync = target => {
      if (target === file) process.exit(97);
      return unlink(target);
    };
  }
  if (process.argv[2] === '--abandon-publication') {
    const link = fs.linkSync;
    fs.linkSync = (from, target) => {
      if (target === file) process.exit(98);
      return link(from, target);
    };
  }
  const lock = createProcessLock({ file });
  const result = lock.acquire();
  process.on('disconnect', () => lock.release());
  process.send(result);
} else {
  await testProcessLock();
}

async function testProcessLock() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-process-lock-'));
  const file = path.join(dir, 'bridge.lock');
  const port = 43100;
  const stalePid = process.pid === 0x7fffffff ? process.pid - 1 : 0x7fffffff;
  const withCode = code => Object.assign(new Error(`Fixture ${code}`), { code });
  const children = [];

  function startChild() {
    const child = fork(fileURLToPath(import.meta.url), ['--child', file], { windowsHide: true });
    const exited = once(child, 'exit');
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Lock child did not report readiness')), 12_000);
      child.once('message', message => { clearTimeout(timer); resolve(message); });
      exited.then(([code]) => {
        clearTimeout(timer);
        reject(new Error(`Lock child exited before reporting readiness (${code})`));
      }, reject);
    });
    children.push({ child, exited });
    return { child, result, exited };
  }

  try {
    const lock = createProcessLock({ file });
    assert.deepEqual(lock.acquire(), { ok: true });
    assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
    const contender = createProcessLock({
      file, checkPid: pid => assert.equal(pid, process.pid),
    });
    assert.deepEqual(contender.acquire(), { ok: false, kind: 'occupied', pid: process.pid });
    contender.release();
    assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
    lock.release();
    assert.equal(fs.existsSync(file), false);

    fs.writeFileSync(file, '');
    assert.deepEqual(createProcessLock({ file }).acquire(), { ok: false, kind: 'occupied' });
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    fs.writeFileSync(file, String(stalePid));
    const inaccessible = createProcessLock({
      file,
      checkPid() { throw withCode('EPERM'); },
    });
    assert.deepEqual(inaccessible.acquire(), {
      ok: false, kind: 'occupied', pid: stalePid,
    });
    assert.deepEqual(consolePortInUse(port, () => `  TCP    127.0.0.1:${port}    0.0.0.0:0    LISTENING    42`), { status: 'occupied' });
    assert.deepEqual(consolePortInUse(port, () => ''), { status: 'free' });
    assert.deepEqual(consolePortInUse(port, () => { throw withCode('EPERM'); }), { status: 'unknown', code: 'EPERM' });
    assert.deepEqual(consolePortInUse(-1), { status: 'unknown', code: 'ERR_INVALID_PORT' });

    const recovery = createProcessLock({
      file,
      checkPid(pid) { if (pid === stalePid) throw withCode('ESRCH'); },
    });
    const recoveryFile = file + '.recovering';
    fs.writeFileSync(recoveryFile, String(process.pid));
    assert.deepEqual(recovery.acquire(), { ok: false, kind: 'occupied', recovery: { file: recoveryFile, pid: process.pid } });
    assert.equal(fs.readFileSync(file, 'utf8'), String(stalePid));
    assert.equal(fs.readFileSync(recoveryFile, 'utf8'), String(process.pid));
    fs.writeFileSync(recoveryFile, '');
    assert.deepEqual(recovery.acquire(), { ok: false, kind: 'occupied', recovery: { file: recoveryFile, pid: undefined } });
    fs.writeFileSync(recoveryFile, String(stalePid));
    assert.deepEqual(recovery.acquire(), { ok: true, recovered: true });
    recovery.release();

    fs.mkdirSync(file);
    assert.equal(createProcessLock({ file }).acquire().kind, 'io');
    fs.rmdirSync(file);

    const interrupted = fork(fileURLToPath(import.meta.url), ['--abandon-publication', file], { windowsHide: true });
    const interruptedExit = once(interrupted, 'exit');
    children.push({ child: interrupted, exited: interruptedExit });
    assert.equal((await interruptedExit)[0], 98);
    assert.equal(fs.existsSync(file), false);

    const holder = startChild();
    assert.equal((await holder.result).ok, true);
    const contenderBeforeListen = startChild();
    const blocked = await contenderBeforeListen.result;
    assert.equal(blocked.ok, false);
    assert.equal(blocked.kind, 'occupied');
    assert.equal(blocked.pid, holder.child.pid);
    assert.equal(fs.readFileSync(file, 'utf8'), String(holder.child.pid));
    holder.child.kill();
    await holder.exited;

    const abandoned = fork(fileURLToPath(import.meta.url), ['--abandon-recovery', file, '0'], { windowsHide: true });
    const abandonedExit = once(abandoned, 'exit');
    children.push({ child: abandoned, exited: abandonedExit });
    assert.equal((await abandonedExit)[0], 97);
    assert.equal(fs.readFileSync(file, 'utf8'), String(holder.child.pid));
    assert.equal(fs.readFileSync(recoveryFile, 'utf8'), String(abandoned.pid));

    const contenders = [startChild(), startChild()];
    const results = await Promise.all(contenders.map(({ result }) => result));
    assert.equal(results.filter(result => result.ok).length, 1);
    const winner = results.findIndex(result => result.ok);
    assert.equal(fs.readFileSync(file, 'utf8'), String(contenders[winner].child.pid));
    assert.equal(fs.existsSync(recoveryFile), false);
    assert.deepEqual(fs.readdirSync(dir), ['bridge.lock']);
    contenders[winner].child.disconnect();
    await contenders[winner].exited;
    assert.equal(fs.existsSync(file), false);
  } finally {
    for (const { child, exited } of children) {
      if (child.connected) child.disconnect();
      await exited;
    }
    if (fs.existsSync(file + '.recovering')) fs.unlinkSync(file + '.recovering');
    if (fs.existsSync(file) && fs.statSync(file).isFile()) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }

  console.log('Bridge process lock tests passed');
}
