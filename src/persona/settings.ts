import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readObject, resolveAppPaths, type AppPaths } from '../config.js';
import { logFailure } from '../log.js';
import { hasCode, validId } from '../record.js';
import { emptyProfile, GROUP_MASK, profileSchema } from './profile.js';
import { writePersonaFile, writePersonaJson } from './storage.js';

export const MAX_PERSONA_FILE_BYTES = 64 * 1024;

const filePath = z.string().trim().min(1).refine(
  value => !value.includes('\0') && !value.includes('://') && !path.isAbsolute(value) && !/^[a-zA-Z]:/u.test(value),
);
const filesSchema = z.object({
  base: filePath.optional(),
  owner: filePath.optional(),
  groups: z.record(z.string().refine(validId), filePath).optional(),
}).strict();
const starterBase = 'persona/amadeus.md';

function isPathInside(rootDir: string, candidatePath: string): boolean {
  const relative = path.relative(rootDir, candidatePath);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function readOptional(file: string) {
  return readObject(file).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
}

async function readBoundedUtf8File(file: string, maxBytes: number): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('人设路径必须是普通文件');
    if (info.size > maxBytes) throw new Error('人设文件体积超过限制');
    const bytes = await handle.readFile();
    if (bytes.byteLength > maxBytes) throw new Error('人设文件体积超过限制');
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes).trim();
  } finally {
    await handle.close();
  }
}

async function readPersonaFiles(personaConfigFile: string) {
  const dataDirectory = path.resolve(path.dirname(personaConfigFile));
  const raw = await readOptional(personaConfigFile);
  if (!raw) return undefined;
  const files = filesSchema.parse(raw);
  const realDataDirectory = await realpath(dataDirectory);
  const documents = new Map<string, Promise<string>>();
  function readDocument(file: string) {
    const resolved = path.resolve(dataDirectory, file);
    if (!isPathInside(dataDirectory, resolved)) {
      return Promise.reject(new Error('人设文件路径超出数据目录范围'));
    }
    const existing = documents.get(resolved);
    if (existing) return existing;
    const text = (async () => {
      const realTarget = await realpath(resolved);
      if (!isPathInside(realDataDirectory, realTarget)) {
        throw new Error('人设文件路径超出数据目录范围');
      }
      return readBoundedUtf8File(realTarget, MAX_PERSONA_FILE_BYTES);
    })();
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

export async function generatePersonaTemplates(paths: Pick<AppPaths, 'personaConfigFile'> = resolveAppPaths()): Promise<string[]> {
  const dataDirectory = path.dirname(paths.personaConfigFile);
  const config = JSON.stringify({base: starterBase, groups: {}}, null, 2) + '\n';
  const templates = [
    [starterBase, '你叫阿玛迪斯。请用简短、自然的中文交流。\n'],
    ['persona/private.md', '你正在与主人私聊。语气自然，有疑问就先确认。\n'],
    ['persona/group.md', GROUP_MASK + '\n'],
    [path.basename(paths.personaConfigFile), config],
  ] as const;
  const created: string[] = [];
  for (const [file, text] of templates) {
    try {
      await writePersonaFile(path.join(dataDirectory, file), text, {exclusive: true});
      created.push(file);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
  }
  return created;
}

export async function hasPersonaConfigError(paths: Pick<AppPaths, 'personaConfigFile'> = resolveAppPaths()): Promise<boolean> {
  return readPersonaFiles(paths.personaConfigFile).then(() => false, () => true);
}

export async function createPersonaReader(paths: Pick<AppPaths, 'personaConfigFile' | 'stateDir'> = resolveAppPaths()) {
  const cacheFile = path.join(paths.stateDir, 'persona', 'last-good.json');
  let cached = await readOptional(cacheFile).then(raw => raw && profileSchema.parse(raw)).catch((error: unknown) => {
    logFailure('warn', 'persona_cache_read_failed', 'read_persona_cache', error, 'invalid_config');
    return undefined;
  });
  let persisted = cached && JSON.stringify(cached);
  let invalid = false;
  let cacheWriteFailed = false;

  async function read() {
    try {
      const profile = await readPersonaFiles(paths.personaConfigFile);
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
      if (!await readOptional(paths.personaConfigFile)) await generatePersonaTemplates(paths);
    } catch (error) {
      logFailure('warn', 'persona_initialization_failed', 'initialize_persona_config', error, 'invalid_config');
    }
  }
  await read();
  return read;
}
