import type { Caller, Route } from './http.js';

type SnapshotOptions = {
  include: string[];
  afterSeq: number;
  caps: Record<'unread' | 'recent' | 'activeMembers' | 'textChars', string | null>;
};

type Operations = {
  agentTokenOk(key: string, token?: string): boolean;
  isSessionAllowed(key: string): boolean;
  v2ToolEnabled(flag: string): boolean;
  readSnapshot(key: string, options: SnapshotOptions): object;
  readUnread(key: string, limit: number, afterSeq: number | null, agent: boolean): object;
  readRecent(key: string, limit: number, offset: number, agent: boolean): object;
  markRead(key: string, body: Record<string, unknown>, agent: boolean): { ok: boolean };
};

const success = (body: object) => ({ status: 200, body });
const error = (status: number, message: string) => ({ status, body: { ok: false, error: message } });
const limit = (query: URLSearchParams, fallback: number) =>
  Math.min(100, Math.max(1, Number(query.get('limit')) || fallback));

export function createMessageRoutes(ops: Operations) {
  function checkAccess(key: string, caller: Caller, flag: string, tool: string) {
    if (!key) return error(400, 'key 不能为空');
    if (caller.kind === 'session') {
      if (!ops.agentTokenOk(key, caller.token)) return error(403, 'agent token 无效');
      if (!ops.isSessionAllowed(key)) return error(403, '目标不在当前模式允许范围内');
      if (!ops.v2ToolEnabled(flag)) return error(403, '工具未启用：' + tool);
    }
  }

  const callers = ['console', 'session'] as const;
  type Read = (key: string, query: URLSearchParams, agent: boolean) => { status: number; body: object };
  function get(flag: string, tool: string, read: Read): Route {
    return { callers, handle({ caller, url }) {
      const key = (url.searchParams.get('key') ?? '').trim();
      return checkAccess(key, caller, flag, tool) ?? read(key, url.searchParams, caller.kind === 'session');
    } };
  }

  return new Map<string, Route>([
    ['GET /api/socialV2/snapshot', get('getSnapshot', 'qq_get_context_snapshot', (key, query) =>
      success(ops.readSnapshot(key, {
        include: (query.get('include') ?? '').split(',').map(item => item.trim()).filter(Boolean),
        afterSeq: Number(query.get('afterSeq')) || 0,
        caps: { unread: query.get('unreadLimit'), recent: query.get('recentLimit'),
          activeMembers: query.get('activeLimit'), textChars: query.get('textChars') },
      })))],
    ['GET /api/socialV2/unread', get('getUnread', 'qq_get_unread_messages', (key, query, agent) => {
      const raw = query.get('afterSeq');
      const afterSeq = raw === null ? null : Number(raw);
      if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(afterSeq))) {
        return error(400, 'afterSeq 必须是非负安全整数；从最早未读开始请传 0');
      }
      return success(ops.readUnread(key, limit(query, 30), afterSeq, agent));
    })],
    ['GET /api/socialV2/recent', get('getRecent', 'qq_get_recent_messages', (key, query, agent) =>
      success(ops.readRecent(key, limit(query, 20), Math.max(0, Number(query.get('offset')) || 0), agent)))],
    ['POST /api/socialV2/mark-read', {
      callers,
      async handle({ caller, readBody }) {
        const body = await readBody();
        const key = String(body.key ?? '').trim();
        const denied = checkAccess(key, caller, 'markRead', 'qq_mark_read');
        if (denied) return denied;
        const result = ops.markRead(key, body, caller.kind === 'session');
        return { status: result.ok ? 200 : 400, body: result };
      },
    }],
  ]);
}
