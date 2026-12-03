import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { stateDir } from '../config.js';
import { hasCode } from '../record.js';
import { failureReason, OperationError } from '../failure.js';

const activeTurn = z.object({
  sessionId: z.string().min(1), conversationId: z.string().min(1), requestId: z.string().uuid(),
  retryText: z.string().min(1).optional(),
});
export type ActiveTurn = z.infer<typeof activeTurn>;
const file = path.join(stateDir, 'active-turn.json');

export async function readActiveTurn(): Promise<ActiveTurn | undefined> {
  try { return activeTurn.parse(JSON.parse(await readFile(file, 'utf8'))); }
  catch (cause) {
    if (!hasCode(cause, 'ENOENT')) throw new OperationError('read_active_turn', failureReason(cause, 'invalid_state'), {cause});
  }
}

export async function saveActiveTurn(turn: ActiveTurn): Promise<void> {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(turn), {mode: 0o600, flag: 'wx'});
    await rename(temporary, file);
  } catch (cause) {
    await rm(temporary, {force: true}).catch(() => {});
    throw new OperationError('save_active_turn', failureReason(cause), {cause});
  }
}

export function clearActiveTurn(): Promise<void> {
  return rm(file, {force: true}).catch((cause: unknown) => {
    throw new OperationError('clear_active_turn', failureReason(cause), {cause});
  });
}
