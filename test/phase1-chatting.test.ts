import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig, resolveAppPaths, type Config } from '../src/config.js';
import type { ChatMessage, PlatformMessage } from '../src/core/contracts.js';
import { makeConversationRef } from '../src/core/conversation.js';
import { GroupBatcher } from '../src/group/batcher.js';
import { calibrateWakeWeights, parseCalibrationJsonl } from '../src/group/calibration.js';
import { GroupAttentionCoordinator } from '../src/group/coordinator.js';
import {
  computePaceFit,
  extractWakeFeatures,
  scoreWakeFeatures,
  type WakeFeatures,
} from '../src/group/features.js';
import {
  classifyClosureSignal,
  isFishBurst,
  isJunkMessage,
  isQuietHours,
  isSpamOrCommand,
  looksUnfinished,
  matchesAlias,
} from '../src/group/guards.js';
import { GroupOcoController, resolveEffectiveMode } from '../src/group/oco.js';
import { hasRecentImageReference, PassiveGroupBuffer } from '../src/group/passive-buffer.js';
import { applyGroupRoutingContext } from '../src/group/prompt-routing.js';
import { classifyPlatformMessage } from '../src/input/normalize.js';
import { coalesceGroupMessages } from '../src/scheduler/global.js';
import {
  cosineSimilarity,
  createHttpEmbeddingClient,
  PrototypeVectorCache,
  type EmbeddingClient,
} from '../src/media/embedding.js';
import { summarizeHandoff } from '../src/persona/handoff.js';
import { GlobalScheduler } from '../src/scheduler/global.js';
import { waitUntil } from './wait.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-phase1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('HTTP Embedding client & prototype cache', () => {
  it('calls /embeddings, sorts indexed results, normalizes vectors, and caches prototypes', async () => {
    let calls = 0;
    const client = createHttpEmbeddingClient(
      {
        baseUrl: 'http://127.0.0.1:11434/v1/',
        apiKey: 'emb-secret',
        model: 'bge-small-zh-v1.5',
        timeoutMs: 2000,
      },
      async (input, init) => {
        calls++;
        assert.equal(String(input), 'http://127.0.0.1:11434/v1/embeddings');
        assert.equal((init?.headers as Record<string, string>)?.authorization, 'Bearer emb-secret');
        return new Response(JSON.stringify({
          data: [
            {index: 1, embedding: [0, 3]},
            {index: 0, embedding: [4, 0]},
          ],
        }), {status: 200});
      },
    );

    const cache = new PrototypeVectorCache(client);
    const signal = AbortSignal.timeout(3000);
    const first = await cache.get(['原型A', '原型B'], signal);
    const second = await cache.get(['原型A', '原型B'], signal);

    assert.equal(calls, 1);
    assert.deepEqual(first, [[1, 0], [0, 1]]);
    assert.deepEqual(second, first);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  });

  it('does not serve stale vectors after an embed failure for a new same-length key', async () => {
    let shouldFail = false;
    let calls = 0;
    const cache = new PrototypeVectorCache({
      async embed(texts) {
        calls++;
        if (shouldFail) throw new Error('transient embed failure');
        return texts.map(t => (t.startsWith('新') ? [0, 1] : [1, 0]));
      },
    });
    const signal = AbortSignal.timeout(3000);

    const oldVecs = await cache.get(['旧A', '旧B'], signal);
    assert.deepEqual(oldVecs, [[1, 0], [1, 0]]);
    assert.equal(calls, 1);

    // Same-length new key fails transiently -> must NOT bind oldVecs to the new key
    shouldFail = true;
    await assert.rejects(() => cache.get(['新A', '新B'], signal), /transient embed failure/);
    assert.equal(calls, 2);

    // Subsequent call for the new key must retry embedding and return fresh vectors
    shouldFail = false;
    const newVecs = await cache.get(['新A', '新B'], signal);
    assert.equal(calls, 3);
    assert.deepEqual(newVecs, [[0, 1], [0, 1]]);
  });
});

