import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createActiveTurnStore, type ActiveTurn } from '../src/agent/active-turn.js';
import { DshClient, UncertainSubmission } from '../src/agent/client.js';
import { DshAgent } from '../src/agent/dsh-agent.js';
import type { DshEvent } from '../src/agent/event-stream.js';
import { SessionBinding } from '../src/agent/session-binding.js';
import { createSessionRegistry } from '../src/agent/session-registry.js';
import { TurnExecution } from '../src/agent/turn-execution.js';
import { loadConfig, resolveAppPaths, type Config } from '../src/config.js';
import type { AgentInteraction, AgentResult } from '../src/core/contracts.js';
import { OperationError } from '../src/failure.js';
import type { PersonaProfile } from '../src/persona/profile.js';
import { readSessionPersona } from '../src/persona/storage.js';
import { waitUntil } from './wait.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amadeus-p0-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, {recursive: true, force: true});
  }
});

describe('TurnExecution state machine', () => {
  it('completes immediately when DSH prompt returns a slash-command reply and cleans up owner active-turn', async () => {
    const dir = await makeTempDir();
    const activeTurns = createActiveTurnStore(dir);
    const execution = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() { return '命令执行完成'; },
        async readSessionEvents() { return {type: 'session/snapshot', sessionId: 's1', records: []}; },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
      {ownerMs: 500, groupMs: 500, reconciliationMs: 50, historyMs: 25},
    );

    const result = await execution.run(
      {conversationId: 'private:10001', audience: 'owner', content: [{type: 'text', text: '/help'}]},
      undefined,
      () => {},
    );
    assert.deepEqual(result, {reason: 'completed', text: '命令执行完成'});
    await waitUntil(async () => (await activeTurns.read()) === undefined);
  });

  it('completes immediately when DSH prompt returns an empty-text slash command', async () => {
    const dir = await makeTempDir();
    const activeTurns = createActiveTurnStore(dir);
    const client = new DshClient({
      async call() {
        return {command: {}};
      },
    } as never);
    const commandReply = await client.prompt('s1', [{type: 'text', text: '/clear'}], 'req-clear');
    assert.equal(commandReply, '');

    const execution = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() { return commandReply; },
        async readSessionEvents() { return {type: 'session/snapshot', sessionId: 's1', records: []}; },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
      {ownerMs: 500, groupMs: 500, reconciliationMs: 50, historyMs: 25},
    );

    const result = await execution.run(
      {conversationId: 'private:10001', audience: 'owner', content: [{type: 'text', text: '/clear'}]},
      undefined,
      () => {},
    );
    assert.deepEqual(result, {reason: 'completed', text: ''});
    await waitUntil(async () => (await activeTurns.read()) === undefined);
  });

  it('aborts an in-flight DshAgent.run promptly when lifecycle shutdown signal aborts', async () => {
    const dir = await makeTempDir();
    const shutdown = new AbortController();
    const agent = new DshAgent(
      {
        async confirmSession() {},
        async prompt() { return undefined; },
        async readSessionEvents() { return {type: 'session/snapshot', sessionId: 's1', records: []}; },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
        async respond() {},
      },
      {
        follow() {},
        async listen(_handle, report, signal) {
          report(true);
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
        },
      },
      {
        async bind() { return {sessionId: 's1'}; },
        ownsPrivateSession: () => true,
      },
      {offer() {}, clear() {}},
      createActiveTurnStore(dir),
      {ownerMs: 10_000, groupMs: 10_000, reconciliationMs: 500, historyMs: 100},
    );

    await agent.start(() => {}, async () => {}, shutdown.signal);
    const startedAt = performance.now();
    const runPromise = agent.run({
      conversationId: 'private:10001',
      audience: 'owner',
      content: [{type: 'text', text: 'hello'}],
    });
    setTimeout(() => shutdown.abort(new Error('stopping')), 30);
    await assert.rejects(() => runPromise, /stopping/);
    assert.ok(performance.now() - startedAt < 2_000);
  });

  it('handles UncertainSubmission and recovers completed turn during timeout reconciliation', async () => {
    const dir = await makeTempDir();
    const activeTurns = createActiveTurnStore(dir);
    let capturedRequestId = '';

    const execution = new TurnExecution(
      {
        async confirmSession() {},
        async prompt(_sid, _content, requestId) {
          capturedRequestId = requestId;
          throw new UncertainSubmission('session/prompt', 'timeout');
        },
        async readSessionEvents(sessionId) {
          return {
            type: 'session/snapshot',
            sessionId,
            records: [
              {type: 'user/message', data: {turn: 1, source: {kind: 'user', rpcId: capturedRequestId}}},
              {type: 'assistant/message', data: {turn: 1, message: {content: [{type: 'text', text: '对账恢复结果'}]}}},
              {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
            ],
          };
        },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
      {ownerMs: 500, uncertainMs: 80, reconciliationMs: 40, historyMs: 20},
    );

    const result = await execution.run(
      {conversationId: 'private:10001', audience: 'owner', content: [{type: 'text', text: '你好'}]},
      undefined,
      () => {},
    );
    assert.deepEqual(result, {reason: 'completed', text: '对账恢复结果'});
  });

  it('removes queued request on timeout when item is still queued in DSH', async () => {
    const removed: string[] = [];
    const execution = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() { return undefined; },
        async readSessionEvents(sessionId) { return {type: 'session/snapshot', sessionId, records: []}; },
        async findQueuedItem() { return 'queue-item-1'; },
        async removeQueuedItem(_sid, itemId) { removed.push(itemId); },
      },
      {async bind() { return {sessionId: 's1'}; }},
      createActiveTurnStore(await makeTempDir()),
      {groupMs: 90, reconciliationMs: 50, historyMs: 20},
    );

    const result = await execution.run(
      {conversationId: 'group:20001', audience: 'group', content: [{type: 'text', text: '在吗'}]},
      'ama_' + 'a'.repeat(48),
      () => {},
    );
    assert.deepEqual(result, {reason: 'timed_out', queue: 'removed'});
    assert.deepEqual(removed, ['queue-item-1']);
  });

  it('rejects duplicate retry claims when active-turn record was already cleared', async () => {
    const dir = await makeTempDir();
    const activeTurns = createActiveTurnStore(dir);
    const execution = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() { return 'ok'; },
        async readSessionEvents(sessionId) { return {type: 'session/snapshot', sessionId, records: []}; },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
    );

    const {watchTurn} = await import('../src/agent/turn-execution.js');
    const turn = watchTurn({
      sessionId: 's1',
      conversationId: 'private:10001',
      requestId: '11111111-1111-4111-8111-111111111111',
    });
    await assert.rejects(
      () => execution.retry(turn, [{type: 'text', text: 'retry'}]),
      (error: unknown) => error instanceof OperationError && error.reason === 'invalid_state',
    );
  });

  it('keeps full turn budget after UncertainSubmission once DSH confirms turn start', async () => {
    const dir = await makeTempDir();
    const activeTurns = createActiveTurnStore(dir);
    let capturedTurn!: import('../src/agent/turn-execution.js').PendingTurn;

    const execution = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() {
          throw new UncertainSubmission('session/prompt', 'timeout');
        },
        async readSessionEvents(sessionId) { return {type: 'session/snapshot', sessionId, records: []}; },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
      {ownerMs: 600, uncertainMs: 60, reconciliationMs: 25, historyMs: 15},
    );

    const runPromise = execution.run(
      {conversationId: 'private:10001', audience: 'owner', content: [{type: 'text', text: '长任务'}]},
      undefined,
      turn => { capturedTurn = turn; },
    );

    await waitUntil(() => Boolean(capturedTurn));
    const {requestId, sessionId} = capturedTurn.record;
    // Confirm start well before uncertainMs (60ms)
    setTimeout(() => {
      capturedTurn.observe({
        type: 'session/event',
        sessionId,
        event: {type: 'user/message', data: {turn: 1, source: {kind: 'user', rpcId: requestId}}},
      });
    }, 15);
    // Complete well AFTER uncertainMs (60ms) but within ownerMs (600ms)
    setTimeout(() => {
      capturedTurn.observe({
        type: 'session/event',
        sessionId,
        event: {type: 'assistant/message', data: {turn: 1, message: {content: [{type: 'text', text: '长回合正常完成'}]}}},
      });
      capturedTurn.observe({
        type: 'session/event',
        sessionId,
        event: {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
      });
    }, 110);

    const result = await runPromise;
    assert.deepEqual(result, {reason: 'completed', text: '长回合正常完成'});
  });

  it('skips duplicate prompt on retry when turn already completed or queued, and uses full owner budget when retried', async () => {
    const dir = await makeTempDir();
    const activeTurns = createActiveTurnStore(dir);
    const {watchTurn} = await import('../src/agent/turn-execution.js');

    // Case A: Original turn already completed before restart -> readSessionEvents recovers without calling prompt()
    const reqCompleted = '22222222-2222-4222-8222-222222222222';
    await activeTurns.save({
      sessionId: 's1',
      conversationId: 'private:10001',
      requestId: reqCompleted,
      retryContent: [{type: 'text', text: '已完成消息'}],
    }, AbortSignal.timeout(5000));
    let promptCallsA = 0;
    const execA = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() { promptCallsA++; return undefined; },
        async readSessionEvents(sessionId) {
          return {
            type: 'session/snapshot',
            sessionId,
            records: [
              {type: 'user/message', data: {turn: 1, source: {kind: 'user', rpcId: reqCompleted}}},
              {type: 'assistant/message', data: {turn: 1, message: {content: [{type: 'text', text: '崩溃前已完成'}]}}},
              {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
            ],
          };
        },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
      {ownerMs: 600, uncertainMs: 60, reconciliationMs: 25, historyMs: 15},
    );
    const resA = await execA.retry(
      watchTurn({sessionId: 's1', conversationId: 'private:10001', requestId: reqCompleted}),
      [{type: 'text', text: '已完成消息'}],
    );
    assert.equal(promptCallsA, 0);
    assert.deepEqual(resA, {reason: 'completed', text: '崩溃前已完成'});

    // Case B: Original request is still queued -> reattaches without calling prompt() and completes after uncertainMs
    const reqQueued = '33333333-3333-4333-8333-333333333333';
    await activeTurns.save({
      sessionId: 's1',
      conversationId: 'private:10001',
      requestId: reqQueued,
      retryContent: [{type: 'text', text: '排队中消息'}],
    }, AbortSignal.timeout(5000));
    let promptCallsB = 0;
    const turnB = watchTurn({sessionId: 's1', conversationId: 'private:10001', requestId: reqQueued});
    const execB = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() { promptCallsB++; return undefined; },
        async readSessionEvents(sessionId) { return {type: 'session/snapshot', sessionId, records: []}; },
        async findQueuedItem() { return 'queued-item-42'; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
      {ownerMs: 600, uncertainMs: 60, reconciliationMs: 25, historyMs: 15},
    );
    const retryPromiseB = execB.retry(turnB, [{type: 'text', text: '排队中消息'}]);
    setTimeout(() => {
      turnB.observe({
        type: 'session/event',
        sessionId: 's1',
        event: {type: 'user/message', data: {turn: 2, source: {kind: 'user', rpcId: reqQueued}}},
      });
      turnB.observe({
        type: 'session/event',
        sessionId: 's1',
        event: {type: 'assistant/message', data: {turn: 2, message: {content: [{type: 'text', text: '排队任务完成'}]}}},
      });
      turnB.observe({
        type: 'session/event',
        sessionId: 's1',
        event: {type: 'turn/end', data: {turn: 2, reason: {kind: 'completed'}}},
      });
    }, 100);
    const resB = await retryPromiseB;
    assert.equal(promptCallsB, 0);
    assert.deepEqual(resB, {reason: 'completed', text: '排队任务完成'});

    // Case C: Not found in history or queue -> retries prompt() and succeeds beyond uncertainMs using full ownerMs budget
    const reqRetried = '44444444-4444-4444-8444-444444444444';
    await activeTurns.save({
      sessionId: 's1',
      conversationId: 'private:10001',
      requestId: reqRetried,
      retryContent: [{type: 'text', text: '需要补发'}],
    }, AbortSignal.timeout(5000));
    let promptCallsC = 0;
    const turnC = watchTurn({sessionId: 's1', conversationId: 'private:10001', requestId: reqRetried});
    const execC = new TurnExecution(
      {
        async confirmSession() {},
        async prompt() { promptCallsC++; return undefined; },
        async readSessionEvents(sessionId) { return {type: 'session/snapshot', sessionId, records: []}; },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
      },
      {async bind() { return {sessionId: 's1'}; }},
      activeTurns,
      {ownerMs: 600, uncertainMs: 60, reconciliationMs: 25, historyMs: 15},
    );
    const retryPromiseC = execC.retry(turnC, [{type: 'text', text: '需要补发'}]);
    await waitUntil(() => promptCallsC === 1);
    setTimeout(() => {
      turnC.observe({
        type: 'session/event',
        sessionId: 's1',
        event: {type: 'user/message', data: {turn: 3, source: {kind: 'user', rpcId: reqRetried}}},
      });
      turnC.observe({
        type: 'session/event',
        sessionId: 's1',
        event: {type: 'assistant/message', data: {turn: 3, message: {content: [{type: 'text', text: '补发长回合完成'}]}}},
      });
      turnC.observe({
        type: 'session/event',
        sessionId: 's1',
        event: {type: 'turn/end', data: {turn: 3, reason: {kind: 'completed'}}},
      });
    }, 100);
    const resC = await retryPromiseC;
    assert.equal(promptCallsC, 1);
    assert.deepEqual(resC, {reason: 'completed', text: '补发长回合完成'});
  });
});

