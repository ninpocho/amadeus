import { z } from 'zod';
import { isRecord } from '../record.js';

const question = z.object({
  id: z.string(), question: z.string(), options: z.array(z.object({label: z.string()})).optional(),
  multiSelect: z.boolean().optional(),
});
export type Question = z.infer<typeof question>;
const interaction = z.object({sessionId: z.string().min(1), clientId: z.string().min(1), eventId: z.string().min(1)});
const sessionEvent = z.object({
  type: z.string(),
  seq: z.number().optional(),
  time: z.number().optional(),
  data: z.record(z.string(), z.unknown()),
});
const wrappedRecord = z.object({type: z.literal('event'), event: sessionEvent});
const eventFrame = z.discriminatedUnion('type', [
  interaction.extend({type: z.literal('question/requested'), questions: z.array(question)}),
  interaction.extend({type: z.literal('approval/requested'), toolName: z.string(), reason: z.string().optional()}),
  z.object({type: z.literal('session/event'), sessionId: z.string(), event: sessionEvent}),
  z.object({type: z.literal('session/snapshot'), sessionId: z.string(), records: z.array(sessionEvent)}),
]);
export type Frame = z.infer<typeof eventFrame>;
export type Interaction = Extract<Frame, {clientId: string}>;
export type SessionFrame = Exclude<Frame, Interaction>;
type SessionSnapshot = Extract<SessionFrame, {type: 'session/snapshot'}>;

export function sessionSnapshot(sessionId: string, items: unknown[]): SessionSnapshot {
  const records = items.flatMap(item => {
    const wrapped = wrappedRecord.safeParse(item);
    if (wrapped.success) return [wrapped.data.event];
    const direct = sessionEvent.safeParse(item);
    return direct.success ? [direct.data] : [];
  });
  return {type: 'session/snapshot', sessionId, records};
}

function parseFrame(value: unknown): Frame | undefined {
  const parsed = eventFrame.safeParse(value);
  if (parsed.success) return parsed.data;
}

export function sessionFrame(sessionId: string, value: Record<string, unknown>): Frame | undefined {
  if (value.type === 'event') return parseFrame({type: 'session/event', sessionId, event: value.event});
  if (value.type === 'snapshot' && Array.isArray(value.records)) {
    return sessionSnapshot(sessionId, value.records);
  }
}

/**
 * Translates DSH 0.2.2+ `$events` waterfall frames (`approval/request` and `user-questions/request`,
 * where the session ID field is named `agentId`) into internal interaction frames.
 */
export function waterfall(clientId: string, value: Record<string, unknown>): Interaction | undefined {
  if (!isRecord(value.request)) return;
  const type = value.event === 'approval/request' ? 'approval/requested'
    : value.event === 'user-questions/request' ? 'question/requested' : undefined;
  if (!type) return;
  const frame = parseFrame({...value.request, type, clientId, eventId: value.eventId, sessionId: value.agentId});
  if (frame && 'clientId' in frame) return frame;
}