describe('Passive buffer, zero-cost guards, and batcher', () => {
  it('detects junk, spam commands, unfinished fragments, quiet hours, aliases, and fish bursts', () => {
    assert.equal(isJunkMessage('666'), true);
    assert.equal(isJunkMessage('哈哈哈'), true);
    assert.equal(isJunkMessage('今晚吃什么拉面好'), false);

    assert.equal(isSpamOrCommand('#签到'), true);
    assert.equal(isSpamOrCommand('/help'), true);
    assert.equal(isSpamOrCommand('普通聊天'), false);

    assert.equal(looksUnfinished('等一下'), true);
    assert.equal(looksUnfinished('其实吧，'), true);
    assert.equal(looksUnfinished('我先走了。'), false);

    assert.equal(matchesAlias('助手你看看这个', ['红莉栖', '助手']), true);
    assert.equal(classifyClosureSignal('先睡了晚安'), 'farewell');
    assert.equal(classifyClosureSignal('嗯嗯好的'), 'ack');

    const night = new Date(2026, 11, 5, 2, 15, 0).getTime();
    const day = new Date(2026, 11, 5, 14, 15, 0).getTime();
    assert.equal(isQuietHours(night, {start: '23:30', end: '08:30'}), true);
    assert.equal(isQuietHours(day, {start: '23:30', end: '08:30'}), false);

    const buffer = new PassiveGroupBuffer({now: () => 1_000_000});
    for (const sender of ['50001', '50002', '50003']) {
      for (let i = 0; i < 3; i++) {
        buffer.recordMessage({
          conversationId: 'group:20001', audience: 'group',
          senderId: sender, senderName: `bot-${sender}`, messageId: `${sender}-${i}`,
          parts: [{type: 'text', text: '签到成功'}], text: '签到成功', timestamp: 1_000_000,
        });
      }
    }
    assert.equal(isFishBurst(buffer.recent('group:20001')), true);

    // 10-minute traffic volume exceeds 40-entry context limit cleanly (largeGroupMessageThreshold = 60 works)
    const highTraffic = new PassiveGroupBuffer({maxEntriesPerGroup: 40, now: () => 2_000_000});
    for (let i = 0; i < 65; i++) {
      highTraffic.recordMessage({
        conversationId: 'group:20001', audience: 'group',
        senderId: '30001', senderName: '刷屏人', messageId: `f-${i}`,
        parts: [{type: 'text', text: `消息${i}`}], text: `消息${i}`, timestamp: 1_900_000 + i * 1000,
      });
    }
    assert.equal(highTraffic.recent('group:20001').length, 40);
    assert.equal(highTraffic.countSince('group:20001', 10 * 60_000), 65);
    assert.equal(resolveEffectiveMode('lively', highTraffic.countSince('group:20001', 10 * 60_000), 60), 'natural');

    const ctxBuf = new PassiveGroupBuffer({now: () => 3_000_000});
    ctxBuf.recordMessage({
      conversationId: 'group:20001', audience: 'group',
      senderId: '30001', senderName: '😅', messageId: 'mention-1', mentioned: true,
      parts: [{type: 'text', text: '全新升级了'}], text: '全新升级了', timestamp: 2_999_000,
    });
    assert.equal(ctxBuf.formatContext('group:20001'), '- 😅 @我：全新升级了');
  });

  it('batches rapid bursts with OR-union wakeup signals and extends soft wait for unfinished lines', () => {
    let clock = 10_000;
    const batcher = new GroupBatcher({directWindowMs: 2000, softWindowMs: 5000, now: () => clock});

    assert.equal(batcher.push({
      message: {
        conversationId: 'group:20001', audience: 'group',
        senderId: '30001', senderName: '阿明', messageId: 'm1',
        parts: [{type: 'text', text: '那个，'}], text: '那个，',
      },
      direct: false, softEligible: true, arrivedAt: clock,
    }), undefined);

    // Unfinished soft line uses 5000 + 3000 = 8000ms
    assert.equal(batcher.nextDeadline(), 18_000);

    // Direct @ arrives at +1000ms -> shortens bucket deadline to directWindowMs (11_000 + 2_000 = 13_000)
    clock = 11_000;
    batcher.push({
      message: {
        conversationId: 'group:20001', audience: 'group',
        senderId: '30001', senderName: '阿明', messageId: 'm2', mentioned: true,
        parts: [{type: 'text', text: '帮我看看这个'}], text: '帮我看看这个',
      },
      direct: true, softEligible: false, arrivedAt: clock,
    });
    assert.equal(batcher.nextDeadline(), 13_000);

    clock = 13_000;
    const flushed = batcher.flushDue(clock);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]?.hasDirect, true);
    assert.equal(flushed[0]?.merged.mentioned, true);
    assert.ok(flushed[0]?.merged.text.includes('[阿明 @我] 帮我看看这个'));
  });
});

