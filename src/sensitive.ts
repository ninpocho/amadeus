const LOCAL_PATHS = [
  /(?<![A-Z0-9])[A-Z]:[\\/][^\s"'<>|]+/iu,
  /\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+/u,
  /(?<![A-Z0-9/])\/(?:Users|home|root|etc|var)\/[^\s"'<>|]*/iu,
];

const CREDENTIAL_NAME = /(?:(?<![A-Z0-9_])(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|credential|authorization|bearer)(?![A-Z0-9_])|密码|密钥|口令)/u;
const CREDENTIAL_VALUE = /(?:["']?\s*(?:[:=：]|是|为)\s*["']?[^\s，。；、"']{3,}|\s+[A-Z0-9_./-]{3,})/u;
const CREDENTIAL_FIELD = new RegExp(CREDENTIAL_NAME.source + CREDENTIAL_VALUE.source, 'iu');

const TOKEN_FORMATS = [
  /(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{20,}/u,
  /sk-[A-Za-z0-9_-]{20,}/u,
  /AKIA[A-Z0-9]{16}/u,
  /Bearer\s+[A-Za-z0-9._~+/-]{20,}/iu,
  /ama_[0-9a-f]{48}/iu,
];

export function containsSensitiveText(text: string, knownSecrets: readonly string[]): boolean {
  return knownSecrets.some(secret => secret.length > 0 && text.includes(secret))
    || LOCAL_PATHS.some(pattern => pattern.test(text))
    || CREDENTIAL_FIELD.test(text)
    || TOKEN_FORMATS.some(pattern => pattern.test(text));
}
