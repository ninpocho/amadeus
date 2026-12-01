import { mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hasCode, isRecord } from '../record.js';
import type { Config } from '../config.js';
import path from 'node:path';
import { readObject, stateDir, presetFor } from '../config.js';

export const mappingFile = path.join(stateDir, 'text-sessions.json');

const mapping = z.object({version: z.literal(1), sessions: z.record(z.string(),
  z.object({id: z.string().min(1), preset: z.string()}))});
export async function readSessions() {
  return mapping.parse(await readObject(mappingFile)).sessions;
}

export async function createSessionRegistry(cfg: Config) {
  let entries: Awaited<ReturnType<typeof readSessions>>;
  try {
    entries = await readSessions();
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
  await mkdir(stateDir, {recursive:true});
  async function persist(sessions: typeof entries): Promise<void> {
    const data = JSON.stringify({version: 1, sessions}, null, 2) + '\n';
    const temporary = mappingFile + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, data, {mode: 0o600});
    await rename(temporary, mappingFile);
  }
  await persist(entries);
  return {
    get(conversationId: string) { return entries[conversationId]; },
    hasSession(id: string) { return Object.values(entries).some(entry => entry.id === id); },
    async set(conversationId: string, entry: {id: string; preset: string}) {
      const updated = {...entries, [conversationId]: entry};
      await persist(updated);
      entries = updated;
    },
  };
}

export type SessionRegistry = Awaited<ReturnType<typeof createSessionRegistry>>;
