import { randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isLoopbackBaseUrl } from '../src/agent/discovery.js';
import {
  parseBridgeControlResponse,
  parseBridgeStatus,
  type BridgeControlOp,
} from '../src/core/bridge-ipc.js';
import { readChattingSettings, updateChattingSettings } from '../src/config-settings.js';
import { loadConfig, resolveAppPaths } from '../src/config.js';
import { GroupAdminService, type DiagnosticsSnapshot } from '../src/group/admin.js';
import { registerSettings, registerStrategyRoutes } from './settings-api.mjs';
import { hasPersonaConfigError } from '../src/persona/settings.js';
import { createSnowLumaStartup } from './startup.mjs';
import type { RecoveryState } from '../src/agent/dsh-agent.js';
import type { PlatformStatus } from '../src/core/contracts.js';
import { OperationError } from '../src/failure.js';
import { enableFileLogging, logEvent, logFailure } from '../src/log.js';
import type { DshHost } from './host-types.mjs';

export const name = 'amadeus-bridge';
export const inject = ['webServer', 'connection'];

type Host = Pick<DshHost, 'webServer' | 'connection' | 'get' | 'effect' | 'emit'>;

const entry = fileURLToPath(new URL('../src/bridge.js', import.meta.url));
const IPC_REQUEST_TIMEOUT_MS = 6_000;

