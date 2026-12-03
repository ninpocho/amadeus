import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isLoopbackBaseUrl } from '../src/agent/discovery.js';
import { isRecord } from '../src/record.js';
import { registerSettings, type SettingsHost } from './settings-api.mjs';
import { createSnowLumaStartup } from './startup.mjs';

export const name = 'amadeus-bridge';
export const inject = ['webServer', 'connection'];

interface Host extends SettingsHost {
  connection: SettingsHost['connection'] & {authenticatedUrl(origin: string): string};
  get(name: 'loader'): {await(): Promise<unknown>} | undefined;
  effect(register: () => () => Promise<void>): void;
}

const entry = fileURLToPath(new URL('../src/bridge.js', import.meta.url));

export function apply(ctx: Host, config: {node: string}): void {
  ctx.effect(() => {
    let disposed = false;
    let child: ChildProcess | undefined;
    let bridgeState: 'starting' | 'running' | 'failed' = 'starting';
    let dshConnected = false;
    let oneBotConnected = false;
    const startup = createSnowLumaStartup();
    const ready = ctx.get('loader')?.await();
    const unregister = registerSettings(ctx, async () => ({
      ...await startup.status(), bridge: bridgeState, dshConnected, oneBotConnected,
    }), startup.update, async () => {
      await ready;
      await startup.start();
    });

    async function start(): Promise<void> {
      await ready;
      if (disposed) return;

      const origin = ctx.webServer.getOrigin();
      if (!isLoopbackBaseUrl(origin)) throw new Error('DSH 宿主必须监听回环地址');
      const launchUrl = ctx.connection.authenticatedUrl(origin);
      const bridge = fork(entry, ['--dsh-managed'], {
        execPath: config.node,
        execArgv: [],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      child = bridge;
      bridge.on('spawn', () => { bridgeState = 'running'; });
      bridge.on('message', (report: unknown) => {
        if (!isRecord(report) || typeof report.connected !== 'boolean') return;
        if (report.service === 'dsh') dshConnected = report.connected;
        if (report.service === 'onebot') oneBotConnected = report.connected;
      });
      bridge.on('error', () => {
        bridgeState = 'failed';
        if (!disposed) console.error('Amadeus 桥接进程错误');
      });
      bridge.on('exit', () => {
        bridgeState = 'failed';
        dshConnected = false;
        oneBotConnected = false;
        if (!disposed) console.error('Amadeus 桥接已退出');
      });
      bridge.send(launchUrl, error => {
        if (error && !disposed) {
          console.error('Amadeus 宿主交接失败');
          bridge.kill();
        }
      });
    }

    void start().catch(() => {
      bridgeState = 'failed';
      if (!disposed) console.error('Amadeus 宿主启动失败');
    });
    void Promise.resolve(ready).then(startup.start).catch(() => console.error('Amadeus 网关自动启动失败'));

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
