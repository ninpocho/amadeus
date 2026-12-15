import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { isRecord } from '../record.js';
import { sessionFrame, waterfall, type Frame } from './events.js';
import { failureReason, OperationError, type FailureReason } from '../failure.js';
import { logEvent } from '../log.js';
import type { DshRpcClient } from './rpc-client.js';

const socketFrame = z.object({type: z.string(), streamId: z.string(), value: z.unknown().optional(), error: z.unknown().optional()});
const HANDSHAKE_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 2_000;

export type DshEvent = Frame | {type: 'session/missing'; sessionId: string};

export interface EventStreamOptions {
  handshakeTimeoutMs?: number;
  reconnectDelayMs?: number;
  createSocket?: (url: URL, cookie: string) => WebSocket;
}

export class DshEventStream {
  private readonly desired = new Set<string>();
  private subscribe?: (id: string) => void;
  private unsubscribe?: (id: string) => void;
  private readonly handshakeTimeoutMs: number;
  private readonly reconnectDelayMs: number;
  private readonly createSocket: (url: URL, cookie: string) => WebSocket;

  constructor(
    private readonly base: string,
    private readonly rpc: Pick<DshRpcClient, 'authenticate' | 'invalidate'>,
    options: EventStreamOptions = {},
  ) {
    const Socket = WebSocket as unknown as new(url: URL, init: {headers: {cookie: string}}) => WebSocket;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS;
    this.createSocket = options.createSocket ?? ((url, cookie) => new Socket(url, {headers: {cookie}}));
  }

  async listen(
    handle: (event: DshEvent) => void,
    report: (connected: boolean) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const loggedFailures = new Set<string>();
    while (!signal.aborted) {
      let reason: FailureReason = 'connection_lost';
      let operation = 'read_event_stream';
      try {
        for await (const frame of this.events(() => {
          if (loggedFailures.size) {
            logEvent('info', 'dsh_events_reconnected', 'read_event_stream');
            loggedFailures.clear();
          }
          report(true);
        }, signal)) {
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
      report(false);
      await sleep(this.reconnectDelayMs, undefined, {signal}).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
  }

  follow(id: string): void { this.desired.add(id); this.subscribe?.(id); }
  forget(id: string): void { this.desired.delete(id); this.unsubscribe?.(id); }

  private async *events(onOpen: () => void, signal: AbortSignal): AsyncGenerator<DshEvent> {
    const exchange = this.rpc.authenticate(signal);
    const cookie = await exchange;
    signal.throwIfAborted();
    const url = new URL('/api/remote.mux', this.base);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    const socket = this.createSocket(url, cookie);
    const streams = new Map<string, string>();
    const sessionToStream = new Map<string, string>();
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
      streamFailure = new OperationError('connect_dsh_websocket', 'timeout');
      close();
    }, this.handshakeTimeoutMs);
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
      sessionToStream.set(sessionId, streamId);
      openStream(streamId, 'session/follow', {request: {address: {kind: 'session', sessionId}, maxMessages: 200}});
    };
    const unsubscribe = (sessionId: string) => {
      const streamId = sessionToStream.get(sessionId);
      if (!streamId) return;
      sessionToStream.delete(sessionId);
      streams.delete(streamId);
      subscribed.delete(sessionId);
      if (ended) return;
      try {
        socket.send(JSON.stringify({type: 'close', streamId}));
      } catch {
        // Ignore send failures on already-closing sockets; disconnect cleanup will follow.
      }
    };
    const open = () => {
      if (ended) return;
      opened = true;
      clearTimeout(handshakeDeadline);
      openStream(eventStreamId, '$events', {});
      if (ended) return;
      this.subscribe = subscribe;
      this.unsubscribe = unsubscribe;
      for (const id of this.desired) {
        if (ended) return;
        subscribe(id);
      }
      if (!ended) onOpen();
    };
    const disconnected = (event: Event) => {
      if (ended) return;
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
          if (sessionToStream.get(id) === streamId) sessionToStream.delete(id);
          subscribed.delete(id);
          this.desired.delete(id);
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
        if (sessionToStream.get(id) === streamId) sessionToStream.delete(id);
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
      this.unsubscribe = undefined;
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
}
