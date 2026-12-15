import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createActiveTurnStore } from '../src/agent/active-turn.js';
import { probeDshBaseUrl } from '../src/agent/discovery.js';
import { createSessionRegistry, readSessions } from '../src/agent/session-registry.js';
import { loadConfig, removeLegacyWebUiPassword, resolveAppPaths } from '../src/config.js';
import { createPersonaReader, hasPersonaConfigError, MAX_PERSONA_FILE_BYTES } from '../src/persona/settings.js';
import { personaRevision, readSessionPersona, saveSessionPersona } from '../src/persona/storage.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'amadeus-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('resolveAppPaths & loadConfig', () => {
  it('resolves isolated paths per dshHome without module-level state leakage', async () => {
    const rootA = await makeTempDir();
    const rootB = await makeTempDir();
    const emptyPkg = path.join(rootA, 'pkg');

    const pathsA = resolveAppPaths(rootA, emptyPkg);
    const pathsB = resolveAppPaths(rootB, emptyPkg);

    assert.equal(pathsA.dataDir, path.join(rootA, 'amadeus'));
    assert.equal(pathsB.dataDir, path.join(rootB, 'amadeus'));
    assert.notEqual(pathsA.stateDir, pathsB.stateDir);
    assert.notEqual(pathsA.configFile, pathsB.configFile);
  });

  it('loads config from explicit paths and rejects invalid sandbox or matching botQQ', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      deny: {users: ['30001']},
      snowluma: {botQQ: '10002', webUiPassword: 'legacy-secret'},
    }));

    const config = await loadConfig(paths);
    assert.equal(config.owner, '10001');
    assert.equal(config.ownerAllowed, true);
    assert.equal(config.groupAllowed('20001'), true);
    assert.equal(config.groupAllowed('20002'), false);
    assert.equal(config.blockedUsers.has('30001'), true);
    assert.equal(config.snow.bot, '10002');
    assert.equal(config.cwd, path.join(paths.dataDir, 'state', 'agents'));

    await removeLegacyWebUiPassword(paths);
    const cleaned = JSON.parse(await readFile(paths.configFile, 'utf8')) as {snowluma: Record<string, unknown>};
    assert.equal('webUiPassword' in cleaned.snowluma, false);

    await writeFile(paths.configFile, JSON.stringify({ownerQQ: '10001', snowluma: {botQQ: '10001'}}));
    await assert.rejects(() => loadConfig(paths));

    // AMADEUS_HOME overrides DSH_HOME/amadeus
    const amadeusHome = await makeTempDir();
    const standalonePaths = resolveAppPaths(home, path.join(home, 'pkg'), amadeusHome);
    assert.equal(standalonePaths.dataDir, path.resolve(amadeusHome));
    assert.equal(standalonePaths.configFile, path.join(path.resolve(amadeusHome), 'config.json'));

    // Default managedProcess paths are empty (no hardcoded personal paths) and validated only when enabled
    await writeFile(standalonePaths.configFile, JSON.stringify({ownerQQ: '10001'}));
    const defaults = await loadConfig(standalonePaths);
    assert.equal(defaults.embedding.managedProcess.executablePath, '');
    assert.equal(defaults.coldPath.managedProcess.executablePath, '');

    await writeFile(standalonePaths.configFile, JSON.stringify({
      ownerQQ: '10001',
      embedding: {enabled: true, managedProcess: {enabled: true}},
    }));
    await assert.rejects(() => loadConfig(standalonePaths));
  });
});

describe('ActiveTurnStore & SessionRegistry isolation', () => {
  it('isolates active-turn persistence and write serialization per stateDir', async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const storeA = createActiveTurnStore(dirA);
    const storeB = createActiveTurnStore(dirB);
    const requestId = '11111111-1111-4111-8111-111111111111';

    await storeA.save({
      sessionId: 'sess-a',
      conversationId: 'private:10001',
      requestId,
      retryText: 'hello',
    }, AbortSignal.timeout(5000));

    assert.equal((await storeA.read())?.sessionId, 'sess-a');
    assert.equal(await storeB.read(), undefined);

    assert.equal(await storeA.clear('22222222-2222-4222-8222-222222222222'), false);
    assert.equal(await storeA.clear(requestId), true);
    assert.equal(await storeA.read(), undefined);
  });

  it('persists session registry entries and rejects duplicate DSH session ids', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({ownerQQ: '10001', allow: {groups: ['20001']}}));
    const config = await loadConfig(paths);

    const registry = await createSessionRegistry(config, paths.stateDir);
    await registry.set('private:10001', {id: 'dsh-1', preset: 'standard'}, AbortSignal.timeout(5000));
    await assert.rejects(() => registry.set('group:20001', {id: 'dsh-1', preset: 'amadeus-qq-text'}, AbortSignal.timeout(5000)));

    const persisted = await readSessions(paths.stateDir);
    assert.equal(persisted['private:10001']?.id, 'dsh-1');
  });
});

