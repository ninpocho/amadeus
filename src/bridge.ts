import { once } from 'node:events';
import { startApplication } from './application.js';
import { resolveAppPaths } from './config.js';
import { parseLaunchUrl, type BridgeStatus } from './core/bridge-ipc.js';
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
  await startApplication(launchUrl, (status: BridgeStatus) => {
    if (process.connected) process.send?.(status, () => {});
  }, shutdown.signal);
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
