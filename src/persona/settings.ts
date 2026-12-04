import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { personaConfigFile, readObject, stateDir } from '../config.js';
import { logFailure } from '../log.js';
import { hasCode, validId } from '../record.js';
import { emptyProfile, legacyProfileSchema, profileSchema } from './profile.js';
import { writePersonaFile, writePersonaJson } from './storage.js';

const filePath = z.string().trim().min(1).refine(value => !value.includes('\0') && !value.includes('://'));
const filesSchema = z.object({
  base: filePath.optional(),
  owner: filePath.optional(),
  groups: z.record(z.string().refine(validId), filePath).optional(),
}).strict();
const dataDirectory = path.dirname(personaConfigFile);
const legacyFile = path.join(stateDir, 'persona', 'profile.json');
const cacheFile = path.join(stateDir, 'persona', 'last-good.json');
const legacySchema = z.object({version: z.literal(1), profile: legacyProfileSchema}).strict();
const starterBase = 'persona/amadeus.md';

function readOptional(file: string) {
  return readObject(file).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
}

async function readPersonaFiles() {
  const raw = await readOptional(personaConfigFile);
  if (!raw) return undefined;
  const files = filesSchema.parse(raw);
  const documents = new Map<string, Promise<string>>();
  function readDocument(file: string) {
    const resolved = path.resolve(dataDirectory, file);
    const existing = documents.get(resolved);
    if (existing) return existing;
    const text = readFile(resolved).then(bytes => new TextDecoder('utf-8', {fatal: true}).decode(bytes).trim());
    documents.set(resolved, text);
    return text;
  }
  const [base, owner, groups] = await Promise.all([
    files.base ? readDocument(files.base) : '',
    files.owner ? readDocument(files.owner) : '',
    Promise.all(Object.entries(files.groups ?? {}).map(async ([group, file]) => [group, await readDocument(file)] as const)),
  ]);
  if (files.owner && !owner) throw new Error('主人私聊场景为空');
  return profileSchema.parse({base, owner, groups: Object.fromEntries(groups)});
}

async function exportLegacyProfile(raw: object) {
  const {profile} = legacySchema.parse(raw);
  const directory = path.join(dataDirectory, 'persona');
  await mkdir(directory, {recursive: true});
  const exportedDirectory = await mkdtemp(path.join(directory, 'migrated-'));
  async function exportDocument(filename: string, text: string) {
    const file = path.join(exportedDirectory, filename);
    await writeFile(file, text + '\n', {mode: 0o600, flag: 'wx'});
    return path.relative(dataDirectory, file).split(path.sep).join('/');
  }
  const masks = new Map(await Promise.all(profile.masks.map(async (mask, index) =>
    [mask.id, await exportDocument('mask-' + (index + 1) + '.md', mask.text)] as const)));
  const base = profile.base ? await exportDocument('base.md', profile.base) : undefined;
  const owner = profile.ownerMask ? masks.get(profile.ownerMask) : undefined;
  const groups = Object.fromEntries(profile.groups.map(({groupId, maskId}) => [groupId, masks.get(maskId)]));
  await writePersonaJson(personaConfigFile, {base, owner, groups}, {exclusive: true});
}

function ignoreExisting(error: unknown): void {
  if (!hasCode(error, 'EEXIST')) throw error;
}

async function initializePersonaConfig(): Promise<void> {
  const legacy = await readOptional(legacyFile);
  if (legacy) {
    await exportLegacyProfile(legacy).catch(ignoreExisting);
    return;
  }
  await writePersonaFile(path.join(dataDirectory, starterBase),
    '你叫阿玛迪斯。请用简短、自然的中文交流。\n', {exclusive: true}).catch(ignoreExisting);
  const config = JSON.stringify({base: starterBase, groups: {}}, null, 2) + '\n';
  await writePersonaFile(personaConfigFile, config, {exclusive: true}).catch(ignoreExisting);
}

export async function hasPersonaConfigError(): Promise<boolean> {
  return readPersonaFiles().then(() => false, () => true);
}

export async function createPersonaReader() {
  let cached = await readOptional(cacheFile).then(raw => raw && profileSchema.parse(raw)).catch((error: unknown) => {
    logFailure('warn', 'persona_cache_read_failed', 'read_persona_cache', error, 'invalid_config');
    return undefined;
  });
  let persisted = cached && JSON.stringify(cached);
  let invalid = false;
  let cacheWriteFailed = false;

  async function read() {
    try {
      const profile = await readPersonaFiles();
      invalid = false;
      const current = profile ?? emptyProfile;
      if (profile || cached) {
        cached = current;
        const serialized = JSON.stringify(current);
        if (serialized !== persisted) {
          try {
            await writePersonaJson(cacheFile, current);
            persisted = serialized;
            cacheWriteFailed = false;
          } catch (error) {
            if (!cacheWriteFailed) logFailure('warn', 'persona_cache_write_failed', 'write_persona_cache', error);
            cacheWriteFailed = true;
          }
        }
      }
      return current;
    } catch (error) {
      if (!invalid) logFailure('warn', 'persona_config_invalid', 'read_persona_config', error, 'invalid_config');
      invalid = true;
      return cached ?? emptyProfile;
    }
  }

  if (!cached) {
    try {
      if (!await readOptional(personaConfigFile)) await initializePersonaConfig();
    } catch (error) {
      logFailure('warn', 'persona_initialization_failed', 'initialize_persona_config', error, 'invalid_config');
    }
  }
  await read();
  return read;
}
