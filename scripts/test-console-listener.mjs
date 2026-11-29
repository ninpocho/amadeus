import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { startConsoleListener } from '../src/bridge/http.js';

test('console listens on loopback, runs startup work after binding, and closes', { timeout: 10_000 }, async t => {
  const listeningStates = [];
  const exitCodes = [];
  const server = startConsoleListener({
    port: 0,
    log() {},
    reportError() {},
    onListening: () => listeningStates.push(server.listening),
    exit: code => exitCodes.push(code),
  }, (_req, res) => res.end('console fixture'));
  t.after(() => server.listening ? server[Symbol.asyncDispose]() : undefined);

  await once(server, 'listening', { signal: t.signal });
  assert.deepEqual(listeningStates, [true]);
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const response = await fetch(`http://${address}:${port}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'console fixture');
  assert.deepEqual(exitCodes, []);

  await server[Symbol.asyncDispose]();
  assert.equal(server.listening, false);
  assert.equal(server.address(), null);
});

test('a real occupied console port reports EADDRINUSE and requests exit 2', { timeout: 10_000 }, async t => {
  const holder = net.createServer();
  t.after(() => holder.listening ? holder[Symbol.asyncDispose]() : undefined);
  holder.listen(0, '127.0.0.1');
  await once(holder, 'listening', { signal: t.signal });

  const { port } = holder.address();
  const exitCodes = [];
  const diagnostics = [];
  const logMessages = [];
  let startupRuns = 0;
  const server = startConsoleListener({
    port,
    log: message => logMessages.push(message),
    reportError: message => diagnostics.push(message),
    onListening: () => startupRuns += 1,
    exit: code => exitCodes.push(code),
  }, (_req, res) => res.end());
  t.after(() => server.listening ? server[Symbol.asyncDispose]() : undefined);

  await assert.rejects(once(server, 'listening', { signal: t.signal }), { code: 'EADDRINUSE' });
  assert.deepEqual(exitCodes, [2]);
  assert.equal(diagnostics.length, 1);
  assert.ok(diagnostics[0].includes(String(port)));
  assert.match(logMessages.join('\n'), /EADDRINUSE/);
  assert.equal(startupRuns, 0);
  assert.equal(server.listening, false);
  assert.equal(holder.listening, true);
});
