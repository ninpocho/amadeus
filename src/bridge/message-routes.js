import { agentScope, rejectRequest } from './http.js';
const success = (body) => ({ status: 200, body });
const limit = (query, fallback) => Math.min(100, Math.max(1, Number(query.get('limit')) || fallback));
export function createMessageRoutes(ops) {
    const callers = ['console', 'session'];
    function get(toolFlag, toolName, read) {
        return {
            callers,
            guards: [agentScope(ops, { keySource: 'query', toolFlag, toolName })],
            handle: ({ key, url }) => read(key, url.searchParams),
        };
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
                guards: [agentScope(ops, { keySource: 'body', toolFlag: 'getUnread', toolName: 'qq_read' })],
                async handle({ key, readBody }) {
                    const body = await readBody();
                    const requested = body.limit;
                    if (requested !== undefined && (typeof requested !== 'number' ||
                        !Number.isSafeInteger(requested) || requested < 1 || requested > 100)) {
                        return rejectRequest(400, 'limit 必须是 1 到 100 的整数');
                    }
                    return success(ops.consumeUnread(key, requested));
                },
            }],
    ]);
}
