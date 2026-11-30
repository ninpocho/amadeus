import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test, { mock } from 'node:test';
import { loadConfig } from '../src/bridge/config.js';
import { updateConfig } from '../src/bridge/fs-store.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

if (process.argv[2] === '--update-fixture') {
  const [, , , file, key] = process.argv;
  process.once('message', () => {
    updateConfig(file, config => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 75);
      config[key] = true;
    });
    process.disconnect();
  });
  process.send('ready');
} else {
  test('startup and console save use identical normalized settings', async () => {
    const h = await bridgeHarness({
      config: {
        persona: { maxInjectChars: 900 },
        socialV2: { unused: true, tools: { unused: true }, wait: { maxMs: 42 }, history: { limit: 9 } },
      },
      savedState: { sessions: { 'group:456': 'fixture-session' }, sessionPolicies: {} },
    });
    const server = h.startConsoleServer();
    try {
      if (!server.listening) await once(server, 'listening');
      const url = 'http://127.0.0.1:' + server.address().port + '/api/socialV2/config';
      const headers = { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' };
      const get = async () => (await (await fetch(url, { headers })).json()).config;
      const save = async patch => {
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(patch) });
        return { status: res.status, body: await res.json() };
      };
      const file = path.join(h.temp, 'config.json');
      const bytes = fs.readFileSync(file);
      const before = await get();
      assert.equal(Object.hasOwn(before, 'unused'), false);
      assert.equal(Object.hasOwn(before.tools, 'unused'), false);
      assert.equal(before.tools.sendVoice, false);
      assert.equal(before.voice.enabled, false);
      assert.equal(before.wait.defaultMs, 30000);
      assert.equal(h.cfg.allowAllWhenEmpty, false);
      assert.equal(h.cfg.persona.maxInjectChars, 1000);
      assert.equal(h.state.sessions['group:456'], 'fixture-session');

      for (const invalid of ['{broken', '[]']) {
        fs.writeFileSync(file, invalid);
        assert.equal((await save({ tools: { getRecent: false } })).status, 500);
        assert.equal(fs.readFileSync(file, 'utf8'), invalid);
        assert.deepEqual(await get(), before);
        assert.equal(h.state.sessions['group:456'], 'fixture-session');
      }
      fs.writeFileSync(file, bytes);
      const renameSync = fs.renameSync;
      const rename = mock.method(fs, 'renameSync', (from, to) => {
        if (to === file) throw Object.assign(new Error('fixture replacement failed'), { code: 'EIO' });
        return renameSync(from, to);
      });
      try {
        assert.equal((await save({ tools: { getRecent: false } })).status, 500);
        assert.deepEqual(fs.readFileSync(file), bytes);
        assert.deepEqual(await get(), before);
        assert.equal(h.state.sessions['group:456'], 'fixture-session');
      } finally {
        rename.mock.restore();
      }

      const saved = await save({
        tools: { getSnapshot: true, getRecent: false, sendVoice: 'true' },
        wait: { defaultMs: 'invalid', maxBatchMessages: 0 },
        send: { longGapProbability: 3 },
        context: { wakeMaxChars: 1 },
        history: { limit: 'invalid', includePrivate: false },
      });
      assert.equal(saved.status, 200);
      const current = await get();
      assert.deepEqual(saved.body.config, current);
      assert.deepEqual(loadConfig(file, { env: {}, discoverLaunchToken: () => '' }).socialV2, current);
      assert.equal(current.tools.sendVoice, false);
      assert.equal(current.tools.getRecent, false);
      assert.equal(current.wait.defaultMs, 30000);
      assert.equal(current.wait.maxBatchMessages, 0);
      assert.equal(current.wait.maxMs, 42);
      assert.equal(current.history.limit, 9);
      assert.equal(current.history.includePrivate, false);
      assert.equal(current.context.wakeMaxChars, 500);
      assert.equal(current.send.longGapProbability, 1);
      assert.equal(h.state.sessions['group:456'], undefined);

      for (const sendVoice of [true, false]) {
        const updated = await save({ tools: { sendVoice } });
        assert.equal(updated.status, 200);
        assert.equal(updated.body.config.tools.sendVoice, sendVoice);
        assert.equal((await get()).tools.sendVoice, sendVoice);
        const reloaded = loadConfig(file, { env: {}, discoverLaunchToken: () => '' }).socialV2;
        assert.equal(reloaded.tools.sendVoice, sendVoice);
        assert.equal(reloaded.voice.enabled, false);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
      await h.close();
    }
  });

  test('startup validates disk and keeps DSH overrides in memory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-bridge-config-'));
    const file = path.join(dir, 'config.json');
    try {
      for (const invalid of ['{', '[]']) {
        fs.writeFileSync(file, invalid);
        assert.throws(() => loadConfig(file), /读取\/解析失败|顶层不是对象/);
        assert.equal(fs.readFileSync(file, 'utf8'), invalid);
      }
      const env = { DSH_WEB_URL: ' http://127.0.0.1:43100 ' };
      const discoverLaunchToken = mock.fn(() => 'fixture-launch-token');
      const log = mock.fn();
      fs.writeFileSync(file, JSON.stringify({ dsh: { authToken: 'fixture-explicit', reasoningEffort: 'medium' }, persona: { maxInjectChars: 21000 } }));
      const explicit = loadConfig(file, { env, discoverLaunchToken, log });
      assert.equal(explicit.dsh.authToken, 'fixture-explicit');
      assert.equal(explicit.dsh.authTokenExplicit, true);
      assert.equal(explicit.dsh.reasoningEffort, 'max');
      assert.equal(discoverLaunchToken.mock.callCount(), 0);
      assert.equal(log.mock.callCount(), 2);
      assert.equal(explicit.persona.maxInjectChars, 20000);

      fs.writeFileSync(file, '\uFEFF{"dsh":{"baseUrl":"http://127.0.0.1:43101"}}');
      const discovered = loadConfig(file, { env, discoverLaunchToken });
      assert.equal(discovered.dsh.authToken, 'fixture-launch-token');
      assert.equal(discovered.dsh.authTokenExplicit, false);
      assert.equal(discovered.dsh.baseUrl, 'http://127.0.0.1:43100');
      assert.equal(discovered.persona.maxInjectChars, 6000);
      updateConfig(file, config => { config.socialV2 = discovered.socialV2; });
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.startsWith('\uFEFF'));
      assert.deepEqual(JSON.parse(text.slice(1)).dsh, { baseUrl: 'http://127.0.0.1:43101' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('separate processes serialize read and write for the same config', { timeout: 10_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-config-concurrent-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, '{"original":true}');
    const workers = ['bridge', 'plugin'].map(key => {
      const child = fork(fileURLToPath(import.meta.url), ['--update-fixture', file, key], { windowsHide: true });
      return { child, ready: once(child, 'message'), exited: once(child, 'exit') };
    });
    try {
      await Promise.all(workers.map(worker => worker.ready));
      for (const { child } of workers) child.send('write');
      assert.deepEqual(await Promise.all(workers.map(worker => worker.exited)), [[0, null], [0, null]]);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { original: true, bridge: true, plugin: true });
      assert.deepEqual(fs.readdirSync(dir), ['config.json']);
    } finally {
      for (const { child } of workers) if (child.connected) child.kill();
      await Promise.allSettled(workers.map(worker => worker.exited));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
