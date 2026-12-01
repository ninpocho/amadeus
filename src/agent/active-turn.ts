import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { stateDir } from '../config.js';
import { hasCode } from '../record.js';

const activeTurn = z.object({
  sessionId: z.string().min(1), conversationId: z.string().min(1), requestId: z.string().uuid(),
  turn: z.union([z.string(), z.number()]).optional(),
});
export type ActiveTurn = z.infer<typeof activeTurn>;
const file = path.join(stateDir, 'active-turn.json');

export async function readActiveTurn(): Promise<ActiveTurn | undefined> {
  try { return activeTurn.parse(JSON.parse(await readFile(file, 'utf8'))); }
  catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}

export async function saveActiveTurn(turn: ActiveTurn): Promise<void> {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(turn), {mode: 0o600});
  await rename(temporary, file);
}

export function clearActiveTurn(): Promise<void> {
  return rm(file, {force: true});
}
