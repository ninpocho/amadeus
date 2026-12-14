import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig, resolveAppPaths, type Config } from '../src/config.js';
import type { ChatMessage, PlatformMessage } from '../src/core/contracts.js';
import { makeConversationRef } from '../src/core/conversation.js';
import { ColdPathProcessor, parseColdExtractionResponse } from '../src/group/cold-path.js';
import { GroupAttentionCoordinator } from '../src/group/coordinator.js';
import { JsonGroupMemberStore } from '../src/group/member-store.js';
import {
  decodeFloat32Base64,
  encodeFloat32Base64,
  JsonGroupMemoryStore,
  prepareMemoryVector,
} from '../src/group/memory-store.js';
import { createHttpEmbeddingClient, ManagedEmbeddingClient, type EmbeddingClient } from '../src/media/embedding.js';
import { LlamaServerSupervisor } from '../src/media/llama-supervisor.js';
import {
  createHttpChatCompletionClient,
  ManagedLlamaServer,
  type ChatCompletionClient,
  type ManagedProcessLike,
} from '../src/media/local-vlm.js';
import { summarizeHandoff } from '../src/persona/handoff.js';
import { GlobalScheduler } from '../src/scheduler/global.js';
import { waitUntil } from './wait.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-phase2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('L2 JsonGroupMemoryStore', () => {
  it('encodes Float32 MRL vectors, isolates groups, deduplicates, and falls back to 2-gram across model spaces', async () => {
    const dir = await makeTempDir();
    let clock = 1_000_000;
    const store = new JsonGroupMemoryStore(dir, {vectorDim: 4, maxMemoriesPerGroup: 3, now: () => clock});

    const rawVec = [0.6, 0.8, 0, 0, 0.5, 0.5];
    const mrl = prepareMemoryVector(rawVec, 4);
    assert.equal(mrl.length, 4);
    const decoded = decodeFloat32Base64(encodeFloat32Base64(mrl));
    assert.equal(decoded.length, 4);
    assert.ok(Math.abs(decoded[0]! - 0.6) < 1e-5);

    await store.upsertBatch('20001', [
      {summary: '群友决定周六一起折腾软路由', tags: ['软路由'], vector: [1, 0, 0, 0, 0.1], modelSpace: 'qwen3-emb', salience: 0.7},
      // Near-duplicate (>0.90 cosine) merges instead of adding a second row
      {summary: '周六软路由组队开整', tags: ['OpenWrt'], vector: [0.99, 0.05, 0, 0, 0.1], modelSpace: 'qwen3-emb', salience: 0.9},
      {summary: '阿明昨天通宵通关了艾尔登法环', tags: ['游戏'], vector: [0, 1, 0, 0], modelSpace: 'qwen3-emb', salience: 0.5},
    ]);
    await store.upsertBatch('20002', [
      {summary: '二群独有秘密事件', vector: [1, 0, 0, 0], modelSpace: 'qwen3-emb', salience: 0.8},
    ]);

    const list1 = await store.list('20001');
    assert.equal(list1.length, 2);
    assert.equal(list1[0]?.salience, 0.9);
    assert.deepEqual(list1[0]?.tags, ['软路由', 'OpenWrt']);

    // Vector query in group 20001 hits soft-router memory and never leaks group 20002
    const vecSearch = await store.search('20001', '路由器怎么配', [0.95, 0.1, 0, 0], 'qwen3-emb', {
      topK: 2,
      minScore: 0.4,
    });
    assert.equal(vecSearch.hits.length, 1);
    assert.equal(vecSearch.hits[0]?.mode, 'vector');
    assert.ok(vecSearch.hits[0]?.record.summary.includes('软路由'));

    // Cross-model mismatch falls back to character 2-gram similarity
    const lexicalSearch = await store.search('20001', '艾尔登法环通宵', [1, 0, 0, 0], 'other-model', {
      topK: 2,
      minScore: 0.25,
    });
    assert.equal(lexicalSearch.hits.length, 1);
    assert.equal(lexicalSearch.hits[0]?.mode, 'lexical');
    assert.ok(lexicalSearch.hits[0]?.record.summary.includes('艾尔登法环'));

    // Zero similarity returns empty hits
    const zeroSearch = await store.search('20001', '完全不沾边的词', [0, 0, 1, 0], 'qwen3-emb', {
      topK: 2,
      minScore: 0.5,
    });
    assert.equal(zeroSearch.hits.length, 0);

    // Capacity bound evicts lowest retention score
    clock += 1000;
    await store.upsertBatch('20001', [
      {summary: '第三条记忆', vector: [0, 0, 1, 0], modelSpace: 'qwen3-emb', salience: 0.8},
      {summary: '第四条记忆', vector: [0, 0, 0, 1], modelSpace: 'qwen3-emb', salience: 0.85},
    ]);
    assert.equal((await store.list('20001')).length, 3);
    await store.flush();
  });
});

