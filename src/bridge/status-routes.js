export function createStatusRoutes(readAgentStatus, readConsoleStatus) {
    return new Map([
        ['GET /api/status', {
                callers: ['console', 'session', 'legacy'],
                handle({ caller }) {
                    if (caller.kind === 'console')
                        return { status: 200, body: readConsoleStatus() };
                    const { role, roleMode, dshReady, socialV2Paused } = readAgentStatus();
                    return { status: 200, body: { role, roleMode, dshReady, socialV2Paused } };
                },
            }],
    ]);
}
