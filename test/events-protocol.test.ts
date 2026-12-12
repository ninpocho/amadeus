import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sessionFrame, sessionSnapshot, waterfall } from '../src/agent/events.js';

describe('DSH 0.2.2+ event protocol adapters', () => {
  it('parses session/events wrapped records and WS session/follow snapshots', () => {
    const snapshot = sessionSnapshot('sess-1', [
      {
        type: 'event',
        event: {
          type: 'turn/end',
          seq: 23,
          time: 1796451868291,
          data: {turn: 1, reason: {kind: 'completed'}},
        },
      },
    ]);
    assert.deepEqual(snapshot, {
      type: 'session/snapshot',
      sessionId: 'sess-1',
      records: [
        {
          type: 'turn/end',
          seq: 23,
          time: 1796451868291,
          data: {turn: 1, reason: {kind: 'completed'}},
        },
      ],
    });

    const live = sessionFrame('sess-1', {
      type: 'event',
      event: {type: 'turn/start', seq: 24, data: {turn: 2}},
    });
    assert.deepEqual(live, {
      type: 'session/event',
      sessionId: 'sess-1',
      event: {type: 'turn/start', seq: 24, data: {turn: 2}},
    });
  });

  it('translates DSH $events waterfall approval and question requests', () => {
    const approval = waterfall('client-1', {
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'evt-1',
      agentId: 'sess-1',
      request: {toolName: 'probe_approval', reason: 'Synthetic approval check.'},
    });
    assert.deepEqual(approval, {
      type: 'approval/requested',
      sessionId: 'sess-1',
      clientId: 'client-1',
      eventId: 'evt-1',
      toolName: 'probe_approval',
      reason: 'Synthetic approval check.',
    });

    const question = waterfall('client-1', {
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'evt-2',
      agentId: 'sess-1',
      request: {questions: [{id: 'q1', question: 'Choose a probe option.', multiSelect: false}]},
    });
    assert.deepEqual(question, {
      type: 'question/requested',
      sessionId: 'sess-1',
      clientId: 'client-1',
      eventId: 'evt-2',
      questions: [{id: 'q1', question: 'Choose a probe option.', multiSelect: false}],
    });
  });
});