describe('L3 JsonGroupMemberStore', () => {
  it('enforces lazy creation, name tracking, multi-mention trait promotion, PII filtering, and roster budget', async () => {
    const dir = await makeTempDir();
    let clock = 2_000_000;
    const store = new JsonGroupMemberStore(dir, {
      lazyMinMessages: 3,
      secrets: ['SECRET_TOKEN_XYZ'],
      now: () => clock,
    });

    // Passers-by under lazyMinMessages without direct interaction do NOT create disk card
    await store.observeActivity('20001', '30001', '路人甲', false);
    await store.observeActivity('20001', '30001', '路人甲', false);
    assert.equal(await store.getCard('20001', '30001'), undefined);
    assert.equal(existsSync(path.join(dir, 'chatting', 'groups', '20001', 'members', '30001.json')), false);

    // Reaching lazyMinMessages creates card and tracks recentNames
    await store.observeActivity('20001', '30001', '新名字', false);
    const card = await store.getCard('20001', '30001');
    assert.ok(card);
    assert.equal(card.currentName, '新名字');
    await store.observeActivity('20001', '30001', '最新名字', true);
    const renamed = await store.getCard('20001', '30001');
    assert.deepEqual(renamed?.recentNames, ['新名字']);

    // Single observation enters Pending only; second independent batch promotes to Confirmed
    const code = await store.ensureMemberCode('20001', '30001');
    await store.applyColdUpdates('20001', [{
      memberCode: code,
      affinityDelta: 0.12,
      observations: ['喜欢折腾Linux', '手机号13800138000', 'SECRET_TOKEN_XYZ'],
      hook: '准备周末重装系统',
      relationshipNote: '聊技术很投机',
    }]);
    let updated = await store.getCard('20001', '30001');
    assert.equal(updated?.confirmedProfile.traits.length, 0);
    assert.equal(updated?.pendingObservations.length, 1); // PII & secret rejected
    assert.equal(updated?.pendingObservations[0]?.count, 1);

    clock += 600_000;
    await store.applyColdUpdates('20001', [{
      memberCode: code,
      affinityDelta: 0.1,
      observations: ['喜欢折腾Linux'],
    }]);
    updated = await store.getCard('20001', '30001');
    assert.deepEqual(updated?.confirmedProfile.traits, ['喜欢折腾Linux']);
    assert.equal(updated?.pendingObservations.length, 0);

    // Owner tag respects markOwnerInGroup and real ownerQQ
    await store.observeActivity('20001', '10001', '😅', true);
    const ownerCode = await store.ensureMemberCode('20001', '10001');
    await store.applyColdUpdates('20001', [{memberCode: ownerCode, relationshipNote: '核心维护者'}]);

    const rosterWithOwner = await store.formatPresentRoster('20001', ['10001', '30001'], {
      markOwnerInGroup: true,
      ownerId: '10001',
      ownerAllowed: true,
      maxPerMemberChars: 80,
      maxTotalChars: 350,
    });
    assert.ok(rosterWithOwner.includes(`😅(主人)${ownerCode}`));
    assert.ok(rosterWithOwner.includes(`最新名字${code}`));
    assert.equal(rosterWithOwner.includes('10001'), false);
    assert.equal(rosterWithOwner.includes('30001'), false);
    assert.ok(rosterWithOwner.length <= 350);

    const rosterWithoutOwner = await store.formatPresentRoster('20001', ['10001'], {
      markOwnerInGroup: false,
      ownerId: '10001',
      ownerAllowed: true,
    });
    assert.equal(rosterWithoutOwner.includes('(主人)'), false);
    await store.flush();
  });
});

