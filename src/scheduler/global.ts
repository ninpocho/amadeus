import type { ChatMessage, GroupRunMeta, MessagePart, ReplyTarget } from '../core/contracts.js';
import { logEvent, logFailure } from '../log.js';

export const DEFAULT_GROUP_TTL_MS = 180_000;

export interface GlobalSchedulerOptions {
  groupTtlMs?: number;
  coalesceGroup?: boolean;
  now?: () => number;
  onGroupExpired?: (message: ChatMessage) => void;
  shouldDropGroupTurn?: (message: ChatMessage) => boolean;
}

interface WaitingMessage {
  message: ChatMessage;
  sequence: number;
  enqueuedAt: number;
}

function precedes(candidate: WaitingMessage, current: WaitingMessage): boolean {
  if (candidate.message.audience !== current.message.audience) return candidate.message.audience === 'owner';
  return candidate.sequence < current.sequence;
}

function sanitizeHeaderText(text: string): string {
  return text.replace(/[\r\n]+/gu, ' ').replace(/\[/g, '［').replace(/\]/g, '］').trim();
}

function hasReplyDetails(reply: ChatMessage['replyTo']): boolean {
  return Boolean(reply && (reply.isSelf !== undefined || reply.senderName || reply.excerpt || reply.imageParts?.length));
}

function replyLabel(message: ChatMessage): string {
  const reply = message.replyTo;
  if (!reply || !hasReplyDetails(reply)) return '';
  const target = reply.isSelf ? '我' : (reply.senderName ? sanitizeHeaderText(reply.senderName) : '某人');
  const excerpt = reply.excerpt ? sanitizeHeaderText(reply.excerpt) : '';
  return excerpt ? `（回复 ${target}: "${excerpt}"）` : `（回复 ${target}）`;
}

export function formatGroupMessageHeader(message: ChatMessage): string {
  const speaker = message.senderName ? sanitizeHeaderText(message.senderName) || '群友' : '群友';
  const owner = message.senderIsOwner ? ' (主人)' : '';
  const reply = replyLabel(message);
  const mention = message.mentioned ? ' @我' : '';
  return `[${speaker}${owner}${reply}${mention}]`;
}

function mergeContextBlocks(values: readonly (string | undefined)[]): string | undefined {
  const nonEmpty = values.map(v => v?.trim()).filter((v): v is string => Boolean(v));
  if (nonEmpty.length === 0) return undefined;
  if (nonEmpty.length === 1) return nonEmpty[0];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const block of nonEmpty) {
    for (const line of block.split(/\r?\n/u)) {
      const key = line.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      lines.push(line);
    }
  }
  return lines.length ? lines.join('\n') : undefined;
}

function mergeReplyTargets(messages: readonly ChatMessage[]): ReplyTarget[] {
  const byId = new Map<string, ReplyTarget>();
  for (const msg of messages) {
    const candidates = msg.groupMeta?.batchReplyTargets ?? (msg.replyTo ? [msg.replyTo] : []);
    for (const target of candidates) {
      const existing = byId.get(target.messageId);
      if (!existing || (!existing.imageParts?.length && target.imageParts?.length)) {
        byId.set(target.messageId, target);
      }
    }
  }
  return [...byId.values()];
}

