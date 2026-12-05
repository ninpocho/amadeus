import type { ChatMessage, MessagePart } from '../core/contracts.js';
import { logEvent, logFailure } from '../log.js';

export const DEFAULT_GROUP_TTL_MS = 180_000;

export interface GlobalSchedulerOptions {
  groupTtlMs?: number;
  coalesceGroup?: boolean;
  now?: () => number;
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

function replyLabel(message: ChatMessage): string {
  const reply = message.replyTo;
  if (!reply) return '';
  const target = reply.isSelf ? '我' : (reply.senderName ? sanitizeHeaderText(reply.senderName) : '某人');
  const excerpt = reply.excerpt ? sanitizeHeaderText(reply.excerpt) : '';
  return excerpt ? `（回复 ${target}: "${excerpt}"）` : `（回复 ${target}）`;
}

export function formatGroupMessageHeader(message: ChatMessage): string {
  const speaker = message.senderName ? sanitizeHeaderText(message.senderName) || '群友' : '群友';
  const reply = replyLabel(message);
  return `[${speaker}${reply}]`;
}

export function coalesceGroupMessages(messages: readonly ChatMessage[]): ChatMessage {
  const first = messages[0];
  if (!first) throw new Error('不能合并空消息批次');
  if (messages.length === 1 && !first.senderName && !first.replyTo) return first;
  const latest = messages[messages.length - 1]!;
  const mergedParts: MessagePart[] = [];
  const textLines: string[] = [];

  const appendText = (text: string) => {
    const previous = mergedParts[mergedParts.length - 1];
    if (previous?.type === 'text') previous.text += '\n' + text;
    else mergedParts.push({type: 'text', text});
  };

  for (const msg of messages) {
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
    conversation: latest.conversation,
    conversationId: latest.conversationId,
    audience: 'group',
    ...(latest.senderId ? {senderId: latest.senderId} : {}),
    ...(latest.senderName ? {senderName: latest.senderName} : {}),
    ...(latest.messageId ? {messageId: latest.messageId} : {}),
    ...(latest.timestamp !== undefined ? {timestamp: latest.timestamp} : {}),
    ...(messages.some(m => m.mentioned) ? {mentioned: true} : {}),
    ...(mentionedIds.length ? {mentionedIds} : {}),
    ...(messages.some(m => m.mentionAll) ? {mentionAll: true} : {}),
    ...(messages.some(m => m.atOther) ? {atOther: true} : {}),
    ...(latest.replyToId ? {replyToId: latest.replyToId} : {}),
    ...(latest.replyTo ? {replyTo: latest.replyTo} : {}),
    ...(messages.some(m => m.quoteTargetIsSelf) ? {quoteTargetIsSelf: true} : {}),
    ...(messages.some(m => m.quoteTargetIsOther) ? {quoteTargetIsOther: true} : {}),
    parts: mergedParts,
    text: textLines.join('\n'),
  };
}

export class GlobalScheduler {
  private readonly queues = new Map<string, WaitingMessage[]>();
  private readonly groupTtlMs: number;
  private readonly coalesceGroup: boolean;
  private readonly now: () => number;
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
  }

  enqueue(message: ChatMessage): void {
    const queue = this.queues.get(message.conversationId) ?? [];
    if (queue.length === this.limit) {
      queue.shift();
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
    if (this.groupTtlMs <= 0) return;
    const currentNow = this.now();
    for (const [conversationId, queue] of this.queues) {
      let expired = 0;
      while (queue.length && queue[0]!.message.audience === 'group' &&
          currentNow - queue[0]!.enqueuedAt > this.groupTtlMs) {
        queue.shift();
        expired++;
      }
      if (expired > 0) logEvent('info', 'waiting_group_message_expired', 'dequeue_turn');
      if (!queue.length) this.queues.delete(conversationId);
    }
  }

  private takeNext(): ChatMessage | undefined {
    this.pruneExpired();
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
      if (batch.length > 1) logEvent('info', 'waiting_group_messages_coalesced', 'dequeue_turn');
      return coalesceGroupMessages(batch.map(item => item.message));
    }
    queue.shift();
    if (!queue.length) this.queues.delete(conversationId);
    return next.message;
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.available) {
        const next = this.takeNext();
        if (!next) break;
        try { await this.run(next); }
        catch (error) { logFailure('error', 'turn_processing_failed', 'dispatch_turn', error); }
      }
    } finally {
      this.running = false;
    }
  }
}