describe('Local VLM HTTP client & ManagedLlamaServer', () => {
  it('starts llama-server lazily, reuses healthy instance, and shuts down after idle timeout', async () => {
    let healthy = false;
    let kills = 0;
    let spawns = 0;
    let exitListener: ((code: number | null) => void) | undefined;
    const fakeProc: ManagedProcessLike = {
      get killed() { return kills > 0; },
      get exitCode() { return kills > 0 ? 0 : null; },
      kill() {
        kills++;
        healthy = false;
        exitListener?.(0);
        return true;
      },
      once(event, listener) {
        if (event === 'exit') exitListener = listener as (code: number | null) => void;
      },
    };

    const httpClient = createHttpChatCompletionClient(
      {baseUrl: 'http://127.0.0.1:8080/v1', apiKey: '', model: 'qwen3-vl-8b', timeoutMs: 5000},
      async () => new Response(JSON.stringify({choices: [{message: {content: '{"ok":true}'}}]}), {status: 200}),
    );

    const server = new ManagedLlamaServer(
      {
        enabled: true,
        executablePath: 'F:\\llm\\bin\\llama-server.exe',
        modelPath: 'F:\\llm\\models\\qwen3-vl-8b.gguf',
        mmprojPath: '',
        port: 8080,
        ctxSize: 4096,
        gpuLayers: 99,
        threads: 8,
        idleTimeoutMs: 40,
        startupTimeoutMs: 2000,
      },
      httpClient,
      {
        exists: () => true,
        pollIntervalMs: 10,
        fetchImpl: async () => new Response(JSON.stringify({status: healthy ? 'ok' : 'loading'}), {status: healthy ? 200 : 503}),
        spawnProcess: () => {
          spawns++;
          setTimeout(() => { healthy = true; }, 20);
          return fakeProc;
        },
      },
    );

    const out = await server.complete([{role: 'user', content: 'hi'}], {jsonMode: true}, AbortSignal.timeout(5000));
    assert.equal(out, '{"ok":true}');
    assert.equal(spawns, 1);
    assert.equal(kills, 0);

    // Wait past 40ms idleTimeoutMs -> child process terminates automatically to release VRAM
    await waitUntil(() => kills === 1);
    await server.dispose();
  });

  it('warms up managed embedding llama-server with --embedding --pooling last and keeps resident until dispose', async () => {
    let healthy = false;
    let kills = 0;
    let capturedArgs: readonly string[] = [];
    let exitListener: ((code: number | null) => void) | undefined;
    const fakeProc: ManagedProcessLike = {
      get killed() { return kills > 0; },
      get exitCode() { return kills > 0 ? 0 : null; },
      kill() {
        kills++;
        healthy = false;
        exitListener?.(0);
        return true;
      },
      once(event, listener) {
        if (event === 'exit') exitListener = listener as (code: number | null) => void;
      },
    };

    const httpClient = createHttpEmbeddingClient(
      {baseUrl: 'http://127.0.0.1:8081/v1', apiKey: '', model: 'Qwen3-Embedding-0.6B', timeoutMs: 5000},
      async () => new Response(JSON.stringify({data: [{index: 0, embedding: [1, 0, 0]}]}), {status: 200}),
    );

    const managed = new ManagedEmbeddingClient(
      {
        enabled: true,
        executablePath: 'F:\\llm\\bin\\llama-server.exe',
        modelPath: 'F:\\llm\\models\\qwen3-embedding-0.6b\\Qwen3-Embedding-0.6B-Q8_0.gguf',
        port: 8081,
        ctxSize: 2048,
        gpuLayers: 99,
        threads: 8,
        pooling: 'last',
        idleTimeoutMs: 0,
        startupTimeoutMs: 2000,
      },
      httpClient,
      {
        exists: () => true,
        pollIntervalMs: 10,
        fetchImpl: async () => new Response(JSON.stringify({status: healthy ? 'ok' : 'loading'}), {status: healthy ? 200 : 503}),
        spawnProcess: (_cmd, args) => {
          capturedArgs = args;
          setTimeout(() => { healthy = true; }, 15);
          return fakeProc;
        },
      },
    );

    managed.warmup();
    await waitUntil(() => healthy);
    assert.ok(capturedArgs.includes('--embedding'));
    assert.ok(capturedArgs.includes('--pooling'));
    assert.ok(capturedArgs.includes('last'));
    assert.equal(capturedArgs.includes('--jinja'), false);

    const vecs = await managed.embed(['hello'], AbortSignal.timeout(2000));
    assert.equal(vecs.length, 1);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(kills, 0); // idleTimeoutMs=0 stays resident while bridge runs

    await managed.dispose();
    assert.equal(kills, 1);
  });

  it('prevents orphan spawn when disposed during health check, isolates caller abort, and awaits child exit on dispose', async () => {
    // 1. Dispose during initial isHealthy() must NOT spawn a child process
    let spawnCount1 = 0;
    let resolveHealth!: (res: Response) => void;
    const sup1 = new LlamaServerSupervisor(
      {
        executablePath: 'llama-server.exe',
        modelPath: 'model.gguf',
        port: 18081,
        ctxSize: 2048,
        gpuLayers: 99,
        threads: 4,
        idleTimeoutMs: 0,
        startupTimeoutMs: 2000,
      },
      {
        exists: () => true,
        pollIntervalMs: 10,
        fetchImpl: () => new Promise<Response>(resolve => { resolveHealth = resolve; }),
        spawnProcess: () => {
          spawnCount1++;
          throw new Error('must not spawn after dispose');
        },
      },
    );
    const ensurePromise = sup1.ensureRunning(AbortSignal.timeout(2000));
    await waitUntil(() => Boolean(resolveHealth));
    const disposePromise1 = sup1.dispose();
    resolveHealth(new Response('not ready', {status: 503}));
    await assert.rejects(() => ensurePromise);
    await disposePromise1;
    assert.equal(spawnCount1, 0);

    // 2. Caller A aborting during startup must not kill shared startup for Caller B; dispose() must wait for delayed exit
    let healthy = false;
    let spawnCount2 = 0;
    let exited = false;
    let exitListener: ((code: number | null) => void) | undefined;
    let killedFlag = false;
    const fakeProc: ManagedProcessLike = {
      get killed() { return killedFlag; },
      get exitCode() { return exited ? 0 : null; },
      kill() {
        killedFlag = true;
        healthy = false;
        setTimeout(() => {
          exited = true;
          exitListener?.(0);
        }, 30);
        return true;
      },
      once(event, listener) {
        if (event === 'exit') exitListener = listener as (code: number | null) => void;
      },
    };
    const sup2 = new LlamaServerSupervisor(
      {
        executablePath: 'llama-server.exe',
        modelPath: 'model.gguf',
        port: 18082,
        ctxSize: 2048,
        gpuLayers: 99,
        threads: 4,
        idleTimeoutMs: 0,
        startupTimeoutMs: 2000,
      },
      {
        exists: () => true,
        pollIntervalMs: 10,
        stopTimeoutMs: 1000,
        fetchImpl: async () => new Response(JSON.stringify({status: healthy ? 'ok' : 'loading'}), {status: healthy ? 200 : 503}),
        spawnProcess: () => {
          spawnCount2++;
          setTimeout(() => { healthy = true; }, 45);
          return fakeProc;
        },
      },
    );

    const callerA = new AbortController();
    const waitA = sup2.ensureRunning(callerA.signal);
    const waitB = sup2.ensureRunning(AbortSignal.timeout(2000));
    await waitUntil(() => spawnCount2 === 1);
    callerA.abort(new Error('caller-a-cancelled'));
    await assert.rejects(() => waitA, /caller-a-cancelled/);
    await waitB;
    assert.equal(spawnCount2, 1);
    assert.equal(killedFlag, false);

    // dispose() must await delayed child exit before resolving
    await sup2.dispose();
    assert.equal(killedFlag, true);
    assert.equal(exited, true);
  });
});

