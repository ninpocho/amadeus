import { z } from 'zod';
import { isRecord } from '../record.js';

const question = z.object({
  id: z.string(), question: z.string(), options: z.array(z.object({label: z.string()})).optional(),
  multiSelect: z.boolean().optional(),
});
export type Question = z.infer<typeof question>;
const interaction = z.object({sessionId: z.string().min(1), clientId: z.string().min(1), eventId: z.string().min(1)});
const sessionEvent = z.object({type: z.string(), data: z.record(z.string(), z.unknown())});
const eventFrame = z.discriminatedUnion('type', [
  interaction.extend({type: z.literal('question/requested'), questions: z.array(question)}),
  interaction.extend({type: z.literal('approval/requested'), toolName: z.string(), reason: z.string().optional()}),
  z.object({type: z.literal('session/event'), sessionId: z.string(), event: sessionEvent}),
  z.object({type: z.literal('session/snapshot'), sessionId: z.string(), records: z.array(sessionEvent)}),
]);
export type Frame = z.infer<typeof eventFrame>;
export type Interaction = Extract<Frame, {clientId: string}>;
export type SessionFrame = Exclude<Frame, Interaction>;

function parseFrame(value: unknown): Frame | undefined {
  const parsed = eventFrame.safeParse(value);
  if (parsed.success) return parsed.data;
}

export function sessionFrame(sessionId: string, value: Record<string, unknown>): Frame | undefined {
  if (value.type === 'event') return parseFrame({type: 'session/event', sessionId, event: value.event});
  if (value.type === 'snapshot' && Array.isArray(value.records)) {
    const records = value.records.flatMap((record: unknown) => {
      const parsed = sessionEvent.safeParse(isRecord(record) ? record.event ?? record : record);
      return parsed.success ? [parsed.data] : [];
    });
    return {type: 'session/snapshot', sessionId, records};
  }
}

export function waterfall(clientId: string, value: Record<string, unknown>): Interaction | undefined {
  if (!isRecord(value.request)) return;
  const type = value.event === 'approval/request' ? 'approval/requested'
    : value.event === 'user-questions/request' ? 'question/requested' : undefined;
  if (!type) return;
  const frame = parseFrame({...value.request, type, clientId, eventId: value.eventId, sessionId: value.agentId});
  if (frame && 'clientId' in frame) return frame;
}

export function polledFrame(raw: unknown): Frame | undefined {
  if (!isRecord(raw)) return;
  const outer = isRecord(raw.data) ? {...raw, ...raw.data} : raw;
  const event = isRecord(outer.event) ? outer.event : outer;
  const sessionId = outer.sessionId ?? outer.session_id ?? outer.agentId ?? event.sessionId ?? event.session_id ?? event.agentId;
  if (typeof sessionId !== 'string' || !sessionId) return;
  for (const record of [event, outer]) {
    if (record.type === 'approval/requested' || record.type === 'question/requested') return parseFrame({...record, sessionId});
  }
  return parseFrame({type: 'session/event', sessionId, event});
}

export function createTurnTracker(requestId: string) {
  let openTurn: string | number | undefined;
  let matchedTurn: string | number | undefined;
  let queued: {target: string; index: number} | undefined;
  let text = '';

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
            (event.type === 'turn/start' || event.type === 'assistant/message'))) text = '';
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
          for (const block of message.content as unknown[]) {
            if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') text += block.text;
          }
        }
        if (event.type === 'turn/end') return {text, reason: isRecord(reason) ? reason.kind : undefined};
      }
    },
  };
}
