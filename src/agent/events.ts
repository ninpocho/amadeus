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

export function createTurnCollector() {
  const turns = new Map<string | number, string>();
  return {
    push(event: z.infer<typeof sessionEvent>): {text: string; reason: unknown} | undefined {
      const {turn, message, reason} = event.data;
      if (typeof turn !== 'number' && typeof turn !== 'string') return;
      if (event.type === 'turn/start' && !turns.has(turn)) turns.set(turn, '');
      if (event.type === 'assistant/message' && isRecord(message) && Array.isArray(message.content)) {
        const text = message.content.map((block: unknown) =>
          isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('');
        turns.set(turn, (turns.get(turn) ?? '') + text);
      }
      if (event.type === 'turn/end') {
        const text = turns.get(turn) ?? '';
        turns.delete(turn);
        return {text, reason: isRecord(reason) ? reason.kind : undefined};
      }
    },
  };
}
