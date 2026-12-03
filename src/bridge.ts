import { startApplication } from './application.js';
import { logFailure } from './log.js';
import { OperationError } from './failure.js';

async function start(): Promise<void> {
  if (!process.argv.includes('--dsh-managed')) return startApplication();
  if (!process.connected) throw new OperationError('connect_desktop_host', 'connection_lost');

  process.once('disconnect', () => process.exit(0));
  const launchUrl: unknown = await new Promise(resolve => process.once('message', resolve));
  if (typeof launchUrl !== 'string' || !launchUrl) throw new OperationError('read_launch_url', 'invalid_config');
  await startApplication(launchUrl, (service, connected, recovery, transport) => {
    if (process.connected) process.send?.({service, connected, recovery, transport}, () => {});
  });
}

start().catch((error: unknown) => {
  logFailure('error', 'bridge_start_failed', 'start_bridge', error);
  process.exit(1);
});
