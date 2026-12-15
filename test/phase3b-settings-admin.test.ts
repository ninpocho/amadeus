import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { readChattingSettings, updateChattingSettings } from '../src/config-settings.js';
import { loadConfig, resolveAppPaths } from '../src/config.js';
import { makeConversationRef } from '../src/core/conversation.js';
import type { ChatMessage } from '../src/core/contracts.js';
import { GroupAdminService, type DiagnosticsSnapshot, type GroupMemoryInspection } from '../src/group/admin.js';
import { GroupAttentionCoordinator } from '../src/group/coordinator.js';
import type { DshRoute } from '../dsh/host-types.mjs';
import { registerStrategyRoutes } from '../dsh/settings-api.mjs';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-phase3b-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('Phase 3B strategy settings & diagnostics/memory admin', () => {
  it('reads and partially updates chatting settings while preserving secrets and advanced tuning fields', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});

    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001', '20002']},
      snowluma: {accessToken: 'secret-token-keep', botQQ: '10002'},
      embedding: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:8081/v1',
        apiKey: 'emb-secret-keep',
        model: 'qwen3-emb',
        managedProcess: {
          enabled: true,
          executablePath: 'llama-server.exe',
          modelPath: 'qwen3-emb.gguf',
          port: 8081,
        },
      },
      coldPath: {
        enabled: false,
        baseUrl: 'http://127.0.0.1:8080/v1',
        apiKey: 'vlm-secret-keep',
        model: 'qwen3-vl',
        minBatchMessages: 12,
      },
      chatting: {
        mode: 'restrained',
        passiveListen: true,
        aliases: ['助手'],
        interestPrototypes: ['周末写代码'],
        quietHours: {start: '23:30', end: '08:30'},
        weights: {s_interest: 2.1},
        proactive: {enabled: false, allowMicroThought: false, minIdleMs: 120_000, dailyMaxPerGroup: 3},
        groupModes: {'20002': 'mentionOnly'},
      },
    }, null, 2));

    const initial = await readChattingSettings(paths);
    assert.equal(initial.configExists, true);
    assert.deepEqual(initial.allowGroups, ['20001', '20002']);
    assert.equal(initial.chatting.mode, 'restrained');
    assert.equal(initial.embeddingManaged, true);
    assert.equal(JSON.stringify(initial).includes('secret'), false);

    const updated = await updateChattingSettings({
      chatting: {
        mode: 'natural',
        passiveListen: false,
        aliases: ['助手', '克里斯蒂娜', '助手'],
        interestPrototypes: ['一起联机', '折腾硬件'],
        quietHours: {enabled: false, start: '23:00', end: '07:00'},
        proactive: {enabled: true, allowMicroThought: true},
        groupModes: {'20001': 'lively', '20002': 'mentionOnly'},
      },
      media: {imageMode: 'fallback'},
      embedding: {enabled: true, baseUrl: 'http://127.0.0.1:8081/v1', model: 'bge-small'},
      coldPath: {enabled: true, baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3-vl-4b'},
    }, paths);

    assert.equal(updated.chatting.mode, 'natural');
    assert.equal(updated.chatting.passiveListen, false);
    assert.deepEqual(updated.chatting.aliases, ['助手', '克里斯蒂娜']);
    assert.equal(updated.chatting.quietHours.enabled, false);
    assert.equal(updated.chatting.proactive.enabled, true);
    assert.equal(updated.media.imageMode, 'fallback');

    const rawSaved = JSON.parse(await readFile(paths.configFile, 'utf8'));
    assert.equal(rawSaved.snowluma.accessToken, 'secret-token-keep');
    assert.equal(rawSaved.embedding.apiKey, 'emb-secret-keep');
    assert.equal(rawSaved.coldPath.apiKey, 'vlm-secret-keep');
    assert.equal(rawSaved.coldPath.minBatchMessages, 12);
    assert.equal(rawSaved.chatting.weights.s_interest, 2.1);
    assert.equal(rawSaved.chatting.proactive.minIdleMs, 120_000);
    assert.equal(rawSaved.chatting.proactive.dailyMaxPerGroup, 3);
    assert.equal(rawSaved.chatting.quietHours, undefined);
  });

  it('snapshots live masked diagnostics and manages L2/L3/L4 group data cleanly', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});

    let clock = new Date(2026, 11, 8, 14, 0, 0).getTime();
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      embedding: {enabled: true, baseUrl: 'http://127.0.0.1:8081/v1', model: 'qwen3-emb'},
      memory: {enabled: true, vectorDim: 64, topK: 2, minScore: 0.3, memberLazyMinMessages: 2},
      chatting: {
        mode: 'natural',
        interestPrototypes: ['打游戏'],
        proactive: {enabled: true},
        directWindowMs: 0,
        softWindowMs: 0,
      },
    }));
    const config = await loadConfig(paths);
    const enqueued: ChatMessage[] = [];
    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => enqueued.push(msg),
      hasPendingOwner: () => false,
      embeddingClient: {
        async embed(texts) {
          return texts.map(() => [0.2, 0.8, 0, 0]);
        },
      },
      now: () => clock,
    });

    const conv = makeConversationRef('group', '20001');
    try {
      // Populate L3 member card + trigger a blocked soft evaluation + a direct wake
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '阿明', selfId: '10002', messageId: 'm1', timestamp: clock,
        mentioned: false, parts: [{type: 'text', text: '晚上开黑打游戏吗'}], text: '晚上开黑打游戏吗',
      });
      clock += 1_000;
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '阿明', selfId: '10002', messageId: 'm2', timestamp: clock,
        mentioned: true, parts: [{type: 'text', text: '@机器人 来一局'}], text: '@机器人 来一局',
      });
      await coordinator.flushPending();
      await coordinator.memoryService!.observeMessage({
        conversation: conv, conversationId: 'group:20001', audience: 'group',
        senderId: '30001', senderName: '阿明', parts: [{type: 'text', text: 'ping'}], text: 'ping',
      }, true);
      await coordinator.memoryService!.memberStore.applyColdUpdates('20001', [
        {memberCode: '#u1', affinityDelta: 0.12, observations: ['夜猫子'], relationshipNote: '挺熟的朋友'},
      ]);
      await coordinator.memoryService!.memoryStore.upsertBatch('20001', [
        {kind: 'event', summary: '群友约晚上十点开黑', tags: ['游戏'], salience: 0.8, vector: [0.2, 0.8, 0, 0], modelSpace: 'qwen3-emb'},
      ]);
      await coordinator.proactiveStore!.addHooks('20001', [
        {kind: 'lore', summary: '昨晚约的开黑最后赢了吗', notBefore: clock, expiresAt: clock + 86_400_000},
      ]);
      clock += 5_000;
      await coordinator.proactiveStore!.markInitiated('20001', {
        summary: 'test opener',
        observeWindowMs: 10_000,
      });
      clock += 20_000;
      await coordinator.proactiveStore!.settleExpiredOutcomeIfDue('20001', 48 * 3_600_000);
      await coordinator.oco.applyClosureCooldown('20001', 'natural');

      const admin = new GroupAdminService({
        stateDir: paths.stateDir,
        configFile: paths.configFile,
        config,
        coordinator,
        hasPendingOwner: () => false,
        now: () => clock,
      });

      const diag = await admin.snapshotDiagnostics();
      assert.equal(diag.live, true);
      assert.equal(diag.groups.length, 1);
      assert.ok(diag.groups[0]!.proactive.silenceBackoffUntil > clock);
      assert.ok(diag.groups[0]!.oco.closureCooldownUntil > clock);
      assert.ok(diag.recentDecisions.length >= 2);
      assert.equal(JSON.stringify(diag.recentDecisions).includes('晚上开黑'), false);

      const inspected = await admin.inspectGroupMemory('20001');
      assert.equal(inspected.memories.length, 1);
      assert.equal(inspected.members.length, 1);
      assert.equal(inspected.proactive.pendingHooks.length, 1);
      assert.equal('embeddingB64' in (inspected.memories[0] as unknown as Record<string, unknown>), false);

      const memId = inspected.memories[0]!.id;
      const hookId = inspected.proactive.pendingHooks[0]!.id;

      // Update member traits, remove pending observation, clear backoff & closure cooldown, delete memory & hook
      await admin.mutateGroupMemory({
        action: 'update_member',
        groupId: '20001',
        qqId: '30001',
        affinity: 0.45,
        traits: ['爱打游戏', '夜猫子'],
        relationshipNote: '固定开黑队友',
      });
      await admin.mutateGroupMemory({
        action: 'remove_member_pending',
        groupId: '20001',
        qqId: '30001',
        trait: '夜猫子',
      });
      await admin.mutateGroupMemory({action: 'clear_proactive_backoff', groupId: '20001'});
      await admin.mutateGroupMemory({action: 'clear_closure_cooldown', groupId: '20001'});
      await admin.mutateGroupMemory({action: 'delete_memory', groupId: '20001', memoryId: memId});
      await admin.mutateGroupMemory({action: 'remove_hook', groupId: '20001', hookId});

      const afterMutate = await admin.inspectGroupMemory('20001');
      assert.equal(afterMutate.memories.length, 0);
      assert.equal(afterMutate.proactive.pendingHooks.length, 0);
      assert.equal(afterMutate.proactive.silenceBackoffUntil, 0);
      assert.equal(afterMutate.members[0]?.affinity, 0.45);
      assert.deepEqual(afterMutate.members[0]?.confirmedProfile.traits, ['爱打游戏', '夜猫子']);
      assert.equal(afterMutate.members[0]?.pendingObservations.length, 0);

      // Reset and then delete member card
      await admin.mutateGroupMemory({action: 'reset_member', groupId: '20001', qqId: '30001'});
      const afterReset = await admin.inspectGroupMemory('20001');
      assert.equal(afterReset.members[0]?.affinity, 0);
      assert.deepEqual(afterReset.members[0]?.confirmedProfile.traits, []);

      await admin.mutateGroupMemory({action: 'delete_member', groupId: '20001', qqId: '30001'});
      const afterDelete = await admin.inspectGroupMemory('20001');
      assert.equal(afterDelete.members.length, 0);

      const diagAfter = await admin.snapshotDiagnostics();
      assert.equal(diagAfter.groups[0]?.proactive.silenceBackoffUntil, 0);
      assert.equal(diagAfter.groups[0]?.oco.closureCooldownUntil, 0);
    } finally {
      await coordinator.dispose();
    }
  });

  it('enforces owner + CSRF guards on strategy, diagnostics, and memory HTTP routes', async () => {
    const routes = new Map<string, DshRoute>();
    let principalKind = 'owner';
    let ownerBusy = true;
    let restarts = 0;

    let origin = '';
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const route = routes.get(URL.parse(req.url ?? '', 'http://127.0.0.1')?.pathname ?? '');
      if (route) void route.handler(req, res);
      else res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    origin = `http://127.0.0.1:${addr.port}`;

    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({ownerQQ: '10001', allow: {groups: ['20001']}}));
    const admin = new GroupAdminService({stateDir: paths.stateDir, configFile: paths.configFile});

    const unregister = registerStrategyRoutes(
      {
        webServer: {
          getOrigin: () => origin,
          register(r) {
            routes.set(r.path, r);
            return () => routes.delete(r.path);
          },
        },
        connection: {
          admit: () => ({peer: {principal: {kind: principalKind}}}),
          requestRejection: () => undefined,
          authenticatedUrl: u => u,
        },
      },
      {
        readConfig: () => readChattingSettings(paths),
        saveConfig: settings => updateChattingSettings(settings, paths),
        restartBridge: async force => {
          if (ownerBusy && !force) return {restarted: false, ownerBusy: true};
          restarts += 1;
          return {restarted: true};
        },
        getDiagnostics: () => admin.snapshotDiagnostics(),
        inspectMemory: gid => admin.inspectGroupMemory(gid),
        mutateMemory: mutation => admin.mutateGroupMemory(mutation),
      },
    );

    try {
      const cfgGet = await fetch(origin + '/amadeus/chatting-config');
      assert.equal(cfgGet.status, 200);
      const initial = await cfgGet.json() as {chatting: {mode: string}; allowGroups: string[]};
      assert.equal(initial.chatting.mode, 'mentionOnly');

      // Missing CSRF header -> 403
      const noCsrf = await fetch(origin + '/amadeus/chatting-config', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({restartOnly: true}),
      });
      assert.equal(noCsrf.status, 403);

      // Save + restart deferred when ownerBusy
      const deferred = await fetch(origin + '/amadeus/chatting-config', {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({
          settings: {
            chatting: {
              mode: 'natural',
              passiveListen: true,
              aliases: [],
              interestPrototypes: ['聊天'],
              quietHours: {enabled: false, start: '23:30', end: '08:30'},
              proactive: {enabled: true, allowMicroThought: false},
              groupModes: {'20001': 'natural'},
            },
            media: {imageMode: 'multimodal'},
            embedding: {enabled: false, baseUrl: 'http://127.0.0.1:11434/v1', model: 'bge-small-zh-v1.5'},
            coldPath: {enabled: false, baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3-vl-8b'},
          },
          restartBridge: true,
        }),
      });
      assert.equal(deferred.status, 200);
      const deferredBody = await deferred.json() as {restarted: boolean; ownerBusy?: boolean};
      assert.equal(deferredBody.restarted, false);
      assert.equal(deferredBody.ownerBusy, true);
      assert.equal(restarts, 0);

      // Force restart executes
      const forced = await fetch(origin + '/amadeus/chatting-config', {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({restartOnly: true, forceRestart: true}),
      });
      assert.equal(forced.status, 200);
      assert.equal(restarts, 1);

      const diagRes = await fetch(origin + '/amadeus/diagnostics');
      assert.equal(diagRes.status, 200);
      const diagJson = await diagRes.json() as DiagnosticsSnapshot;
      assert.equal(diagJson.groups[0]?.groupId, '20001');

      const inspectRes = await fetch(origin + '/amadeus/memory', {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({action: 'inspect', groupId: '20001'}),
      });
      assert.equal(inspectRes.status, 200);
      const inspectJson = await inspectRes.json() as GroupMemoryInspection;
      assert.equal(inspectJson.groupId, '20001');

      // Invalid mutation payload -> 400
      const badMutate = await fetch(origin + '/amadeus/memory', {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify({action: 'unknown'}),
      });
      assert.equal(badMutate.status, 400);

      // Guest principal blocked on all routes -> 403
      principalKind = 'guest';
      assert.equal((await fetch(origin + '/amadeus/diagnostics')).status, 403);
      assert.equal((await fetch(origin + '/amadeus/memory?groupId=20001')).status, 403);
    } finally {
      unregister();
      server.close();
      server.closeAllConnections();
    }
  });
});
