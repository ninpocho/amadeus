import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../config.js';
import { validId } from '../config.js';
import type { PlatformMessage, PlatformPort } from '../core/contracts.js';
import { isRecord } from '../record.js';
import { getOneBotAccount } from './onebot-account.js';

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
    const endpoint = new URL(this.gateway.wsUrl);
    if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.href.includes('#') || endpoint.username || endpoint.password) {
      throw new Error('SnowLuma WebSocket 地址无效');
    }
    if (this.gateway.wsToken && !endpoint.searchParams.has('access_token')) {
      endpoint.searchParams.set('access_token', this.gateway.wsToken);
    }

    const ready = Promise.withResolvers<void>();
    this.connection = ready.promise;
    void this.followEvents(endpoint, receive, ready, onConnection);
    return this.connection;
  }

  private async followEvents(
    endpoint: URL,
    receive: (message: PlatformMessage) => void,
    ready: PromiseWithResolvers<void>,
    onConnection: (connected: boolean) => void,
  ): Promise<void> {
    let reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    for (;;) {
      await new Promise<void>(finished => {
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
          onConnection(true);
          ready.resolve();
        };
        const disconnected = () => {
          clearTimeout(deadline);
          socket.removeEventListener('open', opened);
          socket.removeEventListener('message', receiveFrame);
          socket.removeEventListener('close', disconnected);
          socket.removeEventListener('error', disconnected);
          if (socket.readyState < WebSocket.CLOSING) socket.close();
          onConnection(false);
          finished();
        };
        const deadline = setTimeout(disconnected, CONNECT_TIMEOUT_MS);
        socket.addEventListener('open', opened, {once: true});
        socket.addEventListener('message', receiveFrame);
        socket.addEventListener('close', disconnected, {once: true});
        socket.addEventListener('error', disconnected, {once: true});
      });
      if (reconnectDelay === INITIAL_RECONNECT_DELAY_MS) console.error('SnowLuma 连接中断，正在重连');
      ready.reject(new Error('SnowLuma WebSocket 尚未就绪'));
      await sleep(reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  async send(conversationId: string, text: string): Promise<'sent' | 'failed' | 'unknown'> {
    const match = /^(private|group):([1-9]\d*)$/.exec(conversationId);
    if (!match || !validId(match[2])) throw new Error('平台会话标识无效');
    const id = Number(match[2]);
    const action = match[1] === 'private' ? 'send_private_msg' : 'send_group_msg';
    const destination = match[1] === 'private' ? {user_id: id} : {group_id: id};
    if (this.gateway.bot && await getOneBotAccount(this.gateway) !== this.gateway.bot) return 'failed';
    try {
      const response = await fetch(this.gateway.httpUrl.replace(/\/+$/, '') + '/' + action, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {'content-type': 'application/json', ...(this.gateway.accessToken ? {authorization: 'Bearer ' + this.gateway.accessToken} : {})},
        body: JSON.stringify({...destination, message: [{type: 'text', data: {text: text.replace(/\[CQ:/gi, '[CQ：')}}]}),
      });
      const body: unknown = await response.json();
      if (isRecord(body) && response.ok && body.status === 'ok' && body.retcode === 0) return 'sent';
      return isRecord(body) && body.status === 'failed' ? 'failed' : 'unknown';
    } catch { return 'unknown'; }
  }
}
