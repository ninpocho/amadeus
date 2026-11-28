export function createSessionRoutes({ listSessions, listPending, resetOwnerSession }) {
    return new Map([
        ['GET /api/sessions', {
                callers: ['console'],
                handle: () => ({ status: 200, body: { sessions: listSessions() } }),
            }],
        ['GET /api/pending', {
                callers: ['console'],
                handle: () => ({ status: 200, body: { pending: listPending() } }),
            }],
        ['POST /api/session/reset', {
                callers: ['console'],
                async handle({ readBody }) {
                    const body = await readBody();
                    const result = await resetOwnerSession(String(body.key ?? ''));
                    return { status: result.ok ? 200 : result.code === 'session.owner-only' ? 403 : 502, body: result };
                },
            }],
    ]);
}
