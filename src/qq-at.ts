import { isRecord } from './record.js';

export function mentionsBot(message: unknown, self: unknown): boolean {
  if (typeof self !== 'string' && typeof self !== 'number') return false;
  const id = String(self);
  if (!/^[1-9]\d*$/.test(id)) return false;
  if (typeof message === 'string') {
    return Array.from(message.matchAll(/\[CQ:at,qq=([^,\]]+)(?:,[^\]]*)?\]/g)).some(match => match[1] === id);
  }
  return Array.isArray(message) && message.some((segment: unknown) =>
    isRecord(segment) && segment.type === 'at' && isRecord(segment.data) && String(segment.data.qq) === id);
}
