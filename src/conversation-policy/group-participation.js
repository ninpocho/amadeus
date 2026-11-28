export function newGroupActivity() {
    return { messageTimes: [], cooldownUntil: 0, day: '', rounds: 0 };
}
function setting(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : fallback;
}
export function canDispatchGroupWake(reason, state, config, now) {
    if (reason === 'ownerMention')
        return true;
    const used = state.day === new Date(now).toDateString() ? state.rounds : 0;
    return used < Math.floor(setting(config.dailyLimit, 10)) &&
        (reason === 'atMention' || now >= state.cooldownUntil);
}
export function groupMessageWake(groupId, senderId, owner, atSelf, state, config, now, random = Math.random) {
    if (owner && atSelf)
        return 'ownerMention';
    if (Array.isArray(config.wakeBlacklist) && config.wakeBlacklist.some(id => String(id) === senderId))
        return null;
    const reason = atSelf ? 'atMention' : 'probability';
    if (!canDispatchGroupWake(reason, state, config, now))
        return null;
    if (atSelf)
        return reason;
    const rates = config.groups?.[groupId];
    const initial = setting(rates?.initialPercent, setting(config.initialPercent, 20));
    const increment = setting(rates?.incrementPercent, setting(config.incrementPercent, 5));
    state.messageTimes = state.messageTimes.filter(time => time > now - 300_000);
    const chance = Math.min(100, initial + state.messageTimes.length * increment);
    state.messageTimes.push(now);
    return random() * 100 < chance ? reason : null;
}
export function noteGroupSpeech(state, now, chargeRound) {
    const day = new Date(now).toDateString();
    if (state.day !== day) {
        state.day = day;
        state.rounds = 0;
    }
    if (chargeRound)
        state.rounds++;
    state.messageTimes = [];
    state.cooldownUntil = now + 30 * 60_000;
}
