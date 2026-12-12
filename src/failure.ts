import { isRecord } from './record.js';

const systemReasons = new Map<string, FailureReason>([
  ['ENOENT', 'not_found'], ['session/not-found', 'not_found'],
  ['EACCES', 'permission_denied'], ['EPERM', 'permission_denied'],
  ['EADDRINUSE', 'address_in_use'], ['ENOSPC', 'storage_full'],
  ['ECONNREFUSED', 'connection_refused'], ['ECONNRESET', 'connection_lost'],
  ['EPIPE', 'connection_lost'], ['UND_ERR_SOCKET', 'connection_lost'],
  ['ENOTFOUND', 'network_error'], ['EHOSTUNREACH', 'network_error'],
  ['ETIMEDOUT', 'timeout'], ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
  ['UND_ERR_HEADERS_TIMEOUT', 'timeout'], ['UND_ERR_BODY_TIMEOUT', 'timeout'],
]);

export type FailureReason = 'not_found' | 'permission_denied' | 'address_in_use' | 'storage_full'
  | 'connection_refused' | 'connection_lost' | 'network_error' | 'timeout' | 'cancelled'
  | 'invalid_json' | 'invalid_config' | 'invalid_response' | 'invalid_state'
  | 'authentication_failed' | 'host_error' | 'request_rejected' | 'unknown';

export interface OperationErrorOptions extends ErrorOptions {
  code?: string;
  status?: number;
}

export class OperationError extends Error {
  readonly code?: string;
  readonly status?: number;

  constructor(readonly operation: string, readonly reason: FailureReason, options?: OperationErrorOptions) {
    super(operation, options);
    this.code = options?.code;
    this.status = options?.status;
  }
}

export function failureReason(error: unknown, fallback: FailureReason = 'unknown'): FailureReason {
  let cause = error;
  for (let depth = 0; depth < 5 && isRecord(cause); depth++) {
    if (cause instanceof OperationError) return cause.reason;
    const reason = typeof cause.code === 'string' ? systemReasons.get(cause.code) : undefined;
    if (reason) return reason;
    if (cause instanceof Error) {
      if (cause.name === 'TimeoutError') return 'timeout';
      if (cause.name === 'AbortError') return 'cancelled';
      if (cause instanceof SyntaxError) return 'invalid_json';
    }
    cause = cause.cause;
  }
  return fallback;
}

export function httpFailure(status: number): FailureReason {
  if (status === 401) return 'authentication_failed';
  if (status === 403) return 'permission_denied';
  return status >= 500 ? 'host_error' : 'request_rejected';
}
