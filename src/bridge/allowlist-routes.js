export function createAllowlistRoutes(readAllowlist, updateAllowlist) {
    return new Map([
        ['GET /api/whitelist', {
                callers: ['console'],
                handle: () => ({ status: 200, body: readAllowlist() }),
            }],
        ['POST /api/whitelist', {
                callers: ['console'],
                async handle({ readBody }) {
                    const result = updateAllowlist(await readBody());
                    return { status: result.ok ? 200 : 400, body: result };
                },
            }],
    ]);
}
