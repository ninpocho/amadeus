import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DshRpcClient } from '../src/agent/rpc-client.js';
import { OperationError } from '../src/failure.js';
import { createFileLogger, extractErrorDetails } from '../src/log.js';
import { OneBotPlatform } from '../src/platform/onebot.js';
import { hasCode } from '../src/record.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-diag-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('file logger & error detail extraction', () => {
  it('writes rotated log files and filters unsafe error codes', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'bridge.log');
    const logger = createFileLogger(logPath, 40);

    logger.write('{"line":1,"msg":"aaaaaaaaaaaaaaaaaaaaaaaa"}');
    logger.write('{"line":2,"msg":"bbbbbbbbbbbbbbbbbbbbbbbb"}');
    await logger.flush();

    const current = await readFile(logPath, 'utf8');
    const rotated = await readFile(logPath + '.1', 'utf8');
    assert.ok(current.includes('"line":2'));
    assert.ok(rotated.includes('"line":1'));

    assert.deepEqual(
      extractErrorDetails(new OperationError('session/prompt', 'request_rejected', {
        code: 'MODEL_DOES_NOT_SUPPORT_IMAGES',
        status: 400,
      })),
      {code: 'MODEL_DOES_NOT_SUPPORT_IMAGES', status: 400},
    );
    assert.deepEqual(
      extractErrorDetails(Object.assign(new Error('secret'), {code: 'bad code with spaces', status: 999})),
      {code: undefined, status: undefined},
    );
  });
});

describe('DshRpcClient HTTP error code parsing', () => {
  it('preserves error.code and status from non-2xx HTTP error responses', async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/?token=')) {
        res.writeHead(200, {'set-cookie': 'dsh=test-cookie; Path=/'}).end();
        return;
      }
      if (req.url === '/api/session/prompt') {
        res.writeHead(400, {'content-type': 'application/json'}).end(JSON.stringify({
          type: 'server-response',
          rpcId: 'ignored',
          result: {ok: false, error: {code: 'MODEL_DOES_NOT_SUPPORT_IMAGES', message: 'text only'}},
        }));
        return;
      }
      if (req.url === '/api/session/large') {
        res.writeHead(413, {'content-type': 'application/json'}).end(JSON.stringify({
          code: 'PAYLOAD_TOO_LARGE',
        }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const rpc = new DshRpcClient(`http://127.0.0.1:${address.port}`, 'test-token');

    try {
      await assert.rejects(
        () => rpc.call('session/prompt', {}),
        (error: unknown) =>
          error instanceof OperationError &&
          error.status === 400 &&
          hasCode(error, 'MODEL_DOES_NOT_SUPPORT_IMAGES'),
      );
      await assert.rejects(
        () => rpc.call('session/large', {}),
        (error: unknown) =>
          error instanceof OperationError &&
          error.status === 413 &&
          hasCode(error, 'PAYLOAD_TOO_LARGE'),
      );
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it('aborts authenticate(signal) promptly and invalidates aliased cookie promises on 401', async () => {
    let authCalls = 0;
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/?token=')) {
        authCalls++;
        if (authCalls === 1) {
          // Slow first auth to test caller abort
          setTimeout(() => {
            if (!res.writableEnded) res.writeHead(200, {'set-cookie': 'dsh=cookie-1; Path=/'}).end();
          }, 120);
          return;
        }
        res.writeHead(200, {'set-cookie': `dsh=cookie-${authCalls}; Path=/`}).end();
        return;
      }
      if (req.url === '/api/ping') {
        if (req.headers.cookie === 'dsh=cookie-1') {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: true}));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const rpc = new DshRpcClient(`http://127.0.0.1:${address.port}`, 'test-token');

    try {
      const abortController = new AbortController();
      const pending = rpc.authenticate(abortController.signal);
      abortController.abort(new Error('shutdown'));
      await assert.rejects(() => pending, /shutdown/);

      // Subsequent request with a live signal should wait for cookie-1, hit 401, invalidate it, and succeed with cookie-2.
      const res = await rpc.request('/api/ping', {signal: AbortSignal.timeout(3000)});
      assert.equal(res.status, 200);
      assert.equal(authCalls, 2);
      await res.body?.cancel();
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

describe('OneBotPlatform validated 302 redirect handling', () => {
  const gateway = {
    bot: '10002',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',
    wsToken: '',
  };

  it('follows public 302 redirects cleanly', async () => {
    const calls: string[] = [];
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const platform = new OneBotPlatform(gateway, async input => {
      const url = String(input);
      calls.push(url);
      if (url === 'https://img.example/start.png') {
        return new Response(null, {status: 302, headers: {location: 'https://cdn.example/final.png'}});
      }
      return new Response(pngBytes, {status: 200, headers: {'content-type': 'image/png'}});
    });

    const result = await platform.fetchMedia('image', {url: 'https://img.example/start.png'}, AbortSignal.timeout(5000));
    assert.deepEqual(calls, ['https://img.example/start.png', 'https://cdn.example/final.png']);
    assert.deepEqual(result.bytes, pngBytes);
  });

  it('blocks 302 redirects targeting loopback or private networks', async () => {
    const platform = new OneBotPlatform(gateway, async () =>
      new Response(null, {status: 302, headers: {location: 'http://127.0.0.1:3100/reply'}}),
    );

    await assert.rejects(
      () => platform.fetchMedia('image', {url: 'https://img.example/evil.png'}, AbortSignal.timeout(5000)),
      (error: unknown) => error instanceof OperationError && error.reason === 'permission_denied',
    );
  });
});
