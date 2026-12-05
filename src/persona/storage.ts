import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomicFile, type AtomicWriteOptions } from '../atomic-file.js';
import { resolveAppPaths } from '../config.js';
import { hasCode } from '../record.js';
import { BASE_LIMIT, MASK_LIMIT } from './profile.js';

const storedSnapshot = z.object({
  sessionId: z.string().min(1), preset: z.string().min(1),
  text: z.string().min(1).max(BASE_LIMIT + MASK_LIMIT + 64),
}).strict();

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function snapshotFile(sessionId: string, stateDir: string): string {
  return path.join(stateDir, 'persona', 'sessions', digest(sessionId) + '.json');
}

type WriteOptions = Pick<AtomicWriteOptions, 'signal' | 'exclusive'>;

export function writePersonaFile(file: string, text: string,
  {signal, exclusive}: WriteOptions = {}): Promise<void> {
  return writeAtomicFile(file, text, {signal, exclusive});
}

export function writePersonaJson(file: string, data: object, options?: WriteOptions): Promise<void> {
  return writePersonaFile(file, JSON.stringify(data) + '\n', options);
}

export function personaRevision(text: string): string | undefined {
  return text ? digest(text) : undefined;
}

export async function saveSessionPersona(sessionId: string, preset: string, text: string, signal: AbortSignal,
  stateDir = resolveAppPaths().stateDir): Promise<void> {
  if (text) await writePersonaJson(snapshotFile(sessionId, stateDir), storedSnapshot.parse({sessionId, preset, text}), {signal});
}

export function readSessionPersona(sessionId: string, preset: string,
  stateDir = resolveAppPaths().stateDir): string {
  try {
    const snapshot = storedSnapshot.parse(JSON.parse(readFileSync(snapshotFile(sessionId, stateDir), 'utf8')));
    if (snapshot.sessionId !== sessionId || snapshot.preset !== preset) throw new Error('会话人格快照不匹配');
    return snapshot.text;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return '';
    throw error;
  }
}
