import { failureReason, OperationError, type FailureReason } from './failure.js';

export function logEvent(level: 'info' | 'warn' | 'error', event: string, operation: string,
  reason?: FailureReason, exit?: {code?: number; signal?: NodeJS.Signals}): void {
  console.error(JSON.stringify({time: new Date().toISOString(), level, event, operation, reason,
    exitCode: exit?.code, signal: exit?.signal}));
}

export function logFailure(level: 'warn' | 'error', event: string, operation: string, error: unknown,
  fallback?: FailureReason): void {
  logEvent(level, event, error instanceof OperationError ? error.operation : operation, failureReason(error, fallback));
}
