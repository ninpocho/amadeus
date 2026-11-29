import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { bridgeHarness } from '../../../scripts/audit-bridge-harness.mjs';

test('voice pack install progress survives requests and the service reloads changed config', { timeout: 10_000 }, async t => {
  const bridge = await bridgeHarness({
    config: { fixtureVoiceConfig: 'initial' },
    globals: {
      createVoicePacks(config) {
        const progress = {};
        return {
          async install(id) {
            progress[id] = 'installing';
            return { ok: true };
          },
          async list() {
            return { progress, config: config.fixtureVoiceConfig };
          },
        };
      },
    },
  });
  let server;
  t.after(async () => {
    try {
      if (server?.listening) await server[Symbol.asyncDispose]();
    } finally {
      await bridge.close();
    }
  });
  server = bridge.startConsoleServer();
  await once(server, 'listening', { signal: t.signal });

  const base = `http://127.0.0.1:${server.address().port}/api/voice/packs`;
  const headers = { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json' };
  async function request(suffix, options) {
    const response = await fetch(`${base}${suffix}`, { headers, signal: t.signal, ...options });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  }

  assert.deepEqual(await request(''), { progress: {}, config: 'initial' });
  assert.deepEqual(await request('/install', { method: 'POST', body: JSON.stringify({ id: 'fixture-pack' }) }), { ok: true });
  assert.deepEqual(await request(''), { progress: { 'fixture-pack': 'installing' }, config: 'initial' });

  const configFile = path.join(bridge.temp, 'config.json');
  const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
  config.fixtureVoiceConfig = 'updated configuration';
  await fs.writeFile(configFile, JSON.stringify(config));
  assert.deepEqual(await request(''), { progress: {}, config: 'updated configuration' });
});
