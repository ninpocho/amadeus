import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, it } from 'node:test';
import * as groupGuard from '../dsh/guard.mjs';
import type { DshRoute, DshSession } from '../dsh/host-types.mjs';
import * as sessionPlugin from '../dsh/session.mjs';
import { registerSettings } from '../dsh/settings-api.mjs';
import { isSnowLumaPublicUi } from '../dsh/snowluma.mjs';
import { SessionBinding } from '../src/agent/session-binding.js';
import { createSessionRegistry } from '../src/agent/session-registry.js';
import { groupPreset, loadConfig, packageRoot, resolveAppPaths } from '../src/config.js';
import { parseBridgeControlResponse } from '../src/core/bridge-ipc.js';
import { CordisJsExpression, dumpCordisPatch, loadCordisPatch } from '../src/cordis-yaml.js';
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

  it('persists new and rolled-over sessions before /amadeus/session confirmation and rolls back on failure', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({ownerQQ: '10001', allow: {groups: ['20001']}}));
    const config = await loadConfig(paths);
    const registry = await createSessionRegistry(config, paths.stateDir);

    let clock = new Date(2026, 11, 5, 23, 55, 0).getTime();
    let seq = 1;
    let route!: DshRoute;
    const activeSessions = new Map<string, DshSession>();
    let rejectNext = false;

    sessionPlugin.apply(
      {
        webServer: {
          getOrigin: () => 'http://127.0.0.1:8080',
          register(r) { route = r; return () => {}; },
        },
        connection: {
          admit: () => ({peer: {principal: {kind: 'owner'}}}),
          requestRejection: () => (rejectNext ? 403 : undefined),
          authenticatedUrl: origin => origin,
        },
        sessions: {get: id => activeSessions.get(id)},
        sessionController: {
          async resolveAgent() { return {error: {code: 'session/not-found'}}; },
        },
        permissionPresets: {set() {}},
        systemPrompt: {section() { return () => {}; }},
        effect(register) { register(); },
      },
      {paths},
    );

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === route.path) void route.handler(req, res);
      else res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}/amadeus/session`;

    const binding = new SessionBinding(
      {
        async confirmSession(id, signal) {
          const response = await fetch(baseUrl, {method: 'POST', signal, headers: {'x-amadeus-session': id}});
          if (!response.ok) throw new Error(`confirm failed: ${response.status}`);
        },
        async createSession(_cwd, preset) {
          const id = `sess-live-${seq++}`;
          activeSessions.set(id, {id, header: {agentPreset: preset}});
          return id;
        },
        async readSessionEvents(sessionId) {
          return {
            type: 'session/snapshot',
            sessionId,
            records: [{
              type: 'user/message',
              data: {
                source: {kind: 'user'},
                content: [{type: 'text', text: `请用 qq_send_message 回复，凭据为 ama_${'0'.repeat(48)}\n群消息：昨晚讨论的本地向量库`}],
              },
            }],
          };
        },
      },
      {follow() {}, forget() {}},
      config,
      registry,
      [],
      async () => ({base: '测试人格', owner: '私聊', groups: {}}),
      paths.stateDir,
      [],
      () => clock,
    );

    const signal = AbortSignal.timeout(5000);
    try {
      // First-time bind must pass real /amadeus/session (no 409)
      const day1 = await binding.bind('group:20001', signal);
      assert.equal(day1.sessionId, 'sess-live-1');
      assert.equal(registry.get('group:20001')?.preset, groupPreset);

      // Cross midnight: transient confirmation rejection rolls registry back so retry keeps handoff
      clock = new Date(2026, 11, 6, 0, 5, 0).getTime();
      rejectNext = true;
      await assert.rejects(() => binding.bind('group:20001', signal), /403/);
      assert.equal(registry.get('group:20001')?.id, 'sess-live-1');
      assert.equal(registry.get('group:20001')?.dayKey, '2026-12-05');

      // Retry succeeds (200 OK) with preserved handoff summary
      rejectNext = false;
      const day2 = await binding.bind('group:20001', signal);
      assert.equal(day2.sessionId, 'sess-live-3');
      assert.ok(day2.handoff?.includes('昨晚讨论的本地向量库'));
      assert.equal(registry.get('group:20001')?.dayKey, '2026-12-06');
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
        headers: {'content-type': 'application/json; charset=utf-8', 'x-amadeus-settings': '1'},
        body: JSON.stringify({autoStartSnowLuma: true}),
      });
      assert.equal(postToggle.status, 200);
      assert.deepEqual(await postToggle.json(), {autoStartSnowLuma: true});

      // Oversized body (>2048 bytes) returns 413 cleanly without breaking subsequent requests
      const oversized = await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({snowLumaPassword: 'x'.repeat(4096)}),
      });
      assert.equal(oversized.status, 413);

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

  it('preserves validation errorKind in bridge IPC responses and builds a valid settings client bundle', async () => {
    const parsed = parseBridgeControlResponse({
      kind: 'ipc_response',
      id: 'req-1',
      ok: false,
      error: 'invalid_config',
      errorKind: 'validation',
    });
    assert.equal(parsed?.errorKind, 'validation');

    const bundlePath = path.join(packageRoot, 'dist', 'dsh', 'settings', 'client.js');
    const code = await readFile(bundlePath, 'utf8');
    let registered: {id: string; factory: (require: (name: string) => unknown) => Record<string, unknown>} | undefined;
    const context = vm.createContext({
      window: {
        __ModuleLoader__: {
          load(entry: {id: string; factory: (require: (name: string) => unknown) => Record<string, unknown>}) {
            registered = entry;
          },
        },
      },
    });
    new vm.Script(code, {filename: bundlePath}).runInContext(context);
    assert.equal(registered?.id, 'amadeus-desktop');
    const mod = registered!.factory(name => {
      assert.equal(name, 'react');
      return {createElement: () => null, useCallback: () => {}, useEffect: () => {}, useRef: () => ({}), useState: () => [null, () => {}]};
    });
    assert.equal(typeof mod.apply, 'function');
    assert.deepEqual(Array.from(mod.inject as Iterable<unknown>), ['slots']);
  });

  it('mounts /api/amadeus/* routes on DSH 0.3.0 connection.fetch.register carrier', async () => {
    const fetchRoutes = new Map<string, (req: Request) => Promise<Response>>();
    let autoStart = false;
    registerSettings(
      {
        webServer: {
          getOrigin: () => 'http://127.0.0.1:3080',
          register: () => () => {},
        },
        connection: {
          admit: () => ({peer: {principal: {kind: 'owner'}}}),
          requestRejection: () => undefined,
          authenticatedUrl: u => u,
          fetch: {
            register(route) {
              fetchRoutes.set(route.path, route.fetch);
              return () => { fetchRoutes.delete(route.path); };
            },
          },
        },
      },
      async () => ({autoStartSnowLuma: autoStart}),
      async enabled => { autoStart = enabled; },
      async () => {},
      async () => undefined,
    );

    const handler = fetchRoutes.get('/api/amadeus/desktop-startup');
    assert.ok(handler);

    const getRes = await handler(new Request('dsh-app://app/api/amadeus/desktop-startup', {method: 'GET'}));
    assert.equal(getRes.status, 200);
    assert.deepEqual(await getRes.json(), {autoStartSnowLuma: false});

    const postOk = await handler(new Request('dsh-app://app/api/amadeus/desktop-startup', {
      method: 'POST',
      headers: {
        origin: 'dsh-app://app',
        'content-type': 'application/json',
        'x-amadeus-settings': '1',
      },
      body: JSON.stringify({autoStartSnowLuma: true}),
    }));
    assert.equal(postOk.status, 200);
    assert.deepEqual(await postOk.json(), {autoStartSnowLuma: true});

    const postNoCsrf = await handler(new Request('dsh-app://app/api/amadeus/desktop-startup', {
      method: 'POST',
      headers: {origin: 'dsh-app://app', 'content-type': 'application/json'},
      body: JSON.stringify({autoStartSnowLuma: false}),
    }));
    assert.equal(postNoCsrf.status, 403);
  });
});

describe('SnowLuma public UI validation and Cordis YAML !!js support', () => {
  it('accepts SnowLuma /api/ui/public responses with empty, non-empty, or omitted customCss', () => {
    assert.equal(isSnowLumaPublicUi({appearance: {customCss: ''}}), true);
    assert.equal(isSnowLumaPublicUi({appearance: {customCss: 'body { color: #fff; }', theme: 'dark'}}), true);
    assert.equal(isSnowLumaPublicUi({appearance: {}}), true);
    assert.equal(isSnowLumaPublicUi({status: 'ok'}), false);
    assert.equal(isSnowLumaPublicUi(null), false);
  });

  it('losslessly round-trips cordis.patch.yml containing !!js expressions', async () => {
    const raw = await readFile(path.join(packageRoot, 'dsh', 'cordis.patch.yml'), 'utf8');
    const parsed = loadCordisPatch(raw);
    assert.ok(Array.isArray(parsed) && parsed.length > 0);
    const first = parsed[0] as {insert?: Array<{id?: string; disabled?: unknown}>};
    const desktopRow = first.insert?.find(row => row.id === 'amadeus-desktop');
    assert.ok(desktopRow?.disabled instanceof CordisJsExpression);
    assert.equal(desktopRow.disabled.code, "ctx.get('profileContext')?.name !== 'desktop'");

    const dumped = dumpCordisPatch(parsed);
    assert.ok(dumped.includes('!!js'));
    const reparsed = loadCordisPatch(dumped);
    assert.deepEqual(reparsed, parsed);
  });
});
