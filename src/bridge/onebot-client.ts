type Segment = { type: string; data: Record<string, string> };
export type Attempt = { status: 'sent'; messageId?: string | number }
  | { status: 'unknown' | 'failed'; error: string };

export function textSegments(message: string, reply?: string, at?: string): Segment[] {
  const parts: Segment[] = [];
  if (reply != null && String(reply).trim()) {
    if (!/^-?[1-9]\d*$/.test(String(reply).trim())) throw new Error('replyToMessageId 必须是非零整数');
    parts.push({ type: 'reply', data: { id: String(reply).trim() } });
  }
  if (at != null && String(at).trim()) {
    if (!/^[1-9]\d*$/.test(String(at).trim())) throw new Error('atUserId 必须是正整数 QQ 号');
    parts.push({ type: 'at', data: { qq: String(at).trim() } });
  }
  parts.push({ type: 'text', data: { text: message.replace(/\[CQ:/gi, '[CQ：') } });
  return parts;
}

type Gateway = { httpUrl?: string; accessToken?: string };
export async function sendOneBotOnce(gateway: Gateway, key: string, message: Segment[],
  request: typeof fetch = fetch): Promise<Attempt> {
  const [kind, id] = key.split(':');
  const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
  const target = kind === 'private' ? { user_id: Number(id) } : { group_id: Number(id) };
  const base = (gateway.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  try {
    const res = await request(`${base}/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        ...(gateway.accessToken ? { authorization: `Bearer ${gateway.accessToken}` } : {}) },
      body: JSON.stringify({ ...target, message }), signal: AbortSignal.timeout(15000)
    });
    const body = await res.json();
    if (res.ok && body?.status === 'ok' && body.retcode === 0)
      return { status: 'sent', messageId: body.data?.message_id };
    if (body?.status === 'failed')
      return { status: 'failed', error: `OneBot ${action}: ${body.wording || body.retcode || res.status}` };
    return { status: 'unknown', error: `OneBot 回执无法确认 (HTTP ${res.status})` };
  } catch (error) {
    return { status: 'unknown', error: `OneBot 回执未知：${error instanceof Error ? error.message : String(error)}` };
  }
}
