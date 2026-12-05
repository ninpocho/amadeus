import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { failureReason, OperationError, type FailureReason } from './failure.js';
import { isRecord } from './record.js';

const SAFE_CODE = /^[A-Za-z0-9_./-]{1,64}$/u;
const DEFAULT_MAX_LOG_BYTES = 512 * 1024;

export interface LogDetails {
  code?: string;
  status?: number;
  exitCode?: number;
  signal?: NodeJS.Signals;
}

export interface FileLogger {
  write(line: string): void;
  flush(): Promise<void>;
}

function safeCode(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined;
}

function safeStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

export function extractErrorDetails(error: unknown): {code?: string; status?: number} {
  let code: string | undefined;
  let status: number | undefined;
  let cause = error;
  for (let depth = 0; depth < 5 && isRecord(cause); depth++) {
    code ??= safeCode(cause.code);
    status ??= safeStatus(cause.status);
    if (code && status) break;
    cause = cause.cause;
  }
  return {code, status};
}

export function createFileLogger(logFile: string, maxBytes = DEFAULT_MAX_LOG_BYTES): FileLogger {
  let queue = Promise.resolve();
  let ensuredDir = false;

  async function append(line: string): Promise<void> {
    if (!ensuredDir) {
      await mkdir(path.dirname(logFile), {recursive: true});
      ensuredDir = true;
    }
    const info = await stat(logFile).catch(() => undefined);
    if (info && info.size >= maxBytes) {
      await rename(logFile, logFile + '.1').catch(() => {});
    }
    await appendFile(logFile, line + '\n', {encoding: 'utf8', mode: 0o600});
  }

  return {
    write(line: string) {
      queue = queue.then(() => append(line)).catch(() => {});
    },
    flush() {
      return queue;
    },
  };
}

let activeFileLogger: FileLogger | undefined;

export function enableFileLogging(stateDir: string, filename = 'bridge.log', maxBytes = DEFAULT_MAX_LOG_BYTES): FileLogger {
  const logger = createFileLogger(path.join(stateDir, filename), maxBytes);
  activeFileLogger = logger;
  return logger;
}

export function logEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  operation: string,
  reason?: FailureReason,
  details?: LogDetails | {code?: number; signal?: NodeJS.Signals},
): void {
  let exitCode: number | undefined;
  let signal: NodeJS.Signals | undefined;
  let code: string | undefined;
  let status: number | undefined;
  if (details) {
    if ('exitCode' in details || 'status' in details || typeof details.code === 'string') {
      const typed = details as LogDetails;
      code = safeCode(typed.code);
      status = safeStatus(typed.status);
      exitCode = typed.exitCode;
      signal = typed.signal;
    } else {
      exitCode = typeof details.code === 'number' ? details.code : undefined;
      signal = details.signal;
    }
  }
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    event,
    operation,
    reason,
    code,
    status,
    exitCode,
    signal,
  });
  console.error(line);
  activeFileLogger?.write(line);
}

export function logFailure(
  level: 'warn' | 'error',
  event: string,
  operation: string,
  error: unknown,
  fallback?: FailureReason,
): void {
  const details = extractErrorDetails(error);
  logEvent(
    level,
    event,
    error instanceof OperationError ? error.operation : operation,
    failureReason(error, fallback),
    details,
  );
}
