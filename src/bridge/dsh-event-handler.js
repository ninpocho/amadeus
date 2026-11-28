export function createDshEventHandler(ops) {
    return async function handleDshEnvelope({ payload: frame, rpcId }) {
        switch (frame.type) {
            case 'session/snapshot': {
                try {
                    ops.recordSessionSnapshot(frame.sessionId, frame.snapshot);
                }
                catch (error) {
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
                if (ops.guardTurnEvent(frame.sessionId, key, frame.event))
                    return;
                if (ops.isCurrentSession(key, frame.sessionId))
                    await ops.handleQQTurn(key, frame);
                return;
            }
            case 'question/requested':
            case 'approval/requested': {
                if (ops.learnerTurns.has(frame.sessionId))
                    return ops.respondToLearner(frame);
                const key = ops.keyOf(frame.sessionId);
                if (!key)
                    return;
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
