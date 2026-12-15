import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomicFile } from './atomic-file.js';
import { isRecord, validId } from './record.js';
import { failureReason, OperationError } from './failure.js';
import { parseConversationKey, type ConversationRef } from './core/conversation.js';

export interface AppPaths {
  dshHome: string;
  installedDataDir: string;
  dataDir: string;
  stateDir: string;
  configFile: string;
  personaConfigFile: string;
}

export const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
export const groupPreset = 'amadeus-qq-text';

export function resolveAppPaths(
  envDshHome = process.env.DSH_HOME,
  pkgRoot = packageRoot,
  envAmadeusHome = process.env.AMADEUS_HOME,
): AppPaths {
  const dshHome = path.resolve(envDshHome || path.join(os.homedir(), '.dsh'));
  const explicitAmadeusHome = envAmadeusHome?.trim();
  const installedDataDir = explicitAmadeusHome
    ? path.resolve(explicitAmadeusHome)
    : path.join(dshHome, 'amadeus');
  const dataDir = !explicitAmadeusHome &&
    !existsSync(path.join(installedDataDir, 'config.json')) &&
    existsSync(path.join(pkgRoot, 'config.json')) ? pkgRoot : installedDataDir;
  return {
    dshHome,
    installedDataDir,
    dataDir,
    stateDir: path.join(dataDir, 'state'),
    personaConfigFile: path.join(dataDir, 'persona.json'),
    configFile: path.join(dataDir, 'config.json'),
  };
}

export function collectSensitivePaths(paths: Pick<AppPaths, 'dshHome' | 'dataDir'>, cwd?: string): string[] {
  return [...new Set([os.homedir(), paths.dshHome, paths.dataDir, packageRoot, ...(cwd ? [cwd] : [])])];
}

export async function readObject(file: string): Promise<Record<string, unknown>> {
  const data: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!isRecord(data)) throw new Error('配置或会话文件格式无效');
  return data;
}

function ids(list: unknown): Set<string> {
  if (list === undefined) return new Set();
  if (!Array.isArray(list) || list.some(id => !validId(id))) throw new OperationError('validate_access_lists', 'invalid_config');
  return new Set(list.map(String));
}

export { validId } from './record.js';