describe('ColdPathProcessor & Phase 2 coordinator integration', () => {
  it('parses fenced extraction JSON, feeds L2/L3 while preserving backlog on errors, and injects hot-path memory once', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      embedding: {enabled: true, baseUrl: 'http://127.0.0.1:8081/v1', model: 'qwen3-emb'},
      memory: {enabled: true, vectorDim: 64, topK: 2, minScore: 0.35, memberLazyMinMessages: 2},
      coldPath: {enabled: true, minBatchMessages: 4, maxBatchMessages: 10, flushIntervalMs: 60_000},
      chatting: {
        mode: 'lively',
        markOwnerInGroup: true,
        interestPrototypes: ['我们聊游戏和架构'],
        softWindowMs: 0,
        directWindowMs: 0,
      },
    }));
    const config: Config = await loadConfig(paths);

    // Verify fenced JSON parser
    const parsedFenced = parseColdExtractionResponse('```json\n{"memories":[{"kind":"slang","summary":"测试"}],"memberUpdates":[]}\n```');
    assert.equal(parsedFenced?.memories[0]?.summary, '测试');

    let embedCalls = 0;
    const embeddingClient: EmbeddingClient = {
      async embed(texts) {
        embedCalls++;
        return texts.map(t => {
          if (t.includes('软路由') || t.includes('OpenWrt')) return [0.95, 0.1, 0, 0, 0.2];
          if (t.includes('游戏')) return [0.4, 0.85, 0, 0, 0];
          return [0, 0, 1, 0, 0];
        });
      },
    };

    let failCold = true;
    const coldPrompts: string[] = [];
    const chatClient: ChatCompletionClient = {
      async complete(messages) {
        const userMsg = messages.find(m => m.role === 'user')?.content ?? '';
        coldPrompts.push(userMsg);
        if (failCold) throw new Error('cold server offline');
        return JSON.stringify({
          memories: [{kind: 'event', summary: '群友周末打算用 OpenWrt 刷软路由', tags: ['软路由'], salience: 0.8}],
          memberUpdates: [
            {memberCode: '#u1', affinityDelta: 0.15, observations: ['经常研究软路由'], hook: '周末折腾OpenWrt'},
          ],
        });
      },
    };

    const delivered: ChatMessage[] = [];
    const scheduler = new GlobalScheduler(10, async msg => {
      delivered.push(coordinator.prepareForRun(msg));
    }, {coalesceGroup: true});
    scheduler.setAvailable(true);

    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => scheduler.enqueue(msg),
      hasPendingOwner: () => false,
      embeddingClient,
      chatClient,
      secrets: ['TOP_SECRET_KEY'],
    });

    const groupConv = makeConversationRef('group', '20001');
    const makeGroupMsg = (senderId: string, senderName: string, text: string, id: string, mentioned = false): PlatformMessage => ({
      conversation: groupConv,
      conversationId: 'group:20001',
      senderId,
      senderName,
      selfId: '10002',
      messageId: id,
      mentioned,
      parts: [{type: 'text', text}],
      text,
    });

    try {
      // 1. Feed messages including sensitive phone & secret; initial cold batch fails -> backlog stays intact
      coordinator.handlePlatformMessage(makeGroupMsg('30001', '阿明', '周末刷 OpenWrt 软路由 TOP_SECRET_KEY 联系 13800138000', 'c1'));
      coordinator.handlePlatformMessage(makeGroupMsg('30001', '阿明', '看看这个软路由插件', 'c2'));
      coordinator.handlePlatformMessage(makeGroupMsg('10001', '😅', '我也想折腾一下软路由', 'c3'));
      coordinator.handlePlatformMessage(makeGroupMsg('10001', '😅', '回头看看哪个版本稳', 'c3b'));
      coordinator.handlePlatformMessage(makeGroupMsg('30001', '阿明', '先拉个清单', 'c4'));
      await coordinator.memoryService!.flush();

      // Cold path ran and failed; retry when server is back online
      await waitUntil(() => coldPrompts.length >= 1);
      assert.equal(coldPrompts[0]?.includes('TOP_SECRET_KEY'), false);
      assert.equal(coldPrompts[0]?.includes('13800138000'), false);
      assert.equal(coldPrompts[0]?.includes('#u1'), true);

      failCold = false;
      const ok = await coordinator.memoryService!.coldPath!.flushGroup('20001');
      assert.equal(ok, true);

      // Run a second cold update for trait promotion -> #u1 trait promotes to Confirmed
      await coordinator.memoryService!.memberStore.applyColdUpdates('20001', [
        {memberCode: '#u1', observations: ['经常研究软路由']},
      ]);

      // 2. Now soft-wake message arrives mentioning 软路由 -> hot path embeds ONCE, reuses vector for s_memory + L2 hits
      const embedBeforeWake = embedCalls;
      delivered.length = 0;
      coordinator.handlePlatformMessage(makeGroupMsg('30001', '阿明', 'OpenWrt 软路由固件选哪个版本比较好？', 'w1'));
      await coordinator.flushPending();
      await waitUntil(() => delivered.length === 1);

      // Single embedding call for the batch message (prototypes cached in memory on earlier turns)
      assert.ok(embedCalls - embedBeforeWake <= 3);
      const promptText = delivered[0]!.text;
      assert.ok(promptText.includes('【相关群聊记忆】'));
      assert.ok(promptText.includes('群友周末打算用 OpenWrt 刷软路由'));
      assert.ok(promptText.includes('【在场群友印象】'));
      assert.ok(promptText.includes('阿明#u1：经常研究软路由'));
      assert.ok(promptText.includes('😅(主人)#u2'));

      // 3. Verify summarizeHandoff cleanly strips Phase 2 【相关群聊记忆】 & 【在场群友印象】 sections
      const handoff = summarizeHandoff(
        {
          type: 'session/snapshot',
          sessionId: 's1',
          records: [{
            type: 'user/message',
            data: {
              source: {kind: 'user'},
              content: [{
                type: 'text',
                text: `如需向群内回复，请调用 qq_send_message（凭据为 ama_${'0'.repeat(48)}）；请按提示处理。\n群消息：${promptText}`,
              }],
            },
          }],
        },
        true,
        [],
      );
      assert.ok(handoff.includes('OpenWrt 软路由固件选哪个版本比较好？'));
      assert.equal(handoff.includes('【相关群聊记忆】'), false);
      assert.equal(handoff.includes('【在场群友印象】'), false);
    } finally {
      await coordinator.dispose();
      scheduler.setAvailable(false);
    }
  });

  it('skips non-direct memory/coldPath ingestion when chatting.passiveListen is false', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      memory: {enabled: true, memberLazyMinMessages: 1},
      coldPath: {enabled: true, minBatchMessages: 4, flushIntervalMs: 60_000},
      chatting: {passiveListen: false, mode: 'mentionOnly'},
    }));
    const config = await loadConfig(paths);
    const enqueued: ChatMessage[] = [];
    const coldSeen: string[] = [];

    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => enqueued.push(msg),
      hasPendingOwner: () => false,
      chatClient: {
        async complete(msgs) {
          coldSeen.push(msgs[1]?.content ?? '');
          return '{"memories":[],"memberUpdates":[]}';
        },
      },
    });
    const groupConv = makeConversationRef('group', '20001');
    try {
      coordinator.handlePlatformMessage({
        conversation: groupConv, conversationId: 'group:20001',
        senderId: '30001', senderName: '路人', selfId: '10002', messageId: 'p1',
        mentioned: false, parts: [{type: 'text', text: '普通聊天'}], text: '普通聊天',
      });
      await coordinator.memoryService!.flush();
      assert.equal(enqueued.length, 0);
      assert.equal(await coordinator.memoryService!.memberStore.getCard('20001', '30001'), undefined);
      assert.equal(existsSync(path.join(paths.stateDir, 'chatting', 'groups', '20001', 'cold-backlog.json')), false);

      // Direct @ still enters queue and gets observed
      coordinator.handlePlatformMessage({
        conversation: groupConv, conversationId: 'group:20001',
        senderId: '30001', senderName: '路人', selfId: '10002', messageId: 'd1',
        mentioned: true, parts: [{type: 'text', text: '问一下'}], text: '问一下',
      });
      await coordinator.memoryService!.flush();
      assert.equal(enqueued.length, 1);
      assert.ok(await coordinator.memoryService!.memberStore.getCard('20001', '30001'));
      assert.equal(coldSeen.length, 0);
    } finally {
      await coordinator.dispose();
    }
  });

  it('catches async spawn error events without crashing the process', async () => {
    const server = new ManagedLlamaServer(
      {
        enabled: true,
        executablePath: 'F:\\llm\\bin\\llama-server.exe',
        modelPath: 'F:\\llm\\models\\qwen3-vl-8b.gguf',
        mmprojPath: '',
        port: 8089,
        ctxSize: 4096,
        gpuLayers: 99,
        threads: 8,
        idleTimeoutMs: 5000,
        startupTimeoutMs: 1000,
      },
      {async complete() { return '{}'; }},
      {
        exists: () => true,
        pollIntervalMs: 10,
        fetchImpl: async () => new Response('', {status: 503}),
        spawnProcess: () => {
          const emitter = Object.assign(new EventEmitter(), {
            killed: false,
            exitCode: null as number | null,
            kill: () => true,
          });
          setTimeout(() => emitter.emit('error', Object.assign(new Error('spawn EACCES'), {code: 'EACCES'})), 15);
          return emitter;
        },
      },
    );

    await assert.rejects(
      () => server.complete([{role: 'user', content: 'test'}], {}, AbortSignal.timeout(2000)),
      (err: unknown) => err instanceof Error && 'reason' in err && (err as {reason: string}).reason === 'permission_denied',
    );
    await server.dispose();
  });

  it('preserves cold backlog across persistence failures, head trimming during active inference, and restart sweeps', async () => {
    const dir = await makeTempDir();
    let failPersist = true;
    const fakeMemoryStore = new JsonGroupMemoryStore(dir, {vectorDim: 64});
    const throwingMemoryStore = {
      search: fakeMemoryStore.search.bind(fakeMemoryStore),
      list: fakeMemoryStore.list.bind(fakeMemoryStore),
      flush: fakeMemoryStore.flush.bind(fakeMemoryStore),
      async upsertBatch(groupId: string, drafts: Parameters<JsonGroupMemoryStore['upsertBatch']>[1]) {
        if (failPersist) throw new Error('disk full');
        return fakeMemoryStore.upsertBatch(groupId, drafts);
      },
    };
    const memberStore = new JsonGroupMemberStore(dir);

    let releaseComplete!: () => void;
    let completeStarted = false;
    const completeGate = new Promise<void>(resolve => { releaseComplete = resolve; });
    const processor = new ColdPathProcessor(dir, {
      config: {minBatchMessages: 3, maxBatchMessages: 3, flushIntervalMs: 60_000},
      maxBacklogPerGroup: 5,
      memoryStore: throwingMemoryStore,
      memberStore,
      hasPendingOwner: () => false,
      chatClient: {
        async complete() {
          completeStarted = true;
          await completeGate;
          return JSON.stringify({memories: [{summary: '测试记忆', salience: 0.7}], memberUpdates: []});
        },
      },
    });

    // 1. Persistence error must NOT drop processed items from cold-backlog.json
    await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm1', timestamp: 1000});
    await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm2', timestamp: 1001});
    const flushPromise = processor.flushGroup('20001');
    await waitUntil(() => completeStarted);

    // Overflow backlog while inference is running so head items get trimmed!
    await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm3', timestamp: 1002});
    await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm4', timestamp: 1003});
    await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm5', timestamp: 1004});
    await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm6', timestamp: 1005});
    releaseComplete();

    assert.equal(await flushPromise, false); // upsertBatch failed -> false
    const backlogPath = path.join(dir, 'chatting', 'groups', '20001', 'cold-backlog.json');
    const afterFail = JSON.parse(await readFile(backlogPath, 'utf8')) as {items: Array<{text: string}>};
    assert.deepEqual(afterFail.items.map(i => i.text), ['m2', 'm3', 'm4', 'm5', 'm6']);

    // 2. Retry succeeds with seq-based removal: m2 is removed (<= m3's seq when batch was [m1,m2]? Now batch is [m2,m3,m4]),
    // and newly enqueued messages m5, m6 MUST NOT be accidentally deleted!
    failPersist = false;
    assert.equal(await processor.flushGroup('20001'), true);
    const afterOk = JSON.parse(await readFile(backlogPath, 'utf8')) as {items: Array<{text: string}>};
    assert.deepEqual(afterOk.items.map(i => i.text), ['m5', 'm6']);
    await processor.dispose();

    // 3. Quiet group with pre-existing old backlog on disk is swept after process restart
    const quietGroupDir = path.join(dir, 'chatting', 'groups', '20099');
    await mkdir(quietGroupDir, {recursive: true});
    const oldTs = Date.now() - 120_000;
    await writeFile(path.join(quietGroupDir, 'cold-backlog.json'), JSON.stringify({
      version: 1,
      items: [
        {memberCode: '#u1', displayName: 'Q', text: 'q1', timestamp: oldTs},
        {memberCode: '#u1', displayName: 'Q', text: 'q2', timestamp: oldTs + 1000},
        {memberCode: '#u1', displayName: 'Q', text: 'q3', timestamp: oldTs + 2000},
        {memberCode: '#u1', displayName: 'Q', text: 'q4', timestamp: oldTs + 3000},
      ],
    }));

    let sweptQuietGroup = false;
    const restarted = new ColdPathProcessor(dir, {
      config: {minBatchMessages: 16, maxBatchMessages: 16, flushIntervalMs: 60_000},
      memoryStore: new JsonGroupMemoryStore(dir, {vectorDim: 64}),
      memberStore: new JsonGroupMemberStore(dir),
      hasPendingOwner: () => false,
      chatClient: {
        async complete(msgs) {
          if (msgs[1]?.content.includes('q4')) sweptQuietGroup = true;
          return '{"memories":[],"memberUpdates":[]}';
        },
      },
    });
    restarted.start();
    await waitUntil(() => sweptQuietGroup);
    await restarted.dispose();
  });

  it('tolerantly parses thinking blocks, null fields, normalized codes, clamped bounds, and drops single bad entries', () => {
    const raw = [
      '<think>思考草稿：{"tmp": 123}</think>',
      '```json',
      JSON.stringify({
        memories: [
          {kind: 'unknown-kind', summary: '群友聊起周末去爬山', tags: null, salience: 0},
          {kind: 'fact', summary: '   ', tags: ['空摘要']},
          null,
        ],
        memberUpdates: [
          {memberCode: 'u1', affinityDelta: 0.9, observations: ['早睡早起', '', null], relationshipNote: null, hook: null},
          {memberCode: 'invalid-user', affinityDelta: 0.1},
        ],
        hooks: [
          {kind: 'callback', targetMemberCode: null, summary: '问问周末爬山累不累', delayHours: 200, ttlHours: 1},
          {kind: 'lore', targetMemberCode: 'u2', summary: '群里的咖啡豆推荐', delayHours: null, ttlHours: null},
          {kind: 'lore', summary: ''},
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseColdExtractionResponse(raw);
    assert.ok(parsed);
    assert.equal(parsed.memories.length, 1);
    assert.equal(parsed.memories[0]?.kind, 'event');
    assert.equal(parsed.memories[0]?.salience, 0.05);

    assert.equal(parsed.memberUpdates.length, 1);
    assert.equal(parsed.memberUpdates[0]?.memberCode, '#u1');
    assert.equal(parsed.memberUpdates[0]?.affinityDelta, 0.3);
    assert.deepEqual(parsed.memberUpdates[0]?.observations, ['早睡早起']);
    assert.equal(parsed.memberUpdates[0]?.relationshipNote, undefined);

    assert.equal(parsed.hooks.length, 2);
    assert.equal(parsed.hooks[0]?.targetMemberCode, undefined);
    assert.equal(parsed.hooks[0]?.delayHours, 96);
    assert.equal(parsed.hooks[0]?.ttlHours, 4);
    assert.equal(parsed.hooks[1]?.targetMemberCode, '#u2');

    // Unrelated JSON without expected extraction keys must still be rejected
    assert.equal(parseColdExtractionResponse('{"status":"ok"}'), undefined);
  });

  it('applies 5m/15m backoff and skips poison batch after 3 invalid_json failures while keeping backlog on LLM errors', async () => {
    const dir = await makeTempDir();
    let clock = 1_700_000_000_000;
    let mode: 'invalid' | 'throw' | 'ok' = 'invalid';
    let calls = 0;

    const memoryStore = new JsonGroupMemoryStore(dir, {vectorDim: 64, now: () => clock});
    const memberStore = new JsonGroupMemberStore(dir, {now: () => clock});
    const processor = new ColdPathProcessor(dir, {
      config: {minBatchMessages: 2, maxBatchMessages: 2, flushIntervalMs: 300_000},
      memoryStore,
      memberStore,
      hasPendingOwner: () => false,
      chatClient: {
        async complete() {
          calls += 1;
          if (mode === 'invalid') return 'not valid json at all';
          if (mode === 'throw') throw new Error('vlm offline');
          return JSON.stringify({memories: [{summary: '后续正常消息'}], memberUpdates: []});
        },
      },
      now: () => clock,
    });

    try {
      // Seed 3 messages: batch 1 takes [m1, m2]; m3 stays behind poison batch
      await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm1', timestamp: clock});
      clock += 1_000;
      await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm2', timestamp: clock});
      await waitUntil(() => calls === 1);

      // Enqueue m3 at +1m during 5m backoff -> must NOT call LLM again before 5m elapses
      clock += 60_000;
      await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm3', timestamp: clock});
      await processor.sweepDueGroups();
      await processor.flush();
      assert.equal(calls, 1);

      // Advance past 5m -> invalid_json #2 triggers 15m backoff
      clock += 240_000;
      await processor.sweepDueGroups();
      await waitUntil(() => calls === 2);

      // 10m later (< 15m backoff) -> still suppressed
      clock += 600_000;
      await processor.sweepDueGroups();
      await processor.flush();
      assert.equal(calls, 2);

      // +5m more (total 15m) -> invalid_json #3 hits POISON_INVALID_JSON_LIMIT -> consumes [m1, m2] poison batch!
      clock += 300_000;
      await processor.sweepDueGroups();
      await waitUntil(() => calls === 3);

      const backlogPath = path.join(dir, 'chatting', 'groups', '20001', 'cold-backlog.json');
      await waitUntil(async () => {
        const afterPoison = JSON.parse(await readFile(backlogPath, 'utf8')) as {items: Array<{text: string}>};
        return afterPoison.items.length === 1 && afterPoison.items[0]?.text === 'm3';
      });

      // Next batch [m3, m4]: transient LLM errors NEVER trigger poison skip, even after 4 failures
      mode = 'throw';
      await processor.enqueueMessage('20001', {memberCode: '#u1', displayName: 'A', text: 'm4', timestamp: clock});
      await waitUntil(() => calls === 4);
      for (const waitMs of [300_000, 900_000, 1_800_000]) {
        clock += waitMs;
        await processor.sweepDueGroups();
        await processor.flush();
      }
      assert.equal(calls, 7);
      const keptAfterThrow = JSON.parse(await readFile(backlogPath, 'utf8')) as {items: Array<{text: string}>};
      assert.deepEqual(keptAfterThrow.items.map(i => i.text), ['m3', 'm4']);

      // Server recovers -> batch [m3, m4] succeeds once backoff expires
      mode = 'ok';
      clock += 1_800_000;
      await processor.sweepDueGroups();
      await waitUntil(() => calls === 8);
      await waitUntil(async () => (await memoryStore.list('20001')).length === 1);
    } finally {
      await processor.dispose();
    }
  });
});
