import { z } from 'zod';
import { writeAtomicFile } from '../atomic-file.js';
import { hasCode, isRecord } from '../record.js';
import type { Config } from '../config.js';
import path from 'node:path';
import { readObject, resolveAppPaths, presetFor } from '../config.js';

export function mappingFileFor(stateDir: string): string {
  return path.join(stateDir, 'text-sessions.json');
}

const sessionEntry = z.object({
  id: z.string().min(1),
  preset: z.string().min(1),
  personaRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  dayKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type SessionEntry = z.infer<typeof sessionEntry>;
const mapping = z.object({version: z.literal(1), sessions: z.record(z.string(), sessionEntry)});
export async function readSessions(stateDir = resolveAppPaths().stateDir) {
  return mapping.parse(await readObject(mappingFileFor(stateDir))).sessions;
}

export async function createSessionRegistry(cfg: Config, stateDir = resolveAppPaths().stateDir) {
  const mappingFile = mappingFileFor(stateDir);
  let entries: Awaited<ReturnType<typeof readSessions>>;
  try {
    entries = await readSessions(stateDir);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    entries = {};
    const key = 'private:' + cfg.owner;
    try {
      const legacy = await readObject(path.join(stateDir, 'sessions.json'));
      const sessions = isRecord(legacy.sessions) ? legacy.sessions : {};
      const policies = isRecord(legacy.sessionPolicies) ? legacy.sessionPolicies : {};
      const id = sessions[key];
      if (typeof id === 'string' && Object.values(sessions).filter(value => value === id).length === 1 &&
          cfg.ownerAllowed && policies[key] === JSON.stringify(['owner-private',cfg.ownerPreset])) {
        entries[key] = { id, preset: cfg.ownerPreset };
      }
    } catch (legacyError) {
      if (!hasCode(legacyError, 'ENOENT')) throw legacyError;
    }
  }
  const seen = new Set();
  for (const [key, entry] of Object.entries(entries)) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)) throw new Error('会话映射无效或重复');
    seen.add(entry.id);
    if (entry.preset !== presetFor(key, cfg)) delete entries[key];
  }
  async function persist(sessions: typeof entries, signal?: AbortSignal): Promise<void> {
    await writeAtomicFile(mappingFile, JSON.stringify({version: 1, sessions}, null, 2) + '\n', {signal});
  }
  await persist(entries);
  let writes = Promise.resolve();
  return {
    get(conversationId: string) { return entries[conversationId]; },
    set(conversationId: string, entry: SessionEntry, signal: AbortSignal) {
      const update = writes.then(async () => {
        signal.throwIfAborted();
        if (Object.entries(entries).some(([key, current]) => key !== conversationId && current.id === entry.id)) {
          throw new Error('DSH 会话标识重复');
        }
        const updated = {...entries, [conversationId]: entry};
        await persist(updated, signal);
        entries = updated;
      });
      writes = update.catch(() => {});
      return update;
    },
    remove(conversationId: string, signal: AbortSignal) {
      const update = writes.then(async () => {
        signal.throwIfAborted();
        if (!(conversationId in entries)) return;
        const updated = {...entries};
        delete updated[conversationId];
        await persist(updated, signal);
        entries = updated;
      });
      writes = update.catch(() => {});
      return update;
    },
  };
}

export type SessionRegistry = Awaited<ReturnType<typeof createSessionRegistry>>;
