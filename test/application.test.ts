import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { startApplication } from '../src/application.js';
import { loadConfig, resolveAppPaths } from '../src/config.js';
import type { PlatformMessage, PlatformPort, PlatformRun } from '../src/core/contracts.js';
import { createGroupReplyHandler } from '../src/mcp-reply-tool.js';
import { emptyProfile } from '../src/persona/profile.js';

const tempDirs: string[] = [];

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
  it('routes owner messages, owner interactions, and single-use group reply tickets end-to-end in memory', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({
      ownerQQ: '10001',
      allow: {groups: ['20001']},
      snowluma: {botQQ: '10002', accessToken: 'snow-secret'},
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
    };

    const shutdown = new AbortController();
    let appReadyResolve!: () => void;
    const appReady = new Promise<void>(resolve => { appReadyResolve = resolve; });
    const capturedTickets: string[] = [];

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
            report({connected: true, transport: 'websocket', recovery: 'idle'});
          },
          async run(message, replyTicket) {
            if (message.audience === 'owner') {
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
              return {reason: 'completed', text: `**收到**：${message.text} (${approved})`};
            }
            assert.ok(replyTicket);
            capturedTickets.push(replyTicket);
            const mcpReply = createGroupReplyHandler(boundReplyPort);
            const replyRes = await mcpReply({ticket: replyTicket, text: '群里好呀'});
            assert.equal(replyRes.isError, false);
            return {reason: 'completed', text: ''};
          },
        }),
      },
    );

    await appReady;
    assert.ok(boundReplyPort > 0);

    // 1. Owner private turn with interactive approval
    emitPlatform({
      kind: 'private',
      conversationId: 'private:10001',
      senderId: '10001',
      selfId: '10002',
      mentioned: false,
      text: '帮我查一下',
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(sent.at(-1), {conversationId: 'private:10001', text: '确认执行测试工具？'});

    emitPlatform({
      kind: 'private',
      conversationId: 'private:10001',
      senderId: '10001',
      selfId: '10002',
      mentioned: false,
      text: '通过',
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(sent.at(-1), {conversationId: 'private:10001', text: '收到：帮我查一下 (通过)'});

    // 2. Group @ mention triggers ticketed reply and revokes ticket after turn finishes
    emitPlatform({
      kind: 'group',
      conversationId: 'group:20001',
      senderId: '30001',
      selfId: '10002',
      mentioned: true,
      text: '打个招呼',
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(sent.at(-1), {conversationId: 'group:20001', text: '群里好呀'});
    assert.equal(capturedTickets.length, 1);

    const reuse = await createGroupReplyHandler(boundReplyPort)({ticket: capturedTickets[0], text: '二次复用'});
    assert.equal(reuse.isError, true);

    shutdown.abort();
    await runPromise;
  });
});
