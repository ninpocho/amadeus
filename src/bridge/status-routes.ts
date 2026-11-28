import type { Route } from './http.js';

type AgentStatus = { role: string | null; roleMode: string; dshReady: boolean; socialV2Paused: boolean };

export function createStatusRoutes(readAgentStatus: () => AgentStatus, readConsoleStatus: () => object) {
  return new Map<string, Route>([
    ['GET /api/status', {
      callers: ['console', 'session', 'legacy'],
      handle({ caller }) {
        if (caller.kind === 'console') return { status: 200, body: readConsoleStatus() };
        const { role, roleMode, dshReady, socialV2Paused } = readAgentStatus();
        return { status: 200, body: { role, roleMode, dshReady, socialV2Paused } };
      },
    }],
  ]);
}
