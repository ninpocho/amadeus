import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createConfigSnapshot } from '../dsh/session.mjs';
import { writeAtomicFile } from '../src/atomic-file.js';
import type { Config } from '../src/config.js';
import { parseBridgeStatus, parseLaunchUrl } from '../src/core/bridge-ipc.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-atomic-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('writeAtomicFile', () => {
  it('writes atomically, supports exclusive mode, and leaves no temp files on failure', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'nested', 'data.json');

    await writeAtomicFile(target, '{"v":1}\n');
    assert.equal(await readFile(target, 'utf8'), '{"v":1}\n');

    await writeAtomicFile(target, '{"v":2}\n');
    assert.equal(await readFile(target, 'utf8'), '{"v":2}\n');

    await assert.rejects(() => writeAtomicFile(target, '{"v":3}\n', {exclusive: true}));
    assert.equal(await readFile(target, 'utf8'), '{"v":2}\n');

    const files = await readdir(path.dirname(target));
    assert.deepEqual(files, ['data.json']);
  });
});

describe('createConfigSnapshot', () => {
  it('caches valid config across calls, retries after failure, and refreshes on reset', async () => {
    let calls = 0;
    let shouldFail = true;
    const snapshot = createConfigSnapshot(async () => {
      calls++;
      if (shouldFail) throw new Error('missing config');
      return {owner: `owner-${calls}`} as unknown as Config;
    });

    await assert.rejects(() => snapshot.get());
    assert.equal(calls, 1);

    shouldFail = false;
    const first = await snapshot.get();
    const second = await snapshot.get();
    assert.equal(first.owner, 'owner-2');
    assert.equal(second.owner, 'owner-2');
    assert.equal(calls, 2);

    snapshot.reset();
    const third = await snapshot.get();
    assert.equal(third.owner, 'owner-3');
    assert.equal(calls, 3);
  });
});

describe('bridge IPC contract', () => {
  it('validates bridge status reports and launch URLs strictly', () => {
    assert.deepEqual(
      parseBridgeStatus({
        ready: true,
        dsh: {connected: true, recovery: 'idle'},
        oneBot: {state: 'connected'},
      }),
      {
        ready: true,
        dsh: {connected: true, recovery: 'idle'},
        oneBot: {state: 'connected'},
      },
    );
    assert.deepEqual(
      parseBridgeStatus({
        ready: false,
        dsh: {connected: false, recovery: 'retrying'},
        oneBot: {state: 'retrying', retryInMs: 1000},
      }),
      {
        ready: false,
        dsh: {connected: false, recovery: 'retrying'},
        oneBot: {state: 'retrying', retryInMs: 1000},
      },
    );
    assert.equal(parseBridgeStatus({ready: true, dsh: {connected: true}, oneBot: {state: 'retrying'}}), undefined);
    assert.equal(parseLaunchUrl('http://127.0.0.1:8080/?token=abc'), 'http://127.0.0.1:8080/?token=abc');
    assert.equal(parseLaunchUrl(''), undefined);
    assert.equal(parseLaunchUrl(123), undefined);
  });
});
