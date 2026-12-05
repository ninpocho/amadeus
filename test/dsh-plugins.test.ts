import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import * as groupGuard from '../dsh/guard.mjs';
import type { DshRoute, DshSession } from '../dsh/host-types.mjs';
import * as sessionPlugin from '../dsh/session.mjs';
import { registerSettings } from '../dsh/settings-api.mjs';
import { createSessionRegistry } from '../src/agent/session-registry.js';
import { loadConfig, resolveAppPaths } from '../src/config.js';
import { personaRevision, saveSessionPersona } from '../src/persona/storage.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-p2-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('amadeus-group-guard plugin', () => {
  it('allows only mcp__amadeus__qq_send_message and rejects all other tools', () => {
    let checker!: (execution: {name?: string}) => string | undefined;
    groupGuard.apply({tools: {guard(check) { checker = check; }}});

    assert.equal(checker({name: 'mcp__amadeus__qq_send_message'}), undefined);
    assert.ok(checker({name: 'read_file'})?.includes('群聊仅允许'));
    assert.ok(checker({name: undefined})?.includes('群聊仅允许'));
  });
});

describe('amadeus-session plugin route and systemPrompt', () => {
  it('validates session ownership/persona/preset and applies sandbox to private owner sessions', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({ownerQQ: '10001', ownerPrivateSandbox: 'workspace-write'}));
    const config = await loadConfig(paths);
    const registry = await createSessionRegistry(config, paths.stateDir);
    const personaText = '【角色底座】\n阿玛迪斯';
    await saveSessionPersona('sess-owner', 'standard', personaText, AbortSignal.timeout(5000), paths.stateDir);
    await registry.set('private:10001', {
      id: 'sess-owner',
      preset: 'standard',
      personaRevision: personaRevision(personaText),
    }, AbortSignal.timeout(5000));

    let route!: DshRoute;
    let promptSection!: {text: (context: {scope?: {session?: DshSession}}) => string};
    let sandboxAssigned: string | undefined;
    let rejectRequest = false;
    const ownerSession: DshSession = {id: 'sess-owner', header: {agentPreset: 'standard'}};

    sessionPlugin.apply(
      {
        webServer: {
          getOrigin: () => 'http://127.0.0.1:8080',
          register(r) { route = r; return () => {}; },
        },
        connection: {
          admit: () => ({peer: {principal: {kind: 'owner'}}}),
          requestRejection: () => (rejectRequest ? 403 : undefined),
          authenticatedUrl: origin => origin,
        },
        sessions: {get: id => (id === 'sess-owner' ? ownerSession : undefined)},
        sessionController: {
          async resolveAgent() { return {error: {code: 'session/not-found'}}; },
        },
        permissionPresets: {
          set(_session, sandbox) { sandboxAssigned = sandbox; },
        },
        systemPrompt: {
          section(sec) { promptSection = sec; return () => {}; },
        },
        effect(register) { register(); },
      },
      {paths},
    );

    assert.equal(promptSection.text({scope: {session: ownerSession}}), personaText);

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === route.path) void route.handler(req, res);
      else res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}/amadeus/session`;

    try {
      const ok = await fetch(baseUrl, {method: 'POST', headers: {'x-amadeus-session': 'sess-owner'}});
      assert.equal(ok.status, 200);
      assert.equal(sandboxAssigned, 'workspace-write');

      const unknown = await fetch(baseUrl, {method: 'POST', headers: {'x-amadeus-session': 'sess-unknown'}});
      assert.equal(unknown.status, 409);

      rejectRequest = true;
      const denied = await fetch(baseUrl, {method: 'POST', headers: {'x-amadeus-session': 'sess-owner'}});
      assert.equal(denied.status, 403);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

describe('amadeus settings API route', () => {
  it('enforces owner principal, CSRF headers, and dispatches settings actions', async () => {
    let route!: DshRoute;
    let autoStart = false;
    let retried = 0;
    let savedPassword = '';
    let principalKind = 'owner';

    let origin = '';
    const server = createServer((req, res) => {
      if (req.url === route.path) void route.handler(req, res);
      else res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    origin = `http://127.0.0.1:${addr.port}`;

    registerSettings(
      {
        webServer: {
          getOrigin: () => origin,
          register(r) { route = r; return () => {}; },
        },
        connection: {
          admit: () => ({peer: {principal: {kind: principalKind}}}),
          requestRejection: () => undefined,
          authenticatedUrl: u => u,
        },
      },
      async () => ({autoStartSnowLuma: autoStart}),
      async enabled => { autoStart = enabled; },
      async () => { retried++; },
      async password => { savedPassword = password; return undefined; },
    );

    const url = origin + '/amadeus/desktop-startup';
    try {
      const getRes = await fetch(url);
      assert.equal(getRes.status, 200);
      assert.deepEqual(await getRes.json(), {autoStartSnowLuma: false});

      // Missing CSRF header -> 403
      const noHeader = await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({autoStartSnowLuma: true}),
      });
      assert.equal(noHeader.status, 403);

      const postToggle = await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({autoStartSnowLuma: true}),
      });
      assert.equal(postToggle.status, 200);
      assert.deepEqual(await postToggle.json(), {autoStartSnowLuma: true});

      await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({retry: true}),
      });
      assert.equal(retried, 1);

      await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({snowLumaPassword: 'pw-123'}),
      });
      assert.equal(savedPassword, 'pw-123');

      principalKind = 'guest';
      const nonOwner = await fetch(url);
      assert.equal(nonOwner.status, 403);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
