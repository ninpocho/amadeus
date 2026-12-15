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

export const bridgeControlOpSchema = z.enum([
  'diagnostics.snapshot',
  'memory.inspect',
  'memory.mutate',
]);

export type BridgeControlOp = z.infer<typeof bridgeControlOpSchema>;

const controlRequestSchema = z.object({
  kind: z.literal('ipc_request'),
  id: z.string().min(1),
  op: bridgeControlOpSchema,
  payload: z.unknown().optional(),
});

const controlResponseSchema = z.object({
  kind: z.literal('ipc_response'),
  id: z.string().min(1),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().optional(),
  errorKind: z.enum(['validation', 'not_ready', 'internal']).optional(),
});

export type BridgeControlRequest = z.infer<typeof controlRequestSchema>;
export type BridgeControlResponse = z.infer<typeof controlResponseSchema>;

export function parseBridgeControlRequest(raw: unknown): BridgeControlRequest | undefined {
  const parsed = controlRequestSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function parseBridgeControlResponse(raw: unknown): BridgeControlResponse | undefined {
  const parsed = controlResponseSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
