import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { failureReason, httpFailure, OperationError } from '../failure.js';
import { logEvent, logFailure } from '../log.js';
import { isRecord } from '../record.js';

export type ColdPathConfig = Config['coldPath'];
export type ManagedLlamaConfig = ColdPathConfig['managedProcess'];

export interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
}

export interface ChatCompletionClient {
  complete(
    messages: readonly ChatCompletionMessage[],
    options: ChatCompletionOptions,
    signal: AbortSignal,
  ): Promise<string>;
  dispose?(): Promise<void>;
}

/** Normalize an OpenAI-compatible base URL into its /chat/completions endpoint URL. */
export function normalizeChatCompletionsEndpoint(baseUrl: string): URL {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  const raw = /\/chat\/completions$/iu.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
  const parsed = URL.parse(raw);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    throw new OperationError('validate_cold_path_url', 'invalid_config');
  }
  return parsed;
}

function extractMessageText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const chunks: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      chunks.push(part.text);
    }
  }
  return chunks.length > 0 ? chunks.join('\n') : undefined;
}

/** OpenAI-compatible `/chat/completions` HTTP client for local or remote cold-path inference. */
export function createHttpChatCompletionClient(
  config: Pick<ColdPathConfig, 'baseUrl' | 'apiKey' | 'model' | 'timeoutMs'>,
  fetchImpl: typeof fetch = fetch,
): ChatCompletionClient {
  const endpoint = normalizeChatCompletionsEndpoint(config.baseUrl);

  return {
    async complete(
      messages: readonly ChatCompletionMessage[],
      options: ChatCompletionOptions,
      signal: AbortSignal,
    ): Promise<string> {
      const payload: Record<string, unknown> = {
        model: config.model,
        messages,
        temperature: options.temperature ?? 0.2,
        ...(options.maxTokens !== undefined ? {max_tokens: options.maxTokens} : {}),
        ...(options.jsonMode ? {response_format: {type: 'json_object'}} : {}),
      };
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]),
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? {authorization: `Bearer ${config.apiKey}`} : {}),
        },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const status = response.status;
        await response.body?.cancel();
        throw new OperationError('fetch_cold_completion', httpFailure(status), {status});
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
        throw new OperationError('fetch_cold_completion', 'invalid_response');
      }
      const first = body.choices[0];
      if (!isRecord(first) || !isRecord(first.message)) {
        throw new OperationError('fetch_cold_completion', 'invalid_response');
      }
      const text = extractMessageText(first.message.content);
      if (text === undefined) {
        throw new OperationError('fetch_cold_completion', 'invalid_response');
      }
      return text;
    },
  };
}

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

async function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason ?? new Error('Aborted');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

/**
 * Lazy lifecycle proxy around `ChatCompletionClient`:
 * starts `llama-server.exe` on demand (unless an external server is already healthy),
 * runs queued inference, and terminates the managed child process after `idleTimeoutMs` to free VRAM.
 */
export class ManagedLlamaServer implements ChatCompletionClient {
  private readonly fetchImpl: typeof fetch;
  private readonly spawnProcess: (command: string, args: readonly string[], cwd: string) => ManagedProcessLike;
  private readonly exists: (targetPath: string) => boolean;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private child: ManagedProcessLike | undefined;
  private startup: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlight = 0;
  private disposed = false;

  constructor(
    private readonly managed: ManagedLlamaConfig,
    private readonly inner: ChatCompletionClient,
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
    return `http://127.0.0.1:${this.managed.port}/health`;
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
    if (this.disposed || !this.child || this.inFlight > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight === 0 && this.child) {
        this.stopManagedChild('idle_timeout');
      }
    }, this.managed.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private stopManagedChild(reason: 'idle_timeout' | 'dispose'): void {
    this.clearIdleTimer();
    const proc = this.child;
    this.child = undefined;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.kill();
      logEvent('info', reason === 'idle_timeout' ? 'managed_vlm_idle_stopped' : 'managed_vlm_disposed', 'stop_managed_vlm');
    } catch (error) {
      logFailure('warn', 'managed_vlm_stop_failed', 'stop_managed_vlm', error);
    }
  }

  private async ensureRunning(signal: AbortSignal): Promise<void> {
    if (this.disposed) throw new OperationError('start_managed_vlm', 'cancelled');
    if (await this.isHealthy(signal)) return;
    if (this.startup) {
      await this.startup;
      return;
    }

    const startTask = (async () => {
      if (!this.exists(this.managed.executablePath) || !this.exists(this.managed.modelPath)) {
        throw new OperationError('start_managed_vlm', 'not_found');
      }
      const args = [
        '-m', this.managed.modelPath,
        ...(this.managed.mmprojPath && this.exists(this.managed.mmprojPath) ? ['--mmproj', this.managed.mmprojPath] : []),
        '-ngl', String(this.managed.gpuLayers),
        '-c', String(this.managed.ctxSize),
        '--host', '127.0.0.1',
        '--port', String(this.managed.port),
        '--jinja',
        '--no-warmup',
        '-t', String(this.managed.threads),
      ];
      const proc = this.spawnProcess(this.managed.executablePath, args, path.dirname(this.managed.executablePath));
      this.child = proc;
      let spawnError: Error | undefined;
      proc.once('error', error => {
        spawnError = error;
        if (this.child === proc) {
          this.child = undefined;
          this.clearIdleTimer();
        }
      });
      proc.once('exit', () => {
        if (this.child === proc) {
          this.child = undefined;
          this.clearIdleTimer();
        }
      });
      logEvent('info', 'managed_vlm_started', 'start_managed_vlm');

      const deadline = this.now() + this.managed.startupTimeoutMs;
      while (this.now() < deadline) {
        signal.throwIfAborted();
        if (spawnError) {
          logFailure('warn', 'managed_vlm_spawn_failed', 'start_managed_vlm', spawnError);
          throw new OperationError('start_managed_vlm', failureReason(spawnError, 'host_error'), {cause: spawnError});
        }
        if (proc.exitCode !== null) {
          throw new OperationError('start_managed_vlm', 'host_error');
        }
        if (await this.isHealthy(signal)) {
          return;
        }
        await delayWithAbort(this.pollIntervalMs, signal);
      }
      this.stopManagedChild('dispose');
      throw new OperationError('start_managed_vlm', 'timeout');
    })();

    this.startup = startTask;
    try {
      await startTask;
    } finally {
      if (this.startup === startTask) this.startup = undefined;
    }
  }

  async complete(
    messages: readonly ChatCompletionMessage[],
    options: ChatCompletionOptions,
    signal: AbortSignal,
  ): Promise<string> {
    this.clearIdleTimer();
    this.inFlight += 1;
    try {
      await this.ensureRunning(signal);
      return await this.inner.complete(messages, options, signal);
    } finally {
      this.inFlight -= 1;
      this.scheduleIdleShutdown();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopManagedChild('dispose');
    await this.inner.dispose?.();
  }
}

export function createColdPathClient(config: ColdPathConfig): ChatCompletionClient | undefined {
  if (!config.enabled) return undefined;
  const effectiveBaseUrl = config.managedProcess.enabled
    ? `http://127.0.0.1:${config.managedProcess.port}/v1`
    : config.baseUrl;
  const httpClient = createHttpChatCompletionClient({
    ...config,
    baseUrl: effectiveBaseUrl,
  });
  return config.managedProcess.enabled
    ? new ManagedLlamaServer(config.managedProcess, httpClient)
    : httpClient;
}
