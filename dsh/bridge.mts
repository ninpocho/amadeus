import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isLoopbackBaseUrl } from '../src/agent/discovery.js';
import { isRecord } from '../src/record.js';
import { registerSettings, type SettingsHost } from './settings-api.mjs';
import { resolveAppPaths } from '../src/config.js';
import { hasPersonaConfigError } from '../src/persona/settings.js';
import { createSnowLumaStartup } from './startup.mjs';
import type { RecoveryState } from '../src/agent/dsh-agent.js';
import type { DshTransport } from '../src/agent/event-stream.js';
import type { PlatformStatus } from '../src/core/contracts.js';
import { logEvent, logFailure } from '../src/log.js';

export const name = 'amadeus-bridge';
export const inject = ['webServer', 'connection'];

interface Host extends SettingsHost {
  connection: SettingsHost['connection'] & {authenticatedUrl(origin: string): string};
  get(name: 'loader'): {await(): Promise<unknown>} | undefined;
  effect(register: () => () => Promise<void>): void;
}

const entry = fileURLToPath(new URL('../src/bridge.js', import.meta.url));

export function apply(ctx: Host, config: {node?: string; onBridgeStart?: () => void} = {}): void {
  ctx.effect(() => {
    let disposed = false;
    let child: ChildProcess | undefined;
    let bridgeState: 'starting' | 'running' | 'failed' = 'starting';
    let dshConnected = false;
    let dshTransport: DshTransport | undefined;
    let dshRecovery: RecoveryState = 'idle';
    let oneBot: PlatformStatus = {state: 'connecting'};
    let bridgeReady = false;
    const startup = createSnowLumaStartup();
    const ready = ctx.get('loader')?.await();
    const unregister = registerSettings(ctx, async () => {
      const paths = resolveAppPaths();
      return {
        ...await startup.status(), bridge: bridgeState, ready: bridgeReady, dshConnected, dshTransport, dshRecovery, oneBot,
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
      bridge.on('message', (report: unknown) => {
        if (!isRecord(report) || !isRecord(report.dsh) || !isRecord(report.oneBot) ||
            typeof report.ready !== 'boolean' || typeof report.dsh.connected !== 'boolean') return;
        const {connected, transport, recovery} = report.dsh;
        const {state, retryInMs} = report.oneBot;
        if (state === 'connecting' || state === 'connected' || state === 'failed' || state === 'stopped') {
          oneBot = {state};
        } else if (state === 'retrying' && typeof retryInMs === 'number') {
          oneBot = {state, retryInMs};
        } else return;
        dshConnected = connected;
        dshTransport = connected && (transport === 'websocket' || transport === 'polling') ? transport : undefined;
        if (recovery === 'idle' || recovery === 'retrying') dshRecovery = recovery;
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
        dshTransport = undefined;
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
