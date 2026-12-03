import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isLoopbackBaseUrl } from './discovery.js';
import { failureReason, httpFailure, OperationError } from '../failure.js';

const rpcResult = z.object({type: z.literal('server-response'), rpcId: z.string(), result: z.discriminatedUnion('ok', [
  z.object({ok: z.literal(true), value: z.unknown()}),
  z.object({ok: z.literal(false), error: z.object({code: z.string(), message: z.string().optional()})}),
])});
type RpcError = typeof OperationError;

export class DshRpcClient {
  private cookie?: Promise<string>;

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
  authenticate(): Promise<string> {
    if (!this.cookie) {
      const exchange = this.exchange();
      this.cookie = exchange;
      void exchange.catch(() => { if (this.cookie === exchange) this.cookie = undefined; });
    }
    return this.cookie;
  }
  invalidate(exchange: Promise<string>): void {
    if (this.cookie === exchange) this.cookie = undefined;
  }

  async request(path: string, init: RequestInit = {}, RequestError: RpcError = OperationError): Promise<Response> {
    const headers = new Headers(init.headers);
    for (let attempt = 0; ; attempt++) {
      init.signal?.throwIfAborted();
      const exchange = this.authenticate();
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
      await response.body?.cancel();
      if (response.status >= 500) throw new ResponseError(method, httpFailure(response.status));
      throw new OperationError(method, httpFailure(response.status));
    }
    const body: unknown = await response.json().catch((cause: unknown) => {
      throw new ResponseError(method, failureReason(cause, 'invalid_response'), {cause});
    });
    const envelope = rpcResult.safeParse(body);
    if (!envelope.success) throw new ResponseError(method, 'invalid_response', {cause: envelope.error});
    if (envelope.data.rpcId !== rpcId) throw new ResponseError(method, 'invalid_response');
    const {result} = envelope.data;
    if (!result.ok) throw Object.assign(new OperationError(method, failureReason(result.error, 'request_rejected')),
      {code: result.error.code});
    return result.value;
  }
}
