import { failureReason, OperationError, type FailureReason } from './failure.js';

export function logEvent(level: 'info' | 'warn' | 'error', event: string, operation: string,
  reason?: FailureReason): void {
  console.error(JSON.stringify({time: new Date().toISOString(), level, event, operation, reason}));
}

export function logFailure(level: 'warn' | 'error', event: string, operation: string, error: unknown,
  fallback?: FailureReason): void {
  logEvent(level, event, error instanceof OperationError ? error.operation : operation, failureReason(error, fallback));
}
