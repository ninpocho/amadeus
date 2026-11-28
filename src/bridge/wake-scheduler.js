const priority = {
    ownerMention: 110, private: 100, atMention: 90, question: 80, speaker: 75,
    nameMention: 70, keyword: 60, anyMessage: 50, replyCheck: 40, timeout: 30,
    history: 25, backlog: 22, proactiveCheck: 20,
};
const timerReasons = new Set(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin', 'history', 'backlog']);
export function isTimerWakeReason(reason) {
    return timerReasons.has(reason.split(':')[0]);
}
function relevant(st, wake) {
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
        if (!st.pendingWakeTimer && ops.busy(key, st)) {
            defer(st, reason, source);
            return;
        }
        const batch = st.batch ??= [];
        remember(batch, reason, source);
        st.pendingWakeReason = strongest(batch)?.reason;
        if (st.pendingWakeTimer)
            return;
        st.pendingWakeTimer = ops.startBatch(key, st, () => {
            const wake = strongest(batch.filter(item => relevant(st, item)));
            cancelBatch(st);
            if (!wake || !ops.allowed(key))
                return;
            const sourceSeq = isTimerWakeReason(wake.reason) ? undefined : wake.seq;
            void ops.dispatch(key, wake.reason, sourceSeq).catch(error => ops.log(`唤醒投递失败 ${key} (${wake.reason})：${error}`));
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
            if (wake.reason === 'timeout')
                ops.restoreSleep(key);
            else if (wake.reason === 'replyCheck')
                ops.restoreReplyCheck(key);
            else if (wake.reason !== 'proactiveCheck')
                schedule(key, wake.reason, wake.seq);
        }
    }
    return { schedule, onTurnEnd, cancelBatch, defer };
}
