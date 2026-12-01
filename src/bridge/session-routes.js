const resetStatus = (result) => result.ok ? 200 : result.code === 'session.owner-only' ? 403 :
    result.code === 'session.reset-in-progress' ? 409 : 502;
export function createSessionRoutes({ listSessions, listPending, resetOwnerSession, resetWorkspace }) {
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
                    return { status: resetStatus(result), body: result };
                },
            }],
        ['POST /api/workspace/reset', {
                callers: ['console'],
                async handle() {
                    const result = await resetWorkspace('workspace-reset');
                    return { status: resetStatus(result), body: result };
                },
            }],
        ['POST /api/sessions/retire-all', {
                callers: ['console'],
                async handle() {
                    const result = await resetWorkspace('character-switch');
                    return { status: resetStatus(result), body: result };
                },
            }],
    ]);
}
