import { isRecord } from '../record.js';

export function textSegments(text: string) {
  return [{type: 'text', data: {text: text.replace(/\[CQ:/gi, '[CQ：')}}];
}

export async function sendOneBotOnce(gateway: {httpUrl: string; accessToken: string}, key: string,
  message: ReturnType<typeof textSegments>): Promise<{status: 'sent' | 'failed' | 'unknown'}> {
  const [kind, id] = key.split(':');
  const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
  const target = kind === 'private' ? {user_id: Number(id)} : {group_id: Number(id)};
  try {
    const res = await fetch(gateway.httpUrl.replace(/\/+$/, '') + '/' + action, {
      method: 'POST', headers: {'content-type':'application/json',
        ...(gateway.accessToken ? {authorization:'Bearer ' + gateway.accessToken} : {})},
      body: JSON.stringify({...target, message}), signal:AbortSignal.timeout(15000),
    });
    const body: unknown = await res.json();
    if (isRecord(body) && res.ok && body.status === 'ok' && body.retcode === 0) return {status:'sent'};
    return {status: isRecord(body) && body.status === 'failed' ? 'failed' : 'unknown'};
  } catch { return {status:'unknown'}; }
}
