import type { AgentResult } from '../core/contracts.js';
import type { ActiveTurn } from './active-turn.js';
import type { SessionFrame } from './events.js';
import { createTurnTracker } from './turn-tracker.js';

export interface PendingTurn {
  readonly record: ActiveTurn;
  readonly result: Promise<AgentResult>;
  readonly startedPromise: Promise<void>;
  readonly signal: AbortSignal;
  readonly started: boolean;
  readonly outcome: AgentResult | undefined;
  settle(value: AgentResult): void;
  observe(frame: SessionFrame): void;
  dispose(): void;
}

/**
 * Observes DSH session frames for a single `requestId`, exposing both
 * `startedPromise` (resolved as soon as DSH confirms turn start/end) and `result`.
 */
export function watchTurn(record: ActiveTurn): PendingTurn {
  const result = Promise.withResolvers<AgentResult>();
  const started = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const tracker = createTurnTracker(record.requestId);
  let outcome: AgentResult | undefined;

  function settle(value: AgentResult): void {
    if (outcome) return;
    outcome = value;
    lifetime.abort();
    result.resolve(value);
  }

  return {
    record,
    result: result.promise,
    startedPromise: started.promise,
    signal: lifetime.signal,
    get started() { return tracker.started; },
    get outcome() { return outcome; },
    settle,
    observe(frame: SessionFrame) {
      if (outcome || frame.sessionId !== record.sessionId) return;
      const ended = tracker.observe(frame);
      if (tracker.started) started.resolve();
      if (ended) {
        const reason = ended.reason === 'completed' ? 'completed' : ended.reason === 'error' ? 'error' : 'cancelled';
        settle({reason, text: ended.text});
      }
    },
    dispose() { lifetime.abort(); },
  };
}
