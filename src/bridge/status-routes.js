export function createStatusRoutes(readAgentStatus, readConsoleStatus) {
    return new Map([
        ['GET /api/status', {
                callers: ['console', 'session'],
                allowPaused: true,
                handle({ caller }) {
                    if (caller.kind === 'console')
                        return { status: 200, body: readConsoleStatus() };
                    const { roleMode, dshReady, socialV2Paused } = readAgentStatus();
                    return { status: 200, body: { roleMode, dshReady, socialV2Paused } };
                },
            }],
    ]);
}
