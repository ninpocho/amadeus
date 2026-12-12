export type SensitiveCategory = 'known_secret' | 'reply_ticket' | 'token_pattern' | 'local_path';

export interface SensitiveCheckOptions {
  knownSecrets?: readonly string[];
  sensitivePaths?: readonly string[];
}

const REPLY_TICKET_PATTERN = /ama_[0-9a-f]{48}/iu;

const TOKEN_FORMATS = [
  /(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{20,}/u,
  /sk-[A-Za-z0-9_-]{20,}/u,
  /AKIA[A-Z0-9]{16}/u,
  /Bearer\s+[A-Za-z0-9._~+/-]{20,}/iu,
];

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function normalizeSensitivePrefix(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/[\\/]+$/u, '');
  if (!trimmed || /^[A-Za-z]:?$/u.test(trimmed) || trimmed.length < 4) return undefined;
  return trimmed;
}

function matchesSensitivePath(text: string, prefixes: readonly string[]): boolean {
  for (const raw of prefixes) {
    const prefix = normalizeSensitivePrefix(raw);
    if (!prefix) continue;
    const escaped = prefix.split(/[\\/]+/u).map(escapeRegex).join('[\\\\/]');
    const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?=$|[\\\\/\\s"'<>|,;，。；、)\\]])`, 'iu');
    if (pattern.test(text)) return true;
  }
  return false;
}

export function detectSensitiveCategory(text: string, options: SensitiveCheckOptions = {}): SensitiveCategory | undefined {
  const {knownSecrets = [], sensitivePaths = []} = options;
  if (knownSecrets.some(secret => secret.length > 0 && text.includes(secret))) return 'known_secret';
  if (REPLY_TICKET_PATTERN.test(text)) return 'reply_ticket';
  if (TOKEN_FORMATS.some(pattern => pattern.test(text))) return 'token_pattern';
  if (matchesSensitivePath(text, sensitivePaths)) return 'local_path';
  return undefined;
}

export function sensitiveRejectionMessage(category: SensitiveCategory): string {
  switch (category) {
    case 'known_secret': return '拒绝发送：消息包含运行时密钥或令牌，请移除后重试。';
    case 'reply_ticket': return '拒绝发送：消息包含本次回复凭据，凭据仅能作为工具参数使用。';
    case 'token_pattern': return '拒绝发送：消息包含疑似密钥令牌格式，请移除后重试。';
    case 'local_path': return '拒绝发送：消息包含本机环境路径，请改用泛化描述后重试。';
  }
}

export function containsSensitiveText(
  text: string,
  knownSecrets: readonly string[],
  sensitivePaths: readonly string[] = [],
): boolean {
  return detectSensitiveCategory(text, {knownSecrets, sensitivePaths}) !== undefined;
}
