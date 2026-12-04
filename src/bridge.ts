import { once } from 'node:events';
import { startApplication } from './application.js';
import { logFailure } from './log.js';
import { OperationError } from './failure.js';

const shutdown = new AbortController();

async function start(): Promise<void> {
  if (!process.argv.includes('--dsh-managed')) return startApplication(undefined, undefined, shutdown.signal);
  if (!process.connected) throw new OperationError('connect_desktop_host', 'connection_lost');

  process.once('disconnect', () => shutdown.abort());
  const [launchUrl] = await once(process, 'message', {signal: shutdown.signal}) as [unknown];
  if (typeof launchUrl !== 'string' || !launchUrl) throw new OperationError('read_launch_url', 'invalid_config');
  await startApplication(launchUrl, status => {
    if (process.connected) process.send?.(status, () => {});
  }, shutdown.signal);
}

const stop = () => shutdown.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
void start().then(() => process.exit(0), (error: unknown) => {
  if (shutdown.signal.aborted) process.exit(0);
  logFailure('error', 'bridge_start_failed', 'start_bridge', error);
  process.exit(1);
});
