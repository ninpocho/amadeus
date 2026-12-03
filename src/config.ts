import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { isRecord } from './record.js';
import path from 'node:path';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const stateDir = path.join(root, 'state');
export const groupPreset = 'amadeus-qq-text';

export async function readObject(file: string): Promise<Record<string, unknown>> {
  const data: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!isRecord(data)) throw new Error('配置或会话文件格式无效');
  return data;
}

function ids(list: unknown): Set<string> {
  if (list === undefined) return new Set();
  if (!Array.isArray(list) || list.some(id => !validId(id))) throw new Error('名单必须是有效 QQ 号码数组');
  return new Set(list.map(String));
}

export function validId(id: unknown): boolean {
  return (typeof id === 'string' || typeof id === 'number') && /^[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id));
}

const id = z.union([z.string(), z.number()]);
const list = z.array(id).optional();
const configSchema = z.object({
  ownerQQ: id.nullish(), agentPort: z.number().optional(), consolePort: z.number().optional(),
  queueLimit: z.number().int().positive().default(20),
  ownerPrivateSandbox: z.string().optional(), ownerPrivatePreset: z.string().optional(),
  allowAllWhenEmpty: z.boolean().optional(), sessionCwd: z.string().optional(),
  allow: z.object({groups: list, group: list}).optional(),
  deny: z.object({groups: list, group: list, private: list, users: list}).optional(),
  dsh: z.object({baseUrl: z.string().optional(), authToken: z.string().optional()}).optional(),
  snowluma: z.object({wsUrl: z.string().optional(), httpUrl: z.string().optional(),
    accessToken: z.string().optional(), wsToken: z.string().optional(), botQQ: id.nullish(),
    installDir: z.string().optional(), webUiUrl: z.string().optional(), webUiPassword: z.string().optional(),
  }).optional(),
});

export type Config = Awaited<ReturnType<typeof loadConfig>>;
export async function loadConfig() {
  const cfg = configSchema.parse(await readObject(path.join(root, 'config.json')));
  const port = cfg.agentPort ?? cfg.consolePort ?? 3100;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('桥接端口无效');
  if (cfg.ownerQQ != null && cfg.ownerQQ !== '' && !validId(cfg.ownerQQ)) throw new Error('ownerQQ 无效');
  const groups = ids(cfg.allow?.groups ?? cfg.allow?.group);
  const blockedGroups = ids(cfg.deny?.groups ?? cfg.deny?.group);
  const blockedUsers = ids(cfg.deny?.users);
  const blockedPrivate = ids(cfg.deny?.private);
  const owner = String(cfg.ownerQQ ?? '');
  const bot = String(cfg.snowluma?.botQQ ?? '');
  if (bot && (!validId(bot) || bot === owner)) throw new Error('snowluma.botQQ 无效或与主人账号相同');
  const sandbox = cfg.ownerPrivateSandbox || 'danger-full-access';
  if (!['read-only','workspace-write','danger-full-access'].includes(sandbox)) throw new Error('主人权限配置无效');
  return {
    owner, blockedUsers, port, sandbox, queueLimit: cfg.queueLimit,
    ownerPreset: cfg.ownerPrivatePreset || 'standard',
    ownerAllowed: validId(owner) && !blockedUsers.has(owner) && !blockedPrivate.has(owner),
    groupAllowed: (id: string) => validId(id) && !blockedGroups.has(id) &&
      (groups.has(id) || (groups.size === 0 && cfg.allowAllWhenEmpty === true)),
    cwd: path.resolve(root, cfg.sessionCwd || 'state/agents'),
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
  };
}

export function presetFor(key: string, cfg: Config): string | null {
  if (cfg.ownerAllowed && key === 'private:' + cfg.owner) return cfg.ownerPreset;
  if (key.startsWith('group:') && cfg.groupAllowed(key.slice(6))) return groupPreset;
  return null;
}
