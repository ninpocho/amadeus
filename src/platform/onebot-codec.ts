import { validId } from '../config.js';
import type { MessagePart, PlatformMessage } from '../core/contracts.js';
import { conversationKey, makeConversationRef } from '../core/conversation.js';
import { isRecord } from '../record.js';

const MAX_REPLY_EXCERPT_CHARS = 80;
const URL_IN_TEXT = /https?:\/\/[^\s<>'"\]]+/giu;

export interface DecodedBody {
  parts: MessagePart[];
  text: string;
  mentioned: boolean;
  mentionedIds: string[];
  mentionAll: boolean;
  atOther: boolean;
  replyToId?: string;
}

export function unescapeCq(value: string): string {
  return value.replace(/&amp;|&#91;|&#93;|&#44;/gu, entity =>
    entity === '&amp;' ? '&' : entity === '&#91;' ? '[' : entity === '&#93;' ? ']' : ',');
}

export function parseCqParams(raw: string | undefined): Record<string, string> {
  const params: Record<string, string> = {};
  if (!raw) return params;
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    params[pair.slice(0, eq).trim()] = unescapeCq(pair.slice(eq + 1));
  }
  return params;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asIdString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function asTimestampMs(value: unknown): number | undefined {
  const numeric = asNumber(value);
  if (numeric === undefined || numeric <= 0) return undefined;
  return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
}

export function clipExcerpt(text: string, maxChars = MAX_REPLY_EXCERPT_CHARS): string | undefined {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (!normalized) return undefined;
  return normalized.length > maxChars ? normalized.slice(0, maxChars - 1).toWellFormed() + '…' : normalized;
}

export function summarizeParts(parts: readonly MessagePart[]): string | undefined {
  for (const part of parts) {
    if (part.type === 'image') return '[图片]';
    if (part.type === 'audio') return '[语音]';
    if (part.type === 'file') return `[文件: ${part.name}]`;
    if (part.type === 'link') return part.url;
  }
  return undefined;
}

function extractLinks(text: string, seen: Set<string>, parts: MessagePart[]): void {
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const cleaned = match[0].replace(/[.,;:!?)'"\]`。，；：]+$/u, '');
    if (!cleaned || seen.has(cleaned)) continue;
    if (!URL.parse(cleaned)) continue;
    seen.add(cleaned);
    parts.push({type: 'link', url: cleaned});
  }
}

function pushTextSegment(raw: string, textChunks: string[], seenLinks: Set<string>, parts: MessagePart[]): void {
  const unescaped = unescapeCq(raw);
  if (!unescaped.trim()) return;
  const trimmed = unescaped.trim();
  textChunks.push(trimmed);
  parts.push({type: 'text', text: trimmed});
  extractLinks(trimmed, seenLinks, parts);
}

export function decodeMessageBody(content: unknown, selfId: string): DecodedBody {
  const parts: MessagePart[] = [];
  const textChunks: string[] = [];
  const seenLinks = new Set<string>();
  const mentionedIds: string[] = [];
  let mentionAll = false;
  let mentioned = false;
  let replyToId: string | undefined;

  const recordMention = (rawTarget: unknown) => {
    const qq = asIdString(rawTarget);
    if (!qq) return;
    if (qq.toLowerCase() === 'all') {
      mentionAll = true;
      return;
    }
    if (!validId(qq)) return;
    if (!mentionedIds.includes(qq)) mentionedIds.push(qq);
    if (qq === selfId) mentioned = true;
  };

  if (typeof content === 'string') {
    const cqPattern = /\[CQ:([a-zA-Z0-9_-]+)(?:,([^\]]*))?\]/gu;
    let cursor = 0;
    for (const match of content.matchAll(cqPattern)) {
      if (match.index > cursor) {
        pushTextSegment(content.slice(cursor, match.index), textChunks, seenLinks, parts);
      }
      cursor = match.index + match[0].length;
      const type = match[1];
      const params = parseCqParams(match[2]);
      if (type === 'at') recordMention(params.qq);
      else if (type === 'reply') replyToId ??= asIdString(params.id);
      else if (type === 'image') {
        parts.push({type: 'image', source: {file: params.file, url: params.url}, name: params.file});
      } else if (type === 'record') {
        parts.push({type: 'audio', source: {file: params.file, url: params.url}});
      } else if (type === 'file') {
        parts.push({
          type: 'file',
          source: {file: params.file, url: params.url, fileId: params.file_id},
          name: params.name || params.file || 'file',
          size: asNumber(params.size),
        });
      }
    }
    if (cursor < content.length) {
      pushTextSegment(content.slice(cursor), textChunks, seenLinks, parts);
    }
  } else if (Array.isArray(content)) {
    for (const part of content as unknown[]) {
      if (!isRecord(part) || !isRecord(part.data)) continue;
      if (part.type === 'text' && typeof part.data.text === 'string') {
        pushTextSegment(part.data.text, textChunks, seenLinks, parts);
      } else if (part.type === 'at') {
        recordMention(part.data.qq);
      } else if (part.type === 'reply') {
        replyToId ??= asIdString(part.data.id);
      } else if (part.type === 'image') {
        const file = asString(part.data.file);
        const url = asString(part.data.url);
        parts.push({type: 'image', source: {file, url}, name: file});
      } else if (part.type === 'record') {
        const file = asString(part.data.file);
        const url = asString(part.data.url);
        parts.push({type: 'audio', source: {file, url}});
      } else if (part.type === 'file') {
        const file = asString(part.data.file);
        const url = asString(part.data.url);
        const fileId = asString(part.data.file_id);
        const name = asString(part.data.name) || file || 'file';
        parts.push({type: 'file', source: {file, url, fileId}, name, size: asNumber(part.data.size)});
      }
    }
  }
  return {
    parts,
    text: textChunks.join(' ').trim(),
    mentioned,
    mentionedIds,
    mentionAll,
    atOther: mentionedIds.some(id => id !== selfId),
    replyToId,
  };
}

export function decodeMessage(event: unknown): PlatformMessage | undefined {
  if (!isRecord(event) || event.post_type !== 'message') return;
  const kind = event.message_type;
  if (kind !== 'group' && kind !== 'private') return;
  const target = kind === 'group' ? event.group_id : event.user_id;
  if (![target, event.user_id, event.self_id].every(validId)) return;
  const selfId = String(event.self_id);
  const senderId = String(event.user_id);
  const senderName = isRecord(event.sender)
    ? asString(event.sender.card)?.trim() || asString(event.sender.nickname)?.trim() || undefined
    : undefined;
  const messageId = asIdString(event.message_id);
  const timestamp = asTimestampMs(event.time);
  const conversation = makeConversationRef(kind, String(target));
  const conversationId = conversationKey(conversation);
  const decoded = decodeMessageBody(event.message, selfId);
  return {
    conversation,
    conversationId,
    senderId,
    ...(senderName ? {senderName} : {}),
    selfId,
    ...(messageId ? {messageId} : {}),
    ...(timestamp !== undefined ? {timestamp} : {}),
    mentioned: decoded.mentioned,
    ...(decoded.mentionedIds.length ? {mentionedIds: decoded.mentionedIds} : {}),
    ...(decoded.mentionAll ? {mentionAll: true} : {}),
    ...(decoded.atOther ? {atOther: true} : {}),
    ...(decoded.replyToId ? {replyTo: {messageId: decoded.replyToId}} : {}),
    parts: decoded.parts,
    text: decoded.text,
  };
}
