export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function hasCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}
