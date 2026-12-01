const success = (body) => ({ status: 200, body });
const error = (status, message) => ({ status, body: { ok: false, error: message } });
const limit = (query, fallback) => Math.min(100, Math.max(1, Number(query.get('limit')) || fallback));
export function createMessageRoutes(ops) {
    function checkAccess(key, caller, flag, tool) {
        if (!key)
            return error(400, 'key 不能为空');
        if (caller.kind === 'session') {
            if (!ops.agentTokenOk(key, caller.token))
                return error(403, 'agent token 无效');
            if (!ops.isSessionAllowed(key))
                return error(403, '目标不在当前模式允许范围内');
            if (!ops.sessionToolEnabled(key, flag))
                return error(403, '工具未启用：' + tool);
        }
    }
    const callers = ['console', 'session'];
    function get(flag, tool, read) {
        return { callers, handle({ caller, url }) {
                const key = (url.searchParams.get('key') ?? '').trim();
                return checkAccess(key, caller, flag, tool) ?? read(key, url.searchParams);
            } };
    }
    return new Map([
        ['GET /api/socialV2/snapshot', get('getSnapshot', 'qq_get_context_snapshot', (key, query) => success(ops.readSnapshot(key, {
                include: (query.get('include') ?? '').split(',').map(item => item.trim()).filter(Boolean),
                caps: { unread: query.get('unreadLimit'), recent: query.get('recentLimit'),
                    activeMembers: query.get('activeLimit'), textChars: query.get('textChars') },
            })))],
        ['GET /api/socialV2/recent', get('getRecent', 'qq_get_recent_messages', (key, query) => success(ops.readRecent(key, limit(query, 20), Math.max(0, Number(query.get('offset')) || 0))))],
        ['POST /api/socialV2/unread', {
                callers,
                async handle({ caller, readBody }) {
                    const body = await readBody();
                    const key = typeof body.key === 'string' ? body.key.trim() : '';
                    const denied = checkAccess(key, caller, 'getUnread', 'qq_read');
                    if (denied)
                        return denied;
                    const requested = body.limit;
                    if (requested !== undefined && (typeof requested !== 'number' ||
                        !Number.isSafeInteger(requested) || requested < 1 || requested > 100)) {
                        return error(400, 'limit 必须是 1 到 100 的整数');
                    }
                    return success(ops.consumeUnread(key, requested));
                },
            }],
    ]);
}
