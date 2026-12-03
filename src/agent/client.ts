import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { isRecord } from '../record.js';
import { polledFrame, sessionFrame, waterfall, type Frame } from './events.js';
import { isLoopbackBaseUrl } from './discovery.js';

const rpcResult = z.object({type: z.literal('server-response'), rpcId: z.string(), result: z.discriminatedUnion('ok', [
  z.object({ok: z.literal(true), value: z.unknown()}),
  z.object({ok: z.literal(false), error: z.object({code: z.string(), message: z.string().optional()})}),
])});
const presetList = z.object({presets: z.array(z.object({id: z.string()}))});
const workspace = z.object({workspace: z.object({workspaceId: z.string().min(1)})});
const session = z.object({sessionId: z.string().min(1)});
const promptResult = z.object({command: z.object({text: z.string().optional()}).nullish()}).nullish();
const socketFrame = z.object({type: z.string(), streamId: z.string(), value: z.unknown().optional(), error: z.unknown().optional()});
const eventPage = z.object({events: z.array(z.unknown()), latest: z.coerce.number().optional(),
  cursor: z.coerce.number().optional(), nextCursor: z.coerce.number().optional()});

function sequence(raw: unknown): number {
  if (!isRecord(raw)) return 0;
  const value = Number(raw.cursor ?? raw.seq ?? raw.sequence ?? raw.eventSeq ?? raw.id);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export class UncertainSubmission extends Error {}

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
    const response = await fetch(url, {redirect: 'manual', signal: AbortSignal.timeout(15000)});
    await response.body?.cancel();
    const cookie = response.headers.getSetCookie().map(item => item.split(';', 1)[0]).join('; ');
    if (!cookie || response.status >= 400) throw new Error('DSH 令牌交换失败');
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
        if (path === '/api/session/prompt') throw new UncertainSubmission();
        throw error;
      });
      if (result.status !== 401 || attempt > 0) return result;
      await result.body?.cancel();
      if (this.cookie === exchange) this.cookie = undefined;
    }
  }

  private async rpc(method: string, args: Record<string, unknown>): Promise<unknown> {
    const rpcId = randomUUID();
    const request = {type: 'client-request', rpcId, method, payload: {args}};
    const response = await this.request('/api/' + method, {method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify(request, (_key, value: unknown) => typeof value === 'string' ? value.toWellFormed() : value)});
    if (!response.ok) {
      await response.body?.cancel();
      if (method === 'session/prompt' && response.status >= 500) throw new UncertainSubmission();
      throw new Error('DSH RPC HTTP ' + response.status);
    }
    const envelope = rpcResult.safeParse(await response.json().catch(() => undefined));
    if (!envelope.success || envelope.data.rpcId !== rpcId) {
      if (method === 'session/prompt') throw new UncertainSubmission();
      throw new Error('DSH RPC 回执不匹配');
    }
    const {result} = envelope.data;
    if (!result.ok) throw Object.assign(new Error('DSH RPC 请求失败'), {code: result.error.code});
    return result.value;
  }

  async confirmSession(id: string): Promise<void> {
    const response = await this.request('/amadeus/session', {method: 'POST', headers: {'x-amadeus-session': id}});
    if (!response.ok) {
      if (response.status === 404) {
        const failure: unknown = await response.json().catch(() => undefined);
        if (isRecord(failure) && failure.code === 'session/not-found') {
          throw Object.assign(new Error('DSH 会话不存在'), {code: failure.code});
        }
      } else {
        await response.body?.cancel();
      }
      throw new Error('DSH 会话权限未就绪');
    }
    z.object({ready: z.literal(true)}).parse(await response.json());
  }

  async createSession(cwd: string, preset: string): Promise<string> {
    const {presets} = presetList.parse(await this.rpc('agentPresets/list', {}));
    if (!presets.some(item => item.id === preset)) throw new Error('缺少 DSH 会话预设');
    const created = workspace.parse(await this.rpc('workspace/create', {request: {path: cwd}}));
    return session.parse(await this.rpc('session/create', {request: {
      workspaceId: created.workspace.workspaceId, agentPreset: preset,
    }})).sessionId;
  }

  async prompt(sessionId: string, text: string, requestId = randomUUID()): Promise<string | undefined> {
    const request = {sessionId, requestId, mode: 'queue', content: [{type: 'text', text}]};
    const result = promptResult.safeParse(await this.rpc('session/prompt', {request}));
    if (!result.success) throw new UncertainSubmission();
    return result.data?.command?.text;
  }

  async respond(clientId: string, eventId: string, value: unknown): Promise<void> {
    await this.rpc('$events/result', {clientId, eventId, outcome: {kind: 'result', value}});
  }

  follow(id: string): void { this.desired.add(id); this.subscribe?.(id); }
  forget(id: string): void { this.desired.delete(id); }

  async *events(onOpen: () => void): AsyncGenerator<Frame> {
    if (Date.now() < this.pollUntil) {
      try { yield* this.poll(onOpen); }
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
    const inbox: Frame[] = [];
    let wake: (() => void) | undefined;
    let opened = false;
    let ended = false;
    let clientId = '';
    const eventStreamId = randomUUID();
    const close = () => { ended = true; wake?.(); };
    function openStream(streamId: string, endpoint: string, args: Record<string, unknown>) {
      try { socket.send(JSON.stringify({type: 'open', streamId, endpoint, payload: {args}})); }
      catch { close(); }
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
    const disconnected = () => {
      if (!opened) this.pollUntil = Date.now() + 60000;
      close();
    };
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const receive = (event: MessageEvent<unknown>) => {
      if (ended) return;
      let message: z.infer<typeof socketFrame>;
      try {
        if (typeof event.data !== 'string') throw new Error();
        message = socketFrame.parse(JSON.parse(event.data));
      } catch { console.error('忽略格式无效的 DSH WebSocket 帧'); return; }
      const {type, streamId, value, error} = message;
      const global = streamId === eventStreamId;
      const id = streams.get(streamId);
      if (type === 'end' || type === 'error') {
        if (global) return close();
        if (!id) return;
        streams.delete(streamId);
        subscribed.delete(id);
        if (type === 'error') {
          if (isRecord(error) && error.code === 'session/not-found') this.forget(id);
          else close();
        } else if (this.desired.has(id)) {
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
      if (frame) { inbox.push(frame); wake?.(); }
    };
    socket.addEventListener('open', open);
    socket.addEventListener('message', receive);
    socket.addEventListener('error', disconnected);
    socket.addEventListener('close', disconnected);
    try {
      for (;;) {
        const next = inbox.shift();
        if (next) yield next;
        else if (ended) return;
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

  private async *poll(onOpen: () => void): AsyncGenerator<Frame> {
    let cursor: number | undefined;
    const seen = new Set<string>();
    for (;;) {
      const response = await this.request('/api/events' + (cursor === undefined ? '' : '?cursor=' + cursor));
      if (!response.ok) { await response.body?.cancel(); throw new Error('DSH 事件轮询失败'); }
      const page = eventPage.parse(await response.json());
      let high = Math.max(cursor ?? 0, page.latest ?? page.cursor ?? page.nextCursor ?? 0);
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
      }
      if (cursor === undefined) onOpen();
      cursor = high;
      await sleep(1500);
    }
  }
}
