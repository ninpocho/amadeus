import type { Config } from '../config.js';
import { httpFailure, OperationError } from '../failure.js';
import { isRecord } from '../record.js';
import { LlamaServerSupervisor, type ManagedLlamaDeps } from './llama-supervisor.js';

export type EmbeddingConfig = Config['embedding'];
export type ManagedEmbeddingConfig = EmbeddingConfig['managedProcess'];

export interface EmbeddingClient {
  embed(texts: readonly string[], signal: AbortSignal): Promise<number[][]>;
  warmup?(): void;
  dispose?(): Promise<void>;
}

/** Normalize an OpenAI-compatible base URL into its /embeddings endpoint URL. */
export function normalizeEmbeddingEndpoint(baseUrl: string): URL {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  const raw = /\/embeddings$/iu.test(trimmed) ? trimmed : `${trimmed}/embeddings`;
  const parsed = URL.parse(raw);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    throw new OperationError('validate_embedding_url', 'invalid_config');
  }
  return parsed;
}

/** Compute cosine similarity in [-1, 1]; returns 0 for mismatched or zero-norm vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const score = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, score));
}

/** Update an exponential moving average vector in the same dimension, L2-normalized. */
export function emaVector(previous: readonly number[] | undefined, next: readonly number[], alpha = 0.25): number[] {
  if (next.length === 0) return [];
  if (!previous || previous.length !== next.length) return normalizeVector(next);
  const clampedAlpha = Math.max(0.01, Math.min(1, alpha));
  const mixed = new Array<number>(next.length);
  for (let i = 0; i < next.length; i++) {
    mixed[i] = previous[i]! * (1 - clampedAlpha) + next[i]! * clampedAlpha;
  }
  return normalizeVector(mixed);
}

export function normalizeVector(vector: readonly number[]): number[] {
  let normSq = 0;
  for (const v of vector) {
    if (!Number.isFinite(v)) return [];
    normSq += v * v;
  }
  if (normSq <= 0) return [];
  const norm = Math.sqrt(normSq);
  return vector.map(v => v / norm);
}

/**
 * Create a lightweight HTTP client targeting an OpenAI-compatible `/embeddings` endpoint
 * (works with Ollama `/v1`, llama.cpp `llama-server`, or standard compatible gateways).
 */
export function createHttpEmbeddingClient(
  config: Pick<EmbeddingConfig, 'baseUrl' | 'apiKey' | 'model' | 'timeoutMs'>,
  fetchImpl: typeof fetch = fetch,
): EmbeddingClient {
  const endpoint = normalizeEmbeddingEndpoint(config.baseUrl);

  return {
    async embed(texts: readonly string[], signal: AbortSignal): Promise<number[][]> {
      if (texts.length === 0) return [];
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]),
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? {authorization: `Bearer ${config.apiKey}`} : {}),
        },
        body: JSON.stringify({
          model: config.model,
          input: texts,
        }),
      });
      if (!response.ok) {
        const status = response.status;
        await response.body?.cancel();
        throw new OperationError('fetch_embeddings', httpFailure(status), {status});
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || !Array.isArray(body.data) || body.data.length !== texts.length) {
        throw new OperationError('fetch_embeddings', 'invalid_response');
      }
      const ordered = new Array<number[]>(texts.length);
      let expectedDim: number | undefined;
      for (let i = 0; i < body.data.length; i++) {
        const item: unknown = body.data[i];
        if (!isRecord(item) || !Array.isArray(item.embedding)) {
          throw new OperationError('fetch_embeddings', 'invalid_response');
        }
        const index = typeof item.index === 'number' && Number.isInteger(item.index) ? item.index : i;
        if (index < 0 || index >= texts.length || ordered[index] !== undefined) {
          throw new OperationError('fetch_embeddings', 'invalid_response');
        }
        const vector = item.embedding;
        if (vector.length === 0 || !vector.every((n): n is number => typeof n === 'number' && Number.isFinite(n))) {
          throw new OperationError('fetch_embeddings', 'invalid_response');
        }
        if (expectedDim !== undefined && vector.length !== expectedDim) {
          throw new OperationError('fetch_embeddings', 'invalid_response');
        }
        expectedDim = vector.length;
        ordered[index] = normalizeVector(vector);
      }
      if (ordered.some(vec => !vec || vec.length === 0)) {
        throw new OperationError('fetch_embeddings', 'invalid_response');
      }
      return ordered;
    },
  };
}

/**
 * Managed embedding client wrapping `LlamaServerSupervisor` with `--embedding --pooling <mode>`.
 * Warmed up at bridge start (reusing any external instance) and terminated cleanly on `dispose()`.
 */
export class ManagedEmbeddingClient implements EmbeddingClient {
  private readonly supervisor: LlamaServerSupervisor;

  constructor(
    managed: ManagedEmbeddingConfig,
    private readonly inner: EmbeddingClient,
    deps: ManagedLlamaDeps = {},
  ) {
    this.supervisor = new LlamaServerSupervisor({...managed, embedding: true}, deps);
  }

  warmup(): void {
    this.supervisor.warmup();
  }

  embed(texts: readonly string[], signal: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return Promise.resolve([]);
    return this.supervisor.withServer(() => this.inner.embed(texts, signal), signal);
  }

  async dispose(): Promise<void> {
    await this.supervisor.dispose();
    await this.inner.dispose?.();
  }
}

export function createEmbeddingClient(config: EmbeddingConfig): EmbeddingClient | undefined {
  if (!config.enabled) return undefined;
  const effectiveBaseUrl = config.managedProcess.enabled
    ? `http://127.0.0.1:${config.managedProcess.port}/v1`
    : config.baseUrl;
  const httpClient = createHttpEmbeddingClient({
    ...config,
    baseUrl: effectiveBaseUrl,
  });
  return config.managedProcess.enabled
    ? new ManagedEmbeddingClient(config.managedProcess, httpClient)
    : httpClient;
}

/** Lazy in-memory cache of prototype embeddings keyed by exact prototype text array. */
export class PrototypeVectorCache {
  private cachedKey = '';
  private cachedVectors: number[][] = [];
  private inflightKey = '';
  private inflight: Promise<number[][]> | undefined;

  constructor(private readonly client: EmbeddingClient) {}

  async get(texts: readonly string[], signal: AbortSignal): Promise<number[][]> {
    const cleaned = texts.map(t => t.trim()).filter(Boolean);
    if (cleaned.length === 0) return [];
    const nextKey = JSON.stringify(cleaned);
    if (nextKey === this.cachedKey && this.cachedVectors.length === cleaned.length) {
      return this.cachedVectors;
    }
    if (nextKey === this.inflightKey && this.inflight) {
      return this.inflight;
    }
    this.inflightKey = nextKey;
    const promise = this.client.embed(cleaned, signal).then(vectors => {
      if (vectors.length === cleaned.length) {
        this.cachedKey = nextKey;
        this.cachedVectors = vectors;
      }
      return vectors;
    }).finally(() => {
      if (this.inflight === promise) {
        this.inflight = undefined;
        this.inflightKey = '';
      }
    });
    this.inflight = promise;
    return promise;
  }
}