interface PendingIpc {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function apply(ctx: Host, config: {node?: string; onBridgeStart?: () => void} = {}): void {
  const hostLogger = enableFileLogging(resolveAppPaths().stateDir, 'host.log');
  logEvent('info', 'host_plugin_applied', 'apply_bridge_plugin', undefined, {
    code: typeof ctx.connection.fetch?.register === 'function' ? 'connection_fetch' : 'web_server',
  });
  ctx.effect(() => {
    let disposed = false;
    let child: ChildProcess | undefined;
    let bridgeState: 'starting' | 'running' | 'failed' = 'starting';
    let dshConnected = false;
    let dshRecovery: RecoveryState = 'idle';
    let oneBot: PlatformStatus = {state: 'connecting'};
    let bridgeReady = false;
    let lifecycleChain = Promise.resolve();
    const pendingIpc = new Map<string, PendingIpc>();
    const startup = createSnowLumaStartup();
    const ready = ctx.get('loader')?.await();

    function rejectPendingIpc(reason: string): void {
      for (const [id, item] of pendingIpc) {
        clearTimeout(item.timer);
        pendingIpc.delete(id);
        item.reject(new Error(reason));
      }
    }

    function callBridgeControl(op: BridgeControlOp, payload?: unknown): Promise<unknown> {
      const target = child;
      if (!target?.connected) return Promise.reject(new Error('bridge_not_connected'));
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingIpc.delete(id);
          reject(new Error('bridge_ipc_timeout'));
        }, IPC_REQUEST_TIMEOUT_MS);
        timer.unref?.();
        pendingIpc.set(id, {resolve, reject, timer});
        target.send({kind: 'ipc_request', id, op, payload}, error => {
          if (!error) return;
          const entryItem = pendingIpc.get(id);
          if (!entryItem) return;
          clearTimeout(entryItem.timer);
          pendingIpc.delete(id);
          entryItem.reject(error);
        });
      });
    }

    async function withAdminFallback<T>(
      op: BridgeControlOp,
      payload: unknown,
      fallbackFn: (admin: GroupAdminService) => Promise<T>,
    ): Promise<T> {
      if (child?.connected && bridgeState === 'running') {
        try {
          return await callBridgeControl(op, payload) as T;
        } catch (error) {
          const msg = error instanceof Error ? error.message : '';
          if (msg !== 'bridge_not_ready' && msg !== 'bridge_not_connected') {
            throw error;
          }
        }
      }
      const paths = resolveAppPaths();
      const loadedConfig = await loadConfig(paths).catch(() => undefined);
      const admin = new GroupAdminService({
        stateDir: paths.stateDir,
        configFile: paths.configFile,
        config: loadedConfig,
      });
      return fallbackFn(admin);
    }

    async function stopChild(target: ChildProcess | undefined): Promise<void> {
      if (!target) return;
      rejectPendingIpc('bridge_restarting');
      if (target.exitCode !== null || target.signalCode !== null) return;
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(forceTimer);
          resolve();
        };
        const forceTimer = setTimeout(() => {
          if (target.exitCode === null && target.signalCode === null) {
            target.kill();
          }
          finish();
        }, 4_000);
        forceTimer.unref?.();
        target.once('exit', finish);
        if (target.connected) {
          target.disconnect();
        } else {
          target.kill();
        }
      });
    }

    async function start(): Promise<void> {
      await ready;
      if (disposed) return;

      let origin: string;
      try {
        if (typeof ctx.webServer?.getOrigin !== 'function') {
          throw new OperationError('get_web_origin', 'not_found');
        }
        origin = ctx.webServer.getOrigin();
      } catch (cause) {
        if (cause instanceof OperationError) throw cause;
        throw new OperationError('get_web_origin', 'host_error', {cause});
      }
      if (!isLoopbackBaseUrl(origin)) {
        logEvent('error', 'host_bridge_invalid_origin', 'launch_bridge', 'invalid_config');
        throw new OperationError('validate_web_origin', 'invalid_config');
      }
      let launchUrl: string | undefined;
      try {
        if (typeof ctx.connection?.authenticatedUrl === 'function') {
          launchUrl = ctx.connection.authenticatedUrl(origin);
        } else if (typeof ctx.emit === 'function') {
          const entries: Array<{label?: string; url: string; open?: boolean}> = [];
          ctx.emit('webserver/entry-url', origin, entries);
          launchUrl = entries.find(item => typeof item?.url === 'string' && URL.parse(item.url)?.searchParams.has('token'))?.url
            ?? entries.find(item => typeof item?.url === 'string' && item.url.length > 0)?.url;
        }
        if (!launchUrl) {
          throw new OperationError('get_authenticated_url', 'not_found');
        }
      } catch (cause) {
        if (cause instanceof OperationError) throw cause;
        throw new OperationError('get_authenticated_url', 'host_error', {cause});
      }
      logEvent('info', 'host_bridge_forking', 'launch_bridge');
      config.onBridgeStart?.();
      bridgeState = 'starting';
      bridgeReady = false;
      dshConnected = false;
      dshRecovery = 'idle';
      oneBot = {state: 'connecting'};

      const bridge = fork(entry, ['--dsh-managed'], {
        execPath: config.node ?? process.execPath,
        execArgv: [],
        env: {...process.env, ELECTRON_RUN_AS_NODE: '1'},
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      child = bridge;
      bridge.on('spawn', () => {
        if (child === bridge) bridgeState = 'running';
      });
      bridge.on('message', (rawReport: unknown) => {
        if (child !== bridge) return;
        const ipcResponse = parseBridgeControlResponse(rawReport);
        if (ipcResponse) {
          const item = pendingIpc.get(ipcResponse.id);
          if (!item) return;
          clearTimeout(item.timer);
          pendingIpc.delete(ipcResponse.id);
          if (ipcResponse.ok) item.resolve(ipcResponse.data);
          else if (ipcResponse.errorKind === 'validation') {
            item.reject(new OperationError('dispatch_bridge_control', 'invalid_config'));
          } else {
            item.reject(new Error(ipcResponse.error || 'control_failed'));
          }
          return;
        }
        const report = parseBridgeStatus(rawReport);
        if (!report) return;
        oneBot = report.oneBot;
        dshConnected = report.dsh.connected;
        dshRecovery = report.dsh.recovery;
        bridgeReady = report.ready;
      });
      bridge.on('error', error => {
        if (child !== bridge) return;
        bridgeState = 'failed';
        bridgeReady = false;
        rejectPendingIpc('bridge_error');
        if (!disposed) logFailure('error', 'bridge_process_failed', 'run_bridge_process', error);
      });
      bridge.on('exit', (code, signal) => {
        if (child !== bridge) return;
        child = undefined;
        bridgeState = 'failed';
        bridgeReady = false;
        dshConnected = false;
        dshRecovery = 'idle';
        rejectPendingIpc('bridge_exited');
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
        if (error && !disposed && child === bridge) {
          logFailure('error', 'bridge_handoff_failed', 'send_launch_url', error);
          bridge.kill();
        }
      });
    }

    async function restartBridge(force = false): Promise<{restarted: boolean; ownerBusy?: boolean}> {
      if (disposed) return {restarted: false};
      if (!force && child?.connected && bridgeState === 'running') {
        const snap = await callBridgeControl('diagnostics.snapshot').catch(() => undefined) as DiagnosticsSnapshot | undefined;
        if (snap?.ownerBusy) {
          return {restarted: false, ownerBusy: true};
        }
      }
      let restarted = false;
      const run = lifecycleChain.then(async () => {
        if (disposed) return;
        const current = child;
        child = undefined;
        await stopChild(current);
        if (disposed) return;
        await start();
        if (!disposed) restarted = true;
      });
      lifecycleChain = run.catch(() => {});
      await run;
      return {restarted};
    }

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

    const unregisterStrategy = registerStrategyRoutes(ctx, {
      readConfig: () => readChattingSettings(resolveAppPaths()),
      saveConfig: settings => updateChattingSettings(settings, resolveAppPaths()),
      restartBridge,
      getDiagnostics: () => withAdminFallback('diagnostics.snapshot', undefined, admin => admin.snapshotDiagnostics()),
      inspectMemory: groupId => withAdminFallback('memory.inspect', {groupId}, admin => admin.inspectGroupMemory(groupId)),
      mutateMemory: mutation => withAdminFallback('memory.mutate', mutation, admin => admin.mutateGroupMemory(mutation)),
    });

    lifecycleChain = start().catch(error => {
      bridgeState = 'failed';
      if (!disposed) logFailure('error', 'bridge_host_start_failed', 'launch_bridge', error);
    });
    void Promise.resolve(ready).then(startup.start).catch(error => {
      if (!disposed) logFailure('error', 'snowluma_auto_start_failed', 'start_snowluma', error);
    });

    return async () => {
      disposed = true;
      unregister();
      unregisterStrategy();
      startup.dispose();
      rejectPendingIpc('bridge_disposed');
      const current = child;
      child = undefined;
      await stopChild(current);
      await hostLogger.flush();
    };
  });
}
