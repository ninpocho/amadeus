import { OperationError } from '../failure.js';

export type RecoveryState = 'idle' | 'retrying';

const UNCERTAIN_TURN_TIMEOUT_MS = 30_000;

export async function withTurnDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new OperationError('wait_for_turn', 'timeout');
    deadline.reject(error);
    controller.abort(error);
  }, UNCERTAIN_TURN_TIMEOUT_MS);
  try {
    return await Promise.race([deadline.promise, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}
