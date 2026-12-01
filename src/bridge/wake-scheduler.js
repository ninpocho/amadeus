const priority = {
    ownerMention: 110, private: 100, atMention: 90,
    replyCheck: 40,
    history: 25, backlog: 22, proactiveCheck: 20, queueContinuation: 10,
};
const timerReasons = new Set(['replyCheck', 'proactiveCheck', 'bootstrap', 'admin', 'history', 'backlog']);
export function isTimerWakeReason(reason) {
    return timerReasons.has(reason.split(':')[0]);
}
function relevant(st, wake) {
    if (wake.reason === 'queueContinuation') {
        const head = st.unread[0];
        return Boolean(head && (head.seq ?? 0) <= wake.seq);
    }
    return isTimerWakeReason(wake.reason) || st.unread.some(message => message.seq === wake.seq);
}
function strongest(items) {
    return items.reduce((best, item) => {
        const rank = (reason) => priority[reason.split(':')[0]] ?? 0;
        return !best || rank(item.reason) > rank(best.reason) ? item : best;
    }, undefined);
}
function remember(items, reason, seq) {
    const existing = items.find(item => item.reason === reason);
    if (existing)
        existing.seq = Math.max(seq, existing.seq);
    else
        items.push({ reason, seq });
}
export function createWakeScheduler(ops) {
    function cancelBatch(st) {
        if (st.pendingWakeTimer)
            clearTimeout(st.pendingWakeTimer);
        st.pendingWakeTimer = null;
        st.pendingWakeReason = null;
        st.batch = [];
    }
    function defer(st, reason, seq = st.lastUnreadSeq) {
        remember(st.pendingWakeReasons ??= [], reason, seq);
        if (st.pendingWakeReasons.length > 20)
            st.pendingWakeReasons.shift();
        return seq;
    }
    function schedule(key, reason, seq) {
        if (!ops.allowed(key))
            return;
        const st = ops.state(key);
        const source = seq ?? st.lastUnreadSeq;
        if (!st.pendingWakeTimer && reason !== 'queueContinuation' && ops.busy(key, st)) {
            defer(st, reason, source);
            return;
        }
        const batch = st.batch ??= [];
        remember(batch, reason, source);
        st.pendingWakeReason = strongest(batch)?.reason;
        if (st.pendingWakeTimer)
            return;
        st.pendingWakeTimer = ops.startBatch(key, st, () => {
            const eligible = batch.filter(item => relevant(st, item));
            const wake = strongest(eligible);
            cancelBatch(st);
            if (!wake || !ops.allowed(key))
                return;
            const continuation = eligible.find(item => item.reason === 'queueContinuation');
            const sourceSeq = isTimerWakeReason(wake.reason) ? undefined : wake.seq;
            void ops.dispatch(key, wake.reason, sourceSeq).then(result => {
                if (continuation && continuation !== wake && (!result || result.skipped) && ops.allowed(key)
                    && ops.state(key) === st && relevant(st, continuation)) {
                    return ops.dispatch(key, continuation.reason, continuation.seq);
                }
            }).catch(error => ops.log(`唤醒投递失败 ${key} (${wake.reason})：${error}`));
        }, ops.delay(key, reason, st));
    }
    function onTurnEnd(key) {
        const st = ops.state(key);
        const pending = st.pendingWakeReasons?.splice(0) ?? [];
        if (!ops.allowed(key))
            return;
        for (const wake of pending) {
            if (!relevant(st, wake))
                continue;
            if (wake.reason === 'replyCheck')
                ops.restoreReplyCheck(key);
            else if (wake.reason !== 'proactiveCheck')
                schedule(key, wake.reason, wake.seq);
        }
    }
    return { schedule, onTurnEnd, cancelBatch, defer };
}
