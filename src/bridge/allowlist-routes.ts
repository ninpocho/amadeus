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
  return new Map<string, Route['handle']>([
    ['GET /api/whitelist', () => ({ status: 200, body: readAllowlist() })],
    ['POST /api/whitelist', async ({ readBody }) => {
      const result = updateAllowlist(await readBody());
      return { status: result.ok ? 200 : 400, body: result };
    }],
  ]);
}
