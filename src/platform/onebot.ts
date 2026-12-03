import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../config.js';
import { validId } from '../config.js';
import type { PlatformMessage, PlatformPort, SendReceipt } from '../core/contracts.js';
import { isRecord } from '../record.js';
import { requireOneBotAccount } from './onebot-account.js';
import { failureReason, httpFailure, OperationError, type FailureReason } from '../failure.js';
import { logEvent, logFailure } from '../log.js';

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;

export function decodeMessage(event: unknown): PlatformMessage | undefined {
  if (!isRecord(event) || event.post_type !== 'message') return;
  const kind = event.message_type;
  if (kind !== 'group' && kind !== 'private') return;
  const target = kind === 'group' ? event.group_id : event.user_id;
  if (![target, event.user_id, event.self_id].every(validId)) return;
  const selfId = String(event.self_id);
  const content: unknown = event.message;
  let text = '';
  let mentioned = false;
  if (typeof content === 'string') {
    text = content.replace(/\[CQ:[^\]]+\]/g, '');
    mentioned = Array.from(content.matchAll(/\[CQ:at,qq=([^,\]]+)(?:,[^\]]*)?\]/g)).some(match => match[1] === selfId);
  } else if (Array.isArray(content)) {
    for (const part of content as unknown[]) {
      if (!isRecord(part) || !isRecord(part.data)) continue;
      if (part.type === 'text' && typeof part.data.text === 'string') text += part.data.text;
      if (part.type === 'at' && String(part.data.qq) === selfId) mentioned = true;
    }
  }
  return {kind, senderId: String(event.user_id), selfId, conversationId: kind + ':' + target, mentioned, text: text.trim()};
}

export class OneBotPlatform implements PlatformPort {
  private connection?: Promise<void>;

  constructor(private readonly gateway: Config['snow']) {}

  async connect(receive: (message: PlatformMessage) => void, onConnection = (_connected: boolean) => {}): Promise<void> {
    if (this.connection) return this.connection;
    const endpoint = URL.parse(this.gateway.wsUrl);
    if (!endpoint || !['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.href.includes('#') ||
        endpoint.username || endpoint.password) {
      throw new OperationError('configure_onebot_address', 'invalid_config');
    }
    if (this.gateway.wsToken && !endpoint.searchParams.has('access_token')) {
      endpoint.searchParams.set('access_token', this.gateway.wsToken);
    }

    const ready = Promise.withResolvers<void>();
    this.connection = ready.promise;
    void this.followEvents(endpoint, receive, ready, onConnection).catch(error => {
      logFailure('error', 'onebot_event_loop_failed', 'read_onebot_events', error);
      ready.resolve();
    });
    return this.connection;
  }

  private async followEvents(
    endpoint: URL,
    receive: (message: PlatformMessage) => void,
    ready: PromiseWithResolvers<void>,
    onConnection: (connected: boolean) => void,
  ): Promise<void> {
    let reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    let lastFailure: FailureReason | undefined;
    for (;;) {
      const reason = await new Promise<FailureReason>(finished => {
        const socket = new WebSocket(endpoint);
        socket.binaryType = 'arraybuffer';
        const receiveFrame = (event: MessageEvent<unknown>) => {
          const data = event.data instanceof ArrayBuffer ? Buffer.from(event.data).toString('utf8') : event.data;
          if (typeof data !== 'string') return;
          let body: unknown;
          try {
            body = JSON.parse(data);
          } catch {
            return;
          }
          const message = decodeMessage(body);
          if (message && (!this.gateway.bot || message.selfId === this.gateway.bot)) receive(message);
        };
        const opened = () => {
          clearTimeout(deadline);
          reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
          if (lastFailure) logEvent('info', 'onebot_reconnected', 'read_onebot_events');
          lastFailure = undefined;
          onConnection(true);
          ready.resolve();
        };
        const disconnect = (reason: FailureReason) => {
          clearTimeout(deadline);
          socket.removeEventListener('open', opened);
          socket.removeEventListener('message', receiveFrame);
          socket.removeEventListener('close', disconnected);
          socket.removeEventListener('error', disconnected);
          if (socket.readyState < WebSocket.CLOSING) socket.close();
          onConnection(false);
          finished(reason);
        };
        const disconnected = (event: Event) => {
          disconnect(failureReason('error' in event ? event.error : undefined, 'connection_lost'));
        };
        const deadline = setTimeout(() => disconnect('timeout'), CONNECT_TIMEOUT_MS);
        socket.addEventListener('open', opened, {once: true});
        socket.addEventListener('message', receiveFrame);
        socket.addEventListener('close', disconnected, {once: true});
        socket.addEventListener('error', disconnected, {once: true});
      });
      if (reason !== lastFailure) logEvent('warn', 'onebot_disconnected', 'read_onebot_events', reason);
      lastFailure = reason;
      ready.resolve();
      await sleep(reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  async send(conversationId: string, text: string): Promise<SendReceipt> {
    const match = /^(private|group):([1-9]\d*)$/.exec(conversationId);
    if (!match || !validId(match[2])) throw new Error('平台会话标识无效');
    const id = Number(match[2]);
    const action = match[1] === 'private' ? 'send_private_msg' : 'send_group_msg';
    const destination = match[1] === 'private' ? {user_id: id} : {group_id: id};
    if (this.gateway.bot) {
      try {
        if (await requireOneBotAccount(this.gateway) !== this.gateway.bot) {
          return {status: 'failed', error: new OperationError('verify_onebot_account', 'permission_denied')};
        }
      } catch (cause) {
        return {status: 'failed', error: new OperationError('verify_onebot_account', failureReason(cause), {cause})};
      }
    }
    try {
      const response = await fetch(this.gateway.httpUrl.replace(/\/+$/, '') + '/' + action, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {'content-type': 'application/json', ...(this.gateway.accessToken ? {authorization: 'Bearer ' + this.gateway.accessToken} : {})},
        body: JSON.stringify({...destination, message: [{type: 'text', data: {text: text.replace(/\[CQ:/gi, '[CQ：')}}]}),
      });
      if (!response.ok) {
        const reason = httpFailure(response.status);
        await response.body?.cancel();
        return {status: 'unknown', error: new OperationError('send_onebot_text', reason)};
      }
      const body: unknown = await response.json();
      if (isRecord(body) && body.status === 'ok' && body.retcode === 0) return {status: 'sent'};
      const failed = isRecord(body) && body.status === 'failed';
      const reason = failed ? 'request_rejected' : 'invalid_response';
      return {status: failed ? 'failed' : 'unknown', error: new OperationError('send_onebot_text', reason)};
    } catch (cause) {
      const error = new OperationError('send_onebot_text', failureReason(cause, 'network_error'), {cause});
      return {status: 'unknown', error};
    }
  }
}
