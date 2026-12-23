import type { ChatMessage, ImageMessagePart, MediaSource, MessagePart, ReplyTarget } from '../core/contracts.js';

export type PassiveImagePart = ImageMessagePart;

export interface PassiveEntry {
  seq: number;
  conversationId: string;
  senderId: string;
  displayName: string;
  isSelf: boolean;
  messageId?: string;
  ownerSummary?: string;
  replySummary?: string;
  mentionSummary?: string;
  text: string;
  hasMedia: boolean;
  mediaParts?: readonly PassiveImagePart[];
  timestamp: number;
}

export interface PassiveBufferOptions {
  maxEntriesPerGroup?: number;
  retentionMs?: number;
  now?: () => number;
}

export interface ContextFormatOptions {
  maxEntries?: number;
  maxChars?: number;
  excludeMessageIds?: ReadonlySet<string>;
  excludeSeqs?: ReadonlySet<number>;
}

export interface RecentImageRecallOptions {
  replyTargets?: readonly ReplyTarget[];
  replyToMessageId?: string;
  senderId?: string;
  text?: string;
  includeSenderRecent?: boolean;
  includeGroupRecent?: boolean;
  maxImages?: number;
  senderWindowMs?: number;
  groupWindowMs?: number;
  maxSenderGapEntries?: number;
  maxGroupRecentImages?: number;
  excludeMessageIds?: ReadonlySet<string>;
  excludeSeqs?: ReadonlySet<number>;
}

export interface RecalledGroupImage {
  entrySeq: number;
  messageId?: string;
  displayName: string;
  reason: 'reply' | 'sender_recent' | 'group_recent';
  part: PassiveImagePart;
}

const DEFAULT_MAX_ENTRIES = 40;
const DEFAULT_RETENTION_MS = 20 * 60_000;
const DEFAULT_ACTIVITY_RETENTION_MS = 20 * 60_000;
const MAX_ACTIVITY_TIMESTAMPS = 2_000;
const MAX_IMAGE_REFS_PER_ENTRY = 9;
export const DEFAULT_MAX_RECALLED_IMAGES = 9;
export const DEFAULT_SENDER_IMAGE_WINDOW_MS = 90_000;
export const DEFAULT_GROUP_IMAGE_WINDOW_MS = 60_000;
export const DEFAULT_MAX_SENDER_IMAGE_GAP = 10;
export const DEFAULT_MAX_GROUP_RECENT_IMAGES = 2;

const RECENT_IMAGE_DIRECT_REF = /(?:这|那|上面|上边|刚才|刚刚|前面|楼上|发|贴|截|传|看|帮看|瞅|瞧)[^\n，。！？,!?]{0,4}(?:张|幅|个|几张)?(?:图片|截图|照片|表情包?|梗图|动图|原图|海报|二维码|报错图|界面|(?<![地意试拼蓝构视企妄贪])图(?![书馆片形纸表标示]))/u;
const RECENT_IMAGE_STANDALONE_REF = /(?:^|[\s，。！？,!?、：:])(?:这图|那图|上图|此图|图里|图中|图上|看图|截图|表情包|梗图|原图|上面那张|刚才那张|刚刚那张|这张|那张)(?=$|[\s，。！？,!?、：:呢吗呀啊吧的里中上是啥])/u;

export function hasRecentImageReference(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return RECENT_IMAGE_DIRECT_REF.test(trimmed) || RECENT_IMAGE_STANDALONE_REF.test(trimmed);
}

function sanitizeDisplay(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ').trim();
}

function toLightImageSource(source: MediaSource): MediaSource | undefined {
  if (!source.url && !source.file && !source.fileId) return undefined;
  return {
    ...(source.url ? {url: source.url} : {}),
    ...(source.file ? {file: source.file} : {}),
    ...(source.fileId ? {fileId: source.fileId} : {}),
    ...(source.mediaType ? {mediaType: source.mediaType} : {}),
  };
}

function extractImageRefs(parts: readonly MessagePart[]): PassiveImagePart[] {
  const refs: PassiveImagePart[] = [];
  for (const part of parts) {
    if (part.type !== 'image') continue;
    const source = toLightImageSource(part.source);
    if (!source) continue;
    refs.push({
      type: 'image',
      source,
      ...(part.name ? {name: part.name} : {}),
    });
    if (refs.length >= MAX_IMAGE_REFS_PER_ENTRY) break;
  }
  return refs;
}

