import { SnowLumaWebSocketClient } from '@snowluma/sdk';
import type { Config } from '../config.js';
import { validId } from '../config.js';
import type { PlatformMessage, PlatformPort } from '../core/contracts.js';
import { isRecord } from '../record.js';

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
  constructor(private readonly gateway: Config['snow']) {}

  async connect(receive: (message: PlatformMessage) => void): Promise<void> {
    const client = new SnowLumaWebSocketClient({url: this.gateway.wsUrl, accessToken: this.gateway.wsToken, reconnect: true});
    client.onMessage((event: unknown) => {
      const message = decodeMessage(event);
      if (message) receive(message);
    });
    client.on('error', () => console.error('SnowLuma 连接失败'));
    await client.connect();
  }

  async send(conversationId: string, text: string): Promise<'sent' | 'failed' | 'unknown'> {
    const match = /^(private|group):([1-9]\d*)$/.exec(conversationId);
    if (!match || !validId(match[2])) throw new Error('平台会话标识无效');
    const id = Number(match[2]);
    const action = match[1] === 'private' ? 'send_private_msg' : 'send_group_msg';
    const destination = match[1] === 'private' ? {user_id: id} : {group_id: id};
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
