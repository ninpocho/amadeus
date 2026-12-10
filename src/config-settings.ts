import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { writeAtomicFile } from './atomic-file.js';
import { loadConfig, resolveAppPaths, validateRawConfig, type AppPaths, type ChattingMode } from './config.js';
import { hasCode, isRecord, validId } from './record.js';
import { OperationError } from './failure.js';

const timeHHMM = z.string().trim().regex(/^([01]?\d|2[0-3]):[0-5]\d$/u);
const chattingModeSchema = z.enum(['mentionOnly', 'restrained', 'natural', 'lively']);
const imageModeSchema = z.enum(['multimodal', 'fallback', 'off']);

function isValidHttpUrl(raw: string): boolean {
  const parsed = URL.parse(raw.trim());
  return Boolean(parsed && ['http:', 'https:'].includes(parsed.protocol));
}

export const chattingSettingsPatchSchema = z.object({
  chatting: z.object({
    mode: chattingModeSchema,
    passiveListen: z.boolean(),
    aliases: z.array(z.string().trim().min(1).max(40)).max(32),
    interestPrototypes: z.array(z.string().trim().min(1).max(160)).max(64),
    quietHours: z.object({
      enabled: z.boolean(),
      start: timeHHMM,
      end: timeHHMM,
    }),
    proactive: z.object({
      enabled: z.boolean(),
      allowMicroThought: z.boolean(),
    }),
    groupModes: z.record(z.string().refine(validId), chattingModeSchema),
  }),
  media: z.object({
    imageMode: imageModeSchema,
  }),
  embedding: z.object({
    enabled: z.boolean(),
    baseUrl: z.string().trim().min(1).refine(isValidHttpUrl),
    model: z.string().trim().min(1).max(120),
  }),
  coldPath: z.object({
    enabled: z.boolean(),
    baseUrl: z.string().trim().min(1).refine(isValidHttpUrl),
    model: z.string().trim().min(1).max(120),
  }),
});

export type ChattingSettingsPatch = z.infer<typeof chattingSettingsPatchSchema>;

export interface ChattingUiSettings extends ChattingSettingsPatch {
  configExists: boolean;
  allowGroups: string[];
  embeddingManaged: boolean;
  coldPathManaged: boolean;
}

async function readRawConfigObject(file: string): Promise<{exists: boolean; raw: Record<string, unknown>}> {
  try {
    const text = await readFile(file, 'utf8');
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/u, ''));
    if (!isRecord(parsed)) throw new OperationError('validate_config', 'invalid_config');
    return {exists: true, raw: parsed};
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return {exists: false, raw: {}};
    if (error instanceof SyntaxError) throw new OperationError('validate_config', 'invalid_config', {cause: error});
    throw error;
  }
}

