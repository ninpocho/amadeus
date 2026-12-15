import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isLoopbackBaseUrl } from './discovery.js';
import { failureReason, httpFailure, OperationError } from '../failure.js';
import { isRecord } from '../record.js';

const MAX_ERROR_BODY_BYTES = 16 * 1024;

const rpcResult = z.object({type: z.literal('server-response'), rpcId: z.string(), result: z.discriminatedUnion('ok', [
  z.object({ok: z.literal(true), value: z.unknown()}),
  z.object({ok: z.literal(false), error: z.object({code: z.string(), message: z.string().optional()})}),
])});
type RpcError = typeof OperationError;

function extractRpcErrorCode(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const envelope = rpcResult.safeParse(payload);
  if (envelope.success && !envelope.data.result.ok) return envelope.data.result.error.code;
  if (isRecord(payload.error) && typeof payload.error.code === 'string' && payload.error.code) {
    return payload.error.code;
  }
  if (typeof payload.code === 'string' && payload.code) return payload.code;
  return undefined;
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const {done, value} = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, MAX_ERROR_BODY_BYTES - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= MAX_ERROR_BODY_BYTES) break;
    }
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (total === 0) return undefined;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return extractRpcErrorCode(JSON.parse(new TextDecoder('utf-8').decode(bytes)));
  } catch {
    return undefined;
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, {once: true});
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export class DshRpcClient {
  private cookie?: Promise<string>;
  private readonly cookieAliases = new WeakMap<Promise<string>, Promise<string>>();

  constructor(private readonly base: string, private readonly token: string) {
    if (!isLoopbackBaseUrl(base) || new URL(base).origin !== base) throw new Error('DSH 地址必须为本机 origin');
    if (!token) throw new Error('缺少 DSH 启动令牌');
  }

  private async exchange(): Promise<string> {
    const url = new URL('/', this.base);
    url.searchParams.set('token', this.token);
    const response = await fetch(url, {redirect: 'manual', signal: AbortSignal.timeout(15000)})
      .catch((cause: unknown) => { throw new OperationError('authenticate_dsh', failureReason(cause, 'network_error'), {cause}); });
    await response.body?.cancel();
    const cookie = response.headers.getSetCookie().map(item => item.split(';', 1)[0]).join('; ');
    if (!cookie || response.status >= 400) throw new OperationError('authenticate_dsh',
      response.status >= 400 ? httpFailure(response.status) : 'authentication_failed');
    return cookie;
  }
  authenticate(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.cookie) {
      const exchange = this.exchange();
      this.cookie = exchange;
      void exchange.catch(() => { if (this.cookie === exchange) this.cookie = undefined; });
    }
    const canonical = this.cookie;
    const result = raceWithAbort(canonical, signal);
    if (result !== canonical) this.cookieAliases.set(result, canonical);
    return result;
  }
  invalidate(exchange: Promise<string>): void {
    const canonical = this.cookieAliases.get(exchange) ?? exchange;
    if (this.cookie === canonical) this.cookie = undefined;
  }

  async request(path: string, init: RequestInit = {}, RequestError: RpcError = OperationError): Promise<Response> {
    const headers = new Headers(init.headers);
    for (let attempt = 0; ; attempt++) {
      init.signal?.throwIfAborted();
      const exchange = this.authenticate(init.signal ?? undefined);
      headers.set('cookie', await exchange);
      init.signal?.throwIfAborted();
      const result = await fetch(new URL(path, this.base), {
        ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        headers, redirect: 'error',
      }).catch((error: unknown) => {
        const reason = failureReason(error, 'network_error');
        throw new RequestError('request_dsh', reason, {cause: error});
      });
      if (result.status !== 401 || attempt > 0) return result;
      await result.body?.cancel();
      this.invalidate(exchange);
    }
  }

  async call(method: string, args: Record<string, unknown>, signal?: AbortSignal, ResponseError: RpcError = OperationError): Promise<unknown> {
    const rpcId = randomUUID();
    const request = {type: 'client-request', rpcId, method, payload: {args}};
    const response = await this.request('/api/' + method, {method: 'POST', signal, headers: {'content-type':'application/json'},
      body: JSON.stringify(request, (_key, value: unknown) => typeof value === 'string' ? value.toWellFormed() : value)}, ResponseError);
    if (!response.ok) {
      const code = await readErrorCode(response);
      const ErrorClass = response.status >= 500 ? ResponseError : OperationError;
      throw new ErrorClass(method, httpFailure(response.status), {status: response.status, code});
    }
    const body: unknown = await response.json().catch((cause: unknown) => {
      throw new ResponseError(method, failureReason(cause, 'invalid_response'), {cause});
    });
    const envelope = rpcResult.safeParse(body);
    if (!envelope.success) throw new ResponseError(method, 'invalid_response', {cause: envelope.error});
    if (envelope.data.rpcId !== rpcId) throw new ResponseError(method, 'invalid_response');
    const {result} = envelope.data;
    if (!result.ok) {
      throw new OperationError(method, failureReason(result.error, 'request_rejected'), {
        code: result.error.code,
        status: response.status,
      });
    }
    return result.value;
  }
}