const id = z.union([z.string(), z.number()]);
const list = z.array(id).optional();
const mediaSchema = z.object({
  imageMode: z.enum(['multimodal', 'fallback', 'off']).default('multimodal'),
  maxImageBytes: z.number().int().positive().max(20 * 1024 * 1024).default(5 * 1024 * 1024),
  linkAllowlist: z.array(z.string().trim().min(1)).optional(),
}).optional();
const managedEmbeddingSchema = z.object({
  enabled: z.boolean().default(false),
  executablePath: z.string().trim().default(''),
  modelPath: z.string().trim().default(''),
  port: z.number().int().min(1).max(65535).default(8081),
  ctxSize: z.number().int().min(512).max(32768).default(2048),
  gpuLayers: z.number().int().min(0).max(200).default(99),
  threads: z.number().int().min(1).max(64).default(8),
  pooling: z.enum(['last', 'mean', 'cls', 'none']).default('last'),
  idleTimeoutMs: z.number().int().min(0).max(3_600_000).default(0),
  startupTimeoutMs: z.number().int().min(5_000).max(300_000).default(60_000),
}).optional();
const embeddingSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().trim().min(1).default('http://127.0.0.1:11434/v1'),
  apiKey: z.string().default(''),
  model: z.string().trim().min(1).default('bge-small-zh-v1.5'),
  timeoutMs: z.number().int().positive().max(30_000).default(3_000),
  managedProcess: managedEmbeddingSchema,
}).optional();
const memorySchema = z.object({
  enabled: z.boolean().default(true),
  vectorDim: z.number().int().min(64).max(4096).default(512),
  maxMemoriesPerGroup: z.number().int().min(50).max(5_000).default(1_000),
  topK: z.number().int().min(1).max(10).default(3),
  minScore: z.number().min(0.1).max(0.95).default(0.35),
  memberLazyMinMessages: z.number().int().min(1).max(100).default(5),
  maxRosterMembers: z.number().int().min(1).max(10).default(4),
}).optional();
const managedLlamaSchema = z.object({
  enabled: z.boolean().default(false),
  executablePath: z.string().trim().default(''),
  modelPath: z.string().trim().default(''),
  mmprojPath: z.string().trim().default(''),
  port: z.number().int().min(1).max(65535).default(8080),
  ctxSize: z.number().int().min(1024).max(32768).default(4096),
  gpuLayers: z.number().int().min(0).max(200).default(99),
  threads: z.number().int().min(1).max(64).default(8),
  idleTimeoutMs: z.number().int().min(10_000).max(3_600_000).default(240_000),
  startupTimeoutMs: z.number().int().min(5_000).max(300_000).default(90_000),
}).optional();
const coldPathSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().trim().min(1).default('http://127.0.0.1:8080/v1'),
  apiKey: z.string().default(''),
  model: z.string().trim().min(1).default('qwen3-vl-8b'),
  timeoutMs: z.number().int().positive().max(120_000).default(30_000),
  minBatchMessages: z.number().int().min(4).max(100).default(16),
  maxBatchMessages: z.number().int().min(8).max(200).default(40),
  flushIntervalMs: z.number().int().min(60_000).max(86_400_000).default(900_000),
  managedProcess: managedLlamaSchema,
}).optional();
const chattingModeSchema = z.enum(['mentionOnly', 'restrained', 'natural', 'lively']);
export type ChattingMode = z.infer<typeof chattingModeSchema>;
const quietHoursSchema = z.object({
  start: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/).default('23:30'),
  end: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/).default('08:30'),
});
const proactiveSchema = z.object({
  enabled: z.boolean().default(false),
  allowMicroThought: z.boolean().default(false),
  minIdleMs: z.number().int().min(10_000).max(86_400_000).default(2 * 3_600_000),
  maxIdleMs: z.number().int().min(30_000).max(172_800_000).default(6 * 3_600_000),
  activeWithinMs: z.number().int().min(60_000).max(604_800_000).default(48 * 3_600_000),
  minRecentMessages: z.number().int().min(1).max(200).default(8),
  dailyMaxPerGroup: z.number().int().min(1).max(10).default(1),
  minGapMs: z.number().int().min(10_000).max(604_800_000).default(12 * 3_600_000),
  silenceObserveMs: z.number().int().min(10_000).max(3_600_000).default(15 * 60_000),
  silenceBackoffMs: z.number().int().min(60_000).max(604_800_000).default(48 * 3_600_000),
  sweepIntervalMs: z.number().int().min(10_000).max(3_600_000).default(600_000),
  ttlMs: z.number().int().min(5_000).max(300_000).default(60_000),
}).optional();
const chattingSchema = z.object({
  passiveListen: z.boolean().default(true),
  mode: chattingModeSchema.default('mentionOnly'),
  markOwnerInGroup: z.boolean().default(false),
  aliases: z.array(z.string().trim().min(1)).max(32).default([]),
  interestPrototypes: z.array(z.string().trim().min(1)).max(64).default([]),
  questionPrototypes: z.array(z.string().trim().min(1)).max(64).optional(),
  quietHours: quietHoursSchema.optional(),
  proactive: proactiveSchema,
  groupModes: z.record(z.string().refine(validId), chattingModeSchema).default({}),
  directWindowMs: z.number().int().min(0).max(30_000).default(2_000),
  softWindowMs: z.number().int().min(0).max(60_000).default(5_000),
  groupTtlMs: z.number().int().min(5_000).max(600_000).default(180_000),
  softTtlMs: z.number().int().min(5_000).max(300_000).default(55_000),
  largeGroupMessageThreshold: z.number().int().positive().default(60),
  weights: z.record(z.string(), z.number().finite()).optional(),
  bias: z.number().finite().optional(),
  thresholdBias: z.number().finite().optional(),
}).optional();
const configSchema = z.object({
  ownerQQ: id.nullish(), agentPort: z.number().optional(),
  queueLimit: z.number().int().positive().default(20),
  ownerPrivateSandbox: z.string().optional(), ownerPrivatePreset: z.string().optional(),
  allowAllWhenEmpty: z.boolean().optional(), sessionCwd: z.string().optional(),
  allow: z.object({groups: list}).optional(),
  deny: z.object({groups: list, private: list, users: list}).optional(),
  dsh: z.object({baseUrl: z.string().optional(), authToken: z.string().optional()}).optional(),
  snowluma: z.object({wsUrl: z.string().optional(), httpUrl: z.string().optional(),
    accessToken: z.string().optional(), wsToken: z.string().optional(), botQQ: id.nullish(),
    installDir: z.string().optional(), webUiUrl: z.string().optional(), webUiPassword: z.string().optional(),
  }).optional(),
  media: mediaSchema,
  embedding: embeddingSchema,
  memory: memorySchema,
  coldPath: coldPathSchema,
  chatting: chattingSchema,
});