describe('Persona reader & session persona storage', () => {
  it('generates templates, caches last-good persona on error, and stores per-session snapshots', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const readPersona = await createPersonaReader(paths);

    const initial = await readPersona();
    assert.ok(initial.base.length > 0);
    assert.equal(await hasPersonaConfigError(paths), false);

    // Corrupt persona.json; reader should fall back to cached last-good profile.
    await writeFile(paths.personaConfigFile, '{invalid-json');
    assert.equal(await hasPersonaConfigError(paths), true);
    const fallback = await readPersona();
    assert.equal(fallback.base, initial.base);

    const text = '【角色底座】\n测试角色';
    await saveSessionPersona('sess-1', 'standard', text, AbortSignal.timeout(5000), paths.stateDir);
    const restored = readSessionPersona('sess-1', 'standard', paths.stateDir);
    assert.equal(restored, text);
    assert.ok(personaRevision(restored));
  });

  it('blocks persona path traversal, absolute paths, and oversized files', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const readPersona = await createPersonaReader(paths);
    const initial = await readPersona();
    assert.ok(initial.base.length > 0);

    const outsideSecret = path.join(home, 'secret.txt');
    await writeFile(outsideSecret, 'TOP_SECRET_HOST_CONTENT');

    // Relative path traversal outside dataDir
    await writeFile(paths.personaConfigFile, JSON.stringify({base: '../secret.txt', groups: {}}));
    assert.equal(await hasPersonaConfigError(paths), true);
    assert.equal((await readPersona()).base, initial.base);

    // Absolute path outside dataDir
    await writeFile(paths.personaConfigFile, JSON.stringify({base: outsideSecret, groups: {}}));
    assert.equal(await hasPersonaConfigError(paths), true);
    assert.equal((await readPersona()).base, initial.base);

    // Oversized file inside dataDir
    const bigFile = path.join(paths.dataDir, 'persona', 'huge.md');
    await writeFile(bigFile, 'a'.repeat(MAX_PERSONA_FILE_BYTES + 16));
    await writeFile(paths.personaConfigFile, JSON.stringify({base: 'persona/huge.md', groups: {}}));
    assert.equal(await hasPersonaConfigError(paths), true);
    assert.equal((await readPersona()).base, initial.base);
  });
});

describe('DSH loopback discovery probe', () => {
  it('rejects generic 401 services and only accepts verified DSH responses', async () => {
    const generic401Fetch: typeof fetch = async () => new Response(JSON.stringify({error: 'unauthorized'}), {
      status: 401,
      headers: {'content-type': 'application/json', server: 'nginx'},
    });
    assert.equal(await probeDshBaseUrl('http://127.0.0.1:43210', 1000, generic401Fetch), false);

    const dshHeader401Fetch: typeof fetch = async () => new Response('Unauthorized', {
      status: 401,
      headers: {server: 'dsh/1.0'},
    });
    assert.equal(await probeDshBaseUrl('http://127.0.0.1:43210', 1000, dshHeader401Fetch), true);

    const dshAuthRealm401Fetch: typeof fetch = async () => new Response('Unauthorized', {
      status: 401,
      headers: {'www-authenticate': 'Bearer realm="dsh"'},
    });
    assert.equal(await probeDshBaseUrl('http://127.0.0.1:43210', 1000, dshAuthRealm401Fetch), true);

    const dshStatus200Fetch: typeof fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/status') {
        return new Response(JSON.stringify({sessions: [], latestEventCursor: 0}), {
          status: 200,
          headers: {'content-type': 'application/json'},
        });
      }
      return new Response('not found', {status: 404});
    };
    assert.equal(await probeDshBaseUrl('http://127.0.0.1:43210', 1000, dshStatus200Fetch), true);
    assert.equal(await probeDshBaseUrl('http://example.com:43210', 1000, dshStatus200Fetch), false);
  });
});