describe('9-dim WakeFeatures & OCO frequency controller', () => {
  it('computes inverted-U pace fit and scores multi-prototype interest & continuity', () => {
    const slow = computePaceFit(0.1);
    const sweet = computePaceFit(4);
    const spam = computePaceFit(30);
    assert.ok(sweet > slow && sweet > spam);

    const buffer = new PassiveGroupBuffer({now: () => 100_000});
    buffer.recordMessage({
      conversationId: 'group:20001', audience: 'group',
      senderId: '30001', senderName: '阿明', messageId: 'a1',
      parts: [{type: 'text', text: '刚才说Docker代理'}], text: '刚才说Docker代理', timestamp: 90_000,
    });
    buffer.recordBotReply('group:20001', '试试改 host 网络', 95_000);

    const features = extractWakeFeatures({
      text: '我试了，还是报连不上怎么破？',
      senderIds: ['30001'],
      recentEntries: buffer.recent('group:20001'),
      nowMs: 100_000,
      messageEmbedding: [1, 0],
      interestEmbeddings: [[0.95, 0.05]],
      questionEmbeddings: [[0.8, 0.2]],
      groupEmaEmbedding: [0.9, 0.1],
      lastBotReplyAt: 95_000,
      lastBotTargetSenders: new Set(['30001']),
    });
    assert.ok(features.s_interest > 0.9);
    assert.ok(features.u_continuity > 0.8);
    assert.ok(features.u_question > 0.6);

    const scored = scoreWakeFeatures(features);
    assert.ok(scored.probability > 0.7);
  });

  it('tracks lambda budget, rolls back TTL-expired soft wakes, resets after long offline gap, and distinguishes mood-kill', async () => {
    const dir = await makeTempDir();
    let clock = 1_000_000;
    const oco = new GroupOcoController(dir, () => clock);

    assert.equal(resolveEffectiveMode('lively', 80, 60), 'natural');
    assert.equal(resolveEffectiveMode('natural', 80, 60), 'restrained');

    const d1 = await oco.evaluateSoftWake('group:20001', 'natural', 0.8);
    assert.equal(d1.wake, true);
    assert.ok(d1.charge);
    const afterChargeLambda = d1.lambda;

    await oco.rollbackWake(d1.charge!);
    const afterRollback = await oco.loadGroup('group:20001', 'natural');
    assert.ok(afterRollback.lambda < afterChargeLambda);

    // Simulate active room before reply (3 msg/min) followed by total silence after 3 min -> mood_kill
    await oco.recordBotReply('group:20001', 'natural', 3.0);
    clock += 181_000;
    const verdict = await oco.settleObservationIfDue('group:20001', 'natural', 0);
    assert.equal(verdict, 'mood_kill');

    // Simulate > 4 hours offline restart -> lambda recalibrated to preset base
    clock += 5 * 3600_000;
    const freshOco = new GroupOcoController(dir, () => clock);
    const restored = await freshOco.loadGroup('group:20001', 'natural');
    assert.equal(restored.lambda, 0.10);
    await oco.flush();
    await freshOco.flush();
  });
});

