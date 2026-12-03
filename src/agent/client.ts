import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { isRecord } from '../record.js';
import { polledFrame, sessionFrame, waterfall, type Frame, type SessionFrame } from './events.js';
import { isLoopbackBaseUrl } from './discovery.js';
import { failureReason, httpFailure, OperationError } from '../failure.js';
import { logEvent } from '../log.js';

const rpcResult = z.object({type: z.literal('server-response'), rpcId: z.string(), result: z.discriminatedUnion('ok', [
  z.object({ok: z.literal(true), value: z.unknown()}),
  z.object({ok: z.literal(false), error: z.object({code: z.string(), message: z.string().optional()})}),
])});
const presetList = z.object({presets: z.array(z.object({id: z.string()}))});
const workspace = z.object({workspace: z.object({workspaceId: z.string().min(1)})});
const session = z.object({sessionId: z.string().min(1)});
const sessionState = z.object({active: z.boolean(), running: z.boolean()});
const promptResult = z.object({command: z.object({text: z.string().optional()}).nullish()}).nullish();
const socketFrame = z.object({type: z.string(), streamId: z.string(), value: z.unknown().optional(), error: z.unknown().optional()});
const eventPage = z.object({events: z.array(z.unknown()), latest: z.coerce.number().optional(),
  cursor: z.coerce.number().optional(), nextCursor: z.coerce.number().optional()});

