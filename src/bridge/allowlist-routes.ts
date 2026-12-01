import type { Route } from './http.js';

type AllowlistSnapshot = {
  allow: object;
  deny: object;
  ownerQQ: number | null;
};

type UpdateResult = ({ ok: true; warnings: object[] } & AllowlistSnapshot) | { ok: false; error: string };

export function createAllowlistRoutes(
  readAllowlist: () => AllowlistSnapshot,
  updateAllowlist: (input: Record<string, unknown>) => UpdateResult,
) {
  return new Map<string, Route>([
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