describe('GroupAttentionCoordinator integration & offline calibration', () => {
  it('injects L1 passive context on @wake, triggers semantic soft wake when idle, and strips routing blocks in handoff', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const {mkdir, writeFile} = await import('node:fs/promises');
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      snowluma: {botQQ: '10002'},
      embedding: {enabled: true},
      chatting: {
        passiveListen: true,
        mode: 'lively',
        aliases: ['助手'],
        interestPrototypes: ['拉面真好吃'],
        directWindowMs: 0,
        softWindowMs: 0,
      },
    }));
    const config: Config = await loadConfig(paths);
    const clock = 1_000_000;

    const fakeEmbedding: EmbeddingClient = {
      async embed(texts) {
        return texts.map(t => (t.includes('拉面') ? [1, 0, 0] : [0, 1, 0]));
      },
    };

    const delivered: ChatMessage[] = [];
    let ownerBusy = false;
    const scheduler = new GlobalScheduler(10, async msg => {
      delivered.push(coordinator.prepareForRun(msg));
    }, {now: () => clock});
    scheduler.setAvailable(true);

    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => scheduler.enqueue(msg),
      hasPendingOwner: () => ownerBusy || scheduler.hasPendingOwner(),
      embeddingClient: fakeEmbedding,
      now: () => clock,
    });

    const gConv = makeConversationRef('group', '20001');
    const makeGroupPlatform = (text: string, overrides: Partial<PlatformMessage> = {}): PlatformMessage => ({
      conversation: gConv,
      conversationId: 'group:20001',
      senderId: '30001',
      senderName: '阿明',
      selfId: '10002',
      mentioned: false,
      parts: [{type: 'text', text}],
      text,
      ...overrides,
    });

    try {
      // 1. Non-waking chatter goes to L1 passive buffer only (blocked when owner is busy for soft wake)
      ownerBusy = true;
      coordinator.handlePlatformMessage(makeGroupPlatform('今天天气一般', {messageId: 'm1'}));
      await coordinator.flushPending();
      assert.equal(delivered.length, 0);

      // 2. When owner is idle and interesting topic arrives -> semantic soft wake fires with L1 context + route hint
      ownerBusy = false;
      coordinator.handlePlatformMessage(makeGroupPlatform('今晚加班好想出去嗦一碗豚骨拉面啊！', {
        messageId: 'm2', senderId: '30002', senderName: '小红',
      }));
      await coordinator.flushPending();
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]?.text.includes('【最近群聊前情】'));
      assert.ok(delivered[0]?.text.includes('今天天气一般'));
      assert.ok(delivered[0]?.text.includes('【回复语气参考】'));

      // 3. Alias mention wakes immediately as direct and sees prior turns + bot self reply
      coordinator.onBotReplySent('group:20001', '我也想吃叉烧多加一份');
      coordinator.handlePlatformMessage(makeGroupPlatform('助手你觉得哪家拉面好吃', {messageId: 'm3'}));
      await coordinator.flushPending();
      assert.equal(delivered.length, 2);
      assert.ok(delivered[1]?.text.includes('我：我也想吃叉烧多加一份'));

      // 4. Handoff cleanly strips 【最近群聊前情】 and 【回复语气参考】 headers
      const routedSample = applyGroupRoutingContext({
        conversationId: 'group:20001', audience: 'group',
        parts: [{type: 'text', text: '[小红] 拉面不错'}], text: '[小红] 拉面不错',
      }, {recentContext: '- 阿明：今天天气一般', route: 'interest'});
      const wrappedText =
        `如需向群内回复，请调用 qq_send_message（凭据为 ama_${'a'.repeat(48)}）；若当前无需回应，请不要调用工具。\n群消息：` +
        routedSample.text;
      const summary = summarizeHandoff({
        type: 'session/snapshot',
        sessionId: 'sess-p1',
        records: [{type: 'user/message', data: {source: {kind: 'user'}, content: [{type: 'text', text: wrappedText}]}}],
      }, true, []);
      assert.equal(summary, JSON.stringify(['用户：[小红] 拉面不错']));
    } finally {
      await coordinator.dispose();
      scheduler.setAvailable(false);
    }
  });

  it('settles merged soft wake charges without double-charging or leaking when coalesced with soft or direct wakes', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const {mkdir, readFile, writeFile} = await import('node:fs/promises');
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      snowluma: {botQQ: '10002'},
      embedding: {enabled: true},
      chatting: {
        passiveListen: true,
        mode: 'lively',
        interestPrototypes: ['拉面真好吃'],
        directWindowMs: 0,
        softWindowMs: 0,
      },
    }));
    const config: Config = await loadConfig(paths);
    const fakeEmbedding: EmbeddingClient = {
      async embed(texts) {
        return texts.map(() => [1, 0, 0]);
      },
    };

    const delivered: ChatMessage[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    let count = 0;

    const scheduler = new GlobalScheduler(10, async msg => {
      count++;
      if (count === 1) await firstGate;
      delivered.push(coordinator.prepareForRun(msg));
    }, {coalesceGroup: true, now: () => 1_000_000});
    scheduler.setAvailable(true);

    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => scheduler.enqueue(msg),
      hasPendingOwner: () => scheduler.hasPendingOwner(),
      embeddingClient: fakeEmbedding,
      now: () => 1_000_000,
    });

    const gConv = makeConversationRef('group', '20001');
    const makeGroupPlatform = (text: string, overrides: Partial<PlatformMessage> = {}): PlatformMessage => ({
      conversation: gConv, conversationId: 'group:20001', senderId: '30001', senderName: '阿明', selfId: '10002',
      mentioned: false, parts: [{type: 'text', text}], text, ...overrides,
    });

    try {
      // Block scheduler with one active group turn
      scheduler.enqueue({conversationId: 'group:20001', audience: 'group', parts: [{type: 'text', text: 'first'}], text: 'first'});

      // Enqueue two soft wakes -> coalesce into 1 turn -> only 1 lambda debit remains (0.05 + 0.10 = 0.15)
      coordinator.handlePlatformMessage(makeGroupPlatform('拉面太香了', {messageId: 's1'}));
      await coordinator.flushPending();
      coordinator.handlePlatformMessage(makeGroupPlatform('叉烧拉面更好吃', {messageId: 's2'}));
      await coordinator.flushPending();

      releaseFirst();
      await waitUntil(() => delivered.length === 2);

      let releaseSecond!: () => void;
      const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
      const ocoFile = path.join(paths.stateDir, 'chatting', 'groups', '20001.json');
      await coordinator.dispose();
      const persistedAfterTwoSoft = JSON.parse(await readFile(ocoFile, 'utf8')) as {lambda: number};
      // Mode lively: lambdaBase=0.05, etaLambda=0.10 -> 2 merged soft wakes must only charge once (0.15, not 0.25!)
      assert.ok(Math.abs(persistedAfterTwoSoft.lambda - 0.15) < 1e-6);

      // Also test soft + direct coalescing refunds the soft charge completely
      const scheduler2 = new GlobalScheduler(10, async msg => {
        if (msg.audience === 'owner') await secondGate;
        delivered.push(coord2.prepareForRun(msg));
      }, {coalesceGroup: true, now: () => 1_000_000});
      scheduler2.setAvailable(true);
      const coord2 = new GroupAttentionCoordinator({
        config, stateDir: paths.stateDir,
        enqueue: msg => scheduler2.enqueue(msg),
        hasPendingOwner: () => false,
        embeddingClient: fakeEmbedding,
        now: () => 1_000_000,
      });
      try {
        scheduler2.enqueue({conversationId: 'private:10001', audience: 'owner', parts: [{type: 'text', text: 'o1'}], text: 'o1'});
        coord2.handlePlatformMessage(makeGroupPlatform('拉面好吃', {messageId: 's3'}));
        await coord2.flushPending();
        coord2.handlePlatformMessage(makeGroupPlatform('直接问一下', {messageId: 'd1', mentioned: true}));
        await coord2.flushPending();
        releaseSecond();
        await waitUntil(() => delivered.length === 4);
        await coord2.dispose();
        const persistedAfterSoftPlusDirect = JSON.parse(await readFile(ocoFile, 'utf8')) as {lambda: number};
        // Direct merge rolled back s3's soft charge back to 0.15
        assert.ok(Math.abs(persistedAfterSoftPlusDirect.lambda - 0.15) < 1e-6);
      } finally {
        await coord2.dispose();
        scheduler2.setAvailable(false);
      }
    } finally {
      await coordinator.dispose();
      scheduler.setAvailable(false);
    }
  });

  it('fits L2-regularized weights and intercept bias consistently between calibration and runtime scoring', () => {
    const pos: WakeFeatures = {
      s_interest: 0.85, s_memory: 0.4, s_topic_shift: 0.6,
      u_continuity: 0.8, u_question: 0.7, u_chorus: 0.5,
      d_affinity: 0.3, d_pace_fit: 0.9, d_info_len: 0.7,
    };
    const neg: WakeFeatures = {
      s_interest: 0.1, s_memory: 0, s_topic_shift: 0.2,
      u_continuity: 0, u_question: 0, u_chorus: 0.1,
      d_affinity: 0, d_pace_fit: 0.2, d_info_len: 0.2,
    };
    const jsonl = [
      JSON.stringify({features: pos, label: 1}),
      JSON.stringify({features: pos, label: 1}),
      JSON.stringify({features: neg, label: 0}),
      JSON.stringify({features: neg, label: 0}),
    ].join('\n');

    const samples = parseCalibrationJsonl(jsonl);
    const calibrated = calibrateWakeWeights(samples, {epochs: 200});
    assert.equal(calibrated.metrics.accuracy, 1);
    assert.equal(calibrated.metrics.falseWakeRate, 0);
    assert.equal('thresholdBias' in calibrated, false);
    assert.ok(scoreWakeFeatures(pos, calibrated.weights, calibrated.bias).probability >= 0.5);
    assert.ok(scoreWakeFeatures(neg, calibrated.weights, calibrated.bias).probability < 0.5);
  });

  it('marks group messages and passive context from owner only when chatting.markOwnerInGroup is enabled', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const {mkdir, writeFile} = await import('node:fs/promises');
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      chatting: {
        mode: 'mentionOnly',
        markOwnerInGroup: true,
        directWindowMs: 0,
      },
    }));
    const config = await loadConfig(paths);
    const delivered: ChatMessage[] = [];
    let clock = 1_000_000;
    const conv = makeConversationRef('group', '20001');

    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => { delivered.push(coordinator.prepareForRun(msg)); },
      hasPendingOwner: () => false,
      now: () => clock,
    });
    try {
      // Passive owner message stored in buffer -> shows (主人) in context
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '10001', senderName: '😅', selfId: '10002', messageId: 'm-owner-prev',
        mentioned: false, parts: [{type: 'text', text: '先聊聊这个'}], text: '先聊聊这个',
      });
      clock += 1000;
      // Direct @ from owner -> shows [😅 (主人) @我] plus owner-tagged prior context
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '10001', senderName: '😅', selfId: '10002', messageId: 'm-owner-at',
        mentioned: true, parts: [{type: 'text', text: '全新升级了'}], text: '全新升级了',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]?.text.includes('- 😅 (主人)：先聊聊这个'));
      assert.ok(delivered[0]?.text.includes('[😅 (主人) @我] 全新升级了'));

      // Non-owner pretending via group card cannot trigger (主人) tag
      delivered.length = 0;
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '普通群友', selfId: '10002', messageId: 'm-member-at',
        mentioned: true, parts: [{type: 'text', text: '我来问一下'}], text: '我来问一下',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]?.text.includes('[普通群友 @我] 我来问一下'));
      assert.equal(delivered[0]?.senderIsOwner, undefined);
    } finally {
      await coordinator.dispose();
    }
  });

  it('deduplicates concurrent GroupOcoController.loadGroup calls so state mutations are not overwritten', async () => {
    const stateDir = await makeTempDir();
    const oco = new GroupOcoController(stateDir, () => 1_000_000);
    const [first, second] = await Promise.all([
      oco.loadGroup('group:20001', 'natural'),
      oco.loadGroup('group:20001', 'natural'),
    ]);
    assert.strictEqual(first, second);

    await Promise.all([
      oco.applyClosureCooldown('group:20001', 'natural', 60_000),
      oco.evaluateSoftWake('group:20001', 'natural', 0.99),
    ]);
    const snapshot = await oco.getGroupSnapshot('group:20001', 'natural');
    assert.equal(snapshot.closureCooldownUntil, 1_060_000);
  });

  it('retains lightweight image refs in PassiveGroupBuffer and recalls up to 9 images by reply or sender follow-up', () => {
    let clock = 1_000_000;
    const buffer = new PassiveGroupBuffer({now: () => clock});

    // 1. Old image from Alice (> 90s ago) with inline bytes that must be stripped
    const oldEntry = buffer.recordMessage({
      conversationId: 'group:20001', audience: 'group',
      senderId: '30001', senderName: '阿明', messageId: 'img-old',
      parts: [{type: 'image', source: {url: 'https://img.example/old.png', data: new Uint8Array([1, 2, 3])}, name: 'old.png'}],
      text: '', timestamp: clock,
    });
    assert.equal(oldEntry?.mediaParts?.length, 1);
    assert.equal(oldEntry?.mediaParts?.[0]?.source.data, undefined);
    assert.equal(oldEntry?.mediaParts?.[0]?.source.url, 'https://img.example/old.png');

    // Advance 3 minutes so img-old is outside the 90s sender window
    clock += 180_000;

    // 2. Bob posts 11 consecutive images within 90s window
    for (let i = 1; i <= 11; i++) {
      buffer.recordMessage({
        conversationId: 'group:20001', audience: 'group',
        senderId: '30002', senderName: '小红', messageId: `bob-${i}`,
        parts: [{type: 'image', source: {url: `https://img.example/bob-${i}.png`}, name: `bob-${i}.png`}],
        text: '', timestamp: clock + i * 1000,
      });
    }
    clock += 12_000;

    // Rule 2: Bob follows up with text -> recalls newest 9 images in chronological order (bob-3 .. bob-11)
    const bobRecalled = buffer.recallRecentImages('group:20001', {
      senderId: '30002',
      includeSenderRecent: true,
    });
    assert.equal(bobRecalled.length, 9);
    assert.deepEqual(
      bobRecalled.map(item => item.part.name),
      ['bob-3.png', 'bob-4.png', 'bob-5.png', 'bob-6.png', 'bob-7.png', 'bob-8.png', 'bob-9.png', 'bob-10.png', 'bob-11.png'],
    );
    assert.ok(bobRecalled.every(item => item.reason === 'sender_recent'));

    // Rule 1: Charlie explicitly replies to Alice's old image (outside 90s window) -> still recalled
    const replyRecalled = buffer.recallRecentImages('group:20001', {
      replyToMessageId: 'img-old',
      senderId: '30003',
      includeSenderRecent: true,
    });
    assert.equal(replyRecalled.length, 1);
    assert.equal(replyRecalled[0]?.reason, 'reply');
    assert.equal(replyRecalled[0]?.part.name, 'old.png');

    // Sender follow-up disabled when current message already carries its own image
    const ownImageSkipped = buffer.recallRecentImages('group:20001', {
      senderId: '30002',
      includeSenderRecent: false,
    });
    assert.equal(ownImageSkipped.length, 0);
  });

  it('attaches recalled passive images in GroupAttentionCoordinator and strips the header in handoff summaries', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const {mkdir, writeFile} = await import('node:fs/promises');
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      snowluma: {botQQ: '10002'},
      media: {imageMode: 'multimodal'},
      chatting: {
        passiveListen: true,
        mode: 'natural',
        directWindowMs: 0,
        softWindowMs: 0,
      },
    }));
    const config: Config = await loadConfig(paths);
    let clock = 1_000_000;
    const delivered: ChatMessage[] = [];
    const conv = makeConversationRef('group', '20001');

    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => { delivered.push(coordinator.prepareForRun(msg)); },
      hasPendingOwner: () => false,
      now: () => clock,
    });

    try {
      // Alice posts an image without @mention (blocked from soft wake as empty text, stored in L1 with image ref)
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '阿明', selfId: '10002', messageId: 'm-img-1', timestamp: clock,
        mentioned: false,
        parts: [{type: 'image', source: {url: 'https://img.example/err.png'}, name: 'err.png'}],
        text: '',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 0);

      // 5s later, Alice follows up with @bot -> image ref is attached automatically
      clock += 5_000;
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '阿明', selfId: '10002', messageId: 'm-ask-1', timestamp: clock,
        mentioned: true,
        parts: [{type: 'text', text: '帮我看下这个报错'}],
        text: '帮我看下这个报错',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]?.text.includes('【附带近期群聊图片】'));
      assert.ok(delivered[0]?.text.includes('图1：阿明（刚刚发送的图片）'));
      const attached1 = delivered[0]!.parts.filter((p): p is Extract<ChatMessage['parts'][number], {type: 'image'}> => p.type === 'image');
      assert.equal(attached1.length, 1);
      assert.equal(attached1[0]?.source.url, 'https://img.example/err.png');

      // Handoff strips 【附带近期群聊图片】 cleanly
      const wrappedText =
        `如需向群内回复，请调用 qq_send_message（凭据为 ama_${'b'.repeat(48)}）；若当前无需回应，请不要调用工具。\n群消息：` +
        delivered[0]!.text;
      const summary = summarizeHandoff({
        type: 'session/snapshot',
        sessionId: 'sess-img',
        records: [{type: 'user/message', data: {source: {kind: 'user'}, content: [{type: 'text', text: wrappedText}]}}],
      }, true, []);
      assert.equal(summary, JSON.stringify(['用户：[阿明 @我] 帮我看下这个报错']));

      // 3 minutes later, Bob replies directly to Alice's image and @bot -> Rule 1 still attaches it
      clock += 180_000;
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30002', senderName: '小红', selfId: '10002', messageId: 'm-reply-img', timestamp: clock,
        mentioned: true,
        replyTo: {messageId: 'm-img-1', senderId: '30001', senderName: '阿明', excerpt: '[图片]', isSelf: false},
        parts: [{type: 'text', text: '我也遇到一样的'}],
        text: '我也遇到一样的',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 2);
      assert.ok(delivered[1]?.text.includes('图1：阿明（引用回复的图片）'));
      const attached2 = delivered[1]!.parts.filter((p): p is Extract<ChatMessage['parts'][number], {type: 'image'}> => p.type === 'image');
      assert.equal(attached2.length, 1);
      assert.equal(attached2[0]?.source.url, 'https://img.example/err.png');

      // 4. Passthrough via replyTo.imageParts (historical message not in L1) -> Rule 1 still attaches it
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30002', senderName: '小红', selfId: '10002', messageId: 'm-reply-hist', timestamp: clock + 1000,
        mentioned: true,
        replyTo: {
          messageId: 'm-very-old-img',
          senderId: '30003',
          senderName: '老王',
          excerpt: '[图片]',
          isSelf: false,
          imageParts: [{type: 'image', source: {url: 'https://img.example/very-old.png'}, name: 'very-old.png'}],
        },
        parts: [{type: 'text', text: '这张旧图是什么'}],
        text: '这张旧图是什么',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 3);
      assert.ok(delivered[2]?.text.includes('图1：老王（引用回复的图片）'));
      const attached3 = delivered[2]!.parts.filter((p): p is Extract<ChatMessage['parts'][number], {type: 'image'}> => p.type === 'image');
      assert.equal(attached3.length, 1);
      assert.equal(attached3[0]?.source.url, 'https://img.example/very-old.png');

      // 5. Rule 3 (weak): Alice posts 3 images without @, 20s later Bob asks about "上面那张图" -> recalls newest 2
      clock += 30_000;
      for (let i = 1; i <= 3; i++) {
        coordinator.handlePlatformMessage({
          conversation: conv, conversationId: 'group:20001',
          senderId: '30001', senderName: '阿明', selfId: '10002', messageId: `m-r3-${i}`, timestamp: clock + i * 1000,
          mentioned: false,
          parts: [{type: 'image', source: {url: `https://img.example/r3-${i}.png`}, name: `r3-${i}.png`}],
          text: '',
        });
      }
      clock += 20_000;
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30002', senderName: '小红', selfId: '10002', messageId: 'm-r3-ask', timestamp: clock,
        mentioned: true,
        parts: [{type: 'text', text: '帮我看看上面那张图里的报错'}],
        text: '帮我看看上面那张图里的报错',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 4);
      assert.ok(delivered[3]?.text.includes('图1：阿明（群里刚刚发送的图片）'));
      assert.ok(delivered[3]?.text.includes('图2：阿明（群里刚刚发送的图片）'));
      const attached4 = delivered[3]!.parts.filter((p): p is Extract<ChatMessage['parts'][number], {type: 'image'}> => p.type === 'image');
      assert.deepEqual(attached4.map(p => p.name), ['r3-2.png', 'r3-3.png']);

      // Rule 3 does NOT fire when text has no image reference
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30002', senderName: '小红', selfId: '10002', messageId: 'm-r3-unrelated', timestamp: clock + 1000,
        mentioned: true,
        parts: [{type: 'text', text: '今天去图书馆吗'}],
        text: '今天去图书馆吗',
      });
      await coordinator.flushPending();
      assert.equal(delivered.length, 5);
      assert.equal(delivered[4]?.parts.some(p => p.type === 'image'), false);
    } finally {
      await coordinator.dispose();
    }
  });

  it('matches image references accurately, preserves batch replyTargets on coalesce, and strips blocked reply images', () => {
    assert.equal(hasRecentImageReference('帮我看下上面那张图是什么'), true);
    assert.equal(hasRecentImageReference('这图里报错怎么解决'), true);
    assert.equal(hasRecentImageReference('看看这个表情包'), true);
    assert.equal(hasRecentImageReference('刚才那张截图看不清'), true);
    assert.equal(hasRecentImageReference('今天去图书馆吗'), false);
    assert.equal(hasRecentImageReference('这个地图太大了'), false);
    assert.equal(hasRecentImageReference('你什么意图'), false);

    // Coalescing preserves earlier reply target (and its passthrough imageParts) in groupMeta.batchReplyTargets
    const merged = coalesceGroupMessages([
      {
        conversationId: 'group:20001', audience: 'group', senderId: '30001', senderName: '阿明', messageId: 'b1',
        replyTo: {
          messageId: 'hist-1',
          senderName: '老王',
          excerpt: '[图片]',
          imageParts: [{type: 'image', source: {url: 'https://img.example/h1.png'}, name: 'h1.png'}],
        },
        parts: [{type: 'text', text: '你看这个'}], text: '你看这个',
      },
      {
        conversationId: 'group:20001', audience: 'group', senderId: '30001', senderName: '阿明', messageId: 'b2',
        mentioned: true,
        parts: [{type: 'text', text: '帮我解释一下'}], text: '帮我解释一下',
      },
    ]);
    assert.equal(merged.groupMeta?.batchReplyTargets?.length, 1);
    assert.equal(merged.groupMeta?.batchReplyTargets?.[0]?.messageId, 'hist-1');
    assert.equal(merged.groupMeta?.batchReplyTargets?.[0]?.imageParts?.[0]?.name, 'h1.png');

    // Blocked user's replyTo.imageParts are stripped during inbound normalization
    const classified = classifyPlatformMessage({
      conversation: makeConversationRef('group', '20001'),
      conversationId: 'group:20001',
      senderId: '30001',
      senderName: '阿明',
      selfId: '10002',
      mentioned: true,
      replyTo: {
        messageId: 'blk-1',
        senderId: '40001',
        senderName: '黑名单',
        excerpt: '[图片]',
        isSelf: false,
        imageParts: [{type: 'image', source: {url: 'https://img.example/blocked.png'}, name: 'blocked.png'}],
      },
      parts: [{type: 'text', text: '看这个'}],
      text: '看这个',
    }, {
      owner: '10001',
      ownerAllowed: true,
      blockedUsers: new Set(['40001']),
      groupAllowed: id => id === '20001',
    });
    assert.equal(classified?.kind, 'group');
    assert.equal(classified?.message.replyTo?.imageParts, undefined);
    assert.equal(classified?.message.replyTo?.senderName, undefined);
  });
});