function summarizeMedia(parts: readonly MessagePart[]): string {
  const tags: string[] = [];
  for (const part of parts) {
    if (part.type === 'image') tags.push('[图片]');
    else if (part.type === 'audio') tags.push('[语音]');
    else if (part.type === 'file') tags.push(`[文件: ${part.name}]`);
  }
  return [...new Set(tags)].join(' ');
}

function formatReplySummary(replyTo?: ReplyTarget): string | undefined {
  if (!replyTo) return undefined;
  const target = replyTo.isSelf ? '我' : sanitizeDisplay(replyTo.senderName || '') || '某人';
  const excerpt = replyTo.excerpt ? sanitizeDisplay(replyTo.excerpt).slice(0, 40) : '';
  return excerpt ? `（回复 ${target}: "${excerpt}"）` : `（回复 ${target}）`;
}

/**
 * In-memory per-group L1 passive ring buffer.
 * Cleared naturally on bridge restart and never logs QQ numbers or message contents.
 */
export class PassiveGroupBuffer {
  private readonly groups = new Map<string, PassiveEntry[]>();
  private readonly activityTimestamps = new Map<string, number[]>();
  private readonly maxEntries: number;
  private readonly retentionMs: number;
  private readonly activityRetentionMs: number;
  private readonly now: () => number;
  private nextSeq = 0;

  constructor(options: PassiveBufferOptions = {}) {
    this.maxEntries = options.maxEntriesPerGroup ?? DEFAULT_MAX_ENTRIES;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.activityRetentionMs = Math.max(this.retentionMs, DEFAULT_ACTIVITY_RETENTION_MS);
    this.now = options.now ?? (() => Date.now());
  }

  recordMessage(message: ChatMessage): PassiveEntry | undefined {
    if (message.audience !== 'group') return undefined;
    const timestamp = message.timestamp ?? this.now();
    this.recordActivity(message.conversationId, timestamp);
    const mediaText = summarizeMedia(message.parts);
    const body = sanitizeDisplay(message.text);
    const combined = [body, mediaText].filter(Boolean).join(' ').trim();
    if (!combined) return undefined;

    const mediaParts = extractImageRefs(message.parts);
    const entry: PassiveEntry = {
      seq: ++this.nextSeq,
      conversationId: message.conversationId,
      senderId: message.senderId ?? 'unknown',
      displayName: sanitizeDisplay(message.senderName || '') || '群友',
      isSelf: false,
      ...(message.messageId ? {messageId: message.messageId} : {}),
      ...(message.senderIsOwner ? {ownerSummary: ' (主人)'} : {}),
      ...(formatReplySummary(message.replyTo) ? {replySummary: formatReplySummary(message.replyTo)} : {}),
      ...(message.mentioned ? {mentionSummary: ' @我'} : {}),
      text: combined,
      hasMedia: mediaText.length > 0,
      ...(mediaParts.length > 0 ? {mediaParts} : {}),
      timestamp,
    };
    this.push(entry);
    return entry;
  }

  recordBotReply(conversationId: string, text: string, timestamp = this.now()): void {
    const clean = sanitizeDisplay(text);
    if (!clean) return;
    this.push({
      seq: ++this.nextSeq,
      conversationId,
      senderId: 'self',
      displayName: '我',
      isSelf: true,
      text: clean,
      hasMedia: false,
      timestamp,
    });
  }

  recent(conversationId: string, windowMs = this.retentionMs): readonly PassiveEntry[] {
    const entries = this.prune(conversationId);
    if (!entries.length) return [];
    const cutoff = this.now() - windowMs;
    return entries.filter(entry => entry.timestamp >= cutoff);
  }

  countSince(conversationId: string, windowMs: number, includeSelf = false): number {
    const cutoff = this.now() - windowMs;
    const nonSelfCount = this.pruneActivity(conversationId).filter(ts => ts >= cutoff).length;
    if (!includeSelf) return nonSelfCount;
    const selfCount = this.recent(conversationId, windowMs).filter(entry => entry.isSelf).length;
    return nonSelfCount + selfCount;
  }

