import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { startApplication } from '../src/application.js';
import { loadConfig, resolveAppPaths } from '../src/config.js';
import type { AgentRunInput, PlatformMessage, PlatformPort, PlatformRun } from '../src/core/contracts.js';
import { makeConversationRef } from '../src/core/conversation.js';
import { createGroupReplyHandler } from '../src/mcp-reply-tool.js';
import { emptyProfile } from '../src/persona/profile.js';
import { waitUntil } from './wait.js';

const tempDirs: string[] = [];
const SAMPLE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-app-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('startApplication with dependency overrides', () => {
  it('routes owner interactions, multimodal group images, and MODEL_DOES_NOT_SUPPORT_IMAGES error handling', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      snowluma: {botQQ: '10002', accessToken: 'snow-secret'},
      chatting: {directWindowMs: 0},
    }));
    const config = await loadConfig(paths);

    const sent: Array<{conversationId: string; text: string}> = [];
    let emitPlatform!: (msg: PlatformMessage) => void;
    let boundReplyPort = 0;

    const fakePlatform: PlatformPort = {
      async run(options: PlatformRun) {
        emitPlatform = options.receive;
        options.report({state: 'connected'});
        await new Promise<void>(resolve => {
          if (options.signal.aborted) return resolve();
          options.signal.addEventListener('abort', () => resolve(), {once: true});
        });
      },
      async send(conversationId: string, text: string) {
        sent.push({conversationId, text});
        return {status: 'sent'};
      },
      async fetchMedia() {
        return {bytes: SAMPLE_PNG, mediaType: 'image/png', name: 'qq.png'};
      },
    };

    const shutdown = new AbortController();
    let appReadyResolve!: () => void;
    const appReady = new Promise<void>(resolve => { appReadyResolve = resolve; });
    const capturedTickets: string[] = [];
    const seenInputs: AgentRunInput[] = [];
    let simulateUnsupportedImage = false;

    const runPromise = startApplication(
      undefined,
      status => {
        if (status.ready) appReadyResolve();
      },
      shutdown.signal,
      {
        paths,
        config,
        readPersona: async () => emptyProfile,
        platform: fakePlatform,
        dshToken: 'dsh-secret',
        replyListenPort: 0,
        onReplyListening: port => { boundReplyPort = port; },
        createAgent: async ({controls}) => ({
          async start(report) {
            report({connected: true, recovery: 'idle'});
          },
          async run(input, replyTicket) {
            seenInputs.push(input);
            if (simulateUnsupportedImage) {
              throw Object.assign(new Error('unsupported image'), {code: 'MODEL_DOES_NOT_SUPPORT_IMAGES'});
            }
            if (input.audience === 'owner') {
              let approved = '';
              await new Promise<void>(resolve => {
                controls.offer({
                  id: 'approval-1',
                  prompt: '确认执行测试工具？',
                  async answer(text) {
                    approved = text;
                    resolve();
                    return 'answered';
                  },
                });
              });
              const firstText = input.content.find(c => c.type === 'text');
              return {reason: 'completed', text: `**收到**：${firstText?.type === 'text' ? firstText.text : ''} (${approved})`};
            }
            assert.ok(replyTicket);
            capturedTickets.push(replyTicket);
            const firstText = input.content.find(c => c.type === 'text');
            const body = firstText?.type === 'text' ? (firstText.text.trim().split('\n').at(-1) ?? '') : '';
            if (body.includes('沉默-跳过')) {
              return {reason: 'completed', text: '[沉默]'};
            }
            if (body.includes('漏调工具')) {
              return {reason: 'completed', text: '直接回复正文忘记调用工具'};
            }
            if (body.includes('沉默-误调')) {
              const res = await createGroupReplyHandler(boundReplyPort)({ticket: replyTicket, text: '[沉默]'});
              assert.equal(res.isError, false);
              assert.equal(res.content[0]?.text, '已保持沉默');
              return {reason: 'completed', text: ''};
            }
            const mcpReply = createGroupReplyHandler(boundReplyPort);
            const blocked = await mcpReply({ticket: replyTicket, text: `路径泄露测试 ${home}/secret`});
            assert.equal(blocked.isError, true);
            assert.ok(blocked.content[0]?.text.includes('本机环境路径'));
            const replyRes = await mcpReply({ticket: replyTicket, text: '群里收到图片'});
            assert.equal(replyRes.isError, false);
            return {reason: 'completed', text: ''};
          },
        }),
      },
    );

    try {
      await appReady;
      assert.ok(boundReplyPort > 0);

      // 1. Owner private turn with interactive approval
      emitPlatform({
        conversation: makeConversationRef('private', '10001'),
        conversationId: 'private:10001',
        senderId: '10001',
        selfId: '10002',
        mentioned: false,
        parts: [{type: 'text', text: '帮我查一下'}],
        text: '帮我查一下',
      });
      await waitUntil(() => sent.length >= 1);
      assert.deepEqual(sent.at(-1), {conversationId: 'private:10001', text: '确认执行测试工具？'});

      emitPlatform({
        conversation: makeConversationRef('private', '10001'),
        conversationId: 'private:10001',
        senderId: '10001',
        selfId: '10002',
        mentioned: false,
        parts: [{type: 'text', text: '通过'}],
        text: '通过',
      });
      await waitUntil(() => sent.length >= 2);
      assert.deepEqual(sent.at(-1), {conversationId: 'private:10001', text: '收到：帮我查一下 (通过)'});

      // 2. Group @ mention with image only -> multimodal image part forwarded, ticket revoked after turn
      emitPlatform({
        conversation: makeConversationRef('group', '20001'),
        conversationId: 'group:20001',
        senderId: '30001',
        selfId: '10002',
        mentioned: true,
        parts: [{type: 'image', source: {file: 'qq.png'}, name: 'qq.png'}],
        text: '',
      });
      await waitUntil(() => sent.length >= 3 && capturedTickets.length === 1);
      assert.deepEqual(sent.at(-1), {conversationId: 'group:20001', text: '群里收到图片'});
      assert.deepEqual(seenInputs[1]?.content, [{
        type: 'image',
        mediaType: 'image/png',
        data: Buffer.from(SAMPLE_PNG).toString('base64'),
        name: 'qq.png',
      }]);

      // Wait until turn's finally block revokes the ticket before testing reuse
      await waitUntil(async () => {
        const reuse = await createGroupReplyHandler(boundReplyPort)({ticket: capturedTickets[0], text: '二次复用'});
        return reuse.isError === true;
      });

      // 3. Explicit [沉默] or unused ticket leaves group quiet without leaking [沉默] to QQ
      const seenBeforeSilent = seenInputs.length;
      const sentBeforeSilent = sent.length;
      const loggedEvents: string[] = [];
      const origConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        loggedEvents.push(String(args[0] ?? ''));
        origConsoleError(...args);
      };
      try {
        emitPlatform({
          conversation: makeConversationRef('group', '20001'),
          conversationId: 'group:20001',
          senderId: '30001',
          selfId: '10002',
          mentioned: true,
          parts: [{type: 'text', text: '沉默-跳过'}],
          text: '沉默-跳过',
        });
        await waitUntil(() => seenInputs.length === seenBeforeSilent + 1);

        emitPlatform({
          conversation: makeConversationRef('group', '20001'),
          conversationId: 'group:20001',
          senderId: '30001',
          selfId: '10002',
          mentioned: true,
          parts: [{type: 'text', text: '沉默-误调'}],
          text: '沉默-误调',
        });
        await waitUntil(() => seenInputs.length === seenBeforeSilent + 2);

        emitPlatform({
          conversation: makeConversationRef('group', '20001'),
          conversationId: 'group:20001',
          senderId: '30001',
          selfId: '10002',
          mentioned: true,
          parts: [{type: 'text', text: '漏调工具'}],
          text: '漏调工具',
        });
        await waitUntil(() => seenInputs.length === seenBeforeSilent + 3);
        await waitUntil(() => loggedEvents.some(l => l.includes('group_turn_text_without_tool')));
      } finally {
        console.error = origConsoleError;
      }
      assert.equal(sent.length, sentBeforeSilent);
      assert.ok(loggedEvents.some(l => l.includes('"event":"group_turn_silent"')));
      assert.ok(loggedEvents.some(l => l.includes('"level":"warn","event":"group_turn_text_without_tool"')));

      // 4. DSH returns MODEL_DOES_NOT_SUPPORT_IMAGES -> clear user notice
      simulateUnsupportedImage = true;
      emitPlatform({
        conversation: makeConversationRef('private', '10001'),
        conversationId: 'private:10001',
        senderId: '10001',
        selfId: '10002',
        mentioned: false,
        parts: [{type: 'image', source: {file: 'qq.png'}, name: 'qq.png'}],
        text: '',
      });
      await waitUntil(() => sent.length >= sentBeforeSilent + 1);
      assert.deepEqual(sent.at(-1), {
        conversationId: 'private:10001',
        text: '当前模型不支持图片，请在配置中关闭图片直传或启用本地识图。',
      });
    } finally {
      shutdown.abort();
      await runPromise.catch(() => {});
    }
  });

  it('suppresses group error notices on soft-wake failures and sanitizes direct group failure notices', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      snowluma: {botQQ: '10002', accessToken: 'snow-secret'},
      chatting: {
        mode: 'lively',
        directWindowMs: 0,
        softWindowMs: 0,
        bias: 5,
      },
    }));
    const config = await loadConfig(paths);

    const sent: Array<{conversationId: string; text: string}> = [];
    let emitPlatform!: (msg: PlatformMessage) => void;
    const fakePlatform: PlatformPort = {
      async run(options: PlatformRun) {
        emitPlatform = options.receive;
        options.report({state: 'connected'});
        await new Promise<void>(resolve => {
          if (options.signal.aborted) return resolve();
          options.signal.addEventListener('abort', () => resolve(), {once: true});
        });
      },
      async send(conversationId: string, text: string) {
        sent.push({conversationId, text});
        return {status: 'sent'};
      },
    };

    const shutdown = new AbortController();
    let appReadyResolve!: () => void;
    const appReady = new Promise<void>(resolve => { appReadyResolve = resolve; });
    const seenRoutes: Array<string | undefined> = [];

    const runPromise = startApplication(
      undefined,
      status => {
        if (status.ready) appReadyResolve();
      },
      shutdown.signal,
      {
        paths,
        config,
        readPersona: async () => emptyProfile,
        platform: fakePlatform,
        dshToken: 'dsh-secret',
        replyListenPort: 0,
        createAgent: async () => ({
          async start(report) {
            report({connected: true, recovery: 'idle'});
          },
          async run(input) {
            seenRoutes.push(input.promptRoute);
            throw new Error('simulated agent failure');
          },
        }),
      },
    );

    try {
      await appReady;

      // 1. Soft-wake failure must stay silent in the group
      emitPlatform({
        conversation: makeConversationRef('group', '20001'),
        conversationId: 'group:20001',
        senderId: '30001',
        senderName: '群友A',
        selfId: '10002',
        mentioned: false,
        parts: [{type: 'text', text: '大家今天晚饭吃什么呀？'}],
        text: '大家今天晚饭吃什么呀？',
      });
      await waitUntil(() => seenRoutes.length === 1);
      assert.notEqual(seenRoutes[0], 'direct');
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(sent.length, 0);

      // 2. Direct @ mention failure sends a non-technical group-safe notice
      emitPlatform({
        conversation: makeConversationRef('group', '20001'),
        conversationId: 'group:20001',
        senderId: '30001',
        senderName: '群友A',
        selfId: '10002',
        mentioned: true,
        parts: [{type: 'text', text: '帮我看一下这个'}],
        text: '帮我看一下这个',
      });
      await waitUntil(() => sent.length === 1);
      assert.equal(seenRoutes[1], 'direct');
      assert.equal(sent[0]?.conversationId, 'group:20001');
      assert.equal(sent[0]?.text, '本次消息处理失败，请稍后重试。');
      assert.ok(!sent[0]?.text.includes('DSH'));
    } finally {
      shutdown.abort();
      await runPromise.catch(() => {});
    }
  });
});
