import type { Route } from './http.js';

type AgentStatus = { roleMode: string; dshReady: boolean; socialV2Paused: boolean };

export function createStatusRoutes(readAgentStatus: () => AgentStatus, readConsoleStatus: () => object) {
  return new Map<string, Route>([
    ['GET /api/status', {
      callers: ['console', 'session'],
      allowPaused: true,
      handle({ caller }) {
        if (caller.kind === 'console') return { status: 200, body: readConsoleStatus() };
        const { roleMode, dshReady, socialV2Paused } = readAgentStatus();
        return { status: 200, body: { roleMode, dshReady, socialV2Paused } };
      },
    }],
  ]);
}
