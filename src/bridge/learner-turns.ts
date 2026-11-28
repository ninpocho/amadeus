import type { TurnEvent } from './turn-tracker.js';

type Collector = { push(event: TurnEvent): { reason: { kind: string }; text: string } | null };
type Waiter = { resolve(text: string): void; reject(error: Error): void };
type Session = { collector: Collector | null; waiters: Waiter[]; retired: boolean };

export function createLearnerTurns(makeCollector: () => Collector) {
  const sessions = new Map<string, Session>();

  function follow(id: string) {
    const session = sessions.get(id);
    if (session) session.retired = false;
    else sessions.set(id, { collector: null, waiters: [], retired: false });
  }

  function prune(id: string, session: Session) {
    if (session.retired && !session.collector && !session.waiters.length) sessions.delete(id);
  }

  function retire(id: string) {
    const session = sessions.get(id);
    if (session) {
      session.retired = true;
      prune(id, session);
    }
  }

  function wait(id: string, timeoutMs = 120000) {
    const session = sessions.get(id);
    if (!session) throw new Error('学习会话尚未订阅');
    let cancel!: () => void;
    const promise = new Promise<string>((resolve, reject) => {
      const waiter: Waiter = {
        resolve(text) { cancel(); resolve(text); },
        reject(error) { cancel(); reject(error); },
      };
      const timer = setTimeout(() => waiter.reject(Object.assign(
        new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`), { code: 'LEARNER_TURN_TIMEOUT' }
      )), timeoutMs);
      cancel = () => {
        clearTimeout(timer);
        const index = session.waiters.indexOf(waiter);
        if (index >= 0) session.waiters.splice(index, 1);
        prune(id, session);
      };
      session.waiters.push(waiter);
    });
    return Object.assign(promise, { cancel });
  }

  function handle(id: string, event: TurnEvent) {
    const session = sessions.get(id);
    if (!session) return;
    // 重连后可能先收到正文或结束事件，等待中的学习任务仍可接收结果。
    if (!session.collector && (event.type === 'turn/start' ||
        (session.waiters.length && (event.type === 'assistant/message' || event.type === 'turn/end')))) {
      session.collector = makeCollector();
    }
    const ended = session.collector?.push(event);
    if (!ended) return;
    session.collector = null;
    const waiter = session.waiters[0];
    if (ended.reason.kind === 'completed' && ended.text.trim()) waiter?.resolve(ended.text);
    else waiter?.reject(new Error(`学习会话 turn 未正常完成：${ended.reason.kind}`));
    prune(id, session);
  }
  return { follow, retire, wait, handle, has: (id: string) => sessions.has(id) };
}