export function extractAllowGroups(raw: Record<string, unknown>): string[] {
  if (!isRecord(raw.allow) || !Array.isArray(raw.allow.groups)) return [];
  const unique = new Set<string>();
  for (const item of raw.allow.groups) {
    if (typeof item === 'string' || typeof item === 'number') {
      const clean = String(item).trim();
      if (validId(clean)) unique.add(clean);
    }
  }
  return [...unique];
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Read user-facing chatting, proactive, and local-model settings without exposing
 * credentials, tokens, or low-level tuning weights/thresholds.
 */
export async function readChattingSettings(
  paths: Pick<AppPaths, 'configFile' | 'dataDir'> = resolveAppPaths(),
): Promise<ChattingUiSettings> {
  const {exists, raw} = await readRawConfigObject(paths.configFile);
  if (!exists) {
    return {
      configExists: false,
      allowGroups: [],
      embeddingManaged: false,
      coldPathManaged: false,
      chatting: {
        mode: 'mentionOnly',
        passiveListen: true,
        aliases: [],
        interestPrototypes: [],
        quietHours: {enabled: false, start: '23:30', end: '08:30'},
        proactive: {enabled: false, allowMicroThought: false},
        groupModes: {},
      },
      media: {imageMode: 'multimodal'},
      embedding: {enabled: false, baseUrl: 'http://127.0.0.1:11434/v1', model: 'bge-small-zh-v1.5'},
      coldPath: {enabled: false, baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3-vl-8b'},
    };
  }
  const cfg = await loadConfig(paths);
  return {
    configExists: true,
    allowGroups: extractAllowGroups(raw),
    embeddingManaged: cfg.embedding.managedProcess.enabled,
    coldPathManaged: cfg.coldPath.managedProcess.enabled,
    chatting: {
      mode: cfg.chatting.mode,
      passiveListen: cfg.chatting.passiveListen,
      aliases: [...cfg.chatting.aliases],
      interestPrototypes: [...cfg.chatting.interestPrototypes],
      quietHours: {
        enabled: Boolean(cfg.chatting.quietHours),
        start: cfg.chatting.quietHours?.start ?? '23:30',
        end: cfg.chatting.quietHours?.end ?? '08:30',
      },
      proactive: {
        enabled: cfg.chatting.proactive.enabled,
        allowMicroThought: cfg.chatting.proactive.allowMicroThought,
      },
      groupModes: {...cfg.chatting.groupModes} as Record<string, ChattingMode>,
    },
    media: {imageMode: cfg.media.imageMode},
    embedding: {
      enabled: cfg.embedding.enabled,
      baseUrl: cfg.embedding.baseUrl,
      model: cfg.embedding.model,
    },
    coldPath: {
      enabled: cfg.coldPath.enabled,
      baseUrl: cfg.coldPath.baseUrl,
      model: cfg.coldPath.model,
    },
  };
}

/**
 * Validate and atomically merge user-facing strategy settings into `config.json`,
 * preserving secrets, credentials, managed process paths, and unexposed tuning parameters.
 */
export async function updateChattingSettings(
  rawPatch: unknown,
  paths: Pick<AppPaths, 'configFile' | 'dataDir'> = resolveAppPaths(),
): Promise<ChattingUiSettings> {
  const patch = chattingSettingsPatchSchema.parse(rawPatch);
  const {raw} = await readRawConfigObject(paths.configFile);
  const next = structuredClone(raw);

  const chattingObj = isRecord(next.chatting) ? {...next.chatting} : {};
  chattingObj.mode = patch.chatting.mode;
  chattingObj.passiveListen = patch.chatting.passiveListen;
  chattingObj.aliases = dedupeStrings(patch.chatting.aliases);
  chattingObj.interestPrototypes = dedupeStrings(patch.chatting.interestPrototypes);
  chattingObj.groupModes = {...patch.chatting.groupModes};
  if (patch.chatting.quietHours.enabled) {
    chattingObj.quietHours = {
      start: patch.chatting.quietHours.start,
      end: patch.chatting.quietHours.end,
    };
  } else {
    delete chattingObj.quietHours;
  }
  const proactiveObj = isRecord(chattingObj.proactive) ? {...chattingObj.proactive} : {};
  proactiveObj.enabled = patch.chatting.proactive.enabled;
  proactiveObj.allowMicroThought = patch.chatting.proactive.allowMicroThought;
  chattingObj.proactive = proactiveObj;
  next.chatting = chattingObj;

  const mediaObj = isRecord(next.media) ? {...next.media} : {};
  mediaObj.imageMode = patch.media.imageMode;
  next.media = mediaObj;

  const embeddingObj = isRecord(next.embedding) ? {...next.embedding} : {};
  embeddingObj.enabled = patch.embedding.enabled;
  embeddingObj.baseUrl = patch.embedding.baseUrl.trim();
  embeddingObj.model = patch.embedding.model.trim();
  next.embedding = embeddingObj;

  const coldPathObj = isRecord(next.coldPath) ? {...next.coldPath} : {};
  coldPathObj.enabled = patch.coldPath.enabled;
  coldPathObj.baseUrl = patch.coldPath.baseUrl.trim();
  coldPathObj.model = patch.coldPath.model.trim();
  next.coldPath = coldPathObj;

  validateRawConfig(next);
  await writeAtomicFile(paths.configFile, JSON.stringify(next, null, 2) + '\n');
  return readChattingSettings(paths);
}