function mergeGroupMeta(messages: readonly ChatMessage[]): GroupRunMeta {
  const latest = messages[messages.length - 1]!;
  const batchMessageIds = [...new Set(messages.flatMap(m =>
    m.groupMeta?.batchMessageIds ?? (m.messageId ? [m.messageId] : []),
  ))];
  const batchPassiveSeqs = [...new Set(messages.flatMap(m => m.groupMeta?.batchPassiveSeqs ?? []))];
  const batchReplyTargets = mergeReplyTargets(messages);
  const softWakeChargeIds = [...new Set(messages.flatMap(m => m.groupMeta?.softWakeChargeIds ?? []))];
  const ttls = messages.map(m => m.groupMeta?.ttlMs).filter((ttl): ttl is number => ttl !== undefined);
  const ttlMs = ttls.length > 0 ? Math.max(...ttls) : undefined;
  const promptRoute = messages.find(m => m.groupMeta?.promptRoute === 'direct')?.groupMeta?.promptRoute
    ?? latest.groupMeta?.promptRoute;
  const memoryContext = mergeContextBlocks(messages.map(m => m.groupMeta?.memoryContext));
  const memberRoster = mergeContextBlocks(messages.map(m => m.groupMeta?.memberRoster));
  const proactiveSource = promptRoute === 'proactive'
    ? [...messages].reverse().find(m => m.groupMeta?.promptRoute === 'proactive')?.groupMeta
    : undefined;
  return {
    formattedGroupContext: true,
    ...(ttlMs !== undefined ? {ttlMs} : {}),
    ...(promptRoute ? {promptRoute} : {}),
    ...(proactiveSource?.proactiveHookId ? {proactiveHookId: proactiveSource.proactiveHookId} : {}),
    ...(proactiveSource?.proactiveSnapshotAt !== undefined ? {proactiveSnapshotAt: proactiveSource.proactiveSnapshotAt} : {}),
    ...(memoryContext ? {memoryContext} : {}),
    ...(memberRoster ? {memberRoster} : {}),
    ...(batchMessageIds.length ? {batchMessageIds} : {}),
    ...(batchPassiveSeqs.length ? {batchPassiveSeqs} : {}),
    ...(batchReplyTargets.length ? {batchReplyTargets} : {}),
    ...(softWakeChargeIds.length ? {softWakeChargeIds} : {}),
  };
}

export function coalesceGroupMessages(messages: readonly ChatMessage[]): ChatMessage {
  const first = messages[0];
  if (!first) throw new Error('不能合并空消息批次');
  const needsHeader = Boolean(first.senderName || hasReplyDetails(first.replyTo) ||
    ((first.mentioned || first.senderIsOwner) && first.parts.some(p => p.type === 'text')));
  if (messages.length === 1 && (first.groupMeta?.formattedGroupContext || !needsHeader)) return first;
  const latest = messages[messages.length - 1]!;
  const mergedParts: MessagePart[] = [];
  const textLines: string[] = [];

  const appendText = (text: string) => {
    const previous = mergedParts[mergedParts.length - 1];
    if (previous?.type === 'text') previous.text += '\n' + text;
    else mergedParts.push({type: 'text', text});
  };

  for (const msg of messages) {
    if (msg.groupMeta?.formattedGroupContext) {
      if (msg.text.trim()) textLines.push(msg.text.trim());
      for (const part of msg.parts) {
        if (part.type === 'text') appendText(part.text);
        else mergedParts.push(part);
      }
      continue;
    }
    const header = formatGroupMessageHeader(msg);
    const bodyText = msg.text.trim();
    textLines.push(bodyText ? `${header} ${bodyText}` : header);
    let prefixed = false;
    for (const part of msg.parts) {
      if (part.type === 'text' && !prefixed) {
        appendText(`${header} ${part.text}`);
        prefixed = true;
      } else if (part.type === 'text') {
        appendText(part.text);
      } else {
        if (!prefixed) {
          appendText(header);
          prefixed = true;
        }
        mergedParts.push(part);
      }
    }
    if (!prefixed) appendText(header);
  }

  const mentionedIds = [...new Set(messages.flatMap(m => m.mentionedIds ?? []))];

  return {
    conversationId: latest.conversationId,
    audience: 'group',
    ...(latest.senderId ? {senderId: latest.senderId} : {}),
    ...(latest.senderName ? {senderName: latest.senderName} : {}),
    ...(latest.senderIsOwner ? {senderIsOwner: true} : {}),
    ...(latest.messageId ? {messageId: latest.messageId} : {}),
    ...(latest.timestamp !== undefined ? {timestamp: latest.timestamp} : {}),
    ...(messages.some(m => m.mentioned) ? {mentioned: true} : {}),
    ...(mentionedIds.length ? {mentionedIds} : {}),
    ...(messages.some(m => m.mentionAll) ? {mentionAll: true} : {}),
    ...(messages.some(m => m.atOther) ? {atOther: true} : {}),
    ...(latest.replyTo ? {replyTo: latest.replyTo} : {}),
    groupMeta: mergeGroupMeta(messages),
    parts: mergedParts,
    text: textLines.join('\n'),
  };
}

