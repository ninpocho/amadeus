import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { consolePortInUse, createProcessLock } from '../src/bridge/process-lock.js';

if (process.argv[2] === '--child') {
  const lock = createProcessLock({ file: process.argv[3], port: Number(process.argv[4]) });
  const result = lock.acquire();
  process.on('disconnect', () => lock.release());
  process.send({ ok: result.ok, kind: result.kind, recovered: result.recovered, portStatus: result.portStatus });
} else {
  await testProcessLock();
}

async function testProcessLock() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-process-lock-'));
  const file = path.join(dir, 'bridge.lock');
  const port = 43100;
  const dead = () => { throw Object.assign(new Error('fixture missing PID'), { code: 'ESRCH' }); };
  const children = [];

  function startChild(port) {
    const child = fork(fileURLToPath(import.meta.url), ['--child', file, String(port)], { windowsHide: true });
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
    const lock = createProcessLock({ file, port });
    assert.deepEqual(lock.acquire(), { ok: true });
    assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
    const contender = createProcessLock({
      file, port, checkPid: pid => assert.equal(pid, process.pid),
      probePort: number => { assert.equal(number, port); return 'occupied'; },
    });
    assert.deepEqual(contender.acquire(), { ok: false, kind: 'occupied', pid: process.pid, portStatus: 'occupied' });
    contender.release();
    assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
    lock.release();
    assert.equal(fs.existsSync(file), false);

    fs.writeFileSync(file, '');
    assert.deepEqual(createProcessLock({ file, port }).acquire(), { ok: false, kind: 'occupied' });
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    fs.writeFileSync(file, '1');
    const inaccessible = createProcessLock({
      file, port, probePort: () => 'unknown',
      checkPid() { throw Object.assign(new Error('fixture inaccessible PID'), { code: 'EPERM' }); },
    });
    assert.deepEqual(inaccessible.acquire(), { ok: false, kind: 'occupied', pid: 1, portStatus: 'unknown' });

    fs.writeFileSync(file, '1');
    const recovery = createProcessLock({ file, port, checkPid: dead });
    const recoveryFile = file + '.recovering';
    fs.writeFileSync(recoveryFile, String(process.pid));
    assert.deepEqual(recovery.acquire(), { ok: false, kind: 'occupied', recoveryFile });
    assert.equal(fs.readFileSync(file, 'utf8'), '1');
    fs.unlinkSync(recoveryFile);
    assert.deepEqual(recovery.acquire(), { ok: true, recovered: true });
    recovery.release();

    fs.mkdirSync(file);
    assert.equal(createProcessLock({ file, port }).acquire().kind, 'io');
    fs.rmdirSync(file);

    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const realPort = listener.address().port;
    try {
      if (process.platform === 'win32') assert.equal(consolePortInUse(realPort), 'occupied');
      const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
      const bridgeExit = Promise.withResolvers();
      const bridge = await bridgeHarness({ config: { consolePort: realPort }, onExit: bridgeExit.resolve });
      try {
        const server = bridge.startConsoleServer();
        const [error] = await once(server, 'error');
        assert.equal(error.code, 'EADDRINUSE');
        assert.equal(await bridgeExit.promise, 2);
      } finally {
        await bridge.close();
      }
    } finally {
      await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    }

    if (process.platform === 'win32') assert.equal(consolePortInUse(realPort), 'free');
    assert.equal(consolePortInUse(-1), 'unknown');
    const holder = startChild(realPort);
    assert.equal((await holder.result).ok, true);
    const contenderBeforeListen = startChild(realPort);
    assert.deepEqual(await contenderBeforeListen.result, {
      ok: false, kind: 'occupied', portStatus: process.platform === 'win32' ? 'free' : 'unknown',
    });
    assert.equal(fs.readFileSync(file, 'utf8'), String(holder.child.pid));
    holder.child.kill();
    await holder.exited;

    const contenders = [startChild(realPort), startChild(realPort)];
    const results = await Promise.all(contenders.map(({ result }) => result));
    assert.equal(results.filter(result => result.ok).length, 1);
    const winner = results.findIndex(result => result.ok);
    assert.equal(results[winner].recovered, true);
    assert.equal(fs.readFileSync(file, 'utf8'), String(contenders[winner].child.pid));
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

  console.log('Bridge process lock and console port conflict passed');
}