function sequence(raw: unknown): number {
  if (!isRecord(raw)) return 0;
  const value = Number(raw.cursor ?? raw.seq ?? raw.sequence ?? raw.eventSeq ?? raw.id);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export class UncertainSubmission extends OperationError {}
export type DshEvent = Frame | {type: 'session/missing'; sessionId: string};
type RpcMethod = 'agentPresets/list' | 'workspace/create' | 'session/create' | 'session/prompt' | 'session/state' | '$events/result';

export class DshClient {
  private cookie?: Promise<string>;
  private readonly desired = new Set<string>();
  private subscribe?: (id: string) => void;
  private pollUntil = 0;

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

  private authenticate(): Promise<string> {
    if (!this.cookie) {
      const exchange = this.exchange();
      this.cookie = exchange;
      void exchange.catch(() => { if (this.cookie === exchange) this.cookie = undefined; });
    }
    return this.cookie;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    for (let attempt = 0; ; attempt++) {
      const exchange = this.authenticate();
      headers.set('cookie', await exchange);
      const result = await fetch(new URL(path, this.base), {
        signal: AbortSignal.timeout(15000), ...init, headers, redirect: 'error',
      }).catch((error: unknown) => {
        const reason = failureReason(error, 'network_error');
        if (path === '/api/session/prompt') throw new UncertainSubmission('submit_prompt', reason, {cause: error});
        throw new OperationError('request_dsh', reason, {cause: error});
      });
      if (result.status !== 401 || attempt > 0) return result;
      await result.body?.cancel();
      if (this.cookie === exchange) this.cookie = undefined;
    }
  }

  private async rpc(method: RpcMethod, args: Record<string, unknown>): Promise<unknown> {
    const rpcId = randomUUID();
    const request = {type: 'client-request', rpcId, method, payload: {args}};
    const response = await this.request('/api/' + method, {method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify(request, (_key, value: unknown) => typeof value === 'string' ? value.toWellFormed() : value)});
    const ErrorType = method === 'session/prompt' ? UncertainSubmission : OperationError;
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 500) throw new ErrorType(method, httpFailure(response.status));
      throw new OperationError(method, httpFailure(response.status));
    }
    const body: unknown = await response.json().catch((cause: unknown) => {
      throw new ErrorType(method, failureReason(cause, 'invalid_response'), {cause});
    });
    const envelope = rpcResult.safeParse(body);
    if (!envelope.success) throw new ErrorType(method, 'invalid_response', {cause: envelope.error});
    if (envelope.data.rpcId !== rpcId) throw new ErrorType(method, 'invalid_response');
    const {result} = envelope.data;
    if (!result.ok) throw Object.assign(new OperationError(method, failureReason(result.error, 'request_rejected')),
      {code: result.error.code});
    return result.value;
  }

  async confirmSession(id: string): Promise<void> {
    const response = await this.request('/amadeus/session', {method: 'POST', headers: {'x-amadeus-session': id}});
    if (!response.ok) {
      if (response.status === 404) {
        const failure: unknown = await response.json().catch((cause: unknown) => {
          throw new OperationError('confirm_session', 'invalid_response', {cause});
        });
        if (isRecord(failure) && failure.code === 'session/not-found') {
          throw Object.assign(new Error('DSH 会话不存在'), {code: failure.code});
        }
      } else {
        await response.body?.cancel();
      }
      throw new OperationError('confirm_session', httpFailure(response.status));
    }
    z.object({ready: z.literal(true)}).parse(await response.json());
  }

  async checkSessionExists(sessionId: string): Promise<void> {
    const result = sessionState.safeParse(await this.rpc('session/state', {request: {sessionId}}));
    if (!result.success) throw new OperationError('verify_session', 'invalid_response', {cause: result.error});
  }

  async createSession(cwd: string, preset: string): Promise<string> {
    const {presets} = presetList.parse(await this.rpc('agentPresets/list', {}));
    if (!presets.some(item => item.id === preset)) throw new OperationError('find_session_preset', 'not_found');
    const created = workspace.parse(await this.rpc('workspace/create', {request: {path: cwd}}));
    return session.parse(await this.rpc('session/create', {request: {
      workspaceId: created.workspace.workspaceId, agentPreset: preset,
    }})).sessionId;
  }

  async prompt(sessionId: string, text: string, requestId = randomUUID()): Promise<string | undefined> {
    const request = {sessionId, requestId, mode: 'queue', content: [{type: 'text', text}]};
    const result = promptResult.safeParse(await this.rpc('session/prompt', {request}));
    if (!result.success) throw new UncertainSubmission('submit_prompt', 'invalid_response', {cause: result.error});
    return result.data?.command?.text;
  }

  async respond(clientId: string, eventId: string, value: unknown): Promise<void> {
    await this.rpc('$events/result', {clientId, eventId, outcome: {kind: 'result', value}});
  }

  follow(id: string): void { this.desired.add(id); this.subscribe?.(id); }
  forget(id: string): void { this.desired.delete(id); }

  async *events(onOpen: () => void, recoveringSessionId?: string): AsyncGenerator<DshEvent> {
    if (Date.now() < this.pollUntil) {
      try { yield* this.poll(onOpen, recoveringSessionId); }
      finally { this.pollUntil = 0; }
      return;
    }
    const exchange = this.authenticate();
    const cookie = await exchange;
    const url = new URL('/api/remote.mux', this.base);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    const Socket = WebSocket as unknown as new(url: URL, init: {headers: {cookie: string}}) => WebSocket;
    const socket = new Socket(url, {headers: {cookie}});
    const streams = new Map<string, string>();
    const subscribed = new Set<string>();
    const inbox: DshEvent[] = [];
    let wake: (() => void) | undefined;
    let opened = false;
    let ended = false;
    let streamFailure: OperationError | undefined;
    let reportedBadFrame = false;
    let clientId = '';
    const eventStreamId = randomUUID();
    const close = () => { ended = true; wake?.(); };
    const reportBadFrame = () => {
      if (reportedBadFrame) return;
      reportedBadFrame = true;
      logEvent('warn', 'dsh_frame_discarded', 'read_event_stream', 'invalid_response');
    };
    const enqueue = (frame: DshEvent) => { inbox.push(frame); wake?.(); };
    function openStream(streamId: string, endpoint: string, args: Record<string, unknown>) {
      try { socket.send(JSON.stringify({type: 'open', streamId, endpoint, payload: {args}})); }
      catch (cause) {
        streamFailure = new OperationError('open_event_stream', failureReason(cause, 'connection_lost'), {cause});
        close();
      }
    }
    const subscribe = (sessionId: string) => {
      if (ended || subscribed.has(sessionId)) return;
      const streamId = randomUUID();
      subscribed.add(sessionId);
      streams.set(streamId, sessionId);
      openStream(streamId, 'session/follow', {request: {address: {kind:'session', sessionId}, maxMessages: 200}});
    };
    const open = () => {
      if (ended) return;
      opened = true;
      this.subscribe = subscribe;
      for (const id of this.desired) subscribe(id);
      openStream(eventStreamId, '$events', {});
      if (!ended) onOpen();
    };
    const disconnected = (event: Event) => {
      if (!opened) this.pollUntil = Date.now() + 60000;
      if (!streamFailure && event.type === 'error') {
        const cause: unknown = 'error' in event ? event.error : undefined;
        streamFailure = new OperationError('read_event_stream', failureReason(cause, 'connection_lost'), {cause});
      }
      close();
    };
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const receive = (event: MessageEvent<unknown>) => {
      if (ended) return;
      let message: z.infer<typeof socketFrame>;
      try {
        if (typeof event.data !== 'string') throw new Error();
        message = socketFrame.parse(JSON.parse(event.data));
      } catch { reportBadFrame(); return; }
      const {type, streamId, value, error} = message;
      const global = streamId === eventStreamId;
      const id = streams.get(streamId);
      if (type === 'end' || type === 'error') {
        if (type === 'error' && !global && id && isRecord(error) && error.code === 'session/not-found') {
          streams.delete(streamId);
          subscribed.delete(id);
          this.forget(id);
          enqueue({type: 'session/missing', sessionId: id});
          return;
        }
        if (type === 'error' && (global || id)) {
          streamFailure = new OperationError('read_event_stream', failureReason(error, 'host_error'), {cause: error});
          return close();
        }
        if (global) return close();
        if (!id) return;
        streams.delete(streamId);
        subscribed.delete(id);
        if (this.desired.has(id)) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (this.desired.has(id)) subscribe(id);
          }, 2000);
          timers.add(timer);
        }
        return;
      }
      if (type !== 'item' || !isRecord(value)) return;
      if (global && value.type === 'ready' && typeof value.clientId === 'string') clientId = value.clientId;
      const frame = global && clientId && value.type === 'waterfall' ? waterfall(clientId, value)
        : id && this.desired.has(id) ? sessionFrame(id, value) : undefined;
      if (frame) enqueue(frame);
      else if (id && this.desired.has(id) && (value.type === 'event' || value.type === 'snapshot')) reportBadFrame();
    };
    socket.addEventListener('open', open);
    socket.addEventListener('message', receive);
    socket.addEventListener('error', disconnected);
    socket.addEventListener('close', disconnected);
    try {
      for (;;) {
        const next = inbox.shift();
        if (next) yield next;
        else if (ended) {
          if (streamFailure) throw streamFailure;
          return;
        }
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    } finally {
      ended = true;
      this.subscribe = undefined;
      if (this.cookie === exchange) this.cookie = undefined;
      for (const timer of timers) clearTimeout(timer);
      socket.removeEventListener('open', open);
      socket.removeEventListener('message', receive);
      socket.removeEventListener('error', disconnected);
      socket.removeEventListener('close', disconnected);
      socket.close();
    }
  }

  private async *poll(onOpen: () => void, recoveringSessionId?: string): AsyncGenerator<Frame> {
    let cursor: number | undefined;
    const seen = new Set<string>();
    for (;;) {
      const response = await this.request('/api/events' + (cursor === undefined ? '' : '?cursor=' + cursor));
      if (!response.ok) {
        await response.body?.cancel();
        throw new OperationError('poll_dsh_events', httpFailure(response.status));
      }
      const page = eventPage.parse(await response.json());
      let high = Math.max(cursor ?? 0, page.latest ?? page.cursor ?? page.nextCursor ?? 0);
      const recovered: Extract<SessionFrame, {type: 'session/snapshot'}>['records'] = [];
      for (const item of page.events) {
        const seq = sequence(item);
        high = Math.max(high, seq);
        if (seq && cursor !== undefined && seq <= cursor) continue;
        const frame = polledFrame(item);
        if (!frame) continue;
        const key = seq ? String(seq) : JSON.stringify(frame);
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > 2000) {
          const first = seen.values().next();
          if (!first.done) seen.delete(first.value);
        }
        if (cursor !== undefined && this.desired.has(frame.sessionId)) yield frame;
        if (cursor === undefined && frame.sessionId === recoveringSessionId &&
            frame.type === 'session/event') recovered.push(frame.event);
      }
      if (cursor === undefined) {
        if (recoveringSessionId && recovered.length) {
          yield {type: 'session/snapshot', sessionId: recoveringSessionId, records: recovered};
        }
        onOpen();
      }
      cursor = high;
      await sleep(1500);
    }
  }
}
