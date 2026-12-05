import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isLoopbackBaseUrl } from '../src/agent/discovery.js';
import { parseBridgeStatus } from '../src/core/bridge-ipc.js';
import { registerSettings } from './settings-api.mjs';
import { resolveAppPaths } from '../src/config.js';
import { hasPersonaConfigError } from '../src/persona/settings.js';
import { createSnowLumaStartup } from './startup.mjs';
import type { RecoveryState } from '../src/agent/dsh-agent.js';
import type { PlatformStatus } from '../src/core/contracts.js';
import { logEvent, logFailure } from '../src/log.js';
import type { DshHost } from './host-types.mjs';

export const name = 'amadeus-bridge';
export const inject = ['webServer', 'connection'];

type Host = Pick<DshHost, 'webServer' | 'connection' | 'get' | 'effect'>;

const entry = fileURLToPath(new URL('../src/bridge.js', import.meta.url));

export function apply(ctx: Host, config: {node?: string; onBridgeStart?: () => void} = {}): void {
  ctx.effect(() => {
    let disposed = false;
    let child: ChildProcess | undefined;
    let bridgeState: 'starting' | 'running' | 'failed' = 'starting';
    let dshConnected = false;
    let dshRecovery: RecoveryState = 'idle';
    let oneBot: PlatformStatus = {state: 'connecting'};
    let bridgeReady = false;
    const startup = createSnowLumaStartup();
    const ready = ctx.get('loader')?.await();
    const unregister = registerSettings(ctx, async () => {
      const paths = resolveAppPaths();
      return {
        ...await startup.status(), bridge: bridgeState, ready: bridgeReady, dshConnected, dshRecovery, oneBot,
        personaConfigFile: paths.personaConfigFile, personaConfigError: await hasPersonaConfigError(paths),
      };
    }, startup.update, async () => {
      await ready;
      await startup.start();
    }, async password => {
      await ready;
      return startup.savePassword(password);
    });

    async function start(): Promise<void> {
      await ready;
      if (disposed) return;

      const origin = ctx.webServer.getOrigin();
      if (!isLoopbackBaseUrl(origin)) throw new Error('DSH 宿主必须监听回环地址');
      const launchUrl = ctx.connection.authenticatedUrl(origin);
      config.onBridgeStart?.();
      const bridge = fork(entry, ['--dsh-managed'], {
        execPath: config.node ?? process.execPath,
        execArgv: [],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      child = bridge;
      bridge.on('spawn', () => { bridgeState = 'running'; });
      bridge.on('message', (rawReport: unknown) => {
        const report = parseBridgeStatus(rawReport);
        if (!report) return;
        oneBot = report.oneBot;
        dshConnected = report.dsh.connected;
        dshRecovery = report.dsh.recovery;
        bridgeReady = report.ready;
      });
      bridge.on('error', error => {
        bridgeState = 'failed';
        bridgeReady = false;
        if (!disposed) logFailure('error', 'bridge_process_failed', 'run_bridge_process', error);
      });
      bridge.on('exit', (code, signal) => {
        bridgeState = 'failed';
        bridgeReady = false;
        dshConnected = false;
        dshRecovery = 'idle';
        if (oneBot.state !== 'failed') oneBot = {state: 'stopped'};
        if (signal) {
          logEvent('warn', 'bridge_process_signalled', 'run_bridge_process', undefined, {signal});
        } else if (code !== 0) {
          logEvent('error', 'bridge_process_failed', 'run_bridge_process', undefined, {code: code ?? undefined});
        } else {
          logEvent(disposed ? 'info' : 'warn', disposed ? 'bridge_stopped_by_desktop' : 'bridge_process_exited',
            'run_bridge_process', undefined, {code});
        }
      });
      bridge.send(launchUrl, error => {
        if (error && !disposed) {
          logFailure('error', 'bridge_handoff_failed', 'send_launch_url', error);
          bridge.kill();
        }
      });
    }

    void start().catch(error => {
      bridgeState = 'failed';
      if (!disposed) logFailure('error', 'bridge_host_start_failed', 'launch_bridge', error);
    });
    void Promise.resolve(ready).then(startup.start).catch(error => {
      if (!disposed) logFailure('error', 'snowluma_auto_start_failed', 'start_snowluma', error);
    });

    return async () => {
      disposed = true;
      unregister();
      startup.dispose();
      const bridge = child;
      if (!bridge?.connected) return;
      await new Promise<void>(resolve => {
        bridge.once('exit', resolve);
        bridge.disconnect();
      });
    };
  });
}