  formatContext(conversationId: string, options: ContextFormatOptions = {}): string {
    const entries = this.prune(conversationId);
    if (!entries.length) return '';
    const maxEntries = options.maxEntries ?? 10;
    const maxChars = options.maxChars ?? 600;
    const excluded = options.excludeMessageIds;
    const excludedSeqs = options.excludeSeqs;

    const picked: string[] = [];
    let used = 0;
    for (let i = entries.length - 1; i >= 0 && picked.length < maxEntries; i--) {
      const entry = entries[i]!;
      if (excludedSeqs?.has(entry.seq)) continue;
      if (entry.messageId && excluded?.has(entry.messageId)) continue;
      const line = `- ${entry.displayName}${entry.ownerSummary ?? ''}${entry.replySummary ?? ''}${entry.mentionSummary ?? ''}：${entry.text}`;
      if (picked.length > 0 && used + line.length + 1 > maxChars) break;
      picked.unshift(line.length > maxChars ? line.slice(0, maxChars - 1).toWellFormed() + '…' : line);
      used += line.length + 1;
    }
    return picked.join('\n');
  }

  recallRecentImages(conversationId: string, options: RecentImageRecallOptions = {}): RecalledGroupImage[] {
    const entries = this.prune(conversationId);
    const maxImages = Math.max(0, options.maxImages ?? DEFAULT_MAX_RECALLED_IMAGES);
    if (maxImages === 0) return [];

    const excluded = options.excludeMessageIds;
    const excludedSeqs = options.excludeSeqs;
    const isExcluded = (entry: PassiveEntry): boolean =>
      Boolean(excludedSeqs?.has(entry.seq) || (entry.messageId && excluded?.has(entry.messageId)));

    const recalled: RecalledGroupImage[] = [];
    const pickedSeqs = new Set<number>();
    const pickedMessageIds = new Set<string>();

    // Rule 1 (strong): explicitly replying to message(s) carrying image(s), via L1 or get_msg passthrough.
    const replyTargets: ReplyTarget[] = [];
    const seenReplyIds = new Set<string>();
    for (const target of options.replyTargets ?? []) {
      if (seenReplyIds.has(target.messageId)) continue;
      seenReplyIds.add(target.messageId);
      replyTargets.push(target);
    }
    if (options.replyToMessageId && !seenReplyIds.has(options.replyToMessageId)) {
      seenReplyIds.add(options.replyToMessageId);
      replyTargets.push({messageId: options.replyToMessageId});
    }

    for (const target of replyTargets) {
      if (recalled.length >= maxImages) break;
      if (excluded?.has(target.messageId) || pickedMessageIds.has(target.messageId)) continue;

      let matchedEntry: PassiveEntry | undefined;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]!;
        if (entry.messageId !== target.messageId) continue;
        if (!isExcluded(entry) && entry.mediaParts?.length) {
          matchedEntry = entry;
        }
        break;
      }

      if (matchedEntry?.mediaParts?.length) {
        pickedSeqs.add(matchedEntry.seq);
        pickedMessageIds.add(target.messageId);
        for (const part of matchedEntry.mediaParts) {
          if (recalled.length >= maxImages) break;
          recalled.push({
            entrySeq: matchedEntry.seq,
            messageId: target.messageId,
            displayName: matchedEntry.displayName,
            reason: 'reply',
            part,
          });
        }
        continue;
      }

