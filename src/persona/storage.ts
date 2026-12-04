import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readObject, stateDir } from '../config.js';
import { hasCode } from '../record.js';
import { BASE_LIMIT, MASK_LIMIT, emptyProfile, profileSchema, type PersonaProfile } from './profile.js';

const directory = path.join(stateDir, 'persona');
const profileFile = path.join(directory, 'profile.json');
const storedProfile = z.object({version: z.literal(1), profile: profileSchema}).strict();
const storedSnapshot = z.object({
  sessionId: z.string().min(1), preset: z.string().min(1),
  text: z.string().min(1).max(BASE_LIMIT + MASK_LIMIT + 64),
}).strict();

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function snapshotFile(sessionId: string): string {
  return path.join(directory, 'sessions', digest(sessionId) + '.json');
}

async function writeJson(file: string, data: object, signal?: AbortSignal): Promise<void> {
  await mkdir(path.dirname(file), {recursive: true});
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(data) + '\n', {mode: 0o600, flag: 'wx', signal});
    signal?.throwIfAborted();
    await rename(temporary, file);
  } finally {
    await rm(temporary, {force: true}).catch(() => {});
  }
}

export async function readPersonaProfile() {
  const profile = await readObject(profileFile).then(data => storedProfile.parse(data).profile).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return emptyProfile;
    throw error;
  });
  return {profile, revision: digest(JSON.stringify(profile))};
}

export function createPersonaSettingsWriter() {
  let tail = Promise.resolve();
  return (profile: PersonaProfile, revision: string) => {
    const operation = tail.then(async () => {
      const current = await readPersonaProfile();
      if (current.revision !== revision) return undefined;
      await writeJson(profileFile, {version: 1, profile});
      return {profile, revision: digest(JSON.stringify(profile))};
    });
    tail = operation.then(() => {}, () => {});
    return operation;
  };
}

export function personaRevision(text: string): string | undefined {
  return text ? digest(text) : undefined;
}

export async function saveSessionPersona(sessionId: string, preset: string, text: string, signal: AbortSignal): Promise<void> {
  if (text) await writeJson(snapshotFile(sessionId), storedSnapshot.parse({sessionId, preset, text}), signal);
}

export function readSessionPersona(sessionId: string, preset: string): string {
  try {
    const snapshot = storedSnapshot.parse(JSON.parse(readFileSync(snapshotFile(sessionId), 'utf8')));
    if (snapshot.sessionId !== sessionId || snapshot.preset !== preset) throw new Error('会话人格快照不匹配');
    return snapshot.text;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return '';
    throw error;
  }
}
