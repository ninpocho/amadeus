import type { TurnEvent } from './turn-tracker.js';

type Snapshot = { records?: (TurnEvent | { type: 'event'; event: TurnEvent })[] };
type SessionEvent = { type: 'session/event'; sessionId: string; event: TurnEvent };
type Request = { sessionId: string; clientId: string; eventId: string } & (
  { type: 'question/requested'; questions: { id: string; question: string; options?: { label: string }[] }[] } |
  { type: 'approval/requested'; reason?: string; toolName?: string }
);
export type DshEnvelope = {
  rpcId?: string | number;
  payload: SessionEvent | Request | { type: 'session/snapshot'; sessionId: string; snapshot: Snapshot } |
    { type: 'stream/error'; error: unknown };
};

type Operations = {
  keyOf(id: string): string | undefined;
  isCurrentSession(key: string, id: string): boolean;
  learnerTurns: { has(id: string): boolean; handle(id: string, event: TurnEvent): void };
  recordSessionSnapshot(id: string, snapshot: Snapshot): void;
  restoreTurn(id: string, records: NonNullable<Snapshot['records']>): void;
  recordSessionUsage(id: string, event: TurnEvent): void;
  recordMappedTelemetry(key: string, frame: SessionEvent): void;
  guardTurnEvent(id: string, key: string, event: TurnEvent): boolean;
  handleQQTurn(key: string, frame: SessionEvent): Promise<void>;
  cancelPendingEntry(request: Request & { kind: 'question' | 'approval' }): Promise<unknown>;
  respondToLearner(request: Request): Promise<void>;
  presentInteraction(key: string, request: Request, rpcId: DshEnvelope['rpcId']): Promise<void>;
  log(message: string, detail?: unknown): void;
};

export function createDshEventHandler(ops: Operations) {
  return async function handleDshEnvelope({ payload: frame, rpcId }: DshEnvelope) {
    switch (frame.type) {
      case 'session/snapshot': {
        try {
          ops.recordSessionSnapshot(frame.sessionId, frame.snapshot);
        } catch (error) {
          ops.log(`会话快照记账失败 (${frame.sessionId})`, error instanceof Error ? error.message : String(error));
        }
        const key = ops.keyOf(frame.sessionId);
        if (key && ops.isCurrentSession(key, frame.sessionId) && frame.snapshot?.records) {
          ops.restoreTurn(frame.sessionId, frame.snapshot.records);
        }
        return;
      }
      case 'session/event': {
        ops.recordSessionUsage(frame.sessionId, frame.event);
        const key = ops.keyOf(frame.sessionId);
        if (!key) {
          ops.learnerTurns.handle(frame.sessionId, frame.event);
          return;
        }
        ops.recordMappedTelemetry(key, frame);
        if (ops.guardTurnEvent(frame.sessionId, key, frame.event)) return;
        if (ops.isCurrentSession(key, frame.sessionId)) await ops.handleQQTurn(key, frame);
        return;
      }
      case 'question/requested':
      case 'approval/requested': {
        if (ops.learnerTurns.has(frame.sessionId)) return ops.respondToLearner(frame);
        const key = ops.keyOf(frame.sessionId);
        if (!key) return;
        if (!ops.isCurrentSession(key, frame.sessionId)) {
          await ops.cancelPendingEntry({ ...frame, kind: frame.type === 'question/requested' ? 'question' : 'approval' });
          return;
        }
        await ops.presentInteraction(key, frame, rpcId);
        return;
      }
      case 'stream/error':
        ops.log('事件流错误', frame.error);
    }
  };
}
