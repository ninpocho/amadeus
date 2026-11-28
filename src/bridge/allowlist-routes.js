export function createAllowlistRoutes(readAllowlist, updateAllowlist) {
    return new Map([
        ['GET /api/whitelist', () => ({ status: 200, body: readAllowlist() })],
        ['POST /api/whitelist', async ({ readBody }) => {
                const result = updateAllowlist(await readBody());
                return { status: result.ok ? 200 : 400, body: result };
            }],
    ]);
}