      if (target.imageParts?.length) {
        const lightParts = extractImageRefs(target.imageParts);
        if (lightParts.length > 0) {
          pickedMessageIds.add(target.messageId);
          const displayName = target.isSelf
            ? '我'
            : sanitizeDisplay(target.senderName || '') || '群友';
          for (const part of lightParts) {
            if (recalled.length >= maxImages) break;
            recalled.push({
              entrySeq: 0,
              messageId: target.messageId,
              displayName,
              reason: 'reply',
              part,
            });
          }
        }
      }
    }

    // Rule 2 (medium): same sender posted image(s) shortly before following up with text.
    const remainingAfterReply = maxImages - recalled.length;
    if (entries.length > 0 && options.includeSenderRecent !== false && options.senderId && remainingAfterReply > 0) {
      const cutoff = this.now() - (options.senderWindowMs ?? DEFAULT_SENDER_IMAGE_WINDOW_MS);
      const maxGap = options.maxSenderGapEntries ?? DEFAULT_MAX_SENDER_IMAGE_GAP;
      const senderPicked: RecalledGroupImage[] = [];
      let gap = 0;

      for (let i = entries.length - 1; i >= 0 && senderPicked.length < remainingAfterReply; i--) {
        const entry = entries[i]!;
        if (isExcluded(entry)) continue;
        if (entry.timestamp < cutoff) break;
        if (entry.senderId !== options.senderId) {
          gap++;
          if (gap > maxGap) break;
          continue;
        }
        if (pickedSeqs.has(entry.seq) || !entry.mediaParts?.length) continue;
        pickedSeqs.add(entry.seq);
        // Take newest images first when hitting the cap, then restore chronological order.
        const takeCount = Math.min(entry.mediaParts.length, remainingAfterReply - senderPicked.length);
        const startIdx = entry.mediaParts.length - takeCount;
        for (let j = entry.mediaParts.length - 1; j >= startIdx; j--) {
          senderPicked.push({
            entrySeq: entry.seq,
            ...(entry.messageId ? {messageId: entry.messageId} : {}),
            displayName: entry.displayName,
            reason: 'sender_recent',
            part: entry.mediaParts[j]!,
          });
        }
      }

      senderPicked.reverse();
      recalled.push(...senderPicked);
    }

    // Rule 3 (weak): someone else recently posted image(s) and the current text explicitly references an image.
    const groupCap = Math.min(
      maxImages - recalled.length,
      Math.max(0, options.maxGroupRecentImages ?? DEFAULT_MAX_GROUP_RECENT_IMAGES),
    );
    if (
      entries.length > 0 &&
      recalled.length === 0 &&
      options.includeGroupRecent !== false &&
      groupCap > 0 &&
      options.text &&
      hasRecentImageReference(options.text)
    ) {
      const cutoff = this.now() - (options.groupWindowMs ?? DEFAULT_GROUP_IMAGE_WINDOW_MS);
      const groupPicked: RecalledGroupImage[] = [];
      for (let i = entries.length - 1; i >= 0 && groupPicked.length < groupCap; i--) {
        const entry = entries[i]!;
        if (isExcluded(entry) || pickedSeqs.has(entry.seq)) continue;
        if (entry.timestamp < cutoff) break;
        if (!entry.mediaParts?.length) continue;
        pickedSeqs.add(entry.seq);
        const takeCount = Math.min(entry.mediaParts.length, groupCap - groupPicked.length);
        const startIdx = entry.mediaParts.length - takeCount;
        for (let j = entry.mediaParts.length - 1; j >= startIdx; j--) {
          groupPicked.push({
            entrySeq: entry.seq,
            ...(entry.messageId ? {messageId: entry.messageId} : {}),
            displayName: entry.displayName,
            reason: 'group_recent',
            part: entry.mediaParts[j]!,
          });
        }
      }
      groupPicked.reverse();
      recalled.push(...groupPicked);
    }

    return recalled;
  }

  private recordActivity(conversationId: string, timestamp: number): void {
    const list = this.activityTimestamps.get(conversationId) ?? [];
    list.push(timestamp);
    this.activityTimestamps.set(conversationId, list);
    this.pruneActivity(conversationId);
  }

  private pruneActivity(conversationId: string): number[] {
    const list = this.activityTimestamps.get(conversationId);
    if (!list || list.length === 0) return [];
    const cutoff = this.now() - this.activityRetentionMs;
    let dropCount = 0;
    while (dropCount < list.length && list[dropCount]! < cutoff) {
      dropCount++;
    }
    if (dropCount > 0) list.splice(0, dropCount);
    if (list.length > MAX_ACTIVITY_TIMESTAMPS) {
      list.splice(0, list.length - MAX_ACTIVITY_TIMESTAMPS);
    }
    if (list.length === 0) {
      this.activityTimestamps.delete(conversationId);
      return [];
    }
    return list;
  }

  private push(entry: PassiveEntry): void {
    const list = this.groups.get(entry.conversationId) ?? [];
    list.push(entry);
    this.groups.set(entry.conversationId, list);
    this.prune(entry.conversationId);
  }

  private prune(conversationId: string): PassiveEntry[] {
    const list = this.groups.get(conversationId);
    if (!list || list.length === 0) return [];
    const cutoff = this.now() - this.retentionMs;
    let dropCount = 0;
    while (dropCount < list.length && list[dropCount]!.timestamp < cutoff) {
      dropCount++;
    }
    if (dropCount > 0) list.splice(0, dropCount);
    if (list.length > this.maxEntries) {
      list.splice(0, list.length - this.maxEntries);
    }
    if (list.length === 0) {
      this.groups.delete(conversationId);
      return [];
    }
    return list;
  }
}