export class GlobalScheduler {
  private readonly queues = new Map<string, WaitingMessage[]>();
  private readonly groupTtlMs: number;
  private readonly coalesceGroup: boolean;
  private readonly now: () => number;
  private readonly onGroupExpired?: (message: ChatMessage) => void;
  private readonly shouldDropGroupTurn?: (message: ChatMessage) => boolean;
  private activeAudience: ChatMessage['audience'] | undefined;
  private sequence = 0;
  private running = false;
  private available = false;

  constructor(
    private readonly limit: number,
    private readonly run: (message: ChatMessage) => Promise<void>,
    options: GlobalSchedulerOptions = {},
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('调度队列上限必须是正整数');
    this.groupTtlMs = options.groupTtlMs ?? DEFAULT_GROUP_TTL_MS;
    this.coalesceGroup = options.coalesceGroup ?? true;
    this.now = options.now ?? (() => Date.now());
    this.onGroupExpired = options.onGroupExpired;
    this.shouldDropGroupTurn = options.shouldDropGroupTurn;
  }

  hasPendingOwner(): boolean {
    if (this.activeAudience === 'owner') return true;
    for (const queue of this.queues.values()) {
      if (queue.some(item => item.message.audience === 'owner')) return true;
    }
    return false;
  }

  enqueue(message: ChatMessage): void {
    const queue = this.queues.get(message.conversationId) ?? [];
    if (queue.length === this.limit) {
      const dropped = queue.shift();
      if (dropped?.message.audience === 'group') this.onGroupExpired?.(dropped.message);
      logEvent('warn', 'waiting_message_dropped', 'enqueue_turn');
    }
    queue.push({message, sequence: ++this.sequence, enqueuedAt: this.now()});
    this.queues.set(message.conversationId, queue);
    this.dispatch();
  }

  setAvailable(available: boolean): void {
    this.available = available;
    this.dispatch();
  }

  private dispatch(): void {
    if (this.available && !this.running && this.queues.size) void this.drain();
  }

  private pruneExpired(): void {
    const currentNow = this.now();
    for (const [conversationId, queue] of this.queues) {
      const kept: WaitingMessage[] = [];
      let expired = 0;
      for (const item of queue) {
        const ttl = item.message.groupMeta?.ttlMs ?? this.groupTtlMs;
        if (item.message.audience === 'group' && ttl > 0 && currentNow - item.enqueuedAt > ttl) {
          this.onGroupExpired?.(item.message);
          expired++;
        } else {
          kept.push(item);
        }
      }
      if (expired > 0) logEvent('info', 'waiting_group_message_expired', 'dequeue_turn');
      if (kept.length === 0) this.queues.delete(conversationId);
      else if (expired > 0) this.queues.set(conversationId, kept);
    }
  }

  private takeNext(): ChatMessage | undefined {
    this.pruneExpired();
    while (true) {
      let next: WaitingMessage | undefined;
      for (const [head] of this.queues.values()) {
        if (!next || precedes(head, next)) next = head;
      }
      if (!next) return;
      const {conversationId, audience} = next.message;
      const queue = this.queues.get(conversationId)!;
      if (audience === 'group' && this.coalesceGroup) {
        const batch = queue.splice(0);
        this.queues.delete(conversationId);
        const kept: WaitingMessage[] = [];
        for (const item of batch) {
          if (this.shouldDropGroupTurn?.(item.message)) {
            this.onGroupExpired?.(item.message);
            logEvent('info', 'waiting_group_turn_cancelled', 'dequeue_turn');
          } else {
            kept.push(item);
          }
        }
        if (kept.length === 0) continue;
        if (kept.length > 1) logEvent('info', 'waiting_group_messages_coalesced', 'dequeue_turn');
        return coalesceGroupMessages(kept.map(item => item.message));
      }
      queue.shift();
      if (!queue.length) this.queues.delete(conversationId);
      if (audience === 'group' && this.shouldDropGroupTurn?.(next.message)) {
        this.onGroupExpired?.(next.message);
        logEvent('info', 'waiting_group_turn_cancelled', 'dequeue_turn');
        continue;
      }
      return next.message;
    }
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.available) {
        const next = this.takeNext();
        if (!next) break;
        this.activeAudience = next.audience;
        try { await this.run(next); }
        catch (error) { logFailure('error', 'turn_processing_failed', 'dispatch_turn', error); }
        finally { this.activeAudience = undefined; }
      }
    } finally {
      this.activeAudience = undefined;
      this.running = false;
    }
  }
}