export function validateRawConfig(data: unknown): z.infer<typeof configSchema> {
  const parsed = configSchema.safeParse(data);
  if (!parsed.success) throw new OperationError('validate_config', 'invalid_config', {cause: parsed.error});
  const cfg = parsed.data;
  const port = cfg.agentPort ?? 3100;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OperationError('validate_bridge_port', 'invalid_config');
  if (cfg.ownerQQ != null && cfg.ownerQQ !== '' && !validId(cfg.ownerQQ)) throw new OperationError('validate_owner', 'invalid_config');
  ids(cfg.allow?.groups);
  ids(cfg.deny?.groups);
  ids(cfg.deny?.users);
  ids(cfg.deny?.private);
  const owner = String(cfg.ownerQQ ?? '');
  const bot = String(cfg.snowluma?.botQQ ?? '');
  if (bot && (!validId(bot) || bot === owner)) throw new OperationError('validate_snowluma_account', 'invalid_config');
  const sandbox = cfg.ownerPrivateSandbox || 'danger-full-access';
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) {
    throw new OperationError('validate_owner_permissions', 'invalid_config');
  }
  const embeddingUrl = cfg.embedding?.baseUrl ?? 'http://127.0.0.1:11434/v1';
  if (cfg.embedding?.enabled) {
    const parsedUrl = URL.parse(embeddingUrl);
    if (!parsedUrl || !['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new OperationError('validate_embedding_url', 'invalid_config');
    }
    if (cfg.embedding.managedProcess?.enabled) {
      if (!cfg.embedding.managedProcess.executablePath || !cfg.embedding.managedProcess.modelPath) {
        throw new OperationError('validate_managed_embedding_paths', 'invalid_config');
      }
    }
  }
  const coldPathUrl = cfg.coldPath?.baseUrl ?? 'http://127.0.0.1:8080/v1';
  if (cfg.coldPath?.enabled) {
    const parsedColdUrl = URL.parse(coldPathUrl);
    if (!parsedColdUrl || !['http:', 'https:'].includes(parsedColdUrl.protocol)) {
      throw new OperationError('validate_cold_path_url', 'invalid_config');
    }
    if (cfg.coldPath.managedProcess?.enabled) {
      if (!cfg.coldPath.managedProcess.executablePath || !cfg.coldPath.managedProcess.modelPath) {
        throw new OperationError('validate_managed_cold_path_paths', 'invalid_config');
      }
    }
  }
  return cfg;
}

