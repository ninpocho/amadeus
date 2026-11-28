export function createTurnTracker(createCollector, isSendTool, log) {
    const active = new Map();
    function handleEvent(sessionId, event, now = Date.now()) {
        const data = event.data;
        if (event.type === 'turn/start' && data.turn != null) {
            active.set(sessionId, { turn: data.turn, startedAt: now, collector: createCollector(),
                calls: new Map(), sent: false, leaseReported: false });
        }
        const state = active.get(sessionId);
        if (!state || (data?.turn != null && data.turn !== state.turn))
            return null;
        if (event.type === 'tool/call' && data.callId != null) {
            state.calls.set(String(data.callId), data.name ?? '');
        }
        else if (event.type === 'tool/result') {
            const message = data.message;
            const callId = message?.source?.callId;
            if (callId != null) {
                const name = state.calls.get(String(callId));
                state.calls.delete(String(callId));
                if (name && isSendTool(name) && message?.isError !== true && message?.content?.[0]?.isError !== true) {
                    state.sent = true;
                }
            }
        }
        const ended = state.collector.push(event);
        if (!ended)
            return null;
        active.delete(sessionId);
        return { ...ended, sendToolSucceeded: state.sent };
    }
    function restore(sessionId, records) {
        if (!Array.isArray(records))
            return;
        const events = records.map(entry => entry && 'event' in entry ? entry.event : entry);
        const open = new Map();
        for (const [index, event] of events.entries()) {
            const turn = event?.data?.turn;
            if (turn == null)
                continue;
            if (event.type === 'turn/start')
                open.set(turn, index);
            if (event.type === 'turn/end')
                open.delete(turn);
        }
        const start = [...open.values()].at(-1);
        if (start == null)
            return;
        const previous = active.get(sessionId);
        const now = previous && previous.turn === events[start].data.turn ? previous.startedAt : Date.now();
        for (const event of events.slice(start)) {
            if (event?.data && (event.data.turn == null || event.data.turn === events[start].data.turn)) {
                handleEvent(sessionId, event, now);
            }
        }
    }
    function isBusy(sessionId) {
        const state = active.get(sessionId);
        if (!state)
            return false;
        if (Date.now() - state.startedAt < 15 * 60_000)
            return true;
        if (!state.leaseReported) {
            state.leaseReported = true;
            log(`[reserved2] 回合判忙租约已过期（${sessionId}），继续接收迟到的回复`);
        }
        return false;
    }
    function toolName(sessionId, callId) {
        return callId == null ? '' : active.get(sessionId)?.calls.get(String(callId)) ?? '';
    }
    return { handleEvent, restore, isBusy, toolName, has: (id) => active.has(id),
        discardSession: (id) => active.delete(id), clear: () => active.clear() };
}
