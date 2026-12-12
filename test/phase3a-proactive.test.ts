import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig, resolveAppPaths, type Config } from '../src/config.js';
import { createAudiencePolicies } from '../src/core/audience-policy.js';
import type { ChatMessage, PlatformMessage } from '../src/core/contracts.js';
import { makeConversationRef } from '../src/core/conversation.js';
import { GroupAttentionCoordinator } from '../src/group/coordinator.js';
import { ColdPathProcessor } from '../src/group/cold-path.js';
import { JsonGroupMemberStore } from '../src/group/member-store.js';
import { JsonGroupMemoryStore } from '../src/group/memory-store.js';
import { ProactiveInitiator } from '../src/group/proactive-initiator.js';
import { JsonProactiveHookStore } from '../src/group/proactive-store.js';
import type { EmbeddingClient } from '../src/media/embedding.js';
import { createGroupReplyHandler } from '../src/mcp-reply-tool.js';
import { GroupReplyService } from '../src/output/replies.js';
import { summarizeHandoff } from '../src/persona/handoff.js';
import { GlobalScheduler } from '../src/scheduler/global.js';
import { waitUntil } from './wait.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-phase3a-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('Phase 3A proactive hook initiator', () => {
  it('enforces mode, quiet hours, active-idle window, hook priority, 7-day dedup, and 15m/48h silence backoff', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});

    // Daytime starting point: 2026-12-07 10:00:00 local
    let clock = new Date(2026, 11, 7, 10, 0, 0).getTime();
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001', '20002']},
      embedding: {enabled: true, baseUrl: 'http://127.0.0.1:8081/v1', model: 'qwen3-emb'},
      memory: {enabled: true, vectorDim: 64, topK: 2, minScore: 0.35, memberLazyMinMessages: 2},
      coldPath: {enabled: true, minBatchMessages: 4, maxBatchMessages: 10, flushIntervalMs: 60_000},
      chatting: {
        mode: 'natural',
        groupModes: {'20002': 'mentionOnly'},
        quietHours: {start: '23:30', end: '08:30'},
        interestPrototypes: ['大家平时喜欢折腾什么电子设备'],
        proactive: {
          enabled: true,
          allowMicroThought: false,
          minIdleMs: 2 * 3_600_000,
          maxIdleMs: 6 * 3_600_000,
          activeWithinMs: 48 * 3_600_000,
          minRecentMessages: 4,
          dailyMaxPerGroup: 1,
          minGapMs: 12 * 3_600_000,
          silenceObserveMs: 15 * 60_000,
          silenceBackoffMs: 48 * 3_600_000,
          sweepIntervalMs: 600_000,
          ttlMs: 60_000,
        },
      },
    }));
    const config: Config = await loadConfig(paths);

    const embeddingClient: EmbeddingClient = {
      async embed(texts) {
        return texts.map(t => {
          if (t.includes('路由')) return [0.95, 0.1, 0, 0];
          if (t.includes('新番')) return [0.1, 0.95, 0, 0];
          return [0, 0, 0.95, 0.1];
        });
      },
    };

    let ownerBusy = false;
    const enqueued: ChatMessage[] = [];
    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => enqueued.push(coordinator.prepareForRun(msg)),
      hasPendingOwner: () => ownerBusy,
      embeddingClient,
      chatClient: {
        async complete() {
          return JSON.stringify({
            memories: [{kind: 'event', summary: '阿明计划周末给家里刷 OpenWrt 软路由', tags: ['路由器'], salience: 0.85}],
            memberUpdates: [{memberCode: '#u1', affinityDelta: 0.1, observations: ['喜欢折腾网络设备']}],
            hooks: [
              {kind: 'lore', summary: '昨晚聊的新番结局反转挺意外', delayHours: 1, ttlHours: 24},
              {kind: 'callback', targetMemberCode: '#u1', summary: '问问阿明周末路由器刷机折腾得怎么样了', delayHours: 2, ttlHours: 48},
            ],
          });
        },
      },
      now: () => clock,
    });

    const conv1 = makeConversationRef('group', '20001');
    const conv2 = makeConversationRef('group', '20002');
    const sendMsg = (conv: typeof conv1, cid: string, senderId: string, senderName: string, text: string, id: string): PlatformMessage => ({
      conversation: conv,
      conversationId: cid,
      senderId,
      senderName,
      selfId: '10002',
      messageId: id,
      timestamp: clock,
      mentioned: false,
      parts: [{type: 'text', text}],
      text,
    });

    try {
      // Populate group 20001 (4 messages -> hits coldPath batch & minRecentMessages) and group 20002 (mentionOnly)
      coordinator.handlePlatformMessage(sendMsg(conv1, 'group:20001', '30001', '阿明', '周末想折腾下家里的路由器', 'm1'));
      clock += 1000;
      coordinator.handlePlatformMessage(sendMsg(conv1, 'group:20001', '30001', '阿明', '看看 OpenWrt 固件稳不稳', 'm2'));
      clock += 1000;
      coordinator.handlePlatformMessage(sendMsg(conv1, 'group:20001', '30002', '小红', '昨晚那部新番结局太意外了', 'm3'));
      clock += 1000;
      coordinator.handlePlatformMessage(sendMsg(conv1, 'group:20001', '30001', '阿明', '我也顺便追完了', 'm4'));

      for (let i = 0; i < 4; i++) {
        coordinator.handlePlatformMessage(sendMsg(conv2, 'group:20002', '30001', '阿明', `二群闲聊${i}`, `g2-${i}`));
      }
      await coordinator.memoryService!.flush();
      await coordinator.proactive!.flush();
      // Wait for auto-triggered coldPath batch (minBatchMessages=4) or flush manually if not yet drained
      await coordinator.memoryService!.coldPath!.flushGroup('20001');
      await waitUntil(async () => (await coordinator.memoryService!.proactiveStore!.getState('20001')).pendingHooks.length === 2);
      // Promote #u1 trait via second cold update so L3 card appears cleanly
      await coordinator.memoryService!.memberStore.applyColdUpdates('20001', [
        {memberCode: '#u1', observations: ['喜欢折腾网络设备']},
      ]);

      // Advance 3 hours (13:00:00) -> inside [2h, 6h] idle window, callback + lore hooks both ready
      clock += 3 * 3_600_000;

      // 1. mentionOnly group 20002 never initiates
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20002'), false);

      // 2. Pending owner blocks initiation
      ownerBusy = true;
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), false);
      ownerBusy = false;

      // 3. Quiet hours check at 01:00 next night blocks, then restore 13:00
      const savedClock = clock;
      clock = new Date(2026, 11, 8, 1, 0, 0).getTime();
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), false);
      clock = savedClock;

      // 4. Fires callback hook first (higher priority than lore), injecting L2 + L3 roster for #u1
      enqueued.length = 0;
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), true);
      assert.equal(enqueued.length, 1);
      const opener = enqueued[0]!;
      assert.equal(opener.promptRoute, 'proactive');
      assert.ok(opener.text.includes('【主动发起话题参考】'));
      assert.ok(opener.text.includes('问问阿明周末路由器刷机折腾得怎么样了'));
      assert.ok(opener.text.includes('【相关群聊记忆】'));
      assert.ok(opener.text.includes('【在场群友印象】'));
      assert.ok(opener.text.includes('阿明#u1：喜欢折腾网络设备'));

      // Confirm actual send -> records pendingOutcome & 7-day initiation vector
      coordinator.onBotReplySent('group:20001', '阿明周末路由器刷成功了没？', 'proactive');
      await coordinator.memoryService!.proactiveStore!.flush();

      // Same day second attempt blocked by dailyMaxPerGroup & minGapMs
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), false);

      // 5. Nobody replies within 15m -> 48h silence backoff activates!
      clock += 20 * 60_000;
      // Add new activity later (2 days - 1h, within backoff), wait 3h -> still blocked by 48h backoff
      const stateAfterBackoff = await coordinator.memoryService!.proactiveStore!.settleExpiredOutcomeIfDue('20001', 48 * 3_600_000);
      assert.equal(stateAfterBackoff, true);
      const st = await coordinator.memoryService!.proactiveStore!.getState('20001');
      assert.ok(st.silenceBackoffUntil > clock);

      // 6. Test 7-day deduplication & allowMicroThought gating after backoff expires + fresh activity
      clock = st.silenceBackoffUntil + 3_600_000;
      for (let i = 0; i < 4; i++) {
        clock += 1000;
        coordinator.handlePlatformMessage(sendMsg(conv1, 'group:20001', '30002', '小红', `新消息${i}`, `r-${i}`));
      }
      await coordinator.memoryService!.flush();
      clock += 3 * 3_600_000;

      // Add a duplicate callback hook matching sent topic ("路由器") -> deduped & skipped; remaining "lore" hook fires!
      await coordinator.memoryService!.proactiveStore!.addHooks('20001', [{
        kind: 'callback',
        summary: '阿明路由器刷机怎么样了',
        notBefore: clock - 1000,
        expiresAt: clock + 3_600_000,
      }]);
      enqueued.length = 0;
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), true);
      assert.ok(enqueued[0]?.text.includes('昨晚聊的新番结局反转挺意外'));
      coordinator.onBotReplySent('group:20001', '对了昨晚那部新番结局反转也太离谱了吧', 'proactive');
      await coordinator.memoryService!.proactiveStore!.flush();

      // Group member replies within 15m -> clears pendingOutcome positively without triggering 48h backoff
      clock += 5 * 60_000;
      coordinator.handlePlatformMessage(sendMsg(conv1, 'group:20001', '30002', '小红', '我也觉得超神反转', 'reply-1'));
      await coordinator.memoryService!.flush();
      const engagedState = await coordinator.memoryService!.proactiveStore!.getState('20001');
      assert.equal(engagedState.pendingOutcome, undefined);
      assert.equal(engagedState.silenceBackoffUntil, 0);

      // Next day: no ready hooks -> allowMicroThought=false stays quiet, allowMicroThought=true fires micro-thought
      clock += 24 * 3_600_000;
      for (let i = 0; i < 4; i++) {
        clock += 1000;
        coordinator.handlePlatformMessage(sendMsg(conv1, 'group:20001', '30001', '阿明', `次日${i}`, `d2-${i}`));
      }
      await coordinator.memoryService!.flush();
      clock += 3 * 3_600_000;
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), false);

      config.chatting.proactive.allowMicroThought = true;
      enqueued.length = 0;
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), true);
      assert.ok(enqueued[0]?.text.includes('日常微碎片'));

      // 7. summarizeHandoff cleanly strips proactive wrapper & 【主动发起话题参考】 header
      const policies = createAudiencePolicies({
        issue: () => 'ama_' + 'a'.repeat(48),
        revoke: () => true,
      });
      const wrapped = policies.group.wrapPrompt([{type: 'text', text: enqueued[0]!.text}], '', 'ama_' + 'a'.repeat(48), 'proactive');
      const firstBlock = wrapped[0];
      assert.ok(firstBlock && firstBlock.type === 'text' && firstBlock.text.includes('主动开场：'));
      const handoff = summarizeHandoff({
        type: 'session/snapshot',
        sessionId: 's-proactive',
        records: [{
          type: 'user/message',
          data: {source: {kind: 'user'}, content: wrapped},
        }],
      }, true, []);
      assert.equal(handoff, '');
    } finally {
      await coordinator.dispose();
    }
  });

  it('cancels stale proactive initiations both before dequeue and before qq_send_message delivery', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});

    let clock = new Date(2026, 11, 7, 14, 0, 0).getTime();
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      memory: {enabled: false},
      chatting: {
        mode: 'natural',
        interestPrototypes: ['最近玩了什么好游戏'],
        proactive: {
          enabled: true,
          allowMicroThought: true,
          minIdleMs: 60_000,
          maxIdleMs: 6 * 3_600_000,
          activeWithinMs: 24 * 3_600_000,
          minRecentMessages: 2,
          dailyMaxPerGroup: 1,
          minGapMs: 60_000,
          ttlMs: 60_000,
        },
      },
    }));
    const config = await loadConfig(paths);

    // Part 1: GlobalScheduler drops stale proactive opener before running turn when new activity arrives while queued
    const executed: ChatMessage[] = [];
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve; });
    const scheduler = new GlobalScheduler(
      10,
      async msg => {
        if (msg.audience === 'owner') await ownerGate;
        executed.push(msg);
      },
      {
        coalesceGroup: true,
        now: () => clock,
        onGroupExpired: msg => coordinator.onGroupExpired(msg),
        shouldDropGroupTurn: msg => coordinator.isProactiveStale(msg),
      },
    );
    scheduler.setAvailable(true);

    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => scheduler.enqueue(msg),
      hasPendingOwner: () => false,
      now: () => clock,
    });

    const conv = makeConversationRef('group', '20001');
    const sentTexts: string[] = [];
    const replies = new GroupReplyService(
      config,
      async (_dest, text) => { sentTexts.push(text); },
      'tok',
      [],
      (cid, text, route) => coordinator.onBotReplySent(cid, text, route),
    );
    await new Promise<void>(resolve => replies.server.listen(0, '127.0.0.1', resolve));
    const addr = replies.server.address();
    assert.ok(addr && typeof addr === 'object');
    const sendTool = createGroupReplyHandler(addr.port);

    try {
      // Seed 2 recent messages and advance past minIdleMs
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '阿明', selfId: '10002', messageId: 'a1', timestamp: clock,
        mentioned: false, parts: [{type: 'text', text: 'hi1'}], text: 'hi1',
      });
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '阿明', selfId: '10002', messageId: 'a2', timestamp: clock + 1000,
        mentioned: false, parts: [{type: 'text', text: 'hi2'}], text: 'hi2',
      });
      await coordinator.memoryService?.flush();
      await coordinator.proactive!.flush();

      clock += 120_000;
      // Block scheduler with owner turn, then enqueue proactive turn
      scheduler.enqueue({
        conversation: makeConversationRef('private', '10001'),
        conversationId: 'private:10001',
        audience: 'owner',
        parts: [{type: 'text', text: 'owner-blocking'}],
        text: 'owner-blocking',
      });
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), true);

      // While proactive sits in queue, a fresh group message arrives!
      clock += 5_000;
      coordinator.handlePlatformMessage({
        conversation: conv, conversationId: 'group:20001',
        senderId: '30001', senderName: '阿明', selfId: '10002', messageId: 'a3', timestamp: clock,
        mentioned: true, parts: [{type: 'text', text: '群里来新消息啦'}], text: '群里来新消息啦',
      });
      await coordinator.flushPending();
      releaseOwner();
      await waitUntil(() => executed.length === 2);

      // Only owner turn and the fresh @mention executed; stale proactive turn was cancelled & inflight released!
      assert.equal(executed[1]?.promptRoute, 'direct');

      // Part 2: Pre-send GroupReplyService guard cancels if group activity arrives DURING active generation
      clock += 120_000;
      const queuedMsg: ChatMessage = {
        conversation: conv,
        conversationId: 'group:20001',
        audience: 'group',
        promptRoute: 'proactive',
        proactiveSnapshotAt: clock - 120_000,
        parts: [{type: 'text', text: 'opener'}],
        text: 'opener',
      };
      const ticket = replies.issue('group:20001', {
        route: 'proactive',
        beforeSend: () => (coordinator.isProactiveStale(queuedMsg) ? '群内刚有新消息，已取消本次主动开场' : undefined),
      });

      // Simulate new group message arriving while DSH is generating text
      coordinator.proactive!.onGroupActivity('group:20001', clock);
      const replyResult = await sendTool({ticket, text: '过时的主动开场'});
      assert.equal(replyResult.isError, false);
      assert.ok(replyResult.content[0]?.type === 'text' && replyResult.content[0].text.includes('已取消本次主动开场'));
      assert.equal(sentTexts.length, 0);
    } finally {
      replies.close();
      await coordinator.dispose();
      scheduler.setAvailable(false);
    }
  });

  it('catches confirmSent persistence failure, recognizes replies during embed(), and blocks overlapping observe windows', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});

    let clock = new Date(2026, 11, 7, 14, 0, 0).getTime();
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      embedding: {enabled: true, baseUrl: 'http://127.0.0.1:8081/v1', model: 'qwen3-emb'},
      chatting: {
        mode: 'natural',
        quietHours: {start: '23:30', end: '08:30'},
        proactive: {
          enabled: true,
          allowMicroThought: false,
          minIdleMs: 600_000,
          maxIdleMs: 21_600_000,
          activeWithinMs: 172_800_000,
          minRecentMessages: 2,
          dailyMaxPerGroup: 2,
          minGapMs: 300_000,
          silenceObserveMs: 900_000,
          silenceBackoffMs: 172_800_000,
          sweepIntervalMs: 300_000,
          ttlMs: 60_000,
        },
      },
    }));
    const config: Config = await loadConfig(paths);
    const store = new JsonProactiveHookStore(paths.stateDir, {
      vectorDim: 64,
      activeWithinMs: config.chatting.proactive.activeWithinMs,
      now: () => clock,
    });

    // Seed group activity + two hooks so second hook would otherwise be eligible during minGapMs < silenceObserveMs
    await store.recordGroupActivity('20001', clock);
    clock += 1_000;
    await store.recordGroupActivity('20001', clock);
    await store.addHooks('20001', [
      {kind: 'lore', summary: '群友聊起机械键盘轴体手感', notBefore: clock, expiresAt: clock + 86_400_000},
      {kind: 'lore', summary: '昨晚聊的耳机降噪体验对比', notBefore: clock, expiresAt: clock + 86_400_000},
    ]);

    let holdEmbed = false;
    let releaseEmbed = () => {};
    let markEntered = () => {};
    const enqueued: ChatMessage[] = [];
    let failNextMarkInitiated = false;

    const wrappedStore: typeof store = Object.create(store);
    wrappedStore.markInitiated = async (gid, input) => {
      if (failNextMarkInitiated) {
        failNextMarkInitiated = false;
        throw new Error('disk full');
      }
      return store.markInitiated(gid, input);
    };

    const initiator = new ProactiveInitiator({
      config,
      proactiveStore: wrappedStore,
      embeddingClient: {
        async embed(texts) {
          if (holdEmbed) {
            holdEmbed = false;
            markEntered();
            await new Promise<void>(resolve => {
              releaseEmbed = resolve;
            });
          }
          const t = texts[0] ?? '';
          return [[t.includes('耳机') || t.includes('降噪') ? 0 : 1, t.includes('耳机') || t.includes('降噪') ? 1 : 0, 0, 0]];
        },
      },
      hasPendingOwner: () => false,
      enqueue: msg => enqueued.push(msg),
      now: () => clock,
    });

    try {
      // 1. Trigger first initiation at idle = 600s -> confirmSent fails disk write without throwing unhandled rejection
      clock += 600_000;
      const initiated1 = await initiator.tryInitiateGroup('20001');
      assert.equal(initiated1, true);
      failNextMarkInitiated = true;
      await initiator.confirmSent('group:20001', '机械键盘测试开场');

      // 2. Retry second initiation (observe window starts; verify overlapping window blocks second opener even though minGapMs < silenceObserveMs)
      const initiated2 = await initiator.tryInitiateGroup('20001');
      assert.equal(initiated2, true);
      await initiator.confirmSent('group:20001', '开场白二号');

      const stateMid = await store.getState('20001');
      assert.ok(stateMid.pendingOutcome, 'pendingOutcome should be active during observe window');

      // Advance past minGapMs (300s) and minIdleMs (600s), while still inside silenceObserveMs (900s)
      clock += 650_000;
      const blockedDuringObserve = await initiator.tryInitiateGroup('20001');
      assert.equal(blockedDuringObserve, false);

      // Simulate reply clearing pendingOutcome, then test member reply DURING embed() window
      initiator.onGroupActivity('group:20001', clock);
      await initiator.flush();
      clock += 600_000;

      const initiated3 = await initiator.tryInitiateGroup('20001');
      assert.equal(initiated3, true);
      const sentAt = clock;
      holdEmbed = true;
      const enteredEmbed = new Promise<void>(resolve => {
        markEntered = resolve;
      });
      const pendingConfirm = initiator.confirmSent('group:20001', '刚才聊的降噪耳机怎么样');
      await enteredEmbed;

      // Group member replies 2s after sentAt WHILE embed() is still awaiting
      clock = sentAt + 2_000;
      initiator.onGroupActivity('group:20001', clock);
      // Finish embed() 5s later (clock = sentAt + 7s)
      clock = sentAt + 7_000;
      releaseEmbed();
      await pendingConfirm;

      const stateAfterReply = await store.getState('20001');
      assert.equal(stateAfterReply.pendingOutcome, undefined);
      // Even after observe window expires, silenceBackoffUntil must NOT be armed
      clock = sentAt + 1_000_000;
      const settled = await store.settleExpiredOutcomeIfDue('20001', config.chatting.proactive.silenceBackoffMs);
      assert.equal(settled, false);
      assert.equal((await store.getState('20001')).silenceBackoffUntil, 0);
    } finally {
      releaseEmbed();
      await initiator.dispose();
    }
  });

  it('does not double-apply member affinityDelta or observation counts when cold-path retries after addHooks failure', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'state');
    let clock = 1_700_000_000_000;

    const memoryStore = new JsonGroupMemoryStore(stateDir, {vectorDim: 64, now: () => clock});
    const memberStore = new JsonGroupMemberStore(stateDir, {lazyMinMessages: 2, now: () => clock});
    const proactiveStore = new JsonProactiveHookStore(stateDir, {vectorDim: 64, now: () => clock});

    await memberStore.observeActivity('20001', '30001', '阿明', true);
    await memberStore.observeActivity('20001', '30001', '阿明', true);
    const code = (await memberStore.resolveMemberCode('20001', '30001'))!;

    let hookAttempt = 0;
    const flakyProactiveStore: typeof proactiveStore = Object.create(proactiveStore);
    flakyProactiveStore.addHooks = async (gid, drafts) => {
      hookAttempt += 1;
      if (hookAttempt === 1) {
        throw new Error('hooks write failed');
      }
      return proactiveStore.addHooks(gid, drafts);
    };

    const coldPath = new ColdPathProcessor(stateDir, {
      config: {minBatchMessages: 4, maxBatchMessages: 10, flushIntervalMs: 60_000},
      memoryStore,
      memberStore,
      proactiveStore: flakyProactiveStore,
      hasPendingOwner: () => false,
      chatClient: {
        async complete() {
          return JSON.stringify({
            memories: [{kind: 'event', summary: '阿明分享了周末骑行路线', salience: 0.7}],
            memberUpdates: [{memberCode: code, affinityDelta: 0.1, observations: ['喜欢周末骑行']}],
            hooks: [{kind: 'callback', targetMemberCode: code, summary: '问问阿明这次骑行累不累', delayHours: 1, ttlHours: 24}],
          });
        },
      },
      now: () => clock,
    });

    try {
      await coldPath.enqueueMessage('group:20001', {
        memberCode: code, displayName: '阿明', text: '周末准备去环湖骑行', timestamp: clock,
      });
      await coldPath.enqueueMessage('group:20001', {
        memberCode: code, displayName: '阿明', text: '天气不错应该很好骑', timestamp: clock + 1_000,
      });

      const firstRun = await coldPath.flushGroup('20001');
      assert.equal(firstRun, false);
      const cardAfterFail = await memberStore.getCard('20001', '30001');
      assert.equal(cardAfterFail?.affinity, 0.1);
      assert.equal(cardAfterFail?.pendingObservations[0]?.count, 1);
      assert.equal((await proactiveStore.getState('20001')).pendingHooks.length, 0);

      // Advance past retry cooldown and re-run the same batch
      clock += 180_000;
      const secondRun = await coldPath.flushGroup('20001');
      assert.equal(secondRun, true);

      const cardAfterRetry = await memberStore.getCard('20001', '30001');
      assert.equal(cardAfterRetry?.affinity, 0.1);
      assert.equal(cardAfterRetry?.pendingObservations.length, 1);
      assert.equal(cardAfterRetry?.pendingObservations[0]?.count, 1);
      assert.equal(cardAfterRetry?.confirmedProfile.traits.length, 0);
      assert.equal((await proactiveStore.getState('20001')).pendingHooks.length, 1);
    } finally {
      await coldPath.dispose();
    }
  });

  it('consumes hook and arms minGap cooldown on silent proactive turns without charging dailyCount, 48h backoff, or 7-day dedup', async () => {
    const dir = await makeTempDir();
    const paths = resolveAppPaths(dir, path.join(dir, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});

    let clock = new Date(2026, 11, 11, 13, 0, 0).getTime();
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      chatting: {
        mode: 'natural',
        interestPrototypes: ['最近在玩什么游戏'],
        proactive: {
          enabled: true,
          allowMicroThought: true,
          minIdleMs: 600_000,
          maxIdleMs: 21_600_000,
          activeWithinMs: 172_800_000,
          minRecentMessages: 2,
          dailyMaxPerGroup: 1,
          minGapMs: 3_600_000,
          silenceObserveMs: 900_000,
          silenceBackoffMs: 172_800_000,
          sweepIntervalMs: 300_000,
          ttlMs: 60_000,
        },
      },
    }));
    const config: Config = await loadConfig(paths);
    const store = new JsonProactiveHookStore(paths.stateDir, {
      vectorDim: 64,
      activeWithinMs: config.chatting.proactive.activeWithinMs,
      now: () => clock,
    });

    await store.recordGroupActivity('20001', clock);
    clock += 1_000;
    await store.recordGroupActivity('20001', clock);
    await store.addHooks('20001', [
      {kind: 'lore', summary: '昨晚聊的显卡驱动更新翻车记', notBefore: clock, expiresAt: clock + 86_400_000},
    ]);

    const enqueued: ChatMessage[] = [];
    const coordinator = new GroupAttentionCoordinator({
      config,
      stateDir: paths.stateDir,
      enqueue: msg => enqueued.push(msg),
      hasPendingOwner: () => false,
      now: () => clock,
    });
    // Use coordinator.proactive + same stateDir store check
    try {
      const proactiveStore = coordinator.proactiveStore!;
      await proactiveStore.recordGroupActivity('20001', clock);

      // Idle 600s -> triggers hook #1
      clock += 600_000;
      const initiated1 = await coordinator.proactive!.tryInitiateGroup('20001');
      assert.equal(initiated1, true);
      assert.equal(enqueued.length, 1);

      // Cancelled / failed turn (silent: false) must NOT consume hook or arm minGapMs
      coordinator.onProactiveTurnFinished(enqueued[0]!, {silent: false});
      let st = await proactiveStore.getState('20001');
      assert.equal(st.pendingHooks.length, 1);
      assert.equal(st.lastInitiatedAt, 0);

      // Triggers again cleanly after non-silent release
      const initiatedRetry = await coordinator.proactive!.tryInitiateGroup('20001');
      assert.equal(initiatedRetry, true);
      assert.equal(enqueued.length, 2);

      // Model actively chooses [沉默] (completed cleanly without sending)
      coordinator.onProactiveTurnFinished(enqueued[1]!, {silent: true});
      await coordinator.proactive!.flush();

      st = await proactiveStore.getState('20001');
      assert.equal(st.pendingHooks.length, 0);
      assert.equal(st.dailyCount, 0);
      assert.ok(st.lastInitiatedAt > 0);
      assert.equal(st.pendingOutcome, undefined);
      assert.equal(st.recentInitiations.length, 0);

      // 5 minutes later (next sweep) -> blocked by minGapMs cooldown (no 5-minute infinite loop!)
      clock += 300_000;
      assert.equal(await coordinator.proactive!.tryInitiateGroup('20001'), false);

      // Even after 15m observe window passes, 48h silenceBackoffUntil must remain 0
      clock += 1_200_000;
      assert.equal(await proactiveStore.settleExpiredOutcomeIfDue('20001', config.chatting.proactive.silenceBackoffMs), false);
      assert.equal((await proactiveStore.getState('20001')).silenceBackoffUntil, 0);

      // Once minGapMs (1h) elapses, dailyCount is still 0/1 and interestPrototype was NOT polluted in recentInitiations
      clock += 2_400_000;
      const initiatedLater = await coordinator.proactive!.tryInitiateGroup('20001');
      assert.equal(initiatedLater, true);
      assert.equal(enqueued.length, 3);
      assert.ok(enqueued[2]!.text.includes('最近在玩什么游戏'));
    } finally {
      await coordinator.dispose();
    }
  });
});
