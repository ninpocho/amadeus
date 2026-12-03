import { OperationError } from '../failure.js';

export class TurnDeadlineExceeded extends OperationError {
  constructor() { super('wait_for_turn', 'timeout'); }
}

export async function withTurnDeadline<T>(expiresAt: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const remaining = expiresAt - performance.now();
  if (remaining <= 0) throw new TurnDeadlineExceeded();
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new TurnDeadlineExceeded();
    deadline.reject(error);
    controller.abort(error);
  }, Math.ceil(remaining));
  try {
    return await Promise.race([deadline.promise, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
