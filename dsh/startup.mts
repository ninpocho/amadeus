import { loadConfig } from '../src/config.js';
import { startSnowLuma, type SnowLumaStatus } from './snowluma.mjs';
import { readAutoStart, saveAutoStart } from './startup-settings.mjs';

export function createSnowLumaStartup() {
  let disposed = false;
  let autoStartSnowLuma = false;
  let snowStatus: SnowLumaStatus = 'idle';
  let run: Promise<void> | undefined;
  let cancellation: AbortController | undefined;
  let updates = Promise.resolve();
  const preferences = readAutoStart().then(enabled => {
    autoStartSnowLuma = enabled;
  }, () => {
    snowStatus = 'configuration';
    console.error('Amadeus 启动设置读取失败');
  });

  function start(): void {
    if (disposed || !autoStartSnowLuma || run) return;
    const controller = new AbortController();
    cancellation = controller;
    snowStatus = 'starting';
    run = loadConfig()
      .then(config => startSnowLuma(config, status => { snowStatus = status; }, controller.signal))
      .then(status => { snowStatus = status; }, () => { snowStatus = 'configuration'; })
      .finally(() => {
        run = undefined;
        cancellation = undefined;
      });
  }

  return {
    async status() {
      await preferences;
      return {autoStartSnowLuma, snowStatus, working: Boolean(run)};
    },
    async start() {
      await preferences;
      start();
    },
    update(value: boolean): Promise<void> {
      const update = updates.then(async () => {
        await preferences;
        if (disposed) return;
        await saveAutoStart(value);
        autoStartSnowLuma = value;
        if (value) {
          start();
        } else {
          cancellation?.abort();
          await run;
          snowStatus = 'idle';
        }
      });
      updates = update.catch(() => {});
      return update;
    },
    dispose(): void {
      disposed = true;
      cancellation?.abort();
    },
  };
}
