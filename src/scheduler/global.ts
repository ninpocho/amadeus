import type { ChatMessage } from '../core/contracts.js';
import { logEvent, logFailure } from '../log.js';

interface WaitingMessage {
  message: ChatMessage;
  sequence: number;
}

function precedes(candidate: WaitingMessage, current: WaitingMessage): boolean {
  if (candidate.message.audience !== current.message.audience) return candidate.message.audience === 'owner';
  return candidate.sequence < current.sequence;
}

export class GlobalScheduler {
  private readonly queues = new Map<string, WaitingMessage[]>();
  private sequence = 0;
  private running = false;
  private available = false;

  constructor(private readonly limit: number, private readonly run: (message: ChatMessage) => Promise<void>) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('调度队列上限必须是正整数');
  }

  enqueue(message: ChatMessage): void {
    const queue = this.queues.get(message.conversationId) ?? [];
    if (queue.length === this.limit) {
      queue.shift();
      logEvent('warn', 'waiting_message_dropped', 'enqueue_turn');
    }
    queue.push({message, sequence: ++this.sequence});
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

  private takeNext(): ChatMessage | undefined {
    let next: WaitingMessage | undefined;
    for (const [head] of this.queues.values()) {
      if (!next || precedes(head, next)) next = head;
    }
    if (!next) return;
    const {conversationId} = next.message;
    const queue = this.queues.get(conversationId)!;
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