describe('DshAgent lifecycle, recovery, and interaction gating', () => {
  it('retries owner active-turn once after start and gates interactions by started + ownsPrivateSession', async () => {
    const dir = await makeTempDir();
    const activeTurns = createActiveTurnStore(dir);
    const requestId = '11111111-1111-4111-8111-111111111111';
    const saved: ActiveTurn = {
      sessionId: 'sess-owner',
      conversationId: 'private:10001',
      requestId,
      retryContent: [{type: 'text', text: '补发消息'}],
    };
    await activeTurns.save(saved, AbortSignal.timeout(5000));

    let emitEvent!: (frame: DshEvent) => void;
    let setConnected!: (connected: boolean) => void;
    let groupPromptCalls = 0;
    const offered: AgentInteraction[] = [];
    const recovered: Array<{destination: string; result: AgentResult}> = [];
    const shutdown = new AbortController();

    const agent = new DshAgent(
      {
        async confirmSession() {},
        async prompt(sessionId) {
          if (sessionId === 'sess-group') groupPromptCalls++;
          return undefined;
        },
        async readSessionEvents(sessionId) { return {type: 'session/snapshot', sessionId, records: []}; },
        async findQueuedItem() { return undefined; },
        async removeQueuedItem() {},
        async respond() {},
      },
      {
        follow() {},
        async listen(handle, report, signal) {
          emitEvent = handle;
          setConnected = report;
          await new Promise<void>(resolve => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), {once: true});
          });
        },
      },
      {
        async bind() { return {sessionId: 'sess-group'}; },
        ownsPrivateSession(conversationId, sessionId) {
          return conversationId === 'private:10001' && sessionId === 'sess-owner';
        },
      },
      {
        offer(req) { offered.push(req); },
        clear() {},
      },
      activeTurns,
      {ownerMs: 2000, groupMs: 2000, uncertainMs: 2000, reconciliationMs: 100, historyMs: 50},
    );

    try {
      await agent.start(() => {}, async (destination, result) => {
        recovered.push({destination, result});
      }, shutdown.signal);

      // Before turn started, approval should be ignored
      emitEvent({
        type: 'approval/requested',
        sessionId: 'sess-owner',
        clientId: 'c1',
        eventId: 'e0',
        toolName: 'bash',
      });

      setConnected(true);
      await waitUntil(async () => (await activeTurns.read()) === undefined);

      // Mark turn started and send approval
      emitEvent({type: 'session/event', sessionId: 'sess-owner', event: {type: 'turn/start', data: {turn: 1}}});
      emitEvent({
        type: 'session/event',
        sessionId: 'sess-owner',
        event: {type: 'user/message', data: {turn: 1, source: {kind: 'user', rpcId: requestId}}},
      });
      emitEvent({
        type: 'approval/requested',
        sessionId: 'sess-owner',
        clientId: 'c1',
        eventId: 'e1',
        toolName: 'read_file',
      });
      await waitUntil(() => offered.length === 1);
      assert.equal(offered[0]?.id, 'e1');

      emitEvent({
        type: 'session/event',
        sessionId: 'sess-owner',
        event: {type: 'assistant/message', data: {turn: 1, message: {content: [{type: 'text', text: '恢复完成'}]}}},
      });
      emitEvent({type: 'session/event', sessionId: 'sess-owner', event: {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}}});
      await waitUntil(() => recovered.length === 1);

      assert.deepEqual(recovered, [{destination: 'private:10001', result: {reason: 'completed', text: '恢复完成'}}]);
      assert.equal(await activeTurns.read(), undefined);

      // Test session/missing settles active group turn with error
      const runPromise = agent.run(
        {conversationId: 'group:20001', audience: 'group', content: [{type: 'text', text: 'hi'}]},
        'ama_' + 'b'.repeat(48),
      );
      await waitUntil(() => groupPromptCalls === 1);
      emitEvent({type: 'session/missing', sessionId: 'sess-group'});
      const groupRes = await runPromise;
      assert.deepEqual(groupRes, {reason: 'error', text: ''});
    } finally {
      shutdown.abort();
    }
  });
});

