import { once } from 'node:events';
import { ZodError } from 'zod';
import { startApplication } from './application.js';
import { resolveAppPaths } from './config.js';
import {
  parseBridgeControlRequest,
  parseLaunchUrl,
  type BridgeControlOp,
  type BridgeStatus,
} from './core/bridge-ipc.js';
import { enableFileLogging, logFailure } from './log.js';
import { OperationError } from './failure.js';

const shutdown = new AbortController();
const fileLogger = enableFileLogging(resolveAppPaths().stateDir);

async function start(): Promise<void> {
  if (!process.argv.includes('--dsh-managed')) return startApplication(undefined, undefined, shutdown.signal);
  if (!process.connected) throw new OperationError('connect_desktop_host', 'connection_lost');

  process.once('disconnect', () => shutdown.abort());
  const [rawLaunchUrl] = await once(process, 'message', {signal: shutdown.signal}) as [unknown];
  const launchUrl = parseLaunchUrl(rawLaunchUrl);
  if (!launchUrl) throw new OperationError('read_launch_url', 'invalid_config');

  let controlHandler: ((op: BridgeControlOp, payload: unknown) => Promise<unknown>) | undefined;
  const onControlMessage = (raw: unknown) => {
    const req = parseBridgeControlRequest(raw);
    if (!req) return;
    const reply = (
      ok: boolean,
      data?: unknown,
      error?: string,
      errorKind?: 'validation' | 'not_ready' | 'internal',
    ) => {
      if (process.connected) {
        process.send?.({kind: 'ipc_response', id: req.id, ok, data, error, errorKind}, () => {});
      }
    };
    if (!controlHandler) {
      reply(false, undefined, 'bridge_not_ready', 'not_ready');
      return;
    }
    void controlHandler(req.op, req.payload).then(
      data => reply(true, data),
      err => {
        const isValidation = err instanceof ZodError ||
          (err instanceof OperationError && err.reason === 'invalid_config');
        reply(
          false,
          undefined,
          err instanceof Error ? err.message : 'control_failed',
          isValidation ? 'validation' : 'internal',
        );
      },
    );
  };
  process.on('message', onControlMessage);
  try {
    await startApplication(
      launchUrl,
      (status: BridgeStatus) => {
        if (process.connected) process.send?.(status, () => {});
      },
      shutdown.signal,
      {
        registerControl(handler) {
          controlHandler = handler;
          return () => {
            if (controlHandler === handler) controlHandler = undefined;
          };
        },
      },
    );
  } finally {
    process.off('message', onControlMessage);
  }
}

const stop = () => shutdown.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
void start().then(async () => {
  await fileLogger.flush();
  process.exit(0);
}, async (error: unknown) => {
  if (shutdown.signal.aborted) {
    await fileLogger.flush();
    process.exit(0);
  }
  logFailure('error', 'bridge_start_failed', 'start_bridge', error);
  await fileLogger.flush();
  process.exit(1);
});
