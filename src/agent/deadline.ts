import { OperationError } from '../failure.js';

export class TurnDeadlineExceeded extends OperationError {
  constructor() { super('wait_for_turn', 'timeout'); }
}

export async function withTurnDeadline<T>(
  expiresAt: number,
  run: (signal: AbortSignal) => Promise<T>,
  outerSignal?: AbortSignal,
): Promise<T> {
  outerSignal?.throwIfAborted();
  const remaining = expiresAt - performance.now();
  if (remaining <= 0) throw new TurnDeadlineExceeded();
  const controller = new AbortController();
  const abortRace = Promise.withResolvers<never>();
  const onOuterAbort = () => {
    const reason = outerSignal?.reason ?? new Error('aborted');
    abortRace.reject(reason);
    controller.abort(reason);
  };
  outerSignal?.addEventListener('abort', onOuterAbort, {once: true});
  const timer = setTimeout(() => {
    const error = new TurnDeadlineExceeded();
    abortRace.reject(error);
    controller.abort(error);
  }, Math.ceil(remaining));
  try {
    return await Promise.race([abortRace.promise, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
    controller.abort();
  }
}
