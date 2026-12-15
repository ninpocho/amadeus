import { loadConfig, removeLegacyWebUiPassword } from '../src/config.js';
import { isLoopbackBaseUrl } from '../src/agent/discovery.js';
import { startSnowLuma, verifySnowLumaPassword, type SnowLumaStatus } from './snowluma.mjs';
import { readAutoStart, saveAutoStart } from './startup-settings.mjs';
import { readSnowLumaPassword, saveSnowLumaPassword } from './windows-credentials.mjs';
import { logFailure } from '../src/log.js';

export function createSnowLumaStartup() {
  let disposed = false;
  let autoStartSnowLuma = false;
  let snowStatus: SnowLumaStatus = 'idle';
  let run: Promise<void> | undefined;
  let cancellation: AbortController | undefined;
  const lifetime = new AbortController();
  let credentialSaved: boolean | undefined;
  let updates = Promise.resolve();
  const preferences = readAutoStart().then(enabled => {
    autoStartSnowLuma = enabled;
  }, error => {
    snowStatus = 'configuration';
    logFailure('error', 'startup_preferences_failed', 'read_startup_preferences', error);
  });

  function start(): void {
    if (disposed || !autoStartSnowLuma || run) return;
    const controller = new AbortController();
    cancellation = controller;
    snowStatus = 'starting';
    run = loadConfig()
      .then(config => startSnowLuma(config, status => { snowStatus = status; }, controller.signal))
      .then(status => { snowStatus = status; }, error => {
        if (controller.signal.aborted) return;
        snowStatus = 'configuration';
        logFailure('error', 'snowluma_start_failed', 'start_snowluma', error);
      })
      .finally(() => {
        run = undefined;
        cancellation = undefined;
      });
  }

  const credentialCheck = loadConfig().then(async config => {
    const {webUiUrl} = config.snowStartup;
    if (!isLoopbackBaseUrl(webUiUrl)) return;
    try {
      credentialSaved = Boolean(await readSnowLumaPassword(webUiUrl));
    } catch (error) {
      logFailure('warn', 'snowluma_credentials_check_failed', 'read_snowluma_credentials', error);
    }
  }, () => {});

  function queue(action: () => Promise<void>): Promise<void> {
    const operation = updates.then(async () => {
      await preferences;
      lifetime.signal.throwIfAborted();
      await action();
    });
    updates = operation.catch(() => {});
    return operation;
  }

  return {
    async status() {
      await preferences;
      return {autoStartSnowLuma, snowStatus, working: Boolean(run), credentialSaved};
    },
    start(): Promise<void> {
      return queue(async () => { start(); });
    },
    update(value: boolean): Promise<void> {
      return queue(async () => {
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
    },
    async savePassword(password: string): Promise<string | undefined> {
      let failure: string | undefined;
      await queue(async () => {
        await credentialCheck;
        cancellation?.abort();
        await run;
        let config;
        try {
          config = await loadConfig();
        } catch (error) {
          logFailure('warn', 'snowluma_config_load_failed', 'load_snowluma_config', error);
          failure = 'configuration';
          return;
        }
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
        try {
          failure = await verifySnowLumaPassword(config.snowStartup, password, signal);
        } catch (error) {
          if (lifetime.signal.aborted) throw error;
          logFailure('warn', 'snowluma_password_verify_failed', 'verify_snowluma_password', error);
          failure = 'configuration';
          return;
        }
        if (failure) return;
        lifetime.signal.throwIfAborted();
        try {
          await saveSnowLumaPassword(config.snowStartup.webUiUrl, password);
        } catch (error) {
          logFailure('error', 'snowluma_credentials_save_failed', 'save_snowluma_credentials', error);
          failure = 'credential-store';
          return;
        }
        credentialSaved = true;
        try {
          await removeLegacyWebUiPassword();
        } catch (error) {
          logFailure('warn', 'snowluma_credentials_cleanup_failed', 'remove_legacy_credentials', error);
          failure = 'legacy-cleanup';
        }
        start();
      });
      return failure;
    },
    dispose(): void {
      disposed = true;
      lifetime.abort();
      cancellation?.abort();
    },
  };
}
