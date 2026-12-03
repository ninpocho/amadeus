import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { profileSchema } from '../src/persona/profile.js';
import { createPersonaSettingsWriter, readPersonaProfile } from '../src/persona/storage.js';
import { isRecord } from '../src/record.js';
import { logFailure } from '../src/log.js';

export interface SettingsHost {
  webServer: {getOrigin(): string; register(route: {
    kind: 'exact';
    path: string;
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  }): () => void};
  connection: {admit(request: IncomingMessage): {peer: {principal: {kind: string}}} | {rejection: number}};
}

function isSettingsOwner(ctx: SettingsHost, request: IncomingMessage): boolean {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) return false;
  const admission = ctx.connection.admit(request);
  return !('rejection' in admission) && admission.peer.principal.kind === 'owner';
}

function isSettingsWrite(ctx: SettingsHost, request: IncomingMessage): boolean {
  return (!request.headers.origin || request.headers.origin === ctx.webServer.getOrigin()) &&
    request.headers['content-type'] === 'application/json' && request.headers['x-amadeus-settings'] === '1';
}

function settingsReply(response: ServerResponse, code: number, body: object = {}): void {
  response.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(body));
}

async function readSettingsBody(request: IncomingMessage, limit: number): Promise<{body: unknown} | {status: 400 | 413}> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += part.length;
    if (length > limit) return {status: 413};
    chunks.push(part);
  }
  try {
    return {body: JSON.parse(Buffer.concat(chunks).toString('utf8'))};
  } catch (error) {
    if (error instanceof SyntaxError) return {status: 400};
    throw error;
  }
}

const personaUpdate = z.object({profile: profileSchema, revision: z.string().regex(/^[0-9a-f]{64}$/)}).strict();

export function registerPersonaSettings(ctx: SettingsHost): () => void {
  const save = createPersonaSettingsWriter();
  return ctx.webServer.register({
    kind: 'exact',
    path: '/amadeus/persona',
    async handler(request, response) {
      if (!isSettingsOwner(ctx, request)) return settingsReply(response, 403);
      try {
        if (request.method === 'GET') return settingsReply(response, 200, await readPersonaProfile());
        if (request.method !== 'POST') return settingsReply(response, 405);
        if (!isSettingsWrite(ctx, request)) return settingsReply(response, 403);
        const payload = await readSettingsBody(request, 192 * 1024);
        if ('status' in payload) return settingsReply(response, payload.status);
        const parsed = personaUpdate.safeParse(payload.body);
        if (!parsed.success) return settingsReply(response, 400);
        const result = await save(parsed.data.profile, parsed.data.revision);
        if (!result) return settingsReply(response, 409);
        return settingsReply(response, 200, result);
      } catch (error) {
        logFailure('error', 'persona_settings_failed', 'handle_persona_settings', error);
        return settingsReply(response, 503);
      }
    },
  });
}

export function registerSettings(
  ctx: SettingsHost,
  status: () => Promise<object>,
  update: (enabled: boolean) => Promise<void>,
  retry: () => Promise<void>,
  savePassword: (password: string) => Promise<string | undefined>,
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/amadeus/desktop-startup',
    async handler(request, response) {
      const reply = (code: number, body?: object) => settingsReply(response, code, body);
      if (!isSettingsOwner(ctx, request)) return reply(403);
      try {
        if (request.method === 'GET') return reply(200, await status());
        if (request.method !== 'POST') return reply(405);
        if (!isSettingsWrite(ctx, request)) return reply(403);
        const payload = await readSettingsBody(request, 2048);
        if ('status' in payload) return reply(payload.status);
        const {body} = payload;
        if (!isRecord(body) || Object.keys(body).length !== 1) return reply(400);
        if (typeof body.autoStartSnowLuma === 'boolean') {
          await update(body.autoStartSnowLuma);
        } else if (body.retry === true) {
          await retry();
        } else if (typeof body.snowLumaPassword === 'string' &&
            body.snowLumaPassword.length > 0 && body.snowLumaPassword.length <= 256) {
          const credentialError = await savePassword(body.snowLumaPassword);
          return reply(200, {...await status(), credentialError});
        } else {
          return reply(400);
        }
        return reply(200, await status());
      } catch (error) {
        logFailure('error', 'desktop_settings_failed', 'handle_desktop_settings', error);
        return reply(503);
      }
    },
  });
}
