import { isRecord } from '../record.js';
import type { SessionFrame } from './events.js';

export function createTurnTracker(requestId: string) {
  let openTurn: string | number | undefined;
  let matchedTurn: string | number | undefined;
  let queued: {target: string; index: number} | undefined;
  let text = '';
  const seenAssistantSeqs = new Set<number>();

  function isRequestMessage(message: unknown): boolean {
    return isRecord(message) && isRecord(message.source) && message.source.kind === 'user' &&
      message.source.rpcId === requestId;
  }

  function trackQueue(data: Record<string, unknown>): void {
    const {target, start, removedCount = 0, inserted, outcome} = data;
    if ((target !== 'next-turn' && target !== 'next-step') || typeof start !== 'number' ||
        typeof removedCount !== 'number' || !Array.isArray(inserted)) return;
    if (queued?.target === target && queued.index >= start) {
      if (queued.index < start + removedCount) {
        if (outcome === undefined) matchedTurn ??= openTurn;
        queued = undefined;
      } else {
        queued.index += inserted.length - removedCount;
      }
    }
    const insertion = inserted.findIndex(isRequestMessage);
    if (insertion >= 0) queued = {target, index: start + insertion};
  }

  return {
    get started() { return matchedTurn !== undefined; },
    observe(frame: SessionFrame) {
      const snapshot = frame.type === 'session/snapshot';
      const events = snapshot ? frame.records : [frame.event];
      if (snapshot) {
        openTurn = undefined;
        queued = undefined;
        if (matchedTurn !== undefined && events.some(event => event.data.turn === matchedTurn &&
            (event.type === 'turn/start' || event.type === 'assistant/message'))) {
          text = '';
          seenAssistantSeqs.clear();
        }
      }

      for (const event of events) {
        const {turn: value, requestId: eventRequest, message, reason} = event.data;
        const turn = typeof value === 'number' || typeof value === 'string' ? value : undefined;
        if (event.type === 'turn/start') openTurn = turn;
        if (event.type === 'turn/end' && openTurn === turn) openTurn = undefined;

        if (eventRequest === requestId) matchedTurn ??= turn;
        if (event.type === 'agent/inbox/spliced' && matchedTurn === undefined) trackQueue(event.data);
        if (event.type === 'user/message' && isRequestMessage(event.data)) {
          matchedTurn ??= turn ?? openTurn;
        }
        if (turn === undefined || turn !== matchedTurn) continue;
        if (event.type === 'assistant/message' && isRecord(message) && Array.isArray(message.content)) {
          if (typeof event.seq === 'number') {
            if (seenAssistantSeqs.has(event.seq)) continue;
            seenAssistantSeqs.add(event.seq);
          }
          for (const block of message.content as unknown[]) {
            if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') text += block.text;
          }
        }
        if (event.type === 'turn/end') return {text, reason: isRecord(reason) ? reason.kind : undefined};
      }
    },
  };
}
