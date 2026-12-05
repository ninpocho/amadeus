import { z } from 'zod';

export const recoveryStateSchema = z.enum(['idle', 'retrying']);

export const dshStatusSchema = z.object({
  connected: z.boolean(),
  recovery: recoveryStateSchema,
});

export const platformStatusSchema = z.discriminatedUnion('state', [
  z.object({state: z.enum(['connecting', 'connected', 'failed', 'stopped'])}),
  z.object({state: z.literal('retrying'), retryInMs: z.number()}),
]);

export const bridgeStatusSchema = z.object({
  ready: z.boolean(),
  dsh: dshStatusSchema,
  oneBot: platformStatusSchema,
});

export type BridgeStatus = z.infer<typeof bridgeStatusSchema>;

export function parseBridgeStatus(raw: unknown): BridgeStatus | undefined {
  const parsed = bridgeStatusSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function parseLaunchUrl(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}
