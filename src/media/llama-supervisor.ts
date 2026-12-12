import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { failureReason, OperationError } from '../failure.js';
import { logEvent, logFailure } from '../log.js';
import { isRecord } from '../record.js';

export interface ManagedProcessLike {
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export interface ManagedLlamaDeps {
  fetchImpl?: typeof fetch;
  spawnProcess?: (command: string, args: readonly string[], cwd: string) => ManagedProcessLike;
  exists?: (targetPath: string) => boolean;
  now?: () => number;
  pollIntervalMs?: number;
}

export interface LlamaSupervisorConfig {
  executablePath: string;
  modelPath: string;
  mmprojPath?: string;
  port: number;
  ctxSize: number;
  gpuLayers: number;
  threads: number;
  idleTimeoutMs: number;
  startupTimeoutMs: number;
  embedding?: boolean;
  pooling?: 'last' | 'mean' | 'cls' | 'none';
}

async function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason ?? new Error('Aborted');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

/**
 * Shared lifecycle supervisor for local `llama-server.exe` instances (embedding or VLM).
 * Reuses an already-healthy server on `127.0.0.1:<port>`, spawns lazily or on `warmup()`,
 * and shuts down any child it spawned after `idleTimeoutMs` (> 0) or on `dispose()`.
 */
export class LlamaServerSupervisor {
  private readonly fetchImpl: typeof fetch;
  private readonly spawnProcess: (command: string, args: readonly string[], cwd: string) => ManagedProcessLike;
  private readonly exists: (targetPath: string) => boolean;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly lifetime = new AbortController();
  private child: ManagedProcessLike | undefined;
  private startup: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlight = 0;
  private disposed = false;

  constructor(
    private readonly cfg: LlamaSupervisorConfig,
    deps: ManagedLlamaDeps = {},
  ) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.spawnProcess = deps.spawnProcess ?? ((command, args, cwd) => {
      const proc: ChildProcess = spawn(command, args, {cwd, windowsHide: true, stdio: 'ignore'});
      return proc;
    });
    this.exists = deps.exists ?? existsSync;
    this.now = deps.now ?? (() => Date.now());
    this.pollIntervalMs = deps.pollIntervalMs ?? 500;
  }

  private get healthUrl(): string {
    return `http://127.0.0.1:${this.cfg.port}/health`;
  }

  private async isHealthy(signal: AbortSignal): Promise<boolean> {
    try {
      const res = await this.fetchImpl(this.healthUrl, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return false;
      }
      const data: unknown = await res.json().catch(() => undefined);
      return isRecord(data) && data.status === 'ok';
    } catch {
      return false;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.disposed || !this.child || this.inFlight > 0 || this.cfg.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight === 0 && this.child) {
        this.stopManagedChild('idle_timeout');
      }
    }, this.cfg.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private stopManagedChild(reason: 'idle_timeout' | 'dispose'): void {
    this.clearIdleTimer();
    const proc = this.child;
    this.child = undefined;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.kill();
      logEvent('info', reason === 'idle_timeout' ? 'managed_llama_idle_stopped' : 'managed_llama_disposed', 'stop_managed_llama');
    } catch (error) {
      logFailure('warn', 'managed_llama_stop_failed', 'stop_managed_llama', error);
    }
  }

  private buildArgs(): string[] {
    return [
      '-m', this.cfg.modelPath,
      ...(this.cfg.embedding
        ? ['--embedding', ...(this.cfg.pooling ? ['--pooling', this.cfg.pooling] : [])]
        : [
          ...(this.cfg.mmprojPath && this.exists(this.cfg.mmprojPath) ? ['--mmproj', this.cfg.mmprojPath] : []),
          '--jinja',
        ]),
      '-ngl', String(this.cfg.gpuLayers),
      '-c', String(this.cfg.ctxSize),
      '--host', '127.0.0.1',
      '--port', String(this.cfg.port),
      '--no-warmup',
      '-t', String(this.cfg.threads),
    ];
  }

  async ensureRunning(signal: AbortSignal): Promise<void> {
    if (this.disposed) throw new OperationError('start_managed_llama', 'cancelled');
    if (await this.isHealthy(signal)) return;
    if (this.startup) {
      await this.startup;
      return;
    }

    const startTask = (async () => {
      if (!this.exists(this.cfg.executablePath) || !this.exists(this.cfg.modelPath)) {
        throw new OperationError('start_managed_llama', 'not_found');
      }
      const proc = this.spawnProcess(this.cfg.executablePath, this.buildArgs(), path.dirname(this.cfg.executablePath));
      this.child = proc;
      const waitAbort = new AbortController();
      let spawnError: Error | undefined;
      proc.once('error', error => {
        spawnError = error;
        if (this.child === proc) {
          this.child = undefined;
          this.clearIdleTimer();
        }
        waitAbort.abort();
      });
      proc.once('exit', () => {
        if (this.child === proc) {
          this.child = undefined;
          this.clearIdleTimer();
        }
        waitAbort.abort();
      });
      logEvent('info', 'managed_llama_started', 'start_managed_llama');

      const checkChildFailed = () => {
        if (spawnError) {
          logFailure('warn', 'managed_llama_spawn_failed', 'start_managed_llama', spawnError);
          throw new OperationError('start_managed_llama', failureReason(spawnError, 'host_error'), {cause: spawnError});
        }
        if (proc.exitCode !== null) {
          throw new OperationError('start_managed_llama', 'host_error');
        }
      };

      const deadline = this.now() + this.cfg.startupTimeoutMs;
      while (true) {
        signal.throwIfAborted();
        checkChildFailed();
        if (this.now() >= deadline) break;
        if (await this.isHealthy(signal)) {
          return;
        }
        try {
          await delayWithAbort(this.pollIntervalMs, AbortSignal.any([signal, waitAbort.signal]));
        } catch (error) {
          if (signal.aborted) throw error;
        }
      }
      this.stopManagedChild('dispose');
      throw new OperationError('start_managed_llama', 'timeout');
    })();

    this.startup = startTask;
    try {
      await startTask;
    } finally {
      if (this.startup === startTask) this.startup = undefined;
    }
  }

  /** Trigger background server startup idempotently so first hot-path requests hit a warm server. */
  warmup(): void {
    if (this.disposed) return;
    void this.ensureRunning(this.lifetime.signal).catch(error => {
      if (!this.disposed && !this.lifetime.signal.aborted) {
        logFailure('warn', 'managed_llama_warmup_failed', 'warmup_managed_llama', error);
      }
    });
  }

  async withServer<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
    this.clearIdleTimer();
    this.inFlight += 1;
    try {
      await this.ensureRunning(signal);
      return await run();
    } finally {
      this.inFlight -= 1;
      this.scheduleIdleShutdown();
    }
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.lifetime.abort();
    this.stopManagedChild('dispose');
    return Promise.resolve();
  }
}
