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
  stopTimeoutMs?: number;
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

interface ManagedChildHandle {
  readonly proc: ManagedProcessLike;
  readonly exited: Promise<void>;
  readonly waitAbort: AbortController;
  getSpawnError(): Error | undefined;
}

const DEFAULT_STOP_TIMEOUT_MS = 5_000;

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

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, {once: true});
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
  private readonly stopTimeoutMs: number;
  private readonly lifetime = new AbortController();
  private activeChild: ManagedChildHandle | undefined;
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
    this.stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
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
    if (this.disposed || !this.activeChild || this.inFlight > 0 || this.cfg.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight === 0 && this.activeChild) {
        void this.stopManagedChild('idle_timeout');
      }
    }, this.cfg.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private spawnManagedChild(): ManagedChildHandle {
    const proc = this.spawnProcess(this.cfg.executablePath, this.buildArgs(), path.dirname(this.cfg.executablePath));
    const waitAbort = new AbortController();
    const exitDeferred = Promise.withResolvers<void>();
    let spawnError: Error | undefined;

    const handle: ManagedChildHandle = {
      proc,
      exited: exitDeferred.promise,
      waitAbort,
      getSpawnError: () => spawnError,
    };
    const markExited = () => {
      if (this.activeChild === handle) {
        this.activeChild = undefined;
        this.clearIdleTimer();
      }
      waitAbort.abort();
      exitDeferred.resolve();
    };
    proc.once('error', error => {
      spawnError = error;
      markExited();
    });
    proc.once('exit', () => {
      markExited();
    });
    this.activeChild = handle;
    logEvent('info', 'managed_llama_started', 'start_managed_llama');
    return handle;
  }

  private async stopManagedChild(reason: 'idle_timeout' | 'dispose'): Promise<void> {
    this.clearIdleTimer();
    const handle = this.activeChild;
    this.activeChild = undefined;
    if (!handle) return;
    const {proc, exited} = handle;
    if (proc.killed || proc.exitCode !== null) {
      await waitWithTimeout(exited, this.stopTimeoutMs);
      return;
    }
    try {
      proc.kill();
      logEvent('info', reason === 'idle_timeout' ? 'managed_llama_idle_stopped' : 'managed_llama_disposed', 'stop_managed_llama');
    } catch (error) {
      logFailure('warn', 'managed_llama_stop_failed', 'stop_managed_llama', error);
      return;
    }
    await waitWithTimeout(exited, this.stopTimeoutMs);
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

  /**
   * Single-flight startup bound strictly to the supervisor's own `lifetime.signal`.
   * Individual caller aborts cancel only their own wait without leaking or killing a shared startup.
   */
  private async startManagedStartup(): Promise<void> {
    const supervisorSignal = this.lifetime.signal;
    if (this.disposed || supervisorSignal.aborted) {
      throw new OperationError('start_managed_llama', 'cancelled');
    }
    if (await this.isHealthy(supervisorSignal)) return;
    if (this.disposed || supervisorSignal.aborted) {
      throw new OperationError('start_managed_llama', 'cancelled');
    }
    if (!this.exists(this.cfg.executablePath) || !this.exists(this.cfg.modelPath)) {
      throw new OperationError('start_managed_llama', 'not_found');
    }

    const handle = this.spawnManagedChild();
    const checkChildFailed = () => {
      const spawnError = handle.getSpawnError();
      if (spawnError) {
        logFailure('warn', 'managed_llama_spawn_failed', 'start_managed_llama', spawnError);
        throw new OperationError('start_managed_llama', failureReason(spawnError, 'host_error'), {cause: spawnError});
      }
      if (handle.proc.exitCode !== null) {
        throw new OperationError('start_managed_llama', 'host_error');
      }
    };

    try {
      const deadline = this.now() + this.cfg.startupTimeoutMs;
      while (true) {
        if (this.disposed || supervisorSignal.aborted) {
          throw new OperationError('start_managed_llama', 'cancelled');
        }
        checkChildFailed();
        if (this.now() >= deadline) {
          throw new OperationError('start_managed_llama', 'timeout');
        }
        if (await this.isHealthy(supervisorSignal)) {
          this.scheduleIdleShutdown();
          return;
        }
        if (this.disposed || supervisorSignal.aborted) {
          throw new OperationError('start_managed_llama', 'cancelled');
        }
        checkChildFailed();
        try {
          await delayWithAbort(this.pollIntervalMs, AbortSignal.any([supervisorSignal, handle.waitAbort.signal]));
        } catch {
          if (this.disposed || supervisorSignal.aborted) {
            throw new OperationError('start_managed_llama', 'cancelled');
          }
        }
      }
    } catch (error) {
      await this.stopManagedChild('dispose');
      throw error;
    }
  }

  async ensureRunning(signal: AbortSignal): Promise<void> {
    if (this.disposed) throw new OperationError('start_managed_llama', 'cancelled');
    signal.throwIfAborted();
    if (!this.startup) {
      const startTask = this.startManagedStartup().finally(() => {
        if (this.startup === startTask) this.startup = undefined;
      });
      // Prevent unhandled rejection if the initiating caller aborts before startTask finishes.
      void startTask.catch(() => {});
      this.startup = startTask;
    }
    await raceWithAbort(this.startup, signal);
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

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    this.lifetime.abort();
    await this.stopManagedChild('dispose');
    if (this.startup) {
      await this.startup.catch(() => {});
    }
    await this.stopManagedChild('dispose');
  }
}
