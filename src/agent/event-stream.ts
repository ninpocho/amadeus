import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { isRecord } from '../record.js';
import { polledFrame, sessionFrame, waterfall, type Frame, type SessionFrame } from './events.js';
import { failureReason, httpFailure, OperationError, type FailureReason } from '../failure.js';
import { logEvent } from '../log.js';
import type { DshRpcClient } from './rpc-client.js';

const socketFrame = z.object({type: z.string(), streamId: z.string(), value: z.unknown().optional(), error: z.unknown().optional()});
const eventPage = z.object({events: z.array(z.unknown()), latest: z.coerce.number().optional(),
  cursor: z.coerce.number().optional(), nextCursor: z.coerce.number().optional()});
const HANDSHAKE_TIMEOUT_MS = 10_000;
const POLL_FALLBACK_WINDOW_MS = 60_000;

function sequence(raw: unknown): number {
  if (!isRecord(raw)) return 0;
  const value = Number(raw.cursor ?? raw.seq ?? raw.sequence ?? raw.eventSeq ?? raw.id);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export type DshEvent = Frame | {type: 'session/missing'; sessionId: string};
export type DshTransport = 'websocket' | 'polling';

export class DshEventStream {
  private readonly desired = new Set<string>();
  private subscribe?: (id: string) => void;
  private pollUntil = 0;

  constructor(private readonly base: string, private readonly rpc: DshRpcClient) {}

  async listen(handle: (event: DshEvent) => void, report: (transport: DshTransport | undefined) => void,
    activeSession: () => string | undefined, signal: AbortSignal): Promise<void> {
    const loggedFailures = new Set<string>();
    while (!signal.aborted) {
      let reason: FailureReason = 'connection_lost';
      let operation = 'read_event_stream';
      try {
        for await (const frame of this.events(transport => {
          if (loggedFailures.size) {
            logEvent('info', 'dsh_events_reconnected', transport === 'polling' ? 'poll_dsh_events' : 'read_event_stream');
            loggedFailures.clear();
          }
          report(transport);
        }, activeSession(), signal)) {
          if (signal.aborted) return;
          handle(frame);
        }
      } catch (error) {
        reason = failureReason(error);
        if (error instanceof OperationError) operation = error.operation;
      }
      if (signal.aborted) return;
      const failure = operation + '/' + reason;
      if (!loggedFailures.has(failure)) {
        loggedFailures.add(failure);
        logEvent('warn', 'dsh_events_disconnected', operation, reason);
      }
      report(undefined);
      await sleep(2000, undefined, {signal}).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
  }

  follow(id: string): void { this.desired.add(id); this.subscribe?.(id); }
  forget(id: string): void { this.desired.delete(id); }

  private async *events(onOpen: (transport: DshTransport) => void, recoveringSessionId: string | undefined,
    signal: AbortSignal): AsyncGenerator<DshEvent> {
    if (Date.now() < this.pollUntil) {
      try { yield* this.poll(() => onOpen('polling'), recoveringSessionId, signal); }
      finally { this.pollUntil = 0; }
      return;
    }
    const exchange = this.rpc.authenticate();
    const cookie = await exchange;
    signal.throwIfAborted();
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
    const close = () => {
      if (ended) return;
      ended = true;
      clearTimeout(handshakeDeadline);
      wake?.();
    };
    const handshakeDeadline = setTimeout(() => {
      if (opened || ended) return;
      this.pollUntil = Date.now() + POLL_FALLBACK_WINDOW_MS;
      streamFailure = new OperationError('connect_dsh_websocket', 'timeout');
      close();
    }, HANDSHAKE_TIMEOUT_MS);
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
      clearTimeout(handshakeDeadline);
      this.subscribe = subscribe;
      for (const id of this.desired) subscribe(id);
      openStream(eventStreamId, '$events', {});
      if (!ended) onOpen('websocket');
    };
    const disconnected = (event: Event) => {
      if (ended) return;
      if (!opened) this.pollUntil = Date.now() + POLL_FALLBACK_WINDOW_MS;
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
    signal.addEventListener('abort', close, {once: true});
    if (signal.aborted) close();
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
      close();
      signal.removeEventListener('abort', close);
      this.subscribe = undefined;
      this.rpc.invalidate(exchange);
      for (const timer of timers) clearTimeout(timer);
      socket.removeEventListener('open', open);
      socket.removeEventListener('message', receive);
      try {
        if (socket.readyState < WebSocket.CLOSING) socket.close();
      } finally {
        socket.removeEventListener('error', disconnected);
        socket.removeEventListener('close', disconnected);
      }
    }
  }

  private async *poll(onOpen: () => void, recoveringSessionId: string | undefined, signal: AbortSignal): AsyncGenerator<Frame> {
    let cursor: number | undefined;
    const seen = new Set<string>();
    for (;;) {
      const response = await this.rpc.request('/api/events' + (cursor === undefined ? '' : '?cursor=' + cursor), {signal});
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
      await sleep(1500, undefined, {signal});
    }
  }
}
