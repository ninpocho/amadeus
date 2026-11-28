import type { Caller, CallerKind, Route } from './http.js';

const legacy: CallerKind[] = ['console', 'session', 'legacy'];
const session: CallerKind[] = ['console', 'session'];
type SendToolText = (command: Command, token: string) => Promise<Outcome>;

export function createTextRoutes(sendToolText: SendToolText) {
  function text(tool: string, callers: CallerKind[]): Route {
    return { callers, handle: async ({ caller, readBody }) => dispatchText(tool, await readBody(), caller, sendToolText) };
  }
  return new Map<string, Route>([
    ['POST /api/send/group', text('sendGroup', legacy)],
    ['POST /api/send/private', text('sendPrivate', legacy)],
    ['POST /api/send/reply', text('reply', legacy)],
    ['POST /api/socialV2/send-burst', text('sendBurst', session)],
    ['POST /api/socialV2/send-message', text('sendMessage', session)],
  ]);
}

function parseTextRequest(tool: string, body: Record<string, unknown>) {
  const social = tool === 'sendBurst' || tool === 'sendMessage';
  const id = String((tool === 'sendPrivate' ? body.userId : body.groupId) ?? '').trim();
  const key = social ? String(body.key ?? '').trim() : (tool === 'sendPrivate' ? 'private:' : 'group:') + id;
  let input = social ? body.messages ?? body.message : body.message;
  if (typeof input === 'string') {
    const value = input.trim();
    if (value.startsWith('"') || (social && value.startsWith('['))) {
      try {
        const parsed = JSON.parse(value);
        if (typeof parsed === 'string' || (social && Array.isArray(parsed))) input = parsed;
      } catch { /* Plain text may start with a bracket or quote. */ }
    }
  }
  const messages = (social && Array.isArray(input) ? input : [input])
    .map(value => String(value ?? '').trim()).filter(Boolean);
  return { key, social, messages, reply: String(body.replyToMessageId ?? '').trim(),
    at: tool === 'sendBurst' ? '' : String(body.atUserId ?? '').trim() };
}

type Command = ReturnType<typeof parseTextRequest> & {
  tool: string; gapMode: unknown; gapMs: unknown; gaps: unknown;
};
type Outcome = { reason?: 'invalid' | 'denied' | 'limited'; body: { ok: boolean; code?: string } };

async function dispatchText(tool: string, body: Record<string, unknown>, caller: Caller,
  sendToolText: SendToolText) {
  const command = parseTextRequest(tool, body);
  const { key, messages, social, at, reply } = command;
  const reject = (status: number, error: string) => ({ status, body: { ok: false, error } });
  if (caller.token && body.token && caller.token !== body.token) return reject(403, 'agent token 不一致');
  if (!/^(group|private):[1-9]\d*$/.test(key) || !messages.length) return reject(400, '目标或消息无效');
  if (tool === 'sendBurst' && reply) return reject(400, 'qq_send_burst 暂不支持引用，请使用 qq_reply');
  if (tool === 'reply' && !reply) return reject(400, 'replyToMessageId 不能为空');
  if (reply && !/^-?[1-9]\d*$/.test(reply)) return reject(400, 'replyToMessageId 必须是非零整数');
  if (at && (key.startsWith('private:') || !/^[1-9]\d*$/.test(at))) return reject(400, '@ 仅支持群内有效 QQ 号');
  const token = String((social ? caller.token : caller.token || body.token) ?? '').trim();
  const result = await sendToolText({ ...command, tool, gapMode: body.gapMode, gapMs: body.gapMs, gaps: body.gaps }, token);
  const statuses = { invalid: 400, denied: 403, limited: 429 };
  const status = result.reason ? statuses[result.reason] : result.body.ok ? 200 : result.body.code === 'send.audit' ? 403 : 500;
  return { status, body: result.body };
}