export type Config = Awaited<ReturnType<typeof loadConfig>>;
export async function loadConfig(paths: Pick<AppPaths, 'configFile' | 'dataDir'> = resolveAppPaths()) {
  const data = await readObject(paths.configFile).catch((cause: unknown) => {
    throw new OperationError('load_config', failureReason(cause, 'invalid_config'), {cause});
  });
  const cfg = validateRawConfig(data);
  const port = cfg.agentPort ?? 3100;
  const groups = ids(cfg.allow?.groups);
  const blockedGroups = ids(cfg.deny?.groups);
  const blockedUsers = ids(cfg.deny?.users);
  const blockedPrivate = ids(cfg.deny?.private);
  const owner = String(cfg.ownerQQ ?? '');
  const bot = String(cfg.snowluma?.botQQ ?? '');
  const sandbox = cfg.ownerPrivateSandbox || 'danger-full-access';
  const embeddingUrl = cfg.embedding?.baseUrl ?? 'http://127.0.0.1:11434/v1';
  const coldPathUrl = cfg.coldPath?.baseUrl ?? 'http://127.0.0.1:8080/v1';
  return {
    owner, blockedUsers, port, sandbox, queueLimit: cfg.queueLimit,
    ownerPreset: cfg.ownerPrivatePreset || 'standard',
    ownerAllowed: validId(owner) && !blockedUsers.has(owner) && !blockedPrivate.has(owner),
    groupAllowed: (id: string) => validId(id) && !blockedGroups.has(id) &&
      (groups.has(id) || (groups.size === 0 && cfg.allowAllWhenEmpty === true)),
    cwd: path.resolve(paths.dataDir, cfg.sessionCwd || 'state/agents'),
    dsh: cfg.dsh ?? {},
    snow: {
      bot,
      wsUrl: cfg.snowluma?.wsUrl || 'ws://127.0.0.1:3001',
      httpUrl: cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000',
      accessToken: cfg.snowluma?.accessToken || '',
      wsToken: cfg.snowluma?.wsToken ?? cfg.snowluma?.accessToken ?? '',
    },
    snowStartup: {
      installDir: cfg.snowluma?.installDir ?? '',
      webUiUrl: cfg.snowluma?.webUiUrl || 'http://127.0.0.1:5099',
      webUiPassword: cfg.snowluma?.webUiPassword ?? '',
    },
    media: {
      imageMode: cfg.media?.imageMode ?? 'multimodal',
      maxImageBytes: cfg.media?.maxImageBytes ?? 5 * 1024 * 1024,
      linkAllowlist: cfg.media?.linkAllowlist ?? [],
    },
    embedding: {
      enabled: cfg.embedding?.enabled ?? false,
      baseUrl: embeddingUrl,
      apiKey: cfg.embedding?.apiKey ?? '',
      model: cfg.embedding?.model ?? 'bge-small-zh-v1.5',
      timeoutMs: cfg.embedding?.timeoutMs ?? 3_000,
      managedProcess: {
        enabled: cfg.embedding?.managedProcess?.enabled ?? false,
        executablePath: cfg.embedding?.managedProcess?.executablePath ?? '',
        modelPath: cfg.embedding?.managedProcess?.modelPath ?? '',
        port: cfg.embedding?.managedProcess?.port ?? 8081,
        ctxSize: cfg.embedding?.managedProcess?.ctxSize ?? 2048,
        gpuLayers: cfg.embedding?.managedProcess?.gpuLayers ?? 99,
        threads: cfg.embedding?.managedProcess?.threads ?? 8,
        pooling: cfg.embedding?.managedProcess?.pooling ?? 'last',
        idleTimeoutMs: cfg.embedding?.managedProcess?.idleTimeoutMs ?? 0,
        startupTimeoutMs: cfg.embedding?.managedProcess?.startupTimeoutMs ?? 60_000,
      },
    },
    memory: {
      enabled: cfg.memory?.enabled ?? true,
      vectorDim: cfg.memory?.vectorDim ?? 512,
      maxMemoriesPerGroup: cfg.memory?.maxMemoriesPerGroup ?? 1_000,
      topK: cfg.memory?.topK ?? 3,
      minScore: cfg.memory?.minScore ?? 0.35,
      memberLazyMinMessages: cfg.memory?.memberLazyMinMessages ?? 5,
      maxRosterMembers: cfg.memory?.maxRosterMembers ?? 4,
    },
    coldPath: {
      enabled: cfg.coldPath?.enabled ?? false,
      baseUrl: coldPathUrl,
      apiKey: cfg.coldPath?.apiKey ?? '',
      model: cfg.coldPath?.model ?? 'qwen3-vl-8b',
      timeoutMs: cfg.coldPath?.timeoutMs ?? 30_000,
      minBatchMessages: cfg.coldPath?.minBatchMessages ?? 16,
      maxBatchMessages: cfg.coldPath?.maxBatchMessages ?? 40,
      flushIntervalMs: cfg.coldPath?.flushIntervalMs ?? 900_000,
      managedProcess: {
        enabled: cfg.coldPath?.managedProcess?.enabled ?? false,
        executablePath: cfg.coldPath?.managedProcess?.executablePath ?? '',
        modelPath: cfg.coldPath?.managedProcess?.modelPath ?? '',
        mmprojPath: cfg.coldPath?.managedProcess?.mmprojPath ?? '',
        port: cfg.coldPath?.managedProcess?.port ?? 8080,
        ctxSize: cfg.coldPath?.managedProcess?.ctxSize ?? 4096,
        gpuLayers: cfg.coldPath?.managedProcess?.gpuLayers ?? 99,
        threads: cfg.coldPath?.managedProcess?.threads ?? 8,
        idleTimeoutMs: cfg.coldPath?.managedProcess?.idleTimeoutMs ?? 240_000,
        startupTimeoutMs: cfg.coldPath?.managedProcess?.startupTimeoutMs ?? 90_000,
      },
    },
    chatting: {
      passiveListen: cfg.chatting?.passiveListen ?? true,
      mode: cfg.chatting?.mode ?? 'mentionOnly',
      markOwnerInGroup: cfg.chatting?.markOwnerInGroup ?? false,
      aliases: cfg.chatting?.aliases ?? [],
      interestPrototypes: cfg.chatting?.interestPrototypes ?? [],
      questionPrototypes: cfg.chatting?.questionPrototypes,
      quietHours: cfg.chatting?.quietHours,
      proactive: {
        enabled: cfg.chatting?.proactive?.enabled ?? false,
        allowMicroThought: cfg.chatting?.proactive?.allowMicroThought ?? false,
        minIdleMs: cfg.chatting?.proactive?.minIdleMs ?? 2 * 3_600_000,
        maxIdleMs: cfg.chatting?.proactive?.maxIdleMs ?? 6 * 3_600_000,
        activeWithinMs: cfg.chatting?.proactive?.activeWithinMs ?? 48 * 3_600_000,
        minRecentMessages: cfg.chatting?.proactive?.minRecentMessages ?? 8,
        dailyMaxPerGroup: cfg.chatting?.proactive?.dailyMaxPerGroup ?? 1,
        minGapMs: cfg.chatting?.proactive?.minGapMs ?? 12 * 3_600_000,
        silenceObserveMs: cfg.chatting?.proactive?.silenceObserveMs ?? 15 * 60_000,
        silenceBackoffMs: cfg.chatting?.proactive?.silenceBackoffMs ?? 48 * 3_600_000,
        sweepIntervalMs: cfg.chatting?.proactive?.sweepIntervalMs ?? 600_000,
        ttlMs: cfg.chatting?.proactive?.ttlMs ?? 60_000,
      },
      groupModes: cfg.chatting?.groupModes ?? {},
      directWindowMs: cfg.chatting?.directWindowMs ?? 2_000,
      softWindowMs: cfg.chatting?.softWindowMs ?? 5_000,
      groupTtlMs: cfg.chatting?.groupTtlMs ?? 180_000,
      softTtlMs: cfg.chatting?.softTtlMs ?? 55_000,
      largeGroupMessageThreshold: cfg.chatting?.largeGroupMessageThreshold ?? 60,
      weights: cfg.chatting?.weights,
      bias: cfg.chatting?.bias,
      thresholdBias: cfg.chatting?.thresholdBias,
    },
  };
}

export async function removeLegacyWebUiPassword(paths = resolveAppPaths()): Promise<void> {
  const config = await readObject(paths.configFile);
  if (!isRecord(config.snowluma) || !Object.hasOwn(config.snowluma, 'webUiPassword')) return;
  delete config.snowluma.webUiPassword;
  await writeAtomicFile(paths.configFile, JSON.stringify(config, null, 2) + '\n');
}

export function presetFor(target: string | ConversationRef, cfg: Config): string | null {
  const ref = typeof target === 'string' ? parseConversationKey(target) : target;
  if (!ref) return null;
  if (ref.kind === 'private' && cfg.ownerAllowed && ref.peerId === cfg.owner) return cfg.ownerPreset;
  if (ref.kind === 'group' && cfg.groupAllowed(ref.peerId)) return groupPreset;
  return null;
}
