type Wake = { reason: string; seq: number };
type State = {
  unread: { seq: number }[];
  lastUnreadSeq: number;
  pendingWakeTimer: ReturnType<typeof setTimeout> | null;
  pendingWakeReason?: string | null;
  pendingWakeReasons?: Wake[];
  batch?: Wake[];
};

type Operations = {
  state(key: string): State;
  allowed(key: string): boolean;
  busy(key: string, st: State): boolean;
  delay(key: string, reason: string, st: State): number;
  startBatch(key: string, st: State, fire: () => void, delay: number): ReturnType<typeof setTimeout>;
  dispatch(key: string, reason: string, seq?: number): Promise<unknown>;
  restoreSleep(key: string): void;
  restoreReplyCheck(key: string): void;
  log(message: string): void;
};

const priority: Record<string, number> = {
  ownerMention: 110, private: 100, atMention: 90, question: 80, speaker: 75,
  nameMention: 70, keyword: 60, anyMessage: 50, replyCheck: 40, timeout: 30,
  history: 25, backlog: 22, proactiveCheck: 20,
};
const timerReasons = new Set(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin', 'history', 'backlog']);

export function isTimerWakeReason(reason: string) {
  return timerReasons.has(reason.split(':')[0]);
}

function relevant(st: State, wake: Wake) {
  return isTimerWakeReason(wake.reason) || st.unread.some(message => message.seq === wake.seq);
}

function strongest(items: Wake[]) {
  return items.reduce<Wake | undefined>((best, item) => {
    const rank = (reason: string) => priority[reason.split(':')[0]] ?? 0;
    return !best || rank(item.reason) > rank(best.reason) ? item : best;
  }, undefined);
}

function remember(items: Wake[], reason: string, seq: number) {
  const existing = items.find(item => item.reason === reason);
  if (existing) existing.seq = Math.max(seq, existing.seq);
  else items.push({ reason, seq });
}

export function createWakeScheduler(ops: Operations) {
  function cancelBatch(st: State) {
    if (st.pendingWakeTimer) clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeReason = null;
    st.batch = [];
  }

  function defer(st: State, reason: string, seq = st.lastUnreadSeq) {
    remember(st.pendingWakeReasons ??= [], reason, seq);
    if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.shift();
    return seq;
  }

  function schedule(key: string, reason: string, seq?: number) {
    if (!ops.allowed(key)) return;
    const st = ops.state(key);
    const source = seq ?? st.lastUnreadSeq;
    if (!st.pendingWakeTimer && ops.busy(key, st)) {
      defer(st, reason, source);
      return;
    }
    const batch = st.batch ??= [];
    remember(batch, reason, source);
    st.pendingWakeReason = strongest(batch)?.reason;
    if (st.pendingWakeTimer) return;
    st.pendingWakeTimer = ops.startBatch(key, st, () => {
      const wake = strongest(batch.filter(item => relevant(st, item)));
      cancelBatch(st);
      if (!wake || !ops.allowed(key)) return;
      const sourceSeq = isTimerWakeReason(wake.reason) ? undefined : wake.seq;
      void ops.dispatch(key, wake.reason, sourceSeq).catch(error => ops.log(`唤醒投递失败 ${key} (${wake.reason})：${error}`));
    }, ops.delay(key, reason, st));
  }

  function onTurnEnd(key: string) {
    const st = ops.state(key);
    const pending = st.pendingWakeReasons?.splice(0) ?? [];
    if (!ops.allowed(key)) return;
    for (const wake of pending) {
      if (!relevant(st, wake)) continue;
      if (wake.reason === 'timeout') ops.restoreSleep(key);
      else if (wake.reason === 'replyCheck') ops.restoreReplyCheck(key);
      else if (wake.reason !== 'proactiveCheck') schedule(key, wake.reason, wake.seq);
    }
  }

  return { schedule, onTurnEnd, cancelBatch, defer };
}