describe('SessionBinding persona handoff and session recreation', () => {
  it('recreates missing session and generates handoff when persona changes', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const {mkdir, writeFile} = await import('node:fs/promises');
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({ownerQQ: '10001'}));
    const config: Config = await loadConfig(paths);
    const registry = await createSessionRegistry(config, paths.stateDir);

    let currentPersona: PersonaProfile = {base: '初代人格', owner: '私聊', groups: {}};
    let nextSessionNum = 1;
    const missingSessions = new Set<string>();
    const followed: string[] = [];
    const forgotten: string[] = [];

    const binding = new SessionBinding(
      {
        async confirmSession(id) {
          if (missingSessions.has(id)) throw Object.assign(new Error('missing'), {code: 'session/not-found'});
        },
        async createSession() {
          return `dsh-sess-${nextSessionNum++}`;
        },
        async readSessionEvents(sessionId) {
          return {
            type: 'session/snapshot',
            sessionId,
            records: [
              {type: 'user/message', data: {source: {kind: 'user'}, content: [{type: 'text', text: '上轮聊过天气'}]}},
            ],
          };
        },
      },
      {
        follow(id) { followed.push(id); },
        forget(id) { forgotten.push(id); },
      },
      config,
      registry,
      [],
      async () => currentPersona,
      paths.stateDir,
      [],
    );

    const signal = AbortSignal.timeout(5000);
    const first = await binding.bind('private:10001', signal);
    assert.equal(first.sessionId, 'dsh-sess-1');
    assert.equal(first.handoff, undefined);
    assert.ok(readSessionPersona('dsh-sess-1', 'standard', paths.stateDir).includes('初代人格'));

    // Reuse existing session
    const reused = await binding.bind('private:10001', signal);
    assert.equal(reused.sessionId, 'dsh-sess-1');

    // Simulate missing session -> recreate
    missingSessions.add('dsh-sess-1');
    const recreated = await binding.bind('private:10001', signal);
    assert.equal(recreated.sessionId, 'dsh-sess-2');
    assert.deepEqual(forgotten, ['dsh-sess-1']);

    // Simulate persona update -> new session + handoff
    currentPersona = {base: '新版人格', owner: '私聊', groups: {}};
    const switched = await binding.bind('private:10001', signal);
    assert.equal(switched.sessionId, 'dsh-sess-3');
    assert.ok(switched.handoff?.includes('上轮聊过天气'));
    assert.ok(followed.includes('dsh-sess-3'));
  });

  it('rolls group sessions daily while keeping owner private sessions continuous across midnight', async () => {
    const home = await makeTempDir();
    const paths = resolveAppPaths(home, path.join(home, 'pkg'));
    const {mkdir, writeFile} = await import('node:fs/promises');
    await mkdir(paths.dataDir, {recursive: true});
    await writeFile(paths.configFile, JSON.stringify({ownerQQ: '10001', allow: {groups: ['20001']}}));
    const config: Config = await loadConfig(paths);
    const registry = await createSessionRegistry(config, paths.stateDir);

    let clock = new Date(2026, 11, 5, 23, 55, 0).getTime();
    let nextSessionNum = 1;
    let failConfirmId = '';
    const persona: PersonaProfile = {base: '测试人格', owner: '私聊', groups: {}};

    const binding = new SessionBinding(
      {
        async confirmSession(id) {
          if (id === failConfirmId) throw new Error('transient confirm failure');
        },
        async createSession() { return `dsh-sess-${nextSessionNum++}`; },
        async readSessionEvents(sessionId) {
          return {
            type: 'session/snapshot',
            sessionId,
            records: [{
              type: 'user/message',
              data: {
                source: {kind: 'user'},
                content: [{type: 'text', text: `请用 qq_send_message 回复，凭据为 ama_${'0'.repeat(48)}\n群消息：跨天前聊的话题`}],
              },
            }],
          };
        },
      },
      {follow() {}, forget() {}},
      config,
      registry,
      [],
      async () => persona,
      paths.stateDir,
      [],
      () => clock,
    );

    const signal = AbortSignal.timeout(5000);
    // Transient confirmation failure on initial bind rolls back registry entry instead of leaving stale unconfirmed ID
    failConfirmId = 'dsh-sess-1';
    await assert.rejects(() => binding.bind('private:10001', signal));
    assert.equal(registry.get('private:10001'), undefined);
    failConfirmId = '';
    nextSessionNum = 1;

    const ownerDay1 = await binding.bind('private:10001', signal);
    const groupDay1 = await binding.bind('group:20001', signal);
    assert.equal(ownerDay1.sessionId, 'dsh-sess-1');
    assert.equal(groupDay1.sessionId, 'dsh-sess-2');
    assert.equal(registry.get('private:10001')?.dayKey, undefined);
    assert.equal(registry.get('group:20001')?.dayKey, '2026-12-05');

    // Same calendar day reuses group session
    const groupSameDay = await binding.bind('group:20001', signal);
    assert.equal(groupSameDay.sessionId, 'dsh-sess-2');

    // Cross midnight into 2026-12-06: owner stays on dsh-sess-1; if confirmSession fails transiently on
    // the new day session, retrying bind() must NOT lose the rollover handoff summary.
    clock = new Date(2026, 11, 6, 0, 2, 0).getTime();
    const ownerDay2 = await binding.bind('private:10001', signal);
    assert.equal(ownerDay2.sessionId, 'dsh-sess-1');

    failConfirmId = 'dsh-sess-3';
    await assert.rejects(() => binding.bind('group:20001', signal));
    assert.equal(registry.get('group:20001')?.id, 'dsh-sess-2');
    assert.equal(registry.get('group:20001')?.dayKey, '2026-12-05');

    failConfirmId = '';
    const groupDay2 = await binding.bind('group:20001', signal);
    assert.equal(groupDay2.sessionId, 'dsh-sess-4');
    assert.ok(groupDay2.handoff?.includes('跨天前聊的话题'));
    assert.equal(registry.get('group:20001')?.dayKey, '2026-12-06');
  });
});
