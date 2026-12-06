import type { Config } from '../config.js';
import { httpFailure, OperationError } from '../failure.js';
import { isRecord } from '../record.js';
import { LlamaServerSupervisor, type ManagedLlamaDeps, type ManagedProcessLike } from './llama-supervisor.js';

export type { ManagedLlamaDeps, ManagedProcessLike } from './llama-supervisor.js';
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

/**
 * Lazy lifecycle proxy around `ChatCompletionClient`:
 * starts `llama-server.exe` on demand (unless an external server is already healthy),
 * runs queued inference, and terminates the managed child process after `idleTimeoutMs` to free VRAM.
 */
export class ManagedLlamaServer implements ChatCompletionClient {
  private readonly supervisor: LlamaServerSupervisor;

  constructor(
    managed: ManagedLlamaConfig,
    private readonly inner: ChatCompletionClient,
    deps: ManagedLlamaDeps = {},
  ) {
    this.supervisor = new LlamaServerSupervisor(managed, deps);
  }

  complete(
    messages: readonly ChatCompletionMessage[],
    options: ChatCompletionOptions,
    signal: AbortSignal,
  ): Promise<string> {
    return this.supervisor.withServer(() => this.inner.complete(messages, options, signal), signal);
  }

  async dispose(): Promise<void> {
    await this.supervisor.dispose();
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
