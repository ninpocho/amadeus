import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveAppPaths } from '../config.js';
import type { AgentContentPart } from '../core/contracts.js';
import { hasCode } from '../record.js';
import { failureReason, OperationError } from '../failure.js';

const agentContentPart = z.discriminatedUnion('type', [
  z.object({type: z.literal('text'), text: z.string()}),
  z.object({
    type: z.literal('image'),
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    data: z.string().min(1),
    name: z.string().optional(),
  }),
]);

const activeTurn = z.object({
  sessionId: z.string().min(1),
  conversationId: z.string().min(1),
  requestId: z.string().uuid(),
  retryText: z.string().min(1).optional(),
  retryContent: z.array(agentContentPart).min(1).optional(),
});
export type ActiveTurn = z.infer<typeof activeTurn>;

export interface ActiveTurnStore {
  read(): Promise<ActiveTurn | undefined>;
  save(turn: ActiveTurn, signal: AbortSignal): Promise<void>;
  clear(requestId: string, signal?: AbortSignal): Promise<boolean>;
}

export function resolveRetryContent(turn: ActiveTurn): AgentContentPart[] | undefined {
  if (turn.retryContent?.length) return turn.retryContent;
  if (turn.retryText) return [{type: 'text', text: turn.retryText}];
  return undefined;
}

export function createActiveTurnStore(stateDir = resolveAppPaths().stateDir): ActiveTurnStore {
  const file = path.join(stateDir, 'active-turn.json');
  let writes = Promise.resolve();

  function serializeWrite<T>(write: () => Promise<T>): Promise<T> {
    const result = writes.then(write);
    writes = result.then(() => {}, () => {});
    return result;
  }

  async function read(): Promise<ActiveTurn | undefined> {
    try { return activeTurn.parse(JSON.parse(await readFile(file, 'utf8'))); }
    catch (cause) {
      if (!hasCode(cause, 'ENOENT')) throw new OperationError('read_active_turn', failureReason(cause, 'invalid_state'), {cause});
    }
  }

  function save(turn: ActiveTurn, signal: AbortSignal): Promise<void> {
    return serializeWrite(async () => {
      signal.throwIfAborted();
      await mkdir(stateDir, {recursive: true});
      signal.throwIfAborted();
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temporary, JSON.stringify(turn), {mode: 0o600, flag: 'wx', signal});
        signal.throwIfAborted();
        await rename(temporary, file);
      } catch (cause) {
        await rm(temporary, {force: true}).catch(() => {});
        throw new OperationError('save_active_turn', failureReason(cause), {cause});
      }
    });
  }

  function clear(requestId: string, signal?: AbortSignal): Promise<boolean> {
    return serializeWrite(async () => {
      signal?.throwIfAborted();
      if ((await read())?.requestId !== requestId) return false;
      signal?.throwIfAborted();
      await rm(file, {force: true}).catch((cause: unknown) => {
        throw new OperationError('clear_active_turn', failureReason(cause), {cause});
      });
      return true;
    });
  }

  return {read, save, clear};
}
